import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IndexedElement } from 'chrome-mcp-shared';
import {
  ABSTRACT_ROLES,
  STANDARD_ARIA_ROLES,
  isValidAriaRoleToken,
  parseExplicitRole,
  resolveAriaRole,
  resolveImplicitRole,
  resolveRoleFromSnapshot,
} from '../entrypoints/background/tools/browser/dom-indexer/aria-roles';
import {
  getLocatorAccessibleName,
  inPageDOMPruner,
  inPageLocateByRole,
  inPageLocateByText,
} from '../entrypoints/background/tools/browser/dom-indexer';
import { renderCompactElementLine } from '../entrypoints/background/tools/browser/dom-indexer/compact-renderer';
import {
  fastSnapshot,
  getClawFastCache,
} from '../entrypoints/background/tools/browser/fast-snapshot';

function mockVisibleRect(
  el: HTMLElement,
  rect: { top: number; left: number; width: number; height: number } = {
    top: 10,
    left: 10,
    width: 100,
    height: 30,
  },
) {
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      top: rect.top,
      left: rect.left,
      bottom: rect.top + rect.height,
      right: rect.left + rect.width,
      width: rect.width,
      height: rect.height,
      x: rect.left,
      y: rect.top,
      toJSON: () => ({}),
    }),
  });
}

function makeElement(tagName: string, attributes: Record<string, string> = {}): Element {
  const el = document.createElement(tagName);
  for (const [name, value] of Object.entries(attributes)) {
    el.setAttribute(name, value);
  }
  return el;
}

describe('ARIA role token and explicit-role parsing', () => {
  it('exposes the standard non-abstract ARIA 1.2 role set and abstract roles', () => {
    expect(STANDARD_ARIA_ROLES).toContain('button');
    expect(STANDARD_ARIA_ROLES).toContain('switch');
    expect(STANDARD_ARIA_ROLES).toContain('treeitem');
    expect(STANDARD_ARIA_ROLES).toContain('slider');
    expect(ABSTRACT_ROLES.has('widget')).toBe(true);
    expect(STANDARD_ARIA_ROLES.every((role) => !ABSTRACT_ROLES.has(role))).toBe(true);
    expect(isValidAriaRoleToken('button')).toBe(true);
    expect(isValidAriaRoleToken(' SWITCH ')).toBe(true);
    expect(isValidAriaRoleToken('widget')).toBe(false);
    expect(isValidAriaRoleToken('madeup')).toBe(false);
  });

  it('uses the first valid non-abstract explicit role token and skips invalid tokens', () => {
    expect(parseExplicitRole('foo switch')).toBe('switch');
    expect(parseExplicitRole('widget button')).toBe('button');
    expect(parseExplicitRole('foo bar')).toBeUndefined();
    expect(parseExplicitRole('  TreeItem  ')).toBe('treeitem');
    expect(parseExplicitRole('')).toBeUndefined();
    expect(parseExplicitRole(null)).toBeUndefined();
    expect(parseExplicitRole(undefined)).toBeUndefined();
  });
});

