// The "cat printer" families: GB, GT, MX, X and the many brands that share their commands.
// Ported from TiMini-Print, Copyright 2026 Daniel Banecki, Apache License 2.0 (see licences/).
// Changed: rewritten in JavaScript for the browser, black and white only, one page per job.
(() => {
  "use strict";
  const TP = globalThis.WebThermalPrint;
  const { raster } = TP;
  const { Session, PrinterError, hex, le16, join, sleep, send, startsWith } = TP.core;

  // ---- Packets: prefix, command, flag, length, data, checksum, FF

  const PREFIX = { tiny: [0x51, 0x78], tiny_prefixed: [0x12, 0x51, 0x78], v5g: [0x51, 0x78], v5x: [0x22, 0x21], v5c: [0x56, 0x88] };

  const CRC = Uint8Array.from({ length: 256 }, (_, n) => {
    for (let i = 0; i < 8; i++) n = n & 0x80 ? (n << 1) ^ 0x07 : n << 1;
    return n;
  });
  const crc8 = (bytes) => bytes.reduce((crc, b) => CRC[crc ^ b], 0);
  const packer = (family) => (command, data) =>
    join(PREFIX[family], command, 0, le16(data.length), data, crc8(data), 0xff);

  // Finds packets in a stream that may arrive split or joined.
  class PacketReader {
    #prefix;
    #bytes = new Uint8Array(0);
    constructor(prefix) { this.#prefix = prefix; }
    push(bytes) {
      this.#bytes = join(this.#bytes, bytes);
      const packets = [], head = this.#prefix.length;
      let at = 0;
      while (at + head + 6 <= this.#bytes.length) {
        const rest = this.#bytes.subarray(at);
        const end = head + 4 + (rest[head + 2] | (rest[head + 3] << 8)) + 2;
        if (!startsWith(rest, this.#prefix)) { at++; continue; }
        if (rest.length < end) {
          if (end > 4096) { at++; continue; } // a false start, not a packet still on its way
          break;
        }
        const data = rest.slice(head + 4, end - 2);
        if (rest[end - 1] !== 0xff || rest[end - 2] !== crc8(data)) { at++; continue; }
        packets.push({ command: rest[head], flag: rest[head + 1], data });
        at += end;
      }
      this.#bytes = this.#bytes.slice(at);
      return packets;
    }
  }

  // ---- Tiny: one packet per row, run-length coded when that's shorter

  function runLengths(row) {
    const out = [];
    for (let x = 0; x < row.length;) {
      const color = row[x];
      let n = 1;
      while (x + n < row.length && row[x + n] === color && n < 127) n++;
      out.push((color << 7) | n);
      x += n;
    }
    return out;
  }

  function rowSteps(job, pack, speedEvery) {
    const page = raster.pad(job.page, { left: job.left });
    const { data, stride } = raster.pack(page.dots, page.width, page.height);
    const rows = job.setup.a4xii ? data : raster.flipBits(data);
    const steps = [];
    for (let y = 0; y < page.height; y++) {
      const runs = job.encoding === "tiny_rle" && runLengths(page.dots.subarray(y * page.width, (y + 1) * page.width));
      steps.push(send(runs && runs.length <= stride ? pack(0xbf, runs) : pack(0xa2, rows.subarray(y * stride, (y + 1) * stride)), { row: true }));
      if (speedEvery && (y + 1) % speedEvery === 0) steps.push(send(pack(0xbd, [job.speed & 255]), { row: true }));
    }
    return steps;
  }

  const sheetHeight = (job) => job.paper.maxHeight || (job.setup.dpi === 300 ? 3800 : 2400);

  // The A4 members feed by an exact number of dots, checking for the black mark.
  function tailFeed(job) {
    if (job.paper.mode === "a4_sheet") return job.setup.a4xii ? 500 : sheetHeight(job) - job.page.height;
    return job.setup.a4xii ? 100 : job.feeds * (job.setup.dpi === 300 ? 72 : 48);
  }

  function buildTiny(job) {
    const { setup, variant } = job;
    const pack = packer(setup.family);
    if (variant?.startsWith("esc_star")) return buildEscStar(job, pack);
    const own = variant === "line_eight" || variant === "professional";
    const feed = tailFeed(job);
    const paper = pack(0xa1, [setup.dpi === 300 ? 0x48 : 0x30, 0]);
    return [
      ...(variant === "professional" ? [send(pack(0xa6, [5]))] : []),
      send(pack(0xa4, [0x30 + job.level])),
      ...(job.energy > 0 ? [send(pack(0xaf, le16(job.energy)))] : []),
      send(pack(0xbe, [job.text ? 1 : 0])),
      send(pack(0xbd, [job.speed & 255])),
      ...rowSteps(job, pack, variant === "professional" ? 0 : 200),
      ...(own
        ? [send(pack(feed < 0 ? 0xa0 : 0xa1, [...le16(Math.abs(feed)), 0x11]))]
        : [send(pack(0xbd, [FEED_PADDING])), ...Array.from({ length: job.feeds }, () => send(paper)), send(pack(0xbd, [FEED_PADDING]))]),
      send(pack(0xa3, [0])),
    ];
  }
  const FEED_PADDING = 12;

  // A few members print columns with ESC *, 24 dots high at a time.
  function buildEscStar(job, pack) {
    const { dots, width, height } = job.page;
    let feed = job.setup.dpi === 300 ? 4 : 3;
    if (job.variant === "esc_star_eight" && job.paper.mode === "a4_sheet") {
      const sheet = sheetHeight(job);
      feed = height < sheet ? Math.floor((sheet - height) / 24) : job.setup.oneLength;
    }
    const feeds = [];
    for (; feed > 0; feed -= 255) feeds.push(send([0x1b, 0x64, Math.min(feed, 255)]));
    const energy = job.energy > 255 ? job.energy >> 8 : Math.max(0, job.energy);
    return [
      send([0x1b, 0x40, 0x12, 0x23, energy]),
      send(pack(0xbe, [job.text ? 1 : 0])),
      ...TP.escpos.columns(dots, width, height).map((band) => send(join(band, [0x1b, 0x33, 0, 0x0a]), { row: true })),
      ...feeds,
      send(pack(0xa3, [0])),
    ];
  }

  class TinySession extends Session {
    #reader = new PacketReader(PREFIX.tiny);
    receive(bytes) {
      for (const { command, flag, data } of this.#reader.push(bytes)) {
        if (command === 0xae && flag === 1 && data.length === 1) {
          if (data[0] === 0x10) this.link.pause(true);
          else if (data[0] === 0) this.link.pause(false);
        }
      }
    }
  }

  // Fault codes the newer firmwares share
  const faultOf = (code) => ({ 1: "paper", 9: "paper", 4: "hot", 8: "battery" })[code];

  // ---- V5G: like Tiny with its own density command and a fixed envelope around the picture

  function buildV5g(job) {
    const pack = packer("v5g");
    const status = pack(0xa3, [0]);
    const { data, stride } = packedLsb(job.page);
    return [
      ...(job.density ? [send(pack(0xf2, [1, Math.max(1, Math.min(200, job.density))]))] : []),
      send(status),
      send(pack(0xa4, [0x30 + job.level])),
      send(pack(0xa6, hex("AA551738445F5F5F44382C"))),
      ...(job.energy > 0 ? [send(pack(0xaf, le16(job.energy)))] : []),
      send(pack(0xbe, [0])),
      send(pack(0xbd, [0x0a])),
      ...Array.from({ length: job.page.height }, (_, y) => send(pack(0xa2, data.subarray(y * stride, (y + 1) * stride)), { row: true })),
      send(pack(0xbd, [0x19])),
      ...Array.from({ length: job.feeds }, () => send(pack(0xa1, [job.setup.dpi === 300 ? 0x48 : 0x30, 0]))),
      send(pack(0xa6, hex("AA55170000000000000017"))),
      send(status),
      send(status),
    ];
  }

  function packedLsb({ dots, width, height }) {
    const packed = raster.pack(dots, width, height);
    return { ...packed, data: raster.flipBits(packed.data) };
  }

  // Lower the density while the head is warm, as each control scheme does.
  function v5gDensity(control, value, [low, middle], temperature, { afterHeat, last }) {
    if (control === "mx06" && afterHeat) return Math.max(70, Math.min(last > 0 ? Math.min(last, value) : value, 150) - 20);
    if (temperature < 50) return value;
    const from = (limit, target) => (value >= limit ? target : value);
    if (control === "pd01") {
      if (temperature < 55) return from(middle, middle - 10);
      if (temperature < 60) return from(middle, middle - 20);
      if (temperature < 70) return from(low, low);
      return temperature < 75 ? 90 : 80;
    }
    if (control === "mx10") {
      if (temperature < 55) return from(middle, middle - 20);
      if (temperature < 60) return from(low, low - 10);
      if (temperature < 65) return from(low, low - 30);
      if (temperature < 70) return from(low, low - 55);
      if (temperature < 75) return 80;
    }
    return value;
  }

  // Which of the image and text levels this density came from.
  function nearestLevels([image, text], value) {
    const distance = (levels) => Math.min(...levels.map((level) => Math.abs(level - value)));
    return distance(text) < distance(image) ? text : image;
  }

  class V5gSession extends Session {
    #reader = new PacketReader(PREFIX.v5g);
    #temperature = -1;
    #beenHot = false;
    #finishedAt = 0;
    #lastDensity = 0;

    receive(bytes) {
      for (const { command, data } of this.#reader.push(bytes)) {
        if (command === 0xa3 && data.length) {
          if (faultOf(data[0])) this.link.report(faultOf(data[0]));
          else if (data[0] === 0 && !this.link.guarded) this.link.report(null);
          if (data[0] === 4) this.#beenHot = true;
        } else if (command === 0xd2) {
          this.#beenHot = true;
        } else if (command === 0xd3 && data.length) {
          const before = this.#temperature;
          this.#temperature = data[0] === 0xff ? -1 : data[0];
          const cooled = before >= 0 && this.#temperature < before && this.#temperature <= 60;
          if (this.setup.control === "pd01" && !this.link.guarded && (this.#temperature === -1 || cooled)) {
            this.link.send(packer("v5g")(0xf2, [1, 120])).catch(() => {});
          }
        } else if (command === 0xae && data.length === 1) {
          if (data[0] === 0x10) this.link.pause(true);
          else if (data[0] === 0) this.link.pause(false);
        }
      }
    }
    async start() {
      await this.link.send(hex("5178A30001000000FF"));
      await this.link.ask(hex("5178D30001000000FF"), (b) => startsWith(b, [0x51, 0x78, 0xd3]), 400);
    }
    async check() {
      // A fault is only cleared by a fresh "all fine", so ask again.
      if (this.link.fault) await this.link.ask(hex("5178A30001000000FF"), (b) => startsWith(b, [0x51, 0x78, 0xa3]), 1000);
      this.link.raise();
    }
    adjust(job) {
      const { control, density } = this.setup;
      if (!control || !job.density) return job;
      const value = v5gDensity(control, job.density, nearestLevels(density, job.density), this.#temperature, {
        afterHeat: this.#beenHot && Date.now() - this.#finishedAt < 50_000,
        last: this.#lastDensity,
      });
      this.#lastDensity = value;
      return { ...job, density: value };
    }
    async finish() { this.#finishedAt = Date.now(); }
  }

  // ---- V5X (MXW01 and similar): commands on one channel, bare rows on another

  const V5X_FINAL = hex("2221AD000100000000");
  const V5X_PAUSE = ["AA01", "5178AE0101001070FF", "2221A800010020E0FF", "2221AE0101001070FF", "2221AE0001000000"].map(hex);
  const V5X_RESUME = ["AA00", "5178AE0101000000FF", "2221A80001003090FF", "2221AE0101000000FF", "2221AE0001001000"].map(hex);
  const V5X_DENSITY = [0x58, 0x5a, 0x5d, 0x5f, 0x62];
  const among = (list, bytes) => list.some((p) => p.length === bytes.length && startsWith(bytes, p));

  function buildV5x(job) {
    const { data } = packedLsb(job.page);
    const density = job.v5xDensity ?? V5X_DENSITY[job.level - 1];
    return [
      send(packer("v5x")(0xa2, [density]), { is: "density", density }),
      // This one ends in a plain zero instead of a checksum and FF.
      send(join(hex("2221A9000400"), le16(job.page.height), 0x30, job.paper.mode === "tag" ? 1 : 0, 0, 0), { is: "start" }),
      send(data, { is: "bulk" }),
      send(V5X_FINAL),
    ];
  }

  // Above 60 degrees the density limit depends on the kind of head and how black the page is.
  function v5xDensity(density, temperature, head, coverage) {
    if (temperature <= 60) return density;
    const band = coverage <= 0.4 ? 0 : coverage < 0.5 ? 1 : coverage < 0.7 ? 2 : 3;
    const limits = head === "gaoya"
      ? temperature < 65 ? [48, 15, 15, 10] : temperature < 70 ? [36, 9, 5, 5] : [22, 5, 3, 3]
      : temperature <= 65 ? [60, 50, 50, 30] : temperature <= 70 ? [50, 40, 40, 20] : [40, 30, 30, 10];
    return Math.min(density, limits[band]);
  }

  // Some units ask the app to prove itself: they send ten bytes and expect them signed.
  async function v5xSignature(challenge, milliseconds) {
    const tail = milliseconds % 10000, t0 = Math.floor(tail / 100), t1 = tail % 100;
    const mask = [0xa9, t1, 0xd3, 0x03, 0x78, 0xb6, 0x15, t0, 0xea, 0x82];
    const two = (n) => n.toString(16).padStart(2, "0");
    const message = Array.from(challenge, (b, i) => two(b ^ mask[i])).join("").toUpperCase();
    const secret = `93${two(t0)}e8ae5e93d79683dcaf9e${two(t1)}3ede35`;
    const key = await crypto.subtle.importKey("raw", TP.core.ascii(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, TP.core.ascii(message)));
    return join(hex("2221B3002200"), digest[0], t1, digest.slice(1, 29), t0, digest.slice(29), 0, 0xff);
  }

  class V5xSession extends Session {
    #head = "gaoya";
    #temperature = 0;
    #density = null;
    #poll = null;
    #idle = false;

    // Replies come one per notification and some lack the usual ending, so they aren't reassembled.
    static read(bytes) {
      if (bytes.length < 3 || !startsWith(bytes, PREFIX.v5x)) return null;
      const length = bytes[4] | (bytes[5] << 8);
      const data = bytes.length >= 6 + length ? bytes.slice(6, 6 + length) : null;
      return { command: bytes[2], data };
    }

    receive(bytes) {
      if (among(V5X_PAUSE, bytes)) { this.link.pause(true); return; }
      if (among(V5X_RESUME, bytes)) { this.link.pause(false); return; }
      const { command, data } = V5xSession.read(bytes) ?? {};
      const reply = (packet, ms = 0) => sleep(ms).then(() => this.link.send(packet)).catch(() => {});
      if (command === 0xa1 && data?.length >= 8) {
        this.#temperature = data[4];
        this.#idle = data[0] === 0;
        if (data[3] <= 100) this.status = { battery: `${data[3]}%` };
        if (data[6] === 1) this.link.report(faultOf(data[7]) ?? "unknown");
        else if (!this.link.guarded) this.link.report(null);
      } else if (command === 0xa6) {
        reply(hex("2221A70000000000"));
      } else if (command === 0xb0 && data?.length) {
        this.#head = { 1: "gaoya", 255: "weishibie" }[data[0]] ?? "diya";
      } else if (command === 0xb1 && data?.length) {
        const firmware = String.fromCharCode(...data).replace(/\0+$/, "");
        if (firmware) this.#head = { 2: "gaoya", 1: "diya" }[firmware.at(-1)] ?? "weishibie";
      } else if (command === 0xb2) {
        this.#poll ??= reply(hex("2221A300020000000000"), 700).finally(() => { this.#poll = null; });
      } else if (command === 0xb3 && data?.length >= 10) {
        v5xSignature(data.slice(0, 10), Date.now()).then((packet) => this.link.send(packet)).catch(() => {});
      }
    }
    async start() {
      await sleep(200);
      await this.link.ask(hex("2221B10001000000FF"), (b) => V5xSession.read(b)?.command === 0xb1, 400);
    }
    async check() {
      if (this.link.fault) await this.link.ask(hex("2221A300020000000000"), (b) => b.length > 0, 1500);
      this.link.raise();
    }
    adjust(job) {
      let black = 0;
      for (const dot of job.page.dots) black += dot;
      const coverage = black / job.page.dots.length;
      return { ...job, coverage, v5xDensity: v5xDensity(V5X_DENSITY[job.level - 1], this.#temperature, this.#head, coverage) };
    }
    build(job) {
      this.settle = this.#head === "gaoya" && job.coverage > 0.4 ? 200 : 60;
      return super.build(job);
    }
    async run(steps) {
      this.#idle = false;
      let settle = this.settle === 200 ? 200 : 0;
      for (const step of steps) {
        if (step.is === "density") {
          if (step.density === this.#density) continue; // resending it unchanged upsets some firmwares
          await this.link.send(step.data);
          this.#density = step.density;
          settle = this.settle;
        } else if (step.is === "start") {
          await sleep(settle);
          await this.#begin(step.data);
        } else {
          await this.link.send(step.data, { bulk: step.is === "bulk" });
        }
      }
    }
    // The printer answers 0 to accept the page, or 1 while it's still busy with the last one.
    async #begin(packet) {
      for (const until = Date.now() + 60_000; Date.now() < until; await sleep(400)) {
        const reply = await this.link.ask(packet, (b) => V5xSession.read(b)?.command === 0xa9, 3000);
        if (!reply) throw new PrinterError("silent");
        const status = V5xSession.read(reply).data?.[0] ?? reply.at(-2);
        if (status === 0) return;
        if (status !== 1) throw new PrinterError("refused");
      }
      throw new PrinterError("busy");
    }
    // It reports its state while printing. Idle, or three quiet seconds, means it's done.
    async finish() {
      if (this.#idle) return true;
      for (const until = Date.now() + 60_000; Date.now() < until;) {
        const reply = await this.link.wait((b) => this.#idle || V5xSession.read(b)?.command === 0xa1, 3000);
        if (this.#idle) return true;
        if (!reply) return undefined;
        if (V5xSession.read(reply).data?.[0] === 0) return true;
      }
      return false;
    }
  }

  // ---- V5C

  const V5C_STATUS = hex("5688A10001000000FF");

  function buildV5c(job) {
    const pack = packer("v5c");
    const { data, stride } = packedLsb(job.page);
    return [
      send(pack(0xa2, [job.level <= 2 ? 1 : job.level >= 4 ? 3 : 2, 1])),
      send(hex("5688A30001000101FF")),
      ...Array.from({ length: job.page.height }, (_, y) => send(pack(0xa4, data.subarray(y * stride, (y + 1) * stride)), { row: true })),
      send(pack(0xa6, [0x30, 0])),
      send(V5C_STATUS),
    ];
  }

  class V5cSession extends Session {
    #reader = new PacketReader(PREFIX.v5c);
    #maxRows = 800 * 3;
    #done = false;

    receive(bytes) {
      for (const { command, flag, data } of this.#reader.push(bytes)) {
        if (command === 0xa7 && flag === 1 && data.length === 1) {
          if (data[0] === 1) this.link.pause(true);
          else if (data[0] === 0) this.link.pause(false);
        } else if (command === 0xaa && data.length >= 4) {
          const rows = data[2] | (data[3] << 8);
          if (rows) this.#maxRows = rows * 3;
        } else if (command === 0xa1 && data.length) {
          const code = data[0];
          if (code === 0) this.#done = true;
          if ([0, 0x80, 0x10, 0x11].includes(code)) { if (!this.link.guarded) this.link.report(null); }
          else this.link.report({ 1: "paper", 2: "paper", 3: "paper", 4: "hot", 8: "battery" }[code] ?? "unknown");
        }
      }
    }
    async start() {
      await sleep(600);
      await this.link.ask(hex("5688AA0001000000FF"), (b) => startsWith(b, [0x56, 0x88, 0xaa]), 400);
    }
    async check() {
      if (this.link.fault) await this.link.ask(V5C_STATUS, (b) => startsWith(b, [0x56, 0x88, 0xa1]), 1000);
      this.link.raise();
    }
    build(job) {
      if (job.page.height > this.#maxRows) {
        throw new PrinterError("long", `This printer takes at most ${Math.floor(this.#maxRows / 80)} cm at a time. Make the print shorter.`);
      }
      this.#done = false;
      return super.build(job);
    }
    async finish() {
      this.#done ||= Boolean(await this.link.wait(() => this.#done, 60_000));
      return this.#done;
    }
  }

  // ---- Registration. ble says how each family wants its packets; see transports.js.

  const uuid = (short) => `0000${short}-0000-1000-8000-00805f9b34fb`;
  const tiny = { build: buildTiny, Session: TinySession, canStop: true, placesLeft: () => true, ble: { packet: 512, delay: 50 } };
  TP.drivers.tiny = tiny;
  TP.drivers.tiny_prefixed = tiny;
  TP.drivers.v5g = { build: buildV5g, Session: V5gSession, canStop: true, ble: { packet: 448, delay: 30 } };
  TP.drivers.v5c = { build: buildV5c, Session: V5cSession, canStop: true, ble: { packet: 20, delay: 50 } };
  TP.drivers.v5x = {
    build: buildV5x, Session: V5xSession,
    ble: { service: uuid("ae30"), notify: uuid("ae02"), bulk: uuid("ae03"), packet: 20, delay: 50, bulkPacket: 480, bulkDelay: 30 },
  };
  TP.cat = { PacketReader, crc8, v5gDensity, nearestLevels, v5xDensity, v5xSignature };
})();
