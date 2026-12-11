'use strict';

const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { viewSchemas, visionError } = require('./view-contract.cjs');
const { algorithms } = require('./view-matching.cjs');

const frameLifetime = 5 * 60 * 1000;
const maxFrameBytes = 40 * 1024 * 1024;
const maxBatchBytes = 72 * 1024 * 1024;
const maxViewsPerApp = 64;
const maxFeaturesPerView = 64;

function signalCheck(signal) {
  if (signal?.aborted) throw visionError('CANCELLED', '视图操作已取消');
}

function createMatcher() {
  let worker;
  let finish;
  function run(operation, args, signal) {
    signalCheck(signal);
    if (finish) throw visionError('BUSY', '正在进行其他视图识别，请稍后重试');
    if (!worker) worker = new Worker(path.join(__dirname, 'view-worker.cjs'));
    const current = worker;
    current.ref();
    return new Promise((resolve, reject) => {
      function stop(error) {
        worker = undefined;
        void current.terminate();
        finish(error);
      }
      function onAbort() {
        stop(visionError('CANCELLED', '视图操作已取消'));
      }
      function onMessage({ error, value }) {
        if (error) finish(visionError(error.code, error.message));
        else finish(null, value);
      }
      function onError() {
        stop(visionError('MATCH_FAILED', '视图识别工作线程退出'));
      }
      const timeout = setTimeout(
        () => stop(visionError('BUDGET_EXCEEDED', '视图识别超时，请缩小搜索范围或减少样本')),
        operation === 'probe' ? 60_000 : 18_000,
      );
      finish = (error, value) => {
        clearTimeout(timeout);
        current.removeListener('message', onMessage);
        current.removeListener('error', onError);
        current.removeListener('exit', onError);
        signal?.removeEventListener('abort', onAbort);
        current.unref();
        finish = undefined;
        if (error) reject(error);
        else resolve(value);
      };
      current.once('message', onMessage);
      current.once('error', onError);
      current.once('exit', onError);
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        current.postMessage({ operation, args });
      } catch (error) {
        finish(error);
      }
    });
  }

  async function close() {
    if (!worker) return;
    const current = worker;
    worker = undefined;
    finish?.(visionError('CANCELLED', '视图操作已取消'));
    await current.terminate();
  }
  return { run, close };
}

