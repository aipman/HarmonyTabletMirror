'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// A Finder launch normally has a shorter PATH than a login shell. Never evaluate
// shell start-up scripts or search the selected project / current directory.
function cliPaths(env = process.env, home = os.homedir()) {
  const extra = ['.local/bin', '.opencode/bin', '.volta/bin', '.bun/bin', '.cargo/bin']
    .map(dir => path.join(home, dir));
  if (process.platform === 'win32') {
    if (env.APPDATA) extra.push(path.join(env.APPDATA, 'npm'));
  } else {
    extra.push('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin');
    if (process.platform === 'darwin') {
      extra.push('/Applications/DevEco-Studio.app/Contents/tools/node/bin', '/Applications/Codex.app/Contents/Resources');
    }
    const nvm = path.join(env.NVM_DIR || path.join(home, '.nvm'), 'versions/node');
    try {
      extra.push(...fs.readdirSync(nvm).filter(name => /^v\d+\.\d+\.\d+$/.test(name))
        .sort((a, b) => b.localeCompare(a, 'en', { numeric: true })).map(v => path.join(nvm, v, 'bin')));
    } catch { /* nvm is optional */ }
  }
  return [...new Set([...(env.PATH || '').split(path.delimiter), ...extra].filter(dir => path.isAbsolute(dir)))];
}

function executable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function findCli(id, dirs = cliPaths()) {
  if (id !== 'codex' && id !== 'opencode') return null;
  const windows = process.platform === 'win32';
  for (const dir of dirs) {
    const file = path.join(dir, id + (windows ? '.exe' : ''));
    if (executable(file)) return { path: file, args: [], dirs };
    // Invoke the known npm entrypoint via Node directly. Never run a .cmd
    // through a shell with user-controlled paths, JSON or credentials.
    if (windows && executable(path.join(dir, id + '.cmd'))) {
      const script = path.join(dir, 'node_modules', id === 'codex' ? '@openai/codex/bin/codex.js' : 'opencode-ai/bin/opencode');
      const node = [dir, ...dirs].map(folder => path.join(folder, 'node.exe')).find(executable);
      if (node && fs.existsSync(script)) return { path: node, args: [script], dirs };
    }
  }
  return null;
}

module.exports = { cliPaths, findCli };
