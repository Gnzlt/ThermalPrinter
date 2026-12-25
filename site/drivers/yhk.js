// YHK mini thermal printers (Jieli chipset). See PROTOCOL.md for protocol details.
(() => {
  "use strict";
  const TP = globalThis.WebThermalPrint;
  const { raster } = TP;
  const { Session, PrinterError, join, send } = TP.core;

  const CMD = {
    init: [0x1b, 0x40],
    density: (n) => [0x1d, 0x49, 0xf0, n],
    feed: (lines) => new Array(lines).fill(0x0a),
    status: [0x1e, 0x47, 0x03], // answered in order, once everything before it has been handled
    error: [0x1d, 0x67, 0x53], // answered straight away, even while printing
    raster: (stride, rows) => [0x1d, 0x76, 0x30, 0, stride & 255, stride >> 8, rows & 255, rows >> 8],
  };

  // The printer never pushes back when its buffer fills: it silently drops bytes and then needs a
  // power cycle. So the image goes out in bands, each followed by a status query, and at most
  // MAX_BANDS_IN_FLIGHT bands may be unanswered. 2 x 4.8 KB is below the 11 KB burst known to be safe.
  const BAND_ROWS = 100;
  const MIN_LAST_BAND = 30; // queries only milliseconds apart get merged into one reply
  const MAX_BANDS_IN_FLIGHT = 2;
  const FEED_LINES = 4;

  // Only 0 (OK) has been seen on the real printer. The other bits are what they are believed to mean.
  function describeErrorByte(byte) {
    if (byte & 0x02) return new PrinterError("paper", "The printer is out of paper.");
    if (byte & 0x04) return new PrinterError("battery", "The printer's battery is too low to print.");
    if (byte & 0x10) return new PrinterError("hot", "The print head is too hot. Let it cool for a minute.");
    if (byte) return new PrinterError("unknown", `The printer reported error ${byte}.`);
    return null;
  }

  // The printer only knows its voltage, so this is a rough level for a lithium battery at rest.
  // Printers with two cells in a row, such as one that reports 7260 mV, count as half of that each.
  const LEVELS = [[4000, 100, "nearly full"], [3850, 75, "about three quarters"], [3740, 50, "about half"], [3600, 20, "low"], [0, 5, "very low"]];
  function batteryLevel(millivolts) {
    const cell = millivolts > 5000 ? millivolts / 2 : millivolts;
    const [, charge, battery] = LEVELS.find(([from]) => cell >= from);
    return { charge, battery };
  }

  // Replies are short ASCII strings. They can arrive joined together or split across packets,
  // and when joined the error reply can lose its trailing dot.
  class ReplyParser {
    #text = "";
    push(bytes) {
      this.#text += String.fromCharCode(...bytes);
      const replies = [];
      const pattern = /HV=([^,]*),SV=([^,]*),VOLT=(\d+)mv,DPI=(\d+),|err:([\s\S])\.?/g;
      let end = 0;
      for (const m of this.#text.matchAll(pattern)) {
        end = m.index + m[0].length;
        replies.push(
          m[5] === undefined
            ? { type: "status", hardware: m[1], firmware: m[2], millivolts: +m[3], dots: +m[4] }
            : { type: "error", byte: m[5].charCodeAt(0) },
        );
      }
      this.#text = this.#text.slice(end).slice(-128);
      return replies;
    }
  }

  function splitBands(height) {
    const bands = [];
    for (let y = 0; y < height; y += BAND_ROWS) bands.push([y, Math.min(height, y + BAND_ROWS)]);
    if (bands.length > 1 && height - bands.at(-1)[0] < MIN_LAST_BAND) {
      bands.pop();
      bands.at(-1)[1] = height;
    }
    return bands;
  }

  // transport: { send(Uint8Array): Promise, onData, onClose, close() }
  class Printer {
    #transport;
    #parser = new ReplyParser();
    #waiters = new Set();
    #closed = false;
    #timing;
    #statusReplies = 0;
    status = null;

    constructor(transport, timing = {}) {
      this.#timing = { reply: 2000, band: 8000, ...timing };
      this.#transport = transport;
      transport.onData = (bytes) => {
        for (const reply of this.#parser.push(bytes)) {
          if (reply.type === "status") {
            this.status = reply;
            this.#statusReplies++;
          }
          for (const w of [...this.#waiters]) if (w.type === reply.type) w.settle(reply);
        }
      };
      const previous = transport.onClose;
      transport.onClose = () => {
        this.#closed = true;
        for (const w of [...this.#waiters]) w.fail(new PrinterError("lost", "The connection to the printer was lost."));
        previous?.();
      };
    }

    // Resolves with the next reply of this type, or null on timeout.
    #next(type, ms) {
      if (this.#closed) return Promise.reject(new PrinterError("lost", "The connection to the printer was lost."));
      return new Promise((resolve, reject) => {
        const done = (fn) => (value) => {
          clearTimeout(timer);
          this.#waiters.delete(waiter);
          fn(value);
        };
        const waiter = { type, settle: done(resolve), fail: done(reject) };
        const timer = setTimeout(() => waiter.settle(null), ms);
        this.#waiters.add(waiter);
      });
    }

    async #ask(type, command) {
      const reply = this.#next(type, this.#timing.reply);
      reply.catch(() => {}); // send() may fail first; that error is the one to report
      await this.#transport.send(Uint8Array.from(command));
      return reply;
    }

    // Throws if the printer reports a fault or isn't processing commands.
    async check() {
      const error = await this.#ask("error", CMD.error);
      const fault = error && describeErrorByte(error.byte);
      if (fault) throw fault;
      const status = await this.#ask("status", CMD.status);
      if (status) return status;
      throw error
        ? new PrinterError("stuck", "The printer is connected but not taking commands. Turn it off and on again, then reconnect.")
        : new PrinterError("silent", "The printer isn't answering. Check that it's switched on.");
    }

    // image: { data, stride, height } from raster.pack()
    async print(image, { density = 0x0f, onProgress = () => {}, signal } = {}) {
      await this.check();
      const bands = splitBands(image.height);
      const firstReply = this.#statusReplies;
      let sent = 0;
      let window = MAX_BANDS_IN_FLIGHT;
      const inFlight = () => sent - (this.#statusReplies - firstReply);

      const waitUntilInFlight = async (limit) => {
        while (inFlight() > limit) {
          if (await this.#next("status", this.#timing.band)) {
            onProgress(Math.min(1, (sent - Math.max(0, inFlight())) / bands.length));
            continue;
          }
          // No reply in far longer than two bands take. Ask why, and allow for one lost reply.
          const error = await this.#ask("error", CMD.error);
          const fault = error && describeErrorByte(error.byte);
          if (fault) throw fault;
          if (window === 1 || !error) {
            throw new PrinterError("stuck", "The printer stopped responding part-way. Turn it off and on again, then reconnect.");
          }
          window = 1; // the missing reply may just be late, so leave room for being one band out
          await this.#transport.send(Uint8Array.from(CMD.status));
        }
      };

      for (const [index, [from, to]] of bands.entries()) {
        await waitUntilInFlight(window - 1);
        if (signal?.aborted) {
          // Between bands the printer holds only complete commands, so it's safe to stop here.
          await this.#transport.send(Uint8Array.from(CMD.feed(FEED_LINES)));
          await waitUntilInFlight(0);
          throw new PrinterError("cancelled", "Printing stopped.");
        }
        sent++;
        await this.#transport.send(
          Uint8Array.from([
            ...(index === 0 ? [...CMD.init, ...CMD.density(density)] : []),
            ...CMD.raster(image.stride, to - from),
            ...image.data.subarray(from * image.stride, to * image.stride),
            ...(index === bands.length - 1 ? CMD.feed(FEED_LINES) : []),
            ...CMD.status,
          ]),
        );
      }
      await waitUntilInFlight(0);
    }

    close() {
      return this.#transport.close();
    }
  }

  function buildYhk(job) {
    const { data, stride, height } = raster.pack(job.page.dots, job.page.width, job.page.height);
    const bands = splitBands(height);
    const density = job.density ?? 0x0f;
    return bands.map(([from, to], index) => send(join(
      ...(index === 0 ? [CMD.init, CMD.density(density)] : []),
      CMD.raster(stride, to - from),
      data.subarray(from * stride, to * stride),
      ...(index === bands.length - 1 ? [CMD.feed(FEED_LINES)] : []),
      CMD.status,
    ), { row: true }));
  }

  class YhkSession extends Session {
    #parser = new ReplyParser();
    #statusReplies = 0;
    #errorCount = 0;
    #lastError = null;
    #printing = false; // the voltage drops while the head is hot, so those readings don't count
    #timing;

    constructor(link, setup, _transport, timing = {}) {
      super(link, setup);
      this.#timing = { reply: 2000, band: 8000, ...setup?.timing, ...timing };
    }

    receive(bytes) {
      for (const reply of this.#parser.push(bytes)) {
        if (reply.type === "status") {
          const { charge, battery } = this.#printing && this.status ? this.status : batteryLevel(reply.millivolts);
          this.status = { ...reply, charge, battery };
          this.#statusReplies++;
        } else {
          this.#lastError = reply;
          this.#errorCount++;
        }
      }
    }

    async #askError() {
      const before = this.#errorCount;
      const ok = await this.link.ask(CMD.error, () => this.#errorCount > before, this.#timing.reply);
      return ok ? this.#lastError : null;
    }

    async #askStatus() {
      const before = this.#statusReplies;
      const ok = await this.link.ask(CMD.status, () => this.#statusReplies > before, this.#timing.reply);
      return ok ? this.status : null;
    }

    async check() {
      this.link.report(null);
      this.link.raise();
      const error = await this.#askError();
      const fault = error && describeErrorByte(error.byte);
      if (fault) throw fault;
      const status = await this.#askStatus();
      if (status) return status;
      throw error
        ? new PrinterError("stuck", "The printer is connected but not taking commands. Turn it off and on again, then reconnect.")
        : new PrinterError("silent", "The printer isn't answering. Check that it's switched on.");
    }

    async run(steps, signal) {
      this.#printing = true;
      try { await this.#sendBands(steps, signal); } finally { this.#printing = false; }
    }

    async #sendBands(steps, signal) {
      const firstReply = this.#statusReplies;
      let sent = 0;
      let window = MAX_BANDS_IN_FLIGHT;
      const inFlight = () => sent - (this.#statusReplies - firstReply);

      const waitUntilInFlight = async (limit) => {
        while (inFlight() > limit) {
          const seen = this.#statusReplies;
          if (await this.link.wait(() => this.#statusReplies > seen, this.#timing.band)) continue;
          const error = await this.#askError();
          const fault = error && describeErrorByte(error.byte);
          if (fault) throw fault;
          if (window === 1 || !error) {
            throw new PrinterError("stuck", "The printer stopped responding part-way. Turn it off and on again, then reconnect.");
          }
          window = 1;
          await this.link.send(CMD.status);
        }
      };

      for (const step of steps) {
        await waitUntilInFlight(window - 1);
        if (signal?.aborted) {
          await this.link.send(CMD.feed(FEED_LINES));
          await waitUntilInFlight(0);
          throw new PrinterError("cancelled", "Printing stopped.");
        }
        sent++;
        await this.link.send(step.data);
      }
      await waitUntilInFlight(0);
    }

    async finish() { return true; }
  }

  TP.drivers.yhk = {
    build: buildYhk,
    Session: YhkSession,
    canStop: true,
    ble: {
      service: "49535343-fe7d-4ae5-8fa9-9fafd205e455",
      write: "49535343-8841-43f4-a8d4-ecbe34729bb3",
      notify: "49535343-1e4d-4bd9-ba61-23c647249616",
      packet: 180,
      delay: 0,
      ackEvery: 8,
    },
  };
  TP.protocol = { CMD, Printer, PrinterError, ReplyParser, splitBands, describeErrorByte, BAND_ROWS, MAX_BANDS_IN_FLIGHT };
})();
