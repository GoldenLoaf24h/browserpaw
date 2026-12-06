import { describe, expect, it } from 'vitest';
import { sanitizeText, sanitizeValue } from '../utils/output-sanitizer';
import { scrubUrl } from '../utils/url-sanitizer';
import { getInputValuePreview } from '../entrypoints/background/tools/browser/dom-indexer/input-value-preview';
import { sanitizeConsoleApiArgs } from '../entrypoints/background/tools/browser/console';
import { shouldClearConsoleBufferOnNavigation } from '../entrypoints/background/tools/browser/console-buffer';

describe('wave4 credential redaction', () => {
  it('scrubs URL userinfo, query secrets, and fragment tokens', () => {
    expect(scrubUrl('https://user:password@example.com/path?lang=en')).toBe(
      'https://<redacted>@example.com/path?lang=en',
    );
    expect(scrubUrl('https://example.com/callback?code=abc123&state=ok')).toBe(
      'https://example.com/callback?code=REDACTED&state=ok',
    );
    expect(scrubUrl('https://example.com/#access_token=secret')).toBe(
      'https://example.com/#access_token=REDACTED',
    );
    expect(scrubUrl('https://example.com/x?api-key=abc&client-secret=def')).toBe(
      'https://example.com/x?api-key=REDACTED&client-secret=REDACTED',
    );
    expect(scrubUrl('https://example.com/search?q=fetch&locale=en-US')).toBe(
      'https://example.com/search?q=fetch&locale=en-US',
    );
  });

  it('redacts OAuth and header credentials in free-form text without blocking benign URLs', () => {
    const callback =
      'https://app.example/callback?client_secret=s3cret&session_state=session-value&signature=sig-value';
    const sanitized = sanitizeText(callback);
    expect(sanitized.redacted).toBe(true);
    expect(sanitized.text).not.toContain('s3cret');
    expect(sanitized.text).not.toContain('session-value');
    expect(sanitized.text).not.toContain('sig-value');
    expect(sanitized.text).toContain('client_secret=<redacted>');
    expect(sanitized.text).toContain('session_state=<redacted>');
    expect(sanitized.text).toContain('signature=<redacted>');

    const userinfo = sanitizeText('open https://user:password@example.com/profile');
    expect(userinfo.redacted).toBe(true);
    expect(userinfo.text).not.toContain('password');
    expect(userinfo.text).toContain('https://<redacted>@example.com/profile');

    const header = sanitizeText('Set-Cookie: session=abc; Authorization: Bearer token-value');
    expect(header.redacted).toBe(true);
    expect(header.text).not.toContain('abc');
    expect(header.text).not.toContain('token-value');

    const oauthHeaders = sanitizeText(
      'client_secret: cs-value; session_state: ss-value; signature: sig-value; assertion: assertion-value',
    );
    expect(oauthHeaders.redacted).toBe(true);
    expect(oauthHeaders.text).not.toContain('cs-value');
    expect(oauthHeaders.text).not.toContain('ss-value');
    expect(oauthHeaders.text).not.toContain('sig-value');
    expect(oauthHeaders.text).not.toContain('assertion-value');
    expect(oauthHeaders.text).toContain('client_secret=<redacted>');
    expect(oauthHeaders.text).toContain('session_state=<redacted>');
    expect(oauthHeaders.text).toContain('signature=<redacted>');

    const hyphenated = sanitizeText('api-key: api-value; secret-key: sk-value');
    expect(hyphenated.redacted).toBe(true);
    expect(hyphenated.text).not.toContain('api-value');
    expect(hyphenated.text).not.toContain('sk-value');

    const basic = sanitizeText('Authorization: Basic dXNlcjpwYXNzd29yZA==');
    expect(basic.redacted).toBe(true);
    expect(basic.text).not.toContain('dXNlcjpwYXNzd29yZA==');
    expect(basic.text).toContain('Authorization=<redacted>');

    const embeddedCookie = sanitizeText('request headers Cookie: a=1; b=2');
    expect(embeddedCookie.redacted).toBe(true);
    expect(embeddedCookie.text).not.toContain('a=1');
    expect(embeddedCookie.text).not.toContain('b=2');

    const benign = 'https://developer.mozilla.org/api/v1/search?q=fetch&locale=en-US';
    expect(sanitizeText(benign)).toEqual({ text: benign, redacted: false });
  });

  it('redacts structured auth, cookie, and token fields while preserving normal data', () => {
    const result = sanitizeValue({
      authorization: 'Bearer abc',
      cookie: 'session=abc',
      accessToken: 'secret',
      signature: 'sig',
      assertion: 'assertion',
      clientInfo: 'client-info',
      nested: { apiKey: 'key', title: 'Hello' },
      url: 'https://example.com/path?token=secret&lang=en',
      normal: 'visible',
    });
    const value = result.value as any;
    expect(result.redacted).toBe(true);
    expect(value.authorization).toBe('<redacted>');
    expect(value.cookie).toBe('<redacted>');
    expect(value.accessToken).toBe('<redacted>');
    expect(value.signature).toBe('<redacted>');
    expect(value.assertion).toBe('<redacted>');
    expect(value.clientInfo).toBe('<redacted>');
    expect(value.nested.apiKey).toBe('<redacted>');
    expect(value.nested.title).toBe('Hello');
    expect(value.normal).toBe('visible');
    expect(value.url).toContain('token=<redacted>');
    expect(value.url).toContain('lang=en');
  });

  it('masks sensitive input previews but keeps ordinary text and textarea values', () => {
    const normal = document.createElement('input');
    normal.type = 'text';
    normal.value = 'hello';
    expect(getInputValuePreview(normal, 60)).toEqual({ value: 'hello' });

    const tokenizer = document.createElement('input');
    tokenizer.type = 'text';
    tokenizer.name = 'tokenizer';
    tokenizer.value = 'not-a-secret';
    expect(getInputValuePreview(tokenizer, 60)).toEqual({ value: 'not-a-secret' });

    const textarea = document.createElement('textarea');
    textarea.value = 'meeting notes';
    expect(getInputValuePreview(textarea, 60)).toEqual({ value: 'meeting notes' });

    const password = document.createElement('input');
    password.type = 'password';
    password.value = 'hunter2';
    expect(getInputValuePreview(password, 60)).toEqual({});

    const currentPassword = document.createElement('input');
    currentPassword.type = 'text';
    currentPassword.setAttribute('autocomplete', 'current-password');
    currentPassword.value = 'hunter2';
    expect(getInputValuePreview(currentPassword, 60)).toEqual({});

    const oneTimeCode = document.createElement('input');
    oneTimeCode.type = 'text';
    oneTimeCode.setAttribute('autocomplete', 'one-time-code');
    oneTimeCode.value = '123456';
    expect(getInputValuePreview(oneTimeCode, 60)).toEqual({});

    const cardNumber = document.createElement('input');
    cardNumber.type = 'text';
    cardNumber.setAttribute('autocomplete', 'cc-number');
    cardNumber.value = '4111111111111111';
    expect(getInputValuePreview(cardNumber, 60)).toEqual({});

    const otp = document.createElement('input');
    otp.type = 'text';
    otp.name = 'user_otp_code';
    otp.value = '654321';
    expect(getInputValuePreview(otp, 60)).toEqual({});

    const namedPassword = document.createElement('textarea');
    namedPassword.name = 'newPassword';
    namedPassword.value = 'hunter2';
    expect(getInputValuePreview(namedPassword, 60)).toEqual({});
  });
});

