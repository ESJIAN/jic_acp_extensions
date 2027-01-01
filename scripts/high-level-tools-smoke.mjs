import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jlc-acp-smoke-'));
const bundlePath = path.join(tmpDir, 'rpc-handler.mjs');

await esbuild.build({
  entryPoints: [path.join(repoRoot, 'packages/extension/src/rpc-handler.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'es2020',
  outfile: bundlePath,
});

const { executeEdaRpc } = await import(new URL(`file:///${bundlePath.replace(/\\/g, '/')}`).href);

function createMockEda({ drcMode = 'missing' } = {}) {
  let writeCount = 0;
  const createdLines = [];

  const comps = [
    { id: 'c_r1', des: 'R1', x: 900, y: 500, rot: 0 },
    { id: 'c_r2', des: 'R2', x: 1120, y: 520, rot: 0 },
    { id: 'c_u1', des: 'U1', x: 1000, y: 500, rot: 0 },
  ].map((c) => ({
    _data: c,
    getState_PrimitiveId: () => c.id,
    getState_Designator: () => c.des,
    getState_X: () => c.x,
    getState_Y: () => c.y,
    getState_Rotation: () => c.rot,
    setState_X(v) { c.x = v; },
    setState_Y(v) { c.y = v; },
    async done() { writeCount++; },
  }));

  const pads = [
    { id: 'p1', parent: 'c_r1', x: 880, y: 500, w: 20, h: 20 },
    { id: 'p2', parent: 'c_r1', x: 920, y: 500, w: 20, h: 20 },
    { id: 'p3', parent: 'c_r2', x: 1100, y: 520, w: 20, h: 20 },
    { id: 'p4', parent: 'c_r2', x: 1140, y: 520, w: 20, h: 20 },
  ].map((p) => ({
    getState_PrimitiveId: () => p.id,
    getState_ParentPrimitiveId: () => p.parent,
    getState_X: () => p.x,
    getState_Y: () => p.y,
    getState_Width: () => p.w,
    getState_Height: () => p.h,
  }));

  const labels = [
    { id: 'lbl_r1', text: 'R1', x: 880, y: 500, rot: 0, fs: 24 },
    { id: 'lbl_r2', text: 'R2', x: 1200, y: 650, rot: 0, fs: 24 },
  ].map((l) => ({
    _data: l,
    getState_PrimitiveId: () => l.id,
    getState_Text: () => l.text,
    getState_X: () => l.x,
    getState_Y: () => l.y,
    getState_Rotation: () => l.rot,
    getState_FontSize: () => l.fs,
    setState_X(v) { l.x = v; },
    setState_Y(v) { l.y = v; },
    async done() { writeCount++; },
  }));

  const pours = [
    {
      getState_PrimitiveId: () => 'pour_1',
      getState_Net: () => 'GND',
      getState_Layer: () => 2,
      getState_PourFillMethod: () => 'solid',
      getState_PourPriority: () => 1,
      getState_Clearance: () => 10,
      getState_LineWidth: () => 8,
    },
  ];

  const eda = {
    dmt_SelectControl: {
      getCurrentDocumentInfo: async () => ({
        uuid: 'pcb-smoke-1',
        name: 'SmokeBoard.epcb',
        documentType: 3,
      }),
    },
    dmt_Project: {
      getCurrentProjectInfo: async () => ({
        uuid: 'proj-smoke-1',
        name: 'SmokeProj',
      }),
    },
    pcb_PrimitiveComponent: { getAll: async () => comps },
    pcb_PrimitivePad: { getAll: async () => pads },
    pcb_PrimitiveString: { getAll: async () => labels },
    pcb_PrimitiveAttribute: { getAll: async () => [] },
    pcb_PrimitivePour: { getAll: async () => pours },
    pcb_PrimitiveLine: {
      getAll: async () => createdLines,
      create: async (net, layer, sx, sy, ex, ey, w) => {
        writeCount++;
        const line = {
          primitiveId: `line_${createdLines.length + 1}`,
          net, layer, startX: sx, startY: sy, endX: ex, endY: ey, width: w,
          getState_PrimitiveId: () => `line_${createdLines.length + 1}`,
        };
        createdLines.push(line);
        return line;
      },
    },
    pcb_Net: {
      getAllNets: async () => [{ net: 'GND', length: 120 }],
      getNetlist: async () => JSON.stringify({ components: {} }),
    },
  };

  if (drcMode === 'boolean') {
    eda.pcb_Drc = { check: async () => true };
  } else if (drcMode === 'structured') {
    eda.pcb_Drc = {
      check: async () => [{ type: 'unconnected', net: '3V3', message: 'unconnected net 3V3' }],
    };
  }

  return {
    eda,
    getWriteCount: () => writeCount,
    getCreatedLines: () => createdLines,
  };
}

async function testMcpToolsList() {
  const mcpPath = path.join(repoRoot, 'packages/bridge/dist/mcp-stdio.js');
  const child = spawn(process.execPath, [mcpPath], { stdio: ['pipe', 'pipe', 'pipe'] });
  const out = await new Promise((resolve, reject) => {
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += String(chunk);
      if (buf.includes('\n')) {
        child.kill();
        resolve(buf.trim());
      }
    });
    child.on('error', reject);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n');
  });
  const parsed = JSON.parse(out);
  const names = parsed.result.tools.map((t) => t.name);
  for (const required of [
    'eda_pcb_align_check',
    'eda_pcb_route_batch',
    'eda_pcb_label_fit',
    'eda_pcb_capabilities',
    'eda_doc_context',
  ]) {
    assert.ok(names.includes(required), `MCP tools/list should include ${required}`);
  }
  console.log('[smoke] MCP tools/list registration OK:', names.length, 'tools');
}