describe('implicit HTML-AAM role resolution', () => {
  it('resolves select, input, and contenteditable semantics', () => {
    expect(resolveImplicitRole(makeElement('select', { multiple: '' }))).toBe('listbox');
    expect(resolveImplicitRole(makeElement('select', { size: '4' }))).toBe('listbox');
    expect(resolveImplicitRole(makeElement('select', { size: '1' }))).toBe('combobox');
    expect(resolveImplicitRole(makeElement('select'))).toBe('combobox');

    const inputCases: Array<[Record<string, string>, string | undefined]> = [
      [{ type: 'checkbox' }, 'checkbox'],
      [{ type: 'radio' }, 'radio'],
      [{ type: 'range' }, 'slider'],
      [{ type: 'number' }, 'spinbutton'],
      [{ type: 'search' }, 'searchbox'],
      [{ type: 'button' }, 'button'],
      [{ type: 'submit' }, 'button'],
      [{ type: 'reset' }, 'button'],
      [{ type: 'image' }, 'button'],
      [{ type: 'password' }, 'textbox'],
      [{ type: 'email' }, 'textbox'],
      [{ type: 'tel' }, 'textbox'],
      [{ type: 'url' }, 'textbox'],
      [{ type: 'text' }, 'textbox'],
      [{}, 'textbox'],
      [{ type: 'hidden' }, undefined],
      [{ type: 'file' }, 'button'],
    ];
    for (const [attributes, expected] of inputCases) {
      expect(resolveImplicitRole(makeElement('input', attributes))).toBe(expected);
    }

    expect(resolveImplicitRole(makeElement('div', { contenteditable: 'true' }))).toBe('textbox');
    expect(resolveImplicitRole(makeElement('div', { contenteditable: '' }))).toBe('textbox');
    expect(resolveImplicitRole(makeElement('div', { contenteditable: 'false' }))).toBeUndefined();
  });

  it('resolves native interactive and structural elements', () => {
    expect(resolveImplicitRole(makeElement('button'))).toBe('button');
    expect(resolveImplicitRole(makeElement('summary'))).toBe('button');
    expect(resolveImplicitRole(makeElement('a', { href: '/next' }))).toBe('link');
    expect(resolveImplicitRole(makeElement('a'))).toBeUndefined();
    expect(resolveImplicitRole(makeElement('area', { href: '/map' }))).toBe('link');
    expect(resolveImplicitRole(makeElement('textarea'))).toBe('textbox');
    expect(resolveImplicitRole(makeElement('progress'))).toBe('progressbar');
    expect(resolveImplicitRole(makeElement('option'))).toBe('option');
    expect(resolveImplicitRole(makeElement('optgroup'))).toBe('group');
    expect(resolveImplicitRole(makeElement('dialog'))).toBe('dialog');
    expect(resolveImplicitRole(makeElement('details'))).toBe('group');
    expect(resolveImplicitRole(makeElement('fieldset'))).toBe('group');
    expect(resolveImplicitRole(makeElement('output'))).toBe('status');
    expect(resolveImplicitRole(makeElement('table'))).toBe('table');
    expect(resolveImplicitRole(makeElement('tr'))).toBe('row');
    expect(resolveImplicitRole(makeElement('th'))).toBe('columnheader');
    expect(resolveImplicitRole(makeElement('th', { scope: 'row' }))).toBe('rowheader');
    expect(resolveImplicitRole(makeElement('td'))).toBe('cell');
    for (const tag of ['h1', 'h2', 'h3', 'h4', 'h5', 'h6']) {
      expect(resolveImplicitRole(makeElement(tag))).toBe('heading');
    }
    expect(resolveImplicitRole(makeElement('img'))).toBe('img');
    expect(resolveImplicitRole(makeElement('img', { alt: '' }))).toBeUndefined();
    expect(resolveImplicitRole(makeElement('img', { alt: 'Chart' }))).toBe('img');
    expect(resolveImplicitRole(makeElement('ul'))).toBe('list');
    expect(resolveImplicitRole(makeElement('ol'))).toBe('list');
    expect(resolveImplicitRole(makeElement('li'))).toBe('listitem');
    expect(resolveImplicitRole(makeElement('hr'))).toBe('separator');
    expect(resolveImplicitRole(makeElement('nav'))).toBe('navigation');
    expect(resolveImplicitRole(makeElement('main'))).toBe('main');
    expect(resolveImplicitRole(makeElement('aside'))).toBe('complementary');
    expect(resolveImplicitRole(makeElement('form'))).toBe('form');
    expect(resolveImplicitRole(makeElement('article'))).toBe('article');
  });

  it('scopes header/footer and resolves named sections', () => {
    const bodyHeader = makeElement('header');
    document.body.appendChild(bodyHeader);

    const article = makeElement('article');
    const articleHeader = makeElement('header');
    const articleFooter = makeElement('footer');
    article.append(articleHeader, articleFooter);
    document.body.appendChild(article);

    const bodyFooter = makeElement('footer');
    document.body.appendChild(bodyFooter);

    try {
      expect(resolveImplicitRole(bodyHeader)).toBe('banner');
      expect(resolveImplicitRole(bodyFooter)).toBe('contentinfo');
      expect(resolveImplicitRole(articleHeader)).toBeUndefined();
      expect(resolveImplicitRole(articleFooter)).toBeUndefined();
    } finally {
      bodyHeader.remove();
      article.remove();
      bodyFooter.remove();
    }

    const unnamed = makeElement('section');
    const labelled = makeElement('section', { 'aria-label': 'Account settings' });
    const label = makeElement('span', { id: 'section-title' });
    label.textContent = 'Billing details';
    const referenced = makeElement('section', { 'aria-labelledby': 'section-title' });
    document.body.append(unnamed, labelled, label, referenced);
    try {
      expect(resolveImplicitRole(unnamed)).toBeUndefined();
      expect(resolveImplicitRole(labelled)).toBe('region');
      expect(resolveImplicitRole(referenced)).toBe('region');
    } finally {
      unnamed.remove();
      labelled.remove();
      label.remove();
      referenced.remove();
    }
  });

  it('prefers a valid explicit role and ignores invalid or abstract tokens', () => {
    expect(resolveAriaRole(makeElement('div', { role: 'switch' }))).toBe('switch');
    expect(resolveAriaRole(makeElement('div', { role: 'tab' }))).toBe('tab');
    expect(resolveAriaRole(makeElement('div', { role: 'menuitem' }))).toBe('menuitem');
    expect(resolveAriaRole(makeElement('div', { role: 'treeitem' }))).toBe('treeitem');
    expect(resolveAriaRole(makeElement('div', { role: 'foo switch' }))).toBe('switch');
    expect(resolveAriaRole(makeElement('div', { role: 'widget' }))).toBeUndefined();
    expect(resolveAriaRole(makeElement('a', { role: 'foo' }))).toBeUndefined();
    expect(resolveAriaRole(makeElement('a', { href: '/x', role: 'foo' }))).toBe('link');
  });

  it('resolves the same semantics from a data-only snapshot', () => {
    expect(resolveRoleFromSnapshot({ tagName: 'input', attributes: { type: 'range' } })).toBe(
      'slider',
    );
    expect(resolveRoleFromSnapshot({ tagName: 'input', attributes: { type: 'number' } })).toBe(
      'spinbutton',
    );
    expect(resolveRoleFromSnapshot({ tagName: 'select', attributes: { multiple: '' } })).toBe(
      'listbox',
    );
    expect(resolveRoleFromSnapshot({ tagName: 'select', attributes: { size: '3' } })).toBe(
      'listbox',
    );
    expect(resolveRoleFromSnapshot({ tagName: 'th', attributes: { scope: 'row' } })).toBe(
      'rowheader',
    );
    expect(resolveRoleFromSnapshot({ tagName: 'th', attributes: {} })).toBe('columnheader');
    expect(resolveRoleFromSnapshot({ tagName: 'div', attributes: { role: 'foo treeitem' } })).toBe(
      'treeitem',
    );
    expect(
      resolveRoleFromSnapshot({
        tagName: 'section',
        attributes: {},
        accessibleName: 'Filters',
      }),
    ).toBe('region');
  });
});

