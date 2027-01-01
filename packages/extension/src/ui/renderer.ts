import type { EdaFullDocumentSummary } from '@jlc-acp/protocol';
import { renderRichMarkdownInto } from '../markdown';
import { icons } from './icons';
import { formatImageBytes, openImagePreview, type StoredUserImage } from './images';
import { webPill, type WebLink } from './web-links';
import {
  createChoiceCardEl,
  type ChoiceCardCallbacks,
  type StoredChoiceBlock,
} from './choices';
import type { StoredMessage, StoredPlanEntry, StoredToolCall } from './sessions';

export function formatMaybeJson(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function extractToolOutput(rawOutput: unknown, content: unknown): string {
  if (rawOutput !== undefined && rawOutput !== null) {
    return formatMaybeJson(rawOutput);
  }
  if (Array.isArray(content)) {
    const parts = content.map((item) => {
      if (item && typeof item === 'object') {
        const obj = item as Record<string, unknown>;
        if (obj.type === 'image') return '';
        if (typeof obj.text === 'string') return obj.text;
        if (obj.content && typeof obj.content === 'object') {
          const inner = obj.content as Record<string, unknown>;
          if (inner.type === 'image') return '';
          if (typeof inner.text === 'string') return inner.text;
        }
      }
      return formatMaybeJson(item);
    });
    return parts.filter(Boolean).join('\n');
  }
  if (content !== undefined && content !== null) {
    return formatMaybeJson(content);
  }
  return '';
}

function normalizeStatusClass(status: string): string {
  const s = (status || '').toLowerCase();
  if (s === 'completed' || s === 'done' || s === 'ok' || s === 'success') return 'st-completed';
  if (s === 'failed' || s === 'error') return 'st-failed';
  if (s === 'in_progress' || s === 'running' || s === 'executing') return 'st-in_progress';
  return 'st-pending';
}

export function createWelcomeCard(
  version: string,
  onQuickPrompt: (promptText: string) => void
): HTMLElement {
  const card = document.createElement('div');
  card.className = 'welcome-card';

  const head = document.createElement('div');
  head.className = 'welcome-head';
  const title = document.createElement('div');
  title.className = 'welcome-title';
  title.innerHTML = `${icons.cpu(15)} <span>嘉立创 EDA ACP 工作台</span>`;
  const ver = document.createElement('span');
  ver.className = 'badge version';
  ver.textContent = `v${version}`;
  head.appendChild(title);
  head.appendChild(ver);

  const desc = document.createElement('div');
  desc.className = 'welcome-desc';
  desc.textContent =
    '默认携带全局图纸上下文（原理图元件与网络连接 / PCB 布局走线），配合鼠标选区即可精准解读电路与调用画布 MCP 工具。';

  const hints = document.createElement('div');
  hints.className = 'welcome-hints';
  const quickItems = [
    { label: '分析选中元件作用', prompt: '请结合全局电路拓扑，分析当前选中元件在电路中的具体作用、关键参数和外围连接。' },
    { label: '原理图电气检查', prompt: '请对当前原理图做一次电气连接检查，重点排查电源/地网络、悬空引脚与常见设计隐患。' },
    { label: 'PCB 布局走线评审', prompt: '请评审当前 PCB 的器件布局、关键网络线宽、过孔和覆铜设计，给出改进建议。' },
  ];
  for (const item of quickItems) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'hint-chip';
    btn.innerHTML = `${icons.sparkles(11)} <span>${item.label}</span>`;
    btn.onclick = () => onQuickPrompt(item.prompt);
    hints.appendChild(btn);
  }

  card.appendChild(head);
  card.appendChild(desc);
  card.appendChild(hints);
  return card;
}

