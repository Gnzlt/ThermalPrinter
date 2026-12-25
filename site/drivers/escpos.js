// Printers that speak ESC/POS: ordinary receipt printers, and ToPrint's label printers.
// ToPrint is ported from TiMini-Print, Copyright 2026 Daniel Banecki, Apache License 2.0; the receipt
// commands follow ESCPOS-ThermalPrinter-Android, Copyright 2019 Franck ALARY (DantSu), MIT License (see licences/).
// Changed: rewritten in JavaScript for the browser.
(() => {
  "use strict";
  const TP = globalThis.WebThermalPrint;
  const { raster } = TP;
  const { Session, hex, le16, be16, be32, join, send, sleep } = TP.core;

  // GS v 0 pictures, split so no block is taller than rows.
  function blocks({ dots, width, height }, { rows = 0xffff, mode = 0 } = {}) {
    const { data, stride } = raster.pack(dots, width, height);
    const out = [];
    for (let y = 0; y < height; y += rows) {
      const n = Math.min(rows, height - y);
      out.push(join([0x1d, 0x76, 0x30, mode], le16(stride), le16(n), data.subarray(y * stride, (y + n) * stride)));
    }
    return out;
  }

  // ESC * pictures: bands 24 dots high, sent column by column. The caller adds the line ending.
  function columns(dots, width, height) {
    const out = [];
    for (let top = 0; top < height; top += 24) {
      const band = new Uint8Array(5 + width * 3);
      band.set([0x1b, 0x2a, 33, ...le16(width)]);
      for (let x = 0; x < width; x++) {
        for (let y = top; y < Math.min(top + 24, height); y++) {
          if (dots[y * width + x]) band[5 + x * 3 + ((y - top) >> 3)] |= 0x80 >> ((y - top) & 7);
        }
      }
      out.push(band);
    }
    return out;
  }

  // A compressed picture with its size and length in front.
  function compressed({ dots, width, height }, command) {
    const { data, stride } = raster.pack(dots, width, height);
    const small = TP.zlib.deflate(data);
    return join(command, be16(stride), be16(height), be32(small.length), small);
  }

  // ---- Ordinary receipt printers

  const CUT = [0x1d, 0x56, 0x42, 0x00];

  function buildReceipt(job) {
    const { dots, width, height } = job.page;
    const picture = job.variant === "columns"
      ? [send([0x1b, 0x33, 24]), ...columns(dots, width, height).map((band) => send(join(band, 0x0a), { row: true })), send([0x1b, 0x32])]
      : blocks(job.page, { rows: 128 }).map((block) => send(block, { row: true }));
    return [
      send([0x1b, 0x40]),
      ...picture,
      send([0x1b, 0x64, job.paper.mode === "cut" ? 1 : 4]),
      ...(job.paper.mode === "cut" ? [send(CUT)] : []),
    ];
  }

  // Many cheap ones never answer, so silence isn't a fault.
  class ReceiptSession extends Session {
    #answers = false;
    static valid = (b) => (b & 0x93) === 0x12; // the bits every DLE EOT answer has in common

    async #status(kind) {
      const reply = await this.link.ask([0x10, 0x04, kind], (bytes) => bytes.some(ReceiptSession.valid), 300);
      return reply?.find(ReceiptSession.valid);
    }
    async check() {
      this.link.report(null);
      this.link.raise();
      const offline = await this.#status(2);
      this.#answers = offline !== undefined;
      if (!this.#answers) return;
      if (offline & 0x04) this.link.report("cover");
      else if (offline & 0x20) this.link.report("paper");
      else if ((await this.#status(4)) & 0x60) this.link.report("paper");
      this.link.raise();
    }
    // GS r 1 is answered in turn, so its answer means everything before it has been handled.
    async finish() {
      if (!this.#answers) return undefined;
      return Boolean(await this.link.ask([0x1d, 0x72, 1], (b) => b.length > 0, 60_000));
    }
  }

  // ---- ToPrint

  const mediaType = (job) => join(hex("10FF1003"), { plain: 1, tag: 2, black_tag: 3 }[job.paper.mode ?? "tag"]);

  function buildToPrint(job) {
    return [
      send(mediaType(job)),
      send(join(hex("10FFFE01"), new Uint8Array(12), [0x1b, 0x61, 1], ...blocks(job.page), [0x1d, 0x0c], hex("10FFFE4510FF1000"), job.density ?? 1)),
    ];
  }

  // It reports its state one byte at a time without being asked. AA starts a two-byte mode report.
  class ToPrintSession extends Session {
    #skip = false;
    #heard = 0;
    receive(bytes) {
      for (const b of bytes) {
        if (this.#skip) { this.#skip = false; continue; }
        if (b === 0xaa) { this.#skip = true; continue; }
        this.#heard = b;
        if ((b & 5) === 5) this.link.report("battery");
        else if (b & 1) this.link.report("paper");
        else if (b & 2) this.link.report("cover");
        else if (!this.link.guarded) this.link.report(null);
      }
    }
    async finish() {
      await this.link.wait(() => false, 500); // a fault usually shows up at the end of the page
      for (let i = 0; i < 60 && this.#heard & 0x20; i++) {
        await this.link.wait(() => !(this.#heard & 0x20), 500);
      }
    }
  }

  // ---- Printers that speak the YHK language but don't answer its questions. The usual driver is yhk.js.

  const buildInstaPrint = (job) => [
    send([0x1b, 0x40, 0x1d, 0x49, 0xf0, job.density ?? 15]),
    ...blocks(job.page).map((block) => send(block)),
    send([0x0a, 0x0a, 0x0a, 0x0a]),
  ];

  TP.escpos = { blocks, columns, compressed, mediaType };
  TP.drivers.receipt = { build: buildReceipt, Session: ReceiptSession, canStop: true, ble: { packet: 180, delay: 20 } };
  TP.drivers.toprint_hprt_esc = { build: buildToPrint, Session: ToPrintSession, ble: { packet: 180, delay: 10 } };
  TP.escpos.ToPrintSession = ToPrintSession;
  TP.drivers.instaprint_core = { build: buildInstaPrint, ble: { packet: 180, delay: 70 } };
})();
