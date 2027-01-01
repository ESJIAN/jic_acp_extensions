import { icons } from './icons';

export interface WebLink { url: string; label: string }

const sites = new Map([
  ['github.com', 'GitHub'], ['feishu.cn', '飞书'], ['szlcsc.com', '立创商城'],
  ['oshwhub.com', '开源广场'], ['lceda.cn', '嘉立创EDA'],
]);

function parseWebUrl(raw: string): URL | undefined {
  if (!/^https?:\/\/[^\s/\\]/i.test(raw)) return;
  try { return new URL(raw); } catch { return; }
}

function abbreviate(url: URL): string {
  const host = url.hostname.replace(/^www\./, '');
  const site = [...sites].find(([domain]) => host === domain || host.endsWith('.' + domain))?.[1] ?? host;
  const parts = url.pathname.split('/').filter(Boolean);
  let slug = parts.pop() || '';
  try { slug = decodeURIComponent(slug); } catch { /* Keep malformed escapes verbatim. */ }
  slug = slug.replace(/[\s\[\]\u202a-\u202e\u2066-\u2069]+/g, ' ').trim();
  if (site === '飞书' && parts.pop() === 'wiki') slug = 'wiki/' + slug;
  if (site === '立创商城') slug = slug.match(/C\d+/i)?.[0] ?? slug;
  return slug ? site + ' · ' + slug : site;
}

// Never serialize URL.href: normalization can change signed URLs.
export function compactPaste(text: string, links: Map<string, WebLink>): string | undefined {
  const labels = new Set([...links.values()].map(link => link.label));
  function attach(raw: string, parsed: URL) {
    const existing = links.get(raw);
    if (existing) return existing.label;
    const base = Array.from(abbreviate(parsed));
    for (let n = 1; ; n++) {
      const suffix = n === 1 ? '' : ' #' + n;
      const limit = 27 - suffix.length;
      const label = (base.length > limit ? base.slice(0, limit - 1).join('') + '…' : base.join('')) + suffix;
      if (labels.has(label)) continue;
      links.set(raw, { url: raw, label });
      labels.add(label);
      return label;
    }
  }

  const words = text.trim().split(/\s+/);
  if (words.every(word => parseWebUrl(word) && !/[，。；！？、]/.test(word))) {
    for (const word of words) attach(word, parseWebUrl(word)!);
    return '';
  }
  let matched = false;
  const compact = text.replace(/https?:\/\/[^\s<>"《》“”，。；！？、）]+/gi, candidate => {
    let raw = candidate.replace(/[.,;!]+$/, '');
    for (const [open, close] of ['()', '[]', '{}']) {
      if (raw.endsWith(close) && raw.split(close).length > raw.split(open).length) raw = raw.slice(0, -1);
    }
    const parsed = parseWebUrl(raw);
    if (!parsed || raw.length <= 32) return candidate;
    matched = true;
    return '[' + attach(raw, parsed) + ']' + candidate.slice(raw.length);
  });
  return matched ? compact : undefined;
}

export function webPill(link: WebLink, clickable: boolean): HTMLElement {
  const pill = document.createElement(clickable ? 'button' : 'span');
  pill.className = 'attached-pill web-pill';
  pill.title = link.url;
  pill.innerHTML = icons.globe(12);
  pill.append(link.label);
  if (clickable && parseWebUrl(link.url)) {
    pill.onclick = () => window.open(link.url, '_blank', 'noopener,noreferrer');
  }
  return pill;
}