describe('locator role and visible-text semantics', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('ignores hidden descendant text while keeping visible text and the accessible name', () => {
    const button = document.createElement('button');
    button.textContent = 'Continue';
    const hidden = document.createElement('span');
    hidden.hidden = true;
    hidden.textContent = 'Delete';
    button.appendChild(hidden);
    mockVisibleRect(button);
    document.body.appendChild(button);

    expect(getLocatorAccessibleName(button)).toBe('Continue');
    expect(inPageLocateByRole('button', { name: 'Continue', exact: true }).success).toBe(true);
    expect(inPageLocateByRole('button', { name: 'Delete', exact: true }).success).toBe(false);

    const visible = inPageLocateByText('Continue', 'button');
    expect(visible.success).toBe(true);
    expect(visible.tagName?.toLowerCase()).toBe('button');

    const hiddenText = inPageLocateByText('Delete', 'button');
    expect(hiddenText.success).toBe(false);
    expect(hiddenText.notFound).toBe(true);

    expect(inPageLocateByText('Delete', { mode: 'text' }).success).toBe(false);
    expect(inPageLocateByText('Continue', { mode: 'text' }).success).toBe(true);
  });

  it.each([
    ['display:none', 'display: none'],
    ['visibility:hidden', 'visibility: hidden'],
    ['visibility:collapse', 'visibility: collapse'],
  ])('does not match %s descendant text', (_label, declaration) => {
    const button = document.createElement('button');
    button.textContent = 'Continue';
    const hidden = document.createElement('span');
    hidden.setAttribute('style', declaration);
    hidden.textContent = 'Delete';
    button.appendChild(hidden);
    mockVisibleRect(button);
    document.body.appendChild(button);

    expect(getLocatorAccessibleName(button)).toBe('Continue');
    expect(inPageLocateByText('Delete', 'button').success).toBe(false);
    expect(inPageLocateByText('Continue', 'button').success).toBe(true);
  });

  it('does not match aria-hidden descendant text', () => {
    const button = document.createElement('button');
    button.textContent = 'Continue';
    const hidden = document.createElement('span');
    hidden.setAttribute('aria-hidden', 'true');
    hidden.textContent = 'Delete';
    button.appendChild(hidden);
    mockVisibleRect(button);
    document.body.appendChild(button);

    expect(inPageLocateByText('Delete', 'button').success).toBe(false);
    expect(inPageLocateByText('Continue', 'button').success).toBe(true);
  });

  it('keeps an explicit aria-label as the accessible name while ignoring hidden text', () => {
    const button = document.createElement('button');
    button.setAttribute('aria-label', 'Delete row');
    const visible = document.createElement('span');
    visible.textContent = 'Continue';
    const hidden = document.createElement('span');
    hidden.hidden = true;
    hidden.textContent = 'Delete';
    button.append(visible, hidden);
    mockVisibleRect(button);
    document.body.appendChild(button);

    expect(getLocatorAccessibleName(button)).toBe('Delete row');
    expect(inPageLocateByText('Delete row', 'button').success).toBe(true);
  });

  it('matches icon buttons through aria-label and native label text', () => {
    const iconButton = document.createElement('button');
    iconButton.setAttribute('aria-label', 'Close dialog');
    iconButton.innerHTML = '<svg aria-hidden="true"><path d="M0 0"></path></svg>';
    mockVisibleRect(iconButton);
    document.body.appendChild(iconButton);

    const label = document.createElement('label');
    label.htmlFor = 'email';
    label.textContent = 'Email address';
    const input = document.createElement('input');
    input.id = 'email';
    mockVisibleRect(input, { top: 60, left: 10, width: 100, height: 30 });
    document.body.append(label, input);

    expect(getLocatorAccessibleName(iconButton)).toBe('Close dialog');
    expect(inPageLocateByRole('button', { name: 'Close', exact: false }).success).toBe(true);
    expect(inPageLocateByText('Close dialog', 'button').success).toBe(true);
    expect(getLocatorAccessibleName(input)).toBe('Email address');
  });

  it('locates native and ARIA slider, listbox, switch, spinbutton, progressbar, tab, and treeitem', () => {
    const range = document.createElement('input');
    range.type = 'range';
    range.setAttribute('aria-label', 'Volume');
    mockVisibleRect(range, { top: 10, left: 10, width: 120, height: 20 });

    const multiSelect = document.createElement('select');
    multiSelect.multiple = true;
    multiSelect.setAttribute('aria-label', 'Tags');
    multiSelect.innerHTML = '<option>One</option><option>Two</option>';
    mockVisibleRect(multiSelect, { top: 40, left: 10, width: 120, height: 40 });

    const number = document.createElement('input');
    number.type = 'number';
    number.setAttribute('aria-label', 'Quantity');
    mockVisibleRect(number, { top: 90, left: 10, width: 120, height: 30 });

    const progress = document.createElement('progress');
    progress.value = 0.5;
    mockVisibleRect(progress, { top: 130, left: 10, width: 120, height: 10 });

    const switchEl = makeElement('div', { role: 'switch', 'aria-label': 'Notifications' });
    mockVisibleRect(switchEl as HTMLElement, { top: 150, left: 10, width: 40, height: 20 });

    const tab = makeElement('div', { role: 'tab', 'aria-label': 'Overview' });
    mockVisibleRect(tab as HTMLElement, { top: 180, left: 10, width: 80, height: 20 });

    const treeItem = makeElement('div', { role: 'treeitem', 'aria-label': 'Node' });
    mockVisibleRect(treeItem as HTMLElement, { top: 210, left: 10, width: 80, height: 20 });

    document.body.append(range, multiSelect, number, progress, switchEl, tab, treeItem);

    expect(inPageLocateByRole('slider', { name: 'Volume' }).tagName?.toLowerCase()).toBe('input');
    expect(inPageLocateByRole('listbox', { name: 'Tags' }).tagName?.toLowerCase()).toBe('select');
    expect(inPageLocateByRole('spinbutton', { name: 'Quantity' }).tagName?.toLowerCase()).toBe(
      'input',
    );
    expect(inPageLocateByRole('progressbar').tagName?.toLowerCase()).toBe('progress');
    expect(inPageLocateByRole('switch', { name: 'Notifications' }).success).toBe(true);
    expect(inPageLocateByRole('tab', { name: 'Overview' }).success).toBe(true);
    expect(inPageLocateByRole('treeitem', { name: 'Node' }).success).toBe(true);
  });

  it('distinguishes single-select combobox from multi-select listbox', () => {
    const single = document.createElement('select');
    single.id = 'single';
    single.setAttribute('aria-label', 'Country');
    single.innerHTML = '<option>China</option><option>Japan</option>';
    mockVisibleRect(single, { top: 10, left: 10, width: 120, height: 30 });

    const multiple = document.createElement('select');
    multiple.id = 'multiple';
    multiple.multiple = true;
    multiple.setAttribute('aria-label', 'Countries');
    multiple.innerHTML = '<option>China</option><option>Japan</option>';
    mockVisibleRect(multiple, { top: 50, left: 10, width: 120, height: 60 });

    document.body.append(single, multiple);

    expect(inPageLocateByRole('combobox', { name: 'Country' }).tagName?.toLowerCase()).toBe(
      'select',
    );
    expect(inPageLocateByRole('listbox', { name: 'Countries' }).tagName?.toLowerCase()).toBe(
      'select',
    );
    expect(inPageLocateByRole('combobox', { name: 'Countries' }).success).toBe(false);
  });
});

