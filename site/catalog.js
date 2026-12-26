// Printer catalogue lookup, name matching (matching TiMini-Print's detect_model), and built-in models.
// Matching rules follow TiMini-Print, Copyright 2026 Daniel Banecki, Apache License 2.0 (see licences/).
// NIIMBOT models, print head widths and label offsets follow niimbot-web-bluetooth, Copyright 2026 iscarelli,
// MIT License (see licences/).
// Extra Cat-Printer names (_ZZ00, MXTP) come from Cat-Printer's CC0 printer_lib/models.py.
(() => {
  "use strict";
  const TP = (globalThis.WebThermalPrint ??= {});

  const EXTRA_APPS = {
    anko: "anko",
    escpos: "ESC/POS",
    cat_cc0: "Cat Printer",
  };

  const EXTRA_PAPERS = {
    receipt_58_plain: { label: "58 mm roll (tear off)", mode: "plain", width: 384, mm: [58, null] },
    receipt_58_cut: { label: "58 mm roll (auto-cut)", mode: "cut", width: 384, mm: [58, null] },
    receipt_80_plain: { label: "80 mm roll (tear off)", mode: "plain", width: 576, mm: [80, null] },
    receipt_80_cut: { label: "80 mm roll (auto-cut)", mode: "cut", width: 576, mm: [80, null] },
  };

  // Adds label sizes to EXTRA_PAPERS and returns their keys. sizes: [mm across, mm along, { shift, name }].
  // head: how many dots wide it prints. Labels wider than that keep a white edge.
  // shift: how many rows too early (above 0) or too late (below 0) that label starts, measured on paper.
  // turned: these labels are read along the tape.
  function niimbotPapers(model, { dpi, head, turned }, sizes) {
    const dots = (mm) => Math.round((mm * dpi) / 25.4);
    const keys = sizes.map(([across, along, { shift = 0, name = "" } = {}]) => {
      const key = `niimbot_${model}_${across}x${along}`, rows = dpi === 203 ? along * 8 : dots(along);
      EXTRA_PAPERS[key] = {
        label: `${across} × ${along} mm ${name || "labels"}`, mode: "tag", mm: [across, along],
        width: Math.min(head, dpi === 203 ? across * 8 : dots(across)),
        height: rows - Math.abs(shift), top: Math.max(0, shift), rasterHeight: rows,
        ...(turned && { rotate: 90 }),
      };
      return key;
    });
    const other = `niimbot_${model}_other`;
    EXTRA_PAPERS[other] = { label: "Other labels (as long as the design)", mode: "tag", width: head, ...(turned && { rotate: 90 }) };
    return [...keys, other];
  }
  const LABELS_WIDE = [[40, 30], [30, 20], [50, 50], [50, 80], [40, 60], [30, 45, { name: "cable flags" }], [25, 38, { name: "cable flags" }]];

  // numbers: what the printer answers when asked which model it is.
  // percent: gives its battery as a percentage. bundle: takes several rows in each write.
  function niimbotModel(key, label, prefixes, { head, turned, over, hint, ...setup }, sizes) {
    const papers = niimbotPapers(key, { dpi: setup.dpi, head, turned }, sizes);
    return {
      key: `niimbot_${key}`, label, names: [label], apps: ["com.gengcon.android.jccloudprinter"], over, hint,
      rules: [{ prefixes, exact: [label, ...prefixes.map((p) => p.replace(/[-_ ]$/, ""))] }], spaces: "preserve", keywords: ["niimbot", "label", "sticker"],
      setup: {
        family: "niimbot", density: [[1, 2, 3, 4, 5], [1, 2, 3, 4, 5]], stream: [180, 10],
        paper: papers[0], papers, ...setup,
      },
    };
  }
  // The first NIIMBOT models are in models.js, without label sizes.
  const NIIMBOT_SMALL = niimbotPapers("d110", { dpi: 203, head: 96, turned: true }, [[12, 22], [12, 30], [12, 40], [15, 30], [15, 50, { shift: -2 }]]);
  const NIIMBOT_FIRST = new Set(["niimbot_d11", "niimbot_d11s", "niimbot_d110"]);

  const NIIMBOT_MODELS = [
    niimbotModel("b1", "B1", ["B1-", "B1_", "B1 "],
      { variant: "b1", dpi: 203, head: 384, numbers: [4096, 4098], bundle: true }, [[50, 30, { shift: 4 }], ...LABELS_WIDE]),
    niimbotModel("b1_pro", "B1 Pro", ["B1-", "B1_", "B1 "],
      { variant: "v4", dpi: 300, head: 576, numbers: [4097], percent: true }, [[50, 30], ...LABELS_WIDE]),
    niimbotModel("b2_pro", "B2 Pro", ["B2 Pro", "B2_Pro", "B2Pro"],
      { variant: "v4", dpi: 300, head: 576, numbers: [6912], percent: true }, [[50, 30], ...LABELS_WIDE]),
    // It could print a little wider, but its ribbon drifts.
    niimbotModel("m2_h", "M2-H", ["M2_H", "M2-H"],
      { variant: "b1", dpi: 300, head: 567, numbers: [4608], bundle: true, over: true }, [[50, 30], ...LABELS_WIDE]),
    niimbotModel("d11_h", "D11_H", ["D11_H"],
      { variant: "v4", dpi: 300, head: 144, turned: true, numbers: [528], bundle: true, over: true },
      [[15, 30], [12, 22, { shift: -6 }], [12, 30], [12, 40], [15, 50]]),
    niimbotModel("d110_m", "D110_M", ["D110_M"],
      { variant: "v4", dpi: 203, head: 96, turned: true, numbers: [2320], over: true }, [[15, 50], [12, 22], [12, 30], [12, 40], [15, 30]]),
    // Sold as 300 dpi, but it prints at 203.
    niimbotModel("n1", "N1", ["N1-", "N1_"],
      { variant: "b1", dpi: 203, head: 96, turned: true, numbers: [3586], density: [[1, 2, 3], [1, 2, 3]] }, [[14, 50, { shift: -1 }]]),
  ];

  const CAT_GB01_SETUP = {
    family: "tiny",
    encoding: "tiny_raw",
    dpi: 200,
    energy: [[8000, 12000, 17500], [0, 0, 0]],
    speed: [35, 25],
    feeds: 2,
    oneLength: 8,
    stream: [180, 4],
    paper: "default_384r",
    papers: ["default_384r"],
  };

  const EXTRA_MODELS = [
    {
      key: "receipt_58",
      label: "58 mm receipt printer",
      names: ["58 mm receipt printer", "ESC/POS 58 mm"],
      apps: ["escpos"],
      keywords: ["receipt", "pos", "escpos", "esc/pos", "58mm", "58 mm", "cutter", "thermal"],
      setup: {
        family: "receipt",
        dpi: 203,
        stream: [512, 4],
        paper: "receipt_58_plain",
        papers: ["receipt_58_plain", "receipt_58_cut"],
      },
    },
    {
      key: "receipt_80",
      label: "80 mm receipt printer",
      names: ["80 mm receipt printer", "ESC/POS 80 mm"],
      apps: ["escpos"],
      keywords: ["receipt", "pos", "escpos", "esc/pos", "80mm", "80 mm", "cutter", "thermal"],
      setup: {
        family: "receipt",
        dpi: 203,
        stream: [512, 4],
        paper: "receipt_80_plain",
        papers: ["receipt_80_plain", "receipt_80_cut"],
      },
    },
    {
      key: "receipt_58_old",
      label: "58 mm receipt printer (older)",
      names: ["58 mm receipt printer (older)"],
      apps: ["escpos"],
      hint: "try if the normal one prints nonsense",
      keywords: ["receipt", "pos", "escpos", "esc/pos", "58mm", "58 mm", "old", "thermal"],
      setup: {
        family: "receipt",
        variant: "columns",
        dpi: 203,
        stream: [512, 4],
        paper: "receipt_58_plain",
        papers: ["receipt_58_plain", "receipt_58_cut"],
      },
    },
    {
      key: "receipt_80_old",
      label: "80 mm receipt printer (older)",
      names: ["80 mm receipt printer (older)"],
      apps: ["escpos"],
      hint: "try if the normal one prints nonsense",
      keywords: ["receipt", "pos", "escpos", "esc/pos", "80mm", "80 mm", "old", "thermal"],
      setup: {
        family: "receipt",
        variant: "columns",
        dpi: 203,
        stream: [512, 4],
        paper: "receipt_80_plain",
        papers: ["receipt_80_plain", "receipt_80_cut"],
      },
    },
    {
      key: "yhk",
      label: "YHK mini printer",
      names: ["YHK", "anko JLR-79430", "JLR-79430"],
      apps: ["anko"],
      tested: true,
      keywords: ["yhk", "anko", "jlr-79430", "kmart", "target", "mini"],
      setup: {
        family: "yhk",
        dpi: 203,
        density: [[10, 15, 20, 25, 30], [10, 15, 20, 25, 30]], // below 20, solid black comes out patchy
        stream: [512, 0],
        paper: "plain_384r",
        papers: ["plain_384r"],
      },
    },
    {
      key: "cat_zz00",
      label: "_ZZ00",
      names: ["_ZZ00"],
      apps: ["cat_cc0"],
      rules: [{ prefixes: ["_ZZ00"] }],
      spaces: "preserve",
      keywords: ["cat", "zz00"],
      setup: CAT_GB01_SETUP,
    },
    {
      key: "cat_mxtp",
      label: "MXTP",
      names: ["MXTP"],
      apps: ["cat_cc0"],
      rules: [{ prefixes: ["MXTP"] }],
      spaces: "preserve",
      keywords: ["cat", "mxtp"],
      setup: CAT_GB01_SETUP,
    },
    ...NIIMBOT_MODELS,
  ];

  // ---- TiMini-Print exact detect_model matching

  function normalizeName(value, spaces) {
    if (spaces === "preserve") return value;
    if (spaces === "trim") return value.trim();
    return value.replace(/\s+/g, "");
  }

  function triggerSpecificity(trigger, matchRank) {
    const norm = trigger.replace(/\s+/g, "");
    const len = /[-_]$/.test(norm) ? norm.length - 1 : norm.length;
    let upper = 0;
    for (let i = 0; i < norm.length; i++) {
      const ch = norm[i];
      if (ch !== ch.toLowerCase() && ch === ch.toUpperCase()) upper++;
    }
    return [len, 0, matchRank, norm.length, upper];
  }

  function compareTuple(a, b) {
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
    return 0;
  }

  function bestTuple(list) {
    let best = null;
    for (const item of list) if (!best || compareTuple(item, best) > 0) best = item;
    return best;
  }

  function matchRule(model, rule, deviceName, { caseSensitive, advert }) {
    if (rule.advert && !advert) return null;
    const advertRank = rule.advert ? 2 : 0;
    const normalized = normalizeName(deviceName, model.spaces);

    if (rule.exactCase) {
      if (rule.notContains?.some((s) => normalized.includes(s))) return null;
      if (rule.contains && !rule.contains.some((s) => normalized.includes(s))) return null;
    } else if (rule.notContains) {
      const hay = caseSensitive ? normalized : normalized.toUpperCase();
      if (rule.notContains.some((s) => hay.includes(caseSensitive ? s : s.toUpperCase()))) return null;
    }

    const target = caseSensitive ? normalized : normalized.toUpperCase();
    const prep = (v) => {
      const t = normalizeName(v, model.spaces);
      return [t, caseSensitive ? t : t.toUpperCase()];
    };

    if (rule.not?.some((p) => target.startsWith(prep(p)[1]))) return null;

    const exact = [];
    for (const v of rule.exact ?? []) {
      const [t, c] = prep(v);
      if (target === c) exact.push(triggerSpecificity(t, 2));
    }
    const prefixes = [];
    for (const v of rule.prefixes ?? []) {
      const [t, c] = prep(v);
      if (target.startsWith(c)) prefixes.push(triggerSpecificity(t, 1));
    }
    const contains = [];
    for (const v of rule.contains ?? []) {
      const [t, c] = prep(v);
      if (target.includes(c)) contains.push(triggerSpecificity(t, 0));
    }
    const suffixes = [];
    for (const v of rule.suffixes ?? []) {
      const [t, c] = prep(v);
      if (c && target.endsWith(c)) suffixes.push(triggerSpecificity(t, 1));
    }

    const groups = [
      [rule.exact, exact],
      [rule.prefixes, prefixes],
      [rule.contains, contains],
      [rule.suffixes, suffixes],
    ];

    if (rule.all) {
      const picked = [];
      for (const [configured, matched] of groups) {
        if (!configured?.length) continue;
        if (!matched.length) return null;
        picked.push(bestTuple(matched));
      }
      if (!picked.length) return null;
      return [
        picked.reduce((s, v) => s + v[0], 0),
        advertRank,
        picked.reduce((s, v) => s + v[2], 0),
        picked.reduce((s, v) => s + v[3], 0),
        picked.reduce((s, v) => s + v[4], 0),
      ];
    }

    const best = bestTuple([...exact, ...prefixes, ...contains, ...suffixes]);
    if (!best) return null;
    return [best[0], best[1] + advertRank, best[2], best[3], best[4]];
  }

  let byOrigin = null;
  function originIndex() {
    if (byOrigin) return byOrigin;
    byOrigin = new Map();
    for (const model of TP.catalogue.models) {
      for (const app of model.apps) {
        let list = byOrigin.get(app);
        if (!list) { list = []; byOrigin.set(app, list); }
        for (const rule of model.rules ?? []) list.push([model, rule]);
      }
    }
    return byOrigin;
  }

  // Matches TiMini-Print's PrinterCatalog.detect_model(name) without MAC address.
  // When advert is true, assumes BLE manufacturer-data rules can match.
  function detectCatalogue(name, { advert = false } = {}) {
    if (!name) return [];
    const found = new Set();
    for (const entries of originIndex().values()) {
      for (const caseSensitive of [true, false]) {
        let best = null;
        let winners = [];
        for (const [model, rule] of entries) {
          const spec = matchRule(model, rule, name, { caseSensitive, advert });
          if (!spec) continue;
          const cmp = best ? compareTuple(spec, best) : 1;
          if (cmp > 0) { best = spec; winners = [model.key]; }
          else if (cmp === 0) winners.push(model.key);
        }
        if (winners.length) {
          for (const key of winners) found.add(key);
          break;
        }
      }
    }
    return [...found];
  }

  // ---- Normalized model catalogue

  let modelsList = null;
  let modelsByKey = null;

  function resolvePaper(key) {
    const def = EXTRA_PAPERS[key] ?? TP.catalogue.papers[key];
    return def ? { key, ...def } : null;
  }

  function appName(id) {
    return EXTRA_APPS[id] ?? TP.catalogue.apps[id] ?? id;
  }

  function widthMm(setup, paper) {
    if (paper.mm?.[0]) return Math.round(paper.mm[0]);
    const dpi = setup.dpi || 203;
    return Math.round((paper.width / dpi) * 25.4);
  }

  function familyHint(setup) {
    if (setup.family === "v5x") return "V5X (newer)";
    if (setup.family === "v5g") return "V5G (older)";
    if (setup.family === "v5c") return "V5C";
    return "";
  }

  function buildModels() {
    if (modelsList) return;
    const cat = TP.catalogue;
    const list = [];
    const byKey = new Map();

    const add = (entry, setup, setupId) => {
      const sizes = NIIMBOT_FIRST.has(entry.key) ? [...setup.papers, ...NIIMBOT_SMALL.slice(0, -1)] : setup.papers;
      const papers = sizes.map(resolvePaper).filter(Boolean);
      const defaultPaper = resolvePaper(setup.paper) ?? papers[0];
      const appNames = entry.apps.map(appName);
      const label = entry.label ?? (entry.key === "v5x" ? "MXW01 / V5X" : entry.names[0]);
      const aliases = entry.names.filter((n) => n !== label);
      const width = widthMm(setup, defaultPaper);
      const hint = entry.hint ?? familyHint(setup);
      const searchParts = [
        entry.key, label, ...entry.names, ...appNames, ...(entry.keywords ?? []),
        hint, `${width}mm`, `${width} mm`, `${setup.dpi}dpi`,
        ...papers.map((p) => p.label),
      ];
      const model = {
        key: entry.key,
        label,
        names: entry.names,
        aliases,
        apps: entry.apps,
        appNames,
        tested: Boolean(entry.tested),
        setup,
        setupId,
        papers,
        defaultPaper,
        widthMm: width,
        hint,
        searchText: searchParts.join(" ").toLowerCase(),
      };
      list.push(model);
      byKey.set(model.key, model);
    };

    for (const extra of EXTRA_MODELS) add(extra, extra.setup, `extra:${extra.key}`);
    for (const raw of cat.models) add(raw, cat.setups[raw.setup], `cat:${raw.setup}`);

    modelsList = list;
    modelsByKey = byKey;
  }

  function allModels() {
    buildModels();
    return modelsList;
  }

  function getModel(key) {
    buildModels();
    return modelsByKey.get(key) ?? null;
  }

  // The NIIMBOT model with this number, or null if it's not one of the newer ones.
  const niimbotModelOf = (number) => allModels().find((m) => m.setup.numbers?.includes(number)) ?? null;

  function describeModel(model) {
    const parts = [model.appNames.join(" / ")];
    if (model.hint) parts.push(model.hint);
    parts.push(`${model.widthMm} mm`);
    if (model.setup.dpi >= 280) parts.push(`${model.setup.dpi} dpi`);
    if (model.tested) parts.push("tested");
    return parts.join(" · ");
  }

  // Matches a live Bluetooth or USB device name to candidate models, applying browser-specific rules:
  // - Includes advert-gated V5X models alongside V5G because browsers hide BLE manufacturer data.
  // - Routes YHK names to yhk.js (with ToPrint's YHK as the alternative).
  // - Extras marked over have names the catalogue takes for something else, so they win.
  // - Falls back to the other extras (_ZZ00, MXTP, most NIIMBOT ones) when the catalogue has no match.
  // - Collapses duplicates that share the exact same setup.
  function matchDeviceName(name) {
    buildModels();
    if (!name || !name.trim()) return [];
    const plain = detectCatalogue(name, { advert: false });
    const withAdvert = detectCatalogue(name, { advert: true });
    let keys = [...new Set([...plain, ...withAdvert])];

    const isYhk = name.trim().toUpperCase().startsWith("YHK");
    if (isYhk) {
      keys = keys.filter((k) => k !== "instaprint_ctp500_coreprint");
      keys.unshift("yhk");
    }

    const extras = EXTRA_MODELS.filter((extra) =>
      extra.rules?.some((r) => matchRule(extra, r, name, { caseSensitive: false, advert: false })));
    const over = extras.filter((extra) => extra.over);
    if (over.length || !keys.length) keys = (over.length ? over : extras).map((extra) => extra.key);

    const seenSetups = new Set();
    const result = [];
    for (const key of keys) {
      const model = modelsByKey.get(key);
      if (!model || seenSetups.has(model.setupId)) continue;
      seenSetups.add(model.setupId);
      result.push(model);
    }
    return result;
  }

  // Decides which model a newly connected printer is. The first of these to give an answer wins:
  // 1. saved: what the user said about this printer before (device name -> model key)
  // 2. its name, unless several models share it and neither the user's pick nor the printer settles which
  // 3. picked: the model the user chose on the page
  // 4. identify(): asking the printer
  // 5. an ordinary receipt printer
  // Asking comes last because a printer that doesn't know a question may take it as text to print.
  // Resolves to { model, how }, or null if the user closed the choice.
  async function chooseModel({
    name = "", about = name, saved = {}, picked = null,
    supports = () => true, narrow = async (list) => list, identify = async () => null, choose = async () => null,
  }) {
    const remembered = name && getModel(saved[name]);
    if (remembered && supports(remembered.setup)) return { model: remembered, how: "saved" };

    let candidates = matchDeviceName(name);
    const usable = candidates.filter((m) => supports(m.setup));
    if (usable.length) candidates = usable;
    if (candidates.length > 1) {
      if (candidates.includes(picked)) return { model: picked, how: "picked" };
      candidates = await narrow(candidates);
    }
    if (candidates.length === 1) return { model: candidates[0], how: "name" };
    if (candidates.length > 1) {
      const model = await choose(candidates);
      return model && { model, how: "chosen" };
    }

    if (picked && supports(picked.setup)) return { model: picked, how: "picked" };
    const answer = await identify();
    if (answer && answer !== "receipt_58") return { model: getModel(answer), how: "asked" };
    const wide = /(^|\D)80\s*(mm)?(\D|$)/i.test(about);
    return { model: getModel(wide ? "receipt_80" : "receipt_58"), how: answer ? "asked" : "fallback" };
  }

  function searchModels(query) {
    buildModels();
    const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return modelsList;
    const scored = [];
    for (const model of modelsList) {
      if (!terms.every((t) => model.searchText.includes(t))) continue;
      const lowerLabel = model.label.toLowerCase();
      const q = terms.join(" ");
      let rank = 2;
      if (lowerLabel === q || model.names.some((n) => n.toLowerCase() === q)) rank = 0;
      else if (lowerLabel.startsWith(q) || model.names.some((n) => n.toLowerCase().startsWith(q))) rank = 1;
      scored.push([rank, model]);
    }
    scored.sort((a, b) => a[0] - b[0]);
    return scored.map((s) => s[1]);
  }

  // Known Bluetooth name filters for navigator.bluetooth.requestDevice().
  // Collapses redundant prefixes (e.g. D11 covers D11-, D110, D11S) and includes vendor services.
  function bluetoothFilters(serviceUuids = []) {
    buildModels();
    const prefixes = new Set();
    const exacts = new Set();
    const collect = (rules) => {
      for (const rule of rules ?? []) {
        for (const p of rule.prefixes ?? []) if (p.trim()) prefixes.add(p);
        for (const e of rule.exact ?? []) if (e.trim()) exacts.add(e);
      }
    };
    for (const model of TP.catalogue.models) collect(model.rules);
    for (const extra of EXTRA_MODELS) collect(extra.rules);
    prefixes.add("YHK");

    const sortedPrefixes = [...prefixes].sort((a, b) => a.length - b.length || a.localeCompare(b));
    const keptPrefixes = [];
    for (const p of sortedPrefixes) {
      if (!keptPrefixes.some((shorter) => p.startsWith(shorter))) keptPrefixes.push(p);
    }
    const keptExacts = [...exacts].filter((e) => !keptPrefixes.some((p) => e.startsWith(p))).sort();

    return [
      ...keptPrefixes.map((namePrefix) => ({ namePrefix })),
      ...keptExacts.map((name) => ({ name })),
      ...serviceUuids.map((uuid) => ({ services: [uuid] })),
    ];
  }

  TP.catalog = {
    detectCatalogue,
    matchDeviceName,
    allModels,
    getModel,
    niimbotModel: niimbotModelOf,
    chooseModel,
    describeModel,
    searchModels,
    bluetoothFilters,
  };
})();
