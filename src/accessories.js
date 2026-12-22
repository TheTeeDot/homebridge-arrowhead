'use strict';
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 theteedot

function ensureService(accessory, ServiceType, name, subtype) {
  const svc = (subtype ? accessory.getServiceById(ServiceType, subtype) : accessory.getService(ServiceType))
    || accessory.addService(ServiceType, name, subtype);
  svc.setCharacteristic(accessory.platformApi.hap.Characteristic.Name, name);
  return svc;
}

function setInfo(accessory, api, model, serial) {
  const { Service, Characteristic } = api.hap;
  accessory.getService(Service.AccessoryInformation)
    .setCharacteristic(Characteristic.Manufacturer, 'Arrowhead Alarm Products')
    .setCharacteristic(Characteristic.Model, model)
    .setCharacteristic(Characteristic.SerialNumber, serial);
}

/** Base: common HAP error helpers. A disconnected panel shows as "No Response" rather than stale data. */
class Base {
  constructor(platform) {
    this.platform = platform;
    const { Characteristic, HapStatusError, HAPStatus } = platform.api.hap;
    this.C = Characteristic;
    this.fail = () => new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }
  online() { if (!this.platform.isOnline()) throw this.fail(); }
  get(fn) { return () => { this.online(); return fn(); }; }
}

// ---------------------------------------------------------------- Security system (main panel / area)
class SecurityAccessory extends Base {
  constructor(platform, accessory, serial, area) {
    super(platform);
    this.area = area;
    const { Service, Characteristic: C } = platform.api.hap;
    setInfo(accessory, platform.api, 'ECi Security System', serial);
    const CS = C.SecuritySystemCurrentState, T = C.SecuritySystemTargetState;
    // The panel has one "stay" mode; show it as Home or Night (config "stayMode") and hide the other option.
    const night = platform.stayMode === 'night';
    this.stayCurrent = night ? CS.NIGHT_ARM : CS.STAY_ARM;
    this.stayTarget = night ? T.NIGHT_ARM : T.STAY_ARM;
    this.svc = ensureService(accessory, Service.SecuritySystem, accessory.displayName);
    // Start from the state saved in Homebridge's accessory cache, not from "disarmed": nothing is known about the
    // panel yet, and telling HomeKit "Off" here makes Home send a false "disarmed" alert after every restart while
    // the alarm is armed. The first refresh comes once the panel's STATUS reply is complete (platform._onReady).
    const cached = platform.cached.has(accessory.UUID);
    this.current = this._fromCache(CS, { [CS.STAY_ARM]: this.stayCurrent, [CS.NIGHT_ARM]: this.stayCurrent, [CS.AWAY_ARM]: CS.AWAY_ARM,
      [CS.ALARM_TRIGGERED]: CS.ALARM_TRIGGERED }, CS.DISARMED, cached);
    this.target = this._fromCache(T, { [T.STAY_ARM]: this.stayTarget, [T.NIGHT_ARM]: this.stayTarget, [T.AWAY_ARM]: T.AWAY_ARM },
      T.DISARM, cached);
    this.svc.getCharacteristic(CS)
      .setProps({ validValues: [this.stayCurrent, CS.AWAY_ARM, CS.DISARMED, CS.ALARM_TRIGGERED].sort((a, b) => a - b) })
      .onGet(this.get(() => this.current));
    this.svc.getCharacteristic(T)
      .setProps({ validValues: [this.stayTarget, T.AWAY_ARM, T.DISARM].sort((a, b) => a - b) })
      .onGet(this.get(() => this.target)).onSet((v) => this._set(v));
    this.svc.getCharacteristic(C.StatusTampered).onGet(this.get(() => (platform.state.system.tamper ? 1 : 0)));
    this.svc.getCharacteristic(C.StatusFault).onGet(this.get(() => this._fault()));
  }

  /** A cached accessory's saved state value, mapped through `map` (a cached Home or Night becomes the configured stay mode). */
  _fromCache(Char, map, fallback, cached) {
    const v = cached ? this.svc.getCharacteristic(Char).value : undefined;
    return Object.hasOwn(map, v) ? map[v] : fallback;
  }

  async _set(value) {
    const T = this.C.SecuritySystemTargetState;
    this.online();
    this.target = value;
    try {
      if (value === T.DISARM) await this.disarm();
      else if (value === T.AWAY_ARM) await this.armAway();
      else await this.armStay(); // the configured stay mode (Home or Night)
      this.platform.resync('after-command', 3000);
    } catch (e) {
      this.platform.log.error(`${this.svc.displayName}: ${e.message}`);
      this.refresh();
      throw this.fail();
    }
  }

