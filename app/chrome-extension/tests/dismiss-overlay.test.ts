import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dismissOverlayTool } from '../entrypoints/background/tools/browser/dismiss-overlay';
import { inPageDismissOverlays } from '../entrypoints/background/tools/browser/dom-indexer';
import * as inPageEngine from '../entrypoints/background/tools/browser/in-page-engine';
import { cdpSessionManager } from '../utils/cdp-session-manager';
import * as raceCdpModule from '../utils/race-cdp';

const tab = { id: 801, url: 'https://example.com', windowId: 1 };
const originalHitTest = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');

function createDialogFixture({ withClose = true } = {}) {
  const dialog = document.createElement('div');
  dialog.setAttribute('role', 'dialog');
  dialog.style.position = 'fixed';
  dialog.style.zIndex = '1001';
  dialog.id = 'palette-dialog';
  dialog.getBoundingClientRect = () => new DOMRect(0, 0, 400, 300);
  document.body.append(dialog);

  let left = 100;
  const close = document.createElement('button');
  close.textContent = 'Close';
  close.getBoundingClientRect = () => new DOMRect(left, 80, 40, 20);
  if (withClose) dialog.append(close);
  const hit = vi.fn((): Element | null => (withClose ? close : dialog));
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: hit });
  return {
    dialog,
    close,
    hit,
    moveClose: (x: number) => {
      left = x;
    },
  };
}

