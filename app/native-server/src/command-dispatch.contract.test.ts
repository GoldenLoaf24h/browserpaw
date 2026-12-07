import { describe, expect, it, jest } from '@jest/globals';
import { COMMANDS, parseCommand, type CommandName, type ParsedCommand } from 'chrome-mcp-shared';
import { CLIENT_LOCAL_COMMANDS } from './command-client';
import { dispatchCommand, ensureTextContentFallback } from './command-dispatch';
import { isOfflineRecipeCommand } from './command-utils';
import { runWebfetch, type WebfetchResult } from './webfetch';

jest.mock('./browser-dispatch', () => ({
  handleBrowserCall: jest.fn(async () => ({
    content: [{ type: 'text', text: JSON.stringify({ ok: true }) }],
    isError: false,
  })),
}));

jest.mock('./webfetch', () => ({
  runWebfetch: jest.fn(),
}));

jest.mock('./recipe-offline', () => ({
  runOfflineRecipeCommand: jest.fn(() => ({ offline: 'structured-only' })),
}));

function webfetchResult(ok: boolean, status: number): WebfetchResult {
  return {
    ok,
    url: 'https://example.test/article',
    finalUrl: 'https://example.test/article',
    status,
    contentType: 'text/html',
    format: 'markdown',
    tier: 'readability',
    content: ok ? 'hello' : '',
    bytes: ok ? 5 : 0,
    truncated: false,
    redirects: 0,
    durationMs: 1,
  };
}

describe('COMMANDS exhaustive routing contract', () => {
  it('keeps CLIENT_LOCAL_COMMANDS aligned with registered COMMANDS', () => {
    for (const name of CLIENT_LOCAL_COMMANDS) {
      expect(Object.prototype.hasOwnProperty.call(COMMANDS, name)).toBe(true);
    }
  });

  it('routes every registered command to a client, offline, or native dispatcher handler', async () => {
    const commandNames = Object.keys(COMMANDS) as CommandName[];
    expect(commandNames.length).toBeGreaterThanOrEqual(100);

    const unsupported: string[] = [];
    const signal = new AbortController().signal;

    for (const name of commandNames) {
      if (CLIENT_LOCAL_COMMANDS.has(name)) continue;
      const synthetic: ParsedCommand = {
        name,
        operands: [],
        options: {},
      };
      if (isOfflineRecipeCommand(synthetic)) continue;
      try {
        await dispatchCommand(synthetic, signal);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.startsWith('Unsupported browser command ')) {
          unsupported.push(name);
        }
      }
    }

    expect(unsupported).toEqual([]);
  });
});

describe('webfetch dispatch error contract', () => {
  it.each([
    ['failed fetch', false, 404, true],
    ['successful fetch', true, 200, false],
  ])('maps a %s result to isError=%s', async (_label, ok, status, expected) => {
    jest.mocked(runWebfetch).mockResolvedValueOnce(webfetchResult(ok, status));

    const response = await dispatchCommand(
      parseCommand(['webfetch', 'https://example.test/article']),
      new AbortController().signal,
    );

    expect(response.isError).toBe(expected);
  });
});

describe('offline text content fallback', () => {
  it('fills empty content from structuredContent without dropping other fields', async () => {
    const response = await dispatchCommand(
      parseCommand(['recipe', 'lint', 'recipe.json']),
      new AbortController().signal,
    );

    expect(response.content).toEqual([
      { type: 'text', text: JSON.stringify({ offline: 'structured-only' }) },
    ]);
    expect(response.structuredContent).toEqual({ offline: 'structured-only' });
  });

  it('leaves results with content or without structuredContent untouched', () => {
    const withContent = {
      content: [{ type: 'text' as const, text: 'already textual' }],
      structuredContent: { ok: true },
      isError: false,
    };
    const withoutStructured = { content: [], isError: true };

    expect(ensureTextContentFallback(withContent)).toBe(withContent);
    expect(ensureTextContentFallback(withoutStructured)).toBe(withoutStructured);
  });
});
