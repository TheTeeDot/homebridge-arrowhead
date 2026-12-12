'use strict';
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 theteedot
const { ArrowheadPlatform, PLUGIN_NAME, PLATFORM_NAME } = require('./platform');

module.exports = (api) => {
  api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, ArrowheadPlatform);
};
