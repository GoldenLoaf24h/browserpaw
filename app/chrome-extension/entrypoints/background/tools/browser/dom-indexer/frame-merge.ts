import type { IndexedElement, PrunedDOMTreeResult } from 'chrome-mcp-shared';

export interface FrameObservation<R = PrunedDOMTreeResult> {
  frameId: number;
  documentId?: string;
  result?: R;
  error?: string;
}

export interface FrameBuckets<T> {
  frameId: number;
  items: T[];
}

export function scopedObservationFrames<
  Frame extends FrameObservation<{ modalIsolated?: boolean; modalContainsFrame?: boolean }>,
>(frames: Frame[]): Frame[] {
  const main = frames.find((frame) => frame.frameId === 0);
  return main?.result?.modalIsolated && main.result.modalContainsFrame === false ? [main] : frames;
}

function renderFrameLines(
  source: string,
  elements: IndexedElement[],
  render: (element: IndexedElement) => string,
): string[] {
  const remaining = new Map(elements.map((element) => [element.index, element]));
  const lines = source
    ? source.split('\n').map((line) => {
        const index = line.match(/^\[(\d+)\]/)?.[1];
        const element = index === undefined ? undefined : remaining.get(Number(index));
        if (!element) return line;
        remaining.delete(element.index);
        return render(element);
      })
    : [];
  for (const element of remaining.values()) lines.push(render(element));
  return lines;
}

export function roundRobinUniqueByFrame<T>(
  buckets: FrameBuckets<T>[],
  keyOf: (item: T) => string | number,
  priorityOf: (item: T) => number,
  limit = Number.POSITIVE_INFINITY,
): T[] {
  const seen = new Set<string | number>();
  const byPriority = new Map<number, T[]>();
  const active = buckets.filter((bucket) => bucket.items.length);
  let offset = 0;

  while (active.length) {
    let remaining = 0;
    for (const bucket of active) {
      const item = bucket.items[offset];
      if (offset + 1 < bucket.items.length) active[remaining++] = bucket;
      if (item === undefined) continue;
      const key = keyOf(item);
      if (seen.has(key)) continue;
      seen.add(key);
      const priority = priorityOf(item);
      const group = byPriority.get(priority);
      if (group) group.push(item);
      else byPriority.set(priority, [item]);
    }
    active.length = remaining;
    offset++;
  }

  const ordered: T[] = [];
  for (const priority of [...byPriority.keys()].sort((left, right) => right - left)) {
    for (const item of byPriority.get(priority)!) {
      if (ordered.length >= limit) return ordered;
      ordered.push(item);
    }
  }
  return ordered;
}

