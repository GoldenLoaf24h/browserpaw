import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SessionTabAffinityManager } from '../utils/session-tab-affinity';
import { tabGroupManager } from '../entrypoints/background/tools/browser/tab-group-manager';
import { cdpSessionManager } from '../utils/cdp-session-manager';
import {
  CdpDispatchTimeoutError,
  DialogOpenedError,
  createMousePressGuard,
} from '../utils/race-cdp';
import { dispatchActionPress } from '../entrypoints/background/tools/browser/action-pipeline';
import { dispatchMouseMovement } from '../entrypoints/background/tools/browser/interact-mouse';
import { batchActionsTool } from '../entrypoints/background/tools/browser/batch-actions';
import { interactIndexTool } from '../entrypoints/background/tools/browser/interact-index';
import * as actionWatchdog from '../utils/action-watchdog';
import * as deltaHelper from '../utils/delta-helper';
import * as engine from '../entrypoints/background/tools/browser/in-page-engine';
import * as unifiedLocator from '../entrypoints/background/tools/browser/unified-locator';

describe('Wave 6: handover synchronous ownership registration', () => {
  let onCreatedListeners: Array<(tab: any) => void>;
  let tabsGetDeferred: Promise<any>;

  beforeEach(() => {
    vi.restoreAllMocks();
    onCreatedListeners = [];
    tabsGetDeferred = new Promise(() => {});
    (globalThis as any).chrome = {
      storage: {
        session: {
          get: vi.fn(async () => ({})),
          set: vi.fn(async () => {}),
        },
      },
      tabs: {
        get: vi.fn(() => tabsGetDeferred),
        query: vi.fn(async () => []),
        group: vi.fn(async () => 1),
        onCreated: {
          addListener: vi.fn((fn) => onCreatedListeners.push(fn)),
          removeListener: vi.fn(),
        },
        onActivated: { addListener: vi.fn(), removeListener: vi.fn() },
        onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
        onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('synchronously registers agent ownership for blank popups opened by an agent parent, ignoring browser new-tab pages and user parents', () => {
    const isAgentSpy = vi
      .spyOn(tabGroupManager, 'isAgentTab')
      .mockImplementation((id) => id === 501);
    const registerSpy = vi.spyOn(tabGroupManager, 'registerAgentTab').mockImplementation(() => {});

    const manager = new SessionTabAffinityManager();
    expect(onCreatedListeners).toHaveLength(1);

    // 1. Blank/about:blank popup from an agent parent -> registered immediately, no lineage hijacking
    onCreatedListeners[0]({ id: 502, openerTabId: 501, url: 'about:blank', active: true });
    expect(registerSpy).toHaveBeenCalledWith(502);
    expect(manager.getParentTab(502)).toBeUndefined();

    // 2. Browser new-tab page with agent opener -> NOT registered
    registerSpy.mockClear();
    onCreatedListeners[0]({ id: 503, openerTabId: 501, url: 'chrome://newtab/', active: true });
    expect(registerSpy).not.toHaveBeenCalled();

    // 3. Blank popup from non-agent user parent -> NOT registered
    onCreatedListeners[0]({ id: 504, openerTabId: 999, url: 'about:blank', active: true });
    expect(registerSpy).not.toHaveBeenCalled();
    expect(isAgentSpy).toHaveBeenCalled();
  });

  it('registers agent ownership synchronously inside handleChildTabActivated without waiting for chrome.tabs.get', () => {
    vi.spyOn(tabGroupManager, 'isAgentTab').mockImplementation((id) => id === 601);
    const registerSpy = vi.spyOn(tabGroupManager, 'registerAgentTab').mockImplementation(() => {});

    const manager = new SessionTabAffinityManager();
    manager.setAffinity('session-w6', 601);

    // chrome.tabs.get never resolves (tabsGetDeferred), yet ownership must already be registered synchronously
    manager.handleChildTabActivated(602, 601, 'https://popup.example/', 'Popup');

    expect(registerSpy).toHaveBeenCalledWith(602);
    expect(manager.getAffinity('session-w6')).toBe(602);
  });
});

describe('Wave 6: fast compensating release and dialog-aware mouse movement', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('uses optional compensateDispatch when mouse press times out instead of primary dispatch', async () => {
    const primary = vi.fn(async (params: Record<string, unknown>) => {
      if (params.type === 'mousePressed') {
        throw new CdpDispatchTimeoutError('Input.dispatchMouseEvent');
      }
    });
    const compensate = vi.fn(async () => {});

    const guard = createMousePressGuard(
      primary,
      { type: 'mouseReleased', x: 10, y: 20, button: 'left', buttons: 0, clickCount: 1 },
      compensate,
    );
    await guard
      .press({ type: 'mousePressed', x: 10, y: 20, button: 'left', buttons: 1 })
      .catch(() => {});
    await guard.compensate();

    expect(primary).toHaveBeenCalledTimes(1);
    expect(compensate).toHaveBeenCalledTimes(1);
    expect(compensate.mock.calls[0][0]).toMatchObject({ type: 'mouseReleased', buttons: 0 });

    // Also verify dispatchActionPress threads compensateDispatch
    primary.mockClear();
    compensate.mockClear();
    const err = await dispatchActionPress(
      primary,
      { type: 'mousePressed', x: 12, y: 24, button: 'left', buttons: 1, clickCount: 1 },
      async () => {},
      compensate,
    ).catch((e) => e);

    expect(err).toBeInstanceOf(CdpDispatchTimeoutError);
    expect(primary).toHaveBeenCalledTimes(1);
    expect(compensate).toHaveBeenCalledTimes(1);
  });

  it('fails fast with DialogOpenedError in dispatchMouseMovement when a dialog is already pending', async () => {
    const dialog = {
      dialogId: 'dialog-77-1',
      type: 'prompt',
      message: 'Enter code',
      defaultPrompt: '',
    };
    vi.spyOn(cdpSessionManager, 'getPendingDialog').mockReturnValue(dialog);
    const sendSpy = vi.spyOn(cdpSessionManager, 'sendCommand').mockResolvedValue({});

    const err = await dispatchMouseMovement(77, 100, 120, 0, false).catch((e) => e);

    expect(err).toBeInstanceOf(DialogOpenedError);
    expect((err as DialogOpenedError).dispatchStage).toBe('before');
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it('dispatches 3 distinct nearby mouseMoved points ending at the target in non-humanized mode', async () => {
    vi.spyOn(cdpSessionManager, 'getPendingDialog').mockReturnValue(undefined);
    const sent: Array<Record<string, unknown>> = [];
    vi.spyOn(cdpSessionManager, 'sendCommand').mockImplementation(
      async (_tabId, _method, params) => {
        sent.push(params as Record<string, unknown>);
        return {};
      },
    );

    await dispatchMouseMovement(78, 200, 300, 0, false);

    expect(sent).toHaveLength(3);
    expect(new Set(sent.map((p) => `${p.x},${p.y}`)).size).toBe(3);
    for (const p of sent) {
      expect(p.type).toBe('mouseMoved');
      expect(Math.hypot(Number(p.x) - 200, Number(p.y) - 300)).toBeLessThanOrEqual(48);
    }
    expect(sent.at(-1)).toMatchObject({ type: 'mouseMoved', x: 200, y: 300 });
  });
});

describe('Wave 6: dialog zero-block finalization in batchActionsTool and interactIndexTool', () => {
  const dialog = {
    dialogId: 'dialog-88-1',
    type: 'prompt',
    message: 'Enter value',
    defaultPrompt: 'abc',
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    (globalThis as any).chrome = {
      tabs: {
        get: vi.fn(async (id: number) => ({
          id,
          url: 'https://example.com/dialog',
          windowId: 1,
          active: true,
          status: 'complete',
        })),
        query: vi.fn(async () => [
          { id: 88, url: 'https://example.com/dialog', windowId: 1, active: true },
        ]),
      },
      webNavigation: {
        getFrame: vi.fn(async () => ({ documentId: 'doc-88', url: 'https://example.com/dialog' })),
      },
      scripting: {
        executeScript: vi.fn(async () => []),
      },
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('skips settle, delta, signature, and delivery probe in batchActionsTool when click opens a dialog', async () => {
    vi.spyOn(unifiedLocator, 'resolveTargetLocation').mockResolvedValue({
      success: true,
      index: 1,
      x: 100,
      y: 120,
      frameId: 0,
      tagName: 'button',
      text: 'Prompt',
      resolutionPath: 'ref',
    } as any);
    const settleSpy = vi.spyOn(actionWatchdog, 'waitForPageSettle').mockResolvedValue({} as any);
    const deltaSpy = vi.spyOn(deltaHelper, 'captureDeltaIfRequested').mockResolvedValue(undefined);
    const calledEntrypoints: string[] = [];
    const afterDialogEntrypoints: string[] = [];
    let dialogOpen = false;
    vi.spyOn(engine, 'executeInPage').mockImplementation(async (_target, fnName) => {
      calledEntrypoints.push(fnName);
      if (dialogOpen) afterDialogEntrypoints.push(fnName);
      if (fnName === 'inPageWaitForActionable') {
        return [
          {
            frameId: 0,
            documentId: 'doc-88',
            result: { success: true, x: 100, y: 120 },
          },
        ] as any;
      }
      if (fnName === 'inPageCheckOcclusion') {
        return [
          {
            frameId: 0,
            documentId: 'doc-88',
            result: { x: 100, y: 120, occluded: false, pointToken: 'tok-1' },
          },
        ] as any;
      }
      if (fnName === 'inPageArmDeliveryProbe') {
        return [{ frameId: 0, documentId: 'doc-88', result: { armed: true } }] as any;
      }
      if (fnName === 'inPageRecordLocator') {
        return [{ frameId: 0, documentId: 'doc-88', result: { selector: '#prompt-btn' } }] as any;
      }
      return [{ frameId: 0, documentId: 'doc-88', result: null }] as any;
    });

    vi.spyOn(cdpSessionManager, 'getPendingDialog').mockImplementation(() =>
      dialogOpen ? dialog : undefined,
    );
    vi.spyOn(cdpSessionManager, 'withSession').mockImplementation(async (_id, _owner, fn) =>
      fn({} as any),
    );
    vi.spyOn(cdpSessionManager, 'sendCommand').mockImplementation(
      async (_id, _method, params: any) => {
        if (params?.type === 'mouseReleased') {
          dialogOpen = true;
          throw new DialogOpenedError(dialog, 'after');
        }
        return {};
      },
    );

    const res = await batchActionsTool.execute(
      {
        tabId: 88,
        waitForSettle: true,
        includeDelta: true,
        actions: [{ type: 'click', index: 1 }],
      },
      { recordLocator: true } as any,
    );

    const payload = JSON.parse((res.content[0] as any).text);
    expect(payload.requiresDialogAction).toBe(true);
    expect(payload.dialog).toMatchObject({ type: 'prompt', message: 'Enter value' });
    expect(settleSpy).not.toHaveBeenCalled();
    expect(deltaSpy).not.toHaveBeenCalled();
    expect(calledEntrypoints).not.toContain('inPageReadDeliveryProbe');
    expect(afterDialogEntrypoints).not.toContain('inPageDetectPerceptiveSignature');
    expect(afterDialogEntrypoints).toEqual([]);
  });

  it('skips scroll unlock and delivery probe in interactIndexTool and returns requiresDialogAction when a dialog opens on click', async () => {
    const calledEntrypoints: string[] = [];
    vi.spyOn(engine, 'executeInPage').mockImplementation(async (_target, fnName) => {
      calledEntrypoints.push(fnName);
      if (fnName === 'inPageCheckOcclusion') {
        return [
          {
            frameId: 0,
            documentId: 'doc-88',
            result: { x: 150, y: 180, occluded: false, pointToken: 'tok-2' },
          },
        ] as any;
      }
      if (fnName === 'inPageArmDeliveryProbe') {
        return [{ frameId: 0, documentId: 'doc-88', result: { armed: true } }] as any;
      }
      return [{ frameId: 0, documentId: 'doc-88', result: null }] as any;
    });

    let dialogOpen = false;
    vi.spyOn(cdpSessionManager, 'getPendingDialog').mockImplementation(() =>
      dialogOpen ? dialog : undefined,
    );
    vi.spyOn(cdpSessionManager, 'withSession').mockImplementation(async (_id, _owner, fn) =>
      fn({} as any),
    );
    vi.spyOn(cdpSessionManager, 'sendCommand').mockImplementation(
      async (_id, _method, params: any) => {
        if (params?.type === 'mouseReleased') {
          dialogOpen = true;
          throw new CdpDispatchTimeoutError('Input.dispatchMouseEvent');
        }
        return {};
      },
    );

    const res = await interactIndexTool.execute({
      tabId: 88,
      action: 'click',
      coordinate: { x: 150, y: 180 },
    });

    const payload = JSON.parse((res.content[0] as any).text);
    expect(payload.requiresDialogAction).toBe(true);
    expect(payload.dialog).toMatchObject({ type: 'prompt', message: 'Enter value' });
    // Lock scroll ran once (true) before press, but unlock (false) was skipped while dialog is open
    expect(calledEntrypoints.filter((name) => name === 'inPageLockScroll')).toHaveLength(1);
    expect(calledEntrypoints).not.toContain('inPageReadDeliveryProbe');
    expect(calledEntrypoints).not.toContain('inPageCheckCaptcha');
  });
});
