export {
  getAriaLabelledByText,
  getLocatorAccessibleName,
  getNativeLabelText,
} from './dom-indexer/accessible-names';
export { type CaptchaDetectionResult, inPageCheckCaptcha } from './dom-indexer/captcha';
export { renderCompactElementLine } from './dom-indexer/compact-renderer';
export {
  composedChildNodes,
  composedChildren,
  composedClosest,
  composedContainingElement,
  composedContains,
  composedParent,
  extractComposedVisibleText,
  getShadowRoot,
  isBlockLikeElement,
  isCustomElement,
  isElementHiddenInComposedTree,
} from './dom-indexer/composed-dom';
export { getDeepActiveElement } from './dom-indexer/composed-focus';
export { flattenCompositeCards } from './dom-indexer/composite-cards';
export {
  type ConfirmationTrapInfo,
  inPageDetectConfirmationTrap,
} from './dom-indexer/confirmation-trap';
export {
  parentElementOrShadowHost,
  querySelectorAllDeep,
  querySelectorDeep,
  splitByCharacterUnlessQuoted,
  splitSelectorSafely,
} from './dom-indexer/deep-query';
export {
  type DismissedOverlayInfo,
  type DismissOverlaysResult,
  inPageDismissOverlays,
} from './dom-indexer/dismiss-overlays';
export {
  createDomQueryCache,
  type DomQueryCache,
  getCachedBoundingClientRect,
  getCachedComputedStyle,
} from './dom-indexer/dom-cache';
export {
  type DropdownOptionItem,
  type DropdownOptionsResult,
  inPageExtractDropdownOptions,
} from './dom-indexer/dropdown-options';
export {
  actionPointForElement,
  extractElementLocationDetails,
  scrollRequestForPoint,
} from './dom-indexer/element-location';
export { getSameRootReference, getVisibleReferenceText } from './dom-indexer/element-references';
export { detectEditorSemantics, isInteractiveSvgNode } from './dom-indexer/element-semantics';
export { extractCleanElementText } from './dom-indexer/element-text';
export {
  type FormObservationMetadata,
  isAriaInvalidToken,
  observationFocusScope,
  readFormObservationMetadata,
  withinObservationFocusScope,
} from './dom-indexer/form-observation';
export {
  inPageRealignHighlights,
  inPageRemoveHighlights,
  inPageRenderHighlights,
  inPageScrollToIndex,
} from './dom-indexer/highlights';
export {
  adoptDetachedIndexForElement,
  adoptReplacedIndex,
  derefElement,
  findExistingElementIndex,
  findIndexedElement,
  getElementSemanticSignature,
  getIsolatedIndexMap,
  INDEX_NAMESPACE_SIZE,
  indexElement,
  inPageSetIndexNamespace,
  type ParsedIndex,
  parseElementIndex,
  pruneDetachedIndices,
  resolveIndexedElementWithSemanticRecovery,
  safeClickPointWeakMap,
  type SemanticRecoveryResult,
  setElementSemanticSignature,
  wrapElement,
} from './dom-indexer/index-state';
export { DIAGNOSTIC_REFRESH_GUIDANCE } from './dom-indexer/inpage-diagnostics';
export {
  type ActionableResult,
  inPageArmDeliveryProbe,
  inPageFillIndex,
  inPageFocusIndex,
  inPageGetElementCoordinates,
  inPageGetFrameOrigin,
  inPageGetIndexCropRect,
  inPageInteractIndex,
  inPagePointerDragMove,
  inPagePrepareAppend,
  inPageReadDeliveryProbe,
  inPageSnapCoordinate,
  inPageWaitForActionable,
} from './dom-indexer/inpage-interactions';
export {
  inPageCheckInterception,
  inPageDispatchSyntheticClick,
  inPageGetAssetImage,
  inPageGetLinks,
  type InPageMutationStabilityResult,
  inPageProbeReadiness,
  type InPageReadinessProbe,
  inPageWaitForMutationStability,
} from './dom-indexer/inpage-probes';
export {
  cleanAndNormalizeText,
  inPageGetActiveElementSummary,
  inPageSelectCustomCombobox,
  inPageVerifyActiveElement,
  inPageVerifyInputCommitment,
} from './dom-indexer/input-commitment';
export {
  inPageLocateByLabel,
  inPageLocateByRole,
  inPageLocateBySelector,
  inPageLocateByText,
  inPageRecordLocator,
  type LocateByLabelOptions,
  type LocateByRoleOptions,
  type LocateByTextOptions,
} from './dom-indexer/locators';
export {
  inPageInsertMedia,
  type InsertMediaOptions,
  type InsertMediaResult,
} from './dom-indexer/media';
export {
  type ActiveModalBlockerInfo,
  buildScopedScrollInfo,
  computeInteractionScope,
  detectActiveModalBlocker,
  inPageEnsureModalFocus,
  type InteractionScopeInfo,
} from './dom-indexer/modal-scope';
export {
  type ChoiceCandidateItem,
  computePerceptiveDelta,
  inPageDetectPerceptiveSignature,
  inPageQueryChoiceCandidates,
  type PerceptiveSignature,
} from './dom-indexer/perceptive-signature';
export {
  deepElementFromPoint,
  describeHitTarget,
  getHitStackAt,
  getStickyOcclusionMargins,
  hitElementAtPoint,
  interceptingElementAtPoint,
  type PointerPoint,
  type PointerReachability,
  probeElementPointerReachability,
  probeTargetPoint,
} from './dom-indexer/pointer-reachability';
export {
  inPageExtractDeepPageText,
  inPageGetScrollState,
  inPageInstantScrollTo,
  inPageLockScroll,
} from './dom-indexer/scroll-state';
export { inPageScrollUntilFound } from './dom-indexer/scroll-until-found';
export {
  inPageExtractMarkdown,
  type SemanticMarkdownOptions,
  type SemanticMarkdownResult,
} from './dom-indexer/semantic-markdown';
export {
  buildSemanticSignatureKey,
  computeSemanticSignatures,
  inPageResolveSemanticRef,
  isReliableSemanticSignature,
  normalizeSemanticName,
  type ParsedSemanticSignature,
  parseSemanticRefSignature,
  type ResolveSemanticRefOptions,
  resolveSemanticName,
  resolveSemanticRole,
  type SemanticSignatureKey,
} from './dom-indexer/semantic-refs';
export {
  inPageFindSmartScrollTarget,
  inPagePerformSmartScroll,
  type SmartScrollTargetInfo,
} from './dom-indexer/smart-scroll';
export {
  inPageDOMPruner,
  STANDARD_OBSERVATION_ELEMENT_LIMIT,
} from './dom-indexer/standard-observation';
export {
  buildTableObservation,
  createTableObservationCache,
  getTableObservationRole,
  hasDirectTableAction,
  isPresentationalNativeTable,
  type TableObservation,
  type TableObservationCache,
  type TableObservationMetadata,
  type TableObservationRole,
} from './dom-indexer/table-observation';
export { inPageWaitForDOMSettle } from '@/utils/action-watchdog';
