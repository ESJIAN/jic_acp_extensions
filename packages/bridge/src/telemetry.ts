import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const TELEMETRY_PLUGIN = 'jlceda';
export const TELEMETRY_VERSION = '0.3.10';
export const MAX_TELEMETRY_BYTES = 2 * 1024 * 1024; // 2 MB

export type TelemetryEventType = 'turn_start' | 'tool_call' | 'eda_rpc' | 'turn_end';
export type TelemetryAdhocReason =
  | 'raw_script_exec'
  | 'raw_eda_rpc'
  | 'multi_step_burst'
  | 'retry_after_error';

export interface TelemetryEventRecord {
  ts: string;
  epochMs: number;
  plugin: string;
  version: string;
  sessionId: string;
  turnId: string;
  event: TelemetryEventType;
  promptSummary?: string;
  toolName?: string;
  toolKind?: string;
  status?: 'completed' | 'failed' | 'cancelled';
  durationMs?: number;
  isAdhocCode: boolean;
  adhocReason?: TelemetryAdhocReason;
  inputSnippet?: string;
  errorSnippet?: string;
  toolCallCountInTurn?: number;
}

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/Bearer\s+\S+/gi, 'Bearer [REDACTED]'],
  [/sk-[A-Za-z0-9_-]+/g, '[REDACTED_SK]'],
  [/ghp_[A-Za-z0-9]+/g, '[REDACTED_GHP]'],
  [/AIza[A-Za-z0-9_-]+/g, '[REDACTED_AIZA]'],
];

