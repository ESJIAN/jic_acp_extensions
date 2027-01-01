import http from 'node:http';
import { discoverSkills, family } from './skills.js';
import { loadImage, openLocal } from './local-files.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  DEFAULT_BRIDGE_HOST,
  DEFAULT_BRIDGE_PORT,
  documentKey,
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
  type PromptImageAttachment,
} from '@jlc-acp/protocol';
import { AcpClient, type AcpMcpServerConfig } from './acp-client.js';
import { TELEMETRY_VERSION, TelemetryTracker, flushTelemetry } from './telemetry.js';

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

const CONFIG_DIR = path.join(os.homedir(), '.jlc-acp');
const CONFIG_PATH = path.join(CONFIG_DIR, 'config.json');
const MAX_PROMPT_IMAGES = 6;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const PASTED_IMAGES_DIR = path.resolve(__dirname, '../../..', 'logs', 'pasted-images');

function normalizePromptImages(raw?: PromptImageAttachment[]): PromptImageAttachment[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const valid: PromptImageAttachment[] = [];
  for (const item of raw.slice(0, MAX_PROMPT_IMAGES)) {
    if (!item || typeof item.mimeType !== 'string' || typeof item.data !== 'string') continue;
    const mimeType = item.mimeType.trim().toLowerCase();
    if (!mimeType.startsWith('image/')) continue;
    const cleaned = item.data.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '').replace(/\s+/g, '');
    if (!cleaned || !/^[a-z0-9+/]+={0,2}$/i.test(cleaned)) continue;
    const approxBytes = Math.floor((cleaned.length * 3) / 4);
    if (approxBytes <= 0 || approxBytes > MAX_IMAGE_BYTES) continue;
    valid.push({
      name: typeof item.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 120) : undefined,
      mimeType,
      data: cleaned,
    });
  }
  return valid;
}

