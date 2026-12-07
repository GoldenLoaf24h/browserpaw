import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { batchActionsTool } from '../entrypoints/background/tools/browser/batch-actions';
import * as agentCursor from '../entrypoints/background/tools/browser/agent-cursor';
import * as engine from '../entrypoints/background/tools/browser/in-page-engine';
import * as unifiedLocator from '../entrypoints/background/tools/browser/unified-locator';
import * as deltaHelper from '../utils/delta-helper';
import * as race from '../utils/race-cdp';
import { cdpSessionManager } from '../utils/cdp-session-manager';
import { sessionTabAffinity } from '../utils/session-tab-affinity';

const tab = {
  id: 8301,
  windowId: 1,
  active: true,
  url: 'https://example.test/hover-contract',
};

let dispatched: Array<{ method: string; params: any }>;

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
      getFrame: vi.fn(async () => ({
        documentId: 'doc-hover-1',
        url: tab.url,
        documentLifecycle: 'active',
      })),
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

function mockPointerTarget(): void {
  vi.spyOn(batchActionsTool as any, 'resolveAffinityTab').mockResolvedValue(tab);
  vi.spyOn(deltaHelper, 'ensureSnapshotBaseline').mockResolvedValue(undefined as any);
  vi.spyOn(agentCursor, 'animateAgentCursor').mockResolvedValue(undefined as any);
  vi.spyOn(agentCursor, 'animateAgentCursorClick').mockResolvedValue(undefined as any);
  vi.spyOn(cdpSessionManager, 'withSession').mockImplementation(async (_tabId, _owner, fn) =>
    fn({} as any),
  );
  vi.spyOn(cdpSessionManager, 'getPendingDialog').mockReturnValue(undefined);
  vi.spyOn(cdpSessionManager, 'getPendingDialogs').mockReturnValue([]);
  vi.spyOn(unifiedLocator, 'resolveTargetLocation').mockResolvedValue({
    success: true,
    resolutionPath: 'selector',
    index: 7,
    x: 120,
    y: 80,
    tagName: 'button',
    text: 'Hover',
    frameId: 0,
  } as any);
  vi.spyOn(engine, 'executeInPage').mockImplementation(
    async (_scope: any, fnName: string, args?: any[]) => {
      if (fnName === 'inPageWaitForActionable') {
        return [{ result: { success: true, x: 120, y: 80, tagName: 'button' } }] as any;
      }
      if (fnName === 'inPageCheckOcclusion') {
        return [{ documentId: 'doc-hover-1', result: { x: 120, y: 80 } }] as any;
      }
      return [{ result: { success: true } }] as any;
    },
  );
}