describe('wave4 redaction completeness regressions', () => {
  it('does not mistake a query value containing "@" for URL userinfo', () => {
    const url = 'https://example.com?email=user@example.com';
    expect(scrubUrl(url)).toBe(url);
    const sanitized = sanitizeText(`contact ${url}`);
    expect(sanitized.text).toBe(`contact ${url}`);
    expect(sanitized.text).not.toContain('<redacted>@');
  });

  it('scrubs the expanded session/credential query parameters', () => {
    expect(scrubUrl('https://example.com/x?sessionid=abc&sid=def&csrf=ghi&xsrf=jkl')).toBe(
      'https://example.com/x?sessionid=REDACTED&sid=REDACTED&csrf=REDACTED&xsrf=REDACTED',
    );
    expect(scrubUrl('https://example.com/x?credential=abc&passwd=def&pwd=ghi')).toBe(
      'https://example.com/x?credential=REDACTED&passwd=REDACTED&pwd=REDACTED',
    );
  });

  it('redacts payment/identity/one-time secret keys but keeps benign statistics', () => {
    const result = sanitizeValue({
      otp: '123456',
      cvv: '123',
      csc: '456',
      ssn: '000-00-0000',
      passcode: '9876',
      cardNumber: '4111111111111111',
      signatureAlgorithm: 'RS256',
      assertionCount: 3,
      tokenCount: 12,
      signature: 'real-signature',
      token: 'real-token',
    });
    const value = result.value as any;
    expect(value.otp).toBe('<redacted>');
    expect(value.cvv).toBe('<redacted>');
    expect(value.csc).toBe('<redacted>');
    expect(value.ssn).toBe('<redacted>');
    expect(value.passcode).toBe('<redacted>');
    expect(value.cardNumber).toBe('<redacted>');
    expect(value.signatureAlgorithm).toBe('RS256');
    expect(value.assertionCount).toBe(3);
    expect(value.tokenCount).toBe(12);
    expect(value.signature).toBe('<redacted>');
    expect(value.token).toBe('<redacted>');
  });

  it('redacts console preview.properties by declared name and drops objectId/customPreview', () => {
    const args = sanitizeConsoleApiArgs([
      {
        type: 'object',
        className: 'Object',
        objectId: '{"injectedScriptId":1,"id":7}',
        description: 'Object',
        customPreview: { header: 'Object' },
        preview: {
          type: 'object',
          overflow: false,
          properties: [
            { name: 'password', type: 'string', value: 'hunter2' },
            { name: 'username', type: 'string', value: 'alice' },
          ],
        },
      },
    ]);
    const arg = args[0] as any;
    expect(arg).not.toHaveProperty('objectId');
    expect(arg).not.toHaveProperty('customPreview');
    expect(arg.preview.properties).toEqual([
      { name: 'password', type: 'string', value: '<redacted>' },
      { name: 'username', type: 'string', value: 'alice' },
    ]);
  });

  it('detects autocomplete token lists and extra sensitive field names', () => {
    const sectionLogin = document.createElement('input');
    sectionLogin.type = 'text';
    sectionLogin.setAttribute('autocomplete', 'section-login current-password');
    sectionLogin.value = 'hunter2';
    expect(getInputValuePreview(sectionLogin, 60)).toEqual({});

    const billingCard = document.createElement('input');
    billingCard.type = 'text';
    billingCard.setAttribute('autocomplete', 'billing cc-number');
    billingCard.value = '4111111111111111';
    expect(getInputValuePreview(billingCard, 60)).toEqual({});

    for (const name of ['userPin', 'mfaCode', 'creditCard', 'ccNum', 'password2']) {
      const field = document.createElement('input');
      field.type = 'text';
      field.name = name;
      field.value = 'secret-value';
      expect(getInputValuePreview(field, 60)).toEqual({});
    }
  });

  it('returns an empty preview for a non-positive limit', () => {
    const input = document.createElement('input');
    input.type = 'text';
    input.value = 'visible';
    expect(getInputValuePreview(input, 0)).toEqual({});
    expect(getInputValuePreview(input, -5)).toEqual({});
  });

  it('does not clear an opaque-origin buffer when only the scrubbed URL would differ', () => {
    const raw = 'data:text/html,<p>x</p>#token=abc';
    expect(
      shouldClearConsoleBufferOnNavigation({
        nextOrigin: 'null',
        nextUrl: raw,
        currentOrigin: 'null',
        lastUrl: raw,
      }),
    ).toBe(false);
    expect(
      shouldClearConsoleBufferOnNavigation({
        nextOrigin: 'null',
        nextUrl: 'data:text/html,<p>y</p>',
        currentOrigin: 'null',
        lastUrl: raw,
      }),
    ).toBe(true);
    expect(
      shouldClearConsoleBufferOnNavigation({
        nextOrigin: 'https://example.com',
        nextUrl: 'https://example.com/next',
        currentOrigin: 'https://example.com',
        lastUrl: 'https://example.com/prev',
      }),
    ).toBe(false);
  });
});