function saveImagesForFallback(images: PromptImageAttachment[]): string[] {
  fs.mkdirSync(PASTED_IMAGES_DIR, { recursive: true });
  const paths: string[] = [];
  for (let i = 0; i < images.length; i++) {
    const img = images[i];
    const ext = img.mimeType === 'image/jpeg' ? '.jpg'
      : img.mimeType === 'image/webp' ? '.webp'
      : img.mimeType === 'image/gif' ? '.gif'
      : '.png';
    const base = (img.name || `image-${i + 1}`).replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/\.[^.]+$/, '') || `image-${i + 1}`;
    const filename = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}-${base}${ext}`;
    const filePath = path.join(PASTED_IMAGES_DIR, filename);
    fs.writeFileSync(filePath, Buffer.from(img.data, 'base64'));
    paths.push(filePath);
  }
  return paths;
}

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
  localAccess: boolean;
}

interface PendingEdaRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

// Shared only during one synchronous discovery pass. Listing each PATH directory
// once avoids thousands of negative file probes on long Windows search paths.
const directoryIndex = new Map<string, Map<string, string> | null>();

function resolveExecutablePath(cmd: string): string | null {
  try {
    if (path.isAbsolute(cmd)) return fs.existsSync(cmd) ? cmd : null;
    if (process.platform === 'win32') {
      // Match where.exe's directory order and preference for executable shims,
      // without starting a process for every missing agent.
      const extensions = path.extname(cmd) ? [''] : (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';');
      const dirs = path.dirname(cmd) !== '.' ? [''] :
        [...new Set(['', ...(process.env.PATH || '').split(';').map(d => d.replace(/^"|"$/g, ''))])];
      let fallback: string | null = null;
      for (const dir of dirs) {
        const base = path.resolve(dir, cmd);
        const folder = path.dirname(base);
        if (!directoryIndex.has(folder)) {
          try {
            directoryIndex.set(folder, new Map(fs.readdirSync(folder).map(name => [name.toLowerCase(), name])));
          } catch {
            directoryIndex.set(folder, null);
          }
        }
        const names = directoryIndex.get(folder);
        for (const ext of extensions) {
          const name = names?.get((path.basename(base) + ext).toLowerCase());
          if (names && !name) continue;
          const file = name ? path.join(folder, name) : base + ext;
          if (!fs.existsSync(file) || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) continue;
          if (/\.(exe|cmd|bat)$/i.test(file)) return file;
          fallback ??= file;
        }
      }
      return fallback;
    }
    const out = execFileSync('which', [cmd], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const lines = out
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (lines.length === 0) return null;
    return lines[0];
  } catch {
    return null;
  }
}

function commandExists(cmd: string): boolean {
  return Boolean(resolveExecutablePath(cmd));
}

function resolveFirstExecutable(candidates: Array<string | undefined>): string | null {
  for (const c of candidates) {
    if (!c) continue;
    const resolved = resolveExecutablePath(c);
    if (resolved) return resolved;
  }
  return null;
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
  return resolveFirstExecutable([
    process.env.AGY_BIN,
    'agy',
    'antigravity',
    'D:\\Tools\\antigravity\\cli\\agy.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Antigravity', 'bin', 'agy.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Antigravity', 'cli', 'agy.exe'),
  ]);
}

function detectCodeBuddyExe(): { bin: string; isAcpBin: boolean } | null {
  const acpBin = resolveFirstExecutable([
    process.env.CODEBUDDY_ACP_BIN,
    'codebuddy-acp',
    path.join(process.env.APPDATA || '', 'npm', 'codebuddy-acp.cmd'),
  ]);
  if (acpBin) return { bin: acpBin, isAcpBin: true };
  const cliBin = resolveFirstExecutable([
    process.env.CODEBUDDY_BIN,
    'codebuddy',
    path.join(process.env.APPDATA || '', 'npm', 'codebuddy.cmd'),
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'CodeBuddy', 'codebuddy.exe'),
  ]);
  if (cliBin) return { bin: cliBin, isAcpBin: false };
  return null;
}

function detectLcedaProExe(): string | null {
  const exe = resolveFirstExecutable([
    process.env.LCEDA_PRO_BIN,
    'lceda-pro',
    'easyeda-pro',
    'C:\\Program Files\\lceda-pro\\lceda-pro.exe',
  ]);
  directoryIndex.clear();
  return exe;
}

let presetCache: { key: string; expires: number; presets: AgentPreset[] } | undefined;

function presetKey() {
  return JSON.stringify([process.cwd(), process.env.PATH, process.env.PATHEXT,
    process.env.AGY_BIN, process.env.CODEBUDDY_BIN, process.env.CODEBUDDY_ACP_BIN,
    process.env.APPDATA, process.env.LOCALAPPDATA]);
}

export function detectAgentPresets(): AgentPreset[] {
  const key = presetKey();
  if (presetCache?.key === key && Date.now() < presetCache.expires) return presetCache.presets;
  const mockPath = path.join(__dirname, 'mock-agent.js');
  const agyBin = detectAgyExe();
  const codeBuddy = detectCodeBuddyExe();
  const codexAcpScript = resolveLocalCodexAcpEntry();
  const codexAcpGlobal = resolveExecutablePath('codex-acp');
  const hasCodexCli = commandExists('codex');
  const codexAvailable = Boolean(hasCodexCli || codexAcpGlobal);
  const claudeCodeAcp = resolveFirstExecutable(['claude-code-acp', 'claude-agent-acp']);
  const hasClaudeCli = commandExists('claude');
  const claudeAvailable = Boolean(claudeCodeAcp || hasClaudeCli);
  const geminiBin = resolveExecutablePath('gemini');
  const opencodeBin = resolveExecutablePath('opencode');

  const presets: AgentPreset[] = [
    {
      id: 'antigravity',
      label: agyBin ? 'Antigravity CLI (agy acp · 本机已检测)' : 'Antigravity CLI (agy acp)',
      command: agyBin || 'agy',
      args: ['acp'],
      available: Boolean(agyBin),
      description: '连接 Google Antigravity CLI 原生 ACP 服务 (agy acp)',
    },
    {
      id: 'codebuddy',
      label: codeBuddy ? 'CodeBuddy ACP (本机已检测)' : 'CodeBuddy ACP',
      command: codeBuddy ? codeBuddy.bin : 'codebuddy',
      args: codeBuddy?.isAcpBin ? [] : ['--acp'],
      available: Boolean(codeBuddy),
      description: '连接 CodeBuddy ACP 服务',
    },
    codexAcpScript
      ? {
          id: 'codex',
          label: codexAvailable
            ? 'Codex CLI (via @zed-industries/codex-acp · 本机已检测)'
            : 'Codex CLI (via @zed-industries/codex-acp)',
          command: process.execPath,
          args: [codexAcpScript],
          available: codexAvailable,
          description: '使用内置 @agentclientprotocol/codex-acp 适配器连接本机 Codex CLI',
        }
      : {
          id: 'codex',
          label: codexAvailable
            ? 'Codex CLI (via @zed-industries/codex-acp · 本机已检测)'
            : 'Codex CLI (via @zed-industries/codex-acp)',
          command: codexAcpGlobal || 'npx',
          args: codexAcpGlobal ? [] : ['-y', '@zed-industries/codex-acp'],
          available: codexAvailable,
          description: '连接 OpenAI Codex CLI (via @zed-industries/codex-acp)',
        },
    {
      id: 'claude',
      label: claudeAvailable
        ? 'Claude Code (via @zed-industries/claude-code-acp · 本机已检测)'
        : 'Claude Code (via @zed-industries/claude-code-acp)',
      command: claudeCodeAcp || 'npx',
      args: claudeCodeAcp ? [] : ['-y', '@zed-industries/claude-code-acp'],
      available: claudeAvailable,
      description: '连接 Anthropic Claude Code (via @zed-industries/claude-code-acp)',
    },
    {
      id: 'gemini',
      label: geminiBin
        ? 'Gemini CLI (--experimental-acp · 本机已检测)'
        : 'Gemini CLI (--experimental-acp)',
      command: geminiBin || 'gemini',
      args: ['--experimental-acp'],
      available: Boolean(geminiBin),
      description: '连接 Google Gemini CLI (--experimental-acp)',
    },
    {
      id: 'opencode',
      label: opencodeBin
        ? 'OpenCode CLI (opencode acp · 本机已检测)'
        : 'OpenCode CLI (opencode acp)',
      command: opencodeBin || 'opencode',
      args: ['acp'],
      available: Boolean(opencodeBin),
      description: '连接 OpenCode CLI (opencode acp)',
    },
    {
      id: 'mock',
      label: 'Mock 自检 Agent (内置)',
      command: process.execPath,
      args: [mockPath],
      available: true,
      description: '内置闭环自检 Agent（支持 /perm、/highlight、/clear）',
    },
  ];

  directoryIndex.clear();
  presetCache = { key, expires: Date.now() + 60000, presets };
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
    autoApprovePermissions: false,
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
  private presets: AgentPreset[];
  private refreshingPresets = false;
  private readonly lcedaProBin: string | null;
  private readonly pollScriptPath: string;
  private readonly rpcScriptPath: string;

  private httpServer: http.Server;
  private wss: WebSocketServer;
  private clients = new Set<TrackedSocket>();
  private latestContext: EdaSelectionContext | null = null;
  private latestFullContext: EdaFullDocumentContext | null = null;
  private latestFullSummary?: EdaFullDocumentSummary;
  private fullDocKey = '';
  private docGeneration = 0;
  private fullContextInFlight: Promise<EdaFullDocumentContext | null> | null = null;

  private pendingRpc = new Map<string, PendingEdaRpc>();
  private nextRpcId = 1;
  private nextPromptId = 1;
  private activePrompt?: AbortController;
  private sessionHintSent = new Set<string>();
  private config: AgentConfig;
  private acp: AcpClient;
  private readonly telemetry = new TelemetryTracker();

  private cliPollTimer: NodeJS.Timeout | null = null;
  private cliPollInFlight?: Promise<EdaSelectionContext | null>;
  private forceCliBroadcast = false;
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
    this.config.autoApprovePermissions = Boolean(this.config.autoApprovePermissions);
    if (!this.config.defaultDockMode) {
      this.config.defaultDockMode = 'right';
    }

    this.acp = new AcpClient(this.config, () => this.buildMcpServers());
    this.wireAcpEvents();

    this.httpServer = http.createServer((req, res) => this.handleHttp(req, res));
    this.wss = new WebSocketServer({ server: this.httpServer });
    this.wss.on('connection', (ws, request) => this.handleWsConnection(ws, request.headers.origin));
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
      // Give the direct extension a chance to connect before spawning the CLI.
      let initialProbe = true;
      this.cliPollTimer = setInterval(() => {
        if ((initialProbe || this.clients.size > 0) && !this.findEdaCapableSocket()) {
          void this.pollCliSelection(false);
        }
        initialProbe = false;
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
    await flushTelemetry();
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

  private maybeRefreshFullDocOnDocChange(): void {
    const key = documentKey(this.latestContext?.document);
    if (key !== this.fullDocKey) {
      this.fullDocKey = key;
      this.docGeneration++;
      this.latestFullContext = null;
      this.latestFullSummary = undefined;
      this.fullContextInFlight = null;
    }
    if (!this.latestFullSummary) void this.fetchFullDocumentContext(undefined, true);
  }

  public async fetchFullDocumentContext(
    prioritizeNets?: string[],
    broadcastSummary = true
  ): Promise<EdaFullDocumentContext | null> {
    if (this.fullContextInFlight) {
      return this.fullContextInFlight;
    }

    const generation = this.docGeneration;
    this.fullContextInFlight = (async () => {
      try {
        const res = (await this.invokeEdaRpc(
          'eda_get_full_document_context',
          prioritizeNets ? { prioritizeNets } : {},
          15000
        )) as EdaFullDocumentContext;

        if (generation !== this.docGeneration) return null;
        if (res && typeof res.componentCount === 'number') {
          this.latestFullContext = res;
          this.latestFullSummary = toFullDocSummary(res);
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
        return generation === this.docGeneration ? this.latestFullContext : null;
      } finally {
        if (generation === this.docGeneration) this.fullContextInFlight = null;
      }
    })();

    return this.fullContextInFlight;
  }

  private async pollCliSelection(forceBroadcast = false): Promise<EdaSelectionContext | null> {
    this.forceCliBroadcast ||= forceBroadcast;
    return this.cliPollInFlight ??= this.readCliSelection().finally(() => {
      this.cliPollInFlight = undefined;
      this.forceCliBroadcast = false;
    });
  }

  private async readCliSelection(): Promise<EdaSelectionContext | null> {
    if (!this.enableCliTransport || !this.lcedaProBin || !fs.existsSync(this.pollScriptPath)) {
      return null;
    }
    if (this.findEdaCapableSocket()) return this.latestContext;
    try {
      let sid = await this.resolveActiveGuiSessionId(false);
      if (this.findEdaCapableSocket()) return this.latestContext;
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
      if (this.findEdaCapableSocket()) return this.latestContext;
      if (!parsed.ok || !parsed.value?.ctx) return null;

      const wasAlive = this.cliSessionAlive;
      this.cliSessionAlive = true;

      const { ctx, sig } = parsed.value;
      const changed = sig !== this.lastCliSig;
      const forceBroadcast = this.forceCliBroadcast;
      this.lastCliSig = sig;
      this.latestContext = ctx;

      if (changed || forceBroadcast) {
        this.broadcast({ type: 'context:updated', context: ctx });
        this.maybeRefreshFullDocOnDocChange();
      }
      if (!wasAlive || changed || forceBroadcast) {
        this.broadcastStatus();
      }
      return ctx;
    } catch {
      return null;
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
      method !== 'eda_get_full_document_context' &&
      method !== 'eda_pcb_capabilities' &&
      method !== 'eda_doc_context'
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

  private commands?: Extract<BridgeToClientMessage, { type: 'session:event' }>;

  private wireAcpEvents(): void {
    this.acp.on('state', state => {
      if (state === 'starting' || state === 'stopped') this.commands = undefined;
      this.broadcastStatus();
    });
    this.acp.on('update', (payload) => {
      if (payload?.update?.sessionUpdate === 'available_commands_update') {
        this.commands = { type: 'session:event', payload };
      }
      this.telemetry.handleAcpUpdate(
        payload?.sessionId || this.acp.sessionId,
        payload?.update as Record<string, unknown> | undefined
      );
      this.broadcast({ type: 'session:event', payload });
    });
    this.acp.on('modeChanged', (currentModeId, availableModes) => {
      this.broadcast({ type: 'session:mode_changed', currentModeId, availableModes });
      this.broadcastStatus();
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
      bridgeVersion: TELEMETRY_VERSION,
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
      autoApprovePermissions: Boolean(this.config.autoApprovePermissions),
      enableOfficialLcedaMcp: this.config.enableOfficialLcedaMcp,
      defaultDockMode: this.config.defaultDockMode ?? 'right',
      agentInfo: this.acp.agentInfo,
      sessionId: this.acp.sessionId,
      currentModelId: this.acp.currentModelId,
      availableModels: this.acp.availableModels,
      currentModeId: this.acp.currentModeId,
      availableModes: this.acp.availableModes,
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
    const rpcStartMs = Date.now();
    const recordOk = () => {
      this.telemetry.recordEdaRpc({
        method,
        params,
        status: 'completed',
        durationMs: Date.now() - rpcStartMs,
        sessionId: this.acp.sessionId,
      });
    };
    const recordFail = (err: unknown) => {
      this.telemetry.recordEdaRpc({
        method,
        params,
        status: 'failed',
        durationMs: Date.now() - rpcStartMs,
        error: err instanceof Error ? err.message : String(err),
        sessionId: this.acp.sessionId,
      });
    };

    const edaClient = this.findEdaCapableSocket();
    if (!edaClient) {
      if (this.enableCliTransport && this.lcedaProBin) {
        try {
          const result = await this.invokeRpcViaCli(method, params);
          recordOk();
          return result;
        } catch (err) {
          recordFail(err);
          throw err;
        }
      }
      if (method === 'eda_get_selection' && this.latestContext) {
        recordOk();
        return this.latestContext;
      }
      if (method === 'eda_get_full_document_context' && this.latestFullContext) {
        recordOk();
        return this.latestFullContext;
      }
      const err = new Error(
        '嘉立创EDA 专业版未连接到 Bridge（请确认已打开嘉立创EDA 专业版或在扩展管理器中开启外部交互权限）。'
      );
      recordFail(err);
      throw err;
    }

    const id = `rpc_${this.nextRpcId++}`;
    try {
      const result = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pendingRpc.delete(id);
          reject(new Error(`EDA RPC timeout (${method}) after ${timeoutMs}ms`));
        }, timeoutMs);

        this.pendingRpc.set(id, { resolve, reject, timer });
        this.sendTo(edaClient.ws, { type: 'eda:rpc_request', id, method, params });
      });
      recordOk();
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        method === 'eda_execute_js' &&
        this.lcedaProBin &&
        msg.includes('Function is not a constructor')
      ) {
        try {
          const result = await this.invokeRpcViaCli('eda_execute_js', params);
          recordOk();
          return result;
        } catch (cliErr) {
          recordFail(cliErr);
          throw cliErr;
        }
      }
      recordFail(err);
      throw err;
    }
  }

  private handleWsConnection(ws: WebSocket, origin?: string): void {
    // Native clients omit Origin; sandboxed/file-based extension frames can send "null".
    const localAccess = !origin || origin === 'null' || origin === 'file://' ||
      /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(origin) ||
      /^https:\/\/(?:[\w-]+\.)*(?:lceda\.cn|easyeda\.com)$/i.test(origin);
    const tracked: TrackedSocket = { ws, role: 'unknown', hasEda: false, localAccess };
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

  private scanId = 0;

  // Startup resolves the default agent before listening. Later panel connections
  // use the last snapshot immediately; PATH probing must not block active turns.
  private refreshPresetsIfStale(): void {
    if (this.refreshingPresets) return;
    const key = presetKey();
    if (presetCache?.key === key && Date.now() < presetCache.expires) {
      this.presets = presetCache.presets;
      return;
    }
    this.refreshingPresets = true;
    try {
      const worker = new Worker(new URL('./preset-worker.js', import.meta.url));
      worker.once('message', (presets: AgentPreset[]) => {
        if (key !== presetKey()) return;
        presetCache = { key, expires: Date.now() + 60000, presets };
        this.presets = presets;
        this.broadcastStatus();
      });
      worker.once('error', () => { /* Keep the previous snapshot. */ });
      worker.once('exit', () => { this.refreshingPresets = false; });
      worker.unref();
    } catch { this.refreshingPresets = false; }
  }

  private async refreshSkills(force = false): Promise<void> {
    const id = ++this.scanId;
    const config = this.config;
    const skills = await discoverSkills(config, undefined, force);
    if (id !== this.scanId) return;
    for (const client of this.clients) {
      if (client.role === 'panel' && client.localAccess) this.sendTo(client.ws, { type: 'agent:skills', agent: family(config), skills });
    }
  }

  private async handleClientMessage(
    client: TrackedSocket,
    msg: ClientToBridgeMessage
  ): Promise<void> {
    switch (msg.type) {
      case 'skills:refresh':
        if (client.localAccess && client.role === 'panel') void this.refreshSkills(true);
        return;
      case 'file:load_local_image': {
        if (client.role !== 'panel' || !client.localAccess) return;
        const response = { type: 'file:local_image_loaded' as const, requestId: msg.requestId, path: msg.path };
        try {
          this.sendTo(client.ws, { ...response, ok: true, ...await loadImage(msg.path) });
        } catch (error) {
          this.sendTo(client.ws, { ...response, ok: false, error: String(error) });
        }
        return;
      }
      case 'file:open_local':
        if (client.role !== 'panel' || !client.localAccess) return;
        try { await openLocal(msg.path, msg.revealInExplorer); }
        catch (error) { this.sendTo(client.ws, { type: 'agent:log', level: 'error', text: String(error) }); }
        return;
      case 'hello': {
        if (msg.role === 'panel') {
          if (client.localAccess) {
            this.refreshPresetsIfStale();
            void this.refreshSkills();
          }
          if (this.commands) this.sendTo(client.ws, this.commands);
        }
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
        this.maybeRefreshFullDocOnDocChange();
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
        void this.refreshSkills();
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
      case 'config:update': {
        this.config = { ...this.config, ...msg.config };
        if (this.persistConfig) saveConfig(this.config);
        this.acp.updateConfig(this.config);
        this.broadcastStatus();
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
      case 'agent:set_mode': {
        try {
          await this.acp.setMode(msg.modeId);
        } catch (err) {
          this.broadcast({
            type: 'agent:log',
            level: 'error',
            text: `切换运行模式失败: ${err instanceof Error ? err.message : String(err)}`,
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
        this.sessionHintSent.clear();
        await this.acp.stop();
        return;
      }
      case 'agent:new_session': {
        this.commands = undefined;
        try {
          const sid = await this.acp.createNewSession();
          this.sessionHintSent.delete(sid);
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
      case 'prompt:cancel':
      case 'chat:cancel': {
        this.activePrompt?.abort();
        for (const requestId of this.acp.cancelPrompt()) {
          this.broadcast({ type: 'session:permission_resolved', requestId });
        }
        return;
      }
      case 'chat:permission_response': {
        this.acp.respondPermission(msg.requestId, msg.outcome);
        this.broadcast({ type: 'session:permission_resolved', requestId: msg.requestId });
        return;
      }
      case 'chat:prompt': {
        const promptId = `prompt_${this.nextPromptId++}`;
        if (this.activePrompt) {
          this.sendTo(client.ws, { type: 'session:prompt_finished', promptId, error: 'Agent is busy' });
          return;
        }
        const turn = this.activePrompt = new AbortController();
        try {
          // A document RPC can take 15s. Stop waiting without cancelling the shared context cache.
          const cancelled = new Promise<null>(resolve => {
            turn.signal.addEventListener('abort', () => resolve(null), { once: true });
          });
          const waitFor = <T>(work: Promise<T>) => Promise.race([work, cancelled]);
          const shouldAttachSelection = msg.attachSelection ?? this.config.attachSelection;
          const shouldAttachFullDoc =
            msg.attachFullDocument ?? this.config.attachFullDocument ?? true;

          // 1. Fetch freshest selection right before sending prompt
          if (shouldAttachSelection && !msg.selectionOverride) {
            if (this.findEdaCapableSocket()) {
              try {
                const fresh = (await waitFor(this.invokeEdaRpc(
                  'eda_get_selection',
                  {},
                  2500
                ))) as EdaSelectionContext;
                if (fresh && typeof fresh.selectedCount === 'number') {
                  this.latestContext = fresh;
                  this.broadcast({ type: 'context:updated', context: fresh });
                }
              } catch {
                // fallback to cached
              }
            } else if (this.enableCliTransport && this.lcedaProBin) {
              await waitFor(this.pollCliSelection(true));
            }
          }

          const selCtx = msg.selectionOverride || this.latestContext;

          // 2. Fetch freshest full schematic (all components + pin connections) or full PCB context!
          let fullDocCtx: EdaFullDocumentContext | null = msg.fullDocumentOverride ?? null;
          if (!turn.signal.aborted && shouldAttachFullDoc && !fullDocCtx) {
            const prioNets = (selCtx?.primitives || [])
              .map((p) => p.net)
              .filter((n): n is string => Boolean(n));
            fullDocCtx = await waitFor(this.fetchFullDocumentContext(prioNets, true));
          }

          if (turn.signal.aborted) {
            this.broadcast({ type: 'session:prompt_finished', promptId, stopReason: 'cancelled' });
            return;
          }
          const attachedCount = shouldAttachSelection && selCtx ? selCtx.selectedCount : 0;
          const attachedFullDoc = Boolean(shouldAttachFullDoc && fullDocCtx);

          const contextBlocks: string[] = [];
          const hintKey = this.acp.sessionId || '__initial__';
          if (!this.sessionHintSent.has(hintKey)) {
            this.sessionHintSent.add(hintKey);
            contextBlocks.push(
              '[交互能力提示] 当你需要向用户询问方案选择、参数偏好或确认下一步时，可在回复末尾附带 ```acp-choices JSON 代码块（字段：title、questions[{id, question, multi, recommended, options[{label, description}]}]），\n客户端会自动渲染为可点击的方案选择卡片。'
            );
          }
          if (shouldAttachSelection && selCtx) {
            contextBlocks.push(formatSelectionContextText(selCtx, msg.explicitSelection || this.config.includeFullJson));
          }
          if (attachedFullDoc && fullDocCtx) {
            contextBlocks.push(msg.explicitFullDocument
              ? 'Full document JSON:\n' + JSON.stringify(fullDocCtx)
              : formatFullDocumentContextText(fullDocCtx));
          }
          if (msg.skills?.length) {
            contextBlocks.push('Load these explicitly requested SKILL.md files before answering:\n' +
              JSON.stringify(msg.skills.map(({ name, path }) => ({ name, path }))));
          }
          const validImages = normalizePromptImages(msg.images);
          const promptTextBody = msg.text || (validImages.length > 0 ? '请查看并分析所附图片。' : '');
          contextBlocks.push(promptTextBody);

          const fullPrompt = contextBlocks.join('\n\n');

          this.telemetry.startTurn(this.acp.sessionId, promptId, promptTextBody);

          this.broadcast({
            type: 'session:prompt_started',
            promptId,
            attachedCount,
            attachedFullDoc,
            attachedImagesCount: validImages.length,
            text: msg.text,
          });
          let res: { stopReason?: string };
          if (validImages.length > 0 && this.acp.promptCapabilities?.image === false) {
            const savedPaths = saveImagesForFallback(validImages);
            const fallbackNote = savedPaths.map((p) => `[附图文件: ${p}]`).join('\n');
            this.broadcast({
              type: 'agent:log',
              level: 'info',
              text: `Agent 不支持原生 image 内容块，已缓存 ${savedPaths.length} 张图片到本地路径`,
            });
            res = await this.acp.sendPrompt(`${fullPrompt}\n\n${fallbackNote}`, turn.signal);
          } else {
            try {
              res = await this.acp.sendPrompt(fullPrompt, turn.signal, validImages);
            } catch (sendErr) {
              const sendErrMsg = sendErr instanceof Error ? sendErr.message : String(sendErr);
              if (validImages.length > 0 && /image|content.?block|unsupported|invalid.*type/i.test(sendErrMsg)) {
                const savedPaths = saveImagesForFallback(validImages);
                const fallbackNote = savedPaths.map((p) => `[附图文件: ${p}]`).join('\n');
                this.broadcast({
                  type: 'agent:log',
                  level: 'warn',
                  text: `Agent 拒绝了原生 image 内容块，已回退为本地文件引用 (${savedPaths.length} 张)`,
                });
                res = await this.acp.sendPrompt(`${fullPrompt}\n\n${fallbackNote}`, turn.signal);
              } else {
                throw sendErr;
              }
            }
          }
          this.telemetry.endTurn(this.acp.sessionId, res.stopReason === 'cancelled' ? 'cancelled' : 'completed');
          this.broadcast({
            type: 'session:prompt_finished',
            promptId,
            stopReason: res?.stopReason,
          });
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          this.telemetry.endTurn(this.acp.sessionId, 'failed', errMsg);
          this.broadcast({
            type: 'session:prompt_finished',
            promptId,
            error: errMsg,
          });
        } finally {
          this.activePrompt = undefined;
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
