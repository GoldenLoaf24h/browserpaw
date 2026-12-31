import type { IndexedElement } from 'chrome-mcp-shared';

const IDEOGRAPH = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const INPUT_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton']);

function normalize(value: string): string {
  return value
    .slice(0, 512)
    .normalize('NFKD')
    .toLowerCase()
    .replace(/(\p{Script=Latin})\p{M}+/gu, '$1')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim();
}

type HintFields = Pick<
  IndexedElement,
  'role' | 'isComposer' | 'isEditor' | 'text' | 'tagName' | 'attributes'
>;

function fieldsFor(element: HintFields): string[] {
  const attrs = element.attributes || {};
  const role = (element.role || attrs.role || '').toLowerCase();
  const editable =
    element.isComposer ||
    element.isEditor ||
    INPUT_ROLES.has(role) ||
    ['input', 'select', 'textarea'].includes(element.tagName.toLowerCase()) ||
    (attrs.contenteditable !== undefined && attrs.contenteditable !== 'false');
  return [
    attrs['aria-label'],
    attrs.label,
    attrs.alt,
    attrs.placeholder,
    attrs.title,
    editable ? '' : element.text,
    role,
  ]
    .filter((value): value is string => typeof value === 'string' && Boolean(value))
    .map(normalize)
    .filter(Boolean);
}

function hasTerm(padded: string, term: string): boolean {
  return IDEOGRAPH.test(term) ? padded.includes(term) : padded.includes(' ' + term + ' ');
}

export function compileObservationHint(hint: string) {
  const query = normalize(hint);
  const terms = [...new Set(query.split(' ').filter(Boolean))];
  const numbered = terms.filter((term) => /\p{N}/u.test(term));
  return (element: HintFields): number => {
    if (!query) return 0;
    const fields = fieldsFor(element);
    if (fields.includes(query)) return 1000;
    const padded = ' ' + fields.join(' ') + ' ';
    const group = normalize(element.attributes?.groupLabel ?? '');
    const scoped = group ? padded + group + ' ' : padded;
    if (numbered.some((term) => !hasTerm(scoped, term))) return 0;
    if (fields.some((field) => hasTerm(' ' + field + ' ', query))) return 800;
    if (terms.length < 2) return 0;
    const hits = terms.reduce((count, term) => count + Number(hasTerm(padded, term)), 0);
    if (hits === terms.length) return 650;
    if (hits > 0 && group && terms.every((term) => hasTerm(scoped, term))) return 600;
    if (numbered.some((term) => !hasTerm(padded, term))) return 0;
    return hits * 2 >= terms.length ? 200 + Math.floor((200 * hits) / terms.length) : 0;
  };
}

export function rankObservationByHint(elements: readonly IndexedElement[], hint: string) {
  const match = compileObservationHint(hint);
  let matchedElements = 0;
  let actionableMatches = 0;
  let topScore = 0;
  let topMatches = 0;
  let bestMatch: 'none' | 'exact' | 'phrase' | 'terms' | 'partial' = 'none';
  let bestBlocked = false;
  const ranked = elements.map((element, order) => {
    const relevance = match(element);
    let score = relevance;
    if (score > 0) {
      matchedElements++;
      const attrs = element.attributes || {};
      const blocked =
        element.isOccluded ||
        attrs.disabled === '' ||
        attrs.disabled?.toLowerCase() === 'true' ||
        attrs['aria-disabled']?.toLowerCase() === 'true';
      if (element.isInteractive && !blocked) {
        actionableMatches++;
        score += 250;
      }
      if (blocked) score -= 150;
      if (score > topScore) {
        topScore = score;
        bestMatch =
          relevance === 1000
            ? 'exact'
            : relevance === 800
              ? 'phrase'
              : relevance >= 600
                ? 'terms'
                : 'partial';
        bestBlocked = Boolean(blocked);
        topMatches = 1;
      } else if (score === topScore) topMatches++;
    }
    return { element, score, order };
  });
  ranked.sort((left, right) => right.score - left.score || left.order - right.order);
  return {
    elements: ranked.map((entry) => entry.element),
    summary: {
      matchedElements,
      actionableMatches,
      topMatches,
      ambiguousBest: topMatches > 1,
      bestMatch,
      bestBlocked,
    },
  };
}
