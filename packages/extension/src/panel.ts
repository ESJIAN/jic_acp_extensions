import type {
  AgentSkill,
  AgentModeOption,
  AgentModelOption,
  AgentPreset,
  BridgeStatus,
  BridgeToClientMessage,
  ClientToBridgeMessage,
  DockMode,
  EdaFullDocumentSummary,
  EdaPrimitiveContext,
  EdaSelectionContext,
  PermissionRequestPayload,
} from '@jlc-acp/protocol';
import { collectSelectionContext, selectionSignature } from './selection';
import { documentKey } from '@jlc-acp/protocol';
import { collectFullDocumentContext, summarizeFullDocumentContext } from './full-context';
import { executeEdaRpc } from './rpc-handler';
import { applyDockToExistingPanel, getSavedDockMode, saveDockMode } from './dock';
import { icons } from './ui/icons';
import { compactPaste, webPill, type WebLink } from './ui/web-links';
import {
  MAX_COMPOSER_IMAGES,
  formatImageBytes,
  initImages,
  isSingleLocalImagePath,
  nativeImages,
  openImagePreview,
  processImageFile,
  receiveImage,
  retryImages,
  type ComposerImage,
  type StoredUserImage,
} from './ui/images';
import {
  extractAcpChoicesBlocks,
  extractChoicesFromToolCall,
  extractMarkdownProposal,
  type ChoiceCardCallbacks,
  type StoredChoiceBlock,
} from './ui/choices';
import {
  GROUP_COLORS,
  createEmptySession,
  createGroup,
  deriveTitleFromPrompt,
  loadSessionsState,
  makeMessageId,
  saveSessionsState,
  truncateText,
  type ChatSession,
  type SessionGroup,
  type SessionsStoreState,
  type StoredMessage,
  type StoredPlanEntry,
  type StoredToolCall,
} from './ui/sessions';
import {
  createAssistantTurn,
  createSystemMessageEl,
  createUserMessageEl,
  createWelcomeCard,
  extractToolOutput,
  formatMaybeJson,
  renderStoredMessage,
  type AssistantTurnHandle,
} from './ui/renderer';

declare const eda: any;

const APP_VERSION = '0.3.10';
const THEME_STORAGE_KEY = 'jlc_acp_theme_mode';
const CONTEXT_LIMIT_TOKENS = 128000;
const RING_CIRCUMFERENCE = 53.41;
const MAX_LOGS = 250;

type ThemeMode = 'dark' | 'light' | 'system';

const $ = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;

const hasHostEda = typeof eda !== 'undefined' && eda !== null;

let ws: WebSocket | null = null;
let wsUrl = localStorage.getItem('jlc_acp_ws_url') || 'ws://127.0.0.1:49630';
let currentContext: EdaSelectionContext | null = null;
let currentFullSummary: EdaFullDocumentSummary | null = null;
let currentStatus: BridgeStatus | null = null;
let lastLocalFullDocUuid = '';
let inspectedPrimitive: EdaPrimitiveContext | null = null;

// Active streaming turn state
let activeAssistantMsg: StoredMessage | null = null;
let activeAssistantHandle: AssistantTurnHandle | null = null;
let renderRafId: number | null = null;

let busy = false;
let reconnectTimer: number | null = null;
let localPollTimer: number | null = null;
let lastLocalSig = '';
const CUSTOM_PRESET_ID = 'custom';
const CUSTOM_PRESET_LABEL = '自定义外部 ACP CLI';

const FALLBACK_PRESETS: AgentPreset[] = [
  {
    id: 'antigravity',
    label: 'Antigravity CLI (agy acp)',
    command: 'agy',
    args: ['acp'],
    available: false,
    description: '连接 Google Antigravity CLI 原生 ACP 服务 (agy acp)',
  },
  {
    id: 'codebuddy',
    label: 'CodeBuddy ACP',
    command: 'codebuddy',
    args: ['--acp'],
    available: false,
    description: '连接 CodeBuddy ACP 服务',
  },
  {
    id: 'codex',
    label: 'Codex CLI (via @zed-industries/codex-acp)',
    command: 'npx',
    args: ['-y', '@zed-industries/codex-acp'],
    available: false,
    description: '连接 OpenAI Codex CLI (via @zed-industries/codex-acp)',
  },
  {
    id: 'claude',
    label: 'Claude Code (via @zed-industries/claude-code-acp)',
    command: 'npx',
    args: ['-y', '@zed-industries/claude-code-acp'],
    available: false,
    description: '连接 Anthropic Claude Code (via @zed-industries/claude-code-acp)',
  },
  {
    id: 'gemini',
    label: 'Gemini CLI (--experimental-acp)',
    command: 'gemini',
    args: ['--experimental-acp'],
    available: false,
    description: '连接 Google Gemini CLI (--experimental-acp)',
  },
  {
    id: 'opencode',
    label: 'OpenCode CLI (opencode acp)',
    command: 'opencode',
    args: ['acp'],
    available: false,
    description: '连接 OpenCode CLI (opencode acp)',
  },
];

let presetsRenderedKey = '';
let presets: AgentPreset[] = [...FALLBACK_PRESETS];
let selectedPresetId = FALLBACK_PRESETS[0].id;
let highlightedOptionIdx = -1;
let originalArgs: string[] | undefined;
let editingAgent = false;
let pendingAgent: ReturnType<typeof agentFields> | null = null;
let modelsRenderedKey = '';
let autoApprovePermissions = false;
let currentModeId: string | undefined = undefined;
let availableModes: AgentModeOption[] = [];
let configHydratedFromBridge = false;
let historyFilterMode: 'current' | 'all' = 'current';
let pendingDeleteSessionId: string | null = null;
let toastTimer: number | null = null;

// Logs ring buffer
interface LogEntry { ts: string; level: 'info' | 'warn' | 'error'; text: string; }
const logsBuffer: LogEntry[] = [];

// Sessions store
const store: SessionsStoreState = loadSessionsState('default', '默认图纸');

function getActiveDocInfo(): { key: string; label: string } {
  const doc = currentContext?.document;
  if (doc?.uuid) {
    return { key: doc.uuid, label: doc.name || doc.documentType || '当前图纸' };
  }
  if (doc?.name) {
    return { key: `name:${doc.name}`, label: doc.name };
  }
  return { key: 'default', label: '默认图纸' };
}

function getActiveSession(): ChatSession {
  let ses = store.sessions.find((s) => s.id === store.activeSessionId);
  if (!ses) {
    const doc = getActiveDocInfo();
    ses = createEmptySession(doc.key, doc.label);
    store.sessions.push(ses);
    store.activeSessionId = ses.id;
    saveSessionsState(store);
  }
  return ses;
}

// =========================================================
// Theme Engine (dark / light / system)
// =========================================================
let themeMode: ThemeMode = (() => {
  const saved = localStorage.getItem(THEME_STORAGE_KEY);
  return saved === 'light' || saved === 'system' || saved === 'dark' ? saved : 'dark';
})();
const systemLightQuery = window.matchMedia?.('(prefers-color-scheme: light)');

function resolveEffectiveTheme(mode: ThemeMode): 'dark' | 'light' {
  if (mode === 'system') return systemLightQuery?.matches ? 'light' : 'dark';
  return mode;
}

function applyTheme(mode: ThemeMode, persist = true): void {
  themeMode = mode;
  if (persist) localStorage.setItem(THEME_STORAGE_KEY, mode);
  const eff = resolveEffectiveTheme(mode);
  document.documentElement.setAttribute('data-theme', eff);
  const btn = $('btn-theme-toggle');
  if (btn) {
    btn.innerHTML =
      mode === 'dark' ? icons.moon(14) : mode === 'light' ? icons.sun(14) : icons.monitor(14);
    btn.title =
      mode === 'dark'
        ? '当前主题：深色（点击切换为浅色）'
        : mode === 'light'
          ? '当前主题：浅色（点击切换为跟随系统）'
          : '当前主题：跟随系统（点击切换为深色）';
  }
  const sel = $('sel-theme') as HTMLSelectElement | null;
  if (sel) sel.value = mode;
}

systemLightQuery?.addEventListener?.('change', () => {
  if (themeMode === 'system') applyTheme('system', false);
});

// =========================================================
// Icons Bootstrap
// =========================================================
function mountStaticIcons(): void {
  $('btn-dock-right').innerHTML = icons.dockRight(14);
  $('btn-open-logs').innerHTML = icons.logs(14);
  $('btn-toggle-cfg').innerHTML = icons.settings(14);
  $('btn-clear-hl').innerHTML = icons.eraser(13);
  $('btn-refresh-sel').innerHTML = icons.refresh(13);
  $('btn-inspector-locate').innerHTML = `${icons.locate(12)}<span>在图纸中定位</span>`;
  $('btn-inspector-close').innerHTML = icons.close(13);
  $('btnScrollBottom').innerHTML = `${icons.arrowDown(12)}<span>回到底部</span>`;
  $('iconPlusWrap').innerHTML = icons.plus(15);
  $('btnAttachImage').innerHTML = icons.image(14);
  $('btnPermMenu').innerHTML = icons.shield(14);
  $('iconPermManual').innerHTML = icons.shield(13);
  $('iconPermBypass').innerHTML = icons.zap(13);
  $('modelPillChev').innerHTML = icons.chevronDown(12);
  $('btn-send').innerHTML = icons.send(14);
  $('btn-cancel').innerHTML = icons.stop(12);
  $('btnNewGroup').innerHTML = icons.folderPlus(14);
  $('btnNewTab').innerHTML = icons.chatPlus(14);
  $('btnHistory').innerHTML = icons.history(14);
  $('iconHistSearch').innerHTML = icons.search(13);
  $('iconSetTitle').innerHTML = icons.settings(14);
  $('btnCloseSettings').innerHTML = icons.close(14);
  $('iconLogTitle').innerHTML = icons.logs(14);
  $('btnCloseLogs').innerHTML = icons.close(14);
}

// =========================================================
// Logs & Toast
// =========================================================
function pushLog(level: 'info' | 'warn' | 'error', text: string): void {
  const now = new Date();
  const ts = now.toTimeString().slice(0, 8);
  logsBuffer.push({ ts, level, text });
  if (logsBuffer.length > MAX_LOGS) logsBuffer.shift();
  const list = $('logsList');
  if (!list) return;
  const row = document.createElement('div');
  row.className = `log-row ${level}`;
  const tsSpan = document.createElement('span');
  tsSpan.className = 'log-ts';
  tsSpan.textContent = `[${ts}]`;
  row.appendChild(tsSpan);
  row.appendChild(document.createTextNode(text));
  list.appendChild(row);
  while (list.childNodes.length > MAX_LOGS) list.removeChild(list.firstChild!);
  list.scrollTop = list.scrollHeight;
}

function showToast(text: string, kind: '' | 'ok' | 'warn' | 'err' = ''): void {
  const el = $('toastBanner');
  el.textContent = text;
  el.className = `toast-banner visible${kind ? ` ${kind}` : ''}`;
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    el.classList.remove('visible');
  }, 2400);
}

// =========================================================
// Popovers / Modals / Context Menu Helpers
// =========================================================
function closeAgentDropdown(returnFocus = false): void {
  const menu = $('agentDropdownMenu');
  const btn = $('agentSelectBtn');
  if (!menu || !btn) return;
  menu.classList.remove('open');
  btn.setAttribute('aria-expanded', 'false');
  btn.removeAttribute('aria-activedescendant');
  highlightedOptionIdx = -1;
  menu.querySelectorAll('.agent-option.focused').forEach((el) => el.classList.remove('focused'));
  if (returnFocus) btn.focus();
}

function getAgentDropdownOptions(): HTMLElement[] {
  return Array.from($('agentDropdownMenu').querySelectorAll<HTMLElement>('[role="option"]'));
}

function setDropdownHighlight(idx: number): void {
  const opts = getAgentDropdownOptions();
  if (opts.length === 0) return;
  highlightedOptionIdx = ((idx % opts.length) + opts.length) % opts.length;
  opts.forEach((el, i) => {
    const active = i === highlightedOptionIdx;
    el.classList.toggle('focused', active);
    if (active) {
      $('agentSelectBtn').setAttribute('aria-activedescendant', el.id);
      el.scrollIntoView?.({ block: 'nearest' });
    }
  });
}

function openAgentDropdown(): void {
  closeAllPopovers();
  const menu = $('agentDropdownMenu');
  const btn = $('agentSelectBtn');
  menu.classList.add('open');
  btn.setAttribute('aria-expanded', 'true');
  const opts = getAgentDropdownOptions();
  const activeIdx = opts.findIndex((el) => el.getAttribute('aria-selected') === 'true');
  setDropdownHighlight(activeIdx >= 0 ? activeIdx : 0);
}

function toggleAgentDropdown(): void {
  if ($('agentDropdownMenu').classList.contains('open')) {
    closeAgentDropdown();
  } else {
    openAgentDropdown();
  }
}

function closeAllPopovers(exceptId?: string): void {
  if (exceptId !== 'agentDropdownMenu') closeAgentDropdown();
  ['plusPopover', 'permPopover', 'modelPopover', 'ctxUsagePopover', 'obsHistoryPopover'].forEach((id) => {
    if (id !== exceptId) $(id).classList.remove('open');
  });
  $('btnPermMenu')?.setAttribute('aria-expanded', String(exceptId === 'permPopover'));
  if (exceptId !== 'tabContextMenu') $('tabContextMenu').classList.remove('open');
}

function togglePopover(id: string): void {
  const el = $(id);
  const willOpen = !el.classList.contains('open');
  closeAllPopovers(willOpen ? id : undefined);
  el.classList.toggle('open', willOpen);
  if (id === 'permPopover') {
    $('btnPermMenu')?.setAttribute('aria-expanded', String(willOpen));
    if (willOpen) renderPermPopover();
  }
}

