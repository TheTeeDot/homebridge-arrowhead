'use strict';
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 theteedot
// Portions ported from arrowhead_alarm, Copyright (c) 2024 Thanos Kasolas - Smart Home Hellas (MIT).
// https://github.com/thanoskas/arrowhead_alarm - see LICENSE for the full notice.
const net = require('net');
const { EventEmitter } = require('events');
const { TERMINATOR, classify, CMD, MATCH, parseFirmware, supportsMode4, parseList, parseUserPin } = require('./protocol');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_LINE = 8192; // panel lines are short; more than this without a newline is garbage, not a line
const redact = (line) => line.replace(/^(DISARM \S+ ).+$/, '$1****');

/**
 * TCP client for the ECi Serial-over-IP port (no auth, plain text).
 *
 * - Newline framing. Events (see protocol.classify) never complete a pending command.
 * - ONE exchange at a time (mutex). Before each command we wait `settleMs` so stale replies
 *   (e.g. to STATUS) are drained rather than mistaken for the next reply - the HA integration
 *   does the same (clear queue + 0.8 s sleep).
 * - Multi-step sequences (per-area disarm: MODE 2 -> DISARM -> MODE 4) hold the mutex throughout.
 * - Exponential-backoff reconnect (reset once the panel answers the handshake); STATUS keep-alive.
 */
class ArrowheadClient extends EventEmitter {
  constructor({ host, port = 9000, userPin, commandTimeoutMs = 8000, settleMs = 800,
                keepAliveSeconds = 30, log, debug = false, quietReconnects = true, disconnectWarnSeconds = 30, areas = [], adaptiveKeepAlive = true }) {
    super();
    Object.assign(this, { host, port, commandTimeoutMs, settleMs, keepAliveSeconds, log, debug, quietReconnects, disconnectWarnSeconds, areas, adaptiveKeepAlive });
    this.lastTx = 0; this.synced = false; this.kaBusy = false; this.idleDrops = [];
    this.gen = 0; this.connectedAt = null; this.closeReason = null;
    this.dropTimes = []; this.lastFlapWarn = 0; this.downTimer = null; this.downSince = null;
    this.downWarned = false; this.everConnected = false; this.loggedFirmware = null;
    this.cred = parseUserPin(userPin);
    this.socket = null; this.buffer = '';
    this.connected = false; this.stopped = false;
    this.pending = null; this._chain = Promise.resolve();
    this.backoff = 1000; this.reconnectTimer = null; this.keepAliveTimer = null;
    this.mode4 = false; this.firmware = null;
  }

