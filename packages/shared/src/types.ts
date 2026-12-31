import type { TaskDomainPolicy } from './task-domain-policy';

export enum NativeMessageType {
  START = 'start',
  STARTED = 'started',
  STOP = 'stop',
  STOPPED = 'stopped',
  PING = 'ping',
  PONG = 'pong',
  ERROR = 'error',
  PROCESS_DATA = 'process_data',
  PROCESS_DATA_RESPONSE = 'process_data_response',
  CALL_TOOL = 'call_tool',
  CANCEL_TOOL = 'cancel_tool',
  TASK_PAGE_CONTROL = 'task_page_control',
  AGENT_PHASE = 'agent_phase',
  RELEASE_SESSION_AFFINITY = 'release_session_affinity',
  CALL_TOOL_RESPONSE = 'call_tool_response',
  // Additional message types used in Chrome extension
  SERVER_STARTED = 'server_started',
  SERVER_STOPPED = 'server_stopped',
  ERROR_FROM_NATIVE_HOST = 'error_from_native_host',
  CONNECT_NATIVE = 'connectNative',
  ENSURE_NATIVE = 'ensure_native',
  PING_NATIVE = 'ping_native',
  DISCONNECT_NATIVE = 'disconnect_native',
  MANAGEMENT_OPERATION = 'management_operation',
  MEDIA_INSTALL_PROGRESS = 'media_install_progress',
  MANAGEMENT_OPERATION_RESPONSE = 'management_operation_response',
  OVERVIEW_INVALIDATED = 'overview_invalidated',
}

export const AGENT_PHASES = [
  'reading',
  'acting',
  'thinking',
  'waiting',
  'question',
  'retrying',
  'done',
  'error',
] as const;
export type AgentPhase = (typeof AGENT_PHASES)[number];

export function isAgentPhase(value: unknown): value is AgentPhase {
  return typeof value === 'string' && AGENT_PHASES.some((phase) => phase === value);
}

export const SWARM_CURSOR_COLORS = [
  '#F24E1E',
  '#A259FF',
  '#1ABCFE',
  '#0ACF83',
  '#FF7262',
  '#FFC700',
  '#9747FF',
  '#E8467C',
  '#14AE5C',
  '#0D99FF',
  '#FF8A00',
  '#00B5CE',
] as const;
export type SwarmCursorColor = (typeof SWARM_CURSOR_COLORS)[number];
export type AgentCursorRole = 'primary' | 'secondary';
export type AgentHandoffReason = 'login' | 'verify' | 'choose' | 'confirm';

export interface AgentIdentity {
  agentId: string;
  label?: string;
  color: SwarmCursorColor;
  client?: string;
}

export interface AgentPhasePayload {
  tabId: number;
  phase: AgentPhase;
  documentId?: string;
  agentId?: string;
  agentLabel?: string;
  agentColor?: SwarmCursorColor;
  role?: AgentCursorRole;
  note?: string;
  retryKey?: string;
  handoffReason?: AgentHandoffReason;
}

