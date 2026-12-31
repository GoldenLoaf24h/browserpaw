import { randomUUID } from 'node:crypto';
import type {
  CallToolResult,
  CrossSiteWorkflowView,
  ParsedCommand,
  WorkflowEvidenceItem,
  WorkflowStepView,
} from 'chrome-mcp-shared';
import { argumentCount, CommandError } from './command-utils';
import { profileHome } from './canvas-state';
import { tryParseCallResult } from './browser-task-results';
import { browserPawHome, inspectLearnedWorkflow, type SavedRecipe } from './learned-recipes';
import { runSearchCore } from './search-core/aggregator';
import { runWebfetch } from './webfetch';
import { WebfetchError } from './webfetch/fetch';
import {
  checkLiveGrant,
  isReadOnlyPluginCommand,
  GatewayDenied,
  requireGatewayTarget,
} from './gateway-policy';
import { isGatewayDomainAllowed, isGatewayWorkflowAllowed } from './gateway-clients';
import {
  bindWorkflowInputs,
  forgetDefinition,
  getDefinition,
  listDefinitions,
  makeStepView,
  publicUrl,
  rollbackDefinition,
  saveDefinition,
  workflowFingerprint,
  workflowId,
  type WorkflowAction,
} from './workflow-definitions';
import {
  approveInstalledPlugins,
  cancelWorkflowRun,
  computeCollectedEvidence,
  deleteWorkflowRecord,
  executeWorkflowRun,
  isWorkflowRunning,
  listWorkflowState,
  upsertWorkflow,
  visibleWorkflowState,
  workflowExecutionContext,
  type StepExecutionOutcome,
} from './workflow-store';

