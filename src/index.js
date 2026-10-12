'use strict';
const { ArrowheadPlatform, PLUGIN_NAME, PLATFORM_NAME } = require('./platform');

module.exports = (api) => {
  api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, ArrowheadPlatform);
};
