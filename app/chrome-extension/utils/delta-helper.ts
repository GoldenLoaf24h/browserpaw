import { executeInPage } from '../entrypoints/background/tools/browser/in-page-engine';
import { scopedObservationFrames } from '../entrypoints/background/tools/browser/dom-indexer/frame-merge';
import type { InputValuePreview } from '../entrypoints/background/tools/browser/dom-indexer/input-value-preview';
import {
  deltaElementPriority,
  snapshotCacheManager,
  snapshotObservationKey,
  type DomDiffResult,
  type RemovedElementDetail,
} from './snapshot-cache-manager';
import type { PrunedDOMTreeResult, ScrollInfo } from 'chrome-mcp-shared';
import { describeFrameCoverage } from './frame-coverage';
import type { ToolResult } from '@/common/tool-handler';

/** Guarded goal steps need the complete next observation, not a second summary scan. */
export async function captureGoalObservation(
  tabId: number,
  sessionId?: string,
): Promise<{ tabId: number; result: ToolResult }> {
  const { readDOMTool } = await import('../entrypoints/background/tools/browser/read-dom');
  return {
    tabId,
    result: await readDOMTool.execute({
      tabId,
      sessionId,
      format: 'fast',
      fast: true,
      includeDetails: true,
      activeViewportOnly: true,
      limit: 100,
    }),
  };
}

async function fetchCurrentDomElements(tabId: number): Promise<{
  url: string;
  elements: any[];
  blockingOverlays?: PrunedDOMTreeResult['blockingOverlays'];
  coverage: NonNullable<DomDiffResult['coverage']>;
} | null> {
  const [results, tab] = await Promise.all([
    executeInPage<PrunedDOMTreeResult>({ tabId, allFrames: true }, 'inPageDOMPruner', [
      {
        viewportThreshold: 1000,
        highlight: false,
      },
    ]),
    chrome.tabs.get(tabId).catch(() => null),
  ]);

  if (!results || results.length === 0) return null;

  const allElements: any[] = [];
  const blockingOverlays: NonNullable<PrunedDOMTreeResult['blockingOverlays']> = [];
  for (const frame of scopedObservationFrames(results)) {
    for (const overlay of frame.result?.blockingOverlays ?? []) {
      blockingOverlays.push(frame.frameId ? { ...overlay, frameId: frame.frameId } : overlay);
    }
    for (const element of frame.result?.indexedElements || []) {
      allElements.push(element);
    }
  }

  const successfulFrames = results.filter(
    (frame) => frame.result && !(frame.result as any).isErrorPage,
  ).length;
  if (successfulFrames === 0) {
    throw new Error('All-frame DOM capture failed in every reported frame');
  }
  return {
    url: tab?.url || '',
    elements: allElements,
    ...(blockingOverlays.length ? { blockingOverlays } : {}),
    coverage: await describeFrameCoverage(tabId, results),
  };
}

/**
 * Ensure baseline snapshot is established BEFORE an interaction occurs.
 * If includeDelta is requested and no valid baseline snapshot exists in cache,
 * this captures the pre-interaction state so subsequent diff will accurately
 * detect elements added/modified/removed by the immediate action (e.g. dropdowns/popups/modals).
 */
export async function ensureSnapshotBaseline(tabId: number, includeDelta?: boolean): Promise<void> {
  if (!includeDelta) return;
  if (
    snapshotCacheManager.isSnapshotValid(tabId, {
      representation: 'standard',
      observationKey: snapshotObservationKey(),
    })
  )
    return;

  try {
    const data = await fetchCurrentDomElements(tabId);
    if (!data || data.coverage.status !== 'complete') return;

    snapshotCacheManager.setSnapshot(tabId, {
      url: data.url,
      elementCount: data.elements.length,
      elements: data.elements,
      coverage: data.coverage,
    });
  } catch {
    // Non-fatal: if pre-interaction capture fails, captureDeltaIfRequested will fall back gracefully
  }
}