function openQuickModal(opts: {
  title: string;
  initialValue: string;
  placeholder?: string;
  swatches?: readonly string[];
  selectedColor?: string;
  onConfirm: (value: string, color?: string) => void;
}): void {
  const backdrop = $('quickModal');
  const titleEl = $('quickModalTitle');
  const input = $('quickModalInput') as HTMLInputElement;
  const swatchesEl = $('quickModalSwatches');

  titleEl.textContent = opts.title;
  input.value = opts.initialValue;
  input.placeholder = opts.placeholder || '';
  let chosenColor = opts.selectedColor || opts.swatches?.[0];

  swatchesEl.innerHTML = '';
  if (opts.swatches && opts.swatches.length > 0) {
    swatchesEl.style.display = 'flex';
    for (const c of opts.swatches) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `swatch${c === chosenColor ? ' active' : ''}`;
      btn.style.background = c;
      btn.onclick = () => {
        chosenColor = c;
        swatchesEl.querySelectorAll('.swatch').forEach((s) => s.classList.remove('active'));
        btn.classList.add('active');
      };
      swatchesEl.appendChild(btn);
    }
  } else {
    swatchesEl.style.display = 'none';
  }

  const cleanup = () => {
    backdrop.classList.remove('open');
    $('quickModalOk').onclick = null;
    $('quickModalCancel').onclick = null;
    input.onkeydown = null;
  };
  const submit = () => {
    const val = input.value.trim();
    cleanup();
    if (val) opts.onConfirm(val, chosenColor);
  };

  $('quickModalOk').onclick = submit;
  $('quickModalCancel').onclick = cleanup;
  input.onkeydown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submit();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      cleanup();
    }
  };

  backdrop.classList.add('open');
  window.setTimeout(() => {
    input.focus();
    input.select();
  }, 20);
}

// =========================================================
// Smart Scroll & Right Turn Navigator Rail
// =========================================================
function isNearBottom(): boolean {
  const el = $('chatStream');
  return el.scrollHeight - el.scrollTop - el.clientHeight <= 48;
}

function scrollBottom(force = false): void {
  const el = $('chatStream');
  if (force || isNearBottom()) {
    el.scrollTop = el.scrollHeight;
    $('btnScrollBottom').classList.remove('visible');
  } else {
    $('btnScrollBottom').classList.add('visible');
  }
}

function updateTurnRail(): void {
  const rail = $('turnRail');
  const stream = $('chatStream');
  const userMsgs = Array.from(stream.querySelectorAll<HTMLElement>('.msg.user'));
  rail.innerHTML = '';
  const tooltip = $('turnTooltip');

  userMsgs.forEach((msgEl, idx) => {
    const tick = document.createElement('button');
    tick.type = 'button';
    tick.className = 'turn-tick';
    const preview = (msgEl.querySelector('.user-text')?.textContent || '').replace(/\s+/g, ' ').trim();
    const label = preview ? `#${idx + 1} ${preview.slice(0, 32)}` : `第 ${idx + 1} 轮`;

    tick.onmouseenter = () => {
      const rect = tick.getBoundingClientRect();
      tooltip.textContent = label;
      tooltip.classList.add('visible');
      tooltip.style.top = `${Math.max(8, Math.round(rect.top + rect.height / 2 - 12))}px`;
      tooltip.style.right = `${Math.round(window.innerWidth - rect.left + 8)}px`;
    };
    tick.onmouseleave = () => tooltip.classList.remove('visible');
    tick.onclick = () => {
      msgEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      msgEl.classList.remove('turn-flash');
      void msgEl.offsetWidth;
      msgEl.classList.add('turn-flash');
      window.setTimeout(() => msgEl.classList.remove('turn-flash'), 900);
    };
    rail.appendChild(tick);
  });
  syncActiveTurnTick();
}

function syncActiveTurnTick(): void {
  const stream = $('chatStream');
  const ticks = Array.from($('turnRail').querySelectorAll<HTMLElement>('.turn-tick'));
  const userMsgs = Array.from(stream.querySelectorAll<HTMLElement>('.msg.user'));
  if (ticks.length === 0 || userMsgs.length === 0) return;
  const centerY = stream.scrollTop + stream.clientHeight * 0.35;
  let activeIdx = 0;
  for (let i = 0; i < userMsgs.length; i++) {
    if (userMsgs[i].offsetTop <= centerY) activeIdx = i;
  }
  ticks.forEach((t, i) => t.classList.toggle('active', i === activeIdx));
}

// =========================================================
// Context Usage Ring Estimator
// =========================================================
function estimateTokens(str: string): number {
  if (!str) return 0;
  return Math.ceil(str.length / 3.2);
}

function messageChars(m: StoredMessage): number {
  let chars = (m.text || '').length + (m.thought || '').length;
  for (const t of m.tools ?? []) chars += (t.input || '').length + (t.output || '').length;
  return chars;
}

// Completed messages are immutable for token accounting. Only the live turn grows.
let historyCache: { session: ChatSession; count: number; chars: number } | undefined;
function updateContextUsageRing(): void {
  const ses = getActiveSession();
  const live = activeAssistantMsg;
  if (historyCache?.session !== ses || historyCache.count !== ses.messages.length) {
    const chars = ses.messages.reduce((sum, m) => sum + (m === live ? 0 : messageChars(m)), 0);
    historyCache = { session: ses, count: ses.messages.length, chars };
  }
  const historyChars = historyCache.chars + (live ? messageChars(live) : 0);
  const attachSel = ($('chk-attach') as HTMLInputElement).checked;
  const attachFull = ($('chk-full-doc') as HTMLInputElement).checked;

  let ctxTokens = 0;
  if (attachSel && currentContext) ctxTokens += Math.min(4000, currentContext.selectedCount * 140);
  if (attachFull && currentFullSummary) {
    ctxTokens += currentFullSummary.componentCount * 42 + currentFullSummary.netCount * 35 + (currentFullSummary.trackCount ?? 0) * 6;
  }

  const histTokens = Math.ceil(historyChars / 3.2);
  const inputChars = promptInput.value.length;
  const inpTokens = estimateTokens(promptInput.value + webContext());
  const total = histTokens + inpTokens + ctxTokens;
  const pct = Math.min(100, (total / CONTEXT_LIMIT_TOKENS) * 100);

  const ring = $('ctxRingFg');
  const offset = RING_CIRCUMFERENCE * (1 - pct / 100);
  ring.setAttribute('stroke-dashoffset', offset.toFixed(2));
  ring.classList.remove('warn', 'crit');
  const fill = $('ctxMeterFill');
  fill.style.width = `${pct.toFixed(1)}%`;
  fill.classList.remove('warn', 'crit');
  if (pct >= 85) {
    ring.classList.add('crit');
    fill.classList.add('crit');
  } else if (pct >= 65) {
    ring.classList.add('warn');
    fill.classList.add('warn');
  }

  const fmt = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  $('ctxValHistory').textContent = fmt(histTokens);
  $('ctxValInput').textContent = `${fmt(inpTokens)} (${inputChars}字)`;
  $('ctxValContext').textContent = fmt(ctxTokens);
  $('ctxValTotal').textContent = `${fmt(total)} / 128k (${pct.toFixed(0)}%)`;

  $('attachDot').classList.toggle('visible', attachSel || attachFull);
  $('pop-sel-state').textContent = attachSel ? '开' : '关';
  $('pop-full-state').textContent = attachFull ? '开' : '关';
}

// =========================================================
// Chat Session Rendering & Operations
// =========================================================
function makeChoiceCallbacks(_msg: StoredMessage): ChoiceCardCallbacks {
  return {
    onChange: () => {
      saveSessionsState(store);
    },
    onFillInput: (_block, formattedText) => {
      const inp = $('inp-prompt') as HTMLTextAreaElement;
      inp.value = formattedText;
      autoResizeComposer();
      updateContextUsageRing();
      inp.focus();
      inp.setSelectionRange(formattedText.length, formattedText.length);
      showToast('已填入输入框，可微调后发送', 'ok');
    },
    onSubmit: (_block, formattedText) => {
      saveSessionsState(store);
      void sendPrompt(formattedText);
    },
  };
}

function upsertChoiceBlock(
  msg: StoredMessage,
  block: StoredChoiceBlock
): void {
  if (!msg.choices) msg.choices = [];
  const idx = msg.choices.findIndex((c) => c.id === block.id);
  if (idx >= 0) {
    // Preserve any existing user answer state when updating payloads
    const prevState = msg.choices[idx].state;
    msg.choices[idx] = { ...block, state: prevState ?? block.state };
  } else {
    msg.choices.push(block);
  }
}

function renderActiveSessionMessages(): void {
  renderQueue();
  queueMicrotask(drainQueue);
  const stream = $('chatStream');
  stream.innerHTML = '';
  const ses = getActiveSession();

  if (ses.messages.length === 0) {
    stream.appendChild(
      createWelcomeCard(APP_VERSION, (promptText) => {
        const inp = $('inp-prompt') as HTMLTextAreaElement;
        inp.value = promptText;
        autoResizeComposer();
        updateContextUsageRing();
        inp.focus();
      })
    );
  } else {
    let turnIdx = 0;
    for (const m of ses.messages) {
      if (m === activeAssistantMsg && activeAssistantHandle) {
        stream.appendChild(activeAssistantHandle.root);
        continue;
      }
      stream.appendChild(
        renderStoredMessage(m, m.role === 'user' ? turnIdx++ : undefined, makeChoiceCallbacks(m))
      );
    }
  }
  updateTurnRail();
  updateContextUsageRing();
  scrollBottom(true);
}

function appendMessage(msg: StoredMessage): HTMLElement {
  const ses = getActiveSession();
  if (ses.messages.length === 0) $('chatStream').innerHTML = '';
  ses.messages.push(msg);
  ses.updatedAt = Date.now();
  if (msg.role === 'user' && (ses.title === '新会话' || !ses.title)) {
    ses.title = deriveTitleFromPrompt(msg.text);
  }
  const userTurnIndex =
    msg.role === 'user' ? ses.messages.filter((m) => m.role === 'user').length - 1 : undefined;
  const el = renderStoredMessage(msg, userTurnIndex, makeChoiceCallbacks(msg));
  $('chatStream').appendChild(el);
  saveSessionsState(store);
  renderTabs();
  if (msg.role === 'user') updateTurnRail();
  updateContextUsageRing();
  scrollBottom(msg.role === 'user');
  return el;
}

function addSystemMsg(text: string, isError = false): void {
  const msg: StoredMessage = {
    id: makeMessageId(),
    role: isError ? 'error' : 'system',
    text,
    timestamp: Date.now(),
  };
  appendMessage(msg);
}

function addUserMsg(
  item: Draft,
  attachedCount: number,
  attachedFullSummary: EdaFullDocumentSummary | null
): void {
  const storedImages: StoredUserImage[] | undefined = item.images.length
    ? item.images.map((img) => ({
        id: img.id,
        name: img.name,
        mimeType: img.mimeType,
        dataUrl: img.thumbDataUrl || img.dataUrl,
        width: img.width,
        height: img.height,
        sizeBytes: img.sizeBytes,
      }))
    : undefined;
  appendMessage({
    id: makeMessageId(),
    role: 'user',
    text: item.text,
    timestamp: Date.now(),
    badges: [...item.pills.values()].map(a => a.label),
    webLinks: [...item.links.values()],
    images: storedImages,
    attachedCount,
    attachedFullSummary,
  });
}

function finalizeAssistantStream(): void {
  if (renderRafId !== null) {
    window.cancelAnimationFrame(renderRafId);
    renderRafId = null;
  }
  if (activeAssistantMsg && activeAssistantHandle) {
    if (activeAssistantMsg.thought) {
      activeAssistantHandle.setThought(activeAssistantMsg.thought);
    }
    if (activeAssistantMsg.thought || (activeAssistantMsg.tools && activeAssistantMsg.tools.length > 0)) {
      activeAssistantHandle.updateProcessSummary(false);
    }
    if (activeAssistantMsg.text) {
      activeAssistantHandle.setBodyMarkdown(activeAssistantMsg.text);
      const { payloads } = extractAcpChoicesBlocks(activeAssistantMsg.text);
      payloads.forEach((payload, i) => {
        upsertChoiceBlock(activeAssistantMsg!, {
          id: payload.id || `acp_choices_${i + 1}`,
          source: 'acp-choices',
          payload,
        });
      });
      if (!activeAssistantMsg.choices || activeAssistantMsg.choices.length === 0) {
        const fallback = extractMarkdownProposal(activeAssistantMsg.text);
        if (fallback) {
          upsertChoiceBlock(activeAssistantMsg, {
            id: fallback.id || 'md_fallback',
            source: 'markdown',
            payload: fallback,
          });
        }
      }
    }
    if (activeAssistantMsg.choices && activeAssistantMsg.choices.length > 0) {
      activeAssistantHandle.setChoices(activeAssistantMsg.choices);
    }
    saveSessionsState(store);
    historyCache = undefined;
  }
  activeAssistantMsg = null;
  activeAssistantHandle = null;
  updateContextUsageRing();
}

function scheduleStreamRender(): void {
  if (renderRafId !== null) return;
  renderRafId = window.requestAnimationFrame(() => {
    renderRafId = null;
    if (!activeAssistantMsg || !activeAssistantHandle) return;
    if (activeAssistantMsg.thought) {
      activeAssistantHandle.setThought(activeAssistantMsg.thought);
      activeAssistantHandle.updateProcessSummary(true);
    }
    if (activeAssistantMsg.text) {
      activeAssistantHandle.setBodyMarkdown(activeAssistantMsg.text);
    }
    updateContextUsageRing();
    scrollBottom(false);
  });
}