describe('chrome_dismiss_overlay verifies the original target', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    document.body.replaceChildren();
    (globalThis as any).chrome = {
      tabs: {
        query: vi.fn(async () => [tab]),
        get: vi.fn(async () => tab),
      },
      storage: {
        session: { get: vi.fn(async () => ({})), set: vi.fn(async () => ({})) },
      },
    };
    vi.spyOn(inPageEngine, 'executeInPage').mockImplementation(async (_target, name, args) => {
      expect(name).toBe('inPageDismissOverlays');
      const options = args[0] as
        Parameters<typeof inPageDismissOverlays>[0] | { targetId: number; dispatch?: boolean };
      const result =
        options && 'targetId' in options
          ? inPageDismissOverlays(options)
          : inPageDismissOverlays(options);
      return [{ frameId: 0, documentId: 'current-document', result }] as any;
    });
    vi.spyOn(cdpSessionManager, 'withSession').mockImplementation(async (_tab, _owner, callback) =>
      callback(),
    );
  });

  afterEach(() => {
    if (originalHitTest) Object.defineProperty(document, 'elementFromPoint', originalHitTest);
    else Reflect.deleteProperty(document, 'elementFromPoint');
  });

  async function dismiss() {
    const response = await dismissOverlayTool.execute({ tabId: tab.id, waitForSettle: false });
    return { response, data: JSON.parse((response.content[0] as any).text) };
  }

  it('revalidates against the same document and uses the live control coordinates', async () => {
    const { dialog, close, moveClose } = createDialogFixture();
    const syntheticClick = vi.fn();
    close.addEventListener('click', syntheticClick);
    vi.mocked(cdpSessionManager.withSession).mockImplementation(async (_tab, _owner, callback) => {
      moveClose(200);
      return callback();
    });
    const raceCdp = vi
      .spyOn(raceCdpModule, 'raceCdp')
      .mockImplementation(async (_tab, _method, params) => {
        if (params?.type === 'mouseReleased') dialog.remove();
        return {} as any;
      });

    const { response, data } = await dismiss();

    expect(response.isError).toBe(false);
    expect(data).toMatchObject({
      dismissedCount: 1,
      overlays: [{ action: 'clicked_close_button', dismissed: true, isTrusted: true }],
    });
    expect(syntheticClick).not.toHaveBeenCalled();
    expect(raceCdp.mock.calls.map((call) => call[2])).toMatchObject([
      { type: 'mousePressed', x: 220, y: 90 },
      { type: 'mouseReleased', x: 220, y: 90 },
    ]);
    expect(inPageEngine.executeInPage).toHaveBeenCalledWith(
      { tabId: tab.id, documentIds: ['current-document'] },
      'inPageDismissOverlays',
      [expect.objectContaining({ targetId: expect.any(Number) })],
    );
  });

  it('never clicks a visually identical replacement at the old point', async () => {
    const { dialog, hit } = createDialogFixture();
    vi.mocked(cdpSessionManager.withSession).mockImplementation(async (_tab, _owner, callback) => {
      const replacement = dialog.cloneNode(true) as HTMLElement;
      dialog.replaceWith(replacement);
      hit.mockReturnValue(replacement.querySelector('button'));
      return callback();
    });
    const raceCdp = vi.spyOn(raceCdpModule, 'raceCdp');

    const { response, data } = await dismiss();

    expect(raceCdp).not.toHaveBeenCalled();
    expect(response.isError).toBe(true);
    expect(data).toMatchObject({
      dismissedCount: 0,
      overlays: [{ action: 'close_control_not_actionable', dismissed: false }],
    });
  });

  it('does not dispatch input when the same control has been repurposed', async () => {
    const { close } = createDialogFixture();
    vi.mocked(cdpSessionManager.withSession).mockImplementation(async (_tab, _owner, callback) => {
      close.textContent = 'Confirm';
      return callback();
    });
    const raceCdp = vi.spyOn(raceCdpModule, 'raceCdp');

    const { response, data } = await dismiss();

    expect(raceCdp).not.toHaveBeenCalled();
    expect(response.isError).toBe(true);
    expect(data).toMatchObject({
      dismissedCount: 0,
      overlays: [{ action: 'close_control_not_actionable', dismissed: false }],
    });
  });

  it('does not report dismissal when another layer covers the original after an acknowledged click', async () => {
    const { hit } = createDialogFixture();
    const replacementHit = document.createElement('aside');
    document.body.append(replacementHit);
    vi.spyOn(raceCdpModule, 'raceCdp').mockImplementation(async (_tab, _method, params) => {
      if (params?.type === 'mouseReleased') hit.mockReturnValue(replacementHit);
      return {} as any;
    });

    const { response, data } = await dismiss();

    expect(response.isError).toBe(true);
    expect(data).toMatchObject({
      dismissedCount: 0,
      overlays: [{ action: 'physical_attempted_still_present', dismissed: false }],
    });
  });

  it('preserves an uncertain CDP error without sending a second click', async () => {
    const { close } = createDialogFixture();
    const syntheticClick = vi.fn();
    close.addEventListener('click', syntheticClick);
    const raceCdp = vi
      .spyOn(raceCdpModule, 'raceCdp')
      .mockImplementation(async (_tab, _method, params) => {
        if (params?.type === 'mousePressed') {
          throw new raceCdpModule.CdpDispatchTimeoutError('Input.dispatchMouseEvent');
        }
        return {} as any;
      });

    const { response, data } = await dismiss();

    expect(response.isError).toBe(true);
    expect(data).toMatchObject({ dismissedCount: 0, outcome: 'unknown', retry: false });
    expect(data.errors).toEqual([expect.stringContaining('CDP_DISPATCH_TIMEOUT')]);
    expect(raceCdp.mock.calls.map((call) => call[2]?.type)).toEqual([
      'mousePressed',
      'mouseReleased',
    ]);
    expect(syntheticClick).not.toHaveBeenCalled();
  });

  it('uses one synthetic close only when the debugger could not attach', async () => {
    const { dialog, close } = createDialogFixture();
    const click = vi.fn(() => {
      dialog.remove();
    });
    close.addEventListener('click', click);
    vi.mocked(cdpSessionManager.withSession).mockRejectedValue(new Error('Debugger unavailable'));

    const { response, data } = await dismiss();

    expect(click).toHaveBeenCalledTimes(1);
    expect(response.isError).toBe(false);
    expect(data.dismissedCount).toBe(1);
  });

  it('plans Escape without acting, then dispatches one Escape and verifies the target', async () => {
    const { dialog } = createDialogFixture({ withClose: false });
    const escapeReceived = vi.fn();
    dialog.addEventListener('keydown', escapeReceived);
    const scan = inPageDismissOverlays({ collectClickTargets: true });
    expect(scan.overlays[0].action).toBe('escape_ready');
    expect(escapeReceived).not.toHaveBeenCalled();

    const { response, data } = await dismiss();

    expect(cdpSessionManager.withSession).not.toHaveBeenCalled();
    expect(escapeReceived).toHaveBeenCalledTimes(1);
    expect(response.isError).toBe(true);
    expect(data).toMatchObject({
      dismissedCount: 0,
      overlays: [{ action: 'dispatched_escape', dismissed: false }],
    });
  });

  it('sends a single trusted Escape pair for a native top-layer dialog and verifies closure', async () => {
    const dialog = document.createElement('dialog');
    dialog.open = true;
    document.body.append(dialog);
    dialog.getBoundingClientRect = () => new DOMRect(10, 10, 400, 200);
    const matches = dialog.matches.bind(dialog);
    vi.spyOn(dialog, 'matches').mockImplementation(
      (selector) => selector === ':modal' || matches(selector),
    );
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: () => dialog,
    });
    const keydown = vi.fn();
    dialog.addEventListener('keydown', keydown);
    const send = vi
      .spyOn(raceCdpModule, 'raceCdp')
      .mockImplementation(async (_tab, method, params) => {
        expect(method).toBe('Input.dispatchKeyEvent');
        if (params?.type === 'rawKeyDown') dialog.remove();
        return {} as any;
      });
    const { data } = await dismiss();
    expect(send.mock.calls.map((call) => call[2])).toMatchObject([
      { type: 'rawKeyDown', key: 'Escape' },
      { type: 'keyUp', key: 'Escape' },
    ]);
    expect(keydown).not.toHaveBeenCalled();
    expect(data).toMatchObject({
      dismissedCount: 1,
      overlays: [{ isTrusted: true, dismissed: true, action: 'dispatched_escape' }],
    });
  });

  it('keeps a no-overlay page a non-error result', async () => {
    const { response, data } = await dismiss();
    expect(response.isError).toBe(false);
    expect(data).toMatchObject({ success: true, dismissedCount: 0, overlays: [] });
    expect(data.message).toContain('No active marketing popups');
  });

  it('re-scans and dismisses stacked overlays uncovered after removing the top layer', async () => {
    const bottomOverlay = document.createElement('div');
    bottomOverlay.id = 'promo-overlay';
    bottomOverlay.setAttribute('role', 'dialog');
    bottomOverlay.setAttribute('aria-modal', 'true');
    bottomOverlay.style.position = 'fixed';
    bottomOverlay.style.zIndex = '9998';
    bottomOverlay.getBoundingClientRect = () => new DOMRect(0, 0, 500, 400);
    const bottomClose = document.createElement('button');
    bottomClose.setAttribute('aria-label', 'Close');
    bottomClose.textContent = 'X';
    bottomClose.getBoundingClientRect = () => new DOMRect(420, 40, 32, 32);
    bottomOverlay.append(bottomClose);

    const topOverlay = document.createElement('div');
    topOverlay.id = 'news-modal';
    topOverlay.className = 'overlay';
    topOverlay.style.position = 'fixed';
    topOverlay.style.zIndex = '9999';
    topOverlay.getBoundingClientRect = () => new DOMRect(0, 0, 500, 400);
    const topClose = document.createElement('button');
    topClose.textContent = 'Close';
    topClose.getBoundingClientRect = () => new DOMRect(420, 40, 32, 32);
    topOverlay.append(topClose);

    document.body.append(bottomOverlay, topOverlay);

    const hit = vi.fn((): Element | null => {
      if (topOverlay.isConnected) return topClose;
      if (bottomOverlay.isConnected) return bottomClose;
      return document.body;
    });
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: hit });

    vi.spyOn(raceCdpModule, 'raceCdp').mockImplementation(async (_tab, _method, params) => {
      if (params?.type === 'mouseReleased') {
        if (topOverlay.isConnected) topOverlay.remove();
        else if (bottomOverlay.isConnected) bottomOverlay.remove();
      }
      return {} as any;
    });

    const { response, data } = await dismiss();

    expect(response.isError).toBe(false);
    expect(data.dismissedCount).toBe(2);
    expect(data.overlays.map((entry: any) => entry.id)).toEqual(['news-modal', 'promo-overlay']);
    expect(topOverlay.isConnected).toBe(false);
    expect(bottomOverlay.isConnected).toBe(false);
  });

  it('respects maxOverlays budget across stacked re-scan rounds', async () => {
    const bottomOverlay = document.createElement('div');
    bottomOverlay.id = 'promo-overlay';
    bottomOverlay.setAttribute('role', 'dialog');
    bottomOverlay.style.position = 'fixed';
    bottomOverlay.getBoundingClientRect = () => new DOMRect(0, 0, 500, 400);
    const bottomClose = document.createElement('button');
    bottomClose.textContent = 'Close';
    bottomClose.getBoundingClientRect = () => new DOMRect(420, 40, 32, 32);
    bottomOverlay.append(bottomClose);

    const topOverlay = document.createElement('div');
    topOverlay.id = 'news-modal';
    topOverlay.setAttribute('role', 'dialog');
    topOverlay.style.position = 'fixed';
    topOverlay.getBoundingClientRect = () => new DOMRect(0, 0, 500, 400);
    const topClose = document.createElement('button');
    topClose.textContent = 'Close';
    topClose.getBoundingClientRect = () => new DOMRect(420, 40, 32, 32);
    topOverlay.append(topClose);

    document.body.append(bottomOverlay, topOverlay);

    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: vi.fn(() => (topOverlay.isConnected ? topClose : bottomClose)),
    });
    vi.spyOn(raceCdpModule, 'raceCdp').mockImplementation(async (_tab, _method, params) => {
      if (params?.type === 'mouseReleased' && topOverlay.isConnected) topOverlay.remove();
      return {} as any;
    });

    const response = await dismissOverlayTool.execute({
      tabId: tab.id,
      maxOverlays: 1,
      waitForSettle: false,
    });
    const data = JSON.parse((response.content[0] as any).text);

    expect(response.isError).toBe(false);
    expect(data.dismissedCount).toBe(1);
    expect(topOverlay.isConnected).toBe(false);
    expect(bottomOverlay.isConnected).toBe(true);
  });
});
