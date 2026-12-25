'use strict';

// A draft is plain text plus stable selection IDs. Never parse a reference from
// pasted text or a label. Only the local selection store can create an atom.
function createAgentInput(input, { changed, send, enqueue, stop }) {
  const mime = 'application/x-vibe-testing-reference';
  const tokens = () => Array.from(input.querySelectorAll('.agent-inline-reference'));
  const idOf = token => Number(token.dataset.referenceId);
  let references = new Map();
  let attached = new Set();
  let caret;
  let armed;
  let dragging;

  function compact(parts) {
    return parts.some(part => typeof part === 'number') ? parts : parts.join('');
  }

  function prune(draft) {
    if (typeof draft === 'string') return draft;
    return compact(draft.filter(part => typeof part === 'string' || references.has(part)));
  }

  function snapshot() {
    const parts = [];
    // Chromium uses text newlines in plaintext-only mode, but multiline
    // insertions can also leave block wrappers and a trailing placeholder BR.
    function visit(parent) {
      for (const node of parent.childNodes) {
        if (node.nodeType === 3) parts.push(node.data);
        else if (node.dataset.referenceId) parts.push(idOf(node));
        else if (node.tagName === 'BR') {
          if (node.nextSibling) parts.push('\n');
        } else {
          if (node.previousSibling && node.tagName === 'DIV') parts.push('\n');
          visit(node);
          if (node.tagName === 'DIV' && node.nextSibling && node.nextSibling.tagName !== 'DIV') parts.push('\n');
        }
      }
    }
    visit(input);
    return compact(parts);
  }

  function text(draft, include) {
    if (typeof draft === 'string') return draft;
    return draft.map(part => {
      if (typeof part === 'string') return part;
      const entry = include && references.get(part);
      return entry ? '【' + entry.name + '】' : '';
    }).join('');
  }

  function updateToken(token, entry) {
    token.dataset.referenceId = String(entry.id);
    token.title = entry.name;
    const label = '【' + entry.name + '】';
    if (token.textContent !== label) token.textContent = label;
  }

  function createToken(entry) {
    const token = document.createElement('span');
    token.className = 'agent-inline-reference';
    token.contentEditable = 'false';
    token.draggable = true;
    updateToken(token, entry);
    token.ondragstart = event => startDrag(event, entry.id, 'move');
    token.ondragend = stopDrag;
    return token;
  }

  function disarm() {
    if (armed) delete armed.dataset.selected;
    armed = null;
  }

  function measure() {
    const draft = snapshot();
    attached = new Set(Array.isArray(draft) ? draft.filter(id => typeof id === 'number') : []);
    input.toggleAttribute('data-empty', !draft);
    return draft;
  }

  function restore(value) {
    disarm();
    caret = null;
    const draft = prune(value);
    const parts = Array.isArray(draft) ? draft : [draft];
    input.replaceChildren(...parts.filter(Boolean)
      .map(part => typeof part === 'string' ? document.createTextNode(part) : createToken(references.get(part))));
    return measure();
  }

  // Keep a plain-text property for programmatic prompts. Assignment always
  // replaces the draft with literal text, even when it looks like a reference.
  Object.defineProperty(input, 'value', {
    get: () => text(snapshot(), true), set: value => restore(String(value)),
  });
  restore('');

  function inside(range) {
    return range && input.contains(range.commonAncestorContainer);
  }

  function remember() {
    const selection = document.getSelection();
    const range = selection.rangeCount && selection.getRangeAt(0);
    if (inside(range)) caret = range.cloneRange();
  }
  document.addEventListener('selectionchange', remember);

  function place(range) {
    const selection = document.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    caret = range.cloneRange();
  }

  function beside(token, after) {
    const range = document.createRange();
    if (after) range.setStartAfter(token);
    else range.setStartBefore(token);
    range.collapse(true);
    return range;
  }

  function insert(id, dropRange) {
    const entry = references.get(id);
    if (!entry || input.inert) return;
    disarm();
    remember();
    const range = dropRange ?? (inside(caret) ? caret : document.createRange());
    if (!inside(range)) range.selectNodeContents(input);
    range.collapse(false);
    const token = tokens().find(node => idOf(node) === id) ?? createToken(entry);
    // Moving an existing reference keeps its identity and doesn't duplicate
    // the corresponding structured attachment.
    token.remove();
    range.insertNode(token);
    input.focus();
    place(beside(token, true));
    token.scrollIntoView({ block: 'nearest' });
    changed(measure());
  }

  function sync(entries, added) {
    references = new Map(entries.map(entry => [entry.id, entry]));
    for (const token of tokens()) {
      const entry = references.get(idOf(token));
      if (entry) updateToken(token, entry);
      else {
        if (armed === token) disarm();
        token.remove();
      }
    }
    const entry = added && entries.find(item => item.target === added);
    if (entry) insert(entry.id);
    else changed(measure());
  }

  input.addEventListener('input', () => {
    disarm();
    // Native range deletion, cut and replacement can remove several atoms.
    // Browser undo must never resurrect a previously revoked attachment.
    for (const token of tokens()) if (!references.has(idOf(token))) token.remove();
    const previous = attached;
    const draft = measure();
    const removed = new Set();
    for (const id of previous) if (!attached.has(id)) removed.add(references.get(id)?.target);
    changed(draft);
    if (removed.size) userSelection.prune(target => removed.has(target));
  });

  function adjacent(range, backwards) {
    const { startContainer: node, startOffset: offset } = range;
    let neighbor;
    if (node.nodeType === 3) {
      if (offset !== (backwards ? 0 : node.length)) return;
      neighbor = backwards ? node.previousSibling : node.nextSibling;
    } else neighbor = node.childNodes[backwards ? offset - 1 : offset];
    while (neighbor?.nodeType === 3 && !neighbor.length) {
      neighbor = backwards ? neighbor.previousSibling : neighbor.nextSibling;
    }
    if (neighbor?.dataset?.referenceId) return neighbor;
  }

  input.addEventListener('pointerdown', disarm);
  input.addEventListener('blur', disarm);
  input.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    const { key } = event;
    if (armed && (key === 'ArrowLeft' || key === 'ArrowRight')) {
      event.preventDefault();
      place(beside(armed, key === 'ArrowRight'));
      disarm();
      return;
    }
    if (key === 'Backspace' || key === 'Delete') {
      const selection = document.getSelection();
      if (armed) {
        event.preventDefault();
        if (!event.repeat) {
          const entry = references.get(idOf(armed));
          place(beside(armed, false));
          disarm();
          if (entry) userSelection.remove(entry.target);
        }
        return;
      }
      const range = selection.rangeCount && selection.getRangeAt(0);
      const token = inside(range) && range.collapsed && adjacent(range, key === 'Backspace');
      if (token) {
        event.preventDefault();
        armed = token;
        token.dataset.selected = 'true';
        token.scrollIntoView({ block: 'nearest' });
        return;
      }
    }
    if (key === 'Escape' && (armed || (!event.repeat && stop?.()))) {
      disarm();
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    disarm();
    if (key === 'Tab' && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && enqueue?.()) {
      event.preventDefault();
    } else if (key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (!event.repeat) void send();
    }
  });

  function startDrag(event, id, effect) {
    dragging = id;
    event.dataTransfer.effectAllowed = effect;
    event.dataTransfer.setData(mime, String(id));
  }
  function stopDrag() { dragging = null; }

  function atPointer(event) {
    const { clientX: x, clientY: y } = event;
    const pos = document.caretPositionFromPoint(x, y);
    const token = event.target.closest('.agent-inline-reference') ??
      pos?.offsetNode.parentElement?.closest('.agent-inline-reference');
    if (token) {
      const rect = token.getBoundingClientRect();
      return beside(token, x >= rect.left + rect.width / 2);
    }
    if (!pos || !input.contains(pos.offsetNode)) return;
    const range = document.createRange();
    range.setStart(pos.offsetNode, pos.offset);
    range.collapse(true);
    return range;
  }

  input.addEventListener('dragover', event => {
    if (!dragging || !event.dataTransfer.types.includes(mime)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = event.dataTransfer.effectAllowed;
    const range = atPointer(event);
    if (range) place(range);
  });
  input.addEventListener('drop', event => {
    if (!dragging || !event.dataTransfer.types.includes(mime)) return;
    event.preventDefault();
    if (event.dataTransfer.getData(mime) === String(dragging)) insert(dragging, atPointer(event));
    stopDrag();
  });

  function bind(button, { id, name }) {
    button.draggable = !button.disabled;
    button.title = t('点击或拖入消息以插入引用 {name}', { name });
    button.onclick = () => insert(id);
    button.ondragstart = event => startDrag(event, id, 'copy');
    button.ondragend = stopDrag;
  }
  return { sync, snapshot, restore, prune, text, bind };
}
