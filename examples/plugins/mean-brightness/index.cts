import type { FeaturePlugin, Json, Pixels, Region } from '../../../desktop/contracts/plugin-sdk';
declare const module: { exports: FeaturePlugin<number> };

function mean({ width, height, data }: Pixels, box: Region, channel: Json) {
  const offset = ['red', 'green', 'blue'].indexOf(String(channel));
  if (offset < 0 && channel !== 'luma') throw new Error('未知颜色通道');
  const left = Math.min(width - 1, Math.round(box.x * width));
  const top = Math.min(height - 1, Math.round(box.y * height));
  const right = Math.max(left + 1, Math.round((box.x + box.width) * width));
  const bottom = Math.max(top + 1, Math.round((box.y + box.height) * height));
  let sum = 0;
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      const i = (y * width + x) * 4;
      sum += offset >= 0 ? data[i + offset] :
        (299 * data[i] + 587 * data[i + 1] + 114 * data[i + 2]) / 1000;
    }
  }
  return sum / ((right - left) * (bottom - top) * 255);
}

module.exports = {
  extract({ frame, samples, region, params }) {
    const frames = [frame, ...samples];
    return frames.reduce((sum, image) => sum + mean(image, region, params.options.channel), 0) / frames.length;
  },
  match({ frame, feature, restrict }) {
    // This feature measures the entire search window. Use a tight local box for a button state.
    const value = mean(frame, restrict, feature.params.options.channel);
    return { score: 1 - Math.abs(value - feature.signature), bounds: restrict };
  },
};
