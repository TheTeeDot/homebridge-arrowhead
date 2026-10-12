# Changelog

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
