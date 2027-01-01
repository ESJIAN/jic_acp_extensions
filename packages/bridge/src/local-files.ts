import { open, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const types = new Map(Object.entries({
  '.png': 'png', '.jpg': 'jpeg', '.jpeg': 'jpeg', '.gif': 'gif',
  '.webp': 'webp', '.bmp': 'bmp', '.svg': 'svg+xml',
}));
const limit = 20 * 1024 * 1024;

async function local(input: string) {
  const file = decodeURIComponent(input.replace(/^file:\/\/\/(?=[a-z]:[\\/])/i, '').replace(/^file:\/\/(?=\/)/i, ''));
  if (!/^[a-z]:[\\/]/i.test(file) && !(process.platform !== 'win32' && /^\/[^/]/.test(file)))
    throw Error('Expected absolute local path');
  if (/[:\x00-\x1f"<>|?*]/.test(file.slice(2)) || /[ .]$/.test(file)) throw Error('Invalid file name');
  const resolved = await realpath(file);
  if (/^[\\/]{2}/.test(resolved) || !(await stat(resolved)).isFile()) throw Error('Not a local file');
  return resolved;
}

export async function loadImage(input: string) {
  const file = await local(input);
  const mime = types.get(path.extname(file).toLowerCase());
  if (!mime) throw Error('Unsupported image type');
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat();
    if (size > limit) throw Error('Image exceeds 20 MB');
    const buffer = Buffer.alloc(size);
    let pos = 0;
    while (pos < size) {
      const { bytesRead } = await handle.read(buffer, pos, size - pos, pos);
      if (!bytesRead) throw Error('Incomplete image');
      pos += bytesRead;
    }
    return { sizeBytes: size, dataUrl: 'data:image/' + mime + ';base64,' + buffer.toString('base64') };
  } finally { await handle.close(); }
}

export async function openLocal(input: string, reveal = false) {
  const file = await local(input);
  if (/\.(exe|bat|cmd|ps1|vbs|msi|scr|com|js|jse|wsf|lnk|url|hta|reg|cpl|msc|vbe|wsh|pif|scf|psm1|msix|application)$/i.test(file))
    throw Error('Executable file blocked');
  if (process.platform !== 'win32') throw Error('Windows only');
  if (reveal) await promisify(execFile)('explorer.exe', ['/select,', file]);
  else await promisify(execFile)('rundll32.exe', ['url.dll,FileProtocolHandler', file]);
}
