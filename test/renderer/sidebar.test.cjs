'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');

const read = name => readFileSync(require.resolve('../../desktop/renderer/' + name), 'utf8');

function workspace() {
  const events = [];
  const nodes = new Map();
  const tabs = [];
  let focused;
  for (const [tag, id] of read('index.html').matchAll(/<[^>]* id="([^"]+)"[^>]*>/g)) {
    const node = {
      id, hidden: /\shidden\b/.test(tag), dataset: {},
      getAttribute(key) { return this[key] ?? tag.match(new RegExp(key + '="([^"]+)"'))?.[1]; },
      setAttribute(key, value) { this[key] = value; },
      addEventListener(type, fn) { this[type] = fn; },
      dispatchEvent({ type }) { events.push([id, type, this.hidden]); },
      focus() { focused = this.id; },
    };
    nodes.set(id, node);
    if (/ role="tab"/.test(tag)) {
      node.dataset.sidebar = node.getAttribute('data-sidebar');
      tabs.push(node);
    }
  }
  const get = id => nodes.get(id);
  const sidebar = runInNewContext(read('sidebar.js') + '\nsidebar;', {
    Event, document: { getElementById: get, querySelectorAll: () => tabs },
  });
  const selected = () => tabs.filter(tab => tab.getAttribute('aria-selected') === 'true').map(tab => tab.id);
  const press = (tab, key) => get(tab).keydown({ key, preventDefault() {} });
  return { sidebar, get, tabs, selected, events, press, focused: () => focused };
}

test('one collapsible workspace hosts the four editors and dispatches events after visibility changes', () => {
  const { sidebar, tabs, get, events, selected, focused } = workspace();
  assert.deepEqual(tabs.map(tab => tab.dataset.sidebar), ['cases', 'views', 'steps', 'activity']);
  assert.deepEqual(selected(), ['view-library-open']);
  for (const tab of tabs) {
    assert.ok(tab.title);
    assert.equal(get(tab.getAttribute('aria-controls')).role, 'tabpanel');
  }
  get('sequence-open').click();
  assert.deepEqual(selected(), ['sequence-open']);
  assert.deepEqual(events, [['view-library', 'sidebar-hide', true], ['sequence-panel', 'sidebar-show', false]]);
  sidebar.show('steps');
  assert.equal(events.length, 2);
  get('sequence-open').click();
  assert.deepEqual(selected(), []);
  assert.equal(get('workspace-sidebar').hidden, true);
  assert.equal(get('view-splitter').hidden, true);
  assert.equal(focused(), 'sequence-open');
  assert.equal(get('sequence-open').tabIndex, 0);
  sidebar.show('cases');
  assert.deepEqual(selected(), ['test-case-open']);
  assert.equal(get('workspace-sidebar').hidden, false);
  assert.equal(get('view-splitter').hidden, false);
  assert.equal(get('test-case-panel').hidden, false);
});

test('arrow and boundary keys move the single focus stop and Escape returns to the collapsed tab', () => {
  const { get, selected, focused, press, tabs } = workspace();
  press('view-library-open', 'ArrowUp');
  assert.equal(focused(), 'test-case-open');
  press('test-case-open', 'ArrowUp');
  assert.equal(focused(), 'activity-open');
  assert.deepEqual(selected(), ['activity-open']);
  press('activity-open', 'ArrowDown');
  assert.equal(focused(), 'test-case-open');
  press('test-case-open', 'End');
  assert.equal(focused(), 'activity-open');
  press('activity-open', 'Home');
  assert.equal(focused(), 'test-case-open');
  press('test-case-open', 'Escape');
  assert.equal(get('workspace-sidebar').hidden, true);
  assert.deepEqual(tabs.map(tab => tab.tabIndex), [0, -1, -1, -1]);
});
