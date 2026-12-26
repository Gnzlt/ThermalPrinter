// Simulated-printer tests for every family's Session, plus zlib 1 KB window and raster.rotate checks.
import test from "node:test";
import assert from "node:assert/strict";
import { inflateSync } from "node:zlib";
import "./load.mjs";

const { raster, core, catalog, cat, pocket, zlib } = globalThis.WebThermalPrint;
const { Printer, hex, join, startsWith, be16 } = core;

// Minimal simulated transport that calls gate(size) before every chunk, just like real transports.
class SimTransport {
  constructor({ kind = "Bluetooth", name = "Sim", chunk = 64, onSend = () => {} } = {}) {
    Object.assign(this, { kind, name, chunk, onSend });
    this.gate = null;
    this.onData = null;
    this.onClose = null;
    this.sent = [];
    this.bulkSent = [];
    this.closed = false;
  }
  async send(bytes, { bulk = false } = {}) {
    for (let offset = 0; offset < bytes.length;) {
      const want = Math.min(this.chunk, bytes.length - offset);
      const allowed = this.gate ? await this.gate(want) : want;
      const slice = bytes.slice(offset, offset + allowed);
      if (bulk) this.bulkSent.push(slice);
      else this.sent.push(slice);
      await this.onSend(slice, { bulk, transport: this });
      offset += allowed;
    }
  }
  emit(bytes, channel = "") {
    if (this.closed) return;
    const data = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
    setTimeout(() => { if (!this.closed) this.onData?.(data, channel); }, 0);
  }
  emitNow(bytes, channel = "") {
    if (this.closed) return;
    const data = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
    this.onData?.(data, channel);
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.onClose?.();
  }
}

function samplePage(width = 384, height = 24) {
  const dots = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if ((x + y) % 7 === 0) dots[y * width + x] = 1;
    }
  }
  return { dots, width, height };
}

// ---- zlib 1 KB window and raster.rotate

test("zlib.deflate inflates with Node zlib at a 1 KB window (windowBits=10)", () => {
  const cases = [
    new Uint8Array(0),
    new Uint8Array(4096),
    new Uint8Array(4096).fill(0xff),
    Uint8Array.from({ length: 8000 }, (_, i) => (i % 48 < 4 ? 0xaa : 0)),
    Uint8Array.from({ length: 12000 }, (_, i) => (i * 73 + (i >> 3) * 19) & 255),
    Uint8Array.from({ length: 206 * 200 }, (_, i) => ((i * 31) ^ (i >> 5)) & (i % 9 === 0 ? 255 : 0)),
  ];
  for (const input of cases) {
    const deflated = zlib.deflate(input, { windowBits: 10 });
    const inflated = inflateSync(deflated, { windowBits: 10 });
    assert.deepEqual(new Uint8Array(inflated), input);
  }
  const big = Uint8Array.from({ length: 6000 }, (_, i) => (i * 13) & 255);
  assert.deepEqual(new Uint8Array(inflateSync(zlib.deflate(big, { windowBits: 15 }), { windowBits: 15 })), big);
});

test("raster.rotate matches Pillow clockwise rotations (including 270 for sideways labels)", () => {
  // 4x2 grid: top-left (0,0)=1, top-right (3,0)=0, bottom-left (0,1)=0, bottom-right (3,1)=1
  const page = { dots: Uint8Array.from([1, 0, 0, 0, 0, 0, 0, 1]), width: 4, height: 2 };
  // 270 CW (= 90 CCW): 2x4 grid; (0,0)->(0,3), (3,1)->(1,0)
  const r270 = raster.rotate(page, 270);
  assert.equal(r270.width, 2);
  assert.equal(r270.height, 4);
  assert.deepEqual([...r270.dots], [0, 1, 0, 0, 0, 0, 1, 0]);
  // 90 CW then 270 CW returns original
  assert.deepEqual(raster.rotate(raster.rotate(page, 90), 270), page);
  // 180 twice returns original
  assert.deepEqual(raster.rotate(raster.rotate(page, 180), 180), page);
});

// ---- YHK (through core.Printer / YhkSession)

test("yhk session: check, battery, print, out of paper, stop and lost connection", async () => {
  const model = catalog.getModel("yhk");
  const setup = { ...model.setup, timing: { reply: 100, band: 200 } };
  let errorByte = 0;
  let bands = 0;
  const sim = new SimTransport({
    chunk: 512,
    onSend(bytes) {
      if (bytes.length === 3 && bytes[0] === 0x1d && bytes[1] === 0x67) {
        sim.emit(core.ascii(`err:${String.fromCharCode(errorByte)}.`));
        return;
      }
      // Status query at the end of check or a band
      if (bytes.length >= 3 && bytes.at(-3) === 0x1e && bytes.at(-2) === 0x47 && bytes.at(-1) === 0x03) {
        if (bytes.length > 3) bands++;
        sim.emit(core.ascii("HV=V1.0A,SV=V1.01,VOLT=4122mv,DPI=384,"));
      }
    },
  });
  const printer = new Printer(sim, setup, model.papers);
  await printer.start();
  await printer.check();
  assert.equal(printer.status.battery, "nearly full");
  const confirmed = await printer.print(samplePage(384, 250), { paper: model.defaultPaper, level: 3 });
  assert.equal(confirmed, true);
  assert.equal(bands, 3);

  // Out of paper
  errorByte = 2;
  await assert.rejects(printer.print(samplePage(384, 20), { paper: model.defaultPaper }), { code: "paper" });
  errorByte = 0;

  // Stop mid-job
  const stop = new AbortController();
  let seen = 0;
  const slowSim = new SimTransport({
    chunk: 512,
    async onSend(bytes) {
      if (bytes.length === 3 && bytes[0] === 0x1d && bytes[1] === 0x67) { slowSim.emit(core.ascii("err:\x00.")); return; }
      if (bytes.length >= 3 && bytes.at(-3) === 0x1e && bytes.at(-2) === 0x47) {
        if (bytes.length > 3 && ++seen === 1) stop.abort();
        setTimeout(() => slowSim.emit(core.ascii("HV=V1.0A,SV=V1.01,VOLT=4122mv,DPI=384,")), 15);
      }
    },
  });
  await assert.rejects(
    new Printer(slowSim, setup, model.papers).print(samplePage(384, 600), { paper: model.defaultPaper, signal: stop.signal }),
    { code: "cancelled" },
  );

  // Lost connection
  const dropSim = new SimTransport({
    chunk: 512,
    onSend(bytes) {
      if (bytes.length === 3 && bytes[0] === 0x1d && bytes[1] === 0x67) dropSim.emit(core.ascii("err:\x00."));
      else if (bytes.length === 3 && bytes[0] === 0x1e) dropSim.emit(core.ascii("HV=V1.0A,SV=V1.01,VOLT=4122mv,DPI=384,"));
      else setTimeout(() => dropSim.close(), 10);
    },
  });
  await assert.rejects(
    new Printer(dropSim, setup, model.papers).print(samplePage(384, 250), { paper: model.defaultPaper }),
    { code: "lost" },
  );
});

