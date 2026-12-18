/**
 * BrowserPaw Agent Cursor Controller (Background)
 *
 * Coordinates cursor movement animation in the target tab before physical
 * CDP input dispatch. Supports synchronization (waiting for arrival signal
 * within a safe timeout) and graceful fallback when tab is background/throttled.
 */

let globalMoveSequence = 0;
interface PendingArrival {
  tabId: number;
  resolver: (value?: any) => void;
  timer: any;
}
const pendingArrivals = new Map<number, PendingArrival>();

// Listen for arrival notifications from content scripts
if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((message, _sender) => {
    if (message?.type === 'AGENT_CURSOR_ARRIVED' && typeof message.moveSequence === 'number') {
      const item = pendingArrivals.get(message.moveSequence);
      if (item && _sender?.id === chrome.runtime.id && _sender?.tab?.id === item.tabId) {
        clearTimeout(item.timer);
        pendingArrivals.delete(message.moveSequence);
        item.resolver();
      }
    }
  });
}

// Global physical cursor position across all tabs/windows
let lastGlobalCursorPosition: { x: number; y: number; timestamp: number } | null = null;
const lastTabCursorPositions = new Map<number, { x: number; y: number; timestamp: number }>();
const activeTabOperationCounts = new Map<number, number>();

type AgentCursorMode = 'off' | 'auto' | 'always';
let cachedCursorMode: AgentCursorMode | null = null;
let cursorModeLoadPromise: Promise<void> | null = null;
const tabActiveState = new Map<number, boolean>();
const activeTabByWindow = new Map<number, number>();
let tabStateListenersFor: typeof chrome.tabs | null = null;

function normalizeCursorMode(value: unknown): AgentCursorMode {
  return value === 'off' || value === 'auto' || value === 'always' ? value : 'always';
}

async function loadCursorMode(): Promise<void> {
  if (cachedCursorMode !== null || cursorModeLoadPromise) {
    await cursorModeLoadPromise;
    return;
  }
  const storage = typeof chrome !== 'undefined' ? chrome.storage?.local : undefined;
  if (!storage?.get) return;
  cursorModeLoadPromise = (async () => {
    try {
      const data = await storage.get('agentCursorMode');
      cachedCursorMode = normalizeCursorMode(data?.agentCursorMode);
    } catch {
      cachedCursorMode = 'always';
    }
  })();
  await cursorModeLoadPromise;
}

function ensureTabStateListeners(): void {
  if (typeof chrome === 'undefined' || !chrome.tabs || tabStateListenersFor === chrome.tabs) {
    return;
  }
  tabStateListenersFor = chrome.tabs;
  chrome.tabs.onActivated?.addListener?.((activeInfo: { tabId: number; windowId: number }) => {
    const previousActive = activeTabByWindow.get(activeInfo.windowId);
    if (previousActive !== undefined && previousActive !== activeInfo.tabId) {
      tabActiveState.set(previousActive, false);
    }
    activeTabByWindow.set(activeInfo.windowId, activeInfo.tabId);
    tabActiveState.set(activeInfo.tabId, true);
  });
  chrome.tabs.onRemoved?.addListener?.((tabId: number) => {
    tabActiveState.delete(tabId);
    for (const [windowId, activeTab] of activeTabByWindow) {
      if (activeTab === tabId) activeTabByWindow.delete(windowId);
    }
  });
}

if (typeof chrome !== 'undefined' && chrome.storage?.onChanged?.addListener) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === 'local' && changes.agentCursorMode) {
      cachedCursorMode = normalizeCursorMode(changes.agentCursorMode.newValue);
    }
  });
}

export function cleanupPendingArrivals(tabId: number): void {
  for (const [seq, item] of pendingArrivals.entries()) {
    if (item.tabId === tabId) {
      clearTimeout(item.timer);
      pendingArrivals.delete(seq);
      item.resolver();
    }
  }
}

export function cleanupTabCursorState(tabId: number, preservePosition = false): void {
  if (!preservePosition) {
    lastTabCursorPositions.delete(tabId);
    activeTabOperationCounts.delete(tabId);
  }
  cleanupPendingArrivals(tabId);
}

// Clean up pending arrival timers and cached positions if target tab closes or navigates
if (typeof chrome !== 'undefined' && chrome.tabs) {
  chrome.tabs.onRemoved?.addListener?.((closedTabId: number) => {
    cleanupTabCursorState(closedTabId);
  });
  chrome.tabs.onUpdated?.addListener?.((updatedTabId: number, changeInfo) => {
    if (changeInfo.status === 'loading') {
      // Strictly forbid deleting physical cursor positions on reload/navigation!
      // In real human browsing, navigating/refreshing preserves physical cursor position.
      cleanupTabCursorState(updatedTabId, true);
    } else if (
      changeInfo.status === 'complete' &&
      (activeTabOperationCounts.get(updatedTabId) ?? 0) > 0
    ) {
      try {
        void chrome.tabs
          .sendMessage(updatedTabId, { type: 'AGENT_ACTIVITY_START' })
          .catch(() => {});
      } catch {}
    }
  });
}