type Dispatch = (command: ParsedCommand, signal: AbortSignal) => Promise<CallToolResult>;
interface Environment {
  dir: string;
  current: () => boolean;
  canRead: (url: string) => boolean;
  dispatch: Dispatch;
  signal: AbortSignal;
  homeDir?: string;
}
function assertCurrent(env: Environment) {
  if (!env.current())
    throw new CommandError('Reconnect the original browser profile.', 'profile_required');
  env.signal.throwIfAborted();
}
function pluginForStep(step: WorkflowStepView, homeDir?: string) {
  if (!step.pluginId || !step.kind || !step.site) return;
  const item = inspectLearnedWorkflow(step.pluginId, homeDir, undefined, true, step.kind);
  if (
    !item ||
    item.summary.status !== 'active' ||
    item.summary.kind !== step.kind ||
    !item.definition ||
    !item.summary.domains.some((domain) => isGatewayDomainAllowed(step.site!, [domain]))
  )
    return;
  return { version: workflowFingerprint(item.definition), ...item };
}
function permitted(step: WorkflowStepView, env: Environment) {
  assertCurrent(env);
  if (step.site && !env.canRead('https://' + step.site)) return false;
  for (const scope of step.requiredScopes ?? []) {
    if (step.site) requireGatewayTarget(step.site, scope);
    else checkLiveGrant(scope);
  }
  return true;
}
function argumentsFor(action: WorkflowAction, wf: CrossSiteWorkflowView) {
  const args: Record<string, string> = {};
  for (const [key, binding] of Object.entries(action.args)) {
    if (typeof binding !== 'object') args[key] = String(binding);
    else if ('input' in binding) {
      const input = wf.inputValues?.[binding.input];
      if (input !== undefined) args[key] = String(input);
    } else {
      const dependency = wf.steps.find((step) => step.id === binding.output);
      if (dependency?.executionState !== 'verified') return;
      const value =
        binding.field === 'count'
          ? dependency.itemCount
          : dependency.evidenceItems?.[binding.index]?.[binding.field];
      if (value === undefined) return;
      args[key] = String(value);
    }
  }
  return args;
}
function evidence(
  url: unknown,
  title: unknown,
  source: string,
  env: Environment,
): WorkflowEvidenceItem | undefined {
  if (typeof url !== 'string' || url.length > 512) return;
  try {
    const parsed = publicUrl(url);
    parsed.hash = '';
    if (!env.canRead(parsed.href)) return;
    const cleanTitle = typeof title === 'string' ? title.trim().slice(0, 200).trim() : '';
    return {
      id: workflowFingerprint(parsed.href),
      url: parsed.href,
      ...(cleanTitle ? { title: cleanTitle } : {}),
      source,
      capturedAt: new Date().toISOString(),
    };
  } catch {
    return;
  }
}
function collectPluginRows(
  value: unknown,
  source: string,
  env: Environment,
  rows: WorkflowEvidenceItem[],
  depth = 0,
) {
  if (!value || typeof value !== 'object' || depth > 6 || rows.length >= 100) return;
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 100)) collectPluginRows(item, source, env, rows, depth + 1);
    return;
  }
  const data = value as Record<string, unknown>;
  const before = rows.length;
  for (const key of [
    'documents',
    'results',
    'items',
    'posts',
    'videos',
    'articles',
    'notes',
    'data',
    'result',
    'output',
    'structuredContent',
    'entries',
    'comments',
    'hits',
  ]) {
    if (data[key] !== undefined) collectPluginRows(data[key], source, env, rows, depth + 1);
  }
  if (rows.length > before) return;
  const row = evidence(
    data.url ?? data.href ?? data.link ?? data.permalink ?? data.sourceUrl,
    data.title ?? data.name ?? data.text,
    source,
    env,
  );
  if (row) rows.push(row);
  else if (data.sources) collectPluginRows(data.sources, source, env, rows, depth + 1);
}
function blocked(reason: string, errorCode: string): StepExecutionOutcome {
  return { outcome: 'waiting_user', reason, errorCode, handoffRequired: true };
}
async function executeAction(
  action: WorkflowAction,
  step: WorkflowStepView,
  wf: CrossSiteWorkflowView,
  env: Environment,
  signal: AbortSignal,
): Promise<StepExecutionOutcome> {
  if (!permitted(step, env))
    return blocked('Access to this site has been revoked.', 'permission_revoked');
  const args = argumentsFor(action, wf);
  if (!args)
    return {
      outcome: 'needs_agent_judgment',
      reason: 'The referenced evidence is missing.',
      errorCode: 'missing_output',
    };
  let rows: WorkflowEvidenceItem[] = [];
  let text = '';
  if (action.action === 'merge') {
    rows = computeCollectedEvidence(
      wf.steps.filter((item) => action.dependsOn.includes(item.id)),
    ).evidenceItems;
  } else if (action.action === 'webfetch') {
    const target = publicUrl(args.url);
    if (target.hostname !== step.site)
      return blocked('The resolved URL is outside the declared site.', 'site_mismatch');
    const result = await runWebfetch(
      { url: target.href, format: 'text', maxChars: 24000 },
      signal,
      {
        homeDir: env.homeDir,
        validateUrl(url) {
          if (url.hostname !== step.site || !permitted(step, env) || !env.canRead(url.href)) {
            throw new GatewayDenied('Review the workflow site before continuing.');
          }
        },
      },
    );
    if (!result.ok || !result.content.trim()) {
      if (result.status === 429 || result.escalation?.code === 'RATE_LIMITED') {
        return {
          outcome: 'failed',
          reason: 'The source is rate limited.',
          errorCode: 'fetch_rate_limited',
        };
      }
      if ([401, 403].includes(result.status))
        return blocked('Check site access before continuing.', 'access_required');
      return {
        outcome: 'failed',
        reason: 'No readable document returned.',
        errorCode: 'fetch_failed',
      };
    }
    text = result.content;
    const item = evidence(result.finalUrl || result.url, result.title, step.id, env);
    if (item) rows.push(item);
  } else if (action.action === 'websearch') {
    const limit = Number(args.limit ?? 5);
    if (!args.query?.trim() || !Number.isSafeInteger(limit) || limit < 1 || limit > 20)
      throw new CommandError('Invalid workflow search input.');
    const result = await runSearchCore(
      {
        query: args.query,
        site: step.site,
        limit,
        sourcePolicy: action.billingRequired ? 'auto' : 'keyless_only',
        pluginCandidatePolicy: 'disabled',
        browserEscalationPolicy: 'never',
      },
      signal,
      { homeDir: env.homeDir, enableRuntimeCache: true },
    );
    if (!result.ok)
      return {
        outcome: 'failed',
        reason: 'No matching search results.',
        errorCode: 'search_failed',
      };
    for (const hit of result.results) {
      const item = evidence(hit.url, hit.title, step.id, env);
      if (item) rows.push(item);
    }
  } else {
    const plugin = pluginForStep(step, env.homeDir);
    if (!plugin || plugin.version !== step.pluginVersion)
      return blocked('Review the installed plugin and its version.', 'plugin_changed');
    const grant = checkLiveGrant('plugins');
    if (
      grant &&
      step.kind === 'recipe' &&
      (plugin.definition as SavedRecipe).steps.some(([name]) => !isReadOnlyPluginCommand(name))
    )
      return blocked('Interactive recipes require direct approval.', 'interactive_recipe');
    for (const domain of plugin.summary.domains) {
      if (!env.canRead('https://' + domain))
        return blocked('A required plugin site is not allowed.', 'permission_revoked');
      requireGatewayTarget(domain, 'plugins');
    }
    for (const value of Object.values(args))
      if (
        /^https?:\/\//i.test(value) &&
        !isGatewayDomainAllowed(publicUrl(value).hostname, plugin.summary.domains)
      )
        return blocked('The input URL is outside the plugin sites.', 'site_mismatch');
    const result = await env.dispatch(
      {
        name: 'recipe run',
        operands: [
          plugin.summary.id,
          ...Object.entries(args).map(([key, value]) => key + '=' + value),
        ],
        options: { kind: plugin.summary.kind },
      },
      signal,
    );
    const data = tryParseCallResult(result) ?? {};
    const output =
      data.output && typeof data.output === 'object'
        ? (data.output as Record<string, unknown>)
        : {};
    const hints = [data, output];
    if (
      hints.some(
        (value) =>
          [value.code, value.errorCode, value.status].some((code) =>
            /(?:login|requires_auth|auth_required|challenge|captcha|verify_required|handoff)/i.test(
              String(code),
            ),
          ) ||
          value.needsLogin === true ||
          value.handoffRequired === true,
      )
    )
      return blocked(
        'Sign in or finish the required check at ' + step.site + '.',
        'login_required',
      );
    if (result.isError || hints.some((value) => value.success === false || value.ok === false)) {
      return {
        outcome: 'unknown_outcome',
        reason: 'Inspect the plugin result before retrying.',
        errorCode: 'unconfirmed_plugin_result',
      };
    }
    collectPluginRows(data, step.id, env, rows);
  }
  signal.throwIfAborted();
  assertCurrent(env);
  rows = Array.from(new Map(rows.map((item) => [item.url ?? item.id, item])).values()).slice(
    0,
    100,
  );
  const verify = action.verify;
  if (
    rows.length < verify.minItems ||
    (verify.url && !rows.some((item) => item.url === verify.url)) ||
    (verify.contains &&
      ![text, ...rows.map((item) => item.title ?? '')].some((value) =>
        value.includes(verify.contains!),
      ))
  ) {
    return {
      outcome: 'needs_agent_judgment',
      reason: 'The result did not satisfy its verification conditions.',
      errorCode: 'verification_failed',
    };
  }
  return {
    outcome: 'verified',
    postConditionVerified: true,
    evidenceItems: rows,
    itemCount: rows.length,
    resultFingerprint: workflowFingerprint(rows),
    summary: `Verified ${rows.length} source(s).`,
  };
}

