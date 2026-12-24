'use strict';

function isReferenceClick(event) {
  return (event.button == null || event.button === 0) &&
    (event.ctrlKey || document.documentElement.hasAttribute('data-reference-mode'));
}

// Keep the insertion point in the chat editor while the user picks a source.
// On macOS Control + left mouse produces contextmenu instead of click. Commit
// the same gesture on pointerup on both platforms, including an early keyup.
(() => {
  const root = document.documentElement;
  const target = event => event.target.closest?.('[data-reference-target]');
  let press;
  let handled;
  function mode(enabled) {
    root.toggleAttribute('data-reference-mode', enabled);
  }
  window.addEventListener('keydown', event => {
    if (event.key === 'Control') mode(true);
  }, true);
  window.addEventListener('keyup', event => {
    if (event.key === 'Control' || !event.ctrlKey) mode(false);
  }, true);
  window.addEventListener('blur', () => {
    mode(false);
    press = handled = null;
  });
  window.addEventListener('contextmenu', event => {
    if (event.ctrlKey && event.button === 0 && (target(event) || event.target.closest?.('#screen, #region-layer'))) {
      event.preventDefault();
    }
  }, true);
  window.addEventListener('pointerdown', event => {
    handled = null;
    const element = target(event);
    if (!element || element.disabled || !isReferenceClick(event)) return;
    event.preventDefault();
    press = { element, id: event.pointerId };
  }, true);
  window.addEventListener('pointercancel', () => { press = null; }, true);
  window.addEventListener('pointerup', event => {
    if (press?.id !== event.pointerId) return;
    const { element } = press;
    press = null;
    if (target(event) !== element || element.disabled) return;
    handled = element;
    element.dispatchEvent(new MouseEvent('click', {
      bubbles: true, cancelable: true, ctrlKey: true, clientX: event.clientX, clientY: event.clientY,
    }));
  }, true);
  window.addEventListener('click', event => {
    if (!handled || !event.isTrusted || !event.detail || target(event) !== handled) return;
    handled = null;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
})();
