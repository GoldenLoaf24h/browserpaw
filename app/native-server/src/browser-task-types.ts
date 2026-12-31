import type { CallToolResult, TaskDomainPolicy, TaskExecutionGuard } from 'chrome-mcp-shared';
import type { DownloadObservation } from 'chrome-mcp-shared';

export type BrowserCall = (
  name: string,
  args: Record<string, unknown>,
  sessionId?: string,
  signal?: AbortSignal,
  taskExecutionGuard?: TaskExecutionGuard,
  taskAgentManaged?: boolean,
) => Promise<CallToolResult>;

export type TaskStatus = 'active' | 'finished' | 'cancelled';
export type PageOwnership = 'owned' | 'borrowed' | 'user';
export type PageState = 'active' | 'handedOff' | 'closed';

export interface BrowserTaskViewport {
  status: 'native' | 'limited';
  width: number;
  height: number;
  dpr?: number;
  reason?: string;
}

export interface BrowserTaskPageRecovery {
  status: 'cleanupPending';
  reason: string;
  failedAt: number;
}

export interface BrowserTaskPageCompensation {
  status: 'closed' | 'retained';
  tabId: number;
  documentId: string;
  browserInstanceId: string;
  ledgerPersisted: boolean;
  error?: string;
}

export interface BrowserTaskPendingCreation {
  tabId?: number;
  unknownId?: string;
  windowId?: number;
  requestedUrl: string;
  createdAt: number;
  reason: string;
  receipt?: unknown;
  retained?: boolean;
}

export interface EvalNavigationAdoption {
  tabId: number;
  previousDocumentId: string;
  documentId: string;
  origin: string;
  adoptedAt: number;
}

export interface TaskPage {
  tabId: number;
  incognito?: boolean;
  windowId?: number;
  openerTabId?: number;
  url: string;
  documentId: string;
  browserInstanceId: string;
  pendingDocumentId?: string;
  pendingUrl?: string;
  navigationPending?: boolean;
  lastEvalNavigationAdoption?: EvalNavigationAdoption;
  viewport?: BrowserTaskViewport;
  recovery?: BrowserTaskPageRecovery;
  ownership: PageOwnership;
  state: PageState;
  openedAt: number;
  lastVerifiedAt: number;
}

export interface BrowserTask {
  id: string;
  profileScope?: string;
  ownerSessionId?: string;
  workflowId?: string;
  workflowRunId?: string;
  workflowStepId?: string;
  name: string;
  goal?: string;
  browser?: string;
  browserInstanceId?: string;
  status: TaskStatus;
  maxPages: number;
  policy?: TaskDomainPolicy;
  currentTabId?: number;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
  cancelledAt?: number;
  pages: TaskPage[];
  pendingCreations: BrowserTaskPendingCreation[];
  downloads?: Array<DownloadObservation & { browserInstanceId: string }>;
  recipeRecording?: { steps: RecipeRecordingStep[]; warnings?: RecipeRecordingWarning[] };
  timeline?: TaskActionEvent[];
}

export type TaskActionOutcome = 'ok' | 'failed' | 'blocked' | 'unknown' | 'cancelled';

export interface TaskActionEvent {
  requestId: string;
  action: string;
  tool?: string;
  startedAt: number;
  endedAt: number;
  durationMs: number;
  tabId?: number;
  frameId?: number;
  outcome: TaskActionOutcome;
  code?: string;
  targetSummary?: string;
  stages?: Array<{ stage: string; ms?: number }>;
  error?: string;
  resultPath?: string;
}

export interface TaskTelemetrySummary {
  actionCount: number;
  failedCount: number;
  unknownCount: number;
  totalActionMs: number;
  slowestAction?: { requestId: string; action: string; durationMs: number };
}

export const MAX_TASK_TIMELINE_EVENTS = 100;

type LegacyRecipeRecordingStep = 'open' | 'nav' | 'observe' | 'text' | 'find' | 'screenshot';

export const MAX_RECORDED_RECIPE_STEPS = 100;

export type RecipeRecordingStep =
  | LegacyRecipeRecordingStep
  | { argv: string[]; inputs: Array<{ name: string; allowEmpty?: boolean }> };

export interface RecipeRecordingWarning {
  command: string;
  code: 'unstable_locator' | 'unsupported_step' | 'recording_limit' | 'recording_write_failed';
}

export interface TaskLedger {
  version: 1;
  tasks: Record<string, BrowserTask>;
}