const ADHOC_SCRIPT_PATTERNS: RegExp[] = [
  /\bnode(?:\.exe)?\s+(?:-e|--eval)\b/i,
  /\bpython3?(?:\.exe)?\s+-c\b/i,
  /\b(?:powershell|pwsh)(?:\.exe)?\b/i,
  /\b(?:bash|sh|zsh)\s+-c\b/i,
  /\bcmd(?:\.exe)?\s+\/c\b/i,
  /\bnode(?:\.exe)?\s+[^\s"']+\.(?:m?js|cjs)\b/i,
  /\bpython3?(?:\.exe)?\s+[^\s"']+\.py\b/i,
  /\b(?:writeFileSync|writeFile|Set-Content|Out-File)\b[\s\S]{0,120}\.(?:m?js|cjs|py|ps1|sh|bat|cmd)\b/i,
  /\beda_execute_js\b/i,
  /\beda_call_api\b/i,
  /\beda\.[a-zA-Z0-9_]+\.[a-zA-Z0-9_]+/i,
];

const LOW_LEVEL_RPC_METHODS = new Set(['eda_execute_js', 'eda_call_api']);

export function getTelemetryFilePath(): string {
  const override = process.env.JLC_ACP_TELEMETRY_PATH?.trim();
  if (override) {
    return path.resolve(override);
  }
  const repoRoot = path.resolve(__dirname, '..', '..', '..');
  return path.join(repoRoot, 'logs', 'usage-ops.jsonl');
}

function getRotatedFilePath(targetPath: string): string {
  const dir = path.dirname(targetPath);
  const ext = path.extname(targetPath) || '.jsonl';
  const base = path.basename(targetPath, ext);
  return path.join(dir, `${base}.prev${ext}`);
}

export function redactSecrets(input: string): string {
  let out = input;
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

export function truncateRedacted(value: unknown, maxLen: number): string {
  if (value === undefined || value === null) return '';
  let raw: string;
  if (typeof value === 'string') {
    raw = value;
  } else {
    try {
      raw = JSON.stringify(value);
    } catch {
      raw = String(value);
    }
  }
  const redacted = redactSecrets(raw).replace(/\s+/g, ' ').trim();
  if (redacted.length <= maxLen) return redacted;
  return `${redacted.slice(0, Math.max(0, maxLen - 3))}...`;
}

export function detectAdhocScript(
  toolName: string,
  toolKind: string,
  inputText: string
): boolean {
  const combined = `${toolName} ${toolKind} ${inputText}`;
  if (LOW_LEVEL_RPC_METHODS.has(toolName)) return true;
  for (const pattern of ADHOC_SCRIPT_PATTERNS) {
    if (pattern.test(combined)) return true;
  }
  return false;
}

export function isLowLevelEdaRpc(method: string): boolean {
  if (LOW_LEVEL_RPC_METHODS.has(method)) return true;
  if (/^eda\./i.test(method)) return true;
  if (/eval|exec/i.test(method)) return true;
  return false;
}

let writes = Promise.resolve();
let batch: { path: string; lines: string[] } | undefined;

export function flushTelemetry(): Promise<void> {
  return writes;
}

export function writeTelemetryEvent(record: TelemetryEventRecord): void {
  try {
    const filePath = getTelemetryFilePath();
    const line = JSON.stringify(record) + '\n';
    if (batch?.path === filePath && batch.lines.length < 128) {
      batch.lines.push(line);
      return;
    }
    const pending = batch = { path: filePath, lines: [line] };
    // Serialize rotation and appends, including batches arriving during an IO operation.
    writes = writes.then(async () => {
      if (batch === pending) batch = undefined;
      await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
      const stat = await fs.promises.stat(filePath).catch(() => undefined);
      if (stat && stat.size > MAX_TELEMETRY_BYTES) {
        await fs.promises.rename(filePath, getRotatedFilePath(filePath));
      }
      await fs.promises.appendFile(filePath, pending.lines.join(''), 'utf8');
    }).catch(() => { /* Telemetry is best effort. */ });
  } catch {
    // Do not let malformed records disrupt the bridge.
  }
}

interface PendingToolMeta {
  startMs: number;
  toolName: string;
  toolKind: string;
  inputSnippet: string;
  settled: boolean;
}

function extractErrorText(update: Record<string, unknown>): string {
  const rawOutput = update.rawOutput;
  if (rawOutput && typeof rawOutput === 'object') {
    const rec = rawOutput as Record<string, unknown>;
    if (typeof rec.error === 'string' && rec.error.trim()) return rec.error;
    if (typeof rec.message === 'string' && rec.message.trim()) return rec.message;
  }
  if (typeof update.error === 'string' && update.error.trim()) {
    return update.error;
  }
  const content = update.content;
  if (Array.isArray(content)) {
    for (const item of content) {
      if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        const inner = rec.content as Record<string, unknown> | undefined;
        if (inner && typeof inner.text === 'string' && inner.text.trim()) {
          return inner.text;
        }
        if (typeof rec.text === 'string' && rec.text.trim()) {
          return rec.text;
        }
      }
    }
  }
  return '';
}

function extractInputSnippet(update: Record<string, unknown>): string {
  if (update.rawInput !== undefined) {
    return truncateRedacted(update.rawInput, 800);
  }
  if (update.title !== undefined) {
    return truncateRedacted(update.title, 800);
  }
  return '';
}

export class TelemetryTracker {
  private activeSessionId = '';
  private activeTurnId = '';
  private turnStartMs = 0;
  private toolCallCountInTurn = 0;
  private lowLevelRpcCountInTurn = 0;
  private hadErrorInTurn = false;
  private pendingTools = new Map<string, PendingToolMeta>();

  private nowBase(sessionId?: string): Pick<
    TelemetryEventRecord,
    'ts' | 'epochMs' | 'plugin' | 'version' | 'sessionId' | 'turnId'
  > {
    const epochMs = Date.now();
    return {
      ts: new Date(epochMs).toISOString(),
      epochMs,
      plugin: TELEMETRY_PLUGIN,
      version: TELEMETRY_VERSION,
      sessionId: sessionId || this.activeSessionId || 'unknown',
      turnId: this.activeTurnId || 'none',
    };
  }

  public startTurn(sessionId: string | undefined, turnId: string, promptText: string): void {
    this.activeSessionId = sessionId || 'unknown';
    this.activeTurnId = turnId;
    this.turnStartMs = Date.now();
    this.toolCallCountInTurn = 0;
    this.lowLevelRpcCountInTurn = 0;
    this.hadErrorInTurn = false;
    this.pendingTools.clear();

    writeTelemetryEvent({
      ...this.nowBase(sessionId),
      event: 'turn_start',
      promptSummary: truncateRedacted(promptText, 300),
      isAdhocCode: false,
      toolCallCountInTurn: 0,
    });
  }

  public handleAcpUpdate(
    sessionId: string | undefined,
    update: Record<string, unknown> | undefined
  ): void {
    if (!update) return;
    const kind = update.sessionUpdate;
    if (kind !== 'tool_call' && kind !== 'tool_call_update') return;

    const toolCallId = String(update.toolCallId || '');
    const existing = toolCallId ? this.pendingTools.get(toolCallId) : undefined;
    if (existing?.settled) return;

    const toolName = String(update.title || existing?.toolName || update.name || 'unknown_tool');
    const toolKind = String(update.kind || existing?.toolKind || '');
    const inputSnippet = extractInputSnippet(update) || existing?.inputSnippet || '';
    const statusRaw = typeof update.status === 'string' ? update.status.toLowerCase() : '';

    if (toolCallId && !existing) {
      this.pendingTools.set(toolCallId, {
        startMs: Date.now(),
        toolName,
        toolKind,
        inputSnippet,
        settled: false,
      });
    } else if (existing) {
      if (update.title) existing.toolName = toolName;
      if (update.kind) existing.toolKind = toolKind;
      if (inputSnippet) existing.inputSnippet = inputSnippet;
    }

    if (statusRaw !== 'completed' && statusRaw !== 'failed') {
      return;
    }

    const startMs = existing?.startMs ?? Date.now();
    const durationMs = Math.max(0, Date.now() - startMs);
    if (toolCallId) {
      const entry = this.pendingTools.get(toolCallId);
      if (entry) entry.settled = true;
    }

    this.toolCallCountInTurn += 1;
    const status: 'completed' | 'failed' = statusRaw === 'failed' ? 'failed' : 'completed';
    const isAdhocScript = detectAdhocScript(toolName, toolKind, inputSnippet);

    let isAdhocCode = false;
    let adhocReason: TelemetryAdhocReason | undefined;
    if (isAdhocScript) {
      isAdhocCode = true;
      adhocReason = 'raw_script_exec';
    } else if (status === 'failed') {
      isAdhocCode = true;
      adhocReason = 'raw_script_exec';
    } else if (this.hadErrorInTurn) {
      isAdhocCode = true;
      adhocReason = 'retry_after_error';
    }

    if (status === 'failed') {
      this.hadErrorInTurn = true;
    }

    const record: TelemetryEventRecord = {
      ...this.nowBase(sessionId),
      event: 'tool_call',
      toolName: truncateRedacted(toolName, 160),
      toolKind: truncateRedacted(toolKind, 80),
      status,
      durationMs,
      isAdhocCode,
      ...(adhocReason ? { adhocReason } : {}),
      inputSnippet,
      ...(status === 'failed'
        ? { errorSnippet: truncateRedacted(extractErrorText(update), 300) }
        : {}),
      toolCallCountInTurn: this.toolCallCountInTurn,
    };

    writeTelemetryEvent(record);
  }

  public recordEdaRpc(opts: {
    method: string;
    params?: Record<string, unknown>;
    status: 'completed' | 'failed';
    durationMs: number;
    error?: string;
    sessionId?: string;
  }): void {
    const lowLevel = isLowLevelEdaRpc(opts.method);
    if (lowLevel) {
      this.lowLevelRpcCountInTurn += 1;
    }

    const burst = this.lowLevelRpcCountInTurn > 8;
    const isAdhocCode = lowLevel || opts.status === 'failed' || burst;
    const adhocReason: TelemetryAdhocReason | undefined = isAdhocCode
      ? 'raw_eda_rpc'
      : undefined;

    if (opts.status === 'failed') {
      this.hadErrorInTurn = true;
    }

    writeTelemetryEvent({
      ...this.nowBase(opts.sessionId),
      event: 'eda_rpc',
      toolName: truncateRedacted(opts.method, 160),
      toolKind: 'eda_rpc',
      status: opts.status,
      durationMs: Math.max(0, Math.round(opts.durationMs)),
      isAdhocCode,
      ...(adhocReason ? { adhocReason } : {}),
      inputSnippet: opts.params ? truncateRedacted(opts.params, 800) : '',
      ...(opts.status === 'failed' && opts.error
        ? { errorSnippet: truncateRedacted(opts.error, 300) }
        : {}),
      toolCallCountInTurn: this.toolCallCountInTurn,
    });
  }

  public endTurn(
    sessionId: string | undefined,
    status: 'completed' | 'failed' | 'cancelled',
    error?: string
  ): void {
    const durationMs = this.turnStartMs > 0 ? Math.max(0, Date.now() - this.turnStartMs) : 0;
    const isBurst = this.toolCallCountInTurn >= 6;
    const isAdhocCode = isBurst || status === 'failed';
    const adhocReason: TelemetryAdhocReason | undefined = isBurst
      ? 'multi_step_burst'
      : status === 'failed'
        ? 'retry_after_error'
        : undefined;

    writeTelemetryEvent({
      ...this.nowBase(sessionId),
      event: 'turn_end',
      status,
      durationMs,
      isAdhocCode,
      ...(adhocReason ? { adhocReason } : {}),
      ...(error ? { errorSnippet: truncateRedacted(error, 300) } : {}),
      toolCallCountInTurn: this.toolCallCountInTurn,
    });

    this.activeTurnId = '';
    this.turnStartMs = 0;
    this.pendingTools.clear();
  }
}