test("yhk battery: a rough level from the voltage, and readings taken while printing don't count", async () => {
  const model = catalog.getModel("yhk");
  let resting = 4122, printing = 3400;
  const sim = new SimTransport({
    chunk: 512,
    onSend(bytes) {
      if (bytes.length === 3 && bytes[0] === 0x1d) sim.emit(core.ascii("err:\x00."));
      else if (bytes.at(-3) === 0x1e) sim.emit(core.ascii(`HV=V1.0A,SV=V1.01,VOLT=${bytes.length > 3 ? printing : resting}mv,DPI=384,`));
    },
  });
  const printer = new Printer(sim, { ...model.setup, timing: { reply: 100, band: 200 } }, model.papers);
  const level = async (millivolts) => { resting = millivolts; await printer.check(); return [printer.status.charge, printer.status.battery]; };
  assert.deepEqual(await level(4000), [100, "nearly full"]);
  assert.deepEqual(await level(3999), [75, "about three quarters"]);
  assert.deepEqual(await level(3800), [50, "about half"]);
  assert.deepEqual(await level(3650), [20, "low"]);
  assert.deepEqual(await level(3300), [5, "very low"]);
  assert.deepEqual(await level(7260), [20, "low"]); // two cells

  resting = 4100;
  await printer.print(samplePage(384, 250), { paper: model.defaultPaper });
  assert.deepEqual([printer.status.millivolts, printer.status.charge], [3400, 100]);
  assert.equal((await level(3800))[0], 50);
});

// ---- Several prints in a row

// A YHK printer that answers everything. onBand(n) runs when band n of the whole run has arrived.
function yhkRun({ onBand = () => {} } = {}) {
  const model = catalog.getModel("yhk");
  const state = { error: 0, bands: 0 };
  const sim = new SimTransport({
    chunk: 512,
    onSend(bytes) {
      if (bytes.length === 3 && bytes[0] === 0x1d && bytes[1] === 0x67) sim.emit(core.ascii(`err:${String.fromCharCode(state.error)}.`));
      else if (bytes.at(-3) === 0x1e && bytes.at(-2) === 0x47 && bytes.at(-1) === 0x03) {
        if (bytes.length > 3) onBand(++state.bands, state, sim);
        sim.emit(core.ascii("HV=V1.0A,SV=V1.01,VOLT=4122mv,DPI=384,"));
      }
    },
  });
  const printer = new Printer(sim, { ...model.setup, timing: { reply: 100, band: 200 } }, model.papers);
  const run = (count, options) => printer.printAll(count, () => samplePage(384, 20), { paper: model.defaultPaper, ...options });
  return { sim, printer, run, state };
}

test("a run of prints sends each page in turn and reports progress over all of them", async () => {
  const { sim, run, state } = yhkRun();
  const started = [], progress = [];
  assert.equal(await run(3, { onStart: (i) => started.push(i), onProgress: (done) => progress.push(done) }), true);
  assert.deepEqual([started, state.bands], [[0, 1, 2], 3]);
  assert.equal(progress.at(-1), 1);
  assert.deepEqual(progress, [...progress].sort((a, b) => a - b));

  const once = yhkRun();
  await once.printer.print(samplePage(384, 20), { paper: catalog.getModel("yhk").defaultPaper });
  const bytes = (transport) => join(...transport.sent).length;
  assert.equal(bytes(sim), bytes(once.sim) * 3, "three copies are three ordinary prints");
});

test("stop, out of paper and a lost connection end the run and say how many came out", async () => {
  const stop = new AbortController();
  const stopped = yhkRun({ onBand: (n) => { if (n === 2) stop.abort(); } });
  await assert.rejects(stopped.run(5, { signal: stop.signal }), (error) => error.code === "cancelled" && error.printed <= 2);
  assert.equal(stopped.state.bands, 2);

  const empty = yhkRun({ onBand: (n, state) => { if (n === 3) state.error = 2; } });
  await assert.rejects(empty.run(5), (error) => error.code === "paper" && [2, 3].includes(error.printed));
  assert.ok(empty.state.bands <= 3);

  const lost = yhkRun({ onBand: (n, state, sim) => { if (n === 2) sim.close(); } });
  await assert.rejects(lost.run(5), (error) => error.code === "lost" && error.printed === 1);
});

