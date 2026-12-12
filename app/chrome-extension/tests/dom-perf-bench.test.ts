// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { inPageDOMPruner } from '../entrypoints/background/tools/browser/dom-indexer/standard-observation';
import { fastSnapshot as inPageFastSnapshot } from '../entrypoints/background/tools/browser/fast-snapshot';
import { computeInteractionScope } from '../entrypoints/background/tools/browser/dom-indexer/modal-scope';
import { executeInPage } from '../entrypoints/background/tools/browser/in-page-engine';

function mockRect(top: number, left = 10, width = 200, height = 36): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    toJSON() {
      return this;
    },
  } as DOMRect;
}

function buildRealisticSpaDom(cardCount = 80, nestingDepth = 8) {
  document.body.innerHTML = '';
  Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });

  const header = document.createElement('header');
  const nav = document.createElement('nav');
  for (let i = 0; i < 12; i++) {
    const a = document.createElement('a');
    a.href = `/nav-${i}`;
    a.textContent = `Nav Link ${i}`;
    a.getBoundingClientRect = () => mockRect(10, 10 + i * 90, 80, 30);
    nav.appendChild(a);
  }
  header.appendChild(nav);
  document.body.appendChild(header);

  let container: HTMLElement = document.createElement('main');
  document.body.appendChild(container);
  for (let d = 0; d < nestingDepth; d++) {
    const wrap = document.createElement('div');
    wrap.className = `layout-layer-${d}`;
    container.appendChild(wrap);
    container = wrap;
  }

  const form = document.createElement('form');
  for (let i = 0; i < 15; i++) {
    const lbl = document.createElement('label');
    lbl.setAttribute('for', `field-${i}`);
    lbl.textContent = `Field Label ${i}`;
    const inp = document.createElement('input');
    inp.id = `field-${i}`;
    inp.name = `field_${i}`;
    inp.type = 'text';
    inp.placeholder = `Enter value ${i}`;
    inp.getBoundingClientRect = () => mockRect(60 + i * 35, 20, 260, 30);
    form.appendChild(lbl);
    form.appendChild(inp);
  }
  for (let s = 0; s < 5; s++) {
    const sel = document.createElement('select');
    sel.id = `select-${s}`;
    sel.getBoundingClientRect = () => mockRect(100 + s * 40, 320, 220, 32);
    for (let o = 0; o < 30; o++) {
      const opt = document.createElement('option');
      opt.value = `v${o}`;
      opt.textContent = `Option ${s}-${o}`;
      if (o === 3) opt.selected = true;
      sel.appendChild(opt);
    }
    form.appendChild(sel);
  }
  container.appendChild(form);

  const feed = document.createElement('section');
  feed.className = 'feed-list';
  for (let i = 0; i < cardCount; i++) {
    const card = document.createElement('article');
    card.className = 'feed-card';
    const y = 200 + i * 160;
    card.getBoundingClientRect = () => mockRect(y, 20, 600, 140);

    const inner = document.createElement('div');
    inner.className = 'card-inner';
    const h3 = document.createElement('h3');
    h3.textContent = `Article Title #${i} — Deep Performance Analysis`;
    h3.getBoundingClientRect = () => mockRect(y + 8, 30, 500, 24);

    const p = document.createElement('p');
    p.appendChild(document.createTextNode(`Summary text part A for item ${i}. `));
    p.appendChild(document.createTextNode(`Details part B for item ${i}. `));
    p.appendChild(document.createTextNode(`More info part C for item ${i}.`));
    p.getBoundingClientRect = () => mockRect(y + 36, 30, 540, 40);

    const actions = document.createElement('div');
    actions.className = 'card-actions';
    for (let b = 0; b < 3; b++) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `action-btn-${b}`;
      btn.textContent = b === 0 ? 'Like' : b === 1 ? 'Share' : 'Bookmark';
      btn.getBoundingClientRect = () => mockRect(y + 85, 30 + b * 100, 88, 32);
      actions.appendChild(btn);
    }
    const emptyIconBtn = document.createElement('button');
    emptyIconBtn.type = 'button';
    emptyIconBtn.id = `icon-btn-${i}`;
    emptyIconBtn.getBoundingClientRect = () => mockRect(y + 85, 340, 32, 32);
    actions.appendChild(emptyIconBtn);

    inner.appendChild(h3);
    inner.appendChild(p);
    inner.appendChild(actions);
    card.appendChild(inner);
    feed.appendChild(card);
  }
  container.appendChild(feed);

  const hiddenBox = document.createElement('div');
  hiddenBox.style.display = 'none';
  for (let i = 0; i < 200; i++) {
    const d = document.createElement('div');
    d.textContent = `Hidden item ${i}`;
    const b = document.createElement('button');
    b.textContent = `Hidden btn ${i}`;
    d.appendChild(b);
    hiddenBox.appendChild(d);
  }
  container.appendChild(hiddenBox);

  const host = document.createElement('div');
  host.id = 'shadow-widget';
  const sr = host.attachShadow({ mode: 'open' });
  for (let i = 0; i < 20; i++) {
    const btn = document.createElement('button');
    btn.textContent = `Shadow Action ${i}`;
    btn.getBoundingClientRect = () => mockRect(300 + i * 30, 700, 140, 28);
    sr.appendChild(btn);
  }
  container.appendChild(host);
}

