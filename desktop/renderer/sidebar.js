'use strict';

// Each tool owns its editor state. Switching tabs changes visibility only.
const sidebar = (() => {
  const host = document.getElementById('workspace-sidebar');
  const splitter = document.getElementById('view-splitter');
  const tabs = [...document.querySelectorAll('#sidebar-tabs [role="tab"]')].map(button => ({
    button, panel: document.getElementById(button.getAttribute('aria-controls')),
  }));
  let active = tabs.find(tab => !tab.panel.hidden);

  function activate(next) {
    if (active === next) return;
    const previous = active;
    active = next;
    host.hidden = splitter.hidden = !next;
    for (const tab of tabs) {
      const selected = tab === active;
      tab.panel.hidden = !selected;
      tab.button.setAttribute('aria-selected', String(selected));
      tab.button.tabIndex = tab === (next ?? previous) ? 0 : -1;
    }
    previous?.panel.dispatchEvent(new Event('sidebar-hide'));
    next?.panel.dispatchEvent(new Event('sidebar-show'));
    if (!next) previous.button.focus();
  }

  tabs.forEach((tab, index) => {
    const { button } = tab;
    button.title = button.getAttribute('aria-label');
    tab.panel.setAttribute('role', 'tabpanel');
    button.addEventListener('click', () => activate(active === tab ? null : tab));
    button.addEventListener('keydown', event => {
      let target;
      switch (event.key) {
        case 'ArrowDown': target = (index + 1) % tabs.length; break;
        case 'ArrowUp': target = (index + tabs.length - 1) % tabs.length; break;
        case 'Home': target = 0; break;
        case 'End': target = tabs.length - 1; break;
        case 'Escape': event.preventDefault(); activate(null); return;
        default: return;
      }
      event.preventDefault();
      tabs[target].button.focus();
      activate(tabs[target]);
    });
  });
  return {
    show(name) {
      const tab = tabs.find(item => item.button.dataset.sidebar === name);
      if (tab) activate(tab);
    },
    close: () => activate(null),
  };
})();
