import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { JlcAcpBridgeServer } from '../packages/bridge/dist/server.js';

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
  let sawPermission = false;
  let sawContextInPanel = false;
  let promptDoneResolve;
  const promptDone = new Promise((resolve, reject) => {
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
  panelWs.on('message', (data) => {
    const msg = JSON.parse(String(data));
    if (msg.type === 'context:updated' && msg.context?.selectedCount === 2) {
      sawContextInPanel = true;
    }
    if (msg.type === 'session:event') {
      const u = msg.payload?.update;
      if (u?.sessionUpdate === 'agent_thought_chunk') {
        sawThought = true;
      }
      if (u?.sessionUpdate === 'agent_message_chunk' && u.content?.text) {
        receivedChunks.push(u.content.text);
      }
    }
    if (msg.type === 'session:permission_request') {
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

  extWs.send(JSON.stringify({ type: 'hello', role: 'extension', version: '0.1.0' }));
  panelWs.send(JSON.stringify({ type: 'hello', role: 'panel', version: '0.1.0' }));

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
  assert.equal(sawThought, true, 'Should stream agent_thought_chunk');
  assert.equal(sawPermission, true, 'Should handle session/request_permission');
  assert.ok(fullText.includes('精确选中图元'), 'Agent should see injected selection context');
  assert.ok(fullText.includes('完整原理图/PCB 元件与网络连接拓扑'), 'Agent should see full document context by default');
  assert.ok(fullText.includes('Selected Objects Count: 2'), 'Agent should receive selected object count');
  assert.ok(fullText.includes('allow_once'), 'Agent should receive approved permission outcome');

  console.log('[e2e] ACP streaming + selection injection + permission approval OK!');

  extWs.close();
  panelWs.close();
  await server.close();
  console.log('[e2e] ALL TESTS PASSED');
}

run().catch((err) => {
  console.error('[e2e] FAILED:', err);
  process.exit(1);
});
