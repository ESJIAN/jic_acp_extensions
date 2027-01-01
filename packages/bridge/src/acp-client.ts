import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { promisify } from 'node:util';
import { EventEmitter } from 'node:events';
import readline from 'node:readline';
import type {
  AgentConfig,
  AgentModeOption,
  AgentModelOption,
  PermissionOption,
  PermissionRequestPayload,
  PromptImageAttachment,
  SessionUpdatePayload,
} from '@jlc-acp/protocol';

async function detectWindowsSystemProxy(): Promise<string | null> {
  if (process.platform !== 'win32') return null;
  try {
    const { stdout: out } = await promisify(execFile)(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', windowsHide: true, timeout: 2000 }
    );
    const enableMatch = out.match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-fA-F]+)/i);
    if (!enableMatch || parseInt(enableMatch[1], 16) === 0) return null;

    const serverMatch = out.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
    if (!serverMatch) return null;
    const raw = serverMatch[1].trim();
    if (!raw) return null;

    // Handle "http=1.2.3.4:7890;https=1.2.3.4:7890" or plain "1.2.3.4:7890"
    let addr = raw;
    if (raw.includes('=')) {
      const parts = raw.split(';');
      const httpsPart = parts.find((p) => p.toLowerCase().startsWith('https='));
      const httpPart = parts.find((p) => p.toLowerCase().startsWith('http='));
      const chosen = httpsPart || httpPart || parts[0];
      addr = chosen.split('=')[1] || raw;
    }
    if (!/^https?:\/\//i.test(addr) && !/^socks/i.test(addr)) {
      addr = `http://${addr}`;
    }
    return addr;
  } catch {
    return null;
  }
}

let proxyLookup: { expires: number; value: Promise<string | null> } | undefined;

async function buildAgentEnv(customEnv?: Record<string, string>): Promise<NodeJS.ProcessEnv> {
  const merged: NodeJS.ProcessEnv = { ...process.env, ...(customEnv || {}) };
  const hasProxy =
    Boolean(merged.HTTPS_PROXY) ||
    Boolean(merged.https_proxy) ||
    Boolean(merged.HTTP_PROXY) ||
    Boolean(merged.http_proxy) ||
    Boolean(merged.ALL_PROXY);

  if (!hasProxy) {
    if (!proxyLookup || proxyLookup.expires <= Date.now()) {
      proxyLookup = { expires: Date.now() + 15000, value: detectWindowsSystemProxy() };
    }
    const winProxy = await proxyLookup.value;
    if (winProxy) {
      merged.HTTP_PROXY = winProxy;
      merged.HTTPS_PROXY = winProxy;
      merged.http_proxy = winProxy;
      merged.https_proxy = winProxy;
    }
  }

  // Always ensure 127.0.0.1 / localhost bypass proxy so local MCP RPC relay never routes via proxy!
  const existingNoProxy = merged.NO_PROXY || merged.no_proxy || '';
  const requiredBypass = ['127.0.0.1', 'localhost'];
  const items = existingNoProxy
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const host of requiredBypass) {
    if (!items.includes(host)) items.push(host);
  }
  merged.NO_PROXY = items.join(',');
  merged.no_proxy = merged.NO_PROXY;
  return merged;
}

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number | string;
  method: string;
  params?: unknown;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number | string;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}

export interface AcpMcpServerConfig {
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  method: string;
}

interface PendingPermission {
  rpcId: number | string;
  sessionId: string;
}

export interface AcpClientEvents {
  state: [state: 'idle' | 'starting' | 'ready' | 'busy' | 'error' | 'stopped', error?: string];
  update: [payload: SessionUpdatePayload];
  modeChanged: [currentModeId: string, availableModes?: AgentModeOption[]];
  permissionRequest: [payload: PermissionRequestPayload];
  stderr: [text: string];
  log: [level: 'info' | 'warn' | 'error', text: string];
}

export class AcpClient extends EventEmitter<AcpClientEvents> {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private nextId = 1;
  private pending = new Map<number | string, PendingRpc>();
  private pendingPermissions = new Map<string, PendingPermission>();
  private nextPermId = 1;
  private cancelTimer?: NodeJS.Timeout;

