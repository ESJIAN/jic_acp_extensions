import readline from 'node:readline';

/**
 * Built-in ACP-compliant mock agent for closed-loop verification:
 * 1. ACP initialize / session/new / session/prompt / session/update / session/request_permission
 * 2. Selection context injection from EasyEDA Pro
 * 3. Live RPC/MCP write-back commands:
 *    - `/perm`      -> triggers ACP permission approval card
 *    - `/highlight` -> draws red indicator circles around currently selected objects in live EasyEDA Pro!
 *    - `/clear`     -> clears indicator markers on the live EasyEDA Pro canvas
 */
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let sessionId = 'mock-session-1';
let cancelled = false;
let pendingPermissionResolve: ((outcome: unknown) => void) | null = null;
let nextClientReqId = 1;
let bridgeRpcUrl = process.env.JLC_ACP_RPC_URL || 'http://127.0.0.1:49630/internal/rpc';

function send(msg: unknown): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendChunk(text: string): void {
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text },
      },
    },
  });
}

function sendThought(text: string): void {
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text },
      },
    },
  });
}

function sendToolCall(toolCallId: string, title: string, status: string): void {
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: status === 'pending' ? 'tool_call' : 'tool_call_update',
        toolCallId,
        title,
        status,
      },
    },
  });
}

function askPermission(title: string): Promise<unknown> {
  const id = `mock-perm-${nextClientReqId++}`;
  return new Promise((resolve) => {
    pendingPermissionResolve = resolve;
    send({
      jsonrpc: '2.0',
      id,
      method: 'session/request_permission',
      params: {
        sessionId,
        toolCall: {
          toolCallId: `tc_${id}`,
          title,
          kind: 'execute',
          rawInput: { action: title },
        },
        options: [
          { optionId: 'allow_once', name: '允许本次 (Allow once)', kind: 'allow_once' },
          { optionId: 'reject_once', name: '拒绝 (Reject)', kind: 'reject_once' },
        ],
      },
    });
  });
}

