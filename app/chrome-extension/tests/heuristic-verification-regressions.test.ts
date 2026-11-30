import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getIsolatedIndexMap,
  inPageExtractDropdownOptions,
  inPageFillIndex,
  inPageFindSmartScrollTarget,
  inPagePerformSmartScroll,
  inPageScrollUntilFound,
  inPageSelectCustomCombobox,
  inPageVerifyInputCommitment,
} from '../entrypoints/background/tools/browser/dom-indexer';
import { inPageWaitForDOMSettle, waitForPageSettle } from '../utils/action-watchdog';
import * as inPageEngine from '../entrypoints/background/tools/browser/in-page-engine';
import { smartScrollTool } from '../entrypoints/background/tools/browser/smart-scroll';
import * as raceCdpModule from '../utils/race-cdp';
import { cdpSessionManager } from '../utils/cdp-session-manager';

function sizeElement(el: HTMLElement, rect: Partial<DOMRect>) {
  el.getBoundingClientRect = () =>
    ({
      x: rect.left ?? 0,
      y: rect.top ?? 0,
      left: rect.left ?? 0,
      top: rect.top ?? 0,
      right: rect.right ?? (rect.left ?? 0) + (rect.width ?? 0),
      bottom: rect.bottom ?? (rect.top ?? 0) + (rect.height ?? 0),
      width: rect.width ?? 0,
      height: rect.height ?? 0,
      toJSON: () => ({}),
    }) as DOMRect;
}

function defineScrollMetrics(
  el: HTMLElement,
  metrics: { scrollTop?: number; scrollHeight: number; clientHeight: number },
) {
  let scrollTop = metrics.scrollTop ?? 0;
  Object.defineProperty(el, 'scrollTop', {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => {
      scrollTop = value;
    },
  });
  Object.defineProperty(el, 'scrollHeight', { configurable: true, value: metrics.scrollHeight });
  Object.defineProperty(el, 'clientHeight', { configurable: true, value: metrics.clientHeight });
  el.scrollBy = ((options: ScrollToOptions) => {
    scrollTop = Math.min(
      Math.max(0, scrollTop + Number(options.top || 0)),
      Math.max(0, metrics.scrollHeight - metrics.clientHeight),
    );
  }) as typeof el.scrollBy;
}