function ensureAssistantTurn(): { msg: StoredMessage; handle: AssistantTurnHandle } {
  if (activeAssistantMsg && activeAssistantHandle) {
    return { msg: activeAssistantMsg, handle: activeAssistantHandle };
  }
  const ses = turnOwner ?? getActiveSession();
  const visible = ses === getActiveSession();
  if (visible && ses.messages.length === 0) $('chatStream').innerHTML = '';

  const agentTitle = currentStatus?.agentInfo?.title || currentStatus?.agentInfo?.name || 'ACP Agent';
  const modelSuffix = currentStatus?.currentModelId ? ` · ${currentStatus.currentModelId}` : '';
  const metaLabel = `${agentTitle}${modelSuffix}`;

  const msg: StoredMessage = {
    id: makeMessageId(),
    role: 'assistant',
    text: '',
    metaLabel,
    timestamp: Date.now(),
    tools: [],
  };
  const handle = createAssistantTurn(metaLabel, makeChoiceCallbacks(msg));
  ses.messages.push(msg);
  ses.updatedAt = Date.now();
  if (visible) $('chatStream').appendChild(handle.root);

  activeAssistantMsg = msg;
  activeAssistantHandle = handle;
  scrollBottom(false);
  return { msg, handle };
}

function startNewSession(groupId?: string, notifyBridge = true): void {
  if (!busy) finalizeAssistantStream();
  const doc = getActiveDocInfo();
  const ses = createEmptySession(doc.key, doc.label, '新会话', groupId);
  store.sessions.push(ses);
  store.activeSessionId = ses.id;
  saveSessionsState(store);
  renderTabs();
  renderActiveSessionMessages();
  if (notifyBridge && !busy) {
    send({ type: 'agent:new_session' });
  }
  showToast('已新建会话标签', 'ok');
}

function switchSession(sessionId: string): void {
  if (sessionId === store.activeSessionId) return;
  if (!busy) finalizeAssistantStream();
  store.activeSessionId = sessionId;
  saveSessionsState(store);
  renderTabs();
  renderActiveSessionMessages();
}

function closeSession(sessionId: string): void {
  if (store.sessions.length <= 1) {
    startNewSession(undefined, true);
    const old = store.sessions.find((s) => s.id === sessionId);
    if (old) store.sessions = store.sessions.filter((s) => s.id !== sessionId);
    saveSessionsState(store);
    renderTabs();
    return;
  }
  const idx = store.sessions.findIndex((s) => s.id === sessionId);
  if (idx === -1) return;
  store.sessions.splice(idx, 1);
  if (store.activeSessionId === sessionId) {
    const next = store.sessions[Math.min(idx, store.sessions.length - 1)];
    store.activeSessionId = next.id;
    renderActiveSessionMessages();
  }
  saveSessionsState(store);
  renderTabs();
  renderHistoryList();
}

// =========================================================
// Bottom Session Tab Bar, Groups & History Popover
// =========================================================
function createTabEl(ses: ChatSession): HTMLElement {
  const el = document.createElement('div');
  el.className = `obs-tab${ses.id === store.activeSessionId ? ' active' : ''}`;
  el.title = ses.title;

  const title = document.createElement('span');
  title.className = 'obs-tab-title';
  title.textContent = ses.title || '新会话';
  el.appendChild(title);

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'obs-tab-close';
  closeBtn.innerHTML = icons.close(10);
  closeBtn.title = '关闭标签';
  closeBtn.onclick = (e) => {
    e.stopPropagation();
    closeSession(ses.id);
  };
  el.appendChild(closeBtn);

  el.onclick = () => switchSession(ses.id);
  el.ondblclick = () => {
    openQuickModal({
      title: '重命名会话',
      initialValue: ses.title,
      onConfirm: (val) => {
        ses.title = val;
        ses.updatedAt = Date.now();
        saveSessionsState(store);
        renderTabs();
        renderHistoryList();
      },
    });
  };
  el.onauxclick = (e) => {
    if (e.button === 1) {
      e.preventDefault();
      closeSession(ses.id);
    }
  };
  el.oncontextmenu = (e) => {
    e.preventDefault();
    openTabContextMenu(e.clientX, e.clientY, ses);
  };
  return el;
}

function renderTabs(): void {
  const strip = $('obsTabStrip');
  strip.innerHTML = '';
  const doc = getActiveDocInfo();
  const visibleGroups = store.groups.filter((g) => g.docKey === doc.key || g.docKey === 'default');
  const visibleSessions = store.sessions.filter(
    (s) => s.docKey === doc.key || s.id === store.activeSessionId || (doc.key === 'default' && s.docKey === 'default')
  );
  const groupedIds = new Set(visibleGroups.map((g) => g.id));

  for (const grp of visibleGroups) {
    const members = visibleSessions.filter((s) => s.groupId === grp.id);
    const wrap = document.createElement('div');
    wrap.className = 'obs-group-wrap';
    wrap.style.setProperty('--grp-color', grp.color);

    const pill = document.createElement('button');
    pill.type = 'button';
    pill.className = 'obs-group-pill';
    pill.innerHTML = `<span class="obs-group-dot"></span><span>${grp.name}</span><span style="opacity:.65;">(${members.length})</span>`;
    pill.onclick = () => {
      grp.collapsed = !grp.collapsed;
      saveSessionsState(store);
      renderTabs();
    };
    pill.oncontextmenu = (e) => {
      e.preventDefault();
      openGroupContextMenu(e.clientX, e.clientY, grp);
    };
    wrap.appendChild(pill);

    if (!grp.collapsed) {
      for (const s of members) wrap.appendChild(createTabEl(s));
    }
    strip.appendChild(wrap);
  }

  const ungrouped = visibleSessions.filter((s) => !s.groupId || !groupedIds.has(s.groupId));
  for (const s of ungrouped) {
    strip.appendChild(createTabEl(s));
  }
}

function positionContextMenu(menu: HTMLElement, x: number, y: number): void {
  menu.classList.add('open');
  const mw = menu.offsetWidth || 180;
  const mh = menu.offsetHeight || 160;
  menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - mw - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - mh - 8))}px`;
}

function addMenuBtn(menu: HTMLElement, label: string, onClick: () => void): void {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'popover-item';
  btn.textContent = label;
  btn.onclick = () => {
    menu.classList.remove('open');
    onClick();
  };
  menu.appendChild(btn);
}

function openTabContextMenu(x: number, y: number, ses: ChatSession): void {
  const menu = $('tabContextMenu');
  menu.innerHTML = '';
  addMenuBtn(menu, '重命名', () => {
    openQuickModal({
      title: '重命名会话',
      initialValue: ses.title,
      onConfirm: (val) => {
        ses.title = val;
        saveSessionsState(store);
        renderTabs();
        renderHistoryList();
      },
    });
  });
  addMenuBtn(menu, '新建分组并移入', () => {
    openQuickModal({
      title: '新建会话分组',
      initialValue: '电路评审',
      swatches: GROUP_COLORS,
      selectedColor: GROUP_COLORS[store.groups.length % GROUP_COLORS.length],
      onConfirm: (val, color) => {
        const grp = createGroup(val, getActiveDocInfo().key, store.groups.length);
        if (color) grp.color = color;
        store.groups.push(grp);
        ses.groupId = grp.id;
        saveSessionsState(store);
        renderTabs();
      },
    });
  });
  for (const grp of store.groups) {
    if (grp.id === ses.groupId) continue;
    addMenuBtn(menu, `移至分组：${grp.name}`, () => {
      ses.groupId = grp.id;
      grp.collapsed = false;
      saveSessionsState(store);
      renderTabs();
    });
  }
  if (ses.groupId) {
    addMenuBtn(menu, '移出当前分组', () => {
      ses.groupId = undefined;
      saveSessionsState(store);
      renderTabs();
    });
  }
  const sep = document.createElement('div');
  sep.className = 'popover-sep';
  menu.appendChild(sep);
  addMenuBtn(menu, '关闭标签', () => closeSession(ses.id));
  positionContextMenu(menu, x, y);
}

function openGroupContextMenu(x: number, y: number, grp: SessionGroup): void {
  const menu = $('tabContextMenu');
  menu.innerHTML = '';
  const swatches = document.createElement('div');
  swatches.className = 'swatch-row';
  for (const c of GROUP_COLORS) {
    const sw = document.createElement('button');
    sw.type = 'button';
    sw.className = `swatch${grp.color === c ? ' active' : ''}`;
    sw.style.background = c;
    sw.onclick = () => {
      grp.color = c;
      saveSessionsState(store);
      renderTabs();
      menu.classList.remove('open');
    };
    swatches.appendChild(sw);
  }
  menu.appendChild(swatches);
  addMenuBtn(menu, '重命名分组', () => {
    openQuickModal({
      title: '重命名分组',
      initialValue: grp.name,
      onConfirm: (val) => {
        grp.name = val;
        saveSessionsState(store);
        renderTabs();
      },
    });
  });
  addMenuBtn(menu, '在分组内新建会话', () => {
    grp.collapsed = false;
    startNewSession(grp.id, true);
  });
  addMenuBtn(menu, '解散分组（保留会话）', () => {
    store.sessions.forEach((s) => {
      if (s.groupId === grp.id) s.groupId = undefined;
    });
    store.groups = store.groups.filter((g) => g.id !== grp.id);
    saveSessionsState(store);
    renderTabs();
  });
  addMenuBtn(menu, '关闭分组内全部会话', () => {
    const ids = store.sessions.filter((s) => s.groupId === grp.id).map((s) => s.id);
    store.groups = store.groups.filter((g) => g.id !== grp.id);
    ids.forEach((id) => closeSession(id));
    saveSessionsState(store);
    renderTabs();
  });
  positionContextMenu(menu, x, y);
}

function renderHistoryList(): void {
  const list = $('historyList');
  list.innerHTML = '';
  const query = ($('inpHistorySearch') as HTMLInputElement).value.trim().toLowerCase();
  const doc = getActiveDocInfo();

  const items = store.sessions
    .filter((s) => (historyFilterMode === 'all' ? true : s.docKey === doc.key || s.id === store.activeSessionId))
    .filter((s) => {
      if (!query) return true;
      if (s.title.toLowerCase().includes(query)) return true;
      return s.messages.some((m) => (m.text || '').toLowerCase().includes(query));
    })
    .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updatedAt - a.updatedAt);

  if (items.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'sel-empty';
    empty.style.padding = '14px 8px';
    empty.style.textAlign = 'center';
    empty.textContent = '没有匹配的会话记录';
    list.appendChild(empty);
    return;
  }

  for (const s of items) {
    const row = document.createElement('div');
    row.className = `history-item${s.id === store.activeSessionId ? ' active' : ''}`;

    const main = document.createElement('div');
    main.className = 'history-item-main';
    const title = document.createElement('div');
    title.className = 'history-item-title';
    title.textContent = `${s.pinned ? '📌 ' : ''}${s.title}`;
    const sub = document.createElement('div');
    sub.className = 'history-item-sub';
    sub.textContent = `${s.docLabel || '默认图纸'} · ${s.messages.length} 条消息 · ${new Date(s.updatedAt).toLocaleString()}`;
    main.appendChild(title);
    main.appendChild(sub);
    main.onclick = () => {
      switchSession(s.id);
      $('obsHistoryPopover').classList.remove('open');
    };

    const actions = document.createElement('div');
    actions.className = 'history-item-actions';

    const pinBtn = document.createElement('button');
    pinBtn.type = 'button';
    pinBtn.className = `icon-btn${s.pinned ? ' active' : ''}`;
    pinBtn.style.cssText = 'min-width:22px;height:22px;padding:0;';
    pinBtn.innerHTML = icons.pin(11);
    pinBtn.title = s.pinned ? '取消置顶' : '置顶';
    pinBtn.onclick = (e) => {
      e.stopPropagation();
      s.pinned = !s.pinned;
      saveSessionsState(store);
      renderHistoryList();
    };

    const renameBtn = document.createElement('button');
    renameBtn.type = 'button';
    renameBtn.className = 'icon-btn';
    renameBtn.style.cssText = 'min-width:22px;height:22px;padding:0;';
    renameBtn.innerHTML = icons.edit(11);
    renameBtn.title = '重命名';
    renameBtn.onclick = (e) => {
      e.stopPropagation();
      openQuickModal({
        title: '重命名会话',
        initialValue: s.title,
        onConfirm: (val) => {
          s.title = val;
          saveSessionsState(store);
          renderTabs();
          renderHistoryList();
        },
      });
    };

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = `icon-btn${pendingDeleteSessionId === s.id ? ' active' : ''}`;
    delBtn.style.cssText = pendingDeleteSessionId === s.id ? 'min-width:34px;height:22px;padding:0 4px;color:var(--danger);border-color:var(--danger-border);background:var(--danger-soft);' : 'min-width:22px;height:22px;padding:0;';
    delBtn.innerHTML = pendingDeleteSessionId === s.id ? '确认' : icons.trash(11);
    delBtn.title = pendingDeleteSessionId === s.id ? '再次点击确认删除' : '删除会话';
    delBtn.onclick = (e) => {
      e.stopPropagation();
      if (pendingDeleteSessionId === s.id) {
        pendingDeleteSessionId = null;
        closeSession(s.id);
      } else {
        pendingDeleteSessionId = s.id;
        renderHistoryList();
        window.setTimeout(() => {
          if (pendingDeleteSessionId === s.id) {
            pendingDeleteSessionId = null;
            renderHistoryList();
          }
        }, 3000);
      }
    };

    actions.appendChild(pinBtn);
    actions.appendChild(renameBtn);
    actions.appendChild(delBtn);

    row.appendChild(main);
    row.appendChild(actions);
    list.appendChild(row);
  }
}

// =========================================================
// Selection Context & Inspector
// =========================================================
function send(msg: ClientToBridgeMessage): boolean {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(msg));
  return true;
}

function updateContextHeaderTitle(): void {
  const selCount = currentContext?.selectedCount ?? 0;
  const doc = currentContext?.document;
  const docType = currentFullSummary?.documentType || doc?.documentType;
  const docName = currentFullSummary?.documentName || doc?.name;

  let globalStr = '';
  if (currentFullSummary) {
    if (docType === 'pcb' || docType === 'footprint') {
      globalStr = ` · 全局PCB: ${currentFullSummary.componentCount}器件/${currentFullSummary.netCount}网络/${currentFullSummary.trackCount ?? 0}走线`;
    } else {
      globalStr = ` · 全局原理图: ${currentFullSummary.componentCount}元件/${currentFullSummary.netCount}网络`;
    }
  } else if (docType) {
    globalStr = ` · ${docType}${docName ? `(${docName})` : ''}`;
  }

  $('sel-title').textContent = `选区: ${selCount} 图元${globalStr}`;
}

async function refreshLocalFullSummaryIfNeeded(force = false): Promise<void> {
  if (!hasHostEda) return;
  const uuid = documentKey(currentContext?.document);
  if (!force && uuid === lastLocalFullDocUuid && currentFullSummary) return;
  try {
    const full = await collectFullDocumentContext(eda);
    if (uuid !== documentKey(currentContext?.document)) return;
    lastLocalFullDocUuid = uuid;
    currentFullSummary = summarizeFullDocumentContext(full);
    updateContextHeaderTitle();
    updateContextUsageRing();
  } catch {
    // ignore
  }
}

let localSelectionRead: ReturnType<typeof collectSelectionContext> | undefined;
async function pollLocalSelection(force = false, refreshSummary = true): Promise<void> {
  if (!hasHostEda) return;
  if (!force && currentStatus?.edaTransport === 'extension') return;

  try {
    const ctx = await (localSelectionRead ??= collectSelectionContext(eda).finally(() => { localSelectionRead = undefined; }));
    const sig = selectionSignature(ctx);
    if (!force && sig === lastLocalSig) return;
    lastLocalSig = sig;
    renderSelection(ctx);
    const connected = send({ type: 'context:update', context: ctx });
    if (!connected && refreshSummary) void refreshLocalFullSummaryIfNeeded(force);
  } catch {
    // ignore
  }
}

function startLocalSelectionWatcher(): void {
  if (!hasHostEda || localPollTimer !== null) return;
  void pollLocalSelection(true);
  localPollTimer = window.setInterval(() => {
    void pollLocalSelection(false);
  }, 450);
}

function formatChipParts(p: EdaPrimitiveContext): { kind: string; label: string } {
  const details: string[] = [];
  if (p.designator) {
    details.push(p.designator);
    if (p.value) details.push(p.value);
    else if (p.name) details.push(p.name);
  } else if (p.padNumber) {
    details.push(`Pad#${p.padNumber}`);
    if (p.net) details.push(p.net);
  } else {
    if (p.net) details.push(p.net);
    else if (p.name) details.push(p.name);
    else details.push(`#${p.primitiveId}`);
    if (p.layer !== undefined) details.push(`L${p.layer}`);
    if (p.lineWidth !== undefined) details.push(`W${p.lineWidth}`);
  }
  const kinds: Record<string, string> = { component: '元件', pad: '焊盘', wire: '走线', line: '走线', track: '走线', net: '网络', via: '过孔' };
  const kind = p.padNumber ? '焊盘' : p.designator ? '元件' : kinds[p.primitiveType?.toLowerCase()] || p.primitiveType || '图元';
  return { kind, label: details.join('·') };
}

