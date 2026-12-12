'use strict';
// HomeKit features: Status Fault on the security tiles, stay shown as Home or Night, Status Active for
// bypassed zones, and the panel firmware as the accessories' Firmware.
const assert = require('assert');
const { parseFirmware, firmwareRevision, supportsMode4 } = require('../src/protocol');
const { ArrowheadPlatform } = require('../src/platform');
const { makeApi, makePlatform, silentLog, Characteristic: C } = require('./helpers/fake-homebridge');

const CS = C.SecuritySystemCurrentState, T = C.SecuritySystemTargetState;
const config = (extra) => ({ areas: [1, 2], zones: [{ number: 3, name: 'Hall', type: 'motion', area: 1 }], ...extra });
const char = (p, key, c) => p.handlers.get(key).svc.getCharacteristic(c);
const tiles = ['main', 'area:1', 'area:2'];

function testStayShownAsHome() {
  const { p } = makePlatform(config());
  for (const k of tiles) {
    assert.deepStrictEqual(char(p, k, T).props.validValues, [T.STAY_ARM, T.AWAY_ARM, T.DISARM], `${k}: Night hidden by default`);
    assert.deepStrictEqual(char(p, k, CS).props.validValues, [CS.STAY_ARM, CS.AWAY_ARM, CS.DISARMED, CS.ALARM_TRIGGERED]);
  }
  p.state.apply({ type: 'exit_delay', area: 1, mode: 'stay', seconds: 30 });
  assert.strictEqual(char(p, 'area:1', T).get(), T.STAY_ARM);
  p.state.apply({ type: 'area', area: 1, state: 'armed_stay', user: 1 });
  assert.strictEqual(char(p, 'area:1', CS).get(), CS.STAY_ARM);
  assert.strictEqual(char(p, 'main', CS).get(), CS.STAY_ARM);
}

async function testStayShownAsNight() {
  const { p } = makePlatform(config({ stayMode: 'night' }));
  for (const k of tiles) {
    assert.deepStrictEqual(char(p, k, T).props.validValues, [T.AWAY_ARM, T.NIGHT_ARM, T.DISARM], `${k}: Home hidden`);
    assert.deepStrictEqual(char(p, k, CS).props.validValues, [CS.AWAY_ARM, CS.NIGHT_ARM, CS.DISARMED, CS.ALARM_TRIGGERED]);
  }
  // Night arms the panel in stay mode, and stays shown as Night once armed (it used to flip to Home).
  const calls = [];
  p.client.armStayAll = async () => { calls.push('armStayAll'); };
  p.client.armStayArea = async (a) => { calls.push(`armStayArea:${a}`); };
  await char(p, 'main', T).set(T.NIGHT_ARM);
  await char(p, 'area:2', T).set(T.NIGHT_ARM);
  assert.deepStrictEqual(calls, ['armStayAll', 'armStayArea:2']);

  p.state.apply({ type: 'exit_delay', area: 2, mode: 'stay', seconds: 30 });
  assert.strictEqual(char(p, 'area:2', T).get(), T.NIGHT_ARM, 'arming shows Night as the target');
  assert.strictEqual(char(p, 'area:2', CS).get(), CS.DISARMED, '...with current unchanged ("Arming...")');
  p.state.apply({ type: 'area', area: 2, state: 'armed_stay', user: null });
  assert.strictEqual(char(p, 'area:2', CS).get(), CS.NIGHT_ARM);
  assert.strictEqual(char(p, 'area:2', T).get(), T.NIGHT_ARM);
  assert.strictEqual(char(p, 'main', CS).get(), CS.NIGHT_ARM);

  // Away and disarm are unaffected.
  p.state.apply({ type: 'area', area: 2, state: 'armed_away', user: null });
  assert.strictEqual(char(p, 'area:2', CS).get(), CS.AWAY_ARM);
  p.state.apply({ type: 'area', area: 2, state: 'disarmed', user: null });
  assert.strictEqual(char(p, 'area:2', CS).get(), CS.DISARMED);
}

