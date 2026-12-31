import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import {
  GATEWAY_PERMISSION_SCOPES,
  type CrossSiteWorkflowView,
  type GatewayPermissionScope,
  type WorkflowCheckpoint,
  type WorkflowEvidenceItem,
  type WorkflowInputSpec,
  type WorkflowStepExecutionState,
  type WorkflowStepReceipt,
  type WorkflowStepStatus,
  type WorkflowStepView,
} from 'chrome-mcp-shared';
import { atomicWrite, ensureDirectory, MAX_JSON_FILE_BYTES, readJson } from './cli-files';
import { emitOverviewInvalidation } from './overview-events';
import {
  computeCollectedEvidence,
  consolidateHandoffGroups,
  deriveWorkflowStatus,
  mapExecutionStateToStatus,
  reconcileWorkflowDependencies,
  resolveStepExecutionState,
  validateWorkflowDag,
} from './workflow-engine';

export {
  computeCollectedEvidence,
  consolidateHandoffGroups,
  deriveWorkflowStatus,
  validateWorkflowDag,
} from './workflow-engine';

export interface WorkflowExecutionLink {
  workflowId: string;
  workflowRunId?: string;
  workflowStepId?: string;
}

export const workflowExecutionContext = new AsyncLocalStorage<WorkflowExecutionLink>();

const WORKFLOWS_VERSION = 2 as const;
const MAX_WORKFLOWS = 100;
const MAX_STEPS_PER_WORKFLOW = 30;
const MAX_CHECKPOINTS_PER_WORKFLOW = 120;
const MAX_EVIDENCE_PER_STEP = 100;
const FORBIDDEN_IDS = new Set(['__proto__', 'constructor', 'prototype']);
const VALID_SCOPES = new Set<GatewayPermissionScope>(GATEWAY_PERMISSION_SCOPES);
const VALID_WORKFLOW_STATUSES = new Set<CrossSiteWorkflowView['status']>([
  'needs_handoff',
  'blocked',
  'running',
  'completed',
  'idle',
]);
const VALID_STEP_STATUSES = new Set<WorkflowStepStatus>([
  'pending',
  'running',
  'completed',
  'blocked',
  'skipped',
  'failed',
]);
const VALID_EXECUTION_STATES = new Set<WorkflowStepExecutionState>([
  'pending',
  'running',
  'waiting_user',
  'blocked_by_dependency',
  'needs_agent_judgment',
  'verified',
  'failed',
  'cancelled',
  'unknown_outcome',
]);
const VALID_INPUT_TYPES = new Set<WorkflowInputSpec['type']>([
  'string',
  'number',
  'integer',
  'boolean',
  'url',
]);
const VALID_ORIGINS = new Set<CrossSiteWorkflowView['origin']>([
  'agent_learned',
  'custom',
  'official',
]);

const activeWorkflowRuns = new Map<string, { runId: string; controller: AbortController }>();
const exclusiveLocks = new Map<string, Promise<void>>();

export { selectHeroWorkflow } from 'chrome-mcp-shared';

interface WorkflowStoreDocument {
  version: 1 | typeof WORKFLOWS_VERSION;
  pinnedWorkflowId: string | null;
  workflows: CrossSiteWorkflowView[];
}

export interface WorkflowListState {
  workflows: CrossSiteWorkflowView[];
  pinnedWorkflowId: string | null;
  needsHandoffCount: number;
}

export type StepExecutionOutcome =
  | {
      outcome: 'verified';
      itemCount?: number;
      evidenceItems?: WorkflowEvidenceItem[];
      resultFingerprint?: string;
      summary?: string;
      postConditionVerified?: boolean;
    }
  | {
      outcome: 'waiting_user' | 'needs_agent_judgment' | 'unknown_outcome' | 'failed' | 'cancelled';
      reason: string;
      errorCode?: string;
      handoffRequired?: boolean;
    };

export interface WorkflowExecutionOptions {
  concurrency?: number;
  signal?: AbortSignal;
  stepExecutor: (
    step: WorkflowStepView,
    workflow: CrossSiteWorkflowView,
    signal: AbortSignal,
  ) => Promise<StepExecutionOutcome>;
  verifyHandoff?: (
    step: WorkflowStepView,
    workflow: CrossSiteWorkflowView,
  ) => Promise<{ verified: boolean; reason?: string; accountFingerprint?: string }>;
  verifyPostCondition?: (
    step: WorkflowStepView,
    workflow: CrossSiteWorkflowView,
  ) => Promise<{
    status: 'verified' | 'not_done' | 'unknown';
    itemCount?: number;
    evidenceItems?: WorkflowEvidenceItem[];
    resultFingerprint?: string;
    reason?: string;
  }>;
  checkPermission?: (
    step: WorkflowStepView,
    workflow: CrossSiteWorkflowView,
  ) => Promise<{ allowed: boolean; reason?: string }>;
  checkPlugin?: (
    step: WorkflowStepView,
    workflow: CrossSiteWorkflowView,
  ) => Promise<{ enabled: boolean; version?: string; reason?: string }>;
  getAccountFingerprint?: (
    step: WorkflowStepView,
    workflow: CrossSiteWorkflowView,
  ) => Promise<string | undefined>;
  isStepOutputValid?: (step: WorkflowStepView, workflow: CrossSiteWorkflowView) => Promise<boolean>;
}

export interface WorkflowExecutionResult extends WorkflowListState {
  workflow: CrossSiteWorkflowView;
  executedSteps: string[];
  skippedVerifiedSteps: string[];
  duplicateLocked?: boolean;
}

export function workflowsFilePath(homeDir: string): string {
  return path.join(homeDir, 'workflows.json');
}

function runLockKey(homeDir: string, id: string): string {
  return `${path.resolve(homeDir)}::${id}`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function safeId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 120 || FORBIDDEN_IDS.has(trimmed)) return null;
  if (!/^[a-z0-9][a-z0-9._:-]*$/i.test(trimmed)) return null;
  return trimmed;
}

function cleanText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLength) : undefined;
}

function normalizeIso(value: unknown, fallback: string): string {
  if (typeof value === 'string' && Number.isFinite(Date.parse(value))) return value;
  return fallback;
}

function normalizeScopes(raw: unknown): GatewayPermissionScope[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const picked = new Set<GatewayPermissionScope>();
  for (const item of raw) {
    if (typeof item === 'string' && VALID_SCOPES.has(item as GatewayPermissionScope)) {
      picked.add(item as GatewayPermissionScope);
    }
  }
  return picked.size ? GATEWAY_PERMISSION_SCOPES.filter((scope) => picked.has(scope)) : undefined;
}

function normalizeEvidenceItems(raw: unknown): WorkflowEvidenceItem[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items: WorkflowEvidenceItem[] = [];
  for (const entry of raw.slice(0, MAX_EVIDENCE_PER_STEP)) {
    if (!isPlainRecord(entry)) continue;
    const id = cleanText(entry.id, 160);
    if (!id) continue;
    const url = cleanText(entry.url, 512);
    const safeUrl = url && /^https?:\/\//i.test(url) ? url : undefined;
    items.push({
      id,
      ...(safeUrl ? { url: safeUrl } : {}),
      ...(cleanText(entry.title, 200) ? { title: cleanText(entry.title, 200) } : {}),
      ...(cleanText(entry.source, 80) ? { source: cleanText(entry.source, 80) } : {}),
      ...(typeof entry.capturedAt === 'string' && Number.isFinite(Date.parse(entry.capturedAt))
        ? { capturedAt: entry.capturedAt }
        : {}),
    });
  }
  return items.length ? items : undefined;
}

