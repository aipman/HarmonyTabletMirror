'use strict';

const jpeg = require('jpeg-js');
const { PNG } = require('pngjs');
const { visionError } = require('../../contracts/errors.cjs');
const { detectViewport } = require('../../shared/view-viewport.js');

function decode(frame) {
  const { width, height, mime } = frame;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width * height > 16_000_000) {
    throw visionError('INVALID_FRAME', '画面尺寸无效或过大');
  }
  if (mime === 'image/rgba' && frame.data.byteLength === width * height * 4) return frame;
  const bytes = Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength);
  let image;
  if (mime === 'image/png' && bytes.length >= 24 &&
      bytes.readUInt32BE(16) === width && bytes.readUInt32BE(20) === height) {
    image = PNG.sync.read(bytes);
  } else if (mime === 'image/jpeg') {
    image = jpeg.decode(bytes, { maxResolutionInMP: 16, maxMemoryUsageInMB: 128 });
  }
  if (!image || image.width !== width || image.height !== height) throw visionError('INVALID_FRAME', '无法解码画面');
  return { ...frame, data: image.data };
}

function pixelRect(region, { width, height }) {
  const x = Math.min(width - 1, Math.round(region.x * width));
  const y = Math.min(height - 1, Math.round(region.y * height));
  return {
    x, y,
    width: Math.min(width - x, Math.max(1, Math.round((region.x + region.width) * width) - x)),
    height: Math.min(height - y, Math.max(1, Math.round((region.y + region.height) * height) - y)),
  };
}

function normalize(rect, frame) {
  return { x: rect.x / frame.width, y: rect.y / frame.height, width: rect.width / frame.width, height: rect.height / frame.height };
}

function grayscale(frame, rect) {
  const gray = new Uint8Array(rect.width * rect.height);
  for (let y = 0; y < rect.height; y++) {
    let pixel = ((y + rect.y) * frame.width + rect.x) * 4;
    for (let x = 0; x < rect.width; x++, pixel += 4) {
      gray[y * rect.width + x] = (77 * frame.data[pixel] + 150 * frame.data[pixel + 1] + 29 * frame.data[pixel + 2]) >> 8;
    }
  }
  return gray;
}

function cropPng(frame, rect, scale = 1) {
  const width = rect.width * scale;
  const height = rect.height * scale;
  const data = Buffer.allocUnsafe(width * height * 4);
  for (let y = 0; y < height; y++) {
    // Native-size OCR commonly covers the entire screen. Copy a scanline at
    // a time instead of creating a separate subarray for every pixel.
    if (scale === 1) {
      const start = ((rect.y + y) * frame.width + rect.x) * 4;
      data.set(frame.data.subarray(start, start + width * 4), y * width * 4);
      continue;
    }
    for (let x = 0; x < width; x++) {
      const from = ((rect.y + Math.floor(y / scale)) * frame.width + rect.x + Math.floor(x / scale)) * 4;
      data.set(frame.data.subarray(from, from + 4), (y * width + x) * 4);
    }
  }
  return PNG.sync.write({ data, width, height });
}

async function encodedFrame(frame) {
  if (frame.mime !== 'image/rgba') return { data: Buffer.from(frame.data), mime: frame.mime };
  const { width, height, data } = decode(frame);
  const image = new PNG({ width, height, deflateLevel: 2 });
  image.data = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const packed = new (require('node:stream').Readable)().wrap(image.pack());
  return { data: await require('node:stream/consumers').buffer(packed), mime: 'image/png' };
}

module.exports = { decode, pixelRect, normalize, grayscale, cropPng, detectViewport, encodedFrame };