describe('batch hover dispatch contract', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    dispatched = [];
    installChrome();
    mockPointerTarget();
    vi.spyOn(race, 'raceCdp').mockImplementation(async (_tabId, method, params: any) => {
      dispatched.push({ method, params });
      return {} as any;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('reports a successful native hover as dispatched at every result level', async () => {
    const result = await batchActionsTool.execute({
      tabId: tab.id,
      actions: [{ type: 'hover', selector: '#hover-target' }],
      includeDelta: false,
    });
    const payload = JSON.parse((result.content[0] as any).text);

    expect(result.isError).toBe(false);
    expect(payload.success).toBe(true);
    expect(payload.requestDispatched).toBe(true);
    expect(payload.interaction.execution).toMatchObject({
      status: 'dispatched',
      dispatchedCount: 1,
    });
    expect(payload.results[0]).toMatchObject({
      actionIndex: 0,
      success: true,
      status: 'success',
      requestDispatched: true,
    });
    expect(payload.results[0].output).toMatchObject({
      action: 'hover',
      hover: true,
      isTrusted: true,
    });
    expect(
      dispatched.filter(
        (event) =>
          event.method === 'Input.dispatchMouseEvent' && event.params?.type === 'mouseMoved',
      ).length,
    ).toBeGreaterThanOrEqual(1);
  });

  it('keeps a hover blocked before native movement as not dispatched', async () => {
    vi.spyOn(engine, 'executeInPage').mockImplementation(
      async (_scope: any, fnName: string, args?: any[]) => {
        if (fnName === 'inPageWaitForActionable') {
          return [{ result: { success: true, x: 120, y: 80, tagName: 'button' } }] as any;
        }
        if (fnName === 'inPageCheckOcclusion') {
          return [
            {
              documentId: 'doc-hover-1',
              result: { reason: 'occluded', occludedBy: 'div#hover-overlay' },
            },
          ] as any;
        }
        return [{ result: { success: true } }] as any;
      },
    );

    const result = await batchActionsTool.execute({
      tabId: tab.id,
      actions: [{ type: 'hover', selector: '#hover-target' }],
      includeDelta: false,
    });
    const payload = JSON.parse((result.content[0] as any).text);

    expect(result.isError).toBe(true);
    expect(payload.status).toBe('blocked');
    expect(payload.requestDispatched).toBe(false);
    expect(payload.interaction.execution).toMatchObject({
      status: 'not_dispatched',
      dispatchedCount: 0,
    });
    expect(payload.results[0]).toMatchObject({
      actionIndex: 0,
      success: false,
      requestDispatched: false,
      occludedBy: 'div#hover-overlay',
    });
    expect(dispatched).toEqual([]);
  });

  it('reports an unacknowledged hover movement as dispatched but unknown', async () => {
    const timeout = new race.CdpDispatchTimeoutError('Input.dispatchMouseEvent');
    vi.spyOn(race, 'raceCdp').mockRejectedValue(timeout);

    const result = await batchActionsTool.execute({
      tabId: tab.id,
      actions: [{ type: 'hover', selector: '#hover-target' }],
      includeDelta: false,
    });
    const payload = JSON.parse((result.content[0] as any).text);

    expect(result.isError).toBe(true);
    expect(payload.status).toBe('unknown');
    expect(payload.retry).toBe(false);
    expect(payload.requestDispatched).toBe(true);
    expect(payload.interaction.execution).toMatchObject({
      status: 'unknown',
      dispatchedCount: 1,
    });
    expect(payload.results[0]).toMatchObject({
      actionIndex: 0,
      success: false,
      status: 'unknown',
      retry: false,
      requestDispatched: true,
    });
    expect(race.raceCdp).toHaveBeenCalledTimes(1);
  });

  it('reports a dialog that opens after hover movement as dispatched but unknown', async () => {
    const dialog = { type: 'alert', message: 'Paused', defaultPrompt: '' };
    vi.spyOn(race, 'raceCdp').mockRejectedValue(new race.DialogOpenedError(dialog, 'after'));

    const result = await batchActionsTool.execute({
      tabId: tab.id,
      actions: [{ type: 'hover', selector: '#hover-target' }],
      includeDelta: false,
    });
    const payload = JSON.parse((result.content[0] as any).text);

    expect(result.isError).toBe(false);
    expect(payload.requiresDialogAction).toBe(true);
    expect(payload.dialog).toMatchObject(dialog);
    expect(payload.status).toBe('unknown');
    expect(payload.retry).toBe(false);
    expect(payload.requestDispatched).toBe(true);
    expect(payload.interaction.execution).toMatchObject({
      status: 'unknown',
      dispatchedCount: 1,
    });
    expect(payload.results[0]).toMatchObject({
      actionIndex: 0,
      success: false,
      status: 'unknown',
      retry: false,
      requestDispatched: true,
    });
  });

  it('promotes a before-stage dialog on a later hover point to unknown once movement was dispatched', async () => {
    const dialog = { type: 'alert', message: 'Opened by first hover point', defaultPrompt: '' };
    let calls = 0;
    vi.spyOn(race, 'raceCdp').mockImplementation(async (_tabId, method, params: any) => {
      calls += 1;
      if (calls > 1) throw new race.DialogOpenedError(dialog, 'before');
      dispatched.push({ method, params });
      return {} as any;
    });

    const result = await batchActionsTool.execute({
      tabId: tab.id,
      actions: [{ type: 'hover', selector: '#hover-target' }],
      includeDelta: false,
    });
    const payload = JSON.parse((result.content[0] as any).text);

    expect(result.isError).toBe(false);
    expect(payload.requiresDialogAction).toBe(true);
    expect(payload.status).toBe('unknown');
    expect(payload.retry).toBe(false);
    expect(payload.requestDispatched).toBe(true);
    expect(payload.interaction.execution).toMatchObject({
      status: 'unknown',
      dispatchedCount: 1,
    });
    expect(payload.results[0]).toMatchObject({
      actionIndex: 0,
      success: false,
      status: 'unknown',
      retry: false,
      requestDispatched: true,
    });
  });

  it('keeps an earlier delivered movement when a later hover step fails', async () => {
    let calls = 0;
    vi.spyOn(race, 'raceCdp').mockImplementation(async (_tabId, method, params: any) => {
      calls += 1;
      if (calls > 1) throw new Error('renderer detached');
      dispatched.push({ method, params });
      return {} as any;
    });

    const result = await batchActionsTool.execute({
      tabId: tab.id,
      actions: [{ type: 'hover', selector: '#hover-target' }],
      includeDelta: false,
    });
    const payload = JSON.parse((result.content[0] as any).text);

    expect(result.isError).toBe(true);
    expect(payload.requestDispatched).toBe(true);
    expect(payload.interaction.execution).toMatchObject({
      status: 'dispatched',
      dispatchedCount: 1,
    });
    expect(payload.results[0]).toMatchObject({
      actionIndex: 0,
      success: false,
      status: 'failed',
      requestDispatched: true,
    });
    expect(dispatched).toHaveLength(1);
    expect(race.raceCdp).toHaveBeenCalledTimes(2);
  });

  it('does not count the shared approach movement as an extra click dispatch', async () => {
    vi.spyOn(sessionTabAffinity, 'startHandoverTracking').mockReturnValue({
      cancel: vi.fn(),
      waitForHandover: vi.fn(async () => null),
    } as any);

    const result = await batchActionsTool.execute({
      tabId: tab.id,
      actions: [{ type: 'click', selector: '#click-target' }],
      includeDelta: false,
    });
    const payload = JSON.parse((result.content[0] as any).text);

    expect(result.isError).toBe(false);
    expect(payload.requestDispatched).toBe(true);
    expect(payload.interaction.execution).toMatchObject({
      status: 'dispatched',
      dispatchedCount: 1,
    });
    expect(payload.results[0]).toMatchObject({
      actionIndex: 0,
      success: true,
      requestDispatched: true,
    });
    expect(
      dispatched.filter(
        (event) =>
          event.method === 'Input.dispatchMouseEvent' && event.params?.type === 'mouseMoved',
      ).length,
    ).toBeGreaterThanOrEqual(1);
    expect(
      dispatched.filter(
        (event) =>
          event.method === 'Input.dispatchMouseEvent' && event.params?.type === 'mousePressed',
      ),
    ).toHaveLength(1);
  });
});
