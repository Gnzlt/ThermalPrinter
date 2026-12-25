// A small zlib compressor. Some printers only have room to look back 1 KB, and the browser's own
// CompressionStream always looks back 32 KB, so its output would come out as garbage on them.
(() => {
  "use strict";
  const TP = (globalThis.WebThermalPrint ??= {});
  const REACH = 1024 - 262; // what zlib itself uses with a 1 KB window
  const MIN = 3, MAX = 258;

  const table = (count, extraBits, first) => {
    const out = [];
    for (let i = 0, value = first; i < count; i++) {
      const extra = extraBits(i);
      out.push([value, extra]);
      value += 1 << extra;
    }
    return out;
  };
  const LENGTHS = table(28, (i) => (i < 8 ? 0 : (i >> 2) - 1), 3).concat([[258, 0]]);
  const DISTANCES = table(30, (i) => (i < 4 ? 0 : (i >> 1) - 1), 1);
  const codeFor = (list, value) => {
    let code = list.length - 1;
    while (list[code][0] > value) code--;
    return code;
  };

  function deflate(data, { windowBits = 10 } = {}) {
    const out = [];
    let bits = 0, held = 0;
    const put = (value, count) => {
      bits |= value << held;
      held += count;
      while (held >= 8) { out.push(bits & 255); bits >>>= 8; held -= 8; }
    };
    // Huffman codes go in most significant bit first.
    const code = (value, count) => {
      let reversed = 0;
      for (let i = 0; i < count; i++) reversed |= ((value >> i) & 1) << (count - 1 - i);
      put(reversed, count);
    };
    const symbol = (n) => {
      if (n < 144) code(0x30 + n, 8);
      else if (n < 256) code(0x190 + n - 144, 9);
      else if (n < 280) code(n - 256, 7);
      else code(0xc0 + n - 280, 8);
    };

    const header = ((windowBits - 8) << 12) | 0x0800 | 0x80;
    const checked = header + (31 - (header % 31));
    out.push(checked >> 8, checked & 255);
    put(1, 1); // the last block
    put(1, 2); // with the standard codes

    const recent = new Map(); // three bytes -> the last places they were seen
    const keyAt = (i) => data[i] | (data[i + 1] << 8) | (data[i + 2] << 16);
    const remember = (i) => {
      if (i + MIN > data.length) return;
      const key = keyAt(i), places = recent.get(key);
      if (!places) recent.set(key, [i]);
      else { places.push(i); if (places.length > 8) places.shift(); }
    };
    for (let i = 0; i < data.length;) {
      let length = 0, distance = 0;
      const places = i + MIN <= data.length ? recent.get(keyAt(i)) : undefined;
      for (let p = (places?.length ?? 0) - 1; p >= 0 && i - places[p] <= REACH; p--) {
        const most = Math.min(MAX, data.length - i);
        let n = MIN;
        while (n < most && data[places[p] + n] === data[i + n]) n++;
        if (n > length) { length = n; distance = i - places[p]; }
        if (n === most) break;
      }
      if (!length) { symbol(data[i]); remember(i++); continue; }
      const l = codeFor(LENGTHS, length), d = codeFor(DISTANCES, distance);
      symbol(257 + l);
      put(length - LENGTHS[l][0], LENGTHS[l][1]);
      code(d, 5);
      put(distance - DISTANCES[d][0], DISTANCES[d][1]);
      for (const end = i + length; i < end; i++) remember(i);
    }
    symbol(256);
    if (held) out.push(bits & 255);

    let a = 1, b = 0;
    for (const byte of data) { a = (a + byte) % 65521; b = (b + a) % 65521; }
    out.push(b >> 8, b & 255, a >> 8, a & 255);
    return Uint8Array.from(out);
  }

  TP.zlib = { deflate };
})();
