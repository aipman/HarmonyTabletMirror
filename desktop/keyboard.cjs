'use strict';

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const exec = promisify(execFile);

// Physical key codes follow the HarmonyOS MultimodalInput KeyCode enum.
const specialKeys = new Map(Object.entries({
  ArrowUp: 2012, ArrowDown: 2013, ArrowLeft: 2014, ArrowRight: 2015,
  Comma: 2043, Period: 2044, AltLeft: 2045, AltRight: 2046,
  ShiftLeft: 2047, ShiftRight: 2048, Tab: 2049, Space: 2050,
  Enter: 2054, Backspace: 2055, Backquote: 2056, Minus: 2057,
  Equal: 2058, BracketLeft: 2059, BracketRight: 2060, Backslash: 2061,
  Semicolon: 2062, Quote: 2063, Slash: 2064, ContextMenu: 2067,
  PageUp: 2068, PageDown: 2069, Escape: 2070, Delete: 2071,
  ControlLeft: 2072, ControlRight: 2073, CapsLock: 2074, ScrollLock: 2075,
  MetaLeft: 2076, MetaRight: 2077, PrintScreen: 2079, Pause: 2080,
  Home: 2081, End: 2082, Insert: 2083, NumLock: 2102,
  NumpadDivide: 2113, NumpadMultiply: 2114, NumpadSubtract: 2115,
  NumpadAdd: 2116, NumpadDecimal: 2117, NumpadComma: 2118, NumpadEnter: 2119,
  NumpadEqual: 2120, NumpadParenLeft: 2121, NumpadParenRight: 2122,
  IntlBackslash: 2602, IntlRo: 2603, IntlYen: 2615,
}));

const modifiers = new Set([2045, 2046, 2047, 2048, 2072, 2073, 2076, 2077]);

function keyCodeFor(code) {
  if (typeof code !== 'string') return null;
  let match = /^Key([A-Z])$/.exec(code);
  if (match) return 2017 + match[1].charCodeAt(0) - 'A'.charCodeAt(0);
  match = /^(Digit|Numpad)([0-9])$/.exec(code);
  if (match) return (match[1] === 'Digit' ? 2000 : 2103) + Number(match[2]);
  match = /^F([1-9]|1[0-9]|2[0-4])$/.exec(code);
  if (match) {
    const number = Number(match[1]);
    return number <= 12 ? 2089 + number : 2803 + number;
  }
  return specialKeys.get(code) ?? null;
}

const maxQueuedPresses = 32;

class DeviceKeyboard {
  #held = new Set();
  #queue = Promise.resolve();
  #queuedPresses = 0;
  #generation = 0;

  constructor({ hdcPath, deviceId, onError = () => {} }, { run = exec } = {}) {
    if (typeof deviceId !== 'string' || !/^[a-zA-Z0-9][\w.-]{0,159}$/.test(deviceId)) {
      throw new Error('USB 设备标识无效');
    }
    this.hdcPath = hdcPath;
    this.deviceId = deviceId;
    this.onError = onError;
    this.run = run;
  }

  down(code, repeat = false) {
    const key = keyCodeFor(code);
    if (key === null || repeat !== this.#held.has(key)) return false;
    if (modifiers.has(key)) {
      this.#held.add(key);
      return true;
    }
    if (this.#queuedPresses >= maxQueuedPresses) return false;
    const chord = [...this.#held].filter(held => modifiers.has(held));
    chord.push(key);
    this.#held.add(key);
    const generation = this.#generation;
    this.#queuedPresses++;
    this.#queue = this.#queue.then(async () => {
      try {
        if (generation !== this.#generation) return;
        await this.#sendChord(chord);
      } catch (error) {
        this.onError(error);
      } finally {
        if (generation === this.#generation) this.#queuedPresses--;
      }
    });
    return true;
  }

  up(code) {
    return this.#held.delete(keyCodeFor(code));
  }

  release() {
    this.#held.clear();
    this.#queuedPresses = 0;
    this.#generation++;
  }

  flush() {
    return this.#queue;
  }

  chord(codes) {
    const chord = codes.map(keyCodeFor);
    if (!chord.length || chord.includes(null) || new Set(chord).size !== chord.length) {
      throw new Error('请使用有效且互不重复的物理按键代码');
    }
    return this.#sendChord(chord);
  }

  #sendChord(chord) {
    // uinput pairs downs and ups within a single command invocation.
    const down = chord.flatMap(value => ['-d', String(value)]);
    const up = chord.toReversed().flatMap(value => ['-u', String(value)]);
    return this.#command('-K', ...down, ...up);
  }

  async #command(...args) {
    let output;
    try {
      const { stdout, stderr } = await this.run(this.hdcPath, ['-t', this.deviceId, 'shell', 'uinput', ...args], {
        timeout: 2500,
        maxBuffer: 64 * 1024,
        windowsHide: true,
      });
      output = [stdout, stderr].filter(Boolean).join('\n').trim();
    } catch (error) {
      const details = error.stderr?.trim() || error.stdout?.trim() || error.message;
      throw new Error('设备键盘输入失败 · ' + details.slice(0, 400), { cause: error });
    }
    if (/\[fail(?:ed)?\]|\b(?:failed|failure|denied)\b|please press|not release|(?:^|\n)\s*(?:error\s*:|usage\s*:|invalid\b)/i.test(output)) {
      throw new Error('设备键盘输入失败 · ' + output.slice(0, 400));
    }
  }
}

module.exports = { DeviceKeyboard, keyCodeFor };