export function beginTabAgentActivity(tabId: number): void {
  if (typeof tabId !== 'number' || tabId <= 0) return;
  const prev = activeTabOperationCounts.get(tabId) ?? 0;
  activeTabOperationCounts.set(tabId, prev + 1);
  try {
    void chrome.tabs?.sendMessage?.(tabId, { type: 'AGENT_ACTIVITY_START' })?.catch?.(() => {});
  } catch {}
}

export function endTabAgentActivity(tabId: number, tailMs = 650): void {
  if (typeof tabId !== 'number' || tabId <= 0) return;
  const prev = activeTabOperationCounts.get(tabId) ?? 0;
  if (prev <= 1) {
    activeTabOperationCounts.delete(tabId);
  } else {
    activeTabOperationCounts.set(tabId, prev - 1);
  }
  try {
    void chrome.tabs
      ?.sendMessage?.(tabId, { type: 'AGENT_ACTIVITY_END', tailMs })
      ?.catch?.(() => {});
  } catch {}
}

export function pulseTabAgentActivity(tabId: number, durationMs = 2000): void {
  if (typeof tabId !== 'number' || tabId <= 0) return;
  try {
    void chrome.tabs
      ?.sendMessage?.(tabId, { type: 'AGENT_ACTIVITY_PULSE', durationMs })
      ?.catch?.(() => {});
  } catch {}
}

export interface AnimateCursorOptions {
  waitForArrival?: boolean;
  timeoutMs?: number;
  immediate?: boolean;
  actionNote?: string;
}

export interface CursorActionTarget {
  text?: string;
  tagName?: string;
  role?: string;
  inputType?: string;
  attributes?: Record<string, string>;
}

const CURSOR_ACTION_LABELS: Record<string, string> = {
  click: 'Clicking',
  double_click: 'Double-clicking',
  right_click: 'Right-clicking',
  hover: 'Hovering over',
  focus: 'Focusing',
  drag: 'Dragging',
  fill: 'Filling',
};

const CURSOR_GENERIC_KINDS = new Set(['generic', 'none', 'presentation', 'div', 'span']);
const CURSOR_KIND_LABELS: Record<string, string> = {
  a: 'link',
  img: 'image',
  textarea: 'text box',
  select: 'dropdown',
  combobox: 'dropdown',
  textbox: 'text box',
  searchbox: 'search box',
  button: 'button',
  submit: 'button',
  reset: 'button',
  search: 'search box',
  email: 'email field',
  password: 'password field',
  checkbox: 'checkbox',
  radio: 'radio button',
  input: 'input',
};
const CURSOR_TECHNICAL_LABEL = /^(?:\[\d+\]|ref_\d+|e\d+)$/i;

function normalizeCursorLabel(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  const normalized = Array.from(value)
    .map((char) => (char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127 ? ' ' : char))
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(normalized);
  return chars.length > maxLength ? `${chars.slice(0, maxLength - 3).join('')}...` : normalized;
}

function resolveCursorTargetKind(target?: CursorActionTarget): string {
  const role = normalizeCursorLabel(target?.role, 24).toLowerCase();
  const tagName = normalizeCursorLabel(target?.tagName, 18).toLowerCase();
  const kind = [role, tagName].find((value) => value && !CURSOR_GENERIC_KINDS.has(value)) || '';

  // Coordinate-only paths use synthetic tags, which are not user-facing object types.
  if (kind.startsWith('visual_')) return '';
  const inputType = normalizeCursorLabel(target?.inputType, 18).toLowerCase();
  const inputKey =
    tagName === 'input' &&
    inputType &&
    inputType !== 'text' &&
    ['', 'input', 'textbox', 'searchbox'].includes(kind)
      ? inputType
      : kind;
  return CURSOR_KIND_LABELS[inputKey] ?? inputKey;
}

/**
 * Describe an existing action target without another page read or model call.
 * ARIA names win over visible text; technical element indexes are suppressed.
 */
export function formatAgentCursorAction(action: string, target?: CursorActionTarget): string {
  const normalizedAction = normalizeCursorLabel(action, 32).toLowerCase().replace(/\s+/g, '_');
  const fallbackVerb = normalizeCursorLabel(action.replace(/_/g, ' '), 32);
  const verb =
    CURSOR_ACTION_LABELS[normalizedAction] ||
    (fallbackVerb ? fallbackVerb[0].toUpperCase() + fallbackVerb.slice(1) : 'Interacting with');

  const attributes = target?.attributes;
  const label =
    [
      attributes?.['aria-label'],
      target?.text,
      attributes?.title,
      attributes?.placeholder,
      attributes?.alt,
      attributes?.name,
    ]
      .map((value) => normalizeCursorLabel(value, 44))
      .find((value) => value && !CURSOR_TECHNICAL_LABEL.test(value)) || '';

  const kind = resolveCursorTargetKind(target);
  const targetLabel = label && label.toLowerCase() !== kind ? ` "${label}"` : '';
  return `${verb}${kind ? ` ${kind}` : ''}${targetLabel}`;
}

