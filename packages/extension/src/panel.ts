import type {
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
import { collectFullDocumentContext, summarizeFullDocumentContext } from './full-context';
import { executeEdaRpc } from './rpc-handler';
import { applyDockToExistingPanel, getSavedDockMode, saveDockMode } from './dock';
import { icons } from './ui/icons';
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

const APP_VERSION = '0.3.1';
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
let presetsRenderedKey = '';
let presets: AgentPreset[] = [];
let originalArgs: string[] | undefined;
let editingAgent = false;
let pendingAgent: ReturnType<typeof agentFields> | null = null;
let modelsRenderedKey = '';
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
  $('btnPermMenu').innerHTML = icons.shield(14);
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
function closeAllPopovers(exceptId?: string): void {
  if (exceptId !== 'presetPopover') $('presetSelect').setAttribute('aria-expanded', 'false');
  ['presetPopover', 'plusPopover', 'permPopover', 'modelPopover', 'ctxUsagePopover', 'obsHistoryPopover'].forEach((id) => {
    if (id !== exceptId) $(id).classList.remove('open');
  });
  if (exceptId !== 'tabContextMenu') $('tabContextMenu').classList.remove('open');
}

function togglePopover(id: string): void {
  const el = $(id);
  const willOpen = !el.classList.contains('open');
  closeAllPopovers(willOpen ? id : undefined);
  el.classList.toggle('open', willOpen);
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

function updateContextUsageRing(): void {
  const ses = getActiveSession();
  let historyChars = 0;
  for (const m of ses.messages) {
    historyChars += (m.text || '').length + (m.thought || '').length;
    if (m.tools) {
      for (const t of m.tools) historyChars += (t.input || '').length + (t.output || '').length;
    }
  }
  const inputChars = ($('inp-prompt') as HTMLTextAreaElement)?.value.length || 0;
  const attachSel = ($('chk-attach') as HTMLInputElement).checked;
  const attachFull = ($('chk-full-doc') as HTMLInputElement).checked;

  let ctxTokens = 0;
  if (attachSel && currentContext) ctxTokens += Math.min(4000, currentContext.selectedCount * 140);
  if (attachFull && currentFullSummary) {
    ctxTokens += currentFullSummary.componentCount * 42 + currentFullSummary.netCount * 35 + (currentFullSummary.trackCount ?? 0) * 6;
  }

  const histTokens = Math.ceil(historyChars / 3.2);
  const inpTokens = estimateTokens(($('inp-prompt') as HTMLTextAreaElement)?.value || '');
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
function renderActiveSessionMessages(): void {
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
      stream.appendChild(renderStoredMessage(m, m.role === 'user' ? turnIdx++ : undefined));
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
  const el = renderStoredMessage(msg, userTurnIndex);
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
  text: string,
  attachedCount: number,
  attachedFullSummary: EdaFullDocumentSummary | null
): void {
  appendMessage({
    id: makeMessageId(),
    role: 'user',
    text,
    timestamp: Date.now(),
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
    }
    saveSessionsState(store);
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
  const ses = getActiveSession();
  if (ses.messages.length === 0) $('chatStream').innerHTML = '';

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
  const handle = createAssistantTurn(metaLabel);
  ses.messages.push(msg);
  ses.updatedAt = Date.now();
  $('chatStream').appendChild(handle.root);

  activeAssistantMsg = msg;
  activeAssistantHandle = handle;
  scrollBottom(false);
  return { msg, handle };
}

function startNewSession(groupId?: string, notifyBridge = true): void {
  finalizeAssistantStream();
  const doc = getActiveDocInfo();
  const ses = createEmptySession(doc.key, doc.label, '新会话', groupId);
  store.sessions.push(ses);
  store.activeSessionId = ses.id;
  saveSessionsState(store);
  renderTabs();
  renderActiveSessionMessages();
  if (notifyBridge) {
    send({ type: 'agent:new_session' });
  }
  showToast('已新建会话标签', 'ok');
}

function switchSession(sessionId: string): void {
  if (sessionId === store.activeSessionId) return;
  finalizeAssistantStream();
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
  const uuid = currentContext?.document?.uuid || '';
  if (!force && uuid && uuid === lastLocalFullDocUuid && currentFullSummary) return;
  try {
    const full = await collectFullDocumentContext(eda);
    lastLocalFullDocUuid = full.document?.uuid || uuid;
    currentFullSummary = summarizeFullDocumentContext(full);
    updateContextHeaderTitle();
    updateContextUsageRing();
  } catch {
    // ignore
  }
}

async function pollLocalSelection(force = false): Promise<void> {
  if (!hasHostEda) return;
  if (!force && currentStatus?.edaTransport === 'extension') return;

  try {
    const ctx = await collectSelectionContext(eda);
    const sig = selectionSignature(ctx);
    if (!force && sig === lastLocalSig) return;
    lastLocalSig = sig;
    renderSelection(ctx);
    send({ type: 'context:update', context: ctx });
    void refreshLocalFullSummaryIfNeeded(force);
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
    if (p.name) details.push(p.name);
    else if (p.value) details.push(p.value);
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
  return { kind: p.primitiveType || 'Item', label: details.join('·') };
}

function openInspector(p: EdaPrimitiveContext): void {
  inspectedPrimitive = p;
  const { kind, label } = formatChipParts(p);
  $('inspectorTitle').textContent = `${kind} · ${label}`;
  $('inspectorPre').textContent = JSON.stringify(p, null, 2);
  $('inspectorBox').classList.add('open');
}

function renderSelection(ctx: EdaSelectionContext | null): void {
  currentContext = ctx;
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
    chip.innerHTML = `<span class="chip-kind">${kind}</span>`;
    const lblSpan = document.createElement('span');
    lblSpan.className = 'chip-label';
    lblSpan.textContent = label;
    chip.appendChild(lblSpan);
    chip.title = `点击在画布中定位并查看详情`;
    chip.onclick = () => {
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

function syncPresetSelection(): void {
  const { command, args } = agentFields();
  const selected = presets.find(p => p.command === command && JSON.stringify(p.args) === JSON.stringify(args));
  $('presetLabel').textContent = selected?.label || command || (currentStatus ? '选择 Agent' : '等待 Bridge');
  document.querySelectorAll<HTMLElement>('[data-preset]').forEach(btn => {
    const active = btn.dataset.preset === selected?.id;
    btn.setAttribute('aria-pressed', String(active));
    btn.classList.toggle('active', active);
  });
}

function renderPresets(list?: AgentPreset[]): void {
  const key = JSON.stringify(list ?? []);
  if (key !== presetsRenderedKey) {
    presetsRenderedKey = key;
    presets = list ?? [];
    const box = $('preset-row');
    const menu = $('presetList');
    const hint = currentStatus ? '暂无预设，请在设置中填写 CLI 命令' : '请先启动本地 Bridge';
    box.textContent = presets.length ? 'CLI 预设:' : hint;
    menu.textContent = presets.length ? '' : hint;
    for (const p of presets) {
      for (const parent of [menu, box]) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.dataset.preset = p.id;
        btn.className = parent === menu ? 'popover-item' : 'chip-btn' + (p.available ? ' ready' : '');
        btn.textContent = p.label;
        btn.title = p.description ?? p.command;
        btn.onclick = () => {
          $<HTMLInputElement>('inp-cmd').value = p.command;
          $<HTMLInputElement>('inp-args').value = formatArgs(p.args);
          originalArgs = p.args;
          editingAgent = true;
          pendingAgent = null;
          syncPresetSelection();
          if (parent === menu) {
            closeAllPopovers();
            startAgent();
          }
        };
        parent.appendChild(btn);
      }
    }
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

function renderPermission(payload: PermissionRequestPayload): void {
  const card = document.createElement('div');
  card.className = 'perm-card';
  card.dataset.requestId = payload.requestId;

  const title = document.createElement('div');
  title.className = 'perm-title';
  title.innerHTML = `${icons.shield(13)}`;
  const tSpan = document.createElement('span');
  tSpan.textContent = `权限请求：${payload.toolCall?.title || 'Agent 请求执行操作'}`;
  title.appendChild(tSpan);
  card.appendChild(title);

  if (payload.toolCall?.rawInput !== undefined) {
    const pre = document.createElement('pre');
    pre.className = 'perm-pre';
    pre.textContent = JSON.stringify(payload.toolCall.rawInput, null, 2);
    card.appendChild(pre);
  }

  const btns = document.createElement('div');
  btns.className = 'perm-btns';
  for (const opt of payload.options || []) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = String(opt.kind || '').startsWith('allow') ? 'btn sm' : 'btn secondary sm';
    btn.textContent = opt.name || opt.optionId;
    btn.onclick = () => {
      send({
        type: 'chat:permission_response',
        requestId: payload.requestId,
        outcome: { outcome: 'selected', optionId: opt.optionId },
      });
      card.remove();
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
  $('btn-send').style.display = state ? 'none' : 'inline-flex';
  $('btn-cancel').style.display = state ? 'inline-flex' : 'none';
}

function contextOptions() {
  return {
    attachSelection: $<HTMLInputElement>('chk-attach').checked,
    attachFullDocument: $<HTMLInputElement>('chk-full-doc').checked,
    includeFullJson: $<HTMLInputElement>('chk-full-json').checked,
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
  $('settingsDrawer').classList.remove('open');
  showToast('正在启动 ' + $('presetLabel').textContent, 'ok');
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
    case 'bridge:status': {
      const st = msg.status;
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
      setBusy(st.agentState === 'busy');
      $('btn-top-connect').textContent = st.agentState === 'ready' || st.agentState === 'busy' ? '重连' : '连接';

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
      updateContextUsageRing();
      break;
    }
    case 'context:updated':
      renderSelection(msg.context);
      break;
    case 'full_context:summary':
      currentFullSummary = msg.summary;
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
      setBusy(true);
      break;
    case 'session:prompt_finished':
      finalizeAssistantStream();
      setBusy(false);
      if (msg.error) {
        addSystemMsg(`执行出错：${msg.error}`, true);
        pushLog('error', `Prompt failed: ${msg.error}`);
      }
      break;
    case 'session:event': {
      const u = msg.payload?.update;
      if (!u) return;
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
    case 'session:permission_request':
      renderPermission(msg.payload);
      break;
    case 'session:permission_resolved': {
      const el = document.querySelector(`.perm-card[data-request-id="${msg.requestId}"]`);
      if (el) el.remove();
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
    currentStatus = null;
    pendingAgent = null;
    renderPresets();
    setDot($('dot-bridge'), 'err');
    setDot($('dot-agent'), '');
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

async function sendPrompt(): Promise<void> {
  const inp = $('inp-prompt') as HTMLTextAreaElement;
  const text = inp.value.trim();
  if (!text || busy) return;

  const attachSel = ($('chk-attach') as HTMLInputElement).checked;
  const attachFull = ($('chk-full-doc') as HTMLInputElement).checked;

  let fullOverride = undefined;
  if (hasHostEda) {
    if (attachSel) await pollLocalSelection(true);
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

  const count = attachSel && currentContext ? currentContext.selectedCount : 0;
  addUserMsg(text, count, attachFull ? currentFullSummary : null);
  inp.value = '';
  autoResizeComposer();
  updateContextUsageRing();

  if (
    !send({
      type: 'chat:prompt',
      text,
      attachSelection: attachSel,
      attachFullDocument: attachFull,
      selectionOverride: attachSel && hasHostEda ? currentContext : undefined,
      fullDocumentOverride: attachFull && fullOverride ? fullOverride : undefined,
    })
  ) {
    addSystemMsg('本地 ACP Bridge 未连接！请先在项目终端运行 npm run start:bridge', true);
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

  $('btn-top-connect').onclick = startAgent;
  $('presetArrow').innerHTML = icons.chevronDown(12);
  $('presetSelect').onclick = (e) => {
    e.stopPropagation();
    togglePopover('presetPopover');
    $('presetSelect').setAttribute('aria-expanded', String($('presetPopover').classList.contains('open')));
  };
  $('presetSettings').onclick = () => $('btn-toggle-cfg').click();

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
    if (hasHostEda) {
      void pollLocalSelection(true);
      void refreshLocalFullSummaryIfNeeded(true);
    }
    send({ type: 'context:request_refresh' });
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
  promptEl.addEventListener('input', () => {
    autoResizeComposer();
    updateContextUsageRing();
  });
  promptEl.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void sendPrompt();
    } else if (e.key === 'Escape') {
      closeAllPopovers();
    }
  });
  $('btn-send').onclick = () => void sendPrompt();
  $('btn-cancel').onclick = () => send({ type: 'chat:cancel' });

  $('btnPlusMenu').onclick = (e) => {
    e.stopPropagation();
    togglePopover('plusPopover');
  };
  $('btnPermMenu').onclick = (e) => {
    e.stopPropagation();
    togglePopover('permPopover');
  };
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
  $('pop-open-settings').onclick = () => {
    $('permPopover').classList.remove('open');
    $('settingsDrawer').classList.add('open');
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
    if (!target.closest('.popover, .history-popover, .context-menu, #btnPlusMenu, #btnPermMenu, #btnModelMenu, #statusRingWrap, #btnHistory')) {
      closeAllPopovers();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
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
bindEvents();
renderTabs();
renderActiveSessionMessages();
pushLog('info', `ACP Workbench UI v1.0 initialized (ext v${APP_VERSION}, hasHostEda=${hasHostEda})`);
startLocalSelectionWatcher();
connect();
