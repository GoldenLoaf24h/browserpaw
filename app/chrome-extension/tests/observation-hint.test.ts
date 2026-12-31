import { describe, expect, it } from 'vitest';
import type { IndexedElement } from 'chrome-mcp-shared';
import { rankObservationByHint } from '../utils/observation-hint';

function item(index: number, text: string, other: Partial<IndexedElement> = {}): IndexedElement {
  return {
    index,
    text,
    tagName: 'button',
    role: 'button',
    attributes: {},
    isInteractive: true,
    rect: { x: 0, y: 0, width: 24, height: 24 },
    ...other,
  };
}

describe('intent-ranked observation', () => {
  it('matches full Latin words, accents and scripts without regular expressions from the hint', () => {
    const elements = [
      item(8, 'Campaign'),
      item(9, 'Paiement sécurisé'),
      item(10, '提交订单'),
      item(11, 'Sign in'),
    ];
    expect(rankObservationByHint(elements, 'in').summary.matchedElements).toBe(1);
    expect(rankObservationByHint(elements, 'PAIEMENT securise').elements[0].index).toBe(9);
    expect(rankObservationByHint(elements, '订单').elements[0].index).toBe(10);
    expect(rankObservationByHint(elements, 'PAIEMENT (.*)').elements[0].index).toBe(9);
    expect(elements[0].index).toBe(8);
  });
  it('does not treat a common verb as evidence of a match for a numbered target', () => {
    const elements = [item(8, 'Choose 3'), item(9, 'Choose 10820'), item(10, 'Choose 1082')];
    const result = rankObservationByHint(elements, 'Choose 1082');
    expect(result.summary).toMatchObject({
      matchedElements: 1,
      topMatches: 1,
      ambiguousBest: false,
    });
    expect(result.elements[0].index).toBe(10);
    expect(rankObservationByHint(elements, 'Choose 77').summary.matchedElements).toBe(0);
  });
  it('does not score URLs, field contents, IDs, coordinates or supplied selector values', () => {
    const elements = [
      item(1, 'private phrase', { role: 'textbox', attributes: { 'aria-label': 'Message' } }),
      item(2, '', {
        value: 'private phrase',
        attributes: { id: 'private phrase', href: 'private phrase' },
      }),
      item(3, 'private phrase', { isEditor: true }),
    ];
    expect(rankObservationByHint(elements, 'private phrase').summary.matchedElements).toBe(0);
    expect(rankObservationByHint(elements, 'message').summary.actionableMatches).toBe(1);
  });
  it('requires a control term before using a group to disambiguate repeated actions', () => {
    const elements = [
      item(4, 'Edit', { attributes: { groupLabel: 'Address 1' } }),
      item(5, 'Edit', { attributes: { groupLabel: 'Address 12' } }),
    ];
    const result = rankObservationByHint(elements, 'edit address 12');
    expect(result.elements[0].index).toBe(5);
    expect(result.summary).toMatchObject({
      bestMatch: 'terms',
      matchedElements: 1,
      ambiguousBest: false,
    });
    expect(rankObservationByHint(elements, 'address 12').summary.matchedElements).toBe(0);
    expect(rankObservationByHint(elements, 'edit shipping').summary.bestMatch).toBe('partial');
    expect(rankObservationByHint(elements, 'edit').summary.ambiguousBest).toBe(true);
  });
  it('keeps equal elements in incoming fair frame order and distinguishes blocked matches', () => {
    const elements = [
      item(10, 'Save', { isOccluded: true }),
      item(8, 'Save'),
      item(3, 'Save'),
      item(1, 'Save', { isInteractive: false }),
      item(9, 'Save', { attributes: { 'aria-disabled': 'true' } }),
      item(11, 'Save', { attributes: { disabled: '' } }),
    ];
    const { elements: ranked, summary } = rankObservationByHint(elements, 'save');
    expect(ranked.map((entry) => entry.index)).toEqual([8, 3, 1, 10, 9, 11]);
    expect(summary).toEqual({
      matchedElements: 6,
      actionableMatches: 2,
      topMatches: 2,
      ambiguousBest: true,
      bestMatch: 'exact',
      bestBlocked: false,
    });
    expect(rankObservationByHint(elements.slice(0, 1), 'save').summary).toMatchObject({
      bestMatch: 'exact',
      bestBlocked: true,
    });
  });
});
