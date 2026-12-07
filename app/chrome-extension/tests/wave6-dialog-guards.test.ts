import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { keyboardTool } from '../entrypoints/background/tools/browser/keyboard';
import { screenshotTool } from '../entrypoints/background/tools/browser/screenshot';
import { javascriptTool } from '../entrypoints/background/tools/browser/javascript';
import { debugTool } from '../entrypoints/background/tools/browser/debug';
import { dispatchIndexedDrag } from '../entrypoints/background/tools/browser/interact-drag';
import { cdpSessionManager } from '../utils/cdp-session-manager';
import { DialogOpenedError } from '../utils/race-cdp';

const TAB_ID = 10;
const DIALOG = { type: 'alert', message: 'Are you sure?', defaultPrompt: '' };

function chromeStub() {
  return {
    runtime: {
      id: 'wave6-ext-id',
      getURL: (v: string) => `chrome-extension://wave6-ext-id/${v}`,
      sendMessage: vi.fn(async () => undefined),
      onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    tabs: {
      get: vi.fn(async (id: number) => ({
        id,
        active: true,
        windowId: 1,
        url: 'https://example.com/page',
      })),
      query: vi.fn(async () => []),
      sendMessage: vi.fn(async () => ({ success: true })),
      captureVisibleTab: vi.fn(async () => 'data:image/png;base64,'),
      onCreated: { addListener: vi.fn(), removeListener: vi.fn() },
      onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
      onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    scripting: { executeScript: vi.fn(async () => []) },
    storage: {
      local: {
        get: vi.fn(async () => ({})),
        set: vi.fn(async () => undefined),
        remove: vi.fn(async () => undefined),
      },
      session: {
        get: vi.fn(async () => ({})),
        set: vi.fn(async () => undefined),
        remove: vi.fn(async () => undefined),
      },
      onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    webNavigation: {
      onCreatedNavigationTarget: { addListener: vi.fn(), removeListener: vi.fn() },
      onCommitted: { addListener: vi.fn(), removeListener: vi.fn() },
      onDOMContentLoaded: { addListener: vi.fn(), removeListener: vi.fn() },
      onCompleted: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    debugger: {
      onEvent: { addListener: vi.fn(), removeListener: vi.fn() },
      onDetach: { addListener: vi.fn(), removeListener: vi.fn() },
      attach: vi.fn(async () => undefined),
      detach: vi.fn(async () => undefined),
      sendCommand: vi.fn(async () => ({})),
      getTargets: vi.fn(async () => []),
    },
  };
}

describe('wave6 native dialog guards block before dispatch', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.stubGlobal('chrome', chromeStub());
    vi.spyOn(cdpSessionManager, 'getPendingDialog').mockReturnValue(DIALOG as any);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keyboard blocks with requiresDialogAction and zero CDP dispatches', async () => {
    vi.spyOn(keyboardTool as any, 'resolveAffinityTab').mockResolvedValue({
      id: TAB_ID,
      url: 'https://example.com/page',
    });
    const sendCommand = vi.spyOn(cdpSessionManager, 'sendCommand').mockResolvedValue({} as any);
    const withSession = vi
      .spyOn(cdpSessionManager, 'withSession')
      .mockImplementation(async (_tabId: number, _owner: string, fn: any) => fn({}));

    const result = await keyboardTool.execute({ tabId: TAB_ID, keys: 'Enter' });
    const payload = JSON.parse((result.content[0] as any).text);

    expect(payload.status).toBe('blocked');
    expect(payload.requiresDialogAction).toBe(true);
    expect(payload.retry).toBe(false);
    expect(payload.requestDispatched ?? false).toBe(false);
    expect(payload.interaction?.execution?.status).toBe('not_dispatched');
    expect(sendCommand).not.toHaveBeenCalled();
    expect(withSession).not.toHaveBeenCalled();
  });

  it('screenshot blocks with requiresDialogAction and zero CDP/debugger dispatches', async () => {
    vi.spyOn(screenshotTool as any, 'resolveAffinityTab').mockResolvedValue({
      id: TAB_ID,
      url: 'https://example.com/page',
    });
    const sendCommand = vi.spyOn(cdpSessionManager, 'sendCommand').mockResolvedValue({} as any);
    const sendDebuggerCommand = vi
      .spyOn(cdpSessionManager, 'sendDebuggerCommand')
      .mockResolvedValue({} as any);

    const result = await screenshotTool.execute({ tabId: TAB_ID });
    const payload = JSON.parse((result.content[0] as any).text);

    expect(payload.status).toBe('blocked');
    expect(payload.requiresDialogAction).toBe(true);
    expect(payload.retry).toBe(false);
    expect(sendCommand).not.toHaveBeenCalled();
    expect(sendDebuggerCommand).not.toHaveBeenCalled();
  });

  it('javascript blocks with requiresDialogAction and zero CDP dispatches', async () => {
    vi.spyOn(javascriptTool as any, 'resolveTargetTab').mockResolvedValue({
      id: TAB_ID,
      url: 'https://example.com/page',
    });
    const sendCommand = vi.spyOn(cdpSessionManager, 'sendCommand').mockResolvedValue({} as any);

    const result = await javascriptTool.execute({ tabId: TAB_ID, code: '1+1' });
    const payload = JSON.parse((result.content[0] as any).text);

    expect(payload.status).toBe('blocked');
    expect(payload.requiresDialogAction).toBe(true);
    expect(payload.retry).toBe(false);
    expect(sendCommand).not.toHaveBeenCalled();
  });

  it('debug blocks with requiresDialogAction and zero CDP dispatches', async () => {
    vi.spyOn(debugTool as any, 'resolveAffinityTab').mockResolvedValue({
      id: TAB_ID,
      url: 'https://example.com/page',
    });
    const sendCommand = vi.spyOn(cdpSessionManager, 'sendCommand').mockResolvedValue({} as any);

    const result = await debugTool.execute({ tabId: TAB_ID, action: 'pdf' });
    const payload = JSON.parse((result.content[0] as any).text);

    expect(payload.status).toBe('blocked');
    expect(payload.requiresDialogAction).toBe(true);
    expect(payload.retry).toBe(false);
    expect(sendCommand).not.toHaveBeenCalled();
  });

  it('dispatchIndexedDrag rejects immediately before Input.setInterceptDrags', async () => {
    const sendCommand = vi.spyOn(cdpSessionManager, 'sendCommand').mockResolvedValue({} as any);
    const withSession = vi
      .spyOn(cdpSessionManager, 'withSession')
      .mockImplementation(async (_tabId: number, _owner: string, fn: any) => fn({}));

    await expect(
      dispatchIndexedDrag({
        tabId: TAB_ID,
        start: { x: 10, y: 20 },
        dragPoints: [{ x: 40, y: 60 }],
        hasPath: true,
        options: { dnd: true },
        assertCaptureBinding: async () => {},
        modifierMask: 0,
        actNote: 'drag',
      }),
    ).rejects.toMatchObject({ name: 'DialogOpenedError', dispatchStage: 'before' });

    expect(sendCommand).not.toHaveBeenCalled();
    expect(withSession).not.toHaveBeenCalled();
  });
});

type HelperListener = (request: any, sender: any, sendResponse: (r: any) => void) => boolean;

function loadScreenshotHelper(): HelperListener {
  let listener: HelperListener | null = null;
  const chromeMock = {
    runtime: {
      id: 'ext-1',
      onMessage: {
        addListener: vi.fn((fn: HelperListener) => {
          listener = fn;
        }),
        removeListener: vi.fn(),
      },
    },
  };
  const source = fs.readFileSync(
    path.resolve(__dirname, '../inject-scripts/screenshot-helper.js'),
    'utf8',
  );
  new Function('chrome', source)(chromeMock);
  expect(listener).not.toBeNull();
  return listener as unknown as HelperListener;
}

function runWarmup(listener: HelperListener): Promise<any> {
  return new Promise((resolve) => {
    listener({ action: 'warmupPage' }, { id: 'ext-1' }, resolve);
  });
}

function makeFixedBottomElement(opts: { id?: string; overlayDataAttr?: boolean }): HTMLElement {
  const el = document.createElement('div');
  if (opts.id) el.id = opts.id;
  if (opts.overlayDataAttr) el.setAttribute('data-browserpaw-agent-overlay-root', 'true');
  document.body.appendChild(el);
  Object.defineProperty(el, 'offsetWidth', { value: 800, configurable: true });
  Object.defineProperty(el, 'offsetHeight', { value: 60, configurable: true });
  (el as any).getBoundingClientRect = () => ({
    top: 540,
    bottom: 600,
    left: 0,
    right: 800,
    width: 800,
    height: 60,
    x: 0,
    y: 540,
  });
  return el;
}

describe('wave6 screenshot-helper ignores BrowserPaw overlay elements in fixed categorization', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    document.head.innerHTML = '';
    document.documentElement.style.overflow = '';
    window.scrollTo = vi.fn() as any;
    Object.defineProperty(window, 'innerHeight', {
      value: 600,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(window, 'innerWidth', {
      value: 800,
      configurable: true,
      writable: true,
    });
    // jsdom has no layout, so present a fixed bottom element via a synthetic
    // computed style. Only elements with a real offset box reach getComputedStyle.
    vi.spyOn(window, 'getComputedStyle').mockImplementation(
      (target: Element) =>
        ({
          position: 'fixed',
          display: 'block',
          visibility: (target as HTMLElement)?.style?.visibility || 'visible',
          opacity: '1',
        }) as any,
    );
  });

  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('reports hasBottomOrFloatingFixed for a genuine fixed bottom element (control)', async () => {
    makeFixedBottomElement({});
    const listener = loadScreenshotHelper();
    const resp = await runWarmup(listener);
    expect(resp.hasBottomOrFloatingFixed).toBe(true);
    expect(resp.hasFixedFooters).toBe(true);
  });

  it('still detects a genuine fixed footer after preparePageForCapture(fullPage:true) ran first', async () => {
    const footer = makeFixedBottomElement({ id: 'page-fixed-footer' });
    const listener = loadScreenshotHelper();
    await new Promise<void>((resolve) => {
      listener(
        { action: 'preparePageForCapture', options: { fullPage: true } },
        { id: 'ext-1' },
        () => resolve(),
      );
    });
    // preparePageForCapture eagerly hides footers for slice 0.
    expect(footer.style.visibility).toBe('hidden');

    const resp = await runWarmup(listener);
    expect(resp.hasBottomOrFloatingFixed).toBe(true);
    expect(resp.hasFixedFooters).toBe(true);
    expect(footer.style.visibility).not.toBe('hidden');
  });

  it('ignores the #codex-agent-overlay-root element', async () => {
    makeFixedBottomElement({ id: 'codex-agent-overlay-root' });
    const listener = loadScreenshotHelper();
    const resp = await runWarmup(listener);
    expect(resp.hasBottomOrFloatingFixed).toBe(false);
  });

  it('ignores elements marked data-browserpaw-agent-overlay-root="true"', async () => {
    makeFixedBottomElement({ overlayDataAttr: true });
    const listener = loadScreenshotHelper();
    const resp = await runWarmup(listener);
    expect(resp.hasBottomOrFloatingFixed).toBe(false);
  });
});
