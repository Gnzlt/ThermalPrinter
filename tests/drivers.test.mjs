// Every driver has to produce the bytes TiMini-Print's own code produces, for every model and paper.
// tests/fixtures.json and tests/detect_fixtures.json are made by tools/import_timini.py.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import "./load.mjs";
const { catalogue, catalog, core, drivers, zlib } = globalThis.WebThermalPrint;
const fixtures = JSON.parse(readFileSync(new URL("./fixtures.json", import.meta.url)));
const detectFixtures = JSON.parse(readFileSync(new URL("./detect_fixtures.json", import.meta.url)));

// The same test picture as dot() in the import tool.
function dot(x, y) {
  const kind = y % 16;
  if (kind < 2) return 0;
  if (kind === 2) return 1;
  if (kind < 6) return x % 97 === 5 ? 1 : 0;
  return ((x * 73 + y * 151 + ((x * y) % 251)) & 255) < 40 + (y % 100) ? 1 : 0;
}
const pictures = new Map();
function picture(width, height) {
  const key = `${width}x${height}`;
  if (!pictures.has(key)) pictures.set(key, { dots: Uint8Array.from({ length: width * height }, (_, i) => dot(i % width, Math.floor(i / width))), width, height });
  return pictures.get(key);
}
const toHex = (bytes) => Buffer.from(bytes).toString("hex");
const jobText = (steps) =>
  steps.every((step) => step.do === "send")
    ? `stream ${steps.map((step) => toHex(step.data)).join("")}`
    : steps.map((step) => `${step.do} ${toHex(step.data)}`).join("\n");

const realDeflate = zlib.deflate;
const families = Map.groupBy(catalogue.models, (model) => catalogue.setups[model.setup].family);
for (const [family, models] of families) {
  test(`${family}: ${models.length} model(s) match TiMini-Print byte for byte`, (t) => {
    zlib.deflate = (data) => data; // fixtures hold the rows uncompressed
    t.after(() => { zlib.deflate = realDeflate; });
    const wrong = [];
    for (const model of models) {
      const baseSetup = catalogue.setups[model.setup];
      for (const [fixtureKey, [width, height, expected]] of Object.entries(fixtures[model.key])) {
        const [paperKey, overrideVariant] = fixtureKey.split("@");
        const setup = overrideVariant ? { ...baseSetup, variant: overrideVariant } : baseSetup;
        const paper = { key: paperKey, ...catalogue.papers[paperKey] };
        const main = paperKey === baseSetup.paper;
        const hash = createHash("sha256");
        for (const text of main ? [false, true] : [false]) {
          for (const level of main ? [1, 3, 5] : [3]) {
            const job = core.makeJob(setup, paper, picture(width, height), { text, level });
            hash.update(`${jobText(drivers[family].build(job))}\n\n`);
          }
        }
        if (hash.digest("hex").slice(0, 16) !== expected) wrong.push(`${model.key} on ${fixtureKey}`);
      }
    }
    assert.deepEqual(wrong, []);
  });
}

test(`name matching agrees with TiMini-Print on all ${Object.keys(detectFixtures.plain).length} names`, () => {
  const wrong = [];
  for (const [name, expected] of Object.entries(detectFixtures.plain)) {
    const actual = catalog.detectCatalogue(name, { advert: false }).sort();
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      wrong.push({ name, actual, expected });
    }
  }
  for (const [name, expected] of Object.entries(detectFixtures.advert)) {
    const actual = catalog.detectCatalogue(name, { advert: true }).sort();
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      wrong.push({ name, advert: true, actual, expected });
    }
  }
  assert.deepEqual(wrong, []);
});

test("YHK names go to yhk.js first with ToPrint as the alternative", () => {
  assert.deepEqual(catalog.matchDeviceName("YHK-1234").map((m) => m.key), ["yhk", "toprint_hprt_esc_yhk"]);
  assert.deepEqual(catalog.matchDeviceName("YHK-LE12").map((m) => m.key), ["yhk"]);
  assert.deepEqual(catalog.matchDeviceName("yhk-1234").map((m) => m.key), ["yhk"]);
  // Non-YHK InstaPrint names still go to instaprint_ctp500_coreprint
  assert.deepEqual(catalog.matchDeviceName("CorePrint-01").map((m) => m.key), ["instaprint_ctp500_coreprint"]);
});

test("newer NIIMBOT names win over similar ones, and B1 can be either of two", () => {
  const keys = (name) => catalog.matchDeviceName(name).map((m) => m.key);
  assert.deepEqual(keys("B1-H1234"), ["niimbot_b1", "niimbot_b1_pro"]);
  for (const [name, key] of [
    ["B2 Pro-I304050285", "b2_pro"], ["M2_H-H107060027", "m2_h"], ["N1-H324110115", "n1"],
    ["D11_H-H225012706", "d11_h"], ["D110_M-H822021655", "d110_m"],
  ]) assert.deepEqual(keys(name), [`niimbot_${key}`], name);
  assert.ok(keys("D110-FC06023035").includes("niimbot_d110"));
  assert.ok(keys("D11_F1234").includes("niimbot_d11"));
  assert.ok(keys("M2").every((key) => key !== "niimbot_m2_h"));
});

test("Cat-Printer CC0 extras (_ZZ00, MXTP) and generic receipt setups work", () => {
  assert.deepEqual(catalog.matchDeviceName("_ZZ00-1").map((m) => m.key), ["cat_zz00"]);
  assert.deepEqual(catalog.matchDeviceName("MXTP-01").map((m) => m.key), ["cat_mxtp"]);
  // Exact MXTP-100 still matches TiMini-Print's mx05 / v5x
  assert.deepEqual(catalog.matchDeviceName("MXTP-100").map((m) => m.key), ["mx05", "v5x"]);
  for (const key of ["receipt_58", "receipt_80"]) {
    const model = catalog.getModel(key);
    assert.ok(model);
    assert.equal(model.papers.length, 2);
    for (const paper of model.papers) {
      const job = core.makeJob(model.setup, paper, picture(paper.width, 40));
      const steps = drivers.receipt.build(job);
      assert.ok(steps.length >= 3);
      const hasCut = steps.some((s) => s.data.length === 4 && s.data[0] === 0x1d && s.data[1] === 0x56);
      assert.equal(hasCut, paper.mode === "cut");
    }
  }
});

test("each darkness level on a YHK printer is a different one", () => {
  const { setup, defaultPaper } = catalog.getModel("yhk");
  const sent = [1, 2, 3, 4, 5].map((level) => {
    const [first] = drivers.yhk.build(core.makeJob(setup, defaultPaper, picture(384, 8), { level }));
    assert.deepEqual([...first.data.subarray(0, 5)], [0x1b, 0x40, 0x1d, 0x49, 0xf0]);
    return first.data[5];
  });
  assert.deepEqual(sent, [10, 15, 20, 25, 30]);
});
