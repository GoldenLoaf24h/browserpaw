import { describe, expect, it, jest } from '@jest/globals';
import { COMMANDS, type CommandName, type ParsedCommand } from 'chrome-mcp-shared';
import { CLIENT_LOCAL_COMMANDS } from './command-client';
import { dispatchCommand } from './command-dispatch';
import { isOfflineRecipeCommand } from './command-utils';

jest.mock('./browser-dispatch', () => ({
  handleBrowserCall: jest.fn(async () => ({
    content: [{ type: 'text', text: JSON.stringify({ ok: true }) }],
    isError: false,
  })),
}));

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