function normalizeReceipt(raw: unknown): WorkflowStepReceipt | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const receiptId = safeId(raw.receiptId);
  const runId = safeId(raw.runId);
  const stepId = safeId(raw.stepId);
  if (!receiptId || !runId || !stepId) return undefined;
  const allowedOutcomes = new Set<WorkflowStepReceipt['outcome']>([
    'running',
    'verified',
    'failed',
    'cancelled',
    'waiting_user',
    'unknown_outcome',
  ]);
  const outcome =
    typeof raw.outcome === 'string' &&
    allowedOutcomes.has(raw.outcome as WorkflowStepReceipt['outcome'])
      ? (raw.outcome as WorkflowStepReceipt['outcome'])
      : 'unknown_outcome';
  return {
    receiptId,
    runId,
    stepId,
    attempt:
      typeof raw.attempt === 'number' && Number.isInteger(raw.attempt) && raw.attempt >= 1
        ? raw.attempt
        : 1,
    startedAt: normalizeIso(raw.startedAt, new Date().toISOString()),
    ...(typeof raw.finishedAt === 'string' && Number.isFinite(Date.parse(raw.finishedAt))
      ? { finishedAt: raw.finishedAt }
      : {}),
    outcome,
    postConditionVerified: raw.postConditionVerified === true,
    ...(cleanText(raw.resultFingerprint, 128)
      ? { resultFingerprint: cleanText(raw.resultFingerprint, 128) }
      : {}),
    ...(typeof raw.itemCount === 'number' && Number.isFinite(raw.itemCount) && raw.itemCount >= 0
      ? { itemCount: Math.floor(raw.itemCount) }
      : {}),
    ...(cleanText(raw.errorCode, 80) ? { errorCode: cleanText(raw.errorCode, 80) } : {}),
    ...(cleanText(raw.message, 240) ? { message: cleanText(raw.message, 240) } : {}),
  };
}

function normalizeInputs(raw: unknown): Record<string, WorkflowInputSpec> | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const out: Record<string, WorkflowInputSpec> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!/^[a-z0-9_.-]{1,64}$/i.test(key) || FORBIDDEN_IDS.has(key) || !isPlainRecord(value))
      continue;
    if (
      typeof value.type !== 'string' ||
      !VALID_INPUT_TYPES.has(value.type as WorkflowInputSpec['type'])
    )
      continue;
    out[key] = {
      type: value.type as WorkflowInputSpec['type'],
      ...(typeof value.required === 'boolean' ? { required: value.required } : {}),
      ...(cleanText(value.description, 200)
        ? { description: cleanText(value.description, 200) }
        : {}),
      ...(typeof value.defaultValue === 'string' ||
      typeof value.defaultValue === 'number' ||
      typeof value.defaultValue === 'boolean'
        ? { defaultValue: value.defaultValue }
        : {}),
    };
  }
  return Object.keys(out).length ? out : undefined;
}

function normalizeInputValues(raw: unknown): Record<string, string | number | boolean> | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!/^[a-z0-9_.-]{1,64}$/i.test(key) || FORBIDDEN_IDS.has(key)) continue;
    if (
      typeof value === 'string' ||
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value))
    ) {
      out[key] = value;
    }
  }
  return Object.keys(out).length ? out : undefined;
}

function normalizeCheckpoints(raw: unknown): WorkflowCheckpoint[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: WorkflowCheckpoint[] = [];
  for (const entry of raw.slice(-MAX_CHECKPOINTS_PER_WORKFLOW)) {
    if (!isPlainRecord(entry)) continue;
    const checkpointId = safeId(entry.checkpointId);
    const runId = safeId(entry.runId);
    const stepId = safeId(entry.stepId);
    if (!checkpointId || !runId || !stepId) continue;
    if (
      typeof entry.state !== 'string' ||
      !VALID_EXECUTION_STATES.has(entry.state as WorkflowStepExecutionState)
    ) {
      continue;
    }
    out.push({
      checkpointId,
      runId,
      stepId,
      state: entry.state as WorkflowStepExecutionState,
      at: normalizeIso(entry.at, new Date().toISOString()),
      ...(safeId(entry.receiptId) ? { receiptId: safeId(entry.receiptId)! } : {}),
    });
  }
  return out.length ? out : undefined;
}

function normalizeStep(raw: unknown, nowIso: string): WorkflowStepView | null {
  if (!isPlainRecord(raw)) return null;
  const id = safeId(raw.id);
  const label = cleanText(raw.label, 80);
  if (!id || !label) return null;
  const executionState =
    typeof raw.executionState === 'string' &&
    VALID_EXECUTION_STATES.has(raw.executionState as WorkflowStepExecutionState)
      ? (raw.executionState as WorkflowStepExecutionState)
      : undefined;
  const status =
    typeof raw.status === 'string' && VALID_STEP_STATUSES.has(raw.status as WorkflowStepStatus)
      ? (raw.status as WorkflowStepStatus)
      : executionState
        ? mapExecutionStateToStatus(executionState)
        : 'pending';
  const dependsOn = Array.isArray(raw.dependsOn)
    ? raw.dependsOn.map((dep) => safeId(dep)).filter((dep): dep is string => Boolean(dep))
    : undefined;
  const requiredScopes = normalizeScopes(raw.requiredScopes);
  const evidenceItems = normalizeEvidenceItems(raw.evidenceItems);
  const receipt = normalizeReceipt(raw.receipt);
  const step: WorkflowStepView = {
    id,
    label,
    status,
    ...(executionState ? { executionState } : {}),
    ...(cleanText(raw.site, 120) ? { site: cleanText(raw.site, 120) } : {}),
    ...(safeId(raw.pluginId) ? { pluginId: safeId(raw.pluginId)! } : {}),
    ...(raw.kind === 'skill' || raw.kind === 'recipe' ? { kind: raw.kind } : {}),
    ...(cleanText(raw.pluginVersion, 40)
      ? { pluginVersion: cleanText(raw.pluginVersion, 40) }
      : {}),
    ...(typeof raw.tabId === 'number' && Number.isInteger(raw.tabId) && raw.tabId >= 0
      ? { tabId: raw.tabId }
      : {}),
    ...(cleanText(raw.exclusiveKey, 80) ? { exclusiveKey: cleanText(raw.exclusiveKey, 80) } : {}),
    ...(dependsOn && dependsOn.length ? { dependsOn } : {}),
    ...(cleanText(raw.blockedReason, 240)
      ? { blockedReason: cleanText(raw.blockedReason, 240) }
      : {}),
    ...(cleanText(raw.errorCode, 80) ? { errorCode: cleanText(raw.errorCode, 80) } : {}),
    ...(typeof raw.handoffRequired === 'boolean' ? { handoffRequired: raw.handoffRequired } : {}),
    ...(typeof raw.retryable === 'boolean' ? { retryable: raw.retryable } : {}),
    ...(requiredScopes ? { requiredScopes } : {}),
    ...(typeof raw.billingRequired === 'boolean' ? { billingRequired: raw.billingRequired } : {}),
    ...(cleanText(raw.verifyCondition, 200)
      ? { verifyCondition: cleanText(raw.verifyCondition, 200) }
      : {}),
    ...(cleanText(raw.outputKey, 80) ? { outputKey: cleanText(raw.outputKey, 80) } : {}),
    ...(typeof raw.itemCount === 'number' && Number.isFinite(raw.itemCount) && raw.itemCount >= 0
      ? { itemCount: Math.floor(raw.itemCount) }
      : {}),
    ...(typeof raw.attempts === 'number' && Number.isInteger(raw.attempts) && raw.attempts >= 0
      ? { attempts: raw.attempts }
      : {}),
    ...(receipt ? { receipt } : {}),
    ...(evidenceItems ? { evidenceItems } : {}),
    ...(cleanText(raw.accountFingerprint, 80)
      ? { accountFingerprint: cleanText(raw.accountFingerprint, 80) }
      : {}),
    ...(cleanText(raw.summary, 280) ? { summary: cleanText(raw.summary, 280) } : {}),
    updatedAt: normalizeIso(raw.updatedAt, nowIso),
  };
  return step;
}