describe('Dropdown option ownership and selection verification', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    getIsolatedIndexMap().clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
    getIsolatedIndexMap().clear();
  });

  it('clicks a closed trigger once and waits for the owned popup instead of double-clicking', async () => {
    const trigger = document.createElement('button');
    trigger.id = 'picker';
    trigger.setAttribute('role', 'combobox');
    trigger.setAttribute('aria-expanded', 'false');
    trigger.setAttribute('aria-controls', 'picker-list');
    const list = document.createElement('div');
    list.id = 'picker-list';
    list.setAttribute('role', 'listbox');
    list.hidden = true;
    const first = document.createElement('div');
    first.setAttribute('role', 'option');
    first.textContent = 'Alpha';
    const second = document.createElement('div');
    second.setAttribute('role', 'option');
    second.textContent = 'Beta';
    list.append(first, second);
    document.body.append(trigger, list);

    let clickCount = 0;
    trigger.addEventListener('click', () => {
      clickCount++;
      const expanded = trigger.getAttribute('aria-expanded') === 'true';
      trigger.setAttribute('aria-expanded', expanded ? 'false' : 'true');
      list.hidden = expanded;
    });

    const result = await inPageExtractDropdownOptions(undefined, '#picker');

    expect(clickCount).toBe(1);
    expect(result).toMatchObject({ success: true, opened: true });
    expect(result.options.map((option) => option.text)).toEqual(['Alpha', 'Beta']);
  });

  it('never treats inactive, unchecked, unselected, or deselected classes as selected', async () => {
    const trigger = document.createElement('button');
    trigger.id = 'state-picker';
    trigger.setAttribute('role', 'combobox');
    trigger.setAttribute('aria-expanded', 'true');
    trigger.setAttribute('aria-controls', 'state-list');
    const list = document.createElement('div');
    list.id = 'state-list';
    list.setAttribute('role', 'listbox');
    const states = [
      ['option inactive', false],
      ['option unchecked', false],
      ['option not-selected', false],
      ['option deselected', false],
      ['option is-selected', true],
    ] as const;
    for (const [className, selected] of states) {
      const option = document.createElement('div');
      option.setAttribute('role', 'option');
      option.className = className;
      option.textContent = `${className}:${selected}`;
      list.appendChild(option);
    }
    const ariaSelected = document.createElement('div');
    ariaSelected.setAttribute('role', 'option');
    ariaSelected.setAttribute('aria-selected', 'true');
    ariaSelected.textContent = 'aria-selected';
    list.appendChild(ariaSelected);
    document.body.append(trigger, list);

    const result = await inPageExtractDropdownOptions(undefined, '#state-picker');

    expect(result.success).toBe(true);
    expect(result.options.map((option) => option.selected)).toEqual([
      false,
      false,
      false,
      false,
      true,
      true,
    ]);
  });

  it('ignores a hidden unrelated listbox and uses a newly mounted visible popup', async () => {
    const trigger = document.createElement('button');
    trigger.id = 'fresh-trigger';
    trigger.setAttribute('role', 'combobox');
    trigger.setAttribute('aria-expanded', 'false');
    const hidden = document.createElement('div');
    hidden.setAttribute('role', 'listbox');
    hidden.style.display = 'none';
    const hiddenOption = document.createElement('div');
    hiddenOption.setAttribute('role', 'option');
    hiddenOption.textContent = 'Unrelated Hidden';
    hidden.appendChild(hiddenOption);
    document.body.append(trigger, hidden);

    trigger.addEventListener('click', () => {
      trigger.setAttribute('aria-expanded', 'true');
      const popup = document.createElement('div');
      popup.setAttribute('role', 'listbox');
      const option = document.createElement('div');
      option.setAttribute('role', 'option');
      option.textContent = 'Mounted Choice';
      popup.appendChild(option);
      document.body.appendChild(popup);
    });

    const result = await inPageExtractDropdownOptions(undefined, '#fresh-trigger');

    expect(result.success).toBe(true);
    expect(result.options.map((option) => option.text)).toEqual(['Mounted Choice']);
  });

  it('reports an ambiguous selector instead of reading the first match', async () => {
    for (let i = 0; i < 2; i++) {
      const trigger = document.createElement('button');
      trigger.className = 'duplicate-trigger';
      trigger.setAttribute('role', 'combobox');
      trigger.setAttribute('aria-expanded', 'true');
      document.body.appendChild(trigger);
    }

    const result = await inPageExtractDropdownOptions(undefined, '.duplicate-trigger');

    expect(result).toMatchObject({ success: false, ambiguous: true });
    expect(result.error).toContain('matched 2 elements');
  });

  it('rejects duplicate exact custom options without clicking either one', async () => {
    const combo = document.createElement('div');
    combo.setAttribute('role', 'combobox');
    combo.setAttribute('aria-expanded', 'true');
    combo.setAttribute('aria-controls', 'duplicate-list');
    const list = document.createElement('div');
    list.id = 'duplicate-list';
    list.setAttribute('role', 'listbox');
    const clicks: string[] = [];
    for (const value of ['a', 'b']) {
      const option = document.createElement('div');
      option.setAttribute('role', 'option');
      option.setAttribute('data-value', value);
      option.textContent = 'Same';
      option.addEventListener('click', () => clicks.push(value));
      list.appendChild(option);
    }
    document.body.append(combo, list);
    getIsolatedIndexMap().set(1, combo);

    const result = await inPageSelectCustomCombobox(1, undefined, 'Same');

    expect(result).toMatchObject({ success: false, committed: false });
    expect(result.error).toContain('Ambiguous exact option');
    expect(clicks).toEqual([]);
  });

  it('does not claim a custom combobox commitment when the click changes nothing', async () => {
    const combo = document.createElement('div');
    combo.setAttribute('role', 'combobox');
    combo.setAttribute('aria-expanded', 'true');
    combo.setAttribute('aria-controls', 'noop-list');
    const list = document.createElement('div');
    list.id = 'noop-list';
    list.setAttribute('role', 'listbox');
    const option = document.createElement('div');
    option.setAttribute('role', 'option');
    option.textContent = 'No Change';
    list.appendChild(option);
    document.body.append(combo, list);
    getIsolatedIndexMap().set(2, combo);

    const result = await inPageSelectCustomCombobox(2, undefined, 'No Change');

    expect(result).toMatchObject({ success: false, committed: false });
    expect(result.error).toContain('no post-click commitment');
  });

  it.each(['focus only', 'different value', 'replacement', 'microtask rollback'])(
    'does not report a committed custom option after %s',
    async (behavior) => {
      document.body.innerHTML = `
        <button id="choice-trigger" role="combobox" aria-controls="choice-list" aria-expanded="true">Before</button>
        <div id="choice-list" role="listbox"><div id="choice-option" role="option">After</div></div>
      `;
      const combo = document.getElementById('choice-trigger')!;
      const option = document.getElementById('choice-option')!;
      const clicked = vi.fn(() => {
        combo.setAttribute('aria-expanded', 'false');
        switch (behavior) {
          case 'focus only':
            combo.setAttribute('aria-activedescendant', option.id);
            break;
          case 'different value':
            combo.textContent = 'Different';
            break;
          case 'replacement': {
            combo.textContent = 'After';
            const replacement = combo.cloneNode(true);
            replacement.textContent = 'Before';
            combo.replaceWith(replacement);
            break;
          }
          case 'microtask rollback':
            combo.textContent = 'After';
            queueMicrotask(() => (combo.textContent = 'Before'));
            break;
        }
      });
      option.addEventListener('click', clicked);

      const result = await inPageSelectCustomCombobox(undefined, '#choice-trigger', 'After');

      expect(result).toMatchObject({ success: false, committed: false, status: 'unknown' });
      expect(clicked).toHaveBeenCalledTimes(1);
    },
  );
});

