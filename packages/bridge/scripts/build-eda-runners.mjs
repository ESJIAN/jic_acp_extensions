import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const bridgeRoot = path.resolve(__dirname, '..');
const extRoot = path.resolve(bridgeRoot, '..', 'extension');
const distDir = path.join(bridgeRoot, 'dist');

fs.mkdirSync(distDir, { recursive: true });

// 1. Static zero-arg selection poller for `lceda-pro invoke --code-file`
const pollBuild = await esbuild.build({
  stdin: {
    contents: `
      import { collectSelectionContext, selectionSignature } from './src/selection';
      export { collectSelectionContext, selectionSignature };
    `,
    resolveDir: extRoot,
    loader: 'ts',
  },
  bundle: true,
  format: 'iife',
  globalName: '__JlcAcpPoll',
  platform: 'browser',
  target: 'es2020',
  write: false,
});

const pollCode =
  pollBuild.outputFiles[0].text +
  '\nconst __ctx = await __JlcAcpPoll.collectSelectionContext(eda);\n' +
  'return { ctx: __ctx, sig: __JlcAcpPoll.selectionSignature(__ctx) };\n';

fs.writeFileSync(path.join(distDir, 'eda-poll-selection.js'), pollCode, 'utf8');

// 2. Parameterized RPC executor reading `__CLI__.args` for `lceda-pro invoke --args <json> --code-file`
const rpcBuild = await esbuild.build({
  stdin: {
    contents: `
      import { executeEdaRpc } from './src/rpc-handler';
      export { executeEdaRpc };
    `,
    resolveDir: extRoot,
    loader: 'ts',
  },
  bundle: true,
  format: 'iife',
  globalName: '__JlcAcpRpc',
  platform: 'browser',
  target: 'es2020',
  write: false,
});

const rpcCode =
  rpcBuild.outputFiles[0].text +
  '\nconst __req = (__CLI__ && __CLI__.args) || {};\n' +
  'return await __JlcAcpRpc.executeEdaRpc(eda, { type: "eda:rpc_request", id: String(__req.id || "cli"), method: __req.method, params: __req.params });\n';

fs.writeFileSync(path.join(distDir, 'eda-exec-rpc.js'), rpcCode, 'utf8');

console.log('[build-eda-runners] Built dist/eda-poll-selection.js and dist/eda-exec-rpc.js');
