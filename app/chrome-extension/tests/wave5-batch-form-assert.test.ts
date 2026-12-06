import { describe, it, expect, vi, beforeEach } from 'vitest';
import { batchActionsTool } from '../entrypoints/background/tools/browser/batch-actions';
import { evaluateBatchAssertion } from '../entrypoints/background/tools/browser/batch-read-actions';
import * as fillCore from '../entrypoints/background/tools/browser/fill-core';
import * as engine from '../entrypoints/background/tools/browser/in-page-engine';

describe('Wave 5: batch fill_form fail-fast and assertion target resolution', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    (globalThis as any).chrome = {
      tabs: {
        get: vi.fn().mockResolvedValue({ id: 10, url: 'https://example.com/form' }),
      },
    };
  });

  it('stops fill_form immediately after the first failed field and does not touch subsequent fields', async () => {
    const fillSpy = vi
      .spyOn(fillCore, 'performPhysicalFill')
      .mockResolvedValueOnce({
        success: false,
        committed: false,
        filledText: 'Alice',
        isTrusted: false,
        method: 'cdp_native',
        error: 'Target input is disabled',
      })
      .mockResolvedValueOnce({
        success: true,
        committed: true,
        filledText: 'Secret',
        isTrusted: true,
        method: 'cdp_native',
      });

    const res = await batchActionsTool.execute({
      tabId: 10,
      actions: [
        {
          type: 'fill_form',
          fields: [
            { index: 1, value: 'Alice' },
            { index: 2, value: 'Secret' },
            { index: 3, value: 'Extra' },
          ],
        } as any,
      ],
    });

    expect(fillSpy).toHaveBeenCalledTimes(1);
    const data = JSON.parse((res.content[0] as any).text);
    expect(data.success).toBe(false);
    expect(data.results[0].output.fields).toHaveLength(1);
  });

  it('stops fill_form immediately when a field locator is missing without filling later fields', async () => {
    const fillSpy = vi.spyOn(fillCore, 'performPhysicalFill');
    const res = await batchActionsTool.execute({
      tabId: 10,
      actions: [
        {
          type: 'fill_form',
          fields: [{ value: 'no-locator' }, { index: 2, value: 'should-not-run' }],
        } as any,
      ],
    });

    expect(fillSpy).not.toHaveBeenCalled();
    const data = JSON.parse((res.content[0] as any).text);
    expect(data.success).toBe(false);
    expect(data.results[0].output.fields).toHaveLength(1);
  });

  it.each(['valid', 'unchecked', 'not_contains', 'equals'] as const)(
    'fails assert condition "%s" when the target selector is not found',
    async (condition) => {
      vi.spyOn(batchActionsTool as any, 'safeExecuteScript').mockResolvedValue([
        { result: { found: false } },
      ]);

      const res = await batchActionsTool.execute({
        tabId: 10,
        actions: [
          {
            type: 'assert',
            selector: '#does-not-exist',
            condition,
            expectedText: condition === 'equals' ? '' : 'error',
            timeoutMs: 0,
            abortOnFailure: true,
          } as any,
        ],
      });

      expect(res.isError).toBe(true);
      const data = JSON.parse((res.content[0] as any).text);
      expect(data.assertions[0].passed).toBe(false);
      expect(data.assertions[0].error).toContain('found=false');
    },
  );

  it('still passes not_visible when the target selector is not found', async () => {
    vi.spyOn(batchActionsTool as any, 'safeExecuteScript').mockResolvedValue([
      { result: { found: false } },
    ]);

    const res = await batchActionsTool.execute({
      tabId: 10,
      actions: [
        {
          type: 'assert',
          selector: '#loading-spinner',
          condition: 'not_visible',
          timeoutMs: 0,
          abortOnFailure: true,
        } as any,
      ],
    });

    expect(res.isError).toBe(false);
    const data = JSON.parse((res.content[0] as any).text);
    expect(data.assertions[0].passed).toBe(true);
  });

  it('stops fill_form and propagates unknown when a field reports a top-level unknown status', async () => {
    const fillSpy = vi.spyOn(fillCore, 'performPhysicalFill').mockResolvedValueOnce({
      success: true,
      committed: true,
      filledText: 'Alice',
      isTrusted: true,
      method: 'cdp_native',
      status: 'unknown',
    });

    const res = await batchActionsTool.execute({
      tabId: 10,
      actions: [
        {
          type: 'fill_form',
          fields: [
            { index: 1, value: 'Alice' },
            { index: 2, value: 'Bob' },
          ],
        } as any,
      ],
    });

    expect(fillSpy).toHaveBeenCalledTimes(1);
    expect(res.isError).toBe(true);
    const data = JSON.parse((res.content[0] as any).text);
    expect(data.status).toBe('unknown');
    expect(data.retry).toBe(false);
    expect(data.results[0].status).toBe('unknown');
    expect(data.results[0].output.fields).toHaveLength(1);
    expect(data.results[0].output.fields[0].status).toBe('unknown');
  });

  it('falls back to value when an index input reports an empty text string', async () => {
    vi.spyOn(engine, 'executeInPage').mockResolvedValue([
      {
        result: {
          success: true,
          text: '',
          value: 'hello',
          disabled: false,
          ariaDisabled: false,
        },
      },
    ] as any);

    const result = await evaluateBatchAssertion(
      (async () => []) as any,
      10,
      { index: 1, condition: 'contains', expectedText: 'hello' } as any,
      0,
      undefined,
      Date.now() + 1000,
    );

    expect(result.output.actualText).toBe('hello');
    expect(result.assertion.passed).toBe(true);
    expect(result.abortError).toBeUndefined();
  });
});
