'use strict';

const { createDeviceService } = require('./device-service.cjs');
const { devEcoPaths } = require('./host-tools.cjs');

function createDevice(options = {}, drivers) {
  return createDeviceService({ ...options, ...devEcoPaths({ resourcesPath: options.resourcesPath }) }, drivers);
}

module.exports = { createDevice };