describe('Exact value and strict boolean verification', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    getIsolatedIndexMap().clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
    getIsolatedIndexMap().clear();
  });

  it('keeps signs, decimal points, hyphens, and words exact for text and number inputs', () => {
    const text = document.createElement('input');
    text.value = '-5';
    const number = document.createElement('input');
    number.type = 'number';
    number.value = '1.2';
    const code = document.createElement('input');
    code.value = 'AB-12';
    const sentence = document.createElement('input');
    sentence.value = 'Not available';
    document.body.append(text, number, code, sentence);
    getIsolatedIndexMap().set(1, text);
    getIsolatedIndexMap().set(2, number);
    getIsolatedIndexMap().set(3, code);
    getIsolatedIndexMap().set(4, sentence);

    expect(inPageVerifyInputCommitment(1, '5').committed).toBe(false);
    expect(inPageVerifyInputCommitment(2, '12').committed).toBe(false);
    expect(inPageVerifyInputCommitment(3, 'AB12').committed).toBe(false);
    expect(inPageVerifyInputCommitment(4, 'available').committed).toBe(false);
    expect(inPageVerifyInputCommitment(1, '-5').committed).toBe(true);
    expect(inPageVerifyInputCommitment(2, '1.2').committed).toBe(true);
  });

  it('allows digit/sign formatting only for explicit telephone or masked inputs', () => {
    const tel = document.createElement('input');
    tel.type = 'tel';
    tel.value = '(555) 123-4567';
    const masked = document.createElement('input');
    masked.setAttribute('inputmode', 'numeric');
    masked.value = '555-123-4567';
    document.body.append(tel, masked);
    getIsolatedIndexMap().set(1, tel);
    getIsolatedIndexMap().set(2, masked);

    expect(inPageVerifyInputCommitment(1, '5551234567').committed).toBe(true);
    expect(inPageVerifyInputCommitment(2, '5551234567').committed).toBe(true);

    tel.value = '-5551234567';
    expect(inPageVerifyInputCommitment(1, '5551234567').committed).toBe(false);
  });

  it('parses checkboxes case-insensitively but rejects unknown strings', () => {
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = true;
    document.body.appendChild(checkbox);
    getIsolatedIndexMap().set(1, checkbox);

    expect(inPageVerifyInputCommitment(1, 'TRUE').committed).toBe(true);
    expect(inPageVerifyInputCommitment(1, 'False').committed).toBe(false);
    expect(inPageVerifyInputCommitment(1, 'maybe').committed).toBe(false);
    expect(inPageVerifyInputCommitment(1, 'maybe').diagnostics).toContain('Invalid checkbox');

    const fill = inPageFillIndex(1, 'maybe', true);
    expect(fill).toMatchObject({ success: false });
    expect(fill.error).toContain('Invalid checkbox value');
    expect(checkbox.checked).toBe(true);
  });

  it('rejects duplicate native select labels instead of choosing the first option', () => {
    const select = document.createElement('select');
    select.append(new Option('Same', 'a'), new Option('Same', 'b'));
    document.body.appendChild(select);
    getIsolatedIndexMap().set(1, select);

    const result = inPageFillIndex(1, 'Same', true);

    expect(result).toMatchObject({ success: false });
    expect(result.error).toContain('Ambiguous select option');
    expect(select.value).toBe('a');
  });
});

