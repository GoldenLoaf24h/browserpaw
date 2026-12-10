import { getLocatorAccessibleName } from './accessible-names';
import { composedContains, composedParent } from './composed-dom';
import { type DomQueryCache } from './dom-cache';
import { getAriaReferenceText } from './element-references';

export interface FormObservationMetadata {
  label?: string;
  description?: string;
  errormessage?: string;
  invalid: boolean;
  invalidRaw?: string;
  valid?: boolean;
  required?: boolean;
  invalidReason?: string;
  validationMessage?: string;
}

export function isAriaInvalidToken(value: string | null | undefined): boolean {
  const token = (value || '').trim().toLowerCase();
  return token !== '' && token !== 'false';
}

export function readFormObservationMetadata(
  el: Element,
  cache?: DomQueryCache,
): FormObservationMetadata | null {
  const tag = el.tagName.toLowerCase();
  const role = (el.getAttribute('role') || '').trim().toLowerCase();
  const editable =
    (el as HTMLElement).isContentEditable ||
    el.getAttribute('contenteditable') === 'true' ||
    el.getAttribute('contenteditable') === '' ||
    el.getAttribute('contenteditable') === 'plaintext-only';
  const nativeControl = tag === 'input' || tag === 'textarea' || tag === 'select';
  const formRole = ['textbox', 'combobox', 'searchbox', 'spinbutton'].includes(role);
  if (!nativeControl && !editable && !formRole) return null;

  const rawInvalid = el.getAttribute('aria-invalid');
  const ariaInvalid = isAriaInvalidToken(rawInvalid);
  const validity = nativeControl ? (el as HTMLInputElement).validity : undefined;
  const invalid = ariaInvalid || validity?.valid === false;
  const invalidReason = (
    [
      'valueMissing',
      'typeMismatch',
      'patternMismatch',
      'tooShort',
      'tooLong',
      'rangeUnderflow',
      'rangeOverflow',
      'stepMismatch',
      'badInput',
      'customError',
    ] as const
  ).find((reason) => validity?.[reason]);
  const validationMessage = nativeControl ? (el as HTMLInputElement).validationMessage : '';
  const label = getLocatorAccessibleName(el, cache).replace(/\s+/g, ' ').trim().slice(0, 120);
  const description = getAriaReferenceText(el, 'aria-describedby', 120);
  const errormessage = ariaInvalid ? getAriaReferenceText(el, 'aria-errormessage', 120) : '';

  return {
    invalid,
    ...(validity ? { valid: !invalid } : {}),
    ...(el.hasAttribute('required') || el.getAttribute('aria-required') === 'true'
      ? { required: true }
      : {}),
    ...(invalidReason || ariaInvalid ? { invalidReason: invalidReason || 'aria-invalid' } : {}),
    ...(validationMessage ? { validationMessage: String(validationMessage).slice(0, 120) } : {}),
    ...(rawInvalid?.trim() ? { invalidRaw: rawInvalid.trim() } : {}),
    ...(label ? { label } : {}),
    ...(description ? { description } : {}),
    ...(errormessage ? { errormessage } : {}),
  };
}

/**
 * Shadow DOM and composed tree traversal helpers.
 * These enable penetrating Shadow DOM boundaries to find the true interactive target.
 */
export function observationFocusScope(active: Element | null): Element | null {
  const form = (active as HTMLInputElement | null)?.form;
  if (form) return form;
  for (let element = active; element; element = composedParent(element)) {
    if (element.matches('form,dialog,[role="form"],[role="dialog"],article,li,tr,[role="row"]'))
      return element;
  }
  return null;
}

export function withinObservationFocusScope(element: Element, scope: Element | null): boolean {
  return (
    !!scope && ((element as HTMLInputElement).form === scope || composedContains(scope, element))
  );
}
