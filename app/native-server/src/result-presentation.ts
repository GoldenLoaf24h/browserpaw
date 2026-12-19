import {
  CLI_HOST_PROTOCOL_RANGE,
  HOST_CLI_CAPABILITIES,
  truncateTextToBytes,
  type MarketplaceCapabilitySummary,
  type ProtocolNegotiationSummary,
} from 'chrome-mcp-shared';

export type PresentationFields = Record<string, unknown>;

export const NATIVE_FALLBACK_COMMAND = 'browserpaw open URL --observe';
export const OVERSIZE_VIEW_LIMIT_BYTES = 30000;
export const INLINE_TREE_LIMIT_BYTES = 8192;
export const INLINE_DIFF_LIMIT_BYTES = 4096;
export const TREE_PREVIEW_MAX_BYTES = 2048;
export const TREE_PREVIEW_MIN_BYTES = 128;

function isFields(value: unknown): value is PresentationFields {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export interface CapabilitySummaryInput {
  pureCore: boolean;
  activeWorkflowCount: number;
  routableWorkflowCount: number;
  nativeProtocol?: ProtocolNegotiationSummary | null;
}

export function buildCapabilitySummaryFromState(
  input: CapabilitySummaryInput,
): MarketplaceCapabilitySummary {
  return {
    pureCore: input.pureCore,
    bundledEnabled: !input.pureCore,
    nativeFallback: NATIVE_FALLBACK_COMMAND,
    activeWorkflowCount: input.activeWorkflowCount,
    routableWorkflowCount: input.routableWorkflowCount,
    protocolRange: { ...CLI_HOST_PROTOCOL_RANGE },
    cliHostCapabilities: [...HOST_CLI_CAPABILITIES],
    ...(input.nativeProtocol?.ok
      ? { nativeCapabilities: [...input.nativeProtocol.capabilities] }
      : {}),
  };
}

export function compactOverlayState(snapshot: PresentationFields): PresentationFields {
  const overlays = Array.isArray(snapshot.blockingOverlays)
    ? snapshot.blockingOverlays
        .filter(isFields)
        .slice(0, 3)
        .map((overlay) => ({
          kind: overlay.kind === 'modal' ? 'modal' : 'floating',
          ...(Number.isSafeInteger(overlay.closeRef) ? { closeRef: overlay.closeRef } : {}),
          ...(Number.isSafeInteger(overlay.frameId) ? { frameId: overlay.frameId } : {}),
        }))
    : [];
  return {
    ...(overlays.length ? { blockingOverlays: overlays } : {}),
    ...(snapshot.modalIsolated === true ? { modalIsolated: true } : {}),
    ...(snapshot.isConfirmationTrap === true ? { isConfirmationTrap: true } : {}),
  };
}

export function computeTreePreview(
  treeString: string,
  maxCharsOption?: unknown,
  force = false,
): string | undefined {
  if (!force && Buffer.byteLength(treeString, 'utf8') <= INLINE_TREE_LIMIT_BYTES) return undefined;
  const parsed = Number(maxCharsOption ?? TREE_PREVIEW_MAX_BYTES);
  const budget = Math.min(
    Number.isFinite(parsed) ? parsed : TREE_PREVIEW_MAX_BYTES,
    TREE_PREVIEW_MAX_BYTES,
  );
  if (budget < TREE_PREVIEW_MIN_BYTES) return undefined;
  const { text: preview, truncated } = truncateTextToBytes(treeString, budget, '');
  if (!truncated) return preview;
  const lastLine = preview.lastIndexOf('\n');
  return lastLine > 0 ? preview.slice(0, lastLine) : preview;
}

export function dedupeIdenticalDiffText(target: PresentationFields): boolean {
  if (
    target.treeString !== undefined &&
    target.diffText !== undefined &&
    ((typeof target.treeString === 'string' && target.diffText === target.treeString) ||
      (isFields(target.treeString) &&
        isFields(target.diffText) &&
        target.treeString.type === 'artifact_ref' &&
        target.diffText.type === 'artifact_ref' &&
        target.treeString.path === target.diffText.path))
  ) {
    delete target.diffText;
    return true;
  }
  return false;
}

export function formatAgentTextDiffSummary(data: PresentationFields): string | undefined {
  if (typeof data.changeSummary === 'string' && data.changeSummary.trim()) {
    return data.changeSummary;
  }
  const diffMeta = isFields(data.diffMeta) ? data.diffMeta : undefined;
  if (!diffMeta || typeof diffMeta.mode !== 'string') return undefined;
  if (diffMeta.mode === 'unchanged') {
    return 'no visible DOM changes';
  }
  if (diffMeta.mode === 'diff') {
    const added = typeof diffMeta.addedLines === 'number' ? diffMeta.addedLines : 0;
    const removed = typeof diffMeta.removedLines === 'number' ? diffMeta.removedLines : 0;
    const hunks = typeof diffMeta.hunkCount === 'number' ? diffMeta.hunkCount : 0;
    const reindexed = typeof diffMeta.reindexedLines === 'number' ? diffMeta.reindexedLines : 0;
    const parts = [`+${added} -${removed}`];
    if (hunks > 0) parts.push(`${hunks} ${hunks === 1 ? 'hunk' : 'hunks'}`);
    if (reindexed > 0) parts.push(`${reindexed} reindexed`);
    return parts.join(', ').slice(0, 240);
  }
  if (diffMeta.mode === 'full' && typeof diffMeta.fallback === 'string' && diffMeta.fallback) {
    return `full snapshot (${diffMeta.fallback})`.slice(0, 240);
  }
  return undefined;
}

export function compactChainedSnapshot(snapshot: PresentationFields): PresentationFields {
  return {
    ...compactOverlayState(snapshot),
    ...(typeof snapshot.urlChanged === 'boolean' ? { urlChanged: snapshot.urlChanged } : {}),
    ...(typeof snapshot.currentUrl === 'string'
      ? { currentUrl: snapshot.currentUrl.slice(0, 512) }
      : {}),
    ...(typeof snapshot.hasActiveModal === 'boolean'
      ? { hasActiveModal: snapshot.hasActiveModal }
      : {}),
    ...(typeof snapshot.activeModal === 'string'
      ? { activeModal: snapshot.activeModal.slice(0, 128) }
      : {}),
    ...(typeof snapshot.isConfirmationTrap === 'boolean'
      ? { isConfirmationTrap: snapshot.isConfirmationTrap }
      : {}),
    ...(isFields(snapshot.deltaSummary) ? { deltaSummary: snapshot.deltaSummary } : {}),
    ...(typeof snapshot.reindexedCount === 'number'
      ? { reindexedCount: snapshot.reindexedCount }
      : {}),
    ...(typeof snapshot.reindexedRanges === 'string'
      ? { reindexedRanges: snapshot.reindexedRanges.slice(0, 200) }
      : {}),
    ...(typeof snapshot.changeSummary === 'string'
      ? { changeSummary: snapshot.changeSummary.slice(0, 500) }
      : {}),
  };
}

export interface StepDataExtractor {
  extractStepData(rawResult: PresentationFields): PresentationFields | undefined;
  isStepFailure(rawResult: PresentationFields, stepData: PresentationFields | undefined): boolean;
}

const OVERSIZE_CONTROL_KEYS = [
  'receipt',
  'navigation',
  'task',
  'tabId',
  'documentId',
  'url',
  'outcome',
  'outputPath',
  'captureId',
  'completedSteps',
  'totalSteps',
  'failedStepIndex',
  'totalCandidates',
  'omittedCandidates',
  'coverage',
  'hasMore',
  'nextCursor',
  'totalElements',
  'omitted_elements',
  'selectorMatched',
  'assetsCount',
  'urlChanged',
  'redacted',
  'reindexedCount',
  'isDelta',
  'isTextDiff',
  'unchanged',
  'interactiveCount',
  'matchedRecipes',
  'hasActiveModal',
  'treeTruncated',
  'degradedCapability',
  'textDiffFallbackReason',
] as const;

const OVERSIZE_BOUNDED_OBJECT_KEYS = [
  'previousUrl',
  'currentUrl',
  'resultMeta',
  'navigationAdoption',
  'diffMeta',
] as const;

export function buildOversizeControlView(
  view: PresentationFields,
  stepExtractor: StepDataExtractor,
): PresentationFields {
  const control: PresentationFields = compactOverlayState(view);
  if (typeof view.treePreview === 'string') control.treePreview = view.treePreview.slice(0, 2048);
  for (const key of OVERSIZE_CONTROL_KEYS) {
    if (view[key] !== undefined) control[key] = view[key];
  }
  if (typeof view.snapshotId === 'string') control.snapshotId = view.snapshotId.slice(0, 128);
  if (typeof view.tabUrl === 'string') control.tabUrl = view.tabUrl.slice(0, 512);
  if (typeof view.tabTitle === 'string') control.tabTitle = view.tabTitle.slice(0, 256);
  if (typeof view.activeModal === 'string') control.activeModal = view.activeModal.slice(0, 128);
  if (
    (isFields(view.treeString) && view.treeString.type === 'artifact_ref') ||
    (typeof view.treeString === 'string' &&
      Buffer.byteLength(view.treeString, 'utf8') <= INLINE_TREE_LIMIT_BYTES)
  ) {
    control.treeString = view.treeString;
  }
  if (
    view.diffText !== undefined &&
    view.diffText !== view.treeString &&
    ((isFields(view.diffText) && view.diffText.type === 'artifact_ref') ||
      (typeof view.diffText === 'string' &&
        Buffer.byteLength(view.diffText, 'utf8') <= INLINE_DIFF_LIMIT_BYTES))
  ) {
    control.diffText = view.diffText;
  }
  if (typeof view.changeSummary === 'string') {
    control.changeSummary = view.changeSummary.slice(0, 500);
  }
  if (typeof view.reindexedRanges === 'string') {
    control.reindexedRanges = view.reindexedRanges.slice(0, 200);
  }
  for (const key of OVERSIZE_BOUNDED_OBJECT_KEYS) {
    const value = view[key];
    if (value !== undefined && Buffer.byteLength(JSON.stringify(value), 'utf8') <= 2048) {
      control[key] = value;
    }
  }
  if (isFields(view.chainedSnapshot)) {
    control.chainedSnapshot = compactChainedSnapshot(view.chainedSnapshot);
  }
  if (isFields(view.observation)) {
    const {
      status,
      tabId,
      documentId,
      error,
      snapshotId,
      totalElements,
      interactiveCount,
      hasMore,
      nextCursor,
      tabUrl,
      tabTitle,
      changeSummary,
      hasActiveModal,
      activeModal,
      treeString,
    } = view.observation;
    const compactTree =
      isFields(treeString) && treeString.type === 'artifact_ref'
        ? treeString
        : typeof treeString === 'string' &&
            Buffer.byteLength(treeString, 'utf8') <= INLINE_TREE_LIMIT_BYTES
          ? treeString
          : undefined;
    control.observation = {
      ...compactOverlayState(view.observation),
      ...(typeof view.observation.treePreview === 'string'
        ? { treePreview: view.observation.treePreview.slice(0, 2048) }
        : {}),
      ...(typeof status === 'string' ? { status: status.slice(0, 64) } : {}),
      ...(typeof tabId === 'number' ? { tabId } : {}),
      ...(typeof documentId === 'string' ? { documentId: documentId.slice(0, 128) } : {}),
      ...(typeof error === 'string' ? { error: error.slice(0, 500) } : {}),
      ...(typeof snapshotId === 'string' ? { snapshotId: snapshotId.slice(0, 128) } : {}),
      ...(typeof totalElements === 'number' ? { totalElements } : {}),
      ...(typeof interactiveCount === 'number' ? { interactiveCount } : {}),
      ...(typeof hasMore === 'boolean' ? { hasMore } : {}),
      ...(typeof nextCursor === 'number' ? { nextCursor } : {}),
      ...(typeof tabUrl === 'string' ? { tabUrl: tabUrl.slice(0, 512) } : {}),
      ...(typeof tabTitle === 'string' ? { tabTitle: tabTitle.slice(0, 256) } : {}),
      ...(typeof changeSummary === 'string' ? { changeSummary: changeSummary.slice(0, 500) } : {}),
      ...(typeof hasActiveModal === 'boolean' ? { hasActiveModal } : {}),
      ...(typeof activeModal === 'string' ? { activeModal: activeModal.slice(0, 128) } : {}),
      ...(compactTree !== undefined ? { treeString: compactTree } : {}),
    };
  }
  if (Array.isArray(view.steps)) {
    const stepSummaries: PresentationFields[] = [];
    let lastStepChainedSnapshot: PresentationFields | undefined;
    for (const rawStep of view.steps.slice(0, 20)) {
      if (!isFields(rawStep)) continue;
      const stepResult = isFields(rawStep.result)
        ? stepExtractor.extractStepData(rawStep.result)
        : undefined;
      const chained = isFields(stepResult?.chainedSnapshot)
        ? stepResult.chainedSnapshot
        : undefined;
      if (chained) lastStepChainedSnapshot = chained;
      const summary: PresentationFields = {
        ...(typeof rawStep.command === 'string' ? { command: rawStep.command.slice(0, 64) } : {}),
        ...(typeof rawStep.error === 'string'
          ? { ok: false, error: rawStep.error.slice(0, 200) }
          : {
              ok: !(
                isFields(rawStep.result) && stepExtractor.isStepFailure(rawStep.result, stepResult)
              ),
            }),
        ...(typeof stepResult?.changeSummary === 'string'
          ? { changeSummary: stepResult.changeSummary.slice(0, 240) }
          : typeof chained?.changeSummary === 'string'
            ? { changeSummary: chained.changeSummary.slice(0, 240) }
            : {}),
        ...(typeof stepResult?.reindexedRanges === 'string'
          ? { reindexedRanges: stepResult.reindexedRanges.slice(0, 160) }
          : typeof chained?.reindexedRanges === 'string'
            ? { reindexedRanges: chained.reindexedRanges.slice(0, 160) }
            : {}),
        ...(typeof stepResult?.urlChanged === 'boolean'
          ? { urlChanged: stepResult.urlChanged }
          : typeof chained?.urlChanged === 'boolean'
            ? { urlChanged: chained.urlChanged }
            : {}),
      };
      stepSummaries.push(summary);
    }
    if (
      stepSummaries.length > 0 &&
      Buffer.byteLength(JSON.stringify(stepSummaries), 'utf8') <= 4096
    ) {
      control.steps = stepSummaries;
    }
    if (lastStepChainedSnapshot && control.chainedSnapshot === undefined) {
      control.chainedSnapshot = compactChainedSnapshot(lastStepChainedSnapshot);
    }
  }
  return control;
}

export interface ReadOnlyReceiptComparison {
  equal: boolean;
  mismatchedKeys: string[];
  hostOnlyKeys: string[];
  legacyOnlyKeys: string[];
}

export function compareReadOnlyReceipts(
  legacyView: PresentationFields,
  hostView: PresentationFields,
  ignoredKeys: readonly string[] = ['resultPath', 'requestId'],
): ReadOnlyReceiptComparison {
  const ignored = new Set(ignoredKeys);
  const legacyKeys = Object.keys(legacyView).filter((key) => !ignored.has(key));
  const hostKeys = Object.keys(hostView).filter((key) => !ignored.has(key));
  const legacySet = new Set(legacyKeys);
  const hostSet = new Set(hostKeys);
  const legacyOnlyKeys = legacyKeys.filter((key) => !hostSet.has(key));
  const hostOnlyKeys = hostKeys.filter((key) => !legacySet.has(key));
  const mismatchedKeys: string[] = [];
  for (const key of legacyKeys) {
    if (!hostSet.has(key)) continue;
    if (JSON.stringify(legacyView[key]) !== JSON.stringify(hostView[key])) {
      mismatchedKeys.push(key);
    }
  }
  return {
    equal: mismatchedKeys.length === 0 && legacyOnlyKeys.length === 0 && hostOnlyKeys.length === 0,
    mismatchedKeys,
    hostOnlyKeys,
    legacyOnlyKeys,
  };
}