async function captureDeltaWithUrl(
  tabId: number,
  includeDelta?: boolean,
  delayMs = 150,
): Promise<{ delta?: DomDiffResult; currentUrl?: string }> {
  if (!includeDelta) return {};
  try {
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }

    const data = await fetchCurrentDomElements(tabId);
    if (!data) {
      return {
        delta: {
          isDelta: false,
          unchanged: false,
          revision: -1,
          added: [],
          modified: [],
          removed: [],
          totalCurrent: 0,
          error: 'All-frame DOM capture returned no frames',
          coverage: {
            status: 'failed',
            attemptedFrames: 'all',
          },
        },
      };
    }

    const allElements = data.elements;
    if (data.coverage.status !== 'complete')
      return {
        currentUrl: data.url || undefined,
        delta: {
          isDelta: false,
          unchanged: false,
          revision: -1,
          added: [],
          modified: [],
          removed: [],
          totalCurrent: allElements.length,
          coverage: data.coverage,
          error: 'Incomplete frame observation; previous baseline retained, no removals inferred',
        },
      };
    const diff = snapshotCacheManager.diffWithPrevious(tabId, allElements);
    if (data.blockingOverlays) diff.blockingOverlays = data.blockingOverlays;
    snapshotCacheManager.setSnapshot(tabId, {
      url: data.url,
      elementCount: allElements.length,
      elements: allElements,
      coverage: data.coverage,
    });

    if (!diff.isDelta) {
      // First interaction with includeDelta without a prior baseline (e.g. if pre-capture was bypassed)
      // Prevent context explosion by returning empty lists for the baseline
      return {
        currentUrl: data.url || undefined,
        delta: {
          isDelta: false,
          unchanged: false,
          revision: diff.revision,
          ...(data.blockingOverlays ? { blockingOverlays: data.blockingOverlays } : {}),
          added: [],
          modified: [],
          removed: [],
          totalCurrent: diff.totalCurrent,
          coverage: data.coverage,
          message:
            'Baseline snapshot established. Subsequent interactions will report incremental DOM deltas.',
        },
      };
    }

    return {
      currentUrl: data.url || undefined,
      delta: { ...diff, coverage: data.coverage },
    };
  } catch (err) {
    const attemptedFrames = 'all' as const;
    return {
      delta: {
        isDelta: false,
        unchanged: false,
        revision: -1,
        added: [],
        modified: [],
        removed: [],
        totalCurrent: 0,
        error: err instanceof Error ? err.message : String(err),
        coverage: {
          status: 'failed',
          attemptedFrames,
        },
      },
    };
  }
}

export async function captureDeltaIfRequested(
  tabId: number,
  includeDelta?: boolean,
  delayMs = 150,
): Promise<DomDiffResult | undefined> {
  return (await captureDeltaWithUrl(tabId, includeDelta, delayMs)).delta;
}

export interface ChainedSnapshotSummary {
  urlChanged: boolean;
  currentUrl: string;
  activeElement?: InputValuePreview & {
    tagName?: string;
    id?: string;
    role?: string;
    type?: string;
    isInput?: boolean;
    text?: string;
  };
  hasActiveModal: boolean;
  blockingOverlays?: PrunedDOMTreeResult['blockingOverlays'];
  activeModal?: string;
  focusTrapped?: boolean;
  modalIsolated?: boolean;
  isConfirmationTrap?: boolean;
  scrollInfo?: ScrollInfo;
  deltaSummary: { added: number; modified: number; removed: number };
  reindexedCount?: number;
  reindexedRanges?: string;
  changeSummary?: string;
  coverage?: NonNullable<DomDiffResult['coverage']>;
  deltaError?: string;
  truncated?: boolean;
  totalChanged?: { added: number; modified: number; removed: number };
  keyChanges: Array<{
    type: 'added' | 'modified' | 'removed';
    index?: number;
    previousIndex?: number;
    tagName: string;
    role?: string;
    text?: string;
    value?: string;
    state?: string;
    changes?: string[];
  }>;
}

function compactStateLabel(el: any): string | undefined {
  const attrs = el?.attributes;
  if (!attrs || typeof attrs !== 'object') return undefined;
  const flags: string[] = [];
  if (attrs['aria-invalid'] === 'true' || attrs.invalid === 'true') flags.push('invalid');
  if (attrs.validationMessage) flags.push(`err=${String(attrs.validationMessage).slice(0, 40)}`);
  if (attrs.checked === 'true') flags.push('checked');
  else if (attrs.checked === 'false' && el?.diffHints?.changes?.includes('checked'))
    flags.push('unchecked');
  if (attrs.selected === 'true') flags.push('selected');
  if (attrs.disabled === 'true' || attrs['aria-disabled'] === 'true') flags.push('disabled');
  if (attrs['aria-expanded'] === 'true') flags.push('expanded');
  else if (
    attrs['aria-expanded'] === 'false' &&
    el?.diffHints?.changes?.includes('aria-expanded')
  ) {
    flags.push('collapsed');
  }
  if (attrs.open === 'true') flags.push('open');
  if (attrs.focused === 'true') flags.push('focused');
  return flags.length > 0 ? flags.join(',') : undefined;
}

