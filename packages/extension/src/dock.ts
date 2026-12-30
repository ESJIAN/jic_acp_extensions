import type { DockMode } from '@jlc-acp/protocol';

export const ACP_IFRAME_ID = 'jlc-acp-panel';
export const DOCK_CONFIG_KEY = 'defaultDockMode';

export interface DockBounds {
  width: number;
  height: number;
  x: number;
  y: number;
}

export function getSavedDockMode(eda: any): DockMode {
  try {
    const val = eda?.sys_Storage?.getExtensionUserConfig?.(DOCK_CONFIG_KEY);
    if (
      val === 'right' ||
      val === 'right-beside-props' ||
      val === 'left' ||
      val === 'center'
    ) {
      return val;
    }
  } catch {
    // ignore
  }
  return 'right';
}

export function saveDockMode(eda: any, mode: DockMode): void {
  try {
    eda?.sys_Storage?.setExtensionUserConfig?.(DOCK_CONFIG_KEY, mode);
  } catch {
    // ignore
  }
}

export async function computeDockBounds(
  eda: any,
  mode: DockMode = 'right',
  preferredWidth = 440
): Promise<DockBounds> {
  let vpWidth = 1440;
  let vpHeight = 900;
  try {
    const vp = eda?.sys_Window?.getViewportSize?.();
    if (vp && typeof vp.width === 'number' && vp.width > 200) vpWidth = vp.width;
    if (vp && typeof vp.height === 'number' && vp.height > 200) vpHeight = vp.height;
  } catch {
    // fallback defaults
  }

  const width = Math.min(preferredWidth, Math.max(340, vpWidth - 80));
  const topY = 72;
  const sideHeight = Math.max(420, Math.min(980, vpHeight - 136));

  if (mode === 'left') {
    return {
      width,
      height: sideHeight,
      x: 56,
      y: topY,
    };
  }

  if (mode === 'center') {
    const centerH = Math.min(720, sideHeight);
    return {
      width,
      height: centerH,
      x: Math.max(20, Math.round((vpWidth - width) / 2)),
      y: Math.max(48, Math.round((vpHeight - centerH) / 2 - 16)),
    };
  }

  if (mode === 'right-beside-props') {
    let rightLocked = false;
    try {
      rightLocked = Boolean(await eda?.sys_PanelControl?.isRightPanelLocked?.());
    } catch {
      rightLocked = false;
    }
    const rightOffset = rightLocked ? 276 : 12;
    return {
      width,
      height: sideHeight,
      x: Math.max(20, vpWidth - width - rightOffset),
      y: topY,
    };
  }

  // Default: 'right' (flush right edge, leaving center and left canvas clear)
  return {
    width,
    height: sideHeight,
    x: Math.max(20, vpWidth - width - 12),
    y: topY,
  };
}

export async function applyDockToExistingPanel(
  eda: any,
  mode: DockMode = 'right'
): Promise<boolean> {
  saveDockMode(eda, mode);
  const bounds = await computeDockBounds(eda, mode);
  try {
    if (eda?.sys_IFrame?.modifyIFrame) {
      return Boolean(
        await eda.sys_IFrame.modifyIFrame(ACP_IFRAME_ID, {
          width: bounds.width,
          height: bounds.height,
          x: bounds.x,
          y: bounds.y,
        })
      );
    }
  } catch {
    // ignore
  }
  return false;
}
