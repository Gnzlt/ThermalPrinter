// Tests for BLE packet sizing/delay scaling, endpoint resolution, gate() pacing, Serial and USB transports.
import test from "node:test";
import assert from "node:assert/strict";
import "./load.mjs";

const { transports, drivers, catalog } = globalThis.WebThermalPrint;
const uuid = (short) => `0000${short}-0000-1000-8000-00805f9b34fb`;

function mockChar(charUuid, props = {}) {
  const listeners = new Map();
  const writes = [];
  return {
    uuid: charUuid,
    properties: {
      write: Boolean(props.write),
      writeWithoutResponse: Boolean(props.writeWithoutResponse),
      notify: Boolean(props.notify),
      indicate: Boolean(props.indicate),
    },
    writes,
    started: false,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    async startNotifications() { this.started = true; },
    async stopNotifications() { this.started = false; },
    async writeValueWithResponse(bytes) { writes.push({ ack: true, bytes: Uint8Array.from(bytes) }); },
    async writeValueWithoutResponse(bytes) { writes.push({ ack: false, bytes: Uint8Array.from(bytes) }); },
    fire(bytes) {
      const value = new DataView(Uint8Array.from(bytes).buffer);
      for (const fn of listeners.get("characteristicvaluechanged") ?? []) fn({ target: { value } });
    },
  };
}

function mockBleDevice(name, services) {
  const listeners = new Map();
  return {
    name,
    gatt: { disconnected: false, disconnect() { this.disconnected = true; } },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    disconnect() {
      for (const fn of [...(listeners.get("gattserverdisconnected") ?? [])]) fn();
    },
    services,
  };
}

test("packetPlan caps packets at 180 (or 20 for smallPackets) and scales delay proportionally", () => {
  assert.deepEqual(transports.packetPlan(drivers.tiny.ble), { size: 180, delay: 18, ackEvery: 0 });
  assert.deepEqual(transports.packetPlan(drivers.tiny.ble, { smallPackets: true }), { size: 20, delay: 2, ackEvery: 0 });
  assert.deepEqual(transports.packetPlan(drivers.v5g.ble), { size: 180, delay: 12, ackEvery: 0 });
  assert.deepEqual(transports.packetPlan(drivers.v5x.ble, { bulk: true }), { size: 180, delay: 11, ackEvery: 0 });
  assert.deepEqual(transports.packetPlan(drivers.v5x.ble, { bulk: true, smallPackets: true }), { size: 20, delay: 1, ackEvery: 0 });
  assert.deepEqual(transports.packetPlan(drivers.yhk.ble), { size: 180, delay: 0, ackEvery: 8 });
  assert.deepEqual(transports.packetPlan(drivers.yhk.ble, { smallPackets: true }), { size: 20, delay: 0, ackEvery: 8 });
  assert.deepEqual(transports.packetPlan(drivers.luck_normal.ble, { withResponse: false }), { size: 20, delay: 50, ackEvery: 0 });
  assert.deepEqual(transports.packetPlan(drivers.luck_normal.ble, { withResponse: true }), { size: 180, delay: 50, ackEvery: 0 });
  assert.deepEqual(transports.packetPlan(drivers.luck_normal.ble, { withResponse: true, smallPackets: true }), { size: 20, delay: 6, ackEvery: 0 });
});

