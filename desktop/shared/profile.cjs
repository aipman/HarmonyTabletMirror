'use strict';

const { existsSync } = require('node:fs');
const path = require('node:path');
const { productName } = require('../../package.json');

// Electron may create its default directory before we select a profile. Keep
// the same legacy precedence as previous releases on desktop and in the CLI.
function chooseProfile(appData) {
  for (const name of ['鸿蒙平板投屏', '鸿蒙高性能投屏', '帧控台']) {
    const existing = path.join(appData, name);
    if (existsSync(existing)) return existing;
  }
  return path.join(appData, productName);
}

module.exports = { chooseProfile };
