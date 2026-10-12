'use strict';
// Minimal fake of Homebridge/HAP: catches wiring bugs and state mapping, not real HAP semantics.
const assert = require('assert');
const { ArrowheadPlatform } = require('../src/platform');

class Char { onGet(f) { this.get = f; return this; } onSet(f) { this.set = f; return this; } }
class Svc {
  constructor(n, name, sub) { this.type = n; this.displayName = name; this.subtype = sub; this.chars = new Map(); this.vals = new Map(); }
  getCharacteristic(k) { if (!this.chars.has(k)) this.chars.set(k, new Char()); return this.chars.get(k); }
  setCharacteristic(k, v) { this.vals.set(k, v); return this; }
  updateCharacteristic(k, v) { this.vals.set(k, v); return this; }
}
const mk = (n) => class extends Svc { constructor(name, sub) { super(n, name, sub); } };
const Service = Object.fromEntries(['AccessoryInformation', 'SecuritySystem', 'ContactSensor', 'MotionSensor', 'SmokeSensor',
  'LeakSensor', 'Switch', 'Battery'].map((n) => [n, mk(n)]));
const names = ['Name', 'Manufacturer', 'Model', 'SerialNumber', 'SecuritySystemCurrentState', 'SecuritySystemTargetState',
  'ContactSensorState', 'MotionDetected', 'SmokeDetected', 'LeakDetected', 'StatusFault', 'StatusLowBattery',
  'StatusTampered', 'BatteryLevel', 'ChargingState', 'On'];
const Characteristic = Object.fromEntries(names.map((n) => [n, { charName: n }])); // objects (not Symbols) so enum props stick
Object.assign(Characteristic.SecuritySystemCurrentState, { STAY_ARM: 0, AWAY_ARM: 1, NIGHT_ARM: 2, DISARMED: 3, ALARM_TRIGGERED: 4 });
Object.assign(Characteristic.SecuritySystemTargetState, { STAY_ARM: 0, AWAY_ARM: 1, NIGHT_ARM: 2, DISARM: 3 });

class PlatformAccessory {
  constructor(n, u) { this.displayName = n; this.UUID = u; this.services = [new Service.AccessoryInformation()]; }
  getService(T) { return this.services.find((s) => s instanceof T); }
  getServiceById(T, sub) { return this.services.find((s) => s instanceof T && s.subtype === sub); }
  addService(T, name, sub) { const s = new T(name, sub); this.services.push(s); return s; }
}
class HapStatusError extends Error {}
const handlers = {}; const registered = [];
const api = { hap: { Service, Characteristic, uuid: { generate: (s) => 'uuid:' + s }, HapStatusError, HAPStatus: { SERVICE_COMMUNICATION_FAILURE: -70402 } },
  platformAccessory: PlatformAccessory, registerPlatformAccessories(_, __, a) { registered.push(...a); }, unregisterPlatformAccessories() {},
  on(e, f) { handlers[e] = f; } };
const log = Object.assign(() => {}, { info() {}, warn() {}, error() {}, debug() {} });

