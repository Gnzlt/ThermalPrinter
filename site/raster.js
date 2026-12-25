// Turns pixels into the 1-bit rows the printer expects. No DOM access, so it also runs in Node.
// These are classic scripts, not modules, so index.html also works when opened straight from disk.
// atkinson and ordered are ported from TiMini-Print, Copyright 2026 Daniel Banecki, Apache License 2.0
// (see licences/). Changed: rewritten in JavaScript, working on arrays of brightness.
(() => {
  "use strict";
  const TP = (globalThis.WebThermalPrint ??= {});

  // RGBA -> brightness 0..255, blended onto white paper. brightness and contrast are -100..100.
  function toGray(rgba, brightness = 0, contrast = 0) {
    const gray = new Float32Array(rgba.length / 4);
    const gain = contrast >= 0 ? 1 + contrast / 50 : 1 + contrast / 100;
    for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
      const alpha = rgba[p + 3] / 255;
      const luma = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
      const onPaper = luma * alpha + 255 * (1 - alpha);
      gray[i] = Math.min(255, Math.max(0, (onPaper - 128) * gain + 128 + brightness * 1.28));
    }
    return gray;
  }

  // Returns one byte per dot, 1 = black.
  function threshold(gray) {
    return Uint8Array.from(gray, (v) => (v < 128 ? 1 : 0));
  }

  // Floyd-Steinberg error diffusion.
  function dither(gray, width, height) {
    const g = Float32Array.from(gray);
    const dots = new Uint8Array(g.length);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        const black = g[i] < 128;
        dots[i] = black ? 1 : 0;
        const error = g[i] - (black ? 0 : 255);
        if (x + 1 < width) g[i + 1] += (error * 7) / 16;
        if (y + 1 < height) {
          if (x > 0) g[i + width - 1] += (error * 3) / 16;
          g[i + width] += (error * 5) / 16;
          if (x + 1 < width) g[i + width + 1] += error / 16;
        }
      }
    }
    return dots;
  }

  // Atkinson error diffusion. It drops a quarter of the error, so light areas stay clean and edges crisp.
  function atkinson(gray, width, height) {
    const g = Float64Array.from(gray);
    const dots = new Uint8Array(g.length);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        const black = g[i] < 128;
        dots[i] = black ? 1 : 0;
        const error = (g[i] - (black ? 0 : 255)) / 8;
        const spread = (at) => { g[at] = Math.min(255, Math.max(0, g[at] + error)); };
        if (x + 1 < width) spread(i + 1);
        if (x + 2 < width) spread(i + 2);
        if (y + 1 < height) {
          if (x > 0) spread(i + width - 1);
          spread(i + width);
          if (x + 1 < width) spread(i + width + 1);
        }
        if (y + 2 < height) spread(i + width * 2);
      }
    }
    return dots;
  }

  // Compares each dot with a repeating 8 x 8 grid of levels, which gives an even, regular pattern.
  const grid = (size) => {
    if (size === 1) return [[0]];
    const half = grid(size / 2);
    const quarter = (row, add) => row.map((level) => level * 4 + add);
    return [...half.map((row) => [...quarter(row, 0), ...quarter(row, 2)]), ...half.map((row) => [...quarter(row, 3), ...quarter(row, 1)])];
  };
  const LEVELS = grid(8).flat().map((level) => ((level + 0.5) * 255) / 64);
  function ordered(gray, width) {
    return Uint8Array.from(gray, (v, i) => (v <= LEVELS[(Math.floor(i / width) % 8) * 8 + ((i % width) % 8)] ? 1 : 0));
  }

  // The part of a picture that isn't white, or null if all of it is.
  function contentBox(gray, width, height, white = 240) {
    let left = width, right = -1, top = height, bottom = -1;
    for (let i = 0; i < gray.length; i++) {
      if (gray[i] >= white) continue;
      const x = i % width, y = (i - x) / width;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      bottom = y;
    }
    return right < 0 ? null : { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
  }

  // One byte per dot -> packed rows, leftmost dot in the most significant bit.
  function pack(dots, width, height) {
    const stride = Math.ceil(width / 8);
    const data = new Uint8Array(stride * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (dots[y * width + x]) data[y * stride + (x >> 3)] |= 0x80 >> (x & 7);
      }
    }
    return { data, stride, height };
  }

  // Adds white around a page of dots. A negative left or top cuts that many columns or rows off instead.
  function pad(page, { left = 0, right = 0, top = 0, bottom = 0 }) {
    if (!left && !right && !top && !bottom) return page;
    const width = page.width + left + right, height = page.height + top + bottom;
    const dots = new Uint8Array(width * height);
    for (let y = Math.max(0, -top); y < page.height; y++) {
      const from = y * page.width + Math.max(0, -left);
      dots.set(page.dots.subarray(from, (y + 1) * page.width), (y + top) * width + Math.max(0, left));
    }
    return { dots, width, height };
  }

  function mirror({ dots, width, height }) {
    const out = new Uint8Array(dots.length);
    for (let y = 0; y < height; y++) out.set(dots.slice(y * width, (y + 1) * width).reverse(), y * width);
    return { dots: out, width, height };
  }

  // Rotates a page of dots clockwise by 0, 90, 180 or 270 degrees (matches TiMini-Print).
  function rotate(page, degrees) {
    const angle = ((degrees % 360) + 360) % 360;
    if (!angle) return page;
    const { dots, width, height } = page;
    const quarter = angle === 90 || angle === 270;
    const outW = quarter ? height : width, outH = quarter ? width : height;
    const out = new Uint8Array(dots.length);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const dot = dots[y * width + x];
        if (!dot) continue;
        const ox = angle === 90 ? height - 1 - y : angle === 180 ? width - 1 - x : y;
        const oy = angle === 90 ? x : angle === 180 ? height - 1 - y : width - 1 - x;
        out[oy * outW + ox] = 1;
      }
    }
    return { dots: out, width: outW, height: outH };
  }

  // Makes every dot across dots wide and down dots high.
  function enlarge(page, across, down = across) {
    const width = page.width * across, height = page.height * down;
    const dots = new Uint8Array(width * height);
    for (let y = 0; y < page.height; y++) {
      const from = y * down * width;
      for (let x = 0; x < page.width; x++) if (page.dots[y * page.width + x]) dots.fill(1, from + x * across, from + (x + 1) * across);
      for (let n = 1; n < down; n++) dots.copyWithin(from + n * width, from, from + width);
    }
    return { dots, width, height };
  }

  // Places images on a white page. Whatever falls outside is cut off.
  function compose(width, height, items) {
    const dots = new Uint8Array(width * height);
    for (const { image, x, y } of items) {
      const left = Math.max(0, -x), right = Math.min(image.width, width - x);
      if (left >= right) continue;
      for (let row = Math.max(0, -y); row < Math.min(image.height, height - y); row++) {
        dots.set(image.dots.subarray(row * image.width + left, row * image.width + right), (y + row) * width + x + left);
      }
    }
    return { dots, width, height };
  }

  // The same packed rows with the leftmost dot in the least significant bit.
  const REVERSED = Uint8Array.from({ length: 256 }, (_, b) => {
    let r = 0;
    for (let i = 0; i < 8; i++) if (b & (1 << i)) r |= 0x80 >> i;
    return r;
  });
  const flipBits = (bytes) => bytes.map((b) => REVERSED[b]);

  TP.raster = { toGray, threshold, dither, atkinson, ordered, contentBox, pack, pad, mirror, rotate, enlarge, compose, flipBits };
})();