test("printers that never confirm get time to finish each page, and can still be stopped", async () => {
  const model = catalog.getModel("receipt_58"), options = { paper: model.papers[0] };
  const silent = () => new Printer(new SimTransport(), model.setup, model.papers);
  const began = [];
  assert.equal(await silent().printAll(3, () => samplePage(384, 20), { ...options, seconds: () => 0.6, onStart: () => began.push(Date.now()) }), undefined);
  for (const i of [1, 2]) assert.ok(began[i] - began[i - 1] >= 590, `waited ${began[i] - began[i - 1]} ms`);

  const stop = new AbortController();
  const waiting = silent().printAll(3, () => samplePage(384, 20), { ...options, seconds: () => 60, signal: stop.signal });
  setTimeout(() => stop.abort(), 600);
  await assert.rejects(waiting, { code: "cancelled", printed: 1 });
});

// ---- Receipt (ESC/POS)

test("receipt session: responsive confirmation, out of paper, silent fallback and lost connection", async () => {
  const model = catalog.getModel("receipt_58");
  let paperOut = false;
  const sim = new SimTransport({
    onSend(bytes) {
      if (bytes.length === 3 && bytes[0] === 0x10 && bytes[1] === 0x04) {
        sim.emit([bytes[2] === 2 ? (paperOut ? 0x32 : 0x12) : (paperOut ? 0x72 : 0x12)]);
      } else if (bytes.length === 3 && bytes[0] === 0x1d && bytes[1] === 0x72) {
        sim.emit([0x00]);
      }
    },
  });
  const printer = new Printer(sim, model.setup, model.papers);
  assert.equal(await printer.print(samplePage(384, 20), { paper: model.papers[1] }), true);

  paperOut = true;
  await assert.rejects(printer.print(samplePage(384, 20), { paper: model.papers[0] }), { code: "paper" });

  // Silent receipt printer still succeeds and returns undefined
  const silent = new SimTransport();
  const silentPrinter = new Printer(silent, model.setup, model.papers);
  assert.equal(await silentPrinter.print(samplePage(384, 20), { paper: model.papers[0] }), undefined);

  // Lost connection mid-print
  let chunks = 0;
  const drop = new SimTransport({
    chunk: 32,
    onSend(bytes) {
      if (bytes[0] === 0x10 && bytes[1] === 0x04) drop.emit([0x12]);
      else if (++chunks === 2) drop.close();
    },
  });
  await assert.rejects(new Printer(drop, model.setup, model.papers).print(samplePage(384, 40), { paper: model.papers[0] }), { code: "lost" });
});

// ---- Tiny (Cat printer)

test("tiny session: pause/resume, stop and lost connection", async () => {
  const model = catalog.getModel("gb01");
  let paused = false, resumed = false, chunks = 0;
  const sim = new SimTransport({
    chunk: 64,
    onSend() {
      chunks++;
      if (chunks === 2 && !paused) {
        paused = true;
        sim.emitNow(hex("5178AE0101001070FF")); // pause
        setTimeout(() => { resumed = true; sim.emitNow(hex("5178AE0101000000FF")); }, 30); // resume
      }
    },
  });
  const printer = new Printer(sim, model.setup, model.papers);
  const res = await printer.print(samplePage(384, 40), { paper: model.defaultPaper });
  assert.equal(res, undefined);
  assert.ok(paused && resumed);

  // Stop mid-job
  const stop = new AbortController();
  let sentChunks = 0;
  const stopSim = new SimTransport({
    chunk: 64,
    onSend() { if (++sentChunks === 2) stop.abort(); },
  });
  await assert.rejects(
    new Printer(stopSim, model.setup, model.papers).print(samplePage(384, 200), { paper: model.defaultPaper, signal: stop.signal }),
    { code: "cancelled" },
  );

  // Lost connection while paused
  const drop = new SimTransport({
    chunk: 64,
    onSend() {
      drop.emitNow(hex("5178AE0101001070FF"));
      setTimeout(() => drop.close(), 20);
    },
  });
  await assert.rejects(new Printer(drop, model.setup, model.papers).print(samplePage(384, 40), { paper: model.defaultPaper }), { code: "lost" });
});

// ---- V5G

test("v5g session: start-up temp throttle, pause/resume, out of paper and lost connection", async () => {
  const model = catalog.getModel("pd01_v5g");
  const pack = (cmd, data) => join([0x51, 0x78, cmd, 0, data.length, 0], data, cat.crc8(data), 0xff);
  const reader = new cat.PacketReader([0x51, 0x78]);
  let sentDensity = null;
  let paused = false;
  let failPaper = false;
  const sim = new SimTransport({
    chunk: 128,
    onSend(bytes) {
      for (const pkt of reader.push(bytes)) {
        if (pkt.command === 0xd3) sim.emit(pack(0xd3, [65])); // 65C -> pd01 lowers middle 130 to low 100
        else if (pkt.command === 0xa3) sim.emit(pack(0xa3, [failPaper ? 1 : 0]));
        else if (pkt.command === 0xf2) sentDensity = pkt.data[1];
        else if (pkt.command === 0xa2 && !paused) {
          paused = true;
          sim.emit(pack(0xae, [0x10]));
          setTimeout(() => sim.emit(pack(0xae, [0x00])), 20);
        }
      }
    },
  });
  const printer = new Printer(sim, model.setup, model.papers);
  await printer.start();
  await printer.print(samplePage(384, 16), { paper: model.defaultPaper, level: 3 });
  assert.equal(sentDensity, 100);
  assert.ok(paused);

  // Out of paper
  failPaper = true;
  sim.emit(pack(0xa3, [1]));
  await new Promise((r) => setTimeout(r, 15));
  await assert.rejects(printer.print(samplePage(384, 8), { paper: model.defaultPaper }), { code: "paper" });

  // Recovery once paper is refilled
  failPaper = false;
  await printer.check();

  // Lost connection mid-print
  let dropChunks = 0;
  const drop = new SimTransport({ chunk: 32, onSend() { if (++dropChunks === 2) drop.close(); } });
  await assert.rejects(new Printer(drop, model.setup, model.papers).print(samplePage(384, 30), { paper: model.defaultPaper }), { code: "lost" });
});