function testStayModeValidation() {
  assert.strictEqual(makePlatform(config({ stayMode: 'Night' })).p.stayMode, 'night', 'case-insensitive');
  const { p, l } = makePlatform(config({ stayMode: 'bedtime' }));
  assert.strictEqual(p.stayMode, 'home');
  assert.ok(l.warn.some((m) => /stayMode "bedtime"/.test(m)));
}

function testStatusFault() {
  const { p } = makePlatform(config());
  const faults = () => tiles.map((k) => char(p, k, C.StatusFault).get());
  const pushed = () => tiles.map((k) => p.handlers.get(k).svc.vals.get(C.StatusFault));
  assert.deepStrictEqual(faults(), [0, 0, 0]);
  for (const key of ['mainsOk', 'batteryOk', 'lineOk']) {
    p.state.apply({ type: 'system', key, value: false });
    assert.deepStrictEqual(faults(), [1, 1, 1], `${key} false -> fault`);
    assert.deepStrictEqual(pushed(), [1, 1, 1], `${key} false -> pushed to HomeKit`);
    p.state.apply({ type: 'system', key, value: true });
    assert.deepStrictEqual(faults(), [0, 0, 0], `${key} restored -> no fault`);
    assert.deepStrictEqual(pushed(), [0, 0, 0]);
  }
  p.state.apply({ type: 'system', key: 'tamper', value: true });
  assert.deepStrictEqual(faults(), [0, 0, 0], 'tamper has its own characteristic, not a fault');
}

function testPhoneLineFaultOptional() {
  const { p } = makePlatform(config({ phoneLineFault: false }));
  const faults = () => tiles.map((k) => char(p, k, C.StatusFault).get());
  p.state.apply({ type: 'system', key: 'lineOk', value: false });
  assert.deepStrictEqual(faults(), [0, 0, 0], 'phone line failure ignored when phoneLineFault is off');
  assert.deepStrictEqual(tiles.map((k) => p.handlers.get(k).svc.vals.get(C.StatusFault)), [0, 0, 0]);
  p.state.apply({ type: 'system', key: 'mainsOk', value: false });
  assert.deepStrictEqual(faults(), [1, 1, 1], 'mains failure still a fault');
  p.state.apply({ type: 'system', key: 'mainsOk', value: true });
  assert.deepStrictEqual(faults(), [0, 0, 0], 'line still down, but not counted');
  assert.strictEqual(p.handlers.get('system').line.getCharacteristic(C.ContactSensorState).get(), 1, 'Phone Line sensor still reports it');
}

function testPhoneLineSensorHidden() {
  const sub = (acc, name) => acc.services.find((x) => x.subtype === name);
  assert.ok(sub(makePlatform(config()).p.accessories.get('system'), 'line'), 'Phone Line sensor shown by default');

  const { p } = makePlatform(config({ exposePhoneLineSensor: false }));
  const acc = p.accessories.get('system');
  assert.strictEqual(sub(acc, 'line'), undefined, 'not created when hidden');
  assert.ok(sub(acc, 'mains') && sub(acc, 'tamper'), 'other sensors kept');

  p.state.apply({ type: 'system', key: 'lineOk', value: false });       // refresh() must cope with no line sensor
  p.state.apply({ type: 'system', key: 'mainsOk', value: false });
  assert.strictEqual(p.handlers.get('system').mains.vals.get(C.ContactSensorState), 1);
  assert.strictEqual(char(p, 'main', C.StatusFault).get(), 1, 'fault setting is independent of hiding the sensor');
}

function testPhoneLineSensorRemovedFromCache() {
  // Simulate an accessory saved by an earlier run with the Phone Line sensor shown.
  const first = makePlatform(config());
  const saved = first.p.accessories.get('system');
  assert.ok(saved.services.some((x) => x.subtype === 'line'));
  const fake = makeApi();
  const p = new ArrowheadPlatform(silentLog(),
    { host: '127.0.0.1', port: 1, userPin: '1 123', ...config({ exposePhoneLineSensor: false }) }, fake.api);
  p.configureAccessory(saved);
  fake.handlers.didFinishLaunching(); p.client.stop();
  assert.strictEqual(p.accessories.get('system'), saved, 'cached accessory reused');
  assert.strictEqual(saved.services.some((x) => x.subtype === 'line'), false, 'Phone Line removed from the cached accessory');
  assert.ok(saved.services.some((x) => x.subtype === 'mains'));
}

