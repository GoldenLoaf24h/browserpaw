export interface InputValuePreview {
  value?: string;
  valueLength?: number;
  valueTruncated?: true;
}

export function getInputValuePreview(element: HTMLElement, limit: number): InputValuePreview {
  if (
    element instanceof HTMLInputElement &&
    ['password', 'file', 'hidden'].includes(element.type)
  ) {
    return {};
  }

  const value =
    element instanceof HTMLInputElement ||
    element instanceof HTMLTextAreaElement ||
    element instanceof HTMLSelectElement
      ? element.value
      : element.innerText?.trim() || undefined;
  if (value === undefined) return {};
  if (value.length <= limit) return { value };

  // Avoid cutting a surrogate pair at the preview boundary.
  const last = value.charCodeAt(limit - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit;
  return { value: value.slice(0, end), valueLength: value.length, valueTruncated: true };
}
