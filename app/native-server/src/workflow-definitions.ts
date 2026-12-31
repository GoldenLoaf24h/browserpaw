import { createHash } from 'node:crypto';
import * as path from 'node:path';
import type {
  GatewayPermissionScope,
  WorkflowInputSpec,
  WorkflowStepView,
} from 'chrome-mcp-shared';
import { atomicWrite, ensureDirectory, MAX_JSON_FILE_BYTES, readJson } from './cli-files';
import { CommandError } from './command-utils';
import { parseRecipeKeyValues } from './learned-recipes';
import { validateWorkflowDag } from './workflow-engine';
import { listWorkflowState } from './workflow-store';

type Literal = string | number | boolean;
type Binding =
  Literal | { input: string } | { output: string; field: 'url' | 'title' | 'count'; index: number };
export interface WorkflowAction {
  id: string;
  action: 'webfetch' | 'websearch' | 'plugin' | 'merge';
  label: string;
  site?: string;
  pluginId?: string;
  kind?: 'recipe' | 'skill';
  args: Record<string, Binding>;
  dependsOn: string[];
  verify: { minItems: number; contains?: string; url?: string };
  retryable: boolean;
  billingRequired: boolean;
}
export interface WorkflowDefinition {
  id: string;
  name: string;
  version: number;
  inputs: Record<string, WorkflowInputSpec>;
  steps: WorkflowAction[];
  outputs: string[];
  origin: 'custom' | 'agent_learned';
}
interface LibraryEntry {
  current: number;
  previous?: number;
  versions: WorkflowDefinition[];
}
type Library = Record<string, LibraryEntry>;