function openInspector(p: EdaPrimitiveContext): void {
  inspectedPrimitive = p;
  const { kind, label } = formatChipParts(p);
  $('inspectorTitle').textContent = `${kind} · ${label}`;
  $('inspectorPre').textContent = JSON.stringify(p, null, 2);
  $('inspectorBox').classList.add('open');
}

function renderSelection(ctx: EdaSelectionContext | null): void {
  if (currentContext && documentKey(currentContext.document) !== documentKey(ctx?.document)) currentFullSummary = null;
  currentContext = ctx;
  if (menu?.id === 'mentionPopover') suggestions();
  const chips = $('chipList');
  chips.innerHTML = '';
  updateContextHeaderTitle();
  updateContextUsageRing();
  renderTabs();

  if (!ctx || !ctx.primitives || ctx.primitives.length === 0) {
    const empty = document.createElement('span');
    empty.className = 'sel-empty';
    empty.textContent =
      '未单独框选图元（提问时仍会按开关默认附带整个原理图元件+连接或整个PCB信息）。';
    chips.appendChild(empty);
    return;
  }

  for (const p of ctx.primitives.slice(0, 40)) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `sel-chip${inspectedPrimitive?.primitiveId === p.primitiveId ? ' active' : ''}`;
    const { kind, label } = formatChipParts(p);
    const badge = document.createElement('span');
    badge.className = 'chip-kind';
    badge.textContent = kind;
    chip.append(badge);
    const lblSpan = document.createElement('span');
    lblSpan.className = 'chip-label';
    lblSpan.textContent = label;
    chip.appendChild(lblSpan);
    chip.title = '点击定位并查看详情 · Ctrl+点击 @ 引用';
    chip.onclick = (event) => {
      if (event.ctrlKey || event.metaKey) return mention(ctx, p, promptInput.selectionStart);
      openInspector(p);
      chips.querySelectorAll('.sel-chip').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      send({
        type: 'eda:locate_primitive',
        primitiveId: p.primitiveId,
        x: p.x ?? p.startX,
        y: p.y ?? p.startY,
      });
    };
    chips.appendChild(chip);
  }

  if (ctx.selectedCount > 40) {
    const more = document.createElement('span');
    more.className = 'sel-chip static';
    more.textContent = `+${ctx.selectedCount - 40} 更多…`;
    chips.appendChild(more);
  }
}

// =========================================================
// Presets, Models & Permissions
// =========================================================
function formatArgs(args: string[]): string {
  return args.map(arg => !arg || /\s/.test(arg) ? '"' + arg + '"' : arg).join(' ');
}

function agentFields() {
  const args = $<HTMLInputElement>('inp-args').value;
  return {
    command: $<HTMLInputElement>('inp-cmd').value.trim(),
    args: originalArgs && formatArgs(originalArgs) === args ? originalArgs : parseArgs(args),
    cwd: $<HTMLInputElement>('inp-cwd').value.trim() || undefined,
  };
}

function mergePresets(bridgeList?: AgentPreset[]): AgentPreset[] {
  if (!bridgeList || bridgeList.length === 0) return [...FALLBACK_PRESETS];
  const byId = new Map<string, AgentPreset>();
  for (const p of bridgeList) byId.set(p.id, p);
  const merged: AgentPreset[] = FALLBACK_PRESETS.map((fb) => byId.get(fb.id) ?? fb);
  for (const p of bridgeList) {
    if (!FALLBACK_PRESETS.some((fb) => fb.id === p.id)) {
      merged.push(p);
    }
  }
  return merged;
}

function selectPreset(preset: AgentPreset, fromDropdown: boolean): void {
  selectedPresetId = preset.id;
  $<HTMLInputElement>('inp-cmd').value = preset.command;
  $<HTMLInputElement>('inp-args').value = formatArgs(preset.args);
  originalArgs = preset.args;
  editingAgent = true;
  pendingAgent = null;
  syncPresetSelection();
  if (fromDropdown) {
    closeAgentDropdown();
    if (currentStatus && ws?.readyState === WebSocket.OPEN) {
      startAgent();
    } else {
      showToast(`已选择 ${preset.label}，点击“请入 CLI”连接启动`, 'warn');
    }
  }
}

function openCustomAgentSettings(): void {
  closeAgentDropdown();
  closeAllPopovers();
  $('logsDrawer').classList.remove('open');
  $('settingsDrawer').classList.add('open');
  const cmdInput = $<HTMLInputElement>('inp-cmd');
  window.setTimeout(() => {
    cmdInput.focus();
    cmdInput.select();
  }, 20);
}

function syncPresetSelection(): void {
  const { command, args } = agentFields();
  const matched = presets.find(
    (p) => p.command === command && JSON.stringify(p.args) === JSON.stringify(args)
  );
  if (matched) {
    selectedPresetId = matched.id;
  } else if (command) {
    selectedPresetId = CUSTOM_PRESET_ID;
  }
  const activePreset = matched || presets.find((p) => p.id === selectedPresetId);
  $('agentSelectLabel').textContent =
    matched?.label ||
    (selectedPresetId === CUSTOM_PRESET_ID && command ? command : activePreset?.label) ||
    FALLBACK_PRESETS[0].label;

  document.querySelectorAll<HTMLElement>('[data-preset]').forEach((btn) => {
    const active = btn.dataset.preset === selectedPresetId;
    if (btn.getAttribute('role') === 'option') {
      btn.setAttribute('aria-selected', String(active));
      const chk = btn.querySelector<HTMLElement>('.agent-option-check');
      if (chk) chk.style.visibility = active ? 'visible' : 'hidden';
    } else {
      btn.setAttribute('aria-pressed', String(active));
      btn.classList.toggle('active', active);
    }
  });
}

function syncTopConnectButton(state?: BridgeStatus['agentState']): void {
  const btn = $('btn-top-connect');
  btn.classList.remove('is-connecting', 'is-connected');
  if (state === 'ready' || state === 'busy') {
    btn.textContent = '断开';
    btn.title = '停止当前运行的 Agent';
    btn.classList.add('is-connected');
  } else if (state === 'starting') {
    btn.textContent = '连接中...';
    btn.title = '正在连接/启动 Agent...';
    btn.classList.add('is-connecting');
  } else {
    btn.textContent = '请入 CLI';
    btn.title = '连接或启动所选 Agent';
  }
}

function renderPresets(list?: AgentPreset[]): void {
  const merged = mergePresets(list);
  const key = JSON.stringify(merged);
  if (key !== presetsRenderedKey) {
    presetsRenderedKey = key;
    presets = merged;
    const box = $('preset-row');
    const menu = $('agentDropdownMenu');
    box.textContent = 'CLI 预设:';
    menu.textContent = '';

    for (const p of presets) {
      // Dropdown option
      const opt = document.createElement('button');
      opt.type = 'button';
      opt.id = `agent-opt-${p.id}`;
      opt.setAttribute('role', 'option');
      opt.dataset.preset = p.id;
      opt.className = `agent-option${p.available ? ' ready' : ''}`;
      opt.title = p.description ?? p.command;
      const lbl = document.createElement('span');
      lbl.className = 'agent-option-text';
      lbl.textContent = p.label;
      const chk = document.createElement('span');
      chk.className = 'agent-option-check';
      chk.innerHTML = icons.check(13);
      opt.appendChild(lbl);
      opt.appendChild(chk);
      opt.onclick = () => selectPreset(p, true);
      menu.appendChild(opt);

      // Settings drawer pill
      const pill = document.createElement('button');
      pill.type = 'button';
      pill.dataset.preset = p.id;
      pill.className = 'chip-btn' + (p.available ? ' ready' : '');
      pill.textContent = p.label;
      pill.title = p.description ?? p.command;
      pill.onclick = () => selectPreset(p, false);
      box.appendChild(pill);
    }

    // Trailing separator + Custom CLI item
    const sep = document.createElement('div');
    sep.className = 'agent-option-sep';
    sep.setAttribute('role', 'separator');
    menu.appendChild(sep);

    const customOpt = document.createElement('button');
    customOpt.type = 'button';
    customOpt.id = 'agent-opt-custom';
    customOpt.setAttribute('role', 'option');
    customOpt.dataset.preset = CUSTOM_PRESET_ID;
    customOpt.className = 'agent-option';
    customOpt.title = '打开设置并输入自定义 ACP CLI 命令与参数';
    const customLbl = document.createElement('span');
    customLbl.className = 'agent-option-text';
    customLbl.textContent = CUSTOM_PRESET_LABEL;
    const customChk = document.createElement('span');
    customChk.className = 'agent-option-check';
    customChk.innerHTML = icons.check(13);
    customOpt.appendChild(customLbl);
    customOpt.appendChild(customChk);
    customOpt.onclick = () => openCustomAgentSettings();
    menu.appendChild(customOpt);
  }
  syncPresetSelection();
}

function renderModels(
  models: AgentModelOption[] | undefined,
  currentModelId?: string
): void {
  const row = $('model-row');
  const sel = $('sel-model') as HTMLSelectElement;
  const pillBtn = $('btnModelMenu');
  const pillLabel = $('modelPillLabel');
  const popList = $('modelPopoverList');

  if (!models || models.length === 0) {
    row.style.display = 'none';
    pillBtn.style.display = 'none';
    modelsRenderedKey = '';
    return;
  }

  row.style.display = 'grid';
  pillBtn.style.display = 'inline-flex';
  const activeOpt = models.find((m) => m.modelId === currentModelId) || models[0];
  pillLabel.textContent = activeOpt.name || activeOpt.modelId;

  const key = JSON.stringify({ models, currentModelId });
  if (key === modelsRenderedKey) return;
  modelsRenderedKey = key;

  sel.innerHTML = '';
  popList.innerHTML = '';
  for (const m of models) {
    const opt = document.createElement('option');
    opt.value = m.modelId;
    opt.textContent = m.name ? `${m.name} (${m.modelId})` : m.modelId;
    if (m.modelId === currentModelId) opt.selected = true;
    sel.appendChild(opt);

    const item = document.createElement('button');
    item.type = 'button';
    item.className = `popover-item${m.modelId === currentModelId ? ' active' : ''}`;
    const left = document.createElement('span');
    left.className = 'popover-item-left';
    left.textContent = m.name || m.modelId;
    item.appendChild(left);
    if (m.modelId === currentModelId) {
      const ck = document.createElement('span');
      ck.innerHTML = icons.check(13);
      item.appendChild(ck);
    }
    item.onclick = () => {
      $('modelPopover').classList.remove('open');
      sel.value = m.modelId;
      send({ type: 'agent:set_model', modelId: m.modelId });
      showToast(`正在切换模型为 ${m.name || m.modelId}`, 'ok');
    };
    popList.appendChild(item);
  }
}

