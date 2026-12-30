import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const extRoot = path.resolve(__dirname, '..');

const template = fs.readFileSync(path.join(extRoot, 'src', 'iframe-template.html'), 'utf8');
const tokensCss = fs.readFileSync(path.join(extRoot, 'src', 'ui', 'tokens.css'), 'utf8');
const stylesCss = fs.readFileSync(path.join(extRoot, 'src', 'ui', 'styles.css'), 'utf8');
const panelJs = fs.readFileSync(path.join(extRoot, 'dist', 'panel.js'), 'utf8');

const combinedCss = `${tokensCss}\n${stylesCss}`.replace(/<\/style>/gi, '<\\/style>');
// Escape `</script>` inside JS literals safely so inline HTML never terminates early
const safeJs = panelJs.replace(/<\/script>/gi, '<\\/script>');

const html = template
  .replace('/*__STYLES_BUNDLE__*/', () => combinedCss)
  .replace('/*__PANEL_BUNDLE__*/', () => safeJs);

const outDir = path.join(extRoot, 'iframe');
fs.mkdirSync(outDir, { recursive: true });
const outPath = path.join(outDir, 'index.html');
fs.writeFileSync(outPath, html, 'utf8');
console.log(`[build-iframe] Built ${outPath} (${Buffer.byteLength(html)} bytes)`);
