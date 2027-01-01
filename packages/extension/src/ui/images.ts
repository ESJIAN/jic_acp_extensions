import type { BridgeToClientMessage, ClientToBridgeMessage } from '@jlc-acp/protocol';
import { icons } from './icons';

type ImageReply = Extract<BridgeToClientMessage, { type: 'file:local_image_loaded' }>;
interface Media { href: string; title: string; image: boolean }

export const MAX_COMPOSER_IMAGES = 6;
const MAX_IMAGE_EDGE = 1920;
const MAX_IMAGE_RAW_BYTES = 1.5 * 1024 * 1024;
const THUMB_MAX_EDGE = 320;

export interface ComposerImage {
  id: string;
  name: string;
  mimeType: string;
  data: string; // raw base64 without data:image/...;base64, prefix
  dataUrl: string;
  thumbDataUrl?: string;
  width: number;
  height: number;
  sizeBytes: number;
}

export interface StoredUserImage {
  id: string;
  name: string;
  mimeType: string;
  dataUrl: string;
  width?: number;
  height?: number;
  sizeBytes?: number;
}

const singleLocalImageRe = /^(?:file:\/\/\/)?[a-z]:[\\/][^\r\n]+\.(?:png|jpe?g|webp|gif|bmp)$/i;
export function isSingleLocalImagePath(text: string): boolean {
  const trimmed = (text || '').trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) return false;
  return singleLocalImageRe.test(trimmed.replace(/^["']|["']$/g, ''));
}

export function formatImageBytes(bytes: number): string {
  if (!bytes || bytes < 1024) return `${bytes || 0} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function splitDataUrl(dataUrl: string, fallbackMime: string): { mimeType: string; data: string } {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(dataUrl);
  if (match) {
    return { mimeType: match[1].toLowerCase(), data: match[2].replace(/\s+/g, '') };
  }
  return { mimeType: fallbackMime || 'image/png', data: '' };
}

function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('Failed to read image'));
    reader.readAsDataURL(blob);
  });
}

function loadHtmlImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Image decode failed'));
    img.src = src;
  });
}

function drawToCanvas(img: HTMLImageElement, maxEdge: number): { canvas: HTMLCanvasElement; width: number; height: number } {
  const natW = img.naturalWidth || img.width || 1;
  const natH = img.naturalHeight || img.height || 1;
  const longest = Math.max(natW, natH);
  const scale = longest > maxEdge ? maxEdge / longest : 1;
  const width = Math.max(1, Math.round(natW * scale));
  const height = Math.max(1, Math.round(natH * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (ctx) ctx.drawImage(img, 0, 0, width, height);
  return { canvas, width, height };
}

function estimateBase64Bytes(base64: string): number {
  const pad = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((base64.length * 3) / 4) - pad);
}

export async function processImageFile(file: File | Blob, fallbackName = 'pasted-image.png'): Promise<ComposerImage> {
  const rawName = file instanceof File && file.name ? file.name : fallbackName;
  const rawMime = (file.type || 'image/png').toLowerCase();
  const rawDataUrl = await readBlobAsDataUrl(file);
  const id = `img_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

  let finalDataUrl = rawDataUrl;
  let finalMime = rawMime;
  let width = 0;
  let height = 0;
  let thumbDataUrl: string | undefined;

  try {
    const img = await loadHtmlImage(rawDataUrl);
    width = img.naturalWidth || img.width || 0;
    height = img.naturalHeight || img.height || 0;
    const isBmp = rawMime === 'image/bmp' || rawMime === 'image/x-ms-bmp';
    const needsResize = isBmp || Math.max(width, height) > MAX_IMAGE_EDGE || file.size > MAX_IMAGE_RAW_BYTES;

    if (needsResize) {
      const { canvas, width: w, height: h } = drawToCanvas(img, MAX_IMAGE_EDGE);
      width = w;
      height = h;
      if (isBmp) {
        finalDataUrl = canvas.toDataURL('image/png');
        finalMime = 'image/png';
        if (estimateBase64Bytes(splitDataUrl(finalDataUrl, 'image/png').data) > MAX_IMAGE_RAW_BYTES) {
          finalDataUrl = canvas.toDataURL('image/jpeg', 0.88);
          finalMime = 'image/jpeg';
        }
      } else {
        const candidatePng = canvas.toDataURL('image/png');
        if (estimateBase64Bytes(splitDataUrl(candidatePng, 'image/png').data) > MAX_IMAGE_RAW_BYTES) {
          finalDataUrl = canvas.toDataURL('image/jpeg', 0.88);
          finalMime = 'image/jpeg';
        } else {
          finalDataUrl = candidatePng;
          finalMime = 'image/png';
        }
      }
    }

    if (Math.max(width, height) > THUMB_MAX_EDGE || file.size > 60 * 1024) {
      const { canvas: thumbCanvas } = drawToCanvas(img, THUMB_MAX_EDGE);
      thumbDataUrl = thumbCanvas.toDataURL('image/jpeg', 0.72);
    } else {
      thumbDataUrl = finalDataUrl;
    }
  } catch {
    // Fallback cleanly if canvas decode is unavailable (e.g. minimal headless PNG)
    thumbDataUrl = finalDataUrl.length <= 120000 ? finalDataUrl : undefined;
  }

  const parsed = splitDataUrl(finalDataUrl, finalMime);
  const sizeBytes = parsed.data ? estimateBase64Bytes(parsed.data) : file.size || 0;
  return {
    id,
    name: rawName,
    mimeType: parsed.mimeType,
    data: parsed.data,
    dataUrl: finalDataUrl,
    thumbDataUrl,
    width,
    height,
    sizeBytes,
  };
}

export function openImagePreview(items: Array<{ href: string; title: string }>, index: number): void {
  if (!items.length) return;
  preview(items.map((it) => ({ ...it, image: true })), index);
}
const local = /^(?:file:\/\/\/)?[a-z]:[\\/]/i;
const web = /^https?:\/\//i;
const data = /^data:image\/(?:png|jpe?g|webp|gif|bmp|svg\+xml);base64,[a-z0-9+/]+=*$/i;
const suffix = /\.(?:png|jpe?g|webp|gif|bmp|svg)(?:[?#].*)?$/i;
let send: (message: ClientToBridgeMessage) => boolean;
const cache = new Map<string, Promise<string>>();
const pending = new Map<string, (url: string) => void>();
let sequence = 0;

// Restored history renders before the panel WebSocket has completed its hello.
const waiting = new Map<string, () => boolean>();
export function retryImages() {
  for (const [id, retry] of waiting) if (retry()) waiting.delete(id);
}

export function receiveImage(reply: ImageReply) {
  pending.get(reply.requestId)?.(reply.ok ? reply.dataUrl || '' : '');
}

function source(path: string) {
  if (!local.test(path)) return Promise.resolve(path);
  const hit = cache.get(path);
  if (hit) return hit;
  const requestId = 'image-' + ++sequence;
  const result = new Promise<string>(resolve => {
    const timeout = window.setTimeout(() => pending.get(requestId)?.(''), 20000);
    pending.set(requestId, url => {
      clearTimeout(timeout);
      pending.delete(requestId);
      waiting.delete(requestId);
      if (!url) cache.delete(path);
      resolve(url);
    });
    const request = () => send?.({ type: 'file:load_local_image', requestId, path });
    if (!request()) waiting.set(requestId, request);
  });
  if (cache.size >= 60) cache.delete(cache.keys().next().value!);
  cache.set(path, result);
  return result;
}

function filename(href: string) {
  if (data.test(href)) return '图片';
  const name = href.split(/[?#]/)[0].split(/[\\/]/).pop() || '图片';
  try { return decodeURIComponent(name); } catch { return name; }
}

const get = (id: string) => document.getElementById(id)!;
let gallery: Media[] = [];
let current = 0;
function preview(items: Media[], index: number) {
  gallery = items;
  current = (index + items.length) % items.length;
  const item = items[current];
  const dialog = get('imgLightbox') as HTMLDialogElement;
  const image = get('imgPreview') as HTMLImageElement;
  image.removeAttribute('src');
  image.referrerPolicy = 'no-referrer';
  get('imgStage').classList.remove('zoom');
  get('imgCaption').textContent = item.title || filename(item.href);
  get('imgCounter').textContent = (current + 1) + ' / ' + items.length;
  get('imgReveal').hidden = !local.test(item.href);
  get('imgOpen').hidden = data.test(item.href);
  get('imgOpen').onclick = () => local.test(item.href)
    ? send({ type: 'file:open_local', path: item.href })
    : window.open(item.href, '_blank', 'noopener,noreferrer');
  get('imgReveal').onclick = () => send({ type: 'file:open_local', path: item.href, revealInExplorer: true });
  if (!dialog.open) dialog.showModal();
  void source(item.href).then(url => {
    if (gallery[current] === item && url) image.src = url;
  });
}

export function initImages(sender: typeof send) {
  send = sender;
  const dialog = get('imgLightbox') as HTMLDialogElement;
  get('imgPrev').innerHTML = icons.previous();
  get('imgNext').innerHTML = icons.next();
  get('imgZoom').innerHTML = icons.zoom();
  get('imgClose').innerHTML = icons.close(18);
  get('imgPrev').onclick = () => preview(gallery, current - 1);
  get('imgNext').onclick = () => preview(gallery, current + 1);
  get('imgClose').onclick = () => dialog.close();
  get('imgPreview').onclick = get('imgZoom').onclick = () => get('imgStage').classList.toggle('zoom');
  dialog.onclose = () => {
    gallery = [];
    get('imgPreview').removeAttribute('src');
    get('imgOpen').onclick = get('imgReveal').onclick = null;
  };
  dialog.onkeydown = e => {
    if (e.key === 'Escape') dialog.close();
    else if (e.key === 'ArrowLeft') preview(gallery, current - 1);
    else if (e.key === 'ArrowRight') preview(gallery, current + 1);
    else return;
    e.stopPropagation();
    e.preventDefault();
  };
}

export function nativeImages(block: unknown): string {
  if (Array.isArray(block)) return block.map(nativeImages).join('');
  if (!block || typeof block !== 'object') return '';
  const obj = block as Record<string, unknown>;
  if (obj.type !== 'image') return nativeImages(obj.content);
  const uri = typeof obj.uri === 'string' ? obj.uri
    : 'data:' + obj.mimeType + ';base64,' + String(obj.data || '').replace(/\s/g, '');
  if ((!local.test(uri) && !web.test(uri) && !data.test(uri)) || /[<>\r\n]/.test(uri)) return '';
  return '\n\n![图片](<' + uri + '>)\n\n';
}

// Keep file paths out of raw HTML. Only hydrate placeholders after DOMPurify.
export function mediaRenderer() {
  const records: Media[] = [];
  const marker = 'media-' + Math.random().toString(36).slice(2);
  function record(href: string, text: string, image: boolean) {
    records.push({ href, title: text || filename(href), image });
    return '<span class="' + marker + '">' + (records.length - 1) + '</span>';
  }
  return {
    renderer: {
      image({ href, text }: { href: string; text: string }) {
        return web.test(href) || data.test(href) || (local.test(href) && suffix.test(href))
          ? record(href, text, true) : '';
      },
      link({ href, text }: { href: string; text: string }) {
        if (local.test(href)) return record(href, text, suffix.test(href));
        if ((web.test(href) && suffix.test(href)) || data.test(href)) return record(href, text, true);
        return false as const;
      },
    },
    mount(container: HTMLElement, previous?: Element | null) {
      const images: Media[] = [];
      container.querySelectorAll('.' + marker).forEach(el => {
        const item = records[Number(el.textContent)];
        const chip = document.createElement('button');
        chip.className = 'local-file-link';
        chip.textContent = item.title;
        if (item.image) {
          let index = images.findIndex(x => x.href === item.href);
          if (index < 0) index = images.push(item) - 1;
          chip.onclick = () => preview(images, index);
        } else chip.onclick = () => send({ type: 'file:open_local', path: item.href });
        el.replaceWith(chip);
      });
      if (!images.length) return;
      const grid = document.createElement('div');
      grid.className = 'chat-img-grid';
      images.forEach((item, index) => {
        const tile = document.createElement('button');
        tile.onclick = () => preview(images, index);
        const old = previous?.children[index]?.querySelector('img');
        const img = old instanceof HTMLImageElement && paths.get(old) === item.href ? old : new Image();
        if (img !== old) {
          paths.set(img, item.href);
          img.referrerPolicy = 'no-referrer';
          img.alt = item.title;
          void source(item.href).then(url => { if (url) img.src = url; else img.alt = '无法读取图片'; });
        }
        const caption = document.createElement('span');
        caption.textContent = filename(item.href);
        tile.append(img, caption);
        grid.append(tile);
      });
      container.append(grid);
    },
  };
}

const paths = new WeakMap<HTMLImageElement, string>();
