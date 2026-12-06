import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { batchActionsTool } from '../entrypoints/background/tools/browser/batch-actions';
import { tabReceipt } from '../entrypoints/background/tools/browser/common';
import { SessionTabAffinityManager, sessionTabAffinity } from '../utils/session-tab-affinity';
import { tabGroupManager } from '../entrypoints/background/tools/browser/tab-group-manager';
import { cdpSessionManager } from '../utils/cdp-session-manager';
import * as engine from '../entrypoints/background/tools/browser/in-page-engine';
import * as unifiedLocator from '../entrypoints/background/tools/browser/unified-locator';
import * as actionWatchdog from '../utils/action-watchdog';
import * as deltaHelper from '../utils/delta-helper';

describe('Wave 6: URL sanitization in action/receipt/handover responses', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('redacts secrets from batch SPA-drift output (previousUrl/currentUrl/spaDriftNotice/navigation.url)', async () => {
    const initialUrl = 'https://app.example.com/page?token=prev-secret';
    const spaUrl = 'https://app.example.com/page?token=spa-secret';

    const onBeforeNavigateListeners: Array<(e: any) => void> = [];
    (globalThis as any).chrome = {
      tabs: {
        get: vi.fn(async (id: number) => ({
          id,
          url: spaUrl,
          windowId: 1,
          active: true,
          status: 'complete',
        })),
        query: vi.fn(async () => [{ id: 90, url: spaUrl, windowId: 1, active: true }]),
      },
      webNavigation: {
        getFrame: vi.fn(async () => ({
          documentId: 'doc-90',
          url: spaUrl,
          documentLifecycle: 'active',
        })),
        onBeforeNavigate: {
          addListener: vi.fn((fn) => onBeforeNavigateListeners.push(fn)),
          removeListener: vi.fn(),
        },
        onCommitted: { addListener: vi.fn(), removeListener: vi.fn() },
        onErrorOccurred: { addListener: vi.fn(), removeListener: vi.fn() },
        onCreatedNavigationTarget: { addListener: vi.fn(), removeListener: vi.fn() },
      },
      scripting: { executeScript: vi.fn(async () => []) },
    };

    vi.spyOn(batchActionsTool as any, 'resolveAffinityTab').mockResolvedValue({
      id: 90,
      windowId: 1,
      url: initialUrl,
    });
    vi.spyOn(sessionTabAffinity, 'startHandoverTracking').mockReturnValue({
      waitForHandover: vi.fn(async () => null),
      cancel: vi.fn(),
    } as any);
    vi.spyOn(cdpSessionManager, 'getPendingDialog').mockReturnValue(undefined);
    vi.spyOn(cdpSessionManager, 'getPendingDialogs').mockReturnValue([]);
    vi.spyOn(cdpSessionManager, 'withSession').mockImplementation(async (_id, _owner, fn) =>
      fn({} as any),
    );
    vi.spyOn(cdpSessionManager, 'sendCommand').mockImplementation(
      async (_id, _method, params: any) => {
        if (params?.type === 'mouseReleased') {
          // A push/navigation to the SPA URL is observed after the click commits.
          for (const fn of onBeforeNavigateListeners) {
            fn({ tabId: 90, frameId: 0, url: spaUrl });
          }
        }
        return {};
      },
    );
    vi.spyOn(actionWatchdog, 'waitForPageSettle').mockResolvedValue({ settled: true } as any);
    vi.spyOn(deltaHelper, 'ensureSnapshotBaseline').mockResolvedValue(undefined as any);
    vi.spyOn(engine, 'executeInPage').mockImplementation(async (_target, fnName) => {
      if (fnName === 'inPageWaitForActionable') {
        return [
          { frameId: 0, documentId: 'doc-90', result: { success: true, x: 80, y: 90 } },
        ] as any;
      }
      if (fnName === 'inPageCheckOcclusion' || fnName === 'inPageCheckPointReachable') {
        return [
          {
            frameId: 0,
            documentId: 'doc-90',
            result: { x: 80, y: 90, occluded: false, pointToken: 'tok-90' },
          },
        ] as any;
      }
      if (fnName === 'inPageVerifyPointToken') {
        return [{ frameId: 0, documentId: 'doc-90', result: true }] as any;
      }
      if (fnName === 'inPageArmDeliveryProbe') {
        return [{ frameId: 0, documentId: 'doc-90', result: { armed: true } }] as any;
      }
      return [{ frameId: 0, documentId: 'doc-90', result: null }] as any;
    });
    vi.spyOn(unifiedLocator, 'resolveTargetLocation').mockResolvedValue({
      success: true,
      index: 1,
      x: 80,
      y: 90,
      frameId: 0,
      resolutionPath: 'selector',
      tagName: 'A',
    } as any);

    const res = await batchActionsTool.execute(
      { tabId: 90, actions: [{ type: 'click', selector: '#blank-link' }] },
      { taskExecutionGuard: { tabId: 90, documentId: 'doc-90' } } as any,
    );

    const text = (res.content[0] as any).text as string;
    // No secret from either the previous or the SPA URL may survive serialization.
    expect(text).not.toContain('spa-secret');
    expect(text).not.toContain('prev-secret');

    const payload = JSON.parse(text);
    expect(payload.urlChanged).toBe(true);

    expect(payload.previousUrl).toContain('token=REDACTED');
    expect(payload.currentUrl).toContain('token=REDACTED');

    expect(payload.spaDriftNotice).toBeTruthy();
    expect(payload.spaDriftNotice).toContain('REDACTED');

    expect(payload.navigation).toBeTruthy();
    expect(payload.navigation.url).toContain('token=REDACTED');
  });

  it('tabReceipt redacts access_token and preserves undefined when no URL is present', () => {
    const receipt = tabReceipt(
      { id: 1, url: 'https://api.example.com/oauth/callback?access_token=secret123' } as any,
      false,
    );
    expect(receipt.url).toBe('https://api.example.com/oauth/callback?access_token=REDACTED');
    expect(JSON.stringify(receipt)).not.toContain('secret123');

    const detailsReceipt = tabReceipt(undefined, true, {
      url: 'https://api.example.com/cb?access_token=secret123',
    });
    expect(detailsReceipt.url).toContain('access_token=REDACTED');
    expect(JSON.stringify(detailsReceipt)).not.toContain('secret123');

    const empty = tabReceipt(undefined, true);
    expect(empty.url).toBeUndefined();
  });

  it('sessionTabAffinity.waitForHandover redacts token in TabHandoverInfo.url', async () => {
    const createdListeners: Array<(tab: any) => void> = [];
    const updatedListeners: Array<(tabId: number, info: any, tab: any) => void> = [];
    const secretUrl = 'https://popup.example/cb?token=popup-secret';
    const currentChild: any = {
      id: 702,
      openerTabId: 701,
      url: secretUrl,
      title: 'Popup',
      active: true,
    };
    (globalThis as any).chrome = {
      storage: {
        session: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) },
      },
      tabs: {
        get: vi.fn(async (id: number) =>
          id === 702 ? { ...currentChild } : { id, windowId: 1, groupId: -1 },
        ),
        query: vi.fn(async () => []),
        group: vi.fn(async () => 1),
        onCreated: {
          addListener: vi.fn((fn) => createdListeners.push(fn)),
          removeListener: vi.fn(),
        },
        onActivated: { addListener: vi.fn(), removeListener: vi.fn() },
        onUpdated: {
          addListener: vi.fn((fn) => updatedListeners.push(fn)),
          removeListener: vi.fn(),
        },
        onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
      },
      webNavigation: {
        onCreatedNavigationTarget: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    };
    vi.spyOn(tabGroupManager, 'isAgentTab').mockImplementation((id) => id === 701);
    vi.spyOn(tabGroupManager, 'registerAgentTab').mockImplementation(() => {});

    const manager = new SessionTabAffinityManager();
    manager.setAffinity('session-sec', 701);
    const tracker = manager.startHandoverTracking(701, 'session-sec');

    // Child popup is created already navigated to the destination URL.
    for (const fn of [...createdListeners]) fn(currentChild);

    const handover = await tracker.waitForHandover(50);

    expect(handover).toMatchObject({
      handover: true,
      previousTabId: 701,
      newTabId: 702,
    });
    expect(handover?.url).toBe('https://popup.example/cb?token=REDACTED');
    expect(JSON.stringify(handover)).not.toContain('popup-secret');
    tracker.cancel();
  });
});
