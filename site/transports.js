// Bluetooth LE, Classic Bluetooth (Web Serial) and USB connections for all printer families.
// BLE channel discovery follows TiMini-Print, Copyright 2026 Daniel Banecki, Apache License 2.0 (see licences/).
(() => {
  "use strict";
  const TP = (globalThis.WebThermalPrint ??= {});
  const { sleep, hex, startsWith } = TP.core;

  const uuid = (short) => `0000${short}-0000-1000-8000-00805f9b34fb`;
  const normalizeUuid = (value) => {
    const s = String(value ?? "").trim().toLowerCase();
    return /^[0-9a-f]{4,8}$/.test(s) ? `${s.padStart(8, "0")}-0000-1000-8000-00805f9b34fb` : s;
  };

  const MAX_BLE_PACKET = 180;
  const SMALL_BLE_PACKET = 20;
  const USB_CHUNK = 1024;
  const YHK_USB = { vendorId: 0x4c4a, productId: 0x4155 };
  const SPP_UUID = uuid("1101");

  const UART_SERVICES = new Set([
    uuid("ae30"), uuid("ae3a"), uuid("ae00"), uuid("ae80"),
    uuid("ff00"), "0000ff00-c243-40b9-ac41-a10ba3ad5d1a",
    uuid("ab00"), "49535343-fe7d-4ae5-8fa9-9fafd205e455",
  ]);
  const UART_WRITERS = new Set([
    uuid("ae01"), uuid("ae3b"), uuid("ae81"),
    uuid("ff02"), "0000ff02-c243-40b9-ac41-a10ba3ad5d1a",
    uuid("ab01"), "49535343-8841-43f4-a8d4-ecbe34729bb3",
  ]);
  const UART_READERS = new Set([
    uuid("ae02"), uuid("ae04"), uuid("ae3c"),
    uuid("ff01"), "0000ff01-c243-40b9-ac41-a10ba3ad5d1a",
    uuid("ff03"), "0000ff03-c243-40b9-ac41-a10ba3ad5d1a",
    uuid("ab03"), "49535343-1e4d-4bd9-ba61-23c647249616",
  ]);
  const METADATA_SERVICES = new Set([uuid("1800"), uuid("1801"), uuid("180a"), uuid("180f")]);

  // Every GATT service the site may need to talk to across all families and generic receipt printers.
  const ALL_BLE_SERVICES = [...new Set([
    ...UART_SERVICES,
    uuid("18f0"), "e7810a71-73ae-499d-8c15-faa9aef0c3f2", uuid("ffe6"),
    uuid("af30"), uuid("ffe0"), uuid("fff0"), uuid("ff80"), uuid("fee7"),
    uuid("180a"), // Device Information (optional model/manufacturer strings for detection)
    "6e400001-b5a3-f393-e0a9-e50e24dcca9e",
    "bef8d6c9-9c21-4c9e-b632-bd58c1009f9f",
  ])];

  // Vendor printer services safe to include in filtered Bluetooth chooser requests.
  const CHOOSER_SERVICES = [
    uuid("ae30"), uuid("af30"), uuid("18f0"), uuid("ff00"), uuid("ffe6"),
    "49535343-fe7d-4ae5-8fa9-9fafd205e455",
    "e7810a71-73ae-499d-8c15-faa9aef0c3f2",
  ];

  // ---- BLE settings, endpoint selection and packet pacing

  function bleConfigFor(setup) {
    const raw = TP.drivers[setup.family]?.ble;
    const cfg = typeof raw === "function" ? raw(setup) : raw;
    return cfg ?? { packet: 180, delay: 20 };
  }

  // Caps packets at 180 bytes (or 20 for smallPackets) and scales delay so throughput stays matched.
  function packetPlan(ble, { bulk = false, withResponse = false, smallPackets = false } = {}) {
    let rawSize = bulk ? (ble.bulkPacket ?? ble.packet ?? 20) : (ble.packet ?? 20);
    const rawDelay = bulk ? (ble.bulkDelay ?? ble.delay ?? 0) : (ble.delay ?? 0);
    if (!bulk && withResponse && ble.acknowledged) rawSize = Math.max(rawSize, ble.acknowledged);
    const cap = smallPackets ? SMALL_BLE_PACKET : MAX_BLE_PACKET;
    const size = Math.min(rawSize, cap);
    const delay = rawDelay && size < rawSize ? Math.max(1, Math.round((rawDelay * size) / rawSize)) : rawDelay;
    return { size, delay, ackEvery: bulk ? 0 : (ble.ackEvery ?? 0) };
  }

  function resolveBleEndpoints(services, ble) {
    const prefService = normalizeUuid(ble.service);
    const prefWrite = normalizeUuid(ble.write);
    const prefNotify = normalizeUuid(ble.notify);
    const bulkUuid = normalizeUuid(ble.bulk);
    const needsUuid = normalizeUuid(ble.needs);

    const entries = [];
    for (const svc of services) {
      const sUuid = normalizeUuid(svc.uuid);
      for (const ch of svc.characteristics) {
        const cUuid = normalizeUuid(ch.uuid);
        const p = ch.properties ?? {};
        entries.push({
          serviceUuid: sUuid,
          charUuid: cUuid,
          char: ch,
          write: Boolean(p.write),
          wnr: Boolean(p.writeWithoutResponse),
          notify: Boolean(p.notify || p.indicate),
        });
      }
    }

    const hasService = (u) => services.some((s) => normalizeUuid(s.uuid) === u);
    let writePool = entries.filter((e) => (e.write || e.wnr) && !METADATA_SERVICES.has(e.serviceUuid));
    if (needsUuid) {
      if (hasService(needsUuid)) {
        writePool = writePool.filter((e) => e.serviceUuid === needsUuid);
      } else {
        writePool = writePool.filter((e) => e.charUuid === needsUuid);
      }
    }
    if (!writePool.length) return null;

    const scored = writePool.map((e) => {
      const exactWrite = Boolean(prefWrite && e.charUuid === prefWrite);
      const exactService = Boolean(prefService && e.serviceUuid === prefService);
      const uartWrite = UART_WRITERS.has(e.charUuid);
      const uartService = UART_SERVICES.has(e.serviceUuid);
      const preferred = exactWrite || exactService || uartWrite || uartService;
      let score = 0;
      if (exactWrite) score += 150;
      else if (uartWrite) score += 100;
      if (exactService) score += 75;
      else if (uartService) score += 50;
      if (UART_READERS.has(e.charUuid)) score += 5;
      score += e.wnr ? 10 : 5;
      return { ...e, preferred, score };
    });

    const preferredPool = scored.filter((e) => e.preferred);
    let writerEntry;
    if (preferredPool.length) {
      preferredPool.sort((a, b) => b.score - a.score || a.serviceUuid.localeCompare(b.serviceUuid) || a.charUuid.localeCompare(b.charUuid));
      writerEntry = preferredPool[0];
    } else {
      const wnrPool = scored.filter((e) => e.wnr).sort((a, b) => a.serviceUuid.localeCompare(b.serviceUuid) || a.charUuid.localeCompare(b.charUuid));
      writerEntry = wnrPool[0] ?? scored.sort((a, b) => a.serviceUuid.localeCompare(b.serviceUuid) || a.charUuid.localeCompare(b.charUuid))[0];
    }

    const findChar = (targetUuid, predicate) =>
      entries.find((e) => e.charUuid === targetUuid && e.serviceUuid === prefService && predicate(e))
      ?? entries.find((e) => e.charUuid === targetUuid && predicate(e))
      ?? null;

    const bulkEntry = bulkUuid ? findChar(bulkUuid, (e) => e.write || e.wnr) : null;
    if (bulkUuid && !bulkEntry) return null;

    let notifiers = [];
    if (ble.listenToAll) {
      notifiers = entries.filter((e) => e.notify && !METADATA_SERVICES.has(e.serviceUuid));
    } else if (prefNotify) {
      const found = findChar(prefNotify, (e) => e.notify);
      if (found) notifiers = [found];
    } else {
      const notifyPool = entries.filter((e) => e.notify && !METADATA_SERVICES.has(e.serviceUuid));
      const pick =
        notifyPool.find((e) => e.serviceUuid === writerEntry.serviceUuid && UART_READERS.has(e.charUuid))
        ?? notifyPool.find((e) => UART_READERS.has(e.charUuid))
        ?? notifyPool.find((e) => e.serviceUuid === writerEntry.serviceUuid)
        ?? notifyPool[0];
      if (pick) notifiers = [pick];
    }

    return {
      writer: writerEntry.char,
      withResponse: !writerEntry.wnr,
      bulkWriter: bulkEntry?.char ?? null,
      bulkWithResponse: bulkEntry ? !bulkEntry.wnr : false,
      notifiers: notifiers.map((e, i) => ({ char: e.char, channel: `${e.serviceUuid}/${e.charUuid}#${i}` })),
    };
  }

  async function discoverServices(server) {
    let raw = [];
    try {
      raw = await server.getPrimaryServices();
    } catch {
      for (const sUuid of ALL_BLE_SERVICES) {
        try { raw.push(await server.getPrimaryService(sUuid)); } catch { /* not on this printer */ }
      }
    }
    const services = [];
    for (const service of raw) {
      try {
        const characteristics = await service.getCharacteristics();
        services.push({ uuid: normalizeUuid(service.uuid), service, characteristics });
      } catch { /* skip unreadable service */ }
    }
    return services;
  }

  function createBleTransport(device, services, setup, { smallPackets = false } = {}) {
    let bleConfig = bleConfigFor(setup);
    let endpoints = resolveBleEndpoints(services, bleConfig);
    if (!endpoints) throw new Error("Couldn’t find a compatible Bluetooth channel for this printer model.");

    let closed = false;
    let listeners = [];
    const onDisconnect = () => {
      if (closed) return;
      closed = true;
      detachListeners();
      transport.onClose?.();
    };
    device.addEventListener("gattserverdisconnected", onDisconnect, { once: true });

    function detachListeners() {
      for (const { char, handler } of listeners) {
        char.removeEventListener("characteristicvaluechanged", handler);
        char.stopNotifications?.().catch(() => {});
      }
      listeners = [];
    }

    async function attachNotifiers(notifiers) {
      detachListeners();
      for (const { char, channel } of notifiers) {
        const handler = ({ target: { value } }) => {
          if (value?.byteLength) transport.onData?.(new Uint8Array(value.buffer, value.byteOffset, value.byteLength), channel);
        };
        char.addEventListener("characteristicvaluechanged", handler);
        try {
          await char.startNotifications();
          listeners.push({ char, handler });
        } catch {
          char.removeEventListener("characteristicvaluechanged", handler);
        }
      }
    }

    const transport = {
      kind: "Bluetooth",
      name: device.name || "Bluetooth printer",
      smallPackets: Boolean(smallPackets || setup.smallPackets),
      gate: null,
      onData: null,
      onClose: null,
      async send(bytes, { bulk = false } = {}) {
        const useBulk = bulk && Boolean(endpoints.bulkWriter);
        const target = useBulk ? endpoints.bulkWriter : endpoints.writer;
        const baseResponse = useBulk ? endpoints.bulkWithResponse : endpoints.withResponse;
        const plan = packetPlan(bleConfig, { bulk: useBulk, withResponse: baseResponse, smallPackets: transport.smallPackets });
        let offset = 0;
        let packetIndex = 0;
        while (offset < bytes.length) {
          const want = Math.min(plan.size, bytes.length - offset);
          const allowed = transport.gate ? await transport.gate(want) : want;
          const chunk = bytes.subarray(offset, offset + allowed);
          const last = offset + allowed >= bytes.length;
          const acknowledge = baseResponse || (plan.ackEvery > 0 && (packetIndex % plan.ackEvery === plan.ackEvery - 1 || last));
          await (acknowledge ? target.writeValueWithResponse(chunk) : target.writeValueWithoutResponse(chunk));
          offset += allowed;
          packetIndex++;
          if (plan.delay > 0) await sleep(plan.delay);
        }
      },
      async reconfigure(nextSetup, opts = {}) {
        const nextConfig = bleConfigFor(nextSetup);
        const nextEndpoints = resolveBleEndpoints(services, nextConfig);
        if (!nextEndpoints) return false;
        bleConfig = nextConfig;
        endpoints = nextEndpoints;
        if (opts.smallPackets !== undefined) transport.smallPackets = Boolean(opts.smallPackets);
        await attachNotifiers(endpoints.notifiers);
        return true;
      },
      async close() {
        if (closed) return;
        closed = true;
        detachListeners();
        device.removeEventListener("gattserverdisconnected", onDisconnect);
        device.gatt?.disconnect();
        transport.onClose?.();
      },
    };

    return attachNotifiers(endpoints.notifiers).then(() => transport);
  }

  // Sends a single harmless read-only query on a resolved channel and resolves when match(bytes) returns a truthy value.
  async function probeChannel(services, bleConfig, query, match, ms = 450) {
    const endpoints = resolveBleEndpoints(services, bleConfig);
    if (!endpoints || !endpoints.notifiers.length) return null;
    const notifier = endpoints.notifiers[0].char;
    let received = new Uint8Array(0);
    let found = null;
    let done = null;
    const handler = ({ target: { value } }) => {
      if (!value?.byteLength) return;
      const chunk = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      received = TP.core.join(received, chunk);
      const hit = match(received, chunk);
      if (hit) { found = hit; done?.(hit); }
    };
    notifier.addEventListener("characteristicvaluechanged", handler);
    try {
      await notifier.startNotifications();
      const wait = new Promise((resolve) => {
        done = resolve;
        setTimeout(() => resolve(null), ms);
      });
      const bytes = query instanceof Uint8Array ? query : Uint8Array.from(query);
      await (endpoints.withResponse ? endpoints.writer.writeValueWithResponse(bytes) : endpoints.writer.writeValueWithoutResponse(bytes));
      return await wait;
    } catch {
      return null;
    } finally {
      notifier.removeEventListener("characteristicvaluechanged", handler);
      await notifier.stopNotifications?.().catch(() => {});
    }
  }

  // Harmless read-only probe to tell V5X ("!") and V5G ("Qx") apart on the same BLE device.
  async function probeV5Family(services) {
    const cfg = { service: uuid("ae30"), notify: uuid("ae02"), packet: 20, delay: 50 };
    const matchV5 = (bytes, chunk) =>
      startsWith(chunk, [0x22, 0x21]) || startsWith(bytes, [0x22, 0x21]) ? "v5x"
        : startsWith(chunk, [0x51, 0x78]) || startsWith(bytes, [0x51, 0x78]) ? "v5g" : null;
    return (await probeChannel(services, cfg, hex("2221B10001000000FF"), matchV5, 400))
      ?? (await probeChannel(services, cfg, hex("5178A30001000000FF"), matchV5, 400));
  }

  // Harmless read-only probe for YHK (1E 47 03 -> "HV=...,DPI=...").
  async function probeYhk(services) {
    const cfg = TP.drivers.yhk.ble;
    const hit = await probeChannel(services, cfg, [0x1e, 0x47, 0x03], (bytes) => {
      const text = String.fromCharCode(...bytes);
      return /HV=[^,]*,SV=[^,]*,VOLT=\d+mv,DPI=\d+,/.test(text) ? true : null;
    }, 500);
    return Boolean(hit);
  }

  // Asks a NIIMBOT printer which model it is. Resolves to null if it doesn't say or isn't a known one.
  async function probeNiimbot(services) {
    const { askModel, modelNumber } = TP.pocket;
    const number = await probeChannel(services, bleConfigFor({ family: "niimbot" }), askModel, modelNumber, 600);
    return number ? TP.catalog.niimbotModel(number) : null;
  }

  // Reads optional GATT Device Information model string (0x180A / 0x2A24) when available.
  async function readDeviceModelString(services) {
    const info = services.find((s) => s.uuid === uuid("180a"));
    if (!info) return "";
    const ch = info.characteristics.find((c) => normalizeUuid(c.uuid) === uuid("2a24") && c.properties?.read);
    if (!ch?.readValue) return "";
    try {
      const value = await ch.readValue();
      return new TextDecoder().decode(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)).replace(/\0+$/, "").trim();
    } catch {
      return "";
    }
  }

  // Several models can share a name. Keeps only the ones this printer can be, asking it if need be.
  async function narrowBle(services, candidates, hasPreferredService) {
    const strict = candidates.filter((m) => bleConfigFor(m.setup).needs && hasPreferredService(m.setup));
    if (strict.length === 1) return strict;
    if (strict.length && strict.every((m) => m.setup.family === "niimbot")) {
      const model = await probeNiimbot(services);
      return model ? [model] : strict;
    }
    const yhk = candidates.find((m) => m.setup.family === "yhk");
    if (yhk && (await probeYhk(services))) return [yhk];
    const families = new Set(candidates.map((m) => m.setup.family));
    if (families.size === 2 && families.has("v5g") && families.has("v5x")) {
      const family = await probeV5Family(services);
      if (family) return candidates.filter((m) => m.setup.family === family);
    }
    return candidates;
  }

  // Best-effort read-only identification when a Bluetooth device has an unrecognized or blank name.
  async function identifyUnknownBle(services) {
    const hasSvc = (u) => services.some((s) => s.uuid === normalizeUuid(u));
    // 1. Try GATT Device Information model name against the catalogue.
    const modelString = await readDeviceModelString(services);
    if (modelString) {
      const byInfo = TP.catalog.matchDeviceName(modelString);
      if (byInfo.length === 1) return byInfo[0].key;
    }
    // 2. Vendor-specific GATT services with harmless read-only probes.
    if (hasSvc("e7810a71-73ae-499d-8c15-faa9aef0c3f2")) {
      const ok = await probeChannel(services, bleConfigFor({ family: "niimbot" }), TP.pocket.niimbot(0xc1, [1]),
        (b) => TP.core.includes(b, [0x55, 0x55, 0xc2]) ? true : null, 450);
      if (ok) return (await probeNiimbot(services))?.key ?? "niimbot_d11";
    }
    if (hasSvc(uuid("ffe6"))) {
      const ok = await probeChannel(services, TP.drivers.funny_lx.ble, [0x5a, 0x01, 0],
        (b) => TP.core.includes(b, [0x5a, 0x01]) ? true : null, 450);
      if (ok) return "funny_lx_d";
    }
    if (hasSvc("49535343-fe7d-4ae5-8fa9-9fafd205e455")) {
      if (await probeYhk(services)) return "yhk";
    }
    if (hasSvc(uuid("18f0"))) {
      const ok = await probeChannel(services, TP.drivers.eleph_tspl.ble, TP.core.ascii("\x1b##JXIG"),
        (b) => b.length >= 116 ? true : null, 500);
      if (ok) return "eleph_tspl_p1";
    }
    if (hasSvc(uuid("ae30"))) {
      const v5 = await probeV5Family(services);
      if (v5 === "v5x") return "v5x";
      if (v5 === "v5g") return "gb01";
    }
    // 3. Standard ESC/POS DLE EOT 2 status query.
    const escpos = await probeChannel(services, TP.drivers.receipt.ble, [0x10, 0x04, 2],
      (b) => b.some((v) => (v & 0x93) === 0x12) ? true : null, 350);
    if (escpos) return "receipt_58";
    return null;
  }

  // What requestBluetooth(), connectSerial() and connectUsb() resolve to, before the model is known:
  // { name, about, isYhk, supports(setup), narrow(models), identify(), open(setup, options), close() }.
  // name is what the printer calls itself, or "" if it can't be told. open() resolves to the transport.

  // Connects to a BLE device and discovers its services before a model is finalized.
  async function requestBluetooth({ all = false } = {}) {
    const options = all
      ? { acceptAllDevices: true, optionalServices: ALL_BLE_SERVICES }
      : { filters: TP.catalog.bluetoothFilters(CHOOSER_SERVICES), optionalServices: ALL_BLE_SERVICES };
    const device = await navigator.bluetooth.requestDevice(options);
    const server = await device.gatt.connect();
    try {
      const services = await discoverServices(server);
      const serviceUuids = new Set(services.map((s) => s.uuid));
      const charUuids = new Set(services.flatMap((s) => s.characteristics.map((c) => normalizeUuid(c.uuid))));
      const hasPreferredService = (setup) => {
        const cfg = bleConfigFor(setup);
        if (cfg.needs) return serviceUuids.has(normalizeUuid(cfg.needs)) || charUuids.has(normalizeUuid(cfg.needs));
        return Boolean(cfg.service) && serviceUuids.has(normalizeUuid(cfg.service));
      };
      return {
        name: device.name || "",
        about: device.name || "",
        isYhk: false,
        supports: (setup) => Boolean(resolveBleEndpoints(services, bleConfigFor(setup))),
        narrow: (candidates) => narrowBle(services, candidates, hasPreferredService),
        identify: () => identifyUnknownBle(services),
        open: (setup, opts) => createBleTransport(device, services, setup, opts),
        close: () => device.gatt?.disconnect(),
      };
    } catch (error) {
      device.gatt?.disconnect();
      throw error;
    }
  }

  // ---- Classic Bluetooth (and serial printers) via Web Serial

  async function openSerial(port, setup) {
    await port.open({ baudRate: 115200 });
    let open = true;
    let reader = null;
    let stream = setup?.stream ?? [512, 4];

    const transport = {
      kind: "Serial",
      name: "Serial / Classic Bluetooth printer",
      gate: null,
      onData: null,
      onClose: null,
      setStream(next) { stream = next ?? [512, 4]; },
      async send(bytes) {
        const [chunkSize, delayMs] = stream;
        const writer = port.writable.getWriter();
        try {
          for (let offset = 0; offset < bytes.length;) {
            const want = Math.min(chunkSize, bytes.length - offset);
            const allowed = transport.gate ? await transport.gate(want) : want;
            await writer.write(bytes.subarray(offset, offset + allowed));
            offset += allowed;
            if (delayMs > 0) await sleep(delayMs);
          }
        } finally {
          writer.releaseLock();
        }
      },
      async close() {
        if (!open) return;
        open = false;
        port.removeEventListener?.("disconnect", onDisconnect);
        await reader?.cancel().catch(() => {});
        await port.close().catch(() => {});
        transport.onClose?.();
      },
    };

    const onDisconnect = () => transport.close();
    port.addEventListener?.("disconnect", onDisconnect);

    if (port.readable) {
      queueMicrotask(() => {
        if (!open) return;
        reader = port.readable.getReader();
        (async () => {
          try {
            while (open) {
              const { value, done } = await reader.read();
              if (done) break;
              if (value?.byteLength) transport.onData?.(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
            }
          } finally {
            reader.releaseLock();
          }
        })().catch(() => {}).finally(() => transport.close());
      });
    }

    return transport;
  }

  async function connectSerial() {
    let port;
    try {
      port = await navigator.serial.requestPort({ allowedBluetoothServiceClassIds: [SPP_UUID] });
    } catch (error) {
      if (error.name !== "TypeError") throw error;
      port = await navigator.serial.requestPort();
    }
    return streamDevice(await openSerial(port), { name: "" }); // the browser doesn't say what it's called
  }

  // ---- USB printers (any USB class 7 printer; 4c4a:4155 stays on YHK)

  function findPrinterInterface(device) {
    const config = device.configuration ?? device.configurations?.[0];
    const ifaces = config?.interfaces ?? [];
    let fallback = null;
    for (const iface of ifaces) {
      for (const alt of iface.alternates ?? [iface.alternate]) {
        if (alt.interfaceClass !== 7) continue;
        const out = alt.endpoints.find((e) => e.direction === "out");
        if (!out) continue;
        const inp = alt.endpoints.find((e) => e.direction === "in");
        if (inp) return { iface, alt, input: inp.endpointNumber, output: out.endpointNumber };
        fallback ??= { iface, alt, input: null, output: out.endpointNumber };
      }
    }
    return fallback;
  }

  async function openUsb(device) {
    await device.open();
    try {
      if (!device.configuration) await device.selectConfiguration(1);
      const found = findPrinterInterface(device);
      if (!found) throw new Error("This USB device doesn’t expose a printer interface.");
      const { iface, alt, input, output } = found;
      await device.claimInterface(iface.interfaceNumber);
      if (alt.alternateSetting !== iface.alternate.alternateSetting) {
        await device.selectAlternateInterface(iface.interfaceNumber, alt.alternateSetting);
      }

      const isYhk = device.vendorId === YHK_USB.vendorId && device.productId === YHK_USB.productId;
      let open = true;
      const transport = {
        kind: "USB",
        name: device.productName || (isYhk ? "YHK thermal printer" : "USB printer"),
        manufacturer: device.manufacturerName || "",
        vendorId: device.vendorId,
        productId: device.productId,
        isYhk,
        bidirectional: input !== null,
        gate: null,
        onData: null,
        onClose: null,
        async send(bytes) {
          for (let offset = 0; offset < bytes.length;) {
            const want = Math.min(USB_CHUNK, bytes.length - offset);
            const allowed = transport.gate ? await transport.gate(want) : want;
            const result = await device.transferOut(output, bytes.subarray(offset, offset + allowed));
            if (result.status !== "ok") throw new Error(`USB write failed: ${result.status}`);
            offset += allowed;
          }
        },
        async close() {
          if (!open) return;
          open = false;
          navigator.usb?.removeEventListener("disconnect", onDisconnect);
          await device.close().catch(() => {});
          transport.onClose?.();
        },
      };

      const onDisconnect = (event) => {
        if (event.device !== device) return;
        transport.close();
      };
      navigator.usb?.addEventListener("disconnect", onDisconnect);

      if (input !== null) {
        queueMicrotask(() => {
          if (!open) return;
          (async () => {
            while (open) {
              const { data } = await device.transferIn(input, 64);
              if (data?.byteLength) transport.onData?.(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
            }
          })().catch(() => transport.close());
        });
      }

      return transport;
    } catch (error) {
      await device.close().catch(() => {});
      throw error;
    }
  }

  // Asks a USB or serial printer something and resolves to what match() makes of the answer, or null.
  async function askStream(transport, query, match, ms) {
    let received = new Uint8Array(0);
    let done = null;
    const previous = transport.onData;
    transport.onData = (chunk) => {
      received = TP.core.join(received, chunk);
      const hit = match(received);
      if (hit) done(hit);
    };
    try {
      const answer = new Promise((resolve) => {
        done = resolve;
        setTimeout(() => resolve(null), ms);
      });
      await transport.send(Uint8Array.from(query));
      return await answer;
    } catch {
      return null;
    } finally {
      transport.onData = previous;
    }
  }

  const probeYhkStream = (transport) => (transport.bidirectional === false ? null : askStream(transport, [0x1e, 0x47, 0x03],
    (b) => /HV=[^,]*,SV=[^,]*,VOLT=\d+mv,DPI=\d+,/.test(String.fromCharCode(...b)), 450));

  // These only read, but a printer that doesn't know a question can keep its letters to print later.
  // So this is a last resort, and receipt jobs start by clearing whatever is waiting.
  async function identifyUnknownStream(transport) {
    if (transport.bidirectional === false) return null;
    if (await probeYhkStream(transport)) return "yhk";
    if (await askStream(transport, TP.core.ascii("\x1b##JXIG"), (b) => b.length >= 116, 450)) return "eleph_tspl_p1";
    if (await askStream(transport, [0x10, 0x04, 2], (b) => b.some((v) => (v & 0x93) === 0x12), 300)) return "receipt_58";
    return null;
  }

  // USB and serial printers are already connected by the time the model is chosen.
  function streamDevice(transport, { name = transport.name } = {}) {
    return {
      name,
      about: `${name} ${transport.manufacturer ?? ""}`,
      isYhk: Boolean(transport.isYhk),
      supports: () => true,
      async narrow(candidates) {
        const yhk = candidates.find((m) => m.setup.family === "yhk");
        return yhk && (await probeYhkStream(transport)) ? [yhk] : candidates;
      },
      identify: () => identifyUnknownStream(transport),
      async open(setup) {
        transport.setStream?.(setup.stream);
        return transport;
      },
      close: () => transport.close(),
    };
  }

  async function connectUsb() {
    const device = await navigator.usb.requestDevice({
      filters: [{ classCode: 7 }, YHK_USB],
    });
    return streamDevice(await openUsb(device));
  }

  // Reopens a USB printer this site was already allowed to use, without asking again.
  async function reconnectUsb() {
    const known = (await navigator.usb?.getDevices()) ?? [];
    const device =
      known.find((d) => d.vendorId === YHK_USB.vendorId && d.productId === YHK_USB.productId)
      ?? known.find((d) => findPrinterInterface(d));
    return device ? streamDevice(await openUsb(device)) : null;
  }

  TP.transports = {
    bluetoothSupported: Boolean(globalThis.navigator?.bluetooth),
    serialSupported: Boolean(globalThis.navigator?.serial),
    usbSupported: Boolean(globalThis.navigator?.usb),
    requestBluetooth,
    connectSerial,
    connectUsb,
    reconnectUsb,
    // Pure helpers exported for tests
    bleConfigFor,
    packetPlan,
    resolveBleEndpoints,
    createBleTransport,
    probeV5Family,
    probeYhk,
    identifyUnknownBle,
    identifyUnknownStream,
    streamDevice,
    openSerial,
    openUsb,
    ALL_BLE_SERVICES,
    CHOOSER_SERVICES,
    MAX_BLE_PACKET,
    SMALL_BLE_PACKET,
  };
})();