function updatePermToolbarUi(): void {
  const btn = $('btnPermMenu');
  if (!btn) return;
  const isBypass = Boolean(autoApprovePermissions);
  const isPlan = Boolean(currentModeId && currentModeId.toLowerCase().includes('plan'));

  btn.classList.remove('perm-bypass', 'perm-plan');
  if (isBypass) {
    btn.classList.add('perm-bypass');
    btn.title = '权限：自动放行（Bypass） · 点击调整';
  } else if (isPlan) {
    btn.classList.add('perm-plan');
    btn.title = `权限：规划模式 (${currentModeId}) · 点击调整`;
  } else {
    btn.title = '权限：每次操作手动确认 · 点击调整';
  }
}

function renderPermPopover(): void {
  const isBypass = Boolean(autoApprovePermissions);
  $('btnPermManualAsk').classList.toggle('active', !isBypass);
  $('btnPermAutoBypass').classList.toggle('active', isBypass);
  $('chkMarkManual').innerHTML = !isBypass ? icons.check(13) : '';
  $('chkMarkBypass').innerHTML = isBypass ? icons.check(13) : '';

  const list = $('permModesList');
  const empty = $('permModesEmpty');
  list.innerHTML = '';

  if (!availableModes || availableModes.length === 0) {
    empty.style.display = 'block';
    return;
  }
  empty.style.display = 'none';

  for (const m of availableModes) {
    const active = m.id === currentModeId;
    const item = document.createElement('button');
    item.type = 'button';
    item.className = `popover-item${active ? ' active' : ''}`;
    item.dataset.modeId = m.id;

    const col = document.createElement('div');
    col.className = 'pop-item-col';
    const title = document.createElement('div');
    title.className = 'pop-item-title';
    title.textContent = m.name || m.id;
    col.appendChild(title);
    if (m.description) {
      const sub = document.createElement('span');
      sub.className = 'popover-item-sub';
      sub.textContent = m.description;
      col.appendChild(sub);
    }

    const chk = document.createElement('span');
    chk.className = 'pop-item-check';
    chk.innerHTML = active ? icons.check(13) : '';

    item.appendChild(col);
    item.appendChild(chk);
    item.onclick = () => {
      send({ type: 'agent:set_mode', modeId: m.id });
      showToast(`正在切换运行模式为 ${m.name || m.id}`, 'ok');
    };
    list.appendChild(item);
  }
}

function setAutoApprovePermissions(enabled: boolean): void {
  autoApprovePermissions = enabled;
  const chk = $<HTMLInputElement>('chk-auto-approve');
  if (chk) chk.checked = enabled;
  updatePermToolbarUi();
  if ($('permPopover').classList.contains('open')) renderPermPopover();
  send({ type: 'config:update', config: { autoApprovePermissions: enabled } });
  showToast(
    enabled ? '已开启自动放行全部权限（Bypass）' : '已切换为每次操作手动确认',
    enabled ? 'warn' : 'ok'
  );
}

function renderPermission(payload: PermissionRequestPayload): void {
  const card = document.createElement('div');
  card.className = 'perm-card';
  card.dataset.requestId = payload.requestId;

  const title = document.createElement('div');
  title.className = 'perm-title';
  title.innerHTML = `${icons.shield(14)}`;
  const tSpan = document.createElement('span');
  tSpan.textContent = `权限请求：${payload.toolCall?.title || 'Agent 请求执行操作'}`;
  title.appendChild(tSpan);
  card.appendChild(title);

  if (payload.toolCall?.rawInput !== undefined) {
    const pre = document.createElement('pre');
    pre.className = 'perm-pre';
    pre.textContent =
      typeof payload.toolCall.rawInput === 'string'
        ? payload.toolCall.rawInput
        : JSON.stringify(payload.toolCall.rawInput, null, 2);
    card.appendChild(pre);
  }

  const btns = document.createElement('div');
  btns.className = 'perm-btns';
  for (const opt of payload.options || []) {
    const btn = document.createElement('button');
    btn.type = 'button';
    const isAllow = String(opt.kind || '').startsWith('allow');
    btn.className = isAllow ? 'btn sm perm-btn-allow' : 'btn sm perm-btn-reject';
    btn.textContent = opt.name || opt.optionId;
    btn.onclick = () => {
      btns.querySelectorAll('button').forEach((b) => {
        (b as HTMLButtonElement).disabled = true;
      });
      card.dataset.settled = '1';
      const status = document.createElement('div');
      status.className = `perm-settled${isAllow ? '' : ' rejected'}`;
      status.textContent = `${isAllow ? '已允许' : '已拒绝'}：${opt.name || opt.optionId}`;
      card.appendChild(status);
      send({
        type: 'chat:permission_response',
        requestId: payload.requestId,
        outcome: { outcome: 'selected', optionId: opt.optionId },
      });
    };
    btns.appendChild(btn);
  }
  card.appendChild(btns);
  $('chatStream').appendChild(card);
  scrollBottom(false);
}

// =========================================================
// Config, Bridge & Docking
// =========================================================
function parseArgs(raw: string): string[] {
  const tokens: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3]);
  }
  return tokens;
}

function setDot(el: HTMLElement, mode: '' | 'ok' | 'warn' | 'err' | 'pulse'): void {
  el.className = `dot${mode ? ` ${mode}` : ''}`;
}

function setBusy(state: boolean): void {
  busy = state;
  const queue = busySendMode === 'queue';
  const mode = $('busySendModeBtn');
  mode.dataset.mode = busySendMode;
  mode.innerHTML = queue ? icons.listChecks() + '队列' : icons.zap() + '打断';
  mode.title = '运行中发送模式：' + (queue
    ? '队列模式（当前回合结束后自动按序发送；点击切换为打断模式，Alt+Enter 临时切换）'
    : '打断模式（立即中断当前回合并发送新消息；点击切换为队列模式，Alt+Enter 临时切换）');
  $<HTMLSelectElement>('busySendMode').value = busySendMode;
  const button = $('btn-send');
  button.title = (busy ? queue ? '加入待发队列' : '打断并发送' : '发送') + ' (Enter)';
  button.setAttribute('aria-label', button.title);
  $('btn-cancel').style.display = state ? 'inline-flex' : 'none';
}

function contextOptions() {
  return {
    attachSelection: $<HTMLInputElement>('chk-attach').checked,
    attachFullDocument: $<HTMLInputElement>('chk-full-doc').checked,
    includeFullJson: $<HTMLInputElement>('chk-full-json').checked,
    autoApprovePermissions: $<HTMLInputElement>('chk-auto-approve').checked,
    enableOfficialLcedaMcp: $<HTMLInputElement>('chk-official-mcp').checked,
    defaultDockMode: ($<HTMLSelectElement>('sel-dock').value as DockMode) || 'right',
  };
}

function startAgent(): void {
  const agent = agentFields();
  if (!currentStatus || ws?.readyState !== WebSocket.OPEN) {
    showToast('Bridge 未连接，请启动本地 Bridge 后重试', 'warn');
    connect();
    return;
  }
  if (!agent.command) {
    $('settingsDrawer').classList.add('open');
    $('inp-cmd').focus();
    showToast('请选择预设或填写 CLI 命令', 'warn');
    return;
  }
  if (!send({ type: 'agent:configure', config: { ...agent, ...contextOptions() }, restart: true })) return;
  pendingAgent = agent;
  editingAgent = true;
  syncTopConnectButton('starting');
  $('settingsDrawer').classList.remove('open');
  showToast('正在启动 ' + $('agentSelectLabel').textContent, 'ok');
}

function persistContextSwitchesToBridge(): void {
  updateContextUsageRing();
  if (!currentStatus) return;
  const options = contextOptions();
  $<HTMLInputElement>('chk-cfg-full-doc').checked = options.attachFullDocument;
  // Never persist an unsubmitted drawer draft or roll back an in-flight switch.
  const agent = pendingAgent ?? {
    command: currentStatus.agentCommand,
    args: currentStatus.agentArgs ?? [],
    cwd: currentStatus.agentCwd,
  };
  if (!agent.command) return;
  send({
    type: 'agent:configure',
    config: { ...agent, command: agent.command, ...options },
    restart: false,
  });
}

async function applyDockPreference(mode: DockMode): Promise<void> {
  localStorage.setItem('jlc_acp_dock_mode', mode);
  ($('sel-dock') as HTMLSelectElement).value = mode;
  let movedLocally = false;
  if (hasHostEda) {
    saveDockMode(eda, mode);
    movedLocally = await applyDockToExistingPanel(eda, mode);
  }
  if (!movedLocally) {
    send({ type: 'eda:dock_panel', dockMode: mode });
  } else {
    persistContextSwitchesToBridge();
  }
}

function handleBridgeMessage(msg: BridgeToClientMessage): void {
  switch (msg.type) {
    case 'file:local_image_loaded':
      receiveImage(msg);
      break;
    case 'agent:skills':
      loadedSkills = msg.skills;
      skillAgent = msg.agent;
      if (menu?.id === 'slashPopover') suggestions();
      break;
    case 'bridge:status': {
      const st = msg.status;
      if ((st.agentState === 'starting' && currentStatus?.agentState !== 'starting') || st.agentState === 'stopped') {
        runtimeCommands = [];
      }
      currentStatus = st;
      setDot($('dot-bridge'), 'ok');
      setDot($('dot-eda'), st.edaConnected ? 'ok' : hasHostEda ? 'ok' : 'warn');
      $('txt-eda').textContent =
        st.edaTransport === 'extension'
          ? 'EDA(后台)'
          : st.edaTransport === 'panel'
            ? 'EDA(面板)'
            : st.edaTransport === 'cli'
              ? 'EDA(CLI直连)'
              : 'EDA';

      const agentName = st.agentInfo?.title || st.agentInfo?.name;
      $('txt-agent').textContent = agentName ? `${agentName}: ${st.agentState}` : st.agentState;
      setDot(
        $('dot-agent'),
        st.agentState === 'ready'
          ? 'ok'
          : st.agentState === 'busy' || st.agentState === 'starting'
            ? 'pulse'
            : st.agentState === 'error'
              ? 'err'
              : ''
      );
      // ACP reports ready before prompt_finished; wait for the final frame before draining.
      setBusy(!!turnOwner || st.agentState === 'busy');
      syncTopConnectButton(st.agentState);

      if (!configHydratedFromBridge) {
        configHydratedFromBridge = true;
        if (st.attachSelection !== undefined) {
          ($('chk-attach') as HTMLInputElement).checked = st.attachSelection;
        }
        const fullDocOn = st.attachFullDocument ?? true;
        ($('chk-full-doc') as HTMLInputElement).checked = fullDocOn;
        ($('chk-cfg-full-doc') as HTMLInputElement).checked = fullDocOn;
        if (st.includeFullJson !== undefined) {
          ($('chk-full-json') as HTMLInputElement).checked = st.includeFullJson;
        }
        if (st.enableOfficialLcedaMcp !== undefined) {
          ($('chk-official-mcp') as HTMLInputElement).checked = st.enableOfficialLcedaMcp;
        }
        const initialDock =
          (localStorage.getItem('jlc_acp_dock_mode') as DockMode | null) ||
          st.defaultDockMode ||
          (hasHostEda ? getSavedDockMode(eda) : 'right');
        ($('sel-dock') as HTMLSelectElement).value = initialDock;
        void applyDockPreference(initialDock);
      }

      if (st.fullDocSummary) {
        currentFullSummary = st.fullDocSummary;
        updateContextHeaderTitle();
      }

      // Ignore stale frames until the Bridge echoes the submitted executable and argv.
      if (pendingAgent && pendingAgent.command === st.agentCommand &&
          JSON.stringify(pendingAgent.args) === JSON.stringify(st.agentArgs ?? []) &&
          (!pendingAgent.cwd || pendingAgent.cwd === st.agentCwd)) {
        pendingAgent = null;
        editingAgent = false;
      }
      if (!editingAgent) {
        originalArgs = st.agentArgs ?? [];
        $<HTMLInputElement>('inp-cmd').value = st.agentCommand ?? '';
        $<HTMLInputElement>('inp-args').value = formatArgs(originalArgs);
      }
      if (!$('inp-cwd').dataset.dirty || !editingAgent) {
        $<HTMLInputElement>('inp-cwd').value = st.agentCwd ?? '';
        delete $('inp-cwd').dataset.dirty;
      }

      renderPresets(st.presets);
      renderModels(st.availableModels, st.currentModelId);
      autoApprovePermissions = Boolean(st.autoApprovePermissions);
      $<HTMLInputElement>('chk-auto-approve').checked = autoApprovePermissions;
      availableModes = Array.isArray(st.availableModes) ? st.availableModes : [];
      currentModeId = st.currentModeId;
      updatePermToolbarUi();
      if ($('permPopover').classList.contains('open')) renderPermPopover();
      updateContextUsageRing();
      break;
    }
    case 'context:updated':
      renderSelection(msg.context);
      break;
    case 'full_context:summary':
      currentFullSummary = msg.summary;
      if (menu?.id === 'mentionPopover') suggestions();
      updateContextHeaderTitle();
      updateContextUsageRing();
      break;
    case 'context:request_refresh':
      void pollLocalSelection(true);
      break;
    case 'eda:rpc_request': {
      if (!hasHostEda) {
        send({
          type: 'eda:rpc_response',
          id: msg.id,
          ok: false,
          error: 'Panel does not have window.eda in scope.',
        });
        return;
      }
      pushLog('info', `RPC request: ${msg.method}`);
      void executeEdaRpc(eda, msg, () => {
        void pollLocalSelection(true);
      }).then((res) => send(res));
      break;
    }
    case 'session:prompt_started':
      finalizeAssistantStream();
      turnOwner ??= getActiveSession();
      setBusy(true);
      break;
    case 'session:prompt_finished':
      finalizeAssistantStream();
      turnOwner = undefined;
      cancelling = false;
      setBusy(false);
      if (msg.error) {
        queueFor().paused = true;
        addSystemMsg(`执行出错：${msg.error}`, true);
        pushLog('error', `Prompt failed: ${msg.error}`);
      }
      renderQueue();
      drainQueue();
      break;
    case 'session:event': {
      const u = msg.payload?.update;
      if (!u) return;
      if (u.sessionUpdate === 'available_commands_update') {
        runtimeCommands = Array.isArray(u.availableCommands)
          ? u.availableCommands.filter(c => typeof c?.name === 'string') : [];
        if (menu?.id === 'slashPopover') suggestions();
        break;
      }
      if (u.sessionUpdate === 'current_mode_update') {
        const nextMode =
          typeof u.currentModeId === 'string'
            ? u.currentModeId
            : typeof u.modeId === 'string'
              ? u.modeId
              : undefined;
        if (nextMode) {
          currentModeId = nextMode;
          updatePermToolbarUi();
          if ($('permPopover').classList.contains('open')) renderPermPopover();
        }
        break;
      }
      const images = nativeImages(u.content) || nativeImages(u.rawOutput);
      if (images) {
        ensureAssistantTurn().msg.text += images;
        scheduleStreamRender();
      }
      if (u.sessionUpdate === 'agent_thought_chunk' && u.content?.text) {
        const { msg: aMsg } = ensureAssistantTurn();
        aMsg.thought = (aMsg.thought || '') + u.content.text;
        scheduleStreamRender();
      } else if (u.sessionUpdate === 'agent_message_chunk' && u.content?.text) {
        const { msg: aMsg } = ensureAssistantTurn();
        aMsg.text += u.content.text;
        scheduleStreamRender();
      } else if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
        const { msg: aMsg, handle } = ensureAssistantTurn();
        if (!aMsg.tools) aMsg.tools = [];
        const tcId = String(u.toolCallId || `tc_${aMsg.tools.length + 1}`);
        const inputStr = u.rawInput !== undefined ? truncateText(formatMaybeJson(u.rawInput)) : undefined;
        const outputRaw = extractToolOutput(u.rawOutput, u.content);
        const outputStr = outputRaw ? truncateText(outputRaw) : undefined;

        let existing = aMsg.tools.find((t) => t.toolCallId === tcId);
        if (!existing) {
          existing = {
            toolCallId: tcId,
            title: String(u.title || tcId),
            status: String(u.status || 'in_progress'),
            kind: u.kind ? String(u.kind) : undefined,
            input: inputStr,
            output: outputStr,
          };
          aMsg.tools.push(existing);
        } else {
          if (u.title) existing.title = String(u.title);
          if (u.status) existing.status = String(u.status);
          if (u.kind) existing.kind = String(u.kind);
          if (inputStr) existing.input = inputStr;
          if (outputStr) existing.output = outputStr;
        }
        handle.upsertToolCall(existing);
        handle.updateProcessSummary(true);
        const toolChoice = extractChoicesFromToolCall(u.rawInput, u.title, tcId);
        if (toolChoice) {
          upsertChoiceBlock(aMsg, {
            id: toolChoice.id || `tc_${tcId}`,
            source: 'tool_call',
            payload: toolChoice,
          });
          handle.setChoices(aMsg.choices || []);
        }
        scrollBottom(false);
      } else if (u.sessionUpdate === 'plan' && Array.isArray(u.entries)) {
        const { msg: aMsg, handle } = ensureAssistantTurn();
        const plan: StoredPlanEntry[] = u.entries.map((entry: any) => ({
          content: String(entry?.content ?? entry?.title ?? ''),
          status: entry?.status ? String(entry.status) : undefined,
        }));
        aMsg.plan = plan;
        handle.setPlan(plan);
        scrollBottom(false);
      }
      break;
    }
    case 'session:mode_changed': {
      currentModeId = msg.currentModeId;
      if (Array.isArray(msg.availableModes)) availableModes = msg.availableModes;
      updatePermToolbarUi();
      if ($('permPopover').classList.contains('open')) renderPermPopover();
      break;
    }
    case 'session:permission_request':
      renderPermission(msg.payload);
      break;
    case 'session:permission_resolved': {
      const el = document.querySelector(`.perm-card[data-request-id="${msg.requestId}"]`) as HTMLElement | null;
      if (el && !el.dataset.settled) {
        el.dataset.settled = '1';
        el.querySelectorAll('button').forEach((b) => {
          (b as HTMLButtonElement).disabled = true;
        });
        const status = document.createElement('div');
        status.className = 'perm-settled';
        status.textContent = '已处理权限请求';
        el.appendChild(status);
      }
      break;
    }
    case 'agent:log':
      pushLog(msg.level, msg.text);
      if (msg.level === 'error' || msg.level === 'warn') {
        addSystemMsg(`[${msg.level}] ${msg.text}`, msg.level === 'error');
      }
      break;
    case 'agent:stderr':
      pushLog('warn', msg.text);
      break;
  }
}

