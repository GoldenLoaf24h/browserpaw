import type { IndexedElement, PrunedDOMTreeResult } from 'chrome-mcp-shared';
import { isSensitiveFieldDescriptor } from './dom-indexer/input-value-preview';

const AX_UNKNOWN_FRAME = 'unknown';

interface AxNodeInfo {
  role?: string;
  name?: string;
  value?: string;
  frameToken: string;
  backendDOMNodeId?: number;
}

interface AxFrameBucket {
  idMap: Map<string, AxNodeInfo>;
  idCounts: Map<string, number>;
  nameMap: Map<string, AxNodeInfo>;
  nameCounts: Map<string, number>;
}

interface DomFrameCounts {
  idCounts: Map<string, number>;
  nameCounts: Map<string, number>;
}

function readAxString(field: unknown): string | undefined {
  const raw = (field as { value?: unknown } | undefined)?.value;
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw);
  return undefined;
}

function normalizeIdentity(value: string | undefined): string {
  return (value || '').trim().toLowerCase();
}

function axNodeFrameToken(node: any): string {
  const raw = node?.frameId;
  if (typeof raw === 'string' && raw.trim().length > 0) return raw.trim();
  if (typeof raw === 'number') return String(raw);
  return AX_UNKNOWN_FRAME;
}

function numericFrameToken(token: string | undefined): number | undefined {
  if (!token) return undefined;
  const trimmed = token.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  return Number(trimmed);
}

function isMainFrameValue(raw: unknown): boolean {
  if (raw === undefined || raw === null || raw === '') return true;
  return String(raw) === '0';
}

function resolveDomFrameToken(rawFrameId: unknown, mainFrameToken: string | undefined): string {
  return isMainFrameValue(rawFrameId) ? (mainFrameToken ?? AX_UNKNOWN_FRAME) : String(rawFrameId);
}

function elementIdentityName(element: IndexedElement): string {
  return normalizeIdentity(
    element.text || element.attributes?.['aria-label'] || element.attributes?.['title'] || '',
  );
}

function createAxFrameBucket(): AxFrameBucket {
  return {
    idMap: new Map(),
    idCounts: new Map(),
    nameMap: new Map(),
    nameCounts: new Map(),
  };
}

function addBucketEntry(
  map: Map<string, AxNodeInfo>,
  counts: Map<string, number>,
  key: string,
  info: AxNodeInfo,
): void {
  counts.set(key, (counts.get(key) || 0) + 1);
  if (!map.has(key)) map.set(key, info);
}

function combineAxFrameBuckets(buckets: AxFrameBucket[]): AxFrameBucket | undefined {
  if (buckets.length === 0) return undefined;
  if (buckets.length === 1) return buckets[0];
  const combined = createAxFrameBucket();
  for (const bucket of buckets) {
    for (const [key, count] of bucket.idCounts) {
      const info = bucket.idMap.get(key);
      if (!info) continue;
      combined.idCounts.set(key, (combined.idCounts.get(key) || 0) + count);
      if (!combined.idMap.has(key)) combined.idMap.set(key, info);
    }
    for (const [key, count] of bucket.nameCounts) {
      const info = bucket.nameMap.get(key);
      if (!info) continue;
      combined.nameCounts.set(key, (combined.nameCounts.get(key) || 0) + count);
      if (!combined.nameMap.has(key)) combined.nameMap.set(key, info);
    }
  }
  return combined;
}

function isAxFrameConflict(elementRawFrameId: unknown, axFrameToken: string): boolean {
  if (isMainFrameValue(elementRawFrameId)) return false;
  const elementFrame = numericFrameToken(String(elementRawFrameId));
  const axFrame = numericFrameToken(axFrameToken);
  if (elementFrame === undefined || axFrame === undefined) return false;
  return elementFrame !== axFrame;
}

