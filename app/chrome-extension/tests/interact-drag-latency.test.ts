import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchIndexedDrag } from '../entrypoints/background/tools/browser/interact-drag';
import * as interactMouse from '../entrypoints/background/tools/browser/interact-mouse';
import * as inPageEngine from '../entrypoints/background/tools/browser/in-page-engine';
import { cdpSessionManager, type CdpEventObserver } from '../utils/cdp-session-manager';
import * as raceCdpModule from '../utils/race-cdp';

describe('dispatchIndexedDrag HTML5 dragIntercepted fast exit', () => {
  let observers: Set<CdpEventObserver>;
  const sentCommands: Array<{ method: string; params: any }> = [];

  beforeEach(() => {
    vi.restoreAllMocks();
    observers = new Set();
    sentCommands.length = 0;

    vi.spyOn(interactMouse, 'isTabActiveForMotion').mockResolvedValue(false);
    vi.spyOn(interactMouse, 'dispatchMouseMovement').mockResolvedValue(undefined);
    vi.spyOn(interactMouse, 'recordMousePosition').mockImplementation(() => {});
    vi.spyOn(cdpSessionManager, 'getPendingDialog').mockReturnValue(undefined as any);
    vi.spyOn(cdpSessionManager, 'withSession').mockImplementation(async (_tab, _owner, fn) => fn());
    vi.spyOn(cdpSessionManager, 'addCdpEventObserver').mockImplementation((observer) => {
      observers.add(observer);
    });
    vi.spyOn(cdpSessionManager, 'removeCdpEventObserver').mockImplementation((observer) => {
      observers.delete(observer);
    });
    vi.spyOn(cdpSessionManager, 'sendCommand').mockImplementation(async (_tab, method, params) => {
      sentCommands.push({ method, params });
      return {} as any;
    });
    vi.spyOn(inPageEngine, 'executeInPage').mockResolvedValue([{ result: { moved: true } }] as any);
  });

  const emitDragIntercepted = (tabId: number, payload: unknown) => {
    for (const observer of observers) {
      observer(tabId, 'Input.dragIntercepted', { data: payload });
    }
  };

  it('exits linear background drag immediately when Input.dragIntercepted fires without waiting 3s timeout', async () => {
    const tabId = 901;
    const dragPayload = {
      items: [{ mimeType: 'text/plain', data: 'card-1' }],
      dragOperationsMask: 1,
    };

    vi.spyOn(raceCdpModule, 'raceCdp').mockImplementation((_tab, method, params: any) => {
      if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseMoved') {
        setTimeout(() => emitDragIntercepted(tabId, dragPayload), 20);
        return new Promise((_resolve, reject) => {
          setTimeout(() => reject(new raceCdpModule.CdpDispatchTimeoutError(method)), 5_000);
        });
      }
      return Promise.resolve({} as any);
    });

    const startedAt = Date.now();
    const outcome = await dispatchIndexedDrag({
      tabId,
      start: { x: 10, y: 10 },
      dragPoints: [
        { x: 10, y: 10 },
        { x: 200, y: 150 },
      ],
      hasPath: false,
      options: {},
      assertCaptureBinding: async () => {},
      modifierMask: 0,
      actNote: 'drag card',
    });
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(500);
    expect(outcome.dragIntercepted).toBe(true);
    expect(outcome.dndDispatched).toBe(true);
    expect(
      sentCommands
        .filter((entry) => entry.method === 'Input.dispatchDragEvent')
        .map((entry) => entry.params.type),
    ).toEqual(['dragEnter', 'dragOver', 'drop']);
    expect(inPageEngine.executeInPage).not.toHaveBeenCalled();
  });

  it('exits hasPath drag immediately when Input.dragIntercepted fires', async () => {
    const tabId = 902;
    const dragPayload = { items: [], dragOperationsMask: 1 };

    vi.spyOn(raceCdpModule, 'raceCdp').mockImplementation((_tab, method, params: any) => {
      if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseMoved') {
        setTimeout(() => emitDragIntercepted(tabId, dragPayload), 15);
        return new Promise(() => {});
      }
      return Promise.resolve({} as any);
    });

    const startedAt = Date.now();
    const outcome = await dispatchIndexedDrag({
      tabId,
      start: { x: 10, y: 10 },
      dragPoints: [
        { x: 10, y: 10 },
        { x: 80, y: 60 },
        { x: 180, y: 140 },
      ],
      hasPath: true,
      options: {},
      assertCaptureBinding: async () => {},
      modifierMask: 0,
      actNote: 'drag path',
    });
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(500);
    expect(outcome.dragIntercepted).toBe(true);
    expect(outcome.dndDispatched).toBe(true);
  });

  it('propagates non-uncertain CDP errors during mouseMoved and releases mouse guard', async () => {
    const dispatchedTypes: string[] = [];
    vi.spyOn(raceCdpModule, 'raceCdp').mockImplementation(async (_tab, method, params: any) => {
      if (method === 'Input.dispatchMouseEvent') dispatchedTypes.push(params?.type);
      if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseMoved') {
        throw new Error('Target crashed');
      }
      return {} as any;
    });

    await expect(
      dispatchIndexedDrag({
        tabId: 903,
        start: { x: 5, y: 5 },
        dragPoints: [
          { x: 5, y: 5 },
          { x: 100, y: 100 },
        ],
        hasPath: false,
        options: {},
        assertCaptureBinding: async () => {},
        modifierMask: 0,
        actNote: 'drag error',
      }),
    ).rejects.toThrow('Target crashed');

    expect(dispatchedTypes).toContain('mousePressed');
    expect(dispatchedTypes).toContain('mouseReleased');
  });

  it('preserves non-HTML5 pointer drag fallback when Input.dragIntercepted never fires', async () => {
    const dispatchedEvents: Array<{ type: string; x: number; y: number; buttons?: number }> = [];
    vi.spyOn(raceCdpModule, 'raceCdp').mockImplementation(async (_tab, method, params: any) => {
      if (method === 'Input.dispatchMouseEvent') dispatchedEvents.push(params);
      return {} as any;
    });

    const startedAt = Date.now();
    const outcome = await dispatchIndexedDrag({
      tabId: 904,
      start: { x: 20, y: 20 },
      dragPoints: [
        { x: 20, y: 20 },
        { x: 140, y: 40 },
      ],
      hasPath: false,
      options: {},
      assertCaptureBinding: async () => {},
      modifierMask: 0,
      actNote: 'pointer drag',
    });
    const elapsedMs = Date.now() - startedAt;

    expect(outcome.dragIntercepted).toBe(false);
    expect(outcome.dndDispatched).toBe(false);
    expect(outcome.dragSteps).toBe(1);
    expect(elapsedMs).toBeLessThan(80);
    expect(interactMouse.dispatchMouseMovement).not.toHaveBeenCalled();
    const moveEvents = dispatchedEvents.filter((event) => event.type === 'mouseMoved');
    expect(moveEvents).toEqual([expect.objectContaining({ x: 140, y: 40, buttons: 1 })]);
    expect(inPageEngine.executeInPage).toHaveBeenCalledWith(
      { tabId: 904 },
      'inPagePointerDragMove',
      [20, 20, 140, 40],
    );
    expect(dispatchedEvents[dispatchedEvents.length - 1]?.type).toBe('mouseReleased');
  });
});