describe('BrowserPaw Performance Benchmark', () => {
  it('measures DOM observation, fastSnapshot, modalScope, and warm executeInPage', async () => {
    buildRealisticSpaDom(80, 8);
    const totalElements = document.querySelectorAll('*').length;

    // 1. inPageDOMPruner
    for (let i = 0; i < 2; i++) inPageDOMPruner({ highlight: false });
    const t0 = performance.now();
    const prunerIters = 8;
    let lastPruner: any;
    for (let i = 0; i < prunerIters; i++) {
      lastPruner = inPageDOMPruner({ highlight: false });
    }
    const prunerAvgMs = (performance.now() - t0) / prunerIters;

    // 2. inPageFastSnapshot
    for (let i = 0; i < 2; i++) inPageFastSnapshot({ viewportOnly: false });
    const t1 = performance.now();
    const fastIters = 10;
    let lastFast: any;
    for (let i = 0; i < fastIters; i++) {
      lastFast = inPageFastSnapshot({ viewportOnly: false });
    }
    const fastAvgMs = (performance.now() - t1) / fastIters;

    // 3. computeInteractionScope
    for (let i = 0; i < 2; i++) computeInteractionScope(window);
    const t2 = performance.now();
    const scopeIters = 15;
    for (let i = 0; i < scopeIters; i++) {
      computeInteractionScope(window);
    }
    const scopeAvgMs = (performance.now() - t2) / scopeIters;

    // 4. executeInPage warm multi-frame observe IPC simulation
    let scriptFileInjections = 0;
    let totalExecuteScriptCalls = 0;
    const frameDocState = new Map<string, boolean>();
    const frames = [
      { frameId: 0, documentId: 'doc-main-1', url: 'https://example.com/' },
      { frameId: 101, documentId: 'doc-sub-1', url: 'https://example.com/frame1' },
      { frameId: 102, documentId: 'doc-sub-2', url: 'https://example.com/frame2' },
    ];
    const storageData: Record<string, any> = {};
    (globalThis as any).chrome = {
      storage: {
        session: {
          get: vi.fn(async (k: any) =>
            typeof k === 'string' ? { [k]: storageData[k] } : { ...storageData },
          ),
          set: vi.fn(async (obj: any) => Object.assign(storageData, obj)),
        },
        local: {
          get: vi.fn(async (k: any) =>
            typeof k === 'string' ? { [k]: storageData[k] } : { ...storageData },
          ),
          set: vi.fn(async (obj: any) => Object.assign(storageData, obj)),
        },
      },
      tabs: {
        get: vi.fn(async () => ({ id: 7, url: 'https://example.com/' })),
      },
      webNavigation: {
        getAllFrames: vi.fn(async () => frames),
      },
      scripting: {
        executeScript: vi.fn(async (spec: any) => {
          totalExecuteScriptCalls++;
          const targetDocIds: string[] = spec.target?.documentIds || ['doc-main-1'];
          if (spec.files?.includes('inpage-engine.js')) {
            scriptFileInjections++;
            await new Promise((r) => setTimeout(r, 12));
            return targetDocIds.map((docId) => {
              frameDocState.set(docId, true);
              const f = frames.find((x) => x.documentId === docId) || frames[0];
              return { frameId: f.frameId, documentId: docId, result: undefined };
            });
          }
          await new Promise((r) => setTimeout(r, 2));
          return targetDocIds.map((docId) => {
            const f = frames.find((x) => x.documentId === docId) || frames[0];
            const loaded = frameDocState.get(docId) === true;
            if (spec.args?.length === 1 && typeof spec.args[0] === 'number') {
              return { frameId: f.frameId, documentId: docId, result: true };
            }
            if (!loaded) {
              return {
                frameId: f.frameId,
                documentId: docId,
                result: {
                  engineType: 'undefined',
                  fnType: 'undefined',
                  singleTurn: false,
                  status: 'unavailable',
                },
              };
            }
            return {
              frameId: f.frameId,
              documentId: docId,
              result: {
                engineType: 'object',
                fnType: 'function',
                singleTurn: true,
                status: 'success',
                value: {
                  treeString: '[1] button "OK"',
                  indexedElements: [],
                  indexMap: {},
                  elementCount: 1,
                  interactiveCount: 1,
                },
              },
            };
          });
        }),
      },
    };

    const coldRes = await executeInPage({ tabId: 7, allFrames: true }, 'inPageDOMPruner', [{}]);
    expect(coldRes.every((r) => !r.error)).toBe(true);
    const coldInjections = scriptFileInjections;
    const coldCalls = totalExecuteScriptCalls;

    scriptFileInjections = 0;
    totalExecuteScriptCalls = 0;
    const t3 = performance.now();
    for (let i = 0; i < 10; i++) {
      const r = await executeInPage({ tabId: 7, allFrames: true }, 'inPageDOMPruner', [{}]);
      expect(r.every((x) => !x.error)).toBe(true);
    }
    const warmTotalMs = performance.now() - t3;

    console.log(
      'BENCH_RESULT:' +
        JSON.stringify({
          totalElements,
          prunerAvgMs: Number(prunerAvgMs.toFixed(2)),
          prunerIndexed: lastPruner?.indexedElements?.length ?? 0,
          prunerVirtualized: lastPruner?.virtualizedCount ?? 0,
          fastAvgMs: Number(fastAvgMs.toFixed(2)),
          fastActions: lastFast?.actions?.length ?? 0,
          scopeAvgMs: Number(scopeAvgMs.toFixed(2)),
          ipcColdInjections: coldInjections,
          ipcColdCalls: coldCalls,
          ipcWarm10TotalMs: Number(warmTotalMs.toFixed(2)),
          ipcWarm10BundleInjections: scriptFileInjections,
          ipcWarm10ExecuteCalls: totalExecuteScriptCalls,
        }),
    );

    expect(lastPruner?.indexedElements?.length).toBeGreaterThan(0);
    expect(lastFast?.actions?.length).toBeGreaterThan(0);
    expect(coldInjections).toBe(frames.length);
    expect(scriptFileInjections).toBe(0);
    expect(totalExecuteScriptCalls).toBe(10 * frames.length);
  });
});
