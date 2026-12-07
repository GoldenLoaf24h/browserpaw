/**
 * In-Page Engine - Inject Script Entry Point
 *
 * chrome.scripting.executeScript({ func }) serializes only the function body,
 * so in-page entrypoints referencing module-scope helpers (dom-indexer's
 * wrapElement / getIsolatedIndexMap / findIndexedElement / ...) crash with
 * ReferenceError in the page's isolated world - silently breaking the whole
 * indexing toolchain in release builds (read_dom / interact_index / fill_index
 * / screenshot SoM / dropdown options).
 *
 * Every in-page entrypoint is registered here on a namespace object; the
 * background injects this bundled file via chrome.scripting.executeScript
 * { files } and dispatches entrypoints by name - see
 * entrypoints/background/tools/browser/in-page-engine.ts.
 *
 * Build output: .output/chrome-mv3/inpage-engine.js (self-contained IIFE)
 */

import {
  inPageDOMPruner,
  inPageSetIndexNamespace,
  inPageRealignHighlights,
  inPageRenderHighlights,
  inPageScrollToIndex,
  inPageGetElementCoordinates,
  inPageWaitForActionable,
  inPageArmDeliveryProbe,
  inPageReadDeliveryProbe,
  inPageGetFrameOrigin,
  inPageGetIndexCropRect,
  inPageGetAssetImage,
  inPageGetLinks,
  inPagePointerDragMove,
  inPageInteractIndex,
  inPageFocusIndex,
  inPageFillIndex,
  inPagePrepareAppend,
  inPageExtractDropdownOptions,
  inPageExtractMarkdown,
  inPageLocateBySelector,
  inPageLocateByText,
  inPageLocateByLabel,
  inPageLocateByRole,
  inPageRecordLocator,
  inPageFindSmartScrollTarget,
  inPagePerformSmartScroll,
  inPageCheckInterception,
  inPageDispatchSyntheticClick,
  inPageProbeReadiness,
  inPageWaitForMutationStability,
  inPageResolveSemanticRef,
  inPageSnapCoordinate,
  detectEditorSemantics,
  getStickyOcclusionMargins,
  inPageDetectConfirmationTrap,
  inPageVerifyInputCommitment,
  inPageDetectPerceptiveSignature,
  inPageQueryChoiceCandidates,
  inPageInsertMedia,
  inPageGetScrollState,
  inPageInstantScrollTo,
  inPageLockScroll,
  inPageExtractDeepPageText,
  deepElementFromPoint,
  querySelectorAllDeep,
  querySelectorDeep,
  inPageDismissOverlays,
  inPageVerifyActiveElement,
  inPageGetActiveElementSummary,
  inPageSelectCustomCombobox,
  inPageScrollUntilFound,
  inPageEnsureModalFocus,
  inPageCheckCaptcha,
  getShadowRoot,
} from './background/tools/browser/dom-indexer';
import { DocumentObservationCache } from '../utils/document-observation-cache';
import { inPageWaitForDOMSettle } from '../utils/action-watchdog';
import {
  fastSnapshot,
  inPageCheckOcclusion,
  getNativeValueSetter,
  getClawFastCache,
  clearFastSnapshotMetrics,
  inPageValidateObservedGuard,
} from './background/tools/browser/fast-snapshot';

declare const __BROWSERPAW_INPAGE_ENGINE_VERSION__: string;

export default defineUnlistedScript(() => {
  // Versioned idempotency guard. executeInPage re-injects this ~81KB bundle on
  // every call; without the guard each injection rebuilds the IIFE and resets
  // module-scope state (notably dom-indexer's safeClickPoint map, which then
  // reads back empty on the next tool call). Keyed on a version string rather
  // than a boolean so a rebuilt extension still replaces the old namespace.
  // The version is a build-time hash of the engine sources (see wxt.config.ts),
  // so any edit invalidates a stale page-side engine in an already-open tab.
  const ENGINE_VERSION =
    typeof __BROWSERPAW_INPAGE_ENGINE_VERSION__ !== 'undefined'
      ? __BROWSERPAW_INPAGE_ENGINE_VERSION__
      : 'vitest';
  const g = globalThis as any;
  if (g.__MCP_INPAGE__ && g.__MCP_INPAGE_VERSION__ === ENGINE_VERSION) {
    return;
  }
  g.__MCP_OBSERVATION_DISPOSE__?.();
  g.__MCP_INPAGE_VERSION__ = ENGINE_VERSION;

  const observations = new DocumentObservationCache(document, getShadowRoot);
  g.__MCP_OBSERVATION_DISPOSE__ = () => observations.dispose();
  const standard = (options?: Parameters<typeof inPageDOMPruner>[0]) => {
    const result = observations.read('standard', options, () => inPageDOMPruner(options));
    return { ...result, observationReused: observations.reused };
  };
  const fast = (options?: Parameters<typeof fastSnapshot>[0]) => {
    clearFastSnapshotMetrics();
    const result = observations.read('fast', options, () => fastSnapshot(options));
    return result && { ...result, observationReused: observations.reused };
  };

  // Initialize single-point global window.__pawFast & window.__clawFast
  const pawFast = getClawFastCache();
  pawFast.snapshot = fast;

  (globalThis as any).__MCP_INPAGE__ = {
    inPageDOMPruner: standard,
    inPageSetIndexNamespace,
    inPageRealignHighlights,
    inPageRenderHighlights,
    inPageScrollToIndex,
    inPageGetElementCoordinates,
    inPageWaitForActionable,
    inPageArmDeliveryProbe,
    inPageReadDeliveryProbe,
    inPageGetFrameOrigin,
    inPageGetIndexCropRect,
    inPageGetAssetImage,
    inPageGetLinks,
    inPagePointerDragMove,
    inPageInteractIndex,
    inPageFocusIndex,
    inPageValidateObservedGuard,
    inPageFillIndex,
    inPagePrepareAppend,
    inPageExtractDropdownOptions,
    inPageExtractMarkdown,
    inPageLocateBySelector,
    inPageLocateByText,
    inPageLocateByLabel,
    inPageLocateByRole,
    inPageRecordLocator,
    inPageFindSmartScrollTarget,
    inPagePerformSmartScroll,
    inPageCheckInterception,
    inPageDispatchSyntheticClick,
    inPageProbeReadiness,
    inPageWaitForMutationStability,
    inPageResolveSemanticRef,
    inPageSnapCoordinate,
    inPageWaitForDOMSettle,
    detectEditorSemantics,
    getStickyOcclusionMargins,
    inPageDetectConfirmationTrap,
    inPageVerifyInputCommitment,
    inPageDetectPerceptiveSignature,
    inPageQueryChoiceCandidates,
    inPageInsertMedia,
    inPageGetScrollState,
    inPageInstantScrollTo,
    inPageLockScroll,
    inPageExtractDeepPageText,
    deepElementFromPoint,
    querySelectorAllDeep,
    querySelectorDeep,
    inPageDismissOverlays,
    inPageVerifyActiveElement,
    inPageGetActiveElementSummary,
    inPageSelectCustomCombobox,
    inPageScrollUntilFound,
    inPageEnsureModalFocus,
    inPageCheckCaptcha,
    inPageFastSnapshot: fast,
    snapshot: fast,
    inPageCheckOcclusion,
    getNativeValueSetter,
  };
});
