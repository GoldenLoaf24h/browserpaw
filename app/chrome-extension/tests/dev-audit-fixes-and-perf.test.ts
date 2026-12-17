import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  executeInPage,
  injectedTabs,
  tabDocumentNamespaces,
} from '../entrypoints/background/tools/browser/in-page-engine';
import {
  fastSnapshot,
  inPageCheckOcclusion,
} from '../entrypoints/background/tools/browser/fast-snapshot';
import {
  createDomQueryCache,
  getLocatorAccessibleName,
} from '../entrypoints/background/tools/browser/dom-indexer';
import { getCachedLabelsForId } from '../entrypoints/background/tools/browser/dom-indexer/dom-cache';
import { isInformationalNode } from '../entrypoints/background/tools/browser/dom-indexer/observation-node-classification';
import { inPageWaitForDOMSettle } from '../utils/action-watchdog';

function mockRect(el: Element, x: number, y: number, w = 100, h = 30): DOMRect {
  const rect = {
    x,
    y,
    left: x,
    top: y,
    right: x + w,
    bottom: y + h,
    width: w,
    height: h,
    toJSON: () => ({ x, y, left: x, top: y, right: x + w, bottom: y + h, width: w, height: h }),
  } as DOMRect;
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () => rect,
  });
  Object.defineProperty(el, 'offsetWidth', { configurable: true, value: w });
  Object.defineProperty(el, 'offsetHeight', { configurable: true, value: h });
  return rect;
}

function makeChromeStorageMock() {
  const store: Record<string, any> = {};
  return {
    local: {
      get: vi.fn(async (key: string) => ({ [key]: store[key] })),
      set: vi.fn(async (patch: Record<string, any>) => {
        Object.assign(store, patch);
      }),
    },
  };
}

