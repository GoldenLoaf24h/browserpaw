/**
 * Minimal, accurate subsets of the Chrome DevTools Protocol used by the
 * BrowserPaw extension. These types describe the wire shape of CDP responses;
 * they intentionally do not model every optional field of every protocol
 * version. Fields that are opaque to the extension are typed as `unknown` so
 * callers must narrow them before use.
 *
 * Reference: https://chromedevtools.github.io/devtools-protocol/
 */

export interface CdpRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** CDP quad: [x1, y1, x2, y2, x3, y3, x4, y4]. */
export type CdpQuad = [number, number, number, number, number, number, number, number];

export type CdpDomShadowRootType = 'user-agent' | 'open' | 'closed';

export interface CdpBackendNode {
  nodeId: number;
  backendNodeId: number;
  nodeType: number;
  nodeName: string;
  localName: string;
  nodeValue: string;
}

/** DOM.Node */
export interface CdpDomNode {
  nodeId: number;
  parentId?: number;
  backendNodeId?: number;
  nodeType: number;
  nodeName: string;
  localName: string;
  nodeValue: string;
  publicId?: string;
  systemId?: string;
  internalSubset?: string;
  xmlVersion?: string;
  name?: string;
  value?: string;
  pseudoType?: string;
  pseudoIdentifier?: string;
  shadowRootType?: CdpDomShadowRootType;
  frameId?: string;
  loaderId?: string;
  contentDocument?: CdpDomNode;
  shadowRoots?: CdpDomNode[];
  templateContent?: CdpDomNode;
  pseudoElements?: CdpDomNode[];
  importedDocument?: CdpDomNode;
  distributedNodes?: CdpBackendNode[];
  isSVG?: boolean;
  compatibilityMode?: string;
  assignedSlot?: CdpBackendNode;
  isScrollable?: boolean;
  affectedByStartingStyles?: boolean;
  adoptedStyleSheets?: CdpDomNode[];
  attributes?: string[];
  documentURL?: string;
  baseURL?: string;
  childNodeCount?: number;
  children?: CdpDomNode[];
}

export interface CdpDomGetDocumentResult {
  root: CdpDomNode;
}

export interface CdpDomQuerySelectorResult {
  nodeId: number;
}

export interface CdpDomQuerySelectorAllResult {
  nodeIds: number[];
}

export interface CdpDomGetNodeForLocationResult {
  backendNodeId: number;
  frameId: string;
  nodeId?: number;
}

export interface CdpDomDescribeNodeResult {
  node: CdpDomNode;
}

export interface CdpDomResolveNodeResult {
  object: CdpRuntimeRemoteObject;
}

export interface CdpDomGetAttributesResult {
  attributes: string[];
}

export interface CdpDomPushNodesByBackendIdsToFrontendResult {
  nodeIds: number[];
}

export interface CdpBoxModel {
  content: number[];
  padding: number[];
  border: number[];
  margin: number[];
  width: number;
  height: number;
  shapeOutside?: {
    shape: string;
    margin?: number[];
  };
}

export interface CdpDomGetBoxModelResult {
  model: CdpBoxModel;
}

export interface CdpDomGetContentQuadsResult {
  quads: number[][];
}

export type CdpRemoteObjectType =
  'object' | 'function' | 'undefined' | 'string' | 'number' | 'boolean' | 'symbol' | 'bigint';

export type CdpRemoteObjectSubtype =
  | 'array'
  | 'null'
  | 'node'
  | 'regexp'
  | 'date'
  | 'map'
  | 'set'
  | 'weakmap'
  | 'weakset'
  | 'iterator'
  | 'generator'
  | 'error'
  | 'proxy'
  | 'promise'
  | 'typedarray'
  | 'arraybuffer'
  | 'dataview'
  | 'webassemblymemory'
  | 'wasmvalue'
  | 'trustedtype';

export interface CdpPropertyPreview {
  name: string;
  type: CdpRemoteObjectType | 'accessor';
  value?: string;
  valuePreview?: CdpObjectPreview;
  subtype?: CdpRemoteObjectSubtype;
}