async function run() {
  // 1. pcb.capabilities (read-only)
  {
    const m = createMockEda({ drcMode: 'boolean' });
    let mutated = false;
    const res = await executeEdaRpc(m.eda, { type: 'eda:rpc_request', id: '1', method: 'eda_pcb_capabilities', params: {} }, () => { mutated = true; });
    assert.equal(res.ok, true);
    assert.equal(res.result.readOnly, true);
    assert.equal(res.result.isPcbActive, true);
    assert.equal(res.result.pourCapabilities.existingCount, 1);
    assert.deepEqual(res.result.pourCapabilities.observedParameters.nets, ['GND']);
    assert.deepEqual(res.result.pourCapabilities.observedParameters.clearancesMil, [10]);
    assert.equal(m.getWriteCount(), 0);
    assert.equal(mutated, false);
    console.log('[smoke] eda_pcb_capabilities OK (read-only, pour params observed)');
  }

  // 2. pcb.alignCheck: preview does not write; apply without auth rejected; apply with auth writes
  {
    const m = createMockEda();
    let mutated = false;
    const preview = await executeEdaRpc(m.eda, {
      type: 'eda:rpc_request', id: '2', method: 'eda_pcb_align_check',
      params: { designators: ['R1', 'R2'], axis: 'x', axisValue: 1000, minGapMil: 40, apply: false },
    }, () => { mutated = true; });
    assert.equal(preview.ok, true);
    assert.equal(preview.result.mode, 'preview');
    assert.equal(preview.result.applied, false);
    assert.equal(preview.result.placements.length, 2);
    assert.equal(preview.result.pairChecks.length, 1);
    assert.equal(m.getWriteCount(), 0, 'Preview must never write');
    assert.equal(mutated, false, 'Preview must not trigger onAfterMutate');

    const denied = await executeEdaRpc(m.eda, {
      type: 'eda:rpc_request', id: '3', method: 'eda_pcb_align_check',
      params: { designators: ['R1', 'R2'], axis: 'x', axisValue: 1000, apply: true },
    }, () => { mutated = true; });
    assert.equal(denied.ok, false, 'apply=true without authorized=true must fail');
    assert.equal(m.getWriteCount(), 0);

    const applied = await executeEdaRpc(m.eda, {
      type: 'eda:rpc_request', id: '4', method: 'eda_pcb_align_check',
      params: { designators: ['R1', 'R2'], axis: 'x', axisValue: 1000, minGapMil: 40, apply: true, authorized: true },
    }, () => { mutated = true; });
    assert.equal(applied.ok, true);
    assert.equal(applied.result.applied, true);
    assert.equal(m.getWriteCount(), 2);
    assert.equal(mutated, true);
    console.log('[smoke] eda_pcb_align_check OK (preview/auth-deny/authorized-apply)');
  }

  // 3. pcb.routeBatch: preview, auth-deny, unknown unconnected status (missing & boolean), structured verified, apply
  {
    const mMissing = createMockEda({ drcMode: 'missing' });
    const prev = await executeEdaRpc(mMissing.eda, {
      type: 'eda:rpc_request', id: '5', method: 'eda_pcb_route_batch',
      params: {
        routes: [{ net: '3V3', layer: 1, lineWidth: 10, points: [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 50 }] }],
        apply: false,
      },
    });
    assert.equal(prev.ok, true);
    assert.equal(prev.result.segmentCount, 2);
    assert.equal(prev.result.totalLengthMil, 150);
    assert.equal(prev.result.unconnectedCheck.status, 'unknown');
    assert.equal(mMissing.getWriteCount(), 0);

    const mBool = createMockEda({ drcMode: 'boolean' });
    const boolRes = await executeEdaRpc(mBool.eda, {
      type: 'eda:rpc_request', id: '6', method: 'eda_pcb_route_batch',
      params: {
        routes: [{ net: '3V3', layer: 1, lineWidth: 10, points: [{ x: 0, y: 0 }, { x: 50, y: 0 }] }],
        apply: false,
      },
    });
    assert.equal(boolRes.ok, true);
    assert.equal(boolRes.result.unconnectedCheck.status, 'unknown');
    assert.equal(boolRes.result.unconnectedCheck.drcPassed, true);

    const mStruct = createMockEda({ drcMode: 'structured' });
    const denied = await executeEdaRpc(mStruct.eda, {
      type: 'eda:rpc_request', id: '7', method: 'eda_pcb_route_batch',
      params: {
        routes: [{ net: '3V3', layer: 1, lineWidth: 10, points: [{ x: 0, y: 0 }, { x: 50, y: 0 }] }],
        apply: true,
      },
    });
    assert.equal(denied.ok, false);
    assert.equal(mStruct.getWriteCount(), 0);

    const applied = await executeEdaRpc(mStruct.eda, {
      type: 'eda:rpc_request', id: '8', method: 'eda_pcb_route_batch',
      params: {
        routes: [{ net: '3V3', layer: 1, lineWidth: 10, points: [{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 50 }] }],
        apply: true,
        authorized: true,
      },
    });
    assert.equal(applied.ok, true);
    assert.equal(applied.result.applied, true);
    assert.equal(applied.result.createdCount, 2);
    assert.equal(applied.result.unconnectedCheck.status, 'verified');
    assert.equal(applied.result.unconnectedCheck.unconnectedCount, 1);
    assert.deepEqual(applied.result.unconnectedCheck.unconnectedNets, ['3V3']);
    console.log('[smoke] eda_pcb_route_batch OK (preview/auth-deny/unknown/verified/apply)');
  }

  // 4. pcb.labelFit: preview moves colliding R1 label without writing; auth-deny; apply writes
  {
    const m = createMockEda();
    const prev = await executeEdaRpc(m.eda, {
      type: 'eda:rpc_request', id: '9', method: 'eda_pcb_label_fit',
      params: { clearanceMil: 8, apply: false },
    });
    assert.equal(prev.ok, true);
    assert.equal(prev.result.totalLabels, 2);
    assert.equal(prev.result.movedCount, 1, 'Only colliding R1 label should move');
    assert.equal(m.getWriteCount(), 0);

    const denied = await executeEdaRpc(m.eda, {
      type: 'eda:rpc_request', id: '10', method: 'eda_pcb_label_fit',
      params: { clearanceMil: 8, apply: true },
    });
    assert.equal(denied.ok, false);
    assert.equal(m.getWriteCount(), 0);

    const applied = await executeEdaRpc(m.eda, {
      type: 'eda:rpc_request', id: '11', method: 'eda_pcb_label_fit',
      params: { clearanceMil: 8, apply: true, authorized: true },
    });
    assert.equal(applied.ok, true);
    assert.equal(applied.result.applied, true);
    assert.equal(m.getWriteCount(), 1);
    console.log('[smoke] eda_pcb_label_fit OK (preview/auth-deny/authorized-apply)');
  }

  // 5. doc.context: field validation, exact projection (no unrelated keys), full interface compatibility
  {
    const m = createMockEda();
    const emptyErr = await executeEdaRpc(m.eda, {
      type: 'eda:rpc_request', id: '12', method: 'eda_doc_context',
      params: { fields: [] },
    });
    assert.equal(emptyErr.ok, false, 'Empty fields must fail validation');

    const badErr = await executeEdaRpc(m.eda, {
      type: 'eda:rpc_request', id: '13', method: 'eda_doc_context',
      params: { fields: ['document', 'nonExistentField'] },
    });
    assert.equal(badErr.ok, false, 'Unknown field must fail validation');
    assert.match(badErr.error, /nonExistentField/);

    const filtered = await executeEdaRpc(m.eda, {
      type: 'eda:rpc_request', id: '14', method: 'eda_doc_context',
      params: { fields: ['document', 'componentCount', 'pcb.pourCount'] },
    });
    assert.equal(filtered.ok, true);
    assert.deepEqual(Object.keys(filtered.result).sort(), ['componentCount', 'document', 'pcb']);
    assert.deepEqual(Object.keys(filtered.result.pcb), ['pourCount']);
    assert.equal(filtered.result.pcb.pourCount, 1);
    assert.equal(filtered.result.components, undefined, 'Must not include unrequested components');
    assert.equal(filtered.result.nets, undefined, 'Must not include unrequested nets');

    const full = await executeEdaRpc(m.eda, {
      type: 'eda:rpc_request', id: '15', method: 'eda_get_full_document_context',
      params: {},
    });
    assert.equal(full.ok, true);
    assert.ok(Array.isArray(full.result.components), 'Full interface must remain compatible');
    assert.ok(full.result.pcb && Array.isArray(full.result.pcb.pours));
    assert.equal(m.getWriteCount(), 0);
    console.log('[smoke] eda_doc_context OK (validation/projection/full-compat)');
  }

  await testMcpToolsList();
  console.log('[smoke] ALL HIGH-LEVEL TOOL SMOKE TESTS PASSED');
}

try {
  await run();
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
