import type {
  CrossSiteWorkflowView,
  WorkflowEvidenceItem,
  WorkflowHandoffGroup,
  WorkflowInputSpec,
  WorkflowStepExecutionState,
  WorkflowStepStatus,
  WorkflowStepView,
} from 'chrome-mcp-shared';

export type DagValidationResult =
  | { ok: true; order: string[] }
  | {
      ok: false;
      code:
        | 'duplicate_step_id'
        | 'missing_dependency'
        | 'dependency_cycle'
        | 'missing_input'
        | 'invalid_input';
      message: string;
      cycle?: string[];
    };

export function mapExecutionStateToStatus(state: WorkflowStepExecutionState): WorkflowStepStatus {
  switch (state) {
    case 'verified':
      return 'completed';
    case 'running':
      return 'running';
    case 'failed':
      return 'failed';
    case 'cancelled':
      return 'skipped';
    case 'waiting_user':
    case 'blocked_by_dependency':
    case 'needs_agent_judgment':
    case 'unknown_outcome':
      return 'blocked';
    default:
      return 'pending';
  }
}

export function resolveStepExecutionState(step: WorkflowStepView): WorkflowStepExecutionState {
  if (step.executionState) return step.executionState;
  if (step.handoffRequired && step.status === 'blocked') return 'waiting_user';
  switch (step.status) {
    case 'completed':
      return 'verified';
    case 'running':
      return 'running';
    case 'failed':
      return 'failed';
    case 'skipped':
      return 'cancelled';
    case 'blocked':
      return 'blocked_by_dependency';
    default:
      return 'pending';
  }
}

