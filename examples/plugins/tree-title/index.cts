import type { Json, ViewPlugin } from '../../../desktop/contracts/plugin-sdk';
declare const module: { exports: ViewPlugin };

function visibleText(tree: Json) {
  const texts = new Set<string>();
  const pending = [tree];
  while (pending.length) {
    const node = pending.pop();
    if (!node || typeof node !== 'object') continue;
    if (Array.isArray(node)) {
      for (const child of node) pending.push(child);
      continue;
    }
    const { attributes, children } = node;
    if (attributes && typeof attributes === 'object' && !Array.isArray(attributes) &&
        typeof attributes.text === 'string') {
      texts.add(attributes.text.trim());
    }
    if (Array.isArray(children)) pending.push(children);
  }
  return texts;
}

module.exports = {
  recognize({ extensions, views, options }) {
    const tree = extensions['harmony.tree'];
    if (tree?.status !== 'ok') return { matches: [] };
    const texts = visibleText(tree.value);
    const matches = views
      .filter(view => options.appId === undefined || view.appId === options.appId)
      .filter(view => texts.has(view.name))
      .map(view => ({ viewId: view.viewId, similarity: 0.8 }));
    // Preserve ambiguity when several registered views have the same title.
    return { matches: matches.length <= 128 ? matches : [] };
  },
};
