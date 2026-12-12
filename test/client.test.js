'use strict';
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 theteedot
// Portions ported from arrowhead_alarm, Copyright (c) 2024 Thanos Kasolas - Smart Home Hellas (MIT).
// https://github.com/thanoskas/arrowhead_alarm - see LICENSE for the full notice.
// Mock ECi panel replaying the "real capture" sequences found in the HA integration's tests.
const net = require('net');
const assert = require('assert');
const { ArrowheadClient } = require('../src/client');
const { PanelState } = require('../src/state');

const log = { info() {}, warn(m) { console.warn('WARN', m); }, error: console.error, debug() {} };
const received = [];
let mode = 1;

const server = net.createServer((s) => {
  const w = (...lines) => s.write(lines.join('\n') + '\n');
  s.on('data', (d) => {
    for (const cmd of d.toString().split('\n').filter(Boolean)) {
      received.push(cmd);
      if (cmd === 'STATUS') w('D1', 'ZC001', 'ZO002', 'RO1');
      else if (cmd === 'mode ?') w(`MODE ${mode}`);
      else if (cmd.startsWith('MODE ')) { mode = +cmd.slice(5); w('OK'); }
      else if (cmd === 'VERSION') w('ECi F/W Ver. 10.3.51');
      else if (cmd === 'ARMAREA 1') { w('OK ArmArea', 'EA1', 'EDA1-30'); setTimeout(() => w('A1'), 150); }
      else if (cmd === 'ARMSTAY') { w('ZO005', 'OK ArmStay', 'ES1', 'EDS1-30'); setTimeout(() => w('S1'), 150); } // event BEFORE reply
      else if (cmd === 'DISARM 1 123' && mode === 4) w('OK Disarm', 'D1-U1');
      else if (cmd === 'DISARM 2 123' && mode === 2) w('OK Disarm', 'D2');
      else if (cmd === 'BYPASS 003') w('OK Bypass', 'ZBY3');
      else if (cmd === 'OUTPUTON 3') w('OK OutputOn', 'OO3');
      else if (cmd === 'OUTPUTOFF 3') w('OK OutputOff', 'OR3');
      else if (cmd === 'P4075E1?') w('OK', 'ZC001', 'P4075E1=1,2,3');
      else if (cmd === 'STAYAREA 9') w('ERR 2');
      else if (cmd === 'KFIREALARM') { /* never answers */ }
      else w('ERR 1');
    }
  });
});

server.listen(0, '127.0.0.1', async () => {
  const dog = setTimeout(() => { console.error('TEST TIMEOUT'); process.exit(2); }, 30000);
  try {
    const c = new ArrowheadClient({ host: '127.0.0.1', port: server.address().port, userPin: '1 123',
                                    settleMs: 20, commandTimeoutMs: 600, keepAliveSeconds: 3600, log });
    const state = new PanelState({ areas: [1, 2] });
    c.on('event', (e) => state.apply(e));
    c.start();
    await new Promise((r) => c.once('ready', r));

    assert.strictEqual(c.mode4, true, 'MODE 4 negotiated (mode ? said MODE 1 -> sent MODE 4)');
    assert.strictEqual(c.firmware, '10.3.51');
    assert.strictEqual(state.zones.get(2).open, true, 'STATUS burst parsed as events');
    assert.strictEqual(state.areas.get(1).ready, true);

    // Arm area: ack, then exit delay, then armed ~150 ms later
    await c.armAwayArea(1);
    assert.strictEqual(state.areas.get(1).state, 'arming_away');
    assert.strictEqual(state.areas.get(1).exitSeconds, 30);
    await new Promise((r) => setTimeout(r, 300));
    assert.strictEqual(state.areas.get(1).state, 'armed_away');

    // Event arrives BEFORE the reply: must not be mistaken for it
    await c.armStayAll();
    assert.strictEqual(state.zones.get(5).open, true);
    await new Promise((r) => setTimeout(r, 300));
    assert.strictEqual(state.areas.get(1).state, 'armed_stay');

    // Disarm all (MODE 4 format) and per-area disarm (MODE 2 sequence, MODE 4 restored)
    await c.disarmAll();
    assert.strictEqual(state.areas.get(1).state, 'disarmed');
    assert.strictEqual(state.areas.get(1).user, 1);
    received.length = 0;
    await c.disarmArea(2);
    assert.deepStrictEqual(received, ['MODE 2', 'DISARM 2 123', 'MODE 4'], 'per-area disarm sequence');
    assert.strictEqual(mode, 4);

    // Bypass / outputs (ack + separate confirming event)
    await c.setBypass(3, true);
    assert.strictEqual(state.zones.get(3).bypassed, true);
    await c.setOutput(3, true);  assert.strictEqual(state.outputs.get(3), true);
    await c.setOutput(3, false); assert.strictEqual(state.outputs.get(3), false);

    // Query with OK-then-data (and an event in between)
    assert.deepStrictEqual(await c.queryZones(1), [1, 2, 3]);

    // Errors and timeouts leave the queue healthy
    await assert.rejects(c.armStayArea(9), /ERR 2/);
    await assert.rejects(c.keypadAlarm('fire'), /Timeout/);
    await c.setOutput(3, true);

    // Concurrent commands are serialised
    const order = [];
    await Promise.all([c.setOutput(3, false).then(() => order.push('a')), c.setOutput(3, true).then(() => order.push('b'))]);
    assert.deepStrictEqual(order, ['a', 'b']);

    // Triggered derivation
    state.apply({ type: 'zone', zone: 2, alarm: true });
    assert.strictEqual(state.areaStatus(1), 'triggered');
    state.apply({ type: 'zone', zone: 2, alarm: false });
    assert.notStrictEqual(state.areaStatus(1), 'triggered');

    console.log('all client tests passed');
    c.stop(); server.close(); clearTimeout(dog);
  } catch (e) { console.error('TEST FAILED:', e); process.exit(1); }
});
