import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import JSZip from 'jszip';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const extRoot = path.resolve(__dirname, '..');

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/** Generate a crisp 128x128 logo PNG if not already present */
function ensureLogoPng() {
  const logoPath = path.join(extRoot, 'images', 'logo.png');
  if (fs.existsSync(logoPath)) return;
  fs.mkdirSync(path.dirname(logoPath), { recursive: true });

  const size = 128;
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0; // filter none
    for (let x = 0; x < size; x++) {
      const idx = rowStart + 1 + x * 4;
      const dx = x - 64;
      const dy = y - 64;
      const dist = Math.sqrt(dx * dx + dy * dy);
      // Dark rounded square with blue ACP ring
      if (dist > 34 && dist < 44) {
        raw[idx] = 76; raw[idx + 1] = 141; raw[idx + 2] = 255; raw[idx + 3] = 255;
      } else if (dist <= 14) {
        raw[idx] = 52; raw[idx + 1] = 199; raw[idx + 2] = 123; raw[idx + 3] = 255;
      } else {
        raw[idx] = 20; raw[idx + 1] = 24; raw[idx + 2] = 34; raw[idx + 3] = 255;
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const png = Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  fs.writeFileSync(logoPath, png);
}

async function pack() {
  ensureLogoPng();
  const zip = new JSZip();

  const filesToInclude = [
    'extension.json',
    'dist/index.js',
    'iframe/index.html',
    'images/logo.png',
  ];

  for (const rel of filesToInclude) {
    const full = path.join(extRoot, rel);
    if (!fs.existsSync(full)) {
      throw new Error(`Missing required extension file: ${full}`);
    }
    zip.file(rel.replace(/\\/g, '/'), fs.readFileSync(full));
  }

  const extJson = JSON.parse(fs.readFileSync(path.join(extRoot, 'extension.json'), 'utf8'));
  const outName = `${extJson.name}_v${extJson.version}.eext`;
  const outDir = path.join(extRoot, 'build');
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = path.join(outDir, outName);

  const buffer = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 9 },
  });
  fs.writeFileSync(outPath, buffer);
  console.log(`[pack-eext] Created ${outPath} (${buffer.length} bytes)`);
}

pack().catch((err) => {
  console.error('[pack-eext] Failed:', err);
  process.exit(1);
});
