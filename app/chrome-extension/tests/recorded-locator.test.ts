import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  inPageLocateByLabel,
  inPageLocateByRole,
  inPageLocateBySelector,
  inPageLocateByText,
  inPageRecordLocator,
} from '../entrypoints/background/tools/browser/dom-indexer';
import {
  getIsolatedIndexMap,
  indexElement,
} from '../entrypoints/background/tools/browser/dom-indexer/index-state';

function fixture(markup: string): Element[] {
  document.body.innerHTML = markup;
  const elements = Array.from(document.body.querySelectorAll('*'));
  for (const element of elements) visible(element);
  return elements;
}

function visible(element: Element) {
  vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(new DOMRect(4, 5, 20, 10));
}

describe('recorded semantic locators', () => {
  beforeEach(() => {
    vi.spyOn(performance, 'now').mockReturnValue(0);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = '';
    getIsolatedIndexMap().clear();
  });

  it('prefers an exact accessible role/name and leaves the page and refs untouched', () => {
    const [target, other] = fixture(
      '<button id="commit-form" aria-label="Save changes"></button><button>Save</button>',
    );
    const ref = indexElement(target);
    const otherRef = indexElement(other);
    const scroll = vi.fn();
    Object.defineProperty(target, 'scrollIntoView', { value: scroll });
    const markup = document.body.innerHTML;
    const entries = [...getIsolatedIndexMap()];
    const locator = inPageRecordLocator(ref);

    expect(locator).toEqual({ role: 'button', text: 'Save changes', exact: true });
    expect([...getIsolatedIndexMap()]).toEqual(entries);
    expect(document.body.innerHTML).toBe(markup);
    expect(scroll).not.toHaveBeenCalled();
    expect(inPageLocateByRole('button', { name: locator?.text, exact: true })).toMatchObject({
      index: ref,
    });
    expect(getIsolatedIndexMap().has(otherRef)).toBe(true);
  });

  it('uses a unique label for a custom element outside the role lookup', () => {
    const [target] = fixture('<div aria-label="Open details"></div>');
    const ref = indexElement(target);
    const locator = inPageRecordLocator(ref);
    expect(locator).toEqual({ label: 'Open details', exact: true });
    expect(inPageLocateByLabel(locator!.label!, { exact: true })).toMatchObject({ index: ref });
  });

  it('falls back to a unique stable test ID when the role is ambiguous across shadow roots', () => {
    const [target, host] = fixture(
      '<button id="radix-save" data-testid="save-primary">Save</button><aside></aside>',
    );
    const root = host.attachShadow({ mode: 'open' });
    const duplicate = document.createElement('button');
    duplicate.textContent = 'Save';
    visible(duplicate);
    root.append(duplicate);
    const ref = indexElement(target);
    const locator = inPageRecordLocator(ref);

    expect(locator).toEqual({ selector: '[data-testid="save-primary"]' });
    expect(inPageLocateBySelector(locator!.selector!)).toMatchObject({ index: ref });
  });

  it('falls back to exact rendered text and rejects a detached or ambiguous match', () => {
    const [target, duplicate] = fixture(
      '<div data-action="show-details">Show details</div><div hidden>Show details</div>',
    );
    const ref = indexElement(target);
    const locator = inPageRecordLocator(ref);
    expect(locator).toEqual({ text: 'Show details', exact: true });
    expect(inPageLocateByText(locator!.text!, { mode: 'text', exact: true })).toMatchObject({
      index: ref,
    });
    duplicate.removeAttribute('hidden');
    expect(inPageRecordLocator(ref)).toBeUndefined();
    target.remove();
    expect(inPageRecordLocator(ref)).toBeUndefined();
  });

  it('prefers a selector that is also unique among hidden duplicates', () => {
    const [target] = fixture('<input id="search" name="site-search"><input id="search" hidden>');
    expect(inPageRecordLocator(indexElement(target))).toEqual({ selector: '[name="site-search"]' });
  });

  it('leaves form contents and unstable identifiers out of the locator', () => {
    const [editor, input, token] = fixture(
      '<div role="textbox" contenteditable id="radix-123">Private draft</div>' +
        '<input type="submit" value="Private value">' +
        '<button>Bearer demo-token-value</button>',
    );
    expect(inPageRecordLocator(indexElement(editor))).toBeUndefined();
    expect(inPageRecordLocator(indexElement(input))).toBeUndefined();
    expect(inPageRecordLocator(indexElement(token))).toBeUndefined();
  });

  it('skips a document exceeding its bounded scan even if an early target matches', () => {
    const [target] = fixture('<button>Save</button>');
    const extra = document.createElement('div');
    extra.innerHTML = '<span></span>'.repeat(4_100);
    document.body.append(extra);
    expect(inPageRecordLocator(indexElement(target))).toBeUndefined();
  });

  it('does not keep a locator when its time budget expires', () => {
    const [target] = fixture('<button>Save</button>');
    vi.mocked(performance.now).mockReturnValue(100).mockReturnValueOnce(0);
    expect(inPageRecordLocator(indexElement(target))).toBeUndefined();
  });

  it('keeps script data outside the rendered text budget', () => {
    const [target, script] = fixture(
      '<button>Save</button><script type="application/json"></script>',
    );
    script.textContent = 'x'.repeat(70_000);
    expect(inPageRecordLocator(indexElement(target))).toEqual({
      role: 'button',
      text: 'Save',
      exact: true,
    });
  });
});
