import { beforeEach, describe, expect, it } from 'vitest';
import {
  SnapshotCacheManager,
  isClockOrTimerNoise,
  isNoiseElement,
} from '../utils/snapshot-cache-manager';

describe('snapshot delta truthfulness', () => {
  let manager: SnapshotCacheManager;

  beforeEach(() => {
    manager = new SnapshotCacheManager();
  });

  it('reports changed appointment times on span and div elements as modified', () => {
    manager.setSnapshot(1, {
      url: 'https://example.com/schedule',
      elementCount: 2,
      elements: [
        { index: 1, tagName: 'span', text: '12:30', isInteractive: false },
        { index: 2, tagName: 'div', text: '12:30', isInteractive: false },
      ],
    });

    const diff = manager.diffWithPrevious(1, [
      { index: 1, tagName: 'span', text: '12:29', isInteractive: false },
      { index: 2, tagName: 'div', text: '12:29', isInteractive: false },
    ]);

    expect(diff.isDelta).toBe(true);
    expect(diff.unchanged).toBe(false);
    expect(diff.modified).toHaveLength(2);
    expect(diff.modified[0].diffHints.oldText).toBe('12:30');
    expect(diff.modified[1].diffHints.oldText).toBe('12:30');
  });

  it('reports appointment time changes embedded in timestamps', () => {
    manager.setSnapshot(2, {
      url: 'https://example.com/booking',
      elementCount: 1,
      elements: [{ index: 1, tagName: 'span', text: '2026-11-27T12:30', isInteractive: false }],
    });

    const diff = manager.diffWithPrevious(2, [
      { index: 1, tagName: 'span', text: '2026-11-27T13:30', isInteractive: false },
    ]);

    expect(diff.unchanged).toBe(false);
    expect(diff.modified).toHaveLength(1);
    expect(diff.modified[0].diffHints.oldText).toBe('2026-11-27T12:30');
  });

  it('reports keyboard shortcut label changes instead of filtering the element', () => {
    manager.setSnapshot(3, {
      url: 'https://example.com/editor',
      elementCount: 1,
      elements: [
        {
          index: 1,
          tagName: 'span',
          text: 'Ctrl+K',
          isInteractive: false,
          attributes: { class: 'keyboard-shortcut' },
        },
      ],
    });

    const diff = manager.diffWithPrevious(3, [
      {
        index: 1,
        tagName: 'span',
        text: 'Ctrl+Shift+K',
        isInteractive: false,
        attributes: { class: 'keyboard-shortcut' },
      },
    ]);

    expect(diff.unchanged).toBe(false);
    expect(diff.modified).toHaveLength(1);
    expect(diff.modified[0].text).toBe('Ctrl+Shift+K');
    expect(diff.modified[0].diffHints.oldText).toBe('Ctrl+K');
  });

  it('keeps genuine one-second countdown ticks unchanged', () => {
    manager.setSnapshot(4, {
      url: 'https://example.com/flash-sale',
      elementCount: 2,
      elements: [
        { index: 1, tagName: 'span', role: 'timer', text: '12:30', isInteractive: false },
        { index: 2, tagName: 'span', role: 'timer', text: '限时 05:00', isInteractive: false },
      ],
    });

    const diff = manager.diffWithPrevious(4, [
      { index: 1, tagName: 'span', role: 'timer', text: '12:29', isInteractive: false },
      { index: 2, tagName: 'span', role: 'timer', text: '限时 04:59', isInteractive: false },
    ]);

    expect(diff.unchanged).toBe(true);
    expect(diff.modified).toHaveLength(0);
  });

  it('treats whitespace-only reflow as unchanged', () => {
    manager.setSnapshot(5, {
      url: 'https://example.com/text',
      elementCount: 1,
      elements: [{ index: 1, tagName: 'p', text: 'Hello   world', isInteractive: false }],
    });

    const diff = manager.diffWithPrevious(5, [
      { index: 1, tagName: 'p', text: 'Hello world', isInteractive: false },
    ]);

    expect(diff.unchanged).toBe(true);
    expect(diff.modified).toHaveLength(0);
  });

  it('still reports case changes as modified text', () => {
    manager.setSnapshot(6, {
      url: 'https://example.com/text',
      elementCount: 1,
      elements: [{ index: 1, tagName: 'p', text: 'Hello world', isInteractive: false }],
    });

    const diff = manager.diffWithPrevious(6, [
      { index: 1, tagName: 'p', text: 'Hello World', isInteractive: false },
    ]);

    expect(diff.unchanged).toBe(false);
    expect(diff.modified).toHaveLength(1);
    expect(diff.modified[0].diffHints.oldText).toBe('Hello world');
  });

  it('distinguishes decrementing countdowns from increasing clock text', () => {
    expect(isClockOrTimerNoise('00:15:23', '00:15:22')).toBe(true);
    expect(isClockOrTimerNoise('限时 05:00', '限时 04:59')).toBe(true);
    expect(isClockOrTimerNoise('12:30', '13:30')).toBe(false);
    expect(isClockOrTimerNoise('00:15:23', '00:15:24')).toBe(false);
    expect(isClockOrTimerNoise('限时 05:00', '限时 01:00')).toBe(false);
    expect(isClockOrTimerNoise('剩余 05:00', '限时 04:59')).toBe(false);
  });

  it('still prunes ad, feed, and elevator containers but not form controls', () => {
    expect(isNoiseElement({ tagName: 'div', attributes: { class: 'ad-banner-top' } })).toBe(true);
    expect(isNoiseElement({ tagName: 'div', attributes: { class: 'feed-item' } })).toBe(true);
    expect(isNoiseElement({ tagName: 'div', attributes: { id: 'elevator-nav' } })).toBe(true);
    expect(isNoiseElement({ tagName: 'span', attributes: { class: 'keyboard-shortcut' } })).toBe(
      false,
    );
    expect(isNoiseElement({ tagName: 'input', attributes: { class: 'ad-filter' } })).toBe(false);
    expect(isNoiseElement({ tagName: 'textarea', attributes: { id: 'recommend' } })).toBe(false);
    expect(isNoiseElement({ tagName: 'select', attributes: { class: 'feed-item' } })).toBe(false);
  });
});
