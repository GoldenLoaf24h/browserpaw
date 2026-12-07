import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { interactIndexTool } from '../entrypoints/background/tools/browser/interact-index';
import * as agentCursor from '../entrypoints/background/tools/browser/agent-cursor';
import * as engine from '../entrypoints/background/tools/browser/in-page-engine';
import * as deltaHelper from '../utils/delta-helper';
import * as race from '../utils/race-cdp';
import { cdpSessionManager } from '../utils/cdp-session-manager';

const tab = {
  id: 8401,
  windowId: 1,
  active: true,
  url: 'https://example.test/interact-hover',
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
    scripting: { executeScript: vi.fn(async () => [{ result: { success: true } }]) },
    debugger: {
      onEvent: { addListener: vi.fn(), removeListener: vi.fn() },
      onDetach: { addListener: vi.fn(), removeListener: vi.fn() },
      sendCommand: vi.fn(async () => ({})),
    },
  });
}

function mockInteractDependencies(): void {
  vi.spyOn(interactIndexTool as any, 'resolveAffinityTab').mockResolvedValue(tab);
  vi.spyOn(deltaHelper, 'ensureSnapshotBaseline').mockResolvedValue(undefined as any);
  vi.spyOn(agentCursor, 'animateAgentCursor').mockResolvedValue(undefined as any);
  vi.spyOn(cdpSessionManager, 'withSession').mockImplementation(async (_tabId, _owner, fn) =>
    fn({} as any),
  );
  vi.spyOn(cdpSessionManager, 'getPendingDialog').mockReturnValue(undefined);
  vi.spyOn(cdpSessionManager, 'getPendingDialogs').mockReturnValue([]);
  vi.spyOn(engine, 'executeInPage').mockImplementation(
    async (_scope: any, fnName: string, args?: any[]) => {
      if (fnName === 'inPageGetScrollState') {
        return [
          {
            result: {
              scrollX: 0,
              scrollY: 0,
              viewportWidth: 1000,
              viewportHeight: 800,
            },
          },
        ] as any;
      }
      if (fnName === 'inPageReadDeliveryProbe') {
        return [{ result: { delivered: true, hits: [] } }] as any;
      }
      if (fnName === 'inPageCheckCaptcha') {
        return [{ result: { detected: false } }] as any;
      }
      return [{ result: { success: true } }] as any;
    },
  );
}

describe('interact hover dispatch contract', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    dispatched = [];
    installChrome();
    mockInteractDependencies();
    vi.spyOn(race, 'raceCdp').mockImplementation(async (_tabId, method, params: any) => {
      dispatched.push({ method, params });
      return {} as any;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('marks a successful coordinate hover as dispatched', async () => {
    const result = await interactIndexTool.execute({
      tabId: tab.id,
      coordinate: { x: 100, y: 120 },
      action: 'hover',
      includeDelta: false,
      skipLock: true,
    });
    const payload = JSON.parse((result.content[0] as any).text);

    expect(result.isError).toBe(false);
    expect(payload.success).toBe(true);
    expect(payload.action).toBe('hover');
    expect(payload.isTrusted).toBe(true);
    expect(payload.requestDispatched).toBe(true);
    expect(payload.interaction.execution).toMatchObject({
      status: 'dispatched',
    });
    expect(
      dispatched.filter(
        (event) =>
          event.method === 'Input.dispatchMouseEvent' && event.params?.type === 'mouseMoved',
      ).length,
    ).toBeGreaterThanOrEqual(1);
  });

  it('reports an unacknowledged hover movement as dispatched but unknown', async () => {
    vi.spyOn(race, 'raceCdp').mockRejectedValue(
      new race.CdpDispatchTimeoutError('Input.dispatchMouseEvent'),
    );

    const result = await interactIndexTool.execute({
      tabId: tab.id,
      coordinate: { x: 100, y: 120 },
      action: 'hover',
      includeDelta: false,
      skipLock: true,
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
    expect(race.raceCdp).toHaveBeenCalledTimes(1);
  });

  it('keeps an earlier delivered movement when a later hover step fails', async () => {
    let calls = 0;
    vi.spyOn(race, 'raceCdp').mockImplementation(async (_tabId, method, params: any) => {
      calls += 1;
      if (calls > 1) throw new Error('renderer detached');
      dispatched.push({ method, params });
      return {} as any;
    });

    const result = await interactIndexTool.execute({
      tabId: tab.id,
      coordinate: { x: 100, y: 120 },
      action: 'hover',
      includeDelta: false,
      skipLock: true,
    });
    const payload = JSON.parse((result.content[0] as any).text);

    expect(result.isError).toBe(true);
    expect(payload.requestDispatched).toBe(true);
    expect(payload.interaction.execution).toMatchObject({
      status: 'unknown',
      dispatchedCount: 1,
    });
    expect(dispatched).toHaveLength(1);
    expect(race.raceCdp).toHaveBeenCalledTimes(2);
  });
});