describe('compact renderer role semantics', () => {
  const indexed = (tagName: string, attributes: Record<string, string> = {}): IndexedElement => ({
    index: 1,
    tagName,
    attributes,
    rect: { x: 0, y: 0, width: 100, height: 30 },
    isInteractive: true,
  });

  it('renders range, multi-select, number, and progress with standard roles', () => {
    expect(renderCompactElementLine(indexed('input', { type: 'range' }))).toMatch(
      /^\[1\] slider\b/,
    );
    expect(renderCompactElementLine(indexed('select', { multiple: '', name: 'tags' }))).toMatch(
      /^\[1\] listbox\b/,
    );
    expect(renderCompactElementLine(indexed('select', { size: '4' }))).toMatch(/^\[1\] listbox\b/);
    expect(renderCompactElementLine(indexed('input', { type: 'number' }))).toMatch(
      /^\[1\] spinbutton\b/,
    );
    expect(renderCompactElementLine(indexed('progress'))).toMatch(/^\[1\] progressbar\b/);
  });

  it('keeps explicit standard roles and the card sentinel', () => {
    expect(
      renderCompactElementLine({ ...indexed('div'), role: 'switch', text: 'Notifications' }),
    ).toBe('[1] switch "Notifications"');
    expect(renderCompactElementLine({ ...indexed('div'), role: 'foo treeitem' })).toMatch(
      /^\[1\] treeitem\b/,
    );
    expect(renderCompactElementLine({ ...indexed('div'), role: 'card' })).toMatch(/^\[1\] card\b/);
  });
});

