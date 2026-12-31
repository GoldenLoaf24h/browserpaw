import { createErrorResponse, type ToolResult } from '@/common/tool-handler';
import { cdpSessionManager } from '@/utils/cdp-session-manager';
import { formatDeltaChangeSummary } from '@/utils/delta-helper';
import { snapshotCacheManager, snapshotObservationKey } from '@/utils/snapshot-cache-manager';
import {
  computeTextDiffForTab,
  resolveSnapshotTextBudgetBytes,
  snapshotTextCacheKey,
} from '@/utils/snapshot-text-diff';
import { scrubUrl } from '@/utils/url-sanitizer';
import { describeFrameCoverage } from '@/utils/frame-coverage';
import { observationPriority } from '@/utils/observation-priority';
import { rankObservationByHint } from '@/utils/observation-hint';
import { formatErrorForAgent, truncateTextToBytes } from 'chrome-mcp-shared';
import { executeInPage } from './in-page-engine';
import { renderCompactElementLine } from './dom-indexer/compact-renderer';
import { STANDARD_OBSERVATION_ELEMENT_LIMIT } from './dom-indexer/standard-observation';
import {
  rebuildTreeAfterAxFusion,
  roundRobinUniqueByFrame,
  mergeStandardFrames,
  scopedObservationFrames,
} from './dom-indexer/frame-merge';
import { fuseAccessibilityTreeIntoElements, needsAxFusion } from './read-dom-ax';
import type { ReadDOMParams } from './read-dom';

const axFusionReuseCache = new Map<number, { key: string; nodes: any[] }>();
const AX_FUSION_MAX_DOCUMENT_NODES = 500;
if (typeof chrome !== 'undefined' && chrome.tabs?.onRemoved?.addListener) {
  try {
    chrome.tabs.onRemoved.addListener((closedTabId: number) => {
      axFusionReuseCache.delete(closedTabId);
    });
  } catch {}
}

/**
 * Group every indexed line with the `~` omission/continuation lines that
 * immediately follow it. Select option budgets emit these lines after their
 * `[ref]`, so they must page together with the element they describe.
 */
function isContinuationLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith('~') || /^<!--\s*\[/.test(trimmed);
}

function buildElementBlocks(lines: string[]): Map<number, string[]> {
  const blocks = new Map<number, string[]>();
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^\[(\d+)\]/);
    if (!match) continue;
    const block = [lines[i]];
    let next = i + 1;
    while (next < lines.length && !/^\[\d+\]/.test(lines[next])) {
      if (!isContinuationLine(lines[next])) break;
      block.push(lines[next]);
      next++;
    }
    blocks.set(Number(match[1]), block);
  }
  return blocks;
}