export interface TaskLedgerLoad {
  ledger: TaskLedger;
  changed: boolean;
}

export interface BrowserTabSnapshot {
  tabId: number;
  incognito?: boolean;
  windowId?: number;
  openerTabId?: number;
  url: string;
  status?: string;
  pendingUrl?: string | null;
  documentId?: string;
  navigationError?: boolean;
  browserInstanceId: string;
  isAgentManaged?: boolean;
  downloads: DownloadObservation[];
}

export interface BrowserInventory {
  browserInstanceId: string;
  sourceDownloads: boolean;
  exactTaskNavigation: boolean;
  taskDomainPolicy?: boolean;
  tabs: BrowserTabSnapshot[];
}

export interface BrowserTaskPageInventory {
  tabId: number;
  openerTabId?: number;
  ownership: PageOwnership;
  state: PageState;
  url: string;
  documentId: string;
  browserInstanceId: string;
  pendingDocumentId?: string;
  pendingUrl?: string;
  navigationPending?: boolean;
  lastEvalNavigationAdoption?: EvalNavigationAdoption;
  viewport?: BrowserTaskViewport;
  recovery?: BrowserTaskPageRecovery;
  exists?: boolean;
  identityVerified?: boolean;
}

export interface BrowserTaskInventory {
  id: string;
  name: string;
  goal?: string;
  browser?: string;
  browserInstanceId?: string;
  status: TaskStatus;
  maxPages: number;
  policy?: TaskDomainPolicy;
  currentTabId?: number;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
  cancelledAt?: number;
  pages: BrowserTaskPageInventory[];
  pendingCreations: BrowserTaskPendingCreation[];
  downloads: Array<DownloadObservation & { browserInstanceId: string }>;
  timeline: TaskActionEvent[];
  telemetrySummary: TaskTelemetrySummary;
  ageMs: number;
  stale?: boolean;
  staleReason?: string;
}

export interface BrowserTaskSummary {
  id: string;
  name: string;
  goal?: string;
  status: TaskStatus;
  currentTabId?: number;
  createdAt: number;
  updatedAt: number;
  finishedAt?: number;
  cancelledAt?: number;
  pageCount: number;
  downloadCount: number;
  pendingCreationCount?: number;
  ageMs: number;
  stale?: boolean;
  staleReason?: string;
}

export interface TaskPruneResult {
  dryRun: boolean;
  olderThanHours: number;
  onlineBrowserInstanceId?: string;
  removedTasks: Array<{
    id: string;
    name: string;
    status: TaskStatus;
    ageMs: number;
    reason: string;
  }>;
  cancelledTasks: Array<{
    id: string;
    name: string;
    ageMs: number;
    reason: string;
  }>;
  removedPendingCreations: Array<{
    taskId: string;
    count: number;
    oldestAgeMs: number;
  }>;
}

export interface BrowserTaskResult {
  ok: boolean;
  action: string;
  tabId?: number;
  windowId?: number;
  url?: string;
  message?: string;
  error?: string;
  task?: BrowserTaskInventory;
  tasks?: BrowserTaskSummary[];
  dispatched?: boolean;
  completedActions?: number;
  created?: BrowserTaskPageInventory;
  compensation?: BrowserTaskPageCompensation;
  pendingCreation?: BrowserTaskPendingCreation;
  ledgerPersisted?: boolean;
  budgetExceeded?: BrowserTaskBudgetDiagnostic;
  status?: string;
  code?: string;
  outcome?: string;
  retry?: boolean;
  receipt?: unknown;
  content?: CallToolResult['content'];
  warning?: string;
  handedOverUnknown?: BrowserTaskPendingCreation[];
  navigationPending?: boolean;
  committed?: boolean;
  observation?:
    | { status: 'observed'; tabId: number; documentId: string; data: Record<string, unknown> }
    | { status: 'unavailable'; tabId?: number; error: string };
  staleCount?: number;
  staleActiveCount?: number;
  pruneHint?: string;
  prune?: TaskPruneResult;
}

export interface BrowserTaskBudgetDiagnostic {
  exceeded: true;
  budget: number;
  pageCount: number;
  pages: BrowserTaskPageInventory[];
}

export interface BrowserTaskManagerOptions {
  call: BrowserCall;
  getProfileScope?: () => string | undefined;
  storageDir?: string;
  reserveTab?: (tabId: number) => boolean;
}
