'use strict';

(() => {
  const source = document.querySelector('#screen');
  const active = new Map();
  const maxVideoBytes = 64 * 1024 * 1024;

  function isAvailable() {
    return !source.hidden && source.width > 0 && source.height > 0;
  }

  function surfaceFor({ kind, quality, grayscale }) {
    const surface = document.createElement('canvas');
    const limit = kind === 'pixels' ? 1920 : quality === 'compressed' ? (kind === 'video' ? 960 : 1024) : Infinity;
    const scale = Math.min(1, limit / Math.max(source.width, source.height));
    surface.width = Math.max(1, Math.round(source.width * scale));
    surface.height = Math.max(1, Math.round(source.height * scale));
    const context = surface.getContext('2d', { alpha: false });
    if (!context) throw new Error(t('无法初始化画面采集'));
    if (grayscale) context.filter = 'grayscale(1)';
    return { surface, context, draw: () => context.drawImage(source, 0, 0, surface.width, surface.height) };
  }

  async function captureFrame(surface, request) {
    const mime = request.quality === 'compressed' ? 'image/jpeg' : 'image/png';
    const blob = await new Promise(resolve => surface.toBlob(resolve, mime, 0.72));
    if (!blob) throw new Error(t('截图编码失败'));
    return blob;
  }

  function captureVideo({ surface, draw }, request, signal) {
    const includeAudio = request.includeAudio === true;
    const formats = includeAudio ? ['video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9,opus']
      : ['video/webm;codecs=vp8', 'video/webm;codecs=vp9', 'video/webm'];
    const supported = formats.find(type => MediaRecorder.isTypeSupported(type));
    if (!supported) throw new Error(t(includeAudio ? '当前系统无法录制带音频的 WebM 视频' : '当前系统无法录制 WebM 视频'));
    const current = session;
    const sourceWidth = source.width;
    const sourceHeight = source.height;
    const low = request.quality === 'compressed';
    const fps = low ? 15 : 30;
    const stream = surface.captureStream(fps);
    let recorder;
    let audio;
    const release = () => {
      audio?.close();
      for (const track of stream.getTracks()) if (track !== audio?.track) track.stop();
    };
    const lostAudio = () => audio && audio.track.readyState !== 'live';
    try {
      if (includeAudio) {
        audio = current.playback?.record();
        if (!audio) throw new Error(t('请先在设备上打开『采集设备内部声音』并等待音频数据'));
        stream.addTrack(audio.track);
      }
      recorder = new MediaRecorder(stream, {
        mimeType: supported,
        videoBitsPerSecond: low ? 1_200_000 : 6_000_000,
        ...(includeAudio ? { audioBitsPerSecond: 128_000 } : {}),
      });
    } catch (error) {
      release();
      throw error;
    }

    return new Promise((resolve, reject) => {
      const chunks = [];
      let bytes = 0;
      let finished = false;
      let interval;
      let timeout;
      const complete = (error, blob) => {
        if (finished) return;
        finished = true;
        clearInterval(interval);
        clearTimeout(timeout);
        signal.removeEventListener('abort', onAbort);
        release();
        if (error) reject(error);
        else resolve(blob);
      };
      const abort = error => {
        if (recorder.state !== 'inactive') {
          try { recorder.stop(); } catch { /* Track cleanup also stops recording. */ }
        }
        complete(error);
      };
      const onAbort = () => abort(new Error(t('采集请求已取消')));

      recorder.addEventListener('dataavailable', event => {
        if (finished || !event.data.size) return;
        bytes += event.data.size;
        if (bytes > maxVideoBytes) {
          abort(new Error(t('录像过大，请缩短时长或使用压缩画质')));
          return;
        }
        chunks.push(event.data);
      });
      recorder.addEventListener('error', () => abort(new Error(t('录像编码失败'))));
      recorder.addEventListener('stop', () => {
        if (lostAudio()) complete(new Error(t('设备音频在录像期间中断')));
        else if (!bytes) complete(new Error(t('没有录制到投屏画面')));
        else complete(null, new Blob(chunks, { type: 'video/webm' }));
      });
      signal.addEventListener('abort', onAbort, { once: true });

      try {
        recorder.start(500);
        draw();
        interval = setInterval(() => {
          if (lostAudio()) {
            abort(new Error(t('设备音频在录像期间中断')));
          } else if (current !== session || !isAvailable() || source.width !== sourceWidth || source.height !== sourceHeight) {
            abort(new Error(t('投屏连接或画面尺寸在录像期间发生变化')));
          } else {
            draw();
          }
        }, 1000 / fps);
        timeout = setTimeout(() => {
          clearInterval(interval);
          if (recorder.state === 'recording') recorder.stop();
        }, request.durationSeconds * 1000);
      } catch (error) {
        abort(error);
      }
    });
  }

  tablet.captureRequest(async ({ id, request }) => {
    const controller = new AbortController();
    active.set(id, controller);
    try {
      if (!session || !isAvailable()) throw new Error(t('请先连接设备并等待投屏画面'));
      const { id: attempt, frameNumber, frameCapturedAt: capturedAt } = session;
      const metadata = { frameId: attempt + ':' + frameNumber, attempt, capturedAt };
      // Polling an idle stream should not allocate a canvas or copy pixels over IPC.
      if (request.kind === 'pixels' && request.afterFrameNumber !== undefined && frameNumber <= request.afterFrameNumber) {
        tablet.captureResult(id, { unchanged: true, ...metadata });
        return;
      }
      const drawing = surfaceFor(request);
      const { surface, context, draw } = drawing;
      draw();
      if (request.kind === 'pixels') {
        const pixels = context.getImageData(0, 0, surface.width, surface.height);
        tablet.captureResult(id, { data: new Uint8Array(pixels.data.buffer), mime: 'image/rgba',
          width: surface.width, height: surface.height, ...metadata });
        return;
      }
      if (request.kind === 'frame') {
        const viewport = hmtViewport.detectViewport(context.getImageData(0, 0, surface.width, surface.height));
        if (viewport) metadata.viewport = viewport;
      }
      const blob = request.kind === 'video'
        ? await captureVideo(drawing, request, controller.signal)
        : await captureFrame(surface, request);
      const data = new Uint8Array(await blob.arrayBuffer());
      if (!controller.signal.aborted) {
        tablet.captureResult(id, { data, mime: blob.type, width: surface.width, height: surface.height, ...metadata });
      }
    } catch (error) {
      if (!controller.signal.aborted) tablet.captureResult(id, { error: error.message });
    } finally {
      active.delete(id);
    }
  });

  tablet.captureCancel(id => active.get(id)?.abort());
})();
