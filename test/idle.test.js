'use strict';
// Mock panel that (a) closes the connection after 3 s without inbound traffic (like a short P25E21E timeout)
// and (b) answers STATUS "sparsely" (OK Status + RO1 only; never D1 / closed-zone lines) like fw 10.3.61.
const net = require('net');
const assert = require('assert');
const { ArrowheadClient } = require('../src/client');
const { PanelState } = require('../src/state');
const { classify } = require('../src/protocol');

// AA<n> must be an event, never a reply
assert.strictEqual(classify('AA1').kind, 'event');
assert.strictEqual(classify('AR1').kind, 'event');

const logs = [];
const log = { info: (m) => logs.push(m), warn: (m) => logs.push('WARN ' + m), error: (m) => logs.push('ERR ' + m), debug() {} };
let connections = 0, drops = 0;

const server = net.createServer((s) => {
  connections++;
  s.on('error', () => {});
  let idle; const reset = () => { clearTimeout(idle); idle = setTimeout(() => { drops++; s.end(); }, 3000); };
  reset();
  s.on('close', () => clearTimeout(idle));
  s.on('data', (d) => {
    reset();
    for (const cmd of d.toString().split('\n').filter(Boolean)) {
      if (cmd === 'STATUS') s.write('OK Status\nRO1\nAR1\n');
      else if (cmd === 'mode ?') s.write('MODE 4\n');
      else if (cmd === 'VERSION') s.write('ECi FW Ver. 10.3.61 (YHFDPDAA)\n');
    }
  });
});

server.listen(0, '127.0.0.1', () => {
  const c = new ArrowheadClient({ host: '127.0.0.1', port: server.address().port, userPin: '1 123', areas: [1],
                                  settleMs: 10, commandTimeoutMs: 1000, keepAliveSeconds: 30, log });
  const state = new PanelState({ areas: [1] });
  c.on('connected', () => state.reset());
  c.on('event', (e) => state.apply(e));
  let readies = 0, armedBeforeReconnect = false;
  c.on('ready', () => {
    readies++;
    if (readies === 1) { state.apply({ type: 'area', area: 1, state: 'armed_away', user: 1 }); armedBeforeReconnect = true; }
    if (readies === 2) assert.strictEqual(state.areas.get(1).state, 'disarmed', 'stale armed state cleared on reconnect (sparse STATUS)');
  });
  c.start();

  setTimeout(() => {
    const dropsAtCheck = drops;
    setTimeout(() => {
      c.stop(); server.close();
      const learned = logs.find((m) => /Keep-alive shortened/.test(m));
      console.log(`connections=${connections} drops=${drops} learned=${!!learned} keepAlive=${c.keepAliveSeconds}s`);
      console.log(learned);
      assert.ok(armedBeforeReconnect);
      assert.ok(learned, 'idle timeout learned');
      assert.ok(c.keepAliveSeconds <= 2, 'keep-alive shortened to the minimum for a 3 s timeout');
      assert.strictEqual(drops, dropsAtCheck, 'no further drops once keep-alive adapted');
      assert.ok(connections <= 4, 'connection stays up after adaptation');
      console.log('idle-timeout adaptation test passed');
      process.exit(0);
    }, 8000);   // observation window after adaptation
  }, 17000);    // drops #1 and #2 + adaptation happen by then
});