// ---- V5X

test("v5x session: start-up, challenge, busy retry, bulk pause/resume, battery, paper fault and disconnect", async () => {
  const model = catalog.getModel("v5x");
  let a9Count = 0;
  let signed = false;
  let bulkPaused = false;
  let paperOut = false;
  const sim = new SimTransport({
    chunk: 128,
    onSend(bytes, { bulk }) {
      if (bulk) {
        if (!bulkPaused) {
          bulkPaused = true;
          sim.emit(hex("AA01"));
          setTimeout(() => sim.emit(hex("AA00")), 20);
        }
        return;
      }
      if (startsWith(bytes, hex("2221B1"))) {
        sim.emit(join(hex("2221B1000400"), core.ascii("v1.2"), 0, 0xff));
        // Send a challenge too
        sim.emit(join(hex("2221B3000A00"), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0, 0xff));
      } else if (startsWith(bytes, hex("2221B3"))) {
        signed = bytes.length === 42;
      } else if (startsWith(bytes, hex("2221A9"))) {
        a9Count++;
        sim.emit(hex(a9Count === 1 ? "2221A90001000100FF" : "2221A90001000000FF")); // busy once, then ok
      } else if (startsWith(bytes, hex("2221AD"))) {
        sim.emit(join(hex("2221A1000800"), [0, 0, 0, 85, 35, 0, paperOut ? 1 : 0, paperOut ? 1 : 0], 0, 0xff));
      }
    },
  });
  const printer = new Printer(sim, model.setup, model.papers);
  await printer.start();
  const confirmed = await printer.print(samplePage(384, 16), { paper: model.defaultPaper });
  assert.equal(confirmed, true);
  assert.equal(printer.status.battery, "85%");
  assert.equal(a9Count, 2);
  assert.ok(bulkPaused);
  assert.ok(signed);

  // Out of paper during print
  paperOut = true;
  await assert.rejects(printer.print(samplePage(384, 8), { paper: model.defaultPaper }), { code: "paper" });

  // Lost connection
  const drop = new SimTransport({
    onSend(bytes) {
      if (startsWith(bytes, hex("2221A9"))) setTimeout(() => drop.close(), 10);
    },
  });
  await assert.rejects(new Printer(drop, model.setup, model.papers).print(samplePage(384, 8), { paper: model.defaultPaper }), { code: "lost" });
});

// ---- V5C

test("v5c session: start-up max rows, pause/resume, completion, paper fault and disconnect", async () => {
  const model = catalog.getModel("ytb01");
  const pack = (cmd, flag, data) => join([0x56, 0x88, cmd, flag, data.length, 0], data, cat.crc8(data), 0xff);
  const reader = new cat.PacketReader([0x56, 0x88]);
  let paused = false;
  let paperOut = false;
  const sim = new SimTransport({
    chunk: 128,
    onSend(bytes) {
      for (const pkt of reader.push(bytes)) {
        if (pkt.command === 0xaa) sim.emit(pack(0xaa, 0, [0, 0, 20, 0])); // maxRows = 60
        else if (pkt.command === 0xa4 && !paused) {
          paused = true;
          sim.emit(pack(0xa7, 1, [1]));
          setTimeout(() => sim.emit(pack(0xa7, 1, [0])), 20);
        } else if (pkt.command === 0xa1) {
          sim.emit(pack(0xa1, 0, [paperOut ? 1 : 0]));
        }
      }
    },
  });
  const printer = new Printer(sim, model.setup, model.papers);
  await printer.start();
  // Exceeds maxRows (60)
  await assert.rejects(printer.print(samplePage(384, 65), { paper: model.defaultPaper }), { code: "long" });
  assert.equal(await printer.print(samplePage(384, 16), { paper: model.defaultPaper }), true);
  assert.ok(paused);

  paperOut = true;
  await assert.rejects(printer.print(samplePage(384, 8), { paper: model.defaultPaper }), { code: "paper" });

  const drop = new SimTransport({ chunk: 32, onSend() { setTimeout(() => drop.close(), 10); } });
  await assert.rejects(new Printer(drop, model.setup, model.papers).print(samplePage(384, 16), { paper: model.defaultPaper }), { code: "lost" });
});

// ---- Luck Jingle (normal & A41 firmware start-up)

