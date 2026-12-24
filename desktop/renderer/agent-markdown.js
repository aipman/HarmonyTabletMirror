'use strict';

// Parse untrusted replies locally. Only construct the elements and individual
// attributes below; neither raw HTML nor a remote image is inserted into the DOM.
const agentMarkdown = (() => {
  const parser = markdownit({ html: false, linkify: true, maxNesting: 24 });
  const tags = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'ul', 'ol', 'li', 'strong', 'em',
    's', 'blockquote', 'table', 'thead', 'tbody', 'tr', 'th', 'td']);

  function element(parent, tag, text) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    parent.append(node);
    return node;
  }

  function link(parent, token) {
    const href = token.attrGet('href');
    const url = href && URL.canParse(href) && new URL(href);
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.length > 4096) {
      const label = element(parent, 'span');
      label.title = href || '';
      return label;
    }
    const a = element(parent, 'a');
    a.href = a.title = url.href;
    a.onclick = event => {
      event.preventDefault();
      void tablet.agentOpenLink(url.href).catch(() => { a.title = t('链接打开失败'); });
    };
    return a;
  }

  function block(parent, token) {
    const container = element(parent, 'div');
    container.className = 'agent-code';
    const bar = element(container, 'div');
    const language = token.info?.trim().split(/\s+/, 1)[0];
    element(bar, 'span', language || t('代码'));
    const copy = element(bar, 'button', t('复制代码'));
    copy.type = 'button';
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(token.content);
        copy.textContent = t('已复制');
      } catch {
        copy.textContent = t('复制失败');
      }
      setTimeout(() => { copy.textContent = t('复制代码'); }, 1600);
    };
    element(element(container, 'pre'), 'code', token.content);
  }

  function render(parent, tokens) {
    const stack = [];
    for (const token of tokens) {
      if (token.hidden) continue;
      if (token.nesting === -1) {
        parent = stack.pop();
      } else if (token.nesting === 1) {
        stack.push(parent);
        if (token.tag === 'a') {
          parent = link(parent, token);
          continue;
        }
        if (!tags.has(token.tag)) continue;
        if (token.tag === 'table') {
          parent = element(parent, 'div');
          parent.className = 'agent-table';
        }
        parent = element(parent, token.tag);
        if (token.tag === 'ol' && token.attrGet('start')) parent.start = Number(token.attrGet('start'));
        if (token.tag === 'td' || token.tag === 'th') {
          const align = token.attrGet('style');
          if (align === 'text-align:right') parent.className = 'align-right';
          if (align === 'text-align:center') parent.className = 'align-center';
        }
      } else if (token.type === 'inline') {
        render(parent, token.children);
      } else if (token.type === 'code_inline') {
        element(parent, 'code', token.content);
      } else if (token.type === 'fence' || token.type === 'code_block') {
        block(parent, token);
      } else if (token.type === 'image') {
        element(parent, 'span', token.content || t('图片'));
      } else if (token.type === 'softbreak' || token.type === 'hardbreak') {
        element(parent, 'br');
      } else if (token.type === 'hr') {
        element(parent, 'hr');
      } else {
        parent.append(document.createTextNode(token.content));
      }
    }
  }

  return function createReply(item, history, follow) {
    const body = element(item, 'div');
    body.className = 'agent-markdown';
    let source = '';
    let timer;
    function flush() {
      clearTimeout(timer);
      timer = null;
      const scroll = follow();
      try {
        const fragment = document.createDocumentFragment();
        render(fragment, parser.parse(source, {}));
        body.replaceChildren(fragment);
      } catch {
        body.textContent = source;
      }
      if (scroll) history.scrollTop = history.scrollHeight;
    }
    return {
      appendData(text) {
        source += text;
        // Avoid reparsing the whole reply for every token. Finish synchronously
        // on a tool boundary, cancellation or the final turn event.
        if (!timer) timer = setTimeout(flush, source.length > 16000 ? 240 : 64);
      },
      finish() { if (timer) flush(); },
    };
  };
})();
