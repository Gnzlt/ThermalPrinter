// Phomemo and Print Master, NIIMBOT, and Funny Print's LX-D printers.
// Ported from TiMini-Print, Copyright 2026 Daniel Banecki, Apache License 2.0 (see licences/).
// Changed: rewritten in JavaScript for the browser, black and white only, one page per job.
// Newer NIIMBOT printers (B1, B1 Pro, B2 Pro, M2-H, N1, D11_H, D110_M), their battery and the check that
// every row arrived follow niimbot-web-bluetooth, Copyright 2026 iscarelli, MIT License (see licences/).
// Changed: made to fit this project's drivers, one page per job, and an incomplete label is an error.
(() => {
  "use strict";
  const TP = globalThis.WebThermalPrint;
  const { raster } = TP;
  const { Session, PrinterError, be16, join, sleep, send, ask, wait, startsWith, includes } = TP.core;
  const uuid = (short) => `0000${short}-0000-1000-8000-00805f9b34fb`;

  // ---- Phomemo M02 and T02 types, and Print Master M110 and M120

  // mm: how far one row moves the paper; extra: how far right labels sit
  const PHOMEMO = {
    m02: { width: 384, mm: 0.125, extra: 0 },
    m02s: { width: 576, mm: 0.0847, extra: 12 },
    m02x: { width: 384, mm: 0.125, extra: 0 },
    m02_pro: { width: 576, mm: 0.0847, extra: 7 },
    t02: { width: 384, mm: 0.125, extra: 0 },
  };
  const DARKNESS = [[1, 100], [2, 100], [4, 100], [4, 150]];

  function buildPhomemo(job) {
    const model = PHOMEMO[job.variant ?? "m02"];
    if (!model) return buildPrintMaster(job);
    const left = job.paper.mode === "tag" && model.extra ? model.width + model.extra - job.page.width : 0;
    const page = raster.pad(job.page, { left, top: 4 });
    const [density, coefficient] = DARKNESS[Math.max(1, Math.min(4, job.density ?? 2)) - 1];
    return [
      send([0x1b, 0x40, 0x1f, 0x11, 0x02, density, 0x1f, 0x11, 0x37, coefficient]),
      send([0x1f, 0x11, job.paper.mode === "black_tag" ? 0x26 : 0x0b, 0x1f, 0x11, 0x35, 0]),
      ...TP.escpos.blocks(page).map((block) => send(block)),
      send([0x1b, 0x64, 2, 0x1b, 0x64, 2], { seconds: page.height * model.mm * 0.11 }),
    ];
  }

  function buildPrintMaster(job) {
    return [
      ...(job.density ? [send([0x1f, 0x11, 0x02, job.density])] : []),
      ...(job.speed === undefined ? [] : [send([0x1f, 0x11, 0x23, job.speed])]),
      send([0x1b, 0x40]),
      ...(job.variant === "printmaster_m120" ? [send([0x1f, 0x11, 0x21, 1])] : []),
      ...TP.escpos.blocks(job.page).map((block) => send(block)),
    ];
  }

  // Replies are 1A, a code and its data. How long each one is, counting the code:
  const PHOMEMO_SIZES = {
    0x03: 2, 0x04: 2, 0x05: 2, 0x06: 2, 0x07: 4, 0x08: 16, 0x09: 2, 0x0b: 2, 0x0d: 13, 0x0e: 2, 0x0f: 2,
    0x16: 2, 0x17: 2, 0x1d: 2, 0x20: 2, 0x35: 2, 0x36: 2, 0x3b: 6, 0x60: 2, 0x8f: 2,
  };
  const MASTER_SIZES = {
    0x03: 2, 0x04: 2, 0x05: 2, 0x06: 2, 0x07: 4, 0x08: 16, 0x0b: 2, 0x0c: 2, 0x0f: 2,
    0x15: 4, 0x17: 2, 0x31: 4, 0x3b: 4, 0x3e: 2, 0x3f: 2, 0x40: 15,
  };

  class ReplyReader {
    #bytes = [];
    constructor(master, credits) { Object.assign(this, { master, credits }); }
    push(bytes) {
      this.#bytes.push(...bytes);
      const found = [], b = this.#bytes, sizes = this.master ? MASTER_SIZES : PHOMEMO_SIZES;
      while (b.length) {
        if (this.credits && (b[0] === 1 || b[0] === 2)) {
          if (b.length < 2) break;
          const [kind, value] = b.splice(0, 2);
          found.push({ [kind === 1 ? "grant" : "limit"]: value });
          continue;
        }
        if (this.credits && b[0] === 0xaa) {
          if (b.length < 4) break;
          if (b[1] === 0xab && b[2] === 0xac && b[3] === 1) {
            if (b.length < 6) break;
            b.splice(0, 6);
            continue;
          }
        }
        const start = b[0] === 0x1a || (this.master && b[0] === 0x1b) ? 1 : 0;
        if (!start && !this.master) { b.shift(); continue; }
        if (b.length <= start) break;
        const size = sizes[b[start]];
        if (!size) { b.splice(0, start + 1); continue; }
        if (b.length < start + size) break;
        const [code, ...data] = b.splice(0, start + size).slice(start);
        found.push({ code, data });
      }
      return found;
    }
  }

  class PhomemoSession extends Session {
    #readers = new Map();
    #master;
    #ble;
    #credits = 0;
    #limit = 182;
    #perCredit = 1;
    #used = 0;
    #burst = false;
    #granted = null;
    #heard = new Set();
    #done = false;

    constructor(link, setup, transport) {
      super(link, setup);
      this.#master = Boolean(setup.variant?.startsWith("printmaster_"));
      this.#ble = transport.kind === "Bluetooth" && !this.#master;
    }

    // Over Bluetooth it hands out credits: each allows one packet (or a few on some chips).
    #grant(update) {
      update();
      this.#granted?.resolve();
      this.#granted = null;
    }
    async #permit(size) {
      const until = Date.now() + 180_000;
      while (!this.#credits) {
        if (Date.now() > until) throw new PrinterError("stuck");
        this.#granted ??= Promise.withResolvers();
        await Promise.race([this.#granted.promise, sleep(500)]);
        if (this.link.closed) throw new PrinterError("lost");
        if (this.link.guarded && this.link.fault) throw this.link.fault;
      }
      if (++this.#used >= this.#perCredit) { this.#credits--; this.#used = 0; }
      return Math.min(size, this.#limit);
    }

    receive(bytes, channel = "") {
      if (!this.#readers.has(channel)) this.#readers.set(channel, new ReplyReader(this.#master, this.#ble));
      for (const { grant, limit, code, data } of this.#readers.get(channel).push(bytes)) {
        if (grant !== undefined) { this.#grant(() => { this.#credits += grant; }); continue; }
        if (limit !== undefined) { if (limit) this.#limit = limit; continue; }
        this.#heard.add(code);
        const [value] = data;
        const set = (on, fault) => { if (on) this.link.report(fault); else if (this.link.fault?.code === fault && !this.link.guarded) this.link.report(null); };
        if (code === 0x03) set(value === 0xa9, "hot");
        else if (code === 0x05) set(value === 0x99, "cover");
        else if (code === 0x06) set(value === 0x88, "paper");
        else if (code === 0x0b && value === 0xb8 && this.link.guarded) this.link.report("cancelled");
        else if (code === 0x04 && !this.#master) this.status = { battery: `${{ 0xa1: 10, 0xa2: 5, 0xa3: 3 }[value] ?? value}%` };
        else if (code === 0x08 && this.#burst) setTimeout(() => this.#grant(() => { this.#credits = 1; this.#used = 0; }), 1000);
        else if (code === 0x36) { this.#burst = true; this.#perCredit = value === 1 ? 5 : Math.max(1, value); }
        else if (code === 0x0f) {
          if (value === 0x0c) this.#done = true;
          else if (this.link.guarded && !this.#master) this.link.report("unknown");
        }
      }
    }
    async #question(codes, answers, ms) {
      this.#heard.clear();
      await this.link.ask(codes.flatMap((code) => [0x1f, 0x11, code]), () => answers.every((a) => this.#heard.has(a)), ms);
    }
    async start() {
      if (this.#master) return;
      if (this.#ble) {
        // Every unit seen so far grants credits as soon as you listen. If one doesn't, go by time alone.
        for (let i = 0; i < 30 && !this.#credits; i++) await sleep(100);
        if (this.#credits) this.link.permit = (size) => this.#permit(size);
        await this.#question([0x7b, 0x20, 0x45, 0x0e, 0x07, 0x5e, 0x08, 0x09, 0x38, 0x8b, 0x63], [0x17, 0x04, 0x07, 0x08, 0x09, 0x3b], 500);
      } else {
        await this.#question([0x0e], [0x04], 500);
      }
    }
    async check() {
      if (!this.#master) {
        await this.#question([0x12], [0x05], 1000);
        await this.#question([0x11], [0x06], 1000);
      } else {
        this.link.report(null);
      }
      this.link.raise();
    }
    async run(steps, signal) {
      this.#done = false;
      await super.run(steps, signal);
    }
    async finish(steps) {
      if (this.#master) {
        this.#done ||= Boolean(await this.link.wait(() => this.#done, 180_000));
        return this.#done;
      }
      // These don't say when they've finished, so allow the time the paper takes.
      await this.link.wait(() => false, steps.at(-1).seconds * 1000);
      return undefined;
    }
  }

  // ---- NIIMBOT
  // setup.variant: d11_v1, d110 or d11_auto for the first ones, and b1 or v4 for the newer ones.

  const isNewer = (variant) => variant === "b1" || variant === "v4";
  const NIIMBOT_WRITE = 180; // bytes; newer printers want whole packets in each write

  function niimbot(command, data = [1]) {
    const checksum = data.reduce((sum, b) => sum ^ b, command ^ data.length);
    return join(command === 0xc1 ? 3 : [], 0x55, 0x55, command, data.length, data, checksum, 0xaa, 0xaa);
  }

  class NiimbotReader {
    #bytes = new Uint8Array(0);
    push(bytes) {
      this.#bytes = join(this.#bytes, bytes);
      const packets = [];
      let at = 0;
      while (at + 7 <= this.#bytes.length) {
        const rest = this.#bytes.subarray(at), end = rest[3] + 7;
        if (rest[0] !== 0x55 || rest[1] !== 0x55) { at++; continue; }
        if (rest.length < end) break;
        const data = rest.slice(4, end - 3);
        if (rest[end - 1] !== 0xaa || rest[end - 2] !== 0xaa || rest[end - 3] !== data.reduce((s, b) => s ^ b, rest[2] ^ rest[3])) { at++; continue; }
        packets.push({ command: rest[2], data });
        at += end;
      }
      this.#bytes = this.#bytes.slice(at);
      return packets;
    }
  }
  const answer = (bytes, command) => new NiimbotReader().push(bytes).find((packet) => packet.command === command);

  // newer: one count for the whole row, and never a list of single dots. bundle: several rows in each write.
  function niimbotRows({ dots, width, height }, { newer = false, bundle = false } = {}) {
    const { data, stride } = raster.pack(dots, width, height);
    const steps = [];
    const third = newer ? 0 : Math.floor(width / 24), most = newer ? 200 : 255;
    let block = [], size = 0;
    const flush = () => {
      if (size) steps.push(send(join(...block)));
      block = []; size = 0;
    };
    const add = (packet) => {
      if (!bundle || size + packet.length > NIIMBOT_WRITE) flush();
      block.push(packet);
      size += packet.length;
    };
    for (let y = 0; y < height;) {
      const row = data.subarray(y * stride, (y + 1) * stride);
      let repeat = 1;
      while (y + repeat < height && row.every((b, i) => b === data[(y + repeat) * stride + i])) repeat++;
      const black = [];
      for (let x = 0; x < width; x++) if (dots[y * width + x]) black.push(x);
      const counts = third && stride <= third * 3 ? [0, 0, 0] : [0, black.length & 255, black.length >> 8];
      if (third && stride <= third * 3) for (const x of black) counts[Math.floor((x >> 3) / third)]++;
      for (let done = 0; done < repeat; done += most) {
        const where = be16(y + done), n = Math.min(most, repeat - done);
        add(!black.length ? niimbot(0x84, [...where, n])
          : black.length <= 6 && !newer ? niimbot(0x83, [...where, ...counts, n, ...black.flatMap(be16)])
            : niimbot(0x85, [...where, ...counts, n, ...row]));
      }
      y += repeat;
    }
    flush();
    return steps;
  }

  function buildNewerNiimbot(job) {
    const question = (command, data, reply, extra) =>
      ask(niimbot(command, data), (b) => Boolean(answer(b, reply)), { required: true, ...extra });
    const { width, height } = job.page;
    const size = [...be16(height), ...be16(width), ...be16(1)];
    const b1 = job.variant === "b1";
    return [
      question(0x21, [job.density ?? 3], 0x31),
      question(0x23, [1], 0x33),
      question(0x01, [...be16(1), 0, 0, 0, 0, 0, ...(b1 ? [] : [1, 0])], 0x02, { ms: 2000 }),
      b1 ? question(0x03, [1], 0x04) : question(0xa3, [1], 0xb3, { ms: 100, required: false }),
      question(0x13, b1 ? size : [...size, 0, 0, 0, 0, 0, 0, 0], 0x14, { ms: 2000 }),
      ...niimbotRows(job.page, { newer: true, bundle: job.setup.bundle }),
      question(0xe3, [1], 0xe4, { ms: 10_000, rows: height }),
      // Ending the job any sooner cuts the label off.
      question(0xa3, [1], 0xb3, { every: 200, within: 25_000, good: (b) => be16value(answer(b, 0xb3).data) >= 1, fault: () => "stuck" }),
      question(0xf3, [1], 0xf4, { ms: 2500, final: true }),
    ];
  }

  function buildNiimbot(job) {
    if (isNewer(job.variant)) return buildNewerNiimbot(job);
    const question = (command, data, reply, extra) =>
      ask(niimbot(command, data), (b) => Boolean(answer(b, reply)), { required: true, good: (b) => answer(b, reply).data[0] === 1, ...extra });
    const old = job.variant === "d11_v1";
    const { width, height } = job.page;
    return [
      question(0x21, [job.density ?? 2], 0x31),
      question(0x23, [1], 0x33),
      question(0x01, [1], 0x02),
      question(0x20, [1], 0x30),
      question(0x03, [1], 0x04),
      question(0x13, old ? be16(height) : [...be16(height), ...be16(width)], 0x14, { ms: 10_000 }),
      question(0x15, be16(1), 0x16),
      ...niimbotRows(job.page),
      question(0xe3, [1], 0xe4, { ms: 10_000, rows: height }),
      old
        ? wait(null, { is: "page", ms: 5000 })
        : question(0xa3, [1], 0xb3, { every: 300, within: 5000, good: (b) => be16value(answer(b, 0xb3).data) >= 1 }),
      question(0xf3, [1], 0xf4, { final: true }),
    ];
  }
  const be16value = (data) => (data.length >= 2 ? (data[0] << 8) | data[1] : 0);

  // The number a printer gives for its model, from its answer to 40 08.
  const askModel = niimbot(0x40, [8]);
  function modelNumber(bytes) {
    const data = answer(bytes, 0x48)?.data;
    return data?.length ? (data[0] << 8) | (data[1] ?? 0) : null;
  }

  // From 0 to 100, or null. Most printers give 0 to 4, and a few a percentage.
  function niimbotCharge(command, data, percent) {
    const at = command === 0xd9 && data.length >= 9 ? 2 : command === 0xdd ? { 10: 9, 13: 10, 19: 16 }[data.length] : undefined;
    const value = data[at];
    return value === undefined || value > (percent ? 100 : 4) ? null : percent ? value : value * 25;
  }

  class NiimbotSession extends Session {
    #reader = new NiimbotReader();
    #page = 0;
    #row = null; // the last row it says it has. Not every model says
    #beat = null;

    receive(bytes) {
      for (const { command, data } of this.#reader.push(bytes)) {
        if (command === 0xe0) this.#page = Math.max(this.#page, be16value(data));
        if (command === 0xd3 && data.length >= 2) this.#row = Math.max(this.#row ?? 0, be16value(data));
        const charge = niimbotCharge(command, data, this.setup.percent);
        if (charge !== null) this.status = { battery: `${charge}%` };
        const hasError = isNewer(this.setup.variant) ? data.length === 10 : data.length >= 7;
        const code = command === 0xdb ? data[0] : command === 0xb3 && hasError ? data[6] : 0;
        if (code && this.link.guarded) this.link.report({ 1: "cover", 2: "paper", 3: "battery", 7: "hot", 14: "ribbon", 17: "ribbon", 18: "ribbon" }[code] ?? "unknown");
      }
    }
    async #question(command, data, reply) {
      const bytes = await this.link.ask(niimbot(command, data), (b) => Boolean(answer(b, reply)), 1000);
      return bytes && answer(bytes, reply).data;
    }
    async start() {
      const connected = (await this.#question(0xc1, [1], 0xc2))?.[0];
      const newer = isNewer(this.setup.variant);
      if (newer) await this.#question(0xa5, [1], 0xb5);
      const number = await this.link.ask(askModel, (b) => modelNumber(b) !== null, 600);
      const model = number && TP.catalog.niimbotModel(modelNumber(number));
      if (model && model.setup !== this.setup) return { model };
      if (this.setup.variant === "b1") {
        // Without these questions a B1 takes the whole job and never prints it.
        for (const what of [0x0b, 0x0d, 0x0a, 0x07, 0x03, 0x0c, 0x09]) {
          await this.link.ask(niimbot(0x40, [what]), (b) => new NiimbotReader().push(b).length > 0, 600);
        }
      }
      let version = newer ? 4 : { 1: 0, 2: 1 }[connected];
      if (connected === 3 && !newer) {
        const about = await this.#question(0xa5, [1], 0xb5);
        const n = about?.length > 12 ? about[11] * 100 + about[12] : 0;
        version = n >= 204 && n < 300 ? 3 : n >= 302 ? 5 : n >= 300 ? 4 : 2;
      }
      // It drops the connection if nobody talks to it. The answer has the battery in it.
      const beat = niimbot(0xdc, [version >= 3 ? 4 : 1]);
      await this.link.ask(beat, (b) => new NiimbotReader().push(b).length > 0, 600);
      this.#beat = setInterval(() => {
        if (this.link.closed) clearInterval(this.#beat);
        else if (!this.link.guarded) this.link.send(beat).catch(() => {});
      }, 2000);
      this.#beat.unref?.();
      if (this.setup.variant !== "d11_auto") return undefined;
      return { setup: { ...this.setup, variant: version === 1 || version === 2 ? "d110" : "d11_v1" } };
    }
    async check() {
      this.link.report(null);
      this.link.raise();
    }
    async run(steps) {
      this.#page = 0;
      this.#row = null;
      this.confirmed = false;
      try {
        for (const step of steps) {
          if (step.do === "send") await this.link.send(step.data);
          else if (step.is === "page") {
            if (!this.#page && !(await this.link.wait(() => this.#page > 0, step.ms))) throw new PrinterError("silent");
          } else await this.exchange(step);
          // It says a label is done even when some of it got lost on the way.
          if (step.rows && this.#row !== null && this.#row < step.rows - 1) throw new PrinterError("short");
        }
      } catch (error) {
        if (!this.link.closed) {
          const guarded = this.link.guarded;
          this.link.guarded = false;
          await this.link.send(niimbot(0xf3)).catch(() => {}); // or it stays stuck in this job
          this.link.guarded = guarded;
        }
        throw error;
      }
    }
  }

  // ---- LX-D (Funny Print)

  const SCALE = (level) => ((level - 1) * 6 + 2) >> 2; // 1 to 5 onto the printer's 0 to 6

  function buildLx(job) {
    const { data } = raster.pack(job.page.dots, job.page.width, job.page.height);
    const count = Math.ceil(data.length / 96), total = be16(count);
    const packets = Array.from({ length: count }, (_, n) => {
      const packet = new Uint8Array(100);
      packet.set([0x55, ...be16(n)]);
      packet.set(data.subarray(n * 96, (n + 1) * 96), 3);
      return send(packet, { is: "picture" });
    });
    return [
      send([0x5a, 0x0c, SCALE(job.level)], { is: "darkness" }),
      send([0x5a, 0x04, ...total, 0, 0]),
      ...packets,
      wait((b) => includes(b, [0x5a, 0x06]), { is: "received", ms: 10_000 }),
      ask([0x5a, 0x04, ...total, 1], (b) => includes(b, [0x5a, 0x04, ...total, 1]), { ms: 10_000, required: true, final: true }),
    ];
  }

  function crc16(bytes) {
    let crc = 0;
    for (const b of bytes) {
      crc ^= b << 8;
      for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
    return crc;
  }

  class LxSession extends Session {
    #delay = 20;
    #again = null;
    #received = false;
    #darkness = null;
    #hasDarkness = false;

    receive(bytes) {
      if (bytes[0] !== 0x5a) return;
      if (bytes[1] === 0x02 && bytes.length >= 8) this.status = { battery: `${bytes[2]}%` };
      else if (bytes[1] === 0x05 && bytes.length >= 4) this.#again = (bytes[2] << 8) | bytes[3];
      else if (bytes[1] === 0x06) this.#received = true;
      else if (bytes[1] === 0x07 && bytes.length >= 3) this.#delay = Math.min(500, bytes[2]);
    }
    // It only prints for an app that can answer its challenge, which mixes in its own address.
    async start() {
      const about = await this.link.ask([0x5a, 0x01, 0], (b) => includes(b, [0x5a, 0x01]), 5000);
      if (!about) throw new PrinterError("silent");
      const at = about.findIndex((_, i) => about[i] === 0x5a && about[i + 1] === 0x01);
      const info = about.subarray(at);
      if (info.length < 10) throw new PrinterError("refused");
      this.#hasDarkness = info[2] === 0 && info[3] === 3;
      const address = info.slice(4, 10);
      const random = Array.from(crypto.getRandomValues(new Uint8Array(10)), (b) => (b % 254) + 1);
      const sums = random.map((b) => crc16([b, ...address]));
      const low = await this.link.ask([0x5a, 0x0a, ...random], (b) => includes(b, [0x5a, 0x0a, ...sums.map((s) => s & 255)]), 5000);
      const high = low && (await this.link.ask([0x5a, 0x0b, ...sums.map((s) => s >> 8)], (b) => includes(b, [0x5a, 0x0b, 1]), 5000));
      if (!high) throw new PrinterError("refused");
    }
    async run(steps) {
      this.#again = null;
      this.#received = false;
      this.confirmed = false;
      const pictures = steps.filter((step) => step.is === "picture");
      let sentPictures = false;
      for (const step of steps) {
        if (step.is === "darkness") {
          if (!this.#hasDarkness || this.#darkness === step.data[2]) continue;
          await this.link.send(step.data);
          this.#darkness = step.data[2];
        } else if (step.is === "picture") {
          if (!sentPictures) await this.#pictures(pictures);
          sentPictures = true;
        } else if (step.is !== "received") {
          if (step.do === "send") await this.link.send(step.data);
          else await this.exchange(step);
        }
      }
    }
    // It can ask for everything from one packet onwards again.
    async #pictures(packets) {
      let retries = 0;
      const until = () => this.#received || this.#again !== null;
      for (let n = 0; ;) {
        if (this.#again !== null) {
          if (++retries > 10) throw new PrinterError("stuck");
          n = Math.max(0, Math.min(this.#again - 1, packets.length - 1));
          this.#again = null;
          this.#received = false;
        }
        if (n < packets.length) {
          await sleep(this.#delay);
          await this.link.send(packets[n++].data);
          continue;
        }
        if (!until() && !(await this.link.wait(until, 10_000))) throw new PrinterError("stuck");
        if (this.#again === null) return;
      }
    }
  }

  // ---- Registration

  TP.drivers.phomemo_esc = {
    build: buildPhomemo, Session: PhomemoSession,
    ble: (setup) => (setup.variant?.startsWith("printmaster_")
      ? { service: uuid("ff00"), write: uuid("ff02"), packet: 128, delay: 20 }
      : { service: uuid("ff00"), write: uuid("ff02"), needs: uuid("ff02"), listenToAll: true, packet: 255, delay: 20 }),
  };
  TP.drivers.niimbot = {
    build: buildNiimbot, Session: NiimbotSession,
    ble: ({ variant }) => ({
      service: "e7810a71-73ae-499d-8c15-faa9aef0c3f2", needs: "e7810a71-73ae-499d-8c15-faa9aef0c3f2",
      packet: isNewer(variant) ? NIIMBOT_WRITE : 20, delay: 10,
    }),
  };
  TP.drivers.funny_lx = {
    build: buildLx, Session: LxSession,
    ble: { service: uuid("ffe6"), write: uuid("ffe1"), notify: uuid("ffe2"), needs: uuid("ffe6"), packet: 100, delay: 0 },
  };
  TP.pocket = { ReplyReader, NiimbotReader, niimbot, askModel, modelNumber, crc16 };
})();
