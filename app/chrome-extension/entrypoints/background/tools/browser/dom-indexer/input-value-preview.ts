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

const SENSITIVE_CHINESE_PATTERN =
  /(密码|口令|验证码|动态码|短信码|图形码|身份证|证件号|银行卡|信用卡|卡号|安全码|密钥|私钥|令牌|pin码|支付密码|交易密码)/i;

const SENSITIVE_FIELD_PATTERN =
  /(password|passcode|secret|cc-|credit[-_]?card|cvv2?|cvc|card[-_]?number|one[-_]?time[-_]?code|otp|token|ssn|api[-_]?key|private[-_]?key|密码|口令|验证码|动态码|短信码|图形码|身份证|证件号|银行卡|信用卡|卡号|安全码|密钥|私钥|令牌|pin码|支付密码|交易密码)/i;

export function isSensitiveFieldDescriptor(descriptor: string, type = ''): boolean {
  return type.toLowerCase() === 'password' || SENSITIVE_FIELD_PATTERN.test(descriptor);
}

function isSensitiveField(element: HTMLInputElement | HTMLTextAreaElement): boolean {
  if (element.localName === 'input' && ['password', 'file', 'hidden'].includes(element.type))
    return true;
  const autocomplete = (element.getAttribute('autocomplete') || '').trim().toLowerCase();
  // autocomplete is a space-separated token list, e.g. "section-login current-password"
  // or "billing cc-number"; only the standalone tokens carry meaning.
  for (const token of autocomplete.split(/\s+/)) {
    if (token && SENSITIVE_AUTOCOMPLETE.has(token)) return true;
  }

  const ariaLabel = element.getAttribute('aria-label') || '';
  const placeholder = element.getAttribute('placeholder') || '';
  const raw = `${element.name || ''} ${element.id || ''} ${ariaLabel} ${placeholder}`;
  if (SENSITIVE_CHINESE_PATTERN.test(raw)) return true;

  const tokens = raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (tokens.some((token) => SENSITIVE_FIELD_TOKENS.has(token))) return true;

  const nameAndId = `${element.name || ''} ${element.id || ''}`;
  return SENSITIVE_COMPACT_FIELD.test(nameAndId.toLowerCase().replace(/[^a-z0-9]/g, ''));
}

export function isSensitiveControl(element: Element): boolean {
  if (element.localName !== 'input' && element.localName !== 'textarea') return false;
  return isSensitiveField(element as HTMLInputElement | HTMLTextAreaElement);
}

export function omitSensitiveEcho(element: Element, text: string): string {
  if (!text) return '';
  const field = element.localName === 'label' ? (element as HTMLLabelElement).control : element;
  if (!field || (field.localName !== 'input' && field.localName !== 'textarea')) return text;
  const value = (field as HTMLInputElement | HTMLTextAreaElement).value;
  if (!value) return text;
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (!normalized || !text.replace(/\s+/g, ' ').includes(normalized)) return text;
  return isSensitiveControl(field) ? '' : text;
}

export function getInputValuePreview(element: HTMLElement, limit: number): InputValuePreview {
  if (!(limit > 0)) return {};
  if (isSensitiveControl(element)) return {};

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
