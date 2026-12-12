'use strict';
const { ArrowheadClient } = require('./client');
const { firmwareRevision } = require('./protocol');
const { PanelState } = require('./state');
const { MainPanelAccessory, AreaAccessory, ZoneAccessory, OutputAccessory, BypassAccessory,
        KeypadAlarmAccessory, SystemAccessory } = require('./accessories');

const PLUGIN_NAME = 'homebridge-arrowhead';
const PLATFORM_NAME = 'ArrowheadECi';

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

    if (!this.config.host) { log.error('Config "host" is required - plugin disabled.'); return; }
    api.on('didFinishLaunching', () => this._start());
    api.on('shutdown', () => { this.client && this.client.stop(); for (const t of this.timers.values()) clearTimeout(t); });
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
    const prefix = c.name || 'Alarm';
    this.phoneLineFault = c.phoneLineFault !== false;
    this.exposePhoneLineSensor = c.exposePhoneLineSensor !== false;
    this.stayMode = c.stayMode === undefined ? 'home' : String(c.stayMode).trim().toLowerCase();
    if (!['home', 'night'].includes(this.stayMode)) {
      this.log.warn(`stayMode "${c.stayMode}" is not "home" or "night"; using "home"`);
      this.stayMode = 'home';
    }
    // Logged so a Home app showing the other mode can be told apart from a config that didn't apply.
    this.log.info(`Security system modes: ${this.stayMode === 'night' ? 'Away, Night, Off' : 'Home, Away, Off'} (stayMode "${this.stayMode}")`);
    this.areas = [...new Set((c.areas && c.areas.length ? c.areas : [1]).map(Number))];
    const zones = (c.zones || []).map((z) => ({ number: +z.number, name: z.name || `Zone ${z.number}`, type: z.type || 'contact', area: z.area }));
    const zoneAreas = {};
    for (const z of zones) if (z.area) zoneAreas[z.number] = z.area;
    this.state = new PanelState({ areas: this.areas, zoneAreas });

    // Defaults: main panel always (ARMAWAY/ARMSTAY/DISARM work without P74E/P76E); per-area panels when >1 area.
    const mainPanel = c.exposeMainPanel !== false;
    const areaPanels = c.exposeAreaPanels !== undefined ? !!c.exposeAreaPanels : this.areas.length > 1;

    if (mainPanel) this._register('main', 'main', 'panel', `${prefix}`, MainPanelAccessory, undefined);
    if (areaPanels) for (const a of this.areas) this._register(`area:${a}`, 'area', a, `${prefix} Area ${a}`, AreaAccessory);
    for (const z of zones) this._addZone(z);
    for (const o of c.outputs || []) this._register(`output:${o}`, 'output', o, `${prefix} Output ${o}`, OutputAccessory);
    if (c.exposeSystemSensors !== false) this._register('system', 'system', 'status', `${prefix} Panel Status`, SystemAccessory, undefined);
    if (c.exposeKeypadAlarms) {
      for (const k of ['panic', 'fire', 'medical']) this._register(`keypad:${k}`, 'keypad', k, `${prefix} ${k[0].toUpperCase() + k.slice(1)} Alarm`, KeypadAlarmAccessory, k);
    }
    this._pruneStale = () => {
      const stale = [...this.cached.values()].filter((a) => !this.seen.has(a.UUID));
      if (stale.length) this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
    };

    this.client = new ArrowheadClient({
      host: c.host, port: c.port || 9000, userPin: c.userPin,
      commandTimeoutMs: c.commandTimeoutMs || 8000, settleMs: c.commandSettleMs === undefined ? 800 : c.commandSettleMs,
      keepAliveSeconds: c.pollIntervalSeconds || 30, log: this.log, debug: !!c.debugProtocol,
      quietReconnects: c.quietReconnects !== false, disconnectWarnSeconds: c.disconnectWarnSeconds || 30,
      areas: this.areas, adaptiveKeepAlive: c.adaptiveKeepAlive !== false
    });
    this.client.on('event', (ev) => this.state.apply(ev));
    this.state.on('change', (ch) => this._onChange(ch));
    this.client.on('connected', () => this.state.reset());
    this.client.on('ready', () => this._onReady());
    this.client.start();
    if (!c.autoDiscoverZones) this._pruneStale();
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
    const known = new Set((this.config.zones || []).map((z) => +z.number));
    try {
      for (const area of this.areas) {
        const zs = await this.client.queryZones(area);
        for (const n of zs) {
          this.state.addZoneArea(n, area);                  // add, don't replace: zones can be in several areas
          if (known.has(n)) continue;
          known.add(n);
          this._addZone({ number: n, name: `Zone ${String(n).padStart(3, '0')}`, type: 'contact', area });
        }
      }
      this.log.info(`Zone discovery found ${known.size} zones`);
      this.discovered = true;
      // Prune only after a complete discovery: after a failed or partial one, cached zones that were not
      // re-found may still exist, and removing them would lose their HomeKit rooms and automations.
      this._pruneStale();
    } catch (e) {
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
    const h = (k) => this.handlers.get(k);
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