test("BLE transport resolves V5X bulk channel, Phomemo listenToAll, YHK ackEvery and calls gate()", async () => {
  // V5X: ae01 standard write, ae02 notify, ae03 bulk write
  const ae01 = mockChar(uuid("ae01"), { writeWithoutResponse: true });
  const ae02 = mockChar(uuid("ae02"), { notify: true });
  const ae03 = mockChar(uuid("ae03"), { writeWithoutResponse: true });
  const v5xDev = mockBleDevice("MXW01", [{ uuid: uuid("ae30"), characteristics: [ae01, ae02, ae03] }]);
  const v5xTransport = await transports.createBleTransport(v5xDev, v5xDev.services, catalog.getModel("v5x").setup);
  const gated = [];
  v5xTransport.gate = async (size) => { gated.push(size); return Math.min(size, 15); };
  await v5xTransport.send(new Uint8Array(25));
  await v5xTransport.send(new Uint8Array(30), { bulk: true });
  assert.deepEqual(ae01.writes.map((w) => w.bytes.length), [15, 10]);
  assert.deepEqual(ae03.writes.map((w) => w.bytes.length), [15, 15]);
  assert.ok(ae02.started);
  assert.equal(gated.length, 4);

  // Phomemo: needs ff02 and listens to all non-metadata services with separate channel IDs
  const ff01 = mockChar(uuid("ff01"), { notify: true });
  const ff02 = mockChar(uuid("ff02"), { writeWithoutResponse: true });
  const auxNotify = mockChar(uuid("ff03"), { notify: true });
  const batteryMeta = mockChar(uuid("2a19"), { notify: true });
  const phoDev = mockBleDevice("M02", [
    { uuid: uuid("ff00"), characteristics: [ff01, ff02] },
    { uuid: uuid("ff80"), characteristics: [auxNotify] },
    { uuid: uuid("180f"), characteristics: [batteryMeta] },
  ]);
  const phoTransport = await transports.createBleTransport(phoDev, phoDev.services, catalog.getModel("phomemo_m02").setup);
  const heard = [];
  phoTransport.onData = (bytes, ch) => heard.push([ch, [...bytes]]);
  assert.ok(ff01.started && auxNotify.started);
  assert.equal(batteryMeta.started, false);
  ff01.fire([0x01, 0x05]);
  auxNotify.fire([0x1a, 0x04, 80]);
  assert.equal(heard.length, 2);
  assert.notEqual(heard[0][0], heard[1][0]);

  // YHK: ackEvery 8 + final chunk acknowledged
  const yWrite = mockChar("49535343-8841-43f4-a8d4-ecbe34729bb3", { write: true, writeWithoutResponse: true });
  const yNotify = mockChar("49535343-1e4d-4bd9-ba61-23c647249616", { notify: true });
  const yDev = mockBleDevice("YHK-1234", [{ uuid: "49535343-fe7d-4ae5-8fa9-9fafd205e455", characteristics: [yWrite, yNotify] }]);
  const yTransport = await transports.createBleTransport(yDev, yDev.services, catalog.getModel("yhk").setup);
  await yTransport.send(new Uint8Array(180 * 9 + 10)); // 10 packets: index 7 and 9 ack
  assert.equal(yWrite.writes.length, 10);
  assert.deepEqual(yWrite.writes.map((w) => w.ack), [false, false, false, false, false, false, false, true, false, true]);
});

test("Serial transport uses setup.stream chunking, calls gate(), receives data and closes cleanly", async () => {
  const written = [];
  let closed = false;
  let readDone = false;
  const port = {
    async open() {},
    async close() { closed = true; },
    writable: {
      getWriter() {
        return {
          async write(chunk) { written.push(Uint8Array.from(chunk)); },
          releaseLock() {},
        };
      },
    },
    readable: {
      getReader() {
        return {
          async read() {
            if (readDone) return { done: true };
            readDone = true;
            return { value: Uint8Array.from([0x4f, 0x4b]), done: false };
          },
          async cancel() { readDone = true; },
          releaseLock() {},
        };
      },
    },
  };
  const t = await transports.openSerial(port, { stream: [10, 0] });
  const received = [];
  t.onData = (b) => received.push([...b]);
  t.gate = async (size) => Math.min(size, 6);
  await t.send(new Uint8Array(15));
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(written.map((c) => c.length), [6, 6, 3]);
  await t.close();
  assert.ok(closed);
  assert.deepEqual(received, [[0x4f, 0x4b]]);
});

test("USB transport supports class-7 printers, marks 4c4a:4155 as YHK, and calls gate()", async () => {
  const sent = [];
  const makeUsb = (vendorId, productId, hasIn) => ({
    vendorId,
    productId,
    productName: hasIn ? "Thermal" : "Unidirectional POS",
    configuration: {
      interfaces: [{
        interfaceNumber: 0,
        alternate: {
          alternateSetting: 0,
          interfaceClass: 7,
          endpoints: [
            { direction: "out", endpointNumber: 2 },
            ...(hasIn ? [{ direction: "in", endpointNumber: 2 }] : []),
          ],
        },
        alternates: [{
          alternateSetting: 0,
          interfaceClass: 7,
          endpoints: [
            { direction: "out", endpointNumber: 2 },
            ...(hasIn ? [{ direction: "in", endpointNumber: 2 }] : []),
          ],
        }],
      }],
    },
    async open() {},
    async claimInterface() {},
    async transferOut(_ep, data) { sent.push(data.length); return { status: "ok" }; },
    async transferIn() { return new Promise(() => {}); },
    async close() {},
  });

  const yhk = await transports.openUsb(makeUsb(0x4c4a, 0x4155, true));
  assert.equal(yhk.isYhk, true);
  yhk.gate = async (size) => Math.min(size, 400);
  await yhk.send(new Uint8Array(1000));
  assert.deepEqual(sent, [400, 400, 200]);
  await yhk.close();

  const generic = await transports.openUsb(makeUsb(0x0416, 0x5011, false));
  assert.equal(generic.isYhk, false);
  await generic.send(new Uint8Array(50));
  await generic.close();
});

test("bluetoothFilters collapses redundant prefixes and covers known printer names and services", () => {
  const filters = catalog.bluetoothFilters(transports.CHOOSER_SERVICES);
  const matches = (name) => filters.some((f) => (f.name && f.name === name) || (f.namePrefix && name.startsWith(f.namePrefix)));
  for (const name of ["YHK-1234", "GB01-99", "D11-1234", "D110-1234", "MX05", "M02", "PPA2_1234", "_ZZ00", "MXTP-01"]) {
    assert.ok(matches(name), `expected filter for ${name}`);
  }
  assert.ok(!filters.some((f) => f.namePrefix === "D110")); // covered by shorter prefix D1
  assert.ok(filters.some((f) => f.services?.[0] === uuid("ae30")));
});

