// What every printer driver shares: errors, byte helpers, the connection, paper layout and the job runner.
(() => {
  "use strict";
  const TP = (globalThis.WebThermalPrint ??= {});
  const { raster } = TP;

  const FAULTS = {
    paper: "The printer is out of paper.",
    cover: "The printer's cover is open.",
    battery: "The printer's battery is too low to print.",
    hot: "The print head is too hot. Let it cool for a minute.",
    ribbon: "The printer reported a problem with its ribbon.",
    cutter: "The printer's cutter isn't ready.",
    busy: "The printer is still busy. Wait for it to finish, then try again.",
    lost: "The connection to the printer was lost.",
    cancelled: "Printing stopped.",
    silent: "The printer isn't answering. Check that it's switched on.",
    stuck: "The printer stopped responding part-way. Turn it off and on again, then reconnect.",
    short: "Part of the print didn’t reach the printer, so it may be cut short. Move closer and try again.",
    refused: "The printer refused the job. Check that the right model is chosen.",
    unknown: "The printer reported an error.",
  };

  class PrinterError extends Error {
    constructor(code, message = FAULTS[code]) {
      super(message);
      this.name = "PrinterError";
      this.code = code;
    }
  }

  // ---- Bytes

  const hex = (text) => Uint8Array.from(text.replace(/\s/g, "").match(/../g) ?? [], (pair) => parseInt(pair, 16));
  const le16 = (n) => [n & 255, (n >> 8) & 255];
  const be16 = (n) => [(n >> 8) & 255, n & 255];
  const be32 = (n) => [n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255];
  const ascii = (text) => Uint8Array.from(text, (c) => c.charCodeAt(0));
  const startsWith = (bytes, prefix) => bytes.length >= prefix.length && prefix.every((v, i) => bytes[i] === v);
  const includes = (bytes, sub) => {
    for (let i = 0; i <= bytes.length - sub.length; i++) {
      if (sub.every((v, j) => bytes[i + j] === v)) return true;
    }
    return false;
  };

  // Joins byte arrays, plain arrays and single numbers.
  function join(...parts) {
    const total = parts.reduce((n, p) => n + (p.length ?? 1), 0);
    const out = new Uint8Array(total);
    let at = 0;
    for (const part of parts) {
      if (typeof part === "number") out[at++] = part;
      else { out.set(part, at); at += part.length; }
    }
    return out;
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // ---- The connection

  // transport: { kind, name, send(bytes, { bulk }), gate, onData(bytes, channel), onClose, close() }
  // The transport cuts bytes into packets and calls gate(size) before each one.
  class Link {
    #transport;
    #waiters = new Set();
    #paused = false;
    closed = false;
    guarded = false; // while printing, a fault stops the next packet
    fault = null;
    sent = 0;
    onData = null;
    onClose = null;
    onSent = null;
    permit = null; // (size) => how many bytes may go now; for printers that hand out credits

    constructor(transport) {
      this.#transport = transport;
      transport.onData = (bytes, channel) => {
        this.onData?.(bytes, channel);
        for (const waiter of [...this.#waiters]) waiter.push(bytes);
      };
      transport.onClose = () => {
        this.closed = true;
        this.#wake();
        for (const waiter of [...this.#waiters]) waiter.fail(new PrinterError("lost"));
        this.onClose?.();
      };
      transport.gate = async (size) => {
        for (;;) {
          if (this.closed) throw new PrinterError("lost");
          if (this.guarded && this.fault) throw this.fault;
          if (!this.#paused) break;
          await this.#changed();
        }
        const allowed = this.permit ? await this.permit(size) : size;
        this.sent += allowed;
        this.onSent?.(this.sent);
        return allowed;
      };
    }

    #change = null;
    #changed() {
      this.#change ??= Promise.withResolvers();
      return this.#change.promise;
    }
    #wake() {
      this.#change?.resolve();
      this.#change = null;
    }

    pause(on) {
      this.#paused = on;
      if (!on) this.#wake();
    }

    // Records what the printer says is wrong with it, or null once it's fine again.
    report(code) {
      if (code === null) { this.fault = null; return; }
      if (this.fault?.code === code) return;
      this.fault = new PrinterError(code);
      if (!this.guarded) return;
      this.#wake();
      for (const waiter of [...this.#waiters]) waiter.fail(this.fault);
    }

    raise() {
      if (this.closed) throw new PrinterError("lost");
      if (this.fault) throw this.fault;
    }

    send(bytes, options) {
      return this.#transport.send(bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes), options);
    }

    // Resolves with everything received once done(bytes) is true, or null after ms.
    wait(done, ms) {
      if (this.closed) return Promise.reject(new PrinterError("lost"));
      if (this.guarded && this.fault) return Promise.reject(this.fault);
      return new Promise((resolve, reject) => {
        let received = new Uint8Array(0);
        const end = (settle) => (value) => {
          clearTimeout(timer);
          this.#waiters.delete(waiter);
          settle(value);
        };
        const waiter = {
          resolve: end(resolve),
          fail: end(reject),
          push(bytes) {
            received = join(received, bytes);
            if (done(received)) waiter.resolve(received);
          },
        };
        const timer = setTimeout(() => waiter.resolve(null), ms);
        this.#waiters.add(waiter);
      });
    }

    async ask(bytes, done, ms) {
      const reply = this.wait(done, ms);
      reply.catch(() => {}); // send() may fail first; that error is the one to report
      await this.send(bytes);
      return reply;
    }

    close() {
      return this.#transport.close();
    }
  }

  // ---- Paper and settings

  // Recipes give a light, normal and dark value, or one for each of the five levels.
  const pick = (values, level) => {
    if (values.length === 5) return values[level - 1];
    const [low, middle, high] = values;
    return level <= 2 ? low : level >= 4 ? high : middle;
  };

  // Puts the picture where this paper's recipe wants it. page and result: { dots, width, height }.
  function layOut(page, paper) {
    const origin = paper.left ?? 0;
    const width = (paper.rasterWidth ?? Math.max(page.width + origin, paper.left === undefined ? paper.width : 0)) - origin;
    const left = paper.left === undefined ? (width - page.width) >> 1 : 0;
    const top = paper.top ?? 0;
    const height = paper.rasterHeight ?? top + page.height;
    const placed = raster.pad(page, { left, right: width - page.width - left, top, bottom: height - top - page.height });
    return paper.mirror ? raster.mirror(placed) : placed;
  }

  // Everything a driver needs to build a job. level is 1 (light) to 5 (dark).
  function makeJob(setup, paper, page, { text = false, level = 3 } = {}) {
    const mode = text ? 1 : 0;
    const job = {
      setup, paper, text, level,
      variant: setup.variant,
      encoding: typeof setup.encoding === "string" ? setup.encoding : setup.encoding?.[paper.key],
      speed: setup.speed?.[mode],
      energy: setup.energy ? pick(setup.energy[mode], level) : 0,
      imageEnergy: setup.energy ? pick(setup.energy[0], level) : 0,
      density: setup.density && pick(setup.density[mode], level),
      feeds: setup.feeds ?? 0,
      page: layOut(page, paper),
      left: paper.left ?? 0,
    };
    if (job.left < 0 || (job.left > 0 && !TP.drivers[setup.family].placesLeft?.(setup.variant))) {
      job.page = raster.pad(job.page, { left: job.left });
      job.left = 0;
    }
    return job;
  }

  // ---- Jobs

  // A job is a list of steps. Steps marked row are picture data that can be left out to stop early.
  const send = (data, extra) => ({ do: "send", data, ...extra });
  const ask = (data, done, extra) => ({ do: "query", data, done, ...extra });
  const wait = (done, extra) => ({ do: "wait", data: new Uint8Array(0), done, ...extra });

  const isOk = (bytes) => startsWith(bytes.filter((b) => b !== 0), [0x4f, 0x4b]);

  // One connected printer. Families with more to say extend this.
  class Session {
    constructor(link, setup) {
      this.link = link;
      this.setup = setup;
      link.onData = (bytes, channel) => this.receive(bytes, channel);
    }
    status = null; // { battery: "80%" } and the like, for the page
    receive() {}
    async start() {} // once, after connecting
    async check() { this.link.raise(); } // before each job
    adjust(job) { return job; }
    build(job) { return TP.drivers[job.setup.family].build(job); }

    // Streams: neighbouring steps are joined, because the printer sees one run of bytes.
    async run(steps, signal) {
      this.confirmed = steps.some((step) => step.final) ? false : undefined;
      let block = [], size = 0;
      const flush = async () => {
        if (size) await this.link.send(join(...block));
        block = []; size = 0;
      };
      for (const step of steps) {
        if (signal?.aborted && step.row) continue;
        if (step.do !== "send") {
          await flush();
          await this.exchange(step);
          continue;
        }
        block.push(step.data);
        size += step.data.length;
        if (size >= 1024) await flush();
      }
      await flush();
    }

    // Sends a question and checks the answer, asking again if the step says so.
    async exchange(step) {
      const until = Date.now() + (step.within ?? 0);
      for (;;) {
        const reply = step.do === "wait"
          ? await this.link.wait(step.done, step.ms ?? 1000)
          : await this.link.ask(step.data, step.done, step.ms ?? 1000);
        if (reply && (!step.good || step.good(reply))) {
          if (step.final) this.confirmed = true;
          return reply;
        }
        if (!step.every || Date.now() >= until) {
          if (reply && step.fault?.(reply)) throw new PrinterError(step.fault(reply));
          if (step.required) throw new PrinterError(reply ? "refused" : "silent");
          return reply;
        }
        await sleep(step.every);
      }
    }

    async finish() { return this.confirmed; } // false if the printer should have confirmed and didn't
  }

  // What the page talks to.
  class Printer {
    #session;
    #link;
    constructor(transport, setup, papers) {
      this.setup = setup;
      this.papers = papers;
      this.#link = new Link(transport);
      const { Session: Own = Session } = TP.drivers[setup.family];
      this.#session = new Own(this.#link, setup, transport);
      this.#link.onClose = () => this.onClose?.();
    }
    onClose = null;
    get status() { return this.#session.status; }
    get canStop() { return this.#session.canStop ?? TP.drivers[this.setup.family].canStop ?? false; }

    // Some printers say what they are once connected, which changes the setup or the paper sizes.
    // Resolves to a model if it turns out to be that one instead. This printer can't be used then.
    async start() {
      const { setup, resize, model } = (await this.#session.start()) ?? {};
      if (model) return model;
      if (setup) this.setup = this.#session.setup = setup;
      if (resize) this.papers = this.papers.map(resize);
    }
    check() { return this.#session.check(); }

    // page: { dots, width, height }. Resolves true if confirmed, false if confirmation timed out,
    // or undefined if this printer never confirms.
    async print(page, { paper, text, level, onProgress = () => {}, signal } = {}) {
      const link = this.#link, session = this.#session;
      await session.check();
      link.guarded = true;
      link.pause(false);
      try {
        const steps = session.build(session.adjust(makeJob(this.setup, paper, page, { text, level })));
        const total = steps.reduce((n, step) => n + step.data.length, 0);
        const from = link.sent;
        link.onSent = (sent) => onProgress(total ? Math.min(1, (sent - from) / total) : 1);
        await session.run(steps, signal);
        const confirmed = await session.finish(steps);
        if (link.fault) throw link.fault;
        if (signal?.aborted) throw new PrinterError("cancelled");
        onProgress(1);
        return confirmed;
      } finally {
        link.guarded = false;
        link.onSent = null;
      }
    }

    // Prints count pages one after another. pageAt(i) makes each page just before it's sent, and
    // seconds(page) is how long one takes, to pace printers that don't say when they've finished.
    // If it ends early, error.printed is how many came out whole.
    async printAll(count, pageAt, { seconds = () => 0, signal, onStart = () => {}, onProgress = () => {}, ...options } = {}) {
      let confirmed = true, ready = 0;
      for (let i = 0; i < count; i++) {
        try {
          while (Date.now() < ready && !signal?.aborted && !this.#link.closed) await sleep(Math.min(100, ready - Date.now()));
          if (signal?.aborted) throw new PrinterError("cancelled");
          onStart(i);
          const page = pageAt(i), began = Date.now();
          const answer = await this.print(page, {
            ...options,
            signal: this.canStop ? signal : undefined, // the others can only stop between pages
            onProgress: (done) => onProgress((i + done) / count),
          });
          ready = answer ? 0 : began + seconds(page) * 1000;
          if (!answer && confirmed !== undefined) confirmed = answer;
        } catch (error) {
          error.printed = i;
          throw error;
        }
      }
      return confirmed;
    }

    close() { return this.#link.close(); }
    detach() {
      this.#link.closed = true;
      this.onClose = null;
      this.#link.onClose = null;
      this.#link.onData = null;
    }
  }

  TP.core = {
    PrinterError, Link, Session, Printer, makeJob, layOut, pick,
    hex, le16, be16, be32, ascii, startsWith, includes, join, sleep, send, ask, wait, isOk,
  };
  TP.drivers = {};
})();
