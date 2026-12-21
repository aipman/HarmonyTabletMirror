'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { createRequire } = require('node:module');

const desktop = path.resolve(__dirname, '../desktop');
const manifest = require('../package.json');

test('the desktop app and CLI entry points resolve, including renderer assets', () => {
  const main = path.resolve(__dirname, '..', manifest.main);
  assert.equal(path.dirname(main), path.join(desktop, 'electron'));
  assert.ok(fs.existsSync(main));
  assert.ok(fs.existsSync(path.join(path.dirname(main), 'preload.cjs')));
  const cli = manifest.scripts.view.replace(/^node /, '');
  assert.ok(fs.existsSync(path.resolve(__dirname, '..', cli)));
  for (const launcher of ['hmt-view', 'hmt-view.cmd']) {
    const source = fs.readFileSync(path.join(__dirname, '../scripts', launcher), 'utf8');
    assert.ok(source.replaceAll('\\', '/').includes('app.asar/' + cli), launcher);
  }
  const renderer = path.join(desktop, 'renderer');
  const html = fs.readFileSync(path.join(renderer, 'index.html'), 'utf8');
  for (const [, asset] of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
    assert.ok(fs.existsSync(path.resolve(renderer, asset)), asset);
  }
});

test('contracts and core modules can run without Electron, client adapters or specific device drivers', () => {
  const allowed = {
    contracts: ['contracts'],
    shared: ['shared', 'contracts'],
    core: ['core', 'contracts', 'shared'],
  };
  for (const [layer, targets] of Object.entries(allowed)) {
    const root = path.join(desktop, layer);
    for (const file of fs.readdirSync(root, { recursive: true })) {
      if (!/\.c?js$/.test(file)) continue;
      const source = path.join(root, file);
      const resolve = createRequire(source).resolve;
      const text = fs.readFileSync(source, 'utf8');
      for (const [, specifier] of text.matchAll(/\brequire(?:\.resolve)?\(['"]([^'"]+)['"]\)/g)) {
        assert.notEqual(specifier, 'electron', file);
        if (!specifier.startsWith('.')) continue;
        const dependency = path.relative(desktop, resolve(specifier));
        if (layer === 'shared' && dependency === path.join('..', 'package.json')) continue;
        assert.ok(targets.includes(dependency.split(path.sep)[0]), layer + '/' + file + ' -> ' + dependency);
      }
    }
  }
});
