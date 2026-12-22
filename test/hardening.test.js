'use strict';
// Input hardening: zone numbers outside 1-248 from the panel, discovery retries, and hand-edited numeric and output settings.
const assert = require('assert');
const net = require('net');
const { classify, CMD, homeKitName } = require('../src/protocol');
const { ArrowheadClient } = require('../src/client');
const { PanelState } = require('../src/state');
const { makePlatform } = require('./helpers/fake-homebridge');

function testZoneRange() {
  assert.strictEqual(classify('ZO248').event.zone, 248);
  for (const line of ['ZO0', 'ZO249', 'ZA100000', 'ZBYR' + '9'.repeat(400)]) {
    const c = classify(line);
    assert.strictEqual(c.kind, 'event', `${line} is still an event, never a reply`);
    assert.strictEqual(c.event, null, `${line} is ignored`);
  }
  // A flood of spoofed zone events can't grow the state past the panel's 248 zones.
  const s = new PanelState({ areas: [1] });
  for (let i = 1; i <= 20000; i++) s.apply(classify(`ZO${i}`).event);
  assert.strictEqual(s.zones.size, 248);
}

async function testDiscovery() {
  const { p, l, registered } = makePlatform({ areas: [1, 2], autoDiscoverZones: true });
  let fail = true;
  p.client.queryZones = async (area) => {
    if (area === 2 && fail) throw new Error('Timeout');
    return area === 1 ? [3, 0, 249, 100000] : [3, 7];
  };
  await p._onReady();                                   // partial: area 1 found, area 2 timed out
  assert.ok(p.handlers.has('zone:3'));
  assert.ok(!p.handlers.has('zone:249') && !p.handlers.has('zone:100000') && !p.handlers.has('zone:0'), 'out-of-range zones skipped');
  fail = false;
  await p._onReady();                                   // retry on reconnect
  assert.ok(p.handlers.has('zone:7'));
  assert.ok(!l.warn.some((m) => /Duplicate/.test(m)), `no duplicate warnings on retry: ${l.warn.join(' | ')}`);
  assert.strictEqual(registered.filter((a) => /zone:3$/.test(a.UUID)).length, 1);
  assert.ok(l.info.some((m) => /found 2 zones/.test(m)), l.info.join(' | '));
}

function testOutputs() {
  const { p, l } = makePlatform({ outputs: [1, '2', 33, 0, '3\nDISARM 1 1234', 1.5, null] });
  assert.deepStrictEqual([...p.handlers.keys()].filter((k) => k.startsWith('output:')), ['output:1', 'output:2']);
  assert.strictEqual(l.warn.filter((m) => /^Output .* ignored/.test(m)).length, 5);
  assert.strictEqual(CMD.outputOn(2), 'OUTPUTON 2');
}

function testNumbers() {
  const { p, l } = makePlatform({ pollIntervalSeconds: -5, commandTimeoutMs: 'abc', commandSettleMs: 250, disconnectWarnSeconds: 1e9 });
  assert.strictEqual(p.client.keepAliveSeconds, 30);
  assert.strictEqual(p.client.commandTimeoutMs, 8000);
  assert.strictEqual(p.client.settleMs, 250);
  assert.strictEqual(p.client.disconnectWarnSeconds, 30);
  assert.strictEqual(l.warn.filter((m) => /should be a number/.test(m)).length, 3);
  const d = makePlatform({}).p.client;
  assert.deepStrictEqual([d.keepAliveSeconds, d.commandTimeoutMs, d.settleMs, d.disconnectWarnSeconds], [30, 8000, 800, 30]);
}

function testLineSanitising() {
  assert.strictEqual(classify('ECi FW Ver. 10.3.61\x1b[31m\rFAKE').text, 'ECi FW Ver. 10.3.61[31mFAKE');
  assert.strictEqual(classify('Z\x00O5').event.zone, 5);
  assert.strictEqual(classify('EDA1-30').event.seconds, 30);
  assert.strictEqual(classify('EDA1-99999999').event.seconds, null, 'huge exit delay treated as unknown');
}

// HAP-NodeJS's own rule for names (util/checkName.js).
const HAP_NAME = /^[\p{L}\p{N}](?:[\p{L}\p{N}\p{Zs}\u2019'&!._:;()/,-]*[\p{L}\p{N}])?$/u;

function testNames() {
  const cases = { 'Front Door (main)': 'Front Door main', 'Garage #2': 'Garage 2', '  Hall ': 'Hall', "Kids' room": "Kids' room",
    '\u{1F6AA} Back door': 'Back door', 'Door (a) b': 'Door (a) b', '!!!': 'Zone 1', '': 'Zone 1' };
  for (const [input, want] of Object.entries(cases)) {
    const got = homeKitName(input, 'Zone 1');
    assert.strictEqual(got, want, input);
    assert.ok(HAP_NAME.test(got), `${got} passes HAP's check`);
  }
  assert.strictEqual(homeKitName('x'.repeat(100), 'Z').length, 64);
  const { p, l } = makePlatform({ name: 'Alarm!', zones: [{ number: 2, name: 'Front Door (main)', type: 'door' }, { number: 3, name: 'Hall' }] });
  assert.strictEqual(p.accessories.get('zone:2').displayName, 'Front Door main');
  assert.strictEqual(p.accessories.get('zone:3').displayName, 'Hall');
  assert.strictEqual(p.accessories.get('main').displayName, 'Alarm');
  assert.strictEqual(p.handlers.get('zone:2').zone.type, 'contact');
  assert.strictEqual(l.warn.filter((m) => /shown in HomeKit as/.test(m)).length, 2, l.warn.join(' | '));
  assert.ok(l.warn.some((m) => /type "door"/.test(m)));
}

/** A device that accepts the connection and drops it at once: the backoff must keep growing instead of resetting. */
async function testBackoff() {
  const srv = net.createServer((s) => s.destroy());
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const log = { info() {}, warn() {}, error() {}, debug() {} };
  const c = new ArrowheadClient({ host: '127.0.0.1', port: srv.address().port, userPin: '1 1', log, settleMs: 0 });
  let connects = 0; c.on('connected', () => connects++);
  c.start();
  await new Promise((r) => setTimeout(r, 3500));    // 1 s + 2 s waits fit; a reset backoff would reconnect every second
  c.stop(); srv.close();
  assert.ok(connects >= 2 && connects <= 3, `connects=${connects}`);
  assert.ok(c.backoff >= 4000, `backoff=${c.backoff}`);
}

(async () => {
  testZoneRange();
  testLineSanitising();
  testNames();
  await testBackoff();
  await testDiscovery();
  testOutputs();
  testNumbers();
  console.log('hardening tests passed');
})().catch((e) => { console.error(e); process.exit(1); });