function enrichDerivedFields(workflow: CrossSiteWorkflowView): CrossSiteWorkflowView {
  const handoffGroups = consolidateHandoffGroups(workflow.steps);
  const evidence = computeCollectedEvidence(workflow.steps, { cancelledAt: workflow.cancelledAt });
  const derivedStatus = deriveWorkflowStatus(workflow.steps, { cancelledAt: workflow.cancelledAt });
  return {
    ...workflow,
    status: workflow.steps.length ? derivedStatus : workflow.status,
    ...(evidence.collectedCount > 0 ||
    workflow.steps.some((s) => s.evidenceItems?.length || s.itemCount !== undefined)
      ? { collectedCount: evidence.collectedCount }
      : {}),
    ...(handoffGroups.length ? { handoffGroups } : { handoffGroups: undefined }),
    ...(evidence.summary && !workflow.lastSummary
      ? { lastSummary: evidence.summary.slice(0, 320) }
      : {}),
  };
}

function normalizeWorkflow(raw: unknown, nowIso: string): CrossSiteWorkflowView | null {
  if (!isPlainRecord(raw)) return null;
  const id = safeId(raw.id);
  const name = cleanText(raw.name, 120);
  if (!id || !name) return null;
  const steps = Array.isArray(raw.steps)
    ? raw.steps
        .slice(0, MAX_STEPS_PER_WORKFLOW)
        .map((step) => normalizeStep(step, nowIso))
        .filter((step): step is WorkflowStepView => Boolean(step))
    : [];
  const origin =
    typeof raw.origin === 'string' &&
    VALID_ORIGINS.has(raw.origin as CrossSiteWorkflowView['origin'])
      ? (raw.origin as CrossSiteWorkflowView['origin'])
      : 'custom';
  const status =
    typeof raw.status === 'string' &&
    VALID_WORKFLOW_STATUSES.has(raw.status as CrossSiteWorkflowView['status'])
      ? (raw.status as CrossSiteWorkflowView['status'])
      : deriveWorkflowStatus(steps);
  const actorIds = Array.isArray(raw.actorIds)
    ? raw.actorIds
        .map((actor) => cleanText(actor, 80))
        .filter((actor): actor is string => Boolean(actor))
        .slice(0, 12)
    : [];
  const createdAt = normalizeIso(raw.createdAt, nowIso);
  const updatedAt = normalizeIso(raw.updatedAt, createdAt);
  const inputs = normalizeInputs(raw.inputs);
  const inputValues = normalizeInputValues(raw.inputValues);
  const outputs = Array.isArray(raw.outputs)
    ? raw.outputs
        .map((item) => cleanText(item, 80))
        .filter((item): item is string => Boolean(item))
        .slice(0, 24)
    : undefined;
  const grantedScopes = normalizeScopes(raw.grantedScopes);
  const pluginVersions = isPlainRecord(raw.pluginVersions)
    ? Object.fromEntries(
        Object.entries(raw.pluginVersions)
          .filter(([key, val]) => Boolean(safeId(key)) && typeof val === 'string' && val.trim())
          .map(([key, val]) => [key, (val as string).trim().slice(0, 40)]),
      )
    : undefined;
  const checkpoints = normalizeCheckpoints(raw.checkpoints);
  const cancelledAt =
    typeof raw.cancelledAt === 'string' && Number.isFinite(Date.parse(raw.cancelledAt))
      ? raw.cancelledAt
      : undefined;
  return {
    id,
    name,
    ...(cleanText(raw.description, 320) ? { description: cleanText(raw.description, 320) } : {}),
    ...(typeof raw.definitionVersion === 'number' &&
    Number.isInteger(raw.definitionVersion) &&
    raw.definitionVersion >= 1
      ? { definitionVersion: raw.definitionVersion }
      : {}),
    ...(safeId(raw.runId) ? { runId: safeId(raw.runId)! } : {}),
    ...(raw.executionPolicy === 'continue_independent_auto_resume'
      ? { executionPolicy: raw.executionPolicy }
      : {}),
    ...(inputs ? { inputs } : {}),
    ...(inputValues ? { inputValues } : {}),
    ...(outputs && outputs.length ? { outputs } : {}),
    ...(grantedScopes ? { grantedScopes } : {}),
    ...(typeof raw.billingApproved === 'boolean' ? { billingApproved: raw.billingApproved } : {}),
    ...(cleanText(raw.accountFingerprint, 80)
      ? { accountFingerprint: cleanText(raw.accountFingerprint, 80) }
      : {}),
    ...(pluginVersions && Object.keys(pluginVersions).length ? { pluginVersions } : {}),
    status,
    actorIds,
    steps,
    ...(typeof raw.collectedCount === 'number' &&
    Number.isFinite(raw.collectedCount) &&
    raw.collectedCount >= 0
      ? { collectedCount: Math.floor(raw.collectedCount) }
      : {}),
    ...(checkpoints ? { checkpoints } : {}),
    ...(cleanText(raw.stopReason, 240) ? { stopReason: cleanText(raw.stopReason, 240) } : {}),
    ...(cancelledAt ? { cancelledAt } : {}),
    origin,
    ...(raw.pinned === true ? { pinned: true } : {}),
    ...(cleanText(raw.lastSummary, 320) ? { lastSummary: cleanText(raw.lastSummary, 320) } : {}),
    createdAt,
    updatedAt,
  };
}

function readStore(homeDir: string): WorkflowStoreDocument {
  const target = workflowsFilePath(homeDir);
  const raw = readJson<unknown>(target);
  if (raw === undefined)
    return { version: WORKFLOWS_VERSION, pinnedWorkflowId: null, workflows: [] };
  if (!isPlainRecord(raw) || !Array.isArray(raw.workflows))
    throw new Error('Invalid workflow storage. Restore the workflow backup before making changes.');
  const nowIso = new Date().toISOString();
  const workflows = Array.isArray(raw.workflows)
    ? raw.workflows
        .slice(0, MAX_WORKFLOWS)
        .map((item) => normalizeWorkflow(item, nowIso))
        .filter((item): item is CrossSiteWorkflowView => Boolean(item))
        .map((item) => enrichDerivedFields(item))
    : [];
  const pinnedRaw = safeId(raw.pinnedWorkflowId);
  const pinnedWorkflowId =
    pinnedRaw && workflows.some((item) => item.id === pinnedRaw) ? pinnedRaw : null;
  return { version: WORKFLOWS_VERSION, pinnedWorkflowId, workflows };
}

function writeStore(homeDir: string, doc: WorkflowStoreDocument): void {
  ensureDirectory(homeDir);
  const next: WorkflowStoreDocument = {
    version: WORKFLOWS_VERSION,
    pinnedWorkflowId:
      doc.pinnedWorkflowId && doc.workflows.some((item) => item.id === doc.pinnedWorkflowId)
        ? doc.pinnedWorkflowId
        : null,
    workflows: doc.workflows.slice(0, MAX_WORKFLOWS),
  };
  const data = JSON.stringify(next);
  if (Buffer.byteLength(data) > MAX_JSON_FILE_BYTES)
    throw new Error('Workflow storage is full. Remove a stopped workflow.');
  atomicWrite(workflowsFilePath(homeDir), data);
  emitOverviewInvalidation({ reason: 'workflow' });
}

function toListState(doc: WorkflowStoreDocument): WorkflowListState {
  const workflows = doc.workflows.map((item) => ({
    ...item,
    pinned: doc.pinnedWorkflowId === item.id,
  }));
  const needsHandoffCount = workflows.filter(
    (item) => item.status === 'needs_handoff' || item.status === 'blocked',
  ).length;
  return {
    workflows,
    pinnedWorkflowId: doc.pinnedWorkflowId,
    needsHandoffCount,
  };
}

