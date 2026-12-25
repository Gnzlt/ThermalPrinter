// Turns a design, a list of blocks, into one page of black and white dots for the chosen paper.
// Every block becomes dots by itself and is then put in place, so codes stay sharp next to photos.
(() => {
  "use strict";
  const TP = (globalThis.WebThermalPrint ??= {});
  const { raster, codes } = TP;

  const PAPER_WIDTHS = [15, 57, 80, 112, 148, 210, 216]; // mm, for papers that don't say

  // What the paper allows, in dots. On sideways labels the design is drawn along the tape and turned
  // later, so width runs along the tape and height across it. width is null when the tape can be any length.
  // edge is what the printer can't reach on each side, in mm: { side, end } the way the design is read.
  // clear is how many dots text keeps away from the sides of a label that prints right up to them.
  function geometry(setup, paper) {
    const dpi = setup.dpi || 203;
    const dotsPerMm = dpi / 25.4;
    const across = paper.render ?? paper.width;
    const along = paper.height ?? null;
    const sideways = paper.rotate === 90 || paper.rotate === 270;
    const isSheet = paper.mode === "a4_sheet" || paper.mode === "folder";
    const [paperAcross, paperAlong] = paper.mm ?? [];
    const printed = across / dotsPerMm;
    const beside = Math.max(0, (paperAcross ?? PAPER_WIDTHS.find((mm) => mm >= printed + 2) ?? printed) - printed) / 2;
    const beyond = !along ? 0 : paperAlong ? Math.max(0, paperAlong - along / dotsPerMm) / 2 : beside;
    const longest = paper.maxHeight ?? (paper.mode === "a4_sheet" ? (dpi >= 280 ? 3800 : 2400) : Math.round(500 * dotsPerMm));
    return {
      dpi, dotsPerMm, sideways, isSheet,
      width: sideways ? along : across,
      height: sideways ? across : along,
      longest: sideways ? Math.round(300 * dotsPerMm) : Math.max(longest, along ?? 0),
      edge: sideways ? { side: beyond, end: beside } : { side: beside, end: beyond },
      clear: along && !sideways && !isSheet ? Math.max(0, Math.round((1.5 - beside) * dotsPerMm)) : 0,
    };
  }

  function blankCanvas(width, height) {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = "#000";
    return ctx;
  }
  let ruler = null; // a spare canvas for measuring text
  const pixels = (ctx) => ctx.getImageData(0, 0, ctx.canvas.width, ctx.canvas.height).data;
  const toImage = (ctx, dots) => ({ dots, width: ctx.canvas.width, height: ctx.canvas.height });
  const inkOf = (ctx) => toImage(ctx, raster.threshold(raster.toGray(pixels(ctx))));

  // ---- Text

  function wrap(ctx, text, maxWidth) {
    const lines = [];
    for (const paragraph of text.split("\n")) {
      let line = "";
      for (const word of paragraph.split(/(?<=\s)/)) {
        if (ctx.measureText((line + word).trimEnd()).width <= maxWidth) { line += word; continue; }
        if (line) lines.push(line.trimEnd());
        line = "";
        for (const char of word) {
          if (line && ctx.measureText(line + char).width > maxWidth) { lines.push(line); line = ""; }
          line += char;
        }
      }
      lines.push(line.trimEnd());
    }
    return lines;
  }

  function typeface(block, g) {
    const narrow = g.sideways ? g.height : g.width;
    const size = Math.max(12, Math.min(Math.round(block.size * g.dotsPerMm), Math.floor(narrow * 0.78)));
    const font = `${block.bold ? "bold " : ""}${size}px ${block.font}`;
    ruler ??= blankCanvas(1, 1);
    ruler.font = font;
    return { size, font, lineHeight: Math.round(size * 1.25), pad: Math.max(4, Math.round(g.dotsPerMm * 0.5)) };
  }

  // width null: as wide as the text. height null: as high as the text; otherwise it's centred in height.
  function drawText(block, g, { width, height, atLeast = 0 }) {
    const text = block.text.trimEnd();
    if (!text.trim()) return null;
    const { size, font, lineHeight, pad } = typeface(block, g);
    const margin = width ? g.clear + (block.invert ? pad * 2 : 0) : pad;
    const lines = width ? wrap(ruler, text, width - margin * 2) : text.split("\n");
    const widths = lines.map((line) => ruler.measureText(line).width);
    const widest = Math.max(...widths.map(Math.ceil), 1);
    const across = width ?? Math.min(g.longest, Math.max(widest + pad * 2, atLeast));
    const tall = lines.length * lineHeight;
    const ctx = blankCanvas(across, height ?? Math.min(g.longest, tall + pad * 2));
    ctx.font = font;
    ctx.textBaseline = "middle";
    ctx.textAlign = block.align;
    const x = { left: margin, center: across / 2, right: across - margin }[block.align];
    const top = height ? Math.max(0, Math.round((height - tall) / 2)) : pad;
    const stroke = Math.max(1, Math.round(size / 14));
    lines.forEach((line, i) => {
      const y = top + (i + 0.5) * lineHeight;
      ctx.fillText(line, x, y);
      if (block.underline && line) {
        const from = x - { left: 0, center: widths[i] / 2, right: widths[i] }[block.align];
        ctx.fillRect(from, Math.round(y + size * 0.45), widths[i], stroke);
      }
    });
    const image = inkOf(ctx);
    if (block.invert) image.dots = image.dots.map((dot) => dot ^ 1);
    image.cut = height ? tall > height || (!width && widest + pad * 2 > g.longest) : tall + pad * 2 > g.longest;
    return image;
  }

  // One row per line, with "|" between the left and the right part.
  function drawColumns(block, g, { width, height }) {
    if (!block.text.trim()) return null;
    const { font, lineHeight, pad } = typeface(block, g);
    const gap = Math.round(3 * g.dotsPerMm);
    const measure = (text) => Math.ceil(ruler.measureText(text).width);
    const rows = block.text.trimEnd().split("\n").map((line) => {
      const at = line.lastIndexOf("|");
      return at < 0 ? [line.trimEnd(), ""] : [line.slice(0, at).trimEnd(), line.slice(at + 1).trim()];
    });
    const across = width ?? Math.min(g.longest, Math.max(...rows.map(([l, r]) => measure(l) + (r ? gap + measure(r) : 0))) + pad * 2);
    const margin = width ? g.clear : pad, inner = across - margin * 2;
    const laid = rows.map(([left, right]) => {
      const rightWidth = right ? Math.min(measure(right), Math.floor(inner * 0.6)) : 0;
      const parts = [wrap(ruler, left, right ? inner - rightWidth - gap : inner), right ? wrap(ruler, right, rightWidth) : []];
      return { parts, lines: Math.max(parts[0].length, parts[1].length) };
    });
    const tall = laid.reduce((n, row) => n + row.lines, 0) * lineHeight;
    const ctx = blankCanvas(across, height ?? Math.min(g.longest, tall + pad * 2));
    ctx.font = font;
    ctx.textBaseline = "middle";
    let y = height ? Math.max(0, Math.round((height - tall) / 2)) : pad;
    for (const { parts, lines } of laid) {
      parts.forEach((part, side) => {
        ctx.textAlign = side ? "right" : "left";
        part.forEach((line, i) => ctx.fillText(line, side ? across - margin : margin, y + (i + 0.5) * lineHeight));
      });
      y += lines * lineHeight;
    }
    return { ...inkOf(ctx), cut: height ? tall > height : tall + pad * 2 > g.longest };
  }

  // ---- Pictures

  // Finding the edges on a small copy is quick, and evens out specks in photos of paper.
  const edges = new WeakMap(); // bitmap -> the part that isn't white
  function withoutEdges(bitmap) {
    if (!edges.has(bitmap)) {
      const scale = Math.min(1, 800 / Math.max(bitmap.width, bitmap.height));
      const ctx = blankCanvas(Math.max(1, Math.round(bitmap.width * scale)), Math.max(1, Math.round(bitmap.height * scale)));
      const { width, height } = ctx.canvas;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(bitmap, 0, 0, width, height);
      const box = raster.contentBox(raster.toGray(pixels(ctx)), width, height) ?? { x: 0, y: 0, width, height };
      const across = bitmap.width / width, down = bitmap.height / height;
      edges.set(bitmap, { x: box.x * across, y: box.y * down, width: box.width * across, height: box.height * down });
    }
    return edges.get(bitmap);
  }

  const STYLES = { photo: raster.dither, crisp: raster.atkinson, even: raster.ordered, line: raster.threshold };

  // With width and height it fits inside that box; with only one of them the other side grows.
  // scale is a part of the full size, or "fill" to cover the whole box and lose what sticks out.
  function drawPicture(block, g, { width, height }) {
    const { bitmap } = block;
    if (!bitmap) return null;
    const turned = block.turns % 2 === 1;
    const part = block.trim ? withoutEdges(bitmap) : { x: 0, y: 0, width: bitmap.width, height: bitmap.height };
    const [sourceW, sourceH] = turned ? [part.height, part.width] : [part.width, part.height];
    const fill = block.scale === "fill", size = fill ? 1 : block.scale;
    let drawW, drawH;
    if (width && height) {
      const scale = Math[fill ? "max" : "min"](width / sourceW, height / sourceH) * size;
      drawW = Math.max(1, Math.round(sourceW * scale));
      drawH = Math.max(1, Math.round(sourceH * scale));
    } else {
      drawW = Math.max(1, Math.round((width ?? (sourceW * height) / sourceH) * size));
      drawH = Math.max(1, Math.round((height ?? (sourceH * width) / sourceW) * size));
    }
    const ctx = blankCanvas(width ?? Math.min(g.longest, drawW), height ?? Math.min(g.longest, drawH));
    ctx.imageSmoothingQuality = "high";
    ctx.translate((width ?? drawW) / 2, (height ?? drawH) / 2);
    ctx.rotate((block.turns * Math.PI) / 2);
    const [w, h] = turned ? [drawH, drawW] : [drawW, drawH];
    ctx.drawImage(bitmap, part.x, part.y, part.width, part.height, -w / 2, -h / 2, w, h);
    if (block.invert) {
      ctx.globalCompositeOperation = "difference"; // with white, this gives the negative
      ctx.fillStyle = "#fff";
      ctx.fillRect(-w / 2, -h / 2, w, h);
    }
    const { width: canvasW, height: canvasH } = ctx.canvas;
    const gray = raster.toGray(pixels(ctx), block.brightness, block.contrast);
    return { ...toImage(ctx, STYLES[block.style](gray, canvasW, canvasH)), cut: (!width && drawW > g.longest) || (!height && drawH > g.longest) };
  }

  // ---- Codes. Modules are always whole dots, because scanners need them all the same size.

  function drawQr(block, g, { width, height }) {
    if (!block.text.trim()) return null;
    const code = codes.qr(block.text.trim());
    const margin = 4, count = code.width + margin * 2;
    const limit = Math.min(width ?? Infinity, height ?? Infinity, g.longest);
    const wanted = block.size === "full" ? limit : Math.min(limit, block.size * g.dotsPerMm);
    const scale = Math.max(1, Math.floor(wanted / count));
    if (count * scale > limit) throw new Error("This QR code doesn’t fit on the paper. Shorten the text.");
    const page = raster.pad(raster.enlarge(code, scale), { left: margin * scale, right: margin * scale, top: margin * scale, bottom: margin * scale });
    if (scale / g.dotsPerMm < 0.33) page.warning = "The squares are very small, so it may not scan. Choose a bigger size or shorten the text.";
    return page;
  }

  function drawBarcode(block, g, { width, height }) {
    if (!block.text.trim()) return null;
    const { bars, quiet, label } = codes.barcode(block.kind, block.text);
    const count = bars.length + quiet * 2;
    const limit = width ?? g.longest;
    const scale = Math.min(Math.floor(limit / count), Math.max(2, Math.round(0.375 * g.dotsPerMm)));
    if (scale < 1) throw new Error("This barcode is too wide for the paper. Shorten it, or use a QR code.");
    const size = Math.round(3 * g.dotsPerMm), under = block.label ? Math.round(size * 1.3) : 0;
    const tall = Math.max(1, Math.min(Math.round(block.height * g.dotsPerMm), (height ?? g.longest) - under));
    const row = raster.pad(raster.enlarge({ dots: Uint8Array.from(bars), width: bars.length, height: 1 }, scale, tall), { left: quiet * scale, right: quiet * scale });
    let page = row;
    if (under) {
      const ctx = blankCanvas(row.width, under);
      ctx.font = `${size}px monospace`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(label, row.width / 2, under / 2, row.width);
      page = raster.compose(row.width, tall + under, [{ image: row, x: 0, y: 0 }, { image: inkOf(ctx), x: 0, y: tall }]);
    }
    if (scale / g.dotsPerMm < 0.19) page.warning = "The bars are very thin, so it may not scan. Shorten it, or use a QR code.";
    return page;
  }

  // ---- Lines: across the paper, or upright between blocks that sit side by side

  function drawLine(block, g, { width, height }) {
    const thick = Math.max(1, Math.round((block.style === "thick" ? 0.75 : 0.25) * g.dotsPerMm));
    const space = Math.round(g.dotsPerMm), dash = Math.round(1.5 * g.dotsPerMm);
    const upright = height !== null, long = height ?? width, wide = thick + space * 2;
    const dots = new Uint8Array(long * wide);
    for (let i = 0; i < long; i++) {
      if (block.style === "dashed" && Math.floor(i / dash) % 2) continue;
      if (!upright && (i < g.clear || i >= long - g.clear)) continue;
      for (let j = space; j < space + thick; j++) dots[upright ? i * wide + j : j * long + i] = 1;
    }
    return upright ? { dots, width: wide, height: long } : { dots, width: long, height: wide };
  }

  const DRAW = { text: drawText, image: drawPicture, qr: drawQr, barcode: drawBarcode, columns: drawColumns, line: drawLine };
  const STRETCHY = new Set(["image", "qr", "barcode"]); // these can shrink to fit a label

  // ---- Putting blocks in place

  // Puts images one after another, down the page or side by side, and centres them the other way.
  // images: [{ image, tight }], where tight ones (lines) bring their own space.
  // width or height null means as long as needed, up to longest.
  function arrange(images, { width, height, longest, gap, sideBySide = false, centre = false }) {
    const [along, across] = sideBySide ? ["width", "height"] : ["height", "width"];
    let end = 0;
    const starts = images.map(({ image, tight }, i) => {
      if (i && !tight && !images[i - 1].tight) end += gap;
      const start = end;
      end += image[along];
      return start;
    });
    const fixed = sideBySide ? width : height;
    const length = fixed ?? Math.min(longest, end);
    const breadth = sideBySide ? height : width;
    const shift = fixed && centre && end <= fixed ? Math.round((fixed - end) / 2) : 0;
    const items = images.map(({ image }, i) => {
      const at = starts[i] + shift, side = Math.floor((breadth - image[across]) / 2);
      return sideBySide ? { image, x: at, y: side } : { image, x: side, y: at };
    });
    const page = sideBySide ? raster.compose(length, breadth, items) : raster.compose(breadth, length, items);
    return { ...page, items, cut: end > length || images.some(({ image }) => image.cut) };
  }

  // Splits what's left of a label between the blocks that can shrink. Never less than 5 mm each.
  const share = (free, count, g) => Math.max(Math.round(5 * g.dotsPerMm), Math.floor(free / Math.max(1, count)));

  // Drawing is the slow part, so each block keeps its last result until something about it changes.
  const drawn = new WeakMap();
  function draw(block, g, box, fill) {
    const { bitmap, blob, ...options } = block;
    if (options.text !== undefined) options.text = fill(options.text);
    const key = JSON.stringify([options, bitmap && [bitmap.width, bitmap.height], g, box]);
    const last = drawn.get(block);
    if (last?.key === key && last.bitmap === bitmap) return last.result;
    let result;
    try {
      result = { image: DRAW[block.type]({ ...options, bitmap }, g, box) };
    } catch (error) {
      result = { image: null, error: error.message };
    }
    drawn.set(block, { key, bitmap, result });
    return result;
  }

  // blocks: see editor.js. fill(text) replaces placeholders. Resolves to
  // { page: { dots, width, height } or null when there's nothing to print, cut, hasPicture, notes, places }
  // where notes maps blocks to { error } (it can't be printed) or { warning }, and places maps them to
  // { x, y, width, height } on the page.
  function render(blocks, g, { fill = (text) => text } = {}) {
    const notes = new Map();
    const lone = blocks.length === 1;
    const gap = Math.round(g.dotsPerMm);
    const sideBySide = g.sideways && (!lone || !g.width);
    const images = new Map();
    const paint = (block, box) => {
      const { image, error } = draw(block, g, box, fill);
      if (error) notes.set(block, { error });
      else if (image?.warning) notes.set(block, { warning: image.warning });
      if (image) images.set(block, { image, tight: block.type === "line" });
    };
    const spaces = () => Math.max(0, blocks.length - 1) * gap;
    const used = (side) => [...images.values()].reduce((n, { image }) => n + image[side], spaces());

    if (!sideBySide) {
      const box = { width: g.width, height: null };
      if (lone && blocks[0].type === "image") paint(blocks[0], { width: g.width, height: g.height });
      else if (!g.height) for (const block of blocks) paint(block, box);
      else {
        for (const block of blocks) if (!STRETCHY.has(block.type)) paint(block, box);
        const rest = blocks.filter((b) => STRETCHY.has(b.type));
        const height = Math.min(g.height, share(g.height - used("height"), rest.length, g));
        for (const block of rest) paint(block, { width: g.width, height });
      }
    } else {
      // Along a label: pictures and codes use its full height, and text gets the rest of the length.
      const { height } = g;
      const written = blocks.filter((b) => b.type === "text" || b.type === "columns");
      for (const block of blocks) {
        if (written.includes(block)) continue;
        paint(block, { width: null, height });
        const image = images.get(block)?.image;
        if (g.width && image && block.type !== "line" && image.width > g.width / 2) paint(block, { width: Math.floor(g.width / 2), height });
      }
      const width = g.width && Math.max(Math.floor(g.width / 5), Math.floor((g.width - used("width")) / Math.max(1, written.length)));
      for (const block of written) paint(block, { width, height, atLeast: lone ? Math.round(height * 1.2) : 0 });
    }

    const ready = blocks.filter((b) => images.has(b));
    if (!ready.some((b) => b.type !== "line")) return { page: null, cut: false, hasPicture: false, notes, places: new Map() };
    const { cut, items, ...page } = arrange(ready.map((b) => images.get(b)), {
      width: g.width, height: g.height, longest: g.longest, gap, sideBySide,
      centre: sideBySide || (!g.isSheet && g.height <= 1000),
    });
    const places = new Map(items.map(({ image: { width, height }, x, y }, i) => [ready[i], { x, y, width, height }]));
    return { page, cut, hasPicture: ready.some((b) => b.type === "image"), notes, places };
  }

  // ---- Several prints of one design

  const PLACEHOLDER = /\{n\}|\{item\}/g;

  // Works out how many prints a design makes. {n} is first, first + 1 and so on, keeping any zeros in
  // front, and {item} goes through the lines of list, with copies prints of each.
  // Returns { count, varies, uses, noList, fill(i) }, where fill(i) fills in the text of print i.
  function series(blocks, { copies = 1, first = "1", list = "" } = {}) {
    const used = new Set(blocks.flatMap(({ text }) => text?.match(PLACEHOLDER) ?? []));
    const lines = list.split("\n").map((line) => line.trim()).filter(Boolean);
    const items = used.has("{item}") && lines.length ? lines : ["{item}"];
    const digits = first.replace(/\D/g, "") || "1";
    const count = items.length * copies;
    return {
      count,
      varies: count > 1 && (used.has("{n}") || items.length > 1),
      uses: { number: used.has("{n}"), item: used.has("{item}") },
      noList: used.has("{item}") && !lines.length,
      fill: (i) => (text) => text.replace(PLACEHOLDER, (word) => (word === "{n}"
        ? String(BigInt(digits) + BigInt(i)).padStart(digits.length, "0")
        : items[Math.floor(i / copies)])),
    };
  }

  TP.layout = { geometry, render, arrange, series };
})();
