'use strict';
// A restart or reconnect while the alarm is armed must never show the alarm as Off in HomeKit, even briefly: Home
// alerts "disarmed" on Armed -> Off. The mock panel puts the ready, mains and zone-restore lines before the armed
// line in its STATUS reply, and closes the first connection once to force a reconnect.
const net = require('net');
const assert = require('assert');
const { ArrowheadPlatform } = require('../src/platform');
const { makeApi, silentLog, Characteristic: C } = require('./helpers/fake-homebridge');

const CS = C.SecuritySystemCurrentState, T = C.SecuritySystemTargetState;
let connections = 0;
const server = net.createServer((s) => {
  const n = ++connections;
  s.on('error', () => {});
  s.on('data', (d) => {
    for (const cmd of d.toString().split('\n').filter(Boolean)) {
      if (cmd === 'STATUS') s.write('OK Status\nRO1\nMR\nZR001\nA1\n');
      else if (cmd === 'mode ?') s.write('MODE 4\n');
      else if (cmd === 'VERSION') s.write('ECi FW Ver. 10.3.61 (YHFDPDAA)\n');
    }
  });
  if (n === 1) setTimeout(() => s.end(), 3500);   // one drop after the first sync
});

server.listen(0, '127.0.0.1', () => {
  const host = '127.0.0.1', port = server.address().port;
  const { api, handlers, cachedAccessory } = makeApi();
  const p = new ArrowheadPlatform(silentLog(), { host, port, userPin: '1 123', commandSettleMs: 10, zones: [{ number: 1, name: 'Door' }] }, api);

  // The main panel accessory as Homebridge restores it from its cache: armed away when the bridge last ran.
  const acc = cachedAccessory('Alarm', `${host}:main:panel`);
  const svc = acc.addService(api.hap.Service.SecuritySystem, 'Alarm');
  svc.updateCharacteristic(CS, CS.AWAY_ARM).updateCharacteristic(T, T.AWAY_ARM);
  const pushed = [];
  const update = svc.updateCharacteristic.bind(svc);
  svc.updateCharacteristic = (k, v) => { if (k === CS || k === T) pushed.push(`${k === CS ? 'current' : 'target'}=${v}`); return update(k, v); };
  p.configureAccessory(acc);

  let readies = 0;
  handlers.didFinishLaunching();
  assert.deepStrictEqual(pushed, [], 'nothing sent to HomeKit before the panel has answered');
  assert.strictEqual(svc.getCharacteristic(CS).value, CS.AWAY_ARM, 'cached state kept at startup');
  p.client.on('ready', () => { readies++; });

  setTimeout(() => {
    p.client.stop(); server.close();
    assert.ok(connections >= 2 && readies >= 2, `reconnected and resynced (connections=${connections}, readies=${readies})`);
    assert.ok(!pushed.includes(`current=${CS.DISARMED}`) && !pushed.includes(`target=${T.DISARM}`),
      `alarm never shown as Off during restart or reconnect: ${pushed.join(', ')}`);
    assert.strictEqual(svc.getCharacteristic(CS).value, CS.AWAY_ARM);
    assert.strictEqual(svc.getCharacteristic(T).value, T.AWAY_ARM);
    console.log('restart/reconnect state tests passed');
    process.exit(0);
  }, 9000);
});
