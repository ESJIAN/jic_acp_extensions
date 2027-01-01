import {
  DEFAULT_BRIDGE_HOST,
  DEFAULT_BRIDGE_PORT,
  type BridgeToClientMessage,
  type ClientToBridgeMessage,
  type DockMode,
} from '@jlc-acp/protocol';
import { collectSelectionContext, getActiveDocumentInfo, selectionSignature } from './selection';
import { executeEdaRpc } from './rpc-handler';
import {
  ACP_IFRAME_ID,
  applyDockToExistingPanel,
  computeDockBounds,
  getSavedDockMode,
} from './dock';

declare const eda: any;

const WS_ID = 'jlc-acp-extension-ws';
const POLL_TIMER_ID = 'jlc-acp-selection-poll-timer';
const POLL_INTERVAL_MS = 450;

const wsUrl = `ws://${DEFAULT_BRIDGE_HOST}:${DEFAULT_BRIDGE_PORT}`;
let isConnected = false;
let lastSig = '';
let shortcutRegistered = false;

function showToast(
  message: string,
  type: 'info' | 'success' | 'warn' | 'error' = 'info'
): void {
  try {
    if (eda?.sys_Message?.showToastMessage) {
      eda.sys_Message.showToastMessage(message, type, 3);
    }
  } catch {
    // ignore
  }
}

function sendToBridge(msg: ClientToBridgeMessage): void {
  if (!isConnected) return;
  try {
    eda.sys_WebSocket.send(WS_ID, JSON.stringify(msg));
  } catch {
    isConnected = false;
  }
}

let selectionRead: ReturnType<typeof collectSelectionContext> | undefined;
async function pushSelection(force = false): Promise<void> {
  if (!isConnected) return;
  try {
    const ctx = await (selectionRead ??= collectSelectionContext(eda).finally(() => { selectionRead = undefined; }));
    const sig = selectionSignature(ctx);
    if (!force && sig === lastSig) return;
    lastSig = sig;
    sendToBridge({ type: 'context:update', context: ctx });
  } catch {
    // ignore
  }
}

function startPolling(): void {
  try {
    if (eda?.sys_Timer?.setIntervalTimer) {
      eda.sys_Timer.setIntervalTimer(POLL_TIMER_ID, POLL_INTERVAL_MS, () => {
        void pushSelection(false);
      });
    }
  } catch {
    // ignore
  }
}

function stopPolling(): void {
  try {
    if (eda?.sys_Timer?.clearIntervalTimer) {
      eda.sys_Timer.clearIntervalTimer(POLL_TIMER_ID);
    }
  } catch {
    // ignore
  }
}

function handleBridgeMessage(raw: string): void {
  let msg: BridgeToClientMessage;
  try {
    msg = JSON.parse(raw) as BridgeToClientMessage;
  } catch {
    return;
  }

  if (msg.type === 'context:request_refresh') {
    void pushSelection(true);
    return;
  }

  if (msg.type === 'eda:dock_panel') {
    void applyDockToExistingPanel(eda, msg.dockMode);
    return;
  }

  if (msg.type === 'eda:rpc_request') {
    void executeEdaRpc(eda, msg, () => {
      void pushSelection(true);
    }).then((res) => sendToBridge(res));
  }
}

function connectBridge(silent = true): void {
  if (isConnected) return;

  try {
    eda?.sys_WebSocket?.close?.(WS_ID);
  } catch {
    // ignore
  }

  stopPolling();

  if (!eda?.sys_WebSocket?.register) {
    if (!silent) showToast('当前环境不支持 sys_WebSocket，面板将以直连模式工作。', 'warn');
    return;
  }

  try {
    eda.sys_WebSocket.register(
      WS_ID,
      wsUrl,
      (event: { data?: unknown }) => {
        handleBridgeMessage(String(event?.data ?? event ?? ''));
      },
      () => {
        isConnected = true;
        sendToBridge({ type: 'hello', role: 'extension', hasEda: true, version: '0.3.10' });
        void pushSelection(true);
        startPolling();
        if (!silent) {
          showToast('已连接到本地 ACP Bridge！', 'success');
        }
      }
    );
  } catch (err) {
    isConnected = false;
    if (!silent) {
      const detail = err instanceof Error ? err.message : String(err);
      showToast(
        `后台桥接未启用（${detail}）。面板已自动使用直连/CLI 模式。`,
        'warn'
      );
    }
  }
}

async function ensureShortcutRegistered(): Promise<void> {
  if (shortcutRegistered) return;
  try {
    if (eda?.sys_ShortcutKey?.registerShortcutKey) {
      await eda.sys_ShortcutKey.registerShortcutKey(
        ['ALT', 'A'],
        '打开 ACP Agent 面板',
        () => {
          void openPanel();
        }
      );
      shortcutRegistered = true;
    }
  } catch {
    // ignore shortcut conflict
  }
}

export function activate(): void {
  void ensureShortcutRegistered();
  // Close any stale IFrame from an older version so reopening loads the latest HTML & right-dock geometry
  void eda?.sys_IFrame?.closeIFrame?.(ACP_IFRAME_ID).catch?.(() => false);
  connectBridge(true);
}

export async function openPanel(overrideMode?: DockMode): Promise<boolean> {
  void ensureShortcutRegistered();
  try {
    const mode = overrideMode || getSavedDockMode(eda);
    const bounds = await computeDockBounds(eda, mode);

    const opened = await eda.sys_IFrame.openIFrame(
      '/iframe/index.html',
      bounds.width,
      bounds.height,
      ACP_IFRAME_ID,
      {
        title: 'ACP Agent (嘉立创EDA)',
        maximizeButton: true,
        minimizeButton: true,
        grayscaleMask: false,
        x: bounds.x,
        y: bounds.y,
      }
    );

    if (!opened) {
      await eda.sys_IFrame.showIFrame?.(ACP_IFRAME_ID).catch(() => false);
    }

    // Explicitly enforce docked coordinates via modifyIFrame so existing/reopened windows snap reliably
    await eda.sys_IFrame
      .modifyIFrame?.(ACP_IFRAME_ID, {
        width: bounds.width,
        height: bounds.height,
        x: bounds.x,
        y: bounds.y,
      })
      .catch(() => false);

    connectBridge(true);
    return true;
  } catch (err) {
    showToast(`打开 ACP 面板失败: ${err instanceof Error ? err.message : String(err)}`, 'error');
    return false;
  }
}

export async function dockPanelRight(): Promise<void> {
  const moved = await applyDockToExistingPanel(eda, 'right');
  if (!moved) {
    await openPanel('right');
  }
}

export function reconnectBridge(): void {
  isConnected = false;
  connectBridge(false);
}

export async function pushSelectionNow(): Promise<void> {
  if (!isConnected) {
    connectBridge(true);
  }
  if (isConnected) {
    await pushSelection(true);
    showToast('已推送当前选区到 ACP Agent。', 'success');
  } else {
    await openPanel();
    showToast('已打开 ACP 面板并同步当前选区。', 'info');
  }
}

export async function clearHighlights(): Promise<void> {
  try {
    const doc = await getActiveDocumentInfo(eda);
    await eda?.dmt_EditorControl?.removeIndicatorMarkers?.(doc.tabId);
    showToast('已清除画布高亮标记。', 'info');
  } catch {
    // ignore
  }
}
