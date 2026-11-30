import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  getIsolatedIndexMap,
  inPageDOMPruner,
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
