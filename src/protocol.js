'use strict';
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 theteedot
// Portions ported from arrowhead_alarm, Copyright (c) 2024 Thanos Kasolas - Smart Home Hellas (MIT).
// https://github.com/thanoskas/arrowhead_alarm - see LICENSE for the full notice.
/**
 * Arrowhead ECi wire protocol (Serial-over-IP, TCP :9000, newline-terminated ASCII).
 * Ported from thanoskas/arrowhead_alarm `arrowhead_client.py` and its "real capture" tests.
 *
 * Rule: a REPLY is any line that is not an unsolicited EVENT. Events can arrive at any time
 * (even between a command and its reply) and must never complete a pending command.
 */

const TERMINATOR = '\n';
// ECi panels have at most 248 zones and 32 outputs. A zone number outside 1-248 is ignored rather than tracked, so a
// spoofed or corrupt stream of zone events (plain TCP, no auth) can't grow the plugin's state without limit.
const MAX_ZONE = 248;
const MAX_OUTPUT = 32;
const MAX_EXIT_SECONDS = 3600;
const isZone = (n) => Number.isInteger(n) && n >= 1 && n <= MAX_ZONE;

// Zone event prefixes - longest first so ZBYR is not consumed by ZBY, ZTR by ZT, etc.
// [prefix, field, value]; field null = recognised but unused.
const ZONE_CODES = [
  ['ZBYR', 'bypassed', false], ['ZSFR', 'supervisionFail', false], ['ZBLR', 'batteryLow', false],
  ['ZEDS', null, null],
  ['ZTR', 'trouble', false],
  ['ZBY', 'bypassed', true], ['ZSF', 'supervisionFail', true], ['ZBL', 'batteryLow', true],
  ['ZT', 'trouble', true], ['ZO', 'open', true], ['ZC', 'open', false],
  ['ZA', 'alarm', true], ['ZR', 'alarm', false]
];

const SYSTEM_CODES = {
  MF: ['mainsOk', false], MR: ['mainsOk', true],
  BF: ['batteryOk', false], BR: ['batteryOk', true],
  TA: ['tamper', true], TR: ['tamper', false],
  LF: ['lineOk', false], LR: ['lineOk', true]
};

const AREA_STATE = {
  A: 'armed_away', S: 'armed_stay', D: 'disarmed'
};

/**
 * Classify one received line.
 * @returns null (blank) |
 *   {kind:'event', event:object|null, text}   event === null: recognised but not used
 *   {kind:'reply', text}
 */
function classify(line) {
  // Control characters (escape sequences, lone carriage returns) are dropped: lines end up in the Homebridge log,
  // and a device spoofing the panel must not be able to rewrite or colour log output.
  const t = String(line).replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (!t) return null;
  let m;

  for (const [code, field, value] of ZONE_CODES) {
    if (t.startsWith(code) && /^\d+$/.test(t.slice(code.length))) {
      const zone = parseInt(t.slice(code.length), 10);
      if (!field || !isZone(zone)) return { kind: 'event', event: null, text: t };
      return { kind: 'event', text: t, event: { type: 'zone', zone, [field]: value } };
    }
  }

  // MODE 4 timing events: EDA1-30 / EDS1-30 (exit delay with seconds), EA1 / ES1 (exit delay started)
  if ((m = t.match(/^ED([AS])(\d{1,2})(?:-(\d+))?$/))) {
    // Exit delays above MAX_EXIT_SECONDS are treated as unknown: the value sets a re-check timer, and a huge one would
    // overflow Node's timer and fire at once.
    const seconds = m[3] && +m[3] <= MAX_EXIT_SECONDS ? +m[3] : null;
    return { kind: 'event', text: t, event: { type: 'exit_delay', area: +m[2], mode: m[1] === 'A' ? 'away' : 'stay', seconds } };
  }
  if ((m = t.match(/^E([AS])(\d{1,2})$/))) {
    return { kind: 'event', text: t, event: { type: 'exit_delay', area: +m[2], mode: m[1] === 'A' ? 'away' : 'stay', seconds: null } };
  }
  // AR<n> / AA<n>: believed to be area alarm-restore / area alarm (community report, unverified). Classified as
  // events so they can never be mistaken for a command reply.
  if (/^(EDA|EDS|EA|ES|AR|AA)\d/.test(t)) return { kind: 'event', event: null, text: t };

  if ((m = t.match(/^O([OR])(\d{1,2})$/))) {
    return { kind: 'event', text: t, event: { type: 'output', output: +m[2], on: m[1] === 'O' } };
  }
  if ((m = t.match(/^(RO|NR)(\d{1,2})$/))) {
    return { kind: 'event', text: t, event: { type: 'ready', area: +m[2], ready: m[1] === 'RO' } };
  }
  if ((m = t.match(/^([ADS])(\d{1,2})(?:-U(\d+))?$/))) {
    return { kind: 'event', text: t, event: { type: 'area', area: +m[2], state: AREA_STATE[m[1]], user: m[3] ? +m[3] : null } };
  }
  if (/^[ADS]\d+(-.*)?$/.test(t)) return { kind: 'event', event: null, text: t };

  if (Object.hasOwn(SYSTEM_CODES, t)) {               // own keys only: "constructor" etc. are replies, not events
    const [key, value] = SYSTEM_CODES[t];
    return { kind: 'event', text: t, event: { type: 'system', key, value } };
  }

  return { kind: 'reply', text: t };
}

