// Run after npm run build; no running editor, configured agent or user logs needed.
import { build } from 'esbuild';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';
import { JlcAcpBridgeServer, detectAgentPresets, getBuiltInMockAgentConfig } from '../packages/bridge/dist/server.js';
import { AcpClient } from '../packages/bridge/dist/acp-client.js';
import { discoverSkills } from '../packages/bridge/dist/skills.js';
import * as telemetry from '../packages/bridge/dist/telemetry.js';
import { formatSelectionContextText, formatFullDocumentContextText } from '@jlc-acp/protocol';

async function time(label, fn, n = 1) {
  const start = performance.now();
  let result;
  for (let i = 0; i < n; i++) result = await fn();
  console.log(label, ((performance.now() - start) / n).toFixed(3), 'ms');
  return result;
}
const server = await time('bridge construct + listen (CLI disabled)', async () => {
  const s = new JlcAcpBridgeServer({ port: 0, persistConfig: false, enableCliTransport: false });
  await s.start();
  return s;
});
try {
  const health = () => fetch('http://127.0.0.1:' + server.addressPort + '/health').then(r => r.json());
  await health();
  await time('health', health, 20);
} finally { await server.close(); }
await time('preset repeat', detectAgentPresets, 3);
const skills = () => discoverSkills({ command: 'codex', args: [] });
console.log('skills', (await time('skills cold', skills)).length);
await time('skills repeat', skills, 10);
const agent = new AcpClient(getBuiltInMockAgentConfig(), () => []);
const request = agent.sendRequest.bind(agent);
agent.sendRequest = (method, params) => time(method, () => request(method, params));
try {
  await time('mock start', () => agent.start());
  await agent.sendPrompt('hello');
  await agent.stop();
  await time('mock second start', () => agent.start());
} finally { await agent.stop(); }
await time('node spawn control', () => execFileSync(process.execPath, ['-v']), 3);
const tmp = await mkdtemp('packages/extension/build/bench-');
try {
  process.env.JLC_ACP_TELEMETRY_PATH = tmp + '/test.jsonl';
  await time('100 telemetry submissions', () => {
    for (let i = 0; i < 100; i++) telemetry.writeTelemetryEvent({event:'eda_rpc', durationMs:i});
  });
  await time('remaining flush', () => telemetry.flushTelemetry?.());
  if ((await readFile(process.env.JLC_ACP_TELEMETRY_PATH, 'utf8')).trim().split('\n').length !== 100) throw Error('lost records');
} finally { await rm(tmp, {recursive:true}); }
const bundle = await build({stdin:{contents:"export * from './packages/extension/src/selection'; export * from './packages/extension/src/full-context';",resolveDir:process.cwd()}, bundle:true, format:'esm',write:false});
const api = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'));
const parts = Array.from({length:100}, (_,i) => ({getState_Designator:()=> 'R'+i, getState_PrimitiveId:()=>String(i)}));
const eda = {
  dmt_SelectControl:{getCurrentDocumentInfo:()=>delay(5,{documentType:1,uuid:'test'})},
  dmt_Project:{getCurrentProjectInfo:()=>delay(5,{})},
  sch_SelectControl:{getAllSelectedPrimitives:()=>delay(5,parts),getCurrentMousePosition:()=>delay(5,{x:1,y:1})},
  sch_Netlist:{getNetlist:()=>delay(5,'{}')},
  sch_PrimitiveComponent:{getAll:()=>delay(5,parts)}, sch_PrimitiveWire:{getAll:()=>delay(5,[])},
};
const sel = await time('selection (5ms mock APIs)', () => api.collectSelectionContext(eda), 10);
const full = await time('schematic (5ms mock APIs)', () => api.collectFullDocumentContext(eda), 10);
const text = await time('selection + JSON', () => formatSelectionContextText(sel,true), 500);
console.log('selection bytes',Buffer.byteLength(text));
await time('full format', () => formatFullDocumentContextText(full), 500);
await time('full JSON', () => JSON.stringify(full), 500);