describe('Multiline editing avoids synthetic Enter handlers', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    getIsolatedIndexMap().clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
    getIsolatedIndexMap().clear();
  });

  it.each([false, true])(
    'dispatches Enter only when pressEnter was explicitly requested (pressEnter=%s)',
    (pressEnter) => {
      const form = document.createElement('form');
      const editor = document.createElement('div');
      editor.setAttribute('contenteditable', 'true');
      form.appendChild(editor);
      document.body.appendChild(form);
      getIsolatedIndexMap().set(1, editor);
      let keydownEnters = 0;
      form.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') keydownEnters++;
      });

      const result = inPageFillIndex(1, 'first\nsecond', true, pressEnter);

      expect(result.success).toBe(true);
      expect(editor.textContent).toContain('first');
      expect(editor.textContent).toContain('second');
      expect(keydownEnters).toBe(pressEnter ? 1 : 0);
    },
  );
});

describe('Smart scroll geometry and observed deltas', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('keeps the dispatch point inside a container clipped to y=0..60', () => {
    const scroller = document.createElement('div');
    scroller.id = 'top-strip';
    scroller.style.overflowY = 'auto';
    sizeElement(scroller, { left: 0, top: 0, right: 600, bottom: 60, width: 600, height: 60 });
    defineScrollMetrics(scroller, { scrollHeight: 600, clientHeight: 60 });
    document.body.appendChild(scroller);

    const target = inPageFindSmartScrollTarget({
      selector: '#top-strip',
      direction: 'down',
    });

    expect(target.found).toBe(true);
    expect(target.isWindow).toBe(false);
    expect(target.y).toBeGreaterThanOrEqual(0);
    expect(target.y).toBeLessThan(60);
  });

  it('rejects a dispatch point that lands on an overlying fixed bar', () => {
    const scroller = document.createElement('div');
    scroller.id = 'covered-strip';
    scroller.style.overflowY = 'auto';
    sizeElement(scroller, { left: 0, top: 0, right: 600, bottom: 60, width: 600, height: 60 });
    defineScrollMetrics(scroller, { scrollHeight: 600, clientHeight: 60 });
    const fixedBar = document.createElement('div');
    fixedBar.id = 'fixed-bar';
    document.body.append(scroller, fixedBar);
    Object.defineProperty(document, 'elementsFromPoint', {
      configurable: true,
      value: () => [fixedBar],
    });

    try {
      const target = inPageFindSmartScrollTarget({
        selector: '#covered-strip',
        direction: 'down',
      });
      expect(target.found).toBe(false);
      expect(target.reason).toContain('visible_dispatch_point');
    } finally {
      Reflect.deleteProperty(document, 'elementsFromPoint');
    }
  });

  it('reports the actual zero delta when the container is already at the edge', () => {
    const scroller = document.createElement('div');
    scroller.id = 'edge-scroller';
    scroller.style.overflowY = 'auto';
    sizeElement(scroller, { left: 10, top: 100, right: 610, bottom: 300, width: 600, height: 200 });
    defineScrollMetrics(scroller, { scrollTop: 400, scrollHeight: 600, clientHeight: 200 });
    document.body.appendChild(scroller);

    const result = inPagePerformSmartScroll(false, '#edge-scroller', 0, 120, false);

    expect(result.success).toBe(true);
    expect(result.scrolledPixels).toBe(0);
    expect(result.scrollDeltaY).toBe(0);
    expect(result.atEdge).toBe(true);
  });

  it('uses real scroll bounds for explicit bottom and top commands', () => {
    const scroller = document.createElement('div');
    scroller.id = 'bounds-scroller';
    scroller.style.overflowY = 'auto';
    sizeElement(scroller, { left: 10, top: 100, right: 610, bottom: 300, width: 600, height: 200 });
    defineScrollMetrics(scroller, { scrollTop: 0, scrollHeight: 620, clientHeight: 200 });
    document.body.appendChild(scroller);

    const bottom = inPagePerformSmartScroll(false, '#bounds-scroller', 0, 1_000_000_000, false);
    expect(bottom.newScrollTop).toBe(420);
    expect(bottom.scrolledPixels).toBe(420);

    const top = inPagePerformSmartScroll(false, '#bounds-scroller', 0, -1_000_000_000, false);
    expect(top.newScrollTop).toBe(0);
    expect(top.scrolledPixels).toBe(420);
  });

  it('fails explicitly for a missing selector instead of scrolling the window', () => {
    const windowScroll = vi.spyOn(window, 'scrollBy').mockImplementation(() => {});

    const result = inPagePerformSmartScroll(false, '#does-not-exist', 0, 200, false);

    expect(result.success).toBe(false);
    expect(result.error).toContain('refusing to scroll window');
    expect(windowScroll).not.toHaveBeenCalled();
  });

  it('does not fall back to window when an explicit target cannot scroll', () => {
    const plain = document.createElement('div');
    plain.id = 'plain-target';
    sizeElement(plain, { left: 10, top: 10, right: 200, bottom: 80, width: 190, height: 70 });
    document.body.appendChild(plain);

    const target = inPageFindSmartScrollTarget({
      selector: '#plain-target',
      direction: 'down',
    });

    expect(target.found).toBe(false);
    expect(target.reason).toContain('explicit_scroll_target');
  });
});

