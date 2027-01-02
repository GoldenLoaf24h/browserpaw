/**
 * Output Sanitizer - Output sanitization and length limiting utility
 *
 * Provides safe processing of JavaScript execution results:
 * 1. Sensitive information redaction (cookie/token/password, etc.)
 * 2. Output length limitation (default 50KB)
 * 3. Deep object serialization
 */

export const DEFAULT_MAX_OUTPUT_BYTES = 50 * 1024;

export interface OutputSanitizerOptions {
  maxBytes?: number;
  maxDepth?: number;
  maxArrayLength?: number;
  maxObjectKeys?: number;
  maxStringLength?: number;
}

export interface SanitizedOutput {
  text: string;
  truncated: boolean;
  redacted: boolean;
  originalBytes: number;
  capsHit?: string[];
}

const DEFAULT_MAX_DEPTH = 6;
const DEFAULT_MAX_ARRAY_LENGTH = 200;
const DEFAULT_MAX_OBJECT_KEYS = 200;
const DEFAULT_MAX_STRING_LENGTH = 10_000;

// Sensitive key markers (will be redacted)
// Reference sensitive key markers list
const SENSITIVE_KEY_MARKERS = [
  'cookie',
  'setcookie',
  'authorization',
  'proxyauthorization',
  'bearer',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'password',
  'passwd',
  'pwd',
  'secret',
  'clientsecret',
  'clientinfo',
  'signature',
  'assertion',
  'apikey',
  'session',
  'conversationid',
  'xsecsource',
  'sessionid',
  'sid',
  'csrf',
  'xsrf',
  // Additional sensitive keys
  'credential',
  'privatekey',
  'accesskey',
  'auth',
  'oauth',
  // Payment / identity / one-time secrets
  'otp',
  'cvv',
  'csc',
  'ssn',
  'passcode',
  'cardnumber',
] as const;

/**
 * Sanitize and limit length for arbitrary values
 */
export function sanitizeAndLimitOutput(
  value: unknown,
  options: OutputSanitizerOptions = {},
): SanitizedOutput {
  const maxBytes = normalizePositiveInt(options.maxBytes, DEFAULT_MAX_OUTPUT_BYTES);
  const maxDepth = normalizePositiveInt(options.maxDepth, DEFAULT_MAX_DEPTH);
  const maxArrayLength = normalizePositiveInt(options.maxArrayLength, DEFAULT_MAX_ARRAY_LENGTH);
  const maxObjectKeys = normalizePositiveInt(options.maxObjectKeys, DEFAULT_MAX_OBJECT_KEYS);
  const maxStringLength = normalizePositiveInt(options.maxStringLength, DEFAULT_MAX_STRING_LENGTH);

  const {
    value: sanitizedValue,
    redacted,
    capsHit,
  } = sanitizeValue(value, {
    maxDepth,
    maxArrayLength,
    maxObjectKeys,
    maxStringLength,
  });

  const formatted = formatValueForOutput(sanitizedValue);
  const truncated = truncateTextBytes(formatted, maxBytes);

  return {
    text: truncated.text,
    truncated: truncated.truncated,
    redacted,
    originalBytes: truncated.originalBytes,
    ...(capsHit ? { capsHit } : {}),
  };
}

/**
 * Redact sensitive information from strings
 * String sanitization with structural Base64 and cookie/query inspection
 */
