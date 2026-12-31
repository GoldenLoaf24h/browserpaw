import type { IndexedElement } from 'chrome-mcp-shared';
import { parseExplicitRole, resolveRoleFromSnapshot } from './aria-roles';
import { isSensitiveFieldDescriptor } from './input-value-preview';

/**
 * Format an indexed element into a concise, Accessibility-Tree-inspired line.
 * Omits closing tags and redundant markup, cutting token usage by 60%+.
 */
export function renderCompactElementLine(el: IndexedElement, frameId?: string | number): string {
  const tag = el.tagName.toLowerCase();
  const inputType = el.attributes?.type?.toLowerCase();
  const role =
    el.role === 'card'
      ? 'card'
      : (parseExplicitRole(el.role) ??
        resolveRoleFromSnapshot({ tagName: tag, attributes: el.attributes }) ??
        tag);
  const compactValue = (value: string | undefined) =>
    String(value || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120);

  const text = el.text || el.attributes?.['aria-label'] || el.attributes?.title;

  const parts: string[] = [`[${el.index}]`];
  if (el.isClosedShadowHost) {
    parts.push('[closed-shadow-host]');
  } else if (el.inShadowDom) {
    parts.push('[shadow]');
  }
  if (el.isComposer) {
    parts.push('[composer]');
  } else if (el.isEditor) {
    parts.push('[editor]');
  }
  parts.push(role);
  if (text) parts.push(JSON.stringify(text));

  if (
    ['table', 'grid', 'row', 'header', 'columnheader', 'rowheader', 'cell', 'gridcell'].includes(
      role,
    )
  ) {
    if (el.attributes?.tableSemantics) {
      parts.push(`tableSemantics="${compactValue(el.attributes.tableSemantics)}"`);
    }
    if (el.attributes?.tableNotice) {
      parts.push(`tableNotice="${compactValue(el.attributes.tableNotice)}"`);
    }
    if (el.attributes?.parentTable) parts.push(`table-ref=${el.attributes.parentTable}`);
    if (el.attributes?.parentRow) parts.push(`row-ref=${el.attributes.parentRow}`);
    if (el.attributes?.row) {
      const source = el.attributes.rowSource === 'aria' ? '[aria]' : '';
      parts.push(`row=${el.attributes.row}${source}`);
    }
    if (el.attributes?.column) {
      const source = el.attributes.columnSource === 'aria' ? '[aria]' : '';
      parts.push(`column=${el.attributes.column}${source}`);
    }
    if (el.attributes?.rowspan) parts.push(`rowspan=${el.attributes.rowspan}`);
    if (el.attributes?.colspan) parts.push(`colspan=${el.attributes.colspan}`);
    if (el.attributes?.['aria-sort'])
      parts.push(`sort="${compactValue(el.attributes['aria-sort'])}"`);
    if (el.attributes?.scope) parts.push(`scope="${compactValue(el.attributes.scope)}"`);
    if (el.attributes?.headerScopeSource) {
      parts.push(`headerScopeSource="${compactValue(el.attributes.headerScopeSource)}"`);
    }
    if (el.attributes?.headerDirection) {
      parts.push(`headerDirection="${compactValue(el.attributes.headerDirection)}"`);
    }
    if (el.attributes?.headers) parts.push(`headers="${compactValue(el.attributes.headers)}"`);
    if (el.attributes?.headerRefs)
      parts.push(`headerRefs="${compactValue(el.attributes.headerRefs)}"`);
    if (el.attributes?.rowHeader)
      parts.push(`rowHeader="${compactValue(el.attributes.rowHeader)}"`);
    if (el.attributes?.columnHeader) {
      parts.push(`columnHeader="${compactValue(el.attributes.columnHeader)}"`);
    }
    if (el.attributes?.headerRelation) {
      parts.push(`headerRelation="${compactValue(el.attributes.headerRelation)}"`);
    }
  }

  if (el.attributes?.id) parts.push(`#${el.attributes.id}`);
  if (el.attributes?.name && el.attributes.name !== el.text) {
    parts.push(`name="${el.attributes.name}"`);
  }
  if (el.attributes?.placeholder) parts.push(`placeholder="${el.attributes.placeholder}"`);
  if (tag === 'input' && inputType === 'password') parts.push('type="password"');
  if (tag === 'input' && inputType === 'file') {
    parts.push('type="file"');
    if (el.attributes?.accept) {
      parts.push(`accept="${compactValue(el.attributes.accept)}"`);
    }
    if (el.attributes?.multiple !== undefined) parts.push('multiple');
  }
  if (tag === 'a' && el.attributes?.href) parts.push(`href="${el.attributes.href}"`);
  if (el.value !== undefined && el.value !== '') {
    const descriptor = [
      el.attributes?.name,
      el.attributes?.id,
      el.attributes?.autocomplete,
      el.attributes?.['aria-label'],
      el.attributes?.placeholder,
      el.attributes?.label,
      el.text,
    ]
      .filter(Boolean)
      .join(' ');
    const isSensitive = isSensitiveFieldDescriptor(descriptor, inputType || '');
    const valDisplay = isSensitive || el.value === '••••••••' ? '•••' : el.value;
    parts.push(`value="${valDisplay}"`);
  }
  const label = compactValue(el.attributes?.label) || compactValue(el.attributes?.['aria-label']);
  if (
    label &&
    label !== compactValue(text) &&
    label !== compactValue(el.value) &&
    label !== '••••••••'
  ) {
    parts.push(`label=${JSON.stringify(label)}`);
  }
  if (el.attributes?.groupLabel)
    parts.push(`group=${JSON.stringify(compactValue(el.attributes.groupLabel))}`);
  if (el.attributes?.['visual-shape']) parts.push(`shape="${el.attributes['visual-shape']}"`);

  if (el.attributes?.required === 'true' || el.attributes?.required === '') parts.push('required');
  if (el.attributes?.disabled === 'true' || el.attributes?.disabled === '') parts.push('disabled');
  if (el.attributes?.invalid === 'true') {
    parts.push('invalid');
    if (el.attributes.invalidReason) {
      parts.push(`invalidReason="${compactValue(el.attributes.invalidReason)}"`);
    }
    if (el.attributes.validationMessage) {
      parts.push(`validationMessage="${compactValue(el.attributes.validationMessage)}"`);
    }
    if (el.attributes.errormessage) {
      parts.push(`errormessage="${compactValue(el.attributes.errormessage)}"`);
    }
  }
  if (el.attributes?.description) {
    parts.push(`description="${compactValue(el.attributes.description)}"`);
  }
  const checked = el.attributes?.checked ?? el.attributes?.['aria-checked'];
  if (checked === 'true' || checked === '') parts.push('checked');
  else if (checked === 'mixed' || checked === 'false') parts.push(`checked=${checked}`);
  const selected = el.attributes?.selected ?? el.attributes?.['aria-selected'];
  if (selected === 'true' || selected === '') parts.push('selected');
  else if (selected === 'false') parts.push('selected=false');
  const pressed = el.attributes?.['aria-pressed'];
  if (pressed === 'true' || pressed === 'false' || pressed === 'mixed') {
    parts.push(`pressed=${pressed}`);
  }
  const current = el.attributes?.['aria-current'];
  if (current && /^(true|page|step|location|date|time)$/.test(current)) {
    parts.push(`current=${current}`);
  }
  if (el.attributes?.['aria-expanded']) parts.push(`expanded=${el.attributes['aria-expanded']}`);
  if (el.attributes?.['aria-controls']) {
    parts.push(`aria-controls="${compactValue(el.attributes['aria-controls'])}"`);
  }
  if (el.attributes?.['aria-owns']) {
    parts.push(`aria-owns="${compactValue(el.attributes['aria-owns'])}"`);
  }
  if (el.attributes?.['data-testid']) {
    parts.push(`data-testid="${compactValue(el.attributes['data-testid'])}"`);
  }
  if (el.attributes?.focused === 'true') parts.push('focused');

  if (frameId !== undefined && frameId !== 0 && frameId !== '0') {
    parts.push(`frame="${frameId}"`);
  }

  if (el.isActionTrigger) {
    parts.push(`(action-trigger${el.actionTriggerType ? `: ${el.actionTriggerType}` : ''})`);
  }

  if (el.attributes?.['outside-viewport'] === 'true') parts.push('offscreen');
  if (el.isOccluded) {
    const hint = el.scrollToReveal ? `, scroll ${el.scrollToReveal} to reveal` : '';
    parts.push(`[occluded${el.occludedBy ? ` by ${el.occludedBy}` : ''}${hint}]`);
  }

  return parts.join(' ');
}

/**
 * In-page inspection to detect active slider verification or bot challenges.
 */