describe('Container-scoped scroll-until-found', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('never matches a target outside the requested container', async () => {
    const container = document.createElement('div');
    container.id = 'scope';
    container.style.overflowY = 'auto';
    sizeElement(container, { left: 0, top: 0, right: 300, bottom: 200, width: 300, height: 200 });
    defineScrollMetrics(container, { scrollHeight: 400, clientHeight: 200 });
    const inside = document.createElement('div');
    inside.textContent = 'Inside Only';
    container.appendChild(inside);
    const outside = document.createElement('button');
    outside.textContent = 'Outside Target';
    document.body.append(container, outside);

    const result = await inPageScrollUntilFound({
      query: 'Outside Target',
      containerSelector: '#scope',
      maxSteps: 1,
      stepPx: 40,
      settleMs: 50,
    });

    expect(result.found).toBe(false);
  });

  it('fails clearly when the requested container does not exist', async () => {
    const result = await inPageScrollUntilFound({
      query: 'Anything',
      containerSelector: '#missing-container',
      maxSteps: 1,
    });

    expect(result.found).toBe(false);
    expect(result.reason).toBe('container_not_found');
    expect(result.message).toContain('matched no element');
  });

  it('reports the real remaining distance and atEdge instead of a requested step', async () => {
    const container = document.createElement('div');
    container.id = 'short-tail';
    container.style.overflowY = 'auto';
    sizeElement(container, { left: 0, top: 0, right: 300, bottom: 100, width: 300, height: 100 });
    defineScrollMetrics(container, { scrollTop: 0, scrollHeight: 108, clientHeight: 100 });
    document.body.appendChild(container);

    const result = await inPageScrollUntilFound({
      query: 'Never Present',
      containerSelector: '#short-tail',
      maxSteps: 4,
      settleMs: 50,
    });

    expect(result.found).toBe(false);
    expect(result.scrolledPx).toBe(8);
    expect(result.atEdge).toBe(true);
    expect(result.reason).toBe('at_edge');
  });
});

