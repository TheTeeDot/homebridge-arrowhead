# Changelog

## 0.5.4
- Security: only code merged to `main` can be published to npm. npm trusted publishing checked the repository and workflow file name but not the branch, so a `publish.yml` pushed on any branch could have published. The publish job now runs in the GitHub environment `npm`, which only `main` may deploy to and which the npm trusted publisher requires. Publishing from a manually created GitHub release is removed: releases are made automatically when a version bump is merged.
- Security: the publish job no longer keeps its checkout token on disk, and its fallback npm upgrade is pinned to an exact version.
- Docs: the README warns that the panel's Serial over IP port accepts commands from anything that can reach it, and that the Home app doesn't ask for authentication before changing zone bypass, output or keypad alarm switches.

## 0.5.3
- Fix: restarting the plugin (for example its child bridge) or reconnecting to the panel while the alarm was armed could make the Home app send a false "disarmed" notification, with the tile going back to armed moments later. At startup the plugin set the security system to Off before it had heard from the panel, and while the panel's status reply was arriving line by line it could send HomeKit a partial state (Off) before the line saying the area was armed. The security system now keeps the state saved in Homebridge's accessory cache at startup, and HomeKit is updated only once the panel's status reply is complete, with one update for each accessory.

## 0.5.2
- Fix: names HomeKit rejects are cleaned up before they reach HomeKit. A zone or platform `name` that ended in punctuation or used symbols (for example `Front Door (main)` or `Garage #2`) made HAP-NodeJS warn that the Home app may refuse the accessory or stop responding. Unsupported characters are now dropped (`Front Door main`, `Garage 2`) with one warning in the log saying what was changed.
- Fix: a zone `type` other than contact, motion, smoke or leak is reported with a warning and shown as a contact sensor. Before, it was silently shown as a contact sensor with the unknown type in its model name.
- Reliability: the reconnect backoff now resets only once the panel has answered the handshake. Before, a device that accepted the connection and dropped it at once (for example another client holding the panel's only session) was reconnected to every second without end.
- Security: control characters in lines from the panel are dropped before they are parsed or logged, so a device spoofing the panel can't inject terminal escape sequences or overwrite lines in the Homebridge log. An exit delay above an hour is treated as unknown: it sets a re-check timer, and a huge value overflowed Node's timer so it fired at once.
- Security: the GitHub Actions workflows pin `actions/checkout` and `actions/setup-node` to commit SHAs instead of version tags, so a moved tag can't change what runs in the npm publish job. Dependabot keeps the pins up to date.
- Zone discovery no longer logs a failure warning when Homebridge shuts down while it is running.

## 0.5.1
- Checked with the final Homebridge 2.6.0 (HAP-NodeJS 2.4.0): no code changes needed. Its Node requirement (`^22.20.0 || ^24 || ^26`) matches the plugin's since 0.5.0.
- Security: zone events for numbers outside 1-248 (the most an ECi panel has) are now ignored. The panel link is plain TCP without authentication, so a device on the network that spoofed the panel could send events for hundreds of thousands of made-up zones, and each one stayed in memory until Homebridge restarted. Zone discovery skips such numbers too, and config zones outside 1-248 are skipped.
- Security: `outputs` entries that aren't whole numbers from 1 to 32 are ignored with a warning. A hand-edited entry was sent to the panel as part of an `OUTPUTON` command, so text with a line break in it could send a second command.
- Fix: after a zone discovery that only partly succeeded, the retry on the next reconnect logged `Duplicate zone N in config ignored` for every zone the first attempt had found.
- Fix: a hand-edited `pollIntervalSeconds`, `commandTimeoutMs`, `commandSettleMs` or `disconnectWarnSeconds` that isn't a number in range now falls back to its default with a warning. A negative keep-alive interval sent `STATUS` every second, and text turned the keep-alive off. The settings form now shows the upper limits too.

## 0.5.0
- `engines.node` is now `^22.20.0 || ^24.0.0 || ^26.0.0`. Node 18 and 20 are end of life, Homebridge 2.x needs Node 22.12 or later, and the HAP-NodeJS 2.4 beta it bundles needs 22.20 or later. CI no longer tests Node 18 and 20.
- Checked with Apple's 27.3 releases and Homebridge 2.6.0-beta.22 (HAP-NodeJS 2.4.0-beta.23): no code changes needed.

## 0.4.5
- Publishing: a published GitHub release now publishes the package to npm from GitHub Actions (`.github/workflows/publish.yml`), using npm trusted publishing with provenance, after the tests pass on Node 24 and 26 and the release tag matches the package version.
- `package.json` repository, homepage and issue links use the exact GitHub owner name `TheTeeDot`, which npm trusted publishing requires.

## 0.4.4
- Tested against a real Arrowhead ECi panel (firmware 10.3.61, MODE 4). The README no longer says the plugin is untested.
- Fix: a hand-edited config with an out-of-range or non-numeric `port`, or `areas`, `zones` or `outputs` that aren't lists, crashed Homebridge at startup. A bad `port` now disables the plugin with an error in the log; a setting that isn't a list is ignored with a warning; zones without a number are skipped.
- Fix: an error while handling a panel event or the post-connect sync is now logged instead of escaping as an unhandled exception.
- Fix: a blank `host` (only spaces) is treated as not configured, so the plugin stays idle instead of connecting to the local machine.
- Licensing: LICENSE now carries the full MIT text and the full MIT notice of [arrowhead_alarm](https://github.com/thanoskas/arrowhead_alarm), whose protocol handling and captures this plugin ports; source files carry SPDX and attribution headers; README has a Credits and license section and a non-affiliation note.
- Docs: install from npm or the Homebridge UI; Node.js 22, 24 and 26 and Homebridge 1.8+ / 2.x listed as requirements.

## 0.4.3
- Fix: accessories showed Firmware 0.0 in the Home app after every Homebridge restart. Homebridge resets a cached accessory's Firmware to `0` at startup, and the panel firmware was only set once the panel connected, which HomeKit doesn't pick up. The last known panel firmware is now kept in the accessory cache and restored before the accessory is published.

## 0.4.2
- New: the log shows which modes the security system tiles offer at startup (e.g. `Security system modes: Away, Night, Off (stayMode "night")`), so a Home app still showing the old modes can be told apart from a `stayMode` setting that didn't apply.
- Fix: `stayMode` ignores surrounding spaces (`"night "` was rejected and fell back to Home).
- Fix: the panel firmware could be read as unknown. The plugin took the first reply after `VERSION` as the firmware, so a stray reply (such as a late `OK MODE 4`) was used instead. It now waits for the firmware line itself.
- Note: the Home app keeps the Firmware it first saw for an accessory (often 0.0, from before the panel connected), because a changed value alone doesn't make HomeKit reload the accessory. Restarting the home hub, or a structural change such as toggling `exposePhoneLineSensor`, refreshes it.

## 0.4.1
- Node.js 26 support: `engines` now allows `^26.0.0`, and CI tests Node 26 on Ubuntu 24.04 and 26.04. The tests pass on Node 26.15.0 with `--throw-deprecation --pending-deprecation`. Homebridge 2.x supports Node 26; Homebridge 1.x does not list it.

## 0.4.0
Upgrading from 0.3.x:
- **Night is no longer offered by default.** The panel has one stay mode, which now appears as Home only. If an automation or scene sets the alarm to Night, change it to Home, or set `"stayMode": "night"` to show stay as Night instead. The Home app may keep showing the old modes until Homebridge restarts.
- **A zone's configured `area` is now combined with the areas zone discovery reports**, instead of being replaced by them. A zone set to area 1 that the panel also lists in area 2 now triggers both.
- **No phone line connected?** Set `"phoneLineFault": false` and `"exposePhoneLineSensor": false`, or the new fault indicator may stay on.

- New: security system tiles report **Status Fault** while the panel reports mains, battery or phone line trouble. Set `"phoneLineFault": false` to leave the phone line out (e.g. when none is connected).
- New: `stayMode` (`"home"`, default, or `"night"`) chooses which Home app mode the panel's stay arming appears as. The other mode is hidden from the tiles. Previously Night was offered, armed stay and then showed as Home.
- New: `"exposePhoneLineSensor": false` hides the Phone Line sensor on the Panel Status accessory (and removes it if it was already in HomeKit).
- New: zone sensors report **Status Active** off while the zone is bypassed.
- New: accessories show the panel firmware as their Firmware version.
- Fix: firmware replies in the form `ECi FW Ver. 10.3.61 (...)` were not recognised, so the log said `Panel firmware: unknown` and the MODE 4 firmware check was skipped.
- Fix: a failed or partial zone discovery (`autoDiscoverZones`) no longer removes previously discovered zones from HomeKit. Stale zones are pruned only after a complete discovery, and a failed discovery is retried on the next reconnect.
- Fix: arm commands no longer treat a stray "OK Disarm" reply as their acknowledgement ("arm" matched inside "disarm").
- Fix: if the panel is unreachable from startup, a warning is now logged after `disconnectWarnSeconds` (previously only debug messages, indefinitely).
- Fix: a zone, output or area number listed twice in the config is ignored with a warning instead of registering a duplicate accessory, which crashed Homebridge.
- Fix: if MODE 4 cannot be restored after a per-area disarm, the plugin no longer assumes MODE 4 is active; it resets the connection so the handshake renegotiates it. MODE 4 is now also restored when the reply to MODE 2 is lost.
- Fix: changing a zone's sensor type removes the old sensor from the accessory instead of leaving both in HomeKit.
- Fix: zones in more than one area (common zones) now mark each of their areas as triggered. Previously zone discovery kept only the last area that reported the zone, replacing any area set in the config.
- Fix: a panel line such as `constructor` or `toString` no longer throws inside the socket data handler.
- Fix: the handshake no longer leaves a listener behind when the panel doesn't answer the first STATUS within 5 s.
- Fix: data received without a line terminator is discarded past 8 KiB instead of being buffered without limit.

## 0.3.3
- Node.js 24 support: `engines` now allows `^24.0.0`; CI runs Node 18, 20, 22 and 24. The code uses no APIs removed or deprecated in Node 24 (tests also pass with `--throw-deprecation`).
- CI: `actions/checkout@v6` and `actions/setup-node@v6` (native Node 24 runtime, clears the "Node.js 20 is deprecated" warning).
- CI: runner pinned to `ubuntu-24.04` (clears the `ubuntu-latest` -> Ubuntu 26 migration warning) with extra `ubuntu-26.04` jobs on Node 22 and 24 to test the new image early.
- CI: least-privilege `permissions: contents: read`, job timeout, manual trigger, and Dependabot for action versions.

## 0.3.2
- Removed the `maintainers` field added in 0.3.1: it had no effect. The Homebridge UI shows the "@name" on a plugin card from the npm registry's maintainer list, so it stays blank until the package is published to npm.

## 0.3.1
- Added a `maintainers` field to package.json (ineffective; removed in 0.3.2).

## 0.3.0
- Renamed to `homebridge-arrowhead` (was `homebridge-arrowhead-eci`); maintainer is now theteedot. The platform name in config.json is unchanged (`ArrowheadECi`).

## 0.2.2
- Idle-based keep-alive that starts at connect; adaptive keep-alive learns a panel idle timeout (P25E21E).
- Clear state on reconnect and wait for area ready markers (firmware 10.3.61 sends a sparse STATUS).
- `AA<n>` classified as an event.

## 0.2.1
- Quiet reconnect logging, drop reason/lifetime diagnostics, flap warning.

## 0.2.0
- Protocol layer rewritten from the Home Assistant integration source and its real-capture tests.

## 0.1.0
- Initial draft.