export function listWorkflowState(homeDir: string): WorkflowListState {
  return toListState(readStore(homeDir));
}

export function visibleWorkflowState(
  homeDir: string,
  canShow: (url: string) => boolean,
): WorkflowListState {
  const doc = readStore(homeDir);
  const workflows = doc.workflows.map((raw) => {
    const directlyRestricted = new Set<string>();
    for (const step of raw.steps) {
      if (step.site && !canShow(`https://${step.site}`)) {
        directlyRestricted.add(step.id);
      }
    }
    const dependentRestricted = new Set<string>();
    if (directlyRestricted.size > 0) {
      const affected = new Set<string>(directlyRestricted);
      let changed = true;
      while (changed) {
        changed = false;
        for (const step of raw.steps) {
          if (affected.has(step.id)) continue;
          if (step.dependsOn?.some((depId) => affected.has(depId))) {
            affected.add(step.id);
            dependentRestricted.add(step.id);
            changed = true;
          }
        }
      }
    }

    let sanitizedAny = directlyRestricted.size > 0 || dependentRestricted.size > 0;
    const steps: WorkflowStepView[] = raw.steps.map((rawStep) => {
      const step: WorkflowStepView = { ...rawStep };
      delete step.accountFingerprint;
      if (directlyRestricted.has(step.id)) {
        step.siteRestricted = true;
        step.status = 'blocked';
        step.executionState = 'waiting_user';
        step.handoffRequired = true;
        step.errorCode = 'site_policy_restricted';
        step.blockedReason = 'Site access is restricted by site rules.';
        delete step.evidenceItems;
        delete step.itemCount;
        delete step.summary;
        delete step.receipt;
        return step;
      }
      if (dependentRestricted.has(step.id)) {
        step.siteRestricted = false;
        step.status = 'blocked';
        step.executionState = 'blocked_by_dependency';
        step.handoffRequired = false;
        step.errorCode = 'dependency_site_restricted';
        step.blockedReason = 'Waiting for restricted site step.';
        delete step.evidenceItems;
        delete step.itemCount;
        delete step.summary;
        delete step.receipt;
        return step;
      }
      if (Array.isArray(step.evidenceItems)) {
        const allowedItems = step.evidenceItems.filter((item) => !item.url || canShow(item.url));
        if (allowedItems.length !== step.evidenceItems.length) {
          sanitizedAny = true;
          step.evidenceItems = allowedItems;
          step.itemCount = allowedItems.length;
          delete step.summary;
        }
      }
      return step;
    });

    const workflow: CrossSiteWorkflowView = {
      ...raw,
      steps,
      pinned: doc.pinnedWorkflowId === raw.id,
    };
    delete workflow.inputValues;
    delete workflow.accountFingerprint;
    delete workflow.inputs;

    if (sanitizedAny) {
      const collected = computeCollectedEvidence(steps, { cancelledAt: workflow.cancelledAt });
      workflow.status = deriveWorkflowStatus(steps, { cancelledAt: workflow.cancelledAt });
      workflow.collectedCount = collected.collectedCount;
      workflow.handoffGroups = consolidateHandoffGroups(steps);
      workflow.lastSummary = collected.summary || undefined;
      if (directlyRestricted.size > 0) {
        workflow.restrictedStepCount = directlyRestricted.size;
      }
    }
    return workflow;
  });
  const needsHandoffCount = workflows.filter(
    (item) => item.status === 'needs_handoff' || item.status === 'blocked',
  ).length;
  return {
    workflows,
    pinnedWorkflowId: workflows.some((entry) => entry.id === doc.pinnedWorkflowId)
      ? doc.pinnedWorkflowId
      : null,
    needsHandoffCount,
  };
}

export function isWorkflowRunning(homeDir: string, id: string) {
  return activeWorkflowRuns.has(runLockKey(homeDir, id));
}

export function upsertWorkflow(
  homeDir: string,
  input: Partial<CrossSiteWorkflowView>,
): WorkflowListState {
  if (input.id && isWorkflowRunning(homeDir, input.id))
    throw new Error('Stop the active run before editing this workflow.');
  if (input.steps && input.steps.length > MAX_STEPS_PER_WORKFLOW)
    throw new Error('A workflow can contain up to 30 steps.');
  const nowIso = new Date().toISOString();
  const normalized = normalizeWorkflow(input, nowIso);
  if (!normalized) throw new Error('Workflow id and name are required.');
  if (input.steps && input.steps.length !== normalized.steps.length)
    throw new Error('Invalid workflow step.');
  const dag = validateWorkflowDag(normalized.steps, normalized.inputs, normalized.inputValues);
  if (!dag.ok) {
    const error = new Error(dag.message) as Error & { code?: string };
    error.code = dag.code;
    throw error;
  }
  const doc = readStore(homeDir);
  const index = doc.workflows.findIndex((item) => item.id === normalized.id);
  const previous = index >= 0 ? doc.workflows[index] : undefined;
  if (!previous && doc.workflows.length >= MAX_WORKFLOWS)
    throw new Error('Remove another workflow before adding one.');
  let steps = reconcileWorkflowDependencies(normalized.steps, nowIso);

  const effectiveGranted = normalized.grantedScopes ?? previous?.grantedScopes;
  const effectiveBilling = normalized.billingApproved ?? previous?.billingApproved ?? false;
  if (effectiveGranted || steps.some((step) => step.billingRequired)) {
    const grantedSet = new Set(effectiveGranted ?? []);
    steps = steps.map((step) => {
      const exec = resolveStepExecutionState(step);
      if (exec === 'verified' || exec === 'cancelled') return step;
      const missingScopes = (step.requiredScopes ?? []).filter(
        (scope) => effectiveGranted !== undefined && !grantedSet.has(scope),
      );
      if (missingScopes.length > 0) {
        return {
          ...step,
          status: 'blocked' as WorkflowStepStatus,
          executionState: 'waiting_user' as WorkflowStepExecutionState,
          handoffRequired: true,
          errorCode: 'authorization_required',
          blockedReason: `Authorization required for scopes: ${missingScopes.join(', ')}.`,
          updatedAt: nowIso,
        };
      }
      if (step.billingRequired && !effectiveBilling) {
        return {
          ...step,
          status: 'blocked' as WorkflowStepStatus,
          executionState: 'waiting_user' as WorkflowStepExecutionState,
          handoffRequired: true,
          errorCode: 'billing_authorization_required',
          blockedReason: 'Explicit billing authorization is required before running this step.',
          updatedAt: nowIso,
        };
      }
      return step;
    });
    steps = reconcileWorkflowDependencies(steps, nowIso);
  }

  const evidence = computeCollectedEvidence(steps, { cancelledAt: normalized.cancelledAt });
  const saved = enrichDerivedFields({
    ...normalized,
    executionPolicy: 'continue_independent_auto_resume',
    runId: normalized.runId ?? previous?.runId ?? `run-${randomUUID().slice(0, 8)}`,
    definitionVersion: normalized.definitionVersion ?? previous?.definitionVersion ?? 1,
    steps,
    ...(evidence.collectedCount > 0 ||
    steps.some((s) => s.evidenceItems?.length || s.itemCount !== undefined)
      ? { collectedCount: evidence.collectedCount }
      : {}),
    lastSummary:
      input.lastSummary && typeof input.lastSummary === 'string' && input.lastSummary.trim()
        ? input.lastSummary.trim().slice(0, 320)
        : evidence.summary || normalized.lastSummary,
    createdAt: previous?.createdAt ?? normalized.createdAt,
    updatedAt: normalized.updatedAt || nowIso,
  });
  if (index >= 0) {
    doc.workflows[index] = saved;
  } else {
    doc.workflows.unshift(saved);
  }
  writeStore(homeDir, doc);
  return toListState(doc);
}