function connect(): void {
  if (reconnectTimer !== null) {
    window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (ws) {
    ws.onclose = ws.onmessage = ws.onopen = ws.onerror = null;
    ws.close();
  }
  currentStatus = null;
  pendingAgent = null;
  renderPresets();

  wsUrl = ($('inp-ws') as HTMLInputElement).value.trim() || 'ws://127.0.0.1:49630';
  localStorage.setItem('jlc_acp_ws_url', wsUrl);
  setDot($('dot-bridge'), 'warn');
  pushLog('info', `Connecting Bridge: ${wsUrl}`);

  try {
    ws = new WebSocket(wsUrl);
  } catch (err) {
    setDot($('dot-bridge'), 'err');
    const detail = err instanceof Error ? err.message : String(err);
    pushLog('error', `Invalid WebSocket URL: ${detail}`);
    addSystemMsg(`WebSocket 地址无效：${detail}`, true);
    return;
  }

  ws.onopen = () => {
    setDot($('dot-bridge'), 'ok');
    pushLog('info', `Bridge connected (hasHostEda=${hasHostEda})`);
    send({
      type: 'hello',
      role: 'panel',
      hasEda: hasHostEda,
      version: APP_VERSION,
    });
    retryImages();
    if (hasHostEda) {
      void pollLocalSelection(true);
    } else {
      send({ type: 'context:request_refresh' });
    }
  };

  ws.onmessage = (e) => {
    try {
      handleBridgeMessage(JSON.parse(String(e.data)) as BridgeToClientMessage);
    } catch {
      // ignore malformed frame
    }
  };

  ws.onclose = () => {
    if (preparing && turnOwner) queueFor(turnOwner).items.unshift(preparing);
    preparing = undefined;
    turnOwner = undefined;
    cancelling = false;
    setBusy(false);
    for (const session of store.sessions) queueFor(session).paused = true;
    renderQueue();
    currentStatus = null;
    pendingAgent = null;
    renderPresets();
    setDot($('dot-bridge'), 'err');
    setDot($('dot-agent'), '');
    syncTopConnectButton('stopped');
    $('txt-agent').textContent = 'bridge offline';
    pushLog('warn', 'Bridge disconnected; retrying in 2.5s');
    reconnectTimer = window.setTimeout(connect, 2500);
  };

  ws.onerror = () => {
    setDot($('dot-bridge'), 'err');
  };
}

function autoResizeComposer(): void {
  const ta = $('inp-prompt') as HTMLTextAreaElement;
  ta.style.height = 'auto';
  ta.style.height = `${Math.min(132, Math.max(40, ta.scrollHeight))}px`;
}

interface Attachment {
  label: string;
  selection?: EdaSelectionContext;
  full?: boolean;
  skill?: AgentSkill;
}

const attachments = new Map<string, Attachment>();
const webLinks = new Map<string, WebLink>();
let composerImages: ComposerImage[] = [];

function renderComposerImages(): void {
  const strip = $('composerImages');
  if (!strip) return;
  strip.replaceChildren();
  const previewItems = composerImages.map((img) => ({
    href: img.dataUrl,
    title: img.name || '图片',
  }));
  composerImages.forEach((img, index) => {
    const card = document.createElement('div');
    card.className = 'composer-img-card';
    card.dataset.imageId = img.id;

    const thumbBtn = document.createElement('button');
    thumbBtn.type = 'button';
    thumbBtn.className = 'composer-img-thumb';
    const dim = img.width && img.height ? `${img.width}×${img.height}` : '';
    const sz = formatImageBytes(img.sizeBytes);
    thumbBtn.title = [dim, sz].filter(Boolean).join(' · ') || img.name || '预览图片';
    thumbBtn.onclick = () => openImagePreview(previewItems, index);

    const imgEl = document.createElement('img');
    imgEl.src = img.dataUrl;
    imgEl.alt = img.name || '已附加图片';
    thumbBtn.appendChild(imgEl);

    const rmBtn = document.createElement('button');
    rmBtn.type = 'button';
    rmBtn.className = 'composer-img-remove';
    rmBtn.title = '移除图片';
    rmBtn.setAttribute('aria-label', '移除图片');
    rmBtn.innerHTML = icons.close(10);
    rmBtn.onclick = (e) => {
      e.stopPropagation();
      composerImages = composerImages.filter((item) => item.id !== img.id);
      renderComposerImages();
      updateSendButtonState();
    };

    card.append(thumbBtn, rmBtn);
    strip.append(card);
  });
  updateSendButtonState();
}

function updateSendButtonState(): void {
  const btn = $<HTMLButtonElement>('btn-send');
  if (!btn) return;
  const hasText = promptInput.value.trim().length > 0;
  const hasContent = hasText || webLinks.size > 0 || composerImages.length > 0;
  btn.disabled = !hasContent;
}

async function attachImageFiles(files: Array<File | Blob>): Promise<void> {
  if (!files.length) return;
  const remaining = MAX_COMPOSER_IMAGES - composerImages.length;
  if (remaining <= 0) {
    showToast(`最多附加 ${MAX_COMPOSER_IMAGES} 张图片`, 'warn');
    return;
  }
  const toProcess = files.slice(0, remaining);
  if (files.length > remaining) {
    showToast(`已达到上限，仅添加前 ${remaining} 张图片`, 'warn');
  }
  for (let i = 0; i < toProcess.length; i++) {
    const file = toProcess[i];
    if (!file.type || !file.type.startsWith('image/')) continue;
    try {
      const processed = await processImageFile(file, `clipboard-${Date.now()}-${i + 1}.png`);
      if (!processed.data) continue;
      if (composerImages.length >= MAX_COMPOSER_IMAGES) break;
      composerImages.push(processed);
      renderComposerImages();
    } catch {
      showToast('读取图片失败', 'err');
    }
  }
}

function extractImageFiles(dt: DataTransfer | null | undefined): File[] {
  if (!dt) return [];
  const files: File[] = [];
  if (dt.items && dt.items.length > 0) {
    for (const item of Array.from(dt.items)) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
  }
  if (!files.length && dt.files && dt.files.length > 0) {
    for (const f of Array.from(dt.files)) {
      if (f.type && f.type.startsWith('image/')) files.push(f);
    }
  }
  return files;
}

function webContext(): string {
  if (!webLinks.size) return '';
  return '\n\n<web_context>\n' + JSON.stringify([...webLinks.values()]).replace(/</g, '\\u003c') + '\n</web_context>';
}

function detachWebLink(link: WebLink, restore: boolean) {
  const token = '[' + link.label + ']';
  if (promptInput.value.includes(token)) {
    promptInput.value = promptInput.value.split(token).join(restore ? link.url : '');
  } else if (restore) {
    const pos = promptInput.selectionStart;
    const before = /\S$/.test(promptInput.value.slice(0, pos)) ? ' ' : '';
    const after = /^\S/.test(promptInput.value.slice(pos)) ? ' ' : '';
    promptInput.setRangeText(before + link.url + after, pos, pos, 'end');
  }
  webLinks.delete(link.url);
  drawAttachments();
  promptInput.dispatchEvent(new Event('input'));
  promptInput.focus();
}
let loadedSkills: AgentSkill[] = [];
let skillAgent = '';
let runtimeCommands: { name: string; description?: string }[] = [];
const promptInput = $<HTMLTextAreaElement>('inp-prompt');

function drawAttachments() {
  const bar = $('composerContext');
  bar.replaceChildren();
  attachments.forEach(({ label }, key) => {
    const btn = document.createElement('button');
    btn.className = 'attached-pill';
    btn.title = '移除 ' + label;
    btn.textContent = label;
    btn.insertAdjacentHTML('beforeend', icons.close(11));
    btn.onclick = () => { attachments.delete(key); drawAttachments(); };
    bar.append(btn);
  });
  for (const link of webLinks.values()) {
    const pill = webPill(link, false);
    const restore = document.createElement('button');
    restore.title = restore.textContent = '还原原链接';
    restore.onclick = () => detachWebLink(link, true);
    const remove = document.createElement('button');
    remove.title = '移除 ' + link.label;
    remove.setAttribute('aria-label', remove.title);
    remove.innerHTML = icons.close(11);
    remove.onclick = () => detachWebLink(link, false);
    pill.append(restore, remove);
    bar.append(pill);
  }
}

function insertChoice(start: number, label: string, item?: Attachment, key = label) {
  closeSuggestions();
  promptInput.setRangeText(label ? label + ' ' : '', start, promptInput.selectionEnd, 'end');
  if (item) {
    attachments.set(key, item);
    drawAttachments();
  }
  promptInput.focus();
  autoResizeComposer();
  updateContextUsageRing();
}

function mention(ctx: EdaSelectionContext, p: EdaPrimitiveContext, start: number) {
  const label = '@' + formatChipParts(p).label;
  insertChoice(start, label, { label, selection: { ...ctx, primitives: [p], selectedCount: 1 } }, 'id:' + p.primitiveId);
}

function selectionPayload(includeCurrent: boolean) {
  const selections = [...attachments.values()].flatMap(a => a.selection ? [a.selection] : []);
  if (!selections.length) return includeCurrent && hasHostEda ? currentContext : undefined;
  if (includeCurrent && currentContext) selections.unshift(currentContext);
  const unique = new Map(selections.flatMap(s => s.primitives.map(p => [p.primitiveId, p] as const)));
  return { ...selections[0], primitives: [...unique.values()], selectedCount: unique.size };
}

let menu: HTMLElement | null = null;
let options: HTMLButtonElement[] = [];
let highlighted = 0;

function closeSuggestions() {
  menu?.classList.remove('open');
  menu = null;
  options = [];
}

function highlight(index: number) {
  if (!options.length) return;
  options[highlighted]?.classList.remove('active');
  highlighted = (index + options.length) % options.length;
  options[highlighted].classList.add('active');
  options[highlighted].scrollIntoView({ block: 'nearest' });
}

function suggestions() {
  const before = promptInput.value.slice(0, promptInput.selectionStart);
  const match = /(?:^|[\s\p{P}])@([^\s@]*)$/u.exec(before) || /(?:^|\s)\/([^\s/]*)$/.exec(before);
  closeSuggestions();
  if (!match) return;
  const query = match[1].toLowerCase();
  const start = before.length - match[1].length - 1;
  const at = before[start] === '@';
  const box = $(at ? 'mentionPopover' : 'slashPopover');
  menu = box;
  box.replaceChildren();
  const group = (name: string) => {
    const heading = document.createElement('div');
    heading.className = 'popover-title';
    heading.textContent = name;
    box.append(heading);
  };
  function row(name: string, detail: string, pick: () => void, badge = '', always = false) {
    const search = [name, detail, badge].join(' ').toLowerCase();
    if (!always && !search.includes(query)) return;
    const button = document.createElement('button');
    button.className = 'popover-item';
    if (badge) {
      const kind = document.createElement('span');
      kind.className = 'chip-kind';
      kind.textContent = badge;
      button.append(kind);
    }
    const title = document.createElement('span');
    title.textContent = name;
    const sub = document.createElement('span');
    sub.className = 'popover-item-sub';
    sub.textContent = detail;
    button.title = detail;
    button.append(title, sub);
    button.onmousedown = e => e.preventDefault();
    button.onclick = pick;
    options.push(button);
    box.append(button);
  }
  if (at) {
    const ctx = currentContext;
    if (ctx?.primitives.length) {
      for (const p of ctx.primitives) {
        const { kind, label } = formatChipParts(p);
        const attached = [...attachments.values()].some(a => a.selection?.primitives.some(x => x.primitiveId === p.primitiveId));
        row(label, attached ? '已附加' : '', () => mention(ctx, p, start), kind);
      }
      const label = '@全部选中';
      row('当前全部选中 (' + ctx.primitives.length + ' 图元)', attachments.has(label) ? '已附加' : '',
        () => insertChoice(start, label, { label, selection: ctx }));
    } else {
      group('暂无选中图元');
      row('立即刷新选区', '', () => $('btn-refresh-sel').click(), '', true);
    }
    if (currentFullSummary || hasHostEda || currentStatus?.edaConnected || ctx?.document.documentType === 'pcb' || ctx?.document.documentType === 'schematic') {
      const type = currentFullSummary?.documentType || ctx?.document.documentType;
      const label = '@全局图纸';
      row('当前全局图纸（' + (type === 'pcb' || type === 'footprint' ? 'PCB' : '原理图') + '）',
        attachments.has(label) ? '已附加' : '', () => insertChoice(start, label, { label, full: true }));
    }
  } else {
    group('当前 Agent 可用 Skills · ' + (skillAgent || $('agentSelectLabel').textContent) + ' (' + loadedSkills.length + ')');
    for (const skill of loadedSkills) {
      const label = '/' + skill.name;
      row(label, skill.description, () => insertChoice(start, label, { label, skill }));
    }
    if (runtimeCommands.length) group('ACP 运行时命令');
    for (const command of runtimeCommands) {
      const label = '/' + command.name.replace(/^\//, '');
      row(label, command.description || '', () => insertChoice(start, label));
    }
    group('快捷操作');
    const actions: [string, string, () => void][] = [
      ['/new', '新建会话', () => startNewSession()],
      ['/refresh', '刷新选区', () => $('btn-refresh-sel').click()],
      ['/clear-hl', '清除高亮标记', () => $('btn-clear-hl').click()],
      ['/refresh-skills', '刷新技能列表', () => send({ type: 'skills:refresh' })],
    ];
    for (const [name, desc, run] of actions) row(name, desc, () => { insertChoice(start, ''); run(); });
  }
  if (!options.length) group('没有匹配项');
  box.classList.add('open');
  highlight(0);
}

function suggestionKey(e: KeyboardEvent) {
  if (e.isComposing) return true;
  if (!menu || !['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(e.key)) return false;
  e.preventDefault();
  e.stopPropagation();
  if (e.key === 'Escape') closeSuggestions();
  else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') highlight(highlighted + (e.key === 'ArrowDown' ? 1 : -1));
  else options[highlighted]?.click();
  return true;
}

type BusyMode = 'queue' | 'interrupt';
let busySendMode: BusyMode = localStorage.getItem('busySendMode') === 'interrupt' ? 'interrupt' : 'queue';
let turnOwner: ChatSession | undefined;
let preparing: Draft | undefined;
let cancelling = false;

function captureDraft(text: string, override: boolean) {
  const pills = override ? new Map<string, Attachment>() : new Map(attachments);
  const links = override ? new Map<string, WebLink>() : new Map(webLinks);
  const images = override ? [] : composerImages.map((img) => ({ ...img }));
  const attachSel = $<HTMLInputElement>('chk-attach').checked;
  const explicitFullDocument = [...pills.values()].some(a => a.full);
  const explicitSelection = [...pills.values()].some(a => a.selection);
  return {
    text, pills, links, images, attachSel, explicitFullDocument, explicitSelection,
    attachFull: explicitFullDocument || $<HTMLInputElement>('chk-full-doc').checked,
    selection: explicitSelection ? selectionPayload(attachSel) : undefined,
    outgoing: override ? text : text + webContext(),
  };
}
type Draft = ReturnType<typeof captureDraft>;
const queues = new WeakMap<ChatSession, { items: Draft[]; paused: boolean }>();
function queueFor(session = getActiveSession()) {
  let queue = queues.get(session);
  if (!queue) {
    queue = { items: [], paused: false };
    queues.set(session, queue);
  }
  return queue;
}

function renderQueue() {
  const bar = $('promptQueueBar');
  bar.replaceChildren();
  const queue = queueFor();
  const { items, paused } = queue;
  if (!items.length) return;
  const head = document.createElement('div');
  head.className = 'queue-head';
  head.textContent = '待发队列 (' + items.length + ')' + (paused ? ' · 已暂停' : '');
  bar.append(head);
  if (items.length > 1) {
    const clear = document.createElement('button');
    clear.textContent = '清空';
    clear.onclick = () => { items.length = 0; renderQueue(); };
    head.append(clear);
  }
  items.forEach((item, i) => {
    const row = document.createElement('div');
    row.className = 'queue-row';
    const preview = document.createElement('span');
    preview.className = 'queue-preview';
    preview.textContent = preview.title = item.text || (item.images.length ? `[${item.images.length} 张图片]` : '');
    row.append('#' + (i + 1), preview);
    if (item.images.length) {
      const imgBadge = document.createElement('span');
      imgBadge.className = 'queue-img-badge';
      imgBadge.title = `包含 ${item.images.length} 张图片`;
      imgBadge.innerHTML = `${icons.image(11)}<span>${item.images.length}</span>`;
      row.append(imgBadge);
    }
    const count = item.links.size + item.pills.size;
    if (count) {
      const badge = document.createElement('span');
      badge.className = 'queue-count';
      badge.textContent = '+' + count;
      row.append(badge);
    }
    function action(title: string, icon: string, run: () => void) {
      const btn = document.createElement('button');
      btn.className = 'icon-btn';
      btn.title = title;
      btn.setAttribute('aria-label', title);
      btn.innerHTML = icon;
      btn.onclick = () => { items.splice(i, 1); run(); renderQueue(); };
      row.append(btn);
    }
    action(busy ? '立即插队打断发送' : '立即发送并继续队列', icons.zap(), () => {
      queue.paused = false;
      items.unshift(item);
      if (busy) cancelTurn(false);
      else drainQueue();
    });
    action('移回输入框编辑', icons.edit(), () => {
      const input = $<HTMLTextAreaElement>('inp-prompt');
      input.value += (input.value ? '\n' : '') + item.text;
      item.pills.forEach((v, k) => attachments.set(k, v));
      item.links.forEach((v, k) => webLinks.set(k, v));
      for (const img of item.images) {
        if (composerImages.length < MAX_COMPOSER_IMAGES && !composerImages.some((c) => c.id === img.id)) {
          composerImages.push({ ...img });
        }
      }
      renderComposerImages();
      drawAttachments();
      autoResizeComposer();
      updateContextUsageRing();
      input.focus();
    });
    action('删除', icons.close(12), () => {});
    bar.append(row);
  });
}

function drainQueue() {
  const queue = queueFor();
  if (busy || queue.paused || !queue.items.length) return;
  const next = queue.items.shift()!;
  renderQueue();
  void dispatchDraft(next);
}

function cancelTurn(manual: boolean) {
  if (!busy) return;
  if (manual) {
    for (const session of store.sessions) {
      const queue = queues.get(session);
      if (queue?.items.length) queue.paused = true;
    }
    renderQueue();
  }
  if (preparing) {
    preparing = undefined;
    turnOwner = undefined;
    setBusy(false);
    drainQueue();
  } else if (!cancelling) {
    cancelling = send({ type: 'prompt:cancel' });
  }
}

function sendPrompt(overrideText?: string, opposite = false): void {
  const inp = $<HTMLTextAreaElement>('inp-prompt');
  const override = typeof overrideText === 'string';
  const hasImages = !override && composerImages.length > 0;
  const text = override ? overrideText.trim() : inp.value.trim() || (webLinks.size && !hasImages ? '请分析所附网页。' : '');
  if (!text && !hasImages) return;
  const item = captureDraft(text, override);
  closeSuggestions();
  if (!override) {
    attachments.clear();
    webLinks.clear();
    composerImages = [];
    renderComposerImages();
    drawAttachments();
    inp.value = '';
    autoResizeComposer();
    updateContextUsageRing();
  }
  if (!busy) {
    void dispatchDraft(item);
    return;
  }
  const queue = queueFor();
  if ((busySendMode === 'interrupt') !== opposite) {
    queue.items.unshift(item);
    queue.paused = false;
    cancelTurn(false);
  } else {
    if (!queue.items.length) queue.paused = false;
    queue.items.push(item);
  }
  renderQueue();
}

async function dispatchDraft(item: Draft): Promise<void> {
  const owner = turnOwner = getActiveSession();
  preparing = item;
  setBusy(true);
  const { attachSel, attachFull, explicitSelection, explicitFullDocument, outgoing } = item;

  let fullOverride = undefined;
  if (hasHostEda) {
    if (attachSel) await pollLocalSelection(true, false);
    if (preparing !== item) return;
    if (attachFull) {
      try {
        const prioNets = (currentContext?.primitives || [])
          .map((p) => p.net)
          .filter((n): n is string => Boolean(n));
        fullOverride = await collectFullDocumentContext(eda, prioNets);
        currentFullSummary = summarizeFullDocumentContext(fullOverride);
        updateContextHeaderTitle();
      } catch {
        // Bridge will fallback via RPC/CLI if needed
      }
    }
  }

  if (preparing !== item) return;
  preparing = undefined;
  if (owner !== getActiveSession()) {
    queueFor(owner).items.unshift(item);
    turnOwner = undefined;
    setBusy(false);
    drainQueue();
    return;
  }
  const selectionOverride = item.selection ?? (attachSel && hasHostEda ? currentContext : undefined);
  const skills = [...item.pills.values()].flatMap(a => a.skill ? [{ name: a.skill.name, path: a.skill.path }] : []);
  const count = selectionOverride?.selectedCount ?? (attachSel && currentContext ? currentContext.selectedCount : 0);

  const images = item.images.map(({ name, mimeType, data }) => ({ name, mimeType, data }));

  if (
    !send({
      type: 'chat:prompt',
      text: outgoing,
      attachSelection: explicitSelection || attachSel,
      attachFullDocument: attachFull,
      selectionOverride,
      explicitSelection,
      explicitFullDocument,
      skills,
      images: images.length ? images : undefined,
      fullDocumentOverride: attachFull && fullOverride ? fullOverride : undefined,
    })
  ) {
    turnOwner = undefined;
    setBusy(false);
    queueFor().items.unshift(item);
    queueFor().paused = true;
    renderQueue();
    addSystemMsg('本地 ACP Bridge 未连接！请先在项目终端运行 npm run start:bridge', true);
  } else {
    addUserMsg(item, count, attachFull ? currentFullSummary : null);
  }
}

// =========================================================
// Event Wiring
// =========================================================
function bindEvents(): void {
  ($('inp-ws') as HTMLInputElement).value = wsUrl;

  ['inp-cmd', 'inp-args', 'inp-cwd'].forEach((id) => {
    $(id).addEventListener('input', () => {
      editingAgent = true;
      pendingAgent = null;
      if (id === 'inp-cwd') $(id).dataset.dirty = '1';
      if (id === 'inp-args') originalArgs = undefined;
      syncPresetSelection();
    });
  });

  // Topbar controls
  $('btn-theme-toggle').onclick = () => {
    const next: ThemeMode = themeMode === 'dark' ? 'light' : themeMode === 'light' ? 'system' : 'dark';
    applyTheme(next);
  };
  $('sel-theme').addEventListener('change', () => {
    applyTheme(($('sel-theme') as HTMLSelectElement).value as ThemeMode);
  });

  $('btn-dock-right').onclick = () => {
    const cur = ($('sel-dock') as HTMLSelectElement).value as DockMode;
    const next: DockMode = cur === 'right' ? 'right-beside-props' : 'right';
    void applyDockPreference(next);
    showToast(next === 'right' ? '已贴最右边缘停靠' : '已切换为避开右侧属性面板');
  };

  $('btn-top-connect').onclick = () => {
    const state = currentStatus?.agentState;
    if (state === 'ready' || state === 'busy') {
      send({ type: 'agent:stop' });
      showToast('已发送停止 Agent 指令');
    } else if (state === 'starting') {
      showToast('Agent 正在连接中，请稍候…');
    } else {
      startAgent();
    }
  };
  $('agentSelectArrow').innerHTML = icons.chevronDown(12);
  $('agentSelectBtn').onclick = (e) => {
    e.stopPropagation();
    toggleAgentDropdown();
  };
  $('agentSelectBtn').addEventListener('keydown', (e: KeyboardEvent) => {
    const isOpen = $('agentDropdownMenu').classList.contains('open');
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!isOpen) openAgentDropdown();
      else setDropdownHighlight(highlightedOptionIdx + 1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!isOpen) openAgentDropdown();
      else setDropdownHighlight(highlightedOptionIdx - 1);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (!isOpen) {
        openAgentDropdown();
      } else {
        const opts = getAgentDropdownOptions();
        opts[highlightedOptionIdx]?.click();
      }
    } else if (e.key === 'Escape' && isOpen) {
      e.preventDefault();
      closeAgentDropdown(true);
    }
  });

  // Drawers
  $('btn-toggle-cfg').onclick = () => {
    closeAllPopovers();
    $('logsDrawer').classList.remove('open');
    $('settingsDrawer').classList.toggle('open');
  };
  $('btnCloseSettings').onclick = () => $('settingsDrawer').classList.remove('open');
  $('btn-open-logs').onclick = () => {
    closeAllPopovers();
    $('settingsDrawer').classList.remove('open');
    $('logsDrawer').classList.toggle('open');
  };
  $('btnCloseLogs').onclick = () => $('logsDrawer').classList.remove('open');
  $('btnClearLogs').onclick = () => {
    logsBuffer.length = 0;
    $('logsList').innerHTML = '';
  };

  // Context toggles sync
  $('chk-attach').addEventListener('change', () => persistContextSwitchesToBridge());
  $('chk-full-doc').addEventListener('change', () => {
    ($('chk-cfg-full-doc') as HTMLInputElement).checked = ($('chk-full-doc') as HTMLInputElement).checked;
    persistContextSwitchesToBridge();
  });
  $('chk-cfg-full-doc').addEventListener('change', () => {
    ($('chk-full-doc') as HTMLInputElement).checked = ($('chk-cfg-full-doc') as HTMLInputElement).checked;
    persistContextSwitchesToBridge();
  });

  // Inspector
  $('btn-inspector-close').onclick = () => {
    inspectedPrimitive = null;
    $('inspectorBox').classList.remove('open');
    $('chipList').querySelectorAll('.sel-chip').forEach((c) => c.classList.remove('active'));
  };
  $('btn-inspector-locate').onclick = () => {
    if (!inspectedPrimitive) return;
    send({
      type: 'eda:locate_primitive',
      primitiveId: inspectedPrimitive.primitiveId,
      x: inspectedPrimitive.x ?? inspectedPrimitive.startX,
      y: inspectedPrimitive.y ?? inspectedPrimitive.startY,
    });
    showToast('已在画布中定位并高亮图元', 'ok');
  };

  // Context buttons
  $('btn-refresh-sel').onclick = () => {
    if (!send({ type: 'context:request_refresh' }) && hasHostEda) void pollLocalSelection(true);
    showToast('已刷新选区与图纸摘要');
  };
  $('btn-clear-hl').onclick = async () => {
    if (hasHostEda) {
      const doc = currentContext?.document;
      await eda?.dmt_EditorControl?.removeIndicatorMarkers?.(doc?.tabId).catch(() => false);
    } else {
      try {
        const httpUrl = wsUrl.replace(/^ws:/i, 'http:').replace(/^wss:/i, 'https:');
        await fetch(`${httpUrl}/internal/rpc`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ method: 'eda_highlight_primitives', params: { clear: true } }),
        });
      } catch {
        // ignore
      }
    }
    showToast('已清除画布高亮标记');
  };

  // Settings actions
  $('sel-model').addEventListener('change', () => {
    const modelId = ($('sel-model') as HTMLSelectElement).value;
    if (modelId) {
      send({ type: 'agent:set_model', modelId });
      showToast(`正在切换模型为 ${modelId}`, 'ok');
    }
  });
  $('sel-dock').addEventListener('change', () => {
    void applyDockPreference((($('sel-dock') as HTMLSelectElement).value as DockMode) || 'right');
  });
  $('btn-reconnect').onclick = () => {
    connect();
    showToast('正在重连 Bridge…');
  };
  $('btn-stop-agent').onclick = () => {
    send({ type: 'agent:stop' });
    showToast('已发送停止 Agent 指令');
  };
  $('btn-save-start').onclick = startAgent;

  // Composer & Popovers
  const promptEl = $('inp-prompt') as HTMLTextAreaElement;
  const composerBox = promptEl.closest('.composer-box') as HTMLElement | null;
  document.addEventListener('pointerdown', e => {
    if (!(e.target as Element).closest('.suggestions, #inp-prompt')) closeSuggestions();
  });
  promptEl.addEventListener('click', suggestions);
  promptEl.addEventListener('paste', e => {
    const imgFiles = extractImageFiles(e.clipboardData);
    const plainText = (e.clipboardData?.getData('text/plain') || '').trim();
    if (imgFiles.length > 0 && (!plainText || isSingleLocalImagePath(plainText))) {
      e.preventDefault();
      void attachImageFiles(imgFiles);
      return;
    }
    const compact = compactPaste(e.clipboardData?.getData('text/plain') || '', webLinks);
    if (compact === undefined) return;
    e.preventDefault();
    if (compact) promptEl.setRangeText(compact, promptEl.selectionStart, promptEl.selectionEnd, 'end');
    drawAttachments();
    promptEl.dispatchEvent(new Event('input'));
  });
  if (composerBox) {
    composerBox.addEventListener('dragover', (e) => {
      const hasFiles = e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files');
      if (!hasFiles) return;
      e.preventDefault();
      composerBox.classList.add('drag-over');
    });
    composerBox.addEventListener('dragleave', (e) => {
      if (!composerBox.contains(e.relatedTarget as Node | null)) {
        composerBox.classList.remove('drag-over');
      }
    });
    composerBox.addEventListener('drop', (e) => {
      composerBox.classList.remove('drag-over');
      const imgFiles = extractImageFiles(e.dataTransfer);
      if (imgFiles.length > 0) {
        e.preventDefault();
        void attachImageFiles(imgFiles);
      }
    });
  }
  const imgFileInput = $<HTMLInputElement>('inpImageFile');
  $('btnAttachImage').onclick = () => imgFileInput.click();
  imgFileInput.addEventListener('change', () => {
    const files = Array.from(imgFileInput.files || []).filter((f) => f.type.startsWith('image/'));
    imgFileInput.value = '';
    if (files.length) void attachImageFiles(files);
  });
  promptEl.addEventListener('keyup', e => {
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) suggestions();
  });
  promptEl.addEventListener('input', () => {
    suggestions();
    autoResizeComposer();
    updateContextUsageRing();
    updateSendButtonState();
  });
  promptEl.addEventListener('keydown', (e: KeyboardEvent) => {
    if (suggestionKey(e)) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendPrompt(undefined, e.altKey);
    }
  });
  $('btn-send').onclick = () => void sendPrompt();
  $('btn-cancel').onclick = () => cancelTurn(true);
  function setMode(mode: BusyMode) {
    busySendMode = mode;
    localStorage.setItem('busySendMode', mode);
    setBusy(busy);
  }
  $('busySendModeBtn').onclick = () => setMode(busySendMode === 'queue' ? 'interrupt' : 'queue');
  $('busySendMode').onchange = () => setMode($<HTMLSelectElement>('busySendMode').value as BusyMode);
  setBusy(false);

  $('btnPlusMenu').onclick = (e) => {
    e.stopPropagation();
    togglePopover('plusPopover');
  };
  $('btnPermMenu').onclick = (e) => {
    e.stopPropagation();
    togglePopover('permPopover');
  };
  $('btnPermManualAsk').onclick = () => setAutoApprovePermissions(false);
  $('btnPermAutoBypass').onclick = () => setAutoApprovePermissions(true);
  $('chk-auto-approve').addEventListener('change', () => {
    setAutoApprovePermissions($<HTMLInputElement>('chk-auto-approve').checked);
  });
  $('btnModelMenu').onclick = (e) => {
    e.stopPropagation();
    togglePopover('modelPopover');
  };
  $('statusRingWrap').onclick = (e) => {
    e.stopPropagation();
    updateContextUsageRing();
    togglePopover('ctxUsagePopover');
  };
  $('statusRingWrap').onmouseenter = () => {
    const tip = $('ctxHoverTooltip');
    const rect = $('statusRingWrap').getBoundingClientRect();
    tip.textContent = $('ctxValTotal').textContent || '上下文估算';
    tip.classList.add('visible');
    tip.style.left = `${Math.max(8, Math.round(rect.left - 80))}px`;
    tip.style.top = `${Math.max(8, Math.round(rect.top - 28))}px`;
  };
  $('statusRingWrap').onmouseleave = () => $('ctxHoverTooltip').classList.remove('visible');

  $('pop-toggle-sel').onclick = () => {
    const ck = $('chk-attach') as HTMLInputElement;
    ck.checked = !ck.checked;
    persistContextSwitchesToBridge();
  };
  $('pop-toggle-full').onclick = () => {
    const ck = $('chk-full-doc') as HTMLInputElement;
    ck.checked = !ck.checked;
    ($('chk-cfg-full-doc') as HTMLInputElement).checked = ck.checked;
    persistContextSwitchesToBridge();
  };
  $('pop-refresh-sel').onclick = () => {
    $('plusPopover').classList.remove('open');
    $('btn-refresh-sel').click();
  };
  $('pop-new-session-ctx').onclick = () => {
    $('ctxUsagePopover').classList.remove('open');
    startNewSession(undefined, true);
  };
  $('plusPopover').querySelectorAll<HTMLElement>('[data-quick-prompt]').forEach((btn) => {
    btn.onclick = () => {
      promptEl.value = btn.dataset.quickPrompt || '';
      autoResizeComposer();
      updateContextUsageRing();
      $('plusPopover').classList.remove('open');
      promptEl.focus();
    };
  });

  // Scroll sync & Scroll bottom button
  $('chatStream').addEventListener('scroll', () => {
    syncActiveTurnTick();
    $('btnScrollBottom').classList.toggle('visible', !isNearBottom());
  });
  $('btnScrollBottom').onclick = () => scrollBottom(true);

  // Bottom Session Tab Bar
  $('obsTabStrip').addEventListener('wheel', (e) => {
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      $('obsTabStrip').scrollLeft += e.deltaY;
      e.preventDefault();
    }
  }, { passive: false });

  $('btnNewTab').onclick = () => startNewSession(undefined, true);
  $('btnNewGroup').onclick = () => {
    openQuickModal({
      title: '新建会话分组',
      initialValue: '电路评审',
      swatches: GROUP_COLORS,
      selectedColor: GROUP_COLORS[store.groups.length % GROUP_COLORS.length],
      onConfirm: (val, color) => {
        const grp = createGroup(val, getActiveDocInfo().key, store.groups.length);
        if (color) grp.color = color;
        store.groups.push(grp);
        saveSessionsState(store);
        renderTabs();
      },
    });
  };
  $('btnHistory').onclick = (e) => {
    e.stopPropagation();
    renderHistoryList();
    togglePopover('obsHistoryPopover');
  };
  $('inpHistorySearch').addEventListener('input', () => renderHistoryList());
  $('fltCurrentDoc').onclick = () => {
    historyFilterMode = 'current';
    $('fltCurrentDoc').classList.add('active');
    $('fltAllDocs').classList.remove('active');
    renderHistoryList();
  };
  $('fltAllDocs').onclick = () => {
    historyFilterMode = 'all';
    $('fltAllDocs').classList.add('active');
    $('fltCurrentDoc').classList.remove('active');
    renderHistoryList();
  };

  // Global click-outside & Esc handler
  document.addEventListener('click', (e) => {
    const target = e.target as HTMLElement;
    if (!target.closest('.agent-combobox, .popover, .history-popover, .context-menu, #btnPlusMenu, #btnPermMenu, #btnModelMenu, #statusRingWrap, #btnHistory')) {
      closeAllPopovers();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !e.defaultPrevented && !e.isComposing) {
      if (!document.querySelector('.open, dialog[open]')) cancelTurn(true);
      $('settingsDrawer').classList.remove('open');
      $('logsDrawer').classList.remove('open');
      $('inspectorBox').classList.remove('open');
      closeAllPopovers();
      $('quickModal').classList.remove('open');
    }
  });
}

// =========================================================
// Bootstrap
// =========================================================
applyTheme(themeMode, false);
mountStaticIcons();
initImages(send);
bindEvents();
renderPresets();
syncTopConnectButton('idle');
renderTabs();
renderActiveSessionMessages();
updateSendButtonState();
pushLog('info', `ACP Workbench UI v1.0 initialized (ext v${APP_VERSION}, hasHostEda=${hasHostEda})`);
startLocalSelectionWatcher();
connect();
