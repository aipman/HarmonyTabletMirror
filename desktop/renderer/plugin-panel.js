'use strict';

(() => {
  const element = id => document.getElementById('plugin-' + id);
  const list = element('list');
  const status = element('status');
  const groups = { device: '设备支持', feature: '特征算法', context: '上下文', view: '视图扩展', unknown: '无法识别的插件' };
  const sources = { builtin: '内置', bundled: '随应用提供', installed: '本地安装' };

  function run(task) {
    return async () => {
      if (list.disabled) return;
      list.disabled = element('install').disabled = element('refresh').disabled = true;
      delete status.dataset.error;
      status.textContent = t('正在处理…');
      try {
        const result = await task();
        if (result) render(result);
        status.textContent = '';
      } catch (error) {
        status.dataset.error = 'true';
        status.textContent = message(error);
      } finally {
        list.disabled = element('install').disabled = element('refresh').disabled = false;
      }
    };
  }

  function text(tag, value) {
    const node = document.createElement(tag);
    node.textContent = value;
    return node;
  }

  function action(label, plugin, task) {
    const button = text('button', t(label));
    button.type = 'button';
    button.setAttribute('aria-label', button.textContent + ' · ' + plugin.name);
    button.addEventListener('click', run(task));
    return button;
  }

  function row(plugin) {
    const { id, name, version, source, enabled, active, error, device, requires = [] } = plugin;
    const item = document.createElement('li');
    const details = document.createElement('div');
    const title = source === 'builtin' ? viewFeatureLabel(name) : source === 'bundled' ? t(name) : name;
    const metadata = [t(sources[source]), version, title !== id && id].filter(Boolean);
    details.append(text('strong', title), text('small', metadata.join(' · ')));
    const dependencies = [device, ...requires].filter(Boolean);
    if (dependencies.length) details.append(text('small', t('依赖 {plugins}', { plugins: dependencies.join(', ') })));
    if (error) details.append(text('p', message(error)));
    const state = enabled === active ? (active ? '运行中' : '已停用') : (enabled ? '重启后启用' : '重启后停用');
    const badge = text('span', t(error ? '加载失败' : state));
    badge.dataset.state = error ? 'failed' : enabled !== active ? 'pending' : active ? 'active' : 'disabled';
    item.append(details, badge);
    if (source !== 'builtin' && plugin.kind !== 'unknown') {
      item.append(action(enabled ? '停用' : '启用', plugin,
        () => tablet.viewCall('setPluginEnabled', { id, enabled: !enabled })));
    }
    if (source === 'installed') {
      const remove = action('卸载', plugin, () => {
        if (window.confirm(t('卸载插件「{name}」（{id}）？', { name, id }))) return tablet.viewCall('removePlugin', { id });
      });
      remove.className = 'view-remove';
      item.append(remove);
    }
    return item;
  }

  function render({ plugins, restartRequired, configurationError }) {
    list.replaceChildren();
    if (configurationError) list.append(text('p', message(configurationError)));
    for (const [kind, title] of Object.entries(groups)) {
      const entries = plugins.filter(plugin => plugin.kind === kind);
      if (!entries.length) continue;
      const items = document.createElement('ul');
      items.append(...entries.map(row));
      list.append(text('h3', t(title)));
      if (kind === 'device' && entries.length > 1) {
        list.append(text('p', t('同时只能启用一个设备插件。启用其他设备插件会停用当前选择。')));
      }
      list.append(items);
    }
    element('restart').hidden = !restartRequired;
  }

  const refresh = run(() => tablet.viewCall('listPlugins', {}));
  element('open').addEventListener('click', () => {
    element('panel').showModal();
    return refresh();
  });
  element('refresh').addEventListener('click', refresh);
  element('install').addEventListener('click', run(async () => {
    const directory = await tablet.choosePlugin();
    if (!directory) return;
    const prompt = t('从以下文件夹安装并启用插件？插件将以桌面应用的权限运行。安装设备插件会切换设备支持。仅在信任来源时继续。\n\n{directory}', { directory });
    if (!window.confirm(prompt)) return;
    return tablet.viewCall('installPlugin', { directory });
  }));
})();
