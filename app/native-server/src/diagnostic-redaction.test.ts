import type { CallToolResult } from 'chrome-mcp-shared';
import { parseCommand } from 'chrome-mcp-shared';
import { performance } from 'node:perf_hooks';
import { protectDiagnosticResult, redactDiagnosticText } from './diagnostic-redaction';
import { assertBatchStep } from './command-utils';

describe('diagnostic result redaction', () => {
  const diagnostic = (data: Record<string, unknown>): CallToolResult => ({
    content: [{ type: 'text', text: JSON.stringify(data) }],
    structuredContent: data,
  });

  it('masks opaque cookie values even when their names are ordinary', () => {
    const data = diagnostic({ items: [{ name: 'theme', value: 'opaque-fixture' }] });
    const result = protectDiagnosticResult(parseCommand(['cookies', 'list']), data);
    expect(result.structuredContent).toEqual({
      items: [{ name: 'theme', value: '<redacted>' }],
      redacted: true,
    });
    expect(JSON.stringify(result)).not.toContain('opaque-fixture');
  });

  it.each(
    [
      ['storage', 'get', 'token', '--reveal'],
      ['network', 'list', '--reveal'],
    ].map((argv) => [argv]),
  )('rejects explicit reveal from replayable command steps %j', (argv) => {
    expect(() => assertBatchStep(parseCommand(argv))).toThrow(
      '--reveal is available only on direct commands.',
    );
  });

  it('preserves ordinary storage values and masks sensitive keys', () => {
    const command = parseCommand(['storage', 'get', 'theme']);
    expect(
      protectDiagnosticResult(command, diagnostic({ key: 'theme', value: 'dark' })),
    ).toMatchObject({ structuredContent: { value: 'dark' } });
    expect(
      protectDiagnosticResult(command, diagnostic({ key: 'sessionId', value: 'opaque' })),
    ).toMatchObject({ structuredContent: { value: '<redacted>' } });
  });

  it('keeps reveal out of generated receipts and redacts exported JSON bytes', () => {
    const command = parseCommand(['network', 'show', 'fixture', '--reveal']);
    const data = diagnostic({
      file: { bytes: 1 },
      request: {
        url: 'https://example.test/path?token=opaque-fixture&view=1',
        specificRequestHeaders: { 'Proxy-Authorization': 'opaque-fixture', Accept: 'json' },
      },
    });
    data.content.push({
      type: 'resource',
      resource: {
        uri: 'browserpaw://fixture',
        mimeType: 'application/json',
        blob: Buffer.from('{"secret":"opaque-fixture","count":2}').toString('base64'),
      },
    });
    expect(protectDiagnosticResult(command, data)).toBe(data);
    const result = protectDiagnosticResult(command, data, true);
    const resource = result.content[1];
    expect(resource.type).toBe('resource');
    if (resource.type !== 'resource' || typeof resource.resource.blob !== 'string')
      throw new Error('Expected a JSON resource');
    const body = Buffer.from(resource.resource.blob, 'base64').toString();
    expect(body).toBe('{"secret":"<redacted>","count":2}');
    expect(result.structuredContent?.file).toEqual({ bytes: Buffer.byteLength(body) });
    expect(JSON.stringify(result)).not.toContain('opaque-fixture');
    expect(JSON.stringify(result)).toContain('Accept');
  });

  it('masks sensitive HTML input and meta values in either attribute order', () => {
    const data = diagnostic({
      first: '<input name="password" value="opaque-fixture">',
      second: "<input value='opaque-fixture' id='sessionId'>",
      meta: '<meta name="csrf-token" content="opaque-fixture">',
      ordinary: '<input name="theme" value="dark">',
    });
    const result = protectDiagnosticResult(parseCommand(['network', 'show', 'fixture']), data);
    expect(JSON.stringify(result)).not.toContain('opaque-fixture');
    expect(JSON.stringify(result)).toContain('dark');
  });

  it('masks semicolon-delimited cookie pairs while preserving ordinary pairs', () => {
    const data = diagnostic({
      cookie: 'sessionId=opaque-fixture; theme=dark; csrf_token=opaque-fixture',
      note: 'theme=dark; lang=en',
    });
    const result = protectDiagnosticResult(parseCommand(['cookies', 'list']), data);
    expect(JSON.stringify(result)).not.toContain('opaque-fixture');
    expect(JSON.stringify(result)).toContain('theme=dark');
    expect(JSON.stringify(result)).toContain('lang=en');
  });

  it('preserves subsequent query parameters on URLs containing sensitive query keys', () => {
    const data = diagnostic({
      requests: [{ url: 'https://example.test/path?token=opaque-fixture&view=1' }],
    });
    const result = protectDiagnosticResult(parseCommand(['network', 'list']), data);
    expect(result.structuredContent).toMatchObject({
      requests: [{ url: 'https://example.test/path?token=<redacted>&view=<redacted>' }],
      redacted: true,
    });
  });

  it.each(['stop', 'show'])(
    'masks every query value and URL-bearing header in network %s output',
    (action) => {
      const request = {
        url: 'https://example.test/path?token=opaque-fixture&email=a%40b&view=1',
        specificRequestHeaders: {
          Referer: 'https://example.test/search?q=private-query&token=opaque-fixture',
          Origin: 'https://example.test',
        },
      };
      const data =
        action === 'show'
          ? diagnostic({ request })
          : diagnostic({
              tabUrl: 'https://example.test/?email=a%40b',
              tabTitle: '127.0.0.1:31894/interact?search=private-query&token=opaque-fixture',
              commonRequestHeaders: {
                Referer: 'https://example.test/inbox?search=private-query',
              },
              requests: [request],
            });
      const result = protectDiagnosticResult(parseCommand(['network', action]), data);
      const json = JSON.stringify(result);
      expect(json).not.toContain('opaque-fixture');
      expect(json).not.toContain('a%40b');
      expect(json).not.toContain('private-query');
      expect(json).toContain(
        'https://example.test/path?token=<redacted>&email=<redacted>&view=<redacted>',
      );
      expect(json).toContain('https://example.test/search?q=<redacted>&token=<redacted>');
      if (action === 'stop') {
        expect(json).toContain('127.0.0.1:31894/interact?search=<redacted>&token=<redacted>');
      }
      expect(json).toContain('https://example.test');
    },
  );

  it('masks password inputs and autocomplete password fields even without sensitive names', () => {
    const data = diagnostic({
      typed: '<input type="password" value="opaque-fixture">',
      currentPassword: '<input autocomplete="current-password" value="opaque-fixture">',
      newPassword: "<input autocomplete='new-password' value='opaque-fixture'>",
      quotedGt: '<input title="a>b" type="password" value="opaque-fixture">',
      ordinary: '<input type="text" value="dark">',
    });
    const result = protectDiagnosticResult(parseCommand(['network', 'show', 'fixture']), data);
    const json = JSON.stringify(result);
    expect(json).not.toContain('opaque-fixture');
    expect(json).toContain('dark');
    // The quoted `>` must survive parsing rather than truncating the tag.
    expect(json).toContain('a>b');
  });

  it('masks bare session-style cookie names while preserving ordinary pairs', () => {
    const data = diagnostic({
      note: 'session=opaque-fixture; sessid=opaque-fixture; PHPSESSID=opaque-fixture; JSESSIONID=opaque-fixture; theme=dark; lang=en',
    });
    const result = protectDiagnosticResult(parseCommand(['cookies', 'list']), data);
    const json = JSON.stringify(result);
    expect(json).not.toContain('opaque-fixture');
    expect(json).toContain('theme=dark');
    expect(json).toContain('lang=en');
  });

  it('redacts a long run of bare question marks in linear time', () => {
    const input = '?'.repeat(16000);
    redactDiagnosticText('?'.repeat(1000));
    const start = performance.now();
    const output = redactDiagnosticText(input);
    const elapsed = performance.now() - start;
    expect(output).toBe(input);
    expect(elapsed).toBeLessThan(5);
  });
});
