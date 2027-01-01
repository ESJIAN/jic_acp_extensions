import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { JlcAcpBridgeServer } from '../packages/bridge/dist/server.js';

const telemetryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jlc-acp-e2e-telemetry-'));
const telemetryFile = path.join(telemetryDir, 'usage-ops.jsonl');
process.env.JLC_ACP_TELEMETRY_PATH = telemetryFile;

function waitForOpen(ws) {
  return new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
}

async function run() {
  const server = new JlcAcpBridgeServer({
    port: 0,
    persistConfig: false,
    enableCliTransport: false,
  });

  await server.start();
  const port = server.addressPort;
  const url = `ws://127.0.0.1:${port}`;
  console.log(`[e2e] Bridge started on ${url}`);

  const extWs = new WebSocket(url);
  const panelWs = new WebSocket(url);
  await Promise.all([waitForOpen(extWs), waitForOpen(panelWs)]);

  const receivedChunks = [];
  let sawThought = false;
  let sawCommands = false;
  let sawPermission = false;
  let sawAutoApproveLog = false;
  let sawModeChangedPlan = false;
  let sawContextInPanel = false;
  let latestStatus = null;
  let promptDoneResolve;
  let promptDone = new Promise((resolve, reject) => {
    promptDoneResolve = { resolve, reject };
  });

  // Simulate EasyEDA Pro extension handling RPC requests
  extWs.on('message', (data) => {
    const msg = JSON.parse(String(data));
    if (msg.type === 'eda:rpc_request') {
      if (msg.method === 'eda_execute_js') {
        extWs.send(
          JSON.stringify({
            type: 'eda:rpc_response',
            id: msg.id,
            ok: true,
            result: { executed: true, code: msg.params?.code, designators: ['R1', 'U1'] },
          })
        );
      } else if (msg.method === 'eda_get_full_document_context') {
        extWs.send(
          JSON.stringify({
            type: 'eda:rpc_response',
            id: msg.id,
            ok: true,
            result: {
              timestamp: Date.now(),
              document: {
                uuid: 'sch-001',
                name: 'MainBoard.esch',
                documentType: 'schematic',
                projectName: 'DemoProject',
              },
              componentCount: 2,
              netCount: 2,
              components: [
                { designator: 'R1', value: '10k' },
                { designator: 'U1', name: 'ESP32-S3-WROOM-1' },
              ],
              nets: [
                { net: 'EN', pins: ['U1.3(EN)', 'R1.1'] },
                { net: 'VCC', pins: ['U1.2(3V3)', 'R1.2'] },
              ],
              schematic: { wireCount: 4 },
            },
          })
        );
      } else {
        extWs.send(
          JSON.stringify({
            type: 'eda:rpc_response',
            id: msg.id,
            ok: true,
            result: { ok: true },
          })
        );
      }
    }
  });

  // Simulate Panel receiving streaming ACP updates & approving permission
  let stopOn = '';
  let permissionClosed = false;
  panelWs.on('message', (data) => {
    const msg = JSON.parse(String(data));
    if (msg.type === 'bridge:status') {
      latestStatus = msg.status;
    }
    if (msg.type === 'session:mode_changed' && msg.currentModeId === 'plan') {
      sawModeChangedPlan = true;
    }
    if (msg.type === 'agent:log' && String(msg.text || '').includes('[auto-approve]')) {
      sawAutoApproveLog = true;
    }
    if (msg.type === 'context:updated' && msg.context?.selectedCount === 2) {
      sawContextInPanel = true;
    }
    if (msg.type === 'session:event') {
      const u = msg.payload?.update;
      if (u?.sessionUpdate === 'available_commands_update') {
        sawCommands = u.availableCommands.some(command => command.name === 'perm');
      }
      if (u?.sessionUpdate === 'agent_thought_chunk') {
        sawThought = true;
      }
      if (u?.sessionUpdate === 'agent_message_chunk' && u.content?.text) {
        receivedChunks.push(u.content.text);
        if (stopOn === 'chunk') {
          stopOn = '';
          panelWs.send(JSON.stringify({ type: 'prompt:cancel' }));
        }
      }
    }
    if (msg.type === 'session:permission_resolved') permissionClosed = true;
    if (msg.type === 'session:permission_request') {
      if (stopOn === 'permission') {
        stopOn = '';
        panelWs.send(JSON.stringify({ type: 'chat:cancel' }));
        return;
      }
      sawPermission = true;
      panelWs.send(
        JSON.stringify({
          type: 'chat:permission_response',
          requestId: msg.payload.requestId,
          outcome: { outcome: 'selected', optionId: 'allow_once' },
        })
      );
    }
    if (msg.type === 'session:prompt_finished') {
      if (msg.error) promptDoneResolve.reject(new Error(msg.error));
      else promptDoneResolve.resolve(msg);
    }
  });

  extWs.send(JSON.stringify({ type: 'hello', role: 'extension', version: '0.3.10' }));
  panelWs.send(JSON.stringify({ type: 'hello', role: 'panel', version: '0.3.10' }));

  // Push simulated schematic mouse selection
  extWs.send(
    JSON.stringify({
      type: 'context:update',
      context: {
        timestamp: Date.now(),
        document: {
          uuid: 'sch-001',
          name: 'MainBoard.esch',
          documentType: 'schematic',
          projectName: 'DemoProject',
        },
        selectedCount: 2,
        primitives: [
          {
            primitiveId: 'prim_r1',
            primitiveType: 'Component',
            designator: 'R1',
            value: '10k',
            footprint: 'R0603',
            x: 120,
            y: 240,
          },
          {
            primitiveId: 'prim_u1',
            primitiveType: 'Component',
            designator: 'U1',
            name: 'ESP32-S3-WROOM-1',
            x: 300,
            y: 200,
          },
        ],
      },
    })
  );

  // Wait briefly for hello & selection broadcast
  await new Promise((r) => setTimeout(r, 150));

  // Verify HTTP MCP RPC relay works end-to-end
  const rpcRes = await fetch(`http://127.0.0.1:${port}/internal/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      method: 'eda_execute_js',
      params: { code: 'return 42;' },
    }),
  });
  const rpcJson = await rpcRes.json();
  assert.equal(rpcJson.ok, true, 'MCP RPC relay should succeed');
  assert.deepEqual(rpcJson.result.designators, ['R1', 'U1']);
  console.log('[e2e] MCP RPC relay OK:', rpcJson.result);

  // Send ACP prompt with /perm to exercise context injection + streaming + permission approval
  panelWs.send(
    JSON.stringify({
      type: 'chat:prompt',
      text: '帮我检查这两个选中元件 /perm',
      attachSelection: true,
    })
  );

  await promptDone;
  const fullText = receivedChunks.join('');

  assert.equal(sawContextInPanel, true, 'Panel should receive context:updated');
  assert.equal(sawCommands, true, 'Should forward runtime commands');
  assert.equal(sawThought, true, 'Should stream agent_thought_chunk');
  assert.equal(sawPermission, true, 'Should handle session/request_permission');
  assert.ok(fullText.includes('精确选中图元'), 'Agent should see injected selection context');
  assert.ok(fullText.includes('完整原理图/PCB 元件与网络连接拓扑'), 'Agent should see full document context by default');
  assert.ok(fullText.includes('Selected Objects Count: 2'), 'Agent should receive selected object count');
  assert.ok(fullText.includes('allow_once'), 'Agent should receive approved permission outcome');

  // Verify ACP modes returned by session/new and switching via agent:set_mode without restart
  const initialSessionId = latestStatus?.sessionId;
  assert.ok(initialSessionId, 'Should have active sessionId');
  async function turn(text, stop = '') {
    stopOn = stop;
    const done = new Promise((resolve, reject) => {
      promptDoneResolve = { resolve, reject };
    });
    panelWs.send(JSON.stringify({ type: 'chat:prompt', text, attachSelection: false, attachFullDocument: false }));
    const timeout = setTimeout(() => promptDoneResolve.reject(Error('Turn timed out: ' + text)), 6000);
    const result = await done.finally(() => clearTimeout(timeout));
    assert.equal(latestStatus.agentState, 'ready');
    assert.equal(latestStatus.sessionId, initialSessionId);
    assert.equal(result.stopReason, stop ? 'cancelled' : 'end_turn');
  }
  permissionClosed = false;
  await turn('/perm', 'permission');
  assert.ok(permissionClosed);
  await turn('/slow stop', 'chunk');
  await turn('interrupt replacement');
  await turn('/slow natural');
  await turn('queued first');
  await turn('queued second');
  console.log('[e2e] Stop, pending permission cancellation and immediate same-session reuse OK');
  assert.equal(latestStatus?.autoApprovePermissions, false, 'autoApprovePermissions should default to false');
  assert.ok(Array.isArray(latestStatus?.availableModes) && latestStatus.availableModes.length >= 3, 'Mock agent should expose availableModes');
  assert.equal(latestStatus?.currentModeId, 'default', 'Initial mode should be default');

  panelWs.send(JSON.stringify({ type: 'agent:set_mode', modeId: 'plan' }));
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(sawModeChangedPlan, true, 'Should broadcast session:mode_changed for plan mode');
  assert.equal(latestStatus?.currentModeId, 'plan', 'Status currentModeId should update to plan');
  assert.equal(latestStatus?.sessionId, initialSessionId, 'Mode switch must not restart session');

  // Verify config:update toggles autoApprovePermissions without restarting session
  panelWs.send(JSON.stringify({ type: 'config:update', config: { autoApprovePermissions: true } }));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(latestStatus?.autoApprovePermissions, true, 'autoApprovePermissions should update to true');
  assert.equal(latestStatus?.sessionId, initialSessionId, 'config:update must not restart session');

  // Exercise /perm under auto-approve: must NOT emit session:permission_request and must auto-pick allow_always
  receivedChunks.length = 0;
  sawPermission = false;
  promptDone = new Promise((resolve, reject) => {
    promptDoneResolve = { resolve, reject };
  });
  panelWs.send(
    JSON.stringify({
      type: 'chat:prompt',
      text: '自动放行测试 /perm',
      attachSelection: false,
    })
  );
  await promptDone;
  const autoText = receivedChunks.join('');
  assert.equal(sawPermission, false, 'Auto-approve must not block on manual permission request');
  assert.equal(sawAutoApproveLog, true, 'Auto-approve should emit audit log event');
  assert.ok(autoText.includes('allow_always'), 'Auto-approve should prefer allow_always option');

  // Exercise /ask to verify mock agent emits structured acp-choices block
  receivedChunks.length = 0;
  promptDone = new Promise((resolve, reject) => {
    promptDoneResolve = { resolve, reject };
  });
  panelWs.send(
    JSON.stringify({
      type: 'chat:prompt',
      text: '/ask',
      attachSelection: false,
    })
  );
  await promptDone;
  const askText = receivedChunks.join('');
  assert.ok(askText.includes('```acp-choices'), 'Mock /ask command should emit acp-choices fenced block');
  assert.ok(askText.includes('滤波电容布局采用哪种方案？'), 'Mock /ask block should contain question text');

  // Exercise image-only prompt with ACP image content block
  const TINY_PNG_BASE64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  receivedChunks.length = 0;
  promptDone = new Promise((resolve, reject) => {
    promptDoneResolve = { resolve, reject };
  });
  panelWs.send(
    JSON.stringify({
      type: 'chat:prompt',
      text: '',
      attachSelection: false,
      attachFullDocument: false,
      images: [{ name: 'capture.png', mimeType: 'image/png', data: TINY_PNG_BASE64 }],
    })
  );
  await promptDone;
  const imgEcho = receivedChunks.join('');
  assert.ok(imgEcho.includes('Received 1 image(s): image/png'), 'Mock agent should confirm received ACP image block');
  console.log('[e2e] Image-only ACP image content block delivery OK!');

  console.log('[e2e] ACP streaming + selection injection + manual/auto permission + mode switching + /ask choices OK!');

  extWs.close();
  panelWs.close();
  await server.close();
  fs.rmSync(telemetryDir, { recursive: true, force: true });
  console.log('[e2e] ALL TESTS PASSED');
}

run().catch((err) => {
  console.error('[e2e] FAILED:', err);
  process.exit(1);
});
