// Which model the page settles on when a printer connects.
import test from "node:test";
import assert from "node:assert/strict";
import "./load.mjs";

const { catalog, transports, drivers, core } = globalThis.WebThermalPrint;
const model = (key) => catalog.getModel(key);

// Runs chooseModel() and notes what it asked, so tests can check that it stayed quiet.
async function choose(options) {
  const asked = [];
  const spy = (name) => async (...args) => { asked.push(name); return options[name]?.(...args) ?? (name === "narrow" ? args[0] : null); };
  const found = await catalog.chooseModel({ ...options, narrow: spy("narrow"), identify: spy("identify"), choose: spy("choose") });
  return { key: found?.model.key, how: found?.how, asked };
}

test("a model the user picked is never replaced by a guess, and the printer isn't asked", async () => {
  // The bug: an 80 mm USB printer answers the ESC/POS question and was then taken for a 58 mm one.
  assert.deepEqual(
    await choose({ name: "Thermal Printer", picked: model("receipt_80"), identify: () => "receipt_58" }),
    { key: "receipt_80", how: "picked", asked: [] },
  );
  assert.deepEqual(await choose({ picked: model("toprint_tspl_p1") }), { key: "toprint_tspl_p1", how: "picked", asked: [] });
});

test("a correction for one printer is remembered, even when its name points to a single model", async () => {
  const saved = { "GB01-1234": "receipt_80", Gone: "no_such_model" };
  assert.deepEqual(await choose({ name: "GB01-1234", saved }), { key: "receipt_80", how: "saved", asked: [] });
  assert.equal((await choose({ name: "GB01-9999", saved })).key, "gb01");
  assert.equal((await choose({ name: "Gone", saved })).how, "fallback");
  // A saved model this connection can't reach is ignored.
  assert.equal((await choose({ name: "GB01-1234", saved, supports: (setup) => setup.family !== "receipt" })).key, "gb01");
});

test("the printer's own name beats a model picked for another printer", async () => {
  assert.deepEqual(await choose({ name: "GB01", picked: model("yhk") }), { key: "gb01", how: "name", asked: [] });
});

test("a shared name is settled by the pick, then the printer, then the user", async () => {
  const name = "MX06"; // mx05 (V5G) or v5x
  assert.deepEqual(await choose({ name, picked: model("v5x") }), { key: "v5x", how: "picked", asked: [] });
  assert.deepEqual(
    await choose({ name, narrow: async (list) => list.filter((m) => m.setup.family === "v5x") }),
    { key: "v5x", how: "name", asked: ["narrow"] },
  );
  assert.deepEqual(await choose({ name, choose: async (list) => list[0] }), { key: "mx05", how: "chosen", asked: ["narrow", "choose"] });
  assert.deepEqual(await choose({ name }), { key: undefined, how: undefined, asked: ["narrow", "choose"] }); // closed the dialog
});

test("with no name and no pick, the printer is asked and a receipt printer is the fallback", async () => {
  assert.deepEqual(await choose({ identify: () => "yhk" }), { key: "yhk", how: "asked", asked: ["identify"] });
  assert.deepEqual(await choose({}), { key: "receipt_58", how: "fallback", asked: ["identify"] });
  for (const about of ["POS-80", "POS80 Printer", "XP-80C", "Acme 80mm"]) {
    assert.equal((await choose({ name: about, identify: () => "receipt_58" })).key, "receipt_80", about);
  }
  for (const about of ["POS-58", "Model 180", "Model 800"]) assert.equal((await choose({ name: about })).key, "receipt_58", about);
  // A pick this Bluetooth printer has no channel for can't be right.
  const supports = (setup) => setup.family !== "niimbot";
  assert.equal((await choose({ picked: model("niimbot_d11"), supports })).how, "fallback");
});

test("a USB printer's name reaches the choice, a serial port's doesn't", async () => {
  const live = { name: "POS-80", manufacturer: "Acme", bidirectional: false };
  const usb = transports.streamDevice(live);
  assert.equal(usb.name, "POS-80");
  assert.equal(usb.about, "POS-80 Acme");
  assert.equal(await usb.identify(), null);
  assert.equal(await usb.open(model("yhk").setup), live);
  assert.equal(transports.streamDevice({ name: "Serial / Classic Bluetooth printer" }, { name: "" }).name, "");
});

test("older receipt printers get the same picture through ESC *", () => {
  const { setup, papers } = model("receipt_80_old");
  const width = 576, height = 50;
  const dots = Uint8Array.from({ length: width * height }, (_, i) => (i * 7919) % 5 === 0);
  const steps = drivers.receipt.build(core.makeJob(setup, papers[0], { dots, width, height }));
  const bands = steps.map((s) => s.data).filter((d) => d[0] === 0x1b && d[1] === 0x2a);
  assert.equal(bands.length, Math.ceil(height / 24));
  const back = new Uint8Array(width * height);
  bands.forEach((band, n) => {
    assert.deepEqual([...band.slice(2, 5)], [33, width & 255, width >> 8]);
    assert.equal(band.at(-1), 0x0a);
    for (let x = 0; x < width; x++) for (let y = 0; y < 24 && n * 24 + y < height; y++) {
      back[(n * 24 + y) * width + x] = (band[5 + x * 3 + (y >> 3)] >> (7 - (y & 7))) & 1;
    }
  });
  assert.deepEqual(back, dots);
});
