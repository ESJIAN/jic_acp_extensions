import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  DEFAULT_BRIDGE_HOST,
  DEFAULT_BRIDGE_PORT,
  formatFullDocumentContextText,
  formatSelectionContextText,
  type AgentConfig,
  type AgentPreset,
  type BridgeStatus,
  type BridgeToClientMessage,
  type ClientToBridgeMessage,
  type EdaFullDocumentContext,
  type EdaFullDocumentSummary,
  type EdaRpcMethod,
  type EdaRpcResponse,
  type EdaSelectionContext,
} from '@jlc-acp/protocol';
import { AcpClient, type AcpMcpServerConfig } from './acp-client.js';

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

const CONFIG_DIR = path.join(os.homedir(), '.jlc-acp');
const CONFIG_PATH = path.join(CONFIG_DIR, 'config.json');

export interface BridgeServerOptions {
  host?: string;
  port?: number;
  defaultConfig?: Partial<AgentConfig>;
  persistConfig?: boolean;
  enableCliTransport?: boolean;
}

interface TrackedSocket {
  ws: WebSocket;
  role: 'extension' | 'panel' | 'unknown';
  hasEda: boolean;
}

interface PendingEdaRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

function resolveExecutablePath(cmd: string): string | null {
  try {
    if (path.isAbsolute(cmd)) return fs.existsSync(cmd) ? cmd : null;
    const checker = process.platform === 'win32' ? 'where.exe' : 'which';
    const out = execFileSync(checker, [cmd], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const first = out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find(Boolean);
    return first || null;
  } catch {
    return null;
  }
}

function commandExists(cmd: string): boolean {
  return Boolean(resolveExecutablePath(cmd));
}

function resolveLocalCodexAcpEntry(): string | null {
  try {
    const pkgPath = require.resolve('@agentclientprotocol/codex-acp/package.json');
    const pkgDir = path.dirname(pkgPath);
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
      bin?: string | Record<string, string>;
    };
    const relBin =
      typeof pkg.bin === 'string'
        ? pkg.bin
        : pkg.bin?.['codex-acp'] || 'dist/index.js';
    const full = path.resolve(pkgDir, relBin);
    return fs.existsSync(full) ? full : null;
  } catch {
    return null;
  }
}

function detectAgyExe(): string | null {
  const candidates = [
    process.env.AGY_BIN,
    'agy',
    'antigravity',
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Antigravity', 'bin', 'agy.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Antigravity', 'cli', 'agy.exe'),
  ].filter((x): x is string => Boolean(x));

  for (const c of candidates) {
    const resolved = resolveExecutablePath(c);
    if (resolved) return resolved;
  }
  return null;
}

function detectLcedaProExe(): string | null {
  const candidates = [
    process.env.LCEDA_PRO_BIN,
    'lceda-pro',
    'easyeda-pro',
    'C:\\Program Files\\lceda-pro\\lceda-pro.exe',
  ].filter((x): x is string => Boolean(x));

  for (const c of candidates) {
    const resolved = resolveExecutablePath(c);
    if (resolved) return resolved;
  }
  return null;
}