export interface CdpEntryPreview {
  key?: CdpObjectPreview;
  value: CdpObjectPreview;
}

export interface CdpObjectPreview {
  type: CdpRemoteObjectType;
  subtype?: CdpRemoteObjectSubtype;
  description?: string;
  overflow: boolean;
  properties: CdpPropertyPreview[];
  entries?: CdpEntryPreview[];
}

export interface CdpCustomPreview {
  header: string;
  hasBody: boolean;
  bodyGetterId?: string;
}

/** Runtime.RemoteObject */
export interface CdpRuntimeRemoteObject {
  type: CdpRemoteObjectType;
  subtype?: CdpRemoteObjectSubtype;
  className?: string;
  value?: unknown;
  unserializableValue?: string;
  description?: string;
  objectId?: string;
  preview?: CdpObjectPreview;
  customPreview?: CdpCustomPreview;
}

export interface CdpCallFrame {
  functionName: string;
  scriptId: string;
  url: string;
  lineNumber: number;
  columnNumber: number;
}

export interface CdpStackTrace {
  description?: string;
  callFrames: CdpCallFrame[];
  parent?: CdpStackTrace;
  parentId?: CdpStackTraceId;
}

export interface CdpStackTraceId {
  id: string;
  debuggerId?: string;
}

/** Runtime.ExceptionDetails */
export interface CdpExceptionDetails {
  exceptionId: number;
  text: string;
  lineNumber: number;
  columnNumber: number;
  scriptId?: string;
  url?: string;
  stackTrace?: CdpStackTrace;
  exception?: CdpRuntimeRemoteObject;
  executionContextId?: number;
  exceptionMetaData?: Record<string, unknown>;
}

export interface CdpRuntimeEvaluateResult {
  result: CdpRuntimeRemoteObject;
  exceptionDetails?: CdpExceptionDetails;
}

export type CdpRuntimeCallFunctionOnResult = CdpRuntimeEvaluateResult;

export interface CdpPropertyDescriptor {
  name: string;
  value?: CdpRuntimeRemoteObject;
  writable?: boolean;
  get?: CdpRuntimeRemoteObject;
  set?: CdpRuntimeRemoteObject;
  configurable: boolean;
  enumerable: boolean;
  wasThrown?: boolean;
  isOwn?: boolean;
  symbol?: CdpRuntimeRemoteObject;
  synthetic?: boolean;
}

export interface CdpRuntimeGetPropertiesResult {
  result: CdpPropertyDescriptor[];
  exceptionDetails?: CdpExceptionDetails;
  internalProperties?: CdpPropertyDescriptor[];
  privateProperties?: CdpPropertyDescriptor[];
}

export interface CdpScriptIdentifier {
  scriptId: string;
}

export interface CdpScriptParsedEvent {
  scriptId: string;
  url: string;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  executionContextId: number;
  hash: string;
  isLiveEdit?: boolean;
  sourceMapURL?: string;
  hasSourceURL?: boolean;
  isModule?: boolean;
  length?: number;
  stackTrace?: CdpStackTrace;
}

export interface CdpConsoleAPICalledEvent {
  type: string;
  args: CdpRuntimeRemoteObject[];
  executionContextId: number;
  timestamp: number;
  stackTrace?: CdpStackTrace;
  context?: string;
}

export interface CdpExceptionThrownEvent {
  timestamp: number;
  exceptionDetails: CdpExceptionDetails;
}

/** Page.Viewport */
export interface CdpPageViewport {
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
}

export interface CdpPageCaptureScreenshotParams {
  format?: 'jpeg' | 'png' | 'webp';
  quality?: number;
  clip?: CdpPageViewport;
  fromSurface?: boolean;
  captureBeyondViewport?: boolean;
  optimizeForSpeed?: boolean;
}

export interface CdpPageCaptureScreenshotResult {
  data: string;
  mimeType?: string;
}

