import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseUnifiedCoordinate } from 'chrome-mcp-shared';
import { interactIndexTool } from '../entrypoints/background/tools/browser/interact-index';
import { HumanInterventionTool } from '../entrypoints/background/tools/browser/human-intervention';
import * as inPageEngine from '../entrypoints/background/tools/browser/in-page-engine';
import * as agentCursor from '../entrypoints/background/tools/browser/agent-cursor';
import * as frameCoordinates from '../utils/frame-coordinates';
import { cdpSessionManager } from '../utils/cdp-session-manager';
import { screenshotContextManager } from '../utils/screenshot-context';
import {
  clearScreenshotValidity,
  createScreenshotCapture,
  inPageReadScreenshotState,
} from '../utils/screenshot-validity';

describe('Phase 1 visual direct-control fallback defect fixtures', () => {
  const tabId = 7301;
  let dispatchedEvents: Array<{ method: string; params: any }> = [];
  let currentScrollX = 0;
  let currentScrollY = 0;
  let maxScrollY = 1200;
  let viewportWidth = 1000;
  let viewportHeight = 800;
  let docHeight = 2000;
  let probeContainers: Array<{
    key: string;
    scrollTop: number;
    scrollLeft: number;
    rect?: { x: number; y: number; width: number; height: number };
  }> = [];
  let deliveryProbeDelivered = true;

  function seedScreenshot(overrides: Record<string, any> = {}) {
    const vw = overrides.viewportWidth ?? viewportWidth;
    const vh = overrides.viewportHeight ?? viewportHeight;
    screenshotContextManager.setContext(tabId, {
      screenshotWidth: overrides.screenshotWidth ?? vw,
      screenshotHeight: overrides.screenshotHeight ?? vh,
      viewportWidth: vw,
      viewportHeight: vh,
      devicePixelRatio: overrides.devicePixelRatio ?? 2,
      captureMode: overrides.captureMode ?? 'viewport',
      scrollX: overrides.scrollX ?? currentScrollX,
      scrollY: overrides.scrollY ?? currentScrollY,
      docWidth: overrides.docWidth ?? vw,
      docHeight: overrides.docHeight ?? docHeight,
      hostname: 'example.com',
      documentId: 'doc-phase1',
    });
    const ctx = screenshotContextManager.getContext(tabId)!;
    const actual = inPageReadScreenshotState();
    return createScreenshotCapture({
      tabId,
      state: {
        ...actual,
        documentId: 'doc-phase1',
        documentURL: 'https://example.com/fixture',
        width: vw,
        height: vh,
        dpr: overrides.devicePixelRatio ?? 2,
        scrollX: overrides.scrollX ?? currentScrollX,
        scrollY: overrides.scrollY ?? currentScrollY,
        scrollContainers: probeContainers,
      },
      contextTimestamp: ctx.timestamp,
      domRevision: 11,
      coordinateValidationSupported: true,
    });
  }

  beforeEach(() => {
    vi.restoreAllMocks();
    screenshotContextManager.clear(tabId);
    clearScreenshotValidity(tabId);
    dispatchedEvents = [];
    currentScrollX = 0;
    currentScrollY = 0;
    maxScrollY = 1200;
    viewportWidth = 1000;
    viewportHeight = 800;
    docHeight = 2000;
    probeContainers = [];
    deliveryProbeDelivered = true;

    vi.stubGlobal('chrome', {
      storage: { local: { get: async () => ({}) }, session: { get: async () => ({}) } },
      tabs: {
        get: vi.fn(async (id: number) => ({
          id,
          windowId: 1,
          active: true,
          status: 'complete',
          url: 'https://example.com/fixture',
        })),
        query: vi.fn(async () => [
          {
            id: tabId,
            windowId: 1,
            active: true,
            status: 'complete',
            url: 'https://example.com/fixture',
          },
        ]),
        sendMessage: vi.fn(),
        onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
        onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
      },
      scripting: {
        executeScript: vi.fn(async ({ func }: any) => {
          if (typeof func !== 'function') return [{ result: undefined }];
          const actual = func();
          return [
            {
              result: {
                ...actual,
                documentId: 'doc-phase1',
                documentURL: 'https://example.com/fixture',
                width: viewportWidth,
                height: viewportHeight,
                dpr: 2,
                scrollX: currentScrollX,
                scrollY: currentScrollY,
                domRevision: 11,
                scrollContainers: probeContainers,
              },
            },
          ];
        }),
      },
    });

    vi.spyOn(cdpSessionManager, 'withSession').mockImplementation(
      async (_tabId: number, _caller: string, fn: any) => fn({}),
    );
    vi.spyOn(cdpSessionManager, 'sendCommand').mockImplementation(
      async (_tabId: number, method: string, params: any) => {
        dispatchedEvents.push({ method, params });
        return {};
      },
    );
    vi.spyOn(agentCursor, 'animateAgentCursor').mockResolvedValue(undefined);
    vi.spyOn(agentCursor, 'animateAgentCursorClick').mockResolvedValue(undefined);

    vi.spyOn(inPageEngine, 'executeInPage').mockImplementation(
      async (_target: any, method: string, args?: any[]) => {
        if (method === 'inPageGetScrollState') {
          return [
            {
              documentId: 'doc-phase1',
              result: {
                scrollX: currentScrollX,
                scrollY: currentScrollY,
                viewportWidth,
                viewportHeight,
                docWidth: viewportWidth,
                docHeight,
              },
            },
          ] as any;
        }
        if (method === 'inPageInstantScrollTo') {
          currentScrollX = Math.max(0, args?.[0] ?? 0);
          currentScrollY = Math.max(0, Math.min(maxScrollY, args?.[1] ?? 0));
          return [
            { result: { success: true, scrollX: currentScrollX, scrollY: currentScrollY } },
          ] as any;
        }
        if (method === 'inPageReadDeliveryProbe') {
          return [{ result: { delivered: deliveryProbeDelivered, hits: [] } }] as any;
        }
        if (method === 'inPageArmDeliveryProbe') {
          return [{ result: { armed: true } }] as any;
        }
        if (method === 'inPageSnapCoordinate') {
          return [{ result: { snapped: false } }] as any;
        }
        return [{ result: true, documentId: 'doc-phase1' }] as any;
      },
    );
  });

  afterEach(() => {
    screenshotContextManager.clear(tabId);
    clearScreenshotValidity(tabId);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe('Fixture 1: Coordinate mapping, high-DPI, and narrow screenshot bounds', () => {
    it('keeps integer top-left pixel (1, 1) and negative coords from mis-scaling as fractions', () => {
      expect(
        parseUnifiedCoordinate({ x: 1, y: 1 }, { viewportWidth: 1280, viewportHeight: 800 }),
      ).toEqual({ x: 1, y: 1 });
      expect(parseUnifiedCoordinate([1, 1], { viewportWidth: 1280, viewportHeight: 800 })).toEqual({
        x: 1,
        y: 1,
      });
      expect(
        parseUnifiedCoordinate({ x: -5, y: 0.5 }, { viewportWidth: 1280, viewportHeight: 800 }),
      ).toEqual({ x: -5, y: 1 });
      expect(
        parseUnifiedCoordinate({ x: 0.5, y: 0.25 }, { viewportWidth: 1280, viewportHeight: 800 }),
      ).toEqual({ x: 640, y: 200 });
    });

    it('does not silently reinterpret out-of-bounds pixels on a narrow 400x300 screenshot as per-mille', async () => {
      viewportWidth = 400;
      viewportHeight = 300;
      const capture = seedScreenshot({
        screenshotWidth: 400,
        screenshotHeight: 300,
        viewportWidth: 400,
        viewportHeight: 300,
      });

      const result = await interactIndexTool.execute({
        action: 'click',
        coordinateSpace: 'screenshot',
        captureId: capture.captureId,
        coordinate: { x: 600, y: 200 },
        tabId,
        autoSnap: false,
        includeDelta: false,
        skipLock: true,
      } as any);

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/outside screenshot bounds/i);
      expect(dispatchedEvents.some((e) => e.params?.type === 'mousePressed')).toBe(false);
    });

    it('rejects negative screenshot coordinates instead of clamping them to the viewport origin', async () => {
      const capture = seedScreenshot({ screenshotWidth: 800, screenshotHeight: 600 });
      const result = await interactIndexTool.execute({
        action: 'click',
        coordinateSpace: 'screenshot',
        captureId: capture.captureId,
        coordinate: { x: -5, y: 0.5 },
        tabId,
        autoSnap: false,
        includeDelta: false,
        skipLock: true,
      } as any);

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/outside screenshot bounds/i);
      expect(dispatchedEvents.some((e) => e.params?.type === 'mousePressed')).toBe(false);
    });
  });

  describe('Fixture 2: Clamped bottom scroll alignment and nested iframe coordinates', () => {
    it('uses actual clamped scrollY when clicking near the bottom of a long fullpage screenshot', async () => {
      // Document height 2000, viewport height 800 -> maxScrollY = 1200.
      // Target docY = 1900 asks for scrollY = 1500, browser clamps to 1200 -> true viewport y = 700.
      currentScrollY = 0;
      maxScrollY = 1200;
      docHeight = 2000;
      const capture = seedScreenshot({
        captureMode: 'fullpage',
        screenshotWidth: 500,
        screenshotHeight: 1000,
        viewportWidth: 1000,
        viewportHeight: 800,
        docWidth: 1000,
        docHeight: 2000,
      });

      // Fullpage click does not bind viewport scroll to stay at 0; verify without captureId using viewport doc alignment or direct fullpage scroll:
      // Here use coordinateSpace: 'screenshot' with fullpage context and confirm scroll clamp correction.
      vi.mocked(chrome.scripting.executeScript).mockImplementation(async ({ func }: any) => {
        const actual = typeof func === 'function' ? func() : {};
        return [
          {
            result: {
              ...actual,
              documentId: 'doc-phase1',
              documentURL: 'https://example.com/fixture',
              width: viewportWidth,
              height: viewportHeight,
              dpr: 2,
              scrollX: 0,
              scrollY: 0,
              domRevision: 11,
              scrollContainers: [],
            },
          },
        ] as any;
      });

      const result = await interactIndexTool.execute({
        action: 'click',
        coordinateSpace: 'screenshot',
        captureId: capture.captureId,
        coordinate: { x: 250, y: 950 }, // scales to docX=500, docY=1900
        tabId,
        autoSnap: false,
        includeDelta: false,
        skipLock: true,
      } as any);

      expect(result.isError).toBe(false);
      const press = dispatchedEvents.find(
        (e) => e.method === 'Input.dispatchMouseEvent' && e.params?.type === 'mousePressed',
      );
      expect(press?.params).toMatchObject({ x: 500, y: 700 });
      expect(currentScrollY).toBe(1200);
    });

    it('projects iframe-local visual coordinates into top-level viewport when frameId > 0', async () => {
      const projectSpy = vi
        .spyOn(frameCoordinates, 'projectFramePoint')
        .mockResolvedValue({ x: 340, y: 260 });

      const result = await interactIndexTool.execute({
        action: 'click',
        coordinateSpace: 'viewport',
        coordinate: { x: 40, y: 60 },
        frameId: 42,
        tabId,
        autoSnap: false,
        includeDelta: false,
        skipLock: true,
      } as any);

      expect(result.isError).toBe(false);
      expect(projectSpy).toHaveBeenCalledWith(tabId, 42, { x: 40, y: 60 });
      const press = dispatchedEvents.find(
        (e) => e.method === 'Input.dispatchMouseEvent' && e.params?.type === 'mousePressed',
      );
      expect(press?.params).toMatchObject({ x: 340, y: 260 });
    });
  });

  describe('Fixture 3: Dynamic inner-container scroll and unverified delivery receipts', () => {
    it('blocks stale screenshot clicks when an inner scroll container shifts before dispatch', async () => {
      probeContainers = [
        {
          key: 'BODY:0/DIV:1',
          scrollTop: 0,
          scrollLeft: 0,
          rect: { x: 20, y: 80, width: 600, height: 400 },
        },
      ];
      const capture = seedScreenshot();
      probeContainers = [
        {
          key: 'BODY:0/DIV:1',
          scrollTop: 140,
          scrollLeft: 0,
          rect: { x: 20, y: 80, width: 600, height: 400 },
        },
      ];

      const result = await interactIndexTool.execute({
        action: 'click',
        coordinateSpace: 'screenshot',
        captureId: capture.captureId,
        coordinate: { x: 180, y: 200 },
        tabId,
        autoSnap: false,
        includeDelta: false,
        skipLock: true,
      } as any);

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/Inner scroll container.*scrolled/i);
      expect(dispatchedEvents.some((e) => e.params?.type === 'mousePressed')).toBe(false);
    });

    it('reports deliveryVerified=false honestly without replaying synthetic clicks when probe sees no event', async () => {
      deliveryProbeDelivered = false;
      const result = await interactIndexTool.execute({
        action: 'click',
        coordinateSpace: 'viewport',
        coordinate: { x: 150, y: 180 },
        tabId,
        autoSnap: false,
        includeDelta: false,
        skipLock: true,
      } as any);

      expect(result.isError).toBe(false);
      const payload = JSON.parse(result.content[0].text as string);
      expect(payload.deliveryVerified).toBe(false);
      expect(payload).toMatchObject({ status: 'unknown', retry: false, requestDispatched: true });
      expect(payload.deliveryWarning).toMatch(/unconfirmed/i);
      expect(inPageEngine.executeInPage).not.toHaveBeenCalledWith(
        expect.anything(),
        'inPageDispatchSyntheticClick',
        expect.anything(),
      );
    });
  });

  describe('Fixture 4: Human intervention Enter guard and cross-page login recovery', () => {
    it('re-mounts the intervention banner across a login navigation and resolves on the destination page', async () => {
      const tool = new HumanInterventionTool();
      vi.mocked(chrome.tabs.sendMessage)
        .mockRejectedValueOnce(new Error('The message port closed before a response was received.'))
        .mockResolvedValueOnce({ ok: true, action: 'completed_by_user' });

      const res = await tool.execute({
        tabId,
        reason: 'Complete SSO login and MFA verification',
        timeoutMs: 5000,
      });

      expect(res.isError).toBe(false);
      const parsed = JSON.parse((res.content[0] as any).text);
      expect(parsed.success).toBe(true);
      expect(parsed.navigationsSurvived).toBe(1);
      expect(chrome.tabs.sendMessage).toHaveBeenCalledTimes(2);
    });

    it('fails cleanly when the tab is closed during a cross-page login handoff', async () => {
      const tool = new HumanInterventionTool();
      vi.mocked(chrome.tabs.get)
        .mockResolvedValueOnce({ id: tabId, windowId: 1, status: 'complete' } as any)
        .mockRejectedValueOnce(new Error('No tab with id'));
      vi.mocked(chrome.tabs.sendMessage).mockRejectedValueOnce(
        new Error('The message port closed before a response was received.'),
      );

      const res = await tool.execute({
        tabId,
        reason: 'Complete login',
        timeoutMs: 5000,
      });

      expect(res.isError).toBe(true);
      expect((res.content[0] as any).text).toMatch(/closed/i);
    });
  });
});
