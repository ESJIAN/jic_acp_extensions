import { icons } from './icons';

export interface ChoiceOption {
  label: string;
  description?: string;
}

export interface ChoiceQuestion {
  id: string;
  question: string;
  multi?: boolean;
  /** 1-indexed recommended option number */
  recommended?: number;
  options: ChoiceOption[];
}

export interface ChoicePayload {
  id?: string;
  title?: string;
  questions: ChoiceQuestion[];
}

export interface ChoiceAnswerState {
  /** Per-question selected option indices (0-indexed) */
  selected: Record<string, number[]>;
  /** Per-question custom / extra note text */
  custom: Record<string, string>;
  /** True once user clicked "确认并发送" */
  submitted?: boolean;
  /** Formatted text submitted by the user */
  submittedText?: string;
  submittedAt?: number;
}

export interface StoredChoiceBlock {
  id: string;
  source: 'acp-choices' | 'tool_call' | 'markdown';
  payload: ChoicePayload;
  state?: ChoiceAnswerState;
}

export interface ChoiceCardCallbacks {
  onChange?: (block: StoredChoiceBlock, state: ChoiceAnswerState) => void;
  onSubmit?: (block: StoredChoiceBlock, formattedText: string, state: ChoiceAnswerState) => void;
  onFillInput?: (block: StoredChoiceBlock, formattedText: string, state: ChoiceAnswerState) => void;
}

export interface ExtractedChoicesResult {
  cleanedMarkdown: string;
  payloads: ChoicePayload[];
}

