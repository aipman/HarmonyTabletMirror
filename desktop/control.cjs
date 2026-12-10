'use strict';

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const exec = promisify(execFile);

const keys = new Map([
  ['back', 'Back'],
  ['home', 'Home'],
  ['volumeUp', '16'],
  ['volumeDown', '17'],
  ['power', 'Power'],
]);

function pixel(coordinate, size) {
  if (!Number.isFinite(coordinate) || coordinate < 0 || coordinate > 1) {
    throw new Error('触控坐标超出投屏区域。');
  }
  return Math.round(coordinate * (size - 1));
}

function inputArguments(action, width, height) {
  if (action?.kind === 'key') {
    const key = keys.get(action.key);
    if (!key) throw new Error('不支持此设备按键。');
    return ['keyEvent', key];
  }

  if (!['tap', 'longPress', 'swipe'].includes(action?.kind)) {
    throw new Error('不支持此触控操作。');
  }
  if (![width, height].every((size) => Number.isSafeInteger(size) && size > 0)) {
    throw new Error('未获取设备屏幕分辨率。');
  }

  const x = pixel(action.x, width);
  const y = pixel(action.y, height);
  if (action.kind === 'tap') return ['click', String(x), String(y)];
  if (action.kind === 'longPress') return ['longClick', String(x), String(y)];

  const endX = pixel(action.endX, width);
  const endY = pixel(action.endY, height);
  const args = ['swipe', ...[x, y, endX, endY].map(String)];
  if (action.duration !== undefined) {
    if (!Number.isFinite(action.duration) || action.duration <= 0) {
      throw new Error('滑动时长必须大于零。');
    }
    const distance = Math.hypot(endX - x, endY - y);
    const pixelsPerSecond = Math.round(distance * 1000 / action.duration);
    args.push(String(Math.max(200, Math.min(40000, pixelsPerSecond))));
  }
  return args;
}

async function sendControl(hdcPath, deviceId, action, physicalWidth, physicalHeight) {
  if (typeof deviceId !== 'string' || !/^[a-z0-9][a-z0-9_.:+-]{0,255}$/i.test(deviceId)) {
    throw new Error('设备标识无效。');
  }
  let command;
  if (action?.kind === 'key' && action.key === 'recent') {
    if (![physicalWidth, physicalHeight].every(size => Number.isSafeInteger(size) && size > 4)) {
      throw new Error('未获取设备屏幕分辨率。');
    }
    const center = String(Math.floor(physicalWidth / 2));
    const bottom = String(physicalHeight - 2);
    const raised = String(Math.round(physicalHeight * 0.76));
    // Gesture navigation opens Recents when the bottom-edge swipe pauses before release.
    command = ['uinput', '-T', '-m', center, bottom, center, raised, '-k', '650', '380'];
  } else {
    command = ['uitest', 'uiInput', ...inputArguments(action, physicalWidth, physicalHeight)];
  }
  let output;
  try {
    output = await exec(hdcPath, ['-t', deviceId, 'shell', ...command], {
      timeout: 15000,
      windowsHide: true,
      maxBuffer: 64 * 1024,
    });
  } catch (error) {
    const details = error.stderr?.trim() || error.stdout?.trim() || error.message;
    throw new Error(`设备控制失败：${details.slice(0, 500)}`, { cause: error });
  }

  // HDC and UiTest can both return zero after printing an error.
  const diagnostics = [output.stderr, output.stdout].map((stream) => stream.trim()).filter(Boolean);
  const failurePattern = /\[fail(?:ed)?\]|\b(?:failed|failure)\b|(?:^|\n)\s*(?:error\s*:|missing parameter|usage\s*:)/i;
  const failure = diagnostics.find((stream) => failurePattern.test(stream));
  if (failure) throw new Error(`设备控制失败：${failure.slice(0, 500)}`);
}

module.exports = { sendControl };
