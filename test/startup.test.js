'use strict';
// Homebridge Verified: the plugin must not start unless configured, and must log (never throw) its own errors.
// Each config below once crashed Homebridge or must leave the plugin disabled with a logged error.
const assert = require('assert');
const { ArrowheadPlatform } = require('../src/platform');
const { makeApi, recLog } = require('./helpers/fake-homebridge');

const crashes = [];
process.on('uncaughtException', (e) => crashes.push(e));
process.on('unhandledRejection', (e) => crashes.push(e));

function start(config) {
  const { api, handlers } = makeApi();
  const { l, log } = recLog();
  const p = new ArrowheadPlatform(log, config, api);
  if (handlers.didFinishLaunching) handlers.didFinishLaunching();
  return { p, l, started: !!handlers.didFinishLaunching };
}

const disabled = {
  'no config': undefined,
  'empty config': {},
  'blank host': { host: '  ' },
  'port out of range': { host: '127.0.0.1', port: 70000 },
  'port not a number': { host: '127.0.0.1', port: 'abc' }
};
for (const [name, cfg] of Object.entries(disabled)) {
  const { p, l, started } = start(cfg);
  assert.strictEqual(started, false, `${name}: should not start`);
  assert.strictEqual(p.client, undefined, `${name}: no connection attempt`);
  assert.strictEqual(l.error.length, 1, `${name}: one error logged`);
}

const tolerated = {
  'zones not a list': { zones: { a: 1 } },
  'outputs not a list': { outputs: 3 },
  'areas not a list': { areas: '1' },
  'zone without a number': { zones: [null, { name: 'x' }, { number: 2 }] }
};
const running = [];
for (const [name, extra] of Object.entries(tolerated)) {
  const { p, l } = start({ host: '127.0.0.1', port: 1, userPin: '1 123', ...extra });
  assert.ok(p.client, `${name}: still starts`);
  assert.strictEqual(l.error.length, 0, `${name}: no error`);
  running.push(p);
}
assert.ok(running[3].handlers.has('zone:2') && !running[3].handlers.has('zone:NaN'));

// Unreachable panel (refused port, unknown host): retries quietly, no crash.
running.push(start({ host: '127.0.0.1', port: 1, userPin: '1 123' }).p);
running.push(start({ host: 'no-such-panel.invalid', port: 9000, userPin: '1 123' }).p);

setTimeout(() => {
  for (const p of running) p.client.stop();
  assert.deepStrictEqual(crashes.map((e) => e.message), []);
  console.log('startup robustness tests passed');
}, 2500);
