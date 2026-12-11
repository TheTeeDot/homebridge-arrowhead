'use strict';
// Regression tests for: arm acks matching "disarm", silent startup when the panel is unreachable,
// duplicate config entries crashing Homebridge, failed zone discovery pruning cached zones,
// the panel being left in MODE 2 after a per-area disarm, stale sensor services after a zone type change,
// inherited object keys parsed as system events, a leaked handshake listener, unbounded line buffering,
// and zones that belong to several areas.
const net = require('net');
const assert = require('assert');
const { MATCH, classify } = require('../src/protocol');
const { PanelState } = require('../src/state');
const { ArrowheadClient } = require('../src/client');
const { silentLog, makePlatform } = require('./helpers/fake-homebridge');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const recLog = () => {
  const l = { info: [], warn: [], error: [], debug: [] };
  return { l, log: { info: (m) => l.info.push(m), warn: (m) => l.warn.push(m), error: (m) => l.error.push(m), debug: (m) => l.debug.push(m) } };
};
const listen = (handler) => new Promise((r) => { const s = net.createServer(handler); s.listen(0, '127.0.0.1', () => r(s)); });
const freePort = async () => { const s = await listen(() => {}); const { port } = s.address(); await new Promise((r) => s.close(r)); return port; };

/** Mock panel: answers the handshake; ARMAWAY gets only a stray "OK Disarm", ARMSTAY gets the stray then the real ack. */
const panel = (s) => {
  s.on('error', () => {});
  const w = (...lines) => s.write(lines.join('\n') + '\n');
  s.on('data', (d) => {
    for (const cmd of d.toString().split('\n').filter(Boolean)) {
      if (cmd === 'STATUS') w('D1', 'RO1');
      else if (cmd === 'mode ?') w('MODE 4');
      else if (cmd === 'VERSION') w('ECi F/W Ver. 10.3.51');
      else if (cmd === 'ARMAWAY') w('OK Disarm');
      else if (cmd === 'ARMSTAY') { w('OK Disarm'); setTimeout(() => w('OK ArmStay'), 100); }
    }
  });
};

async function testMatchers() {
  for (const m of ['armAway', 'armStay']) assert.strictEqual(MATCH[m]('OK Disarm'), false, `${m} must not accept "OK Disarm"`);
  assert.strictEqual(MATCH.armAway('OK ArmAway'), true);
  assert.strictEqual(MATCH.armAway('OK ArmArea'), true);
  assert.strictEqual(MATCH.armStay('OK ArmStay'), true);
  assert.strictEqual(MATCH.armStay('OK StayArea'), true);
  assert.strictEqual(MATCH.disarm('OK Disarm'), true);
}

async function testStrayDisarmAck() {
  const server = await listen(panel);
  const c = new ArrowheadClient({ host: '127.0.0.1', port: server.address().port, userPin: '1 123',
                                  settleMs: 10, commandTimeoutMs: 400, keepAliveSeconds: 3600, log: silentLog() });
  c.start();
  await new Promise((r) => c.once('ready', r));
  await assert.rejects(c.armAwayAll(), /Timeout/, 'a lone "OK Disarm" must not complete ARMAWAY');
  assert.strictEqual(await c.armStayAll(), 'OK ArmStay', 'ARMSTAY completes on its own ack, not the stray one');
  c.stop(); server.close();
}

/** A stray reply arriving before the firmware line must not be taken as the version (tile showed Firmware 0.0). */
async function testStrayReplyBeforeVersion() {
  const server = await listen((s) => {
    s.on('error', () => {});
    const w = (...lines) => s.write(lines.join('\n') + '\n');
    s.on('data', (d) => {
      for (const cmd of d.toString().split('\n').filter(Boolean)) {
        if (cmd === 'STATUS') w('D1', 'RO1');
        else if (cmd === 'mode ?') w('MODE 4');
        else if (cmd === 'VERSION') { w('OK MODE 4'); setTimeout(() => w('ECi FW Ver. 10.3.61 (YHFDPDAA)'), 50); }
      }
    });
  });
  const c = new ArrowheadClient({ host: '127.0.0.1', port: server.address().port, userPin: '1 123',
                                  settleMs: 10, commandTimeoutMs: 400, keepAliveSeconds: 3600, log: silentLog() });
  c.start();
  await new Promise((r) => c.once('ready', r));
  assert.strictEqual(c.firmware, '10.3.61');
  c.stop(); server.close();
}

