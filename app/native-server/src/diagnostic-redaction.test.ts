import type { CallToolResult } from 'chrome-mcp-shared';
import { parseCommand } from 'chrome-mcp-shared';
import { protectDiagnosticResult } from './diagnostic-redaction';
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
});
