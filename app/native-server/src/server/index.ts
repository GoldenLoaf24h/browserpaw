import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile, rename, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  commandLockKeys,
  CLI_HOST_PROTOCOL_RANGE,
  HOST_CLI_CAPABILITIES,
  NATIVE_CAPABILITIES,
  NativeMessageType,
  parseCommand,
  parseProtocolRangeHeader,
  summarizeNegotiation,
  CURRENT_VERSION,
  TOOL_NAMES,
  isSearchCoreProviderName,
  type ParsedCommand,
  type ManagementRequestPayload,
  type SearchCoreRequest,
} from 'chrome-mcp-shared';
import type { NativeMessagingHost } from '../native-messaging-host';
import {
  batchCommands,
  CommandError,
  dispatchCommand,
  resolveBatchInput,
} from '../command-dispatch';
import { commandTabReservation, getActiveTabReservationCount } from '../command-tab-reservation';
import { captureCliLearning } from '../learning-cli-capture';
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
  const request: SearchCoreRequest = { query };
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
  }
  if (typeof body.limit === 'number' && Number.isFinite(body.limit)) request.limit = body.limit;
  if (typeof body.fetchCount === 'number' && Number.isFinite(body.fetchCount)) {
    request.fetchCount = body.fetchCount;
  }
  if (typeof body.fetchChars === 'number' && Number.isFinite(body.fetchChars)) {
    request.fetchChars = body.fetchChars;
  }
  if (body.format === 'markdown' || body.format === 'text') request.format = body.format;
  if (
    body.sourcePolicy === 'auto' ||
    body.sourcePolicy === 'keyless_only' ||
    body.sourcePolicy === 'api_only' ||
    body.sourcePolicy === 'all_enabled' ||
    body.sourcePolicy === 'plugin_only'
  ) {
    request.sourcePolicy = body.sourcePolicy;
  }
  if (body.provider === 'auto' || isSearchCoreProviderName(body.provider)) {
    request.provider = body.provider;
  }
  if (Array.isArray(body.providers)) {
    const providers = body.providers.filter(isSearchCoreProviderName);
    if (providers.length) request.providers = providers;
  }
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
  if (Array.isArray(body.providers)) {
    const providers = body.providers.filter(isSearchCoreProviderName);
    if (providers.length) request.providers = providers;
  }
  if (
    body.sourcePolicy === 'auto' ||
    body.sourcePolicy === 'keyless_only' ||
    body.sourcePolicy === 'api_only' ||
    body.sourcePolicy === 'all_enabled' ||
    body.sourcePolicy === 'plugin_only'
  ) {
    request.sourcePolicy = body.sourcePolicy;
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
      if (error instanceof CommandLockError)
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

  private async dispatch(request: IncomingMessage, reply: ServerResponse) {
    const host = request.headers.host;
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
    if (!host || !allowedHosts.includes(host))
      return send(reply, 403, { code: 'forbidden', message: 'Use the local BrowserPaw CLI.' });
    const originHeader = request.headers.origin;
    if (originHeader !== undefined) {
      const origin = Array.isArray(originHeader) ? '' : originHeader;
      const isManagePath = pathname === '/manage' || pathname === '/manage/';
      const originAllowed = isManagePath
        ? allowedLoopbackOriginsFor(port).includes(origin)
        : ORIGIN_AWARE_API_PATHS.has(pathname) && isAllowedApiOrigin(origin, port);
      if (!originAllowed) {
        return send(reply, 403, { code: 'forbidden', message: 'Use the local BrowserPaw CLI.' });
      }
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
    if (typeof token !== 'string' || !isValidBridgeToken(token))
      return send(reply, 401, {
        code: 'unauthorized',
        message: 'Local BrowserPaw credentials are invalid.',
      });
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
        extension: connected && this.host === statusHost ? extension : undefined,
        ...(nativeNegotiation ? { nativeProtocol: summarizeNegotiation(nativeNegotiation) } : {}),
        ...(extensionHandshakeIdentity ? { extensionHandshakeIdentity } : {}),
      });
    }
    if (request.method === 'GET' && request.url === '/v1/capabilities') {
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
    if (request.url === '/v1/search') {
      const body = await readJsonBody(request);
      const searchRequest = parseSearchRequestBody(body);
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      request.once('aborted', onAbort);
      reply.once('close', () => {
        if (!reply.writableEnded) controller.abort();
      });
      try {
        const result = await runSearchCore(searchRequest, controller.signal);
        return send(reply, 200, result);
      } finally {
        request.removeListener('aborted', onAbort);
      }
    }
    if (request.url === '/v1/webfetch') {
      const body = await readJsonBody(request);
      const webfetchRequest = parseWebfetchRequestBody(body);
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      request.once('aborted', onAbort);
      reply.once('close', () => {
        if (!reply.writableEnded) controller.abort();
      });
      try {
        const result = await runWebfetchCapability(webfetchRequest, controller.signal);
        return send(reply, 200, result);
      } finally {
        request.removeListener('aborted', onAbort);
      }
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
    const { requestId, argv, input } = await readJsonBody(request);
    if (typeof requestId !== 'string' || !/^[a-f0-9-]{36}$/i.test(requestId))
      throw new CommandError('Expected a valid request ID.');
    if (request.url === '/v1/cancel') {
      const state = this.requests.get(requestId);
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
    const batch =
      command.name === 'batch'
        ? batchCommands(resolveBatchInput(command, input), command.options)
        : undefined;
    if (this.requests.has(requestId))
      return send(reply, 409, {
        code: 'busy',
        message: 'A command is already running for this page, task, or profile command group.',
      });

    // Register request state and the disconnect hook BEFORE resolving locks so
    // that /v1/cancel and /v1/restart observe in-flight requests immediately,
    // even while lock resolution is still awaiting the task ledger or extension.
    const controller = new AbortController();
    const startedAt = Date.now();
    const requestState: RequestState = {
      controller,
      command: command.name,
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
      const result = await commandTabReservation.run(reserveTab, () =>
        captureCliLearning(
          command,
          controller.signal,
          () => dispatchCommand(command, controller.signal, input, batch),
          batch,
        ),
      );
      const presented = applyHostResultPresentation(result, command);
      this.observeConfirmationWindow(presented);
      requestState.stage = 'completed';
      requestState.stageStartedAt = Date.now();
      requestState.stages.push({ stage: 'completed', at: requestState.stageStartedAt });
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
      this.requests.delete(requestId);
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
}

export default new Server();