export function detectAgentPresets(): AgentPreset[] {
  const mockPath = path.join(__dirname, 'mock-agent.js');
  const agyBin = detectAgyExe();
  const codexAcpScript = resolveLocalCodexAcpEntry();
  const hasCodexCli = commandExists('codex');
  const hasCodexAcpGlobal = commandExists('codex-acp');
  const hasClaudeAcp = commandExists('claude-agent-acp');
  const hasGemini = commandExists('gemini');

  const presets: AgentPreset[] = [
    {
      id: 'antigravity',
      label: agyBin ? 'Antigravity CLI (已就绪)' : 'Antigravity CLI',
      command: agyBin || 'agy',
      args: ['acp'],
      available: Boolean(agyBin),
      description: '连接 Google Antigravity CLI 原生 ACP 服务 (agy acp，支持 Gemini Neon / Carbon / Hydrogen)',
    },
  ];

  if (codexAcpScript) {
    presets.push({
      id: 'codex',
      label: hasCodexCli ? 'Codex ACP (已就绪)' : 'Codex ACP',
      command: process.execPath,
      args: [codexAcpScript],
      available: hasCodexCli,
      description: '使用内置 @agentclientprotocol/codex-acp 适配器连接本机 Codex CLI',
    });
  } else {
    presets.push({
      id: 'codex',
      label: hasCodexAcpGlobal ? 'Codex ACP (已就绪)' : 'Codex ACP',
      command: hasCodexAcpGlobal ? 'codex-acp' : 'npx',
      args: hasCodexAcpGlobal ? [] : ['-y', '@agentclientprotocol/codex-acp'],
      available: hasCodexCli,
      description: '连接 OpenAI Codex CLI',
    });
  }

  presets.push(
    {
      id: 'claude',
      label: hasClaudeAcp ? 'Claude ACP (已就绪)' : 'Claude ACP',
      command: hasClaudeAcp ? 'claude-agent-acp' : 'npx',
      args: hasClaudeAcp ? [] : ['-y', '@agentclientprotocol/claude-agent-acp'],
      available: hasClaudeAcp || commandExists('claude'),
      description: '连接 Anthropic Claude Code ACP',
    },
    {
      id: 'gemini',
      label: hasGemini ? 'Gemini ACP (已就绪)' : 'Gemini ACP',
      command: 'gemini',
      args: ['--experimental-acp'],
      available: hasGemini,
      description: '连接 Google Gemini CLI (--experimental-acp)',
    },
    {
      id: 'mock',
      label: 'Mock 自检 Agent (内置)',
      command: process.execPath,
      args: [mockPath],
      available: true,
      description: '内置闭环自检 Agent（支持 /perm、/highlight、/clear）',
    }
  );

  return presets;
}

export function getBuiltInMockAgentConfig(): AgentConfig {
  const mockPath = path.join(__dirname, 'mock-agent.js');
  return {
    command: process.execPath,
    args: [mockPath],
    cwd: process.cwd(),
    attachSelection: true,
    attachFullDocument: true,
    includeFullJson: true,
    enableOfficialLcedaMcp: false,
    defaultDockMode: 'right',
  };
}

function loadSavedConfig(): Partial<AgentConfig> | null {
  try {
    if (!fs.existsSync(CONFIG_PATH)) return null;
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
    return JSON.parse(raw) as Partial<AgentConfig>;
  } catch {
    return null;
  }
}

function saveConfig(config: AgentConfig): void {
  try {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf8');
  } catch {
    // ignore persistence errors
  }
}

function parseLcedaJson<T>(stdout: string): {
  ok: boolean;
  value?: T;
  error?: { code?: string; message?: string };
} {
  const idx = stdout.indexOf('{');
  if (idx < 0) {
    throw new Error(`Unexpected lceda-pro output: ${stdout.slice(0, 200)}`);
  }
  return JSON.parse(stdout.slice(idx)) as {
    ok: boolean;
    value?: T;
    error?: { code?: string; message?: string };
  };
}

function toFullDocSummary(ctx: EdaFullDocumentContext): EdaFullDocumentSummary {
  return {
    documentType: ctx.document.documentType,
    documentName: ctx.document.name,
    componentCount: ctx.componentCount,
    netCount: ctx.netCount,
    wireCount: ctx.schematic?.wireCount,
    trackCount: ctx.pcb?.trackCount,
    viaCount: ctx.pcb?.viaCount,
    pourCount: ctx.pcb?.pourCount,
  };
}

export class JlcAcpBridgeServer {
  private readonly host: string;
  private readonly port: number;
  private readonly persistConfig: boolean;
  private readonly enableCliTransport: boolean;
  private readonly presets: AgentPreset[];
  private readonly lcedaProBin: string | null;
  private readonly pollScriptPath: string;
  private readonly rpcScriptPath: string;

  private httpServer: http.Server;
  private wss: WebSocketServer;
  private clients = new Set<TrackedSocket>();
  private latestContext: EdaSelectionContext | null = null;
  private latestFullContext: EdaFullDocumentContext | null = null;
  private latestFullSummary?: EdaFullDocumentSummary;
  private lastFullDocUuid = '';
  private fullContextInFlight: Promise<EdaFullDocumentContext | null> | null = null;

  private pendingRpc = new Map<string, PendingEdaRpc>();
  private nextRpcId = 1;
  private nextPromptId = 1;
  private config: AgentConfig;
  private acp: AcpClient;

