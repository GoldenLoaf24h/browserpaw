import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getIsolatedIndexMap,
  inPageDetectPerceptiveSignature,
} from '../entrypoints/background/tools/browser/dom-indexer';

function placeInViewport(element: Element, top = 100): void {
  (element as HTMLElement).getBoundingClientRect = () => new DOMRect(20, top, 230, 30);
}

describe('Perceptive signature semantics', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    getIsolatedIndexMap().clear();
    vi.clearAllMocks();
  });

  it('never treats calendar dates as progress', () => {
    const dates = ['11/27', '2026/11/27', '2026/11/27 11/28', '12/31/2026', '27.11.2026'];
    for (const [index, value] of dates.entries()) {
      const paragraph = document.createElement('p');
      paragraph.textContent = value;
      document.body.appendChild(paragraph);
      placeInViewport(paragraph, 100 + index * 10);
    }

    const signature = inPageDetectPerceptiveSignature();
    expect(signature.progress).toBeUndefined();
    expect(signature.stepCurrent).toBeUndefined();
    expect(signature.stepTotal).toBeUndefined();
  });

  it('detects text progress only with explicit progress keywords', () => {
    const cases: Array<[string, string]> = [
      ['Step 2 of 5', '2 / 5'],
      ['Question 2/5', '2 / 5'],
      ['第 2/5 题', '2 / 5'],
      ['Page 2 of 10', '2 / 10'],
    ];

    for (const [text, expected] of cases) {
      document.body.innerHTML = '';
      const paragraph = document.createElement('p');
      paragraph.textContent = text;
      document.body.appendChild(paragraph);
      placeInViewport(paragraph);

      expect(inPageDetectPerceptiveSignature().progress, text).toBe(expected);
    }
  });

  it('does not treat a bare ratio without progress context as progress', () => {
    const paragraph = document.createElement('p');
    paragraph.textContent = '2 / 5';
    document.body.appendChild(paragraph);
    placeInViewport(paragraph);

    const signature = inPageDetectPerceptiveSignature();
    expect(signature.progress).toBeUndefined();
    expect(signature.stepCurrent).toBeUndefined();
  });

  it('accepts a bare ratio inside an element with progress context', () => {
    const wrapper = document.createElement('div');
    wrapper.className = 'question-progress';
    const ratio = document.createElement('span');
    ratio.textContent = '2 / 5';
    wrapper.appendChild(ratio);
    document.body.appendChild(wrapper);
    placeInViewport(wrapper);
    placeInViewport(ratio);

    expect(inPageDetectPerceptiveSignature().progress).toBe('2 / 5');
  });

  it('reads native progress and ARIA progressbar values', () => {
    const native = document.createElement('progress');
    native.setAttribute('value', '2');
    native.setAttribute('max', '5');
    const aria = document.createElement('div');
    aria.setAttribute('role', 'progressbar');
    aria.setAttribute('aria-valuenow', '3');
    aria.setAttribute('aria-valuemax', '8');
    document.body.append(native, aria);
    placeInViewport(native);
    placeInViewport(aria);

    const signature = inPageDetectPerceptiveSignature();
    expect(signature.progress).toBe('2 / 5');
    expect(signature.stepCurrent).toBe(2);
    expect(signature.stepTotal).toBe(5);

    native.remove();
    expect(inPageDetectPerceptiveSignature()).toMatchObject({
      progress: '3 / 8',
      stepCurrent: 3,
      stepTotal: 8,
    });
  });

  it('does not invent a step for indeterminate native progress', () => {
    const native = document.createElement('progress');
    native.setAttribute('max', '5');
    document.body.appendChild(native);
    placeInViewport(native);

    const signature = inPageDetectPerceptiveSignature();
    expect(signature.progress).toBeUndefined();
    expect(signature.stepCurrent).toBeUndefined();
  });

  it('prefers a fieldset legend over a brand heading in the page header', () => {
    const header = document.createElement('header');
    const brand = document.createElement('h1');
    brand.textContent = 'Company account';
    header.appendChild(brand);

    const form = document.createElement('form');
    const fieldset = document.createElement('fieldset');
    const legend = document.createElement('legend');
    legend.textContent = 'What is your billing country?';
    const input = document.createElement('input');
    input.name = 'country';
    fieldset.append(legend, input);
    form.appendChild(fieldset);
    document.body.append(header, form);
    placeInViewport(header, 20);
    placeInViewport(brand, 20);
    placeInViewport(fieldset, 100);
    placeInViewport(legend, 100);
    placeInViewport(input, 130);

    expect(inPageDetectPerceptiveSignature().question).toBe('What is your billing country?');
  });

  it('resolves aria-labelledby before falling back to generic headings', () => {
    const brand = document.createElement('h1');
    brand.textContent = 'Marketing site';
    const label = document.createElement('span');
    label.id = 'question-label';
    label.textContent = 'How many seats do you need?';
    const input = document.createElement('input');
    input.setAttribute('aria-labelledby', 'question-label');
    document.body.append(brand, label, input);
    placeInViewport(brand, 10);
    placeInViewport(label, 100);
    placeInViewport(input, 130);

    expect(inPageDetectPerceptiveSignature().question).toBe('How many seats do you need?');
  });

  it('returns short and long alerts without a length gate', () => {
    const shortAlert = document.createElement('div');
    shortAlert.setAttribute('role', 'alert');
    shortAlert.textContent = 'Required';
    const longText = `Request failed: ${'x'.repeat(400)}`;
    const longAlert = document.createElement('div');
    longAlert.setAttribute('role', 'alert');
    longAlert.textContent = longText;
    document.body.append(shortAlert, longAlert);
    placeInViewport(shortAlert, 100);
    placeInViewport(longAlert, 140);

    const { alerts } = inPageDetectPerceptiveSignature();
    expect(alerts).toContain('Required');
    expect(alerts).toContain(longText);
  });

  it('resolves aria-errormessage text for an invalid control', () => {
    const input = document.createElement('input');
    input.setAttribute('aria-invalid', 'true');
    input.setAttribute('aria-errormessage', 'zip-error');
    const message = document.createElement('p');
    message.id = 'zip-error';
    message.textContent = 'Enter a valid postal code';
    document.body.append(input, message);
    placeInViewport(input, 100);
    placeInViewport(message, 130);

    expect(inPageDetectPerceptiveSignature().alerts).toContain('Enter a valid postal code');
  });

  it('prefers the innermost alert text and truncates oversized alerts', () => {
    const outer = document.createElement('div');
    outer.setAttribute('role', 'alert');
    const inner = document.createElement('span');
    inner.setAttribute('role', 'alert');
    inner.textContent = 'Required';
    outer.append('Form error: ', inner);

    const oversizedText = 'y'.repeat(1200);
    const oversized = document.createElement('div');
    oversized.setAttribute('role', 'alert');
    oversized.textContent = oversizedText;

    document.body.append(outer, oversized);
    placeInViewport(outer, 100);
    placeInViewport(inner, 110);
    placeInViewport(oversized, 150);

    const { alerts } = inPageDetectPerceptiveSignature();
    expect(alerts).toContain('Required');
    expect(alerts).not.toContain('Form error: Required');
    const truncated = alerts.find((alert) => alert.startsWith('yyy'));
    expect(truncated).toHaveLength(1000);
    expect(truncated?.endsWith('…')).toBe(true);
  });
});