test("BLE auto-detection probes YHK, V5X/V5G, Device Information and unknown protocols", async () => {
  const { core, pocket } = globalThis.WebThermalPrint;

  // YHK probe handles split HV=... reply
  const yWrite = mockChar("49535343-8841-43f4-a8d4-ecbe34729bb3", { writeWithoutResponse: true });
  const yNotify = mockChar("49535343-1e4d-4bd9-ba61-23c647249616", { notify: true });
  yWrite.writeValueWithoutResponse = async (bytes) => {
    if (bytes[0] === 0x1e && bytes[1] === 0x47) {
      yNotify.fire(core.ascii("HV=V1.0A,SV=V1.01,"));
      yNotify.fire(core.ascii("VOLT=4122mv,DPI=384,"));
    }
  };
  const yServices = [{ uuid: "49535343-fe7d-4ae5-8fa9-9fafd205e455", characteristics: [yWrite, yNotify] }];
  assert.equal(await transports.probeYhk(yServices), true);
  assert.equal(await transports.identifyUnknownBle(yServices), "yhk");

  // V5X vs V5G probe
  for (const [replyHex, expected] of [["2221B1000200313200FF", "v5x"], ["5178A30001000000FF", "v5g"]]) {
    const ae01 = mockChar(uuid("ae01"), { writeWithoutResponse: true });
    const ae02 = mockChar(uuid("ae02"), { notify: true });
    ae01.writeValueWithoutResponse = async (bytes) => {
      if ((expected === "v5x" && bytes[0] === 0x22) || (expected === "v5g" && bytes[0] === 0x51)) {
        ae02.fire(core.hex(replyHex));
      }
    };
    const services = [{ uuid: uuid("ae30"), characteristics: [ae01, ae02] }];
    assert.equal(await transports.probeV5Family(services), expected);
    assert.equal(await transports.identifyUnknownBle(services), expected === "v5x" ? "v5x" : "gb01");
  }

  // GATT Device Information model string (0x180A / 0x2A24) identifies model even with blank BT name,
  // and metadata services are never selected as writers.
  const modelChar = {
    uuid: uuid("2a24"),
    properties: { read: true, write: true },
    async readValue() { return new DataView(core.ascii("GB01").buffer); },
  };
  const infoServices = [{ uuid: uuid("180a"), characteristics: [modelChar] }];
  assert.equal(transports.resolveBleEndpoints(infoServices, { packet: 20, delay: 10 }), null);
  assert.equal(await transports.identifyUnknownBle(infoServices), "gb01");

  // Unknown NIIMBOT via service UUID + C1 probe
  const nChar = mockChar("bef8d6c9-9c21-4c9e-b632-bd58c1009f9f", { writeWithoutResponse: true, notify: true });
  nChar.writeValueWithoutResponse = async () => { nChar.fire(pocket.niimbot(0xc2, [2])); };
  const nServices = [{ uuid: "e7810a71-73ae-499d-8c15-faa9aef0c3f2", characteristics: [nChar] }];
  assert.equal(await transports.identifyUnknownBle(nServices), "niimbot_d11");

  // The newer ones say which model they are, which also tells the B1 from the B1 Pro
  nChar.writeValueWithoutResponse = async (bytes) => {
    nChar.fire(bytes[0] === 3 ? pocket.niimbot(0xc2, [1]) : pocket.niimbot(0x48, [0x10, 0x01]));
  };
  assert.equal(await transports.identifyUnknownBle(nServices), "niimbot_b1_pro");
});

test("USB/Serial stream auto-detection identifies YHK, Eleph, 80 mm ESC/POS and skips unidirectional USB", async () => {
  const { core } = globalThis.WebThermalPrint;
  const makeStream = (name, responder, bidirectional = true) => {
    const t = {
      name,
      manufacturer: "",
      bidirectional,
      onData: null,
      async send(bytes) {
        const reply = responder(bytes);
        if (reply) setTimeout(() => t.onData?.(reply), 0);
      },
    };
    return t;
  };

  assert.equal(
    await transports.identifyUnknownStream(makeStream("Generic USB", (b) =>
      b[0] === 0x1e ? core.ascii("HV=V1.0A,SV=V1.01,VOLT=4100mv,DPI=384,") : null)),
    "yhk",
  );
  const pos80 = transports.streamDevice(makeStream("POS-80 Thermal", (b) =>
    b[0] === 0x10 && b[1] === 0x04 ? Uint8Array.from([0x12]) : null));
  assert.equal((await catalog.chooseModel(pos80)).model.key, "receipt_80");
  assert.equal(
    await transports.identifyUnknownStream(makeStream("Unidirectional", () => null, false)),
    null,
  );
});