export function needsAxFusion(
  elements: readonly IndexedElement[] | undefined,
  indexMap?: PrunedDOMTreeResult['indexMap'],
): boolean {
  if (!Array.isArray(elements) || elements.length === 0) return false;
  for (const element of elements) {
    const tag = (element.tagName || '').toLowerCase();
    const isCandidateDivOrSpan =
      (tag === 'div' || tag === 'span') && element.role !== 'button' && element.role !== 'link';
    const isCandidateInput = (tag === 'input' || tag === 'textarea') && element.value === undefined;
    if (!isCandidateDivOrSpan && !isCandidateInput) continue;
    const indexEntry = indexMap?.[element.index];
    const hasBackendNodeId =
      (typeof element.backendNodeId === 'number' && Number.isFinite(element.backendNodeId)) ||
      (typeof indexEntry?.backendNodeId === 'number' && Number.isFinite(indexEntry.backendNodeId));
    if (hasBackendNodeId) return true;
    if (!isMainFrameValue(indexEntry?.frameId)) continue;
    if (normalizeIdentity(element.attributes?.id) || elementIdentityName(element)) {
      return true;
    }
  }
  return false;
}

function applyAxInfoToElement(element: IndexedElement, info: AxNodeInfo): boolean {
  const tagName = (element.tagName || '').toLowerCase();
  let changed = false;

  if (info.role === 'button' || info.role === 'link') {
    if (tagName === 'div' || tagName === 'span') {
      if (
        element.role !== info.role ||
        !element.isInteractive ||
        (element.attributes && element.attributes.role !== info.role)
      ) {
        element.role = info.role;
        element.isInteractive = true;
        if (element.attributes) element.attributes.role = info.role;
        changed = true;
      }
    }
  }
  if (info.value !== undefined && (tagName === 'input' || tagName === 'textarea')) {
    const attrs = element.attributes;
    const descriptor = [
      attrs?.name,
      attrs?.id,
      attrs?.autocomplete,
      attrs?.['aria-label'],
      attrs?.placeholder,
      attrs?.label,
      element.text,
      info.name,
    ]
      .filter(Boolean)
      .join(' ');
    const alreadyMasked = element.value === '••••••••' || attrs?.value === '••••••••';
    const sensitive = alreadyMasked || isSensitiveFieldDescriptor(descriptor, attrs?.type || '');
    const safeValue = sensitive ? '••••••••' : info.value;
    if (
      element.value !== safeValue ||
      (element.attributes && element.attributes.value !== safeValue)
    ) {
      element.value = safeValue;
      if (element.attributes) element.attributes.value = safeValue;
      changed = true;
    }
  }
  return changed;
}

/**
 * Merge CDP Accessibility nodes onto indexed DOM elements using frame + node
 * identity. AX frame tokens are not guaranteed to match numeric extension
 * frame ids, so name/id matching is scoped to a single frame bucket.
 */
