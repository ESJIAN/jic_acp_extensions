import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import {
  JlcAcpBridgeServer,
  detectAgentPresets,
} from '../packages/bridge/dist/server.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const LCEDA_BIN = process.env.LCEDA_PRO_BIN || 'lceda-pro';

function runLceda(args) {
  const out = execFileSync(LCEDA_BIN, args, {
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  });
  const idx = out.indexOf('{');
  if (idx < 0) throw new Error(`Unexpected lceda-pro output: ${out}`);
  return JSON.parse(out.slice(idx));
}

function invokeInSession(sessionId, code) {
  const tmpFile = path.join(ROOT, 'packages', 'extension', 'dist', '.tmp-probe.js');
  fs.writeFileSync(tmpFile, code, 'utf8');
  try {
    const res = runLceda(['invoke', '--session', sessionId, '--code-file', tmpFile]);
    if (!res.ok) {
      throw new Error(`lceda-pro invoke failed: ${JSON.stringify(res.error)}`);
    }
    return res.value;
  } finally {
    try {
      fs.unlinkSync(tmpFile);
    } catch {}
  }
}

function waitForOpen(ws) {
  return new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
}

async function main() {
  console.log('=== [1/4] Checking live JLCEDA Pro session ===');
  const sessionsRes = runLceda(['session', 'list']);
  const guiSession =
    sessionsRes.value.find((s) => !s.headless && s.status === 'alive') ||
    sessionsRes.value[0];
  assert.ok(guiSession, 'Expected an alive JLCEDA Pro session');
  const sessionId = guiSession.sessionId;
  console.log(`[OK] Live session: ${sessionId} (${guiSession.title})`);

  console.log('\n=== [2/4] Starting v0.3.10 Bridge (CLI transport + Full Document Context) ===');
  const server = new JlcAcpBridgeServer({
    port: 0,
    persistConfig: false,
    enableCliTransport: true,
  });
  await server.start();
  const port = server.addressPort;
  const wsUrl = `ws://127.0.0.1:${port}`;
  const httpUrl = `http://127.0.0.1:${port}`;
  console.log(`[OK] Bridge started on ${wsUrl}`);

  const panelWs = new WebSocket(wsUrl);
  await waitForOpen(panelWs);
  panelWs.send(JSON.stringify({ type: 'hello', role: 'panel', hasEda: false, version: '0.3.10' }));

  // Save user's original selection and select a SINGLE resistor (or passive component) to test single-component role deduction!
  const selSetup = invokeInSession(
    sessionId,
    `const doc = await eda.dmt_SelectControl.getCurrentDocumentInfo();
     if (doc?.documentType === 1) {
       const origIds = (await eda.sch_SelectControl.getAllSelectedPrimitives_PrimitiveId()) || [];
       const comps = (await eda.sch_PrimitiveComponent.getAll()) || [];
       const resistor = comps.find(c => /^R\\d+/i.test(c.getState_Designator?.() || '')) || comps[0];
       const targetId = resistor ? resistor.getState_PrimitiveId() : null;
       const targetDes = resistor ? resistor.getState_Designator() : null;
       if (targetId) {
         eda.sch_SelectControl.clearSelected();
         await eda.sch_SelectControl.doSelectPrimitives([targetId]);
       }
       return { docType: 'schematic', origIds, targetId, targetDes };
     } else {
       const origIds = (await eda.pcb_SelectControl.getAllSelectedPrimitives_PrimitiveId()) || [];
       const comps = (await eda.pcb_PrimitiveComponent.getAll()) || [];
       const resistor = comps.find(c => /^R\\d+/i.test(c.getState_Designator?.() || '')) || comps[0];
       const targetId = resistor ? resistor.getState_PrimitiveId() : null;
       const targetDes = resistor ? resistor.getState_Designator() : null;
       if (targetId) {
         await eda.pcb_SelectControl.clearSelected();
         await eda.pcb_SelectControl.doSelectPrimitives([targetId]);
       }
       return { docType: 'pcb', origIds, targetId, targetDes };
     }`
  );

  try {
    console.log('[OK] Selected single target component for context test:', selSetup);

    const fullRes = await fetch(`${httpUrl}/full-context`).then((r) => r.json());
    assert.equal(fullRes.ok, true);
    assert.ok(fullRes.context.componentCount > 0, 'Full document context must extract all components');
    assert.ok(fullRes.context.netCount > 0, 'Full document context must extract complete netlist connections');
    console.log('[OK] Full Document Context extracted:', {
      documentType: fullRes.context.document.documentType,
      documentName: fullRes.context.document.name,
      componentCount: fullRes.context.componentCount,
      netCount: fullRes.context.netCount,
      sampleNets: fullRes.context.nets.slice(0, 5),
    });

    console.log('\n=== [3/4] Testing Real Antigravity CLI (agy acp) with Single Selected Component + Full Topology ===');
    const presets = detectAgentPresets();
    const agyPreset = presets.find((p) => p.id === 'antigravity' && p.available);
    assert.ok(agyPreset, 'Antigravity CLI preset must be detected and available on this machine');
    console.log(`[OK] Detected Antigravity CLI preset: ${agyPreset.command} ${agyPreset.args.join(' ')}`);

    panelWs.send(
      JSON.stringify({
        type: 'agent:configure',
        config: {
          command: agyPreset.command,
          args: agyPreset.args,
          cwd: ROOT,
          attachSelection: true,
          attachFullDocument: true,
          includeFullJson: true,
          enableOfficialLcedaMcp: false,
        },
        restart: true,
      })
    );

    const agyReady = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ state: 'timeout' }), 25000);
      const onMsg = (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.type === 'bridge:status') {
          const isAgy = String(msg.status.agentInfo?.name || '').toLowerCase().includes('antigravity');
          if (msg.status.agentState === 'ready' && isAgy) {
            clearTimeout(timer);
            panelWs.off('message', onMsg);
            resolve({ state: 'ready', status: msg.status });
          } else if (msg.status.agentState === 'error') {
            clearTimeout(timer);
            panelWs.off('message', onMsg);
            resolve({ state: 'error', error: msg.status.agentError });
          }
        }
      };
      panelWs.on('message', onMsg);
    });

    console.log('[OK] Antigravity CLI ACP ready:', {
      state: agyReady.state,
      agentInfo: agyReady.status?.agentInfo,
      currentModelId: agyReady.status?.currentModelId,
      modelCount: agyReady.status?.availableModels?.length,
    });
    assert.equal(agyReady.state, 'ready', 'Antigravity CLI must initialize and reach ready state');

    const chunks = [];
    let promptMeta = null;
    const promptDone = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ timeout: true }), 60000);
      const onMsg = (raw) => {
        const msg = JSON.parse(String(raw));
        if (msg.type === 'session:prompt_started') {
          promptMeta = {
            attachedCount: msg.attachedCount,
            attachedFullDoc: msg.attachedFullDoc,
          };
        }
        if (msg.type === 'session:event') {
          const u = msg.payload?.update;
          if (u?.sessionUpdate === 'agent_message_chunk' && u.content?.text) {
            chunks.push(u.content.text);
          }
        }
        if (msg.type === 'session:permission_request') {
          panelWs.send(
            JSON.stringify({
              type: 'chat:permission_response',
              requestId: msg.payload.requestId,
              outcome: { outcome: 'selected', optionId: msg.payload.options?.[0]?.optionId || 'allow_once' },
            })
          );
        }
        if (msg.type === 'session:prompt_finished') {
          clearTimeout(timer);
          panelWs.off('message', onMsg);
          resolve({ error: msg.error, stopReason: msg.stopReason });
        }
      };
      panelWs.on('message', onMsg);
      // Note: Do NOT pass attachFullDocument explicitly — verify it defaults to TRUE!
      panelWs.send(
        JSON.stringify({
          type: 'chat:prompt',
          text: '请结合全局图纸连接关系，只用2~3句话中文解读我当前鼠标选中的这一个元件在电路里起什么具体作用、连到了哪颗芯片的哪个引脚？不要调用文件修改工具。',
        })
      );
    });

    const answer = chunks.join('').trim();
    console.log('[OK] Prompt attachment flags:', promptMeta);
    console.log('[OK] Antigravity CLI outcome:', promptDone);
    console.log('[OK] Antigravity CLI single-component circuit interpretation:\n' + answer);

    assert.equal(promptMeta?.attachedCount, 1, 'Should attach the 1 selected component');
    assert.equal(promptMeta?.attachedFullDoc, true, 'attachFullDocument MUST be true by default');
    assert.ok(answer.length > 15, 'Antigravity CLI should return a real circuit analysis');

    console.log('\n=== [4/4] Restoring original user selection ===');
  } finally {
    invokeInSession(
      sessionId,
      `const docType = ${JSON.stringify(selSetup.docType)};
       const origIds = ${JSON.stringify(selSetup.origIds)};
       if (docType === 'schematic') {
         eda.sch_SelectControl.clearSelected();
         if (origIds.length > 0) await eda.sch_SelectControl.doSelectPrimitives(origIds);
       } else {
         await eda.pcb_SelectControl.clearSelected();
         if (origIds.length > 0) await eda.pcb_SelectControl.doSelectPrimitives(origIds);
       }
       return true;`
    );
    panelWs.close();
    await server.close();
  }

  console.log('\n=== ALL v0.3.10 LIVE CLOSED-LOOP TESTS PASSED ===');
}

main().catch((err) => {
  console.error('[LIVE-CLOSED-LOOP FAILED]', err);
  process.exit(1);
});
