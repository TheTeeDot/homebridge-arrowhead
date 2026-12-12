'use strict';
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 theteedot
const { EventEmitter } = require('events');

/**
 * Single source of truth for panel state, fed by parsed events (see protocol.classify).
 * HomeKit accessories only read from here. Emits 'change' with {type, id}.
 *
 * Area states: disarmed | armed_away | armed_stay | arming_away | arming_stay
 * "Triggered" is derived: any zone alarm (ZA) active, scoped to an area when the zone->area map is known.
 * A zone can belong to several areas (common zones), so the map holds a set of areas per zone.
 */
class PanelState extends EventEmitter {
  constructor({ areas = [1], zoneAreas = {} } = {}) {
    super();
    this.areas = new Map();
    this.zones = new Map();
    this.outputs = new Map();
    this.zoneArea = new Map();   // zone -> Set of areas
    for (const [z, a] of Object.entries(zoneAreas)) for (const n of [].concat(a)) this.addZoneArea(Number(z), Number(n));
    this.system = { mainsOk: true, batteryOk: true, tamper: false, lineOk: true };
    for (const a of areas) this._area(a);
  }

  _area(n) {
    if (!this.areas.has(n)) this.areas.set(n, { state: 'disarmed', user: null, exitSeconds: null, ready: true });
    return this.areas.get(n);
  }

  addZoneArea(zone, area) {
    if (!this.zoneArea.has(zone)) this.zoneArea.set(zone, new Set());
    this.zoneArea.get(zone).add(area);
  }

  _zone(n) {
    if (!this.zones.has(n)) {
      this.zones.set(n, { open: false, alarm: false, trouble: false, bypassed: false, supervisionFail: false, batteryLow: false });
    }
    return this.zones.get(n);
  }

  /**
   * Called on every (re)connect, before STATUS. Some firmware (10.3.61) omits "disarmed" and "closed zone"
   * lines from STATUS, so anything not re-asserted by the dump must fall back to the quiet default instead of
   * keeping a stale armed/open reading. Silent: accessories refresh once the resync completes.
   */
  reset() {
    for (const a of this.areas.values()) Object.assign(a, { state: 'disarmed', user: null, exitSeconds: null, ready: true });
    for (const z of this.zones.values()) { z.open = false; z.alarm = false; }
  }

  apply(ev) {
    if (!ev) return;
    switch (ev.type) {
      case 'area': {
        const a = this._area(ev.area);
        a.state = ev.state; a.user = ev.user; a.exitSeconds = null;
        this.emit('change', { type: 'area', id: ev.area });
        break;
      }
      case 'exit_delay': {
        const a = this._area(ev.area);
        a.state = ev.mode === 'away' ? 'arming_away' : 'arming_stay';
        if (ev.seconds !== null) a.exitSeconds = ev.seconds;
        this.emit('change', { type: 'area', id: ev.area });
        break;
      }
      case 'ready': {
        this._area(ev.area).ready = ev.ready;
        this.emit('change', { type: 'area', id: ev.area });
        break;
      }
      case 'zone': {
        const z = this._zone(ev.zone);
        for (const k of Object.keys(z)) if (ev[k] !== undefined) z[k] = ev[k];
        this.emit('change', { type: 'zone', id: ev.zone, alarmChanged: ev.alarm !== undefined });
        break;
      }
      case 'output': {
        this.outputs.set(ev.output, ev.on);
        this.emit('change', { type: 'output', id: ev.output });
        break;
      }
      case 'system': {
        this.system[ev.key] = ev.value;
        this.emit('change', { type: 'system', id: ev.key });
        break;
      }
      default: break;
    }
  }

  /** A panel-wide trouble condition: mains failure, panel battery failure or (optionally) phone line failure. */
  systemFault({ includeLine = true } = {}) {
    const s = this.system;
    return !s.mainsOk || !s.batteryOk || (includeLine && !s.lineOk);
  }

  /** Zones in alarm that count for an area (unmapped zones count for every area). */
  alarmZonesFor(area) {
    const out = [];
    for (const [n, z] of this.zones) {
      if (!z.alarm) continue;
      const za = this.zoneArea.get(n);
      if (!za || area === undefined || za.has(area)) out.push(n);
    }
    return out;
  }

  /** Effective status for one area (adds 'triggered'). */
  areaStatus(area) {
    if (this.alarmZonesFor(area).length) return 'triggered';
    return this._area(area).state;
  }

  /** Effective status across all given areas (the "main panel" view). */
  mainStatus(areaList) {
    const list = areaList && areaList.length ? areaList : [...this.areas.keys()];
    if (this.alarmZonesFor(undefined).length) return 'triggered';
    const states = list.map((a) => this._area(a).state);
    const arming = states.find((s) => s.startsWith('arming'));
    if (arming) return arming;
    if (states.some((s) => s === 'armed_stay')) return 'armed_stay';
    if (states.some((s) => s === 'armed_away')) return 'armed_away';
    return 'disarmed';
  }
}

module.exports = { PanelState };