export function pinWorkflowRecord(homeDir: string, id: string | null): WorkflowListState {
  const doc = readStore(homeDir);
  if (id === null) {
    doc.pinnedWorkflowId = null;
    writeStore(homeDir, doc);
    return toListState(doc);
  }
  const normalizedId = safeId(id);
  if (!normalizedId || !doc.workflows.some((item) => item.id === normalizedId)) {
    throw new Error('Workflow not found.');
  }
  doc.pinnedWorkflowId = normalizedId;
  writeStore(homeDir, doc);
  return toListState(doc);
}

function recordCheckpoint(
  workflow: CrossSiteWorkflowView,
  stepId: string,
  state: WorkflowStepExecutionState,
  at: string,
  receiptId?: string,
): WorkflowCheckpoint[] {
  const runId = workflow.runId ?? `run-${workflow.id}`;
  const list = [...(workflow.checkpoints ?? [])];
  list.push({
    checkpointId: `cp-${randomUUID().slice(0, 8)}`,
    runId,
    stepId,
    state,
    at,
    ...(receiptId ? { receiptId } : {}),
  });
  return list.slice(-MAX_CHECKPOINTS_PER_WORKFLOW);
}

function persistWorkflowUpdate(
  homeDir: string,
  id: string,
  updater: (current: CrossSiteWorkflowView, nowIso: string) => CrossSiteWorkflowView,
): { workflow: CrossSiteWorkflowView; state: WorkflowListState } {
  const doc = readStore(homeDir);
  const index = doc.workflows.findIndex((item) => item.id === id);
  if (index < 0) throw new Error('Workflow not found.');
  const nowIso = new Date().toISOString();
  const next = enrichDerivedFields(updater(doc.workflows[index], nowIso));
  doc.workflows[index] = next;
  writeStore(homeDir, doc);
  const state = toListState(doc);
  return {
    workflow: state.workflows.find((item) => item.id === id) ?? next,
    state,
  };
}

export function approveInstalledPlugins(
  homeDir: string,
  id: string,
  versions: Map<string, string>,
) {
  if (isWorkflowRunning(homeDir, id)) throw new Error('A workflow is already running.');
  return persistWorkflowUpdate(homeDir, id, (current, now) => {
    if (current.cancelledAt || current.status === 'completed') return current;
    return {
      ...current,
      updatedAt: now,
      steps: current.steps.map((step) => {
        const version = versions.get(step.id);
        if (
          !version ||
          !step.pluginId ||
          step.attempts ||
          !['pending', 'blocked_by_dependency', 'waiting_user'].includes(
            resolveStepExecutionState(step),
          )
        )
          return step;
        return { ...step, pluginVersion: version, updatedAt: now };
      }),
    };
  });
}

export function cancelWorkflowRun(
  homeDir: string,
  id: string,
  reason = 'Cancelled by user.',
): WorkflowExecutionResult {
  const normalizedId = safeId(id);
  if (!normalizedId) throw new Error('Valid workflow id is required.');
  const active = activeWorkflowRuns.get(runLockKey(homeDir, normalizedId));
  if (active) active.controller.abort();
  const { workflow, state } = persistWorkflowUpdate(homeDir, normalizedId, (current, nowIso) => {
    let checkpoints = current.checkpoints ?? [];
    const steps = current.steps.map((step) => {
      const exec = resolveStepExecutionState(step);
      if (exec === 'verified' || exec === 'cancelled') return step;
      const receipt: WorkflowStepReceipt = step.receipt
        ? { ...step.receipt, outcome: 'cancelled', finishedAt: nowIso, message: reason }
        : {
            receiptId: `rcpt-${randomUUID().slice(0, 8)}`,
            runId: current.runId ?? `run-${current.id}`,
            stepId: step.id,
            attempt: step.attempts ?? 1,
            startedAt: nowIso,
            finishedAt: nowIso,
            outcome: 'cancelled',
            postConditionVerified: false,
            message: reason,
          };
      checkpoints = recordCheckpoint(
        { ...current, checkpoints },
        step.id,
        'cancelled',
        nowIso,
        receipt.receiptId,
      );
      return {
        ...step,
        status: 'skipped' as WorkflowStepStatus,
        executionState: 'cancelled' as WorkflowStepExecutionState,
        handoffRequired: false,
        blockedReason: undefined,
        receipt,
        updatedAt: nowIso,
      };
    });
    const evidence = computeCollectedEvidence(steps, { cancelledAt: nowIso });
    return {
      ...current,
      steps,
      checkpoints,
      cancelledAt: nowIso,
      stopReason: reason.slice(0, 240),
      collectedCount: evidence.collectedCount,
      lastSummary: evidence.summary,
      updatedAt: nowIso,
    };
  });
  return { workflow, ...state, executedSteps: [], skippedVerifiedSteps: [] };
}

export function applyWorkflowHandoffCallback(
  homeDir: string,
  id: string,
  stepId: string,
  verification: { verified: boolean; runId?: string; reason?: string; accountFingerprint?: string },
): {
  applied: boolean;
  reason?: string;
  workflow: CrossSiteWorkflowView;
  state: WorkflowListState;
} {
  const normalizedId = safeId(id);
  const normalizedStepId = safeId(stepId);
  if (!normalizedId || !normalizedStepId) {
    throw new Error('Valid workflow id and step id are required.');
  }
  const doc = readStore(homeDir);
  const current = doc.workflows.find((item) => item.id === normalizedId);
  if (!current) throw new Error('Workflow not found.');
  if (verification.runId && current.runId !== verification.runId)
    return { applied: false, reason: 'stale_run', workflow: current, state: toListState(doc) };
  if (current.cancelledAt) {
    return {
      applied: false,
      reason: 'workflow_cancelled',
      workflow: current,
      state: toListState(doc),
    };
  }
  const targetStep = current.steps.find((item) => item.id === normalizedStepId);
  if (!targetStep) {
    return { applied: false, reason: 'step_not_found', workflow: current, state: toListState(doc) };
  }
  const exec = resolveStepExecutionState(targetStep);
  if (exec !== 'waiting_user' && !(targetStep.handoffRequired && targetStep.status === 'blocked')) {
    return {
      applied: false,
      reason: 'step_not_waiting_handoff',
      workflow: current,
      state: toListState(doc),
    };
  }
  if (!verification.verified) {
    return {
      applied: false,
      reason: verification.reason || 'handoff_unverified',
      workflow: current,
      state: toListState(doc),
    };
  }
  const expectedAccount = targetStep.accountFingerprint ?? current.accountFingerprint;
  if (expectedAccount && verification.accountFingerprint !== expectedAccount) {
    const { workflow, state } = persistWorkflowUpdate(homeDir, normalizedId, (wf, nowIso) => ({
      ...wf,
      steps: wf.steps.map((step) =>
        step.id === normalizedStepId
          ? {
              ...step,
              status: 'blocked' as WorkflowStepStatus,
              executionState: 'waiting_user' as WorkflowStepExecutionState,
              handoffRequired: true,
              errorCode: 'account_changed',
              blockedReason: 'Account changed; verify identity before resuming.',
              updatedAt: nowIso,
            }
          : step,
      ),
      updatedAt: nowIso,
    }));
    return { applied: false, reason: 'account_changed', workflow, state };
  }
  const { workflow, state } = persistWorkflowUpdate(homeDir, normalizedId, (wf, nowIso) => {
    const updatedSteps = reconcileWorkflowDependencies(
      wf.steps.map((step) =>
        step.id === normalizedStepId
          ? {
              ...step,
              status: 'pending' as WorkflowStepStatus,
              executionState: 'pending' as WorkflowStepExecutionState,
              handoffRequired: false,
              errorCode: undefined,
              blockedReason: undefined,
              updatedAt: nowIso,
            }
          : step,
      ),
      nowIso,
    );
    const evidence = computeCollectedEvidence(updatedSteps, { cancelledAt: wf.cancelledAt });
    return {
      ...wf,
      steps: updatedSteps,
      checkpoints: recordCheckpoint(wf, normalizedStepId, 'pending', nowIso),
      collectedCount: evidence.collectedCount,
      lastSummary: evidence.summary || wf.lastSummary,
      updatedAt: nowIso,
    };
  });
  return { applied: true, workflow, state };
}

