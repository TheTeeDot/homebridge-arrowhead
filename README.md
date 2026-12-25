# homebridge-arrowhead

Homebridge plugin for **Arrowhead ECi Series** alarm panels over Serial-over-IP (plain TCP, default port 9000).
Maintained by [@theteedot](https://github.com/theteedot). Ported from [thanoskas/arrowhead_alarm](https://github.com/thanoskas/arrowhead_alarm) (Home Assistant integration, MIT).
The wire protocol here is taken from that project's source and its real-capture tests, and the plugin has been tested against a real Arrowhead ECi panel (firmware 10.3.61, MODE 4) since 0.4.3. Test with the alarm disarmed and treat it as a convenience, never your only way to arm or to be notified.

## Requirements
- Node.js 22.20 or later, 24 or 26 (Node 18 and 20 are end of life and no longer supported)
- Homebridge 1.8 or later, including Homebridge 2.x
- An ECi panel with Serial over IP enabled (see below)

## Panel setup
- `P201E4E` - enable **Serial over IP**; note IP and port.
- Serial over IP authentication (Arrowhead ECi install manual, V10.3.43): the on/off switch is **`P25E18E` option 3 "Serial over IP Authentication Required"**, with user name `P25E19E`, password `P25E20E` and **`P25E21E` "Serial over IP User Timeout"** (default 300 s, range 10-600 s). This plugin sends no credentials, so leave option 3 **off**. If it is on, the panel drops the connection after the idle timeout, and a value as low as 10 s produces constant reconnects (the plugin's adaptive keep-alive works around this, but fixing the panel setting is better). The Home Assistant README is inconsistent about this setting and cites "P25E19-21E Option C".
- Per-area arming (optional per-area panels) needs MODE 4 (firmware 10.3.50+) and `P74E` (away) / `P76E` (stay) programmed, otherwise the panel answers `ERR 2`.
- The PIN is only used for DISARM and is sent in clear text. Keep the panel on a trusted VLAN.
- The Serial over IP port has no login while authentication is off, so anything that can reach it can send panel commands (arm, bypass, outputs, keypad alarms). Only Homebridge should be able to reach the panel's IP and port: a separate VLAN or a firewall rule does this.
- The Home app asks for authentication (unlocking the phone, or confirmation on a HomePod) before it changes a security system, but not before it changes a switch. Zone bypass switches (`exposeBypassSwitches`), output switches and keypad alarm switches can be turned on by anyone who can control your home: Siri on a HomePod, a shared or guest user, or an automation. A bypassed zone won't trigger the alarm. Only enable the switches you need, and be careful with outputs wired to doors or gates.

## HomeKit mapping
| ECi | HomeKit |
|---|---|
| Whole system (`ARMAWAY` / `ARMSTAY` / `DISARM <user> <pin>`) | Security System: Away / Home (or Night, see `stayMode`) / Off; Fault while mains, battery or phone line is in trouble (phone line optional, `phoneLineFault`); Tampered |
| Each area (opt-in, default on if >1 area): `ARMAREA` / `STAYAREA`, disarm via `MODE 2` sequence | Security System per area |
| Zone | Contact / Motion / Smoke / Leak sensor, Fault (trouble, RF supervision), Low Battery, Active (off while bypassed) |
| Output | Switch (`OUTPUTON` / `OUTPUTOFF`) |
| Zone bypass (opt-in) | Switch (`BYPASS 003` / `UNBYPASS 003`) |
| Panic / Fire / Medical (opt-in, MODE 4) | Momentary switches - **trigger real alarms** |
| Mains, battery, phone line, tamper | Panel Status accessory (AC Power, Phone Line, Tamper contacts + Battery); hide Phone Line with `"exposePhoneLineSensor": false` |

Behaviour notes
- **Arming**: the panel acknowledges, runs an exit delay (~30 s) and only then reports armed. HomeKit shows "Arming..." while target and current differ.
- **Triggered** = a zone alarm (`ZA`) is active. Scoped to an area only if you set `area` on the zone; otherwise every area shows triggered.
- **Stay mode**: the panel has one stay mode. It appears in the Home app as **Home** by default, or as **Night** with `"stayMode": "night"`; the other option is hidden from the security system tiles.
- **Firmware**: once the panel has reported its firmware, every accessory shows it as its Firmware version in the Home app.
- If the panel is unreachable, tiles show **No Response** instead of stale state.
- Not exposed: entry-delay state, "ready to arm" (no HomeKit equivalent).

## Config
```json
{
  "platform": "ArrowheadECi",
  "name": "Alarm",
  "host": "192.168.1.50",
  "port": 9000,
  "userPin": "1 1234",
  "areas": [1, 2],
  "zones": [
    { "number": 1, "name": "Front Door", "type": "contact", "area": 1 },
    { "number": 2, "name": "Lounge PIR", "type": "motion", "area": 1 }
  ],
  "outputs": [1, 2],
  "stayMode": "home",
  "phoneLineFault": true,
  "exposePhoneLineSensor": true,
  "autoDiscoverZones": false,
  "debugProtocol": false
}
```
`userPin` is `"<user number> <PIN>"` (with the space). Turn on `debugProtocol` to log every line to/from the panel (PIN is masked).

## Reconnects
The plugin sends a keep-alive `STATUS` only when it has been idle for `pollIntervalSeconds` (default 30). If the panel keeps closing the link after the same period of silence, the plugin learns it and shortens the keep-alive automatically (`adaptiveKeepAlive`). Firmware 10.3.61 answers `STATUS` without "disarmed" / "closed zone" lines, so on every (re)connect the plugin clears its armed/open state and waits (up to 5 s) for each area's ready marker before reporting status; tiles show "No Response" until then, and HomeKit gets one update with the panel's state once its reply is complete, so a restart never shows an armed alarm as Off in passing.

## Develop
```
npm run check
npm test     # mock panel replaying the real captures + fake-HAP platform smoke test
```

## Install
Search for **Arrowhead ECi Alarm** in the Plugins tab of the Homebridge UI, or:
```
sudo npm install -g homebridge-arrowhead
# or straight from GitHub / a release tarball:
sudo npm install -g github:theteedot/homebridge-arrowhead
sudo npm install -g ./homebridge-arrowhead-0.4.5.tgz
```
Then configure it in the plugin settings in the Homebridge UI. The plugin stays idle until a panel IP address is set.
The platform name in `config.json` stays `"platform": "ArrowheadECi"`.

## Credits and license
- Released under the [MIT License](LICENSE).
- The ECi protocol handling (command syntax, event and reply formats) and the panel capture sequences used in the tests are ported from [arrowhead_alarm](https://github.com/thanoskas/arrowhead_alarm), the Home Assistant integration by Thanos Kasolas - Smart Home Hellas, used under its MIT License. Its copyright and license notice are reproduced in [LICENSE](LICENSE). Thank you to that project for documenting the protocol.
- Panel programming locations are cited from the Arrowhead ECi installation manual (V10.3.43).
- This is an independent community project, not affiliated with or endorsed by Arrowhead Alarm Products. "Arrowhead" and "ECi" are used only to identify the compatible hardware.
