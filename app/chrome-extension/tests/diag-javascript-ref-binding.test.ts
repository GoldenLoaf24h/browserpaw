import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { javascriptTool } from '../entrypoints/background/tools/browser/javascript';
import { cdpSessionManager } from '../utils/cdp-session-manager';

const indexMapSymbol = Symbol.for('__browser_use_isolated_index_map__');

/**
 * Regression for heuristic rule 14: ref extraction must not treat comments or
 * string contents as refs, must keep underscore separators intact, and must
 * report when the 500-ref resource cap drops candidates.
 */
describe('javascript snapshot ref binding', () => {
  let executeScript: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.spyOn(cdpSessionManager, 'withSession').mockRejectedValue(
      new Error('Another debugger is already attached to this target'),
    );
    vi.spyOn(chrome.tabs, 'get').mockResolvedValue({
      id: 42,
      url: 'https://example.com/',
    } as chrome.tabs.Tab);
    executeScript = vi.fn(async (opts: { func: (...args: any[]) => unknown; args?: unknown[] }) => [
      { result: await opts.func(...(opts.args ?? [])) },
    ]);
    (chrome as unknown as { scripting: unknown }).scripting = { executeScript };
  });

  afterEach(() => {
    delete (chrome as unknown as { scripting?: unknown }).scripting;
    delete (globalThis as any)[indexMapSymbol];
    delete (globalThis as any).__browserpawRefStamps;
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  const bridgeIds = (): number[] => {
    const call = executeScript.mock.calls.find(
      ([opts]: any[]) =>
        Array.isArray(opts?.args) &&
        opts.args.length === 2 &&
        typeof opts.args[0] === 'string' &&
        opts.args[0].startsWith('data-browserpaw-ref-') &&
        Array.isArray(opts.args[1]),
    );
    return call ? [...call[0].args[1]] : [];
  };

  it('ignores comment and string numbers and keeps numeric separators intact', async () => {
    const button = document.createElement('button');
    button.id = 'target-83886087';
    document.body.appendChild(button);
    (globalThis as any)[indexMapSymbol] = new Map([[83_886_087, button]]);

    const result = await javascriptTool.execute({
      tabId: 42,
      code: '// ref 123456\nconst label = "999999";\nreturn mcp.get(83_886_087)?.id ?? label;',
    });

    expect(result.isError).toBe(false);
    expect(bridgeIds()).toEqual([83_886_087]);
  });

  it('honors explicit prefixed string arguments before the numeric scan', async () => {
    const button = document.createElement('button');
    button.id = 'target-16777218';
    document.body.appendChild(button);
    (globalThis as any)[indexMapSymbol] = new Map([[16_777_218, button]]);

    const result = await javascriptTool.execute({
      tabId: 42,
      code: 'return mcp.get("ref_16777218")?.id;',
    });

    expect(result.isError).toBe(false);
    expect(bridgeIds()).toEqual([16_777_218]);
  });

  it('reports the 500-ref cap and the dropped candidate count', async () => {
    const button = document.createElement('button');
    button.id = 'target-1';
    document.body.appendChild(button);
    (globalThis as any)[indexMapSymbol] = new Map([[1, button]]);
    const literals = Array.from({ length: 600 }, (_, index) => index + 100).join(',');

    const result = await javascriptTool.execute({
      tabId: 42,
      code: `const data = [${literals}];\nreturn mcp.get(1)?.id ? data.length : 0;`,
    });

    expect(result.isError).toBe(false);
    const payload = JSON.parse((result.content[0] as { text: string }).text);
    expect(String(payload.result)).toBe('600');
    expect(payload.refBridge).toMatchObject({
      candidateCount: 601,
      capped: true,
      droppedCount: 101,
    });
    expect(payload.warnings?.[0]).toMatch(/kept 500/i);
  });
});
