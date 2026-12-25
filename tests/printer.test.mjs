// Run with: node --test tests/*.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import "../site/raster.js";
import "../site/core.js";
import "../site/drivers/yhk.js";
const { raster, protocol } = globalThis.WebThermalPrint;
const { Printer, ReplyParser, splitBands } = protocol;

// A stand-in for the printer: a finite input buffer that silently drops overflow, a parser that works
// through it at a fixed speed, and in-order status replies. Mirrors what the real one was seen to do.
class FakePrinter {
  constructor({ capacity = 11000, msPerRow = 0.2, dropReply = -1, errorAt = -1, errorByte = 2, dead = false } = {}) {
    Object.assign(this, { capacity, msPerRow, dropReply, errorAt, errorByte, dead });
    this.buffer = []; this.rows = []; this.peak = 0; this.dropped = 0; this.feeds = 0; this.replies = 0; this.error = 0; this.log = [];
    this.running = false;
  }
  async send(bytes) {
    // Real-time error query: answered straight away when sent on its own.
    if (bytes.length === 3 && bytes[0] === 0x1d && bytes[1] === 0x67) { this.reply(`err:${String.fromCharCode(this.error)}.`); return; }
    const room = this.capacity - this.buffer.length;
    this.dropped += Math.max(0, bytes.length - room);
    this.buffer.push(...bytes.subarray(0, room));
    this.peak = Math.max(this.peak, this.buffer.length);
    if (!this.running) { this.running = true; this.run(); }
  }
  reply(text) { setTimeout(() => this.onData?.(Uint8Array.from(text, (c) => c.charCodeAt(0))), 0); }
  async run() {
    const b = this.buffer;
    const starts = (...seq) => seq.every((v, i) => b[i] === v);
    while (b.length && !this.dead) {
      if (starts(0x1b, 0x40)) { b.splice(0, 2); this.log.push("init"); }
      else if (starts(0x1d, 0x49, 0xf0)) { this.log.push(`density ${b[3]}`); b.splice(0, 4); }
      else if (starts(0x1e, 0x47, 0x03)) {
        b.splice(0, 3);
        if (this.replies++ !== this.dropReply) this.reply("HV=V1.0A,SV=V1.01,VOLT=4122mv,DPI=384,");
      } else if (starts(0x1d, 0x76, 0x30, 0)) {
        const stride = b[4] | (b[5] << 8), rows = b[6] | (b[7] << 8);
        b.splice(0, 8);
        for (let r = 0; r < rows; r++) {
          if (this.rows.length === this.errorAt) { this.error = this.errorByte; this.running = false; return; }
          if (b.length < stride) { this.running = false; return; }
          this.rows.push(b.splice(0, stride));
          if (r % 20 === 0) await new Promise((ok) => setTimeout(ok, this.msPerRow * 20));
        }
      } else if (b[0] === 0x0a) { b.shift(); this.feeds++; }
      else throw new Error(`Unexpected byte ${b[0].toString(16)} after ${this.rows.length} rows`);
    }
    this.running = false;
  }
  close() { this.onClose?.(); }
}
const fast = { reply: 200, band: 250 };
const image = (height) => {
  const data = new Uint8Array(48 * height);
  for (let i = 0; i < data.length; i++) data[i] = (i * 31 + (i >> 8)) & 255;
  return { data, stride: 48, height };
};
const same = (fake, img) => assert.deepEqual(fake.rows.flat(), [...img.data]);

test("pack puts the leftmost dot in the top bit, 1 = black", () => {
  const p = raster.pack(Uint8Array.from([1, 0, 0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0]), 16, 1);
  assert.deepEqual([...p.data], [0x81, 0x40]);
  assert.equal(p.stride, 2);
});
test("transparent pixels stay white, black stays black", () => {
  assert.deepEqual([...raster.threshold(raster.toGray(Uint8ClampedArray.from([0, 0, 0, 0, 0, 0, 0, 255])))], [0, 1]);
});
test("dithering keeps the average brightness", () => {
  const dots = raster.dither(new Float32Array(200 * 200).fill(64), 200, 200);
  assert.ok(Math.abs(dots.reduce((a, b) => a + b) / dots.length - 0.75) < 0.01);
});
test("bands cover every row once and never end in a sliver", () => {
  for (const h of [1, 29, 99, 100, 101, 129, 130, 200, 682, 1234]) {
    const bands = splitBands(h);
    assert.equal(bands[0][0], 0);
    assert.equal(bands.at(-1)[1], h);
    bands.slice(1).forEach(([from], i) => assert.equal(from, bands[i][1]));
    if (bands.length > 1) assert.ok(h - bands.at(-1)[0] >= 30);
  }
});
test("replies are parsed when split, joined or missing the last dot", () => {
  const bytes = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0));
  const p = new ReplyParser();
  assert.deepEqual(p.push(bytes("HV=V1.0A,SV=V1.0")), []);
  const [status, error] = p.push(bytes("1,VOLT=4122mv,DPI=384,err:\x02"));
  assert.deepEqual(status, { type: "status", hardware: "V1.0A", firmware: "V1.01", millivolts: 4122, dots: 384 });
  assert.deepEqual(error, { type: "error", byte: 2 });
});
test("a long image arrives intact without overfilling the buffer", async () => {
  const fake = new FakePrinter(), img = image(1500), progress = [];
  await new Printer(fake, fast).print(img, { density: 20, onProgress: (p) => progress.push(p) });
  same(fake, img);
  assert.equal(fake.dropped, 0);
  assert.ok(fake.peak <= 11000, `peak ${fake.peak}`);
  assert.deepEqual(fake.log, ["init", "density 20"]);
  assert.equal(fake.feeds, 4);
  assert.equal(progress.at(-1), 1);
  assert.deepEqual(progress, [...progress].sort((a, b) => a - b));
});
test("the simulator does lose data when flooded, as the real printer did", async () => {
  const fake = new FakePrinter();
  await fake.send(Uint8Array.from([0x1d, 0x76, 0x30, 0, 48, 0, 0x20, 3, ...image(800).data]));
  assert.ok(fake.dropped > 0);
});
test("one lost reply doesn't break the job, wherever it happens", async () => {
  for (const dropReply of [1, 3, 5]) {
    const fake = new FakePrinter({ dropReply }), img = image(500);
    await new Printer(fake, fast).print(img);
    same(fake, img);
    assert.equal(fake.dropped, 0);
  }
});
test("running out of paper part-way is reported as that", async () => {
  await assert.rejects(new Printer(new FakePrinter({ errorAt: 250 }), fast).print(image(600)), { code: "paper" });
});
test("a stuck printer is reported before any image is sent", async () => {
  const fake = new FakePrinter({ dead: true });
  await assert.rejects(new Printer(fake, fast).print(image(300)), { code: "stuck" });
  assert.equal(fake.buffer.length, 3);
});
test("stopping ends on a whole band and leaves nothing half-sent", async () => {
  const fake = new FakePrinter(), stop = new AbortController();
  const job = new Printer(fake, fast).print(image(1000), { signal: stop.signal, onProgress: (p) => p >= 0.2 && stop.abort() });
  await assert.rejects(job, { code: "cancelled" });
  assert.equal(fake.rows.length % 100, 0);
  assert.ok(fake.rows.length < 1000);
  assert.equal(fake.buffer.length, 0);
});
test("losing the connection ends the job promptly", async () => {
  const fake = new FakePrinter({ msPerRow: 2 });
  const job = new Printer(fake, { reply: 200, band: 60000 }).print(image(600));
  setTimeout(() => fake.close(), 150);
  await assert.rejects(job, { code: "lost" });
});