async function testUnreachableAtStartup() {
  const port = await freePort();
  const { l, log } = recLog();
  const c = new ArrowheadClient({ host: '127.0.0.1', port, userPin: '1 123', settleMs: 10, keepAliveSeconds: 3600,
                                  disconnectWarnSeconds: 0.5, log });
  c.start();
  await sleep(1200);
  assert.strictEqual(l.warn.length, 1, `one warning while the panel is unreachable from startup, got ${JSON.stringify(l.warn)}`);
  assert.match(l.warn[0], /Cannot connect to panel 127\.0\.0\.1:\d+ for 0\.5s \(ECONNREFUSED\); still retrying/);

  // Panel comes up on the same port: the client connects and says how long it took.
  const server = net.createServer(panel);
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  await new Promise((r) => c.once('ready', r));
  assert.ok(l.info.some((m) => /^Connected to panel .* after \d+s$/.test(m)), `connected message, got ${JSON.stringify(l.info)}`);
  assert.strictEqual(l.warn.length, 1, 'no further warnings once connected');
  c.stop(); server.close();

  // A panel reachable at startup produces no warning.
  const s2 = await listen(panel);
  const r2 = recLog();
  const c2 = new ArrowheadClient({ host: '127.0.0.1', port: s2.address().port, userPin: '1 123', settleMs: 10,
                                   keepAliveSeconds: 3600, disconnectWarnSeconds: 0.5, log: r2.log });
  c2.start();
  await new Promise((r) => c2.once('ready', r));
  await sleep(700);
  assert.deepStrictEqual(r2.l.warn, []);
  c2.stop(); s2.close();
}

const platform = makePlatform;

async function testDuplicateConfig() {
  const { p, l, registered } = platform({
    areas: [1, 1, 2],
    zones: [{ number: 3, name: 'Door' }, { number: 3, name: 'Door again' }],
    outputs: [4, 4],
    exposeBypassSwitches: true
  });
  assert.deepStrictEqual(p.areas, [1, 2], 'duplicate areas collapsed');
  const uuids = registered.map((a) => a.UUID);
  assert.strictEqual(new Set(uuids).size, uuids.length, 'no UUID registered twice');
  assert.strictEqual(p.handlers.get('zone:3').svc.displayName, 'Door', 'first zone entry kept');
  assert.ok(p.handlers.get('bypass:3') && p.handlers.get('output:4'));
  assert.strictEqual(l.warn.filter((m) => /Duplicate/.test(m)).length, 3, 'zone, bypass and output duplicates each warned once');
}

async function testDiscoveryFailureKeepsZones() {
  const cached = [['Zone 007', '127.0.0.1:zone:7'], ['Zone 009', '127.0.0.1:zone:9']];
  const { p, l, unregistered } = platform({ areas: [1, 2], autoDiscoverZones: true }, { cached });

  // Area 1 answers, area 2 times out: a partial result must not prune anything.
  let fail = true;
  p.client.queryZones = async (area) => {
    if (area === 2 && fail) throw new Error('Timeout waiting for reply to "P4075E2?"');
    return area === 1 ? [7] : [];
  };
  await p._onReady();
  assert.deepStrictEqual(unregistered, [], 'nothing unregistered after a failed discovery');
  assert.strictEqual(p.discovered, false, 'discovery will be retried');
  assert.ok(l.warn.some((m) => /Zone discovery failed/.test(m)));

  // Next reconnect: discovery succeeds, and only then is the zone that no longer exists (9) pruned.
  fail = false;
  await p._onReady();
  assert.strictEqual(p.discovered, true);
  assert.deepStrictEqual(unregistered.map((a) => a.UUID), ['uuid:127.0.0.1:zone:9']);
  assert.ok(p.handlers.get('zone:7'), 'zone 7 bound to its cached accessory');

  // Later reconnects do not run discovery again.
  p.client.queryZones = async () => { throw new Error('should not be called'); };
  await p._onReady();
  assert.strictEqual(unregistered.length, 1);
}

async function testDiscoveryNotConcurrent() {
  const { p } = platform({ areas: [1], autoDiscoverZones: true });
  let calls = 0;
  p.client.queryZones = async () => { calls++; await sleep(50); return [5]; };
  await Promise.all([p._onReady(), p._onReady()]);
  assert.strictEqual(calls, 1, 'a second "ready" during discovery does not start another run');
  assert.ok(p.handlers.get('zone:5'));
}