test("luck session: A41 firmware start-up, confirmation, out of paper and lost connection", async () => {
  const model = catalog.getModel("luckp_a41");
  let statusByte = 0;
  const sim = new SimTransport({
    chunk: 256,
    onSend(bytes) {
      if (startsWith(bytes, [0x10, 0xff, 0x20, 0xf1])) sim.emit(core.ascii("V1.30"));
      else if (startsWith(bytes, [0x10, 0xff, 0x10, 0])) sim.emit(core.ascii("OK"));
      else if (startsWith(bytes, [0x10, 0xff, 0xc0])) sim.emit(core.ascii("OK"));
      else if (startsWith(bytes, [0x10, 0xff, 0x40])) sim.emit([statusByte]);
      else if (startsWith(bytes, [0x10, 0xff, 0xf1, 0x45])) sim.emit(core.ascii("OK"));
    },
  });
  const printer = new Printer(sim, model.setup, model.papers);
  await printer.start();
  assert.deepEqual(printer.setup.density, [[1, 8, 15], [1, 8, 15]]);
  assert.deepEqual(printer.setup.speed, [4, 4]);
  assert.equal(await printer.print(samplePage(1616, 10), { paper: model.defaultPaper }), true);

  statusByte = 0x04; // out of paper
  await assert.rejects(printer.print(samplePage(1616, 10), { paper: model.defaultPaper }), { code: "paper" });

  // Lost connection waiting for status
  const drop = new SimTransport({
    onSend(bytes) {
      if (startsWith(bytes, [0x10, 0xff, 0x10, 0])) drop.emit(core.ascii("OK"));
      else if (startsWith(bytes, [0x10, 0xff, 0xc0])) drop.emit(core.ascii("OK"));
      else if (startsWith(bytes, [0x10, 0xff, 0x40])) setTimeout(() => drop.close(), 10);
    },
  });
  await assert.rejects(new Printer(drop, printer.setup, model.papers).print(samplePage(1616, 10), { paper: model.defaultPaper }), { code: "lost" });
});

// ---- ToPrint (ESC & TSPL)

test("toprint session: paper/cover faults, AA skip, busy wait and lost connection", async () => {
  const model = catalog.getModel("toprint_tspl_p1");
  const sim = new SimTransport({
    onSend(bytes) {
      if (startsWith(bytes, core.ascii("PRINT"))) {
        sim.emit([0xaa, 0x01, 0x20]); // AA + 01 skipped (not paper fault!), then 0x20 busy
        setTimeout(() => sim.emit([0x00]), 30); // idle
      }
    },
  });
  const printer = new Printer(sim, model.setup, model.papers);
  assert.equal(await printer.print(samplePage(384, 16), { paper: model.defaultPaper }), undefined);

  // Paper fault reported unsolicited
  sim.emit([0x01]);
  await new Promise((r) => setTimeout(r, 15));
  await assert.rejects(printer.print(samplePage(384, 16), { paper: model.defaultPaper }), { code: "paper" });

  let dropChunks = 0;
  const drop = new SimTransport({ chunk: 32, onSend() { if (++dropChunks === 2) drop.close(); } });
  await assert.rejects(new Printer(drop, model.setup, model.papers).print(samplePage(384, 30), { paper: model.defaultPaper }), { code: "lost" });
});

// ---- Eleph TSPL

test("eleph session: start-up info resize, out of paper and lost connection", async () => {
  const model = catalog.getModel("eleph_tspl_p1");
  let paperOut = false;
  const info = new Uint8Array(116);
  info[8] = 0x40; info[9] = 0x02; // width = 576
  info[10] = 1; // 12 dots/mm = 305 dpi
  info[11] = 2; // TSPL mode
  info[14] = 4; // speed
  info[15] = 8; // density
  info[22] = 1; // compressed
  const sim = new SimTransport({
    onSend(bytes) {
      if (startsWith(bytes, core.ascii("\x1b##JXIG"))) sim.emit(info);
      else if (startsWith(bytes, [0x1d, 0x61, 0])) sim.emit([0, 0, paperOut ? 0x0c : 0, 0]);
    },
  });
  const printer = new Printer(sim, model.setup, model.papers);
  await printer.start();
  assert.equal(printer.papers[0].width, 576);
  assert.equal(printer.setup.compressed, true);
  assert.equal(await printer.print(samplePage(576, 16), { paper: printer.papers[0] }), undefined);

  paperOut = true;
  await assert.rejects(printer.print(samplePage(576, 16), { paper: printer.papers[0] }), { code: "paper" });

  const drop = new SimTransport({ onSend() { setTimeout(() => drop.close(), 10); } });
  await assert.rejects(new Printer(drop, printer.setup, printer.papers).print(samplePage(576, 16), { paper: printer.papers[0] }), { code: "lost" });
});

// ---- YK Astra P1 (Orgstra S001 / XEasyLabel HP6-C)

test("astra session: start-up battery, completion, out of paper and lost connection", async () => {
  const model = catalog.getModel("orgstra_s001");
  const statusFrame = (cmd, bits, battery = 90) =>
    join(0x64, cmd, 0, 8, 0, 0, 0, bits & 255, bits >> 8, 0, 0, 0, battery, 0, 0, 0, 0, 0x9b);
  let paperOut = false;
  let sentPrint = false;
  const sim = new SimTransport({
    chunk: 256,
    onSend(bytes) {
      if (bytes[0] === 0x64 && bytes[1] === 0x10) {
        sim.emit(statusFrame(0x80, paperOut ? 0x800 : 0, 90));
      } else if (bytes[0] === 0x64 && !sentPrint) {
        sentPrint = true;
        setTimeout(() => {
          sim.emit(statusFrame(0x81, 8, 90)); // printing
          setTimeout(() => sim.emit(statusFrame(0x81, 0, 89)), 20); // idle -> done
        }, 10);
      }
    },
  });
  const printer = new Printer(sim, model.setup, model.papers);
  await printer.start();
  assert.equal(printer.status.battery, "90%");
  const paper = model.papers.find((p) => p.key === "yk_s001_custom_plain_90r");
  assert.equal(await printer.print(samplePage(90, 16), { paper }), true);

  paperOut = true;
  sim.emit(statusFrame(0x80, 0x800, 89));
  await new Promise((r) => setTimeout(r, 15));
  await assert.rejects(printer.print(samplePage(90, 16), { paper }), { code: "paper" });

  const drop = new SimTransport({ onSend() { setTimeout(() => drop.close(), 10); } });
  await assert.rejects(new Printer(drop, model.setup, model.papers).print(samplePage(90, 16), { paper }), { code: "lost" });
});

