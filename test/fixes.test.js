'use strict';
// Regression tests for: arm acks matching "disarm", silent startup when the panel is unreachable,
// duplicate config entries crashing Homebridge, and failed zone discovery pruning cached zones.
const net = require('net');
const assert = require('assert');
const { MATCH } = require('../src/protocol');
const { ArrowheadClient } = require('../src/client');
const { ArrowheadPlatform } = require('../src/platform');
const { makeApi, silentLog } = require('./helpers/fake-homebridge');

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

/** Build a platform whose client never touches the network. */
function platform(config, { cached = [] } = {}) {
  const fake = makeApi();
  const { l, log } = recLog();
  const p = new ArrowheadPlatform(log, { host: '127.0.0.1', port: 1, userPin: '1 123', ...config }, fake.api);
  for (const [name, key] of cached) p.configureAccessory(fake.cachedAccessory(name, key));
  fake.handlers.didFinishLaunching();
  p.client.stop(); p.client.connected = true; p.client.synced = true;
  p.client.status = async () => {};
  return { p, l, ...fake };
}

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

(async () => {
  const dog = setTimeout(() => { console.error('TEST TIMEOUT'); process.exit(2); }, 30000);
  try {
    await testMatchers();
    await testStrayDisarmAck();
    await testUnreachableAtStartup();
    await testDuplicateConfig();
    await testDiscoveryFailureKeepsZones();
    await testDiscoveryNotConcurrent();
    console.log('regression tests passed');
    clearTimeout(dog);
    process.exit(0);
  } catch (e) { console.error('TEST FAILED:', e); process.exit(1); }
})();
