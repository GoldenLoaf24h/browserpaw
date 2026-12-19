import { randomUUID, createHash } from 'node:crypto';
import { access, readFile, copyFile, lstat, open } from 'node:fs/promises';
import { constants, lstatSync, readFileSync, statSync } from 'node:fs';
import { Agent as HttpAgent, request as httpRequest } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  COMMANDS,
  commandHelp,
  commandContext,
  searchCommands,
  isProfileCommand,
  parseCommand,
  CHROME_WEB_STORE_EXTENSION_ID,
  EDGE_ADDONS_EXTENSION_ID,
  CLI_CLIENT_CAPABILITIES,
  CLI_HOST_CAPABILITIES,
  CLI_HOST_PROTOCOL_RANGE,
  CURRENT_VERSION,
  DEFAULT_SERVER_PORT,
  EXTENSION_RELEASE_ASSET,
  GITHUB_REPO_URL,
  LATEST_EXTENSION_VERSION,
  LEGACY_HOST_CLI_CAPABILITIES,
  MIN_COMPATIBLE_EXTENSION_VERSION,
  extensionReleaseAssetUrl,
  formatProtocolRangeHeader,
  hasCapability,
  isCompatibleExtensionVersion,
  isCompatibleLegacyHostVersion,
  isNewerVersion,
  negotiateProtocol,
  summarizeNegotiation,
  truncateTextToBytes,
} from 'chrome-mcp-shared';
import type { ParsedCommand, ProtocolNegotiationResult } from 'chrome-mcp-shared';
import { checkForCliUpdate, maybeDelegateToManagedCli } from './cli-update';
import { readBridgeToken } from './server/token';
import { pruneOutput } from './output-retention';
import { CommandError, isOfflineRecipeCommand } from './command-utils';
import { isFailureData } from './command-result';
import {
  isDiagnosticCommand,
  protectDiagnosticResult,
  redactDiagnosticText,
} from './diagnostic-redaction';
import { appendEventLog } from './event-log';
import { assertNoLinks, atomicWrite, ensureDirectory } from './cli-files';
import type { CallToolResult } from 'chrome-mcp-shared';

export const CLIENT_LOCAL_COMMANDS: ReadonlySet<string> = new Set([
  'help',
  'search',
  'route',
  'setup',
  'uninstall',
  'doctor',
  'status',
  'recipe list',
  'recipe find',
  'recipe show',
  ...Object.keys(COMMANDS).filter((name) => name.startsWith('context learn ')),
]);

type Fields = Record<string, unknown>;
type Block = { type: string; text?: string; data?: string; mimeType?: string };
type BackendResult = { content?: Block[]; structuredContent?: Fields; isError?: boolean };
type BuildDirectorySource =
  'explicit' | 'environment' | 'workspace' | 'managed' | 'chrome-web-store' | 'edge-addons';
const MAX_COMMAND_INPUT_BYTES = 8 * 1024 * 1024;
const disconnectedCodes = new Set([
  'extension_disconnected',
  'extension_not_connected',
  'bridge_disconnected',
  'host_unavailable',
  'protocol_incompatible',
  'protocol_invalid',
]);
const outputRoot = () =>
  resolve(process.env.BROWSERPAW_HOME || join(homedir(), '.browserpaw'), 'out');

function isFields(value: unknown): value is Fields {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const DIALOG_BLOCK_SIGNAL =
  /dialog_open|interruptedByDialog|pendingDialog|requiresDialogAction|blocked by a browser dialog|native dialog|open\b.*\bdialog/i;
const STALE_REF_SIGNAL =
  /stale_ref|target_not_found|element_not_found|not found in the latest snapshot|not found in active DOM index map/i;

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function inferCommandNameFromArgv(argv: readonly string[]): string | undefined {
  const positional: string[] = [];
  for (const arg of argv) {
    if (!arg || arg.startsWith('-')) break;
    positional.push(arg);
    if (positional.length === 3) break;
  }
  for (let length = positional.length; length >= 1; length--) {
    const candidate = positional.slice(0, length).join(' ');
    if (Object.prototype.hasOwnProperty.call(COMMANDS, candidate)) return candidate;
  }
  return undefined;
}

export function buildFailureHint(
  code: number,
  errorCode: string,
  message: string,
  commandName: string | undefined,
  data: unknown,
): string | undefined {
  const fields = isFields(data) ? data : undefined;
  const errorFields = isFields(fields?.error) ? fields.error : undefined;
  const supplied = nonEmptyString(fields?.hint) ?? nonEmptyString(errorFields?.hint);
  if (supplied) return supplied;
  if (code === 4) return 'Observe the page or check task status before acting again.';
  if (code === 3 && commandName !== 'status')
    return 'Run browserpaw status and check the BrowserPaw extension.';
  if (code === 2) {
    if (/Run browserpaw help\b/i.test(message)) return undefined;
    return commandName && Object.prototype.hasOwnProperty.call(COMMANDS, commandName)
      ? `Run browserpaw help ${commandName} to check usage and options.`
      : 'Run browserpaw help to see available commands.';
  }
  if (code !== 1) return undefined;

  const escalation = isFields(fields?.escalation) ? fields.escalation : undefined;
  const suggestedCommand = nonEmptyString(escalation?.suggestedCommand);
  if (suggestedCommand) return `Try: ${suggestedCommand}`;

  const interaction = isFields(fields?.interaction) ? fields.interaction : undefined;
  const execution = isFields(interaction?.execution) ? interaction.execution : undefined;
  const signals = [
    errorCode,
    nonEmptyString(fields?.code),
    nonEmptyString(fields?.interruptedReason),
    nonEmptyString(fields?.error),
    nonEmptyString(fields?.message),
    nonEmptyString(execution?.reason),
    fields?.requiresDialogAction === true ? 'requiresDialogAction' : undefined,
    message,
  ].filter((value): value is string => Boolean(value));

  if (signals.some((signal) => DIALOG_BLOCK_SIGNAL.test(signal)))
    return 'Handle the blocking browser dialog with browserpaw dialog accept or browserpaw dialog dismiss, then retry.';
  if (signals.some((signal) => /screenshot_page_unstable/i.test(signal)))
    return 'Wait for animations or layout changes to settle, or retry without --full.';
  if (signals.some((signal) => STALE_REF_SIGNAL.test(signal)))
    return 'Run browserpaw observe to refresh element refs, then retry.';
  return undefined;
}

export function extractReceiptTaskId(
  command: ParsedCommand | undefined,
  data: unknown,
): string | undefined {
  const optionTask = command?.options.task;
  if (typeof optionTask === 'string' && optionTask.trim()) return optionTask;
  if (!isFields(data)) return undefined;
  const dataTaskId = data.taskId;
  if (typeof dataTaskId === 'string' && dataTaskId.trim()) return dataTaskId;
  const task = isFields(data.task) ? data.task : undefined;
  return typeof task?.id === 'string' && task.id.trim() ? task.id : undefined;
}

function buildId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[a-z0-9._-]{1,128}$/i.test(value) ? value : undefined;
}

async function readBuildMetadata(path: string): Promise<Fields | undefined> {
  if (process.platform === 'win32' && path.startsWith('\\\\') && !/^\\\\\?\\[a-z]:\\/i.test(path))
    throw new Error('Build metadata must be stored on a local drive.');
  assertNoLinks(path);
  const metadata = lstatSync(path, { throwIfNoEntry: false });
  if (!metadata) return undefined;
  if (!metadata.isFile() || metadata.size > 256 * 1024)
    throw new Error('Invalid build metadata file.');
  const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
  if (!isFields(parsed)) throw new Error('Invalid build metadata object.');
  return parsed;
}

async function resolveBuildDirectory(explicit?: string): Promise<{
  comparedDir: string;
  dirSource: BuildDirectorySource;
  workspaceWarning?: string;
}> {
  if (explicit) return { comparedDir: resolve(explicit), dirSource: 'explicit' };
  const environment = process.env.BROWSERPAW_EXTENSION_SYNC_DIR?.trim();
  if (environment) return { comparedDir: resolve(environment), dirSource: 'environment' };

  let workspaceWarning: string | undefined;
  for (let current = process.cwd(); ; current = dirname(current)) {
    let gitMarker;
    try {
      gitMarker = lstatSync(join(current, '.git'), { throwIfNoEntry: false });
    } catch {
      break;
    }
    if (gitMarker?.isFile() || gitMarker?.isDirectory()) {
      try {
        const config = await readBuildMetadata(join(current, 'browserpaw.local.json'));
        const syncDirectory = config?.extensionSyncDir;
        if (
          typeof syncDirectory === 'string' &&
          syncDirectory.trim() &&
          syncDirectory.length <= 4096
        )
          return { comparedDir: resolve(current, syncDirectory.trim()), dirSource: 'workspace' };
        if (config) throw new Error('Missing extensionSyncDir.');
      } catch {
        workspaceWarning = 'Could not read workspace extensionSyncDir. Pass --extension-dir DIR.';
      }
      break;
    }
    if (dirname(current) === current) break;
  }
  return {
    comparedDir: resolve(outputRoot(), '..', 'extension'),
    dirSource: 'managed',
    workspaceWarning,
  };
}

