import type { ContextPlugin } from '../../../desktop/contracts/plugin-sdk';
declare const module: { exports: ContextPlugin };

module.exports = {
  collect({ frame, signal }) {
    signal.throwIfAborted();
    const { data, width, height } = frame;
    if (!data) throw new Error('请在插件清单中启用像素数据');
    let sum = 0;
    for (let i = 0; i < data.length; i += 4) {
      sum += 299 * data[i] + 587 * data[i + 1] + 114 * data[i + 2];
    }
    return { meanBrightness: sum / (width * height * 255000) };
  },
};
