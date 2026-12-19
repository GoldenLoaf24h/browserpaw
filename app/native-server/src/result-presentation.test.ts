import { describe, expect, it } from '@jest/globals';
import { CLI_HOST_CAPABILITIES } from 'chrome-mcp-shared';
import {
  NATIVE_FALLBACK_COMMAND,
  buildCapabilitySummaryFromState,
  buildOversizeControlView,
  compactChainedSnapshot,
  compactOverlayState,
  compareReadOnlyReceipts,
  computeTreePreview,
  dedupeIdenticalDiffText,
  formatAgentTextDiffSummary,
} from './result-presentation';

describe('result-presentation', () => {
  it('builds a unified capability summary with optional native protocol capabilities', () => {
    const summary = buildCapabilitySummaryFromState({
      pureCore: false,
      activeWorkflowCount: 5,
      routableWorkflowCount: 3,
      nativeProtocol: {
        ok: true,
        channel: 'native',
        mode: 'negotiated',
        negotiatedProtocol: 1,
        localRange: { min: 1, max: 1 },
        peerRange: { min: 1, max: 1 },
        capabilities: ['core.tools.v1', 'observe.text_diff.v1'],
        missingCapabilities: [],
        degradedReasons: [],
      },
    });
    expect(summary).toMatchObject({
      pureCore: false,
      bundledEnabled: true,
      nativeFallback: NATIVE_FALLBACK_COMMAND,
      activeWorkflowCount: 5,
      routableWorkflowCount: 3,
      protocolRange: { min: 1, max: 1 },
      cliHostCapabilities: expect.arrayContaining([
        CLI_HOST_CAPABILITIES.RUN_V1,
        CLI_HOST_CAPABILITIES.UNIFIED_ROUTE_SUMMARY_V1,
      ]),
      nativeCapabilities: ['core.tools.v1', 'observe.text_diff.v1'],
    });

    const withoutNative = buildCapabilitySummaryFromState({
      pureCore: true,
      activeWorkflowCount: 0,
      routableWorkflowCount: 0,
      nativeProtocol: null,
    });
    expect(withoutNative.bundledEnabled).toBe(false);
    expect(withoutNative.nativeCapabilities).toBeUndefined();
  });

  it('compacts overlay state and computes line-aligned tree previews', () => {
    expect(
      compactOverlayState({
        blockingOverlays: [
          { kind: 'modal', closeRef: 12, frameId: 0, extra: 'ignored' },
          { kind: 'banner', closeRef: 13 },
          { kind: 'modal' },
          { kind: 'modal', closeRef: 99 },
        ],
        modalIsolated: true,
        isConfirmationTrap: true,
      }),
    ).toEqual({
      blockingOverlays: [
        { kind: 'modal', closeRef: 12, frameId: 0 },
        { kind: 'floating', closeRef: 13 },
        { kind: 'modal' },
      ],
      modalIsolated: true,
      isConfirmationTrap: true,
    });

    const smallTree = '[1] button "OK"\n[2] link "Docs"';
    expect(computeTreePreview(smallTree)).toBeUndefined();
    expect(computeTreePreview(smallTree, '500', true)).toBe(smallTree);
    expect(computeTreePreview(smallTree, '64', true)).toBeUndefined();

    const largeTree = '[1] button "Header"\n' + '[2] link "Item row"\n'.repeat(600);
    const preview = computeTreePreview(largeTree);
    expect(preview).toBeDefined();
    expect(Buffer.byteLength(preview!, 'utf8')).toBeLessThanOrEqual(2048);
    expect(preview!.endsWith('Item row"')).toBe(true);
  });

  it('deduplicates identical diffText and synthesizes changeSummary from diffMeta', () => {
    const sameString: Record<string, unknown> = { treeString: 'abc', diffText: 'abc' };
    expect(dedupeIdenticalDiffText(sameString)).toBe(true);
    expect(sameString.diffText).toBeUndefined();

    const sameArtifact: Record<string, unknown> = {
      treeString: { type: 'artifact_ref', path: '/tmp/a.txt' },
      diffText: { type: 'artifact_ref', path: '/tmp/a.txt' },
    };
    expect(dedupeIdenticalDiffText(sameArtifact)).toBe(true);
    expect(sameArtifact.diffText).toBeUndefined();

    const distinct: Record<string, unknown> = { treeString: 'abc', diffText: '+def' };
    expect(dedupeIdenticalDiffText(distinct)).toBe(false);
    expect(distinct.diffText).toBe('+def');

    expect(formatAgentTextDiffSummary({ changeSummary: 'existing' })).toBe('existing');
    expect(formatAgentTextDiffSummary({ diffMeta: { mode: 'unchanged' } })).toBe(
      'no visible DOM changes',
    );
    expect(
      formatAgentTextDiffSummary({
        diffMeta: { mode: 'diff', addedLines: 3, removedLines: 1, hunkCount: 2, reindexedLines: 4 },
      }),
    ).toBe('+3 -1, 2 hunks, 4 reindexed');
    expect(
      formatAgentTextDiffSummary({ diffMeta: { mode: 'full', fallback: 'document_changed' } }),
    ).toBe('full snapshot (document_changed)');
  });

  it('builds oversize control views and compares read-only receipts cleanly', () => {
    const control = buildOversizeControlView(
      {
        tabId: 7,
        documentId: 'doc-7',
        degradedCapability: 'observe.text_diff.v1',
        textDiffFallbackReason: 'missing_capability',
        changeSummary: '+2 -0, 1 hunk',
        diffMeta: { mode: 'diff', addedLines: 2, removedLines: 0, hunkCount: 1 },
        chainedSnapshot: {
          urlChanged: true,
          changeSummary: '+1',
          blockingOverlays: [{ kind: 'modal', closeRef: 5 }],
        },
        steps: [
          {
            command: 'click',
            result: { content: [{ type: 'text', text: '{"changeSummary":"+1"}' }] },
          },
        ],
      },
      {
        extractStepData: (raw) => {
          const content = raw.content as Array<{ text?: string }> | undefined;
          return content?.[0]?.text ? JSON.parse(content[0].text) : undefined;
        },
        isStepFailure: (raw) => raw.isError === true,
      },
    );
    expect(control).toMatchObject({
      tabId: 7,
      documentId: 'doc-7',
      degradedCapability: 'observe.text_diff.v1',
      textDiffFallbackReason: 'missing_capability',
      changeSummary: '+2 -0, 1 hunk',
      chainedSnapshot: compactChainedSnapshot({
        urlChanged: true,
        changeSummary: '+1',
        blockingOverlays: [{ kind: 'modal', closeRef: 5 }],
      }),
      steps: [{ command: 'click', ok: true, changeSummary: '+1' }],
    });

    expect(
      compareReadOnlyReceipts(
        { tabId: 7, resultPath: '/a', requestId: '1', changeSummary: '+1' },
        { tabId: 7, resultPath: '/b', requestId: '2', changeSummary: '+1' },
      ),
    ).toEqual({
      equal: true,
      mismatchedKeys: [],
      hostOnlyKeys: [],
      legacyOnlyKeys: [],
    });

    expect(compareReadOnlyReceipts({ tabId: 7, legacyOnly: 1 }, { tabId: 8, hostOnly: 2 })).toEqual(
      {
        equal: false,
        mismatchedKeys: ['tabId'],
        hostOnlyKeys: ['hostOnly'],
        legacyOnlyKeys: ['legacyOnly'],
      },
    );
  });
});