  public agentInfo?: { name?: string; title?: string; version?: string };
  public promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
  public sessionId?: string;
  public currentModelId?: string;
  public availableModels?: AgentModelOption[];
  public currentModeId?: string;
  public availableModes?: AgentModeOption[];
  public state: 'idle' | 'starting' | 'ready' | 'busy' | 'error' | 'stopped' = 'idle';
  public lastError?: string;

  constructor(
    private config: AgentConfig,
    private getMcpServers: () => AcpMcpServerConfig[]
  ) {
    super();
  }

  public updateConfig(config: AgentConfig): void {
    this.config = config;
  }

  private setState(
    state: 'idle' | 'starting' | 'ready' | 'busy' | 'error' | 'stopped',
    error?: string
  ): void {
    this.state = state;
    this.lastError = error;
    this.emit('state', state, error);
  }

  private launchId = 0;

  public async start(): Promise<void> {
    if (this.proc) {
      await this.stop();
    }

    const command = this.config.command.trim();
    if (!command) {
      this.setState('error', 'Agent command is empty.');
      throw new Error('Agent command is empty.');
    }

    this.setState('starting');
    this.emit('log', 'info', `Spawning ACP agent: ${command} ${this.config.args.join(' ')}`);

    const isWindows = process.platform === 'win32';
    const launch = ++this.launchId;
    const agentEnv = await buildAgentEnv(this.config.env);
    if (launch !== this.launchId) throw new Error('ACP launch superseded.');
    if (agentEnv.HTTPS_PROXY && !process.env.HTTPS_PROXY) {
      this.emit('log', 'info', 'Auto-applied system proxy for ACP agent.');
    }
    const child = spawn(command, this.config.args, {
      cwd: this.config.cwd || process.cwd(),
      env: agentEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: isWindows && !command.endsWith('.exe'),
      windowsHide: true,
    });

    this.proc = child;

    child.on('error', (err) => {
      this.emit('log', 'error', `ACP agent process error: ${err.message}`);
      this.rejectAllPending(err);
      if (this.proc === child) {
        this.proc = null;
        this.sessionId = undefined;
        this.setState('error', err.message);
      }
    });

    child.on('exit', (code, signal) => {
      const msg = `ACP agent exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`;
      this.emit('log', code === 0 ? 'info' : 'warn', msg);
      this.rejectAllPending(new Error(msg));
      if (this.proc === child) {
        this.proc = null;
        this.sessionId = undefined;
        this.setState(code === 0 ? 'stopped' : 'error', code === 0 ? undefined : msg);
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      this.emit('stderr', chunk);
    });

    this.rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.rl.on('line', (line) => this.handleLine(line));

    try {
      const initResult = (await this.sendRequest('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: {
          name: 'jlc-acp-bridge',
          title: 'EasyEDA Pro ACP Bridge',
          version: '0.3.10',
        },
      })) as {
        protocolVersion?: number;
        agentCapabilities?: {
          promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
        };
        agentInfo?: { name?: string; title?: string; version?: string };
      };

      this.agentInfo = initResult?.agentInfo;
      this.promptCapabilities = initResult?.agentCapabilities?.promptCapabilities;
      this.emit(
        'log',
        'info',
        `ACP initialized (protocolVersion=${initResult?.protocolVersion ?? 1}, agent=${this.agentInfo?.name ?? 'unknown'}, imageCap=${this.promptCapabilities?.image ?? 'unknown'})`
      );

      await this.createNewSession();
      this.setState('ready');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.emit('log', 'error', `Failed to initialize ACP agent: ${message}`);
      await this.stop();
      this.setState('error', message);
      throw err;
    }
  }

  public async createNewSession(): Promise<string> {
    if (!this.proc) {
      throw new Error('ACP agent is not running.');
    }

    const mcpServers = this.getMcpServers();
    const res = (await this.sendRequest('session/new', {
      cwd: this.config.cwd || process.cwd(),
      mcpServers,
    })) as {
      sessionId: string;
      models?: {
        currentModelId?: string;
        availableModels?: AgentModelOption[];
      };
      modes?: {
        currentModeId?: string;
        availableModes?: AgentModeOption[];
      };
    };

    if (!res?.sessionId) {
      throw new Error('Agent did not return sessionId from session/new.');
    }

    this.sessionId = res.sessionId;
    this.currentModelId = res.models?.currentModelId;
    this.availableModels = Array.isArray(res.models?.availableModels)
      ? res.models.availableModels
      : undefined;
    this.currentModeId = res.modes?.currentModeId;
    this.availableModes = Array.isArray(res.modes?.availableModes)
      ? res.modes.availableModes
      : undefined;
    this.emit(
      'log',
      'info',
      `Created ACP session: ${this.sessionId} (model=${this.currentModelId ?? 'default'}, mode=${this.currentModeId ?? 'default'}, mcpServers=${mcpServers.length})`
    );
    return this.sessionId;
  }

  public async setModel(modelId: string): Promise<void> {
    if (!this.proc || !this.sessionId) {
      throw new Error('No active ACP session.');
    }
    await this.sendRequest('session/set_model', {
      sessionId: this.sessionId,
      modelId,
    });
    this.currentModelId = modelId;
  }

  public async setMode(modeId: string): Promise<void> {
    if (!this.proc || !this.sessionId) {
      throw new Error('No active ACP session.');
    }
    await this.sendRequest('session/set_mode', {
      sessionId: this.sessionId,
      modeId,
    });
    this.currentModeId = modeId;
    this.emit('modeChanged', modeId, this.availableModes);
  }

  public async sendPrompt(
    text: string,
    signal?: AbortSignal,
    images?: PromptImageAttachment[]
  ): Promise<{ stopReason?: string }> {
    if (!this.proc || !this.sessionId) {
      await this.start();
    }
    if (!this.sessionId) {
      throw new Error('No active ACP session.');
    }

    if (signal?.aborted) return { stopReason: 'cancelled' };
    const promptBlocks: Array<
      | { type: 'text'; text: string }
      | { type: 'image'; data: string; mimeType: string }
    > = [];
    if (text || !images?.length) {
      promptBlocks.push({ type: 'text', text: text || '' });
    } else {
      promptBlocks.push({ type: 'text', text: '请查看并分析所附图片。' });
    }
    if (images?.length) {
      for (const img of images) {
        promptBlocks.push({ type: 'image', data: img.data, mimeType: img.mimeType });
      }
    }
    this.setState('busy');
    try {
      const res = (await this.sendRequest('session/prompt', {
        sessionId: this.sessionId,
        prompt: promptBlocks,
      })) as { stopReason?: string };
      return this.cancelTimer ? { stopReason: 'cancelled' } : res ?? {};
    } catch (err) {
      if (this.cancelTimer || /cancelled|canceled|aborted|AbortError/i.test(String(err))) {
        return { stopReason: 'cancelled' };
      }
      throw err;
    } finally {
      clearTimeout(this.cancelTimer);
      this.cancelTimer = undefined;
      if (this.proc) {
        this.setState('ready');
      }
    }
  }

  public cancelPrompt(): string[] {
    if (!this.proc || !this.sessionId || this.cancelTimer) return [];
    const prompt = [...this.pending].find(([, rpc]) => rpc.method === 'session/prompt');
    if (!prompt) return [];
    const [id, rpc] = prompt;
    this.cancelTimer = setTimeout(() => {
      if (this.pending.delete(id)) rpc.resolve({ stopReason: 'cancelled' });
    }, 4000);
    this.sendNotification('session/cancel', { sessionId: this.sessionId });
    const ids = [...this.pendingPermissions.keys()];
    for (const key of ids) this.respondPermission(key, { outcome: 'cancelled' });
    return ids;
  }

  public respondPermission(
    requestId: string,
    outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' }
  ): boolean {
    const entry = this.pendingPermissions.get(requestId);
    if (!entry) return false;
    this.pendingPermissions.delete(requestId);
    this.sendRaw({
      jsonrpc: '2.0',
      id: entry.rpcId,
      result: { outcome },
    });
    return true;
  }

  public async stop(): Promise<void> {
    this.launchId++;
    const child = this.proc;
    this.proc = null;
    this.sessionId = undefined;
    this.currentModeId = undefined;
    this.availableModes = undefined;

    if (this.rl) {
      this.rl.close();
      this.rl = null;
    }

    for (const [reqId, entry] of this.pendingPermissions) {
      this.pendingPermissions.delete(reqId);
      // Best-effort cancellation is implicit on exit
      void entry;
    }

    this.rejectAllPending(new Error('ACP agent stopped.'));

    if (child && !child.killed) {
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
          resolve();
        }, 1500);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        try {
          child.kill('SIGTERM');
        } catch {
          clearTimeout(timer);
          resolve();
        }
      });
    }

    if (this.state !== 'error') {
      this.setState('stopped');
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      entry.reject(err);
    }
  }

  private sendRaw(message: JsonRpcRequest | JsonRpcResponse | JsonRpcNotification): void {
    if (!this.proc || this.proc.stdin.destroyed) {
      throw new Error('ACP agent stdin is not writable.');
    }
    this.proc.stdin.write(`${JSON.stringify(message)}\n`, 'utf8');
  }

  private sendRequest(method: string, params?: unknown): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      try {
        this.sendRaw({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private sendNotification(method: string, params?: unknown): void {
    try {
      this.sendRaw({ jsonrpc: '2.0', method, params });
    } catch {
      // ignore
    }
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;

    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      // Some CLIs print occasional non-JSON banner lines to stdout
      this.emit('stderr', `${trimmed}\n`);
      return;
    }

    // Response to our request
    if ('id' in msg && msg.id !== undefined && !('method' in msg)) {
      const id = msg.id as number | string;
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      if (msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as { message?: string; code?: number };
        entry.reject(new Error(errObj.message || `JSON-RPC error ${errObj.code ?? ''}`));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    const method = msg.method as string | undefined;
    if (!method) return;

    // Notification from agent
    if (!('id' in msg) || msg.id === undefined) {
      if (method === 'session/update' && msg.params) {
        const payload = msg.params as SessionUpdatePayload;
        const update = payload.update;
        if (update?.sessionUpdate === 'current_mode_update') {
          const nextMode =
            typeof update.currentModeId === 'string'
              ? update.currentModeId
              : typeof update.modeId === 'string'
                ? update.modeId
                : undefined;
          if (nextMode) {
            this.currentModeId = nextMode;
            this.emit('modeChanged', nextMode, this.availableModes);
          }
        }
        this.emit('update', payload);
      }
      return;
    }

    // Request from agent to client
    const rpcId = msg.id as number | string;
    const params = (msg.params ?? {}) as Record<string, unknown>;

    if (method === 'session/request_permission') {
      if (this.cancelTimer) {
        this.sendRaw({ jsonrpc: '2.0', id: rpcId, result: { outcome: { outcome: 'cancelled' } } });
        return;
      }
      const requestId = `perm_${this.nextPermId++}`;
      const sessionId = String(params.sessionId ?? this.sessionId ?? '');
      const toolCall = params.toolCall as PermissionRequestPayload['toolCall'];
      const options: PermissionOption[] = Array.isArray(params.options)
        ? (params.options as PermissionOption[])
        : [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
          ];

      if (this.config.autoApprovePermissions === true) {
        const chosen =
          options.find((o) => o.kind === 'allow_always') ||
          options.find((o) => o.kind === 'allow_once') ||
          options.find((o) => String(o.kind || '').startsWith('allow')) ||
          options[0];
        if (chosen) {
          this.sendRaw({
            jsonrpc: '2.0',
            id: rpcId,
            result: { outcome: { outcome: 'selected', optionId: chosen.optionId } },
          });
          this.emit(
            'log',
            'info',
            `[auto-approve] 已自动放行权限请求: ${toolCall?.title || 'tool'} (${chosen.name || chosen.optionId})`
          );
        } else {
          this.sendRaw({
            jsonrpc: '2.0',
            id: rpcId,
            result: { outcome: { outcome: 'cancelled' } },
          });
        }
        return;
      }

      this.pendingPermissions.set(requestId, { rpcId, sessionId });
      this.emit('permissionRequest', {
        requestId,
        sessionId,
        toolCall,
        options,
      });
      return;
    }

    // Unsupported client method
    try {
      this.sendRaw({
        jsonrpc: '2.0',
        id: rpcId,
        error: {
          code: -32601,
          message: `Method not implemented by EasyEDA Pro ACP client: ${method}`,
        },
      });
    } catch {
      // ignore
    }
  }
}