(async () => {
  const p = new ArrowheadPlatform(log, { host: '127.0.0.1', port: 1, userPin: '1 123', areas: [1, 2],
    zones: [{ number: 1, name: 'Front Door', type: 'contact', area: 1 }, { number: 2, name: 'Lounge PIR', type: 'motion', area: 2 }],
    outputs: [1], exposeBypassSwitches: true, exposeKeypadAlarms: true }, api);
  handlers.didFinishLaunching();
  p.client.stop(); p.client.connected = true; p.client.synced = true;                       // pretend online
  const calls = []; const ok = (n) => async (...a) => { calls.push([n, ...a]); };
  Object.assign(p.client, { armAwayAll: ok('armAwayAll'), armStayAll: ok('armStayAll'), disarmAll: ok('disarmAll'),
    armAwayArea: ok('armAwayArea'), disarmArea: ok('disarmArea'), setOutput: ok('setOutput'), setBypass: ok('setBypass'), keypadAlarm: ok('keypad'), status: async () => {} });

  // main + 2 areas + 2 zones + 2 bypass + 1 output + system + 3 keypad
  assert.strictEqual(p.handlers.size, 1 + 2 + 2 + 2 + 1 + 1 + 3);
  const C = Characteristic, CS = C.SecuritySystemCurrentState, T = C.SecuritySystemTargetState;
  const main = p.handlers.get('main'), a1 = p.handlers.get('area:1'), a2 = p.handlers.get('area:2');
  const cur = (h) => h.svc.getCharacteristic(C.SecuritySystemCurrentState).get();
  const tgt = (h) => h.svc.getCharacteristic(C.SecuritySystemTargetState).get();

  // HomeKit -> panel: commands map to the right client calls
  await tgt && await main.svc.getCharacteristic(C.SecuritySystemTargetState).set(T.AWAY_ARM);
  await a2.svc.getCharacteristic(C.SecuritySystemTargetState).set(T.AWAY_ARM);
  await a2.svc.getCharacteristic(C.SecuritySystemTargetState).set(T.DISARM);
  await main.svc.getCharacteristic(C.SecuritySystemTargetState).set(T.NIGHT_ARM);
  assert.deepStrictEqual(calls.map((c) => c.join(':')), ['armAwayAll', 'armAwayArea:2', 'disarmArea:2', 'armStayAll']);

  // panel -> HomeKit: exit delay shows target!=current ("Arming..."), then armed
  p.state.apply({ type: 'exit_delay', area: 1, mode: 'away', seconds: 30 });
  assert.strictEqual(cur(a1), CS.DISARMED); assert.strictEqual(tgt(a1), T.AWAY_ARM);
  assert.strictEqual(cur(main), CS.DISARMED); assert.strictEqual(tgt(main), T.AWAY_ARM);
  p.state.apply({ type: 'area', area: 1, state: 'armed_away', user: 1 });
  assert.strictEqual(cur(a1), CS.AWAY_ARM); assert.strictEqual(cur(main), CS.AWAY_ARM);
  assert.strictEqual(cur(a2), CS.DISARMED, 'area 2 unaffected');
  p.state.apply({ type: 'area', area: 2, state: 'armed_stay', user: null });
  assert.strictEqual(cur(main), CS.STAY_ARM, 'any stay => main reports stay');

  // Triggered is area-scoped when the zone has an area
  p.state.apply({ type: 'zone', zone: 2, alarm: true });
  assert.strictEqual(cur(a2), CS.ALARM_TRIGGERED); assert.strictEqual(cur(a1), CS.AWAY_ARM); assert.strictEqual(cur(main), CS.ALARM_TRIGGERED);
  p.state.apply({ type: 'zone', zone: 2, alarm: false });
  assert.strictEqual(cur(a2), CS.STAY_ARM);

  // Zones
  p.state.apply({ type: 'zone', zone: 1, open: true });
  assert.strictEqual(p.handlers.get('zone:1').svc.getCharacteristic(C.ContactSensorState).get(), 1);
  p.state.apply({ type: 'zone', zone: 1, trouble: true, batteryLow: true });
  assert.strictEqual(p.handlers.get('zone:1').svc.getCharacteristic(C.StatusFault).get(), 1);
  assert.strictEqual(p.handlers.get('zone:1').svc.getCharacteristic(C.StatusLowBattery).get(), 1);
  p.state.apply({ type: 'zone', zone: 2, open: true });
  assert.strictEqual(p.handlers.get('zone:2').svc.getCharacteristic(C.MotionDetected).get(), true);
  p.state.apply({ type: 'zone', zone: 1, bypassed: true });
  assert.strictEqual(p.handlers.get('bypass:1').svc.getCharacteristic(C.On).get(), true);

  // Outputs and system
  p.state.apply({ type: 'output', output: 1, on: true });
  assert.strictEqual(p.handlers.get('output:1').svc.getCharacteristic(C.On).get(), true);
  const sys = p.handlers.get('system');
  p.state.apply({ type: 'system', key: 'mainsOk', value: false });
  p.state.apply({ type: 'system', key: 'batteryOk', value: false });
  p.state.apply({ type: 'system', key: 'tamper', value: true });
  assert.strictEqual(sys.mains.getCharacteristic(C.ContactSensorState).get(), 1);
  assert.strictEqual(sys.bat.getCharacteristic(C.StatusLowBattery).get(), 1);
  assert.strictEqual(main.svc.getCharacteristic(C.StatusTampered).get(), 1);

  // Failure path: command rejects -> HAP error, target snaps back to real state
  p.client.disarmAll = async () => { throw new Error('Panel replied: ERR 2'); };
  await assert.rejects(main.svc.getCharacteristic(C.SecuritySystemTargetState).set(T.DISARM), HapStatusError);
  assert.notStrictEqual(tgt(main), T.DISARM);

  // Offline => "No Response" rather than stale data
  p.client.connected = false;
  assert.throws(() => cur(main), HapStatusError);

  console.log('platform smoke test passed');
  process.exit(0);
})().catch((e) => { console.error('SMOKE FAILED:', e); process.exit(1); });
