export interface InputValuePreview {
  value?: string;
  valueLength?: number;
  valueTruncated?: true;
}

const SENSITIVE_AUTOCOMPLETE = new Set([
  'current-password',
  'new-password',
  'one-time-code',
  'cc-number',
  'cc-csc',
  'cc-exp',
  'cc-exp-month',
  'cc-exp-year',
]);

const SENSITIVE_FIELD_TOKENS = new Set([
  'password',
  'passwd',
  'passcode',
  'pwd',
  'secret',
  'token',
  'otp',
  'cvv',
  'cvc',
  'ssn',
  'authorization',
  'auth',
  'oauth',
  'credential',
  'csrf',
  'xsrf',
  'session',
  'sessionid',
  'sid',
  'pin',
  'mfa',
  'ccnumber',
  'ccnum',
  'creditcard',
]);

const SENSITIVE_COMPACT_FIELD =
  /^(?:user|new|old|current)?password(?:\d+)?(?:confirm)?$|^(?:api|access|private|secret)key(?:input)?$|^(?:credit)?cardnumber$|^ccnumber$|^ccnum$|^creditcard$|^securitycode$|^(?:one)?timecode$|^verificationcode$|^socialsecuritynumber$/;

function isSensitiveField(element: HTMLInputElement | HTMLTextAreaElement): boolean {
  const autocomplete = (element.getAttribute('autocomplete') || '').trim().toLowerCase();
  // autocomplete is a space-separated token list, e.g. "section-login current-password"
  // or "billing cc-number"; only the standalone tokens carry meaning.
  for (const token of autocomplete.split(/\s+/)) {
    if (token && SENSITIVE_AUTOCOMPLETE.has(token)) return true;
  }

  const raw = `${element.name || ''} ${element.id || ''}`;
  const tokens = raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (tokens.some((token) => SENSITIVE_FIELD_TOKENS.has(token))) return true;

  return SENSITIVE_COMPACT_FIELD.test(raw.toLowerCase().replace(/[^a-z0-9]/g, ''));
}

export function getInputValuePreview(element: HTMLElement, limit: number): InputValuePreview {
  if (!(limit > 0)) return {};
  if (element instanceof HTMLInputElement) {
    if (['password', 'file', 'hidden'].includes(element.type)) return {};
    if (isSensitiveField(element)) return {};
  } else if (element instanceof HTMLTextAreaElement && isSensitiveField(element)) {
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
