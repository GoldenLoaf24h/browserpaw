import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildSemanticSignatureKey,
  computeSemanticSignatures,
  inPageResolveSemanticRef,
  isReliableSemanticSignature,
  normalizeSemanticName,
  parseSemanticRefSignature,
  resolveSemanticName,
  resolveSemanticRole,
} from '../entrypoints/background/tools/browser/dom-indexer/semantic-refs';
import {
  adoptDetachedIndexForElement,
  adoptReplacedIndex,
  findIndexedElement,
  getElementSemanticSignature,
  getIsolatedIndexMap,
  indexElement,
  pruneDetachedIndices,
  resolveIndexedElementWithSemanticRecovery,
  setElementSemanticSignature,
} from '../entrypoints/background/tools/browser/dom-indexer/index-state';
import {
  inPageFillIndex,
  inPageGetElementCoordinates,
  inPageWaitForActionable,
} from '../entrypoints/background/tools/browser/dom-indexer/inpage-interactions';
import { inPageDetectPerceptiveSignature } from '../entrypoints/background/tools/browser/dom-indexer/perceptive-signature';
import { fastSnapshot } from '../entrypoints/background/tools/browser/fast-snapshot';

function resetIndexState(): void {
  const g = globalThis as any;
  delete g[Symbol.for('__browser_use_index_identity__')];
  delete g[Symbol.for('__browser_use_index_namespace__')];
  getIsolatedIndexMap().clear();
}