  start() {
    if (!this.cred) this.log.warn('userPin should look like "1 1234" (user number, space, PIN). Arm/disarm will fail until fixed.');
    this.stopped = false;
    // The first connection may never succeed (wrong IP, panel off): warn after disconnectWarnSeconds, as for an outage.
    this.downSince = Date.now(); this._armDownTimer();
    this._connect();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.reconnectTimer); clearInterval(this.keepAliveTimer); clearTimeout(this.downTimer);
    if (this.pending) this.pending.fail(new Error('Client stopped'));
    if (this.socket) this.socket.destroy();
  }

  // ------------------------------------------------------------------ connection
  _connect() {
    if (this.stopped) return;
    const sock = (this.socket = new net.Socket());
    sock.setEncoding('utf8'); sock.setKeepAlive(true, 15000); sock.setNoDelay(true);

    sock.on('connect', () => {
      const gen = ++this.gen;
      this.connected = true; this.buffer = '';         // backoff resets once the panel has answered (see 'ready')
      this.connectedAt = Date.now(); this.closeReason = null; this.synced = false; this.lastTx = Date.now();
      clearTimeout(this.downTimer);
      this.emit('connected');                          // platform clears stale state before the STATUS dump arrives
      if (!this.everConnected) this.log.info(`Connected to panel ${this.host}:${this.port}` +
        (this.downWarned ? ` after ${Math.round((Date.now() - this.downSince) / 1000)}s` : ''));
      else if (this.downWarned) this.log.info(`Connection to panel restored after ${Math.round((Date.now() - this.downSince) / 1000)}s`);
      else (this.quietReconnects ? this.log.debug : this.log.info).call(this.log, `Reconnected to panel ${this.host}:${this.port}`);
      this.everConnected = true; this.downWarned = false; this.downSince = null;
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = setInterval(() => this._keepAliveTick(), 1000);
      this._locked(() => this._handshake(gen))
        .catch((e) => (this.connected ? this.log.warn : this.log.debug).call(this.log, `Handshake incomplete: ${e.message}`))
        .then(() => {
          if (gen !== this.gen || !this.connected) return;
          // Reset the reconnect backoff only now: a panel (or another device on its address) that accepts the TCP
          // connection and then drops it straight away would otherwise be reconnected to every second, forever.
          this.backoff = 1000;
          this.synced = true;
          this.emit('ready');
        });
    });
    sock.on('data', (chunk) => this._onData(chunk));
    sock.on('end', () => { this.closeReason = 'closed by the panel (FIN)'; });
    sock.on('error', (err) => { this.closeReason = err.code || err.message; this.log.debug(`Socket error: ${err.message}`); });
    sock.on('close', () => {
      const was = this.connected; this.connected = false; this.synced = false;
      clearInterval(this.keepAliveTimer);
      if (this.pending) this.pending.fail(new Error('Connection closed'));
      if (was && !this.stopped) this._onDrop();
      this.emit('disconnected');
      if (!this.stopped) {
        this.reconnectTimer = setTimeout(() => this._connect(), this.backoff);
        this.backoff = Math.min(this.backoff * 2, 60000);
      }
    });
    sock.connect(this.port, this.host);
  }

  /** Idle-based keep-alive: send STATUS only when nothing has been transmitted for keepAliveSeconds. */
  _keepAliveTick() {
    if (!this.connected || this.kaBusy) return;
    if (Date.now() - this.lastTx < this.keepAliveSeconds * 1000) return;
    this.kaBusy = true;
    this.status().catch(() => {}).then(() => { this.kaBusy = false; });
  }

  /**
   * If the panel keeps closing the link after the same period of silence (an idle timer, e.g. the
   * "Serial over IP User Timeout" P25E21E), learn it and shorten our keep-alive to half of that.
   */
  _learnIdleTimeout(lived, reason) {
    if (!this.adaptiveKeepAlive || !/FIN/.test(reason) || lived < 1) return;
    const idle = (Date.now() - this.lastTx) / 1000;
    if (idle >= this.keepAliveSeconds * 0.9) return;     // we were already keeping it alive; not an idle drop
    this.idleDrops = this.idleDrops.concat(idle).slice(-3);
    const d = this.idleDrops;
    if (d.length >= 2 && Math.max(...d) - Math.min(...d) <= 1.5) {
      const avg = d.reduce((a, b) => a + b, 0) / d.length;
      const next = Math.max(2, Math.floor(avg / 2));
      if (next < this.keepAliveSeconds) {
        this.log.info(`Panel closes the connection after ~${avg.toFixed(1)}s without traffic (possibly the panel's Serial over IP idle timeout, P25E21E). ` +
          `Keep-alive shortened from ${this.keepAliveSeconds}s to ${next}s.`);
        this.keepAliveSeconds = next;
      }
    }
  }

  /** Called once per lost connection. Quiet by default; warns only for real outages or flapping. */
  _onDrop() {
    const now = Date.now();
    const lived = (now - this.connectedAt) / 1000;
    const reason = this.closeReason || 'connection closed';
    this._learnIdleTimeout(lived, reason);
    this.downSince = this.downSince || now;
    if (!this.quietReconnects) { this.log.warn(`Panel connection lost after ${lived.toFixed(1)}s (${reason})`); return; }
    this.log.debug(`Panel connection lost after ${lived.toFixed(1)}s (${reason})`);

    // Flapping: 3+ drops within 2 minutes -> one explanatory warning (at most every 10 minutes)
    this.dropTimes = this.dropTimes.filter((t) => now - t.at < 120000).concat({ at: now, lived });
    if (this.dropTimes.length >= 3 && now - this.lastFlapWarn > 600000) {
      this.lastFlapWarn = now;
      const avg = this.dropTimes.reduce((a, t) => a + t.lived, 0) / this.dropTimes.length;
      this.log.warn(`Panel has dropped the connection ${this.dropTimes.length} times in 2 minutes (each after ~${avg.toFixed(0)}s, last: ${reason}). ` +
        'Another client connected to the same panel (Home Assistant integration, another Homebridge instance, other software) is a common cause. ' +
        'Set "quietReconnects": false to log every reconnect.');
    }
    this._armDownTimer();
  }

  /** Sustained outage (or never connected): warn once if we are still down after disconnectWarnSeconds. */
  _armDownTimer() {
    clearTimeout(this.downTimer);
    this.downTimer = setTimeout(() => {
      if (this.connected || this.stopped) return;
      this.downWarned = true;
      const what = this.everConnected ? 'Panel unreachable' : `Cannot connect to panel ${this.host}:${this.port}`;
      this.log.warn(`${what} for ${this.disconnectWarnSeconds}s (${this.closeReason || 'no response'}); still retrying`);
    }, this.disconnectWarnSeconds * 1000);
  }

  async _handshake(gen) {
    const alive = () => { if (gen !== this.gen || !this.connected) throw new Error('Connection closed during handshake'); };
    await sleep(1000); alive();                         // HA waits 1 s after TCP connect
    this._write(CMD.status());                          // "authentication" = panel answers STATUS
    await new Promise((res) => {
      const onRaw = () => { clearTimeout(t); res(); };
      const t = setTimeout(() => { this.off('raw', onRaw); res(); }, 5000);   // don't leave the listener behind
      this.once('raw', onRaw);
    });
    alive();

    let mode = null;
    try { mode = await this._exchange(CMD.modeQuery(), (t) => ({ value: t }), 8000); } catch (e) { /* ignore */ }
    if (mode && /MODE 4/.test(mode)) this.mode4 = true;
    else {
      try {
        await this._exchange(CMD.mode(4), (t) => (/OK|MODE 4/.test(t) ? { value: t } : undefined), 8000);
        this.mode4 = true;
      } catch (e) { this.mode4 = false; this.log.warn(`MODE 4 not available (${e.message}); area commands disabled`); }
    }
    try {
      // Wait for the firmware line itself: a stray reply (e.g. a late "OK MODE 4") must not be taken as the version.
      const v = await this._exchange(CMD.version(), (t) => {
        if (MATCH.isError(t)) throw new Error(t);
        return parseFirmware(t) ? { value: t } : undefined;
      }, 8000);
      this.firmware = parseFirmware(v) || this.firmware;
    } catch (e) { /* keep previous */ }
    const summary = `Panel firmware: ${this.firmware || 'unknown'} | MODE 4: ${this.mode4}` +
      (this.firmware && !supportsMode4(this.firmware) ? ' (firmware < 10.3.50)' : '');
    (summary !== this.loggedFirmware || !this.quietReconnects ? this.log.info : this.log.debug).call(this.log, summary);
    this.loggedFirmware = summary;
    alive();
    await this._statusAndWait(5000);
    alive();
  }

  /** STATUS, then wait until every configured area has reported readiness (RO/NR) or the timeout passes. */
  _statusAndWait(maxMs) {
    const need = new Set(this.areas);
    return new Promise((resolve) => {
      let timer = null;
      const done = () => { clearTimeout(timer); this.off('event', onEv); setTimeout(resolve, this.settleMs); };
      const onEv = (ev) => { if (ev.type === 'ready') need.delete(ev.area); if (!need.size) done(); };
      if (!need.size) { this._write(CMD.status()); return done(); }
      this.on('event', onEv);
      timer = setTimeout(done, maxMs);
      try { this._write(CMD.status()); } catch (e) { done(); }
    });
  }

  // ------------------------------------------------------------------ IO
  _onData(chunk) {
    this.buffer += chunk;
    let i;
    while ((i = this.buffer.search(/\r?\n/)) >= 0) {
      const line = this.buffer.slice(0, i);
      this.buffer = this.buffer.slice(i).replace(/^\r?\n/, '');
      this._onLine(line);
    }
    if (this.buffer.length > MAX_LINE) {
      this.log.debug(`Discarded ${this.buffer.length} bytes received without a line terminator`);
      this.buffer = '';
    }
  }

  _onLine(raw) {
    const c = classify(raw);
    if (!c) return;
    if (this.debug) this.log.info(`<< ${c.text}`);
    this.emit('raw', c.text);
    if (c.kind === 'event') { if (c.event) this.emit('event', c.event); else this.log.debug(`Ignored event: ${c.text}`); return; }
    if (this.pending) this.pending.onReply(c.text);
    else this.log.debug(`Unsolicited reply ignored: ${c.text}`);
  }

  _write(line) {
    if (!this.connected) throw new Error('Not connected to panel');
    if (this.debug) this.log.info(`>> ${redact(line)}`);
    this.lastTx = Date.now();
    this.socket.write(line + TERMINATOR);
  }

  _locked(fn) {
    const run = this._chain.then(fn, fn);
    this._chain = run.catch(() => {});
    return run;
  }

  /** Send one line and wait for a reply. onReply(text) -> undefined (keep waiting) | {value} | throws. */
  async _exchange(line, onReply, timeoutMs = this.commandTimeoutMs) {
    if (!this.connected) throw new Error('Not connected to panel');
    await sleep(this.settleMs);
    return new Promise((resolve, reject) => {
      const done = (fn, v) => { clearTimeout(timer); this.pending = null; fn(v); };
      const timer = setTimeout(() => done(reject, new Error(`Timeout waiting for reply to "${redact(line)}"`)), timeoutMs);
      this.pending = {
        fail: (e) => done(reject, e),
        onReply: (text) => {
          try { const r = onReply(text); if (r !== undefined) done(resolve, r.value); } catch (e) { done(reject, e); }
        }
      };
      try { this._write(line); } catch (e) { done(reject, e); }
    });
  }

  _command(line, matcher, timeoutMs) {
    return this._exchange(line, (t) => {
      if (MATCH.isError(t)) throw new Error(`Panel replied: ${t}`);
      return matcher(t) ? { value: t } : undefined;
    }, timeoutMs);
  }

  _need(cond, msg) { if (!cond) throw new Error(msg); }
  _creds() { this._need(this.cred, 'userPin not configured correctly (expected "1 1234")'); return this.cred; }
  _mode4(what) { this._need(this.mode4, `${what} needs MODE 4 (firmware 10.3.50+), which is not active`); }

  // ------------------------------------------------------------------ public API
  status() { return this._locked(async () => { if (!this.connected) throw new Error('Not connected'); this._write(CMD.status()); await sleep(this.settleMs); }); }

  armAwayAll() { return this._locked(() => this._command(CMD.armAwayAll(), MATCH.armAway)); }
  armStayAll() { return this._locked(() => this._command(CMD.armStayAll(), MATCH.armStay)); }
  disarmAll() {
    const { user, pin } = this._creds();
    return this._locked(() => this._command(CMD.disarmAll(user, pin), MATCH.disarm));
  }

  armAwayArea(area) { this._mode4('ARMAREA'); return this._locked(() => this._command(CMD.armAwayArea(area), MATCH.armAway)); }
  armStayArea(area) { this._mode4('STAYAREA'); return this._locked(() => this._command(CMD.armStayArea(area), MATCH.stayArea)); }

  /**
   * Per-area disarm: MODE 2 -> DISARM <area> <pin> -> back to MODE 4 (mutex held throughout).
   * MODE 4 is restored even if the MODE 2 reply was lost (the panel may have switched anyway). If it cannot be
   * restored, MODE 4 is marked inactive and the connection is reset so the handshake renegotiates it.
   */
  disarmArea(area) {
    const { pin } = this._creds();
    return this._locked(async () => {
      try {
        await this._command(CMD.mode(2), (t) => /OK|MODE 2/.test(t));
        return await this._command(CMD.disarmArea(area, pin), MATCH.disarm);
      } finally {
        await this._restoreMode4();
      }
    });
  }

  async _restoreMode4() {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try { await this._command(CMD.mode(4), (t) => /OK|MODE 4/.test(t)); return; }
      catch (e) { this.log.error(`Could not restore MODE 4 (attempt ${attempt}): ${e.message}`); }
    }
    // The panel may still be in MODE 2: area arming and keypad alarms would be sent in the wrong mode.
    this.mode4 = false;
    if (this.connected && this.socket) {
      this.log.warn('Panel may be left in MODE 2; reconnecting to renegotiate MODE 4');
      this.closeReason = 'reset to restore MODE 4';
      this.socket.destroy();
    }
  }

  setBypass(zone, on) { return this._locked(() => this._command(on ? CMD.bypass(zone) : CMD.unbypass(zone), on ? MATCH.bypass : MATCH.unbypass)); }
  setOutput(n, on) { return this._locked(() => this._command(on ? CMD.outputOn(n) : CMD.outputOff(n), on ? MATCH.outputOn : MATCH.outputOff, 5000)); }

  keypadAlarm(kind) {
    this._mode4('Keypad alarms');
    const cmd = CMD.keypadAlarm(kind);
    this._need(cmd, `Unknown keypad alarm "${kind}"`);
    return this._locked(() => this._command(cmd, MATCH.anyOk));
  }

  /** Zones assigned to an area (OK ack, then "P4075E<n>=1,2,3"). */
  queryZones(area) {
    const prefix = `P4075E${area}=`;
    return this._locked(() => this._exchange(CMD.queryZones(area), (t) => {
      if (MATCH.isError(t)) throw new Error(`Panel replied: ${t}`);
      const list = parseList(prefix, t);
      return list ? { value: list } : undefined;
    }));
  }

  queryAreas() {
    return this._locked(() => this._exchange(CMD.queryAreas(), (t) => {
      if (MATCH.isError(t)) throw new Error(`Panel replied: ${t}`);
      const list = parseList('P4076E1=', t);
      return list ? { value: list } : undefined;
    }));
  }
}

module.exports = { ArrowheadClient };