function formatChangeSummary(
  addedCount: number,
  modifiedCount: number,
  removedCount: number,
  reindexedCount: number,
  reindexedRanges: string | undefined,
  keyChanges: ChainedSnapshotSummary['keyChanges'],
): string {
  const rangeSuffix = reindexedRanges ? ` (${reindexedRanges})` : '';
  if (addedCount === 0 && modifiedCount === 0 && removedCount === 0) {
    return reindexedCount > 0
      ? `no semantic changes (${reindexedCount} elements reindexed${rangeSuffix})`
      : 'no visible DOM changes';
  }
  const counts: string[] = [];
  if (addedCount > 0) counts.push(`+${addedCount}`);
  if (modifiedCount > 0) counts.push(`~${modifiedCount}`);
  if (removedCount > 0) counts.push(`-${removedCount}`);
  if (reindexedCount > 0) counts.push(`reindexed:${reindexedCount}${rangeSuffix}`);
  const highlights = keyChanges.slice(0, 4).map((item) => {
    const prefix = item.type === 'added' ? '+' : item.type === 'modified' ? '~' : '-';
    const kind = item.role && item.role !== item.tagName ? item.role : item.tagName;
    const ref =
      item.index !== undefined
        ? item.previousIndex !== undefined && item.previousIndex !== item.index
          ? `[${item.index}<-${item.previousIndex}] `
          : `[${item.index}] `
        : '';
    const label = item.text ? ` "${item.text}"` : '';
    const val =
      item.value && (!item.text || item.changes?.includes('value'))
        ? ` val=${JSON.stringify(item.value)}`
        : '';
    const state = item.state ? ` (${item.state})` : '';
    return `${prefix}${ref}${kind}${label}${val}${state}`;
  });
  return highlights.length > 0 ? `${counts.join(' ')}: ${highlights.join('; ')}` : counts.join(' ');
}

export function formatDeltaChangeSummary(delta: DomDiffResult): string {
  const summary = summarizeChainedSnapshot('', '', delta, {}, 4);
  return summary.changeSummary ?? 'no visible DOM changes';
}

/**
 * Captures a lightweight chained snapshot summary right after an interaction,
 * allowing agents to observe immediate UI feedback (active element, modals, URL, DOM changes)
 * without issuing a separate full chrome_read_dom call.
 */
export async function captureChainedSnapshotSummary(
  tabId: number,
  previousUrl: string,
  options?: { maxItems?: number; delayMs?: number; frameId?: number },
): Promise<ChainedSnapshotSummary> {
  return (await captureChainedSnapshot(tabId, previousUrl, options)).summary;
}

export async function captureChainedSnapshot(
  tabId: number,
  previousUrl: string,
  options?: { maxItems?: number; delayMs?: number; frameId?: number },
): Promise<{ summary: ChainedSnapshotSummary; delta?: DomDiffResult }> {
  const maxItems = options?.maxItems ?? 10;
  const delayMs = options?.delayMs ?? 100;

  if (delayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }

  const [deltaCapture, activeRes] = await Promise.all([
    captureDeltaWithUrl(tabId, true, 0),
    executeInPage(
      options?.frameId !== undefined ? { tabId, frameIds: [options.frameId] } : { tabId },
      'inPageGetActiveElementSummary',
      [],
    ).catch(() => null),
  ]);
  const delta = deltaCapture.delta;
  const currentUrl =
    deltaCapture.currentUrl || (await chrome.tabs.get(tabId).catch(() => null))?.url || previousUrl;
  const activeElInfo: any = activeRes?.[0]?.result ?? {};

  return {
    summary: summarizeChainedSnapshot(previousUrl, currentUrl, delta, activeElInfo, maxItems),
    delta,
  };
}