/** Mock panel that tracks the MODE it is in. opts.failMode4 = how many "MODE 4" commands to refuse;
 *  opts.silentMode2 = switch to MODE 2 without replying. */
async function modePanel(opts) {
  const st = { mode: 1, connections: 0, received: [] };
  const server = await listen((s) => {
    st.connections++;
    s.on('error', () => {});
    const w = (...lines) => s.write(lines.join('\n') + '\n');
    s.on('data', (d) => {
      for (const cmd of d.toString().split('\n').filter(Boolean)) {
        st.received.push(cmd);
        if (cmd === 'STATUS') w('D1', 'D2', 'RO1', 'RO2');
        else if (cmd === 'mode ?') w(`MODE ${st.mode}`);
        else if (cmd === 'VERSION') w('ECi F/W Ver. 10.3.51');
        else if (cmd === 'MODE 2') { st.mode = 2; if (!opts.silentMode2) w('OK'); }
        else if (cmd === 'MODE 4') { if (opts.failMode4 > 0) { opts.failMode4--; w('ERR 3'); } else { st.mode = 4; w('OK'); } }
        else if (cmd === 'DISARM 2 123' && st.mode === 2) w('OK Disarm', 'D2');
        else w('ERR 1');
      }
    });
  });
  const c = new ArrowheadClient({ host: '127.0.0.1', port: server.address().port, userPin: '1 123',
                                  settleMs: 10, commandTimeoutMs: 300, keepAliveSeconds: 3600, log: silentLog() });
  c.start();
  await new Promise((r) => c.once('ready', r));
  return { c, server, st };
}

async function testMode4RestoreFails() {
  const opts = { failMode4: 0 };
  const { c, server, st } = await modePanel(opts);
  assert.strictEqual(c.mode4, true);

  opts.failMode4 = 2;                                   // both restore attempts after the disarm are refused
  assert.strictEqual(await c.disarmArea(2), 'OK Disarm', 'the disarm itself still succeeds');
  assert.strictEqual(st.mode, 2, 'panel left in MODE 2');
  assert.strictEqual(c.mode4, false, 'client no longer claims MODE 4');
  assert.throws(() => c.armAwayArea(1), /needs MODE 4/, 'area arming refused instead of sent in MODE 2');

  // The connection is reset and the handshake renegotiates MODE 4.
  await new Promise((r) => c.once('ready', r));
  assert.strictEqual(st.connections, 2);
  assert.strictEqual(st.mode, 4);
  assert.strictEqual(c.mode4, true);
  c.stop(); server.close();
}

async function testMode2ReplyLost() {
  const { c, server, st } = await modePanel({ failMode4: 0, silentMode2: true });
  st.received.length = 0;
  await assert.rejects(c.disarmArea(2), /Timeout waiting for reply to "MODE 2"/);
  assert.deepStrictEqual(st.received, ['MODE 2', 'MODE 4'], 'MODE 4 restored even though MODE 2 was never acknowledged');
  assert.strictEqual(st.mode, 4);
  assert.strictEqual(c.mode4, true);
  c.stop(); server.close();
}

async function testZoneTypeChange() {
  const cached = [['Hall', '127.0.0.1:zone:3', ['ContactSensor']], ['Kitchen', '127.0.0.1:zone:4', ['SmokeSensor']]];
  const { p } = platform({ zones: [{ number: 3, name: 'Hall', type: 'motion' }, { number: 4, name: 'Kitchen', type: 'smoke' }] }, { cached });
  const types = (key) => p.cached.get('uuid:127.0.0.1:' + key).services.map((s) => s.type).filter((t) => t !== 'AccessoryInformation');
  assert.deepStrictEqual(types('zone:3'), ['MotionSensor'], 'old ContactSensor removed when the type changed to motion');
  assert.deepStrictEqual(types('zone:4'), ['SmokeSensor'], 'unchanged type keeps its existing service');
  assert.strictEqual(p.handlers.get('zone:4').svc, p.cached.get('uuid:127.0.0.1:zone:4').services[1], 'existing service reused, not replaced');
}

async function testInheritedKeysAreNotEvents() {
  for (const t of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf']) {
    assert.deepStrictEqual(classify(t), { kind: 'reply', text: t }, `"${t}" is a reply, and must not throw`);
  }
  assert.deepStrictEqual(classify('MF').event, { type: 'system', key: 'mainsOk', value: false }, 'real system codes still parse');
}