export function fuseAccessibilityTreeIntoElements(
  mergedData: PrunedDOMTreeResult,
  axNodes: any[],
): boolean {
  const elements = mergedData.indexedElements;
  if (!Array.isArray(elements) || elements.length === 0) return false;

  const buckets = new Map<string, AxFrameBucket>();
  const backendIndex = new Map<number, AxNodeInfo[]>();
  let mainFrameToken: string | undefined;
  let mainFrameFromNodeOne = false;

  for (const node of axNodes) {
    if (!node || typeof node !== 'object') continue;
    const frameToken = axNodeFrameToken(node);
    const backendDOMNodeId =
      typeof node.backendDOMNodeId === 'number' && Number.isFinite(node.backendDOMNodeId)
        ? node.backendDOMNodeId
        : undefined;
    const info: AxNodeInfo = {
      role: readAxString(node.role),
      name: readAxString(node.name),
      value: readAxString(node.value),
      frameToken,
      backendDOMNodeId,
    };

    const nodeId = node.nodeId === undefined ? '' : String(node.nodeId);
    const isRoot = nodeId === '1' || (info.role === 'RootWebArea' && !node.parentId);
    if (isRoot) {
      const fromNodeOne = nodeId === '1';
      if (mainFrameToken === undefined || (fromNodeOne && !mainFrameFromNodeOne)) {
        mainFrameToken = frameToken;
        mainFrameFromNodeOne = fromNodeOne;
      }
    }

    const bucket = buckets.get(frameToken) ?? createAxFrameBucket();
    buckets.set(frameToken, bucket);

    const nameKey = normalizeIdentity(info.name);
    if (nameKey) addBucketEntry(bucket.nameMap, bucket.nameCounts, nameKey, info);

    if (Array.isArray(node.properties)) {
      for (const property of node.properties) {
        if (property?.name !== 'id') continue;
        const idKey = normalizeIdentity(readAxString(property.value));
        if (idKey) addBucketEntry(bucket.idMap, bucket.idCounts, idKey, info);
      }
    }

    if (backendDOMNodeId !== undefined) {
      const entries = backendIndex.get(backendDOMNodeId) ?? [];
      entries.push(info);
      backendIndex.set(backendDOMNodeId, entries);
    }
  }

  const domFrameCounts = new Map<string, DomFrameCounts>();
  for (const element of elements) {
    const frameToken = resolveDomFrameToken(
      mergedData.indexMap[element.index]?.frameId,
      mainFrameToken,
    );
    const counts = domFrameCounts.get(frameToken) ?? {
      idCounts: new Map(),
      nameCounts: new Map(),
    };
    domFrameCounts.set(frameToken, counts);
    const idKey = normalizeIdentity(element.attributes?.id);
    if (idKey) counts.idCounts.set(idKey, (counts.idCounts.get(idKey) || 0) + 1);
    const nameKey = elementIdentityName(element);
    if (nameKey) counts.nameCounts.set(nameKey, (counts.nameCounts.get(nameKey) || 0) + 1);
  }

  const primaryMainToken = mainFrameToken ?? AX_UNKNOWN_FRAME;
  const mainBuckets: AxFrameBucket[] = [];
  const primaryBucket = buckets.get(primaryMainToken);
  if (primaryBucket) mainBuckets.push(primaryBucket);
  if (primaryMainToken !== AX_UNKNOWN_FRAME) {
    const unknownBucket = buckets.get(AX_UNKNOWN_FRAME);
    if (unknownBucket) mainBuckets.push(unknownBucket);
  }
  const mainAx = combineAxFrameBuckets(mainBuckets);

  let treeChanged = false;
  for (const element of elements) {
    const indexEntry = mergedData.indexMap[element.index];
    const rawFrameId = indexEntry?.frameId;
    const elementIsMain = isMainFrameValue(rawFrameId);

    const backendNodeId =
      typeof element.backendNodeId === 'number' && Number.isFinite(element.backendNodeId)
        ? element.backendNodeId
        : typeof indexEntry?.backendNodeId === 'number' && Number.isFinite(indexEntry.backendNodeId)
          ? indexEntry.backendNodeId
          : undefined;

    if (backendNodeId !== undefined) {
      const candidates = backendIndex.get(backendNodeId);
      if (candidates && candidates.length > 0) {
        const exactFrame = candidates.find(
          (candidate) => candidate.frameToken === String(rawFrameId),
        );
        const selected =
          exactFrame ??
          candidates.find((candidate) => !isAxFrameConflict(rawFrameId, candidate.frameToken));
        // A backendNodeId match is authoritative. If every candidate belongs to
        // another frame, do not fall back to name matching in a different bucket.
        if (selected && applyAxInfoToElement(element, selected)) treeChanged = true;
        continue;
      }
    }

    if (!elementIsMain || !mainAx) continue;

    const elementFrameToken = resolveDomFrameToken(rawFrameId, mainFrameToken);
    const domCounts = domFrameCounts.get(elementFrameToken);
    let info: AxNodeInfo | undefined;

    const elementId = normalizeIdentity(element.attributes?.id);
    if (elementId && (domCounts?.idCounts.get(elementId) || 0) <= 1) {
      if ((mainAx.idCounts.get(elementId) || 0) === 1) info = mainAx.idMap.get(elementId);
    }

    if (!info) {
      const nameKey = elementIdentityName(element);
      if (nameKey) {
        const domCount = domCounts?.nameCounts.get(nameKey) || 0;
        const axCount = mainAx.nameCounts.get(nameKey) || 0;
        if (domCount === 1 && axCount === 1) info = mainAx.nameMap.get(nameKey);
      }
    }

    if (info && applyAxInfoToElement(element, info)) treeChanged = true;
  }

  return treeChanged;
}