export function summarizeChainedSnapshot(
  previousUrl: string,
  currentUrl: string,
  delta?: DomDiffResult,
  activeElInfo: any = {},
  maxItems = 10,
): ChainedSnapshotSummary {
  const added = delta?.added || [];
  const modified = delta?.modified || [];
  const removed = delta?.removed || [];
  const removedDetailsByIndex = new Map<number, RemovedElementDetail>(
    (delta?.removedDetails || []).map((detail) => [detail.index, detail]),
  );

  const candidates: Array<{
    score: number;
    order: number;
    entry: ChainedSnapshotSummary['keyChanges'][number];
  }> = [];
  let order = 0;

  for (const item of added) {
    const state = compactStateLabel(item);
    const value =
      item.value !== undefined && item.value !== '' ? String(item.value).slice(0, 40) : undefined;
    candidates.push({
      score: deltaElementPriority(item) + 15,
      order: order++,
      entry: {
        type: 'added',
        index: item.index,
        tagName: item.tagName,
        ...(item.role ? { role: item.role } : {}),
        ...(item.text ? { text: item.text.slice(0, 40) } : {}),
        ...(value ? { value } : {}),
        ...(state ? { state } : {}),
      },
    });
  }

  for (const item of modified) {
    const state = compactStateLabel(item);
    const value =
      item.value !== undefined && item.value !== '' ? String(item.value).slice(0, 40) : undefined;
    const changes: string[] | undefined = Array.isArray(item.diffHints?.changes)
      ? item.diffHints.changes
      : undefined;
    const previousIndex =
      typeof item.diffHints?.previousIndex === 'number' &&
      item.diffHints.previousIndex !== item.index
        ? item.diffHints.previousIndex
        : undefined;
    candidates.push({
      score: deltaElementPriority(item) + 10,
      order: order++,
      entry: {
        type: 'modified',
        index: item.index,
        ...(previousIndex !== undefined ? { previousIndex } : {}),
        tagName: item.tagName,
        ...(item.role ? { role: item.role } : {}),
        ...(item.text ? { text: item.text.slice(0, 40) } : {}),
        ...(value ? { value } : {}),
        ...(state ? { state } : {}),
        ...(changes && changes.length > 0 ? { changes } : {}),
      },
    });
  }

  for (const item of removed) {
    const remIndex = typeof item === 'number' ? item : (item as any)?.index;
    const detail = typeof remIndex === 'number' ? removedDetailsByIndex.get(remIndex) : undefined;
    const tagName =
      detail?.tagName ||
      (typeof item === 'object' && (item as any)?.tagName ? (item as any).tagName : 'removed');
    const text =
      detail?.text ||
      (typeof item === 'object' && (item as any)?.text ? String((item as any).text) : undefined);
    const role = detail?.role;
    candidates.push({
      score: deltaElementPriority(detail),
      order: order++,
      entry: {
        type: 'removed',
        index: remIndex,
        tagName,
        ...(role ? { role } : {}),
        ...(text ? { text: text.slice(0, 40) } : {}),
      },
    });
  }

  const keyChanges = candidates
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, Math.max(0, maxItems))
    .map(({ entry }) => entry);

  const totalAddedCount = delta?.totalAdded ?? added.length;
  const totalModifiedCount = delta?.totalModified ?? modified.length;
  const totalRemovedCount = delta?.totalRemoved ?? removed.length;
  const reindexedCount = delta?.reindexedCount ?? 0;
  const reindexedRanges = delta?.reindexedRanges;
  const changeSummary = formatChangeSummary(
    totalAddedCount,
    totalModifiedCount,
    totalRemovedCount,
    reindexedCount,
    reindexedRanges,
    keyChanges,
  );

  return {
    urlChanged: Boolean(previousUrl && currentUrl && previousUrl !== currentUrl),
    currentUrl,
    activeElement: activeElInfo.tagName
      ? {
          tagName: activeElInfo.tagName,
          id: activeElInfo.id,
          role: activeElInfo.role,
          type: activeElInfo.type,
          isInput: activeElInfo.isInput,
          value: activeElInfo.value,
          valueLength: activeElInfo.valueLength,
          valueTruncated: activeElInfo.valueTruncated,
          text: activeElInfo.text,
        }
      : undefined,
    hasActiveModal: Boolean(activeElInfo.hasActiveModal),
    ...(delta?.blockingOverlays ? { blockingOverlays: delta.blockingOverlays } : {}),
    ...(activeElInfo.activeModal ? { activeModal: activeElInfo.activeModal } : {}),
    ...(typeof activeElInfo.focusTrapped === 'boolean'
      ? { focusTrapped: activeElInfo.focusTrapped }
      : {}),
    ...(typeof activeElInfo.modalIsolated === 'boolean'
      ? { modalIsolated: activeElInfo.modalIsolated }
      : {}),
    ...(typeof activeElInfo.isConfirmationTrap === 'boolean'
      ? { isConfirmationTrap: activeElInfo.isConfirmationTrap }
      : {}),
    ...(activeElInfo.scrollInfo ? { scrollInfo: activeElInfo.scrollInfo } : {}),
    deltaSummary: {
      added: added.length,
      modified: modified.length,
      removed: removed.length,
    },
    ...(reindexedCount > 0 ? { reindexedCount } : {}),
    ...(reindexedRanges ? { reindexedRanges } : {}),
    changeSummary,
    ...(delta?.coverage ? { coverage: delta.coverage } : {}),
    ...(delta?.error ? { deltaError: delta.error } : {}),
    ...(delta?.truncated
      ? {
          truncated: true,
          totalChanged: {
            added: delta.totalAdded ?? added.length,
            modified: delta.totalModified ?? modified.length,
            removed: delta.totalRemoved ?? removed.length,
          },
        }
      : {}),
    keyChanges,
  };
}
