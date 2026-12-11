'use strict';
// Minimal fake of Homebridge/HAP: catches wiring bugs and state mapping, not real HAP semantics.

class Char { onGet(f) { this.get = f; return this; } onSet(f) { this.set = f; return this; } }
class Svc {
  constructor(n, name, sub) { this.type = n; this.displayName = name; this.subtype = sub; this.chars = new Map(); this.vals = new Map(); }
  getCharacteristic(k) { if (!this.chars.has(k)) this.chars.set(k, new Char()); return this.chars.get(k); }
  setCharacteristic(k, v) { this.vals.set(k, v); return this; }
  updateCharacteristic(k, v) { this.vals.set(k, v); return this; }
}
const mk = (n) => class extends Svc { constructor(name, sub) { super(n, name, sub); } };
const Service = Object.fromEntries(['AccessoryInformation', 'SecuritySystem', 'ContactSensor', 'MotionSensor', 'SmokeSensor',
  'LeakSensor', 'Switch', 'Battery'].map((n) => [n, mk(n)]));
const names = ['Name', 'Manufacturer', 'Model', 'SerialNumber', 'SecuritySystemCurrentState', 'SecuritySystemTargetState',
  'ContactSensorState', 'MotionDetected', 'SmokeDetected', 'LeakDetected', 'StatusFault', 'StatusLowBattery',
  'StatusTampered', 'BatteryLevel', 'ChargingState', 'On'];
const Characteristic = Object.fromEntries(names.map((n) => [n, { charName: n }])); // objects (not Symbols) so enum props stick
Object.assign(Characteristic.SecuritySystemCurrentState, { STAY_ARM: 0, AWAY_ARM: 1, NIGHT_ARM: 2, DISARMED: 3, ALARM_TRIGGERED: 4 });
Object.assign(Characteristic.SecuritySystemTargetState, { STAY_ARM: 0, AWAY_ARM: 1, NIGHT_ARM: 2, DISARM: 3 });

class PlatformAccessory {
  constructor(n, u) { this.displayName = n; this.UUID = u; this.services = [new Service.AccessoryInformation()]; }
  getService(T) { return this.services.find((s) => s instanceof T); }
  getServiceById(T, sub) { return this.services.find((s) => s instanceof T && s.subtype === sub); }
  addService(T, name, sub) { const s = new T(name, sub); this.services.push(s); return s; }
  removeService(s) { this.services = this.services.filter((x) => x !== s); }
}
class HapStatusError extends Error {}

/** A fresh fake API. registered/unregistered record calls; registering a UUID twice throws, as HAP-NodeJS does. */
function makeApi() {
  const handlers = {}; const registered = []; const unregistered = [];
  const live = new Set();
  const api = {
    hap: { Service, Characteristic, uuid: { generate: (s) => 'uuid:' + s }, HapStatusError, HAPStatus: { SERVICE_COMMUNICATION_FAILURE: -70402 } },
    platformAccessory: PlatformAccessory,
    registerPlatformAccessories(_, __, accs) {
      for (const a of accs) {
        if (live.has(a.UUID)) throw new Error(`Cannot add a bridged Accessory with the same UUID as another bridged Accessory: ${a.UUID}`);
        live.add(a.UUID); registered.push(a);
      }
    },
    unregisterPlatformAccessories(_, __, accs) { for (const a of accs) { live.delete(a.UUID); unregistered.push(a); } },
    on(e, f) { handlers[e] = f; }
  };
  /** Simulate an accessory restored from Homebridge's cache (call before didFinishLaunching). */
  const cachedAccessory = (name, key) => { const a = new PlatformAccessory(name, 'uuid:' + key); live.add(a.UUID); return a; };
  return { api, handlers, registered, unregistered, cachedAccessory };
}

const silentLog = () => Object.assign(() => {}, { info() {}, warn() {}, error() {}, debug() {} });

module.exports = { makeApi, silentLog, Characteristic, HapStatusError };