describe('semantic stable refs', () => {
  beforeEach(() => {
    resetIndexState();
    document.body.innerHTML = '';
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 10,
      y: 10,
      left: 10,
      top: 10,
      right: 110,
      bottom: 60,
      width: 100,
      height: 50,
      toJSON: () => ({}),
    } as DOMRect);
  });

  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  describe('signature keys and reliability', () => {
    it('rejects unnamed and generic container elements', () => {
      expect(isReliableSemanticSignature('', 'x')).toBe(false);
      expect(isReliableSemanticSignature('button', '')).toBe(false);
      expect(isReliableSemanticSignature('generic', 'Save')).toBe(false);
      expect(isReliableSemanticSignature('div', 'Save')).toBe(false);
      expect(isReliableSemanticSignature('button', 'Save')).toBe(true);

      document.body.innerHTML = '<div></div><div aria-label="box"></div>';
      const divs = Array.from(document.querySelectorAll('div'));
      expect(buildSemanticSignatureKey(divs[0])).toBeNull();
      expect(buildSemanticSignatureKey(divs[1])).toBeNull();
    });

    it('resolves roles consistently for native controls and explicit roles', () => {
      document.body.innerHTML =
        '<a href="#x">Link</a><a>No href</a><input type="search" /><select><option>o</option></select><div role="button">Go</div>';
      const [link, noHref, search, select, roleBtn] = Array.from(
        document.body.children,
      ) as Element[];
      expect(resolveSemanticRole(link)).toBe('link');
      expect(resolveSemanticRole(noHref)).toBe('');
      expect(resolveSemanticRole(search)).toBe('searchbox');
      expect(resolveSemanticRole(select)).toBe('combobox');
      expect(resolveSemanticRole(roleBtn)).toBe('button');
    });

    it('caps the semantic name at 100 characters after whitespace collapse', () => {
      const long = 'A'.repeat(150);
      document.body.innerHTML = `<button>${long}</button>`;
      const key = buildSemanticSignatureKey(document.querySelector('button')!);
      expect(key).not.toBeNull();
      expect(key!.name).toHaveLength(100);
      expect(normalizeSemanticName('  a   b\t c  ')).toBe('a b c');
    });

    it('handles duplicate buttons and names containing "::"', () => {
      document.body.innerHTML = '<button>Delete</button><button>Delete</button>';
      const buttons = Array.from(document.querySelectorAll('button'));
      const sigs = computeSemanticSignatures(buttons);
      expect(sigs.get(buttons[0])).toBe('button::Delete::0');
      expect(sigs.get(buttons[1])).toBe('button::Delete::1');

      document.body.innerHTML = '<button>Save::Draft</button>';
      const key = buildSemanticSignatureKey(document.querySelector('button')!)!;
      const sig = `${key.baseKey}::0`;
      const parsed = parseSemanticRefSignature(sig);
      expect(parsed).toEqual({ role: 'button', name: 'Save::Draft', nth: 0 });
      expect(parseSemanticRefSignature('button::Save')).toBeNull();
      expect(parseSemanticRefSignature('button::::1')).toBeNull();
    });
  });

  describe('inPageResolveSemanticRef', () => {
    it('resolves across light DOM and open shadow roots', () => {
      document.body.innerHTML = '<div id="host"></div><button>Light Action</button>';
      const host = document.getElementById('host')!;
      const shadow = host.attachShadow({ mode: 'open' });
      shadow.innerHTML = '<button>Shadow Action</button>';
      const shadowButton = shadow.querySelector('button')!;
      const lightButton = document.querySelector('body > button')!;

      expect(inPageResolveSemanticRef('button::Shadow Action::0')).toBe(shadowButton);
      expect(inPageResolveSemanticRef('button::Light Action::0')).toBe(lightButton);
      expect(inPageResolveSemanticRef('button::Missing::0')).toBeNull();
    });

    it('returns the nth duplicate and honours the maxNodes cap', () => {
      const wrap = document.createElement('div');
      document.body.appendChild(wrap);
      for (let i = 0; i < 10; i++) {
        const button = document.createElement('button');
        button.textContent = `B${i}`;
        wrap.appendChild(button);
      }
      const target = document.querySelectorAll('button')[9];
      expect(inPageResolveSemanticRef('button::B9::0', { maxNodes: 3 })).toBeNull();
      expect(inPageResolveSemanticRef('button::B9::0', { maxNodes: 5000 })).toBe(target);
    });
  });

  describe('index state adoption and recovery', () => {
    it('adopts the exact numeric index across a remount while next stays monotonic', () => {
      document.body.innerHTML = '<button>Save</button>';
      const original = document.querySelector('button')!;
      const index = indexElement(original);
      setElementSemanticSignature(index, 'button::Save::0');
      expect(getElementSemanticSignature(index)).toBe('button::Save::0');

      original.remove();
      pruneDetachedIndices();

      const replacement = document.createElement('button');
      replacement.textContent = 'Save';
      document.body.appendChild(replacement);
      const adopted = adoptReplacedIndex(replacement, 'button::Save::0', '');
      expect(adopted).toBe(index);
      expect(findIndexedElement(index)).toBe(replacement);

      const other = document.createElement('button');
      other.textContent = 'Other';
      document.body.appendChild(other);
      const otherIndex = indexElement(other);
      expect(otherIndex).toBeGreaterThan(index);
    });

    it('recovers a remounted target for coordinates + fill without re-observing', () => {
      document.body.innerHTML = '<input id="q" type="text" aria-label="Search" />';
      const original = document.getElementById('q') as HTMLInputElement;
      const index = indexElement(original);
      setElementSemanticSignature(index, 'textbox::Search::0');

      original.remove();
      document.body.innerHTML = '<input id="q2" type="text" aria-label="Search" />';
      const replacement = document.getElementById('q2') as HTMLInputElement;

      // Red line: a plainly detached ref must still resolve to null here.
      expect(findIndexedElement(index)).toBeNull();
      const recovery = resolveIndexedElementWithSemanticRecovery(index);
      expect(recovery.element).toBe(replacement);
      expect(recovery.recovered).toBe(true);

      const coords = inPageGetElementCoordinates(index);
      expect(coords.success).toBe(true);

      const fill = inPageFillIndex(index, 'hello');
      expect(fill.success).toBe(true);
      expect(replacement.value).toBe('hello');
    });

    it('fails cleanly with the original error shape when no replacement exists', () => {
      document.body.innerHTML = '<button>Ghost</button>';
      const button = document.querySelector('button')!;
      const index = indexElement(button);
      setElementSemanticSignature(index, 'button::Ghost::0');
      button.remove();

      expect(findIndexedElement(index)).toBeNull();
      const recovery = resolveIndexedElementWithSemanticRecovery(index);
      expect(recovery.element).toBeNull();
      expect(recovery.recovered).toBe(false);

      const coords = inPageGetElementCoordinates(index);
      expect(coords.success).toBe(false);
      expect(coords.notFound).toBe(true);

      const fill = inPageFillIndex(index, 'x');
      expect(fill.success).toBe(false);
      expect(fill.error).toContain('not found');
    });

    it('refuses recovery when a deleted item shifts a distinct live sibling into its nth slot', () => {
      document.body.innerHTML =
        '<div id="row1"><button id="b1">Delete</button></div><div id="row2"><button id="b2">Delete</button></div>';
      const first = document.getElementById('b1')!;
      const second = document.getElementById('b2')!;
      const firstIdx = indexElement(first);
      const secondIdx = indexElement(second);
      setElementSemanticSignature(firstIdx, 'button::Delete::0');
      setElementSemanticSignature(secondIdx, 'button::Delete::1');

      // Remove row 1 so live row 2 now occupies button::Delete::0.
      document.getElementById('row1')!.remove();

      const recovery = resolveIndexedElementWithSemanticRecovery(firstIdx);
      expect(recovery.element).toBeNull();
      expect(recovery.recovered).toBe(false);
      expect(findIndexedElement(secondIdx)).toBe(second);
    });

    it('recovers a remounted element inside inPageWaitForActionable even before GC clears the detached WeakRef', async () => {
      document.body.innerHTML = '<button id="a">Continue</button>';
      const detachedOriginal = document.getElementById('a')!;
      const index = indexElement(detachedOriginal);
      setElementSemanticSignature(index, 'button::Continue::0');

      detachedOriginal.remove();
      document.body.innerHTML = '<button id="b">Continue</button>';
      const replacement = document.getElementById('b')!;

      const actionable = await inPageWaitForActionable(index, 'click', 200);
      expect(actionable.actionable).toBe(true);
      expect(findIndexedElement(index)).toBe(replacement);
      // Keep strong reference alive past the check to guarantee WeakRef was not GC'd.
      expect(detachedOriginal.isConnected).toBe(false);
    });

    it('preserves disconnected diagnostic in inPageWaitForActionable when no replacement exists', async () => {
      document.body.innerHTML = '<button id="gone">Only Once</button>';
      const detachedOriginal = document.getElementById('gone')!;
      const index = indexElement(detachedOriginal);
      setElementSemanticSignature(index, 'button::Only Once::0');
      detachedOriginal.remove();

      const actionable = await inPageWaitForActionable(index, 'click', 200);
      expect(actionable.actionable).toBe(false);
      expect(actionable.reason).toBe('disconnected');
      expect(detachedOriginal.isConnected).toBe(false);
    });

    it('recovers remounted inputs even when pre-action and post-action perceptive signatures run', () => {
      document.body.innerHTML =
        '<input id="customer-name" type="text" aria-label="Customer Name" />';
      const original = document.getElementById('customer-name') as HTMLInputElement;
      const index = indexElement(original);
      setElementSemanticSignature(index, 'textbox::Customer Name::0');

      original.remove();
      document.body.innerHTML =
        '<input id="customer-name-2" type="text" aria-label="Customer Name" />';
      const replacement = document.getElementById('customer-name-2') as HTMLInputElement;

      // Pre-action readOnly telemetry must not mint a competing live index.
      const pre = inPageDetectPerceptiveSignature({ readOnly: true });
      expect(pre.activeInputs).toHaveLength(1);
      expect(pre.activeInputs[0].index).toBeUndefined();
      expect(findIndexedElement(index)).toBeNull();

      const coords = inPageGetElementCoordinates(index);
      expect(coords.success).toBe(true);
      const fill = inPageFillIndex(index, 'Alice');
      expect(fill.success).toBe(true);
      expect(replacement.value).toBe('Alice');

      // Remount a second time and run post-action signature: it must adopt `index`
      // instead of minting a fresh competing index.
      replacement.remove();
      document.body.innerHTML =
        '<input id="customer-name-3" type="text" aria-label="Customer Name" />';
      const secondReplacement = document.getElementById('customer-name-3') as HTMLInputElement;
      const post = inPageDetectPerceptiveSignature();
      expect(post.activeInputs[0].index).toBe(index);
      expect(findIndexedElement(index)).toBe(secondReplacement);
      expect(adoptDetachedIndexForElement(secondReplacement)).toBe(index);
    });

    it('derives semantic signatures from placeholder and name attributes for unlabeled inputs', () => {
      document.body.innerHTML =
        '<input id="p1" type="text" placeholder="Search orders" /><input id="n1" type="text" name="email_field" />';
      const placeholderInput = document.getElementById('p1') as HTMLInputElement;
      const namedInput = document.getElementById('n1') as HTMLInputElement;
      expect(resolveSemanticName(placeholderInput)).toBe('Search orders');
      expect(resolveSemanticName(namedInput)).toBe('email_field');

      const pIdx = indexElement(placeholderInput);
      const nIdx = indexElement(namedInput);
      setElementSemanticSignature(
        pIdx,
        `${buildSemanticSignatureKey(placeholderInput)!.baseKey}::0`,
      );
      setElementSemanticSignature(nIdx, `${buildSemanticSignatureKey(namedInput)!.baseKey}::0`);

      document.body.innerHTML =
        '<input id="p2" type="text" placeholder="Search orders" /><input id="n2" type="text" name="email_field" />';
      const p2 = document.getElementById('p2') as HTMLInputElement;
      const n2 = document.getElementById('n2') as HTMLInputElement;

      expect(inPageFillIndex(pIdx, 'order-42').success).toBe(true);
      expect(inPageFillIndex(nIdx, 'a@b.test').success).toBe(true);
      expect(p2.value).toBe('order-42');
      expect(n2.value).toBe('a@b.test');
    });

    it('ignores display:none duplicates during fastSnapshot signature indexing and skips pruned subtrees', () => {
      const hiddenNoise = '<span>noise</span>'.repeat(100);
      document.body.innerHTML = `
        <div style="display:none">
          ${hiddenNoise}
          <input id="hidden-dup" type="text" aria-label="Customer Name" />
        </div>
        <input id="visible-field" type="text" aria-label="Customer Name" />
      `;
      const snapshot = fastSnapshot();
      const action = snapshot.actions.find((a) => a.kind === 'fill');
      expect(action).toBeDefined();
      const numericIndex = Number(action!.id.slice(1));
      expect(getElementSemanticSignature(numericIndex)).toBe('textbox::Customer Name::0');

      document.getElementById('visible-field')!.remove();
      const fresh = document.createElement('input');
      fresh.id = 'visible-field-2';
      fresh.type = 'text';
      fresh.setAttribute('aria-label', 'Customer Name');
      document.body.appendChild(fresh);

      // Even with a tight maxNodes cap (< 100), display:none noise must be pruned.
      expect(inPageResolveSemanticRef('textbox::Customer Name::0', { maxNodes: 20 })).toBe(fresh);
      expect(inPageFillIndex(numericIndex, 'Recovered').success).toBe(true);
      expect(fresh.value).toBe('Recovered');
    });
  });
});