export function sanitizeText(text: string): { text: string; redacted: boolean } {
  let out = text;
  let redacted = false;

  const replace = (
    re: RegExp,
    replacement: string | ((substring: string, ...args: any[]) => string),
  ) => {
    const next = out.replace(re, replacement as Parameters<typeof String.prototype.replace>[1]);
    if (next !== out) {
      out = next;
      redacted = true;
    }
  };

  // 1. Standalone whole-string inspection
  // Cookie strings are detected at any length: `document.cookie` values are
  // commonly longer than any fixed cap. The pair grammar itself separates them
  // from embedded HTML/JSON/code, so no length cap is needed here.
  if (out.includes('=') && out.includes(';') && looksLikeCookieString(out)) {
    return { text: '[BLOCKED: Cookie/query string data]', redacted: true };
  }
  // Query-string blocking stays length-capped: long payloads (HTML snippets,
  // JSON with class="a=b&c=d", URLs) would be falsely blocked wholesale, so
  // they fall through to token-level replacement below.
  if (
    out.length <= 256 &&
    out.includes('=') &&
    out.includes('&') &&
    !isCompleteHttpUrlWithoutUserinfo(out)
  ) {
    if (looksLikeQueryString(out)) {
      return { text: '[BLOCKED: Cookie/query string data]', redacted: true };
    }
  }

  // Base64 encoded payload detection with structural verification
  if (looksLikeBase64Payload(out)) {
    return { text: '[BLOCKED: Base64 encoded data]', redacted: true };
  }

  // 2. Bearer token
  replace(/\bBearer\s+([A-Za-z0-9._~+/=-]+)\b/gi, 'Bearer <redacted>');

  // 3. URL userinfo (scheme://user:password@host). The userinfo run stops at
  // '/', '?' or '#' so a query value like `?email=user@example.com` is never
  // mistaken for userinfo and rewritten into `<redacted>@example.com`.
  replace(/(\b[a-z][a-z0-9+.-]*:\/\/)([^/?#\s@]+)@/gi, '$1<redacted>@');

  // 4. JWT (3-part structure)
  replace(/\b[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '<redacted_jwt>');

  // 5. Sensitive values in URL query parameters
  replace(
    /(^|[?&#])(authorization|client[_-]?secret|client[_-]?info|session[_-]?(?:state|id)|conversation[_-]?id|xsec[_-]?(?:token|source)|access[_-]?token|refresh[_-]?token|id[_-]?token|token|assertion|signature|api[_-]?key|password|passwd|pwd|secret|session|sid|credential|auth|oauth|csrf|xsrf|code|sig)=([^&#\s]+)/gi,
    (_m, p1, p2) => `${p1}${p2}=<redacted>`,
  );

  // 6. Header-like key-value pairs (supports unquoted, single-quoted, and double-quoted values)
  // Cookie headers carry multiple ';'-separated pairs, so redact the whole
  // header line instead of only the first pair.
  replace(/\b(cookie|set-cookie)\s*[:=]\s*[^\r\n]+/gi, '$1=<redacted>');
  // Authorization headers carry a scheme plus a whitespace-separated credential
  // (Basic/Bearer/Digest); redact the whole value rather than only the scheme.
  replace(/\b(authorization|proxy-authorization)\s*[:=]\s*[^\r\n;,&#]+/gi, '$1=<redacted>');
  replace(
    /(?:"|'|\b)(set-cookie|authorization|proxy-authorization|cookie|x-api-key|api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key|client[_-]?secret|client[_-]?info|session[_-]?(?:state|id)|conversation[_-]?id|xsec[_-]?(?:token|source)|signature|assertion|password|passwd|pwd|secret|token|access[_-]?token|refresh[_-]?token|id[_-]?token|session|sid|credential|auth|oauth|csrf|xsrf)(?:"|'|\b)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;&#]+)/gi,
    (_m, key) => `${key}=<redacted>`,
  );

  // 7. Embedded Base64 data with structural markers (+, /, or ending =).
  // A bare slash is also a path separator, so slash-only chunks that are not
  // canonical Base64 or that sit in path/URL context are left intact.
  replace(/(?<!\w)[A-Za-z0-9+/]{40,}={0,2}(?!\w)/g, (match: string, offset: number) => {
    if (!hasBase64StructuralMarker(match)) return match;
    if (!isValidBase64Chunk(match)) return match;
    if (!match.includes('+') && !match.endsWith('=')) {
      if (!hasCanonicalBase64Tail(match)) return match;
      if (isPathLikeContext(out, offset, match)) return match;
    }
    return '<redacted_base64>';
  });

  return { text: out, redacted };
}

/**
 * Check if a standalone string has explicit Base64 structural characteristics.
 * Requires length to be a multiple of 4 (>= 20) and to contain Base64-specific
 * characters (+, /) or valid trailing padding (=), preventing false positives
 * on natural long identifiers, class names, and hex hashes.
 *
 * NOTE: Unadorned alphanumeric tokens without explicit Base64 markers (+, /, =)
 * or sensitive field context cannot be reliably distinguished from standard code
 * identifiers or commit hashes without false positives. Contextual key-based
 * protection in sanitizeValue handles structured credentials.
 */
function looksLikeBase64Payload(text: string): boolean {
  if (!text || text.length < 20 || text.length % 4 !== 0) return false;
  if (isStatusPath(text)) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return false;
  return text.includes('+') || text.includes('/') || text.endsWith('=');
}

function hasBase64StructuralMarker(text: string): boolean {
  return text.includes('+') || text.includes('/') || text.endsWith('=');
}

function isValidBase64Chunk(text: string): boolean {
  const padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
  if (padding > 0 && text.length % 4 !== 0) return false;
  return (text.length - padding) % 4 !== 1;
}

/**
 * Unpadded slash-only chunks can have any length, so verify the final
 * character carries only zero leftover bits: 4 bits for len % 4 === 2 and
 * 2 bits for len % 4 === 3; len % 4 === 0 has no leftover bits. This rejects
 * most ordinary path words (e.g. ".../directory") while a real Base64 payload
 * keeps its bytes when re-encoded.
 */
function hasCanonicalBase64Tail(text: string): boolean {
  const mod = text.length % 4;
  if (mod === 0) return true;
  const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const value = ALPHABET.indexOf(text[text.length - 1]);
  if (value < 0) return false;
  return mod === 2 ? (value & 15) === 0 : (value & 3) === 0;
}

/**
 * Only explicit URL/drive/`./`/`../`/`~/` context in the same
 * whitespace-delimited token protects a slash-only match; slashes elsewhere
 * must not hide a credential. A bare leading '/' is not enough: Base64 may
 * start with '/', and a relative path made only of Base64 characters cannot
 * be distinguished from a payload, so it is redacted (fail closed). Base64
 * has no colon or backslash, so those characters also mark the token as a path.
 */
function isStatusPath(value: string): boolean {
  return /^\/(?:i|[a-zA-Z0-9_]{1,15})\/status\/\d{1,20}(?:\/(?:analytics|photo\/\d{1,3}|video\/\d{1,3}))?$/.test(
    value,
  );
}

function isPathLikeContext(text: string, offset: number, match: string): boolean {
  if (isStatusPath(match)) return true;
  const delimiters = /[\s"'`<>()[\]{},;]/;
  // Bound the token scan so repeated matching on very long text stays O(1) per
  // match instead of degrading to O(n^2) across the whole string.
  const MAX_CONTEXT_WINDOW = 256;
  let start = offset;
  let remaining = MAX_CONTEXT_WINDOW;
  while (start > 0 && remaining > 0 && !delimiters.test(text[start - 1])) {
    start -= 1;
    remaining -= 1;
  }
  let end = offset + match.length;
  remaining = MAX_CONTEXT_WINDOW;
  while (end < text.length && remaining > 0 && !delimiters.test(text[end])) {
    end += 1;
    remaining -= 1;
  }
  const token = text.slice(start, end);
  const tokenOffset = offset - start;

  const scheme = token.match(/[A-Za-z][A-Za-z0-9+.-]*:\/\//);
  if (scheme && (scheme.index ?? 0) < tokenOffset) {
    const queryStart = token.search(/[?#]/);
    return queryStart < 0 || tokenOffset < queryStart;
  }
  if (token.includes('\\')) return true;
  const prefix = token.slice(0, tokenOffset);
  return (
    prefix.startsWith('./') ||
    prefix.startsWith('../') ||
    prefix.startsWith('~/') ||
    /^[A-Za-z]:[\\/]/.test(token.slice(0, tokenOffset + 1))
  );
}

/**
 * Check if string looks like a query string (key=value&key2=value2)
 */
function looksLikeQueryString(text: string): boolean {
  const s = (text || '').trim();
  if (!s || !s.includes('=') || !s.includes('&')) return false;

  const parts = s.split('&');
  if (parts.length < 2) return false;

  let pairs = 0;
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx > 0) pairs += 1;
  }
  return pairs >= 2;
}

function isCompleteHttpUrlWithoutUserinfo(text: string): boolean {
  if (!/^https?:\/\/\S+$/i.test(text)) return false;
  try {
    const url = new URL(text);
    // Keep userinfo on the existing whole-string fail-closed path.
    return !url.username && !url.password;
  } catch {
    return false;
  }
}

export function sanitizeValue(
  value: unknown,
  limits: OutputSanitizerOptions = {},
): { value: unknown; redacted: boolean; capsHit?: string[] } {
  const maxDepth = normalizePositiveInt(limits.maxDepth, DEFAULT_MAX_DEPTH);
  const maxArrayLength = normalizePositiveInt(limits.maxArrayLength, DEFAULT_MAX_ARRAY_LENGTH);
  const maxObjectKeys = normalizePositiveInt(limits.maxObjectKeys, DEFAULT_MAX_OBJECT_KEYS);
  const maxStringLength = normalizePositiveInt(limits.maxStringLength, DEFAULT_MAX_STRING_LENGTH);
  // Cycle detection must only cover the ancestors of the node being visited.
  // A global "ever visited" map mislabels shared sibling references (a DAG)
  // as [Circular] and silently drops the second occurrence.
  const ancestors = new Set<object>();
  const caps = new Set<string>();
  let redacted = false;

  const walk = (v: unknown, depth: number, publicRepositoryPath = false): unknown => {
    if (depth < 0) {
      caps.add('depth');
      return '[MaxDepth]';
    }

    if (typeof v === 'string') {
      const sanitized = publicRepositoryPath ? { text: v, redacted: false } : sanitizeText(v);
      if (sanitized.redacted) redacted = true;
      let s = sanitized.text;
      if (s.length > maxStringLength) {
        caps.add('string');
        s = `${s.slice(0, maxStringLength)}... [truncated ${s.length - maxStringLength} chars]`;
      }
      return s;
    }

    if (
      v === null ||
      typeof v === 'number' ||
      typeof v === 'boolean' ||
      typeof v === 'bigint' ||
      typeof v === 'undefined'
    ) {
      return v;
    }

    if (typeof v === 'symbol') return v.toString();
    if (typeof v === 'function') return `[Function${v.name ? `: ${v.name}` : ''}]`;

    if (typeof v !== 'object') return String(v);

    const obj = v as Record<string, unknown>;

    if (ancestors.has(obj)) return '[Circular]';

    if (Array.isArray(obj)) {
      const out: unknown[] = [];
      ancestors.add(obj);
      const len = Math.min(obj.length, maxArrayLength);
      for (let i = 0; i < len; i++) {
        out.push(walk(obj[i], depth - 1));
      }
      if (obj.length > maxArrayLength) {
        caps.add('array');
        out.push('[...truncated]');
      }
      ancestors.delete(obj);
      return out;
    }

    const out: Record<string, unknown> = Object.create(null);
    ancestors.add(obj);
    let publicRepository: string | undefined;
    if (
      typeof obj.repository === 'string' &&
      /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/.test(obj.repository)
    ) {
      const page = (obj.sources as Record<string, unknown> | undefined)?.page;
      try {
        const source = new URL(typeof page === 'string' ? page : '');
        const prefix = `/${obj.repository}`;
        if (
          source.origin === 'https://github.com' &&
          !source.username &&
          !source.password &&
          (source.pathname === prefix || source.pathname.startsWith(`${prefix}/`))
        ) {
          // Its canonical public URL proves this value is a repository path.
          if (!sanitizeText(`https://github.com/${obj.repository}`).redacted)
            publicRepository = obj.repository;
        }
      } catch {}
    }
    const keys = Object.keys(obj);
    const len = Math.min(keys.length, maxObjectKeys);
    for (let i = 0; i < len; i++) {
      const key = keys[i];
      if (typeof obj[key] !== 'boolean' && isSensitiveKey(key)) {
        out[key] = '<redacted>';
        redacted = true;
        continue;
      }
      out[key] = walk(obj[key], depth - 1, key === 'repository' && publicRepository !== undefined);
    }
    if (keys.length > maxObjectKeys) {
      caps.add('keys');
      out.__truncated__ = true;
    }
    ancestors.delete(obj);

    return out;
  };

  const sanitized = walk(value, maxDepth);
  return { value: sanitized, redacted, ...(caps.size ? { capsHit: [...caps] } : {}) };
}

export function isSensitiveKey(key: string): boolean {
  const normalized = normalizeKey(key);
  if (!normalized) return false;
  const tokens = tokenizeKey(key);
  const ordered = tokenizeKeyList(key);
  for (const marker of SENSITIVE_KEY_MARKERS) {
    // Short markers are ambiguous inside longer identifiers ('auth' inside
    // 'author', 'sid' inside 'president'), so they must match a whole token.
    const found =
      marker.length <= SHORT_MARKER_MAX_LENGTH ? tokens.has(marker) : normalized.includes(marker);
    if (!found) continue;
    if (isBenignMarkerContext(ordered, marker)) continue;
    return true;
  }
  return false;
}

// Markers up to this length are only accepted as a complete key token.
const SHORT_MARKER_MAX_LENGTH = 4;

/**
 * A sensitive-looking marker followed by a descriptive statistic/configuration
 * token names metadata about a value rather than the secret itself, e.g.
 * `signatureAlgorithm`, `assertionCount` or `tokenCount`. Those are preserved
 * so normal diagnostics are not over-redacted.
 */
const BENIGN_MARKER_SUFFIXES = new Set([
  'algorithm',
  'algo',
  'count',
  'length',
  'len',
  'size',
  'total',
  'bytes',
  'timestamp',
  'time',
  'duration',
  'ttl',
  'expiry',
  'expires',
  'expiration',
  'type',
  'kind',
  'mode',
  'policy',
  'status',
  'format',
  'limit',
  'threshold',
  'enabled',
  'disabled',
  'supported',
  'required',
  'version',
]);

function isBenignMarkerContext(orderedTokens: string[], marker: string): boolean {
  for (let i = 0; i < orderedTokens.length; i++) {
    const token = orderedTokens[i];
    if (token !== marker && !token.includes(marker)) continue;
    const next = orderedTokens[i + 1];
    if (next && BENIGN_MARKER_SUFFIXES.has(next)) return true;
  }
  return false;
}

/** Split a key into normalized tokens on separators and camelCase boundaries. */
function tokenizeKey(key: string): Set<string> {
  return new Set(tokenizeKeyList(key));
}

/** Ordered variant of {@link tokenizeKey} used for adjacent-suffix detection. */
function tokenizeKeyList(key: string): string[] {
  const tokens: string[] = [];
  for (const part of String(key || '').split(/[^a-zA-Z0-9]+/)) {
    if (!part) continue;
    // Split before a capitalized word, and between an uppercase acronym run
    // and the following capitalized word: 'XSRFHeader' -> 'XSRF', 'Header'.
    for (const word of part.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/)) {
      const normalized = normalizeKey(word);
      if (normalized) tokens.push(normalized);
    }
    const whole = normalizeKey(part);
    if (whole) tokens.push(whole);
  }
  return tokens;
}

function normalizeKey(key: string): string {
  return (key || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Check if string looks like a cookie string (key=value; key2=value2).
 *
 * Structural checks keep this safe at any length: `document.cookie` output is
 * a single line that starts with a cookie-pair (RFC 6265) or a `Cookie:`
 * header, which is what separates it from embedded HTML, JSON, or code that
 * also contains '=' and ';'.
 */
function looksLikeCookieString(text: string): boolean {
  const s = (text || '').trim();
  if (!s) return false;
  if (!s.includes('=') || !s.includes(';')) return false;
  if (/[\r\n]/.test(s)) return false;
  if (!/^(?:cookie:\s*)?[!#$%&'*+\-.^_`|~0-9A-Za-z]+=/i.test(s)) return false;

  const parts = s.split(';');
  if (parts.length < 2) return false;

  let pairs = 0;
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx > 0) pairs += 1;
  }
  return pairs >= 2;
}

function formatValueForOutput(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'undefined') return 'undefined';

  try {
    return safeJsonStringify(value);
  } catch {
    return String(value);
  }
}

function safeJsonStringify(value: unknown): string {
  const seen = new WeakSet<object>();
  return JSON.stringify(value, (_key, val) => {
    if (typeof val === 'bigint') return `${val.toString()}n`;
    if (typeof val === 'symbol') return val.toString();
    if (typeof val === 'function') return `[Function${val.name ? `: ${val.name}` : ''}]`;
    if (val && typeof val === 'object') {
      if (seen.has(val)) return '[Circular]';
      seen.add(val);
    }
    return val;
  });
}

function truncateTextBytes(
  text: string,
  maxBytes: number,
): { text: string; truncated: boolean; originalBytes: number } {
  const originalBytes = byteLength(text);
  if (originalBytes <= maxBytes) {
    return { text, truncated: false, originalBytes };
  }

  const suffix = `\n... [truncated to ${maxBytes} bytes; original ${originalBytes} bytes]`;
  const suffixBytes = byteLength(suffix);
  const budget = Math.max(0, maxBytes - suffixBytes);

  // Binary search for suitable truncation boundary
  let lo = 0;
  let hi = text.length;

  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = text.slice(0, mid);
    if (byteLength(candidate) <= budget) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  const prefix = text.slice(0, lo);
  return { text: prefix + suffix, truncated: true, originalBytes };
}

function byteLength(text: string): number {
  try {
    return new TextEncoder().encode(text).length;
  } catch {
    return text.length;
  }
}

function normalizePositiveInt(value: unknown, fallback: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.max(1, n);
}