// ---- Phomemo & Print Master

test("phomemo session: BLE credit flow control, battery status fix, out of paper and lost connection", async () => {
  const model = catalog.getModel("phomemo_m02");
  let paperOut = false;
  let packetsAfterCredits = 0;
  const sim = new SimTransport({
    kind: "Bluetooth",
    chunk: 180,
    onSend(bytes) {
      packetsAfterCredits++;
      // Grant one more credit per packet after a tiny pause to prove gate() waits for credits
      if (packetsAfterCredits > 1) setTimeout(() => sim.emit([0x01, 0x02], "credit"), 5);
      // Respond to status queries
      for (let i = 0; i + 2 < bytes.length; i++) {
        if (bytes[i] === 0x1f && bytes[i + 1] === 0x11) {
          const q = bytes[i + 2];
          if (q === 0x0e) sim.emit([0x1a, 0x04, 80, 0x1a, 0x17, 0, 0x1a, 0x07, 0, 0, 0, 0x1a, 0x08, ...new Array(15).fill(0), 0x1a, 0x09, 0, 0x1a, 0x3b, 0, 0, 0, 0, 0], "reply");
          else if (q === 0x12) sim.emit([0x1a, 0x05, 0x98], "reply"); // cover closed
          else if (q === 0x11) sim.emit([0x1a, 0x06, paperOut ? 0x88 : 0x00], "reply");
        }
      }
    },
  });
  const printer = new Printer(sim, model.setup, model.papers);
  // Immediately grant initial credits + 20-byte limit like a real BLE Phomemo
  sim.emit([0x01, 0x03, 0x02, 20], "credit");
  await printer.start();
  assert.equal(printer.status?.battery, "80%");
  const res = await printer.print(samplePage(384, 4), { paper: model.defaultPaper });
  assert.equal(res, undefined);
  // Verify packet sizes respected the 20-byte credit limit after start()
  assert.ok(sim.sent.slice(1).every((chunk) => chunk.length <= 20));

  // Out of paper
  paperOut = true;
  await assert.rejects(printer.print(samplePage(384, 4), { paper: model.defaultPaper }), { code: "paper" });

  // Print Master confirmation
  const pm = catalog.getModel("printmaster_m110");
  let pmSent = 0;
  const pmSim = new SimTransport({
    onSend() {
      if (++pmSent === 2) setTimeout(() => pmSim.emit([0x1a, 0x0f, 0x0c]), 10);
    },
  });
  assert.equal(await new Printer(pmSim, pm.setup, pm.papers).print(samplePage(384, 8), { paper: pm.defaultPaper }), true);

  // Lost connection while waiting for credits
  const drop = new SimTransport({ kind: "Bluetooth" });
  const dropPrinter = new Printer(drop, model.setup, model.papers);
  drop.emit([0x01, 0x01], "credit");
  setTimeout(() => drop.emit([0x1a, 0x04, 50, 0x1a, 0x17, 0, 0x1a, 0x07, 0, 0, 0, 0x1a, 0x08, ...new Array(15).fill(0), 0x1a, 0x09, 0, 0x1a, 0x3b, 0, 0, 0, 0, 0], "reply"), 10);
  await dropPrinter.start();
  setTimeout(() => drop.close(), 20);
  await assert.rejects(dropPrinter.print(samplePage(384, 10), { paper: model.defaultPaper }), { code: "lost" });
});

// ---- NIIMBOT (D11 auto-detection to d110 & d11_v1, paper fault + F3 cleanup, disconnect)

test("niimbot session: D11 probe resolves d110 and d11_v1, paper fault sends F3 cleanup, lost connection", async () => {
  const model = catalog.getModel("niimbot_d11");
  const frame = (cmd, data) => pocket.niimbot(cmd, data);

  for (const [connectCode, expectedVariant] of [[2, "d110"], [1, "d11_v1"]]) {
    const reader = new pocket.NiimbotReader();
    const sim = new SimTransport({
      chunk: 64,
      onSend(bytes) {
        for (const pkt of reader.push(bytes)) {
          if (pkt.command === 0xc1) sim.emit(frame(0xc2, [connectCode]));
          else if (pkt.command === 0x21) sim.emit(frame(0x31, [1]));
          else if (pkt.command === 0x23) sim.emit(frame(0x33, [1]));
          else if (pkt.command === 0x01) sim.emit(frame(0x02, [1]));
          else if (pkt.command === 0x20) sim.emit(frame(0x30, [1]));
          else if (pkt.command === 0x03) sim.emit(frame(0x04, [1]));
          else if (pkt.command === 0x13) sim.emit(frame(0x14, [1]));
          else if (pkt.command === 0x15) sim.emit(frame(0x16, [1]));
          else if (pkt.command === 0xe3) {
            sim.emit(frame(0xe4, [1]));
            if (expectedVariant === "d11_v1") setTimeout(() => sim.emit(frame(0xe0, [0, 1])), 15);
          } else if (pkt.command === 0xa3) sim.emit(frame(0xb3, [0, 1, 0, 0, 0, 0, 0]));
          else if (pkt.command === 0xf3) sim.emit(frame(0xf4, [1]));
        }
      },
    });
    const printer = new Printer(sim, model.setup, model.papers);
    await printer.start();
    assert.equal(printer.setup.variant, expectedVariant);
    assert.equal(await printer.print(samplePage(96, 12), { paper: model.defaultPaper }), true);
    await printer.close();
  }

  // Out of paper mid-job sends F3 cleanup
  let sentF3 = false;
  const errReader = new pocket.NiimbotReader();
  const errSim = new SimTransport({
    chunk: 64,
    onSend(bytes) {
      for (const pkt of errReader.push(bytes)) {
        if (pkt.command === 0xc1) errSim.emit(frame(0xc2, [2]));
        else if (pkt.command === 0x21) errSim.emit(frame(0x31, [1]));
        else if (pkt.command === 0x23) errSim.emit(frame(0x33, [1]));
        else if (pkt.command === 0x01) errSim.emit(frame(0x02, [1]));
        else if (pkt.command === 0x20) errSim.emit(frame(0x30, [1]));
        else if (pkt.command === 0x03) errSim.emit(frame(0x04, [1]));
        else if (pkt.command === 0x13) errSim.emit(frame(0xdb, [2])); // out of paper
        else if (pkt.command === 0xf3) sentF3 = true;
      }
    },
  });
  const errPrinter = new Printer(errSim, model.setup, model.papers);
  await errPrinter.start();
  await assert.rejects(errPrinter.print(samplePage(96, 12), { paper: model.defaultPaper }), { code: "paper" });
  assert.ok(sentF3);
  await errPrinter.close();

  // Lost connection
  const drop = new SimTransport({ onSend() { setTimeout(() => drop.close(), 10); } });
  const dropPrinter = new Printer(drop, { ...model.setup, variant: "d110" }, model.papers);
  await assert.rejects(dropPrinter.print(samplePage(96, 8), { paper: model.defaultPaper }), { code: "lost" });
});