export function resolveSwarmCursorColor(
  agentId: string,
  preferredIndex?: number,
): SwarmCursorColor {
  if (
    typeof preferredIndex === 'number' &&
    Number.isInteger(preferredIndex) &&
    preferredIndex >= 0
  ) {
    return SWARM_CURSOR_COLORS[preferredIndex % SWARM_CURSOR_COLORS.length];
  }
  const normalized = agentId.trim().toLowerCase();
  if (!normalized || normalized === 'default' || normalized === 'primary') {
    return SWARM_CURSOR_COLORS[0];
  }
  let hash = 2166136261;
  for (let index = 0; index < normalized.length; index += 1) {
    hash ^= normalized.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return SWARM_CURSOR_COLORS[(hash >>> 0) % SWARM_CURSOR_COLORS.length];
}

export function isSwarmCursorColor(value: unknown): value is SwarmCursorColor {
  return (
    typeof value === 'string' &&
    (SWARM_CURSOR_COLORS as readonly string[]).includes(value.toUpperCase())
  );
}

export interface NativeMessage<P = any, E = any> {
  type?: NativeMessageType;
  responseToRequestId?: string;
  payload?: P;
  error?: E;
}

export interface TaskExecutionGuard {
  tabId: number;
  documentId: string;
  browserInstanceId: string;
  domainPolicy?: TaskDomainPolicy;
}

/**
 * Compatibility shape consumed by extension builds that still verify exact
 * task navigation through `taskNavigationTarget`.
 */
export interface TaskNavigationTarget extends TaskExecutionGuard {
  agentManaged: boolean;
}

// ============================================================
// browser-use DOM Engine & Batch Pipeline Types
// ============================================================

export interface RecordedLocator {
  role?: string;
  text?: string;
  label?: string;
  selector?: string;
  exact?: boolean;
}

export interface IndexedElement {
  withinFocusScope?: boolean;
  index: number;
  tagName: string;
  role?: string;
  text?: string;
  value?: string;
  attributes: Record<string, string>;
  rect: { x: number; y: number; width: number; height: number };
  isInteractive: boolean;
  backendNodeId?: number;
  isOccluded?: boolean;
  occludedBy?: string;
  scrollToReveal?: 'up' | 'down';
  /** True when the element was reached by piercing one or more shadow roots */
  inShadowDom?: boolean;
  safeClickPoint?: { x: number; y: number };
  /** True when element is a rich text compose box (Twitter composer, Draft.js, Lexical, multi-line comment/post area) */
  isComposer?: boolean;
  /** True when element is a rich code or text editor (ProseMirror, Quill, Monaco, CodeMirror) */
  isEditor?: boolean;
  /** True when element is a search input or searchbox */
  isSearch?: boolean;
  /** True when element is a Web Component host with closed/encapsulated shadow root */
  isClosedShadowHost?: boolean;
  /** True when element is an actionable trigger inside a composite card (reply, like, retweet, etc.) */
  isActionTrigger?: boolean;
  actionTriggerType?: string;
  /** Durable semantic signature (`role::normalizedName::nth`) for cross-rerender ref recovery */
  semanticRef?: string;
}

export interface ScrollInfo {
  pages_up: number;
  pages_down: number;
  scroll_y?: number;
  total_height?: number;
  viewport_height?: number;
  containerIndex?: number;
  containerTag?: string;
  containerSelector?: string;
  ambiguous?: boolean;
  /** Which interaction scope owns the reported scroll position. */
  scope?: 'page' | 'element' | 'ambiguous' | 'none';
  /** True when an active modal prevented falling back to background-page scroll. */
  backgroundBlocked?: boolean;
}

export type InteractionExecutionStatus = 'not_dispatched' | 'dispatched' | 'unknown';
export type InteractionVerificationStatus = 'verified' | 'failed' | 'not_requested';

/**
 * Cross-tool outcome for browser interactions. `success` describes tool
 * completion; it does not imply that a mutation was dispatched or verified.
 */
export interface InteractionOutcome {
  execution: {
    status: InteractionExecutionStatus;
    reason?: string;
    dispatchedCount?: number;
  };
  verification: {
    status: InteractionVerificationStatus;
    reason?: string;
  };
}

export interface PageAsset {
  /** 1-based, stable within one read_dom snapshot */
  index: number;
  kind: 'img' | 'canvas' | 'video' | 'bg-image';
  /** CSS-space viewport bbox (x,y relative to current scroll) */
  rect: { x: number; y: number; width: number; height: number };
  /** Resource URL or a bounded source summary. Empty for canvas/video. */
  src?: string;
  srcKind?: 'url' | 'data-uri';
  mimeType?: string;
  /** UTF-8 byte length of the original source URL, including the data URI header. */
  byteLength?: number;
  srcTruncated?: boolean;
  frameId?: number;
  alt?: string;
}

export interface PrunedDOMTreeResult {
  treeString: string;
  elementCount: number;
  totalCandidates?: number;
  omittedCandidates?: number;
  scanTruncated?: boolean;
  occlusionBudgetExhausted?: boolean;
  /** Approximate total DOM nodes in the observed frame, used to bound full-tree CDP AX fusion. */
  documentNodeCount?: number;
  interactiveCount: number;
  compressionRatio: number;
  indexMap: Record<
    number,
    { selector?: string; backendNodeId?: number; frameId?: string; tagName?: string }
  >;
  indexedElements?: IndexedElement[];
  /** Visual assets on the page (img/canvas/video/CSS background images) with viewport geometry */
  assets?: PageAsset[];
  pages_up?: number;
  pages_down?: number;
  scrollInfo?: ScrollInfo;
  /** Selector-ish description of the top-most open modal dialog, if any */
  activeModal?: string;
  /** True when an open modal is trapping focus on the page */
  focusTrapped?: boolean;
  /** True when an active modal is a secondary confirmation prompt (e.g. "Discard draft?", "Discard post?") */
  isConfirmationTrap?: boolean;
  /** True if a container matching the requested selector was found */
  selectorMatched?: boolean;
  /** True if DOM indexing was scoped to an active modal and its whitelisted containers */
  modalIsolated?: boolean;
  modalContainsFrame?: boolean;
  blockingOverlays?: Array<{ kind: 'modal' | 'floating'; closeRef?: number; frameId?: number }>;
  /** Total number of repetitive off-viewport nodes pruned/folded into virtualized summaries */
  virtualizedCount?: number;
  /** Summary of virtualized clusters folded during viewport pruning */
  virtualizedSummary?: Array<{ selector: string; count: number }>;
  /** Total number of composite cards flattened into single structured summaries */
  flattenedCardCount?: number;
}

export interface PageSettleResult {
  settled: boolean;
  durationMs: number;
  mutationsObserved: number;
  /** True when network requests reached quiescence during wait */
  networkSettled?: boolean;
  /** True when network quiescence checks were intentionally skipped (e.g. background fast path) */
  networkCheckSkipped?: boolean;
  /** Details of active confirmation trap dialog detected during settle, if any */
  confirmationTrap?: { detected: boolean; title?: string };
}

export interface SessionTabAffinityContext {
  sessionId?: string;
  sessionContext?: string;
}

export interface BatchActionItem {
  frameId?: number;
  type:
    | 'click'
    | 'double_click'
    | 'right_click'
    | 'fill'
    | 'hover'
    | 'scroll'
    | 'press_key'
    | 'wait'
    | 'key'
    | 'fill_form'
    | 'assert'
    | 'extract';
  index?: number;
  ref?: string | number;
  selector?: string;
  // Absolute epoch-ms deadline: sleep until this instant before executing this action
  at?: number;
  text?: string;
  value?: string;
  selectValues?: string[];
  key?: string;
  x?: number;
  y?: number;
  coordinate?: { x: number; y: number };
  coordinateSpace?: 'viewport' | 'screenshot';
  captureId?: string;
  fields?: FillFormField[];
  durationMs?: number;
  direction?: 'up' | 'down' | 'left' | 'right';
  amount?: number;
  clear?: boolean;
  pressEnter?: boolean;
  submit?: boolean;
  submitTarget?: {
    index?: number;
    frameId?: number;
    ref?: string | number;
    selector?: string;
    text?: string;
    role?: string;
    label?: string;
    exact?: boolean;
  };
  waitForSettle?: boolean;
  settleTimeoutMs?: number;
  /** Wait for in-flight network requests to reach quiescence before proceeding */
  waitForNetworkQuiescence?: boolean;
  /** Quiescence timeout in ms (default 2000) */
  quiescenceTimeoutMs?: number;
  /** Automatically pierce non-opaque or transient backdrop masks for click */
  pierceOverlay?: boolean;
  /** Prioritize rich composer/editor elements when resolving textbox */
  preferComposer?: boolean;
  // For type: 'assert'
  expectedText?: string;
  condition?:
    | 'contains'
    | 'not_contains'
    | 'equals'
    | 'matches'
    | 'visible'
    | 'not_visible'
    | 'enabled'
    | 'disabled'
    | 'valid'
    | 'invalid'
    | 'checked'
    | 'unchecked';
  timeoutMs?: number;
  abortOnFailure?: boolean;
  // Inline network capture
  captureNetwork?: CaptureNetworkOptions;
  // For type: 'extract'
  property?: 'text' | 'value' | 'attribute';
  attributeName?: string;
  variableName?: string;
}

export interface CaptureNetworkOptions {
  urlPattern: string;
  metadataOnly?: boolean;
  method?: string;
  timeoutMs?: number;
  statusCodes?: number[];
}

export interface CapturedNetworkResult {
  url: string;
  status: number;
  data: any;
  metadataOnly?: boolean;
  timingMs?: number;
  mimeType?: string;
  durationMs?: number;
  error?: string;
}

export interface BatchActionResult {
  success: boolean;
  status?: 'success' | 'partial' | 'unknown' | 'blocked' | 'cancelled';
  partial?: boolean;
  retry?: boolean;
  requestDispatched?: boolean;
  executedActions?: number;
  completedActions: number;
  totalActions: number;
  completedSteps?: number;
  totalSteps?: number;
  failedStepIndex?: number;
  extractedData?: Record<string, string>;
  assertions?: Array<{ actionIndex: number; passed: boolean; condition?: string; error?: string }>;
  delta?: any;
  results: Array<{
    actionIndex: number;
    success: boolean;
    status?: 'success' | 'failed' | 'unknown';
    retry?: boolean;
    requestDispatched?: boolean;
    error?: string;
    output?: any;
  }>;
  interruptedReason?: string;
  settle?: PageSettleResult;
  urlChanged?: boolean;
  previousUrl?: string;
  currentUrl?: string;
  networkResult?: CapturedNetworkResult;
  interaction?: InteractionOutcome;
}

export interface ReadDOMParams {
  hint?: string;
  viewportThreshold?: number;
  tabId?: number;
  windowId?: number;
  highlight?: boolean;
  sessionId?: string;
  sessionContext?: string;
  cursor?: number;
  limit?: number;
  deltaOnly?: boolean;
  maxTextLength?: number;
  format?: 'compact' | 'html' | 'fast';
  fast?: boolean;
  legacyVisibility?: boolean;
  viewportOnly?: boolean;
  selector?: string;
  scope?: string;
  exclude?: string | string[];
  includeDetails?: boolean;
  isolateModal?: boolean;
  dismissOverlays?: boolean;
}

export interface NavigateParams {
  url?: string;
  tabId?: number;
  windowId?: number;
  newWindow?: boolean;
  background?: boolean;
  refresh?: boolean;
  sessionId?: string;
  sessionContext?: string;
  groupTitle?: string;
  groupColor?: 'grey' | 'blue' | 'red' | 'yellow' | 'green' | 'pink' | 'purple' | 'cyan' | 'orange';
  autoGroup?: boolean;
  dismissOverlays?: boolean;
}

export interface DismissOverlayParams {
  tabId?: number;
  windowId?: number;
  maxOverlays?: number;
  waitForSettle?: boolean;
  sessionId?: string;
  sessionContext?: string;
}

export interface DismissOverlaysResult {
  dismissedCount: number;
  overlays: Array<{
    id?: string;
    className?: string;
    role?: string;
    title?: string;
    buttonText?: string;
    buttonSelector?: string;
    action: 'clicked_close_button' | 'dispatched_escape';
    x?: number;
    y?: number;
  }>;
}

export interface AttachTabParams {
  tabId?: number;
  sessionId?: string;
  sessionContext?: string;
}

export interface DetachTabParams {
  tabId?: number;
  sessionId?: string;
  sessionContext?: string;
}

export interface FillFormField {
  ref?: string | number;
  index?: number;
  selector?: string;
  value?: string | number | boolean;
  text?: string;
  clear?: boolean;
}

export interface FillFormParams {
  fields: FillFormField[];
  tabId?: number;
  windowId?: number;
  waitForSettle?: boolean;
  settleTimeoutMs?: number;
  sessionId?: string;
  sessionContext?: string;
}

export interface UnifiedLocatorOptions {
  /** Native task scope for process-local semantic judgments. */
  taskId?: string;
  operation?: 'click' | 'fill' | 'press' | 'locate' | 'upload';
  frameId?: number;
  ref?: string | number;
  index?: number;
  selector?: string;
  selectorType?: 'css' | 'xpath';
  text?: string;
  targetText?: string;
  role?: string;
  coordinate?: { x: number; y: number };
  coordinates?: { x: number; y: number };
  /** Coordinate space of coordinate/coordinates: "viewport" (default) or "screenshot" (scale via last screenshot context) */
  coordinateSpace?: 'viewport' | 'screenshot';
  /** Screenshot identity required for screenshot-space coordinate fallback. */
  captureId?: string;
  /** Prioritize rich composer/editor elements over generic search inputs when resolving role=textbox or fill targets */
  preferComposer?: boolean;
  /** Optional deadline timestamp in milliseconds */
  deadlineAt?: number;
  /** Optional abort signal for task cancellation */
  signal?: AbortSignal;
  label?: string;
  exact?: boolean;
}

export interface UnifiedLocatorResult {
  success: boolean;
  x: number;
  y: number;
  resolutionPath: 'ref' | 'selector' | 'text' | 'role' | 'label' | 'coordinate' | 'semantic';
  index?: number;
  tagName?: string;
  inputType?: string;
  text?: string;
  value?: string;
  role?: string;
  isClickable?: boolean;
  frameId?: number;
  frameOffsetX?: number;
  frameOffsetY?: number;
  attributes?: Record<string, string>;
  isComposer?: boolean;
  isEditor?: boolean;
  isSearch?: boolean;
  error?: string;
  warning?: string;
  isSelectOption?: boolean;
  scopeHash?: string;
  /** Semantic matching diagnostic metadata */
  semanticConfidence?: number;
  semanticCacheHit?: boolean;
  semanticModel?: string;
  semanticStatus?: 'matched' | 'none' | 'ambiguous' | 'unavailable' | 'cancelled';
  semanticProbabilities?: Record<string, number>;
  semanticBackend?: 'off' | 'local' | 'remote';
  semanticLatencyMs?: number;
  semanticUsage?: { inputTokens: number | null; outputTokens: number | null };
  semanticAttempts?: number;
}

export interface ScrollUntilFoundOptions {
  query?: string;
  selector?: string;
  role?: string;
  actionOnFound?: 'none' | 'scroll_into_view' | 'click' | 'focus';
  isRegex?: boolean;
  maxSteps?: number;
  stepPx?: number;
  direction?: 'down' | 'up';
  timeoutMs?: number;
  containerSelector?: string;
  containerRef?: number;
  edge?: 'top' | 'bottom';
  settleMs?: number;
}

export interface ScrollUntilFoundResult {
  found: boolean;
  index?: number;
  tagName?: string;
  text?: string;
  stepsTaken: number;
  scrolledPx: number;
  coordinates?: { x: number; y: number };
  message: string;
  reason?:
    | 'found'
    | 'not_found'
    | 'at_edge'
    | 'max_steps'
    | 'timeout'
    | 'stalled'
    | 'container_not_found'
    | 'ambiguous';
  atEdge?: boolean;
  budgetExhausted?: boolean;
  ambiguous?: boolean;
}

export interface DownloadObservation {
  guid: string;
  tabId: number;
  /** CDP frame identity, not a chrome.webNavigation frame ID. */
  frameId: string;
  sessionId?: string;
  url: string;
  suggestedFilename: string;
  state: 'inProgress' | 'completed' | 'canceled' | 'unknown';
  receivedBytes: number;
  totalBytes: number;
  startedAt: number;
  updatedAt: number;
  epoch: string;
  sequence: number;
  reason?: string;
}
