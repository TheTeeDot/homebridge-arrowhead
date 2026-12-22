'use strict';
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 theteedot
const { ArrowheadClient } = require('./client');
const { firmwareRevision, isZone, homeKitName, MAX_OUTPUT } = require('./protocol');
const { PanelState } = require('./state');
const { MainPanelAccessory, AreaAccessory, ZoneAccessory, OutputAccessory, BypassAccessory,
        KeypadAlarmAccessory, SystemAccessory } = require('./accessories');

const PLUGIN_NAME = 'homebridge-arrowhead';
const PLATFORM_NAME = 'ArrowheadECi';
const ZONE_TYPES = ['contact', 'motion', 'smoke', 'leak'];

class ArrowheadPlatform {
  constructor(log, config, api) {
    this.log = log; this.config = config || {}; this.api = api;
    this.cached = new Map();    // uuid -> restored PlatformAccessory
    this.handlers = new Map();  // "main" | "area:1" | "zone:5" | "bypass:5" | "output:2" | "system" | "keypad:panic"
    this.accessories = new Map(); // same keys -> PlatformAccessory
    this.firmwareRevision = null;
    this.seen = new Set();
    this.timers = new Map();
    this.discovered = false;    // set only once zone discovery has succeeded for every area
    this.discovering = false;

    if (!this.config.host || !String(this.config.host).trim()) { log.error('Config "host" is required - plugin disabled.'); return; }
    const port = this.config.port === undefined || this.config.port === '' ? 9000 : Number(this.config.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      log.error(`Config "port" must be a whole number from 1 to 65535 (got ${JSON.stringify(this.config.port)}) - plugin disabled.`);
      return;
    }
    this.port = port;
    // A startup error must not take Homebridge down with it: log it and leave the plugin disabled.
    api.on('didFinishLaunching', () => {
      try { this._start(); } catch (e) {
        this.log.error(`Startup failed: ${e.message} - plugin disabled. Check the plugin settings.`);
        if (this.client) this.client.stop();
      }
    });
    api.on('shutdown', () => { this.shuttingDown = true; this.client && this.client.stop(); for (const t of this.timers.values()) clearTimeout(t); });
  }

  configureAccessory(accessory) {
    accessory.platformApi = this.api;
    // Homebridge resets a cached accessory's FirmwareRevision to "0" just before this call, and HomeKit doesn't
    // pick up a later value change (values aren't part of the accessory configuration). Restore the last known
    // panel firmware now, so the accessory is published with it rather than with "0".
    const rev = accessory.context && accessory.context.firmwareRevision;
    if (rev) {
      const { Service, Characteristic } = this.api.hap;
      const info = accessory.getService(Service.AccessoryInformation);
      if (info) info.setCharacteristic(Characteristic.FirmwareRevision, rev);
    }
    this.cached.set(accessory.UUID, accessory);
  }

  isOnline() { return !!(this.client && this.client.connected && this.client.synced); }

  /** Debounced STATUS refresh, keyed so different reasons don't cancel each other. */
  resync(key, ms) {
    clearTimeout(this.timers.get(key));
    this.timers.set(key, setTimeout(() => this.client.status().catch(() => {}), ms));
  }