export function getLastKnownCursorPosition(tabId: number): { x: number; y: number } | null {
  const pos = lastTabCursorPositions.get(tabId);
  if (!pos) return null;
  if (Date.now() - pos.timestamp > 120_000) {
    lastTabCursorPositions.delete(tabId);
    return null;
  }
  return { x: pos.x, y: pos.y };
}

export async function setAgentCursorNote(
  tabId: number,
  note: string,
  durationMs = 2500,
): Promise<void> {
  if (typeof tabId !== 'number' || tabId <= 0) return;
  try {
    await chrome.tabs.sendMessage(tabId, {
      type: 'AGENT_CURSOR_SET_NOTE',
      note,
      durationMs,
    });
  } catch {}
}

export async function animateAgentCursor(
  tabId: number,
  x: number,
  y: number,
  options: AnimateCursorOptions = {},
): Promise<void> {
  if (typeof tabId !== 'number' || typeof x !== 'number' || typeof y !== 'number') {
    return;
  }

  await loadCursorMode();
  if (cachedCursorMode === 'off') return;
  ensureTabStateListeners();

  const roundedX = Math.round(x);
  const roundedY = Math.round(y);
  const prevPos = lastTabCursorPositions.get(tabId) || lastGlobalCursorPosition;
  const currentPos = { x: roundedX, y: roundedY, timestamp: Date.now() };
  lastTabCursorPositions.set(tabId, currentPos);
  lastGlobalCursorPosition = currentPos;

  const seq = ++globalMoveSequence;
  const timeoutMs = options.timeoutMs ?? 350;
  const shouldWait = options.waitForArrival !== false;
  const sendImmediate = options.immediate === true;

  let isBackground = tabActiveState.get(tabId) === false;
  if (shouldWait && !sendImmediate && !isBackground) {
    try {
      if (typeof chrome !== 'undefined' && chrome.tabs?.get) {
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        if (tab) {
          isBackground = tab.active === false;
          tabActiveState.set(tabId, Boolean(tab.active));
          if (typeof tab.windowId === 'number') {
            if (tab.active) {
              const previousActive = activeTabByWindow.get(tab.windowId);
              if (previousActive !== undefined && previousActive !== tabId) {
                tabActiveState.set(previousActive, false);
              }
              activeTabByWindow.set(tab.windowId, tabId);
            }
            if (!isBackground && typeof chrome.windows?.get === 'function') {
              const win = await chrome.windows.get(tab.windowId).catch(() => null);
              if (win && (win.focused === false || win.state === 'minimized')) {
                isBackground = true;
              }
            }
          }
        }
      }
    } catch {}
  }

  const movePayload = {
    type: 'AGENT_CURSOR_MOVE',
    x: roundedX,
    y: roundedY,
    fromX: prevPos?.x,
    fromY: prevPos?.y,
    moveSequence: seq,
    immediate: sendImmediate,
    actionNote: options.actionNote,
  };

  if (!shouldWait || sendImmediate || isBackground) {
    try {
      void chrome.tabs.sendMessage(tabId, movePayload).catch(() => {});
    } catch {}
    return;
  }

  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      pendingArrivals.delete(seq);
      resolve();
    }, timeoutMs);

    pendingArrivals.set(seq, {
      tabId,
      resolver: resolve,
      timer,
    });

    try {
      void chrome.tabs.sendMessage(tabId, movePayload).catch(() => {
        clearTimeout(timer);
        pendingArrivals.delete(seq);
        resolve();
      });
    } catch {
      clearTimeout(timer);
      pendingArrivals.delete(seq);
      resolve();
    }
  });
}

export async function hideAgentCursor(tabId: number, force = false): Promise<void> {
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'AGENT_CURSOR_HIDE', force });
  } catch {}
}

export async function animateAgentCursorClick(
  tabId: number,
  x?: number,
  y?: number,
  actionNote?: string,
): Promise<void> {
  if (typeof tabId !== 'number' || tabId <= 0) return;
  await loadCursorMode();
  if (cachedCursorMode === 'off') return;
  if (typeof x === 'number' && typeof y === 'number') {
    const currentPos = { x: Math.round(x), y: Math.round(y), timestamp: Date.now() };
    lastTabCursorPositions.set(tabId, currentPos);
    lastGlobalCursorPosition = currentPos;
  }
  try {
    void chrome.tabs
      .sendMessage(tabId, {
        type: 'AGENT_CURSOR_CLICK',
        x: typeof x === 'number' ? Math.round(x) : undefined,
        y: typeof y === 'number' ? Math.round(y) : undefined,
        actionNote,
      })
      .catch(() => {});
  } catch {}
}
