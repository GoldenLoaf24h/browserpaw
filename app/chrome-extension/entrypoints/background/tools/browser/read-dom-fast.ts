import { createErrorResponse, type ToolResult } from '@/common/tool-handler';
import { snapshotCacheManager, snapshotObservationKey } from '@/utils/snapshot-cache-manager';
import {
  computeTextDiffForTab,
  resolveSnapshotTextBudgetBytes,
  snapshotTextCacheKey,
} from '@/utils/snapshot-text-diff';
import { scrubUrl } from '@/utils/url-sanitizer';
import { describeFrameCoverage } from '@/utils/frame-coverage';
import { observationPriority } from '@/utils/observation-priority';
import { formatErrorForAgent, truncateTextToBytes, type IndexedElement } from 'chrome-mcp-shared';
import { executeInPage } from './in-page-engine';
import type { FastSnapshotOptions, FastSnapshotResult } from './fast-snapshot';
import { renderCompactElementLine } from './dom-indexer/compact-renderer';
import { roundRobinUniqueByFrame, scopedObservationFrames } from './dom-indexer/frame-merge';
import type { ReadDOMParams } from './read-dom';

export async function readFastDOM(
  tab: chrome.tabs.Tab & { id: number },
  args: ReadDOMParams,
): Promise<ToolResult> {
  const unsupportedFastOptions = [
    args.flattenCards ? 'flattenCards' : null,
    args.virtualizeViewport ? 'virtualizeViewport' : null,
  ].filter((value): value is string => Boolean(value));
  if (unsupportedFastOptions.length > 0) {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            status: 'blocked',
            code: 'unsupported_fast_options',
            unsupported: unsupportedFastOptions,
          }),
        },
      ],
      isError: true,
    };
  }
  const effectiveSelector = args.scope || args.selector;
  const fastObservationKey = snapshotObservationKey({
    ...args,
    selector: effectiveSelector,
  });
  const fastOpts: FastSnapshotOptions = {
    legacyVisibility: args.legacyVisibility,
    selector: effectiveSelector,
    scope: args.scope,
    exclude: args.exclude,
    viewportThreshold: args.viewportThreshold,
    viewportOnly: args.viewportOnly,
    activeViewportOnly: args.activeViewportOnly,
    mainOnly: args.mainOnly,
    isolateModal: args.isolateModal,
    limit: args.limit,
    maxTextLength: args.maxTextLength,
    includeDetails: Boolean(args.includeDetails),
  };

  const frames = await executeInPage<FastSnapshotResult>(
    { tabId: tab.id, allFrames: true },
    'inPageFastSnapshot',
    [fastOpts],
  );

  const snapRes = scopedObservationFrames(frames);
  const mainFrame = snapRes.find((r) => r.frameId === 0);
  const fastData = mainFrame?.result as any;
  if (fastData?.isErrorPage) {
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
            `- **Reason**: ${fastData?.error || 'Frame is showing error page'}`,
            `- **Status**: Network unreachable, DNS failure, or page crashed.`,
            ``,
            `*Tip: Please check the URL, network connection, or try navigating to a valid address using \`browserpaw nav\`.*`,
          ].join('\n'),
        },
      ],
      isError: false,
    };
  }
  if (!mainFrame || !fastData) {
    return createErrorResponse(
      formatErrorForAgent(mainFrame?.error ?? 'Main frame result unavailable', {
        context: 'Failed to execute fast DOM snapshot',
      }),
    );
  }

  const coveragePromise = describeFrameCoverage(tab.id, frames);
  const subFrames = snapRes.filter(
    (r) => r !== mainFrame && r.result && !(r.result as any).isErrorPage,
  );
  const elementsByIndex = new Map<number, any>();
  const snapshotElements: any[] = [];

  const processActionsToElements = (actions: any[], frameId: number) => {
    for (const a of actions) {
      if (!/^e\d+$/.test(a.id)) continue;
      const index = Number(a.id.slice(1));
      const existing = elementsByIndex.get(index);
      if (existing) {
        if (a.kind === 'fill' && a.value && existing.attributes) {
          existing.attributes.value = a.value;
        }
        continue;
      }
      const actionText = a.label || a.name || '';
      const rect = a.rect
        ? {
            x: a.rect.x ?? 0,
            y: a.rect.y ?? 0,
            width: a.rect.w ?? a.rect.width ?? 0,
            height: a.rect.h ?? a.rect.height ?? 0,
          }
        : { x: 0, y: 0, width: 0, height: 0 };
      const entry = {
        index,
        tagName: a.role || a.kind || 'element',
        isInteractive: true,
        ...(a.withinFocusScope ? { withinFocusScope: true } : {}),
        ...(a.semanticRef ? { semanticRef: a.semanticRef } : {}),
        frameId: frameId !== 0 ? frameId : undefined,
        attributes: {
          role: a.role,
          name: actionText,
          ...(a.domId ? { id: a.domId } : {}),
          ...(frameId !== 0 ? { frame: String(frameId) } : {}),
          ...(a.kind === 'fill' && typeof a.value === 'string' && a.value !== ''
            ? { value: a.value }
            : {}),
          ...(a.current_value ? { current_value: a.current_value } : {}),
          ...(a.invalid ? { invalid: 'true' } : {}),
          ...(a.invalidReason ? { invalidReason: a.invalidReason } : {}),
          ...(a.validationMessage ? { validationMessage: a.validationMessage } : {}),
          ...(a.required ? { required: 'true' } : {}),
          ...(a.valid !== undefined ? { valid: String(a.valid) } : {}),
          ...(a.checked !== undefined ? { checked: a.checked } : {}),
          ...(a.selected !== undefined ? { 'aria-selected': a.selected } : {}),
          ...(a.expanded !== undefined ? { 'aria-expanded': a.expanded } : {}),
          ...(a.ariaInvalid ? { 'aria-invalid': a.ariaInvalid } : {}),
          ...(a.errormessage ? { errormessage: a.errormessage } : {}),
          ...(a.description ? { description: a.description } : {}),
          ...(a.focused ? { focused: 'true' } : {}),
        },
        text: actionText,
        value: a.kind === 'fill' ? a.value : a.current_value,
        rect,
      };
      elementsByIndex.set(index, entry);
      snapshotElements.push(entry);
    }
  };

  processActionsToElements(fastData.actions || [], mainFrame.frameId ?? 0);
  for (const sf of subFrames) {
    processActionsToElements(sf.result?.actions || [], sf.frameId);
  }

  const mergeStructuralElements = (elements: IndexedElement[], frameId: number) => {
    for (const element of elements) {
      const existing = elementsByIndex.get(element.index);
      if (existing) {
        existing.role = element.role || existing.role;
        existing.attributes = {
          ...element.attributes,
          ...existing.attributes,
          ...(frameId !== 0 ? { frame: String(frameId) } : {}),
        };
        if (!existing.text && element.text) existing.text = element.text;
        continue;
      }
      const added = {
        ...element,
        frameId: frameId !== 0 ? frameId : undefined,
        attributes: {
          ...element.attributes,
          ...(frameId !== 0 ? { frame: String(frameId) } : {}),
        },
      };
      elementsByIndex.set(element.index, added);
      snapshotElements.push(added);
    }
  };
  mergeStructuralElements(fastData.structuralElements || [], mainFrame.frameId ?? 0);
  for (const sf of subFrames) {
    mergeStructuralElements(sf.result?.structuralElements || [], sf.frameId);
  }

  const FAST_GLOBAL_ELEMENT_LIMIT = 250;
  let frameOmittedActions = 0;
  let frameOmittedElements = 0;
  for (const frame of snapRes) {
    frameOmittedActions += frame.result?.omitted_actions || 0;
    frameOmittedElements += frame.result?.omitted_elements || 0;
  }
  const totalElements = snapshotElements.length + frameOmittedElements;
  const userLimit = typeof args.limit === 'number' && args.limit > 0 ? args.limit : undefined;
  const effectiveLimit =
    userLimit !== undefined
      ? Math.min(userLimit, FAST_GLOBAL_ELEMENT_LIMIT)
      : FAST_GLOBAL_ELEMENT_LIMIT;

  const allInteractiveActions: any[] = [];
  for (const a of fastData.actions || []) {
    if (/^e\d+$/.test(a.id)) allInteractiveActions.push(a);
  }
  for (const sf of subFrames) {
    for (const a of sf.result?.actions || []) {
      if (/^e\d+$/.test(a.id)) allInteractiveActions.push(a);
    }
  }

  const byFrame = snapRes.map((frame) => {
    const actions = (frame.result?.actions || []).filter((a: any) => /^e\d+$/.test(a.id));
    const seenElementIds = new Set<number>();
    const elementIds: number[] = [];
    for (const action of actions) {
      const numericId = Number(action.id.slice(1));
      if (seenElementIds.has(numericId)) continue;
      seenElementIds.add(numericId);
      elementIds.push(numericId);
    }
    for (const element of frame.result?.structuralElements || []) {
      if (seenElementIds.has(element.index)) continue;
      seenElementIds.add(element.index);
      elementIds.push(element.index);
    }
    return { frameId: frame.frameId, actions, elementIds };
  });
  const selectedByFrame = new Map<number, any[]>();
  for (const frame of byFrame) selectedByFrame.set(frame.frameId, []);
  const priorities = new Map(
    snapshotElements.map((element) => [element.index, observationPriority(element)]),
  );
  const chosenElementIds = new Set(
    roundRobinUniqueByFrame(
      byFrame.map((frame) => ({ frameId: frame.frameId, items: frame.elementIds })),
      (elementId) => elementId,
      (elementId) => priorities.get(elementId) || 0,
      effectiveLimit,
    ),
  );

  const allUniqueElementIds = new Set<number>();
  for (const frame of byFrame) {
    for (const elementId of frame.elementIds) allUniqueElementIds.add(elementId);
  }

  const retainedElementIds = chosenElementIds;
  let actionRecordCount = 0;
  const selectActionCounts = new Map<number, number>();
  for (const frame of byFrame) {
    for (const action of frame.actions) {
      if (retainedElementIds.has(Number(action.id.slice(1)))) {
        const numericId = Number(action.id.slice(1));
        if (action.kind === 'select') {
          const count = selectActionCounts.get(numericId) || 0;
          if (count >= 50) continue;
          selectActionCounts.set(numericId, count + 1);
        }
        selectedByFrame.get(frame.frameId)!.push(action);
        actionRecordCount++;
      }
    }
  }
  const omitted_elements =
    Math.max(0, allUniqueElementIds.size - retainedElementIds.size) + frameOmittedElements;
  const omittedDueToBudget = allInteractiveActions.length - actionRecordCount;

  const totalOmittedActions = frameOmittedActions + omittedDueToBudget;

  const retainedActionIds = new Set([...selectedByFrame.values()].flat().map((a) => a.id));
  const pagedElements = snapshotElements
    .filter((e) => retainedElementIds.has(e.index))
    .sort((a, b) => (priorities.get(b.index) ?? 0) - (priorities.get(a.index) ?? 0));

  const coverage = await coveragePromise;
  const snapshot = snapshotCacheManager.setSnapshot(tab.id, {
    url: scrubUrl(tab.url || fastData.url),
    elementCount: pagedElements.length,
    elements: pagedElements,
    representation: 'fast',
    observationKey: fastObservationKey,
    coverage,
  });

  if (args.highlight) {
    try {
      await executeInPage({ tabId: tab.id, allFrames: true }, 'inPageRenderHighlights', []);
    } catch {}
  }

  const treeLines: string[] = [];
  if (fastData.modalIsolated) {
    treeLines.push(
      '[MODAL_ACTIVE: Focus locked to active modal. For nonessential popups only, use the close control or browserpaw dismiss --max 1, then re-observe.]',
    );
  }
  let lastFrameId = 0;
  for (const e of pagedElements) {
    const frameId = e.frameId || 0;
    if (frameId !== lastFrameId && frameId !== 0) {
      treeLines.push(`\n<!-- Frame ${frameId} -->`);
      lastFrameId = frameId;
    }
    treeLines.push(renderCompactElementLine(e, e.frameId));
  }
  let treeString = treeLines.join('\n');
  let treeTruncated = false;
  const wantsTextDiff = Boolean(args.textDiff || args.diffFormat === 'unified');
  const scrubbedFastUrl = scrubUrl(fastData.url || tab.url || '');
  const textBudgetBytes = resolveSnapshotTextBudgetBytes(args.maxChars);
  const textCacheKey = snapshotTextCacheKey({
    observationKey: fastObservationKey,
    representation: 'fast',
    format: args.format ?? 'fast',
    limit: effectiveLimit,
    maxTextLength: args.maxTextLength,
    maxChars: args.maxChars,
    budgetBytes: textBudgetBytes,
    url: scrubbedFastUrl,
    ...(fastData.modalIsolated ? { modalIsolated: true, activeModal: fastData.activeModal } : {}),
  });
  let textDiffResult: ReturnType<typeof computeTextDiffForTab> | undefined = undefined;
  if (wantsTextDiff) {
    textDiffResult = computeTextDiffForTab(tab.id, treeString, {
      textCacheKey,
      url: scrubbedFastUrl,
      completeCoverage: coverage.status === 'complete',
      maxBytes: textBudgetBytes,
    });
    treeString = textDiffResult.text;
  } else {
    // Keep the untruncated tree as the text-diff baseline before applying any
    // maxChars budget so later unified diffs still hit the stored baseline.
    if (coverage.status === 'complete') {
      snapshotCacheManager.setTextBaseline(tab.id, {
        text: treeString,
        textCacheKey,
        url: scrubbedFastUrl,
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

  const GLOBAL_BODY_TEXT_BUDGET = 6000;
  const combinedTextParts = [fastData.text || ''];
  for (const sf of subFrames) {
    if (sf.result?.text) combinedTextParts.push(sf.result.text);
  }
  const rawCombinedText = combinedTextParts.join('\n');
  let textTruncated = snapRes.some((r) => r.result?.textTruncated === true);
  let totalOmittedText = snapRes.reduce((acc, r) => acc + (r.result?.omitted_text || 0), 0);

  let combinedText = rawCombinedText;
  if (rawCombinedText.length > GLOBAL_BODY_TEXT_BUDGET) {
    textTruncated = true;
    totalOmittedText += rawCombinedText.length - GLOBAL_BODY_TEXT_BUDGET;
    combinedText = rawCombinedText.slice(0, GLOBAL_BODY_TEXT_BUDGET);
  }

  let combinedActions: any[] | undefined = undefined;
  let combinedGuards: Record<string | number, any> | undefined = undefined;
  let mergedPageKey: any[] | undefined = undefined;
  let mergedMarker: any[] | undefined = undefined;

  if (args.includeDetails) {
    const subInteractiveActions: any[] = subFrames.flatMap(
      (sf) => selectedByFrame.get(sf.frameId) || [],
    );
    const mainInteractiveActions = selectedByFrame.get(mainFrame.frameId) || [];
    const mainControlActions = (fastData.actions || []).filter((a: any) => !/^e\d+$/.test(a.id));
    const cappedInteractiveActions = [...mainInteractiveActions, ...subInteractiveActions];
    combinedActions = [...cappedInteractiveActions, ...mainControlActions];

    combinedGuards = {};
    for (const a of fastData.actions || []) {
      if (retainedActionIds.has(a.id) && typeof a.node === 'number' && fastData.guards?.[a.node]) {
        combinedGuards[a.node] = fastData.guards[a.node];
        if (subFrames.length > 0) {
          combinedGuards[a.id] = fastData.guards[a.node];
        }
      }
    }

    for (const sf of subFrames) {
      for (const a of sf.result?.actions || []) {
        if (
          retainedActionIds.has(a.id) &&
          typeof a.node === 'number' &&
          sf.result?.guards?.[a.node]
        ) {
          const numericKey = Number(a.id.slice(1));
          combinedGuards[numericKey] = sf.result.guards[a.node];
          combinedGuards[a.id] = sf.result.guards[a.node];
        }
      }
    }

    if (subFrames.length > 0) {
      const mergedInputsState = [
        ...(Array.isArray(fastData.page_key?.[6]) ? fastData.page_key[6] : []),
        ...subFrames.flatMap((sf) =>
          (Array.isArray(sf.result?.page_key?.[6]) ? sf.result.page_key[6] : []).map(
            (item: any) => [
              item[0],
              item[1],
              item[2],
              item[3],
              item[4],
              item[5],
              `frame:${sf.frameId}`,
            ],
          ),
        ),
      ];

      mergedPageKey = [
        fastData.page_key?.[0] ?? performance.timeOrigin,
        fastData.page_key?.[1] ?? (tab.url || ''),
        fastData.page_key?.[2] ?? 0,
        fastData.page_key?.[3] ?? 0,
        fastData.page_key?.[4] ?? fastData.w,
        fastData.page_key?.[5] ?? fastData.h,
        mergedInputsState,
        ...subFrames.map((sf) => ({ frameId: sf.frameId, url: sf.result?.url })),
      ];

      mergedMarker = [
        fastData.marker?.[0] ?? performance.timeOrigin,
        fastData.marker?.[1] ?? (tab.url || fastData.url),
        fastData.marker?.[2] ?? 0,
        fastData.marker?.[3] ?? 0,
        fastData.marker?.[4] ?? fastData.w,
        fastData.marker?.[5] ?? fastData.h,
        fastData.title,
        combinedText,
        combinedActions.map(({ rect, ...rest }: any) => rest),
        mergedInputsState,
      ];
    } else {
      mergedPageKey = fastData.page_key;
      mergedMarker = fastData.marker;
    }
  }

  let selectorMatched: boolean | undefined = undefined;
  if (effectiveSelector !== undefined) {
    selectorMatched = snapRes.some((r) => r.result?.selectorMatched === true);
  }

  const fastResponseData: any = { ...fastData };
  delete fastResponseData.structuralElements;
  delete fastResponseData.observationReused;

  const responseObj: any = {
    ...(args.includeDetails
      ? {
          ...fastResponseData,
          actions: combinedActions,
          guards: combinedGuards,
          page_key: mergedPageKey,
          marker: mergedMarker,
          indexedElements: pagedElements,
          omitted_actions: totalOmittedActions,
          omitted_elements,
          text: combinedText,
          observations: snapRes.map((frame) => ({
            frameId: frame.frameId,
            documentId: frame.documentId,
            reused: (frame.result as any)?.observationReused ?? null,
          })),
        }
      : {
          title: fastData.title,
          text: combinedText,
          w: fastData.w,
          h: fastData.h,
          scroll: fastData.scroll,
          scrollInfo: fastData.scrollInfo,
          omitted_actions: totalOmittedActions,
          omitted_elements,
        }),
    url: scrubbedFastUrl,
    snapshotId: snapshot.snapshotId,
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
    elementCount: pagedElements.length,
    totalElements,
    ...(textTruncated ? { textTruncated: true, omitted_text: totalOmittedText } : {}),
  };

  if (selectorMatched !== undefined) {
    responseObj.selectorMatched = selectorMatched;
  }

  responseObj.coverage = coverage;

  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(responseObj),
      },
    ],
    isError: false,
  };
}
