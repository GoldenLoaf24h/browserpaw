import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { cdpSessionManager } from '@/utils/cdp-session-manager';
import * as raceCdpModule from '@/utils/race-cdp';
import * as agentCursorModule from '../entrypoints/background/tools/browser/agent-cursor';
import * as inPageEngine from '../entrypoints/background/tools/browser/in-page-engine';
import { smartScrollTool } from '../entrypoints/background/tools/browser/smart-scroll';
import { inPageFindSmartScrollTarget } from '../entrypoints/background/tools/browser/dom-indexer/smart-scroll';
import { dispatchIndexedDrag } from '../entrypoints/background/tools/browser/interact-drag';
import {
  TabGroupCreateTool,
  TabGroupUpdateTool,
  TabGroupUngroupTool,
} from '../entrypoints/background/tools/browser/tab-group';
import { tabGroupManager } from '../entrypoints/background/tools/browser/tab-group-manager';

describe('Background scroll, drag, and transient tab-group lock fixes', () => {
  const origChrome = (globalThis as any).chrome;

  beforeEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
    (globalThis as any).chrome = origChrome;
  });

  describe('SmartScrollTool in-page fallback uses instant mode', () => {
    it('dispatches in-page scroll with smooth=false on background tabs and skips CDP wheel', async () => {
      const tabId = 9701;
      (globalThis as any).chrome = {
        tabs: {
          get: vi.fn().mockResolvedValue({ id: tabId, active: false }),
        },
      };
      vi.spyOn(smartScrollTool as any, 'resolveAffinityTab').mockResolvedValue({
        id: tabId,
        active: false,
      });
      vi.spyOn(cdpSessionManager, 'getPendingDialog').mockReturnValue(null);
      const raceSpy = vi.spyOn(raceCdpModule, 'raceCdp').mockResolvedValue({} as any);
      const cursorSpy = vi.spyOn(agentCursorModule, 'animateAgentCursor').mockResolvedValue();

      let scrollTop = 0;
      const execSpy = vi
        .spyOn(inPageEngine, 'executeInPage')
        .mockImplementation(async (_target: any, fnName: string, args?: any[]) => {
          if (fnName === 'inPageFindSmartScrollTarget') {
            return [
              {
                result: {
                  found: true,
                  isWindow: true,
                  tagName: 'window',
                  x: 400,
                  y: 300,
                  width: 800,
                  height: 600,
                  scrollLeft: 0,
                  scrollTop,
                  scrollWidth: 800,
                  scrollHeight: 2400,
                  clientWidth: 800,
                  clientHeight: 600,
                  canScrollDown: scrollTop < 1800,
                  canScrollUp: scrollTop > 0,
                  canScrollRight: false,
                  canScrollLeft: false,
                },
              },
            ] as any;
          }
          if (fnName === 'inPagePerformSmartScroll') {
            scrollTop += Number(args?.[3] ?? 0);
            return [
              {
                result: {
                  success: true,
                  newScrollTop: scrollTop,
                  newScrollLeft: 0,
                  scrollDeltaX: 0,
                  scrollDeltaY: Number(args?.[3] ?? 0),
                  scrolledPixels: Math.abs(Number(args?.[3] ?? 0)),
                  canScrollDown: true,
                  canScrollUp: true,
                  atEdge: false,
                },
              },
            ] as any;
          }
          return [] as any;
        });

      const result = await smartScrollTool.execute({
        tabId,
        direction: 'down',
        amount: 400,
        waitForSettle: false,
      });

      expect(result.isError).toBe(false);
      expect(raceSpy).not.toHaveBeenCalled();
      expect(cursorSpy).not.toHaveBeenCalled();
      const performCall = execSpy.mock.calls.find(
        ([, fnName]) => fnName === 'inPagePerformSmartScroll',
      );
      expect(performCall).toBeDefined();
      expect(performCall?.[2]?.[4]).toBe(false);
      const payload = JSON.parse((result.content[0] as any).text);
      expect(payload.scrolledPixels).toBe(400);
    });

    it('dispatches in-page fallback with smooth=false when foreground CDP wheel fails definitively', async () => {
      const tabId = 9702;
      (globalThis as any).chrome = {
        tabs: {
          get: vi.fn().mockResolvedValue({ id: tabId, active: true }),
        },
      };
      vi.spyOn(smartScrollTool as any, 'resolveAffinityTab').mockResolvedValue({
        id: tabId,
        active: true,
      });
      vi.spyOn(cdpSessionManager, 'getPendingDialog').mockReturnValue(null);
      vi.spyOn(cdpSessionManager, 'withSession').mockImplementation(
        async (_id: number, _owner: string, fn: any) => fn({}),
      );
      vi.spyOn(agentCursorModule, 'animateAgentCursor').mockResolvedValue();
      vi.spyOn(raceCdpModule, 'raceCdp').mockRejectedValue(
        new Error('Input.dispatchMouseEvent rejected: not attached'),
      );

      let scrollTop = 0;
      const execSpy = vi
        .spyOn(inPageEngine, 'executeInPage')
        .mockImplementation(async (_target: any, fnName: string, args?: any[]) => {
          if (fnName === 'inPageFindSmartScrollTarget') {
            return [
              {
                result: {
                  found: true,
                  isWindow: true,
                  tagName: 'window',
                  x: 400,
                  y: 300,
                  width: 800,
                  height: 600,
                  scrollLeft: 0,
                  scrollTop,
                  scrollWidth: 800,
                  scrollHeight: 2400,
                  clientWidth: 800,
                  clientHeight: 600,
                  canScrollDown: true,
                  canScrollUp: scrollTop > 0,
                  canScrollRight: false,
                  canScrollLeft: false,
                },
              },
            ] as any;
          }
          if (fnName === 'inPagePerformSmartScroll') {
            scrollTop += Number(args?.[3] ?? 0);
            return [{ result: { success: true, newScrollTop: scrollTop } }] as any;
          }
          return [] as any;
        });

      const result = await smartScrollTool.execute({
        tabId,
        direction: 'down',
        amount: 300,
        waitForSettle: false,
      });

      expect(result.isError).toBe(false);
      const performCall = execSpy.mock.calls.find(
        ([, fnName]) => fnName === 'inPagePerformSmartScroll',
      );
      expect(performCall?.[2]?.[4]).toBe(false);
    });
  });

  describe('inPageFindSmartScrollTarget form-control exclusion', () => {
    it('skips scrollable textarea and select in auto-discovery while honoring explicit selectors', () => {
      Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
      Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });
      Object.defineProperty(document.documentElement, 'scrollHeight', {
        configurable: true,
        value: 2600,
      });
      Object.defineProperty(document.documentElement, 'clientHeight', {
        configurable: true,
        value: 800,
      });

      const textarea = document.createElement('textarea');
      textarea.id = 'notes-box';
      textarea.style.overflowY = 'auto';
      textarea.getBoundingClientRect = () =>
        ({
          x: 400,
          y: 300,
          left: 400,
          top: 300,
          right: 880,
          bottom: 500,
          width: 480,
          height: 200,
          toJSON: () => ({}),
        }) as DOMRect;
      Object.defineProperty(textarea, 'scrollHeight', { configurable: true, value: 900 });
      Object.defineProperty(textarea, 'clientHeight', { configurable: true, value: 200 });
      Object.defineProperty(textarea, 'scrollTop', { configurable: true, value: 0 });

      const multiSelect = document.createElement('select');
      multiSelect.id = 'tags-select';
      multiSelect.multiple = true;
      multiSelect.style.overflowY = 'auto';
      multiSelect.getBoundingClientRect = () =>
        ({
          x: 100,
          y: 100,
          left: 100,
          top: 100,
          right: 360,
          bottom: 240,
          width: 260,
          height: 140,
          toJSON: () => ({}),
        }) as DOMRect;
      Object.defineProperty(multiSelect, 'scrollHeight', { configurable: true, value: 600 });
      Object.defineProperty(multiSelect, 'clientHeight', { configurable: true, value: 140 });
      Object.defineProperty(multiSelect, 'scrollTop', { configurable: true, value: 0 });

      document.body.append(textarea, multiSelect);

      const origComputedStyle = window.getComputedStyle;
      window.getComputedStyle = (el: Element) => {
        if (el === textarea || el === multiSelect) {
          return {
            overflowY: 'auto',
            overflowX: 'hidden',
            display: 'block',
            visibility: 'visible',
            opacity: '1',
          } as CSSStyleDeclaration;
        }
        return origComputedStyle(el);
      };

      try {
        const autoTarget = inPageFindSmartScrollTarget({ direction: 'down' });
        expect(autoTarget.found).toBe(true);
        expect(autoTarget.isWindow).toBe(true);

        const explicitTarget = inPageFindSmartScrollTarget({
          selector: '#notes-box',
          direction: 'down',
        });
        expect(explicitTarget.found).toBe(true);
        expect(explicitTarget.isWindow).toBe(false);
        expect(explicitTarget.selector).toBe('#notes-box');
      } finally {
        window.getComputedStyle = origComputedStyle;
      }
    });
  });

  describe('dispatchIndexedDrag background collapse and foreground preservation', () => {
    it('collapses default 48 steps to 2 on background tabs and skips cursor animation', async () => {
      const tabId = 9703;
      (globalThis as any).chrome = {
        tabs: {
          get: vi.fn().mockResolvedValue({ id: tabId, active: false }),
        },
      };
      vi.spyOn(cdpSessionManager, 'getPendingDialog').mockReturnValue(null);
      vi.spyOn(cdpSessionManager, 'withSession').mockImplementation(
        async (_id: number, _owner: string, fn: any) => fn({}),
      );
      vi.spyOn(cdpSessionManager, 'sendCommand').mockResolvedValue({} as any);
      vi.spyOn(cdpSessionManager, 'addCdpEventObserver').mockImplementation(() => {});
      vi.spyOn(cdpSessionManager, 'removeCdpEventObserver').mockImplementation(() => {});
      const cursorSpy = vi.spyOn(agentCursorModule, 'animateAgentCursor').mockResolvedValue();
      const pointerMoveSpy = vi
        .spyOn(inPageEngine, 'executeInPage')
        .mockResolvedValue([{ result: { dispatched: true } }] as any);
      const raceSpy = vi.spyOn(raceCdpModule, 'raceCdp').mockResolvedValue({} as any);

      const outcome = await dispatchIndexedDrag({
        tabId,
        start: { x: 100, y: 100 },
        dragPoints: [{ x: 300, y: 200 }],
        hasPath: false,
        options: { dnd: false },
        assertCaptureBinding: async () => {},
        modifierMask: 0,
        actNote: 'Dragging element',
      });

      expect(outcome.dragSteps).toBe(2);
      expect(outcome.dragIntercepted).toBe(false);
      expect(cursorSpy).not.toHaveBeenCalled();
      expect(pointerMoveSpy).toHaveBeenCalledWith(
        { tabId },
        'inPagePointerDragMove',
        [100, 100, 300, 200],
      );

      const mouseEvents = raceSpy.mock.calls
        .filter(([, method]) => method === 'Input.dispatchMouseEvent')
        .map(([, , params]) => params as any);
      const moveEvents = mouseEvents.filter((event) => event.type === 'mouseMoved');
      expect(moveEvents).toHaveLength(3);
      expect(moveEvents[0]).toMatchObject({ x: 100, y: 100 });
      expect(moveEvents[1]).toMatchObject({ x: 200, y: 150, buttons: 1 });
      expect(moveEvents[2]).toMatchObject({ x: 300, y: 200, buttons: 1 });
      expect(mouseEvents.some((event) => event.type === 'mousePressed')).toBe(true);
      expect(mouseEvents.some((event) => event.type === 'mouseReleased')).toBe(true);
    });

    it('delivers HTML5 dragEnter/dragOver/drop when dragIntercepted fires on background tab', async () => {
      const tabId = 9704;
      (globalThis as any).chrome = {
        tabs: {
          get: vi.fn().mockResolvedValue({ id: tabId, active: false }),
        },
      };
      vi.spyOn(cdpSessionManager, 'getPendingDialog').mockReturnValue(null);
      vi.spyOn(cdpSessionManager, 'withSession').mockImplementation(
        async (_id: number, _owner: string, fn: any) => fn({}),
      );
      const sendCommandSpy = vi
        .spyOn(cdpSessionManager, 'sendCommand')
        .mockResolvedValue({} as any);
      let registeredObserver: ((tid: number, method: string, params: any) => void) | null = null;
      vi.spyOn(cdpSessionManager, 'addCdpEventObserver').mockImplementation((observer) => {
        registeredObserver = observer;
      });
      vi.spyOn(cdpSessionManager, 'removeCdpEventObserver').mockImplementation(() => {
        registeredObserver = null;
      });
      vi.spyOn(raceCdpModule, 'raceCdp').mockImplementation(async (_tid, method, params: any) => {
        if (
          method === 'Input.dispatchMouseEvent' &&
          params?.type === 'mouseMoved' &&
          params?.buttons === 1
        ) {
          registeredObserver?.(tabId, 'Input.dragIntercepted', {
            data: { items: [{ mimeType: 'text/plain', data: 'payload' }], dragOperationsMask: 1 },
          });
        }
        return {} as any;
      });

      const outcome = await dispatchIndexedDrag({
        tabId,
        start: { x: 50, y: 50 },
        dragPoints: [{ x: 250, y: 50 }],
        hasPath: false,
        options: { dnd: true },
        assertCaptureBinding: async () => {},
        modifierMask: 0,
        actNote: 'Dragging HTML5 item',
      });

      expect(outcome.dragIntercepted).toBe(true);
      expect(outcome.dndDispatched).toBe(true);
      const dragDispatches = sendCommandSpy.mock.calls
        .filter(([, method]) => method === 'Input.dispatchDragEvent')
        .map(([, , params]) => (params as any).type);
      expect(dragDispatches).toEqual(['dragEnter', 'dragOver', 'drop']);
    });

    it('preserves foreground drag steps and cursor animation when tab is active', async () => {
      const tabId = 9705;
      (globalThis as any).chrome = {
        tabs: {
          get: vi.fn().mockResolvedValue({ id: tabId, active: true }),
        },
      };
      vi.spyOn(cdpSessionManager, 'getPendingDialog').mockReturnValue(null);
      vi.spyOn(cdpSessionManager, 'withSession').mockImplementation(
        async (_id: number, _owner: string, fn: any) => fn({}),
      );
      vi.spyOn(cdpSessionManager, 'sendCommand').mockResolvedValue({} as any);
      vi.spyOn(cdpSessionManager, 'addCdpEventObserver').mockImplementation(() => {});
      vi.spyOn(cdpSessionManager, 'removeCdpEventObserver').mockImplementation(() => {});
      const cursorSpy = vi.spyOn(agentCursorModule, 'animateAgentCursor').mockResolvedValue();
      vi.spyOn(inPageEngine, 'executeInPage').mockResolvedValue([{ result: null }] as any);
      const raceSpy = vi.spyOn(raceCdpModule, 'raceCdp').mockResolvedValue({} as any);

      const outcome = await dispatchIndexedDrag({
        tabId,
        start: { x: 10, y: 10 },
        dragPoints: [{ x: 110, y: 10 }],
        hasPath: false,
        options: { dnd: false, steps: 6, holdMs: 0 },
        assertCaptureBinding: async () => {},
        modifierMask: 0,
        actNote: 'Foreground drag',
      });

      expect(outcome.dragSteps).toBe(6);
      expect(cursorSpy).toHaveBeenCalledTimes(2);
      const dragMoves = raceSpy.mock.calls.filter(
        ([, method, params]) =>
          method === 'Input.dispatchMouseEvent' &&
          (params as any)?.type === 'mouseMoved' &&
          (params as any)?.buttons === 1,
      );
      expect(dragMoves).toHaveLength(6);
    });
  });

  describe('TabGroup tools retry transient Chrome edit-lock errors', () => {
    it('retries Tabs cannot be edited right now on create, update, and ungroup', async () => {
      const groupMock = vi
        .fn()
        .mockRejectedValueOnce(
          new Error('Tabs cannot be edited right now (user may be dragging a tab).'),
        )
        .mockResolvedValueOnce(77);
      const updateMock = vi
        .fn()
        .mockRejectedValueOnce(
          new Error('Tabs cannot be edited right now (user may be dragging a tab).'),
        )
        .mockResolvedValue({ id: 77, title: 'Work', color: 'cyan' });
      const ungroupMock = vi
        .fn()
        .mockRejectedValueOnce(
          new Error('Tabs cannot be edited right now (user may be dragging a tab).'),
        )
        .mockResolvedValue(undefined);

      (globalThis as any).chrome = {
        tabs: {
          get: vi.fn().mockResolvedValue({ id: 10, windowId: 5 }),
          group: groupMock,
          ungroup: ungroupMock,
        },
        tabGroups: {
          update: updateMock,
          get: vi.fn().mockResolvedValue({ id: 77, title: 'Work', color: 'cyan' }),
        },
      };
      vi.spyOn(tabGroupManager, 'registerManagedGroup').mockResolvedValue();
      vi.spyOn(tabGroupManager, 'cleanupEmptyOrOrphanGroups').mockResolvedValue();

      const createRes = await new TabGroupCreateTool().execute({
        tabIds: [10, 11],
        title: 'Work',
        color: 'cyan',
      });
      expect(createRes.isError).toBe(false);
      expect(groupMock).toHaveBeenCalledTimes(2);
      expect(updateMock).toHaveBeenCalledTimes(2);

      const updateRes = await new TabGroupUpdateTool().execute({
        groupId: 77,
        title: 'Work 2',
      });
      expect(updateRes.isError).toBe(false);

      const ungroupRes = await new TabGroupUngroupTool().execute({ tabIds: [11] });
      expect(ungroupRes.isError).toBe(false);
      expect(ungroupMock).toHaveBeenCalledTimes(2);
    });

    it('does not retry non-transient tab errors', async () => {
      const groupMock = vi
        .fn()
        .mockRejectedValue(new Error('Tabs cannot be edited: tab was closed'));
      (globalThis as any).chrome = {
        tabs: {
          get: vi.fn().mockResolvedValue({ id: 10, windowId: 5 }),
          group: groupMock,
        },
        tabGroups: {
          update: vi.fn(),
          get: vi.fn(),
        },
      };

      const res = await new TabGroupCreateTool().execute({ tabIds: [10] });
      expect(res.isError).toBe(true);
      expect(groupMock).toHaveBeenCalledTimes(1);
    });
  });
});
