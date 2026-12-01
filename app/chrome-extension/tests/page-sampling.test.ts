import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getIsolatedIndexMap,
  inPageDOMPruner,
  inPageGetAssetImage,
} from '../entrypoints/background/tools/browser/dom-indexer';

function rowRect(top: number) {
  return {
    top,
    bottom: top + 48,
    left: 40,
    right: 440,
    width: 400,
    height: 48,
    x: 40,
    y: top,
    toJSON: () => {},
  } as DOMRect;
}

describe('page asset source summaries', () => {
  afterEach(() => {
    document.body.replaceChildren();
    getIsolatedIndexMap().clear();
    vi.restoreAllMocks();
  });

  it('keeps image and background data URI bodies out of the observation', () => {
    const payload = 'QUJD'.repeat(1200);
    const source = `data:image/png;base64,${payload}`;
    for (let index = 0; index < 7; index++) {
      const asset = document.createElement(index === 0 ? 'img' : 'div');
      if (asset instanceof HTMLImageElement) asset.src = source;
      else asset.style.backgroundImage = `url("${source}")`;
      asset.getBoundingClientRect = () => rowRect(32 + index * 48);
      document.body.appendChild(asset);
    }

    const result = inPageDOMPruner({});

    expect(result.assets?.map((asset) => asset.kind)).toEqual([
      'img',
      ...Array(6).fill('bg-image'),
    ]);
    expect(result.assets?.[0]).toMatchObject({
      src: `data:image/png;base64,<omitted ${source.length} source bytes>`,
      srcKind: 'data-uri',
      mimeType: 'image/png',
      byteLength: source.length,
      srcTruncated: true,
    });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(payload.slice(0, 20));
    expect(serialized.length).toBeLessThan(8_000);
  });

  it('keeps parentheses in a quoted SVG URL for asset capture', async () => {
    const svg = '<svg><text>你好 (1)</text></svg>';
    const source = `data:image/svg+xml,${svg}`;
    const asset = document.createElement('div');
    asset.getBoundingClientRect = () => new DOMRect(40, 32, 100, 60);
    document.body.appendChild(asset);
    const getComputedStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
      const style = getComputedStyle(element, pseudo);
      if (element === asset) {
        Object.defineProperty(style, 'backgroundImage', { value: `url("${source}")` });
      }
      return style;
    });
    const fetchAsset = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      blob: async () => new Blob([svg], { type: 'image/svg+xml' }),
    } as Response);

    const observed = inPageDOMPruner({}).assets?.[0];
    const captured = await inPageGetAssetImage(1);

    expect(observed).toMatchObject({
      kind: 'bg-image',
      mimeType: 'image/svg+xml',
      byteLength: new TextEncoder().encode(source).byteLength,
    });
    expect(fetchAsset).toHaveBeenCalledWith(source, { credentials: 'include' });
    expect(captured).toMatchObject({ success: true, src: observed?.src });
    expect(captured.dataUrl).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(captured.src).not.toContain(svg);
  });

  it('bounds ordinary source strings and redacts credentials', () => {
    const asset = document.createElement('img');
    asset.src = `https://example.test/image.png?token=private&padding=${'a'.repeat(800)}`;
    asset.getBoundingClientRect = () => rowRect(32);
    document.body.appendChild(asset);

    expect(inPageDOMPruner({}).assets?.[0]).toMatchObject({
      src: expect.stringMatching(
        /^https:\/\/example\.test\/image\.png\?token=REDACTED&padding=a+…$/,
      ),
      srcKind: 'url',
      srcTruncated: true,
    });
  });
});

describe('page sampling virtualization keeps unique row actions', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    getIsolatedIndexMap().clear();
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1200 });
  });

  afterEach(() => {
    document.body.innerHTML = '';
    getIsolatedIndexMap().clear();
  });

  it('does not fold a visually similar offscreen row with a unique interactive action', () => {
    const list = document.createElement('div');
    list.id = 'task-list';
    document.body.appendChild(list);

    for (let i = 0; i < 8; i++) {
      const row = document.createElement('div');
      row.className = 'task-row';
      row.getBoundingClientRect = () => rowRect(i < 3 ? 60 + i * 120 : 950 + (i - 3) * 52);

      const button = document.createElement('button');
      button.textContent = i === 5 ? 'Archive' : `Open task ${i + 1}`;
      button.getBoundingClientRect = row.getBoundingClientRect;
      row.appendChild(button);
      list.appendChild(row);
    }

    const result = inPageDOMPruner({ virtualizeViewport: true, viewportThreshold: 800 });

    expect(result.virtualizedCount).toBeGreaterThan(0);
    expect(result.treeString).toContain('Archive');
    expect(result.treeString).toContain('~ [virtualized:');
  });

  it('still folds offscreen rows whose interactive action sets are identical', () => {
    const list = document.createElement('div');
    list.id = 'uniform-list';
    document.body.appendChild(list);

    for (let i = 0; i < 8; i++) {
      const row = document.createElement('div');
      row.className = 'uniform-row';
      row.getBoundingClientRect = () => rowRect(i < 3 ? 60 + i * 120 : 950 + (i - 3) * 52);

      const button = document.createElement('button');
      button.textContent = 'Open';
      button.getBoundingClientRect = row.getBoundingClientRect;
      row.appendChild(button);
      list.appendChild(row);
    }

    const result = inPageDOMPruner({ virtualizeViewport: true, viewportThreshold: 800 });

    expect(result.virtualizedCount).toBe(4);
    expect(result.treeString).toContain('~ [virtualized: 4 similar offscreen items');
  });

  it('distinguishes role-based switches even when their visible labels match', () => {
    const list = document.createElement('div');
    list.id = 'setting-list';
    document.body.appendChild(list);

    for (let i = 0; i < 8; i++) {
      const row = document.createElement('div');
      row.className = 'setting-row';
      row.getBoundingClientRect = () => rowRect(i < 3 ? 60 + i * 120 : 950 + (i - 3) * 52);

      const control = document.createElement('button');
      control.textContent = 'Enable';
      if (i === 6) control.setAttribute('role', 'switch');
      control.getBoundingClientRect = row.getBoundingClientRect;
      row.appendChild(control);
      list.appendChild(row);
    }

    const result = inPageDOMPruner({ virtualizeViewport: true, viewportThreshold: 800 });

    expect(result.indexedElements.some((el) => el.role === 'switch')).toBe(true);
    expect(result.virtualizedCount).toBeGreaterThan(0);
  });

  it('does not fold a row whose link action differs despite identical visible text', () => {
    const list = document.createElement('div');
    list.id = 'link-list';
    document.body.appendChild(list);

    for (let i = 0; i < 8; i++) {
      const row = document.createElement('div');
      row.className = 'link-row';
      row.getBoundingClientRect = () => rowRect(i < 3 ? 60 + i * 120 : 950 + (i - 3) * 52);

      const link = document.createElement('a');
      link.textContent = 'Open';
      link.setAttribute('href', i === 5 ? '/archive' : '/open');
      link.getBoundingClientRect = row.getBoundingClientRect;
      row.appendChild(link);
      list.appendChild(row);
    }

    const result = inPageDOMPruner({ virtualizeViewport: true, viewportThreshold: 800 });

    expect(result.indexedElements.some((el) => el.attributes.href === '/archive')).toBe(true);
    expect(result.virtualizedCount).toBeGreaterThan(0);
  });
});
