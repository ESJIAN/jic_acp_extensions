import { Marked } from 'marked';
import DOMPurify from 'dompurify';

import { mediaRenderer } from './ui/images';
import { extractAcpChoicesBlocks } from './ui/choices';

const ALLOWED_TAGS = [
  'a',
  'b',
  'blockquote',
  'br',
  'caption',
  'code',
  'col',
  'colgroup',
  'dd',
  'del',
  'details',
  'div',
  'dl',
  'dt',
  'em',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'i',
  'input',
  'ins',
  'kbd',
  'li',
  'mark',
  'ol',
  'p',
  'pre',
  'q',
  's',
  'samp',
  'small',
  'span',
  'strong',
  'sub',
  'summary',
  'sup',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
  'u',
  'ul',
];

const ALLOWED_ATTR = [
  'align',
  'checked',
  'class',
  'colspan',
  'disabled',
  'href',
  'open',
  'rel',
  'rowspan',
  'start',
  'target',
  'title',
  'type',
];

let hookInstalled = false;
function ensurePurifyHook(): void {
  if (hookInstalled) return;
  hookInstalled = true;
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A') {
      const href = node.getAttribute('href') || '';
      if (!/^https?:\/\/|^mailto:|^#/i.test(href)) {
        node.removeAttribute('href');
      } else {
        node.setAttribute('target', '_blank');
        node.setAttribute('rel', 'noopener noreferrer');
      }
    }
    if (node.tagName === 'INPUT') {
      const t = (node.getAttribute('type') || '').toLowerCase();
      if (t !== 'checkbox') {
        node.parentNode?.removeChild(node);
      } else {
        node.setAttribute('disabled', 'disabled');
      }
    }
  });
}

/**
 * Render GitHub-Flavored Markdown + safe lightweight HTML into a target element,
 * attaching copy buttons to fenced code blocks.
 */
export function renderRichMarkdownInto(container: HTMLElement, source: string): void {
  ensurePurifyHook();

  const { cleanedMarkdown } = extractAcpChoicesBlocks(source);
  const media = mediaRenderer();
  const markedInstance = new Marked({ gfm: true, breaks: true, renderer: media.renderer });
  let rawHtml = '';
  try {
    const parsed = markedInstance.parse(cleanedMarkdown);
    rawHtml = typeof parsed === 'string' ? parsed : String(parsed);
  } catch {
    container.textContent = cleanedMarkdown;
    return;
  }

  const cleanHtml = DOMPurify.sanitize(rawHtml, {
    ALLOWED_TAGS,
    ALLOWED_ATTR,
    FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form', 'svg', 'math'],
  });

  const previous = container.querySelector('.chat-img-grid');
  container.innerHTML = cleanHtml;
  media.mount(container, previous);

  // Decorate <pre><code> blocks with language header & one-click copy button
  const pres = container.querySelectorAll('pre');
  pres.forEach((pre) => {
    if (pre.parentElement?.classList.contains('code-wrap')) return;
    const codeEl = pre.querySelector('code');
    const langClass = Array.from(codeEl?.classList || []).find((c) =>
      c.startsWith('language-')
    );
    const lang = langClass ? langClass.slice('language-'.length) : 'code';

    const wrap = document.createElement('div');
    wrap.className = 'code-wrap';

    const bar = document.createElement('div');
    bar.className = 'code-bar';

    const langSpan = document.createElement('span');
    langSpan.className = 'code-lang';
    langSpan.textContent = lang;

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'code-copy-btn';
    copyBtn.textContent = '复制';
    copyBtn.onclick = async () => {
      const text = codeEl ? codeEl.textContent || '' : pre.textContent || '';
      try {
        await navigator.clipboard.writeText(text);
        copyBtn.textContent = '已复制';
      } catch {
        // Fallback for sandboxed iframes without clipboard permission
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
        copyBtn.textContent = '已复制';
      }
      window.setTimeout(() => {
        copyBtn.textContent = '复制';
      }, 1500);
    };

    bar.appendChild(langSpan);
    bar.appendChild(copyBtn);

    pre.parentNode?.insertBefore(wrap, pre);
    wrap.appendChild(bar);
    wrap.appendChild(pre);
  });

  // Wrap tables for horizontal overflow scrolling
  const tables = container.querySelectorAll('table');
  tables.forEach((table) => {
    if (table.parentElement?.classList.contains('table-wrap')) return;
    const wrap = document.createElement('div');
    wrap.className = 'table-wrap';
    table.parentNode?.insertBefore(wrap, table);
    wrap.appendChild(table);
  });
}