describe('Dev audit fixes: in-page-engine caching, fastSnapshot cleanup, watchdog settle, and DOM cache safety', () => {
  const originalChrome = (globalThis as any).chrome;

  beforeEach(() => {
    document.body.innerHTML = '';
    injectedTabs.clear();
    tabDocumentNamespaces.clear();
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });
  });

  afterEach(() => {
    (globalThis as any).chrome = originalChrome;
    document.body.innerHTML = '';
    injectedTabs.clear();
    tabDocumentNamespaces.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('in-page-engine warm documentIds cache & recovery', () => {
    const success = {
      frameId: 0,
      documentId: 'first',
      result: {
        engineType: 'object',
        fnType: 'function',
        singleTurn: true,
        status: 'success',
        value: true,
      },
    };
    const unavailable = {
      frameId: 1,
      documentId: 'second',
      result: { status: 'unavailable', engineType: 'undefined', fnType: 'undefined' },
    };
    it.each([
      ['mixed', [success, unavailable]],
      ['missing', [{ ...success, result: undefined }, unavailable]],
      ['partial', [unavailable]],
      ['duplicate', [success, { ...success, frameId: 1 }]],
      ['empty', []],
    ] as const)('rejects %s results without replaying the action', async (_scenario, results) => {
      const target = { tabId: 62, documentIds: ['first', 'second'] };
      tabDocumentNamespaces.set(target.tabId, new Set(target.documentIds));
      const executeScript = vi.fn().mockResolvedValueOnce(results).mockResolvedValue([]);
      (globalThis as any).chrome = {
        tabs: { get: async () => ({ url: 'https://example.com/' }) },
        scripting: { executeScript },
      };
      await expect(executeInPage(target, 'inPageFillIndex', [])).rejects.toThrow(/unavailable/);
      const starts = executeScript.mock.calls.filter(([details]) => details.args?.length > 1);
      expect(starts).toHaveLength(1);
      expect(executeScript.mock.calls.some(([details]) => details.files)).toBe(false);
    });

    it('reuses cached documentIds without re-injecting inpage-engine.js and retries once if isolated world was wiped', async () => {
      let bundleInjections = 0;
      let funcExecutions = 0;
      let wipedOnce = false;

      (globalThis as any).chrome = {
        storage: makeChromeStorageMock(),
        tabs: {
          get: vi.fn(async (tabId: number) => ({ id: tabId, url: 'https://example.com/app' })),
        },
        scripting: {
          executeScript: vi.fn(async (details: any) => {
            if (Array.isArray(details.files)) {
              bundleInjections++;
              return (details.target?.documentIds || ['doc-main']).map(
                (docId: string, i: number) => ({
                  frameId: i,
                  documentId: docId,
                  result: undefined,
                }),
              );
            }
            // Namespace initialization call passes [baseNumber]
            if (
              Array.isArray(details.args) &&
              details.args.length === 1 &&
              typeof details.args[0] === 'number'
            ) {
              return (details.target?.documentIds || ['doc-main']).map(
                (docId: string, i: number) => ({
                  frameId: i,
                  documentId: docId,
                  result: true,
                }),
              );
            }
            if (details.args?.length === 1) return [];
            expect(details.args).toHaveLength(4);
            funcExecutions++;
            const docIds: string[] = details.target?.documentIds || ['doc-main'];
            if (wipedOnce) {
              wipedOnce = false;
              return docIds.map((docId, i) => ({
                frameId: i,
                documentId: docId,
                result: { status: 'unavailable', engineType: 'undefined', fnType: 'undefined' },
              }));
            }
            return docIds.map((docId, i) => ({
              frameId: i,
              documentId: docId,
              result: {
                engineType: 'object',
                fnType: 'function',
                singleTurn: true,
                ok: true,
                value: { ok: true, docId },
              },
            }));
          }),
        },
      };

      const target = { tabId: 42, documentIds: ['doc-a', 'doc-b'] };

      // Cold call: injects bundle once
      const r1 = await executeInPage(target, 'fastSnapshot', [{}]);
      expect(r1).toHaveLength(2);
      expect(bundleInjections).toBe(1);
      expect(funcExecutions).toBe(1);

      // Warm calls: 0 bundle injections
      const r2 = await executeInPage(target, 'fastSnapshot', [{}]);
      const r3 = await executeInPage(target, 'fastSnapshot', [{}]);
      expect(r2).toHaveLength(2);
      expect(r3).toHaveLength(2);
      expect(bundleInjections).toBe(1);
      expect(funcExecutions).toBe(3);

      // Simulate isolated world wipe on cached documentIds: auto-recovers with 1 re-injection
      wipedOnce = true;
      const r4 = await executeInPage(target, 'fastSnapshot', [{}]);
      expect(r4).toHaveLength(2);
      expect(r4[0].result).toEqual({ ok: true, docId: 'doc-a' });
      expect(bundleInjections).toBe(2);
      expect(funcExecutions).toBe(5);
    });

    it('clears tabDocumentNamespaces when a context-destroyed error occurs', async () => {
      let bundleInjections = 0;
      let shouldDestroy = false;

      (globalThis as any).chrome = {
        storage: makeChromeStorageMock(),
        tabs: {
          get: vi.fn(async (tabId: number) => ({ id: tabId, url: 'https://example.com/app' })),
        },
        scripting: {
          executeScript: vi.fn(async (details: any) => {
            if (Array.isArray(details.files)) {
              bundleInjections++;
              return [{ frameId: 0, documentId: 'doc-1', result: undefined }];
            }
            if (
              Array.isArray(details.args) &&
              details.args.length === 1 &&
              typeof details.args[0] === 'number'
            ) {
              return [{ frameId: 0, documentId: 'doc-1', result: true }];
            }
            if (shouldDestroy) {
              shouldDestroy = false;
              throw new Error('Execution context was destroyed.');
            }
            return [
              {
                frameId: 0,
                documentId: 'doc-1',
                result: {
                  engineType: 'object',
                  fnType: 'function',
                  singleTurn: true,
                  ok: true,
                  value: 123,
                },
              },
            ];
          }),
        },
      };

      const target = { tabId: 77, documentIds: ['doc-1'] };
      await executeInPage(target, 'fastSnapshot', [{}]);
      expect(tabDocumentNamespaces.get(77)?.has('doc-1')).toBe(true);
      expect(bundleInjections).toBe(1);

      shouldDestroy = true;
      await expect(executeInPage(target, 'fastSnapshot', [{}])).rejects.toThrow(
        /context was destroyed/i,
      );
      expect(tabDocumentNamespaces.has(77)).toBe(false);

      // Next call must re-inject since cache was cleared
      await executeInPage(target, 'fastSnapshot', [{}]);
      expect(bundleInjections).toBe(2);
    });
  });

  describe('fastSnapshot cache cleanup & reservation FIFO cap', () => {
    it('clears DOM_CACHE on early return when selector matches zero roots', () => {
      const btn = document.createElement('button');
      btn.textContent = 'Visible';
      document.body.appendChild(btn);
      mockRect(document.body, 0, 0, 1280, 800);
      mockRect(btn, 10, 10, 100, 30);

      // Early return on non-matching selector should not leave stale DOM_CACHE state
      const empty = fastSnapshot({ selector: '#does-not-exist' });
      expect(empty).not.toBeNull();
      expect(empty!.actions).toHaveLength(0);

      // Mutate geometry/text and ensure subsequent snapshot observes fresh state
      btn.textContent = 'Updated';
      const fresh = fastSnapshot({});
      expect(fresh).not.toBeNull();
      expect(JSON.stringify(fresh!.actions)).toContain('Updated');
    });

    it('evicts oldest coordinatePointReservations FIFO when > 256 connected elements are reserved', () => {
      const container = document.createElement('div');
      document.body.appendChild(container);
      mockRect(document.body, 0, 0, 1280, 800);
      mockRect(container, 0, 0, 1280, 800);

      const originalElementsFromPoint = (document as any).elementsFromPoint;
      const originalElementFromPoint = (document as any).elementFromPoint;
      try {
        const tokens: string[] = [];
        let lastBtn!: HTMLButtonElement;
        for (let i = 0; i < 270; i++) {
          const btn = document.createElement('button');
          btn.textContent = `Btn ${i}`;
          container.appendChild(btn);
          mockRect(btn, 10, 10, 80, 24);
          (document as any).elementsFromPoint = () => [btn, container, document.body];
          (document as any).elementFromPoint = () => btn;
          const res = inPageCheckOcclusion({ point: { x: 20, y: 20 }, detailed: true });
          expect('pointToken' in res && typeof res.pointToken === 'string').toBe(true);
          tokens.push((res as any).pointToken);
          lastBtn = btn;
        }

        // Oldest token (index 0) must have been evicted FIFO (reports detached)
        const oldestCheck = inPageCheckOcclusion({
          pointToken: tokens[0],
          point: { x: 20, y: 20 },
          detailed: true,
        });
        expect('reason' in oldestCheck && oldestCheck.reason).toBe('detached');

        // Newest token (index 269) must still be valid and reachable
        (document as any).elementsFromPoint = () => [lastBtn, container, document.body];
        (document as any).elementFromPoint = () => lastBtn;
        const newestCheck = inPageCheckOcclusion({
          pointToken: tokens[tokens.length - 1],
          point: { x: 20, y: 20 },
          detailed: true,
        });
        expect('x' in newestCheck && newestCheck.x).toBe(20);
      } finally {
        (document as any).elementsFromPoint = originalElementsFromPoint;
        (document as any).elementFromPoint = originalElementFromPoint;
      }
    });
  });

  describe('action-watchdog inPageWaitForDOMSettle rAF + quietTimer race fix', () => {
    it('settles immediately when frame 2 arrives after quietTimer already elapsed at frame 1', async () => {
      vi.useFakeTimers();

      const rafQueue: FrameRequestCallback[] = [];
      const rafSpy = vi
        .spyOn(window, 'requestAnimationFrame')
        .mockImplementation((cb: FrameRequestCallback) => {
          rafQueue.push(cb);
          return rafQueue.length;
        });
      vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});

      const promise = inPageWaitForDOMSettle(3000, 100, 50, false, 'click');

      // Trigger a DOM mutation so frames resets to 0 and quietTimer (100ms) is scheduled
      const div = document.createElement('div');
      document.body.appendChild(div);
      await Promise.resolve();

      // Advance 1 frame (frames becomes 1)
      const cb1 = rafQueue.shift();
      expect(cb1).toBeDefined();
      cb1!(16);

      // Quiet window (100ms) elapses while frames === 1 -> sets quietWindowElapsed = true
      vi.advanceTimersByTime(110);

      // Frame 2 arrives -> must settle immediately without waiting until 3000ms timeout
      const cb2 = rafQueue.shift();
      expect(cb2).toBeDefined();
      cb2!(32);

      const result = await promise;
      expect(result.settled).toBe(true);
      expect(result.unknown).toBeUndefined();
      expect(rafSpy).toHaveBeenCalled();
    });
  });

  describe('DOM cache safety with Array.prototype.map', () => {
    it('ignores non-cache second arguments when getLocatorAccessibleName is passed directly to Array.map', () => {
      const container = document.createElement('div');
      container.innerHTML = `
        <button>First</button>
        <button>Second</button>
        <button>Third</button>
      `;
      document.body.appendChild(container);
      const buttons = Array.from(container.querySelectorAll('button'));
      expect(buttons.map(getLocatorAccessibleName)).toEqual(['First', 'Second', 'Third']);
    });

    it('caches label[for] lookups per root in DomQueryCache', () => {
      const container = document.createElement('div');
      container.innerHTML = `
        <label for="f1">Email</label>
        <input id="f1" type="email" />
        <label for="f2">Password</label>
        <input id="f2" type="password" />
      `;
      document.body.appendChild(container);

      const qsaSpy = vi.spyOn(document, 'querySelectorAll');
      const cache = createDomQueryCache();
      expect(getCachedLabelsForId(document, 'f1', cache)).toHaveLength(1);
      expect(getCachedLabelsForId(document, 'f2', cache)).toHaveLength(1);
      expect(getCachedLabelsForId(document, 'missing', cache)).toHaveLength(0);
      expect(qsaSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('Code review regression fixes', () => {
    it('retains main-only fallback exceptions inside otherwise excluded subtrees', () => {
      document.body.innerHTML =
        '<nav><button>Menu</button><button data-testid="save">Save</button></nav>';
      for (const button of document.querySelectorAll('button')) mockRect(button, 10, 10);
      const snapshot = fastSnapshot({ mainOnly: true })!;
      expect(snapshot.actions.map((action) => action.label)).toContain('Save');
      expect(snapshot.actions.map((action) => action.label)).not.toContain('Menu');
    });

    it('fastSnapshot preserves opacity:0 proxy checkboxes paired with a visible label', () => {
      document.body.innerHTML = `
        <label for="proxy-box"><span>Accept terms</span></label>
        <input id="proxy-box" type="checkbox" style="opacity:0" />
      `;
      const label = document.querySelector('label')!;
      const checkbox = document.getElementById('proxy-box')!;
      mockRect(label, 10, 10, 120, 24);
      mockRect(checkbox, 10, 10, 16, 16);

      const result = fastSnapshot({ legacyVisibility: true });
      expect(result).not.toBeNull();
      expect(result!.actions.some((a) => a.label === 'Accept terms')).toBe(true);
    });

    it('fastSnapshot respects fieldset[disabled] inside a shadow root even when light DOM has none', () => {
      const host = document.createElement('div');
      document.body.appendChild(host);
      mockRect(host, 0, 0, 200, 100);
      const shadow = host.attachShadow({ mode: 'open' });
      shadow.innerHTML = `
        <fieldset disabled>
          <button id="shadow-disabled-btn">Disabled Inside Shadow</button>
        </fieldset>
        <button id="shadow-enabled-btn">Enabled Inside Shadow</button>
      `;
      const disabledBtn = shadow.getElementById('shadow-disabled-btn')!;
      const enabledBtn = shadow.getElementById('shadow-enabled-btn')!;
      mockRect(disabledBtn, 10, 10, 100, 30);
      mockRect(enabledBtn, 10, 50, 100, 30);

      const result = fastSnapshot({ legacyVisibility: true });
      expect(result).not.toBeNull();
      expect(result!.actions.some((a) => a.label === 'Disabled Inside Shadow')).toBe(false);
      expect(result!.actions.some((a) => a.label === 'Enabled Inside Shadow')).toBe(true);
    });

    it('isInformationalNode rejects aria-hidden leaf elements', () => {
      const span = document.createElement('span');
      span.setAttribute('aria-hidden', 'true');
      span.textContent = '×';
      document.body.appendChild(span);

      const cache = createDomQueryCache();
      expect(isInformationalNode(span, cache)).toBe(false);
    });

    it('settles async executeInPage calls inline during poll without a separate retrieve round-trip', async () => {
      const target = { tabId: 88, documentIds: ['doc-async-1'] };
      tabDocumentNamespaces.set(target.tabId, new Set(target.documentIds));
      const prevInpage = (globalThis as any).__MCP_INPAGE__;
      (globalThis as any).__MCP_INPAGE__ = {
        asyncSample: () => Promise.resolve({ ok: true, value: 42 }),
      };
      const executeScript = vi.fn(async (spec: any) => {
        const out = spec.func(...(spec.args || []));
        return [{ frameId: 0, documentId: 'doc-async-1', result: out }];
      });
      (globalThis as any).chrome = {
        tabs: { get: async () => ({ url: 'https://example.com/' }) },
        scripting: { executeScript },
      };
      try {
        const results = await executeInPage(target, 'asyncSample', []);
        expect(results).toHaveLength(1);
        expect(results[0]?.result).toEqual({ ok: true, value: 42 });
        // Start attaches .then immediately; first poll returns value & cleans up without retrieve.
        expect(executeScript).toHaveBeenCalledTimes(2);
      } finally {
        (globalThis as any).__MCP_INPAGE__ = prevInpage;
      }
    });

    it('completes sync multi-target executeInPage in one executeScript call without redundant slot cleanup', async () => {
      const target = { tabId: 89, documentIds: ['doc-sync-1', 'doc-sync-2'] };
      tabDocumentNamespaces.set(target.tabId, new Set(target.documentIds));
      const prevInpage = (globalThis as any).__MCP_INPAGE__;
      (globalThis as any).__MCP_INPAGE__ = {
        syncMulti: (tag: string) => ({ ok: true, tag }),
      };
      const executeScript = vi.fn(async (spec: any) =>
        (spec.target?.documentIds || []).map((documentId: string, frameId: number) => ({
          frameId,
          documentId,
          result: spec.func(...(spec.args || [])),
        })),
      );
      (globalThis as any).chrome = {
        tabs: { get: async () => ({ url: 'https://example.com/' }) },
        scripting: { executeScript },
      };
      try {
        const results = await executeInPage(target, 'syncMulti', ['fast']);
        expect(results.map((r) => r.result)).toEqual([
          { ok: true, tag: 'fast' },
          { ok: true, tag: 'fast' },
        ]);
        expect(executeScript).toHaveBeenCalledTimes(1);
      } finally {
        (globalThis as any).__MCP_INPAGE__ = prevInpage;
      }
    });

    it('preserves sync frame results and narrows poll target in mixed sync/async multi-frame calls', async () => {
      const target = { tabId: 90, documentIds: ['doc-mix-sync', 'doc-mix-async'] };
      tabDocumentNamespaces.set(target.tabId, new Set(target.documentIds));
      const prevInpage = (globalThis as any).__MCP_INPAGE__;
      let currentDoc = '';
      const frameGlobals: Record<string, Record<string, any>> = {
        'doc-mix-sync': {},
        'doc-mix-async': {},
      };
      (globalThis as any).__MCP_INPAGE__ = {
        mixedSample: () =>
          currentDoc === 'doc-mix-sync'
            ? { frame: 'sync', ok: true }
            : Promise.resolve({ frame: 'async', ok: true }),
      };
      const executeScript = vi.fn(async (spec: any) => {
        const docIds: string[] = spec.target?.documentIds || [];
        return docIds.map((documentId: string, idx: number) => {
          currentDoc = documentId;
          const slotKey = spec.args?.[spec.args.length - 1];
          const saved = typeof slotKey === 'string' ? (globalThis as any)[slotKey] : undefined;
          if (typeof slotKey === 'string') {
            if (slotKey in frameGlobals[documentId]) {
              (globalThis as any)[slotKey] = frameGlobals[documentId][slotKey];
            } else {
              delete (globalThis as any)[slotKey];
            }
          }
          const out = spec.func(...(spec.args || []));
          if (typeof slotKey === 'string') {
            if (slotKey in (globalThis as any)) {
              frameGlobals[documentId][slotKey] = (globalThis as any)[slotKey];
            } else {
              delete frameGlobals[documentId][slotKey];
            }
            if (saved === undefined) delete (globalThis as any)[slotKey];
            else (globalThis as any)[slotKey] = saved;
          }
          return {
            frameId: documentId === 'doc-mix-sync' ? 0 : idx + 1,
            documentId,
            result: out,
          };
        });
      });
      (globalThis as any).chrome = {
        tabs: { get: async () => ({ url: 'https://example.com/' }) },
        scripting: { executeScript },
      };
      try {
        const results = await executeInPage(target, 'mixedSample', []);
        expect(results.map((r) => ({ documentId: r.documentId, result: r.result }))).toEqual([
          { documentId: 'doc-mix-sync', result: { frame: 'sync', ok: true } },
          { documentId: 'doc-mix-async', result: { frame: 'async', ok: true } },
        ]);
        expect(executeScript).toHaveBeenCalledTimes(2);
        expect(executeScript.mock.calls[1]?.[0]?.target).toEqual({
          tabId: 90,
          documentIds: ['doc-mix-async'],
        });
        expect(Object.keys(frameGlobals['doc-mix-sync'])).toEqual([]);
        expect(Object.keys(frameGlobals['doc-mix-async'])).toEqual([]);
      } finally {
        (globalThis as any).__MCP_INPAGE__ = prevInpage;
      }
    });

    it('fastSnapshot skips page_key, guards, and marker when includeDetails is false', () => {
      document.body.innerHTML = '<button id="go">Go</button><input id="name" value="Ada" />';
      for (const el of document.querySelectorAll('button, input')) mockRect(el, 10, 10);
      const lean = fastSnapshot({ legacyVisibility: true, includeDetails: false })!;
      expect(lean.actions.some((a) => a.label === 'Go')).toBe(true);
      expect(lean.page_key).toEqual([]);
      expect(lean.guards).toEqual({});
      expect(lean.marker).toEqual([]);
    });
  });
});