function createViewService({ file, legacyFile, capture, isCurrent = () => true, onChanged, onRecognized }) {
  const references = new Map();
  const matcher = createMatcher();
  let database;
  let persistence;
  let writeTail = Promise.resolve();
  let closed = false;

  function store() {
    database ??= (file
      ? require('./view-store.cjs').openViewStore(file, legacyFile).then(backend => {
        persistence = backend;
        return backend.read();
      })
      : Promise.resolve({ views: [], links: [], groups: [] })
    ).catch(error => {
      if (error.code === 'STORE_VERSION') throw error;
      console.error('Unable to read the view library:', error.message);
      throw visionError('STORE_READ_FAILED', '无法读取本地视图库');
    });
    return database;
  }

  function update(change, signal) {
    const mutation = writeTail.then(async () => {
      signalCheck(signal);
      const data = structuredClone(await store());
      const value = change(data);
      signalCheck(signal);
      try {
        persistence?.save(data);
      } catch (error) {
        console.error('Unable to save the view library:', error.message);
        throw visionError('STORE_WRITE_FAILED', '无法保存本地视图库');
      }
      database = Promise.resolve(data);
      try {
        onChanged?.({ viewId: value?.viewId ?? value?.fromViewId });
      } catch (error) {
        console.error('Unable to notify view library listeners:', error.message);
      }
      return value;
    });
    writeTail = mutation.catch(() => {});
    return mutation;
  }

  function getView(data, id) {
    const view = data.views.find(item => item.viewId === id);
    if (!view) throw visionError('VIEW_NOT_FOUND', '找不到已登记的视图');
    return view;
  }

  function getFeature(data, id) {
    for (const view of data.views) {
      const feature = view.features.find(item => item.featureId === id);
      if (feature) return feature;
    }
    throw visionError('FEATURE_NOT_FOUND', '找不到已登记的特征');
  }

  function getGroup(data, groupId) {
    const group = data.groups.find(item => item.groupId === groupId);
    if (!group) throw visionError('GROUP_NOT_FOUND', '找不到视图组');
    return group;
  }

  function checkGroup(data, appId, groupId) {
    if (groupId && getGroup(data, groupId).appId !== appId) {
      throw visionError('INVALID_ARGUMENT', '视图和分组必须属于同一个应用');
    }
  }

  function publicFeature({ signature, ...feature }) {
    return feature;
  }

  function targetsFor(view) {
    const targets = new Map();
    for (const feature of view.features) {
      if (!feature.targetId) continue;
      if (!targets.has(feature.targetId)) targets.set(feature.targetId, []);
      targets.get(feature.targetId).push(feature);
    }
    return [...targets].map(([targetId, features]) => {
      const states = [...new Set(features.map(feature => feature.state).filter(Boolean))];
      const required = features.filter(feature => feature.role === 'required');
      if (required.length !== 1 || required[0].searchRegion) {
        return { targetId, states, ...(features.every(feature => feature.role === 'draft') ? { draft: true } : {}) };
      }
      const { region, aspect } = required[0];
      const { x, y, width, height } = region;
      return { targetId, states, aspect, region, point: { x: x + width / 2, y: y + height / 2 } };
    });
  }

  function describeView(view) {
    return { ...view, groupId: view.groupId ?? null, features: view.features.map(publicFeature), targets: targetsFor(view) };
  }

  function holdFrame(frame) {
    const now = Date.now();
    for (const [key, value] of references) {
      if (value.expiresAt <= now) references.delete(key);
    }
    if (!(frame.data instanceof Uint8Array) || frame.data.byteLength > maxFrameBytes) {
      throw visionError('INVALID_FRAME', '引用画面过大或无效');
    }
    const ref = 'frame:' + randomUUID();
    let bytes = frame.data.byteLength;
    for (const item of references.values()) bytes += item.frame.data.byteLength;
    for (const [key, value] of references) {
      if (bytes <= maxFrameBytes && references.size < 10) break;
      bytes -= value.frame.data.byteLength;
      references.delete(key);
    }
    references.set(ref, { frame: { ...frame, data: Uint8Array.from(frame.data) }, expiresAt: now + frameLifetime });
    return ref;
  }

  async function readFrame(ref, context) {
    signalCheck(context.signal);
    let frame;
    if (ref.startsWith('frame:') && !context.readFrame) {
      const item = references.get(ref);
      if (item && item.expiresAt > Date.now()) frame = item.frame;
      else references.delete(ref);
    } else {
      frame = await context.readFrame?.(ref);
    }
    if (!frame?.data?.byteLength) throw visionError('FRAME_EXPIRED', '画面引用已过期或不存在，请重新截图');
    signalCheck(context.signal);
    return frame;
  }

  async function loadFrames(refs, context) {
    const cache = new Map();
    let bytes = 0;
    let decodedBytes = 0;
    const frames = [];
    for (const ref of refs) {
      if (!cache.has(ref)) {
        const frame = await readFrame(ref, context);
        bytes += frame.data.byteLength;
        decodedBytes += frame.width * frame.height * 4;
        if (bytes > maxBatchBytes || decodedBytes > 160 * 1024 * 1024) {
          throw visionError('BUDGET_EXCEEDED', '样本画面过大，请减少样本或使用压缩画质');
        }
        cache.set(ref, frame);
      }
      frames.push(cache.get(ref));
    }
    return frames;
  }

  function viewsFor(data, appId, previousViewId) {
    const views = data.views.filter(view => view.appId === appId);
    const nearby = new Set(data.links.filter(link => link.fromViewId === previousViewId).map(link => link.toViewId));
    const priority = view => view.viewId === previousViewId ? 0 : nearby.has(view.viewId) ? 1 : 2;
    return views.sort((a, b) => priority(a) - priority(b));
  }

  async function live(operation, args, signal) {
    signalCheck(signal);
    const start = performance.now();
    const frame = await capture(signal);
    const { observed, ...result } = await matcher.run(operation, { ...args, frame }, signal);
    if (!isCurrent(frame)) throw visionError('SESSION_CHANGED', '投屏会话或画面方向已变化，请重新识别');
    const { frameId, capturedAt, width, height } = frame;
    const recognized = operation === 'recognize' ? result : observed;
    const view = args.views.find(item => item.viewId === recognized?.viewId);
    const viewType = view?.viewType ?? 'page';
    const metadata = view ? {
      viewName: view.name, viewType,
      ...(viewType === 'page' ? {} : { retryAfterMs: viewType === 'logo' ? 650 : 900 }),
    } : {};
    try {
      onRecognized?.({ status: recognized?.status, viewId: recognized?.viewId, bounds: recognized?.bounds,
        matchFeature: recognized?.matchFeature,
        frameId, capturedAt, ...metadata });
    }
    catch (error) { console.error('Unable to report the recognized view:', error.message); }
    return { frameId, capturedAt, width, height, ...result, ...(operation === 'recognize' ? metadata : {}),
      ...(result.reason === 'view_not_confirmed' ? { observed } : {}), elapsedMs: performance.now() - start };
  }

  const methods = {
    createView({ appId, name, groupId, viewType, description }, { signal }) {
      return update(data => {
        checkGroup(data, appId, groupId);
        const views = data.views.filter(view => view.appId === appId);
        const saved = views.find(view => view.name === name);
        if (saved) return describeView(saved);
        if (views.length >= maxViewsPerApp) throw visionError('LIMIT_REACHED', '该应用的视图数量已达上限');
        const view = { appId, name, viewId: randomUUID(), groupId: groupId ?? null, features: [] };
        if (viewType) view.viewType = viewType;
        if (description) view.description = description;
        data.views.push(view);
        return describeView(view);
      }, signal);
    },
    updateView({ viewId, viewType, description }, { signal }) {
      return update(data => {
        const view = getView(data, viewId);
        if (viewType !== undefined) view.viewType = viewType;
        if (description !== undefined) view.description = description;
        return describeView(view);
      }, signal);
    },
    async listViewLibrary() {
      const data = await store();
      const apps = new Map();
      const appFor = appId => {
        if (!apps.has(appId)) apps.set(appId, { appId, groups: [], views: [] });
        return apps.get(appId);
      };
      for (const { appId, groupId, name } of data.groups) appFor(appId).groups.push({ groupId, name });
      for (const view of data.views) {
        const { appId, viewId, name, groupId, viewType, description } = view;
        appFor(appId).views.push({ viewId, name, groupId: groupId ?? null, targets: targetsFor(view),
          ...(viewType ? { viewType } : {}), ...(description ? { description } : {}) });
      }
      return { apps: [...apps.values()] };
    },
    async getViewDetails({ viewId }) {
      const data = await store();
      const view = getView(data, viewId);
      return {
        view: describeView(view),
        links: data.links.filter(link => link.fromViewId === viewId || link.toViewId === viewId),
      };
    },
    createViewGroup({ appId, name }, { signal }) {
      return update(data => {
        const groups = data.groups.filter(group => group.appId === appId);
        const existing = groups.find(group => group.name === name);
        if (existing) return existing;
        if (groups.length >= maxViewsPerApp) throw visionError('LIMIT_REACHED', '该应用的视图组数量已达上限');
        const group = { appId, groupId: randomUUID(), name };
        data.groups.push(group);
        return group;
      }, signal);
    },
    renameViewGroup({ groupId, name }, { signal }) {
      return update(data => {
        const group = getGroup(data, groupId);
        if (data.groups.some(item => item.groupId !== groupId && item.appId === group.appId && item.name === name)) {
          throw visionError('GROUP_NAME_EXISTS', '该应用已有同名视图组');
        }
        group.name = name;
        return group;
      }, signal);
    },
    removeViewGroup({ groupId }, { signal }) {
      return update(data => {
        getGroup(data, groupId);
        data.groups = data.groups.filter(group => group.groupId !== groupId);
        for (const view of data.views) {
          if (view.groupId === groupId) view.groupId = null;
        }
        return { groupId };
      }, signal);
    },
    moveView({ viewId, groupId }, { signal }) {
      return update(data => {
        const view = getView(data, viewId);
        checkGroup(data, view.appId, groupId);
        view.groupId = groupId;
        return describeView(view);
      }, signal);
    },
    async listViews({ appId }) {
      const data = await store();
      const views = viewsFor(data, appId);
      const ids = new Set(views.map(view => view.viewId));
      return { views: views.map(describeView), links: data.links.filter(link => ids.has(link.fromViewId)) };
    },
    linkViews(args, { signal }) {
      return update(data => {
        if (getView(data, args.fromViewId).appId !== getView(data, args.toViewId).appId) {
          throw visionError('INVALID_ARGUMENT', '跳转关系的两个视图必须属于同一个应用');
        }
        if (!data.links.some(item => item.fromViewId === args.fromViewId && item.toViewId === args.toViewId && item.action === args.action)) {
          data.links.push(args);
        }
        return args;
      }, signal);
    },
    listFeatureAlgorithms() {
      return { algorithms };
    },
    async createViewFeature({ viewId, frameRef, sampleFrameRefs, feature }, context) {
      getView(await store(), viewId);
      const [frame, ...samples] = await loadFrames([frameRef, ...sampleFrameRefs], context);
      if (samples.some(sample => sample.sessionId !== frame.sessionId)) {
        throw visionError('SESSION_CHANGED', '参考样本必须来自同一次投屏会话');
      }
      const prepared = await matcher.run('extract', { frame, samples, feature }, context.signal);
      const saved = await update(data => {
        const view = getView(data, viewId);
        if (view.features.length >= maxFeaturesPerView) throw visionError('LIMIT_REACHED', '该视图的特征数量已达上限');
        const item = { ...prepared.feature, featureId: randomUUID() };
        view.features.push(item);
        return { viewId, ...publicFeature(item) };
      }, context.signal);
      return { ...saved, ...(prepared.preview ? { preview: prepared.preview } : {}) };
    },
    async testViewFeature({ featureId, frameRef }, context) {
      const feature = getFeature(await store(), featureId);
      const [frame] = await loadFrames([frameRef], context);
      return { featureId, frameId: frame.frameId, kind: feature.kind, threshold: feature.params.threshold,
        ...await matcher.run('test', { frame, feature }, context.signal) };
    },
    setViewFeatureRole({ featureId, role }, { signal }) {
      return update(data => {
        const feature = getFeature(data, featureId);
        feature.role = role;
        return publicFeature(feature);
      }, signal);
    },
    async probeViewFeatures(args, context) {
      const [frame, ...rest] = await loadFrames([args.frameRef, ...args.sampleFrameRefs, ...args.samples.map(sample => sample.frameRef)], context);
      const references = rest.slice(0, args.sampleFrameRefs.length);
      if (references.some(sample => sample.sessionId !== frame.sessionId)) {
        throw visionError('SESSION_CHANGED', '参考样本必须来自同一次投屏会话');
      }
      const samples = args.samples.map((sample, i) => ({ expected: sample.expected, frame: rest[references.length + i] }));
      return matcher.run('probe', { frame, references, samples, features: args.features }, context.signal);
    },
    async recognizeView({ appId, previousViewId, diagnostics }, { signal }) {
      return live('recognize', { views: viewsFor(await store(), appId, previousViewId), diagnostics }, signal);
    },
    async locateViewTarget({ viewId, targetId, sameRowAs }, { signal }) {
      const data = await store();
      const view = getView(data, viewId);
      const result = await live('locate', { views: viewsFor(data, view.appId, viewId), viewId, targetId, sameRowAs }, signal);
      return { ...result, viewId, targetId };
    },
  };

  async function call(name, args, context = {}) {
    if (closed) throw visionError('CANCELLED', '视图操作已取消');
    signalCheck(context.signal);
    if (!Object.hasOwn(viewSchemas, name)) throw visionError('INVALID_ARGUMENT', '未知视图操作');
    const parsed = viewSchemas[name].safeParse(args);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw visionError('INVALID_ARGUMENT', '无效视图参数 · ' + issue.path.join('.') + ' · ' + issue.message);
    }
    return methods[name](parsed.data, context);
  }

  async function close() {
    closed = true;
    await matcher.close();
    await writeTail;
    await database?.catch(() => {});
    persistence?.close();
    references.clear();
  }

  return { call, close, holdFrame };
}

module.exports = { createViewService };
