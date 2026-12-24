'use strict';

const { openObs } = require('./obs-client.cjs');
const { visionError } = require('../../contracts/errors.cjs');

const media = 'ffmpeg_source';
const outputChecks = ['GetStreamStatus', 'GetRecordStatus', 'GetVirtualCamStatus', 'GetReplayBufferStatus'];
const required = ['GetCurrentProgramScene', 'GetInputKindList', 'GetInputList', 'GetInputSettings',
  'GetSceneItemList', 'CreateInput', 'CreateSceneItem', 'GetVideoSettings', 'SetSceneItemTransform', ...outputChecks];

async function checkOutput(client, request) {
  try {
    const { outputActive } = await client.request(request);
    return outputActive !== false;
  } catch (error) {
    // OBS returns InvalidResourceState when these optional outputs are unavailable.
    if (error.requestCode === 604 && ['GetVirtualCamStatus', 'GetReplayBufferStatus'].includes(request)) return false;
    throw error;
  }
}

// Probe and attach use the same checks. No application settings are read from
// disk. The password is only needed for the lifetime of the local handshake.
async function setupObs({ obsPort, password, signal, url, audio = false, attach, beforeAttach, open = openObs }) {
  let client;
  let writing = false;
  const result = { supported: false };
  try {
    client = await open({ obsPort, password, signal });
    const { availableRequests, obsVersion } = await client.request('GetVersion');
    if (typeof obsVersion === 'string') result.obsVersion = obsVersion.slice(0, 64);
    if (!Array.isArray(availableRequests) || !required.every(name => availableRequests.includes(name))) {
      return { ...result, state: 'unsupported' };
    }
    const { inputKinds } = await client.request('GetInputKindList');
    if (!inputKinds?.includes(media)) return { ...result, state: 'unsupported' };
    const scene = await client.request('GetCurrentProgramScene');
    const sceneName = scene.currentProgramSceneName ?? scene.sceneName;
    if (typeof sceneName !== 'string' || !sceneName) return { ...result, state: 'unsupported' };
    result.sceneName = sceneName;
    const suffix = ' (' + new URL(url).port + ')';
    const preferredName = 'Vibe Testing' + suffix;
    const { inputs } = await client.request('GetInputList');
    // Reuse an existing scene without renaming its source or adding a second stream.
    const existing = inputs.find(input => input.inputName === preferredName) ??
      inputs.find(input => input.inputName === 'FramePilot' + suffix);
    const inputName = existing?.inputName ?? preferredName;
    let reuse = false;
    if (existing) {
      // A name alone is never permission to reconfigure a user's source.
      if (existing.inputKind !== media) return { ...result, state: 'source_conflict' };
      const { inputSettings } = await client.request('GetInputSettings', { inputName });
      if (inputSettings?.input !== url || inputSettings.input_format !== 'mpegts' || inputSettings.is_local_file !== false) {
        return { ...result, state: 'source_conflict' };
      }
      const { sceneItems } = await client.request('GetSceneItemList', { sceneName });
      const item = sceneItems.find(item => item.sourceName === inputName);
      if (item && !item.sceneItemEnabled) return { ...result, state: 'source_conflict' };
      reuse = !!item;
    }
    const canvas = await client.request('GetVideoSettings');
    const active = await Promise.all(outputChecks.map(name => checkOutput(client, name)));
    if (active.some(Boolean)) return { ...result, state: 'busy' };
    if (!attach) return { ...result, supported: true, state: 'ready' };

    // Start sharing only after authentication, capability and collision checks.
    writing = true;
    await beforeAttach();
    signal?.throwIfAborted();
    if (!reuse) {
      const item = existing
        ? await client.request('CreateSceneItem', { sceneName, sourceName: inputName, sceneItemEnabled: true })
        : await client.request('CreateInput', {
          sceneName, inputName, inputKind: media, sceneItemEnabled: true,
          inputSettings: {
            is_local_file: false, input: url, input_format: 'mpegts', reconnect_delay_sec: 1,
            // A 32-byte probe can miss the audio stream before its first PES.
            ...(!audio && { ffmpeg_options: 'probesize=32 analyzeduration=1 fpsprobesize=0' }),
          },
        });
      // Apply bounds only to the new scene item. Preserve existing crops,
      // placement and visibility when the button is pressed again.
      if (canvas.baseWidth > 0 && canvas.baseHeight > 0 && Number.isInteger(item.sceneItemId)) {
        await client.request('SetSceneItemTransform', {
          sceneName, sceneItemId: item.sceneItemId,
          sceneItemTransform: {
            positionX: 0, positionY: 0, alignment: 5, boundsAlignment: 0,
            boundsType: 'OBS_BOUNDS_SCALE_INNER', boundsWidth: canvas.baseWidth, boundsHeight: canvas.baseHeight,
          },
        });
      }
    }
    return { ...result, supported: true, state: 'connected', inputName, created: !reuse };
  } catch (error) {
    if (signal?.aborted) throw visionError('CANCELLED', 'OBS 请求未完成，请先核对场景中的来源再重试。');
    if (error.code && !error.state) throw error;
    const known = ['unreachable', 'password_required', 'auth_failed', 'unsupported'];
    return { ...result, state: !writing && known.includes(error.state) ? error.state : 'failed' };
  } finally {
    client?.close();
  }
}

module.exports = { setupObs };