  refresh() {
    const C = this.C, CS = C.SecuritySystemCurrentState, T = C.SecuritySystemTargetState;
    const s = this.status();
    if (s === 'triggered') this.current = CS.ALARM_TRIGGERED;
    else if (s === 'arming_away') this.target = T.AWAY_ARM;      // current unchanged -> Home shows "Arming..."
    else if (s === 'arming_stay') this.target = this.stayTarget;
    else if (s === 'armed_away') { this.current = CS.AWAY_ARM; this.target = T.AWAY_ARM; }
    else if (s === 'armed_stay') { this.current = this.stayCurrent; this.target = this.stayTarget; }
    else { this.current = CS.DISARMED; this.target = T.DISARM; }
    this.svc.updateCharacteristic(C.SecuritySystemCurrentState, this.current);
    this.svc.updateCharacteristic(C.SecuritySystemTargetState, this.target);
    this.svc.updateCharacteristic(C.StatusTampered, this.platform.state.system.tamper ? 1 : 0);
    this.svc.updateCharacteristic(C.StatusFault, this._fault());
  }

  /** GENERAL_FAULT (1) while the panel reports mains, battery or (unless phoneLineFault is off) phone line trouble. */
  _fault() { return this.platform.state.systemFault({ includeLine: this.platform.phoneLineFault }) ? 1 : 0; }
}

class MainPanelAccessory extends SecurityAccessory {
  constructor(platform, accessory) { super(platform, accessory, 'main', undefined); }
  status() { return this.platform.state.mainStatus(this.platform.areas); }
  armAway() { return this.platform.client.armAwayAll(); }
  armStay() { return this.platform.client.armStayAll(); }
  disarm() { return this.platform.client.disarmAll(); }
}

class AreaAccessory extends SecurityAccessory {
  constructor(platform, accessory, area) { super(platform, accessory, `area-${area}`, area); }
  status() { return this.platform.state.areaStatus(this.area); }
  armAway() { return this.platform.client.armAwayArea(this.area); }
  armStay() { return this.platform.client.armStayArea(this.area); }
  disarm() { return this.platform.client.disarmArea(this.area); }
}
// ---------------------------------------------------------------- Zone sensor
class ZoneAccessory extends Base {
  constructor(platform, accessory, zone) {
    super(platform);
    const { Service, Characteristic: C } = platform.api.hap;
    this.zone = zone;
    setInfo(accessory, platform.api, `ECi Zone (${zone.type})`, `zone-${zone.number}`);
    const types = { contact: Service.ContactSensor, motion: Service.MotionSensor, smoke: Service.SmokeSensor, leak: Service.LeakSensor };
    const T = types[zone.type] || Service.ContactSensor;
    // A cached accessory keeps the sensor service of its previous type: drop it when the configured type changes.
    for (const Other of Object.values(types)) {
      if (Other === T) continue;
      const old = accessory.getService(Other);
      if (old) accessory.removeService(old);
    }
    this.svc = ensureService(accessory, T, accessory.displayName);
    this.svc.getCharacteristic(this._char()).onGet(this.get(() => this._value()));
    this.svc.getCharacteristic(C.StatusFault).onGet(this.get(() => this._fault()));
    this.svc.getCharacteristic(C.StatusLowBattery).onGet(this.get(() => this._lowBat()));
    this.svc.getCharacteristic(C.StatusActive).onGet(this.get(() => this._active()));
  }
  get z() { return this.platform.state._zone(this.zone.number); }
  _char() {
    const C = this.C;
    return { contact: C.ContactSensorState, motion: C.MotionDetected, smoke: C.SmokeDetected, leak: C.LeakDetected }[this.zone.type] || C.ContactSensorState;
  }
  _value() {
    const z = this.z;
    switch (this.zone.type) {
      case 'motion': return !!(z.open || z.alarm);
      case 'smoke': case 'leak': return z.open || z.alarm ? 1 : 0;
      default: return z.open ? 1 : 0; // CONTACT_NOT_DETECTED (1) = open
    }
  }
  _fault() { const z = this.z; return z.trouble || z.supervisionFail ? 1 : 0; }
  _lowBat() { return this.z.batteryLow ? 1 : 0; }
  _active() { return !this.z.bypassed; }        // a bypassed zone shows as inactive in Home
  refresh() {
    this.svc.updateCharacteristic(this._char(), this._value());
    this.svc.updateCharacteristic(this.C.StatusFault, this._fault());
    this.svc.updateCharacteristic(this.C.StatusLowBattery, this._lowBat());
    this.svc.updateCharacteristic(this.C.StatusActive, this._active());
  }
}