  _register(key, kind, id, name, Handler, extra) {
    const uuid = this.api.hap.uuid.generate(`${this.config.host}:${kind}:${id}`);
    // A repeated number in the config would register a second accessory with the same UUID, which HAP rejects
    // by throwing (taking Homebridge down). Keep the first one.
    if (this.seen.has(uuid)) {
      this.log.warn(`Duplicate ${kind} ${id} in config ignored`);
      return this.handlers.get(key);
    }
    let acc = this.cached.get(uuid);
    const isNew = !acc;
    if (isNew) { acc = new this.api.platformAccessory(name, uuid); acc.platformApi = this.api; }
    acc.displayName = name;
    this.accessories.set(key, acc);
    this.handlers.set(key, new Handler(this, acc, extra !== undefined ? extra : id));
    if (this.firmwareRevision) this._setFirmwareRevision(acc);   // e.g. zones discovered after the handshake
    if (isNew) this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [acc]);
    this.seen.add(uuid);
    return this.handlers.get(key);
  }

  _start() {
    const c = this.config;
    const prefix = this._name(c.name, 'Alarm', 'name');
    this.phoneLineFault = c.phoneLineFault !== false;
    this.exposePhoneLineSensor = c.exposePhoneLineSensor !== false;
    this.stayMode = c.stayMode === undefined ? 'home' : String(c.stayMode).trim().toLowerCase();
    if (!['home', 'night'].includes(this.stayMode)) {
      this.log.warn(`stayMode "${c.stayMode}" is not "home" or "night"; using "home"`);
      this.stayMode = 'home';
    }
    // Logged so a Home app showing the other mode can be told apart from a config that didn't apply.
    this.log.info(`Security system modes: ${this.stayMode === 'night' ? 'Away, Night, Off' : 'Home, Away, Off'} (stayMode "${this.stayMode}")`);
    const areas = this._list('areas').map(Number).filter((a) => Number.isInteger(a) && a > 0);
    this.areas = [...new Set(areas.length ? areas : [1])];
    const zones = this._list('zones').filter((z) => z && isZone(+z.number)).map((z) => ({
      number: +z.number, name: this._name(z.name, `Zone ${z.number}`, `zone ${z.number} name`), type: this._zoneType(z), area: z.area
    }));
    const zoneAreas = {};
    for (const z of zones) if (z.area) zoneAreas[z.number] = z.area;
    this.state = new PanelState({ areas: this.areas, zoneAreas });

    // Defaults: main panel always (ARMAWAY/ARMSTAY/DISARM work without P74E/P76E); per-area panels when >1 area.
    const mainPanel = c.exposeMainPanel !== false;
    const areaPanels = c.exposeAreaPanels !== undefined ? !!c.exposeAreaPanels : this.areas.length > 1;

    if (mainPanel) this._register('main', 'main', 'panel', `${prefix}`, MainPanelAccessory, undefined);
    if (areaPanels) for (const a of this.areas) this._register(`area:${a}`, 'area', a, `${prefix} Area ${a}`, AreaAccessory);
    for (const z of zones) this._addZone(z);
    for (const o of this._outputs()) this._register(`output:${o}`, 'output', o, `${prefix} Output ${o}`, OutputAccessory);
    if (c.exposeSystemSensors !== false) this._register('system', 'system', 'status', `${prefix} Panel Status`, SystemAccessory, undefined);
    if (c.exposeKeypadAlarms) {
      for (const k of ['panic', 'fire', 'medical']) this._register(`keypad:${k}`, 'keypad', k, `${prefix} ${k[0].toUpperCase() + k.slice(1)} Alarm`, KeypadAlarmAccessory, k);
    }
    this._pruneStale = () => {
      const stale = [...this.cached.values()].filter((a) => !this.seen.has(a.UUID));
      if (stale.length) this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
    };

    this.client = new ArrowheadClient({
      host: String(c.host).trim(), port: this.port, userPin: c.userPin,
      commandTimeoutMs: this._num('commandTimeoutMs', 8000, 500, 60000),
      settleMs: this._num('commandSettleMs', 800, 0, 5000),
      keepAliveSeconds: this._num('pollIntervalSeconds', 30, 2, 3600), log: this.log, debug: !!c.debugProtocol,
      quietReconnects: c.quietReconnects !== false, disconnectWarnSeconds: this._num('disconnectWarnSeconds', 30, 5, 86400),
      areas: this.areas, adaptiveKeepAlive: c.adaptiveKeepAlive !== false
    });
    // Errors in these handlers are logged, never thrown back into the socket or event loop.
    const guard = (what, f) => (...args) => {
      try { const r = f(...args); if (r && r.catch) r.catch((e) => this.log.error(`${what}: ${e.message}`)); }
      catch (e) { this.log.error(`${what}: ${e.message}`); }
    };
    this.client.on('event', guard('Panel event', (ev) => this.state.apply(ev)));
    this.state.on('change', guard('State update', (ch) => this._onChange(ch)));
    this.client.on('connected', guard('Connect', () => this.state.reset()));
    this.client.on('ready', guard('Panel sync', () => this._onReady()));
    this.client.start();
    if (!c.autoDiscoverZones) this._pruneStale();
  }

  /** A name HomeKit accepts (see protocol.homeKitName), with a warning when the configured one had to be changed. */
  _name(name, fallback, what) {
    const clean = homeKitName(name, fallback);
    if (name !== undefined && name !== null && name !== '' && clean !== name) {
      this.log.warn(`Config ${what} ${JSON.stringify(name)} shown in HomeKit as "${clean}": HomeKit names must start and end with a letter or number and use only letters, numbers, spaces and common punctuation`);
    }
    return clean;
  }

  _zoneType(z) {
    if (z.type === undefined || z.type === null || z.type === '') return 'contact';
    if (ZONE_TYPES.includes(z.type)) return z.type;
    this.log.warn(`Zone ${z.number} type ${JSON.stringify(z.type)} is not one of ${ZONE_TYPES.join(', ')}; using contact`);
    return 'contact';
  }

  /** A numeric setting, or its default with a warning when it is not a number from min to max (e.g. hand-edited config.json). */
  _num(key, def, min, max) {
    const v = this.config[key];
    if (v === undefined || v === null || v === '') return def;
    const n = Number(v);
    if (Number.isFinite(n) && n >= min && n <= max) return n;
    this.log.warn(`Config "${key}" should be a number from ${min} to ${max}; using ${def} instead of ${JSON.stringify(v)}`);
    return def;
  }

  /** A config list, or [] with a warning if the setting is not a list (e.g. hand-edited config.json). */
  _list(key) {
    const v = this.config[key];
    if (v === undefined || v === null || v === '') return [];
    if (Array.isArray(v)) return v;
    this.log.warn(`Config "${key}" should be a list (e.g. [1, 2]); ignoring ${JSON.stringify(v)}`);
    return [];
  }

  /** Output numbers 1-32. Anything else is skipped: it would be sent to the panel as part of an OUTPUTON command. */
  _outputs() {
    const out = [];
    for (const o of this._list('outputs')) {
      const n = typeof o === 'string' && /^\s*\d+\s*$/.test(o) ? Number(o) : o;
      if (Number.isInteger(n) && n >= 1 && n <= MAX_OUTPUT) out.push(n);
      else this.log.warn(`Output ${JSON.stringify(o)} ignored: outputs must be whole numbers from 1 to ${MAX_OUTPUT}`);
    }
    return out;
  }

  _addZone(z) {
    this._register(`zone:${z.number}`, 'zone', z.number, z.name, ZoneAccessory, z);
    if (this.config.exposeBypassSwitches) this._register(`bypass:${z.number}`, 'bypass', z.number, `${z.name} Bypass`, BypassAccessory, z);
  }

  async _onReady() {
    // Make HomeKit reflect whatever STATUS reported during the handshake.
    for (const h of this.handlers.values()) h.refresh();
    const rev = firmwareRevision(this.client.firmware);
    if (rev && rev !== this.firmwareRevision) {
      this.firmwareRevision = rev;
      for (const acc of this.accessories.values()) this._setFirmwareRevision(acc);
    }
    if (!this.config.autoDiscoverZones || this.discovered || this.discovering) return;
    this.discovering = true;
    const known = new Set(this._list('zones').filter(Boolean).map((z) => +z.number));
    try {
      for (const area of this.areas) {
        const zs = await this.client.queryZones(area);
        for (const n of zs) {
          if (!isZone(n)) continue;                         // not a zone number an ECi panel can have
          this.state.addZoneArea(n, area);                  // add, don't replace: zones can be in several areas
          if (known.has(n)) continue;
          known.add(n);
          if (this.handlers.has(`zone:${n}`)) continue;     // added by an earlier, partial discovery
          this._addZone({ number: n, name: `Zone ${String(n).padStart(3, '0')}`, type: 'contact', area });
        }
      }
      this.log.info(`Zone discovery found ${known.size} zones`);
      this.discovered = true;
      // Prune only after a complete discovery: after a failed or partial one, cached zones that were not
      // re-found may still exist, and removing them would lose their HomeKit rooms and automations.
      this._pruneStale();
    } catch (e) {
      if (this.shuttingDown) return;                      // the client was stopped by Homebridge's shutdown
      this.log.warn(`Zone discovery failed: ${e.message}. Keeping previously discovered zones; will retry on the next reconnect.`);
    } finally {
      this.discovering = false;
    }
  }

  /** Panel firmware as the accessory's Firmware (shown in Home under the accessory's details). */
  _setFirmwareRevision(acc) {
    const { Service, Characteristic } = this.api.hap;
    acc.getService(Service.AccessoryInformation).setCharacteristic(Characteristic.FirmwareRevision, this.firmwareRevision);
    acc.context.firmwareRevision = this.firmwareRevision; // kept in the accessory cache for the next start
  }

  _onChange(ch) {
    // While the panel is (re)connecting, state is rebuilt from its STATUS reply line by line, starting from "all
    // disarmed" (state.reset). Hold HomeKit updates until the reply is complete: pushing a partial state would
    // show the alarm as Off for a moment (and Home would alert "disarmed") until the armed line arrives.
    // _onReady refreshes every accessory once the reply is in.
    const live = this.client && this.client.synced;
    const h = (k) => (live ? this.handlers.get(k) : undefined);
    const refreshSecurity = () => {
      if (h('main')) h('main').refresh();
      for (const a of this.areas) if (h(`area:${a}`)) h(`area:${a}`).refresh();
    };
    switch (ch.type) {
      case 'area': {
        refreshSecurity();
        const a = this.state.areas.get(ch.id);
        // Safety net: if the "armed" event never arrives after an exit delay, re-query the panel.
        if (a && a.state.startsWith('arming')) this.resync(`exit:${ch.id}`, ((a.exitSeconds || 60) + 10) * 1000);
        break;
      }
      case 'zone':
        if (h(`zone:${ch.id}`)) h(`zone:${ch.id}`).refresh();
        if (h(`bypass:${ch.id}`)) h(`bypass:${ch.id}`).refresh();
        if (ch.alarmChanged) refreshSecurity();
        break;
      case 'output': if (h(`output:${ch.id}`)) h(`output:${ch.id}`).refresh(); break;
      case 'system': if (h('system')) h('system').refresh(); refreshSecurity(); break;
      default: break;
    }
  }
}

module.exports = { ArrowheadPlatform, PLUGIN_NAME, PLATFORM_NAME };