async function compareExtensionBuild(explicit: string | undefined, extension?: Fields) {
  const actualBuildId = buildId(extension?.buildId);
  const environment = process.env.BROWSERPAW_EXTENSION_SYNC_DIR?.trim();
  if (!explicit && !environment && extension?.extensionId === CHROME_WEB_STORE_EXTENSION_ID) {
    return {
      dirSource: 'chrome-web-store' as const,
      ...(actualBuildId ? { actualBuildId } : {}),
      buildMismatch: false,
      buildComparison: 'store' as const,
    };
  }
  if (!explicit && !environment && extension?.extensionId === EDGE_ADDONS_EXTENSION_ID) {
    return {
      dirSource: 'edge-addons' as const,
      ...(actualBuildId ? { actualBuildId } : {}),
      buildMismatch: false,
      buildComparison: 'store' as const,
    };
  }
  const { comparedDir, dirSource, workspaceWarning } = await resolveBuildDirectory(explicit);
  const diagnostics = { comparedDir, dirSource, ...(actualBuildId ? { actualBuildId } : {}) };
  const unavailable = (buildWarning: string, expectedBuildId?: string) => ({
    ...diagnostics,
    buildComparison: 'unavailable' as const,
    ...(expectedBuildId ? { expectedBuildId } : {}),
    buildWarning: [workspaceWarning, buildWarning].filter(Boolean).join(' '),
  });

  try {
    const manifest = await readBuildMetadata(join(comparedDir, 'manifest.json'));
    if (!manifest)
      return unavailable(
        'No extension manifest in the comparison directory. Pass --extension-dir DIR.',
      );
    if (manifest.version !== extension?.manifestVersion)
      return unavailable(
        'Comparison directory has a different extension version. Pass --extension-dir DIR for the running build.',
      );

    const provenance = await readBuildMetadata(join(comparedDir, 'browserpaw-build.json'));
    const expectedBuildId = buildId(provenance?.buildId);
    if (!expectedBuildId)
      return unavailable(
        'Comparison directory does not have a valid build ID. Pass --extension-dir DIR with build metadata.',
      );
    if (!actualBuildId)
      return unavailable(
        'The running extension did not report a build ID. Check its build metadata in Chrome.',
        expectedBuildId,
      );

    const buildMismatch = expectedBuildId !== actualBuildId;
    const buildWarning = [
      workspaceWarning,
      buildMismatch &&
        'In chrome://extensions, confirm the loaded directory matches comparedDir before reloading. Otherwise pass --extension-dir DIR for the loaded extension.',
    ]
      .filter(Boolean)
      .join(' ');
    return {
      ...diagnostics,
      expectedBuildId,
      buildMismatch,
      buildComparison: buildMismatch ? ('mismatch' as const) : ('match' as const),
      ...(buildWarning ? { buildWarning } : {}),
    };
  } catch {
    return unavailable(
      'Could not read local extension build metadata. Check the comparison directory or pass --extension-dir DIR.',
    );
  }
}

export function resultData(result: BackendResult): Fields | undefined {
  if (result.structuredContent) return result.structuredContent;
  for (const block of result.content ?? []) {
    if (block.type !== 'text' || typeof block.text !== 'string' || !block.text.startsWith('{'))
      continue;
    try {
      const data: unknown = JSON.parse(block.text);
      if (data && typeof data === 'object' && !Array.isArray(data)) return data as Fields;
    } catch {
      continue;
    }
  }
}

const HOST_DISCOVERY_LIMIT = 4096;
const HOST_IDENTITY_ERROR = 'BrowserPaw host identity check failed.';

class ProtocolNegotiationError extends Error {
  readonly code: string;
  readonly hint?: string;
  readonly negotiation: ProtocolNegotiationResult;

  constructor(negotiation: ProtocolNegotiationResult) {
    super(
      negotiation.errorMessage ??
        'BrowserPaw CLI and Native Host do not share a compatible protocol version.',
    );
    this.name = 'ProtocolNegotiationError';
    this.code = negotiation.errorCode ?? 'protocol_incompatible';
    this.hint = negotiation.hint;
    this.negotiation = negotiation;
  }
}

type HostDiscovery = {
  port: number;
  instanceId?: string;
  pid?: number;
  version?: string;
  buildFingerprint?: string;
};

// Per-process caches. A CLI invocation is short-lived, so these only save work
// inside one command; they also stop us from re-reading host.json or re-hashing
// host.cjs on every requestHost/ensureHostMatchesCliVersion call.
let hostDiscoveryCache: HostDiscovery | undefined;
let verifiedHostKey: string | undefined;
let cliHostNegotiationCache: ProtocolNegotiationResult | undefined;
let loopbackAgent: HttpAgent | undefined;
const fingerprintCache = new Map<string, string | undefined>();

function getLoopbackAgent(): HttpAgent {
  if (!loopbackAgent) {
    loopbackAgent = new HttpAgent({ keepAlive: true, maxSockets: 2 });
  }
  return loopbackAgent;
}

function closeLoopbackAgent(): void {
  if (loopbackAgent) {
    loopbackAgent.destroy();
    loopbackAgent = undefined;
  }
}

export function __resetHostCachesForTests(): void {
  hostDiscoveryCache = undefined;
  verifiedHostKey = undefined;
  cliHostNegotiationCache = undefined;
  fingerprintCache.clear();
  closeLoopbackAgent();
}

export function getNegotiatedCliHostProtocol(): ProtocolNegotiationResult | undefined {
  return cliHostNegotiationCache;
}

export function hasCliHostCapability(capability: string): boolean {
  if (!cliHostNegotiationCache) return LEGACY_HOST_CLI_CAPABILITIES.includes(capability);
  return hasCapability(cliHostNegotiationCache, capability);
}

/**
 * Read host.json defensively: reject symlinks and oversized files, and treat
 * corrupt JSON or an invalid shape as "no discovery file" so a bad file cannot
 * crash every CLI command. The token is only ever sent after /ping proves the
 * peer is the BrowserPaw Native Host we expect.
 */
export function readHostDiscovery(): HostDiscovery | undefined {
  if (hostDiscoveryCache) return hostDiscoveryCache;
  const path = resolve(outputRoot(), '..', 'host.json');
  let info;
  try {
    info = lstatSync(path, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
  if (!info || info.isSymbolicLink() || !info.isFile() || info.size > HOST_DISCOVERY_LIMIT)
    return undefined;
  let configuration: Fields;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!isFields(parsed)) return undefined;
    configuration = parsed;
  } catch {
    return undefined;
  }
  const port = Number(configuration.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  const instanceId =
    typeof configuration.instanceId === 'string' ? configuration.instanceId : undefined;
  const pid =
    typeof configuration.pid === 'number' && Number.isInteger(configuration.pid)
      ? configuration.pid
      : undefined;
  hostDiscoveryCache = {
    port,
    ...(instanceId ? { instanceId } : {}),
    ...(pid ? { pid } : {}),
    ...(typeof configuration.version === 'string' ? { version: configuration.version } : {}),
    ...(typeof configuration.buildFingerprint === 'string'
      ? { buildFingerprint: configuration.buildFingerprint }
      : {}),
  };
  return hostDiscoveryCache;
}

function resolveHostPort(): number {
  const port = Number(
    process.env.BROWSERPAW_PORT || readHostDiscovery()?.port || DEFAULT_SERVER_PORT,
  );
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('Invalid BROWSERPAW_PORT.');
  return port;
}

export interface HostHttpResponse {
  ok: boolean;
  status: number;
  json<T = unknown>(): Promise<T>;
  text(): Promise<string>;
  body: {
    cancel(): Promise<void>;
  };
}

function requestLoopback(
  port: number,
  path: string,
  options: {
    method: 'GET' | 'POST';
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
    keepAlive?: boolean;
  },
): Promise<HostHttpResponse> {
  return new Promise((resolveResponse, rejectResponse) => {
    let settled = false;
    const settleError = (error: unknown) => {
      if (settled) return;
      settled = true;
      rejectResponse(error);
    };
    const payload = options.body !== undefined ? Buffer.from(options.body, 'utf8') : undefined;
    const agent = options.keepAlive ? getLoopbackAgent() : (loopbackAgent ?? false);
    const connection = options.keepAlive ? 'keep-alive' : 'close';
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method: options.method,
        agent,
        headers: {
          connection,
          ...(options.headers ?? {}),
          ...(payload !== undefined ? { 'content-length': String(payload.length) } : {}),
        },
        signal: options.signal,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          settleError(new Error('Unexpected redirect from local BrowserPaw host.'));
          return;
        }
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        });
        res.on('error', settleError);
        res.on('end', () => {
          if (settled) return;
          settled = true;
          const raw = Buffer.concat(chunks).toString('utf8');
          resolveResponse({
            ok: status >= 200 && status < 300,
            status,
            text: async () => raw,
            json: async <T = unknown>() => JSON.parse(raw) as T,
            body: { cancel: async () => undefined },
          });
        });
      },
    );
    req.on('error', settleError);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