// ---------------------------------------------------------------- Output / bypass switches
class OutputAccessory extends Base {
  constructor(platform, accessory, output) {
    super(platform);
    const { Service, Characteristic: C } = platform.api.hap;
    this.output = output;
    setInfo(accessory, platform.api, 'ECi Output', `output-${output}`);
    this.svc = ensureService(accessory, Service.Switch, accessory.displayName);
    this.svc.getCharacteristic(C.On).onGet(this.get(() => this._on())).onSet(async (v) => {
      this.online();
      try { await platform.client.setOutput(output, !!v); }
      catch (e) { platform.log.error(`Output ${output}: ${e.message}`); throw this.fail(); }
    });
  }
  _on() { return !!this.platform.state.outputs.get(this.output); }
  refresh() { this.svc.updateCharacteristic(this.C.On, this._on()); }
}

class BypassAccessory extends Base {
  constructor(platform, accessory, zone) {
    super(platform);
    const { Service, Characteristic: C } = platform.api.hap;
    this.zone = zone;
    setInfo(accessory, platform.api, 'ECi Zone Bypass', `bypass-${zone.number}`);
    this.svc = ensureService(accessory, Service.Switch, accessory.displayName);
    this.svc.getCharacteristic(C.On).onGet(this.get(() => this._on())).onSet(async (v) => {
      this.online();
      try { await platform.client.setBypass(zone.number, !!v); }
      catch (e) { platform.log.error(`Bypass zone ${zone.number}: ${e.message}`); throw this.fail(); }
    });
  }
  _on() { return !!this.platform.state._zone(this.zone.number).bypassed; }
  refresh() { this.svc.updateCharacteristic(this.C.On, this._on()); }
}

// ---------------------------------------------------------------- Keypad alarms (momentary)
class KeypadAlarmAccessory extends Base {
  constructor(platform, accessory, kind) {
    super(platform);
    const { Service, Characteristic: C } = platform.api.hap;
    setInfo(accessory, platform.api, 'ECi Keypad Alarm', `keypad-${kind}`);
    const svc = ensureService(accessory, Service.Switch, accessory.displayName);
    svc.getCharacteristic(C.On).onGet(() => false).onSet(async (v) => {
      if (!v) return;
      this.online();
      try { await platform.client.keypadAlarm(kind); }
      catch (e) { platform.log.error(`Keypad ${kind} alarm: ${e.message}`); throw this.fail(); }
      finally { setTimeout(() => svc.updateCharacteristic(C.On, false), 1000); }
    });
  }
  refresh() {}
}

// ---------------------------------------------------------------- System sensors
class SystemAccessory extends Base {
  constructor(platform, accessory) {
    super(platform);
    const { Service, Characteristic: C } = platform.api.hap;
    setInfo(accessory, platform.api, 'ECi System', 'system');
    const sys = () => platform.state.system;
    this.bat = ensureService(accessory, Service.Battery, 'Panel Battery');
    this.bat.getCharacteristic(C.StatusLowBattery).onGet(this.get(() => (sys().batteryOk ? 0 : 1)));
    this.bat.getCharacteristic(C.BatteryLevel).onGet(this.get(() => (sys().batteryOk ? 100 : 10)));
    this.bat.getCharacteristic(C.ChargingState).onGet(() => 2); // NOT_CHARGEABLE
    const contact = (sub, name, fn) => {
      const s = ensureService(accessory, Service.ContactSensor, name, sub);
      s.getCharacteristic(C.ContactSensorState).onGet(this.get(fn));
      return s;
    };
    this.mains = contact('mains', 'AC Power', () => (sys().mainsOk ? 0 : 1));
    if (platform.exposePhoneLineSensor) this.line = contact('line', 'Phone Line', () => (sys().lineOk ? 0 : 1));
    else {
      // Hidden: also remove it from an accessory cached while it was shown.
      const old = accessory.getServiceById(Service.ContactSensor, 'line');
      if (old) accessory.removeService(old);
      this.line = null;
    }
    this.tamper = contact('tamper', 'Panel Tamper', () => (sys().tamper ? 1 : 0));
    this.tamper.getCharacteristic(C.StatusTampered).onGet(this.get(() => (sys().tamper ? 1 : 0)));
  }
  refresh() {
    const C = this.C, s = this.platform.state.system;
    this.bat.updateCharacteristic(C.StatusLowBattery, s.batteryOk ? 0 : 1);
    this.bat.updateCharacteristic(C.BatteryLevel, s.batteryOk ? 100 : 10);
    this.mains.updateCharacteristic(C.ContactSensorState, s.mainsOk ? 0 : 1);
    if (this.line) this.line.updateCharacteristic(C.ContactSensorState, s.lineOk ? 0 : 1);
    this.tamper.updateCharacteristic(C.ContactSensorState, s.tamper ? 1 : 0);
    this.tamper.updateCharacteristic(C.StatusTampered, s.tamper ? 1 : 0);
  }
}

module.exports = { MainPanelAccessory, AreaAccessory, ZoneAccessory, OutputAccessory, BypassAccessory, KeypadAlarmAccessory, SystemAccessory };