export function workflowFingerprint(value: unknown) {
  const canonical = JSON.stringify(value, (_key, item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(
      Object.entries(item).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
    );
  });
  return createHash('sha256').update(canonical).digest('hex').slice(0, 32);
}
function fail(reason: string): never {
  throw new CommandError(reason, 'invalid_workflow');
}
function record(value: unknown, keys?: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    fail('Expected a workflow object.');
  if (keys && Object.keys(value).some((key) => !keys.includes(key)))
    fail(
      'Unexpected workflow field. Receipts, permissions and execution state belong to the Host.',
    );
  return value as Record<string, unknown>;
}
export function workflowId(value: unknown) {
  if (
    typeof value !== 'string' ||
    !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(value) ||
    Object.prototype.hasOwnProperty.call(Object.prototype, value)
  )
    fail('Use a short workflow identifier with letters, numbers, underscores or hyphens.');
  return value;
}
function hasControlChar(value: string) {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) <= 0x1f) return true;
  }
  return false;
}
function label(value: unknown, max = 80) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || hasControlChar(value))
    fail('Invalid or empty workflow text.');
  return value.trim();
}
function identifierList(value: unknown) {
  if (!Array.isArray(value) || value.length > 30) fail('Use up to 30 step identifiers.');
  const ids = value.map(workflowId);
  if (new Set(ids).size !== ids.length) fail('Repeated step identifier.');
  return ids;
}
function literal(value: unknown): Literal {
  if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)))
    return value;
  const text = label(value, 4096);
  if (
    /(?:bearer\s+|(?:api[_-]?key|password|cookie|access[_-]?token|session[_-]?id|secret)\s*[:=])/i.test(
      text,
    )
  )
    fail('Credentials cannot be workflow inputs.');
  if (/^https?:\/\//i.test(text)) publicUrl(text);
  return text;
}
export function publicUrl(value: string) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return fail('Invalid workflow URL.');
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    Array.from(url.searchParams.keys()).some((key) =>
      /(?:token|session|cookie|secret|passw|key|sig(?:nature)?$|auth|credential)/i.test(key),
    )
  )
    fail('Use a public HTTP(S) URL without credentials or signed parameters.');
  return url;
}
function hostname(value: unknown) {
  const site = label(value, 120).toLowerCase();
  if (
    !/^[a-z0-9.-]+$/.test(site) ||
    site.split('.').some((part) => !part || part.startsWith('-') || part.endsWith('-')) ||
    publicUrl('https://' + site).hostname !== site
  )
    fail('Use a single hostname for a step site.');
  return site;
}
function flag(value: unknown, fallback: boolean) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') fail('Expected a boolean option.');
  return value;
}
function indexValue(value: unknown, min: number, max: number) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
    fail('Invalid workflow item count or index.');
  return value;
}
function binding(value: unknown, inputs: WorkflowDefinition['inputs'], deps: string[]): Binding {
  if (typeof value !== 'object') return literal(value);
  const spec = record(value);
  if ('input' in spec) {
    record(spec, ['input']);
    const input = workflowId(spec.input);
    if (!Object.prototype.hasOwnProperty.call(inputs, input))
      fail('Reference to an undeclared input.');
    return { input };
  }
  record(spec, ['output', 'field', 'index']);
  const output = workflowId(spec.output);
  if (!deps.includes(output)) fail('Output references must name a direct dependency.');
  const field = spec.field;
  if (field !== 'url' && field !== 'title' && field !== 'count')
    fail('Only verified URL, title or count outputs can be used.');
  return { output, field, index: indexValue(spec.index ?? 0, 0, 99) };
}
export function makeStepView(step: WorkflowAction): WorkflowStepView {
  const requiredScopes: GatewayPermissionScope[] =
    step.action === 'merge'
      ? []
      : [
          step.action === 'plugin'
            ? 'plugins'
            : step.action === 'websearch'
              ? 'search'
              : 'webfetch',
        ];
  return {
    id: step.id,
    label: step.label,
    site: step.site,
    kind: step.kind,
    pluginId: step.pluginId,
    dependsOn: step.dependsOn,
    status: 'pending',
    executionState: 'pending',
    retryable: step.retryable,
    requiredScopes,
    billingRequired: step.billingRequired,
    verifyCondition: JSON.stringify(step.verify),
    outputKey: step.id,
    ...(step.action === 'plugin' ? { exclusiveKey: 'site:' + step.site } : {}),
  };
}
export function parseWorkflowDefinition(
  value: unknown,
): Omit<WorkflowDefinition, 'version' | 'origin'> {
  const raw = record(value, ['id', 'name', 'inputs', 'steps', 'outputs']);
  const id = workflowId(raw.id);
  const name = label(raw.name);
  const inputs: WorkflowDefinition['inputs'] = {};
  for (const [key, entry] of Object.entries(record(raw.inputs ?? {}))) {
    if (/password|token|cookie|secret|api[_-]?key/i.test(key))
      fail('Use the credential manager for secrets.');
    const spec = record(entry, ['type', 'required', 'defaultValue', 'description']);
    const type = spec.type;
    if (
      type !== 'url' &&
      type !== 'string' &&
      type !== 'number' &&
      type !== 'boolean' &&
      type !== 'integer'
    )
      fail('Unsupported workflow input type.');
    inputs[workflowId(key)] = {
      type,
      required: flag(spec.required, true),
      ...(spec.description !== undefined ? { description: label(spec.description, 200) } : {}),
      ...(spec.defaultValue !== undefined ? { defaultValue: literal(spec.defaultValue) } : {}),
    };
  }
  if (!Array.isArray(raw.steps) || !raw.steps.length || raw.steps.length > 30)
    fail('Supply 1 to 30 steps.');
  const steps = raw.steps.map((entry): WorkflowAction => {
    const step = record(entry, [
      'id',
      'label',
      'action',
      'site',
      'pluginId',
      'kind',
      'args',
      'dependsOn',
      'verify',
      'retryable',
      'billingRequired',
    ]);
    const stepId = workflowId(step.id);
    const action = step.action;
    if (
      action !== 'webfetch' &&
      action !== 'websearch' &&
      action !== 'merge' &&
      action !== 'plugin'
    )
      fail('Use websearch, webfetch, plugin or merge.');
    const dependsOn = identifierList(step.dependsOn ?? []);
    const args: WorkflowAction['args'] = {};
    const fields =
      action === 'websearch'
        ? ['query', 'limit']
        : action === 'webfetch'
          ? ['url']
          : action === 'merge'
            ? []
            : undefined;
    for (const [key, arg] of Object.entries(record(step.args ?? {}, fields))) {
      if (/password|token|cookie|secret|api[_-]?key/i.test(key))
        fail('Credentials cannot be workflow arguments.');
      args[workflowId(key)] = binding(arg, inputs, dependsOn);
    }
    if (action === 'merge' && !dependsOn.length) fail('Merge needs at least one dependency.');
    if (action === 'websearch' && args.query === undefined) fail('Search requires a query.');
    if (action === 'websearch' && args.limit !== undefined && typeof args.limit !== 'object')
      indexValue(args.limit, 1, 20);
    if (action === 'webfetch' && args.url === undefined) fail('Fetch requires a URL.');
    const staticHost =
      action === 'webfetch' && typeof args.url === 'string'
        ? publicUrl(args.url).hostname
        : undefined;
    const site = step.site === undefined ? staticHost : hostname(step.site);
    if (staticHost && staticHost !== site) fail('URL must match the workflow step site.');
    if ((action === 'webfetch' || action === 'plugin') && !site)
      fail('Declare a site for dynamic URLs and plugin actions.');
    if (
      action === 'plugin' &&
      ((step.kind !== 'skill' && step.kind !== 'recipe') ||
        typeof step.pluginId !== 'string' ||
        !/^[a-z][a-z0-9-]{0,79}$/.test(step.pluginId))
    )
      fail('Bind the plugin by kind and ID.');
    if (action !== 'plugin' && (step.pluginId !== undefined || step.kind !== undefined))
      fail('Only plugin actions take a kind and pluginId.');
    const verify = record(step.verify ?? {}, ['minItems', 'contains', 'url']);
    return {
      id: stepId,
      label: label(step.label ?? stepId),
      action,
      site,
      args,
      dependsOn,
      ...(action === 'plugin'
        ? { pluginId: step.pluginId as string, kind: step.kind as 'skill' | 'recipe' }
        : {}),
      retryable: flag(step.retryable, action !== 'plugin'),
      billingRequired: flag(step.billingRequired, false),
      verify: {
        minItems: indexValue(verify.minItems ?? 1, 1, 100),
        ...(verify.contains !== undefined ? { contains: label(verify.contains, 120) } : {}),
        ...(verify.url !== undefined ? { url: publicUrl(label(verify.url, 512)).href } : {}),
      },
    };
  });
  const dag = validateWorkflowDag(
    steps.map(makeStepView),
    Object.fromEntries(
      Object.entries(inputs).map(([key, spec]) => [key, { ...spec, required: false }]),
    ),
  );
  if (!dag.ok) throw new CommandError(dag.message, dag.code);
  const outputs = identifierList(
    raw.outputs ??
      steps
        .filter((step) => !steps.some((other) => other.dependsOn.includes(step.id)))
        .map((step) => step.id),
  );
  if (!outputs.length || outputs.some((out) => !steps.some((step) => step.id === out)))
    fail('Declare existing workflow output steps.');
  return { id, name, steps, inputs, outputs };
}
export function bindWorkflowInputs(definition: WorkflowDefinition, operands: string[]) {
  const values: Record<string, Literal> = {};
  const args = parseRecipeKeyValues(operands);
  if (Object.keys(args).length !== operands.length) fail('Supply each input once.');
  for (const [key, value] of Object.entries(args)) {
    if (!Object.prototype.hasOwnProperty.call(definition.inputs, key))
      fail('Undeclared workflow input.');
    const spec = definition.inputs[key];
    values[key] = literal(
      spec.type === 'boolean'
        ? value === 'true' || value === 'false'
          ? value === 'true'
          : value
        : ['integer', 'number'].includes(spec.type) && value.trim()
          ? Number(value)
          : value,
    );
  }
  for (const [key, spec] of Object.entries(definition.inputs))
    if (!(key in values) && spec.defaultValue !== undefined) values[key] = spec.defaultValue;
  const check = validateWorkflowDag(definition.steps.map(makeStepView), definition.inputs, values);
  if (!check.ok) throw new CommandError(check.message, check.code);
  return values;
}
function libraryFile(dir: string) {
  return path.join(dir, 'workflow-definitions.json');
}
function saveLibrary(dir: string, doc: Library) {
  const data = JSON.stringify(doc);
  if (Buffer.byteLength(data) > MAX_JSON_FILE_BYTES)
    fail('Workflow definition storage is full. Remove unused definitions first.');
  ensureDirectory(dir);
  atomicWrite(libraryFile(dir), data);
}
function library(dir: string): Library {
  return readJson<Library>(libraryFile(dir)) ?? {};
}
export function currentDefinitions(dir: string) {
  return Object.values(library(dir))
    .map((entry) => entry.versions.find((item) => item.version === entry.current))
    .filter((item): item is WorkflowDefinition => Boolean(item));
}
export function listDefinitions(dir: string) {
  return Object.values(library(dir)).map((entry) => {
    const current = entry.versions.find((def) => def.version === entry.current)!;
    return {
      id: current.id,
      name: current.name,
      version: entry.current,
      previousVersion: entry.previous,
      inputs: current.inputs,
      outputs: current.outputs,
    };
  });
}
export function getDefinition(dir: string, id: string, version?: number) {
  const entry = library(dir)[workflowId(id)];
  const definition = entry?.versions.find((item) => item.version === (version ?? entry.current));
  if (!definition)
    throw new CommandError(
      'Save a workflow definition before starting or resuming it.',
      'workflow_definition_missing',
    );
  return definition;
}
export function saveDefinition(
  dir: string,
  value: unknown,
  origin: WorkflowDefinition['origin'] = 'custom',
) {
  const parsed = parseWorkflowDefinition(value);
  const doc = library(dir);
  const entry = doc[parsed.id];
  if (!entry && Object.keys(doc).length >= 100)
    fail('Remove another workflow before saving a new one.');
  const version = Math.max(0, ...(entry?.versions.map((item) => item.version) ?? [])) + 1;
  const definition = { ...parsed, version, origin };
  const pinnedVersion = listWorkflowState(dir).workflows.find(
    (item) => item.id === parsed.id,
  )?.definitionVersion;
  const versions = (entry?.versions ?? []).filter(
    (item) => item.version === entry.current || item.version === pinnedVersion,
  );
  doc[parsed.id] = {
    current: version,
    previous: entry?.current,
    versions: [...versions, definition],
  };
  saveLibrary(dir, doc);
  return {
    id: parsed.id,
    name: parsed.name,
    version,
    outputs: parsed.outputs,
    steps: parsed.steps.map(makeStepView),
  };
}
export function rollbackDefinition(dir: string, id: string) {
  const doc = library(dir);
  const entry = doc[workflowId(id)];
  if (!entry?.previous) fail('No prior definition is available.');
  [entry.current, entry.previous] = [entry.previous, entry.current];
  saveLibrary(dir, doc);
  return { id, version: entry.current };
}
export function forgetDefinition(dir: string, id: string) {
  const doc = library(dir);
  delete doc[workflowId(id)];
  saveLibrary(dir, doc);
}