export function createUserMessageEl(
  text: string,
  attachedCount = 0,
  attachedFullSummary?: EdaFullDocumentSummary | null,
  turnIndex?: number,
  badges: string[] = [],
  webLinks: WebLink[] = [],
  images: StoredUserImage[] = []
): HTMLElement {
  const div = document.createElement('div');
  div.className = 'msg user';
  if (turnIndex !== undefined) div.dataset.turnIndex = String(turnIndex);

  const meta = document.createElement('div');
  meta.className = 'msg-meta';
  const left = document.createElement('span');
  left.className = 'msg-role';
  left.textContent = '你';
  meta.appendChild(left);

  const pillsWrap = document.createElement('span');
  pillsWrap.className = 'pills-wrap';
  if (attachedCount > 0) {
    const p1 = document.createElement('span');
    p1.className = 'attached-pill';
    p1.textContent = `选区 ${attachedCount} 图元`;
    pillsWrap.appendChild(p1);
  }
  if (attachedFullSummary) {
    const p2 = document.createElement('span');
    p2.className = 'attached-pill global';
    const isPcb =
      attachedFullSummary.documentType === 'pcb' ||
      attachedFullSummary.documentType === 'footprint';
    p2.textContent = isPcb
      ? `全局PCB(${attachedFullSummary.componentCount}器件·${attachedFullSummary.netCount}网络)`
      : `全局原理图(${attachedFullSummary.componentCount}元件·${attachedFullSummary.netCount}网络)`;
    pillsWrap.appendChild(p2);
  }
  for (const label of badges) {
    const pill = document.createElement('span');
    pill.className = 'attached-pill';
    pill.textContent = label;
    pillsWrap.appendChild(pill);
  }
  for (const link of webLinks) pillsWrap.append(webPill(link, true));
  if (images.length > 0) {
    const imgPill = document.createElement('span');
    imgPill.className = 'attached-pill';
    imgPill.innerHTML = `${icons.image(10)}<span>${images.length}</span>`;
    pillsWrap.appendChild(imgPill);
  }
  if (pillsWrap.childNodes.length > 0) {
    meta.appendChild(pillsWrap);
  }

  // Plain-text safe user bubble (escapes HTML, preserves line breaks)
  if (text) {
    const body = document.createElement('div');
    body.className = 'user-text';
    body.textContent = text;
    div.appendChild(meta);
    div.appendChild(body);
  } else {
    div.appendChild(meta);
  }

  if (images.length > 0) {
    const grid = document.createElement('div');
    grid.className = 'user-img-grid';
    const previewItems = images.map((img) => ({
      href: img.dataUrl,
      title: img.name || '图片',
    }));
    images.forEach((img, index) => {
      const tile = document.createElement('button');
      tile.type = 'button';
      tile.className = 'user-img-tile';
      const dim = img.width && img.height ? `${img.width}×${img.height}` : '';
      const sz = img.sizeBytes ? formatImageBytes(img.sizeBytes) : '';
      tile.title = [img.name || '图片', dim, sz].filter(Boolean).join(' · ');
      tile.onclick = () => openImagePreview(previewItems, index);
      const imageEl = document.createElement('img');
      imageEl.src = img.dataUrl;
      imageEl.alt = img.name || '图片';
      tile.appendChild(imageEl);
      grid.appendChild(tile);
    });
    div.appendChild(grid);
  }
  return div;
}

export function createSystemMessageEl(text: string, isError = false): HTMLElement {
  const div = document.createElement('div');
  div.className = isError ? 'msg error' : 'msg system md-body';
  if (isError) {
    div.textContent = text;
  } else {
    renderRichMarkdownInto(div, text);
  }
  return div;
}

export interface AssistantTurnHandle {
  root: HTMLElement;
  bodyEl: HTMLElement;
  ensureProcessGroup: () => { group: HTMLDetailsElement; body: HTMLElement };
  updateProcessSummary: (running?: boolean) => void;
  setThought: (rawThought: string) => void;
  upsertToolCall: (tc: StoredToolCall) => void;
  setPlan: (entries: StoredPlanEntry[]) => void;
  setBodyMarkdown: (rawText: string) => void;
  setChoices: (blocks: StoredChoiceBlock[]) => void;
}