// ---- Command builders -------------------------------------------------------------
const pad3 = (n) => String(n).padStart(3, '0');

const CMD = {
  status: () => 'STATUS',
  version: () => 'VERSION',
  modeQuery: () => 'mode ?',
  mode: (n) => `MODE ${n}`,
  armAwayAll: () => 'ARMAWAY',
  armStayAll: () => 'ARMSTAY',
  armAwayArea: (a) => `ARMAREA ${a}`,
  armStayArea: (a) => `STAYAREA ${a}`,
  disarmAll: (user, pin) => `DISARM ${user} ${pin}`,      // MODE 4: user number
  disarmArea: (area, pin) => `DISARM ${area} ${pin}`,      // MODE 2: area number, PIN only
  bypass: (z) => `BYPASS ${pad3(z)}`,
  unbypass: (z) => `UNBYPASS ${pad3(z)}`,
  outputOn: (n, seconds) => (seconds > 0 ? `OUTPUTON ${n} ${seconds}` : `OUTPUTON ${n}`),
  outputOff: (n) => `OUTPUTOFF ${n}`,
  keypadAlarm: (kind) => ({ panic: 'KPANICALARM', fire: 'KFIREALARM', medical: 'KMEDICALARM' }[kind]),
  queryZones: (area) => `P4075E${area}?`,
  queryAreas: () => 'P4076E1?'
};

// ---- Reply matchers: true = success ack. Any other non-ERR line keeps waiting. ----------------
// "arm" must not match inside "disarm": a late "OK Disarm" must never complete an arm command.
const ARM = /(?<!dis)arm/i;
const MATCH = {
  armAway:   (t) => /\bOK\b/i.test(t) && ARM.test(t),
  armStay:   (t) => /\bOK\b/i.test(t) && (ARM.test(t) || /stay/i.test(t)),
  stayArea:  (t) => /\bOK\b/i.test(t) && /stay/i.test(t),
  disarm:    (t) => /\bOK\b/i.test(t) && /disarm/i.test(t),
  bypass:    (t) => /^OK BYPASS/i.test(t),     // "OK Bypass" or "OK Bypass 3" (fw dependent)
  unbypass:  (t) => /^OK UNBYPASS/i.test(t),
  outputOn:  (t) => /^OK OUTPUTON/i.test(t),
  outputOff: (t) => /^OK OUTPUTOFF/i.test(t),
  anyOk:     (t) => /\bOK\b/i.test(t),
  isError:   (t) => /^ERR\b/i.test(t)
};

/** "ECi FW Ver. 10.3.61 (YHFDPDAA)", "ECi F/W Ver. 10.3.51", 'Version "..."' or "Version 10.3.61" -> version text */
function parseFirmware(text) {
  for (const re of [/F\/?W\s+Ver(?:sion)?\.?\s*([^\s"]+)/i, /Version\s*"?([^"\r\n]+)"?/i]) {
    const m = String(text).match(re);
    if (m && m[1].trim()) return m[1].trim();
  }
  return null;
}

/** HomeKit FirmwareRevision must be numeric "x[.y[.z]]": "10.3.61" from any firmware text, or null. */
function firmwareRevision(fw) {
  const m = String(fw || '').match(/\d+(?:\.\d+){0,2}/);
  return m ? m[0] : null;
}

/**
 * A name HomeKit accepts: letters, numbers, spaces and common punctuation, starting and ending with a letter or number
 * (HAP-NodeJS warns otherwise, and the Home app may refuse the accessory). Unsupported characters become spaces.
 * Returns the cleaned name, or `fallback` when nothing usable is left.
 */
function homeKitName(name, fallback) {
  const cleaned = String(name === undefined || name === null ? '' : name)
    .replace(/[^\p{L}\p{N}\p{Zs}\u2019'&!._:;()/,-]/gu, ' ')
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
    .replace(/\s+/g, ' ')
    .slice(0, 64)
    .replace(/[^\p{L}\p{N}]+$/u, '')
    .replace(/\(([^()]*)$/u, '$1');                  // "Door (main)" lost its ")" above: drop the "(" too
  return cleaned || fallback;
}

/** MODE 4 needs firmware >= 10.3.50 */
function supportsMode4(fw) {
  const parts = String(fw || '').match(/\d+/g);
  if (!parts) return false;
  const v = parts.slice(0, 3).map(Number);
  const min = [10, 3, 50];
  for (let i = 0; i < 3; i++) { if ((v[i] || 0) !== min[i]) return (v[i] || 0) > min[i]; }
  return true;
}

/** "P4075E1=1,2,3" -> [1,2,3]; "=0" -> [] ; not a data line -> null */
function parseList(prefix, text) {
  if (!text.includes(prefix)) return null;
  const rest = text.split(prefix)[1].trim();
  if (!rest || rest === '0') return [];
  return rest.split(',').map((s) => s.trim()).filter((s) => /^\d+$/.test(s)).map(Number);
}

function parseUserPin(userPin) {
  const m = String(userPin || '').trim().match(/^(\d+)\s+(\S+)$/);
  if (!m) return null;
  const user = parseInt(m[1], 10);
  if (user < 1 || user > 2000) return null;
  return { user: String(user), pin: m[2] };
}

module.exports = { MAX_ZONE, MAX_OUTPUT, isZone, homeKitName, TERMINATOR, classify, CMD, MATCH, parseFirmware, firmwareRevision, supportsMode4, parseList, parseUserPin };
