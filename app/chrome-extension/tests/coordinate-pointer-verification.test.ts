import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { inPageCheckOcclusion } from '../entrypoints/background/tools/browser/fast-snapshot';
import { interactIndexTool } from '../entrypoints/background/tools/browser/interact-index';
import { batchActionsTool } from '../entrypoints/background/tools/browser/batch-actions';
import * as engine from '../entrypoints/background/tools/browser/in-page-engine';
import * as agentCursor from '../entrypoints/background/tools/browser/agent-cursor';
import * as unifiedLocator from '../entrypoints/background/tools/browser/unified-locator';
import * as deltaHelper from '../utils/delta-helper';
import * as frameCoordinates from '../utils/frame-coordinates';
import * as race from '../utils/race-cdp';
import { cdpSessionManager } from '../utils/cdp-session-manager';
import { sessionTabAffinity } from '../utils/session-tab-affinity';

const tab = { id: 77, windowId: 1, url: 'https://example.test/pointer' };

function installChrome(): void {
  vi.stubGlobal('chrome', {
    tabs: {
      get: vi.fn(async () => tab),
      query: vi.fn(async () => [tab]),
      onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
      onCreated: { addListener: vi.fn(), removeListener: vi.fn() },
      onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    webNavigation: {
      onBeforeNavigate: { addListener: vi.fn(), removeListener: vi.fn() },
      onCommitted: { addListener: vi.fn(), removeListener: vi.fn() },
      onErrorOccurred: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    scripting: { executeScript: vi.fn(async () => [{ result: { success: true } }]) },
    debugger: {
      onEvent: { addListener: vi.fn(), removeListener: vi.fn() },
      onDetach: { addListener: vi.fn(), removeListener: vi.fn() },
      sendCommand: vi.fn(async () => ({})),
    },
  });
}

describe('coordinate pointer verification', () => {
  beforeEach(() => {
    installChrome();
    vi.spyOn(interactIndexTool as any, 'resolveAffinityTab').mockResolvedValue(tab);
    vi.spyOn(sessionTabAffinity, 'startHandoverTracking').mockReturnValue({
      cancel: vi.fn(),
      waitForHandover: vi.fn(async () => null),
    } as any);
    vi.spyOn(deltaHelper, 'ensureSnapshotBaseline').mockResolvedValue(undefined);
    vi.spyOn(agentCursor, 'animateAgentCursor').mockResolvedValue(undefined as any);
    vi.spyOn(agentCursor, 'animateAgentCursorClick').mockResolvedValue(undefined as any);
    vi.spyOn(cdpSessionManager, 'withSession').mockImplementation(async (_tabId, _caller, fn) =>
      fn({} as any),
    );
    vi.spyOn(cdpSessionManager, 'sendCommand').mockResolvedValue({});
    vi.spyOn(race, 'raceCdp').mockResolvedValue({});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('reserves a clickable coordinate and rejects it after a late cover', () => {
    const button = document.createElement('button');
    button.id = 'checkout';
    document.body.appendChild(button);
    button.getBoundingClientRect = () =>
      ({
        x: 40,
        y: 20,
        width: 80,
        height: 40,
        top: 20,
        left: 40,
        right: 120,
        bottom: 60,
      }) as DOMRect;

    const originalElementFromPoint = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
    const originalElementsFromPoint = Object.getOwnPropertyDescriptor(
      document,
      'elementsFromPoint',
    );
    const hit = vi.fn(() => button as Element);
    Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: hit });
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: vi.fn(() => [button]),
    });

    try {
      const reserved = inPageCheckOcclusion({
        point: { x: 60, y: 40 },
        kind: 'click',
        detailed: true,
      });
      expect(reserved).toMatchObject({ x: 60, y: 40, tagName: 'button' });
      const pointToken = (reserved as any).pointToken;
      expect(typeof pointToken).toBe('string');

      const verified = inPageCheckOcclusion({
        pointToken,
        point: { x: 60, y: 40 },
        kind: 'click',
        detailed: true,
      });
      expect(verified).toMatchObject({ x: 60, y: 40, pointToken });

      const overlay = document.createElement('div');
      overlay.id = 'late-modal';
      overlay.style.position = 'fixed';
      overlay.style.inset = '0';
      document.body.appendChild(overlay);
      hit.mockReturnValue(overlay);
      Object.defineProperty(document, 'elementsFromPoint', {
        configurable: true,
        value: vi.fn(() => [overlay, button]),
      });

      expect(
        inPageCheckOcclusion({
          pointToken,
          point: { x: 60, y: 40 },
          kind: 'click',
          detailed: true,
        }),
      ).toMatchObject({ reason: 'occluded', occludedBy: 'div#late-modal' });
    } finally {
      if (originalElementFromPoint) {
        Object.defineProperty(document, 'elementFromPoint', originalElementFromPoint);
      } else {
        Reflect.deleteProperty(document, 'elementFromPoint');
      }
      if (originalElementsFromPoint) {
        Object.defineProperty(document, 'elementsFromPoint', originalElementsFromPoint);
      } else {
        Reflect.deleteProperty(document, 'elementsFromPoint');
      }
    }
  });

  it('rejects a covered coordinate before dispatching mousePressed', async () => {
    const dispatched: Array<{ method: string; params: any }> = [];
    const occlusionCalls: any[] = [];
    vi.spyOn(cdpSessionManager, 'sendCommand').mockImplementation(
      async (_tabId, method, params: any) => {
        dispatched.push({ method, params });
        return {};
      },
    );
    vi.spyOn(race, 'raceCdp').mockImplementation(async (_tabId, method, params: any) => {
      dispatched.push({ method, params });
      return {};
    });
    vi.spyOn(engine, 'executeInPage').mockImplementation(
      async (_scope: any, fnName: string, args?: any[]) => {
        if (fnName === 'inPageGetScrollState') {
          return [
            {
              result: {
                scrollX: 0,
                scrollY: 0,
                viewportWidth: 1280,
                viewportHeight: 800,
              },
            },
          ] as any;
        }
        if (fnName === 'inPageCheckOcclusion') {
          occlusionCalls.push(args?.[0]);
          if (args?.[0]?.pointToken === 'point-1') {
            return [
              {
                documentId: 'doc-1',
                result: { reason: 'occluded', occludedBy: 'div#late-modal' },
              },
            ] as any;
          }
          return [
            {
              documentId: 'doc-1',
              result: { x: 100, y: 120, pointToken: 'point-1', tagName: 'button' },
            },
          ] as any;
        }
        return [{ result: true }] as any;
      },
    );

    const result = await interactIndexTool.execute({
      tabId: tab.id,
      coordinate: { x: 100, y: 120 },
      action: 'click',
      autoSnap: false,
      includeDelta: false,
      skipLock: true,
    });

    expect(result.isError).toBe(true);
    const payload = JSON.parse((result.content[0] as any).text);
    expect(payload).toMatchObject({
      status: 'blocked',
      requestDispatched: false,
      occludedBy: 'div#late-modal',
      error: 'target_occluded',
    });
    expect(occlusionCalls).toHaveLength(2);
    expect(occlusionCalls[0]).toMatchObject({ point: { x: 100, y: 120 }, detailed: true });
    expect(occlusionCalls[1]).toMatchObject({
      point: { x: 100, y: 120 },
      pointToken: 'point-1',
      detailed: true,
    });
    expect(
      dispatched.some(
        (event) =>
          event.method === 'Input.dispatchMouseEvent' && event.params?.type === 'mousePressed',
      ),
    ).toBe(false);
  });

  it('rejects a covered coordinate in batch before dispatching mousePressed', async () => {
    const dispatched: Array<{ method: string; params: any }> = [];
    const occlusionCalls: any[] = [];
    vi.spyOn(batchActionsTool as any, 'resolveAffinityTab').mockResolvedValue(tab);
    vi.spyOn(unifiedLocator, 'resolveTargetLocation').mockResolvedValue({
      success: true,
      resolutionPath: 'coordinate',
      x: 100,
      y: 120,
      frameId: 0,
      tagName: 'visual_target',
    } as any);
    vi.spyOn(cdpSessionManager, 'sendCommand').mockImplementation(
      async (_tabId, method, params: any) => {
        dispatched.push({ method, params });
        return {};
      },
    );
    vi.spyOn(race, 'raceCdp').mockImplementation(async (_tabId, method, params: any) => {
      dispatched.push({ method, params });
      return {};
    });
    vi.spyOn(engine, 'executeInPage').mockImplementation(
      async (_scope: any, fnName: string, args?: any[]) => {
        if (fnName === 'inPageCheckOcclusion') {
          occlusionCalls.push(args?.[0]);
          if (args?.[0]?.pointToken === 'batch-point-1') {
            return [
              {
                documentId: 'doc-1',
                result: { reason: 'occluded', occludedBy: 'div#batch-modal' },
              },
            ] as any;
          }
          return [
            {
              documentId: 'doc-1',
              result: { x: 100, y: 120, pointToken: 'batch-point-1' },
            },
          ] as any;
        }
        return [{ result: true }] as any;
      },
    );

    const result = await batchActionsTool.execute({
      tabId: tab.id,
      actions: [{ type: 'click', coordinate: { x: 100, y: 120 } }],
      includeDelta: false,
    });

    expect(result.isError).toBe(true);
    const payload = JSON.parse((result.content[0] as any).text);
    expect(payload).toMatchObject({
      status: 'blocked',
      requestDispatched: false,
      occludedBy: 'div#batch-modal',
    });
    expect(occlusionCalls).toHaveLength(2);
    expect(occlusionCalls[0]).toMatchObject({ point: { x: 100, y: 120 }, detailed: true });
    expect(occlusionCalls[1]).toMatchObject({
      point: { x: 100, y: 120 },
      pointToken: 'batch-point-1',
      detailed: true,
    });
    expect(
      dispatched.some(
        (event) =>
          event.method === 'Input.dispatchMouseEvent' && event.params?.type === 'mousePressed',
      ),
    ).toBe(false);
  });

  it('re-verifies a frame-projected point in the target frame', async () => {
    const dispatched: Array<{ method: string; params: any }> = [];
    const occlusionCalls: Array<{ scope: any; action: any }> = [];
    vi.spyOn(cdpSessionManager, 'sendCommand').mockImplementation(
      async (_tabId, method, params: any) => {
        dispatched.push({ method, params });
        return {};
      },
    );
    vi.spyOn(race, 'raceCdp').mockImplementation(async (_tabId, method, params: any) => {
      dispatched.push({ method, params });
      return {};
    });
    vi.spyOn(frameCoordinates, 'projectFramePoint').mockImplementation(
      async (_tabId, _frameId, point) => ({ x: point.x + 300, y: point.y + 200 }),
    );
    vi.spyOn(engine, 'executeInPage').mockImplementation(
      async (scope: any, fnName: string, args?: any[]) => {
        if (fnName === 'inPageWaitForActionable') {
          return [
            {
              frameId: 4,
              result: { success: true, x: 20, y: 30, tagName: 'button' },
            },
          ] as any;
        }
        if (fnName === 'inPageCheckOcclusion') {
          occlusionCalls.push({ scope, action: args?.[0] });
          return [
            {
              frameId: 4,
              documentId: 'doc-frame',
              result: { x: 20, y: 30 },
            },
          ] as any;
        }
        return [{ result: true }] as any;
      },
    );

    const result = await interactIndexTool.execute({
      tabId: tab.id,
      frameId: 4,
      index: 5,
      action: 'click',
      includeDelta: false,
      skipLock: true,
    });

    expect(result.isError).toBe(false);
    expect(occlusionCalls).toHaveLength(2);
    for (const call of occlusionCalls) {
      expect(call.scope).toEqual({ tabId: tab.id, frameIds: [4] });
      expect(call.action).toMatchObject({ node: 5, detailed: true });
    }
    expect(occlusionCalls[1].action.point).toEqual({ x: 20, y: 30 });
    const press = dispatched.find(
      (event) =>
        event.method === 'Input.dispatchMouseEvent' && event.params?.type === 'mousePressed',
    );
    expect(press?.params).toMatchObject({ x: 320, y: 230 });
  });
});