  private cliPollTimer: NodeJS.Timeout | null = null;
  private cliPollInFlight = false;
  private cachedGuiSessionId: string | null = null;
  private cliSessionAlive = false;
  private lastCliSig = '';

  constructor(options: BridgeServerOptions = {}) {
    this.host = options.host ?? DEFAULT_BRIDGE_HOST;
    this.port = options.port ?? DEFAULT_BRIDGE_PORT;
    this.persistConfig = options.persistConfig ?? true;
    this.enableCliTransport = options.enableCliTransport ?? true;
    this.presets = detectAgentPresets();
    this.lcedaProBin = detectLcedaProExe();
    this.pollScriptPath = path.join(__dirname, 'eda-poll-selection.js');
    this.rpcScriptPath = path.join(__dirname, 'eda-exec-rpc.js');

    const saved = this.persistConfig ? loadSavedConfig() : null;
    const preferredDefault =
      this.persistConfig && !saved && !options.defaultConfig
        ? (() => {
            const firstReady = this.presets.find(
              (p) => (p.id === 'antigravity' || p.id === 'codex') && p.available
            );
            if (firstReady) {
              return {
                ...getBuiltInMockAgentConfig(),
                command: firstReady.command,
                args: firstReady.args,
              };
            }
            return getBuiltInMockAgentConfig();
          })()
        : getBuiltInMockAgentConfig();

    this.config = {
      ...preferredDefault,
      attachFullDocument: true,
      ...(saved ?? {}),
      ...(options.defaultConfig ?? {}),
    };
    if (this.config.attachFullDocument === undefined) {
      this.config.attachFullDocument = true;
    }
    if (!this.config.defaultDockMode) {
      this.config.defaultDockMode = 'right';
    }

    this.acp = new AcpClient(this.config, () => this.buildMcpServers());
    this.wireAcpEvents();

    this.httpServer = http.createServer((req, res) => this.handleHttp(req, res));
    this.wss = new WebSocketServer({ server: this.httpServer });
    this.wss.on('connection', (ws) => this.handleWsConnection(ws));
  }

  public get addressPort(): number {
    const addr = this.httpServer.address();
    if (addr && typeof addr === 'object') return addr.port;
    return this.port;
  }