export async function continueWorkflow(env: Environment, id: string) {
  assertCurrent(env);
  const current = listWorkflowState(env.dir).workflows.find((entry) => entry.id === id);
  if (!current)
    throw new CommandError('No workflow checkpoint for this profile.', 'workflow_not_found');
  const definition = getDefinition(env.dir, id, current.definitionVersion);
  const actions = new Map(definition.steps.map((step) => [step.id, step]));
  const grant = checkLiveGrant('workflows');
  if (grant) {
    if (
      !isGatewayWorkflowAllowed(id, grant.client.allowedWorkflowIds) ||
      grant.client.allowedTaskIds?.length
    )
      throw new GatewayDenied('Not authorized for this workflow.');
    for (const step of current.steps) {
      if (
        !permitted(step, env) ||
        step.billingRequired ||
        step.evidenceItems?.some((item) => item.url && !env.canRead(item.url))
      )
        throw new GatewayDenied('Not authorized for this workflow step.');
    }
  }
  const result = await executeWorkflowRun(env.dir, id, {
    signal: env.signal,
    stepExecutor: async (step, wf, signal) => {
      const action = actions.get(step.id);
      if (!action) throw new CommandError('The pinned workflow action is unavailable.');
      try {
        return await workflowExecutionContext.run(
          { workflowId: wf.id, workflowRunId: wf.runId, workflowStepId: step.id },
          () => executeAction(action, step, wf, env, signal),
        );
      } catch (error) {
        if (signal.aborted) throw error;
        if (error instanceof GatewayDenied)
          return blocked('Review the current client grant.', 'permission_revoked');
        if (error instanceof WebfetchError) {
          return {
            outcome: 'failed',
            reason: 'The public document could not be fetched. Check the source before resuming.',
            errorCode:
              error.code === 'FETCH_FAILED' ? 'fetch_failed' : 'fetch_' + error.code.toLowerCase(),
          };
        }
        return {
          outcome: action.action === 'plugin' ? 'unknown_outcome' : 'failed',
          reason: 'No verified evidence was returned. Check inputs and access before resuming.',
          errorCode: error instanceof CommandError ? error.code : 'step_failed',
        };
      }
    },
    checkPermission: async (step) => ({ allowed: permitted(step, env) }),
    checkPlugin: async (step) => {
      const plugin = pluginForStep(step, env.homeDir);
      return { enabled: !!plugin, version: plugin?.version };
    },
    isStepOutputValid: async (step) =>
      step.receipt?.postConditionVerified === true &&
      step.evidenceItems?.length === step.itemCount &&
      Boolean(step.itemCount) &&
      step.receipt.resultFingerprint === workflowFingerprint(step.evidenceItems),
    verifyHandoff: async (step) => {
      if (!permitted(step, env) || (step.billingRequired && !current.billingApproved))
        return { verified: false };
      if (step.pluginId) {
        const plugin = pluginForStep(step, env.homeDir);
        if (
          !plugin ||
          plugin.version !== step.pluginVersion ||
          (step.errorCode === 'login_required' && !step.retryable)
        )
          return { verified: false };
      }
      return { verified: !step.accountFingerprint };
    },
    verifyPostCondition: async (step) => ({
      status:
        step.receipt?.outcome === 'running' && step.retryable && !step.pluginId
          ? 'not_done'
          : 'unknown',
    }),
  });
  assertCurrent(env);
  return result;
}