export async function readStandardDOM(
  tab: chrome.tabs.Tab & { id: number },
  args: ReadDOMParams,
): Promise<ToolResult> {
  const effectiveSelector = args.scope || args.selector;
  const prunerOpts = {
    ...(args.hint ? { hint: args.hint } : {}),
    viewportThreshold: args.viewportThreshold ?? (args.hint ? undefined : 1000),
    maxElements: STANDARD_OBSERVATION_ELEMENT_LIMIT,
    highlight: args.highlight ?? false,
    maxTextLength: args.maxTextLength,
    format: (args.format === 'fast' || !args.format ? 'compact' : args.format) as
      'compact' | 'html',
    viewportOnly: args.viewportOnly,
    activeViewportOnly: args.activeViewportOnly,
    mainOnly: args.mainOnly,
    selector: effectiveSelector,
    scope: args.scope,
    exclude: args.exclude,
    isolateModal: args.isolateModal,
    virtualizeViewport: args.virtualizeViewport,
    flattenCards: args.flattenCards,
  };
  const standardObservationKey = (args.hint ? 'ranked:' : '') + snapshotObservationKey(prunerOpts);

  // allFrames is the coverage contract: a failed broadcast must not silently
  // degrade into a main-frame-only snapshot.
  const frames = await executeInPage({ tabId: tab.id, allFrames: true }, 'inPageDOMPruner', [
    prunerOpts,
  ]);

  if (!frames || frames.length === 0) {
    return createErrorResponse('Failed to execute DOM pruning and indexing');
  }
  const results = scopedObservationFrames(frames);

  // Handle Chrome native error page (chrome-error://chromewebdata/) gracefully
  const errorPageResult = results.find((r) => r.frameId === 0 && (r?.result as any)?.isErrorPage);
  if (errorPageResult) {
    const errPayload = errorPageResult.result as any;
    const pageUrl = scrubUrl(tab.url || '');
    return {
      content: [
        {
          type: 'text',
          text: [
            `## ⚠️ Browser Navigation / Network Error`,
            ``,
            `The page at **${pageUrl || 'unknown URL'}** failed to load and is displaying Chrome's native error page (\`chrome-error://chromewebdata/\`).`,
            ``,
            `- **Reason**: ${errPayload?.error || 'Frame is showing error page'}`,
            `- **Status**: Network unreachable, DNS failure, or page crashed.`,
            ``,
            `*Tip: Please check the URL, network connection, or try navigating to a valid address using \`browserpaw nav\`.*`,
          ].join('\n'),
        },
      ],
      isError: false,
    };
  }

  // Merge multi-frame results
  const mainFrame = results.find((r) => r.frameId === 0);
  const mainData = mainFrame?.result;
  if (!mainData) {
    return createErrorResponse(
      formatErrorForAgent(mainFrame?.error ?? 'Main frame result unavailable', {
        context: 'Failed to execute DOM pruning on main frame',
      }),
    );
  }

  const { mergedData, subframeLines, assetRoutes, standardFrameBuckets } = mergeStandardFrames(
    results,
    mainFrame,
    args.format,
    renderCompactElementLine,
  );
  const standardCoveragePromise = describeFrameCoverage(tab.id, frames);
  let totalCandidates = 0;
  let omittedCandidates = 0;
  let scanTruncated = false;
  let occlusionBudgetExhausted = false;
  let documentNodeCount = 0;
  for (const frame of results) {
    if (frame.error || !frame.result || frame.result.isErrorPage) continue;
    totalCandidates += frame.result.totalCandidates ?? frame.result.elementCount;
    omittedCandidates += frame.result.omittedCandidates ?? 0;
    scanTruncated ||= frame.result.scanTruncated === true;
    occlusionBudgetExhausted ||= frame.result.occlusionBudgetExhausted === true;
    documentNodeCount += frame.result.documentNodeCount ?? 0;
  }

  // Dual-track CDP Accessibility Tree alignment & fusion (Task B5).
  // Reuse an already-attached CDP session only on bounded documents; never
  // force-attach the debugger or serialize multi-thousand-node full AX trees
  // (which cost hundreds of ms even for scoped/delta observations).
  if (
    tab.id &&
    !scanTruncated &&
    !omittedCandidates &&
    !occlusionBudgetExhausted &&
    documentNodeCount <= AX_FUSION_MAX_DOCUMENT_NODES &&
    cdpSessionManager.isAttached(tab.id) &&
    needsAxFusion(mergedData.indexedElements, mergedData.indexMap)
  ) {
    try {
      const allFramesReused =
        results.length > 0 &&
        results.every((frame) => !frame.error && (frame.result as any)?.observationReused === true);
      const axReuseKey = JSON.stringify([
        tab.url || '',
        standardObservationKey,
        results.map((frame) => [frame.frameId, frame.documentId || '']),
      ]);
      const cachedAx = allFramesReused ? axFusionReuseCache.get(tab.id) : undefined;
      if (!allFramesReused) {
        axFusionReuseCache.delete(tab.id);
      }
      const axNodes: any[] | undefined =
        cachedAx && cachedAx.key === axReuseKey
          ? cachedAx.nodes
          : await cdpSessionManager
              .sendCommand(tab.id, 'Accessibility.getFullAXTree', {})
              .then((res: any) => (res && Array.isArray(res.nodes) ? res.nodes : undefined));
      if (axNodes) {
        axFusionReuseCache.set(tab.id, { key: axReuseKey, nodes: axNodes });
        const treeChanged = fuseAccessibilityTreeIntoElements(mergedData, axNodes);
        if (treeChanged && args.format !== 'html') {
          subframeLines.splice(
            0,
            subframeLines.length,
            ...rebuildTreeAfterAxFusion(mergedData, results, mainFrame, renderCompactElementLine),
          );
        }
      }
    } catch {
      // Graceful fallback when CDP is unavailable or not attached
    }
  }
  const standardCoverage = await standardCoveragePromise;

  const fairStandardElements = roundRobinUniqueByFrame(
    standardFrameBuckets,
    (element) => element.index,
    observationPriority,
  );

  // Count the interactive subset, not every indexed element: informational
  // nodes (headings, role=alert) are indexed with isInteractive:false, and
  // reusing the total length here collapsed interactiveCount back onto
  // elementCount for the whole chrome_read_dom response.
  mergedData.interactiveCount = (mergedData.indexedElements || []).filter(
    (el) => el.isInteractive,
  ).length;
  if (subframeLines.length > 0) {
    mergedData.treeString += '\n' + subframeLines.join('\n');
  }
  if (mergedData.assets && mergedData.assets.length > 0) {
    const assetLines = mergedData.assets
      .map(
        (a) =>
          `[asset ${a.index}] ${a.kind} ${a.rect.width}x${a.rect.height} @(${a.rect.x},${a.rect.y})${a.src ? ' ' + a.src.slice(0, 120) : ''}${a.alt ? ' alt=' + JSON.stringify(a.alt.slice(0, 60)) : ''}`,
      )
      .join('\n');
    mergedData.treeString += `\n[Visual Assets: ${mergedData.assets.length} found. Pass assetIndex to browserpaw screenshot to view one.]\n${assetLines}`;
  }

  let deltaRequiresFullBaseline = false;

  // Delta DOM support: return only changed/added/removed diffs. A unified text
  // diff request always takes the text-diff path even when deltaOnly is set.
  const wantsUnifiedTextDiff = Boolean(args.textDiff || args.diffFormat === 'unified');
  if (args.deltaOnly && !wantsUnifiedTextDiff && tab.id && standardCoverage.status === 'complete') {
    const diff = snapshotCacheManager.diffWithPrevious(tab.id, mergedData.indexedElements || [], {
      representation: 'standard',
      observationKey: standardObservationKey,
    });
    deltaRequiresFullBaseline = !diff.isDelta;
    snapshotCacheManager.setSnapshot(tab.id, {
      url: scrubUrl(tab.url || ''),
      elementCount: mergedData.elementCount,
      elements: mergedData.indexedElements,
      representation: 'standard',
      observationKey: standardObservationKey,
      assetRoutes,
      coverage: standardCoverage,
    });

    if (diff.isDelta && diff.unchanged) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: true,
              unchanged: true,
              ...(mergedData.blockingOverlays
                ? { blockingOverlays: mergedData.blockingOverlays }
                : {}),
              revision: diff.revision,
              totalElements: diff.totalCurrent,
              ...(diff.reindexedCount ? { reindexedCount: diff.reindexedCount } : {}),
              ...(diff.reindexedRanges ? { reindexedRanges: diff.reindexedRanges } : {}),
              changeSummary: formatDeltaChangeSummary(diff),
              coverage: standardCoverage,
              message:
                'Page DOM unchanged since last snapshot. No new or modified interactive elements.',
            }),
          },
        ],
        isError: false,
      };
    }

    if (diff.isDelta) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              success: true,
              isDelta: true,
              ...(mergedData.blockingOverlays
                ? { blockingOverlays: mergedData.blockingOverlays }
                : {}),
              revision: diff.revision,
              changeSummary: formatDeltaChangeSummary(diff),
              addedCount: diff.added.length,
              modifiedCount: diff.modified.length,
              removedIndices: diff.removed,
              ...(diff.removedDetails ? { removedDetails: diff.removedDetails } : {}),
              ...(diff.reindexedCount ? { reindexedCount: diff.reindexedCount } : {}),
              ...(diff.reindexedRanges ? { reindexedRanges: diff.reindexedRanges } : {}),
              added: diff.added,
              modified: diff.modified,
              coverage: standardCoverage,
              ...(diff.truncated
                ? {
                    truncated: true,
                    totalAdded: diff.totalAdded,
                    totalModified: diff.totalModified,
                    totalRemoved: diff.totalRemoved,
                    summary: diff.summary,
                  }
                : {}),
            }),
          },
        ],
        isError: false,
      };
    }
  }

  // Record snapshot in cache manager (P1-6)
  const snapshot = snapshotCacheManager.setSnapshot(tab.id, {
    url: scrubUrl(tab.url || ''),
    elementCount: mergedData.elementCount,
    elements: mergedData.indexedElements,
    representation: 'standard',
    observationKey: standardObservationKey,
    assetRoutes,
    coverage: standardCoverage,
  });

  // Pagination cursor support (P1-6)
  // Decouple pagination from non-element banner and asset lines
  const totalElements = mergedData.indexedElements?.length
    ? fairStandardElements.length
    : mergedData.elementCount || 0;
  const cursor = typeof args.cursor === 'number' ? Math.max(0, args.cursor) : 0;
  const ranked = args.hint ? rankObservationByHint(fairStandardElements, args.hint) : undefined;
  const limit = typeof args.limit === 'number' && args.limit > 0 ? args.limit : ranked ? 16 : 250;

  let treeString = mergedData.treeString;
  let returnElements = mergedData.indexedElements || [];
  let hasMore = false;
  let nextCursor: number | undefined = undefined;

  const end = Math.min(cursor + limit, totalElements);
  returnElements = (ranked?.elements ?? fairStandardElements).slice(cursor, end);
  hasMore = end < totalElements;
  nextCursor = hasMore ? end : undefined;

  const allTreeLines = mergedData.treeString ? mergedData.treeString.split('\n') : [];
  const hasIndexedLines = allTreeLines.some((l) => /^\[\d+\]/.test(l));
  if (hasIndexedLines) {
    const elementBlocks = buildElementBlocks(allTreeLines);
    const firstElementLine = allTreeLines.findIndex((line) => /^\[\d+\]/.test(line));
    const lastElementLine = allTreeLines.findLastIndex((line) => /^\[\d+\]/.test(line));
    const leadingLines = cursor === 0 ? allTreeLines.slice(0, firstElementLine) : [];
    let elementRegionEnd = lastElementLine;
    while (
      elementRegionEnd + 1 < allTreeLines.length &&
      !/^\[\d+\]/.test(allTreeLines[elementRegionEnd + 1]) &&
      isContinuationLine(allTreeLines[elementRegionEnd + 1])
    ) {
      elementRegionEnd++;
    }
    const trailingLines = !hasMore ? allTreeLines.slice(elementRegionEnd + 1) : [];
    const pageElementLines = returnElements.flatMap((element) => {
      const block = elementBlocks.get(element.index);
      if (block) return block;
      const frameId = mergedData.indexMap[element.index]?.frameId;
      return [
        args.format === 'html'
          ? `[${element.index}]${element.inShadowDom ? ' [shadow]' : ''} <${element.tagName}${Object.entries(
              element.attributes || {},
            )
              .map(([key, value]) => ` ${key}="${value}"`)
              .join(
                '',
              )}${frameId && frameId !== '0' ? ` frame="${frameId}"` : ''}>${element.text ? ` "${element.text}"` : ''}</${element.tagName}>`
          : renderCompactElementLine(
              element,
              frameId && frameId !== '0' ? Number(frameId) : undefined,
            ),
      ];
    });
    treeString = [...leadingLines, ...pageElementLines, ...trailingLines].join('\n');
  } else if (totalElements !== 0 || cursor !== 0) {
    treeString = allTreeLines.slice(cursor, end).join('\n');
  }
  if (scanTruncated || omittedCandidates || occlusionBudgetExhausted) {
    const detail = [
      scanTruncated ? 'scan reached a structural or list limit' : '',
      omittedCandidates ? `${omittedCandidates} of ${totalCandidates} candidates omitted` : '',
      occlusionBudgetExhausted ? 'pointer checks reached the work limit' : '',
    ]
      .filter(Boolean)
      .join(', ');
    treeString = `[Partial observation: ${detail}. Narrow the scope or scroll and observe again.]\n${treeString}`;
  }

  const wantsTextDiff = Boolean(args.textDiff || args.diffFormat === 'unified');
  const scrubbedTabUrl = scrubUrl(tab.url || '');
  const textBudgetBytes = resolveSnapshotTextBudgetBytes(args.maxChars);
  const textCacheKey = snapshotTextCacheKey({
    observationKey: standardObservationKey,
    representation: 'standard',
    format: args.format ?? 'compact',
    limit,
    maxTextLength: args.maxTextLength,
    maxChars: args.maxChars,
    budgetBytes: textBudgetBytes,
    url: scrubbedTabUrl,
  });
  const canRecordTextBaseline =
    !ranked &&
    cursor === 0 &&
    standardCoverage.status === 'complete' &&
    !scanTruncated &&
    !omittedCandidates &&
    !occlusionBudgetExhausted;
  let textDiffResult: ReturnType<typeof computeTextDiffForTab> | undefined = undefined;
  let treeTruncated = false;
  if (wantsTextDiff) {
    textDiffResult = computeTextDiffForTab(tab.id, treeString, {
      textCacheKey,
      url: scrubbedTabUrl,
      completeCoverage: canRecordTextBaseline,
      maxBytes: textBudgetBytes,
    });
    treeString = textDiffResult.text;
  } else {
    // Persist the untruncated tree as the text-diff baseline BEFORE honouring
    // maxChars, so a later `observe --text-diff --max-chars N` still hits the
    // stored full-text baseline instead of missing the cache.
    if (canRecordTextBaseline) {
      snapshotCacheManager.setTextBaseline(tab.id, {
        text: treeString,
        textCacheKey,
        url: scrubbedTabUrl,
      });
    }
    if (typeof args.maxChars === 'number' && Number.isFinite(args.maxChars) && args.maxChars > 0) {
      const truncated = truncateTextToBytes(treeString, textBudgetBytes);
      if (truncated.truncated) {
        treeString = truncated.text;
        treeTruncated = true;
      }
    }
  }

  const resultPayload: Record<string, any> = {
    ...mergedData,
    ...(args.includeDetails
      ? {
          observations: results.map((frame) => ({
            frameId: frame.frameId,
            documentId: frame.documentId,
            reused: frame.result?.observationReused ?? null,
          })),
        }
      : {}),
    coverage: standardCoverage,
    totalCandidates,
    ...(omittedCandidates > 0 ? { omittedCandidates } : {}),
    ...(scanTruncated ? { scanTruncated: true } : {}),
    ...(occlusionBudgetExhausted ? { occlusionBudgetExhausted: true } : {}),
    ...(args.deltaOnly && (deltaRequiresFullBaseline || standardCoverage.status !== 'complete')
      ? {
          isDelta: false,
          ...(standardCoverage.status !== 'complete'
            ? {
                deltaError:
                  omittedCandidates || occlusionBudgetExhausted
                    ? 'Observation work limit reached. Complete baseline retained. No removals inferred.'
                    : 'Incomplete frame observation; complete baseline retained, no removals inferred',
              }
            : {}),
        }
      : {}),
    treeString,
    ...(treeTruncated ? { treeTruncated: true } : {}),
    ...(textDiffResult
      ? {
          diffText: textDiffResult.text,
          diffMeta: textDiffResult.meta,
          isTextDiff: textDiffResult.meta.mode === 'diff',
          ...(textDiffResult.meta.mode === 'unchanged' ? { unchanged: true } : {}),
        }
      : {}),
    ...(ranked
      ? {
          hintSummary: {
            ...ranked.summary,
            scope:
              args.viewportOnly || args.activeViewportOnly || args.viewportThreshold !== undefined
                ? 'viewport'
                : 'loaded',
            partial:
              scanTruncated ||
              treeTruncated ||
              standardCoverage.status !== 'complete' ||
              Boolean(omittedCandidates || occlusionBudgetExhausted || mergedData.virtualizedCount),
          },
        }
      : {}),
    indexedElements: returnElements,
    snapshotId: snapshot.snapshotId,
    tabUrl: scrubbedTabUrl,
    tabTitle: tab.title,
    cursor,
    limit,
    totalElements,
    assetsCount: mergedData.assets?.length ?? 0,
    omitted_elements: Math.max(0, totalElements - returnElements.length - cursor),
    hasMore,
    nextCursor,
    ...(effectiveSelector !== undefined
      ? {
          selector: effectiveSelector,
          ...(args.scope ? { scope: args.scope } : {}),
          selectorMatched: Boolean(mergedData.selectorMatched),
          ...(!mergedData.selectorMatched ||
          (mergedData.elementCount === 0 && effectiveSelector.trim().toLowerCase() === 'form')
            ? {
                message:
                  effectiveSelector.trim().toLowerCase() === 'form'
                    ? 'No elements matching selector "form" found on page. Modern div-based SPAs often do not use native <form> tags; consider targeting \'[role="form"]\' or omitting selector to scan the full container.'
                    : `No elements matching selector "${effectiveSelector}" found on page.`,
                ...(effectiveSelector.trim().toLowerCase() === 'form'
                  ? {
                      suggestion:
                        'Modern div-based SPAs often do not use native <form> tags. Try targeting \'[role="form"]\' or omitting selector to scan the full container.',
                      diagnostic:
                        'Selector "form" matched 0 elements. Modern SPAs often wrap inputs in <div> structures rather than <form>. Consider targeting \'[role="form"]\' or omitting selector.',
                    }
                  : {}),
              }
            : {}),
        }
      : {}),
    ...(args.exclude !== undefined ? { exclude: args.exclude } : {}),
    ...(mergedData.modalIsolated ? { modalIsolated: true } : {}),
    ...(mergedData.isConfirmationTrap ? { isConfirmationTrap: true } : {}),
  };

  // Default response is the pruned tree plus counters only. The detail
  // blocks (indexedElements / indexMap) have no in-extension consumer —
  // element resolution goes through the page-side isolated index map — and
  // they tripled the payload by restating what treeString already says.
  if (!args.includeDetails) {
    delete resultPayload.indexedElements;
    delete resultPayload.indexMap;
  }

  return {
    content: [
      {
        type: 'text',
        // Compact JSON: the 2-space indent alone cost ~37% of the response
        // and no consumer parses it as text.
        text: JSON.stringify(resultPayload),
      },
    ],
    isError: false,
  };
}
