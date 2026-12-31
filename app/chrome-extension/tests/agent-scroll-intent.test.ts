import { describe, expect, it, vi } from 'vitest';
import { createScrollIntent, scrollThreshold } from '../utils/agent-scroll-intent';
import { buildEdgeField } from '../utils/agent-light-field';

describe('agent cursor scroll intent', () => {
  it('uses net page displacement, never wheel ticks, direction changes or expired input', () => {
    const scroll = createScrollIntent();
    const root = document.createElement('div');
    scroll.arm([], root, 20);
    root.scrollTop = 148;
    expect(scroll.reached(root, 'auto', 60, 800)).toBe(false);
    scroll.arm([], root, 100);
    root.scrollTop = 2;
    expect(scroll.reached(root, 'auto', 150, 800)).toBe(false);
    root.scrollTop = 315;
    expect(scroll.reached(root, 'auto', 310, 800)).toBe(true);
    root.scrollTop = 745;
    expect(scroll.reached(root, 'auto', 320, 800)).toBe(false);
    scroll.arm([], root, 550);
    root.scrollTop = 0;
    expect(scroll.reached(root, 'auto', 1200, 800)).toBe(false);
  });

  it('measures from the last rendered position when a passive wheel arrives after compositor scrolling', () => {
    const intent = createScrollIntent();
    const root = document.createElement('div');
    root.scrollTop = 260;
    intent.sample(root);
    root.scrollTop = 320;
    intent.arm([root], root, 50, true);
    expect(intent.reached(root, 'auto', 52, 740)).toBe(false);
    root.scrollTop = 815;
    intent.arm([root], root, 950, true);
    expect(intent.reached(root, 'auto', 951, 740)).toBe(true);
    root.scrollTop = 1300;
    expect(intent.reached(root, 'always', 1010, 740)).toBe(false);
    root.scrollTop = 1298;
    intent.arm([root], root, 1020, true);
    expect(intent.reached(root, 'always', 1021, 740)).toBe(false);
    root.scrollTop = 1180;
    expect(intent.reached(root, 'always', 1030, 740)).toBe(true);
  });

  it('does not charge unrelated page movement to a tiny wheel event', () => {
    const root = document.createElement('div');
    const intent = createScrollIntent();
    intent.sample(root);
    intent.arm([root], root, 10, true, 12);
    root.scrollTop = 12;
    expect(intent.reached(root, 'auto', 20, 740)).toBe(false);
    root.scrollTop = 492;
    expect(intent.reached(root, 'auto', 80, 740)).toBe(false);
    for (let index = 0; index < 4; index++) {
      intent.arm([root], root, 260 + index * 70, true, 80);
      root.scrollTop += 80;
      expect(intent.reached(root, 'auto', 270 + index * 70, 740)).toBe(index === 3);
    }
  });

  it('requires the same scroll path, accounts for nested panels and yields earlier in always mode', () => {
    const scroll = createScrollIntent();
    const panel = document.createElement('div');
    Object.defineProperty(panel, 'clientHeight', { value: 500 });
    const unrelated = document.createElement('div');
    scroll.arm([panel], document.documentElement, 20);
    unrelated.scrollTop = 1000;
    expect(scroll.reached(unrelated, 'auto', 100, 800)).toBe(false);
    panel.scrollTop = 65;
    expect(scroll.reached(panel, 'auto', 120, 800)).toBe(false);
    expect(scroll.reached(panel, 'always', 120, 800)).toBe(true);
    expect(scrollThreshold('off', 1000)).toBe(Infinity);
    expect(scrollThreshold('auto', 4000)).toBe(420);
    expect(scrollThreshold('auto', 300)).toBe(150);
  });

  it('batches light points, leaves the centre clear and bounds large viewport work', () => {
    const context = {
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
    };
    const field = buildEdgeField(1920, 1080);
    field.draw(context as unknown as CanvasRenderingContext2D, 1.5, 0.94);
    expect(context.arc.mock.calls.length).toBeGreaterThan(1000);
    expect(context.fill.mock.calls.length).toBeLessThan(34);
    expect(
      context.arc.mock.calls.some(
        ([left, top]) => left > 120 && left < 1800 && top > 110 && top < 970,
      ),
    ).toBe(false);
    expect(buildEdgeField(7680, 4320).pointCount).toBeLessThan(5000);
    expect(buildEdgeField(1, 1).pointCount).toBe(0);
  });
});