function testStatusActive() {
  const { p } = makePlatform(config());
  const active = () => char(p, 'zone:3', C.StatusActive).get();
  assert.strictEqual(active(), true);
  p.state.apply({ type: 'zone', zone: 3, bypassed: true });
  assert.strictEqual(active(), false, 'bypassed zone is inactive');
  assert.strictEqual(p.handlers.get('zone:3').svc.vals.get(C.StatusActive), false, 'pushed to HomeKit');
  p.state.apply({ type: 'zone', zone: 3, bypassed: false });
  assert.strictEqual(active(), true);
  assert.strictEqual(p.handlers.get('zone:3').svc.vals.get(C.StatusActive), true);
}

function testFirmwareParsing() {
  const cases = {
    'ECi FW Ver. 10.3.61 (YHFDPDAA)': '10.3.61',          // was null: "FW" without the slash
    'ECi F/W Ver. 10.3.51': '10.3.51',
    'Version "ECi F/W Ver. 10.3.50"': '10.3.50',
    'Version 10.3.61': '10.3.61',
    'OK': null
  };
  for (const [text, want] of Object.entries(cases)) assert.strictEqual(parseFirmware(text), want, text);
  assert.strictEqual(supportsMode4(parseFirmware('ECi FW Ver. 10.3.61 (YHFDPDAA)')), true);
  assert.strictEqual(firmwareRevision('10.3.61'), '10.3.61');
  assert.strictEqual(firmwareRevision('ECi v10.3'), '10.3');
  assert.strictEqual(firmwareRevision(null), null);
}

async function testFirmwareRevisionOnAccessories() {
  const { p } = makePlatform(config({ autoDiscoverZones: true, exposeKeypadAlarms: true }));
  const rev = (key) => p.accessories.get(key).getService(p.api.hap.Service.AccessoryInformation).vals.get(C.FirmwareRevision);
  assert.strictEqual(rev('main'), undefined, 'not set before the panel has reported it');

  p.client.firmware = '10.3.61';
  p.client.queryZones = async (area) => (area === 1 ? [3, 9] : []);
  await p._onReady();
  for (const key of p.accessories.keys()) assert.strictEqual(rev(key), '10.3.61', `${key} has the panel firmware`);
  assert.ok(p.accessories.has('zone:9'), 'zone discovered after the handshake...');
  assert.strictEqual(rev('zone:9'), '10.3.61', '...gets it too');

  p.client.firmware = null;                           // a later handshake that could not read VERSION
  await p._onReady();
  assert.strictEqual(rev('main'), '10.3.61', 'kept rather than cleared');
}

/** Homebridge resets a cached accessory's Firmware to "0" before configureAccessory; the last panel firmware is restored. */
function testFirmwareRevisionRestoredFromCache() {
  const { p } = makePlatform(config());
  p.client.firmware = '10.3.61';
  p.firmwareRevision = '10.3.61';
  const acc = p.accessories.get('main');
  p._setFirmwareRevision(acc);
  assert.strictEqual(acc.context.firmwareRevision, '10.3.61', 'kept in the accessory context');

  const info = acc.getService(p.api.hap.Service.AccessoryInformation);
  info.setCharacteristic(C.FirmwareRevision, '0');      // what Homebridge does on the next start
  const { ArrowheadPlatform: P } = require('../src/platform');
  const next = new P(silentLog(), { host: '127.0.0.1' }, { ...p.api, on() {} });
  next.configureAccessory(acc);
  assert.strictEqual(info.vals.get(C.FirmwareRevision), '10.3.61', 'published with the last known firmware, not 0');
}

(async () => {
  try {
    testFirmwareRevisionRestoredFromCache();
    testStayShownAsHome();
    await testStayShownAsNight();
    testStayModeValidation();
    testStatusFault();
    testPhoneLineFaultOptional();
    testPhoneLineSensorHidden();
    testPhoneLineSensorRemovedFromCache();
    testStatusActive();
    testFirmwareParsing();
    await testFirmwareRevisionOnAccessories();
    console.log('homekit feature tests passed');
    process.exit(0);
  } catch (e) { console.error('TEST FAILED:', e); process.exit(1); }
})();
