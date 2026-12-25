// Luck Jingle printers: the small ones and the A4 ones.
// Ported from TiMini-Print, Copyright 2026 Daniel Banecki, Apache License 2.0 (see licences/).
// Changed: rewritten in JavaScript for the browser, black and white only, one page per job.
(() => {
  "use strict";
  const TP = globalThis.WebThermalPrint;
  const { Session, join, send, ask, startsWith } = TP.core;

  const OK = [0x4f, 0x4b];
  const twoBytes = (reply) => reply.length >= 2;
  const confirmed = (reply) => startsWith(reply, OK) || reply[0] === 0xaa;

  const FAULT_BITS = [[2, "cover"], [4, "paper"], [8, "battery"], [0x50, "hot"], [1, "busy"]];
  const statusFault = ([flags]) => FAULT_BITS.find(([mask]) => flags & mask)?.[1];

  // Recipe per kind of paper: type tells the printer what's loaded, finish is how the page ends.
  const feed = (type) => ({ type, finish: "feed" });
  const position = (type, extra) => ({ type, finish: "position", ...extra });
  const between = { before: 81, after: 80 }; // line up with the mark before and after
  const PLAIN = 16, TAG = 32, FOLDER = 48, TATTOO = 64, BLACK_TAG = 80;

  const a4 = (plain, folder, tattoo) => ({
    plain: feed(plain), tag: position(TAG, between), black_tag: position(BLACK_TAG, between), folder, tattoo: feed(tattoo),
  });
  const A4_TATTOO = a4(PLAIN, position(FOLDER, between), TATTOO);
  const LUCKP = a4(undefined, position(undefined), undefined);
  const early = (recipes) => Object.fromEntries(Object.entries(recipes).map(([mode, r]) => [mode, { ...r, early: true }]));
  const LUJIANG = {
    plain: { ...feed(), last: true }, tag: position(TAG, { last: true }), black_tag: position(BLACK_TAG, { last: true }), tattoo: feed(TATTOO),
  };
  const QIRUI = { plain: feed(), tag: position(), black_tag: position(), tattoo: feed(TATTOO) };

  // dots: how far to feed at the end on 200 and 300 dpi printers
  const FAMILIES = {
    luck_normal: {
      recipes: { plain: feed(), tag: position(TAG, { silent: true }), black_tag: position(), tattoo: feed(TATTOO) },
      dots: [80, 120],
    },
    luck_normal_a4: { recipes: a4(PLAIN, position(FOLDER, between), PLAIN), dots: [144, 216] },
  };
  const VARIANTS = {
    lujiang_normal: { recipes: LUJIANG },
    lujiang_normal_h: { recipes: LUJIANG },
    qirui_q1: { recipes: QIRUI, enable: 2 },
    qirui_q2: { recipes: QIRUI, enable: 2, dots: [80, 130] },
    luckp_a41: { recipes: LUCKP, speeds: true },
    luckp_a42: { recipes: LUCKP },
    lujiang_a4: { recipes: A4_TATTOO, dots: [96, 216], patience: 120_000 },
    a4_tattoo_64: { recipes: A4_TATTOO },
    a4_tattoo_64_endline96: { recipes: A4_TATTOO, dots: [96, 216] },
    u8: { recipes: A4_TATTOO },
    apl86: { recipes: early(A4_TATTOO) },
    d80: { recipes: A4_TATTOO },
    d80h: { recipes: A4_TATTOO },
    a49h: { recipes: A4_TATTOO, dots: [144, 96] },
    a80h_way1: {},
  };

  function build(job) {
    const { recipes, dots, enable = 3, speeds, patience = 70_000 } = { ...FAMILIES[job.setup.family], ...VARIANTS[job.variant] };
    const recipe = recipes[job.paper.mode ?? "plain"];
    const paperType = () => {
      const data = [0x1f, 0x80, 1, recipe.type];
      return recipe.silent ? send(data) : ask(data, twoBytes, { ms: 3000 });
    };
    const required = { ms: 3000, required: true };
    return [
      ...(job.density === undefined ? [] : [ask([0x10, 0xff, 0x10, 0, job.density], twoBytes, { ...required, good: (r) => r.length === 2 && startsWith(r, OK) })]),
      ...(speeds && job.speed !== undefined ? [ask([0x10, 0xff, 0xc0, job.speed], twoBytes, { ...required, good: (r) => startsWith(r, OK) })] : []),
      ask([0x10, 0xff, 0x40], (r) => r.length > 0, { ...required, good: ([flags]) => !(flags & 0x5f), fault: statusFault }),
      ...(recipe.type && recipe.early ? [paperType()] : []),
      send([0x10, 0xff, 0xf1, enable]),
      send(new Uint8Array(12)),
      ...(recipe.type && !recipe.early ? [paperType()] : []),
      ...(recipe.before ? [send([0x1f, 0x11, recipe.before])] : []),
      send(job.encoding === "luck_normal_compressed" ? TP.escpos.compressed(job.page, [0x1f, 0x10]) : TP.escpos.blocks(job.page)[0]),
      send(recipe.finish === "position" ? [0x1d, 0x0c] : [0x1b, 0x4a, dots[job.setup.dpi === 300 ? 1 : 0]]),
      ...(recipe.last ? [send([0x1b, 0xbb, 0xbb])] : []),
      ...(recipe.after ? [send([0x1f, 0x11, recipe.after])] : []),
      ask([0x10, 0xff, 0xf1, 0x45], confirmed, { ms: patience, final: true }),
    ];
  }

  class LuckSession extends Session {
    // The A41's darkness scale and speed command depend on its firmware.
    async start() {
      if (this.setup.variant !== "luckp_a41") return undefined;
      let heard = new Uint8Array(0);
      await this.link.ask([0x10, 0xff, 0x20, 0xf1], (bytes) => { heard = bytes; return false; }, 1000);
      const version = String.fromCharCode(...heard).replace(/^[\0- ]+|[\0- ]+$/g, "").toLowerCase().replaceAll("v", "");
      const scale = !heard.length ? [0, 7, 15] : version < "1.26" ? [0, 1, 2] : [1, 8, 15];
      return { setup: { ...this.setup, density: [scale, scale], speed: heard.length && version >= "1.26" ? this.setup.speed ?? [4, 4] : undefined } };
    }
  }

  const luck = { build, Session: LuckSession, ble: { packet: 20, delay: 50, acknowledged: 180 } };
  TP.drivers.luck_normal = luck;
  TP.drivers.luck_normal_a4 = luck;
})();