export interface CdpLayoutViewport {
  pageX: number;
  pageY: number;
  clientWidth: number;
  clientHeight: number;
}

export interface CdpVisualViewport {
  offsetX: number;
  offsetY: number;
  pageX: number;
  pageY: number;
  clientWidth: number;
  clientHeight: number;
  scale: number;
  zoom?: number;
}

export interface CdpContentSize {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Page.getLayoutMetrics */
export interface CdpPageLayoutMetricsResult {
  layoutViewport?: CdpLayoutViewport;
  visualViewport?: CdpVisualViewport;
  contentSize?: CdpContentSize;
  cssLayoutViewport?: CdpLayoutViewport;
  cssVisualViewport?: CdpVisualViewport;
  cssContentSize?: CdpContentSize;
}

export interface CdpScreencastFrameMetadata {
  offsetTop: number;
  pageScaleFactor: number;
  deviceWidth: number;
  deviceHeight: number;
  scrollOffsetX: number;
  scrollOffsetY: number;
  timestamp?: number;
}

export interface CdpPageScreencastFrameEvent {
  data: string;
  metadata: CdpScreencastFrameMetadata;
  sessionId: number;
}

export interface CdpPageFrameTree {
  frame: CdpPageFrame;
  childFrames?: CdpPageFrameTree[];
}

export interface CdpPageFrame {
  id: string;
  parentId?: string;
  loaderId: string;
  name?: string;
  url: string;
  urlFragment?: string;
  domainAndRegistry: string;
  securityOrigin: string;
  mimeType: string;
  unreachableUrl?: string;
  adFrameStatus?: {
    adFrameType: string;
    reasons?: string[];
  };
  secureContextType: string;
  crossOriginIsolatedContextType: string;
  gatedAPIFeatures?: string[];
}

export interface CdpPageGetFrameTreeResult {
  frameTree: CdpPageFrameTree;
}

export interface CdpPageFrameNavigatedEvent {
  frame: CdpPageFrame;
  type: string;
}

export interface CdpPageLifecycleEvent {
  frameId: string;
  loaderId: string;
  name: string;
  timestamp: number;
}

export interface CdpAccessibilityValueSource {
  type: string;
  value?: unknown;
  attribute?: string;
  attributeValue?: string;
  superseded?: boolean;
  nativeSource?: string;
  nativeSourceValue?: string;
  invalid?: boolean;
  invalidReason?: string;
}

export interface CdpAccessibilityValue {
  type: string;
  value?: unknown;
  sources?: CdpAccessibilityValueSource[];
}

export interface CdpAccessibilityProperty {
  name: string;
  value: CdpAccessibilityValue;
}

export interface CdpAccessibilityNodeIgnoredReason {
  name: string;
}

/** Accessibility.AXNode */
export interface CdpAccessibilityNode {
  nodeId?: number;
  ignored?: boolean;
  ignoredReasons?: CdpAccessibilityNodeIgnoredReason[];
  role?: CdpAccessibilityValue;
  chromeRole?: CdpAccessibilityValue;
  name?: CdpAccessibilityValue;
  description?: CdpAccessibilityValue;
  value?: CdpAccessibilityValue;
  properties?: CdpAccessibilityProperty[];
  parentId?: number;
  childIds?: number[];
  backendDOMNodeId?: number;
  frameId?: string;
}

export interface CdpAccessibilityTreeResult {
  nodes: CdpAccessibilityNode[];
}

export interface CdpNetworkHeaders {
  [headerName: string]: string;
}

export interface CdpNetworkRequestInitiator {
  type: string;
  stack?: CdpStackTrace;
  url?: string;
  lineNumber?: number;
  columnNumber?: number;
  requestId?: string;
}

/** Network.Request */
export interface CdpNetworkRequest {
  url: string;
  urlFragment?: string;
  method: string;
  headers: CdpNetworkHeaders;
  postData?: string;
  hasPostData?: boolean;
  postDataEntries?: Array<{ bytes?: string }>;
  mixedContentType?: string;
  initialPriority: string;
  referrerPolicy: string;
  isLinkPreload?: boolean;
  trustTokenParams?: Record<string, unknown>;
  isSameSite?: boolean;
}

export interface CdpNetworkResourceTiming {
  requestTime: number;
  proxyStart: number;
  proxyEnd: number;
  dnsStart: number;
  dnsEnd: number;
  connectStart: number;
  connectEnd: number;
  sslStart: number;
  sslEnd: number;
  workerStart: number;
  workerReady: number;
  workerFetchStart: number;
  workerRespondWithSettled: number;
  sendStart: number;
  sendEnd: number;
  pushStart: number;
  pushEnd: number;
  receiveHeadersStart: number;
  receiveHeadersEnd: number;
}

/** Network.Response */
export interface CdpNetworkResponse {
  url: string;
  status: number;
  statusText: string;
  headers: CdpNetworkHeaders;
  headersText?: string;
  mimeType: string;
  requestHeaders?: CdpNetworkHeaders;
  requestHeadersText?: string;
  connectionReused: boolean;
  connectionId: number;
  remoteIPAddress?: string;
  remotePort?: number;
  fromDiskCache?: boolean;
  fromServiceWorker?: boolean;
  fromPrefetchCache?: boolean;
  encodedDataLength: number;
  timing?: CdpNetworkResourceTiming;
  serviceWorkerResponseSource?: string;
  responseTime?: number;
  cacheStorageCacheName?: string;
  protocol?: string;
  securityState: string;
  securityDetails?: CdpNetworkSecurityDetails;
}

export interface CdpNetworkSecurityDetails {
  protocol: string;
  keyExchange?: string;
  keyExchangeGroup?: string;
  cipher: string;
  mac?: string;
  certificateId: number;
  subjectName: string;
  sanList: string[];
  issuer: string;
  validFrom: number;
  validTo: number;
  signedCertificateTimestampList: unknown[];
  certificateTransparencyCompliance?: string;
  serverSignatureAlgorithm?: number;
  encryptedClientHello?: boolean;
}

export interface CdpNetworkInitiator {
  type: string;
  stack?: CdpStackTrace;
  url?: string;
  lineNumber?: number;
  columnNumber?: number;
  requestId?: string;
}

export interface CdpNetworkRequestWillBeSentEvent {
  requestId: string;
  loaderId: string;
  documentURL: string;
  request: CdpNetworkRequest;
  timestamp: number;
  wallTime: number;
  initiator: CdpNetworkInitiator;
  redirectHasExtraInfo?: boolean;
  redirectResponse?: CdpNetworkResponse;
  type?: string;
  frameId?: string;
  hasUserGesture?: boolean;
}

export interface CdpNetworkResponseReceivedEvent {
  requestId: string;
  loaderId: string;
  timestamp: number;
  type: string;
  response: CdpNetworkResponse;
  hasExtraInfo: boolean;
  frameId?: string;
}

export interface CdpNetworkLoadingFinishedEvent {
  requestId: string;
  timestamp: number;
  encodedDataLength: number;
  shouldReportCorbBlocking?: boolean;
}

export interface CdpNetworkLoadingFailedEvent {
  requestId: string;
  timestamp: number;
  type: string;
  errorText: string;
  canceled?: boolean;
  blockedReason?: string;
  corsErrorStatus?: Record<string, unknown>;
}

export interface CdpNetworkRequestWillBeSentExtraInfoEvent {
  requestId: string;
  associatedCookies: unknown[];
  headers: CdpNetworkHeaders;
  connectTiming: { requestTime: number };
  clientSecurityState?: Record<string, unknown>;
  siteHasCookieInOtherPartition?: boolean;
}

export interface CdpNetworkResponseReceivedExtraInfoEvent {
  requestId: string;
  blockedCookies: unknown[];
  headers: CdpNetworkHeaders;
  resourceIPAddressSpace?: string;
  statusCode: number;
  headersText?: string;
  cookiePartitionKey?: Record<string, unknown>;
  cookiePartitionKeyOpaque?: boolean;
}

export interface CdpCssComputedStyleProperty {
  name: string;
  value: string;
}

export interface CdpCssGetComputedStyleForNodeResult {
  computedStyle: CdpCssComputedStyleProperty[];
}

export interface CdpCssGetMatchedStylesForNodeResult {
  inlineStyle?: CdpCssStyle;
  attributesStyle?: CdpCssStyle;
  matchedCSSRules?: unknown[];
  pseudoElements?: unknown[];
  inherited?: unknown[];
  cssKeyframesRules?: unknown[];
  cssPositionTryRules?: unknown[];
  activePositionTryRule?: unknown;
  cssPropertyRules?: unknown[];
  cssPropertyRegistrations?: unknown[];
  cssAtRules?: unknown[];
  parentLayoutNodeId?: number;
}

export interface CdpCssStyle {
  styleSheetId?: string;
  cssProperties: CdpCssProperty[];
  shorthandEntries: Array<{ name: string; value: string }>;
  cssText?: string;
  range?: CdpSourceRange;
}

export interface CdpCssProperty {
  name: string;
  value: string;
  important?: boolean;
  implicit?: boolean;
  text?: string;
  parsedOk?: boolean;
  disabled?: boolean;
  range?: CdpSourceRange;
}

export interface CdpSourceRange {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

export interface CdpDomSnapshotNode {
  parentIndex?: number;
  nodeType: number;
  nodeName: string;
  nodeValue: string;
  backendNodeId: number;
  attributes?: number[];
  textValue?: string;
  inputValue?: string;
  inputChecked?: boolean;
  optionSelected?: boolean;
  contentDocumentIndex?: number;
  pseudoType?: string;
  shadowRootType?: CdpDomShadowRootType;
  isClickable?: boolean;
  currentSourceURL?: string;
  originURL?: string;
}

export interface CdpDomSnapshotDocumentSnapshot {
  documentURL: string;
  title: string;
  baseURL: string;
  contentLanguage: string;
  encodingName: string;
  publicId: string;
  systemId: string;
  frameId: string;
  nodes: {
    parentIndex?: number[];
    nodeType: number[];
    nodeName: number[];
    nodeValue: number[];
    backendNodeId: number[];
    attributes?: number[];
    textValue?: number[];
    inputValue?: number[];
    inputChecked?: number[];
    optionSelected?: number[];
    contentDocumentIndex?: number[];
    pseudoType?: number[];
    shadowRootType?: number[];
    isClickable?: number[];
    currentSourceURL?: number[];
    originURL?: number[];
  };
  layout: {
    nodeIndex: number[];
    bounds: number[];
    text?: number[];
    styles?: number[];
  };
}

export interface CdpDomSnapshotCaptureSnapshotResult {
  documents: CdpDomSnapshotDocumentSnapshot[];
  strings: string[];
}

export interface CdpInputDispatchMouseEventParams {
  type: 'mousePressed' | 'mouseReleased' | 'mouseMoved' | 'mouseWheel';
  x: number;
  y: number;
  modifiers?: number;
  timestamp?: number;
  button?: 'none' | 'left' | 'middle' | 'right' | 'back' | 'forward';
  buttons?: number;
  clickCount?: number;
  force?: number;
  tangentialPressure?: number;
  tiltX?: number;
  tiltY?: number;
  twist?: number;
  deltaX?: number;
  deltaY?: number;
  pointerType?: string;
}

export interface CdpInputDispatchKeyEventParams {
  type: 'keyDown' | 'keyUp' | 'rawKeyDown' | 'char';
  modifiers?: number;
  timestamp?: number;
  text?: string;
  unmodifiedText?: string;
  keyIdentifier?: string;
  code?: string;
  key?: string;
  windowsVirtualKeyCode?: number;
  nativeVirtualKeyCode?: number;
  autoRepeat?: boolean;
  isKeypad?: boolean;
  isSystemKey?: boolean;
  location?: number;
  commands?: string[];
}
