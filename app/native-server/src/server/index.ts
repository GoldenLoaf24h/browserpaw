import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile, rename, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  commandLockKeys,
  isAgentPhase,
  resolveSwarmCursorColor,
  CLI_HOST_PROTOCOL_RANGE,
  HOST_CLI_CAPABILITIES,
  NATIVE_CAPABILITIES,
  NativeMessageType,
  parseCommand,
  parseProtocolRangeHeader,
  summarizeNegotiation,
  CURRENT_VERSION,
  TOOL_NAMES,
  type AgentCursorRole,
  type AgentHandoffReason,
  type AgentPhase,
  type AgentPhasePayload,
  type ParsedCommand,
  type GatewayClientView,
  type GatewayPermissionScope,
  type GatewayTailscaleStatus,
  type ManagementRequestPayload,
  type SearchCoreRequest,
} from 'chrome-mcp-shared';
import type { NativeMessagingHost } from '../native-messaging-host';
import { parseSourceOptions } from '../search-core/request-options';
import { browserPawHome } from '../learned-recipes';
import {
  canvasResultCount,
  profileHome,
  recordCanvasResult,
  type CanvasRequest,
} from '../canvas-state';
import { listLearningSuggestions, summarizeLearningSuggestion } from '../activity-learning';
import {
  authenticateGatewayClient,
  authorizeGatewayClientById,
  getGatewayTailscaleConfig,
  isGatewayDomainAllowed,
  isGatewayExternalEnabled,
  sameGatewayGrant,
  isGatewayWorkflowAllowed,
} from '../gateway-clients';
import {
  allowedTailscaleHostsForStatus,
  buildGatewayTailscaleStatus,
  isTailscaleIpv4,
  probeTailscaleRuntime,
  type TailscaleProbeFn,
} from '../gateway-tailscale';
import { visibleWorkflowState, workflowExecutionContext } from '../workflow-store';
import { continueWorkflow, dispatchWorkflow } from '../commands-workflow';
import {
  batchCommands,
  CommandError,
  dispatchCommand,
  resolveBatchInput,
} from '../command-dispatch';
import {
  commandDisplayAgent,
  commandTabReservation,
  getActiveTabReservationCount,
} from '../command-tab-reservation';
import { captureCliLearning } from '../learning-cli-capture';
import { createCommandContext, taskPrefix } from '../command-context';
import { getLearningTaskPage } from '../browser-dispatch';
import { tryParseCallResult } from '../browser-tasks';
import { readTaskLedger, releaseTaskLedgerWriter, taskLedgerFile } from '../browser-task-ledger';
import fileHandler from '../file-handler';
import {
  getActiveManagementOperationCount,
  handleManagementOperation,
} from '../management-service';
import { initializeBridgeToken, isValidBridgeToken, TOKEN_DIR } from './token';
import {
  applyHostResultPresentation,
  buildUnifiedCapabilityCatalog,
  resolveUnifiedPluginRoute,
} from '../host-presentation';
import {
  HOST_PERSISTENCE_SCHEMA_VERSION,
  HOST_SLOT_ID_PATTERN,
  resolveHostBundlePathFromEnv,
  type HostIdleSnapshot,
} from '../host-updater';
import {
  runSearchCore,
  runWebfetchCapability,
  type WebfetchCapabilityRequest,
} from '../search-core';
import { renderLocalManagementPage } from './local-management';
import { DEFAULT_LOCAL_ONLY_TRANSPORT, type RemoteAccessTransportHook } from './remote-transport';
import {
  checkGatewayClientTargetConstraints,
  checkGatewayPluginDomainAccess,
  classifyGatewayCommand,
  extractBearerToken,
  extractInlineSiteHosts,
  gatewayRequestPolicy,
  handleMcpJsonRpc,
} from './gateway-auth';
import { GatewayDenied } from '../gateway-policy';

export { getBridgeToken, isValidBridgeToken } from './token';
export {
  DEFAULT_LOCAL_ONLY_TRANSPORT,
  createLocalOnlyTransportHook,
  type RemoteAccessTransportHook,
} from './remote-transport';
export { buildLocalManagementCsp, renderLocalManagementPage } from './local-management';

class CommandLockError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'CommandLockError';
  }
}

const EXTENSION_STATUS_TTL_MS = 2000;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const BODY_READ_TIMEOUT_MS = 15_000;
const CONFIRMATION_WINDOW_MS = 30_000;
const EXTENSION_ORIGIN_PATTERN = /^(?:chrome-extension|extension):\/\/[a-p]{32}$/;
const ORIGIN_AWARE_API_PATHS = new Set([
  '/v1/search',
  '/v1/webfetch',
  '/v1/management',
  '/v1/status',
  '/v1/capabilities',
  '/mcp',
]);

function allowedLoopbackOriginsFor(port: number): string[] {
  return port === 80 ? ['http://127.0.0.1', 'http://127.0.0.1:80'] : [`http://127.0.0.1:${port}`];
}

function isAllowedApiOrigin(origin: string, port: number): boolean {
  return allowedLoopbackOriginsFor(port).includes(origin) || EXTENSION_ORIGIN_PATTERN.test(origin);
}

function parseSearchRequestBody(body: Record<string, unknown>): SearchCoreRequest {
  const query = typeof body.query === 'string' ? body.query.trim() : '';
  if (!query) throw new CommandError('Search query is required.');
  const request: SearchCoreRequest = {
    query,
    ...parseSourceOptions(body, (message) => new CommandError(message)),
  };
  if (
    body.intent === 'auto' ||
    body.intent === 'research' ||
    body.intent === 'site' ||
    body.intent === 'url' ||
    body.intent === 'download'
  ) {
    request.intent = body.intent;
  }
  if (typeof body.site === 'string' && body.site.trim()) request.site = body.site.trim();
  if (typeof body.lang === 'string' && body.lang.trim()) request.lang = body.lang.trim();
  if (
    body.time === 'day' ||
    body.time === 'week' ||
    body.time === 'month' ||
    body.time === 'year'
  ) {
    request.time = body.time;
  } else if (body.time !== undefined) throw new CommandError('Unsupported search time range.');
  if (typeof body.limit === 'number' && Number.isFinite(body.limit)) request.limit = body.limit;
  if (typeof body.cursor === 'string' && body.cursor.trim()) request.cursor = body.cursor.trim();
  if (typeof body.fetchCount === 'number' && Number.isFinite(body.fetchCount)) {
    request.fetchCount = body.fetchCount;
  }
  if (typeof body.fetchChars === 'number' && Number.isFinite(body.fetchChars)) {
    request.fetchChars = body.fetchChars;
  }
  if (body.format === 'markdown' || body.format === 'text') request.format = body.format;
  if (body.noCache === true) request.noCache = true;
  if (typeof body.timeoutMs === 'number' && Number.isFinite(body.timeoutMs)) {
    request.timeoutMs = body.timeoutMs;
  }
  if (
    body.browserEscalationPolicy === 'auto' ||
    body.browserEscalationPolicy === 'never' ||
    body.browserEscalationPolicy === 'prefer_browser'
  ) {
    request.browserEscalationPolicy = body.browserEscalationPolicy;
  }
  if (
    body.pluginCandidatePolicy === 'auto' ||
    body.pluginCandidatePolicy === 'enabled_only' ||
    body.pluginCandidatePolicy === 'disabled'
  ) {
    request.pluginCandidatePolicy = body.pluginCandidatePolicy;
  }
  if (typeof body.noThrottle === 'boolean') request.noThrottle = body.noThrottle;
  if (typeof body.noMemory === 'boolean') request.noMemory = body.noMemory;
  return request;
}

function parseWebfetchRequestBody(body: Record<string, unknown>): WebfetchCapabilityRequest {
  const url = typeof body.url === 'string' ? body.url.trim() : '';
  const input = typeof body.input === 'string' ? body.input.trim() : '';
  const pluginId = typeof body.pluginId === 'string' ? body.pluginId.trim() : '';
  if (!url && !input && !pluginId) {
    throw new CommandError('Webfetch url, input, or pluginId is required.');
  }
  const request: WebfetchCapabilityRequest = {
    ...parseSourceOptions(body, (message) => new CommandError(message)),
    ...(url ? { url } : {}),
    ...(input ? { input } : {}),
    ...(pluginId ? { pluginId } : {}),
  };
  if (
    body.intent === 'auto' ||
    body.intent === 'research' ||
    body.intent === 'site' ||
    body.intent === 'url' ||
    body.intent === 'download'
  ) {
    request.intent = body.intent;
  }
  if (typeof body.site === 'string' && body.site.trim()) request.site = body.site.trim();
  if (body.format === 'markdown' || body.format === 'text') request.format = body.format;
  if (typeof body.maxChars === 'number' && Number.isFinite(body.maxChars)) {
    request.maxChars = body.maxChars;
  }
  if (typeof body.timeoutMs === 'number' && Number.isFinite(body.timeoutMs)) {
    request.timeoutMs = body.timeoutMs;
  }
  if (typeof body.limit === 'number' && Number.isFinite(body.limit)) request.limit = body.limit;
  if (body.crawl !== undefined || body.depth !== undefined) {
    if (
      typeof body.crawl !== 'number' ||
      (body.depth !== undefined && typeof body.depth !== 'number') ||
      body.headers ||
      body.format === 'html'
    ) {
      throw new CommandError(
        'Crawl requires numeric page/depth limits and no headers or HTML mode.',
      );
    }
    request.crawl = body.crawl;
    if (typeof body.depth === 'number') request.depth = body.depth;
  }
  if (body.noCache === true) request.noCache = true;
  if (typeof body.raw === 'boolean') request.raw = body.raw;
  if (typeof body.noThrottle === 'boolean') request.noThrottle = body.noThrottle;
  if (typeof body.noMemory === 'boolean') request.noMemory = body.noMemory;
  if (typeof body.allowSearch === 'boolean') request.allowSearch = body.allowSearch;
  if (typeof body.allowPlugin === 'boolean') request.allowPlugin = body.allowPlugin;
  if (
    body.pluginInputs &&
    typeof body.pluginInputs === 'object' &&
    !Array.isArray(body.pluginInputs)
  ) {
    request.pluginInputs = body.pluginInputs as Record<string, unknown>;
  }
  if (
    body.browserEscalationPolicy === 'auto' ||
    body.browserEscalationPolicy === 'never' ||
    body.browserEscalationPolicy === 'prefer_browser'
  ) {
    request.browserEscalationPolicy = body.browserEscalationPolicy;
  }
  return request;
}

function readRuntimeLauncherInfo(): {
  hostSlotId?: string;
  launcherVersion?: number;
  persistenceSchemaVersion: number;
} {
  const rawSlotId = process.env.BROWSERPAW_HOST_SLOT_ID;
  const hostSlotId =
    typeof rawSlotId === 'string' && HOST_SLOT_ID_PATTERN.test(rawSlotId) ? rawSlotId : undefined;
  const rawLauncherVersion = Number(process.env.BROWSERPAW_HOST_LAUNCHER_VERSION);
  const launcherVersion =
    Number.isInteger(rawLauncherVersion) && rawLauncherVersion >= 1
      ? rawLauncherVersion
      : undefined;
  return {
    ...(hostSlotId ? { hostSlotId } : {}),
    ...(launcherVersion !== undefined ? { launcherVersion } : {}),
    persistenceSchemaVersion: HOST_PERSISTENCE_SCHEMA_VERSION,
  };
}

type RequestStage = 'dispatching' | 'cancelling' | 'completed' | 'failed' | 'cancelled';
type ServerLifecycle = 'stopped' | 'starting' | 'running' | 'stopping';

interface RequestState {
  profileScope?: string;
  taskId?: string;
  workflowId?: string;
  workflowRunId?: string;
  gatewayClientId?: string;
  resultCount?: number;
  controller: AbortController;
  command: string;
  startedAt: number;
  stage: RequestStage;
  stageStartedAt: number;
  stages: Array<{ stage: RequestStage; at: number }>;
}

type ExtensionStatusProbe = {
  promise: Promise<Record<string, unknown> | undefined>;
  controller: AbortController;
  expiresAt?: number;
};

function send(reply: ServerResponse, code: number, payload: unknown) {
  if (reply.destroyed || reply.writableEnded) return;
  reply.writeHead(code, { 'content-type': 'application/json' });
  reply.end(JSON.stringify(payload));
}

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  if (Number(request.headers['content-length']) > MAX_BODY_BYTES)
    throw new CommandError('Request body is too large.');
  let size = 0;
  const chunks: Buffer[] = [];
  let timedOut = false;
  // Absolute deadline for the whole body read so a slow/stalled client cannot
  // pin a connection open through the keep-alive window.
  const timer = setTimeout(() => {
    timedOut = true;
    request.destroy(new Error('Request body read timed out.'));
  }, BODY_READ_TIMEOUT_MS);
  timer.unref?.();
  try {
    for await (const chunk of request) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) throw new CommandError('Request body is too large.');
      chunks.push(chunk);
    }
  } catch (error) {
    if (timedOut) throw new CommandError('Request body read timed out.');
    throw error;
  } finally {
    clearTimeout(timer);
  }
  if (timedOut) throw new CommandError('Request body read timed out.');
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  } catch {
    throw new CommandError('Expected a JSON request object.');
  }
}

