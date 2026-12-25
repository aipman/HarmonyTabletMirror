'use strict';

const { randomUUID } = require('node:crypto');
const { visionError } = require('../../contracts/errors.cjs');

const maxViewsPerApp = 64;
const maxFeaturesPerView = 64;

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

function getOrCreateView(data, { appId, name, groupId, viewType, description }) {
  checkGroup(data, appId, groupId);
  const views = data.views.filter(view => view.appId === appId);
  const saved = views.find(view => view.name === name);
  if (saved) return saved;
  if (views.length >= maxViewsPerApp) throw visionError('LIMIT_REACHED', '该应用的视图数量已达上限');
  const view = { appId, name, viewId: randomUUID(), groupId: groupId ?? null, features: [] };
  if (viewType) view.viewType = viewType;
  if (description) view.description = description;
  data.views.push(view);
  return view;
}

function validateTransition(from, to, link) {
  if (!link.targetId) {
    if (link.fromState || link.expectTargetId || link.expectState || link.timeoutMs !== undefined) {
      throw visionError('INVALID_ARGUMENT', '只有指定 targetId 的跳转才能设置状态、预期按钮或超时');
    }
    return;
  }
  if (link.expectState && !link.expectTargetId) {
    throw visionError('INVALID_ARGUMENT', '指定 expectState 时必须同时指定 expectTargetId');
  }
  if (from === to && (!link.fromState || !link.expectState || link.targetId !== link.expectTargetId ||
      link.fromState === link.expectState)) {
    throw visionError('INVALID_ARGUMENT', '同页跳转需要指定同一按钮的不同起始和预期状态');
  }
  const required = (view, targetId, state) => view.features.some(item =>
    item.role === 'required' && item.targetId === targetId && (!state || item.state === state));
  if (!required(from) || !required(to)) {
    throw visionError('LINK_VIEW_NOT_READY', '可执行跳转的起点和终点均需有必要的页面特征');
  }
  if (!required(from, link.targetId, link.fromState) || (link.sameRowAs && !required(from, link.sameRowAs)) ||
      (link.expectTargetId && !required(to, link.expectTargetId, link.expectState))) {
    throw visionError('LINK_TARGET_NOT_READY', '跳转指定的按钮及状态需有必要特征');
  }
}

// A transition without a source state applies to every state of this target.
function sameLinkSlot(item, link) {
  return item.fromViewId === link.fromViewId && item.targetId === link.targetId &&
    (link.targetId ? (!item.fromState || !link.fromState || item.fromState === link.fromState)
      : item.toViewId === link.toViewId && item.action === link.action);
}

module.exports = {
  maxViewsPerApp, maxFeaturesPerView, validateTransition, sameLinkSlot, getGroup, checkGroup, getOrCreateView,
};