export async function executeWorkflowRun(
  homeDir: string,
  id: string,
  options: WorkflowExecutionOptions,
): Promise<WorkflowExecutionResult> {
  const normalizedId = safeId(id);
  if (!normalizedId) throw new Error('Valid workflow id is required.');
  const lockKey = runLockKey(homeDir, normalizedId);
  if (activeWorkflowRuns.has(lockKey)) {
    const state = listWorkflowState(homeDir);
    const current = state.workflows.find((item) => item.id === normalizedId);
    if (!current) throw new Error('Workflow not found.');
    return {
      workflow: current,
      ...state,
      executedSteps: [],
      skippedVerifiedSteps: [],
      duplicateLocked: true,
    };
  }

  const initialDoc = readStore(homeDir);
  const initialWorkflow = initialDoc.workflows.find((item) => item.id === normalizedId);
  if (!initialWorkflow) throw new Error('Workflow not found.');
  const dag = validateWorkflowDag(
    initialWorkflow.steps,
    initialWorkflow.inputs,
    initialWorkflow.inputValues,
  );
  if (!dag.ok) {
    const error = new Error(dag.message) as Error & { code?: string };
    error.code = dag.code;
    throw error;
  }
  if (initialWorkflow.cancelledAt) {
    const state = toListState(initialDoc);
    return { workflow: initialWorkflow, ...state, executedSteps: [], skippedVerifiedSteps: [] };
  }

  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (options.signal?.aborted) controller.abort();
  options.signal?.addEventListener('abort', onExternalAbort, { once: true });
  const runId = initialWorkflow.runId ?? `run-${randomUUID().slice(0, 8)}`;
  activeWorkflowRuns.set(lockKey, { runId, controller });

  const executedSteps: string[] = [];
  const skippedVerifiedSteps: string[] = [];
  const concurrency = Math.max(1, Math.min(4, Math.floor(options.concurrency ?? 2)));

  const withExclusiveKey = async <T>(
    key: string | undefined,
    task: () => Promise<T>,
  ): Promise<T> => {
    if (!key) return task();
    key = JSON.stringify([homeDir, key]);
    const prev = exclusiveLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = prev.then(() => next);
    exclusiveLocks.set(key, queued);
    await prev;
    try {
      return await task();
    } finally {
      release();
      if (exclusiveLocks.get(key) === queued) exclusiveLocks.delete(key);
    }
  };

  const loadLatest = (): CrossSiteWorkflowView => {
    const doc = readStore(homeDir);
    const found = doc.workflows.find((item) => item.id === normalizedId);
    if (!found) throw new Error('Workflow not found.');
    return found;
  };

  const isCancelledNow = (wf: CrossSiteWorkflowView): boolean =>
    controller.signal.aborted || Boolean(wf.runId && wf.runId !== runId) || Boolean(wf.cancelledAt);

  const blockStep = (
    stepId: string,
    state: WorkflowStepExecutionState,
    errorCode: string,
    reason: string,
    handoffRequired: boolean,
    receiptId?: string,
  ) => {
    persistWorkflowUpdate(homeDir, normalizedId, (wf, nowIso) => {
      const steps = reconcileWorkflowDependencies(
        wf.steps.map((s) =>
          s.id === stepId
            ? {
                ...s,
                status: mapExecutionStateToStatus(state),
                executionState: state,
                handoffRequired,
                errorCode,
                blockedReason: reason.slice(0, 240),
                updatedAt: nowIso,
              }
            : s,
        ),
        nowIso,
      );
      const evidence = computeCollectedEvidence(steps, { cancelledAt: wf.cancelledAt });
      return {
        ...wf,
        steps,
        checkpoints: recordCheckpoint(wf, stepId, state, nowIso, receiptId),
        collectedCount: evidence.collectedCount,
        lastSummary: evidence.summary,
        updatedAt: nowIso,
      };
    });
  };

  try {
    const recoverySteps = loadLatest().steps;
    const invalid = new Set<string>();
    if (options.isStepOutputValid) {
      for (const step of recoverySteps) {
        const current = loadLatest();
        if (isCancelledNow(current)) break;
        if (
          resolveStepExecutionState(step) === 'verified' &&
          !(await options.isStepOutputValid(step, current))
        )
          invalid.add(step.id);
      }
      if (invalid.size && !isCancelledNow(loadLatest())) {
        let count = 0;
        while (count !== invalid.size) {
          count = invalid.size;
          for (const step of recoverySteps)
            if (step.dependsOn?.some((dep) => invalid.has(dep))) invalid.add(step.id);
        }
        persistWorkflowUpdate(homeDir, normalizedId, (wf, nowIso) => {
          const steps = reconcileWorkflowDependencies(
            wf.steps.map((step) => {
              if (!invalid.has(step.id) || resolveStepExecutionState(step) !== 'verified')
                return step;
              const review = Boolean(step.pluginId) || !step.retryable;
              return {
                ...step,
                executionState: review ? ('needs_agent_judgment' as const) : ('pending' as const),
                status: review ? ('blocked' as const) : ('pending' as const),
                evidenceItems: undefined,
                itemCount: undefined,
                errorCode: review ? 'evidence_changed' : undefined,
                blockedReason: review
                  ? 'Check the previous result before repeating this action.'
                  : undefined,
                updatedAt: nowIso,
              };
            }),
            nowIso,
          );
          const evidence = computeCollectedEvidence(steps);
          return {
            ...wf,
            steps,
            collectedCount: evidence.collectedCount,
            lastSummary: evidence.summary,
            updatedAt: nowIso,
          };
        });
      }
    }
    for (const { id: stepId } of recoverySteps) {
      const current = loadLatest();
      if (isCancelledNow(current)) break;
      const step = current.steps.find((item) => item.id === stepId);
      if (!step) continue;
      const exec = resolveStepExecutionState(step);
      if (exec === 'verified') {
        skippedVerifiedSteps.push(stepId);
        continue;
      }
      if (exec === 'running' || exec === 'unknown_outcome') {
        if (!options.verifyPostCondition) {
          blockStep(
            stepId,
            'unknown_outcome',
            'unknown_outcome',
            'Previous attempt outcome is unknown; verify before retrying.',
            true,
            step.receipt?.receiptId,
          );
          continue;
        }
        const check = await options.verifyPostCondition(step, current);
        if (check.status === 'verified') {
          persistWorkflowUpdate(homeDir, normalizedId, (wf, nowIso) => {
            const receipt: WorkflowStepReceipt = {
              receiptId: step.receipt?.receiptId ?? `rcpt-${randomUUID().slice(0, 8)}`,
              runId,
              stepId,
              attempt: step.attempts ?? 1,
              startedAt: step.receipt?.startedAt ?? nowIso,
              finishedAt: nowIso,
              outcome: 'verified',
              postConditionVerified: true,
              ...(check.resultFingerprint ? { resultFingerprint: check.resultFingerprint } : {}),
              ...(check.itemCount !== undefined ? { itemCount: check.itemCount } : {}),
            };
            const steps = reconcileWorkflowDependencies(
              wf.steps.map((s) =>
                s.id === stepId
                  ? {
                      ...s,
                      status: 'completed' as WorkflowStepStatus,
                      executionState: 'verified' as WorkflowStepExecutionState,
                      handoffRequired: false,
                      blockedReason: undefined,
                      errorCode: undefined,
                      receipt,
                      ...(check.evidenceItems ? { evidenceItems: check.evidenceItems } : {}),
                      ...(check.itemCount !== undefined ? { itemCount: check.itemCount } : {}),
                      updatedAt: nowIso,
                    }
                  : s,
              ),
              nowIso,
            );
            const evidence = computeCollectedEvidence(steps, { cancelledAt: wf.cancelledAt });
            return {
              ...wf,
              steps,
              checkpoints: recordCheckpoint(wf, stepId, 'verified', nowIso, receipt.receiptId),
              collectedCount: evidence.collectedCount,
              lastSummary: evidence.summary,
              updatedAt: nowIso,
            };
          });
          skippedVerifiedSteps.push(stepId);
        } else if (check.status === 'unknown') {
          blockStep(
            stepId,
            'unknown_outcome',
            'unknown_outcome',
            check.reason || 'Post-condition uncertain; review before retrying.',
            true,
            step.receipt?.receiptId,
          );
        } else {
          persistWorkflowUpdate(homeDir, normalizedId, (wf, nowIso) => ({
            ...wf,
            steps: wf.steps.map((s) =>
              s.id === stepId
                ? {
                    ...s,
                    status: 'pending' as WorkflowStepStatus,
                    executionState: 'pending' as WorkflowStepExecutionState,
                    blockedReason: undefined,
                    errorCode: undefined,
                    updatedAt: nowIso,
                  }
                : s,
            ),
            checkpoints: recordCheckpoint(wf, stepId, 'pending', nowIso),
            updatedAt: nowIso,
          }));
        }
      } else if (exec === 'failed' && step.retryable === true && !step.handoffRequired) {
        persistWorkflowUpdate(homeDir, normalizedId, (wf, nowIso) => ({
          ...wf,
          steps: reconcileWorkflowDependencies(
            wf.steps.map((item) =>
              item.id === stepId
                ? {
                    ...item,
                    executionState: 'pending' as const,
                    status: 'pending' as const,
                    blockedReason: undefined,
                    errorCode: undefined,
                    updatedAt: nowIso,
                  }
                : item,
            ),
            nowIso,
          ),
          updatedAt: nowIso,
        }));
      } else if (exec === 'waiting_user' && options.verifyHandoff) {
        const handoff = await options.verifyHandoff(step, current);
        if (handoff.verified) {
          applyWorkflowHandoffCallback(homeDir, normalizedId, stepId, { ...handoff, runId });
        }
      }
    }

    while (!controller.signal.aborted) {
      const current = loadLatest();
      if (isCancelledNow(current)) break;
      const stateMap = new Map(current.steps.map((s) => [s.id, resolveStepExecutionState(s)]));
      const ready = current.steps.filter((step) => {
        if (stateMap.get(step.id) !== 'pending') return false;
        return (step.dependsOn ?? []).every((depId) => stateMap.get(depId) === 'verified');
      });
      if (ready.length === 0) break;

      await Promise.all(
        ready.slice(0, concurrency).map(async (step) => {
          const lockTarget =
            step.exclusiveKey ?? (step.tabId !== undefined ? `tab:${step.tabId}` : undefined);
          await withExclusiveKey(lockTarget, async () => {
            const latestWf = loadLatest();
            if (isCancelledNow(latestWf)) return;
            const latestStep = latestWf.steps.find((item) => item.id === step.id);
            if (!latestStep || resolveStepExecutionState(latestStep) !== 'pending') return;

            if (latestStep.billingRequired && !latestWf.billingApproved) {
              blockStep(
                step.id,
                'waiting_user',
                'billing_authorization_required',
                'Explicit billing authorization required.',
                true,
              );
              return;
            }
            if (latestStep.requiredScopes?.length && latestWf.grantedScopes) {
              const granted = new Set(latestWf.grantedScopes);
              const missing = latestStep.requiredScopes.filter((scope) => !granted.has(scope));
              if (missing.length) {
                blockStep(
                  step.id,
                  'waiting_user',
                  'permission_revoked',
                  `Missing scope authorization: ${missing.join(', ')}.`,
                  true,
                );
                return;
              }
            }
            if (options.checkPermission) {
              const perm = await options.checkPermission(latestStep, latestWf);
              if (!perm.allowed) {
                blockStep(
                  step.id,
                  'waiting_user',
                  'permission_revoked',
                  perm.reason || 'Permission revoked.',
                  true,
                );
                return;
              }
            }
            if (options.checkPlugin && latestStep.pluginId) {
              const pluginState = await options.checkPlugin(latestStep, latestWf);
              const expectedVersion =
                latestStep.pluginVersion ?? latestWf.pluginVersions?.[latestStep.pluginId];
              if (
                !pluginState.enabled ||
                (expectedVersion && pluginState.version !== expectedVersion)
              ) {
                blockStep(
                  step.id,
                  'waiting_user',
                  !pluginState.enabled ? 'plugin_disabled' : 'plugin_version_changed',
                  !pluginState.enabled
                    ? pluginState.reason || `Plugin "${latestStep.pluginId}" is disabled.`
                    : `Plugin "${latestStep.pluginId}" version changed (${expectedVersion} -> ${pluginState.version}).`,
                  true,
                );
                return;
              }
            }
            if (options.getAccountFingerprint) {
              const currentAccount = await options.getAccountFingerprint(latestStep, latestWf);
              const expectedAccount = latestStep.accountFingerprint ?? latestWf.accountFingerprint;
              if (expectedAccount && currentAccount !== expectedAccount) {
                blockStep(
                  step.id,
                  'waiting_user',
                  'account_changed',
                  'Account changed; confirm before continuing.',
                  true,
                );
                return;
              }
            }

            if (isCancelledNow(loadLatest())) return;
            const attempt = (latestStep.attempts ?? 0) + 1;
            const receiptId = `rcpt-${randomUUID().slice(0, 8)}`;
            const startedAt = new Date().toISOString();
            const startReceipt: WorkflowStepReceipt = {
              receiptId,
              runId,
              stepId: step.id,
              attempt,
              startedAt,
              outcome: 'running',
              postConditionVerified: false,
            };
            persistWorkflowUpdate(homeDir, normalizedId, (wf, nowIso) => {
              if (wf.cancelledAt) return wf;
              return {
                ...wf,
                runId,
                steps: wf.steps.map((s) =>
                  s.id === step.id
                    ? {
                        ...s,
                        status: 'running' as WorkflowStepStatus,
                        executionState: 'running' as WorkflowStepExecutionState,
                        attempts: attempt,
                        receipt: startReceipt,
                        updatedAt: nowIso,
                      }
                    : s,
                ),
                checkpoints: recordCheckpoint(wf, step.id, 'running', nowIso, receiptId),
                updatedAt: nowIso,
              };
            });

            executedSteps.push(step.id);
            let outcome: StepExecutionOutcome;
            try {
              outcome = await options.stepExecutor(latestStep, loadLatest(), controller.signal);
            } catch (error) {
              outcome = controller.signal.aborted
                ? { outcome: 'cancelled', reason: 'Cancelled while running.' }
                : {
                    outcome: 'unknown_outcome',
                    errorCode: 'step_exception',
                    reason: error instanceof Error ? error.message : String(error),
                  };
            }

            if (controller.signal.aborted) return;
            if (options.checkPermission && outcome.outcome === 'verified') {
              const currentGrant = await options.checkPermission(latestStep, loadLatest());
              if (!currentGrant.allowed)
                outcome = {
                  outcome: 'waiting_user',
                  reason: 'Authorization changed during execution.',
                  errorCode: 'permission_revoked',
                };
              if (controller.signal.aborted) return;
            }
            if (outcome.outcome === 'verified' && outcome.postConditionVerified === false)
              outcome = {
                outcome: 'unknown_outcome',
                reason: 'The requested postcondition was not confirmed.',
                errorCode: 'unverified_result',
              };
            persistWorkflowUpdate(homeDir, normalizedId, (wf, nowIso) => {
              if (
                wf.cancelledAt ||
                wf.runId !== runId ||
                wf.steps.find((item) => item.id === step.id)?.receipt?.receiptId !== receiptId
              )
                return wf;
              const finishedReceipt: WorkflowStepReceipt = {
                receiptId,
                runId,
                stepId: step.id,
                attempt,
                startedAt,
                finishedAt: nowIso,
                outcome: outcome.outcome === 'needs_agent_judgment' ? 'failed' : outcome.outcome,
                postConditionVerified:
                  outcome.outcome === 'verified' ? outcome.postConditionVerified !== false : false,
                ...(outcome.outcome === 'verified' && outcome.resultFingerprint
                  ? { resultFingerprint: outcome.resultFingerprint }
                  : {}),
                ...(outcome.outcome === 'verified' && outcome.itemCount !== undefined
                  ? { itemCount: outcome.itemCount }
                  : {}),
                ...(outcome.outcome !== 'verified' && outcome.errorCode
                  ? { errorCode: outcome.errorCode }
                  : {}),
                ...(outcome.outcome !== 'verified' && outcome.reason
                  ? { message: outcome.reason.slice(0, 240) }
                  : {}),
              };
              const nextExec: WorkflowStepExecutionState = outcome.outcome;
              const updatedSteps = reconcileWorkflowDependencies(
                wf.steps.map((s) => {
                  if (s.id !== step.id) return s;
                  if (outcome.outcome === 'verified') {
                    return {
                      ...s,
                      status: 'completed' as WorkflowStepStatus,
                      executionState: 'verified' as WorkflowStepExecutionState,
                      handoffRequired: false,
                      blockedReason: undefined,
                      errorCode: undefined,
                      receipt: finishedReceipt,
                      ...(outcome.evidenceItems ? { evidenceItems: outcome.evidenceItems } : {}),
                      ...(outcome.itemCount !== undefined ? { itemCount: outcome.itemCount } : {}),
                      ...(outcome.summary ? { summary: outcome.summary.slice(0, 280) } : {}),
                      updatedAt: nowIso,
                    };
                  }
                  return {
                    ...s,
                    status: mapExecutionStateToStatus(nextExec),
                    executionState: nextExec,
                    handoffRequired:
                      outcome.outcome === 'waiting_user' ||
                      outcome.outcome === 'unknown_outcome' ||
                      outcome.handoffRequired === true,
                    blockedReason: outcome.reason.slice(0, 240),
                    ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
                    receipt: finishedReceipt,
                    updatedAt: nowIso,
                  };
                }),
                nowIso,
              );
              const evidence = computeCollectedEvidence(updatedSteps, {
                cancelledAt: wf.cancelledAt,
              });
              return {
                ...wf,
                steps: updatedSteps,
                checkpoints: recordCheckpoint(wf, step.id, nextExec, nowIso, receiptId),
                collectedCount: evidence.collectedCount,
                lastSummary: evidence.summary || wf.lastSummary,
                updatedAt: nowIso,
              };
            });
          });
        }),
      );
    }

    const finalState = listWorkflowState(homeDir);
    const finalWorkflow = finalState.workflows.find((item) => item.id === normalizedId)!;
    return { workflow: finalWorkflow, ...finalState, executedSteps, skippedVerifiedSteps };
  } finally {
    options.signal?.removeEventListener('abort', onExternalAbort);
    activeWorkflowRuns.delete(lockKey);
  }
}