export function createAssistantTurn(
  metaLabel: string,
  choiceCallbacks?: ChoiceCardCallbacks
): AssistantTurnHandle {
  const root = document.createElement('div');
  root.className = 'msg assistant';

  const meta = document.createElement('div');
  meta.className = 'msg-meta';
  const role = document.createElement('span');
  role.className = 'msg-role';
  role.textContent = metaLabel;
  meta.appendChild(role);

  const bodyEl = document.createElement('div');
  bodyEl.className = 'assistant-body md-body';

  const choicesWrap = document.createElement('div');
  choicesWrap.className = 'choice-cards-wrap';

  root.appendChild(meta);
  root.appendChild(bodyEl);
  root.appendChild(choicesWrap);

  let processGroup: HTMLDetailsElement | null = null;
  let processSummaryText: HTMLElement | null = null;
  let processBody: HTMLElement | null = null;
  let thoughtCard: HTMLDetailsElement | null = null;
  let thoughtBody: HTMLElement | null = null;
  let planCard: HTMLElement | null = null;
  let hasThought = false;
  const toolMap = new Map<string, { el: HTMLDetailsElement; data: StoredToolCall }>();

  const ensureProcessGroup = () => {
    if (processGroup && processBody) {
      return { group: processGroup, body: processBody };
    }
    const details = document.createElement('details');
    details.className = 'process-group';
    const summary = document.createElement('summary');
    summary.innerHTML = `<span class="process-chevron">${icons.chevronRight(12)}</span>`;
    const sumText = document.createElement('span');
    sumText.className = 'process-summary-text';
    sumText.textContent = '执行过程';
    summary.appendChild(sumText);

    const pBody = document.createElement('div');
    pBody.className = 'process-body';
    details.appendChild(summary);
    details.appendChild(pBody);

    root.insertBefore(details, bodyEl);
    processGroup = details;
    processSummaryText = sumText;
    processBody = pBody;
    return { group: details, body: pBody };
  };

  const updateProcessSummary = (running = false) => {
    if (!processSummaryText) return;
    const tools = Array.from(toolMap.values()).map((x) => x.data);
    const total = tools.length;
    const done = tools.filter((t) => {
      const s = (t.status || '').toLowerCase();
      return s === 'completed' || s === 'done' || s === 'ok' || s === 'success';
    }).length;
    const failed = tools.filter((t) => {
      const s = (t.status || '').toLowerCase();
      return s === 'failed' || s === 'error';
    }).length;
    const activeTool = tools.find((t) => (t.status || '').toLowerCase() === 'in_progress') || tools[tools.length - 1];

    if (running) {
      const stepLabel = total > 0 ? `${done}/${total} 步` : '思考中';
      const tail = activeTool?.title ? ` · ${activeTool.title}` : '';
      processSummaryText.textContent = `执行中 (${stepLabel})${tail}`;
    } else {
      const totalSteps = total + (hasThought ? 1 : 0);
      const failSuffix = failed > 0 ? ` · ${failed} 失败` : '';
      if (total > 0 && hasThought) {
        processSummaryText.textContent = `已折叠 ${totalSteps} 步思考与工具调用${failSuffix}`;
      } else if (total > 0) {
        processSummaryText.textContent = `已折叠 ${total} 个工具调用${failSuffix}`;
      } else {
        processSummaryText.textContent = '已折叠思考过程';
      }
    }
  };

  let lastThought = '';
  const setThought = (rawThought: string) => {
    if (!rawThought || lastThought === rawThought) return;
    hasThought = true;
    const { body } = ensureProcessGroup();
    if (!thoughtCard || !thoughtBody) {
      const details = document.createElement('details');
      details.className = 'thought-card';
      const summary = document.createElement('summary');
      summary.innerHTML = `${icons.brain(12)} <span>思考过程</span>`;
      const tBody = document.createElement('div');
      tBody.className = 'thought-body md-body';
      details.appendChild(summary);
      details.appendChild(tBody);
      body.insertBefore(details, body.firstChild);
      thoughtCard = details;
      thoughtBody = tBody;
    }
    renderRichMarkdownInto(thoughtBody, rawThought);
    lastThought = rawThought;
  };

  const upsertToolCall = (tc: StoredToolCall) => {
    const { body } = ensureProcessGroup();
    const id = tc.toolCallId || `tc_${toolMap.size + 1}`;
    let entry = toolMap.get(id);
    if (!entry) {
      const details = document.createElement('details');
      details.className = 'tool-card';
      details.dataset.tcId = id;
      const summary = document.createElement('summary');
      summary.innerHTML = `${icons.wrench(11)}`;
      const titleSpan = document.createElement('span');
      titleSpan.className = 'tool-title';
      const badgeSpan = document.createElement('span');
      badgeSpan.className = 'badge-status st-pending';
      summary.appendChild(titleSpan);
      summary.appendChild(badgeSpan);

      const tBody = document.createElement('div');
      tBody.className = 'tool-body';
      details.appendChild(summary);
      details.appendChild(tBody);
      body.appendChild(details);
      entry = { el: details, data: { ...tc, toolCallId: id } };
      toolMap.set(id, entry);
    } else {
      entry.data = {
        ...entry.data,
        ...tc,
        toolCallId: id,
        title: tc.title || entry.data.title,
        status: tc.status || entry.data.status,
        input: tc.input || entry.data.input,
        output: tc.output || entry.data.output,
      };
    }

    const { el, data } = entry;
    const titleSpan = el.querySelector('.tool-title');
    const badgeSpan = el.querySelector('.badge-status');
    if (titleSpan) titleSpan.textContent = data.title || id;
    if (badgeSpan) {
      const statusText = data.status || 'pending';
      badgeSpan.textContent = statusText;
      badgeSpan.className = `badge-status ${normalizeStatusClass(statusText)}`;
    }

    const tBody = el.querySelector('.tool-body') as HTMLElement | null;
    if (tBody) {
      tBody.innerHTML = '';
      if (data.input) {
        const sec = document.createElement('div');
        sec.className = 'tool-section';
        const lbl = document.createElement('div');
        lbl.className = 'tool-section-label';
        lbl.textContent = '参数 (Input)';
        const content = document.createElement('div');
        content.textContent = data.input;
        sec.appendChild(lbl);
        sec.appendChild(content);
        tBody.appendChild(sec);
      }
      if (data.output) {
        const sec = document.createElement('div');
        sec.className = 'tool-section';
        const lbl = document.createElement('div');
        lbl.className = 'tool-section-label';
        lbl.textContent = '结果 (Output)';
        const content = document.createElement('div');
        content.textContent = data.output;
        sec.appendChild(lbl);
        sec.appendChild(content);
        tBody.appendChild(sec);
      }
      if (!data.input && !data.output) {
        const empty = document.createElement('div');
        empty.style.color = 'var(--text-muted)';
        empty.textContent = '（暂无参数或输出详情）';
        tBody.appendChild(empty);
      }
    }
  };

  const setPlan = (entries: StoredPlanEntry[]) => {
    if (!entries || entries.length === 0) return;
    if (!planCard) {
      planCard = document.createElement('div');
      planCard.className = 'plan-card';
      root.insertBefore(planCard, bodyEl);
    }
    planCard.innerHTML = '';
    const title = document.createElement('div');
    title.className = 'plan-title';
    title.textContent = '执行计划';
    const list = document.createElement('ul');
    list.className = 'plan-list';
    for (const item of entries) {
      const li = document.createElement('li');
      li.className = 'plan-item';
      const dot = document.createElement('span');
      const st = (item.status || '').toLowerCase();
      dot.className = `dot ${st === 'completed' ? 'ok' : st === 'in_progress' ? 'pulse' : ''}`;
      const txt = document.createElement('span');
      txt.textContent = item.content;
      li.appendChild(dot);
      li.appendChild(txt);
      list.appendChild(li);
    }
    planCard.appendChild(title);
    planCard.appendChild(list);
  };

  let lastBody = '';
  const setBodyMarkdown = (rawText: string) => {
    if (lastBody === rawText) return;
    if (!rawText) {
      lastBody = '';
      bodyEl.innerHTML = '';
      return;
    }
    renderRichMarkdownInto(bodyEl, rawText);
    lastBody = rawText;
  };

  const setChoices = (blocks: StoredChoiceBlock[]) => {
    choicesWrap.innerHTML = '';
    if (!blocks || blocks.length === 0) return;
    for (const block of blocks) {
      choicesWrap.appendChild(createChoiceCardEl(block, choiceCallbacks));
    }
  };

  return {
    root,
    bodyEl,
    ensureProcessGroup,
    updateProcessSummary,
    setThought,
    upsertToolCall,
    setPlan,
    setBodyMarkdown,
    setChoices,
  };
}

export function renderStoredMessage(
  msg: StoredMessage,
  turnIndex?: number,
  choiceCallbacks?: ChoiceCardCallbacks
): HTMLElement {
  if (msg.role === 'user') {
    return createUserMessageEl(msg.text, msg.attachedCount ?? 0, msg.attachedFullSummary, turnIndex, msg.badges, msg.webLinks, msg.images);
  }
  if (msg.role === 'system') {
    return createSystemMessageEl(msg.text, false);
  }
  if (msg.role === 'error') {
    return createSystemMessageEl(msg.text, true);
  }
  const handle = createAssistantTurn(msg.metaLabel || 'ACP Agent', choiceCallbacks);
  if (msg.thought) handle.setThought(msg.thought);
  if (msg.tools && msg.tools.length > 0) {
    for (const tc of msg.tools) handle.upsertToolCall(tc);
  }
  if (msg.thought || (msg.tools && msg.tools.length > 0)) {
    handle.updateProcessSummary(false);
  }
  if (msg.plan && msg.plan.length > 0) handle.setPlan(msg.plan);
  if (msg.text) handle.setBodyMarkdown(msg.text);
  if (msg.choices && msg.choices.length > 0) handle.setChoices(msg.choices);
  return handle.root;
}
