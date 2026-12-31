export function cycleDialogFocus(event: KeyboardEvent, root: HTMLElement | null | undefined) {
  if (!root || event.key !== 'Tab' || event.defaultPrevented) return;
  const controls = Array.from(
    root.querySelectorAll<HTMLElement>(
      'button, input, textarea, select, a[href], summary, [tabindex]',
    ),
  ).filter(
    (item) =>
      item.tabIndex >= 0 &&
      !item.matches(':disabled') &&
      !item.closest('[inert], [hidden], .wizard-leave-active') &&
      item.getClientRects().length > 0 &&
      getComputedStyle(item).visibility === 'visible',
  );
  const first = controls[0];
  const last = controls.at(-1);
  const current = document.activeElement as HTMLElement | null;
  const outside = !current || !controls.includes(current);
  if (!outside && current !== (event.shiftKey ? first : last)) return;
  event.preventDefault();
  (event.shiftKey ? last : first)?.focus();
}
