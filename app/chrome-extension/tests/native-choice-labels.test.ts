import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getIsolatedIndexMap,
  inPageDOMPruner,
  inPageFillIndex,
  inPageInteractIndex,
  inPageLocateByRole,
} from '../entrypoints/background/tools/browser/dom-indexer';
import { inPageCheckOcclusion } from '../entrypoints/background/tools/browser/fast-snapshot';

const hitTestDescriptor = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
const hitStackDescriptor = Object.getOwnPropertyDescriptor(document, 'elementsFromPoint');

function mockRect(node: Element, rect: DOMRect) {
  vi.spyOn(node, 'getBoundingClientRect').mockReturnValue(rect);
}

function mockHit(top: Element, ...rest: Element[]) {
  Object.defineProperty(document, 'elementFromPoint', {
    configurable: true,
    value: () => top,
  });
  Object.defineProperty(document, 'elementsFromPoint', {
    configurable: true,
    value: () => [top, ...rest],
  });
}

function createChoice(markup: string) {
  document.body.innerHTML = markup;
  const input = document.querySelector('input')!;
  const label = document.querySelector('label')!;
  const span = label.querySelector('span')!;
  mockRect(input, new DOMRect(20, 20, 16, 16));
  mockRect(label, new DOMRect(40, 20, 120, 24));
  mockRect(span, new DOMRect(44, 21, 100, 20));
  Object.defineProperty(input, 'checkVisibility', {
    configurable: true,
    value: (options?: { checkOpacity?: boolean }) => !options?.checkOpacity,
  });
  getIsolatedIndexMap().set(7, input);
  mockHit(span, label, document.body);
  return { input, label, span };
}

afterEach(() => {
  vi.restoreAllMocks();
  if (hitTestDescriptor) {
    Object.defineProperty(document, 'elementFromPoint', hitTestDescriptor);
  } else {
    Reflect.deleteProperty(document, 'elementFromPoint');
  }
  if (hitStackDescriptor) {
    Object.defineProperty(document, 'elementsFromPoint', hitStackDescriptor);
  } else {
    Reflect.deleteProperty(document, 'elementsFromPoint');
  }
  document.body.innerHTML = '';
  getIsolatedIndexMap().clear();
  Reflect.deleteProperty(globalThis, Symbol.for('__browser_use_index_identity__'));
});

describe('transparent native checkable controls', () => {
  it.each([
    ['radio', '<label><input type="radio" style="opacity:0"><span>Daily</span></label>'],
    [
      'checkbox',
      '<input id="daily" type="checkbox" style="opacity:0"><label for="daily"><span>Daily</span></label>',
    ],
  ])('resolves and activates a visible native label for a transparent %s', (type, markup) => {
    const { input, label } = createChoice(markup);
    const labelActivation = vi.fn();
    const inputEvents = vi.fn();
    const changeEvents = vi.fn();
    label.addEventListener('click', (event) => {
      if (event.target === label) labelActivation();
    });
    input.addEventListener('input', inputEvents);
    input.addEventListener('change', changeEvents);

    expect(inPageLocateByRole(type, 'Daily')).toMatchObject({ success: true });
    const observation = inPageDOMPruner(true, undefined, undefined, 'compact');
    const observed = observation.indexedElements.find((element) => element.tagName === 'input')!;
    expect(observed).toMatchObject({
      attributes: { type },
      safeClickPoint: { x: 100, y: 32 },
    });
    expect(
      inPageCheckOcclusion({ node: observed.index, kind: 'click', detailed: true }),
    ).toMatchObject({
      x: 100,
      y: 32,
      nativeChoice: { type, expectedChecked: true },
    });
    expect(inPageFillIndex(observed.index, 'true')).toMatchObject({
      success: true,
      committed: true,
    });
    expect(inPageFillIndex(observed.index, 'true')).toMatchObject({
      success: true,
      committed: true,
    });
    expect(input.checked).toBe(true);
    expect(labelActivation).toHaveBeenCalledTimes(1);
    expect(inputEvents).toHaveBeenCalledTimes(1);
    expect(changeEvents).toHaveBeenCalledTimes(1);
  });

  it('does not treat a nested link or a transparent overlay as a label hit', () => {
    const { input, label } = createChoice(
      '<label><input type="checkbox" style="opacity:0"><a href="#other"><span>Other action</span></a></label>',
    );
    const initial = { node: 7, kind: 'click', detailed: true as const };
    expect(inPageCheckOcclusion(initial)).toMatchObject({ reason: 'occluded' });

    const originalSpan = label.querySelector('span')!;
    label.append(originalSpan);
    const point = { x: 100, y: 32 };
    mockHit(originalSpan, label);
    expect(inPageCheckOcclusion({ ...initial, point })).toMatchObject(point);

    const overlay = document.createElement('div');
    overlay.style.opacity = '0';
    document.body.append(overlay);
    mockRect(overlay, new DOMRect(40, 20, 120, 24));
    mockHit(overlay, originalSpan, label);
    expect(inPageCheckOcclusion({ ...initial, point })).toMatchObject({ reason: 'occluded' });
    expect(inPageFillIndex(7, 'true')).toMatchObject({
      success: false,
      error: expect.stringContaining('occluded'),
    });
    expect(input.checked).toBe(false);
  });

  it('honors a label activation veto without a second activation or change', () => {
    const { input, label } = createChoice(
      '<label><input type="checkbox" style="opacity:0"><span>Daily</span></label>',
    );
    const veto = vi.fn((event: Event) => event.preventDefault());
    const change = vi.fn();
    label.addEventListener('click', veto);
    input.addEventListener('change', change);

    expect(inPageInteractIndex(7)).toMatchObject({ success: false });
    expect(input.checked).toBe(false);
    expect(veto).toHaveBeenCalledTimes(1);
    expect(change).not.toHaveBeenCalled();
  });

  it('keeps opacity-only routing isolated from hidden or disabled inputs', () => {
    const { input } = createChoice(
      '<label><input type="checkbox" style="opacity:0"><span>Daily</span></label>',
    );
    input.disabled = true;
    expect(inPageCheckOcclusion({ node: 7, kind: 'click', detailed: true })).toMatchObject({
      reason: 'disabled',
    });
    input.disabled = false;
    input.hidden = true;
    expect(inPageFillIndex(7, 'true').success).toBe(false);
    expect(input.checked).toBe(false);
  });
});

it('indexes Vuetify-style activity rows as semantic options', () => {
  document.body.innerHTML =
    '<div role="listbox"><div class="v-list-item" role="option">Activity details</div></div>';
  const listbox = document.querySelector('[role="listbox"]')!;
  const option = listbox.querySelector('[role="option"]')!;
  mockRect(listbox, new DOMRect(20, 20, 220, 80));
  mockRect(option, new DOMRect(30, 30, 200, 30));
  mockHit(option, listbox, document.body);

  const snapshot = inPageDOMPruner(true, undefined, undefined, 'compact');
  expect(snapshot.indexedElements).toEqual(
    expect.arrayContaining([expect.objectContaining({ role: 'option', text: 'Activity details' })]),
  );
});