export function resumeWorkflowRecord(
  homeDir: string,
  id: string,
  options: { handoffVerified?: boolean } = {},
): {
  workflow: CrossSiteWorkflowView;
  workflows: CrossSiteWorkflowView[];
  pinnedWorkflowId: string | null;
  needsHandoffCount: number;
} {
  const normalizedId = safeId(id);
  if (!normalizedId) throw new Error('Valid workflow id is required.');
  const doc = readStore(homeDir);
  const target = doc.workflows.find((item) => item.id === normalizedId);
  if (!target) throw new Error('Workflow not found.');
  if (target.cancelledAt) {
    const state = toListState(doc);
    return { workflow: target, ...state };
  }
  const dag = validateWorkflowDag(target.steps, target.inputs, target.inputValues);
  if (!dag.ok) {
    const error = new Error(dag.message) as Error & { code?: string };
    error.code = dag.code;
    throw error;
  }
  const nowIso = new Date().toISOString();
  const verifiedIds = new Set(
    target.steps
      .filter((step) => resolveStepExecutionState(step) === 'verified')
      .map((step) => step.id),
  );
  let resumedAny = false;
  let checkpoints = target.checkpoints ?? [];
  const nextSteps = target.steps.map((step) => {
    const exec = resolveStepExecutionState(step);
    if (exec === 'verified' || exec === 'cancelled' || exec === 'unknown_outcome') return step;
    const depsSatisfied =
      !step.dependsOn?.length || step.dependsOn.every((depId) => verifiedIds.has(depId));
    if (!depsSatisfied) return step;
    if (
      (exec === 'waiting_user' || (step.handoffRequired && step.status === 'blocked')) &&
      options.handoffVerified !== true
    ) {
      return step;
    }
    if (step.retryable === false && exec === 'failed') return step;
    if (step.status === 'blocked' || step.status === 'failed' || step.status === 'pending') {
      resumedAny = true;
      checkpoints = recordCheckpoint({ ...target, checkpoints }, step.id, 'running', nowIso);
      return {
        ...step,
        status: 'running' as WorkflowStepStatus,
        executionState: 'running' as WorkflowStepExecutionState,
        handoffRequired: false,
        blockedReason: undefined,
        errorCode: undefined,
        updatedAt: nowIso,
      };
    }
    return step;
  });
  const reconciled = reconcileWorkflowDependencies(nextSteps, nowIso);
  const evidence = computeCollectedEvidence(reconciled, { cancelledAt: target.cancelledAt });
  const updated: CrossSiteWorkflowView = enrichDerivedFields({
    ...target,
    steps: reconciled,
    checkpoints,
    status: deriveWorkflowStatus(reconciled, { cancelledAt: target.cancelledAt }),
    ...(evidence.collectedCount > 0 ||
    reconciled.some((s) => s.evidenceItems?.length || s.itemCount !== undefined)
      ? { collectedCount: evidence.collectedCount }
      : {}),
    ...(evidence.summary ? { lastSummary: evidence.summary } : {}),
    updatedAt: resumedAny ? nowIso : target.updatedAt,
  });
  const index = doc.workflows.findIndex((item) => item.id === normalizedId);
  doc.workflows[index] = updated;
  writeStore(homeDir, doc);
  const state = toListState(doc);
  return {
    workflow: state.workflows.find((item) => item.id === normalizedId) ?? updated,
    ...state,
  };
}

export function deleteWorkflowRecord(homeDir: string, id: string): WorkflowListState {
  const normalizedId = safeId(id);
  if (!normalizedId) throw new Error('Valid workflow id is required.');
  if (isWorkflowRunning(homeDir, normalizedId))
    throw new Error('Stop the running workflow before removing it.');
  const doc = readStore(homeDir);
  const next = doc.workflows.filter((item) => item.id !== normalizedId);
  if (next.length === doc.workflows.length) throw new Error('Workflow not found.');
  doc.workflows = next;
  if (doc.pinnedWorkflowId === normalizedId) doc.pinnedWorkflowId = null;
  writeStore(homeDir, doc);
  return toListState(doc);
}