async function testHandshakeListenerRemoved() {
  // Panel ignores the first STATUS, so the handshake's 5 s wait for a first line times out.
  let statuses = 0;
  const server = await listen((s) => {
    s.on('error', () => {});
    s.on('data', (d) => {
      for (const cmd of d.toString().split('\n').filter(Boolean)) {
        if (cmd === 'STATUS') { if (statuses++ > 0) s.write('D1\nRO1\n'); }
        else if (cmd === 'mode ?') s.write('MODE 4\n');
        else if (cmd === 'VERSION') s.write('ECi F/W Ver. 10.3.51\n');
      }
    });
  });
  const c = new ArrowheadClient({ host: '127.0.0.1', port: server.address().port, userPin: '1 123',
                                  settleMs: 10, keepAliveSeconds: 3600, log: silentLog() });
  // Look when the handshake moves on to its first query, before a later line could consume a leftover listener.
  const counts = [];
  const exchange = c._exchange.bind(c);
  c._exchange = (...args) => { counts.push(c.listenerCount('raw')); return exchange(...args); };
  c.start();
  await new Promise((r) => c.once('ready', r));
  assert.strictEqual(counts[0], 0, 'no "raw" listener left after the handshake wait timed out');
  c.stop(); server.close();
}

async function testLineBufferBounded() {
  const c = new ArrowheadClient({ host: '127.0.0.1', userPin: '1 123', log: silentLog() });   // never started
  const events = [];
  c.on('event', (e) => events.push(e));
  c._onData('ZO');                                     // a normal partial line is kept...
  c._onData('8\n');                                    // ...and completed by the next chunk
  c._onData('x'.repeat(10000));                        // garbage with no newline is dropped, not accumulated
  assert.strictEqual(c.buffer, '');
  c._onData('ZO7\n');                                  // and parsing carries on afterwards
  assert.deepStrictEqual(events.map((e) => e.zone), [8, 7]);
}

async function testZoneInSeveralAreas() {
  const st = new PanelState({ areas: [1, 2, 3], zoneAreas: { 5: [1, 2], 6: 3 } });
  st.apply({ type: 'zone', zone: 5, alarm: true });
  assert.deepStrictEqual([1, 2, 3].map((a) => st.areaStatus(a)), ['triggered', 'triggered', 'disarmed'], 'common zone triggers each of its areas');

  // Discovery reporting a zone in several areas keeps all of them (and the configured one).
  const { p } = platform({ areas: [1, 2], autoDiscoverZones: true, zones: [{ number: 4, name: 'Shed', area: 2 }] });
  p.client.queryZones = async (area) => (area === 1 ? [4, 5] : [5]);
  await p._onReady();
  assert.deepStrictEqual([...p.state.zoneArea.get(5)].sort(), [1, 2]);
  assert.deepStrictEqual([...p.state.zoneArea.get(4)].sort(), [1, 2], 'configured area kept, discovered area added');
  p.state.apply({ type: 'zone', zone: 5, alarm: true });
  const CS = p.api.hap.Characteristic.SecuritySystemCurrentState;
  const cur = (k) => p.handlers.get(k).svc.getCharacteristic(p.api.hap.Characteristic.SecuritySystemCurrentState).get();
  assert.strictEqual(cur('area:1'), CS.ALARM_TRIGGERED);
  assert.strictEqual(cur('area:2'), CS.ALARM_TRIGGERED, 'before the fix only the last-discovered area was triggered');
}

(async () => {
  const dog = setTimeout(() => { console.error('TEST TIMEOUT'); process.exit(2); }, 60000);
  try {
    await testMatchers();
    await testStrayDisarmAck();
    await testStrayReplyBeforeVersion();
    await testUnreachableAtStartup();
    await testDuplicateConfig();
    await testDiscoveryFailureKeepsZones();
    await testDiscoveryNotConcurrent();
    await testMode4RestoreFails();
    await testMode2ReplyLost();
    await testZoneTypeChange();
    await testInheritedKeysAreNotEvents();
    await testHandshakeListenerRemoved();
    await testLineBufferBounded();
    await testZoneInSeveralAreas();
    console.log('regression tests passed');
    clearTimeout(dog);
    process.exit(0);
  } catch (e) { console.error('TEST FAILED:', e); process.exit(1); }
})();