export function removeWorkflow(dir: string, id: string) {
  const state = listWorkflowState(dir);
  if (state.workflows.some((item) => item.id === id)) deleteWorkflowRecord(dir, id);
  else getDefinition(dir, id);
  forgetDefinition(dir, id);
}

export async function dispatchWorkflow(
  command: ParsedCommand,
  signal: AbortSignal,
  input: unknown,
  context: { currentProfile: () => string | undefined; dispatch: Dispatch; homeDir?: string },
): Promise<CallToolResult> {
  const profile = context.currentProfile();
  if (!profile)
    throw new CommandError('Connect a browser profile to run workflows.', 'profile_required');
  const dir = profileHome(context.homeDir ?? browserPawHome(), profile);
  const env: Environment = {
    dir,
    current: () => profile === context.currentProfile(),
    canRead: () => true,
    dispatch: context.dispatch,
    signal,
    homeDir: context.homeDir,
  };
  const reply = (data: Record<string, unknown>): CallToolResult => ({
    content: [],
    structuredContent: data,
  });
  const state = () => visibleWorkflowState(dir, env.canRead);
  if (command.name === 'workflow list') {
    argumentCount(command, 0);
    return reply({ ...state(), definitions: listDefinitions(dir) });
  }
  argumentCount(command, 1, command.name === 'workflow run' ? Infinity : 1);
  if (command.name === 'workflow save') return reply({ definition: saveDefinition(dir, input) });
  const id = workflowId(command.operands[0]);
  if (command.name === 'workflow rollback') return reply(rollbackDefinition(dir, id));
  if (command.name === 'workflow rm') {
    removeWorkflow(dir, id);
    return reply({ removed: id });
  }
  const previous = listWorkflowState(dir).workflows.find((item) => item.id === id);
  if (command.name === 'workflow status') {
    const definition = getDefinition(dir, id);
    return reply({
      definitionVersion: definition.version,
      workflow: state().workflows.find((item) => item.id === id) ?? null,
    });
  }
  if (command.name === 'workflow cancel') {
    if (!previous) throw new CommandError('Workflow not found.', 'workflow_not_found');
    if (!previous.cancelledAt && previous.status !== 'completed') cancelWorkflowRun(dir, id);
    return reply({ workflow: state().workflows.find((item) => item.id === id) });
  }
  if (command.name === 'workflow run') {
    const fresh = command.options['new-run'] === true;
    if (
      fresh &&
      previous &&
      (isWorkflowRunning(dir, id) || (!previous.cancelledAt && previous.status !== 'completed'))
    )
      throw new CommandError('Cancel the current run before replacing it.', 'workflow_busy');
    const definition = getDefinition(dir, id, fresh ? undefined : previous?.definitionVersion);
    const values = bindWorkflowInputs(definition, command.operands.slice(1));
    if (previous && !fresh) {
      if (workflowFingerprint(values) !== workflowFingerprint(previous.inputValues ?? {}))
        throw new CommandError(
          'Use --new-run for different inputs after completing or cancelling the current run.',
          'workflow_inputs_changed',
        );
    } else {
      const steps = definition.steps.map((action) => {
        const step = makeStepView(action);
        if (step.pluginId) step.pluginVersion = pluginForStep(step, context.homeDir)?.version;
        return step;
      });
      const scopes = Array.from(new Set(steps.flatMap((step) => step.requiredScopes ?? [])));
      const changed =
        previous &&
        steps.some(
          (step) =>
            !previous.steps.some(
              (old) =>
                old.site === step.site &&
                old.pluginId === step.pluginId &&
                old.pluginVersion === step.pluginVersion &&
                old.kind === step.kind &&
                step.requiredScopes?.every((scope) => old.requiredScopes?.includes(scope)),
            ),
        );
      if (changed && !command.options['approve-changes'])
        throw new CommandError(
          'Review the new sites and permissions. Use --approve-changes to approve this run.',
          'workflow_approval_required',
        );
      if (steps.some((step) => step.billingRequired) && !command.options['approve-billing'])
        throw new CommandError(
          'The workflow may incur charges. Explicit approval is required.',
          'billing_authorization_required',
        );
      upsertWorkflow(dir, {
        id,
        name: definition.name,
        origin: definition.origin,
        definitionVersion: definition.version,
        inputs: definition.inputs,
        inputValues: values,
        outputs: definition.outputs,
        runId: 'run-' + randomUUID(),
        grantedScopes: scopes,
        billingApproved: command.options['approve-billing'] === true,
        steps,
      });
    }
  }
  if (
    previous &&
    !previous.cancelledAt &&
    previous.status !== 'completed' &&
    command.options['approve-changes'] === true
  ) {
    const approved = new Map<string, string>();
    for (const step of previous.steps) {
      if (!step.pluginId || step.attempts) continue;
      const current = pluginForStep(step, context.homeDir);
      if (current && current.version !== step.pluginVersion) approved.set(step.id, current.version);
    }
    if (approved.size) approveInstalledPlugins(dir, id, approved);
  }
  const result = await continueWorkflow(env, id);
  return reply({
    workflow: state().workflows.find((item) => item.id === id),
    executedSteps: result.executedSteps,
    skippedVerifiedSteps: result.skippedVerifiedSteps,
    duplicateLocked: result.duplicateLocked === true,
  });
}
