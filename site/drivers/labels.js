// Label printers that take TSPL text commands (Eleph-label, ToPrint P1) or Astra frames (Orgstra S001, HP6-C).
// Ported from TiMini-Print, Copyright 2026 Daniel Banecki, Apache License 2.0 (see licences/).
// Changed: rewritten in JavaScript for the browser, black and white only, one page per job.
(() => {
  "use strict";
  const TP = globalThis.WebThermalPrint;
  const { raster } = TP;
  const { Session, ascii, le16, join, send, startsWith } = TP.core;

  // ---- TSPL

  function bitmap({ dots, width, height }, { zlib, end, windowBits }) {
    const { data, stride } = raster.pack(dots, width, height);
    if (!zlib) return join(ascii(`BITMAP 0,0,${stride},${height},0,`), data.map((b) => b ^ 0xff), ascii(end));
    const small = TP.zlib.deflate(data, { windowBits });
    return join(ascii(`BITMAP 0,0,${stride},${height},3,${small.length},`), small, ascii(end));
  }

  // Two decimals at most, exact halves to the even digit.
  function millimetres(dots, dpi, extra = 0) {
    const hundredths = (dots / (dpi === 300 ? 12 : 8) + extra) * 100;
    let n = Math.round(hundredths);
    if (Math.abs(hundredths % 1) === 0.5 && n % 2) n--;
    return String(n / 100);
  }

  function buildToPrintP1(job) {
    const mode = job.paper.mode ?? "tag";
    const { width, height } = job.page, { dpi } = job.setup;
    const lines = [
      `SIZE ${millimetres(width, dpi)} mm,${millimetres(height, dpi, mode === "plain" ? 5 : 0)} mm`,
      "DIRECTION 0,0",
      `${mode === "black_tag" ? "BLINE" : "GAP"} ${mode === "plain" ? 0 : 3} mm,0 mm`,
      "SET RIBBON OFF",
      `DENSITY ${Math.max(0, Math.min(15, job.density ?? 9))}`,
      "REFERENCE 0,0",
      ...(mode === "tag" && job.speed !== undefined ? [`SPEED ${job.speed}`] : []),
      "CLS",
    ];
    return [
      send(join(TP.escpos.mediaType(job), ascii(lines.map((line) => `${line}\r\n`).join("")))),
      send(bitmap(job.page, { end: "\r\n\r\n" })),
      send(ascii("PRINT 1,1\r\n")),
    ];
  }

  function buildEleph(job) {
    const zlib = Boolean(job.setup.compressed);
    if (job.setup.escpos) {
      const picture = zlib ? TP.escpos.compressed(job.page, [0x1b, 0x23, 0x21]) : TP.escpos.blocks(job.page, { mode: 0x30 })[0];
      return [send([0x1b, 0x40, 0x1b, 0x61, 1]), send(picture), send([0x1d, 0x0c])];
    }
    const perMm = Math.round(job.setup.dpi / 25.4);
    const mm = (dots) => Math.floor(dots / perMm);
    const lines = [
      `SIZE ${mm(job.page.width)} mm,${mm(job.page.height)} mm`,
      ...(job.speed === undefined ? [] : [`SPEED ${job.speed.toString(16).padStart(2, "0")}`]),
      ...(job.density === undefined ? [] : [`DENSITY ${job.density}`]),
      "CLS", "DIRECTION 0",
    ];
    return [
      send(ascii(lines.map((line) => `${line}\n`).join(""))),
      send(bitmap(job.page, { end: "\n", zlib, windowBits: 15 })),
      send(ascii("PRINT 1,1\n")),
    ];
  }

  // It says how wide it is and which commands it takes, so the catalogue values are only a fallback.
  class ElephSession extends Session {
    #asking = false;
    #answers = true;
    static fault = ([b0, b1, b2]) =>
      b0 & 0x20 ? "cover" : (b2 & 0x0c) === 0x0c ? "paper" : b1 & 0x40 ? "hot" : b1 & 0x08 ? "cutter" : null;

    receive(bytes) {
      const text = String.fromCharCode(...bytes);
      const at = this.#asking ? -1 : text.indexOf("err:");
      if (at >= 0 && bytes.length >= at + 8) this.link.report(ElephSession.fault(bytes.slice(at + 4)));
    }
    async #ask(question, length, ms) {
      if (!this.#answers) return null;
      this.#asking = true;
      const reply = await this.link.ask(question, (bytes) => bytes.length >= length, ms).finally(() => { this.#asking = false; });
      if (!reply) this.#answers = false; // a late answer would be taken for the next question's
      return reply;
    }
    async start() {
      const info = await this.#ask(ascii("\x1b##JXIG"), 116, 2000);
      const width = info && (info[8] | (info[9] << 8)), mode = info?.[11], perMm = [8, 12, 24][info?.[10]];
      if (!width || !perMm || (mode !== 1 && mode !== 2)) return undefined;
      const same = (n) => [[n, n, n], [n, n, n]];
      return {
        setup: {
          ...this.setup, dpi: Math.round(perMm * 25.4), escpos: mode === 1, compressed: info[22] === 1,
          speed: [info[14], info[14]], density: same(info[15]),
        },
        resize: (paper) => ({ ...paper, width, render: width - (paper.left ?? 0) }),
      };
    }
    async check() {
      this.link.report(null);
      const reply = await this.#ask([0x1d, 0x61, 0], 4, 500);
      if (reply) this.link.report(ElephSession.fault(startsWith(reply, ascii("err:")) && reply.length >= 8 ? reply.slice(4) : reply));
      this.link.raise();
    }
  }

  // ---- Astra: numbered frames

  const frame = (command, data, sequence) => join(0x64, command, sequence % 64, le16(data.length), data, 0, 0, 0, 0, 0x9b);
  const FORWARD = 2, SPECIAL = 3, BACK = 4;
  const distance = (command, dots, mode) => [command, mode === undefined ? le16(dots) : [mode, ...le16(dots)]];

  const s001Label = (type) => ({
    type, first: distance(SPECIAL, 800, 2), beforePicture: distance(FORWARD, 2), end: [distance(SPECIAL, 800, 1)],
  });
  const ASTRA = {
    s001: {
      head: 96, slice: 4, speed: 25, inset: 6, sequence: 0,
      papers: {
        plain: { type: 0, first: distance(BACK, 12), end: [distance(FORWARD, 52), distance(FORWARD, 12)] },
        tag: s001Label(1),
        black_tag: s001Label(2),
      },
    },
    xeasylabel_hp6_c: {
      head: 96, slice: 24, speed: 25, inset: 0, sequence: 1, crop: true, frames: true,
      papers: {
        plain: { first: distance(SPECIAL, 32, 0x12), end: [distance(SPECIAL, 32, 0x11), distance(FORWARD, 8)] },
        tag: { first: distance(SPECIAL, 800, 2), offset: -4, ratio: 1.03, end: [distance(SPECIAL, 800, 1)] },
      },
    },
  };

  function buildAstra(job) {
    const model = ASTRA[job.variant], paper = model.papers[job.paper.mode ?? "tag"];
    let sequence = model.sequence;
    const steps = [];
    const add = ([command, data]) => steps.push(send(frame(command, data, sequence++)));
    add([0x0a, [job.speed ?? model.speed]]);
    add([0x09, [job.density ?? 9]]);
    if (paper.type !== undefined) add([0x28, [1, paper.type]]);
    add(paper.first);
    if (paper.beforePicture) add(paper.beforePicture);

    const left = model.inset + Math.max(0, job.left);
    let page = raster.pad(job.page, { left, right: model.head - left - job.page.width });
    if (paper.offset !== undefined) {
      const top = job.paper.top ?? 0, f = Math.fround;
      page = raster.pad(page, { top: -top });
      const shift = Math.trunc(f(f(f(f(1 - f(paper.ratio)) * page.height) / 2) + paper.offset + top));
      if (shift > 0) add(distance(FORWARD, shift));
      else if (shift < 0) page = raster.pad(page, { top: -Math.min(-shift, page.height - 1) });
    }
    const { data, stride } = raster.pack(page.dots, page.width, page.height);
    for (let at = 0; at < data.length; at += stride * model.slice) add([0, data.subarray(at, at + stride * model.slice)]);
    paper.end.forEach(add);
    return steps;
  }

  class AstraSession extends Session {
    #bytes = new Uint8Array(0);
    #sequence = 0;
    #printing = false;
    #done = false;

    receive(bytes) {
      this.#bytes = join(this.#bytes, bytes);
      for (;;) {
        const at = this.#bytes.indexOf(0x64);
        this.#bytes = at < 0 ? new Uint8Array(0) : this.#bytes.slice(at);
        if (this.#bytes.length < 5) return;
        const length = (this.#bytes[3] | (this.#bytes[4] << 8)) + 10;
        if (length < 64 && this.#bytes.length < length) return;
        if (length >= 64 || this.#bytes[length - 1] !== 0x9b) { this.#bytes = this.#bytes.slice(1); continue; }
        this.#status(this.#bytes[1], this.#bytes.slice(5, length - 5));
        this.#bytes = this.#bytes.slice(length);
      }
    }
    #status(command, data) {
      if (![0x80, 0x81, 0xff].includes(command) || data.length < 7) return;
      const bits = data[2] | (data[3] << 8);
      const ending = command !== 0x80;
      if (bits & 8) { this.#done = false; if (ending) this.#printing = true; }
      else if (ending && (this.#printing || (command === 0x81 && this.setup.variant === "xeasylabel_hp6_c"))) this.#done = true;
      if (data.length >= 8) this.status = { battery: `${data[7]}%` };
      const cutter = this.setup.variant === "xeasylabel_hp6_c" && !(bits & 1);
      const fault = bits & 0x100 ? "cover" : bits & 0x800 ? "paper" : bits & 0x400 ? "hot" : bits & 0x200 ? "battery" : cutter ? "cutter" : null;
      if (fault || !this.link.guarded) this.link.report(fault);
    }
    #next() { return this.#sequence++ % 64; }
    async #query() {
      await this.link.ask(frame(0x10, [], this.#next()), (bytes) => bytes.length >= 17, 1000);
    }
    async start() {
      if (this.setup.variant === "xeasylabel_hp6_c") this.#sequence = 1;
      await this.#query();
    }
    async check() {
      if (this.link.fault) await this.#query();
      this.link.raise();
    }
    async run(steps) {
      this.#printing = this.#done = false;
      if (!ASTRA[this.setup.variant].frames) return super.run(steps);
      for (const { data } of steps) await this.link.send(frame(data[1], data.slice(5, -5), this.#next()));
    }
    async finish() {
      this.#done ||= Boolean(await this.link.wait(() => this.#done, 30_000));
      return this.#done;
    }
  }

  const uuid = (short) => `0000${short}-0000-1000-8000-00805f9b34fb`;
  TP.drivers.toprint_tspl = { build: buildToPrintP1, Session: TP.escpos.ToPrintSession, ble: { packet: 180, delay: 10 } };
  TP.drivers.eleph_tspl = {
    build: buildEleph, Session: ElephSession,
    ble: { service: uuid("18f0"), write: uuid("2af1"), notify: uuid("2af0"), packet: 20, delay: 30 },
  };
  TP.drivers.yk_astra_p1 = { build: buildAstra, Session: AstraSession, placesLeft: () => true, ble: { packet: 20, delay: 50, acknowledged: 180 } };
})();
