/**
 * Credential-bearing query/fragment params (OAuth codes, tokens, session state)
 * are scrubbed from every URL written or returned to prevent secret leakage.
 * Pattern modeled directly after Browser-Harness (BH: src/browser_harness/recorder.py:44-53).
 */
const URL_SECRETS =
  /([?&#](?:code|access[_-]?token|id[_-]?token|refresh[_-]?token|token|assertion|client[_-]?secret|client[_-]?info|session[_-]?state|api[_-]?key|sig|signature|auth|authorization|password|passwd|pwd|secret|session|sessionid|sid|credential|csrf|xsrf)=)[^&#]+/gi;

// A userinfo segment ends at the first '/', '?' or '#'; without those
// delimiters `https://example.com?email=user@example.com` was misread as the
// userinfo `example.com?email=user`, rewriting the query into `<redacted>@`.
const URL_USERINFO = /(\b[a-z][a-z0-9+.-]*:\/\/)([^/?#\s@]+)@/gi;

export function scrubUrl(url: string | null | undefined): string {
  if (!url || typeof url !== 'string') return '';
  return url.replace(URL_USERINFO, '$1<redacted>@').replace(URL_SECRETS, '$1REDACTED');
}