describe('Watchdog uncertainty propagation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns settled:false and unknown:true when the observer cannot be installed', async () => {
    const original = (globalThis as any).MutationObserver;
    (globalThis as any).MutationObserver = class {
      constructor() {
        throw new Error('observer unavailable');
      }
    };
    try {
      const result = await inPageWaitForDOMSettle(200, 20);
      expect(result.settled).toBe(false);
      expect(result.unknown).toBe(true);
      expect(result.error).toContain('observer unavailable');
    } finally {
      (globalThis as any).MutationObserver = original;
    }
  });

  it('does not settle autocomplete on a pre-existing unrelated option', async () => {
    const input = document.createElement('input');
    input.setAttribute('role', 'combobox');
    document.body.appendChild(input);
    const list = document.createElement('div');
    list.setAttribute('role', 'listbox');
    const option = document.createElement('div');
    option.setAttribute('role', 'option');
    option.textContent = 'Unrelated Existing';
    list.appendChild(option);
    document.body.appendChild(list);
    sizeElement(option, { left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20 });
    getIsolatedIndexMap().set(1, input);

    const result = await inPageWaitForDOMSettle({
      action: { kind: 'fill', node: 1, role: 'combobox' },
      timeoutMs: 200,
    });

    expect(result.settled).toBe(false);
    expect(result.unknown).toBe(true);
  });

  it('propagates an executeInPage failure as an unknown settle state', async () => {
    vi.spyOn(inPageEngine, 'executeInPage').mockRejectedValue(new Error('frame was detached'));

    const result = await waitForPageSettle(123, { hasActiveRequests: false, timeoutMs: 200 });

    expect(result.settled).toBe(false);
    expect(result.unknown).toBe(true);
    expect(result.error).toContain('frame was detached');
  });
});