  public async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.httpServer.once('error', reject);
      this.httpServer.listen(this.port, this.host, () => {
        this.httpServer.off('error', reject);
        resolve();
      });
    });

    if (this.enableCliTransport && this.lcedaProBin && fs.existsSync(this.pollScriptPath)) {
      void this.pollCliSelection(true);
      this.cliPollTimer = setInterval(() => {
        if (this.clients.size > 0 && !this.findEdaCapableSocket()) {
          void this.pollCliSelection(false);
        }
      }, 650);
    }
  }

  public async close(): Promise<void> {
    if (this.cliPollTimer) {
      clearInterval(this.cliPollTimer);
      this.cliPollTimer = null;
    }
    await this.acp.stop();
    for (const [id, entry] of this.pendingRpc) {
      clearTimeout(entry.timer);
      entry.reject(new Error('Bridge server closing.'));
      this.pendingRpc.delete(id);
    }
    for (const client of this.clients) {
      client.ws.close();
    }
    this.clients.clear();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    await new Promise<void>((resolve) => this.httpServer.close(() => resolve()));
  }

  private async resolveActiveGuiSessionId(forceRefresh = false): Promise<string | null> {
    if (!this.lcedaProBin) return null;
    if (this.cachedGuiSessionId && !forceRefresh) return this.cachedGuiSessionId;

    try {
      const { stdout } = await execFileAsync(this.lcedaProBin, ['session', 'list'], {
        encoding: 'utf8',
        timeout: 4000,
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true,
      });
      const parsed = parseLcedaJson<
        Array<{ sessionId: string; headless?: boolean; status?: string }>
      >(stdout);
      const list = Array.isArray(parsed.value) ? parsed.value : [];
      const gui =
        list.find((s) => !s.headless && s.status === 'alive') ||
        list.find((s) => s.status === 'alive') ||
        null;
      this.cachedGuiSessionId = gui?.sessionId ?? null;
      return this.cachedGuiSessionId;
    } catch {
      this.cachedGuiSessionId = null;
      return null;
    }
  }

  private maybeRefreshFullDocOnDocChange(docUuid?: string, force = false): void {
    const key = docUuid || '';
    if (!force && key && key === this.lastFullDocUuid && this.latestFullSummary) {
      return;
    }
    this.lastFullDocUuid = key;
    void this.fetchFullDocumentContext(undefined, true);
  }

  public async fetchFullDocumentContext(
    prioritizeNets?: string[],
    broadcastSummary = true
  ): Promise<EdaFullDocumentContext | null> {
    if (this.fullContextInFlight) {
      return this.fullContextInFlight;
    }

    this.fullContextInFlight = (async () => {
      try {
        const res = (await this.invokeEdaRpc(
          'eda_get_full_document_context',
          prioritizeNets ? { prioritizeNets } : {},
          15000
        )) as EdaFullDocumentContext;

        if (res && typeof res.componentCount === 'number') {
          this.latestFullContext = res;
          this.latestFullSummary = toFullDocSummary(res);
          this.lastFullDocUuid = res.document?.uuid || '';
          if (broadcastSummary) {
            this.broadcast({
              type: 'full_context:summary',
              summary: this.latestFullSummary,
            });
            this.broadcastStatus();
          }
          return res;
        }
        return null;
      } catch {
        return this.latestFullContext;
      } finally {
        this.fullContextInFlight = null;
      }
    })();

    return this.fullContextInFlight;
  }

  private async pollCliSelection(forceBroadcast = false): Promise<EdaSelectionContext | null> {
    if (!this.enableCliTransport || !this.lcedaProBin || !fs.existsSync(this.pollScriptPath)) {
      return null;
    }
    if (this.findEdaCapableSocket()) return this.latestContext;
    if (this.cliPollInFlight && !forceBroadcast) return this.latestContext;

    this.cliPollInFlight = true;
    try {
      let sid = await this.resolveActiveGuiSessionId(false);
      if (!sid) {
        if (this.cliSessionAlive) {
          this.cliSessionAlive = false;
          this.broadcastStatus();
        }
        return null;
      }

      let stdout: string;
      try {
        ({ stdout } = await execFileAsync(
          this.lcedaProBin,
          ['invoke', '--session', sid, '--code-file', this.pollScriptPath],
          {
            encoding: 'utf8',
            timeout: 5000,
            maxBuffer: 10 * 1024 * 1024,
            windowsHide: true,
          }
        ));
      } catch {
        sid = await this.resolveActiveGuiSessionId(true);
        if (!sid) {
          if (this.cliSessionAlive) {
            this.cliSessionAlive = false;
            this.broadcastStatus();
          }
          return null;
        }
        ({ stdout } = await execFileAsync(
          this.lcedaProBin,
          ['invoke', '--session', sid, '--code-file', this.pollScriptPath],
          {
            encoding: 'utf8',
            timeout: 5000,
            maxBuffer: 10 * 1024 * 1024,
            windowsHide: true,
          }
        ));
      }

      const parsed = parseLcedaJson<{ ctx: EdaSelectionContext; sig: string }>(stdout);
      if (!parsed.ok || !parsed.value?.ctx) return null;

      const wasAlive = this.cliSessionAlive;
      this.cliSessionAlive = true;

      const { ctx, sig } = parsed.value;
      const changed = sig !== this.lastCliSig;
      this.lastCliSig = sig;
      this.latestContext = ctx;

      if (changed || forceBroadcast) {
        this.broadcast({ type: 'context:updated', context: ctx });
        this.maybeRefreshFullDocOnDocChange(ctx.document?.uuid, false);
      }
      if (!wasAlive || changed || forceBroadcast) {
        this.broadcastStatus();
      }
      return ctx;
    } catch {
      return null;
    } finally {
      this.cliPollInFlight = false;
    }
  }

  private async invokeRpcViaCli(
    method: EdaRpcMethod,
    params?: Record<string, unknown>
  ): Promise<unknown> {
    if (!this.lcedaProBin) {
      throw new Error('lceda-pro CLI is not available.');
    }
    const sid =
      (await this.resolveActiveGuiSessionId(false)) ||
      (await this.resolveActiveGuiSessionId(true));
    if (!sid) {
      throw new Error('未检测到正在运行的嘉立创EDA 专业版窗口会话。');
    }

    if (method === 'eda_execute_js') {
      const code = String(params?.code ?? '');
      const tmpPath = path.join(
        os.tmpdir(),
        `jlc-acp-exec-${process.pid}-${Date.now()}.js`
      );
      await fs.promises.writeFile(tmpPath, code, 'utf8');
      try {
        const { stdout } = await execFileAsync(
          this.lcedaProBin,
          ['invoke', '--session', sid, '--code-file', tmpPath],
          { encoding: 'utf8', timeout: 20000, maxBuffer: 20 * 1024 * 1024, windowsHide: true }
        );
        const invJson = parseLcedaJson<unknown>(stdout);
        if (!invJson.ok) {
          throw new Error(invJson.error?.message || 'lceda-pro invoke failed');
        }
        void this.pollCliSelection(true);
        return invJson.value ?? null;
      } finally {
        await fs.promises.unlink(tmpPath).catch(() => undefined);
      }
    }

    if (!fs.existsSync(this.rpcScriptPath)) {
      throw new Error(`Missing CLI RPC runner: ${this.rpcScriptPath}`);
    }

    const argsJson = JSON.stringify({
      id: `cli_${this.nextRpcId++}`,
      method,
      params: params ?? {},
    });

    const { stdout } = await execFileAsync(
      this.lcedaProBin,
      ['invoke', '--session', sid, '--args', argsJson, '--code-file', this.rpcScriptPath],
      { encoding: 'utf8', timeout: 20000, maxBuffer: 20 * 1024 * 1024, windowsHide: true }
    );
    const parsed = parseLcedaJson<EdaRpcResponse>(stdout);
    if (!parsed.ok || !parsed.value) {
      throw new Error(parsed.error?.message || `lceda-pro CLI RPC failed (${method})`);
    }
    if (!parsed.value.ok) {
      throw new Error(parsed.value.error || `EDA RPC returned error (${method})`);
    }
    if (
      method !== 'eda_get_selection' &&
      method !== 'eda_get_active_document' &&
      method !== 'eda_get_full_document_context'
    ) {
      void this.pollCliSelection(true);
    }
    return parsed.value.result;
  }

  private async dockPanelViaCli(dockMode: string): Promise<void> {
    if (!this.lcedaProBin) return;
    const sid =
      (await this.resolveActiveGuiSessionId(false)) ||
      (await this.resolveActiveGuiSessionId(true));
    if (!sid) return;
    const extUuid = '8d4c2a1b9e7f43a6b1d0c8e9f2a3b4c5';
    const code = `
      const mode = ${JSON.stringify(dockMode)};
      try { eda.sys_Storage.setExtensionUserConfig('defaultDockMode', mode); } catch {}
      const vp = eda.sys_Window.getViewportSize();
      const w = Math.min(440, Math.max(340, vp.width - 80));
      const h = Math.max(420, Math.min(980, vp.height - 136));
      let x = Math.max(20, vp.width - w - 12);
      let y = 72;
      let targetH = h;
      if (mode === 'left') {
        x = 56;
      } else if (mode === 'center') {
        targetH = Math.min(720, h);
        x = Math.max(20, Math.round((vp.width - w) / 2));
        y = Math.max(48, Math.round((vp.height - targetH) / 2 - 16));
      } else if (mode === 'right-beside-props') {
        const locked = await eda.sys_PanelControl.isRightPanelLocked().catch(() => false);
        x = Math.max(20, vp.width - w - (locked ? 276 : 12));
      }
      return await eda.sys_IFrame.modifyIFrame('jlc-acp-panel', { width: w, height: targetH, x, y });
    `;
    try {
      await execFileAsync(
        this.lcedaProBin,
        ['invoke', '--session', sid, '--ext-uuid', extUuid, '--code', code],
        { encoding: 'utf8', timeout: 5000, windowsHide: true }
      );
    } catch {
      // ignore if extension not installed yet
    }
  }

  private buildMcpServers(): AcpMcpServerConfig[] {
    const mcpScript = path.join(__dirname, 'mcp-stdio.js');
    const servers: AcpMcpServerConfig[] = [
      {
        name: 'easyeda-pro',
        command: process.execPath,
        args: [mcpScript],
        env: [
          {
            name: 'JLC_ACP_RPC_URL',
            value: `http://${this.host}:${this.addressPort}/internal/rpc`,
          },
        ],
      },
    ];

    if (this.config.enableOfficialLcedaMcp && this.lcedaProBin) {
      servers.push({
        name: 'lceda-pro-official',
        command: this.lcedaProBin,
        args: ['--mcp', 'stdio'],
        env: [],
      });
    }

    return servers;
  }

  private wireAcpEvents(): void {
    this.acp.on('state', () => this.broadcastStatus());
    this.acp.on('update', (payload) => {
      if (payload?.update?.sessionUpdate === 'available_commands_update') return;
      this.broadcast({ type: 'session:event', payload });
    });
    this.acp.on('permissionRequest', (payload) => {
      this.broadcast({ type: 'session:permission_request', payload });
    });
    this.acp.on('stderr', (text) => {
      this.broadcast({ type: 'agent:stderr', text });
    });
    this.acp.on('log', (level, text) => {
      this.broadcast({ type: 'agent:log', level, text });
    });
  }

  private findEdaCapableSocket(): TrackedSocket | null {
    for (const c of this.clients) {
      if (c.role === 'extension' && c.ws.readyState === 1) return c;
    }
    for (const c of this.clients) {
      if (c.role === 'panel' && c.hasEda && c.ws.readyState === 1) return c;
    }
    return null;
  }

  private getStatus(): BridgeStatus {
    const edaClient = this.findEdaCapableSocket();
    const useCli = !edaClient && this.enableCliTransport && this.cliSessionAlive;
    return {
      bridgeVersion: '0.3.0',
      port: this.addressPort,
      edaConnected: Boolean(edaClient) || useCli,
      edaTransport: edaClient
        ? (edaClient.role as 'extension' | 'panel')
        : useCli
          ? 'cli'
          : 'none',
      agentState: this.acp.state,
      agentError: this.acp.lastError,
      agentCommand: this.config.command,
      agentArgs: this.config.args,
      agentCwd: this.config.cwd,
      attachSelection: this.config.attachSelection,
      attachFullDocument: this.config.attachFullDocument,
      includeFullJson: this.config.includeFullJson,
      enableOfficialLcedaMcp: this.config.enableOfficialLcedaMcp,
      defaultDockMode: this.config.defaultDockMode ?? 'right',
      agentInfo: this.acp.agentInfo,
      sessionId: this.acp.sessionId,
      currentModelId: this.acp.currentModelId,
      availableModels: this.acp.availableModels,
      mcpEnabled: true,
      officialLcedaMcpAvailable: Boolean(this.lcedaProBin),
      selectionCount: this.latestContext?.selectedCount ?? 0,
      fullDocSummary: this.latestFullSummary,
      presets: this.presets,
    };
  }

  private sendTo(ws: WebSocket, msg: BridgeToClientMessage): void {
    if (ws.readyState === 1) {
      ws.send(JSON.stringify(msg));
    }
  }

  private broadcast(msg: BridgeToClientMessage): void {
    const serialized = JSON.stringify(msg);
    for (const c of this.clients) {
      if (c.ws.readyState === 1) {
        c.ws.send(serialized);
      }
    }
  }

  private broadcastStatus(): void {
    this.broadcast({ type: 'bridge:status', status: this.getStatus() });
  }

  public async invokeEdaRpc(
    method: EdaRpcMethod,
    params?: Record<string, unknown>,
    timeoutMs = 15000
  ): Promise<unknown> {
    const edaClient = this.findEdaCapableSocket();
    if (!edaClient) {
      if (this.enableCliTransport && this.lcedaProBin) {
        return this.invokeRpcViaCli(method, params);
      }
      if (method === 'eda_get_selection' && this.latestContext) {
        return this.latestContext;
      }
      if (method === 'eda_get_full_document_context' && this.latestFullContext) {
        return this.latestFullContext;
      }
      throw new Error(
        '嘉立创EDA 专业版未连接到 Bridge（请确认已打开嘉立创EDA 专业版或在扩展管理器中开启外部交互权限）。'
      );
    }

    const id = `rpc_${this.nextRpcId++}`;
    try {
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pendingRpc.delete(id);
          reject(new Error(`EDA RPC timeout (${method}) after ${timeoutMs}ms`));
        }, timeoutMs);

        this.pendingRpc.set(id, { resolve, reject, timer });
        this.sendTo(edaClient.ws, { type: 'eda:rpc_request', id, method, params });
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        method === 'eda_execute_js' &&
        this.lcedaProBin &&
        msg.includes('Function is not a constructor')
      ) {
        return this.invokeRpcViaCli('eda_execute_js', params);
      }
      throw err;
    }
  }

  private handleWsConnection(ws: WebSocket): void {
    const tracked: TrackedSocket = { ws, role: 'unknown', hasEda: false };
    this.clients.add(tracked);

    this.sendTo(ws, { type: 'bridge:status', status: this.getStatus() });
    if (this.latestContext) {
      this.sendTo(ws, { type: 'context:updated', context: this.latestContext });
    }
    if (this.latestFullSummary) {
      this.sendTo(ws, { type: 'full_context:summary', summary: this.latestFullSummary });
    }

    ws.on('message', async (data) => {
      let msg: ClientToBridgeMessage;
      try {
        msg = JSON.parse(String(data)) as ClientToBridgeMessage;
      } catch {
        return;
      }
      await this.handleClientMessage(tracked, msg);
    });

    ws.on('close', () => {
      this.clients.delete(tracked);
      this.broadcastStatus();
    });
  }

  private async handleClientMessage(
    client: TrackedSocket,
    msg: ClientToBridgeMessage
  ): Promise<void> {
    switch (msg.type) {
      case 'hello': {
        client.role = msg.role;
        client.hasEda = msg.role === 'extension' ? true : Boolean(msg.hasEda);
        this.broadcastStatus();
        if (msg.role === 'panel' && !this.findEdaCapableSocket()) {
          void this.pollCliSelection(true);
        }
        return;
      }
      case 'context:update': {
        this.latestContext = msg.context;
        this.broadcast({ type: 'context:updated', context: msg.context });
        this.maybeRefreshFullDocOnDocChange(msg.context?.document?.uuid, false);
        this.broadcastStatus();
        return;
      }
      case 'context:request_refresh': {
        const target = this.findEdaCapableSocket();
        if (target) {
          this.sendTo(target.ws, { type: 'context:request_refresh' });
        } else {
          await this.pollCliSelection(true);
        }
        void this.fetchFullDocumentContext(undefined, true);
        return;
      }
      case 'eda:locate_primitive': {
        try {
          await this.invokeEdaRpc('eda_select_primitives', {
            primitiveIds: [msg.primitiveId],
            zoom: true,
          });
          if (msg.x !== undefined && msg.y !== undefined) {
            await this.invokeEdaRpc('eda_highlight_primitives', {
              markers: [{ type: 'circle', x: msg.x, y: msg.y, r: 80 }],
              zoom: false,
            });
          }
        } catch {
          // ignore UI chip click errors
        }
        return;
      }
      case 'eda:dock_panel': {
        this.config.defaultDockMode = msg.dockMode;
        if (this.persistConfig) saveConfig(this.config);
        this.broadcastStatus();
        // Forward to background extension worker if connected, else apply via lceda-pro CLI in extension context!
        const extSock = Array.from(this.clients).find(
          (c) => c.role === 'extension' && c.ws.readyState === 1
        );
        if (extSock) {
          this.sendTo(extSock.ws, { type: 'eda:dock_panel', dockMode: msg.dockMode });
        } else if (this.lcedaProBin) {
          void this.dockPanelViaCli(msg.dockMode);
        }
        return;
      }
      case 'eda:rpc_response': {
        const pending = this.pendingRpc.get(msg.id);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pendingRpc.delete(msg.id);
        if (msg.ok) {
          pending.resolve(msg.result);
        } else {
          pending.reject(new Error(msg.error || 'EDA RPC failed'));
        }
        return;
      }
      case 'agent:configure': {
        this.config = { ...this.config, ...msg.config };
        if (this.persistConfig) saveConfig(this.config);
        this.acp.updateConfig(this.config);
        if (msg.restart) {
          try {
            await this.acp.start();
          } catch (err) {
            this.broadcast({
              type: 'agent:log',
              level: 'error',
              text: `Restart failed: ${err instanceof Error ? err.message : String(err)}`,
            });
          }
        } else {
          this.broadcastStatus();
        }
        return;
      }
      case 'agent:set_model': {
        try {
          await this.acp.setModel(msg.modelId);
          this.broadcastStatus();
        } catch (err) {
          this.broadcast({
            type: 'agent:log',
            level: 'error',
            text: `切换模型失败: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
        return;
      }
      case 'agent:start': {
        try {
          await this.acp.start();
        } catch (err) {
          this.broadcast({
            type: 'agent:log',
            level: 'error',
            text: `Start failed: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
        return;
      }
      case 'agent:stop': {
        await this.acp.stop();
        return;
      }
      case 'agent:new_session': {
        try {
          await this.acp.createNewSession();
          this.broadcastStatus();
        } catch (err) {
          this.broadcast({
            type: 'agent:log',
            level: 'error',
            text: `New session failed: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
        return;
      }
      case 'chat:cancel': {
        this.acp.cancel();
        return;
      }
      case 'chat:permission_response': {
        this.acp.respondPermission(msg.requestId, msg.outcome);
        this.broadcast({ type: 'session:permission_resolved', requestId: msg.requestId });
        return;
      }
      case 'chat:prompt': {
        const promptId = `prompt_${this.nextPromptId++}`;
        const shouldAttachSelection = msg.attachSelection ?? this.config.attachSelection;
        const shouldAttachFullDoc =
          msg.attachFullDocument ?? this.config.attachFullDocument ?? true;

        // 1. Fetch freshest selection right before sending prompt
        if (shouldAttachSelection && !msg.selectionOverride) {
          if (this.findEdaCapableSocket()) {
            try {
              const fresh = (await this.invokeEdaRpc(
                'eda_get_selection',
                {},
                2500
              )) as EdaSelectionContext;
              if (fresh && typeof fresh.selectedCount === 'number') {
                this.latestContext = fresh;
                this.broadcast({ type: 'context:updated', context: fresh });
              }
            } catch {
              // fallback to cached
            }
          } else if (this.enableCliTransport && this.lcedaProBin) {
            await this.pollCliSelection(true);
          }
        }

        const selCtx = msg.selectionOverride || this.latestContext;

        // 2. Fetch freshest full schematic (all components + pin connections) or full PCB context!
        let fullDocCtx: EdaFullDocumentContext | null = msg.fullDocumentOverride ?? null;
        if (shouldAttachFullDoc && !fullDocCtx) {
          const prioNets = (selCtx?.primitives || [])
            .map((p) => p.net)
            .filter((n): n is string => Boolean(n));
          fullDocCtx = await this.fetchFullDocumentContext(prioNets, true);
        }

        const attachedCount = shouldAttachSelection && selCtx ? selCtx.selectedCount : 0;
        const attachedFullDoc = Boolean(shouldAttachFullDoc && fullDocCtx);

        const contextBlocks: string[] = [];
        if (shouldAttachSelection && selCtx) {
          contextBlocks.push(formatSelectionContextText(selCtx, this.config.includeFullJson));
        }
        if (attachedFullDoc && fullDocCtx) {
          contextBlocks.push(formatFullDocumentContextText(fullDocCtx));
        }
        contextBlocks.push(msg.text);

        const fullPrompt = contextBlocks.join('\n\n');

        this.broadcast({
          type: 'session:prompt_started',
          promptId,
          attachedCount,
          attachedFullDoc,
          text: msg.text,
        });

        try {
          const res = await this.acp.sendPrompt(fullPrompt);
          this.broadcast({
            type: 'session:prompt_finished',
            promptId,
            stopReason: res?.stopReason,
          });
        } catch (err) {
          this.broadcast({
            type: 'session:prompt_finished',
            promptId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }
    }
  }

  private async handleHttp(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = req.url || '/';

    if (req.method === 'GET' && url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, status: this.getStatus() }));
      return;
    }

    if (req.method === 'GET' && url === '/selection') {
      if (!this.findEdaCapableSocket() && this.enableCliTransport && this.lcedaProBin) {
        await this.pollCliSelection(false);
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, context: this.latestContext }));
      return;
    }

    if (req.method === 'GET' && url === '/full-context') {
      const ctx = await this.fetchFullDocumentContext(undefined, true);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, context: ctx }));
      return;
    }

    if (req.method === 'POST' && url === '/internal/rpc') {
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          method?: EdaRpcMethod;
          params?: Record<string, unknown>;
        };

        if (!body.method) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Missing method' }));
          return;
        }

        const result = await this.invokeEdaRpc(body.method, body.params);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          })
        );
      }
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Not found' }));
  }
}