// ---- Newer NIIMBOT printers

// Behaves like the real ones: a B1 prints nothing unless it was asked about itself first, only some
// models take several packets in one write, and none of them says so when part of a label got lost.
function niimbotSim(key, { number, loseFrom = Infinity, onPacket = () => false } = {}) {
  const { setup } = catalog.getModel(key);
  const frame = pocket.niimbot, b1 = setup.variant === "b1";
  const sim = new SimTransport({ chunk: 180 });
  Object.assign(sim, { asked: new Set(), rows: [], commands: [], pages: 0, size: null });
  sim.onSend = (bytes) => {
    const packets = new pocket.NiimbotReader().push(bytes);
    assert.ok(packets.length, "each write holds whole packets");
    assert.equal(packets.reduce((n, p) => n + p.data.length + 7, packets[0].command === 0xc1 ? 1 : 0), bytes.length);
    assert.ok(packets.length === 1 || setup.bundle, `${key} takes one packet at a time`);
    for (const { command, data } of packets) {
      sim.commands.push(command);
      if (onPacket(sim, command, data)) continue;
      const reply = (code, ...values) => sim.emit(frame(code, values));
      if (command === 0xc1) reply(0xc2, 1);
      else if (command === 0xa5) reply(0xb5, ...new Array(11).fill(0), 3, 2);
      else if (command === 0x40) {
        sim.asked.add(data[0]);
        if (data[0] === 8) reply(0x48, ...be16(number ?? setup.numbers[0]));
        else reply(0x40 + data[0], 1);
      } else if (command === 0xdc) reply(0xd9, 0x1f, 0x50, setup.percent ? 80 : 3, 0x48, 0, 0, 1, 0, 0);
      else if (command === 0x21) { sim.density = data[0]; reply(0x31, 1); }
      else if (command === 0x23) reply(0x33, 1);
      else if (command === 0x01) { assert.equal(data.length, b1 ? 7 : 9); sim.pages = 0; reply(0x02, 1); }
      else if (command === 0x03) { assert.ok(b1); reply(0x04, 1); }
      else if (command === 0x13) {
        assert.equal(data.length, b1 ? 6 : 13);
        sim.size = { height: (data[0] << 8) | data[1], width: (data[2] << 8) | data[3] };
        sim.rows = [];
        reply(0x14, 1);
      } else if (command === 0x84 || command === 0x85) {
        const y = (data[0] << 8) | data[1], times = command === 0x84 ? data[2] : data[5];
        assert.ok(times <= 200);
        if (command === 0x85) assert.equal((data[4] << 8) | data[3], data.slice(6).reduce((n, b) => n + b.toString(2).replaceAll("0", "").length, 0));
        for (let i = 0; i < times; i++) if (y + i < loseFrom) sim.rows[y + i] = command === 0x84 ? [] : [...data.slice(6)];
      } else if (command === 0xe3) {
        if (b1 && sim.asked.size < 8) continue;
        reply(0xd3, ...be16(sim.rows.length - 1), 1);
        reply(0xe4, 1);
        sim.pages = 1;
      } else if (command === 0xa3) reply(0xb3, 0, sim.pages, 100, 0, 0, 0, 0, 0, 0, 0);
      else if (command === 0xf3) reply(0xf4, 1);
      else assert.fail(`unexpected command ${command.toString(16)}`);
    }
  };
  return sim;
}
const newerNiimbots = ["b1", "b1_pro", "b2_pro", "m2_h", "d11_h", "d110_m", "n1"].map((key) => `niimbot_${key}`);