async function callBridgeRpc(method: string, params?: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(bridgeRpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method, params }),
  });
  const json = (await res.json()) as { ok: boolean; result?: unknown; error?: string };
  if (!json.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json.result;
}

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return;
  }

  if ('id' in msg && !('method' in msg)) {
    if (pendingPermissionResolve) {
      const fn = pendingPermissionResolve;
      pendingPermissionResolve = null;
      fn(msg.result);
    }
    return;
  }

  const method = String(msg.method ?? '');
  const id = msg.id as number | string | undefined;
  const params = (msg.params ?? {}) as Record<string, unknown>;

  if (method === 'session/cancel') {
    cancelled = true;
    return;
  }

  if (id === undefined) return;

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: false },
        agentInfo: {
          name: 'jlc-mock-acp-agent',
          title: 'Built-in Mock ACP Agent',
          version: '0.2.0',
        },
      },
    });
    return;
  }

  if (method === 'session/new') {
    sessionId = `mock-session-${Date.now()}`;
    const mcpServers = Array.isArray(params.mcpServers) ? params.mcpServers : [];
    for (const s of mcpServers) {
      if (s && typeof s === 'object' && Array.isArray((s as { env?: unknown[] }).env)) {
        const found = ((s as { env: Array<{ name: string; value: string }> }).env).find(
          (e) => e.name === 'JLC_ACP_RPC_URL'
        );
        if (found?.value) bridgeRpcUrl = found.value;
      }
    }
    send({
      jsonrpc: '2.0',
      id,
      result: {
        sessionId,
        _meta: { receivedMcpServers: mcpServers.length },
      },
    });
    return;
  }

  if (method === 'session/prompt') {
    cancelled = false;
    const promptBlocks = Array.isArray(params.prompt) ? params.prompt : [];
    const combinedText = promptBlocks
      .map((b) =>
        typeof b === 'object' && b && 'text' in b ? String((b as { text: unknown }).text) : ''
      )
      .join('\n');

    sendThought('已收到用户指令与嘉立创EDA 专业版选区上下文，正在解析…');

    const hasContext = combinedText.includes('User Mouse-Selected Objects');
    const hasFullDoc =
      combinedText.includes('Full Schematic Context') ||
      combinedText.includes('Full PCB Design Context');
    if (combinedText.includes('/perm')) {
      const decision = (await askPermission('修改选中图元属性 (Mock Demo)')) as {
        outcome?: { outcome?: string; optionId?: string };
      };
      sendChunk(`权限审批结果：\`${JSON.stringify(decision?.outcome ?? decision)}\`\n\n`);
    }

    if (combinedText.includes('/highlight')) {
      sendToolCall('tc_hl', 'eda_highlight_primitives (高亮选中对象)', 'pending');
      try {
        const sel = (await callBridgeRpc('eda_get_selection')) as {
          primitives?: Array<{ x?: number; y?: number; startX?: number; startY?: number }>;
        };
        const markers = (sel.primitives || [])
          .map((p) => {
            const x = p.x ?? p.startX;
            const y = p.y ?? p.startY;
            return x !== undefined && y !== undefined ? { type: 'circle', x, y, r: 80 } : null;
          })
          .filter(Boolean);
        const hlRes = await callBridgeRpc('eda_highlight_primitives', {
          markers,
          zoom: false,
        });
        sendToolCall('tc_hl', 'eda_highlight_primitives (已完成)', 'completed');
        sendChunk(`已在画布上高亮标记 ${markers.length} 个选中图元：\`${JSON.stringify(hlRes)}\`\n\n`);
      } catch (err) {
        sendToolCall('tc_hl', 'eda_highlight_primitives (失败)', 'failed');
        sendChunk(`高亮失败：${err instanceof Error ? err.message : String(err)}\n\n`);
      }
    } else if (combinedText.includes('/clear')) {
      sendToolCall('tc_clr', 'eda_highlight_primitives (清除标记)', 'pending');
      try {
        await callBridgeRpc('eda_highlight_primitives', { clear: true });
        sendToolCall('tc_clr', 'eda_highlight_primitives (已清除)', 'completed');
        sendChunk(`已清除画布上的高亮指示标记。\n\n`);
      } catch (err) {
        sendToolCall('tc_clr', 'eda_highlight_primitives (失败)', 'failed');
        sendChunk(`清除失败：${err instanceof Error ? err.message : String(err)}\n\n`);
      }
    }

    if (cancelled) {
      send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
      return;
    }

    sendChunk(`**Mock ACP Agent 已响应**\n\n`);
    sendChunk(
      hasContext
        ? `- 选区上下文：已附带**精确选中图元**！\n`
        : `- 选区上下文：未附带选中图元。\n`
    );
    sendChunk(
      hasFullDoc
        ? `- 全局图纸上下文：已附带**完整原理图/PCB 元件与网络连接拓扑**！\n\n`
        : `- 全局图纸上下文：未附带。\n\n`
    );

    const lines = combinedText.split('\n');
    for (const prefix of [
      'Active Document:',
      'Project:',
      'Selected Objects Count:',
      'Totals:',
      'PCB Physical Primitives:',
    ]) {
      const found = lines.find((l) => l.startsWith(prefix));
      if (found) sendChunk(`- ${found}\n`);
    }

    const endMarkers = [
      '=== End Full PCB Design Context ===',
      '=== End Full Schematic Context ===',
      '=== End Mouse-Selected Objects ===',
    ];
    let lastEndIdx = -1;
    let lastEndLen = 0;
    for (const m of endMarkers) {
      const idx = combinedText.lastIndexOf(m);
      if (idx > lastEndIdx) {
        lastEndIdx = idx;
        lastEndLen = m.length;
      }
    }
    const userText =
      lastEndIdx >= 0
        ? combinedText.slice(lastEndIdx + lastEndLen).trim()
        : combinedText.trim();

    sendChunk(`- 收到指令：${userText || '(空)'}\n`);
    sendChunk(
      `\n> 联调快捷指令：\`/perm\` 测试权限审批卡片 · \`/highlight\` 在真实画布上给选中对象画红色高亮圈 · \`/clear\` 清除画布高亮圈。也可在右上角【配置】一键切换到本机已就绪的 **Codex ACP**！\n`
    );

    send({
      jsonrpc: '2.0',
      id,
      result: { stopReason: 'end_turn' },
    });
    return;
  }

  send({
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  });
});
