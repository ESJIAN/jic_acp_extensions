import type { EdaFullDocumentSummary } from '@jlc-acp/protocol';
import type { StoredChoiceBlock } from './choices';
import type { StoredUserImage } from './images';

export const SESSIONS_STORAGE_KEY = 'jlc_acp_sessions_v1';
export const MAX_SESSIONS = 40;
export const MAX_TOOL_OUTPUT_CHARS = 4000;

export const GROUP_COLORS = [
  '#22c55e',
  '#3b82f6',
  '#f59e0b',
  '#a855f7',
  '#06b6d4',
  '#ec4899',
] as const;

export interface StoredToolCall {
  toolCallId: string;
  title: string;
  status: string;
  kind?: string;
  input?: string;
  output?: string;
}

export interface StoredPlanEntry {
  content: string;
  status?: string;
}

export interface StoredMessage {
  id: string;
  role: 'user' | 'assistant' | 'system' | 'error';
  text: string;
  timestamp: number;
  metaLabel?: string;
  attachedCount?: number;
  badges?: string[];
  webLinks?: import('./web-links').WebLink[];
  images?: StoredUserImage[];
  attachedFullSummary?: EdaFullDocumentSummary | null;
  thought?: string;
  tools?: StoredToolCall[];
  plan?: StoredPlanEntry[];
  choices?: StoredChoiceBlock[];
}

export interface SessionGroup {
  id: string;
  name: string;
  color: string;
  collapsed: boolean;
  docKey: string;
}

export interface ChatSession {
  id: string;
  title: string;
  docKey: string;
  docLabel: string;
  groupId?: string;
  pinned?: boolean;
  createdAt: number;
  updatedAt: number;
  messages: StoredMessage[];
}

export interface SessionsStoreState {
  activeSessionId: string;
  sessions: ChatSession[];
  groups: SessionGroup[];
}

function uid(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export function truncateText(raw: string, maxLen = MAX_TOOL_OUTPUT_CHARS): string {
  if (!raw || raw.length <= maxLen) return raw;
  return `${raw.slice(0, maxLen)}\n… (已截断，原始长度 ${raw.length} 字符)`;
}

function sanitizeMessages(messages: StoredMessage[]): StoredMessage[] {
  return messages.map((m) => ({
    ...m,
    text: m.text.replace(/data:image\/[\w.+-]+;base64,[\w+/=]+/gi, '[图片未保存]'),
    images: m.images
      ?.filter((img) => img && typeof img.dataUrl === 'string' && img.dataUrl.length <= 140000)
      .slice(0, 6),
    thought: m.thought ? truncateText(m.thought, 8000) : undefined,
    tools: m.tools?.map((t) => ({
      ...t,
      input: t.input ? truncateText(t.input, MAX_TOOL_OUTPUT_CHARS) : undefined,
      output: t.output ? truncateText(t.output, MAX_TOOL_OUTPUT_CHARS) : undefined,
    })),
  }));
}

export function createEmptySession(
  docKey = 'default',
  docLabel = '默认图纸',
  title = '新会话',
  groupId?: string
): ChatSession {
  const now = Date.now();
  return {
    id: uid('ses'),
    title,
    docKey,
    docLabel,
    groupId,
    pinned: false,
    createdAt: now,
    updatedAt: now,
    messages: [],
  };
}

export function createGroup(name: string, docKey: string, colorIndex = 0): SessionGroup {
  return {
    id: uid('grp'),
    name: name.trim() || '新建分组',
    color: GROUP_COLORS[Math.abs(colorIndex) % GROUP_COLORS.length],
    collapsed: false,
    docKey,
  };
}

export function loadSessionsState(defaultDocKey = 'default', defaultDocLabel = '默认图纸'): SessionsStoreState {
  try {
    const raw = localStorage.getItem(SESSIONS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<SessionsStoreState>;
      const sessions = Array.isArray(parsed.sessions) ? parsed.sessions.filter((s) => s && s.id) : [];
      const groups = Array.isArray(parsed.groups) ? parsed.groups.filter((g) => g && g.id) : [];
      if (sessions.length > 0) {
        const activeId = sessions.some((s) => s.id === parsed.activeSessionId)
          ? String(parsed.activeSessionId)
          : sessions[0].id;
        return { activeSessionId: activeId, sessions, groups };
      }
    }
  } catch {
    // ignore corrupted storage
  }
  const first = createEmptySession(defaultDocKey, defaultDocLabel, '新会话');
  return {
    activeSessionId: first.id,
    sessions: [first],
    groups: [],
  };
}

export function saveSessionsState(state: SessionsStoreState): void {
  // Keep pinned sessions + most recently updated up to MAX_SESSIONS
  const pinned = state.sessions.filter((s) => s.pinned);
  const rest = state.sessions
    .filter((s) => !s.pinned)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, Math.max(1, MAX_SESSIONS - pinned.length));
  const keptIds = new Set([...pinned, ...rest].map((s) => s.id));
  const prunedSessions = state.sessions
    .filter((s) => keptIds.has(s.id) || s.id === state.activeSessionId)
    .map((s) => ({
      ...s,
      messages: sanitizeMessages(s.messages),
    }));

  const payload: SessionsStoreState = {
    activeSessionId: state.activeSessionId,
    sessions: prunedSessions,
    groups: state.groups,
  };

  try {
    localStorage.setItem(SESSIONS_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Fallback on quota exceeded: keep only latest 10 sessions without tool payloads
    try {
      const compact: SessionsStoreState = {
        activeSessionId: state.activeSessionId,
        sessions: prunedSessions.slice(-10).map((s) => ({
          ...s,
          messages: s.messages.map((m) => ({
            ...m,
            images: undefined,
            tools: m.tools?.map((t) => ({
              toolCallId: t.toolCallId,
              title: t.title,
              status: t.status,
              kind: t.kind,
            })),
          })),
        })),
        groups: state.groups,
      };
      localStorage.setItem(SESSIONS_STORAGE_KEY, JSON.stringify(compact));
    } catch {
      // ignore if still unavailable
    }
  }
}

export function deriveTitleFromPrompt(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  if (!oneLine) return '新会话';
  return oneLine.length > 22 ? `${oneLine.slice(0, 22)}…` : oneLine;
}

export function makeMessageId(): string {
  return uid('msg');
}