test("newer niimbots: every model prints every label size whole, and gives its battery", async () => {
  await Promise.all(newerNiimbots.map(async (key) => {
    const model = catalog.getModel(key), sim = niimbotSim(key);
    const printer = new Printer(sim, model.setup, model.papers);
    assert.equal(await printer.start(), undefined);
    assert.deepEqual(printer.status, { battery: model.setup.percent ? "80%" : "75%" });
    for (const paper of model.papers) {
      const page = samplePage(paper.width, paper.height ?? 40), rows = paper.rasterHeight ?? 40, top = paper.top ?? 0;
      assert.equal(await printer.print(page, { paper }), true, paper.key);
      assert.deepEqual(sim.size, { width: paper.width, height: rows }, paper.key);
      assert.equal(sim.rows.length, rows);
      const { data, stride } = raster.pack(page.dots, page.width, page.height);
      for (let y = 0; y < rows; y++) {
        const wanted = y >= top && y < top + page.height ? [...data.subarray((y - top) * stride, (y - top + 1) * stride)] : [];
        assert.deepEqual(sim.rows[y], wanted.some(Boolean) ? wanted : [], `${paper.key}, row ${y}`);
      }
      assert.equal(sim.commands.at(-1), 0xf3);
    }
    await printer.close();
  }));
});

test("newer niimbots: one that turns out to be another model says so", async () => {
  // B1 and B1 Pro have the same Bluetooth name but not the same dots per mm.
  for (const [key, number, expected] of [["niimbot_b1", 4097, "niimbot_b1_pro"], ["niimbot_b1_pro", 4098, "niimbot_b1"]]) {
    const { setup, papers } = catalog.getModel(key), sim = niimbotSim(key, { number });
    assert.equal((await new Printer(sim, setup, papers).start()).key, expected);
    assert.ok(!sim.commands.includes(0x01));
    await sim.close();
  }
  // A number nobody knows changes nothing.
  const { setup, papers } = catalog.getModel("niimbot_n1"), sim = niimbotSim("niimbot_n1", { number: 9999 });
  assert.equal(await new Printer(sim, setup, papers).start(), undefined);
  await sim.close();
});

test("newer niimbots: lost rows, faults, silence and a lost connection stop the job and end it properly", async () => {
  const run = async (key, options) => {
    const { setup, papers, defaultPaper: paper } = catalog.getModel(key), sim = niimbotSim(key, options);
    const printer = new Printer(sim, setup, papers);
    await printer.start();
    try { return await printer.print(samplePage(paper.width, paper.height), { paper }); }
    catch (error) { return { code: error.code, last: sim.commands.at(-1) }; }
    finally { await sim.close(); }
  };
  const on = (wanted, act) => (sim, command) => command === wanted && (act(sim), true);
  // The B1 Pro's longer answer has other things where the others keep the error.
  let asks = 0;
  const longer = (sim, command) => command === 0xa3 && (sim.emit(pocket.niimbot(0xb3, [0, asks++ > 1 ? 1 : 0, 50, 0, 0, 0, 9, 0, 0, 0, 0])), true);
  assert.deepEqual(await Promise.all([
    run("niimbot_b1", { loseFrom: 100 }),
    run("niimbot_b1_pro", { onPacket: on(0x13, (sim) => sim.emit(pocket.niimbot(0xdb, [2]))) }),
    run("niimbot_m2_h", { onPacket: on(0xa3, (sim) => sim.emit(pocket.niimbot(0xb3, [0, 0, 50, 0, 0, 0, 1, 0, 0, 0]))) }),
    run("niimbot_n1", { onPacket: on(0x03, () => {}) }),
    run("niimbot_b1_pro", { onPacket: longer }),
  ]), [...["short", "paper", "cover", "silent"].map((code) => ({ code, last: 0xf3 })), true]);
  assert.equal((await run("niimbot_b2_pro", { onPacket: on(0xe3, (sim) => setTimeout(() => sim.close(), 5)) })).code, "lost");
});

// ---- Funny Print LX-D

test("funny_lx session: CRC16 auth, battery, packet retransmit, confirmation and lost connection", async () => {
  const model = catalog.getModel("funny_lx_d");
  const addr = [0x11, 0x22, 0x33, 0x44, 0x55, 0x66];
  let expectedCount = 0;
  let retransmitted = false;
  let seenPackets = 0;
  const sim = new SimTransport({
    chunk: 100,
    onSend(bytes) {
      if (startsWith(bytes, [0x5a, 0x01])) {
        sim.emit([0x5a, 0x01, 0, 3, ...addr]);
        sim.emit([0x5a, 0x02, 75, 0, 0, 0, 0, 0]);
        sim.emit([0x5a, 0x07, 1]); // 1 ms delay for fast test
      } else if (startsWith(bytes, [0x5a, 0x0a])) {
        const lows = [...bytes.slice(2, 12)].map((b) => pocket.crc16([b, ...addr]) & 255);
        sim.emit([0x5a, 0x0a, ...lows]);
      } else if (startsWith(bytes, [0x5a, 0x0b])) {
        sim.emit([0x5a, 0x0b, 1]);
      } else if (startsWith(bytes, [0x5a, 0x04])) {
        if (bytes[4] === 0) expectedCount = (bytes[2] << 8) | bytes[3];
        else sim.emit(bytes); // confirm print start
      } else if (bytes[0] === 0x55) {
        const idx = (bytes[1] << 8) | bytes[2];
        seenPackets++;
        if (idx === expectedCount - 1) {
          if (!retransmitted) {
            retransmitted = true;
            sim.emit([0x5a, 0x05, 0, 2]); // ask to resend from packet 2 (1-indexed)
          } else {
            sim.emit([0x5a, 0x06]);
          }
        }
      }
    },
  });
  const printer = new Printer(sim, model.setup, model.papers);
  await printer.start();
  assert.equal(printer.status.battery, "75%");
  assert.equal(await printer.print(samplePage(384, 8), { paper: model.defaultPaper }), true);
  assert.ok(retransmitted);
  assert.ok(seenPackets > expectedCount);

  const drop = new SimTransport({ onSend() { setTimeout(() => drop.close(), 10); } });
  await assert.rejects(new Printer(drop, model.setup, model.papers).start(), { code: "lost" });
});
