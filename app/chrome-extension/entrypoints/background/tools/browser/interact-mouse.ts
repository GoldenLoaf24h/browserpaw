import { cdpSessionManager } from '@/utils/cdp-session-manager';
import { computeHumanizedPoints } from '@/utils/mouse-trajectory';
import { DialogOpenedError, raceCdp } from '@/utils/race-cdp';

/**
 * Track last known cursor position per tab for smooth humanized trajectories
 */
const lastMousePosMap = new Map<number, { x: number; y: number }>();

// Register tab removal listener to prevent memory leak
if (typeof chrome !== 'undefined' && chrome?.tabs?.onRemoved?.addListener) {
  try {
    chrome.tabs.onRemoved.addListener((closedTabId: number) => {
      lastMousePosMap.delete(closedTabId);
    });
  } catch {}
}

if (typeof chrome !== 'undefined' && chrome?.tabs?.onUpdated?.addListener) {
  try {
    chrome.tabs.onUpdated.addListener((tabId: number, changeInfo: chrome.tabs.TabChangeInfo) => {
      if (changeInfo.status === 'loading') lastMousePosMap.delete(tabId);
    });
  } catch {}
}

export function recordMousePosition(tabId: number, position: { x: number; y: number }): void {
  lastMousePosMap.set(tabId, position);
}

/**
 * Determine whether a tab is the foreground/active tab.
 * Chromium throttles Input.dispatchMouseEvent(mouseMoved) to ~1Hz on background
 * tabs, so callers can collapse multi-point trajectories into a single dispatch.
 * Defaults to true when tab state cannot be resolved (keeps foreground behavior).
 */
export async function isTabActiveForMotion(tabId: number): Promise<boolean> {
  try {
    const tab = await chrome.tabs?.get?.(tabId);
    if (!tab) return true;
    if (typeof tab.active === 'boolean' && !tab.active) {
      return false;
    }
    if (typeof tab.windowId === 'number' && typeof chrome.windows?.get === 'function') {
      try {
        const win = await chrome.windows.get(tab.windowId);
        if (win && (win.focused === false || win.state === 'minimized')) {
          return false;
        }
      } catch {}
    }
  } catch {}
  return true;
}

export interface DispatchMouseMovementOptions {
  /**
   * Skip dispatching `mouseMoved` when the tab is backgrounded or its window is
   * unfocused/minimized. Safe when the caller immediately sends `mousePressed`
   * at the same coordinates; leave false for `hover`, where `mouseMoved` is the
   * action itself.
   */
  skipWhenBackground?: boolean;
}

/**
 * Dispatch mouse movement to target coordinates.
 * When humanize is true, interpolates 3-5 steps along a cubic ease-out curve with micro-jitter.
 */
export async function dispatchMouseMovement(
  tabId: number,
  targetX: number,
  targetY: number,
  modifierMask: number,
  humanize = false,
  onDispatched?: () => void,
  options?: DispatchMouseMovementOptions,
): Promise<void> {
  const tabActive = await isTabActiveForMotion(tabId);

  if (!tabActive) {
    if (options?.skipWhenBackground) {
      const pending = cdpSessionManager.getPendingDialog(tabId);
      if (pending) {
        throw new DialogOpenedError(pending, 'before');
      }
      lastMousePosMap.set(tabId, { x: targetX, y: targetY });
      return;
    }
    // Background tab: Chromium throttles mouseMoved to ~1Hz, so dispatching a
    // multi-point trajectory adds seconds of latency. A single direct point at
    // the target is enough to keep the pointer state coherent.
    await raceCdp(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: Math.round(targetX),
      y: Math.round(targetY),
      modifiers: modifierMask,
    });
    onDispatched?.();

    lastMousePosMap.set(tabId, { x: targetX, y: targetY });

    return;
  }

  if (!humanize) {
    // Dispatch 3 distinct nearby approach steps within 48px radius with light
    // inter-step pacing, racing against native dialogs and bounded timeout.
    const deltas = [
      { dx: -18, dy: -9 },
      { dx: -8, dy: -4 },
      { dx: 0, dy: 0 },
    ];

    for (let i = 0; i < deltas.length; i++) {
      const d = deltas[i];
      await raceCdp(tabId, 'Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: Math.round(targetX + d.dx),
        y: Math.round(targetY + d.dy),
        modifiers: modifierMask,
      });
      onDispatched?.();

      if (i < deltas.length - 1) {
        await new Promise((r) => setTimeout(r, 10));
      }
    }

    lastMousePosMap.set(tabId, { x: targetX, y: targetY });

    return;
  }

  const startPos = lastMousePosMap.get(tabId) || {
    x: Math.max(0, targetX - (15 + Math.floor(Math.random() * 20))),

    y: Math.max(0, targetY - (10 + Math.floor(Math.random() * 15))),
  };

  const steps = 3 + Math.floor(Math.random() * 3); // 3-5 steps

  const points = computeHumanizedPoints(startPos.x, startPos.y, targetX, targetY, steps);

  for (let i = 0; i < points.length; i++) {
    const pt = points[i];

    await raceCdp(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: pt.x,
      y: pt.y,
      modifiers: modifierMask,
    });
    onDispatched?.();

    await new Promise((r) => setTimeout(r, 12 + Math.floor(Math.random() * 15)));
  }

  // Finish the movement near the target before dispatching the click.

  const localDeltas = [
    { dx: -20, dy: -12 },

    { dx: -10, dy: -6 },

    { dx: -3, dy: -2 },

    { dx: 0, dy: 0 },
  ];

  for (let i = 0; i < localDeltas.length; i++) {
    const d = localDeltas[i];
    await raceCdp(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: Math.round(targetX + d.dx),
      y: Math.round(targetY + d.dy),
      modifiers: modifierMask,
    });
    onDispatched?.();

    if (i < localDeltas.length - 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
  }

  lastMousePosMap.set(tabId, { x: targetX, y: targetY });
}

/**
 * Convert modifiers array to Chrome DevTools Protocol Input.dispatchMouseEvent modifiers bitmask:
 * Alt = 1, Control/Ctrl = 2, Meta/Command = 4, Shift = 8
 */
export function computeModifierMask(modifiers?: string[]): number {
  if (!modifiers || !Array.isArray(modifiers)) return 0;
  let mask = 0;
  for (const mod of modifiers) {
    const m = String(mod).toLowerCase().trim();
    if (m === 'alt') mask |= 1;
    else if (m === 'ctrl' || m === 'control') mask |= 2;
    else if (m === 'meta' || m === 'cmd' || m === 'command') mask |= 4;
    else if (m === 'shift') mask |= 8;
  }
  return mask;
}
