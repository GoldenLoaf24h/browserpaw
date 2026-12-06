import type { BatchActionItem } from 'chrome-mcp-shared';
import { parseElementIndex } from './dom-indexer/index-state';
import { executeInPage } from './in-page-engine';
import { resolveTargetLocation } from './unified-locator';

type ExecuteBatchScript = <Args extends any[], Result>(
  tabId: number,
  injection: chrome.scripting.ScriptInjection<Args, Result>,
) => Promise<Array<chrome.scripting.InjectionResult<chrome.scripting.Awaited<Result>>>>;

export type LocatorBatchActionItem = BatchActionItem & {
  targetText?: string;
  role?: string;
  label?: string;
  exact?: boolean;
};

export async function evaluateBatchAssertion(
  executeScript: ExecuteBatchScript,
  tabId: number,
  item: LocatorBatchActionItem,
  actionIndex: number,
  signal: AbortSignal | undefined,
  deadlineAt: number | undefined,
) {
  const condition = item.condition || 'contains';
  const expected = item.expectedText ?? '';
  const timeoutMs = typeof item.timeoutMs === 'number' ? item.timeoutMs : 300;
  const deadline = Date.now() + Math.max(0, timeoutMs);

  let actualText = '';
  let targetFound = false;
  let isVisible = false;
  let disabled = false;
  let ariaDisabled = false;
  let validity: { valid: boolean } | undefined = undefined;
  let invalidReason: string | undefined = undefined;
  let checked: boolean | undefined = undefined;
  let selected: boolean | undefined = undefined;
  let passed = false;

  const targetRef = item.ref ?? item.index;
  let targetIndex: number | undefined;
  if (targetRef !== undefined && targetRef !== null) {
    const parsed = parseElementIndex(targetRef);
    if (!parsed) {
      throw new Error(`Invalid index or ref format: ${targetRef}`);
    }
    targetIndex = parsed.numericIndex;
  }

  while (true) {
    if (typeof targetIndex === 'number' && targetIndex > 0) {
      const initialAssertTarget =
        item.frameId !== undefined ? { tabId, frameIds: [item.frameId] } : { tabId };
      const res = await executeInPage(initialAssertTarget, 'inPageGetElementCoordinates', [
        targetIndex,
      ]);
      let coords = res?.[0]?.result;
      if (!coords?.success) {
        const frameTarget =
          item.frameId !== undefined
            ? { tabId, frameIds: [item.frameId] }
            : { tabId, allFrames: true };
        const frameResults = await executeInPage(frameTarget, 'inPageGetElementCoordinates', [
          targetIndex,
        ]);
        const match = frameResults.find((r) => r.result?.success);
        if (match?.result) coords = match.result;
      }
      if (coords?.success) {
        targetFound = true;
        isVisible = true;
        actualText = String(coords.text || coords.value || '');
        disabled = Boolean(coords.disabled);
        ariaDisabled = Boolean(coords.ariaDisabled);
        validity = coords.validity;
        invalidReason = coords.invalidReason;
        checked = coords.checked;
        selected = coords.selected;
      } else {
        targetFound = false;
        isVisible = false;
        actualText = '';
        disabled = false;
        ariaDisabled = false;
        validity = undefined;
        invalidReason = undefined;
        checked = undefined;
        selected = undefined;
      }
    } else if (
      item.selector ||
      Boolean(
        (item as LocatorBatchActionItem).targetText ||
        item.text ||
        (item as LocatorBatchActionItem).role ||
        (item as LocatorBatchActionItem).label,
      )
    ) {
      if (!item.selector) {
        const locatorItem = item as LocatorBatchActionItem;
        const loc = await resolveTargetLocation(tabId, {
          targetText: locatorItem.targetText,
          text: item.text,
          role: locatorItem.role,
          label: locatorItem.label,
          exact: locatorItem.exact,
          frameId: item.frameId,
          operation: 'locate',
          signal,
          deadlineAt,
        } as any);
        if (loc.success) {
          targetFound = true;
          isVisible = true;
          actualText = String(loc.text ?? loc.value ?? '');
          disabled = Boolean((loc as any).disabled);
          ariaDisabled = Boolean((loc as any).ariaDisabled);
          validity = (loc as any).validity;
          invalidReason = (loc as any).invalidReason;
          checked = (loc as any).checked;
          selected = (loc as any).selected;
        } else if ((loc as any).notFound) {
          targetFound = false;
          isVisible = false;
          actualText = '';
          disabled = false;
          ariaDisabled = false;
          validity = undefined;
          invalidReason = undefined;
          checked = undefined;
          selected = undefined;
        } else {
          throw new Error(
            loc.error || `Action ${actionIndex} target locator failed in strict mode`,
          );
        }
      } else {
        const selFunc = (sel: string) => {
          function queryDeep(selector: string, root: ParentNode = document): Element | null {
            if (!root || !selector) return null;
            if (selector.includes('>>>') || selector.includes('/deep/')) {
              const parts = selector
                .split(/>>>|\/deep\//)
                .map((s) => s.trim())
                .filter(Boolean);
              let cur: ParentNode[] = [root];
              for (let i = 0; i < parts.length; i++) {
                const p = parts[i];
                const next: Element[] = [];
                for (const c of cur) {
                  const res = queryDeep(p, c);
                  if (res) next.push(res);
                }
                if (i === parts.length - 1) return next[0] || null;
                const nextCtx: ParentNode[] = [];
                for (const n of next) {
                  const sr = n.shadowRoot || (n as any).__shadowRoot;
                  if (sr) nextCtx.push(sr);
                  else nextCtx.push(n);
                }
                cur = nextCtx;
                if (cur.length === 0) return null;
              }
            }
            try {
              const direct = root.querySelector(selector);
              if (direct) return direct;
            } catch {}
            const all = root.querySelectorAll('*');
            for (let i = 0; i < all.length; i++) {
              const sr = all[i].shadowRoot || (all[i] as any).__shadowRoot;
              if (sr) {
                const found = queryDeep(selector, sr);
                if (found) return found;
              }
            }
            return null;
          }
          const el = queryDeep(sel);
          if (!el) return { found: false };
          const rect = el.getBoundingClientRect();
          const visible =
            rect.width > 0 &&
            rect.height > 0 &&
            window.getComputedStyle(el).visibility !== 'hidden' &&
            window.getComputedStyle(el).display !== 'none';
          const isAriaInvalid = el.getAttribute('aria-invalid') === 'true';
          const valObj = (el as any).validity;
          const validity = valObj
            ? { valid: isAriaInvalid ? false : Boolean(valObj.valid) }
            : isAriaInvalid
              ? { valid: false }
              : undefined;
          const invalidReason =
            (el as any).validationMessage || (isAriaInvalid ? 'aria-invalid' : undefined);
          return {
            found: true,
            visible,
            text: (el as HTMLElement).innerText ?? el.textContent ?? '',
            value: (el as HTMLInputElement).value ?? '',
            disabled: Boolean((el as any).disabled || el.hasAttribute('disabled')),
            ariaDisabled: el.getAttribute('aria-disabled') === 'true',
            validity,
            invalidReason,
            checked:
              typeof (el as any).checked === 'boolean'
                ? (el as any).checked
                : el.getAttribute('aria-checked') === 'true'
                  ? true
                  : el.getAttribute('aria-checked') === 'false'
                    ? false
                    : undefined,
            selected:
              typeof (el as any).selected === 'boolean'
                ? (el as any).selected
                : el.getAttribute('aria-selected') === 'true'
                  ? true
                  : el.getAttribute('aria-selected') === 'false'
                    ? false
                    : undefined,
          };
        };
        const initialSelectorTarget =
          item.frameId !== undefined ? { tabId, frameIds: [item.frameId] } : { tabId };
        const selRes = await executeScript(tabId, {
          target: initialSelectorTarget,
          func: selFunc,
          args: [item.selector],
        });
        let data = selRes?.[0]?.result as any;
        if (!data?.found) {
          const frameTarget =
            item.frameId !== undefined
              ? { tabId, frameIds: [item.frameId] }
              : { tabId, allFrames: true };
          const frameResults = await executeScript(tabId, {
            target: frameTarget,
            func: selFunc,
            args: [item.selector],
          });
          const match = frameResults.find((r: any) => r.result?.found);
          if (match?.result) data = match.result;
        }
        if (data?.found) {
          targetFound = true;
          isVisible = Boolean(data.visible);
          actualText = String(data.text || data.value || '');
          disabled = Boolean(data.disabled);
          ariaDisabled = Boolean(data.ariaDisabled);
          validity = data.validity;
          invalidReason = data.invalidReason;
          checked = data.checked;
          selected = data.selected;
        } else {
          targetFound = false;
          isVisible = false;
          actualText = '';
          disabled = false;
          ariaDisabled = false;
          validity = undefined;
          invalidReason = undefined;
          checked = undefined;
          selected = undefined;
        }
      }
    } else {
      targetFound = false;
      isVisible = false;
      actualText = '';
    }

    switch (condition) {
      case 'visible':
        passed = targetFound && isVisible;
        break;
      case 'not_visible':
        passed = !isVisible;
        break;
      case 'enabled':
        passed = targetFound && isVisible && !disabled && !ariaDisabled;
        break;
      case 'disabled':
        passed = targetFound && (disabled || ariaDisabled);
        break;
      case 'valid':
        passed = targetFound && (validity ? validity.valid : !invalidReason);
        break;
      case 'invalid':
        passed = targetFound && (validity ? !validity.valid : Boolean(invalidReason));
        break;
      case 'checked':
        passed = targetFound && (checked !== undefined ? Boolean(checked) : Boolean(selected));
        break;
      case 'unchecked':
        passed =
          targetFound &&
          (checked !== undefined ? !checked : selected !== undefined ? !selected : false);
        break;
      case 'matches':
        try {
          passed = targetFound && new RegExp(expected).test(actualText);
        } catch {
          passed = false;
        }
        break;
      case 'equals':
        passed = targetFound && actualText.trim() === expected.trim();
        break;
      case 'not_contains':
        passed = targetFound && !actualText.includes(expected);
        break;
      case 'contains':
      default:
        passed = targetFound && actualText.includes(expected);
        break;
    }

    if (passed || Date.now() >= deadline) break;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((r) => setTimeout(r, Math.min(50, remaining)));
  }

  const computedValid = targetFound ? (validity ? validity.valid : !invalidReason) : false;
  const assertion = {
    actionIndex,
    passed,
    condition,
    error: passed
      ? undefined
      : `Assertion failed: expected "${expected}" with condition "${condition}", got "${actualText}" (found=${targetFound}, visible=${isVisible}, disabled=${disabled || ariaDisabled}, valid=${computedValid}, checked=${checked})`,
  };
  const abortError =
    !passed && item.abortOnFailure !== false
      ? `Assertion failed at action ${actionIndex}: condition "${condition}" not met for expected "${expected}". Actual: "${actualText}"`
      : undefined;

  const output = {
    asserted: true,
    passed,
    condition,
    actualText,
    found: targetFound,
    isVisible,
    disabled,
    ariaDisabled,
    valid: computedValid,
    invalidReason,
    checked,
    selected,
  };
  return { assertion, output, abortError };
}

export async function extractBatchValue(
  executeScript: ExecuteBatchScript,
  tabId: number,
  item: BatchActionItem,
  actionIndex: number,
) {
  let extractedValue = '';
  const prop = item.property || 'text';
  const targetRef = item.ref ?? item.index;
  let targetIndex: number | undefined;
  if (targetRef !== undefined && targetRef !== null) {
    const parsed = parseElementIndex(targetRef);
    if (!parsed) {
      throw new Error(`Invalid index or ref format: ${targetRef}`);
    }
    targetIndex = parsed.numericIndex;
  }

  if (typeof targetIndex === 'number' && targetIndex > 0) {
    const initialExtractTarget =
      item.frameId !== undefined ? { tabId, frameIds: [item.frameId] } : { tabId };
    const res = await executeInPage(initialExtractTarget, 'inPageGetElementCoordinates', [
      targetIndex,
    ]);
    let coords = res?.[0]?.result;
    if (!coords?.success) {
      const frameTarget =
        item.frameId !== undefined
          ? { tabId, frameIds: [item.frameId] }
          : { tabId, allFrames: true };
      const frameResults = await executeInPage(frameTarget, 'inPageGetElementCoordinates', [
        targetIndex,
      ]);
      const match = frameResults.find((r) => r.result?.success);
      if (match?.result) coords = match.result;
    }
    if (coords?.success) {
      if (prop === 'attribute') {
        const attrName = item.attributeName || '';
        const attrs = (coords as any).attributes || {};
        extractedValue = attrs[attrName] ?? attrs[attrName.toLowerCase()] ?? '';
      } else if (prop === 'value') {
        extractedValue = String(coords.value ?? '');
      } else {
        extractedValue = String(coords.text ?? '');
      }
    }
  } else if (item.selector) {
    const extractFunc = (sel: string, p: string, attr?: string) => {
      function queryDeep(selector: string, root: ParentNode = document): Element | null {
        if (!root || !selector) return null;
        if (selector.includes('>>>') || selector.includes('/deep/')) {
          const parts = selector
            .split(/>>>|\/deep\//)
            .map((s) => s.trim())
            .filter(Boolean);
          let cur: ParentNode[] = [root];
          for (let i = 0; i < parts.length; i++) {
            const sub = parts[i];
            const next: Element[] = [];
            for (const c of cur) {
              const res = queryDeep(sub, c);
              if (res) next.push(res);
            }
            if (i === parts.length - 1) return next[0] || null;
            const nextCtx: ParentNode[] = [];
            for (const n of next) {
              const sr = n.shadowRoot || (n as any).__shadowRoot;
              if (sr) nextCtx.push(sr);
              else nextCtx.push(n);
            }
            cur = nextCtx;
            if (cur.length === 0) return null;
          }
        }
        try {
          const direct = root.querySelector(selector);
          if (direct) return direct;
        } catch {}
        const all = root.querySelectorAll('*');
        for (let i = 0; i < all.length; i++) {
          const sr = all[i].shadowRoot || (all[i] as any).__shadowRoot;
          if (sr) {
            const found = queryDeep(selector, sr);
            if (found) return found;
          }
        }
        return null;
      }
      const el = queryDeep(sel);
      if (!el) return null;
      if (p === 'attribute' && attr) return el.getAttribute(attr) ?? '';
      if (p === 'value') return (el as HTMLInputElement).value ?? '';
      return (el as HTMLElement).innerText ?? el.textContent ?? '';
    };
    const initialExtractSelectorTarget =
      item.frameId !== undefined ? { tabId, frameIds: [item.frameId] } : { tabId };
    const selRes = await executeScript(tabId, {
      target: initialExtractSelectorTarget,
      func: extractFunc,
      args: [item.selector, prop, item.attributeName || ''],
    });
    let val = selRes?.[0]?.result;
    if (val === null || val === undefined) {
      const frameTarget =
        item.frameId !== undefined
          ? { tabId, frameIds: [item.frameId] }
          : { tabId, allFrames: true };
      const frameResults = await executeScript(tabId, {
        target: frameTarget,
        func: extractFunc,
        args: [item.selector, prop, item.attributeName || ''],
      });
      const match = frameResults.find((r: any) => r.result !== null && r.result !== undefined);
      if (match) val = match.result;
    }
    extractedValue = String(val ?? '');
  }

  const varName = item.variableName || `var_${actionIndex}`;
  return {
    extracted: true,
    variableName: varName,
    value: extractedValue,
    property: prop,
  };
}