function abortedError(): Error {
  return Object.assign(new Error('Request cancelled.'), { name: 'AbortError' });
}

const RENAME_RETRY_DELAYS_MS = [15, 30, 60, 120];

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (
        !code ||
        !['EPERM', 'EBUSY', 'EACCES'].includes(code) ||
        attempt >= RENAME_RETRY_DELAYS_MS.length
      )
        throw error;
      await delay(RENAME_RETRY_DELAYS_MS[attempt]);
    }
  }
}

export class Server {
  readonly instanceId = randomUUID();
  private host: NativeMessagingHost | null = null;
  private lifecycle: ServerLifecycle = 'stopped';
  private starting?: Promise<void>;
  private stopping?: Promise<void>;
  private startAbort?: AbortController;
  private discoveryOwned = false;
  private restarting = false;
  private draining = false;
  private confirmationWindowUntil = 0;
  private handoffExitHandler?: () => Promise<void> | void;
  private buildFingerprint?: string;
  private extensionStatus?: ExtensionStatusProbe;
  private readonly remoteTransport: RemoteAccessTransportHook = DEFAULT_LOCAL_ONLY_TRANSPORT;
  private tailscaleServer?: ReturnType<typeof createServer>;
  private tailscaleListenHost?: string;
  private tailscaleBindError?: string;
  private tailscaleProbeImpl: TailscaleProbeFn = probeTailscaleRuntime;
  private tailscaleStatusCache?: { homeDir: string; at: number; status: GatewayTailscaleStatus };
  private readonly requests = new Map<string, RequestState>();
  private readonly context = new Set<string>();
  private readonly discoveryPath = join(TOKEN_DIR, 'host.json');
  private requestedPortValue?: number;
  private readonly server = createServer((request, reply) => {
    void this.dispatch(request, reply).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      const code =
        error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
          ? ((error as { code: string }).code as string)
          : undefined;
      const hint =
        error && typeof error === 'object' && typeof (error as { hint?: unknown }).hint === 'string'
          ? ((error as { hint: string }).hint as string)
          : undefined;
      // A body-read timeout destroys the request/socket; never write a
      // response to an already-destroyed or completed reply.
      if (reply.destroyed || reply.writableEnded) return;
      if (error instanceof GatewayDenied) send(reply, 403, { code: error.code, message });
      else if (error instanceof CommandLockError)
        send(reply, error.status, { code: error.code, message });
      else if (error instanceof CommandError) send(reply, 400, { code: error.code, message });
      else if (code === 'protocol_incompatible' || code === 'protocol_invalid')
        send(reply, 426, { code, message, ...(hint ? { hint } : {}) });
      else if (code === 'capability_unsupported')
        send(reply, 409, { code, message, ...(hint ? { hint } : {}) });
      else send(reply, 500, { code: 'command_failed', message });
    });
  });

  constructor() {
    this.server.headersTimeout = 10_000;
    this.server.requestTimeout = 300_000;
    this.server.maxConnections = 128;
  }

  get isRunning() {
    return this.server.listening;
  }

  get port() {
    const address = this.server.address();
    return address && typeof address !== 'string' ? address.port : undefined;
  }

  public getActiveRequestSummaries(): CanvasRequest[] {
    return Array.from(this.requests.entries(), ([requestId, state]) => ({
      requestId,
      command: state.command,
      startedAt: state.startedAt,
      profileScope: state.profileScope,
      taskId: state.taskId,
      ...(state.workflowId ? { workflowId: state.workflowId } : {}),
      ...(state.workflowRunId ? { workflowRunId: state.workflowRunId } : {}),
    }));
  }

  public abortGatewayClientRequests(clientId?: string): number {
    let aborted = 0;
    for (const state of this.requests.values()) {
      if (!state.gatewayClientId || (clientId && state.gatewayClientId !== clientId)) continue;
      if (state.stage !== 'cancelled') {
        state.stage = 'cancelled';
        state.stageStartedAt = Date.now();
        state.stages.push({ stage: 'cancelled', at: state.stageStartedAt });
      }
      state.controller.abort();
      aborted += 1;
    }
    return aborted;
  }

  private finishRequest(requestId: string, state: RequestState): void {
    this.requests.delete(requestId);
    if (!state.profileScope || state.stage === 'dispatching') return;
    const outcome =
      state.controller.signal.aborted || state.stage === 'cancelling' ? 'cancelled' : state.stage;
    try {
      recordCanvasResult(
        browserPawHome(),
        {
          requestId,
          command: state.command,
          startedAt: state.startedAt,
          profileScope: state.profileScope,
          taskId: state.taskId,
          ...(state.workflowId ? { workflowId: state.workflowId } : {}),
          ...(state.workflowRunId ? { workflowRunId: state.workflowRunId } : {}),
          resultCount: state.resultCount,
        },
        outcome,
      );
    } catch {
      return;
    }
  }

  private filterGatewaySearchResponse<
    T extends { results?: Array<{ url?: string }>; citations?: Array<{ url?: string }> },
  >(result: T, allowedDomains?: string[]): T {
    if (!allowedDomains?.length) return result;
    const allowUrl = (raw?: string) => {
      if (!raw) return false;
      try {
        return isGatewayDomainAllowed(new URL(raw).hostname, allowedDomains);
      } catch {
        return false;
      }
    };
    return {
      ...result,
      ...(Array.isArray(result.results)
        ? { results: result.results.filter((item) => allowUrl(item.url)) }
        : {}),
      ...(Array.isArray(result.citations)
        ? { citations: result.citations.filter((item) => allowUrl(item.url)) }
        : {}),
    };
  }

  private filterGatewayCommandResult<
    T extends {
      content: Array<{ type: string; text?: string }>;
      structuredContent?: Record<string, unknown>;
      isError?: boolean;
    },
  >(commandName: string, result: T, client: GatewayClientView): T {
    if (!client.allowedDomains?.length || !result.structuredContent) return result;
    if (commandName === 'websearch') {
      const filtered = this.filterGatewaySearchResponse(
        result.structuredContent as {
          results?: Array<{ url?: string }>;
          citations?: Array<{ url?: string }>;
        },
        client.allowedDomains,
      );
      return {
        ...result,
        structuredContent: filtered,
        content: [{ type: 'text', text: JSON.stringify(filtered, null, 2) }],
      };
    }
    if (commandName === 'tabs' || commandName === 'tab list' || commandName === 'window list') {
      const allowUrl = (raw: unknown) => {
        if (typeof raw !== 'string') return false;
        try {
          return isGatewayDomainAllowed(new URL(raw).hostname, client.allowedDomains);
        } catch {
          return false;
        }
      };
      const sc = result.structuredContent;
      const next: Record<string, unknown> = { ...sc };
      if (Array.isArray(sc.tabs)) {
        next.tabs = sc.tabs.filter(
          (tab) => tab && typeof tab === 'object' && allowUrl((tab as { url?: unknown }).url),
        );
      }
      if (Array.isArray(sc.windows)) {
        next.windows = sc.windows.map((win) => {
          if (!win || typeof win !== 'object') return win;
          const w = win as { tabs?: unknown[] };
          return Array.isArray(w.tabs)
            ? {
                ...w,
                tabs: w.tabs.filter(
                  (tab) =>
                    tab && typeof tab === 'object' && allowUrl((tab as { url?: unknown }).url),
                ),
              }
            : win;
        });
      }
      return {
        ...result,
        structuredContent: next,
        content: [{ type: 'text', text: JSON.stringify(next, null, 2) }],
      };
    }
    return result;
  }

  private gatewayUrlVisible(client: GatewayClientView, raw: string) {
    if (!client.allowedDomains?.length) return true;
    try {
      return isGatewayDomainAllowed(new URL(raw).hostname, client.allowedDomains);
    } catch {
      return false;
    }
  }

  private gatewayContext(client: GatewayClientView) {
    const currentProfile = () => this.host?.getCanvasIdentity?.()?.profileScope;
    return {
      client,
      homeDir: browserPawHome(),
      profileScope: currentProfile(),
      currentProfile,
      allowPlugins: client.scopes.includes('plugins'),
      allowBrowserEscalation:
        client.scopes.includes('interact') && client.scopes.includes('plugins'),
    };
  }

  private authorizeResearch(
    client: GatewayClientView,
    search?: SearchCoreRequest,
    fetch?: WebfetchCapabilityRequest,
  ) {
    const policy = this.gatewayContext(client);
    const scopes: GatewayPermissionScope[] = search ? ['search'] : ['webfetch'];
    const sites: string[] = [];
    const urls: string[] = [];
    if (search) {
      if ((search.fetchCount ?? 0) > 0) scopes.push('webfetch');
      if (search.sourcePolicy === 'plugin_only') scopes.push('plugins');
      if (search.site) sites.push(search.site);
      sites.push(...extractInlineSiteHosts(search.query));
      if (!policy.allowPlugins) search.pluginCandidatePolicy = 'disabled';
      if (!policy.allowBrowserEscalation) search.browserEscalationPolicy = 'never';
      if (client.allowedDomains?.length === 1 && !sites.length)
        search.site = client.allowedDomains[0];
    }
    if (fetch) {
      const target = fetch.url ?? fetch.input ?? '';
      const wantsPlugin = Boolean(
        fetch.pluginId || fetch.pluginInputs || fetch.sourcePolicy === 'plugin_only',
      );
      if (wantsPlugin) scopes.push('plugins');
      if (!wantsPlugin && !/^https?:\/\//i.test(target)) scopes.push('search');
      if (fetch.site) sites.push(fetch.site);
      for (const candidate of [fetch.url, fetch.input]) {
        if (!candidate) continue;
        if (/^https?:\/\//i.test(candidate)) urls.push(candidate);
        else sites.push(...extractInlineSiteHosts(candidate));
      }
      if (!policy.allowPlugins) fetch.allowPlugin = false;
      if (!policy.allowBrowserEscalation) fetch.browserEscalationPolicy = 'never';
    }
    const check = checkGatewayClientTargetConstraints(client, {
      requiredScopes: scopes,
      urls,
      sites,
      profileScope: policy.profileScope,
    });
    if (!check.ok) throw new GatewayDenied(check.message);
    if (fetch?.pluginId) {
      const match = checkGatewayPluginDomainAccess(client, policy.homeDir, fetch.pluginId);
      if (!match.ok) throw new GatewayDenied(match.message);
    }
    return scopes;
  }

  private async runResearch(
    request: IncomingMessage,
    reply: ServerResponse,
    command: 'websearch' | 'webfetch',
    body: Record<string, unknown>,
    gatewayClient?: GatewayClientView,
  ) {
    if (this.draining || this.restarting)
      return send(reply, 503, { code: this.draining ? 'draining' : 'restarting' });
    const search = command === 'websearch' ? parseSearchRequestBody(body) : undefined;
    const fetch = command === 'webfetch' ? parseWebfetchRequestBody(body) : undefined;
    if (gatewayClient) this.authorizeResearch(gatewayClient, search, fetch);
    const requestId = randomUUID();
    const controller = new AbortController();
    const startedAt = Date.now();
    const workflowLink = workflowExecutionContext.getStore();
    const state: RequestState = {
      controller,
      command,
      startedAt,
      stage: 'dispatching',
      stageStartedAt: startedAt,
      stages: [{ stage: 'dispatching', at: startedAt }],
      profileScope: this.host?.getCanvasIdentity?.()?.profileScope,
      ...(workflowLink
        ? {
            workflowId: workflowLink.workflowId,
            ...(workflowLink.workflowRunId ? { workflowRunId: workflowLink.workflowRunId } : {}),
          }
        : {}),
      ...(gatewayClient ? { gatewayClientId: gatewayClient.id } : {}),
    };
    const abort = () => {
      if (!reply.writableEnded) controller.abort();
    };
    this.requests.set(requestId, state);
    request.once('aborted', abort);
    reply.once('close', abort);
    try {
      const execute = async () =>
        search
          ? runSearchCore(search, controller.signal)
          : runWebfetchCapability(fetch!, controller.signal);
      const result = gatewayClient
        ? await gatewayRequestPolicy.run(this.gatewayContext(gatewayClient), execute)
        : await execute();
      if (gatewayClient) {
        const recheck = authorizeGatewayClientById(browserPawHome(), gatewayClient.id);
        if (!recheck.ok) {
          state.stage = 'cancelled';
          return send(reply, recheck.code === 'forbidden' ? 403 : 401, {
            code: recheck.code,
            message: 'Gateway client authorization changed while the request was running.',
          });
        }
        if (
          !sameGatewayGrant(gatewayClient, recheck.client) ||
          controller.signal.aborted ||
          state.profileScope !== this.host?.getCanvasIdentity?.()?.profileScope
        ) {
          state.stage = 'cancelled';
          return send(reply, 403, {
            code: 'forbidden',
            message: 'Client permissions changed while running.',
          });
        }
        if (command === 'webfetch' && recheck.client.allowedDomains?.length) {
          const finalUrl = (result as { finalUrl?: string }).finalUrl;
          if (finalUrl) {
            const finalCheck = checkGatewayClientTargetConstraints(recheck.client, {
              urls: [finalUrl],
              profileScope: state.profileScope,
            });
            if (!finalCheck.ok) {
              state.stage = 'cancelled';
              return send(reply, 403, { code: finalCheck.code, message: finalCheck.message });
            }
          }
        }
        state.stage = result.ok ? 'completed' : 'failed';
        const filtered = this.filterGatewaySearchResponse(
          result as { results?: Array<{ url?: string }>; citations?: Array<{ url?: string }> },
          recheck.client.allowedDomains,
        );
        state.resultCount = canvasResultCount(command, filtered);
        return send(reply, 200, filtered);
      }
      state.stage = result.ok ? 'completed' : 'failed';
      state.resultCount = canvasResultCount(command, result);
      return send(reply, 200, result);
    } catch (error) {
      if (gatewayClient && controller.signal.aborted) {
        state.stage = 'cancelled';
        return send(reply, 403, { code: 'forbidden', message: 'Client request was cancelled.' });
      }
      state.stage = 'failed';
      throw error;
    } finally {
      request.removeListener('aborted', abort);
      reply.removeListener('close', abort);
      this.finishRequest(requestId, state);
    }
  }

  private async verifyGatewayCommands(
    client: GatewayClientView,
    commands: ParsedCommand[],
    signal: AbortSignal,
  ): Promise<{
    ok: true;
    requiredScopes: GatewayPermissionScope[];
    allowPlugins: boolean;
    allowBrowserEscalation: boolean;
  }> {
    const homeDir = browserPawHome();
    const profileScope = this.host?.getCanvasIdentity?.()?.profileScope;
    const scopeSet = new Set<GatewayPermissionScope>();
    let needsTabUrls = false;
    let checksActiveIfMissing = false;
    const tabIds = new Set<number>();
    let allowPlugins = client.scopes.includes('plugins');

    for (const command of commands) {
      const cls = classifyGatewayCommand(command);
      if (!cls.ok) throw new CommandLockError(403, cls.code, cls.message);
      if (client.allowedTaskIds?.length) {
        const task = command.options.task;
        if (
          (task !== undefined &&
            (typeof task !== 'string' || !client.allowedTaskIds.includes(task))) ||
          (!task && !['websearch', 'webfetch'].includes(command.name)) ||
          (command.name.startsWith('task ') && task === undefined)
        ) {
          throw new CommandLockError(403, 'forbidden', 'Select an authorized task with --task.');
        }
      }
      if (
        client.allowedDomains?.length &&
        /^(?:history |bookmark |window |group |context$|context learn |task list|recipe list|recipe find|eval$|javascript$|nav$|tab move|task borrow|task release)/.test(
          command.name,
        )
      ) {
        throw new CommandLockError(
          403,
          'forbidden',
          'Use a command with a verifiable site target.',
        );
      }
      if (command.name === 'webfetch' && cls.disallowsPluginPivot) {
        allowPlugins = false;
      }
      const check = checkGatewayClientTargetConstraints(client, {
        requiredScopes: cls.requiredScopes,
        urls: cls.urls,
        sites: cls.sites,
        profileScope,
      });
      if (!check.ok) throw new CommandLockError(403, check.code, check.message);
      if (cls.pluginId) {
        const pluginCheck = checkGatewayPluginDomainAccess(
          client,
          homeDir,
          cls.pluginId,
          command.name.startsWith('recipe ') ? (command.options.kind ?? null) : 'skill',
          command.name !== 'recipe show',
        );
        if (!pluginCheck.ok) throw new CommandLockError(403, pluginCheck.code, pluginCheck.message);
      }
      for (const scope of cls.requiredScopes) scopeSet.add(scope);
      if (cls.requiresTabUrlCheck) {
        needsTabUrls = true;
        for (const id of cls.tabIds) tabIds.add(id);
      }
      if (cls.checksActiveTabIfMissing) checksActiveIfMissing = true;
    }

    if (client.allowedDomains?.length && (needsTabUrls || checksActiveIfMissing)) {
      const inventory = await this.extensionCommandData('get_windows_and_tabs', {}, signal);
      const windows = Array.isArray(inventory.windows) ? inventory.windows : [];
      const allTabs: Array<{ tabId?: number; url?: string; active?: boolean }> = [];
      for (const win of windows) {
        if (win && typeof win === 'object' && Array.isArray((win as { tabs?: unknown }).tabs)) {
          allTabs.push(
            ...(win as { tabs: Array<{ tabId?: number; url?: string; active?: boolean }> }).tabs,
          );
        }
      }
      const targetTabs =
        tabIds.size > 0
          ? allTabs.filter((tab) => typeof tab.tabId === 'number' && tabIds.has(tab.tabId))
          : allTabs.filter((tab) => tab.active === true);
      if (targetTabs.length === 0 || (tabIds.size && targetTabs.length !== tabIds.size)) {
        throw new CommandLockError(
          403,
          'forbidden',
          'Target tab could not be resolved against allowed domains.',
        );
      }
      for (const tab of targetTabs) {
        const tabCheck = checkGatewayClientTargetConstraints(client, {
          urls: typeof tab.url === 'string' ? [tab.url] : ['invalid://missing'],
          profileScope,
        });
        if (!tabCheck.ok) throw new CommandLockError(403, tabCheck.code, tabCheck.message);
      }
    }

    return {
      ok: true,
      requiredScopes: [...scopeSet],
      allowPlugins: allowPlugins && client.scopes.includes('plugins'),
      allowBrowserEscalation:
        client.scopes.includes('interact') && client.scopes.includes('plugins'),
    };
  }

  private async handleGatewayMcp(
    request: IncomingMessage,
    reply: ServerResponse,
    gatewayClient: GatewayClientView,
  ) {
    if (request.method !== 'POST') {
      return send(reply, 405, {
        code: 'method_not_allowed',
        message: 'MCP endpoint accepts POST.',
      });
    }
    if (!gatewayClient.mcpEnabled || !gatewayClient.scopes.includes('mcp')) {
      return send(reply, 403, {
        code: 'forbidden',
        message: 'MCP access is disabled for this client.',
      });
    }
    const body = await readJsonBody(request);
    const requestId = randomUUID();
    const controller = new AbortController();
    const startedAt = Date.now();
    const state: RequestState = {
      controller,
      command: 'mcp',
      startedAt,
      stage: 'dispatching',
      stageStartedAt: startedAt,
      stages: [{ stage: 'dispatching', at: startedAt }],
      profileScope: this.host?.getCanvasIdentity?.()?.profileScope,
      gatewayClientId: gatewayClient.id,
    };
    const abort = () => {
      if (!reply.writableEnded) controller.abort();
    };
    this.requests.set(requestId, state);
    request.once('aborted', abort);
    reply.once('close', abort);
    const homeDir = browserPawHome();
    try {
      const rpcResult = await gatewayRequestPolicy.run(this.gatewayContext(gatewayClient), () =>
        handleMcpJsonRpc(body, {
          homeDir,
          client: gatewayClient,
          signal: controller.signal,
          executeTool: async (liveClient, toolName, args, signal) => {
            const profileScope = this.host?.getCanvasIdentity?.()?.profileScope;
            if (toolName === 'browserpaw_websearch' || toolName === 'browserpaw_webfetch') {
              const requiredScopes: GatewayPermissionScope[] = [];
              try {
                const search =
                  toolName === 'browserpaw_websearch' ? parseSearchRequestBody(args) : undefined;
                const fetch = search ? undefined : parseWebfetchRequestBody(args);
                requiredScopes.push(...this.authorizeResearch(liveClient, search, fetch));
                const raw = search
                  ? await runSearchCore(search, signal)
                  : await runWebfetchCapability(fetch!, signal);
                if ('finalUrl' in raw && raw.finalUrl && /^https?:\/\//i.test(raw.finalUrl)) {
                  const finalCheck = checkGatewayClientTargetConstraints(liveClient, {
                    profileScope,
                    urls: [raw.finalUrl],
                  });
                  if (!finalCheck.ok)
                    return { ok: false, status: 403, payload: finalCheck, requiredScopes };
                }
                const data = this.filterGatewaySearchResponse(raw, liveClient.allowedDomains);
                return { ok: raw.ok, status: 200, payload: data, requiredScopes };
              } catch (error) {
                if (error instanceof GatewayDenied || signal.aborted)
                  return {
                    ok: false,
                    status: 403,
                    payload: {
                      code: 'forbidden',
                      message: error instanceof Error ? error.message : 'Cancelled.',
                    },
                    requiredScopes,
                  };
                if (!(error instanceof CommandError)) throw error;
                return {
                  ok: false,
                  status: 400,
                  rpcErrorCode: -32602,
                  payload: { code: 'invalid_params', message: error.message },
                  requiredScopes,
                };
              }
            }
            if (toolName === 'browserpaw_route') {
              const requiredScopes: GatewayPermissionScope[] = ['plugins'];
              const url = typeof args.url === 'string' ? args.url.trim() : '';
              const check = checkGatewayClientTargetConstraints(liveClient, {
                requiredScopes,
                urls: [url],
                profileScope,
              });
              if (!check.ok) return { ok: false, status: 403, payload: check, requiredScopes };
              return {
                ok: true,
                status: 200,
                payload: { route: resolveUnifiedPluginRoute(url, []) },
                requiredScopes,
              };
            }
            if (toolName === 'browserpaw_plugin_run') {
              const requiredScopes: GatewayPermissionScope[] = ['plugins'];
              const pluginId = typeof args.pluginId === 'string' ? args.pluginId.trim() : '';
              const url = typeof args.url === 'string' ? args.url.trim() : '';
              const check = checkGatewayClientTargetConstraints(liveClient, {
                requiredScopes,
                urls: url ? [url] : [],
                profileScope,
              });
              if (!check.ok) return { ok: false, status: 403, payload: check, requiredScopes };
              const pluginCheck = checkGatewayPluginDomainAccess(liveClient, homeDir, pluginId);
              if (!pluginCheck.ok)
                return { ok: false, status: 403, payload: pluginCheck, requiredScopes };
              const inputs =
                args.inputs && typeof args.inputs === 'object' && !Array.isArray(args.inputs)
                  ? (args.inputs as Record<string, unknown>)
                  : undefined;
              const raw = await runWebfetchCapability(
                {
                  pluginId,
                  ...(url ? { url } : {}),
                  ...(inputs ? { pluginInputs: inputs } : {}),
                  browserEscalationPolicy: liveClient.scopes.includes('interact')
                    ? 'auto'
                    : 'never',
                },
                signal,
              );
              if (liveClient.allowedDomains?.length && raw.finalUrl) {
                const finalCheck = checkGatewayClientTargetConstraints(liveClient, {
                  urls: [raw.finalUrl],
                  profileScope,
                });
                if (!finalCheck.ok)
                  return { ok: false, status: 403, payload: finalCheck, requiredScopes };
              }
              return { ok: raw.ok, status: 200, payload: raw, requiredScopes };
            }
            if (toolName === 'browserpaw_workflow_list') {
              const requiredScopes: GatewayPermissionScope[] = ['workflows'];
              if (!profileScope) {
                return {
                  ok: false,
                  status: 409,
                  payload: { code: 'profile_required', message: 'Reconnect the browser profile.' },
                  requiredScopes,
                };
              }
              const list = visibleWorkflowState(profileHome(homeDir, profileScope), (url) =>
                this.gatewayUrlVisible(liveClient, url),
              );
              const filtered = liveClient.allowedWorkflowIds?.length
                ? list.workflows.filter((item) =>
                    isGatewayWorkflowAllowed(item.id, liveClient.allowedWorkflowIds),
                  )
                : list.workflows;
              return { ok: true, status: 200, payload: { workflows: filtered }, requiredScopes };
            }
            if (toolName === 'browserpaw_workflow_resume') {
              const requiredScopes: GatewayPermissionScope[] = ['workflows'];
              const id = typeof args.id === 'string' ? args.id.trim() : '';
              if (!profileScope) {
                return {
                  ok: false,
                  status: 409,
                  payload: { code: 'profile_required', message: 'Reconnect the browser profile.' },
                  requiredScopes,
                };
              }
              const check = checkGatewayClientTargetConstraints(liveClient, {
                requiredScopes,
                profileScope,
                workflowId: id,
              });
              if (!check.ok) return { ok: false, status: 403, payload: check, requiredScopes };
              try {
                const dir = profileHome(homeDir, profileScope);
                if (
                  !visibleWorkflowState(dir, (url) =>
                    this.gatewayUrlVisible(liveClient, url),
                  ).workflows.some((item) => item.id === id)
                )
                  throw new Error('No authorized workflow found.');
                const canRead = (url: string) => this.gatewayUrlVisible(liveClient, url);
                await continueWorkflow(
                  {
                    dir,
                    signal,
                    homeDir,
                    dispatch: dispatchCommand,
                    current: () => profileScope === this.host?.getCanvasIdentity?.()?.profileScope,
                    canRead,
                  },
                  id,
                );
                const workflows = visibleWorkflowState(dir, canRead).workflows.filter(
                  (item) => item.id === id,
                );
                return { ok: true, status: 200, payload: { workflows }, requiredScopes };
              } catch (error) {
                if (error instanceof GatewayDenied)
                  return {
                    ok: false,
                    status: 403,
                    payload: { code: 'forbidden', message: error.message },
                    requiredScopes,
                  };
                return {
                  ok: false,
                  status: 404,
                  payload: {
                    code: 'workflow_not_found',
                    message: error instanceof Error ? error.message : String(error),
                  },
                  requiredScopes,
                };
              }
            }
            if (toolName === 'browserpaw_learning_suggest') {
              const requiredScopes: GatewayPermissionScope[] = ['learning'];
              const suggestions = listLearningSuggestions(homeDir)
                .filter((item) => isGatewayDomainAllowed(item.host, liveClient.allowedDomains))
                .map((item) => summarizeLearningSuggestion(item));
              return { ok: true, status: 200, payload: { suggestions }, requiredScopes };
            }
            if (toolName === 'browserpaw_command') {
              if (
                !Array.isArray(args.argv) ||
                args.argv.length < 1 ||
                args.argv.length > 64 ||
                !args.argv.every((item) => typeof item === 'string' && item.trim().length > 0)
              ) {
                return {
                  ok: false,
                  status: 400,
                  rpcErrorCode: -32602,
                  payload: {
                    code: 'invalid_params',
                    message: 'argv must be a non-empty array of 1 to 64 strings.',
                  },
                  requiredScopes: [],
                };
              }
            }
            const cliArgv: string[] =
              toolName === 'browserpaw_tabs'
                ? ['tabs']
                : toolName === 'browserpaw_read_page'
                  ? ['observe', '--tab', String(args.tabId ?? '')]
                  : toolName === 'browserpaw_open'
                    ? ['open', String(args.url ?? '')]
                    : toolName === 'browserpaw_click'
                      ? ['click', String(args.target ?? ''), '--tab', String(args.tabId ?? '')]
                      : toolName === 'browserpaw_command'
                        ? (args.argv as string[])
                        : [];
            if (!cliArgv.length) {
              return {
                ok: false,
                status: 403,
                payload: { code: 'forbidden', message: `Unsupported MCP tool "${toolName}".` },
                requiredScopes: [],
              };
            }
            let parsedCmd: ParsedCommand;
            let policy;
            try {
              parsedCmd = parseCommand(cliArgv);
              policy = await this.verifyGatewayCommands(liveClient, [parsedCmd], signal);
            } catch (error) {
              if (error instanceof CommandError) {
                return {
                  ok: false,
                  status: 400,
                  rpcErrorCode: -32602,
                  payload: { code: error.code, message: error.message },
                  requiredScopes: [],
                };
              }
              if (error instanceof GatewayDenied) {
                return {
                  ok: false,
                  status: 403,
                  payload: { code: error.code, message: error.message },
                  requiredScopes: [],
                };
              }
              if (error instanceof CommandLockError) {
                return {
                  ok: false,
                  status: error.status,
                  payload: { code: error.code, message: error.message },
                  requiredScopes: [],
                };
              }
              throw error;
            }
            const raw = await gatewayRequestPolicy.run(
              {
                ...this.gatewayContext(liveClient),
                allowPlugins: policy.allowPlugins,
                allowBrowserEscalation: policy.allowBrowserEscalation,
              },
              () => dispatchCommand(parsedCmd, signal),
            );
            const filteredRaw = this.filterGatewayCommandResult(parsedCmd.name, raw, liveClient);
            const presented = applyHostResultPresentation(filteredRaw, parsedCmd);
            return {
              ok: !presented.isError,
              status: 200,
              payload: presented,
              requiredScopes: policy.requiredScopes,
            };
          },
        }),
      );
      if (
        state.profileScope !== this.host?.getCanvasIdentity?.()?.profileScope ||
        controller.signal.aborted
      )
        return send(reply, 403, { code: 'forbidden', message: 'Gateway call was cancelled.' });
      state.stage = rpcResult.status < 400 ? 'completed' : 'failed';
      if (rpcResult.response === null) {
        if (!reply.destroyed && !reply.writableEnded) {
          reply.writeHead(rpcResult.status);
          reply.end();
        }
        return;
      }
      return send(reply, rpcResult.status, rpcResult.response);
    } catch (error) {
      state.stage = controller.signal.aborted ? 'cancelled' : 'failed';
      throw error;
    } finally {
      request.removeListener('aborted', abort);
      reply.removeListener('close', abort);
      this.finishRequest(requestId, state);
    }
  }

  get requestedPort(): number | undefined {
    return this.requestedPortValue;
  }

  getBuildFingerprint(): string | undefined {
    return this.buildFingerprint;
  }

  setNativeHost(host: NativeMessagingHost) {
    if (this.host !== host) this.invalidateExtensionStatus();
    this.host = host;
  }

  setHandoffExitHandler(handler?: () => Promise<void> | void): void {
    this.handoffExitHandler = handler;
  }

  setConfirmationWindowUntilForTests(untilMs: number): void {
    this.confirmationWindowUntil = untilMs;
  }

  async start(port: number, host: NativeMessagingHost): Promise<void> {
    if (this.lifecycle === 'running') return;
    if (this.lifecycle === 'starting' && this.starting) return this.starting;
    if (this.lifecycle === 'stopping' && this.stopping) await this.stopping;
    // `lifecycle` may have become 'running' while we awaited a concurrent stop.
    if ((this.lifecycle as ServerLifecycle) === 'running') return;

    this.lifecycle = 'starting';
    this.setNativeHost(host);
    const abort = new AbortController();
    this.startAbort = abort;
    const run = this.performStart(port, abort.signal);
    this.starting = run;
    try {
      await run;
      if (!abort.signal.aborted && this.lifecycle === 'starting') this.lifecycle = 'running';
    } catch (error) {
      if (this.lifecycle === 'starting') this.lifecycle = 'stopped';
      throw error;
    } finally {
      if (this.starting === run) this.starting = undefined;
      if (this.startAbort === abort) this.startAbort = undefined;
      if (abort.signal.aborted && this.lifecycle === 'starting') this.lifecycle = 'stopped';
    }
  }

  private listenOnce(targetPort: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const onError = (error: unknown) => {
        this.server.removeListener('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        this.server.removeListener('error', onError);
        resolve();
      };
      this.server.once('error', onError);
      this.server.once('listening', onListening);
      try {
        this.server.listen(targetPort, '127.0.0.1');
      } catch (error) {
        this.server.removeListener('listening', onListening);
        this.server.removeListener('error', onError);
        reject(error);
      }
    });
  }

  private async performStart(port: number, signal: AbortSignal): Promise<void> {
    try {
      await initializeBridgeToken();
      if (signal.aborted) return;
      const canFallbackOnEacces = !process.env.BROWSERPAW_PORT?.trim();
      const maxAttempts = port > 0 ? 15 : 1;
      let listenPort = port;
      let usedEaccesFallback = false;
      for (let attempt = 1; ; attempt++) {
        try {
          await this.listenOnce(listenPort);
          break;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'EADDRINUSE' && listenPort > 0 && attempt < maxAttempts) {
            await delay(150);
            if (signal.aborted) return;
            continue;
          }
          if (code === 'EACCES' && listenPort > 0 && canFallbackOnEacces && !usedEaccesFallback) {
            usedEaccesFallback = true;
            listenPort = 0;
            if (signal.aborted) return;
            continue;
          }
          throw error;
        }
      }
      if (signal.aborted) {
        await this.closeServerConnections();
        return;
      }
      this.requestedPortValue = port;
      if (usedEaccesFallback && this.port !== undefined) {
        console.error(
          `[NativeHost] Port 127.0.0.1:${port} was denied (EACCES); listening on fallback port 127.0.0.1:${this.port}`,
        );
      }
      this.buildFingerprint ??= await this.computeBuildFingerprint();
      if (signal.aborted) {
        await this.closeServerConnections();
        return;
      }
      const temporary = this.discoveryPath + '.' + process.pid + '.' + randomUUID() + '.tmp';
      const launcherInfo = readRuntimeLauncherInfo();
      try {
        await writeFile(
          temporary,
          JSON.stringify({
            port: this.port,
            pid: process.pid,
            version: CURRENT_VERSION,
            protocol: 1,
            protocolRange: { ...CLI_HOST_PROTOCOL_RANGE },
            capabilities: [...HOST_CLI_CAPABILITIES],
            service: 'browserpaw-native-host',
            instanceId: this.instanceId,
            ...(this.buildFingerprint ? { buildFingerprint: this.buildFingerprint } : {}),
            ...(launcherInfo.hostSlotId ? { hostSlotId: launcherInfo.hostSlotId } : {}),
            ...(launcherInfo.launcherVersion !== undefined
              ? { launcherVersion: launcherInfo.launcherVersion }
              : {}),
            persistenceSchemaVersion: launcherInfo.persistenceSchemaVersion,
          }),
          { flag: 'wx', mode: 0o600 },
        );
        if (signal.aborted) {
          await this.closeServerConnections();
          return;
        }
        await renameWithRetry(temporary, this.discoveryPath);
        this.discoveryOwned = true;
      } catch (error) {
        await this.closeServerConnections();
        throw error;
      } finally {
        await rm(temporary, { force: true });
      }
      await this.syncTailscaleListener().catch(() => undefined);
    } catch (error) {
      await this.closeServerConnections();
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (this.lifecycle === 'stopping' && this.stopping) return this.stopping;
    const wasStarting = this.lifecycle === 'starting';
    this.lifecycle = 'stopping';
    this.startAbort?.abort();
    const run = (async () => {
      if (wasStarting && this.starting) {
        try {
          await this.starting;
        } catch {
          // start() reports its own failure to the original caller.
        }
      }
      this.invalidateExtensionStatus();
      for (const request of this.requests.values()) request.controller.abort();
      await this.closeServerConnections();
      await this.removeHostJson();
      if (this.lifecycle === 'stopping') this.lifecycle = 'stopped';
    })();
    this.stopping = run;
    try {
      await run;
    } finally {
      if (this.stopping === run) this.stopping = undefined;
      this.restarting = false;
      this.draining = false;
    }
  }

  private async closeServerConnections(): Promise<void> {
    this.requestedPortValue = undefined;
    await this.closeTailscaleServer();
    if (!this.server.listening) return;
    await new Promise<void>((resolve, reject) => {
      this.server.close((error) => (error ? reject(error) : resolve()));
      this.server.closeAllConnections?.();
    });
  }

  private async removeHostJson(): Promise<void> {
    try {
      const raw = await readFile(this.discoveryPath, 'utf8');
      let info: { instanceId?: unknown; pid?: unknown } | undefined;
      try {
        const parsed = JSON.parse(raw) as unknown;
        info =
          parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as { instanceId?: unknown; pid?: unknown })
            : undefined;
      } catch {
        info = undefined;
      }
      // A newer Host may have replaced host.json with its own instanceId. In
      // that case we must never delete it, even if this process originally
      // owned the file.
      const hasForeignInstance =
        info !== undefined &&
        typeof info.instanceId === 'string' &&
        info.instanceId !== this.instanceId;
      const matchesInstance = info !== undefined && info.instanceId === this.instanceId;
      const matchesLegacyPid =
        info !== undefined && info.instanceId === undefined && info.pid === process.pid;
      // When the file is unreadable but we did write it and it was not replaced,
      // it is still safe to remove.
      const ownedButUnreadable = info === undefined && this.discoveryOwned;
      if (!hasForeignInstance && (matchesInstance || matchesLegacyPid || ownedButUnreadable))
        await rm(this.discoveryPath, { force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        // Never fail shutdown because of a discovery-file race.
      }
    } finally {
      this.discoveryOwned = false;
    }
  }

  private invalidateExtensionStatus() {
    const probe = this.extensionStatus;
    this.extensionStatus = undefined;
    probe?.controller.abort();
  }

  private getExtensionStatus(fresh: boolean) {
    const host = this.host;
    if (!host?.isConnected) {
      this.invalidateExtensionStatus();
      return undefined;
    }
    const nativeProtocol =
      typeof host.getProtocolNegotiation === 'function' ? host.getProtocolNegotiation() : null;
    if (nativeProtocol && !nativeProtocol.ok) {
      this.invalidateExtensionStatus();
      return undefined;
    }
    const cached = this.extensionStatus;
    if (cached && (cached.expiresAt === undefined || (!fresh && cached.expiresAt > Date.now())))
      return cached.promise;

    const doctorVerbose =
      !nativeProtocol ||
      (typeof host.hasExtensionCapability === 'function'
        ? host.hasExtensionCapability(NATIVE_CAPABILITIES.DOCTOR_VERBOSE_V1)
        : true);
    const handshakeIdentity =
      typeof host.getExtensionIdentity === 'function' ? host.getExtensionIdentity() : null;
    const controller = new AbortController();
    const probe: ExtensionStatusProbe = {
      controller,
      promise: Promise.resolve()
        .then(() =>
          host.sendRequestToExtensionAndWait(
            { name: TOOL_NAMES.BROWSER.DOCTOR, args: doctorVerbose ? { verbose: true } : {} },
            NativeMessageType.CALL_TOOL,
            2500,
            controller.signal,
          ),
        )
        .then((response) =>
          response?.status === 'success' && response.data && !response.data.isError
            ? (tryParseCallResult(response.data) ?? undefined)
            : undefined,
        )
        .catch(() => undefined)
        .then((extension) => {
          if (this.extensionStatus !== probe) return undefined;
          const merged =
            extension && !doctorVerbose && handshakeIdentity
              ? {
                  ...extension,
                  ...(handshakeIdentity.extensionId && !extension.extensionId
                    ? { extensionId: handshakeIdentity.extensionId }
                    : {}),
                  ...(handshakeIdentity.extensionVersion && !extension.manifestVersion
                    ? { manifestVersion: handshakeIdentity.extensionVersion }
                    : {}),
                  ...(handshakeIdentity.extensionBuildId && !extension.buildId
                    ? { buildId: handshakeIdentity.extensionBuildId }
                    : {}),
                }
              : extension;
          if (!host.isConnected || typeof merged?.manifestVersion !== 'string') {
            this.extensionStatus = undefined;
            return undefined;
          }
          probe.expiresAt = Date.now() + EXTENSION_STATUS_TTL_MS;
          return merged;
        }),
    };
    this.extensionStatus = probe;
    return probe.promise;
  }

  private async computeBuildFingerprint(): Promise<string | undefined> {
    const envBundle = resolveHostBundlePathFromEnv();
    const entry = process.argv[1];
    const candidates = [
      ...(envBundle ? [envBundle] : []),
      ...(entry && (basename(entry) === 'host.cjs' || basename(entry) === 'index.ts')
        ? [entry]
        : []),
      join(__dirname, 'host.cjs'),
    ];
    for (const candidate of candidates) {
      try {
        const bytes = await readFile(candidate);
        return createHash('sha256').update(bytes).digest('hex').slice(0, 16);
      } catch {
        // Try the next candidate; source tests do not ship a bundled host.cjs.
      }
    }
    return undefined;
  }

  private observeConfirmationWindow(result: unknown): void {
    if (!result || typeof result !== 'object') return;
    const content = (result as { content?: unknown }).content;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      const text = (block as { text?: unknown }).text;
      if (typeof text !== 'string') continue;
      if (text.includes('confirmation_required') || text.includes('CONFIRMATION_TRAP')) {
        this.confirmationWindowUntil = Date.now() + CONFIRMATION_WINDOW_MS;
        return;
      }
    }
  }

  async evaluateUpdaterIdle(options: { ignoreDraining?: boolean } = {}): Promise<HostIdleSnapshot> {
    const reasons: string[] = [];
    const inFlightRequests = this.requests.size;
    const commandLocks = this.context.size;
    const pendingNativeRequests =
      typeof this.host?.getPendingRequestCount === 'function'
        ? this.host.getPendingRequestCount()
        : 0;
    const activeTabReservations = getActiveTabReservationCount();
    const activeManagementOps = getActiveManagementOperationCount();
    const fileLeaseStatus =
      typeof this.host?.getActiveFileLeaseStatus === 'function'
        ? this.host.getActiveFileLeaseStatus()
        : fileHandler.getActiveLeaseStatus();
    const activeFileLeases = fileLeaseStatus.count;
    const extensionConnected = this.host?.isConnected === true;
    const draining = this.draining;
    const restarting = this.restarting;

    let activeTasks = 0;
    let activeTaskLeases = 0;
    let pendingPageCreations = 0;
    let activeTaskDownloads = 0;
    let pendingTaskConfirmation = false;
    let ledgerUncertain = false;
    try {
      const { ledger } = await readTaskLedger(taskLedgerFile(), {
        quarantineCorrupt: false,
      });
      for (const task of Object.values(ledger.tasks)) {
        if (task.status === 'active') activeTasks += 1;
        pendingPageCreations += task.pendingCreations.length;
        if (task.pendingCreations.length > 0) pendingTaskConfirmation = true;
        for (const page of task.pages) {
          if (
            task.status === 'active' &&
            page.ownership === 'owned' &&
            (page.state === 'active' || page.navigationPending === true || Boolean(page.recovery))
          ) {
            activeTaskLeases += 1;
          }
          if (page.navigationPending === true || Boolean(page.recovery)) {
            pendingTaskConfirmation = true;
          }
        }
        if (Array.isArray(task.downloads)) {
          for (const item of task.downloads) {
            if (item.state === 'inProgress' || item.state === 'unknown') {
              activeTaskDownloads += 1;
            }
          }
        }
      }
    } catch {
      ledgerUncertain = true;
    }

    const confirmationWindowActive =
      Date.now() < this.confirmationWindowUntil || pendingTaskConfirmation;

    if (restarting) reasons.push('restarting');
    if (draining && !options.ignoreDraining) reasons.push('draining');
    if (!extensionConnected) reasons.push('extension_disconnected');
    if (inFlightRequests > 0) reasons.push('in_flight_requests');
    if (commandLocks > 0) reasons.push('command_locks_active');
    if (pendingNativeRequests > 0) reasons.push('pending_native_requests');
    if (activeTabReservations > 0) reasons.push('active_tab_reservations');
    if (activeManagementOps > 0) reasons.push('active_management_operations');
    if (fileLeaseStatus.uncertain) reasons.push('file_leases_uncertain');
    else if (activeFileLeases > 0) reasons.push('active_file_leases');
    if (ledgerUncertain) reasons.push('task_ledger_uncertain');
    if (activeTasks > 0) reasons.push('active_tasks');
    if (activeTaskLeases > 0) reasons.push('active_task_leases');
    if (pendingPageCreations > 0) reasons.push('pending_page_creations');
    if (activeTaskDownloads > 0) reasons.push('active_task_downloads');
    if (confirmationWindowActive) reasons.push('confirmation_window_active');

    const launcherInfo = readRuntimeLauncherInfo();
    return {
      idle: reasons.length === 0,
      reasons,
      details: {
        inFlightRequests,
        pendingNativeRequests,
        activeTabReservations,
        activeManagementOps,
        activeFileLeases,
        activeTasks,
        activeTaskLeases,
        pendingPageCreations,
        activeTaskDownloads,
        confirmationWindowActive,
        extensionConnected,
        draining,
        restarting,
        pid: process.pid,
        instanceId: this.instanceId,
        version: CURRENT_VERSION,
        ...(this.buildFingerprint ? { buildFingerprint: this.buildFingerprint } : {}),
        ...(launcherInfo.hostSlotId ? { hostSlotId: launcherInfo.hostSlotId } : {}),
      },
    };
  }

  private async performHandoffShutdown(): Promise<void> {
    try {
      await this.stop();
    } catch {
      // Best-effort stop during graceful handoff.
    } finally {
      releaseTaskLedgerWriter();
    }
    if (this.handoffExitHandler) {
      await this.handoffExitHandler();
      return;
    }
    if (process.env.NODE_ENV !== 'test') {
      process.exit(0);
    }
  }

  private async dispatch(
    request: IncomingMessage,
    reply: ServerResponse,
    transportSource: 'loopback' | 'tailscale_ip' = 'loopback',
  ) {
    const host = request.headers.host;
    const normalizedHost = typeof host === 'string' ? host.trim().toLowerCase() : '';
    const port = this.port ?? 0;
    const pathname = (() => {
      try {
        return new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
      } catch {
        return request.url ?? '/';
      }
    })();
    const allowedHosts =
      port === 80 ? ['127.0.0.1', '127.0.0.1:80'] : port > 0 ? [`127.0.0.1:${port}`] : [];
    const remoteAddress = request.socket?.remoteAddress;
    const isLoopbackPeer =
      transportSource === 'loopback' &&
      (!remoteAddress ||
        remoteAddress === '127.0.0.1' ||
        remoteAddress === '::1' ||
        remoteAddress === '::ffff:127.0.0.1');
    const hasTailscaleProxyHeaders =
      request.headers['tailscale-user-login'] !== undefined ||
      request.headers['x-forwarded-for'] !== undefined;
    const isLocalHostMatch = Boolean(normalizedHost && allowedHosts.includes(normalizedHost));
    let isRemoteRequest =
      transportSource === 'tailscale_ip' || !isLoopbackPeer || hasTailscaleProxyHeaders;
    if (!isLocalHostMatch || isRemoteRequest) {
      const homeDir = browserPawHome();
      const tailscaleStatus = this.getTailscaleStatus(homeDir);
      const allowedRemoteHosts = allowedTailscaleHostsForStatus(tailscaleStatus, port);
      const remoteAllowed =
        tailscaleStatus.remoteApiBaseUrl &&
        isGatewayExternalEnabled(homeDir) &&
        ((transportSource === 'tailscale_ip' &&
          tailscaleStatus.mode === 'tailnet_ip' &&
          allowedRemoteHosts.has(normalizedHost)) ||
          (transportSource === 'loopback' &&
            tailscaleStatus.mode === 'serve' &&
            (allowedRemoteHosts.has(normalizedHost) ||
              (isLocalHostMatch && hasTailscaleProxyHeaders))));
      if (!remoteAllowed) {
        return send(reply, 403, { code: 'forbidden', message: 'Use the local BrowserPaw CLI.' });
      }
      isRemoteRequest = true;
    }
    const originHeader = request.headers.origin;
    if (originHeader !== undefined) {
      if (isRemoteRequest) {
        return send(reply, 403, {
          code: 'forbidden',
          message: 'Browser cross-origin requests are not allowed over remote Tailscale transport.',
        });
      }
      const origin = Array.isArray(originHeader) ? '' : originHeader;
      const isManagePath = pathname === '/manage' || pathname === '/manage/';
      const originAllowed = isManagePath
        ? allowedLoopbackOriginsFor(port).includes(origin)
        : ORIGIN_AWARE_API_PATHS.has(pathname) && isAllowedApiOrigin(origin, port);
      if (!originAllowed) {
        return send(reply, 403, { code: 'forbidden', message: 'Use the local BrowserPaw CLI.' });
      }
    }
    if (
      isRemoteRequest &&
      (pathname === '/manage' ||
        pathname === '/manage/' ||
        pathname === '/ping' ||
        pathname === '/v1/management' ||
        pathname === '/v1/restart' ||
        pathname.startsWith('/v1/updater/'))
    ) {
      return send(reply, 403, {
        code: 'forbidden',
        message:
          'Remote Tailscale clients cannot access local management, ping, or updater endpoints.',
      });
    }
    if (request.method === 'GET' && (pathname === '/manage' || pathname === '/manage/')) {
      const fetchSite = request.headers['sec-fetch-site'];
      if (
        fetchSite !== undefined &&
        (Array.isArray(fetchSite) || !['none', 'same-origin', 'same-site'].includes(fetchSite))
      ) {
        return send(reply, 403, {
          code: 'forbidden',
          message: 'Local management page is restricted to loopback navigation.',
        });
      }
      const rendered = renderLocalManagementPage({
        port,
        version: CURRENT_VERSION,
        boundary: this.remoteTransport.describe(),
      });
      if (!reply.destroyed && !reply.writableEnded) {
        reply.writeHead(200, rendered.headers);
        reply.end(rendered.html);
      }
      return;
    }
    if (request.method === 'GET' && request.url === '/ping') {
      const fetchSite = request.headers['sec-fetch-site'];
      if (fetchSite !== undefined && (Array.isArray(fetchSite) || fetchSite !== 'none'))
        return send(reply, 403, { code: 'forbidden', message: 'Use the local BrowserPaw CLI.' });
      const launcherInfo = readRuntimeLauncherInfo();
      return send(reply, 200, {
        status: 'ok',
        service: 'browserpaw-native-host',
        version: CURRENT_VERSION,
        protocol: 1,
        protocolRange: { ...CLI_HOST_PROTOCOL_RANGE },
        capabilities: [...HOST_CLI_CAPABILITIES],
        instanceId: this.instanceId,
        pid: process.pid,
        ...(launcherInfo.hostSlotId ? { hostSlotId: launcherInfo.hostSlotId } : {}),
        ...(launcherInfo.launcherVersion !== undefined
          ? { launcherVersion: launcherInfo.launcherVersion }
          : {}),
        persistenceSchemaVersion: launcherInfo.persistenceSchemaVersion,
      });
    }
    const token = request.headers['x-browserpaw-token'];
    const bearerToken = extractBearerToken(request.headers.authorization);
    let gatewayClient: GatewayClientView | undefined;
    if (token !== undefined && !isRemoteRequest) {
      if (typeof token !== 'string' || !isValidBridgeToken(token))
        return send(reply, 401, {
          code: 'unauthorized',
          message: 'Local BrowserPaw credentials are invalid.',
        });
    } else if (bearerToken) {
      const auth = authenticateGatewayClient(browserPawHome(), bearerToken);
      if (!auth.ok) {
        return send(reply, auth.code === 'forbidden' ? 403 : 401, {
          code: auth.code,
          message:
            auth.code === 'revoked'
              ? 'Gateway client token has been revoked.'
              : 'Gateway client credentials are invalid.',
        });
      }
      gatewayClient = auth.client;
      const profileCheck = checkGatewayClientTargetConstraints(gatewayClient, {
        profileScope: this.host?.getCanvasIdentity?.()?.profileScope,
      });
      if (!profileCheck.ok) return send(reply, 403, profileCheck);
    } else {
      return send(reply, 401, {
        code: 'unauthorized',
        message: isRemoteRequest
          ? 'Remote Tailscale access requires an authorized gateway client Bearer token.'
          : 'Local BrowserPaw credentials are invalid.',
      });
    }
    if (pathname === '/mcp') {
      if (!gatewayClient) {
        return send(reply, 401, {
          code: 'unauthorized',
          message: 'MCP requires an authorized gateway client Bearer token.',
        });
      }
      return this.handleGatewayMcp(request, reply, gatewayClient);
    }
    if (
      gatewayClient &&
      (pathname === '/v1/management' ||
        pathname === '/v1/restart' ||
        pathname.startsWith('/v1/updater/'))
    ) {
      return send(reply, 403, {
        code: 'forbidden',
        message: 'External gateway clients cannot access host management or updater endpoints.',
      });
    }
    const cliRangeHeader = request.headers['x-browserpaw-protocol-range'];
    if (cliRangeHeader !== undefined) {
      const headerValue = Array.isArray(cliRangeHeader) ? cliRangeHeader[0] : cliRangeHeader;
      const parsedRange = parseProtocolRangeHeader(headerValue);
      if (!parsedRange.ok) {
        return send(reply, 426, {
          code: 'protocol_invalid',
          message: parsedRange.reason,
          hint: 'Run browserpaw setup or use a valid BrowserPaw CLI build.',
          protocolRange: { ...CLI_HOST_PROTOCOL_RANGE },
        });
      }
      const overlapMin = Math.max(CLI_HOST_PROTOCOL_RANGE.min, parsedRange.range.min);
      const overlapMax = Math.min(CLI_HOST_PROTOCOL_RANGE.max, parsedRange.range.max);
      if (overlapMin > overlapMax) {
        return send(reply, 426, {
          code: 'protocol_incompatible',
          message: `No common cli_host protocol version: host supports v${CLI_HOST_PROTOCOL_RANGE.min}-v${CLI_HOST_PROTOCOL_RANGE.max}, cli supports v${parsedRange.range.min}-v${parsedRange.range.max}.`,
          hint: 'Run browserpaw setup or restart the BrowserPaw Native Host so the CLI and Host share a supported protocol version.',
          protocolRange: { ...CLI_HOST_PROTOCOL_RANGE },
        });
      }
    }

    if (
      request.method === 'GET' &&
      (request.url === '/v1/status' || request.url === '/v1/status?fresh=1')
    ) {
      const statusHost = this.host;
      const extension = await this.getExtensionStatus(request.url === '/v1/status?fresh=1');
      const connected = this.host?.isConnected === true;
      const nativeNegotiation =
        connected &&
        this.host === statusHost &&
        typeof statusHost?.getProtocolNegotiation === 'function'
          ? statusHost.getProtocolNegotiation()
          : null;
      const extensionHandshakeIdentity =
        connected &&
        this.host === statusHost &&
        typeof statusHost?.getExtensionIdentity === 'function'
          ? statusHost.getExtensionIdentity()
          : null;
      const launcherInfo = readRuntimeLauncherInfo();
      return send(reply, 200, {
        protocol: 1,
        protocolRange: { ...CLI_HOST_PROTOCOL_RANGE },
        capabilities: [...HOST_CLI_CAPABILITIES],
        version: CURRENT_VERSION,
        service: 'browserpaw-native-host',
        instanceId: this.instanceId,
        ...(this.buildFingerprint ? { buildFingerprint: this.buildFingerprint } : {}),
        ...(launcherInfo.hostSlotId ? { hostSlotId: launcherInfo.hostSlotId } : {}),
        ...(launcherInfo.launcherVersion !== undefined
          ? { launcherVersion: launcherInfo.launcherVersion }
          : {}),
        persistenceSchemaVersion: launcherInfo.persistenceSchemaVersion,
        connected,
        pid: process.pid,
        port: this.port,
        extension:
          connected &&
          this.host === statusHost &&
          (!gatewayClient || gatewayClient.scopes.includes('observe'))
            ? extension
            : undefined,
        ...(nativeNegotiation ? { nativeProtocol: summarizeNegotiation(nativeNegotiation) } : {}),
        ...(!gatewayClient && extensionHandshakeIdentity ? { extensionHandshakeIdentity } : {}),
      });
    }
    if (request.method === 'GET' && request.url === '/v1/capabilities') {
      if (gatewayClient)
        return send(reply, 200, {
          scopes: gatewayClient.scopes,
          mcpEnabled: gatewayClient.mcpEnabled,
        });
      const statusHost = this.host;
      const connected = statusHost?.isConnected === true;
      const nativeNegotiation =
        connected && typeof statusHost?.getProtocolNegotiation === 'function'
          ? statusHost.getProtocolNegotiation()
          : null;
      return send(
        reply,
        200,
        buildUnifiedCapabilityCatalog(undefined, {
          nativeProtocol: nativeNegotiation ? summarizeNegotiation(nativeNegotiation) : null,
          hostBuildFingerprint: this.buildFingerprint,
        }),
      );
    }
    if (request.method === 'GET' && request.url === '/v1/updater/idle') {
      const snapshot = await this.evaluateUpdaterIdle();
      return send(reply, 200, snapshot);
    }
    const requestMatch =
      request.method === 'GET'
        ? /^\/v1\/requests\/([a-f0-9-]{36})$/i.exec(request.url ?? '')
        : null;
    if (requestMatch) {
      const state = this.requests.get(requestMatch[1]);
      if (!state) return send(reply, 404, { code: 'request_not_found' });
      if (gatewayClient && state.gatewayClientId !== gatewayClient.id) {
        return send(reply, 404, { code: 'request_not_found' });
      }
      const now = Date.now();
      return send(reply, 200, {
        requestId: requestMatch[1],
        command: state.command,
        stage: state.stage,
        startedAt: state.startedAt,
        stageStartedAt: state.stageStartedAt,
        elapsedMs: Math.max(0, now - state.startedAt),
        stages: state.stages,
      });
    }
    if (request.method !== 'POST') return send(reply, 404, { code: 'not_found' });
    if (request.url === '/v1/management') {
      const body = await readJsonBody(request);
      if (typeof body.action !== 'string') throw new CommandError('Management action is required.');
      const result = await handleManagementOperation(
        {
          action: body.action as ManagementRequestPayload['action'],
          ...(body.params === undefined ? {} : { params: body.params as Record<string, unknown> }),
        },
        { host: this.host, server: this },
      );
      return send(reply, 200, result);
    }
    if (request.url === '/v1/search' || request.url === '/v1/webfetch') {
      return this.runResearch(
        request,
        reply,
        request.url === '/v1/search' ? 'websearch' : 'webfetch',
        await readJsonBody(request),
        gatewayClient,
      );
    }
    if (request.url === '/v1/restart') {
      if (this.restarting)
        return send(reply, 409, {
          code: 'restarting',
          message: 'Native host is already restarting.',
        });
      if (this.draining)
        return send(reply, 409, {
          code: 'draining',
          message: 'Native host is draining for an update handoff.',
        });
      if (this.requests.size)
        return send(reply, 409, { message: 'Browser commands are in flight.' });
      const host = this.host;
      if (!host?.isConnected)
        return send(reply, 503, { message: 'Browser extension is disconnected.' });
      this.restarting = true;
      reply.once('finish', () => {
        void host
          .sendRequestToExtensionAndWait({}, 'reload_extension', 2000)
          .catch((error: unknown) => {
            console.error('Extension reload was not acknowledged:', error);
          })
          .finally(() => {
            void this.stop().catch(() => {});
          });
      });
      return send(reply, 202, { reloadRequested: true });
    }
    if (request.url === '/v1/updater/handoff') {
      if (this.restarting) {
        return send(reply, 409, {
          code: 'restarting',
          reasons: ['restarting'],
          message: 'Native host is already restarting.',
        });
      }
      if (this.draining) {
        return send(reply, 409, {
          code: 'draining',
          reasons: ['draining'],
          message: 'Native host is already draining for an update handoff.',
        });
      }
      const body = await readJsonBody(request);
      if (this.restarting) {
        return send(reply, 409, {
          code: 'restarting',
          reasons: ['restarting'],
          message: 'Native host is already restarting.',
        });
      }
      if (this.draining) {
        return send(reply, 409, {
          code: 'draining',
          reasons: ['draining'],
          message: 'Native host is already draining for an update handoff.',
        });
      }
      const expectedPid = body.expectedCurrentPid;
      if (expectedPid !== undefined && expectedPid !== process.pid) {
        return send(reply, 409, {
          code: 'pid_mismatch',
          reasons: ['pid_mismatch'],
          message: 'Expected host PID does not match the running Native Host.',
        });
      }
      this.draining = true;
      const snapshot = await this.evaluateUpdaterIdle({ ignoreDraining: true });
      if (!snapshot.idle || this.restarting || this.requests.size > 0 || this.context.size > 0) {
        this.draining = false;
        const reasons = snapshot.reasons.length ? snapshot.reasons : ['host_busy'];
        return send(reply, 409, {
          code: 'busy',
          reasons,
          details: snapshot.details,
          message: 'Native host is not idle for update handoff.',
        });
      }
      reply.once('finish', () => {
        void this.performHandoffShutdown();
      });
      return send(reply, 202, {
        accepted: true,
        draining: true,
        pid: process.pid,
        instanceId: this.instanceId,
      });
    }
    if (request.url === '/v1/route') {
      const body = await readJsonBody(request);
      const url = typeof body.url === 'string' ? body.url : '';
      if (gatewayClient) {
        const hasRouteScope =
          gatewayClient.scopes.includes('plugins') || gatewayClient.scopes.includes('observe');
        if (!hasRouteScope) {
          return send(reply, 403, {
            code: 'forbidden',
            message: 'Gateway client lacks plugins or observe scope for route lookup.',
          });
        }
        const targetCheck = checkGatewayClientTargetConstraints(gatewayClient, {
          urls: url ? [url] : [],
          profileScope: this.host?.getCanvasIdentity?.()?.profileScope,
        });
        if (!targetCheck.ok) {
          return send(reply, 403, { code: targetCheck.code, message: targetCheck.message });
        }
      }
      if (body.inputs !== undefined && !Array.isArray(body.inputs)) {
        throw new CommandError('Expected route inputs to be an array of strings.');
      }
      const rawInputs = Array.isArray(body.inputs) ? body.inputs : [];
      if (rawInputs.some((item) => typeof item !== 'string')) {
        throw new CommandError('Expected route inputs to be strings.');
      }
      if (body.id !== undefined && typeof body.id !== 'string') {
        throw new CommandError('Expected route id to be a string.');
      }
      try {
        const route = resolveUnifiedPluginRoute(url, rawInputs as string[], body.id);
        return send(reply, 200, { route });
      } catch (error) {
        if (error instanceof CommandError) throw error;
        throw new CommandError(error instanceof Error ? error.message : String(error));
      }
    }
    if (request.url !== '/v1/run' && request.url !== '/v1/cancel')
      return send(reply, 404, { code: 'not_found' });
    if (request.url === '/v1/run' && this.restarting)
      return send(reply, 503, {
        code: 'restarting',
        message: 'Native host is restarting.',
      });
    if (request.url === '/v1/run' && this.draining)
      return send(reply, 503, {
        code: 'draining',
        message: 'Native host is draining for an update handoff.',
      });
    const { requestId, argv, input, displayAgentId } = await readJsonBody(request);
    const actor =
      typeof displayAgentId === 'string' && /^[a-zA-Z0-9._:@-]{1,64}$/.test(displayAgentId)
        ? displayAgentId
        : undefined;
    if (typeof requestId !== 'string' || !/^[a-f0-9-]{36}$/i.test(requestId))
      throw new CommandError('Expected a valid request ID.');
    if (request.url === '/v1/cancel') {
      const state = this.requests.get(requestId);
      if (gatewayClient && state && state.gatewayClientId !== gatewayClient.id) {
        return send(reply, 200, { cancelled: false });
      }
      if (state && state.stage === 'dispatching') {
        state.stage = 'cancelling';
        state.stageStartedAt = Date.now();
        state.stages.push({ stage: 'cancelling', at: state.stageStartedAt });
      }
      state?.controller.abort();
      return send(reply, 200, { cancelled: Boolean(state) });
    }
    if (this.restarting)
      return send(reply, 503, {
        code: 'restarting',
        message: 'Native host is restarting.',
      });
    if (this.draining)
      return send(reply, 503, {
        code: 'draining',
        message: 'Native host is draining for an update handoff.',
      });
    if (!Array.isArray(argv) || !argv.length || argv.some((part) => typeof part !== 'string'))
      throw new CommandError('Expected a CLI argument array.');
    let command;
    try {
      command = parseCommand(argv);
    } catch (error) {
      throw new CommandError(error instanceof Error ? error.message : String(error));
    }
    if (command.name === 'agent state') {
      const [phase] = command.operands;
      if (input !== undefined || command.operands.length !== 1 || !isAgentPhase(phase)) {
        throw new CommandError('Expected one fixed Agent phase, without any free text.');
      }
      if (
        phase === 'done' &&
        !command.options.tab &&
        !command.options.task &&
        typeof command.options.agent === 'string'
      ) {
        const agentId = command.options.agent;
        if (
          !/^[a-zA-Z0-9._:@-]{1,64}$/.test(agentId) ||
          ['primary', 'default'].includes(agentId) ||
          command.options.role ||
          command.options.handoff ||
          command.options['retry-key']
        )
          throw new CommandError('Ending an Agent requires only its explicit instance ID.');
        const current = this.host;
        const forwarded = Boolean(
          current?.isConnected &&
          current.getProtocolNegotiation?.()?.ok &&
          current.hasExtensionCapability?.(NATIVE_CAPABILITIES.AGENT_PHASE_V1) &&
          current.hasExtensionCapability?.(NATIVE_CAPABILITIES.AGENT_SWARM_V1),
        );
        if (forwarded)
          current!.sendMessage({
            type: NativeMessageType.AGENT_PHASE,
            payload: { phase, agentId, scope: 'agent' },
          });
        return send(reply, 200, {
          result: { content: [{ type: 'text', text: JSON.stringify({ forwarded }) }] },
        });
      }
      const { taskId, tabId } = createCommandContext(command, new AbortController().signal);
      if (Boolean(taskId) === Boolean(tabId)) {
        throw new CommandError('Select exactly one --task or --tab for the Agent phase.');
      }
      const rawAgent = command.options.agent ?? actor;
      if (
        rawAgent !== undefined &&
        (typeof rawAgent !== 'string' || !/^[a-zA-Z0-9._:@-]{1,64}$/.test(rawAgent))
      ) {
        throw new CommandError('Invalid --agent identifier for Agent phase.');
      }
      const rawRole = command.options.role;
      if (rawRole !== undefined && rawRole !== 'primary' && rawRole !== 'secondary') {
        throw new CommandError('Expected --role to be primary or secondary.');
      }
      const rawHandoff = command.options.handoff;
      if (
        rawHandoff !== undefined &&
        rawHandoff !== 'login' &&
        rawHandoff !== 'verify' &&
        rawHandoff !== 'choose' &&
        rawHandoff !== 'confirm'
      ) {
        throw new CommandError('Expected --handoff to be login, verify, choose, or confirm.');
      }
      const rawRetryKey = command.options['retry-key'];
      if (
        rawRetryKey !== undefined &&
        (typeof rawRetryKey !== 'string' || !/^[a-zA-Z0-9._:-]{1,64}$/.test(rawRetryKey))
      ) {
        throw new CommandError('Invalid --retry-key identifier for Agent phase.');
      }
      const page = taskId ? getLearningTaskPage(taskId, taskPrefix + taskId) : undefined;
      const target = page?.tabId ?? tabId;
      const host = this.host;
      const forwarded = Boolean(
        target &&
        (!taskId || page?.documentId) &&
        host?.isConnected &&
        host.getProtocolNegotiation?.()?.ok &&
        host.hasExtensionCapability?.(NATIVE_CAPABILITIES.AGENT_PHASE_V1),
      );
      if (forwarded) {
        const supportsSwarm = Boolean(
          host!.hasExtensionCapability?.(NATIVE_CAPABILITIES.AGENT_SWARM_V1),
        );
        const effectivePhase: AgentPhase =
          !supportsSwarm && phase === 'question'
            ? 'waiting'
            : !supportsSwarm && phase === 'retrying'
              ? 'acting'
              : phase;
        const payload: AgentPhasePayload = {
          tabId: target!,
          phase: effectivePhase,
          ...(page?.documentId ? { documentId: page.documentId } : {}),
          ...(supportsSwarm && rawAgent
            ? { agentId: rawAgent, agentColor: resolveSwarmCursorColor(rawAgent) }
            : {}),
          ...(supportsSwarm && rawRole ? { role: rawRole as AgentCursorRole } : {}),
          ...(supportsSwarm && rawHandoff
            ? { handoffReason: rawHandoff as AgentHandoffReason }
            : {}),
          ...(supportsSwarm && rawRetryKey ? { retryKey: rawRetryKey } : {}),
        };
        host!.sendMessage({
          type: NativeMessageType.AGENT_PHASE,
          payload,
        });
      }
      return send(reply, 200, {
        result: { content: [{ type: 'text', text: JSON.stringify({ forwarded }) }] },
      });
    }
    const batch =
      command.name === 'batch'
        ? batchCommands(resolveBatchInput(command, input), command.options)
        : undefined;
    if (this.requests.has(requestId))
      return send(reply, 409, {
        code: 'busy',
        message: 'A command is already running for this page, task, or profile command group.',
      });
    let gatewayPolicy:
      | {
          requiredScopes: GatewayPermissionScope[];
          allowPlugins: boolean;
          allowBrowserEscalation: boolean;
        }
      | undefined;
    if (gatewayClient) {
      const tmpAbort = new AbortController();
      gatewayPolicy = await this.verifyGatewayCommands(
        gatewayClient,
        batch ? batch : [command],
        tmpAbort.signal,
      );
    }

    // Register request state and the disconnect hook BEFORE resolving locks so
    // that /v1/cancel and /v1/restart observe in-flight requests immediately,
    // even while lock resolution is still awaiting the task ledger or extension.
    const controller = new AbortController();
    const startedAt = Date.now();
    const workflowLink = workflowExecutionContext.getStore();
    const requestState: RequestState = {
      controller,
      command: command.name,
      profileScope: this.host?.getCanvasIdentity?.()?.profileScope,
      taskId: typeof command.options.task === 'string' ? command.options.task : undefined,
      ...(workflowLink
        ? {
            workflowId: workflowLink.workflowId,
            ...(workflowLink.workflowRunId ? { workflowRunId: workflowLink.workflowRunId } : {}),
          }
        : {}),
      ...(gatewayClient ? { gatewayClientId: gatewayClient.id } : {}),
      startedAt,
      stage: 'dispatching',
      stageStartedAt: startedAt,
      stages: [{ stage: 'dispatching', at: startedAt }],
    };
    const markCancelled = () => {
      if (requestState.stage !== 'cancelled') {
        requestState.stage = 'cancelled';
        requestState.stageStartedAt = Date.now();
        requestState.stages.push({ stage: 'cancelled', at: requestState.stageStartedAt });
      }
      controller.abort();
    };
    const abort = () => {
      if (requestState.stage === 'dispatching') markCancelled();
      else controller.abort();
    };
    let active = true;
    const owned = new Set<string>();
    let keys = new Set<string>();
    const reserveTab = (tabId: number) => {
      if (!active) return false;
      const key = `tab:${tabId}`;
      if (keys.has(key) || owned.has(key)) return true;
      if (this.context.has(key)) return false;
      this.context.add(key);
      owned.add(key);
      keys.add(key);
      return true;
    };
    this.requests.set(requestId, requestState);
    reply.once('close', abort);
    try {
      if (controller.signal.aborted) {
        markCancelled();
        return send(reply, 499, { code: 'cancelled', message: 'Request cancelled.' });
      }
      try {
        keys = await this.resolveCommandLocks(
          batch ? [command, ...batch] : [command],
          controller.signal,
        );
      } catch (error) {
        if (controller.signal.aborted) {
          markCancelled();
          return send(reply, 499, { code: 'cancelled', message: 'Request cancelled.' });
        }
        throw error;
      }
      if (controller.signal.aborted) {
        markCancelled();
        return send(reply, 499, { code: 'cancelled', message: 'Request cancelled.' });
      }
      if ([...keys].some((key) => this.context.has(key)))
        return send(reply, 409, {
          code: 'busy',
          message: 'A command is already running for this page, task, or profile command group.',
        });
      for (const key of keys) {
        this.context.add(key);
        owned.add(key);
      }
      let idleForLearning = false;
      if (command.name === 'context learn claim' && !gatewayClient) {
        const snapshot = await this.evaluateUpdaterIdle();
        idleForLearning =
          this.requests.size === 1 &&
          this.context.size === owned.size &&
          snapshot.reasons.every(
            (reason) => reason === 'in_flight_requests' || reason === 'command_locks_active',
          );
      }
      const executeDispatch = () =>
        commandDisplayAgent.run(gatewayClient ? undefined : actor, () =>
          commandTabReservation.run(reserveTab, () =>
            captureCliLearning(
              command,
              controller.signal,
              () =>
                command.name.startsWith('workflow ')
                  ? dispatchWorkflow(command, controller.signal, input, {
                      currentProfile: () => this.host?.getCanvasIdentity?.()?.profileScope,
                      dispatch: dispatchCommand,
                    })
                  : idleForLearning
                    ? dispatchCommand(command, controller.signal, input, batch, true)
                    : dispatchCommand(command, controller.signal, input, batch),
              batch,
            ),
          ),
        );
      const result =
        gatewayClient && gatewayPolicy
          ? await gatewayRequestPolicy.run(
              { ...this.gatewayContext(gatewayClient), ...gatewayPolicy },
              executeDispatch,
            )
          : await executeDispatch();
      if (gatewayClient && gatewayPolicy) {
        const recheck = authorizeGatewayClientById(browserPawHome(), gatewayClient.id);
        if (!recheck.ok) {
          requestState.stage = 'cancelled';
          return send(reply, recheck.code === 'forbidden' ? 403 : 401, {
            code: recheck.code,
            message: 'Gateway client authorization changed while the command was running.',
          });
        }
        if (
          !sameGatewayGrant(gatewayClient, recheck.client) ||
          requestState.controller.signal.aborted ||
          requestState.profileScope !== this.host?.getCanvasIdentity?.()?.profileScope
        ) {
          requestState.stage = 'cancelled';
          return send(reply, 403, {
            code: 'forbidden',
            message: 'Client permissions changed while running.',
          });
        }
        for (const scope of gatewayPolicy.requiredScopes) {
          if (!recheck.client.scopes.includes(scope)) {
            requestState.stage = 'cancelled';
            return send(reply, 403, {
              code: 'forbidden',
              message: `Scope "${scope}" was revoked while the command was running.`,
            });
          }
        }
      }
      const scopedResult = gatewayClient
        ? this.filterGatewayCommandResult(command.name, result, gatewayClient)
        : result;
      requestState.resultCount = canvasResultCount(command.name, scopedResult.structuredContent);
      const presented = applyHostResultPresentation(scopedResult, command);
      this.observeConfirmationWindow(presented);
      requestState.stage = controller.signal.aborted
        ? 'cancelled'
        : result.isError || result.structuredContent?.ok === false
          ? 'failed'
          : 'completed';
      requestState.stageStartedAt = Date.now();
      requestState.stages.push({ stage: requestState.stage, at: requestState.stageStartedAt });
      send(reply, 200, { result: presented });
    } catch (error) {
      if (controller.signal.aborted) {
        markCancelled();
        return send(reply, 499, { code: 'cancelled', message: 'Request cancelled.' });
      }
      requestState.stage = 'failed';
      requestState.stageStartedAt = Date.now();
      requestState.stages.push({ stage: 'failed', at: requestState.stageStartedAt });
      throw error;
    } finally {
      active = false;
      reply.removeListener('close', abort);
      this.finishRequest(requestId, requestState);
      for (const key of owned) this.context.delete(key);
    }
  }

  private async resolveCommandLocks(
    commands: ParsedCommand[],
    signal?: AbortSignal,
  ): Promise<Set<string>> {
    const checkAbort = () => {
      if (signal?.aborted) throw abortedError();
    };
    const keys = new Set<string>();
    const taskIds = new Set<string>();
    for (const { name, operands, options } of commands) {
      if (name === 'task cancel') continue;
      for (const key of commandLockKeys(options, name, operands)) keys.add(key);
      if (typeof options.task === 'string') taskIds.add(options.task);
    }
    let ledger: Awaited<ReturnType<typeof readTaskLedger>>['ledger'] | undefined;
    if (taskIds.size > 0) {
      try {
        ledger = (await readTaskLedger(taskLedgerFile())).ledger;
      } catch {
        // A missing or unreadable ledger still keeps the task-level lock.
      }
    }
    checkAbort();
    for (const command of commands) {
      if (!command.options.task || (command.name !== 'websearch' && command.name !== 'webfetch'))
        continue;
      const { taskId } = createCommandContext(command, signal ?? new AbortController().signal);
      const task = taskId && ledger?.tasks[taskId];
      if (
        !task ||
        task.status !== 'active' ||
        task.ownerSessionId !== taskPrefix + taskId ||
        !task.profileScope ||
        task.profileScope !== this.host?.getCanvasIdentity?.()?.profileScope
      ) {
        throw new CommandLockError(
          409,
          'task_unavailable',
          'Choose an active CLI task in this browser profile.',
        );
      }
      if (task.policy) {
        throw new CommandLockError(
          403,
          'task_domain_restricted',
          'External research is unavailable in a domain-restricted browser task.',
        );
      }
    }
    if (ledger) {
      for (const taskId of taskIds) {
        const task = ledger.tasks[taskId];
        if (!task) continue;
        for (const page of task.pages) {
          if (page.state === 'active' && Number.isSafeInteger(page.tabId) && page.tabId > 0)
            keys.add(`tab:${page.tabId}`);
        }
        for (const pending of task.pendingCreations) {
          const tabId = pending.tabId;
          if (typeof tabId === 'number' && Number.isSafeInteger(tabId) && tabId > 0)
            keys.add(`tab:${tabId}`);
        }
      }
    }

    checkAbort();
    const mutation = await this.resolveCommandMutationTabs(commands, signal);
    checkAbort();
    if (mutation.tabIds.size > 0) {
      try {
        ledger ??= (await readTaskLedger(taskLedgerFile())).ledger;
      } catch (error) {
        throw new CommandLockError(
          409,
          'task_ledger_unavailable',
          `Cannot verify active task pages before ${mutation.command}; refusing to mutate their tabs: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      checkAbort();
      const conflicts = [...mutation.tabIds].flatMap((tabId) => {
        const owners = Object.values(ledger!.tasks).filter(
          (task) =>
            task.status === 'active' &&
            task.pages.some(
              (page) =>
                page.state === 'active' &&
                page.tabId === tabId &&
                page.browserInstanceId === mutation.browserInstanceId,
            ),
        );
        return owners.length > 0
          ? [`tab ${tabId} is held by active task ${owners.map((task) => task.id).join(', ')}`]
          : [];
      });
      if (conflicts.length > 0) {
        throw new CommandLockError(
          409,
          'active_task_tab',
          `Refusing ${mutation.command} while ${conflicts.join('; ')}.`,
        );
      }
      for (const tabId of mutation.tabIds) keys.add(`tab:${tabId}`);
    }
    return keys;
  }

  private async resolveCommandMutationTabs(
    commands: ParsedCommand[],
    signal?: AbortSignal,
  ): Promise<{ command: string; tabIds: Set<number>; browserInstanceId?: string }> {
    const checkAbort = () => {
      if (signal?.aborted) throw abortedError();
    };
    const tabIds = new Set<number>();
    const windowIds = new Set<number>();
    const groupIds = new Set<number>();
    const names = new Set<string>();
    let explicitGroupTabs = false;
    for (const command of commands) {
      const name = String(command.name);
      if (name === 'group create' || name === 'group ungroup') {
        names.add(name);
        explicitGroupTabs = true;
        for (const operand of command.operands) {
          if (/^\d+$/.test(operand)) {
            const tabId = Number(operand);
            if (Number.isSafeInteger(tabId) && tabId > 0) tabIds.add(tabId);
          }
        }
      } else if (name === 'group close' || name === 'window close') {
        names.add(name);
        const operand = command.operands[0];
        if (!operand || !/^\d+$/.test(operand)) continue;
        const id = Number(operand);
        if (!Number.isSafeInteger(id) || id <= 0) continue;
        if (name === 'group close') groupIds.add(id);
        else windowIds.add(id);
      }
    }
    if (names.size === 0) return { command: 'tab mutation', tabIds };

    const commandLabel = [...names].join('/');
    let browserInstanceId: string | undefined;
    if (windowIds.size > 0 || groupIds.size > 0 || (explicitGroupTabs && tabIds.size > 0)) {
      const inventory = await this.extensionCommandData('get_windows_and_tabs', {}, signal);
      checkAbort();
      browserInstanceId =
        typeof inventory.browserInstanceId === 'string' && inventory.browserInstanceId
          ? inventory.browserInstanceId
          : undefined;
      if (!browserInstanceId) {
        throw new CommandLockError(
          409,
          'tab_scope_unresolved',
          `Cannot identify the current browser instance; refusing ${commandLabel}.`,
        );
      }
      if (windowIds.size > 0) {
        const windows = Array.isArray(inventory.windows) ? inventory.windows : [];
        for (const windowId of windowIds) {
          const window = windows.find(
            (candidate) =>
              candidate &&
              typeof candidate === 'object' &&
              (candidate as { windowId?: unknown }).windowId === windowId,
          ) as { tabs?: Array<{ tabId?: unknown }> } | undefined;
          if (!window || !Array.isArray(window.tabs)) {
            throw new CommandLockError(
              409,
              'tab_scope_unresolved',
              `Cannot resolve tabs for window ${windowId}; refusing ${commandLabel}.`,
            );
          }
          for (const tab of window.tabs) {
            if (typeof tab?.tabId === 'number' && Number.isSafeInteger(tab.tabId) && tab.tabId > 0)
              tabIds.add(tab.tabId);
          }
        }
      }
    }
    if (groupIds.size > 0) {
      const listing = await this.extensionCommandData('chrome_tab_group_list', {}, signal);
      checkAbort();
      const groups = Array.isArray(listing.groups) ? listing.groups : [];
      for (const groupId of groupIds) {
        const group = groups.find(
          (candidate) =>
            candidate &&
            typeof candidate === 'object' &&
            ((candidate as { id?: unknown }).id === groupId ||
              (candidate as { groupId?: unknown }).groupId === groupId),
        ) as { tabIds?: unknown } | undefined;
        if (!group || !Array.isArray(group.tabIds)) {
          throw new CommandLockError(
            409,
            'tab_scope_unresolved',
            `Cannot resolve tabs for group ${groupId}; refusing ${commandLabel}.`,
          );
        }
        for (const tabId of group.tabIds) {
          if (typeof tabId === 'number' && Number.isSafeInteger(tabId) && tabId > 0)
            tabIds.add(tabId);
        }
      }
    }
    return { command: commandLabel, tabIds, browserInstanceId };
  }

  private async extensionCommandData(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (!this.host?.isConnected)
      throw new CommandLockError(
        409,
        'tab_scope_unresolved',
        `Chrome extension is disconnected; refusing to ${name} without resolvable tab locks.`,
      );
    try {
      const response = await this.host.sendRequestToExtensionAndWait(
        { name, args },
        NativeMessageType.CALL_TOOL,
        15000,
        signal,
      );
      if (signal?.aborted) throw abortedError();
      if (response?.status !== 'success' || !response.data)
        throw new Error(response?.error || 'extension request failed');
      if (response.data.isError === true) throw new Error('extension tool returned an error');
      const data = tryParseCallResult(response.data);
      if (!data) throw new Error('extension tool returned no JSON payload');
      return data;
    } catch (error) {
      if (signal?.aborted) throw abortedError();
      throw new CommandLockError(
        409,
        'tab_scope_unresolved',
        `Cannot resolve tab locks for ${name}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  public setTailscaleProbeForTests(probe?: TailscaleProbeFn): void {
    this.tailscaleProbeImpl = probe ?? probeTailscaleRuntime;
    this.tailscaleStatusCache = undefined;
  }

  public getTailscaleStatus(
    homeDir = browserPawHome(),
    options?: { fresh?: boolean; probeImpl?: TailscaleProbeFn },
  ): GatewayTailscaleStatus {
    const now = Date.now();
    if (
      !options?.fresh &&
      !options?.probeImpl &&
      this.tailscaleStatusCache &&
      this.tailscaleStatusCache.homeDir === homeDir &&
      now - this.tailscaleStatusCache.at < 5_000
    ) {
      return this.tailscaleStatusCache.status;
    }
    const port = this.port ?? 0;
    const config = getGatewayTailscaleConfig(homeDir);
    const probe = (options?.probeImpl ?? this.tailscaleProbeImpl)(port, config.servePort);
    const status = buildGatewayTailscaleStatus({
      config,
      port,
      running: this.isRunning,
      probe,
      activeRemoteListenHost: this.tailscaleListenHost,
      bindError: this.tailscaleBindError,
    });
    if (!options?.probeImpl) {
      this.tailscaleStatusCache = { homeDir, at: now, status };
    }
    return status;
  }

  private async closeTailscaleServer(): Promise<void> {
    const server = this.tailscaleServer;
    this.tailscaleServer = undefined;
    this.tailscaleListenHost = undefined;
    if (!server) return;
    if (!server.listening) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  public async syncTailscaleListener(
    homeDir = browserPawHome(),
    options?: { probeImpl?: TailscaleProbeFn },
  ): Promise<GatewayTailscaleStatus> {
    this.tailscaleBindError = undefined;
    this.tailscaleStatusCache = undefined;
    const port = this.port ?? 0;
    const config = getGatewayTailscaleConfig(homeDir);
    const probe = (options?.probeImpl ?? this.tailscaleProbeImpl)(port, config.servePort);
    const wantBind =
      this.isRunning &&
      port > 0 &&
      isGatewayExternalEnabled(homeDir) &&
      config.mode === 'tailnet_ip' &&
      probe.connected &&
      isTailscaleIpv4(probe.tailscaleIp);
    if (!wantBind || !probe.tailscaleIp) {
      await this.closeTailscaleServer();
      return this.getTailscaleStatus(homeDir, { fresh: true, probeImpl: options?.probeImpl });
    }
    if (this.tailscaleServer?.listening && this.tailscaleListenHost === probe.tailscaleIp) {
      return this.getTailscaleStatus(homeDir, { fresh: true, probeImpl: options?.probeImpl });
    }
    await this.closeTailscaleServer();
    const remoteServer = createServer((request, reply) => {
      void this.dispatch(request, reply, 'tailscale_ip').catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        if (reply.destroyed || reply.writableEnded) return;
        if (error instanceof GatewayDenied) send(reply, 403, { code: error.code, message });
        else if (error instanceof CommandLockError)
          send(reply, error.status, { code: error.code, message });
        else if (error instanceof CommandError) send(reply, 400, { code: error.code, message });
        else send(reply, 500, { code: 'command_failed', message });
      });
    });
    remoteServer.headersTimeout = 10_000;
    remoteServer.requestTimeout = 300_000;
    remoteServer.maxConnections = 64;
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: unknown) => {
          remoteServer.removeListener('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          remoteServer.removeListener('error', onError);
          resolve();
        };
        remoteServer.once('error', onError);
        remoteServer.once('listening', onListening);
        remoteServer.listen(port, probe.tailscaleIp);
      });
      this.tailscaleServer = remoteServer;
      this.tailscaleListenHost = probe.tailscaleIp;
    } catch (error) {
      this.tailscaleBindError =
        error instanceof Error ? error.message : 'Failed to bind Tailscale listener.';
      try {
        remoteServer.close();
      } catch {
        // ignore cleanup error
      }
    }
    return this.getTailscaleStatus(homeDir, { fresh: true, probeImpl: options?.probeImpl });
  }
}

export default new Server();
