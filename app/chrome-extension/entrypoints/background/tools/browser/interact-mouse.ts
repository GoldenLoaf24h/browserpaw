import { cdpSessionManager } from '@/utils/cdp-session-manager';
import { computeHumanizedPoints } from '@/utils/mouse-trajectory';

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
 * Dispatch mouse movement to target coordinates.
 * When humanize is true, interpolates 3-5 steps along a cubic ease-out curve with micro-jitter.
 */
export async function dispatchMouseMovement(
  tabId: number,
  targetX: number,
  targetY: number,
  modifierMask: number,
  humanize = false,
): Promise<void> {
  if (!humanize) {
    // Dispatch 5 intermediate approach steps tightly within 35px radius (strictly <= 48px check radius)

    // with 25ms frame-pacing to reduce Chromium input coalescing.

    const deltas = [
      { dx: -28, dy: -14 },

      { dx: -18, dy: -9 },

      { dx: -10, dy: -5 },

      { dx: -4, dy: -2 },

      { dx: 0, dy: 0 },
    ];

    for (const d of deltas) {
      await cdpSessionManager.sendCommand(tabId, 'Input.dispatchMouseEvent', {
        type: 'mouseMoved',

        x: Math.round(targetX + d.dx),

        y: Math.round(targetY + d.dy),

        modifiers: modifierMask,
      });

      await new Promise((r) => setTimeout(r, 25));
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

    await cdpSessionManager.sendCommand(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved',

      x: pt.x,

      y: pt.y,

      modifiers: modifierMask,
    });

    await new Promise((r) => setTimeout(r, 12 + Math.floor(Math.random() * 15)));
  }

  // Finish the movement near the target before dispatching the click.

  const localDeltas = [
    { dx: -20, dy: -12 },

    { dx: -10, dy: -6 },

    { dx: -3, dy: -2 },

    { dx: 0, dy: 0 },
  ];

  for (const d of localDeltas) {
    await cdpSessionManager.sendCommand(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved',

      x: Math.round(targetX + d.dx),

      y: Math.round(targetY + d.dy),

      modifiers: modifierMask,
    });

    await new Promise((r) => setTimeout(r, 15));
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