export function mergeStandardFrames(
  frames: FrameObservation[],
  mainFrame: FrameObservation,
  format: 'compact' | 'html' | 'fast' | undefined,
  renderElement: (element: IndexedElement, frameId?: number) => string,
): {
  mergedData: PrunedDOMTreeResult;
  subframeLines: string[];
  assetRoutes: Map<number, { frameId: number; localIndex: number }>;
  standardFrameBuckets: FrameBuckets<IndexedElement>[];
} {
  const mainData = mainFrame.result!;
  const results = scopedObservationFrames(frames);
  const scopeMatches = results.map((frame) => frame.result?.selectorMatched);
  const mergedData: PrunedDOMTreeResult = {
    treeString: mainData.treeString,
    elementCount: mainData.elementCount,
    interactiveCount: mainData.interactiveCount,
    compressionRatio: mainData.compressionRatio,
    indexMap: { ...mainData.indexMap },
    indexedElements: [...(mainData.indexedElements || [])],
    assets: (mainData.assets || []).map((asset) => ({ ...asset, frameId: mainFrame.frameId })),
    pages_up: mainData.pages_up,
    pages_down: mainData.pages_down,
    scrollInfo: mainData.scrollInfo,
    activeModal: mainData.activeModal,
    focusTrapped: mainData.focusTrapped,
    isConfirmationTrap: mainData.isConfirmationTrap,
    modalIsolated: mainData.modalIsolated,
    modalContainsFrame: mainData.modalContainsFrame,
    ...(mainData.blockingOverlays ? { blockingOverlays: [...mainData.blockingOverlays] } : {}),
    virtualizedCount: mainData.virtualizedCount,
    virtualizedSummary: mainData.virtualizedSummary,
    flattenedCardCount: mainData.flattenedCardCount,
    ...(scopeMatches.some((match) => match !== undefined)
      ? { selectorMatched: scopeMatches.includes(true) }
      : {}),
  };

  let currentAssetIndex = (mergedData.assets?.length || 0) + 1;
  const subframeLines: string[] = [];
  const assetRoutes = new Map<number, { frameId: number; localIndex: number }>();

  for (const asset of mainData.assets || []) {
    if (typeof asset.index === 'number') {
      assetRoutes.set(asset.index, {
        frameId: mainFrame.frameId,
        localIndex: (asset.index || 1) - 1,
      });
    }
  }

  for (const frame of results) {
    if (frame.frameId === mainFrame.frameId || !frame.result || (frame.result as any).isErrorPage)
      continue;
    const subData = frame.result;
    if (subData.blockingOverlays?.length) {
      (mergedData.blockingOverlays ??= []).push(
        ...subData.blockingOverlays.map((overlay) => ({ ...overlay, frameId: frame.frameId })),
      );
    }
    mergedData.elementCount += subData.elementCount;
    mergedData.interactiveCount += subData.interactiveCount ?? 0;

    if (typeof subData.virtualizedCount === 'number' && subData.virtualizedCount > 0) {
      mergedData.virtualizedCount = (mergedData.virtualizedCount || 0) + subData.virtualizedCount;
    }
    if (Array.isArray(subData.virtualizedSummary) && subData.virtualizedSummary.length > 0) {
      if (!mergedData.virtualizedSummary) mergedData.virtualizedSummary = [];
      for (const summary of subData.virtualizedSummary) {
        mergedData.virtualizedSummary.push({
          selector: `iframe[${frame.frameId}] ${summary.selector}`,
          count: summary.count,
        });
      }
    }

    if (subData.indexedElements && subData.indexedElements.length > 0) {
      for (const element of subData.indexedElements) {
        mergedData.indexedElements!.push(element);
        mergedData.indexMap[element.index] = {
          ...subData.indexMap?.[element.index],
          frameId: String(frame.frameId),
          tagName: element.tagName,
        };
      }
      subframeLines.push(`\n<!-- Frame ${frame.frameId} -->`);
      for (const line of renderFrameLines(
        subData.treeString,
        subData.indexedElements,
        (element) => {
          if (format !== 'html') return renderElement(element, frame.frameId);
          const attributes = Object.entries(element.attributes || {})
            .map(([key, value]) => `${key}="${value}"`)
            .join(' ');
          const text = element.text ? ` "${element.text}"` : '';
          const shadow = element.inShadowDom ? ' [shadow]' : '';
          return `[${element.index}]${shadow} <${element.tagName}${attributes ? ' ' + attributes : ''} frame="${frame.frameId}">${text}</${element.tagName}>`;
        },
      )) {
        subframeLines.push(line);
      }
    }

    if (subData.assets && subData.assets.length > 0) {
      if (!mergedData.assets) mergedData.assets = [];
      for (let localIndex = 0; localIndex < subData.assets.length; localIndex++) {
        const asset = subData.assets[localIndex];
        const globalIndex = currentAssetIndex++;
        mergedData.assets.push({
          ...asset,
          index: globalIndex,
          frameId: frame.frameId,
        });
        assetRoutes.set(globalIndex, {
          frameId: frame.frameId,
          localIndex: (typeof asset.index === 'number' ? asset.index : localIndex + 1) - 1,
        });
      }
    }
  }

  const orderedFrames = [
    mainFrame,
    ...results.filter((result) => result.frameId !== mainFrame.frameId),
  ];
  const standardFrameBuckets = orderedFrames
    .filter((result) => result.result && !(result.result as any).isErrorPage)
    .map((result) => ({ frameId: result.frameId, items: [] as IndexedElement[] }));
  const bucketByFrameId = new Map(
    standardFrameBuckets.map((bucket) => [String(bucket.frameId), bucket]),
  );
  const mainFrameId = String(mainFrame.frameId);
  for (const element of mergedData.indexedElements || []) {
    const mappedFrameId = mergedData.indexMap[element.index]?.frameId;
    const bucket =
      bucketByFrameId.get(mappedFrameId === undefined ? mainFrameId : String(mappedFrameId)) ||
      bucketByFrameId.get(mainFrameId);
    bucket?.items.push(element);
  }

  return { mergedData, subframeLines, assetRoutes, standardFrameBuckets };
}

export function rebuildTreeAfterAxFusion(
  mergedData: PrunedDOMTreeResult,
  results: FrameObservation[],
  mainFrame: FrameObservation,
  renderElement: (element: IndexedElement, frameId?: number) => string,
): string[] {
  const mainFrameId = String(mainFrame.frameId);
  const elementsByFrame = new Map<string, IndexedElement[]>();
  for (const element of mergedData.indexedElements || []) {
    const frameId = mergedData.indexMap[element.index]?.frameId ?? mainFrameId;
    const elements = elementsByFrame.get(frameId);
    if (elements) elements.push(element);
    else elementsByFrame.set(frameId, [element]);
  }
  mergedData.treeString = renderFrameLines(
    mainFrame.result?.treeString ?? mergedData.treeString,
    elementsByFrame.get(mainFrameId) ?? [],
    renderElement,
  ).join('\n');

  const lines: string[] = [];
  for (const frame of results) {
    if (frame.frameId === mainFrame.frameId || !frame.result || (frame.result as any).isErrorPage)
      continue;
    const frameElements = elementsByFrame.get(String(frame.frameId));
    if (!frameElements?.length) continue;
    lines.push(`\n<!-- Frame ${frame.frameId} -->`);
    for (const line of renderFrameLines(frame.result.treeString, frameElements, (element) =>
      renderElement(element, frame.frameId),
    )) {
      lines.push(line);
    }
  }
  return lines;
}