describe('SmartScrollTool outer edge jump and observed delta receipts', () => {
  const tabId = 9751;

  beforeEach(() => {
    (smartScrollTool as any).resolveAffinityTab = vi.fn().mockResolvedValue({ id: tabId });
    (globalThis as any).chrome = {
      tabs: {
        get: vi.fn().mockResolvedValue({ id: tabId, active: true }),
      },
    };
    vi.spyOn(cdpSessionManager, 'withSession').mockImplementation(
      async (_tabId: number, _purpose: string, fn: any) => fn(),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('routes direction=bottom toEdge=true directly to in-page bounds scroll without CDP wheel', async () => {
    const raceSpy = vi.spyOn(raceCdpModule, 'raceCdp').mockResolvedValue({});
    let findCalls = 0;
    vi.spyOn(inPageEngine, 'executeInPage').mockImplementation(
      async (_target: any, fnName: string) => {
        if (fnName === 'inPageFindSmartScrollTarget') {
          findCalls++;
          const scrollTop = findCalls === 1 ? 100 : 800;
          return [
            {
              result: {
                found: true,
                isWindow: false,
                tagName: 'div',
                selector: '#feed',
                x: 200,
                y: 200,
                width: 400,
                height: 400,
                scrollTop,
                scrollLeft: 0,
                scrollHeight: 1200,
                scrollWidth: 400,
                clientHeight: 400,
                clientWidth: 400,
                canScrollDown: scrollTop < 800,
                canScrollUp: scrollTop > 0,
                canScrollRight: false,
                canScrollLeft: false,
                atEdge: scrollTop >= 800,
              },
            },
          ] as any;
        }
        if (fnName === 'inPagePerformSmartScroll') {
          return [
            {
              result: {
                success: true,
                newScrollTop: 800,
                newScrollLeft: 0,
                scrollDeltaX: 0,
                scrollDeltaY: 700,
                scrolledPixels: 700,
                canScrollDown: false,
                canScrollUp: true,
                atEdge: true,
              },
            },
          ] as any;
        }
        return [] as any;
      },
    );

    const res = await smartScrollTool.execute({
      tabId,
      selector: '#feed',
      direction: 'bottom',
      toEdge: true,
      waitForSettle: false,
    });

    expect(res.isError).toBe(false);
    expect(raceSpy).not.toHaveBeenCalled();
    const payload = JSON.parse((res.content[0] as any).text);
    expect(payload.direction).toBe('bottom');
    expect(payload.toEdge).toBe(true);
    expect(payload.scrolledPixels).toBe(700);
    expect(payload.scrollDeltaY).toBe(700);
    expect(payload.atEdge).toBe(true);
    expect(payload.interaction.verification.status).toBe('verified');
  });

  it('reports actual observed scrolledPixels instead of requested amount when clamped at edge', async () => {
    vi.spyOn(raceCdpModule, 'raceCdp').mockResolvedValue({});
    let findCalls = 0;
    vi.spyOn(inPageEngine, 'executeInPage').mockImplementation(
      async (_target: any, fnName: string) => {
        if (fnName === 'inPageFindSmartScrollTarget') {
          findCalls++;
          const scrollTop = findCalls === 1 ? 680 : 800;
          return [
            {
              result: {
                found: true,
                isWindow: false,
                tagName: 'div',
                selector: '#feed',
                x: 200,
                y: 200,
                width: 400,
                height: 400,
                scrollTop,
                scrollLeft: 0,
                scrollHeight: 1200,
                scrollWidth: 400,
                clientHeight: 400,
                clientWidth: 400,
                canScrollDown: scrollTop < 800,
                canScrollUp: true,
                canScrollRight: false,
                canScrollLeft: false,
                atEdge: scrollTop >= 800,
              },
            },
          ] as any;
        }
        return [] as any;
      },
    );

    const res = await smartScrollTool.execute({
      tabId,
      selector: '#feed',
      direction: 'down',
      amount: 500,
      smooth: false,
      waitForSettle: false,
    });

    expect(res.isError).toBe(false);
    const payload = JSON.parse((res.content[0] as any).text);
    expect(payload.requestedPixels).toBe(500);
    expect(payload.scrolledPixels).toBe(120);
    expect(payload.scrollDeltaY).toBe(120);
    expect(payload.atEdge).toBe(true);
  });

  it('fails closed when in-page scroll reports a missing target container', async () => {
    vi.spyOn(inPageEngine, 'executeInPage').mockImplementation(
      async (_target: any, fnName: string) => {
        if (fnName === 'inPageFindSmartScrollTarget') {
          return [
            {
              result: {
                found: true,
                isWindow: false,
                tagName: 'div',
                selector: '#vanished',
                x: 200,
                y: 200,
                width: 400,
                height: 400,
                scrollTop: 0,
                scrollLeft: 0,
                scrollHeight: 1200,
                scrollWidth: 400,
                clientHeight: 400,
                clientWidth: 400,
                canScrollDown: true,
                canScrollUp: false,
                canScrollRight: false,
                canScrollLeft: false,
              },
            },
          ] as any;
        }
        if (fnName === 'inPagePerformSmartScroll') {
          return [
            {
              result: {
                success: false,
                error:
                  'Scroll target selector "#vanished" was not found; refusing to scroll window',
              },
            },
          ] as any;
        }
        return [] as any;
      },
    );

    const res = await smartScrollTool.execute({
      tabId,
      selector: '#vanished',
      direction: 'bottom',
      toEdge: true,
      waitForSettle: false,
    });

    expect(res.isError).toBe(true);
    expect((res.content[0] as any).text).toContain('refusing to scroll window');
  });

  it.each([
    { direction: 'down', observed: true, success: false, status: 'failed', verification: 'failed' },
    {
      direction: 'down',
      observed: false,
      success: false,
      status: 'unknown',
      verification: 'not_requested',
    },
    {
      direction: 'bottom',
      observed: true,
      success: true,
      status: undefined,
      verification: 'verified',
    },
  ] as const)(
    'reports the actual scroll outcome: %j',
    async ({ direction, observed, success, status, verification }) => {
      vi.spyOn(raceCdpModule, 'raceCdp').mockResolvedValue({});
      const position = {
        found: true,
        isWindow: true,
        width: 400,
        height: 400,
        scrollTop: 800,
        scrollLeft: 0,
        scrollHeight: 1200,
        clientHeight: 400,
        atEdge: true,
      };
      vi.spyOn(inPageEngine, 'executeInPage').mockImplementation(async (_target, name, args) => {
        if (name === 'inPageFindSmartScrollTarget') {
          return [
            { result: args?.[0]?.measureOnly && !observed ? { found: false } : position },
          ] as any;
        }
        return [];
      });

      const result = await smartScrollTool.execute({
        tabId,
        direction,
        smooth: false,
        waitForSettle: false,
      });
      expect(result.isError).toBe(!success);
      expect(JSON.parse(result.content[0].text as string)).toMatchObject({
        success,
        ...(status ? { status } : {}),
        ...(status === 'unknown' ? { retry: false } : {}),
        requestDispatched: true,
        scrolledPixels: 0,
        interaction: { verification: { status: verification } },
      });
    },
  );
});
