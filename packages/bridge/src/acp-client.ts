import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import readline from 'node:readline';
import type {
  AgentConfig,
  AgentModelOption,
  PermissionRequestPayload,
  SessionUpdatePayload,
} from '@jlc-acp/protocol';

function detectWindowsSystemProxy(): string | null {
  if (process.platform !== 'win32') return null;
  try {
    const out = execFileSync(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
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

function buildAgentEnv(customEnv?: Record<string, string>): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...process.env, ...(customEnv || {}) };
  const hasProxy =
    Boolean(merged.HTTPS_PROXY) ||
    Boolean(merged.https_proxy) ||
    Boolean(merged.HTTP_PROXY) ||
    Boolean(merged.http_proxy) ||
    Boolean(merged.ALL_PROXY);

  if (!hasProxy) {
    const winProxy = detectWindowsSystemProxy();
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

  public agentInfo?: { name?: string; title?: string; version?: string };
  public sessionId?: string;
  public currentModelId?: string;
  public availableModels?: AgentModelOption[];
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
    const agentEnv = buildAgentEnv(this.config.env);
    if (agentEnv.HTTPS_PROXY && !process.env.HTTPS_PROXY) {
      this.emit('log', 'info', `Auto-applied system proxy for ACP agent: ${agentEnv.HTTPS_PROXY} (NO_PROXY=${agentEnv.NO_PROXY})`);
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
          version: '0.1.0',
        },
      })) as {
        protocolVersion?: number;
        agentInfo?: { name?: string; title?: string; version?: string };
      };

      this.agentInfo = initResult?.agentInfo;
      this.emit(
        'log',
        'info',
        `ACP initialized (protocolVersion=${initResult?.protocolVersion ?? 1}, agent=${this.agentInfo?.name ?? 'unknown'})`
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
    };

    if (!res?.sessionId) {
      throw new Error('Agent did not return sessionId from session/new.');
    }

    this.sessionId = res.sessionId;
    this.currentModelId = res.models?.currentModelId;
    this.availableModels = Array.isArray(res.models?.availableModels)
      ? res.models.availableModels
      : undefined;
    this.emit(
      'log',
      'info',
      `Created ACP session: ${this.sessionId} (model=${this.currentModelId ?? 'default'}, mcpServers=${mcpServers.length})`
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

  public async sendPrompt(text: string): Promise<{ stopReason?: string }> {
    if (!this.proc || !this.sessionId) {
      await this.start();
    }
    if (!this.sessionId) {
      throw new Error('No active ACP session.');
    }

    this.setState('busy');
    try {
      const res = (await this.sendRequest('session/prompt', {
        sessionId: this.sessionId,
        prompt: [{ type: 'text', text }],
      })) as { stopReason?: string };
      if (this.proc) {
        this.setState('ready');
      }
      return res ?? {};
    } catch (err) {
      if (this.proc) {
        this.setState('ready');
      }
      throw err;
    }
  }

  public cancel(): void {
    if (!this.proc || !this.sessionId) return;
    this.sendNotification('session/cancel', { sessionId: this.sessionId });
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
    const child = this.proc;
    this.proc = null;
    this.sessionId = undefined;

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
        this.emit('update', msg.params as SessionUpdatePayload);
      }
      return;
    }

    // Request from agent to client
    const rpcId = msg.id as number | string;
    const params = (msg.params ?? {}) as Record<string, unknown>;

    if (method === 'session/request_permission') {
      const requestId = `perm_${this.nextPermId++}`;
      const sessionId = String(params.sessionId ?? this.sessionId ?? '');
      this.pendingPermissions.set(requestId, { rpcId, sessionId });
      this.emit('permissionRequest', {
        requestId,
        sessionId,
        toolCall: params.toolCall as PermissionRequestPayload['toolCall'],
        options: Array.isArray(params.options)
          ? (params.options as PermissionRequestPayload['options'])
          : [
              { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
            ],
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
