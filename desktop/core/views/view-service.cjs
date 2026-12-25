'use strict';

const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { viewSchemas } = require('../../contracts/view-contract.cjs');
const { visionError, signalCheck } = require('../../contracts/errors.cjs');
const { algorithms, defaultSearchMode } = require('../vision/view-matching.cjs');
const { createMatcher } = require('../vision/view-worker-client.cjs');
const { maxViewsPerApp, maxFeaturesPerView, validateTransition, sameLinkSlot } = require('./view-rules.cjs');
const { createAutomation } = require('./view-automation.cjs');
const { createFrameAssertionRunner } = require('./frame-assertion-runner.cjs');
const { createFrameContext } = require('../vision/frame-context.cjs');

const frameLifetime = 5 * 60 * 1000;
const maxFrameBytes = 40 * 1024 * 1024;
const maxBatchBytes = 72 * 1024 * 1024;

function createViewService({ file, legacyFile, capture, withInput, isCurrent = () => true, onChanged, onRecognized,
  plugins, currentSession, resourcesPath }) {
  const references = new Map();
  let sampleStore;
  function localSamples() {
    sampleStore ??= require('./view-samples.cjs').createSampleStore(
      file && path.join(path.dirname(file), 'private', path.basename(file) + '.samples.sqlite'));
    return sampleStore;
  }
  const features = plugins?.features ?? [];
  const matcher = createMatcher(features);
  // A slow OCR preview must not occupy the live recognition worker during a test.
  const inspector = createMatcher(features);
  const frames = createFrameContext({ providers: plugins?.enrichers, currentSession, resourcesPath, isCurrent });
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

  function serialized(signal, operation) {
    const mutation = writeTail.then(async () => {
      signalCheck(signal);
      return operation(await store());
    });
    writeTail = mutation.catch(() => {});
    return mutation;
  }

  async function snapshotOperation(operation) {
    if (!persistence) throw visionError('SNAPSHOT_UNAVAILABLE', '快照需要本地 SQLite 视图库');
    try {
      return await operation(persistence);
    } catch (error) {
      if (error.code?.startsWith('SNAPSHOT_')) throw error;
      throw visionError('SNAPSHOT_FAILED', '快照操作失败，请检查本机存储空间和文件权限');
    }
  }

  function update(change, signal) {
    return serialized(signal, async current => {
      const data = structuredClone(current);
      const value = await change(data);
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

  function featureOwner(data, feature) {
    return data.views.find(view => view.features.includes(feature));
  }

  function validateLink(data, link) {
    const from = getView(data, link.fromViewId);
    const to = getView(data, link.toViewId);
    validateTransition(from, to, link);
  }

  function checkFeatureLinks(data, view) {
    for (const link of data.links) {
      if (!link.targetId || (link.fromViewId !== view.viewId && link.toViewId !== view.viewId)) continue;
      try {
        validateLink(data, link);
      } catch (error) {
        if (!['LINK_VIEW_NOT_READY', 'LINK_TARGET_NOT_READY'].includes(error.code)) throw error;
        throw visionError('FEATURE_IN_USE', '该特征被可执行跳转使用，请先补充必要特征或解除关联');
      }
    }
  }

  function variantRoot(view, feature) {
    const base = view.features.find(item => item.featureId === feature.variantOf);
    if (!base || base.targetId !== feature.targetId || base.state !== feature.state) {
      throw visionError('INVALID_ARGUMENT', '不同外观必须属于同一视图、按钮和状态');
    }
    return base.variantOf ?? base.featureId;
  }

  function editFeature({ featureId, role, targetId, state, params, searchRegion }, { signal }) {
    return update(data => {
      const item = getFeature(data, featureId);
      const view = featureOwner(data, item);
      const root = item.variantOf ?? featureId;
      for (const other of view.features) {
        if ((other.variantOf ?? other.featureId) !== root) continue;
        if (targetId === null) {
          delete other.targetId;
          delete other.state;
        } else if (targetId !== undefined) other.targetId = targetId;
        if (state === null) delete other.state;
        else if (state !== undefined) other.state = state;
      }
      if (role) item.role = role;
      if (searchRegion === null) delete item.searchRegion;
      else if (searchRegion) item.searchRegion = searchRegion;
      const schema = viewSchemas.createViewFeature.shape.feature;
      const parsed = schema.safeParse({
        kind: item.kind, region: item.region, searchRegion: item.searchRegion, role: item.role,
        targetId: item.targetId, state: item.state, params: { ...item.params, ...params },
      });
      if (!parsed.success) throw visionError('INVALID_ARGUMENT', parsed.error.issues[0].message);
      // These settings affected the saved points during extraction. Never reinterpret stale data.
      if ((params?.edgeThreshold !== undefined && params.edgeThreshold !== item.params.edgeThreshold) ||
          (params?.colorWeight > 0 && !(item.signature?.points?.[0]?.length >= 5))) {
        throw visionError('REEXTRACTION_REQUIRED', '该参数需要从截图重新提取特征');
      }
      item.params = parsed.data.params;
      if (params?.color) item.signature = [...Buffer.from(params.color.slice(1), 'hex')];
      checkFeatureLinks(data, view);
      return publicFeature(item);
    }, signal);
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
    return { ...feature, params: { searchMode: defaultSearchMode(feature), ...feature.params } };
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
      const { region, aspect, viewport } = required[0];
      const { x, y, width, height } = region;
      return { targetId, states, aspect, region, ...(viewport ? { viewport } : {}),
        point: { x: x + width / 2, y: y + height / 2 } };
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
    const views = data.views.filter(view => appId === undefined || view.appId === appId);
    const nearby = new Set(data.links.filter(link => link.fromViewId === previousViewId).map(link => link.toViewId));
    const priority = view => view.viewId === previousViewId ? 0 : nearby.has(view.viewId) ? 1 : 2;
    return views.sort((a, b) => priority(a) - priority(b));
  }

  async function live(operation, args, signal, suppliedFrame, enrichment) {
    signalCheck(signal);
    const start = performance.now();
    const frame = suppliedFrame ?? await capture(signal);
    const { observed, ...result } = await matcher.run(operation, { ...args, frame }, signal);
    if (enrichment) await frames.enrich({ ...enrichment, frame, result, views: args.views, signal });
    if (!isCurrent(frame)) throw visionError('SESSION_CHANGED', '投屏会话或画面方向已变化，请重新识别');
    const { frameId, capturedAt, width, height } = frame;
    const recognized = operation === 'recognize' ? result : observed;
    const viewsById = new Map(args.views.map(view => [view.viewId, view]));
    const metadataFor = viewId => {
      const view = viewsById.get(viewId);
      if (!view) return {};
      const viewType = view.viewType ?? 'page';
      return {
        appId: view.appId, viewName: view.name, viewType, description: view.description ?? '',
        ...(viewType === 'page' ? {} : { retryAfterMs: viewType === 'logo' ? 650 : 900 }),
      };
    };
    const metadata = metadataFor(recognized?.viewId);
    const matches = recognized?.matches?.map(match => ({ ...match, ...metadataFor(match.viewId) }));
    try {
      onRecognized?.({ status: recognized?.status, viewId: recognized?.viewId, bounds: recognized?.bounds,
        matchFeature: recognized?.matchFeature,
        frameId, capturedAt, ...metadata, ...(matches ? { matches } : {}),
        ...(result.scope ? { scope: result.scope } : {}) });
    }
    catch (error) { console.error('Unable to report the recognized view:', error.message); }
    return { frameId, capturedAt, width, height, ...result, ...(operation === 'recognize' ? { ...metadata, matches } : {}),
      ...(suppliedFrame && observed ? { observed: { ...observed, ...metadata, matches } }
        : result.reason === 'view_not_confirmed' ? { observed } : {}), elapsedMs: performance.now() - start };
  }

  const automation = createAutomation({ store, validateLink, withInput, isCurrent, capture, live, holdFrame });

  const methods = {
    listPlugins: () => plugins.list(),
    installPlugin: (args, { signal }) => plugins.install(args, signal),
    setPluginEnabled: (args, { signal }) => plugins.enable(args, signal),
    removePlugin: (args, { signal }) => plugins.remove(args, signal),
    createLibrarySnapshot({ label }, { signal }) {
      return serialized(signal, data => snapshotOperation(store => store.createSnapshot(data, label)));
    },
    listLibrarySnapshots(args, { signal }) {
      return serialized(signal, () => snapshotOperation(async store => ({ snapshots: await store.listSnapshots() })));
    },
    snapshotFile({ snapshotId }, { signal }) {
      return serialized(signal, () => snapshotOperation(store => store.snapshotFile(snapshotId)));
    },
    restoreLibrarySnapshot({ snapshotId }, { signal }) {
      return update(data => snapshotOperation(async store => {
        const restored = await store.loadSnapshot(snapshotId);
        const backup = await store.createSnapshot(data, undefined, true);
        Object.assign(data, restored);
        return {
          snapshotId, backupSnapshotId: backup.snapshotId, viewCount: data.views.length,
          featureCount: data.views.reduce((n, view) => n + view.features.length, 0), linkCount: data.links.length,
        };
      }), signal);
    },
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
    updateView({ viewId, name, viewType, description }, { signal }) {
      return update(data => {
        const view = getView(data, viewId);
        if (name !== undefined) {
          if (data.views.some(other => other !== view && other.appId === view.appId && other.name === name)) {
            throw visionError('VIEW_NAME_EXISTS', '该应用已有同名视图');
          }
          view.name = name;
        }
        if (viewType !== undefined) view.viewType = viewType;
        if (description !== undefined) view.description = description;
        return describeView(view);
      }, signal);
    },
    removeView({ viewId }, { signal }) {
      return update(data => {
        const view = getView(data, viewId);
        const before = data.links.length;
        data.links = data.links.filter(link => link.fromViewId !== viewId && link.toViewId !== viewId);
        data.views = data.views.filter(item => item !== view);
        return { viewId, removedFeatures: view.features.length, removedLinks: before - data.links.length };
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
        links: data.links.filter(link => link.fromViewId === viewId || link.toViewId === viewId).map(link => ({ ...link })),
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
      return { views: views.map(describeView), links: data.links.filter(link => ids.has(link.fromViewId)).map(link => ({ ...link })) };
    },
    linkViews(args, { signal }) {
      return update(data => {
        validateLink(data, args);
        const existing = data.links.find(item => sameLinkSlot(item, args));
        if (existing) {
          if (existing.fromState !== args.fromState || existing.toViewId !== args.toViewId ||
              existing.expectTargetId !== args.expectTargetId || existing.expectState !== args.expectState) {
            throw visionError('LINK_CONFLICT', '该按钮的起始状态已有其他跳转，请先解除冲突的关联');
          }
          if (args.action !== undefined) existing.action = args.action;
          if (args.timeoutMs !== undefined) existing.timeoutMs = args.timeoutMs;
          return { ...existing };
        }
        const link = { ...args, linkId: randomUUID() };
        if (link.targetId) link.timeoutMs ??= 3000;
        data.links.push(link);
        return { ...link };
      }, signal);
    },
    unlinkViews({ linkId }, { signal }) {
      return update(data => {
        const link = data.links.find(item => item.linkId === linkId);
        if (!link) throw visionError('LINK_NOT_FOUND', '找不到已登记的跳转');
        data.links = data.links.filter(item => item !== link);
        return { linkId, fromViewId: link.fromViewId, toViewId: link.toViewId };
      }, signal);
    },
    listFeatureAlgorithms() {
      const extra = features.map(({ id, name, algorithm }) => ({ kind: id, name, algorithmId: id, ...algorithm }));
      return { algorithms: [...algorithms, ...extra], ...(plugins && { plugins: plugins.list() }) };
    },
    async addViewFeatureVariant({ featureId, frameRef, sampleFrameRefs, region, searchRegion, params }, context) {
      const data = await store();
      const base = getFeature(data, featureId);
      const { viewId } = featureOwner(data, base);
      const { kind, role, targetId, state } = base;
      // Color samples belong to the old theme. Infer the new color unless explicitly supplied.
      const { color, ...settings } = publicFeature(base).params;
      const feature = {
        variantOf: base.variantOf ?? featureId, kind, role, targetId, state,
        region: region ?? base.region, searchRegion: searchRegion ?? (region ? undefined : base.searchRegion),
        params: { ...settings, ...params },
      };
      const referenceLayout = region || searchRegion ? undefined : { aspect: base.aspect, viewport: base.viewport };
      return call('createViewFeature', { viewId, frameRef, sampleFrameRefs, feature }, { ...context, referenceLayout });
    },
    async createViewFeature({ viewId, frameRef, sampleFrameRefs, feature }, context) {
      const owner = getView(await store(), viewId);
      if (feature.variantOf) feature.variantOf = variantRoot(owner, feature);
      const [frame, ...samples] = await loadFrames([frameRef, ...sampleFrameRefs], context);
      if (samples.some(sample => sample.sessionId !== frame.sessionId)) {
        throw visionError('SESSION_CHANGED', '参考样本必须来自同一次投屏会话');
      }
      const prepared = await matcher.run('extract', { frame, samples, feature, referenceLayout: context.referenceLayout }, context.signal);
      const saved = await update(data => {
        const view = getView(data, viewId);
        if (view.features.length >= maxFeaturesPerView) throw visionError('LIMIT_REACHED', '该视图的特征数量已达上限');
        const item = { ...prepared.feature, featureId: randomUUID() };
        // The root can be edited or removed while the worker is extracting the new appearance.
        if (item.variantOf) item.variantOf = variantRoot(view, item);
        view.features.push(item);
        return { viewId, ...publicFeature(item) };
      }, context.signal);
      return { ...saved, ...(prepared.preview ? { preview: prepared.preview } : {}) };
    },
    async inspectViewFeature({ featureId, referenceOnly }, { signal }) {
      const data = await store();
      const feature = getFeature(data, featureId);
      const frame = referenceOnly ? null : await capture(signal);
      const result = await inspector.run('inspect', { feature, frame }, signal);
      signalCheck(signal);
      if (frame && !isCurrent(frame)) throw visionError('SESSION_CHANGED', '投屏会话或画面方向已变化，请重新识别');
      if (data !== await store()) throw visionError('LIBRARY_CHANGED', '视图库已更新，请重试');
      return { featureId, kind: feature.kind, threshold: feature.params.threshold, ...result,
        ...(frame && { frameId: frame.frameId, capturedAt: frame.capturedAt, width: frame.width, height: frame.height }) };
    },
    async testViewFeature({ featureId, frameRef, searchMode }, context) {
      const feature = getFeature(await store(), featureId);
      const [frame] = await loadFrames([frameRef], context);
      return { featureId, frameId: frame.frameId, kind: feature.kind, threshold: feature.params.threshold,
        ...await matcher.run('test', { frame, feature, searchMode }, context.signal) };
    },
    setViewFeatureRole: editFeature,
    updateViewFeature: editFeature,
    removeViewFeature({ featureId }, { signal }) {
      return update(data => {
        const item = getFeature(data, featureId);
        const view = featureOwner(data, item);
        view.features = view.features.filter(other => other !== item);
        const [next, ...rest] = view.features.filter(other => other.variantOf === featureId);
        if (next) {
          delete next.variantOf;
          for (const other of rest) other.variantOf = next.featureId;
        }
        checkFeatureLinks(data, view);
        return { viewId: view.viewId, featureId, ...(next ? { promotedFeatureId: next.featureId } : {}) };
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
    async recognizeView({ appId, previousViewId, diagnostics, searchMode, mode, expectedViewId,
      plugins: ids, pluginOptions }, { signal, verifyExpected }) {
      const selected = frames.select(ids, pluginOptions);
      const data = await store();
      const views = viewsFor(data, appId, previousViewId);
      if ((mode === 'expected' || expectedViewId) && !views.some(view => view.viewId === expectedViewId)) {
        throw visionError('INVALID_ARGUMENT', '请指定当前范围内的预期视图');
      }
      return live('recognize', { views, diagnostics, searchMode, mode, expectedViewId, verifyExpected }, signal, undefined,
        selected.length || ids ? { selected, options: pluginOptions } : undefined);
    },
    async locateViewTarget({ viewId, targetId, sameRowAs, searchMode, mode }, { signal }) {
      const data = await store();
      const view = getView(data, viewId);
      const result = await live('locate', { views: viewsFor(data, view.appId, viewId), viewId, targetId,
        sameRowAs, searchMode, mode, expectedViewId: viewId }, signal);
      return { ...result, viewId, targetId };
    },
    executeStep: (args, context) => automation.run('executeStep', args, context),
    runTest: (args, context) => automation.run('runTest', args, context),
    navigateToView: (args, context) => automation.run('navigateToView', args, context),
    async saveViewSample({ frameRef, expectedViewId, label }, context) {
      if (expectedViewId) getView(await store(), expectedViewId);
      const frame = await readFrame(frameRef, context);
      return localSamples().save(frame, { expectedViewId, label });
    },
    async listViewSamples() {
      const ids = new Set((await store()).views.map(view => view.viewId));
      const samples = await localSamples().list();
      return { samples: samples.sort((a, b) => b.createdAt - a.createdAt).map(sample =>
        sample.expectedViewId && !ids.has(sample.expectedViewId) ? { ...sample, expectedMissing: true } : sample) };
    },
    async previewViewSample({ sampleId }) {
      const { frame } = await localSamples().get(sampleId);
      const { data, mime } = await require('../vision/view-pixels.cjs').encodedFrame(frame);
      return { width: frame.width, height: frame.height, url: 'data:' + mime + ';base64,' + data.toString('base64') };
    },
    async labelViewSample({ sampleId, expectedViewId, label }) {
      if (expectedViewId) getView(await store(), expectedViewId);
      return localSamples().label(sampleId, { expectedViewId, label });
    },
    removeViewSample: ({ sampleId }) => localSamples().remove(sampleId),
    async replayViewSamples({ appId, samples }, context) {
      const views = viewsFor(await store(), appId);
      const counts = { correct: 0, wrong: 0, missed: 0, ambiguous: 0 };
      const results = [];
      for (const [index, item] of samples.entries()) {
        signalCheck(context.signal);
        const { sample: { expectedViewId }, frame } = item.sampleId
          ? await localSamples().get(item.sampleId)
          : { sample: item, frame: await readFrame(item.frameRef, context) };
        if (expectedViewId && !views.some(view => view.viewId === expectedViewId)) {
          throw visionError('INVALID_ARGUMENT', '请指定当前范围内的预期视图');
        }
        const { status, viewId, matches, candidates, needsReview } = await matcher.run('recognize', {
          frame, views, mode: 'exhaustive',
        }, context.signal);
        const verdict = status === 'ambiguous' ? 'ambiguous' : (viewId ?? null) === expectedViewId ? 'correct'
          : viewId ? 'wrong' : 'missed';
        counts[verdict]++;
        results.push({ index, frameId: frame.frameId, expectedViewId, verdict, viewId, needsReview, candidates,
          matches: matches.map(({ viewId, similarity }) => ({ viewId, similarity })) });
      }
      return { counts, results };
    },
  };

  async function call(name, args, context = {}) {
    if (closed) throw visionError('CANCELLED', '视图操作已取消');
    signalCheck(context.signal);
    if (!Object.hasOwn(viewSchemas, name)) throw visionError('INVALID_ARGUMENT', '未知视图操作');
    if (!plugins && ['installPlugin', 'listPlugins', 'removePlugin', 'setPluginEnabled'].includes(name)) {
      throw visionError('PLUGIN_UNAVAILABLE', '当前服务未配置插件目录');
    }
    const parsed = viewSchemas[name].safeParse(args);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw visionError('INVALID_ARGUMENT', '无效视图参数 · ' + issue.path.join('.') + ' · ' + issue.message);
    }
    return methods[name](parsed.data, context);
  }

  async function close() {
    closed = true;
    automation.stop();
    await Promise.all([matcher.close(), inspector.close(), frames.close()]);
    await sampleStore?.close();
    await writeTail;
    await database?.catch(() => {});
    persistence?.close();
    references.clear();
  }

  // Let callers validate references before sending any input, without exposing
  // the mutable library or duplicating its executable link rules.
  async function automationReferences() {
    const data = await store();
    return {
      hasView: id => data.views.some(view => view.viewId === id),
      checkLink(id) {
        const link = data.links.find(item => item.linkId === id);
        if (!link?.targetId) throw visionError('LINK_NOT_EXECUTABLE', '找不到可执行的视图跳转');
        validateLink(data, link);
      },
      isCurrent: async () => data === await store(),
    };
  }

  // The transfer callback runs synchronously while holding the same queue
  // as view edits. Publish the new cache only after both stores committed.
  function transferLibrary(signal, operation) {
    if (closed) throw visionError('CANCELLED', '视图操作已取消');
    return serialized(signal, current => {
      const { result, next } = operation(current);
      if (next) {
        database = Promise.resolve(next);
        try { onChanged?.({}); }
        catch (error) { console.error('Unable to notify view library listeners:', error.message); }
      }
      return result;
    });
  }

  const assertFrame = createFrameAssertionRunner({ capture, matcher, isCurrent, holdFrame });
  return { call, close, holdFrame, automationReferences, assertFrame, transferLibrary };
}

module.exports = { createViewService };