/**
 * Prove the peer on `port` is the expected Native Host before the bridge token
 * is attached to a request. Cached per (port, instanceId, pid) so one CLI run
 * performs at most one /ping per host identity.
 *
 * Only host.json files written by a modern host carry `instanceId`. Legacy
 * host.json (port/pid only) exposes no identity we can prove, so we keep the old
 * behaviour for it instead of breaking every command while such a host runs.
 * When an `instanceId` is present we fail closed: a stale host.json whose port
 * now serves a different listener is rejected before the token is sent.
 */
async function verifyHostPeer(
  port: number,
  discovery: HostDiscovery | undefined,
  keepAlive = false,
) {
  if (!discovery?.instanceId || discovery.port !== port) return;
  const key = `${port}|${discovery.instanceId}|${discovery.pid ?? ''}`;
  if (verifiedHostKey === key) return;
  try {
    const response = await requestLoopback(port, '/ping', {
      method: 'GET',
      signal: AbortSignal.timeout(2000),
      keepAlive,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(HOST_IDENTITY_ERROR);
    }
    let info: unknown;
    try {
      info = await response.json();
    } catch {
      throw new Error(HOST_IDENTITY_ERROR);
    }
    if (!isFields(info)) throw new Error(HOST_IDENTITY_ERROR);
    if (info.service !== 'browserpaw-native-host') throw new Error(HOST_IDENTITY_ERROR);
    if (info.instanceId !== discovery.instanceId) throw new Error(HOST_IDENTITY_ERROR);
    if (discovery.pid !== undefined && info.pid !== undefined && info.pid !== discovery.pid)
      throw new Error(HOST_IDENTITY_ERROR);
    const negotiation = negotiateProtocol({
      channel: 'cli_host',
      localRange: CLI_HOST_PROTOCOL_RANGE,
      localCapabilities: CLI_CLIENT_CAPABILITIES,
      peerPayload: info,
      legacyPeerCapabilities: LEGACY_HOST_CLI_CAPABILITIES,
    });
    if (!negotiation.ok) {
      throw new ProtocolNegotiationError(negotiation);
    }
    cliHostNegotiationCache = negotiation;
    verifiedHostKey = key;
  } catch (error) {
    if (keepAlive) closeLoopbackAgent();
    throw error;
  }
}

export async function requestHost(
  route: string,
  body?: Fields,
  timeout = 360000,
  signal?: AbortSignal,
): Promise<HostHttpResponse> {
  const port = resolveHostPort();
  await verifyHostPeer(port, readHostDiscovery(), true);
  const timeLimit = AbortSignal.timeout(timeout);
  return requestLoopback(port, `/v1/${route}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      'x-browserpaw-token': readBridgeToken(),
      'x-browserpaw-protocol-range': formatProtocolRangeHeader(CLI_HOST_PROTOCOL_RANGE),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: signal ? AbortSignal.any([signal, timeLimit]) : timeLimit,
  });
}

function writeReceipt(result: Fields, json: boolean) {
  if (!json && !result.ok) {
    const error = result.error as Fields;
    console.error([error.message, error.hint].filter(Boolean).join('\n'));
    if (result.data) console.log(JSON.stringify(result.data, null, 2));
    return;
  }
  console.log(JSON.stringify(json ? result : result.data, null, json ? undefined : 2));
}

function extractGlobalFlags(argv: string[]) {
  let quiet = false;
  let progress = false;
  let terminated = false;
  const remaining: string[] = [];
  for (const token of argv) {
    if (!terminated && token === '--') {
      terminated = true;
      remaining.push(token);
      continue;
    }
    if (!terminated && token === '--quiet') {
      quiet = true;
      continue;
    }
    if (!terminated && token === '--progress') {
      progress = true;
      continue;
    }
    remaining.push(token);
  }
  return { argv: remaining, quiet, progress };
}

function writeRecipeList(command: string, data: Fields, json: boolean, requestId: string) {
  if (json) {
    writeReceipt({ ok: true, command, requestId, outcome: 'done', data }, true);
    return;
  }
  const entries = (data.workflows ?? data.matches) as Fields[];
  if (!entries.length) {
    console.log('No matching BrowserPaw workflows.');
    return;
  }
  console.log(
    [
      'ID\tSTATUS\tINPUTS\tCOMMAND',
      ...entries.map((entry) =>
        [
          entry.id,
          entry.status,
          Object.keys((entry.inputs as Fields) ?? {}).join(', ') || '-',
          entry.command,
        ].join('\t'),
      ),
    ].join('\n'),
  );
}

function writeTabsTable(data: Fields) {
  const windows = Array.isArray(data.windows) ? data.windows.filter(isFields) : undefined;
  const tabs: Fields[] | undefined = Array.isArray(data.tabs)
    ? data.tabs.filter(isFields)
    : windows?.flatMap((window) =>
        (Array.isArray(window.tabs) ? window.tabs : []).filter(isFields).map((tab) => ({
          ...tab,
          windowId: tab.windowId ?? window.windowId,
        })),
      );
  if (!tabs?.length) {
    console.log(
      !tabs && typeof data.resultPath === 'string'
        ? `Tab results were saved to ${data.resultPath}.`
        : 'No matching tabs.',
    );
    return;
  }
  const cell = (value: unknown) =>
    typeof value === 'string' || typeof value === 'number'
      ? String(value)
          .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ')
          .trim() || '-'
      : '-';
  console.log(
    [
      'WINDOW\tTAB\tACTIVE\tTITLE\tURL',
      ...tabs.map((tab): string =>
        [
          tab.windowId,
          tab.tabId,
          typeof tab.active === 'boolean' ? (tab.active ? 'yes' : 'no') : '-',
          tab.title,
          tab.url,
        ]
          .map(cell)
          .join('\t'),
      ),
      ...(data.truncated && typeof data.totalMatches === 'number'
        ? [`Showing ${tabs.length} of ${data.totalMatches} matching tabs.`]
        : []),
    ].join('\n'),
  );
}

function receiptDirectory(command: ParsedCommand, requestId: string) {
  return join(
    outputRoot(),
    typeof command.options.task === 'string' && /^[a-f0-9-]{36}$/i.test(command.options.task)
      ? command.options.task
      : 'misc',
    requestId,
  );
}

function extractHostname(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  try {
    const parsed = new URL(value.trim());
    return parsed.hostname ? parsed.hostname.toLowerCase() : undefined;
  } catch {
    return undefined;
  }
}

function telemetryMetadata(command: ParsedCommand, data: Fields | undefined): Fields {
  if (command.name === 'webfetch') {
    const domain =
      extractHostname(data?.finalUrl) ??
      extractHostname(data?.url) ??
      extractHostname(command.operands[0]);
    return domain ? { domain } : {};
  }
  if (command.name === 'websearch') {
    const metadata: Fields = {};
    if (typeof command.options.site === 'string' && command.options.site.trim()) {
      metadata.domain = command.options.site.trim().toLowerCase();
    }
    if (typeof data?.provider === 'string' && data.provider.trim()) {
      metadata.provider = data.provider.trim().toLowerCase();
    }
    return metadata;
  }
  return {};
}

function compactOverlayState(snapshot: Fields): Fields {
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

async function saveOutput(result: BackendResult, command: ParsedCommand, requestId: string) {
  const revealed =
    command.options.reveal === true && isDiagnosticCommand(command)
      ? resultData(result)
      : undefined;
  if (isDiagnosticCommand(command))
    result = protectDiagnosticResult(command, result as CallToolResult, true) as BackendResult;
  const data = resultData(result);
  const failedReceipt = result.isError === true || isFailureData(data);
  const directory = receiptDirectory(command, requestId);
  const rawPath = join(directory, 'result.json');
  const raw = JSON.stringify(result) + '\n';
  const saveRaw = () => {
    ensureDirectory(directory);
    atomicWrite(rawPath, raw);
    return rawPath;
  };
  let resultPath =
    (command.name !== 'task list' && Buffer.byteLength(raw, 'utf8') > 8000) ||
    command.name === 'screenshot' ||
    failedReceipt
      ? saveRaw()
      : undefined;
  let artifactNumber = 0;
  const references = new Map<string, Fields>();
  function save(block: Block, bytes: Buffer, stamp: string, extension: string) {
    if (references.has(stamp)) return references.get(stamp)!;
    ensureDirectory(directory);
    const path = join(directory, `item-${++artifactNumber}${extension}`);
    atomicWrite(path, bytes);
    const reference = {
      type: 'artifact_ref',
      originalType: block.type,
      path,
      mimeType: block.mimeType,
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
    references.set(stamp, reference);
    return reference;
  }
  function discover(blocks: readonly Block[] | undefined) {
    for (const block of blocks ?? []) {
      const resource = block as Block & { resource?: { mimeType?: string; blob?: string } };
      const data =
        block.type === 'image' || block.type === 'audio'
          ? block.data
          : block.type === 'resource'
            ? resource.resource?.blob
            : undefined;
      if (typeof data !== 'string') continue;
      const mimeType = block.mimeType ?? resource.resource?.mimeType;
      if (typeof mimeType !== 'string') continue;
      const mediaType = mimeType.split(';', 1)[0].trim().toLowerCase();
      const isJsonResource = block.type === 'resource' && mediaType === 'application/json';
      if (!isJsonResource && !/^(?:image|audio|text)\//.test(mediaType)) continue;
      const extension =
        mediaType === 'image/png'
          ? '.png'
          : mediaType === 'image/jpeg'
            ? '.jpg'
            : mediaType === 'image/webp'
              ? '.webp'
              : mediaType.startsWith('text/')
                ? '.txt'
                : isJsonResource
                  ? '.json'
                  : '.bin';
      const bytes = Buffer.from(data, 'base64');
      if (!data.length || bytes.toString('base64') !== data)
        throw new Error('Invalid media in browser receipt.');
      save({ ...block, mimeType }, bytes, data, extension);
    }
  }
  if (
    command.name === 'bookmark export' &&
    !result.isError &&
    typeof command.options.out === 'string'
  ) {
    const body = result.content?.find((block) => block.type === 'text')?.text;
    if (!body) throw new Error('Browser did not return a bookmark export.');
    const target = resolve(command.options.out);
    ensureDirectory(dirname(target));
    const temp = join(directory, 'bookmarks');
    ensureDirectory(directory);
    atomicWrite(temp, body);
    await copyFile(temp, target, command.options.overwrite === true ? 0 : constants.COPYFILE_EXCL);
    return { ...resultData(result), outputPath: target, bytes: Buffer.byteLength(body) };
  }
  discover(result.content as Block[] | undefined);
  function compact(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(compact);
    if (value && typeof value === 'object') {
      const item = value as Block & { resource?: { blob?: string } };
      const payload = item.data ?? item.resource?.blob;
      if (payload && references.has(payload)) return references.get(payload);
      return Object.fromEntries(Object.entries(value).map(([key, part]) => [key, compact(part)]));
    }
    if (typeof value !== 'string') return value;
    if (references.has(value)) return references.get(value);
    const max =
      typeof command.options['max-chars'] === 'string'
        ? Math.min(Number(command.options['max-chars']), 30000)
        : 8000;
    if (value.length > max)
      return save({ type: 'text', mimeType: 'text/plain' }, Buffer.from(value), value, '.txt');
    for (const [payload, reference] of references) {
      if (payload && value.includes(payload))
        return value.split(payload).join(`[file: ${reference.path}]`);
    }
    return value;
  }
  const content = result.content?.filter((block, index) => {
    if (!data || index !== 0 || block.type !== 'text') return true;
    try {
      return JSON.stringify(JSON.parse(block.text ?? '')) !== JSON.stringify(data);
    } catch {
      return true;
    }
  });
  const view = compact({ ...data, ...(content?.length ? { content } : {}) }) as Fields;
  const previewTree = (source: Fields | undefined, target: Fields) => {
    if (typeof source?.treeString !== 'string') return;
    if (!isFields(target.treeString) && Buffer.byteLength(source.treeString, 'utf8') <= 8192)
      return;
    const budget = Math.min(Number(command.options['max-chars'] ?? 2048), 2048);
    if (budget < 128) return;
    const preview = truncateTextToBytes(source.treeString, budget, '').text;
    const lastLine = preview.lastIndexOf('\n');
    target.treePreview = lastLine > 0 ? preview.slice(0, lastLine) : preview;
  };
  if (command.name === 'observe') {
    previewTree(data, view);
    const url = view.url ?? view.tabUrl;
    if (
      !command.options.delta &&
      !command.options['text-diff'] &&
      !command.options.cursor &&
      !result.isError &&
      typeof url === 'string' &&
      /^https?:\/\//i.test(url)
    ) {
      try {
        const { indexedRouteHints } = await import('./learned-recipes.js');
        const hints = indexedRouteHints(url);
        if (hints.length) view.matchedRecipes = hints;
      } catch {}
    }
  }
  if (isFields(data?.observation) && isFields(view.observation))
    previewTree(data.observation, view.observation);
  if (
    view.treeString !== undefined &&
    view.diffText !== undefined &&
    ((typeof view.treeString === 'string' && view.diffText === view.treeString) ||
      (isFields(view.treeString) &&
        isFields(view.diffText) &&
        view.treeString.type === 'artifact_ref' &&
        view.diffText.type === 'artifact_ref' &&
        view.treeString.path === view.diffText.path))
  ) {
    delete view.diffText;
  }
  if (
    ['screenshot', 'network show', 'pdf', 'perf trace'].includes(command.name) &&
    typeof command.options.out === 'string' &&
    !result.isError &&
    data?.success !== false
  ) {
    let source: string;
    if (command.name === 'screenshot' || command.name === 'network show') {
      const type = command.name === 'screenshot' ? 'image' : 'resource';
      const file = [...references.values()].find((item) => item.originalType === type);
      if (!file)
        throw new Error(
          `Browser did not return a captured ${type === 'image' ? 'image' : 'response body'}.`,
        );
      source = String(file.path);
    } else {
      const file = data?.file as Fields | undefined;
      if (typeof file?.path !== 'string')
        throw new Error('Browser did not return a trace or PDF file.');
      source = resolve(file.path);
      const inside = relative(join(tmpdir(), 'chrome-mcp-uploads'), source);
      const expected = command.name === 'pdf' ? '.pdf' : '.json';
      if (
        !inside ||
        inside === '..' ||
        inside.startsWith('..' + sep) ||
        isAbsolute(inside) ||
        extname(source) !== expected
      )
        throw new Error('Browser output is outside the Native temporary files.');
      assertNoLinks(source);
      if (!(await lstat(source)).isFile())
        throw new Error('Browser output must be a regular file.');
    }
    const target = resolve(command.options.out);
    ensureDirectory(dirname(target));
    await copyFile(
      source,
      target,
      command.options.overwrite === true ? 0 : constants.COPYFILE_EXCL,
    );
    view.outputPath = target;
  }
  const oversize = Buffer.byteLength(JSON.stringify(view), 'utf8') > 30000;
  if (artifactNumber || oversize) {
    resultPath ??= saveRaw();
    if (oversize) {
      const control: Fields = compactOverlayState(view);
      if (typeof view.treePreview === 'string')
        control.treePreview = view.treePreview.slice(0, 2048);
      for (const key of [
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
      ]) {
        if (view[key] !== undefined) control[key] = view[key];
      }
      if (typeof view.snapshotId === 'string') control.snapshotId = view.snapshotId.slice(0, 128);
      if (typeof view.tabUrl === 'string') control.tabUrl = view.tabUrl.slice(0, 512);
      if (typeof view.tabTitle === 'string') control.tabTitle = view.tabTitle.slice(0, 256);
      if (typeof view.activeModal === 'string')
        control.activeModal = view.activeModal.slice(0, 128);
      if (
        (isFields(view.treeString) && view.treeString.type === 'artifact_ref') ||
        (typeof view.treeString === 'string' && Buffer.byteLength(view.treeString, 'utf8') <= 8192)
      ) {
        control.treeString = view.treeString;
      }
      if (
        view.diffText !== undefined &&
        view.diffText !== view.treeString &&
        ((isFields(view.diffText) && view.diffText.type === 'artifact_ref') ||
          (typeof view.diffText === 'string' && Buffer.byteLength(view.diffText, 'utf8') <= 4096))
      ) {
        control.diffText = view.diffText;
      }
      if (typeof view.changeSummary === 'string') {
        control.changeSummary = view.changeSummary.slice(0, 500);
      }
      if (typeof view.reindexedRanges === 'string') {
        control.reindexedRanges = view.reindexedRanges.slice(0, 200);
      }
      for (const key of [
        'previousUrl',
        'currentUrl',
        'resultMeta',
        'navigationAdoption',
        'diffMeta',
      ]) {
        const value = view[key];
        if (value !== undefined && Buffer.byteLength(JSON.stringify(value), 'utf8') <= 2048)
          control[key] = value;
      }
      const compactChainedSnapshot = (snapshot: Fields): Fields => ({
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
      });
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
            : typeof treeString === 'string' && Buffer.byteLength(treeString, 'utf8') <= 8192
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
          ...(typeof changeSummary === 'string'
            ? { changeSummary: changeSummary.slice(0, 500) }
            : {}),
          ...(typeof hasActiveModal === 'boolean' ? { hasActiveModal } : {}),
          ...(typeof activeModal === 'string' ? { activeModal: activeModal.slice(0, 128) } : {}),
          ...(compactTree !== undefined ? { treeString: compactTree } : {}),
        };
      }
      if (Array.isArray(view.steps)) {
        const stepSummaries: Fields[] = [];
        let lastStepChainedSnapshot: Fields | undefined;
        for (const rawStep of view.steps.slice(0, 20)) {
          if (!isFields(rawStep)) continue;
          const stepResult = isFields(rawStep.result)
            ? resultData(rawStep.result as BackendResult)
            : undefined;
          const chained = isFields(stepResult?.chainedSnapshot)
            ? stepResult.chainedSnapshot
            : undefined;
          if (chained) lastStepChainedSnapshot = chained;
          const summary: Fields = {
            ...(typeof rawStep.command === 'string'
              ? { command: rawStep.command.slice(0, 64) }
              : {}),
            ...(typeof rawStep.error === 'string'
              ? { ok: false, error: rawStep.error.slice(0, 200) }
              : {
                  ok: !(
                    isFields(rawStep.result) &&
                    (rawStep.result.isError === true || isFailureData(stepResult))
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
      return {
        resultPath,
        truncated: true,
        artifacts: [...references.values()].slice(0, 12),
        ...control,
      };
    }
  }
  if (resultPath) view.resultPath = resultPath;
  appendEventLog({
    type: 'command_completed',
    requestId,
    command: command.name,
    ok: !failedReceipt,
    ...telemetryMetadata(command, data),
    ...(typeof data?.status === 'string' ? { status: data.status } : {}),
    ...(typeof data?.code === 'string' ? { code: data.code } : {}),
    ...(resultPath ? { resultPath } : {}),
    ...(view.truncated === true ? { truncated: true } : {}),
  });
  if (!revealed) return view;
  const { redacted: _redacted, ...receipt } = view;
  return { ...receipt, ...revealed, ...(view.outputPath ? { outputPath: view.outputPath } : {}) };
}

/**
 * Batch steps run in the Native Host, whose cwd is not the caller's. Resolve
 * relative `upload FILE...` operands and `download --out` paths against the
 * CLI's cwd so they point at the files the user actually meant. Operates on the
 * already-parsed input and leaves argv untouched.
 */
function absolutizeBatchInput(input: unknown): unknown {
  if (!Array.isArray(input)) return input;
  return input.map((step) => {
    if (!Array.isArray(step) || step.some((part) => typeof part !== 'string')) return step;
    const args = step as string[];
    let parsed: ParsedCommand;
    try {
      parsed = parseCommand(args);
    } catch {
      return step;
    }
    if (parsed.name === 'upload') {
      const [target, ...files] = parsed.operands;
      if (target === undefined || !files.length) return step;
      // Preserve step-level flags (--click/--tab/--task/...) and use `--` so a
      // relative path can never be misread as an option token.
      const stepOptions = Object.entries(parsed.options).flatMap(([key, value]) =>
        value === true ? ['--' + key] : ['--' + key, String(value)],
      );
      return ['upload', ...stepOptions, '--', target, ...files.map((file) => resolve(file))];
    }
    if (parsed.name === 'download' && typeof parsed.options.out === 'string') {
      const out = resolve(parsed.options.out);
      const index = args.findIndex((token) => token === '--out' || token.startsWith('--out='));
      if (index === -1) return step;
      const next = args.slice();
      if (next[index] === '--out') next[index + 1] = out;
      else next[index] = '--out=' + out;
      return next;
    }
    return step;
  });
}

async function inputFor(command: ParsedCommand) {
  if (command.name === 'batch') {
    const hasSteps = command.options.steps !== undefined;
    if (hasSteps && command.operands.length > 0) {
      throw new CommandError('Use either a batch FILE/- operand or --steps JSON, not both.');
    }
    if (typeof command.options.steps === 'string') {
      if (Buffer.byteLength(command.options.steps, 'utf8') > MAX_COMMAND_INPUT_BYTES) {
        throw new CommandError('Input is too large (maximum 8 MiB).');
      }
      try {
        return JSON.parse(command.options.steps) as unknown;
      } catch {
        throw new CommandError('Input is not valid JSON.');
      }
    }
    if (command.operands.length === 0) {
      throw new CommandError('Provide a batch FILE, -, or --steps JSON.');
    }
  }
  const file =
    command.name === 'batch' || command.name === 'recipe save'
      ? command.operands[0]
      : command.name === 'fill'
        ? command.options.input
        : command.name === 'eval'
          ? command.options.file
          : undefined;
  if (typeof file !== 'string') return undefined;
  const data = file === '-' ? await readCommandInput(process.stdin) : await readCommandFile(file);
  if (command.name === 'eval' || command.name === 'fill') return data;
  try {
    return JSON.parse(data) as unknown;
  } catch {
    throw new Error('Input is not valid JSON.');
  }
}

async function readCommandFile(path: string) {
  const handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const file = await handle.stat();
    if (!file.isFile()) throw new Error('Expected a regular input file.');
    if (file.size > MAX_COMMAND_INPUT_BYTES) throw new Error('Input is too large (maximum 8 MiB).');
    return await readCommandInput(handle.createReadStream({ end: MAX_COMMAND_INPUT_BYTES }));
  } finally {
    await handle.close();
  }
}

async function readCommandInput(source: AsyncIterable<Buffer | string>) {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of source) {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    size += bytes.length;
    if (size > MAX_COMMAND_INPUT_BYTES) throw new Error('Input is too large (maximum 8 MiB).');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, size).toString('utf8');
}

async function fileFingerprint(path: string): Promise<string | undefined> {
  let stats;
  try {
    stats = statSync(path);
  } catch {
    return undefined;
  }
  const key = `${path}\0${stats.mtimeMs}\0${stats.size}`;
  if (fingerprintCache.has(key)) return fingerprintCache.get(key);
  const fingerprint = await readFile(path)
    .then((bytes) => createHash('sha256').update(bytes).digest('hex').slice(0, 16))
    .catch(() => undefined);
  fingerprintCache.set(key, fingerprint);
  return fingerprint;
}

export async function runCommands(inputArgs: string[]): Promise<number> {
  const delegatedCode = await maybeDelegateToManagedCli(inputArgs);
  if (delegatedCode !== undefined) return delegatedCode;
  const global = extractGlobalFlags(inputArgs.slice());
  const argv = global.argv;
  if (argv[0] === '--json') {
    argv.shift();
    const end = argv.indexOf('--');
    argv.splice(end === -1 ? argv.length : end, 0, '--json');
  }
  let json = argv
    .slice(0, argv.indexOf('--') === -1 ? undefined : argv.indexOf('--'))
    .includes('--json');
  let command: ParsedCommand | undefined;
  let accepted = false;
  let knownResult: BackendResult | undefined;
  let update: ReturnType<typeof checkForCliUpdate> | undefined;
  const controller = new AbortController();
  const requestId = randomUUID();
  let progressStopped = false;
  let progressInFlight = false;
  let progressTimer: NodeJS.Timeout | undefined;
  let progressInterval: NodeJS.Timeout | undefined;
  const stopProgress = () => {
    progressStopped = true;
    if (progressTimer) clearTimeout(progressTimer);
    if (progressInterval) clearInterval(progressInterval);
    progressTimer = undefined;
    progressInterval = undefined;
  };
  const startProgress = () => {
    if (global.quiet) return;
    const sendHeartbeat = async () => {
      if (progressStopped || progressInFlight) return;
      progressInFlight = true;
      try {
        const response = await requestHost(`requests/${requestId}`, undefined, 1000);
        if (!response.ok) {
          await response.body?.cancel();
          return;
        }
        const state = (await response.json()) as Fields;
        if (progressStopped) return;
        const elapsedMs =
          typeof state.elapsedMs === 'number' && Number.isFinite(state.elapsedMs)
            ? Math.max(0, state.elapsedMs)
            : 0;
        const stage = typeof state.stage === 'string' ? state.stage : 'running';
        console.error(
          `BrowserPaw ${command?.name ?? argv[0] ?? 'command'} is still running (${(elapsedMs / 1000).toFixed(1)}s, ${stage}).`,
        );
      } catch {
        // Progress is best-effort and must not affect command execution.
      } finally {
        progressInFlight = false;
      }
    };
    progressTimer = setTimeout(
      () => {
        void sendHeartbeat();
        progressInterval = setInterval(() => void sendHeartbeat(), 5000);
        progressInterval.unref?.();
      },
      global.progress ? 1000 : 5000,
    );
    progressTimer.unref?.();
  };
  const interrupt = () => {
    if (!accepted) return;
    void requestHost('cancel', { requestId }, 1500)
      .catch(() => {})
      .finally(() => controller.abort());
  };
  const failure = (code: number, errorCode: string, message: string, data?: unknown) => {
    const receipt = knownResult ? resultData(knownResult) : undefined;
    const status =
      code === 4
        ? 'unknown'
        : receipt?.status === 'blocked' ||
            ['busy', 'extension_disconnected', 'host_unavailable'].includes(errorCode)
          ? 'blocked'
          : receipt?.status === 'cancelled'
            ? 'cancelled'
            : 'failed';
    const requestDispatched =
      typeof receipt?.requestDispatched === 'boolean'
        ? receipt.requestDispatched
        : (receipt?.interaction as any)?.execution?.status === 'not_dispatched'
          ? false
          : !accepted || code === 2 || code === 3 || errorCode === 'busy'
            ? false
            : knownResult && status !== 'blocked'
              ? true
              : null;
    const taskId = extractReceiptTaskId(command, data);
    const hintCommand = command?.name ?? inferCommandNameFromArgv(argv);
    const hint = buildFailureHint(code, errorCode, message, hintCommand, data);
    writeReceipt(
      {
        ok: false,
        command: command?.name ?? argv[0],
        requestId,
        outcome: code === 4 ? 'unknown' : 'failed',
        status,
        requestDispatched,
        ...(taskId ? { taskId } : {}),
        ...(command?.options.tab ? { tabId: Number(command.options.tab) } : {}),
        ...(data === undefined ? {} : { data }),
        error: {
          code: errorCode,
          message,
          retry: false,
          ...(hint ? { hint } : {}),
        },
      },
      json,
    );
    return code;
  };
  try {
    if (!argv.length || argv[0] === '--help' || argv[0] === '-h') {
      console.log(commandHelp());
      return 0;
    }
    if (argv[0] === '--version' || argv[0] === '-V') {
      console.log(CURRENT_VERSION);
      return 0;
    }
    const terminator = argv.indexOf('--');
    const flags = argv.slice(0, terminator < 0 ? undefined : terminator);
    if (flags.includes('--help') || flags.includes('-h') || argv[0] === 'help') {
      const topic = flags
        .filter((arg) => !['help', '--help', '-h', '--json'].includes(arg))
        .join(' ');
      console.log(commandHelp(topic || undefined));
      return 0;
    }
    command = parseCommand(argv);
    json = command.options.json === true;
    // `--out=` would otherwise resolve to the cwd and fail with EPERM/EEXIST.
    // Only real path destinations are affected; commands that treat --out as a
    // flag (e.g. `recipe show --out`) parse it as boolean, not a string.
    if (typeof command.options.out === 'string' && !command.options.out.trim())
      return failure(2, 'invalid_arguments', '--out requires a non-empty path.');
    if (command.name === 'search') {
      const { options, operands } = command;
      const query = operands.join(' ').trim();
      if (!query)
        return failure(2, 'invalid_arguments', 'Provide keywords. Run browserpaw help search.');
      if (options.task || options.tab || options.frame)
        return failure(2, 'invalid_arguments', 'Command search does not accept a page or task.');
      const limit = options.limit === undefined ? 8 : Number(options.limit);
      if (
        (options.limit !== undefined && !/^\d+$/.test(String(options.limit))) ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 50
      )
        return failure(2, 'invalid_arguments', '--limit must be an integer from 1 to 50.');
      if (options.brief) {
        const { briefSearchResults } = await import('./learned-recipes.js');
        const ranked = briefSearchResults(query);
        const items = ranked.slice(0, limit);
        if (json)
          writeReceipt(
            {
              ok: true,
              command: 'search',
              requestId,
              outcome: 'done',
              data: { totalMatches: ranked.length, items },
            },
            true,
          );
        else console.log(items.join('\n') || 'No match. Try browserpaw help.');
        return 0;
      }
      const matches = searchCommands(query);
      const items = matches.slice(0, limit);
      if (json)
        writeReceipt(
          {
            ok: true,
            command: 'search',
            requestId,
            outcome: 'done',
            data: { query, totalMatches: matches.length, items },
          },
          true,
        );
      else if (!items.length)
        console.log('No matching commands. Try another keyword or run browserpaw help.');
      else {
        console.log(
          items
            .map(({ usage, summary, example }) =>
              [usage, `  ${summary}`, ...(example ? [`  Example: ${example}`] : [])].join('\n'),
            )
            .join('\n\n'),
        );
        if (items.length < matches.length)
          console.log(
            `\nShowing ${items.length} of ${matches.length} matches. Refine the query or increase --limit.`,
          );
      }
      return 0;
    }
    if (command.name === 'route') {
      const { resolvePluginRoute } = await import('./learned-recipes.js');
      const [url, ...inputs] = command.operands;
      const { id, task, run } = command.options;
      let route;
      try {
        route = resolvePluginRoute(url, inputs, typeof id === 'string' ? id : undefined);
      } catch (error) {
        return failure(
          2,
          'invalid_arguments',
          error instanceof Error ? error.message : String(error),
        );
      }
      if (!run) {
        writeReceipt(
          { ok: true, command: 'route', requestId, outcome: 'done', data: route.preview },
          json,
        );
        return 0;
      }
      if (!route.args)
        return failure(
          2,
          'route_unavailable',
          'No unique runnable reader. Choose a plugin or use native commands.',
          route.preview,
        );
      argv.splice(0, argv.length, 'recipe', 'run', ...route.args);
      if (task) argv.push('--task', String(task));
      if (json) argv.push('--json');
      command = parseCommand(argv);
    }
    const offlineRecipe = isOfflineRecipeCommand(command);
    const offlineLearning = command.name.startsWith('context learn ');
    const allowNetworkUpdateCheck =
      !offlineRecipe &&
      process.env.BROWSERPAW_NO_AUTO_UPDATE !== '1' &&
      !offlineLearning &&
      !['recipe list', 'recipe find', 'recipe show'].includes(command.name);
    if (command.name !== 'setup' && command.name !== 'uninstall')
      update = checkForCliUpdate({ allowNetwork: allowNetworkUpdateCheck });
    if (
      !command.options.task &&
      commandContext(command.name).task &&
      !command.options.tab &&
      !(command.name === 'task status' && command.operands.length) &&
      process.env.BROWSERPAW_TASK &&
      !isProfileCommand(command.name) &&
      ![
        'task start',
        'task list',
        'tab close',
        'context',
        'status',
        'doctor',
        'setup',
        'uninstall',
        'recipe list',
        'recipe find',
        'recipe show',
        'recipe save',
        'recipe patch',
        'recipe validate',
        'recipe record',
        'recipe record start',
        'recipe record stop',
        'recipe rm',
      ].includes(command.name)
    ) {
      const end = argv.indexOf('--');
      argv.splice(end === -1 ? argv.length : end, 0, '--task', process.env.BROWSERPAW_TASK);
      command = parseCommand(argv);
    }
    if (offlineLearning) {
      const { runLearningCommand } = await import('./commands-learning.js');
      try {
        const data = runLearningCommand(command);
        writeReceipt({ ok: true, command: command.name, requestId, outcome: 'done', data }, json);
        return 0;
      } catch (error) {
        const parsedError = error as Error & { code?: string };
        const code = parsedError.code || 'invalid_arguments';
        return failure(code === 'invalid_arguments' ? 2 : 1, code, parsedError.message);
      }
    }
    if (offlineRecipe) {
      const { runOfflineRecipeCommand } = await import('./recipe-offline.js');
      try {
        const stdin =
          command.name === 'recipe lint' && command.operands[0] === '-'
            ? await readCommandInput(process.stdin)
            : undefined;
        const data = runOfflineRecipeCommand(command, stdin);
        writeReceipt({ ok: true, command: command.name, requestId, outcome: 'done', data }, json);
        return 0;
      } catch (error) {
        const parsedError = error as Error & { code?: string };
        const code = parsedError.code || 'invalid_arguments';
        return failure(code === 'invalid_arguments' ? 2 : 1, code, parsedError.message);
      }
    }
    if (['recipe list', 'recipe find', 'recipe show'].includes(command.name)) {
      const { browserPawHome, findLearnedWorkflows, listLearnedWorkflows, showLearnedWorkflow } =
        await import('./learned-recipes.js');
      const homeDir = browserPawHome();
      if (command.name === 'recipe list') {
        if (command.operands.length)
          return failure(
            2,
            'invalid_arguments',
            'Usage: browserpaw recipe list [--url URL] [--query TEXT] [--all].',
          );
        const url = typeof command.options.url === 'string' ? command.options.url : undefined;
        const query = typeof command.options.query === 'string' ? command.options.query : undefined;
        writeRecipeList(
          command.name,
          listLearnedWorkflows(homeDir, {
            includeCandidates: Boolean(command.options.all),
            url,
            query,
          }),
          json,
          requestId,
        );
        return 0;
      }
      if (command.name === 'recipe find') {
        const url = typeof command.options.url === 'string' ? command.options.url : undefined;
        const query = command.operands.join(' ').trim();
        writeRecipeList(
          command.name,
          findLearnedWorkflows(homeDir, {
            includeCandidates: Boolean(command.options.all),
            url,
            query,
          }),
          json,
          requestId,
        );
        return 0;
      }
      if (command.operands.length !== 1)
        return failure(2, 'invalid_arguments', 'Usage: browserpaw recipe show ID.');
      const inspected = showLearnedWorkflow(command.operands[0], homeDir);
      if (!inspected)
        return failure(
          1,
          'recipe_not_found',
          `Unknown learned skill or recipe: ${command.operands[0]}.`,
        );
      writeReceipt(
        {
          ok: true,
          command: command.name,
          requestId,
          outcome: 'done',
          data: {
            ...inspected.summary,
            ...(command.options.definition === true ? { definition: inspected.definition } : {}),
          },
        },
        json,
      );
      return 0;
    }
    if (['setup', 'uninstall', 'doctor'].includes(command.name)) {
      if (command.operands.length)
        return failure(2, 'invalid_arguments', 'Unexpected command operands.');
      const { manageInstallation } = await import('./cli-setup.js');
      const { UnmanagedSkillError } = await import('./skill-install.js');
      try {
        const data = await manageInstallation(command, requestHost);
        writeReceipt({ ok: true, command: command.name, requestId, outcome: 'done', data }, json);
      } catch (error) {
        if (!(error instanceof UnmanagedSkillError)) throw error;
        return failure(1, 'unmanaged_skill', error.message, {
          skillPath: error.skillPath,
          next: 'Repeat setup with --replace-skill to keep a backup, or use --no-skill to keep the existing Skill.',
        });
      }
      return 0;
    }
    if (command.name === 'status') {
      if (command.operands.length)
        return failure(
          2,
          'invalid_arguments',
          'Usage: browserpaw status [--extension-dir DIR] [--strict-build].',
        );
      const extensionDirectory = command.options['extension-dir'];
      if (typeof extensionDirectory === 'string' && !extensionDirectory.trim())
        return failure(2, 'invalid_arguments', '--extension-dir requires a non-empty directory.');
      const supportsFresh =
        !cliHostNegotiationCache ||
        hasCapability(cliHostNegotiationCache, CLI_HOST_CAPABILITIES.STATUS_FRESH_V1);
      const fresh = command.options['strict-build'] === true && supportsFresh;
      let response = await requestHost(fresh ? 'status?fresh=1' : 'status', undefined, 4000);
      if (fresh && (response.status === 404 || response.status === 405)) {
        await response.body?.cancel();
        response = await requestHost('status', undefined, 4000);
      }
      if (response.status === 426) {
        const body = (await response.json().catch(() => ({}))) as {
          code?: string;
          message?: string;
          hint?: string;
          protocolRange?: unknown;
        };
        return failure(
          3,
          body.code ?? 'protocol_incompatible',
          body.message ?? 'CLI and Native Host do not share a compatible protocol version.',
          {
            ...(body.hint ? { hint: body.hint } : {}),
            ...(body.protocolRange ? { hostProtocolRange: body.protocolRange } : {}),
          },
        );
      }
      if (!response.ok) return failure(3, 'host_unavailable', 'Cannot read the local host status.');
      const data = (await response.json()) as Fields;
      const cliHostNegotiation = negotiateProtocol({
        channel: 'cli_host',
        localRange: CLI_HOST_PROTOCOL_RANGE,
        localCapabilities: CLI_CLIENT_CAPABILITIES,
        peerPayload: data,
        legacyPeerCapabilities: LEGACY_HOST_CLI_CAPABILITIES,
      });
      if (cliHostNegotiation.ok) {
        cliHostNegotiationCache = cliHostNegotiation;
      }
      const root = resolve(outputRoot(), '..');
      const hostDirectory = join(root, 'host');
      const [
        cliFingerprint,
        bundledHostFingerprint,
        diskHostLiveFingerprint,
        diskHostVersionRaw,
        diskHostStoredFingerprint,
      ] = await Promise.all([
        fileFingerprint(join(__dirname, 'cli.cjs')),
        fileFingerprint(join(__dirname, 'host.cjs')),
        fileFingerprint(join(hostDirectory, 'host.cjs')),
        readFile(join(hostDirectory, 'host-version.txt'), 'utf8').catch(() => ''),
        readFile(join(hostDirectory, 'host-fingerprint.txt'), 'utf8').catch(() => ''),
      ]);
      const diskHostFingerprint =
        diskHostLiveFingerprint ?? (diskHostStoredFingerprint.trim() || undefined);
      const diskHostVersion = diskHostVersionRaw.trim() || undefined;
      const extension = data.extension as Fields | undefined;
      const handshakeIdentity = isFields(data.extensionHandshakeIdentity)
        ? data.extensionHandshakeIdentity
        : undefined;
      const extensionVersion =
        typeof extension?.manifestVersion === 'string'
          ? extension.manifestVersion
          : typeof handshakeIdentity?.extensionVersion === 'string'
            ? handshakeIdentity.extensionVersion
            : undefined;
      const extensionId =
        typeof extension?.extensionId === 'string'
          ? extension.extensionId
          : typeof handshakeIdentity?.extensionId === 'string'
            ? handshakeIdentity.extensionId
            : undefined;
      const extensionBuildId =
        typeof extension?.buildId === 'string'
          ? extension.buildId
          : typeof handshakeIdentity?.extensionBuildId === 'string'
            ? handshakeIdentity.extensionBuildId
            : undefined;
      const nativeProtocol = isFields(data.nativeProtocol) ? data.nativeProtocol : undefined;
      const nativeDegradedReasons = Array.isArray(nativeProtocol?.degradedReasons)
        ? nativeProtocol.degradedReasons.filter((item): item is string => typeof item === 'string')
        : [];
      const degradedReasons = [
        ...new Set([
          ...cliHostNegotiation.degradedReasons,
          ...nativeDegradedReasons,
          ...(typeof data.version === 'string' && data.version !== CURRENT_VERSION
            ? ['host_version_skew']
            : []),
          ...(diskHostFingerprint &&
          typeof data.buildFingerprint === 'string' &&
          diskHostFingerprint !== data.buildFingerprint
            ? ['running_host_differs_from_disk']
            : []),
          ...(bundledHostFingerprint &&
          typeof data.buildFingerprint === 'string' &&
          bundledHostFingerprint !== data.buildFingerprint
            ? ['cli_host_build_skew']
            : []),
        ]),
      ];
      const sanitizedHostData = { ...data };
      delete sanitizedHostData.token;
      const diagnosticsBase: Fields = {
        ...sanitizedHostData,
        identities: {
          cli: {
            version: CURRENT_VERSION,
            ...(cliFingerprint ? { buildFingerprint: cliFingerprint } : {}),
            protocolRange: { ...CLI_HOST_PROTOCOL_RANGE },
          },
          diskHost: {
            present: Boolean(diskHostLiveFingerprint),
            ...(diskHostVersion ? { version: diskHostVersion } : {}),
            ...(diskHostFingerprint ? { buildFingerprint: diskHostFingerprint } : {}),
          },
          runningHost: {
            ...(typeof data.version === 'string' ? { version: data.version } : {}),
            ...(typeof data.buildFingerprint === 'string'
              ? { buildFingerprint: data.buildFingerprint }
              : {}),
            ...(typeof data.instanceId === 'string' ? { instanceId: data.instanceId } : {}),
            ...(typeof data.pid === 'number' ? { pid: data.pid } : {}),
            ...(typeof data.port === 'number' ? { port: data.port } : {}),
          },
          extension: {
            ...(extensionId ? { extensionId } : {}),
            ...(extensionVersion ? { manifestVersion: extensionVersion } : {}),
            ...(extensionBuildId ? { buildId: extensionBuildId } : {}),
          },
        },
        protocols: {
          cliHost: summarizeNegotiation(cliHostNegotiation),
          ...(nativeProtocol ? { native: nativeProtocol } : {}),
        },
        degradedReasons,
      };
      if (!cliHostNegotiation.ok)
        return failure(
          3,
          cliHostNegotiation.errorCode ?? 'protocol_incompatible',
          cliHostNegotiation.errorMessage ??
            'CLI and Native Host do not share a compatible protocol version.',
          {
            ...diagnosticsBase,
            ...(cliHostNegotiation.hint ? { hint: cliHostNegotiation.hint } : {}),
          },
        );
      if (!data.connected)
        return failure(
          3,
          'extension_disconnected',
          'The extension is disconnected.',
          diagnosticsBase,
        );
      if (nativeProtocol && nativeProtocol.ok === false)
        return failure(
          3,
          typeof nativeProtocol.errorCode === 'string'
            ? nativeProtocol.errorCode
            : 'protocol_incompatible',
          typeof nativeProtocol.errorMessage === 'string'
            ? nativeProtocol.errorMessage
            : 'Native Host and Chrome extension do not share a compatible protocol version.',
          {
            ...diagnosticsBase,
            ...(typeof nativeProtocol.hint === 'string' ? { hint: nativeProtocol.hint } : {}),
          },
        );
      if (data.version === CURRENT_VERSION && typeof extensionVersion !== 'string')
        return failure(
          3,
          'extension_status_unavailable',
          'Could not read extension diagnostics.',
          diagnosticsBase,
        );
      const hostVersionCompatible =
        cliHostNegotiation.mode === 'negotiated' ||
        data.version === CURRENT_VERSION ||
        (typeof data.version === 'string' &&
          isCompatibleLegacyHostVersion(data.version, CURRENT_VERSION));
      if (
        !hostVersionCompatible ||
        !isCompatibleExtensionVersion(extensionVersion, CURRENT_VERSION)
      ) {
        return failure(
          3,
          'version_mismatch',
          `BrowserPaw ${CURRENT_VERSION} requires host ${CURRENT_VERSION} and a compatible extension (>= ${MIN_COMPATIBLE_EXTENSION_VERSION}, same major). Run setup with the matching CLI to update the host and Skill. For an incompatible extension, manually install ${extensionReleaseAssetUrl(LATEST_EXTENSION_VERSION)} and reload it.`,
          diagnosticsBase,
        );
      }
      const comparison = await compareExtensionBuild(
        typeof extensionDirectory === 'string' ? extensionDirectory.trim() : undefined,
        extension,
      );
      const statusData = {
        ...diagnosticsBase,
        ...comparison,
        ...(extensionVersion && isNewerVersion(LATEST_EXTENSION_VERSION, extensionVersion)
          ? {
              extensionUpdateAvailable: true,
              extensionLatestVersion: LATEST_EXTENSION_VERSION,
              extensionReleaseAsset: extensionReleaseAssetUrl(LATEST_EXTENSION_VERSION),
            }
          : {}),
      };
      if (command.options['strict-build'] === true && comparison.buildComparison !== 'match')
        return failure(
          1,
          comparison.buildComparison === 'mismatch' ? 'build_mismatch' : 'build_unavailable',
          ('buildWarning' in comparison ? comparison.buildWarning : undefined) ??
            (comparison.buildComparison === 'store'
              ? comparison.dirSource === 'edge-addons'
                ? 'The connected extension is the Microsoft Edge Add-ons build. Pass --extension-dir DIR to compare against a local build.'
                : 'The connected extension is the Chrome Web Store build. Pass --extension-dir DIR to compare against a local build.'
              : 'Could not verify the loaded extension build.'),
          statusData,
        );
      writeReceipt(
        { ok: true, command: command.name, requestId, outcome: 'done', data: statusData },
        json,
      );
      return 0;
    }
    if (command.name === 'upload') {
      const paths = command.operands.slice(1).map((file) => resolve(file));
      const global = Object.entries(command.options).flatMap(([key, value]) =>
        value === true ? ['--' + key] : ['--' + key, String(value)],
      );
      argv.splice(0, argv.length, 'upload', ...global, '--', command.operands[0], ...paths);
    }
    if (command.name === 'download' && typeof command.options.out === 'string') {
      const out = resolve(command.options.out);
      const index = argv.findIndex((token) => token === '--out' || token.startsWith('--out='));
      if (argv[index] === '--out') argv[index + 1] = out;
      else argv[index] = '--out=' + out;
    }
    const parsedInput = await inputFor(command);
    const input = command.name === 'batch' ? absolutizeBatchInput(parsedInput) : parsedInput;
    process.once('SIGINT', interrupt);
    accepted = true;
    startProgress();
    const response = await requestHost(
      'run',
      { requestId, argv, input },
      360000,
      controller.signal,
    );
    stopProgress();
    const body = (await response.json()) as {
      result?: BackendResult;
      code?: string;
      message?: string;
      hint?: string;
      protocolRange?: unknown;
    };
    if (!response.ok)
      return failure(
        response.status === 400
          ? 2
          : response.status >= 500
            ? 4
            : response.status === 409 || response.status === 499
              ? 1
              : 3,
        body.code ?? 'host_error',
        body.message ?? `Host returned HTTP ${response.status}.`,
        body.hint || body.protocolRange
          ? {
              ...(body.hint ? { hint: body.hint } : {}),
              ...(body.protocolRange ? { hostProtocolRange: body.protocolRange } : {}),
            }
          : undefined,
      );
    if (!body.result || !Array.isArray(body.result.content))
      throw new Error('Invalid local host receipt.');
    const result = (knownResult = body.result);
    const displayResult = isDiagnosticCommand(command)
      ? (protectDiagnosticResult(command, result as CallToolResult) as BackendResult)
      : result;
    const data = resultData(displayResult);
    const rawErrorText =
      typeof data?.error === 'string' && data.error.trim()
        ? data.error
        : data?.error &&
            typeof data.error === 'object' &&
            typeof (data.error as Fields).message === 'string' &&
            ((data.error as Fields).message as string).trim()
          ? ((data.error as Fields).message as string)
          : typeof data?.interruptedReason === 'string' && data.interruptedReason.trim()
            ? data.interruptedReason
            : typeof data?.message === 'string' && data.message.trim()
              ? data.message
              : String(
                  displayResult.content?.find((block) => block.type === 'text')?.text ??
                    'Browser operation failed.',
                );
    const errorText = redactDiagnosticText(rawErrorText);
    let view: Fields;
    try {
      view = await saveOutput(result, command, requestId);
    } catch (error) {
      if (!(result.isError === true || isFailureData(data))) throw error;
      view = { ...data, outputError: error instanceof Error ? error.message : String(error) };
    }
    if (
      data?.status === 'unknown' ||
      data?.outcome === 'unknown' ||
      (data?.requestDispatched === true && data?.status === 'cancelled')
    )
      return failure(4, 'outcome_unknown', errorText.slice(0, 500), view);
    if (result.isError === true || isFailureData(data))
      return failure(
        typeof data?.code === 'string' && disconnectedCodes.has(data.code) ? 3 : 1,
        String(data?.code ?? data?.status ?? 'command_failed'),
        errorText.slice(0, 500),
        view,
      );
    if (command.name === 'tabs' && !json) {
      writeTabsTable(view);
      return 0;
    }
    const taskId = extractReceiptTaskId(command, data);
    writeReceipt(
      {
        ok: true,
        command: command.name,
        requestId,
        outcome: 'done',
        ...(taskId ? { taskId } : {}),
        ...((data?.tabId ?? command.options.tab)
          ? { tabId: Number(data?.tabId ?? command.options.tab) }
          : {}),
        data: view,
      },
      json,
    );
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof ProtocolNegotiationError)
      return failure(3, error.code, message, {
        ...(error.hint ? { hint: error.hint } : {}),
        protocol: summarizeNegotiation(error.negotiation),
      });
    if (knownResult && command) {
      const resultPath = join(receiptDirectory(command, requestId), 'result.json');
      const saved = await access(resultPath).then(
        () => true,
        () => false,
      );
      const outcome = resultData(knownResult)?.status;
      return failure(outcome === 'unknown' ? 4 : 1, 'output_failed', message, {
        ...(saved ? { resultPath } : {}),
        ...(outcome ? { browserStatus: outcome } : {}),
      });
    }
    if (!accepted)
      return failure(
        error instanceof CommandError ? 2 : command?.name === 'status' ? 3 : command ? 1 : 2,
        error instanceof CommandError
          ? 'invalid_arguments'
          : command
            ? 'local_error'
            : 'invalid_arguments',
        message,
      );
    const cause =
      (error as { code?: string }).code ?? (error as { cause?: { code?: string } }).cause?.code;
    if (cause === 'ECONNREFUSED' || /bridge token/i.test(message))
      return failure(3, 'host_unavailable', message);
    return failure(4, 'outcome_unknown', message);
  } finally {
    stopProgress();
    process.removeListener('SIGINT', interrupt);
    if (knownResult && command) {
      const directory = receiptDirectory(command, requestId);
      if (
        await access(directory).then(
          () => true,
          () => false,
        )
      )
        await pruneOutput(outputRoot(), directory).catch(() => {});
    }
    const latest = await update;
    if (latest) {
      console.error(
        [
          `BrowserPaw ${latest} is available (installed: ${CURRENT_VERSION}).`,
          'Finish the current task before upgrading with your existing installation method.',
          `Global npm: npm install -g browserpaw@${latest}, then browserpaw setup.`,
          `npx: npx browserpaw@${latest} setup. Setup refreshes the host and managed base Skills.`,
          `Chrome extension (only if v${latest} includes ${EXTENSION_RELEASE_ASSET}): ${GITHUB_REPO_URL}/releases/tag/v${latest}`,
        ].join('\n'),
      );
    }
  }
}