describe('fast snapshot role semantics', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    getClawFastCache().nodes.clear();
    getClawFastCache().actionElements?.clear();
    (window as unknown as { innerWidth: number }).innerWidth = 1000;
    (window as unknown as { innerHeight: number }).innerHeight = 800;
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: Element,
    ) {
      return {
        x: 10,
        y: 10,
        left: 10,
        top: 10,
        right: 110,
        bottom: 40,
        width: 100,
        height: 30,
        toJSON: () => ({}),
      };
    });
  });

  it('surfaces native range as slider and multi-select as listbox and keeps them actionable', () => {
    document.body.innerHTML = `
      <input id="volume" type="range" aria-label="Volume" />
      <select id="tags" multiple aria-label="Tags">
        <option value="a">Alpha</option>
        <option value="b">Beta</option>
      </select>
    `;

    const res = fastSnapshot();
    expect(res).not.toBeNull();
    const rangeAction = res!.actions.find((action) => action.role === 'slider');
    expect(rangeAction).toBeDefined();
    expect(rangeAction!.label).toBe('Volume');
    expect(['click', 'fill']).toContain(rangeAction!.kind);

    const listboxAction = res!.actions.find((action) => action.role === 'listbox');
    expect(listboxAction).toBeDefined();
    expect(listboxAction!.label).toBe('Tags');
    expect(listboxAction!.kind).toBe('click');
  });

  it('preserves multiple and size attributes through inPageDOMPruner for compact listbox rendering', () => {
    document.body.innerHTML = `
      <select id="multi-tags" multiple aria-label="Multi Tags">
        <option value="a">Alpha</option>
        <option value="b">Beta</option>
      </select>
      <select id="sized-tags" size="4" aria-label="Sized Tags">
        <option value="x">X</option>
        <option value="y">Y</option>
      </select>
    `;
    const multi = document.getElementById('multi-tags')!;
    const sized = document.getElementById('sized-tags')!;
    const originalElementsFromPoint = document.elementsFromPoint;
    document.elementsFromPoint = ((x: number, y: number) => {
      const hit = y < 60 ? multi : sized;
      return [hit, document.body, document.documentElement];
    }) as typeof document.elementsFromPoint;
    vi.spyOn(multi, 'getBoundingClientRect').mockReturnValue({
      x: 10,
      y: 10,
      left: 10,
      top: 10,
      right: 160,
      bottom: 50,
      width: 150,
      height: 40,
      toJSON: () => ({}),
    } as DOMRect);
    vi.spyOn(sized, 'getBoundingClientRect').mockReturnValue({
      x: 10,
      y: 70,
      left: 10,
      top: 70,
      right: 160,
      bottom: 120,
      width: 150,
      height: 50,
      toJSON: () => ({}),
    } as DOMRect);
    try {
      const pruned = inPageDOMPruner({ startingIndex: 1 });
      const multiEl = pruned.indexedElements?.find((el) => el.attributes?.id === 'multi-tags');
      const sizedEl = pruned.indexedElements?.find((el) => el.attributes?.id === 'sized-tags');
      expect(multiEl).toBeDefined();
      expect(multiEl!.attributes?.multiple).toBe('');
      expect(renderCompactElementLine(multiEl!)).toMatch(/\blistbox\b/);
      expect(sizedEl).toBeDefined();
      expect(sizedEl!.attributes?.size).toBe('4');
      expect(renderCompactElementLine(sizedEl!)).toMatch(/\blistbox\b/);
      expect(pruned.treeString).toMatch(/listbox "Multi Tags"/);
      expect(pruned.treeString).toMatch(/listbox "Sized Tags"/);
    } finally {
      document.elementsFromPoint = originalElementsFromPoint;
    }
  });
});
