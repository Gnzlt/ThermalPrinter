// QR codes, barcodes and putting blocks together. Text and photos need a browser's canvas, so they aren't here.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import "./load.mjs";

const { codes, layout, raster, catalog } = globalThis.WebThermalPrint;
const digest = (values) => createHash("sha256").update(Uint8Array.from(values)).digest("hex").slice(0, 16);
const bin = (n, width) => n.toString(2).padStart(width, "0");

test("QR check bytes, format and version marks match published examples", () => {
  // "HELLO WORLD" as version 1-M, from the worked example at thonky.com
  const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
  assert.deepEqual([...codes.checkBytes(Uint8Array.from(data), 10)], [196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
  // ISO/IEC 18004, tables C.1 and D.1
  assert.equal(bin(codes.formatBits("L", 0), 15), "111011111000100");
  assert.equal(bin(codes.formatBits("M", 0), 15), "101010000010010");
  assert.equal(bin(codes.formatBits("M", 5), 15), "100000011001110");
  assert.equal(bin(codes.versionBits(7), 18), "000111110010010100");
  assert.equal(bin(codes.versionBits(40), 18), "101000110001101001");
  // Table 1: bytes held by versions 1, 2, 7, 14, 21, 32 and 40
  assert.deepEqual([1, 2, 7, 14, 21, 32, 40].map(codes.capacity), [26, 44, 196, 581, 1156, 2465, 3706]);
});

test("QR codes grow with the text and stay as they were when a scanner read them", () => {
  const code = codes.qr("https://gnzlt.com/WebThermalPrint/");
  assert.deepEqual([code.version, code.width, code.height], [3, 29, 29]);
  assert.equal(digest(code.dots), "2bfbe8da1e2742be");
  assert.equal(digest(codes.qr("¡Hola! Ñandú ☕").dots), "1e22f7370c3ce02e");
  // The most a version holds, and one byte more.
  assert.equal(codes.qr("x".repeat(14)).version, 1);
  assert.equal(codes.qr("x".repeat(15)).version, 2);
  assert.equal(codes.qr("x".repeat(2331)).version, 40);
  assert.throws(() => codes.qr("x".repeat(2332)), /too long/);
  assert.throws(() => codes.qr(""), /Type the text/);
});

test("every Code 128 symbol is different and 11 modules wide", () => {
  assert.equal(new Set(codes.CODE128).size, 107);
  codes.CODE128.forEach((widths, i) => assert.equal([...widths].reduce((n, w) => n + +w, 0), i === 106 ? 13 : 11));
});

test("barcodes work out or check their last digit", () => {
  const label = (kind, text) => codes.barcode(kind, text).label.replaceAll(" ", "");
  assert.equal(label("ean13", "400638133393"), "4006381333931");
  assert.equal(label("ean13", "978-0-201-37962-4"), "9780201379624");
  assert.equal(label("ean8", "7351353"), "73513537");
  assert.equal(label("upca", "03600029145"), "036000291452");
  assert.equal(label("upce", "123456"), "01234565"); // short for 0 12345 00006 5
  assert.deepEqual(["ean13", "upca", "ean8", "upce"].map((kind, i) => codes.barcode(kind, ["400638133393", "03600029145", "7351353", "123456"][i]).bars.length), [95, 95, 67, 51]);
  assert.throws(() => codes.barcode("ean13", "4006381333932"), /last digit should be 1/);
  assert.throws(() => codes.barcode("ean13", "12345"), /13 digits, or 12/);
  assert.throws(() => codes.barcode("upce", "2234565"), /starts with 0 or 1/);
  assert.throws(() => codes.barcode("code128", "café"), /without accents/);
  // As read by a scanner. Pairs of digits share a symbol, so numbers are shorter than letters.
  assert.equal(digest(codes.barcode("code128", "ABC-123").bars), "ded59ee91856f62b");
  assert.equal(digest(codes.barcode("ean13", "4006381333931").bars), "08bae0cce725409c");
  assert.ok(codes.barcode("code128", "12345678").bars.length < codes.barcode("code128", "ABCDEFGH").bars.length);
});

const paperOf = (key, paper) => {
  const model = catalog.getModel(key);
  return layout.geometry(model.setup, paper ? model.papers.find((p) => p.key === paper) : model.defaultPaper);
};
const qr = { type: "qr", text: "Hello", size: 15 };
const line = { type: "line", style: "solid" };
const rowsWithInk = ({ dots, width, height }) => Array.from({ length: height }, (_, y) => dots.subarray(y * width, (y + 1) * width).some(Boolean));

test("blocks go down a roll, and a code's squares are all the same whole size", () => {
  const { page, cut, hasPicture, notes } = layout.render([qr, line, qr], paperOf("yhk"));
  assert.deepEqual([page.width, cut, hasPicture, notes.size], [384, false, false, 0]);
  const code = codes.qr("Hello"), scale = Math.floor((15 * 203) / 25.4 / (code.width + 8));
  const left = (384 - (code.width + 8) * scale) / 2 + 4 * scale;
  for (let y = 0; y < code.height * scale; y++) for (let x = 0; x < code.width * scale; x++) {
    assert.equal(page.dots[(y + 4 * scale) * 384 + Math.floor(left) + x], code.dots[Math.floor(y / scale) * code.width + Math.floor(x / scale)]);
  }
  const ink = rowsWithInk(page);
  assert.equal(ink.length, 2 * (code.height + 8) * scale + 2 + 16); // two codes, a 2-dot line and 1 mm around it
});

test("codes shrink to share a label, and it says when things don't fit", () => {
  const g = paperOf("v5x", "v5x_tag_50x30");
  const big = { ...qr, size: "full" };
  const two = layout.render([big, big], g);
  assert.deepEqual([two.page.width, two.page.height, two.cut], [384, 240, false]);
  const lone = layout.render([{ ...qr, size: 15 }], g).page;
  const ink = rowsWithInk(lone);
  assert.ok(Math.abs(ink.indexOf(true) - (240 - 1 - ink.lastIndexOf(true))) <= 1, "centred on the label");
  assert.equal(layout.render([big, big, big, big, big, big, big], g).cut, true);
});

test("along a sideways label, blocks sit side by side", () => {
  const g = paperOf("orgstra_s001", "yk_snap_catalog_tag_14x40");
  assert.ok(g.sideways && g.width > g.height);
  const { page, cut } = layout.render([{ ...qr, size: "full" }, line, { ...qr, size: "full" }], g);
  assert.deepEqual([page.width, page.height, cut], [g.width, g.height, false]);
  const columns = rowsWithInk(raster.rotate(page, 90));
  assert.ok(columns.indexOf(true) > 10 && columns.lastIndexOf(true) > g.width / 2);
});

test("the preview knows what the printer can't reach, and text keeps clear of a label's cut edges", () => {
  const near = (a, b) => assert.ok(Math.abs(a - b) < 0.2, `${a} should be about ${b}`);
  const roll = paperOf("yhk"); // 48 mm printed on 57 mm paper
  near(roll.edge.side, 4.5);
  assert.deepEqual([roll.edge.end, roll.clear], [0, 0], "a roll keeps its margins as they were");
  const label = paperOf("v5x", "v5x_tag_40x20"); // prints right up to the edges
  near(label.edge.side, 0);
  assert.equal(label.clear, 12, "1.5 mm at 203 dpi");
  for (const { setup, papers } of catalog.allModels()) for (const paper of papers) {
    const g = layout.geometry(setup, paper);
    assert.ok(g.edge.side >= 0 && g.edge.side < 12 && g.edge.end >= 0 && g.edge.end < 12, `${paper.key}: ${JSON.stringify(g.edge)}`);
    assert.ok(g.clear >= 0 && g.clear <= Math.round(1.5 * g.dotsPerMm), paper.key);
    if (!g.height || g.sideways || g.isSheet) assert.equal(g.clear, 0, paper.key);
  }

  const inked = (g) => {
    const { page, places } = layout.render([line, { ...qr, size: 10 }], g);
    const { x, y, width, height } = [...places.values()][0];
    const row = [...page.dots.subarray((y + Math.floor(height / 2)) * page.width, (y + Math.floor(height / 2) + 1) * page.width)];
    return [x, width, row.indexOf(1), page.width - 1 - row.lastIndexOf(1)];
  };
  assert.deepEqual(inked(roll), [0, 384, 0, 0], "a line on a roll goes right across");
  assert.deepEqual(inked(label), [0, 320, 12, 12], "a line on a label stops short of both edges");
});

test("each block says where it is on the page, for the outline in the preview", () => {
  const code = { ...qr, size: 10 }, empty = { ...qr, text: "" };
  const { page, places } = layout.render([code, line, empty, qr], paperOf("yhk"));
  assert.deepEqual([...places.keys()], [code, line, qr], "empty blocks aren't on the page");
  let end = 0;
  for (const { x, y, width, height } of places.values()) {
    assert.ok(x >= 0 && x + width <= page.width && y >= end && y + height <= page.height);
    end = y + height;
  }
  assert.equal(layout.render([empty], paperOf("yhk")).places.size, 0);
});

test("a block that can't be printed is named, a hard-to-scan one is flagged, and empty ones are skipped", () => {
  const g = paperOf("yhk");
  const wrong = { type: "barcode", kind: "ean13", text: "123", height: 10, label: false };
  const thin = { type: "barcode", kind: "code128", text: "A rather long one", height: 10, label: false };
  const { page, notes } = layout.render([wrong, thin, { ...qr, text: "" }], g);
  assert.match(notes.get(wrong).error, /13 digits/);
  assert.match(notes.get(thin).warning, /very thin/);
  assert.equal(notes.size, 2);
  assert.equal(page.height, Math.round((10 * 203) / 25.4));
  assert.match(layout.render([{ ...thin, text: "x".repeat(80) }], g).notes.values().next().value.error, /too wide/);
  assert.equal(layout.render([line], g).page, null, "a line alone isn't worth printing");
  assert.equal(layout.render([{ ...qr, text: " " }], g).page, null);
});

test("enlarge and compose keep dots whole and cut what falls outside", () => {
  const image = { dots: Uint8Array.from([1, 0, 0, 1]), width: 2, height: 2 };
  const big = raster.enlarge(image, 2, 3);
  assert.deepEqual([big.width, big.height, [...big.dots].join("")], [4, 6, "110011001100001100110011"]);
  assert.deepEqual([...raster.compose(3, 2, [{ image, x: 2, y: -1 }, { image, x: -1, y: 1 }]).dots], [0, 0, 0, 0, 0, 0]);
  assert.deepEqual([...raster.compose(3, 2, [{ image, x: 1, y: 0 }]).dots], [0, 1, 0, 0, 0, 1]);
});

test("the crisp and even dot styles match TiMini-Print's dots", () => {
  const width = 61, height = 47;
  const gray = Float32Array.from({ length: width * height }, (_, i) => {
    const x = i % width, y = (i - x) / width;
    return (x * 4 + y * 3 + ((x * y) % 29)) % 256;
  });
  // From Ditherer(ATKINSON) and Ditherer(BAYER_8) at commit 361af97
  assert.equal(digest(raster.atkinson(gray, width, height)), "1a764d5dff0574e3");
  assert.equal(digest(raster.ordered(gray, width, height)), "2afdbe3237039026");
  for (const style of [raster.dither, raster.atkinson, raster.ordered]) {
    assert.ok(style(new Float32Array(64).fill(255), 8, 8).every((dot) => dot === 0), "white stays clean");
    assert.ok(style(new Float32Array(64), 8, 8).every((dot) => dot === 1), "black stays solid");
  }
});

test("trimming finds the part of a picture that isn't white", () => {
  const gray = new Float32Array(10 * 8).fill(250);
  assert.equal(raster.contentBox(gray, 10, 8), null);
  gray[2 * 10 + 3] = 0;
  gray[5 * 10 + 7] = 200;
  assert.deepEqual(raster.contentBox(gray, 10, 8), { x: 3, y: 2, width: 5, height: 4 });
});

test("{n} counts up, {item} goes through a list, and copies repeat each line", () => {
  const texts = (blocks, options) => {
    const series = layout.series(blocks, options);
    return Array.from({ length: series.count }, (_, i) => series.fill(i)(blocks[0].text));
  };
  const text = (value) => [{ type: "text", text: value }, line];
  assert.deepEqual(texts(text("Box"), { copies: 2 }), ["Box", "Box"]);
  assert.deepEqual(texts(text("No. {n} of {n}"), { copies: 3, first: "8" }), ["No. 8 of 8", "No. 9 of 9", "No. 10 of 10"]);
  assert.deepEqual(texts(text("{n}"), { copies: 3, first: "098" }), ["098", "099", "100"]);
  assert.deepEqual(texts(text("{n}"), { copies: 2, first: "900719925474099267" }), ["900719925474099267", "900719925474099268"]);
  assert.deepEqual(texts(text("{item} {n}"), { copies: 2, list: "Tea\n\n  Rice {n} \n" }), ["Tea 1", "Tea 2", "Rice {n} 3", "Rice {n} 4"]);
  assert.deepEqual(texts(text("{item}"), { list: " \n" }), ["{item}"]);

  const flags = (value, options) => { const { count, varies, noList, uses } = layout.series(text(value), options); return [count, varies, noList, uses.number, uses.item]; };
  assert.deepEqual(flags("Box", { copies: 5, list: "a\nb" }), [5, false, false, false, false], "a list nobody uses is ignored");
  assert.deepEqual(flags("{n}", { copies: 1 }), [1, false, false, true, false]);
  assert.deepEqual(flags("{n}", { copies: 2 }), [2, true, false, true, false]);
  assert.deepEqual(flags("{item}", { copies: 2 }), [2, false, true, false, true]);
  assert.deepEqual(flags("{item}", { copies: 1, list: "a\nb" }), [2, true, false, false, true]);
  assert.deepEqual(flags("", { first: "abc" }), [1, false, false, false, false]);
});

test("each print of a series is drawn with its own text", () => {
  const g = paperOf("yhk");
  const blocks = [{ type: "qr", text: "BOX-{n}", size: 25 }];
  const { fill } = layout.series(blocks, { copies: 2, first: "7" });
  const [first, second] = [0, 1].map((i) => layout.render(blocks, g, { fill: fill(i) }).page);
  const plain = (value) => layout.render([{ ...blocks[0], text: value }], g).page;
  assert.deepEqual(first, plain("BOX-7"));
  assert.deepEqual(second, plain("BOX-8"));
});

test("the paper in the preview comes out at the printer's speed, and never gets ahead of it", () => {
  const { advance } = globalThis.WebThermalPrint.feed;
  const run = (options, seconds) => { let at = 0; for (let t = 0; t < seconds; t += 1 / 60) { const next = advance(at, options, 1 / 60); assert.ok(next >= at); at = next; } return at; };
  const about = (a, b) => assert.ok(Math.abs(a - b) < 0.02, `${a} should be about ${b}`);
  about(run({ limit: 1, speed: 0.1, height: 400 }, 5), 0.5);
  about(run({ limit: 0.3, speed: 0.1, height: 400 }, 20), 0.3); // the printer has stopped taking data
  assert.ok(run({ limit: 0.3, speed: 5, height: 400 }, 20) <= 0.3);
  assert.equal(run({ limit: 1, speed: 2, height: 4000 }, 5), 1, "it gets all the way out");
  assert.equal(advance(0.6, { limit: 0.4, speed: 1, height: 400 }, 0.1), 0.6, "paper doesn't go back in");
});
