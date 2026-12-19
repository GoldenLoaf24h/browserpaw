import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseCommand, type CallToolResult } from 'chrome-mcp-shared';
import { syncLearnedRouting } from './learned-recipes';
import { handleManagementOperation } from './management-service';
import {
  applyHostResultPresentation,
  buildUnifiedCapabilityCatalog,
  buildUnifiedCapabilitySummary,
  resolveUnifiedPluginRoute,
} from './host-presentation';

describe('host-presentation', () => {
  let homeDir: string;

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), 'browserpaw-host-pres-'));
  });

  afterEach(() => {
    rmSync(homeDir, { recursive: true, force: true });
  });

  it('aligns capability summaries across Host catalog, learned-index, and marketplace state', async () => {
    const synced = syncLearnedRouting(homeDir);
    const index = JSON.parse(readFileSync(synced.indexPath, 'utf8')) as {
      capabilitySummary: Record<string, unknown>;
    };
    const hostSummary = buildUnifiedCapabilitySummary(homeDir);
    const catalog = buildUnifiedCapabilityCatalog(homeDir, {
      hostBuildFingerprint: 'deadbeef12345678',
    });
    const marketplace = await handleManagementOperation(
      { action: 'marketplace_list' },
      { homeDir },
    );

    expect(marketplace.ok).toBe(true);
    const marketState = marketplace.data as { capabilitySummary?: Record<string, unknown> };
    expect(index.capabilitySummary).toEqual(hostSummary);
    expect(catalog.summary).toEqual(hostSummary);
    expect(marketState.capabilitySummary).toEqual(hostSummary);
    expect(catalog.pluginsMandatory).toBe(false);
    expect(catalog.nativeFallback).toBe('browserpaw open URL --observe');
    expect(catalog.hostBuildFingerprint).toBe('deadbeef12345678');
  });

  it('resolves unified plugin routes while preserving optional native fallback', () => {
    const matched = resolveUnifiedPluginRoute(
      'https://github.com/vuejs/core',
      [],
      undefined,
      homeDir,
    );
    expect(matched.source).toBe('host');
    expect(matched.nativeFallback).toBe('browserpaw open URL --observe');
    expect(matched.preview).toMatchObject({ id: 'github-repo-readme', missing: [] });
    expect(matched.args).toEqual(['github-repo-readme', 'owner=vuejs', 'repo=core']);

    const unmatched = resolveUnifiedPluginRoute('https://example.org/page', [], undefined, homeDir);
    expect(unmatched.source).toBe('host');
    expect(unmatched.args).toBeUndefined();
    expect(unmatched.preview).toMatchObject({
      reason: 'no match',
      fallback: 'browserpaw open URL --observe',
    });
  });

  it('enriches observe results with treePreview, matchedRecipes, diffText dedupe, and diffMeta changeSummary', () => {
    const largeTree = '[1] button "Top"\n' + '[2] link "Entry"\n'.repeat(650);
    const rawObserve: CallToolResult = {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            url: 'https://github.com/vuejs/core',
            treeString: largeTree,
            diffText: largeTree,
          }),
        },
      ],
    };
    const presentedObserve = applyHostResultPresentation(
      rawObserve,
      parseCommand(['observe', '--tab', '1']),
      homeDir,
    );
    const observePayload = JSON.parse(
      (presentedObserve.content[0] as { text: string }).text,
    ) as Record<string, unknown>;
    expect(typeof observePayload.treePreview).toBe('string');
    expect(Buffer.byteLength(observePayload.treePreview as string, 'utf8')).toBeLessThanOrEqual(
      2048,
    );
    expect(observePayload.diffText).toBeUndefined();
    expect(Array.isArray(observePayload.matchedRecipes)).toBe(true);
    expect(
      (observePayload.matchedRecipes as Array<{ id: string }>).some(
        (r) => r.id === 'github-repo-readme',
      ),
    ).toBe(true);

    // Legacy extension returns diffMeta without changeSummary -> Host synthesizes changeSummary
    const legacyTextDiff: CallToolResult = {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            isTextDiff: true,
            treeString: '+[4] button "Save"',
            diffText: '+[4] button "Save"',
            diffMeta: { mode: 'diff', addedLines: 1, removedLines: 0, hunkCount: 1 },
          }),
        },
      ],
    };
    const presentedDiff = applyHostResultPresentation(
      legacyTextDiff,
      parseCommand(['observe', '--text-diff']),
      homeDir,
    );
    const diffPayload = JSON.parse((presentedDiff.content[0] as { text: string }).text) as Record<
      string,
      unknown
    >;
    expect(diffPayload.changeSummary).toBe('+1 -0, 1 hunk');
    expect(diffPayload.diffText).toBeUndefined();

    // Unmodified small payloads stay referentially identical without re-serialization
    const smallResult: CallToolResult = {
      content: [{ type: 'text', text: JSON.stringify({ ok: true, count: 1 }) }],
    };
    expect(applyHostResultPresentation(smallResult, parseCommand(['tabs']), homeDir)).toBe(
      smallResult,
    );
  });
});
