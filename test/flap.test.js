'use strict';
// Mock panel that drops every connection ~2 s after the handshake (mimics the reported symptom).
const net = require('net');
const assert = require('assert');
const { ArrowheadClient } = require('../src/client');

const logs = { info: [], warn: [], debug: [] };
const log = { info: (m) => logs.info.push(m), warn: (m) => logs.warn.push(m), error: (m) => logs.warn.push(m), debug: (m) => logs.debug.push(m) };

const server = net.createServer((s) => {
  s.on('error', () => {});
  s.on('data', (d) => {
    for (const cmd of d.toString().split('\n').filter(Boolean)) {
      if (cmd === 'STATUS') s.write('D1\n');
      else if (cmd === 'mode ?') s.write('MODE 4\n');
      else if (cmd === 'VERSION') s.write('ECi FW Ver. 10.3.61 (YHFDPDAA)\n');
    }
  });
  setTimeout(() => s.end(), 2500); // panel closes (FIN)
});

server.listen(0, '127.0.0.1', () => {
  const c = new ArrowheadClient({ host: '127.0.0.1', port: server.address().port, userPin: '1 123',
                                  settleMs: 10, keepAliveSeconds: 3600, log, quietReconnects: true });
  c.start();
  setTimeout(() => {
    c.stop(); server.close();
    const lost = logs.warn.filter((m) => /connection lost/i.test(m));
    const flap = logs.warn.filter((m) => /dropped the connection/.test(m));
    const fw = logs.info.filter((m) => /firmware/.test(m));
    const connected = logs.info.filter((m) => /Connected to panel/.test(m));
    console.log(`drops(debug)=${logs.debug.filter((m) => /connection lost/.test(m)).length} warns=${logs.warn.length} flap=${flap.length} fwInfo=${fw.length}`);
    console.log(logs.debug.find((m) => /connection lost/.test(m)));
    assert.strictEqual(lost.length, 0, 'no per-drop warnings');
    assert.strictEqual(flap.length, 1, 'exactly one flapping warning');
    assert.strictEqual(fw.length, 1, 'firmware line logged once');
    assert.strictEqual(connected.length, 1, '"Connected" logged once; reconnects are debug');
    assert.ok(/FIN/.test(logs.debug.find((m) => /connection lost/.test(m))), 'drop reason recorded');
    console.log('flap/quiet-logging test passed');
    process.exit(0);
  }, 14000);
});