const RECOMMENDED_PREFIX_RE = /^(?:\(recommended\)|\[recommended\]|（推荐）|\(推荐\))\s*/i;
const CHOICE_INTENT_RE = /[？?]|请选择|选哪|采用哪|哪一种|哪种|方案|确认|偏好|选择/;
const NUMBERED_OPT_RE = /^\s*(\d+)[.、)]\s+(.+)$/;
const LETTERED_OPT_RE = /^\s*([A-Fa-f])[.、)]\s+(.+)$/;
const BULLET_OPT_RE = /^\s*[-*•]\s+(.+)$/;
const FENCE_CHOICES_CLOSED_RE = /```[ \t]*acp-choices[ \t]*\r?\n([\s\S]*?)```/gi;
const FENCE_CHOICES_OPEN_RE = /```[ \t]*acp-choices[ \t]*\r?\n[\s\S]*$/i;

function normalizeOption(raw: unknown): { option: ChoiceOption; wasRecommended: boolean } | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const wasRecommended = RECOMMENDED_PREFIX_RE.test(trimmed);
    const label = trimmed.replace(RECOMMENDED_PREFIX_RE, '').trim();
    return label ? { option: { label }, wasRecommended } : null;
  }
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    const rawLabel = typeof obj.label === 'string' ? obj.label : typeof obj.title === 'string' ? obj.title : '';
    const trimmed = rawLabel.trim();
    if (!trimmed) return null;
    const wasRecommended = RECOMMENDED_PREFIX_RE.test(trimmed) || obj.recommended === true;
    const label = trimmed.replace(RECOMMENDED_PREFIX_RE, '').trim();
    const desc =
      typeof obj.description === 'string' && obj.description.trim()
        ? obj.description.trim()
        : undefined;
    return label ? { option: { label, description: desc }, wasRecommended } : null;
  }
  return null;
}

function normalizeQuestion(raw: unknown, index: number): ChoiceQuestion | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const qText =
    typeof obj.question === 'string'
      ? obj.question.trim()
      : typeof obj.title === 'string'
        ? obj.title.trim()
        : '';
  if (!qText || !Array.isArray(obj.options)) return null;

  const options: ChoiceOption[] = [];
  let inferredRec: number | undefined;
  for (const item of obj.options) {
    const norm = normalizeOption(item);
    if (!norm) continue;
    options.push(norm.option);
    if (norm.wasRecommended && inferredRec === undefined) {
      inferredRec = options.length; // 1-indexed
    }
  }
  if (options.length < 2) return null;

  const explicitRec =
    typeof obj.recommended === 'number' &&
    Number.isInteger(obj.recommended) &&
    obj.recommended >= 1 &&
    obj.recommended <= options.length
      ? obj.recommended
      : inferredRec;

  const multi = Boolean(obj.multi ?? obj.is_multi_select ?? obj.multiSelect);
  const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : `q${index + 1}`;

  return {
    id,
    question: qText,
    multi,
    recommended: explicitRec,
    options,
  };
}

export function normalizeChoicePayload(raw: unknown, fallbackTitle?: string): ChoicePayload | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.questions) || obj.questions.length === 0) return null;

  const questions: ChoiceQuestion[] = [];
  for (let i = 0; i < obj.questions.length; i++) {
    const q = normalizeQuestion(obj.questions[i], i);
    if (q) questions.push(q);
  }
  if (questions.length === 0) return null;

  const title =
    typeof obj.title === 'string' && obj.title.trim()
      ? obj.title.trim()
      : fallbackTitle?.trim() || '方案选择';
  const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : undefined;

  return { id, title, questions };
}

/**
 * Strip ```acp-choices ... ``` fenced JSON blocks from Markdown and return parsed payloads.
 * - Valid blocks are extracted and removed from Markdown so raw JSON is never shown.
 * - Unclosed streaming blocks are replaced with a subtle hint.
 * - Malformed closed blocks degrade gracefully without crashing or leaking XSS.
 */
export function extractAcpChoicesBlocks(source: string): ExtractedChoicesResult {
  if (!source || !/acp-choices/i.test(source)) {
    return { cleanedMarkdown: source, payloads: [] };
  }

  const payloads: ChoicePayload[] = [];
  let cleaned = source.replace(FENCE_CHOICES_CLOSED_RE, (_match, rawJson: string) => {
    try {
      const parsed = JSON.parse(String(rawJson || '').trim());
      const normalized = normalizeChoicePayload(parsed);
      if (normalized) {
        payloads.push(normalized);
        return '\n\n';
      }
    } catch {
      // malformed JSON degrades gracefully
    }
    return '\n\n> *（方案选项格式解析失败，已忽略）*\n\n';
  });

  if (FENCE_CHOICES_OPEN_RE.test(cleaned)) {
    cleaned = cleaned.replace(FENCE_CHOICES_OPEN_RE, '\n\n*（正在整理方案选项…）*\n\n');
  }

  return {
    cleanedMarkdown: cleaned.replace(/\n{3,}/g, '\n\n').trim(),
    payloads,
  };
}

/**
 * Extract interactive question payload from ACP tool_call / tool_call_update rawInput.
 * Supports ask_question / AskUserQuestion / request_user_input or any tool call with a questions array.
 */
export function extractChoicesFromToolCall(
  rawInput: unknown,
  title?: string,
  toolCallId?: string
): ChoicePayload | null {
  if (rawInput === undefined || rawInput === null) return null;
  let obj: unknown = rawInput;
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim();
    if (!trimmed.startsWith('{')) return null;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  const titleHint = (title || '').trim();
  const isKnownAskTool = /ask_question|AskUserQuestion|request_user_input/i.test(titleHint);
  const payload = normalizeChoicePayload(obj, isKnownAskTool ? '等待确认' : '方案选择');
  if (!payload) return null;
  if (toolCallId && !payload.id) payload.id = `tc_${toolCallId}`;
  return payload;
}

function splitOptionLabelDesc(rawText: string): ChoiceOption {
  const cleaned = rawText.trim();
  // Match **Label**: description or **Label** — description
  const boldMatch = /^\*\*(.+?)\*\*\s*(?:[:：\-—–]\s*(.+))?$/.exec(cleaned);
  if (boldMatch) {
    return {
      label: boldMatch[1].trim(),
      description: boldMatch[2]?.trim() || undefined,
    };
  }
  // Match Label：description or Label: description (only if colon isn't at end)
  const colonIdx = cleaned.search(/[:：]\s+\S|：\S/);
  if (colonIdx > 0 && colonIdx <= 42) {
    const sepLen = cleaned[colonIdx] === '：' ? 1 : 1;
    const lbl = cleaned.slice(0, colonIdx).replace(/\*\*/g, '').trim();
    const desc = cleaned.slice(colonIdx + sepLen).replace(/\*\*/g, '').trim();
    if (lbl && desc) return { label: lbl, description: desc };
  }
  return { label: cleaned.replace(/\*\*/g, '').trim() };
}

/**
 * Automatic zero-config fallback: inspect the final section of a plain Markdown assistant reply.
 * If it asks the user to choose/confirm and lists 2-6 clear options, return a ChoicePayload.
 */
export function extractMarkdownProposal(markdown: string): ChoicePayload | null {
  if (!markdown || !markdown.trim()) return null;
  // Ignore fenced code blocks (including acp-choices) during fallback scan
  const withoutCode = markdown.replace(/```[\s\S]*?```/g, '\n\n');
  const lines = withoutCode.split(/\r?\n/);

  // Scan backwards for the last contiguous option block of 2-6 items
  type ParsedItem = { kind: 'num' | 'letter' | 'bullet'; lineIdx: number; text: string };
  let bestEnd = -1;
  let bestItems: ParsedItem[] = [];

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.trim()) {
      if (bestItems.length >= 2) break;
      continue;
    }
    const mNum = NUMBERED_OPT_RE.exec(line);
    const mLet = LETTERED_OPT_RE.exec(line);
    const mBul = BULLET_OPT_RE.exec(line);

    let item: ParsedItem | null = null;
    if (mNum) item = { kind: 'num', lineIdx: i, text: mNum[2] };
    else if (mLet) item = { kind: 'letter', lineIdx: i, text: mLet[2] };
    else if (mBul) item = { kind: 'bullet', lineIdx: i, text: mBul[1] };

    if (item) {
      if (bestItems.length === 0 || bestItems[0].kind === item.kind) {
        bestItems.unshift(item);
        if (bestEnd === -1) bestEnd = i;
      } else {
        break;
      }
    } else if (bestItems.length >= 2) {
      break;
    } else if (bestItems.length > 0) {
      // Allow single non-option line only before starting
      bestItems = [];
      bestEnd = -1;
    }
  }

  if (bestItems.length < 2 || bestItems.length > 6) return null;

  // For bullet lists, require bold labels or plan/option keywords to avoid false positives
  if (bestItems[0].kind === 'bullet') {
    const looksLikeOptions = bestItems.every(
      (it) => /^\*\*.+?\*\*/.test(it.text.trim()) || /方案\s*[A-Z0-9一二三四五六]|选项\s*[A-Z0-9一二三四五六]/i.test(it.text)
    );
    if (!looksLikeOptions) return null;
  }

  // Gather lead-in lines right before the option list + optional trailing question line
  const firstOptLine = bestItems[0].lineIdx;
  const leadLines: string[] = [];
  for (let i = firstOptLine - 1; i >= Math.max(0, firstOptLine - 5); i--) {
    const t = lines[i].trim();
    if (!t) {
      if (leadLines.length > 0) break;
      continue;
    }
    if (/^#{1,6}\s+/.test(t)) {
      leadLines.unshift(t.replace(/^#{1,6}\s+/, '').trim());
      break;
    }
    leadLines.unshift(t);
  }
  const trailingLines = lines
    .slice(bestEnd + 1)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 3);

  const surrounding = [...leadLines, ...trailingLines].join('\n');
  if (!CHOICE_INTENT_RE.test(surrounding)) return null;

  const questionCandidate =
    [...trailingLines].reverse().find((l) => CHOICE_INTENT_RE.test(l)) ||
    [...leadLines].reverse().find((l) => CHOICE_INTENT_RE.test(l)) ||
    leadLines[leadLines.length - 1] ||
    '请选择以下方案：';

  const options: ChoiceOption[] = [];
  let recommended: number | undefined;
  for (const it of bestItems) {
    const opt = splitOptionLabelDesc(it.text);
    if (!opt.label) continue;
    options.push(opt);
    if (recommended === undefined && /推荐|recommended/i.test(`${opt.label} ${opt.description || ''}`)) {
      recommended = options.length;
    }
  }
  if (options.length < 2) return null;

  return {
    id: 'md_fallback',
    title: '方案选择',
    questions: [
      {
        id: 'md_q1',
        question: questionCandidate.replace(/\*\*/g, '').replace(/[:：]$/, '').trim(),
        multi: false,
        recommended,
        options,
      },
    ],
  };
}

export function createDefaultChoiceState(payload: ChoicePayload): ChoiceAnswerState {
  const selected: Record<string, number[]> = {};
  const custom: Record<string, string> = {};
  for (const q of payload.questions) {
    if (
      typeof q.recommended === 'number' &&
      q.recommended >= 1 &&
      q.recommended <= q.options.length
    ) {
      selected[q.id] = [q.recommended - 1];
    } else {
      selected[q.id] = [];
    }
    custom[q.id] = '';
  }
  return { selected, custom, submitted: false };
}

function getQuestionSummary(q: ChoiceQuestion, state: ChoiceAnswerState): string {
  const indices = (state.selected[q.id] || []).filter((i) => i >= 0 && i < q.options.length);
  const labels = indices.map((i) => q.options[i].label);
  const note = (state.custom[q.id] || '').trim();
  if (labels.length > 0 && note) {
    return `${labels.join('、')}（补充：${note}）`;
  }
  if (labels.length > 0) return labels.join('、');
  return note;
}

export function hasAnyChoiceSelection(payload: ChoicePayload, state: ChoiceAnswerState): boolean {
  return payload.questions.some((q) => {
    const sel = (state.selected[q.id] || []).length > 0;
    const note = Boolean((state.custom[q.id] || '').trim());
    return sel || note;
  });
}

export function formatChoiceSelection(payload: ChoicePayload, state: ChoiceAnswerState): string {
  if (payload.questions.length === 1) {
    const q = payload.questions[0];
    const indices = (state.selected[q.id] || []).filter((i) => i >= 0 && i < q.options.length);
    const labels = indices.map((i) => q.options[i].label);
    const note = (state.custom[q.id] || '').trim();
    if (labels.length > 0 && note) {
      return `我选择：${labels.join('、')}\n补充说明：${note}`;
    }
    if (labels.length > 0) {
      return `我选择：${labels.join('、')}`;
    }
    if (note) {
      return `我选择：${note}`;
    }
    return '';
  }

  const lines: string[] = ['我的方案选择：'];
  let idx = 1;
  for (const q of payload.questions) {
    const summary = getQuestionSummary(q, state);
    if (!summary) continue;
    lines.push(`${idx}. ${q.question} → ${summary}`);
    idx++;
  }
  return lines.length > 1 ? lines.join('\n') : '';
}

export function createChoiceCardEl(
  block: StoredChoiceBlock,
  callbacks: ChoiceCardCallbacks = {}
): HTMLElement {
  const { payload } = block;
  if (!block.state) {
    block.state = createDefaultChoiceState(payload);
  }
  const state: ChoiceAnswerState = {
    selected: { ...(block.state.selected || {}) },
    custom: { ...(block.state.custom || {}) },
    submitted: Boolean(block.state.submitted),
    submittedText: block.state.submittedText,
    submittedAt: block.state.submittedAt,
  };
  block.state = state;

  const card = document.createElement('div');
  card.className = `choice-card${state.submitted ? ' is-settled' : ''}`;
  card.dataset.choiceId = block.id;
  card.dataset.choiceSource = block.source;

  // Header
  const header = document.createElement('div');
  header.className = 'choice-header';

  const titleWrap = document.createElement('div');
  titleWrap.className = 'choice-title';
  titleWrap.innerHTML = `${icons.listChecks(14)}`;
  const titleText = document.createElement('span');
  titleText.textContent = payload.title || '方案选择';
  titleWrap.appendChild(titleText);

  const badge = document.createElement('span');
  badge.className = `choice-badge${state.submitted ? ' settled' : ''}`;
  badge.textContent = state.submitted ? '已提交选择' : `共 ${payload.questions.length} 项待确认`;

  header.appendChild(titleWrap);
  header.appendChild(badge);
  card.appendChild(header);

  const optionButtonsByQ = new Map<string, HTMLButtonElement[]>();
  const customInputsByQ = new Map<string, HTMLInputElement>();
  const footer = document.createElement('div');
  footer.className = 'choice-footer';

  const syncUi = () => {
    const settled = Boolean(state.submitted);
    card.classList.toggle('is-settled', settled);
    badge.className = `choice-badge${settled ? ' settled' : ''}`;
    badge.textContent = settled ? '已提交选择' : `共 ${payload.questions.length} 项待确认`;

    for (const q of payload.questions) {
      const picked = new Set(state.selected[q.id] || []);
      const btns = optionButtonsByQ.get(q.id) || [];
      btns.forEach((btn, idx) => {
        const isSel = picked.has(idx);
        btn.classList.toggle('selected', isSel);
        btn.setAttribute('aria-checked', String(isSel));
        btn.disabled = settled;
        const ind = btn.querySelector('.choice-indicator');
        if (ind) {
          ind.innerHTML = isSel ? icons.check(10) : '';
        }
      });
      const inp = customInputsByQ.get(q.id);
      if (inp) {
        inp.disabled = settled;
      }
    }

    footer.innerHTML = '';
    if (settled) {
      const settledBar = document.createElement('div');
      settledBar.className = 'choice-settled-bar';
      const iconSpan = document.createElement('span');
      iconSpan.className = 'choice-settled-icon';
      iconSpan.innerHTML = icons.check(12);
      const textSpan = document.createElement('span');
      textSpan.className = 'choice-settled-text';
      textSpan.textContent = '已提交选择';
      settledBar.appendChild(iconSpan);
      settledBar.appendChild(textSpan);

      const chipsWrap = document.createElement('div');
      chipsWrap.className = 'choice-settled-chips';
      for (const q of payload.questions) {
        const sum = getQuestionSummary(q, state);
        if (!sum) continue;
        const chip = document.createElement('span');
        chip.className = 'choice-settled-chip';
        chip.textContent = sum;
        chipsWrap.appendChild(chip);
      }
      if (chipsWrap.childNodes.length > 0) settledBar.appendChild(chipsWrap);
      footer.appendChild(settledBar);
    } else {
      const hasAny = hasAnyChoiceSelection(payload, state);

      const fillBtn = document.createElement('button');
      fillBtn.type = 'button';
      fillBtn.className = 'btn secondary sm choice-fill-btn';
      fillBtn.textContent = '填入输入框微调';
      fillBtn.disabled = !hasAny;
      fillBtn.onclick = () => {
        const formatted = formatChoiceSelection(payload, state);
        if (!formatted) return;
        callbacks.onFillInput?.(block, formatted, state);
      };

      const submitBtn = document.createElement('button');
      submitBtn.type = 'button';
      submitBtn.className = 'btn sm choice-submit-btn';
      submitBtn.textContent = '确认并发送';
      submitBtn.disabled = !hasAny;
      submitBtn.onclick = () => {
        const formatted = formatChoiceSelection(payload, state);
        if (!formatted) return;
        state.submitted = true;
        state.submittedText = formatted;
        state.submittedAt = Date.now();
        block.state = state;
        syncUi();
        callbacks.onChange?.(block, state);
        callbacks.onSubmit?.(block, formatted, state);
      };

      footer.appendChild(fillBtn);
      footer.appendChild(submitBtn);
    }
  };

  // Questions
  for (const q of payload.questions) {
    const qBlock = document.createElement('div');
    qBlock.className = 'choice-q';
    qBlock.dataset.qId = q.id;

    const qHead = document.createElement('div');
    qHead.className = 'choice-q-head';
    const qTitle = document.createElement('div');
    qTitle.className = 'choice-q-title';
    qTitle.textContent = q.question;
    qHead.appendChild(qTitle);
    if (q.multi) {
      const multiBadge = document.createElement('span');
      multiBadge.className = 'choice-multi-badge';
      multiBadge.textContent = '可多选';
      qHead.appendChild(multiBadge);
    }
    qBlock.appendChild(qHead);

    const optsWrap = document.createElement('div');
    optsWrap.className = 'choice-opts';
    optsWrap.setAttribute('role', q.multi ? 'group' : 'radiogroup');
    const qBtns: HTMLButtonElement[] = [];

    q.options.forEach((opt, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'choice-opt';
      btn.setAttribute('role', q.multi ? 'checkbox' : 'radio');
      btn.dataset.optIndex = String(idx);

      const indicator = document.createElement('span');
      indicator.className = `choice-indicator${q.multi ? ' is-checkbox' : ' is-radio'}`;

      const body = document.createElement('div');
      body.className = 'choice-opt-body';

      const top = document.createElement('div');
      top.className = 'choice-opt-top';
      const lbl = document.createElement('span');
      lbl.className = 'choice-opt-label';
      lbl.textContent = opt.label;
      top.appendChild(lbl);

      if (q.recommended === idx + 1) {
        const rec = document.createElement('span');
        rec.className = 'choice-rec-pill';
        rec.textContent = '推荐';
        top.appendChild(rec);
      }
      body.appendChild(top);

      if (opt.description) {
        const desc = document.createElement('div');
        desc.className = 'choice-opt-desc';
        desc.textContent = opt.description;
        body.appendChild(desc);
      }

      btn.appendChild(indicator);
      btn.appendChild(body);
      btn.onclick = () => {
        if (state.submitted) return;
        const cur = new Set(state.selected[q.id] || []);
        if (q.multi) {
          if (cur.has(idx)) cur.delete(idx);
          else cur.add(idx);
          state.selected[q.id] = Array.from(cur).sort((a, b) => a - b);
        } else {
          state.selected[q.id] = [idx];
        }
        block.state = state;
        syncUi();
        callbacks.onChange?.(block, state);
      };
      qBtns.push(btn);
      optsWrap.appendChild(btn);
    });
    optionButtonsByQ.set(q.id, qBtns);
    qBlock.appendChild(optsWrap);

    const customWrap = document.createElement('div');
    customWrap.className = 'choice-custom-wrap';
    const customLbl = document.createElement('span');
    customLbl.className = 'choice-custom-label';
    customLbl.textContent = '其他 / 补充';
    const customInp = document.createElement('input');
    customInp.type = 'text';
    customInp.className = 'choice-custom-input';
    customInp.placeholder = '输入自定义方案或补充说明（可选）…';
    customInp.value = state.custom[q.id] || '';
    customInp.addEventListener('input', () => {
      if (state.submitted) return;
      state.custom[q.id] = customInp.value;
      block.state = state;
      syncUi();
      callbacks.onChange?.(block, state);
    });
    customWrap.appendChild(customLbl);
    customWrap.appendChild(customInp);
    customInputsByQ.set(q.id, customInp);
    qBlock.appendChild(customWrap);

    card.appendChild(qBlock);
  }

  card.appendChild(footer);
  syncUi();
  return card;
}