function validateInputValue(spec: WorkflowInputSpec, value: unknown): boolean {
  if (spec.type === 'string') return typeof value === 'string';
  if (spec.type === 'boolean') return typeof value === 'boolean';
  if (spec.type === 'number') return typeof value === 'number' && Number.isFinite(value);
  if (spec.type === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (spec.type === 'url') {
    if (typeof value !== 'string') return false;
    try {
      const parsed = new URL(value);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      return false;
    }
  }
  return false;
}

export function validateWorkflowDag(
  steps: readonly WorkflowStepView[],
  inputs?: Record<string, WorkflowInputSpec>,
  inputValues?: Record<string, string | number | boolean>,
): DagValidationResult {
  const byId = new Map<string, WorkflowStepView>();
  for (const step of steps) {
    if (byId.has(step.id)) {
      return {
        ok: false,
        code: 'duplicate_step_id',
        message: `Duplicate workflow step id "${step.id}".`,
      };
    }
    byId.set(step.id, step);
  }

  for (const step of steps) {
    for (const depId of step.dependsOn ?? []) {
      if (depId === step.id) {
        return {
          ok: false,
          code: 'dependency_cycle',
          message: `Workflow step "${step.id}" cannot depend on itself.`,
          cycle: [step.id, step.id],
        };
      }
      if (!byId.has(depId)) {
        return {
          ok: false,
          code: 'missing_dependency',
          message: `Workflow step "${step.id}" depends on missing step "${depId}".`,
        };
      }
    }
  }

  // 3-color DFS detects cycles and yields deterministic topological order.
  const state = new Map<string, 1 | 2>();
  const stack: string[] = [];
  const order: string[] = [];

  const visit = (id: string): DagValidationResult | null => {
    const current = state.get(id);
    if (current === 2) return null;
    if (current === 1) {
      const start = stack.indexOf(id);
      const cycle = [...stack.slice(Math.max(0, start)), id];
      return {
        ok: false,
        code: 'dependency_cycle',
        message: `Workflow dependency cycle detected: ${cycle.join(' -> ')}.`,
        cycle,
      };
    }
    state.set(id, 1);
    stack.push(id);
    const step = byId.get(id)!;
    for (const depId of step.dependsOn ?? []) {
      const err = visit(depId);
      if (err) return err;
    }
    stack.pop();
    state.set(id, 2);
    order.push(id);
    return null;
  };

  for (const step of steps) {
    const err = visit(step.id);
    if (err) return err;
  }

  if (inputs) {
    for (const [key, spec] of Object.entries(inputs)) {
      const hasProvided =
        inputValues !== undefined && Object.prototype.hasOwnProperty.call(inputValues, key);
      const rawValue = hasProvided ? inputValues[key] : spec.defaultValue;
      if (rawValue === undefined || rawValue === null || rawValue === '') {
        if (spec.required !== false) {
          return {
            ok: false,
            code: 'missing_input',
            message: `Required workflow input "${key}" is missing.`,
          };
        }
        continue;
      }
      if (!validateInputValue(spec, rawValue)) {
        return {
          ok: false,
          code: 'invalid_input',
          message: `Workflow input "${key}" must be of type "${spec.type}".`,
        };
      }
    }
  }

  return { ok: true, order };
}

export function consolidateHandoffGroups(
  steps: readonly WorkflowStepView[],
): WorkflowHandoffGroup[] {
  const groups = new Map<string, { stepIds: Set<string>; sites: Set<string> }>();
  for (const step of steps) {
    const execState = resolveStepExecutionState(step);
    const needsHandoff =
      execState === 'waiting_user' ||
      execState === 'unknown_outcome' ||
      execState === 'needs_agent_judgment' ||
      (step.handoffRequired === true && step.status === 'blocked');
    if (!needsHandoff) continue;
    const reason =
      step.blockedReason?.trim() ||
      (execState === 'unknown_outcome'
        ? 'Post-condition uncertain; review before retrying'
        : execState === 'needs_agent_judgment'
          ? 'Agent judgment required'
          : 'User action required');
    let group = groups.get(reason);
    if (!group) {
      group = { stepIds: new Set(), sites: new Set() };
      groups.set(reason, group);
    }
    group.stepIds.add(step.id);
    if (step.site) group.sites.add(step.site);
  }
  return [...groups.entries()].map(([reason, entry]) => ({
    reason,
    stepIds: [...entry.stepIds],
    sites: [...entry.sites],
  }));
}

function canonicalEvidenceKey(item: WorkflowEvidenceItem): string {
  if (item.url) {
    try {
      const parsed = new URL(item.url);
      return `url:${parsed.hostname.toLowerCase()}${parsed.pathname}${parsed.search}`;
    } catch {
      // Fall through to id-based key.
    }
  }
  return `id:${item.id}`;
}

export function computeCollectedEvidence(
  steps: readonly WorkflowStepView[],
  meta?: { cancelledAt?: string },
): {
  collectedCount: number;
  evidenceItems: WorkflowEvidenceItem[];
  summary: string;
} {
  const seen = new Set<string>();
  const deduped: WorkflowEvidenceItem[] = [];
  let count = 0;

  for (const step of steps) {
    const execState = resolveStepExecutionState(step);
    if (execState !== 'verified') continue;
    if (Array.isArray(step.evidenceItems) && step.evidenceItems.length > 0) {
      for (const item of step.evidenceItems) {
        const key = canonicalEvidenceKey(item);
        if (seen.has(key)) continue;
        seen.add(key);
        deduped.push(item);
        count += 1;
      }
    } else if (
      typeof step.itemCount === 'number' &&
      Number.isFinite(step.itemCount) &&
      step.itemCount > 0
    ) {
      count += Math.floor(step.itemCount);
    }
  }

  const handoffs = consolidateHandoffGroups(steps);
  const hasUnknown = steps.some((step) => resolveStepExecutionState(step) === 'unknown_outcome');
  const hasRunning = steps.some((step) => resolveStepExecutionState(step) === 'running');
  const hasFailed = steps.some((step) => resolveStepExecutionState(step) === 'failed');
  const allVerified =
    steps.length > 0 && steps.every((step) => resolveStepExecutionState(step) === 'verified');

  let summary: string;
  if (meta?.cancelledAt) {
    summary = count > 0 ? `Cancelled · collected ${count} items` : 'Cancelled';
  } else if (allVerified) {
    summary = count > 0 ? `Collected ${count} items` : 'Completed';
  } else if (handoffs.length > 0) {
    const waitText = handoffs.map((group) => group.reason).join('; ');
    summary = count > 0 ? `Collected ${count} items, waiting: ${waitText}` : `Waiting: ${waitText}`;
  } else if (hasUnknown) {
    summary =
      count > 0
        ? `Collected ${count} items, review needed for unknown outcome`
        : 'Review needed for unknown outcome';
  } else if (hasFailed) {
    summary = count > 0 ? `Collected ${count} items, step failed` : 'Step failed';
  } else if (hasRunning) {
    summary = count > 0 ? `Running · collected ${count} items` : 'Running';
  } else {
    summary = count > 0 ? `Collected ${count} items` : '';
  }

  return { collectedCount: count, evidenceItems: deduped, summary };
}

export function reconcileWorkflowDependencies(
  steps: readonly WorkflowStepView[],
  nowIso: string,
): WorkflowStepView[] {
  const stateById = new Map<string, WorkflowStepExecutionState>();
  for (const step of steps) {
    stateById.set(step.id, resolveStepExecutionState(step));
  }

  let changed = true;
  const next = steps.map((step) => ({ ...step }));
  let passes = 0;
  while (changed && passes <= next.length + 1) {
    changed = false;
    passes += 1;
    for (const step of next) {
      const execState = stateById.get(step.id) ?? 'pending';
      if (
        execState === 'verified' ||
        execState === 'running' ||
        execState === 'failed' ||
        execState === 'cancelled' ||
        execState === 'waiting_user' ||
        execState === 'needs_agent_judgment' ||
        execState === 'unknown_outcome'
      ) {
        continue;
      }
      const blockingDep = (step.dependsOn ?? []).find((depId) => {
        const depState = stateById.get(depId);
        return (
          depState === 'waiting_user' ||
          depState === 'blocked_by_dependency' ||
          depState === 'needs_agent_judgment' ||
          depState === 'unknown_outcome' ||
          depState === 'failed' ||
          depState === 'cancelled'
        );
      });
      if (blockingDep) {
        if (execState !== 'blocked_by_dependency') {
          step.executionState = 'blocked_by_dependency';
          step.status = 'blocked';
          step.handoffRequired = false;
          step.blockedReason = `Blocked by step "${blockingDep}".`;
          step.updatedAt = nowIso;
          stateById.set(step.id, 'blocked_by_dependency');
          changed = true;
        }
      } else if (execState === 'blocked_by_dependency') {
        step.executionState = 'pending';
        step.status = 'pending';
        step.blockedReason = undefined;
        step.updatedAt = nowIso;
        stateById.set(step.id, 'pending');
        changed = true;
      }
    }
  }
  return next;
}

export function deriveWorkflowStatus(
  steps: readonly WorkflowStepView[],
  meta?: Pick<CrossSiteWorkflowView, 'cancelledAt'>,
): CrossSiteWorkflowView['status'] {
  if (meta?.cancelledAt) return 'idle';
  if (!steps.length) return 'idle';
  if (
    steps.some((step) => {
      const exec = resolveStepExecutionState(step);
      return exec === 'waiting_user' || (step.handoffRequired && step.status === 'blocked');
    })
  ) {
    return 'needs_handoff';
  }
  if (steps.some((step) => resolveStepExecutionState(step) === 'running')) return 'running';
  if (
    steps.some((step) => {
      const exec = resolveStepExecutionState(step);
      return (
        exec === 'blocked_by_dependency' ||
        exec === 'needs_agent_judgment' ||
        exec === 'unknown_outcome' ||
        exec === 'failed'
      );
    })
  ) {
    return 'blocked';
  }
  if (steps.every((step) => resolveStepExecutionState(step) === 'verified')) {
    return 'completed';
  }
  return 'idle';
}
