import { stdin, stdout } from 'process';
import type { Server } from './server';
import { randomUUID as uuidv4 } from 'node:crypto';
import {
  CURRENT_VERSION,
  HOST_NATIVE_CAPABILITIES,
  LEGACY_EXTENSION_NATIVE_CAPABILITIES,
  NATIVE_CAPABILITIES,
  NATIVE_PROTOCOL_RANGE,
  hasCapability,
  negotiateProtocol,
  summarizeNegotiation,
  NativeMessageType,
  type ProtocolNegotiationResult,
} from 'chrome-mcp-shared';
import { TIMEOUTS, getBrowserPawPort } from './constant';
import fileHandler from './file-handler';
import { handleManagementOperation } from './management-service';
import { onOverviewInvalidation, type OverviewInvalidationEvent } from './overview-events';
import { getBridgeToken } from './server/token';

const CANCEL_ACK_TIMEOUT_MS = 5000;
const MAX_MESSAGE_SIZE_BYTES = 1024 * 1024;
const MAX_ASSEMBLED_BYTES = 80 * MAX_MESSAGE_SIZE_BYTES;
const MAX_BUFFERED_BYTES = 128 * MAX_MESSAGE_SIZE_BYTES;
const MAX_CHUNK_COUNT = 256;
const MAX_QUEUED_MESSAGES = 100;
const CHUNK_TIMEOUT_MS = 30000;
const FRAME_BODY_TIMEOUT_MS = 15000;
const OUTPUT_DRAIN_TIMEOUT_MS = 15000;
const EOF_IN_FLIGHT_TIMEOUT_MS = 5000;
const MAX_OUTPUT_QUEUE_BYTES = 32 * 1024 * 1024;
const MAX_CONTROL_QUEUE_BYTES = 2 * 1024 * 1024;
const RETIRED_CHUNK_RETENTION_MS = CHUNK_TIMEOUT_MS;
const RETIRED_CHUNK_HIGH_WATER = 1000;
const OVERVIEW_INVALIDATION_COALESCE_MS = 80;
const IS_TEST_ENVIRONMENT = process.env.NODE_ENV === 'test';

// Control/handshake frames must always get through even when the data queue is
// saturated, so they flow through a dedicated high-priority queue.
const CONTROL_MESSAGE_TYPES = new Set<string>([
  NativeMessageType.CANCEL_TOOL,
  NativeMessageType.ERROR_FROM_NATIVE_HOST,
  NativeMessageType.OVERVIEW_INVALIDATED,
  NativeMessageType.SERVER_STARTED,
  NativeMessageType.SERVER_STOPPED,
  'pong_to_extension',
  'server_info_response',
]);

function isControlMessage(message: unknown): boolean {
  const type = (message as { type?: unknown } | undefined)?.type;
  return typeof type === 'string' && CONTROL_MESSAGE_TYPES.has(type);
}

function responseTypeForInbound(message: { type?: unknown }): string {
  switch (message?.type) {
    case NativeMessageType.MANAGEMENT_OPERATION:
      return NativeMessageType.MANAGEMENT_OPERATION_RESPONSE;
    case 'get_server_info':
    case 'get_token':
      return 'server_info_response';
    case 'file_operation':
    case 'file_operation_result':
    case 'file_operation_response':
      return 'file_operation_response';
    default:
      return 'file_operation_response';
  }
}

function startPortFromMessage(message: any): number {
  const raw = message?.payload?.port;
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 1 && raw <= 65535) return raw;
  if (typeof raw === 'string' && /^\d+$/.test(raw)) {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) return parsed;
  }
  return getBrowserPawPort();
}

function jsonEscapedCharBytes(code: number): number {
  if (code === 0x22 || code === 0x5c) return 2; // " and \
  if (code < 0x20) {
    if (code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d) return 2;
    return 6; // \u00XX
  }
  if (code < 0x80) return 1;
  if (code < 0x800) return 2;
  return 3; // BMP char (surrogate pairs handled by the caller)
}

interface PendingRequest {
  resolve: (value: any) => void;
  reject: (reason?: any) => void;
  dispatched: boolean;
  timeoutId?: NodeJS.Timeout;
}

export interface ExtensionHandshakeIdentity {
  extensionId?: string;
  extensionVersion?: string;
  extensionBuildId?: string;
}

interface ChunkRecord {
  total: number;
  received: Map<number, string>;
  requestId?: string;
  responseToRequestId?: string;
  bytes: number;
  timer: NodeJS.Timeout;
}

interface OutgoingMessage {
  frames: Buffer[];
  bytes: number;
  requestId?: string;
}

function actionTransportError(message: string, code: string, requestDispatched: boolean) {
  return Object.assign(new Error(message), { code, requestDispatched });
}

function optionalMessageId(value: unknown): value is string | undefined {
  return (
    value === undefined || (typeof value === 'string' && value.length > 0 && value.length <= 128)
  );
}

function frameMessage(body: Buffer): Buffer {
  if (body.length === 0 || body.length > MAX_MESSAGE_SIZE_BYTES)
    throw new RangeError('Invalid outgoing Native Messaging frame length');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  return Buffer.concat([header, body]);
}

export class NativeMessagingHost {
  private associatedServer: Server | null = null;
  private pendingRequests: Map<string, PendingRequest> = new Map();
  private readonly inFlightHandlers = new Set<Promise<void>>();
  private incomingChunks = new Map<string, ChunkRecord>();
  private retiredChunks = new Map<string, number>();
  private incomingBytes = 0;
  private outputQueue: OutgoingMessage[] = [];
  private outputBytes = 0;
  private controlQueue: OutgoingMessage[] = [];
  private controlBytes = 0;
  private outputBlocked = false;
  private outputFlushing = false;
  private outputError?: Error;
  private drainTimer?: NodeJS.Timeout;
  private extensionProtocol: ProtocolNegotiationResult | null = null;
  private extensionIdentity: ExtensionHandshakeIdentity | null = null;
  private canvasIdentity?: { profileScope: string; browserInstanceId: string };
  private overviewInvalidationUnsubscribe?: () => void;
  private overviewInvalidationTimer?: NodeJS.Timeout;
  private pendingOverviewInvalidation?: OverviewInvalidationEvent;
  private resumeOutput = () => {
    this.clearDrainTimer();
    this.outputBlocked = false;
    this.flushOutput();
  };
  public isConnected = false;

  public getProtocolNegotiation(): ProtocolNegotiationResult | null {
    return this.extensionProtocol;
  }

  public getExtensionIdentity(): ExtensionHandshakeIdentity | null {
    return this.extensionIdentity ? { ...this.extensionIdentity } : null;
  }

  public getCanvasIdentity() {
    return this.canvasIdentity ? { ...this.canvasIdentity } : undefined;
  }

  public hasExtensionCapability(capability: string): boolean {
    if (!this.extensionProtocol) return true;
    return hasCapability(this.extensionProtocol, capability);
  }

  public getPendingRequestCount(): number {
    return this.pendingRequests.size;
  }

  public getActiveFileLeaseStatus(): { count: number; uncertain: boolean } {
    return fileHandler.getActiveLeaseStatus();
  }

  private negotiateExtensionPayload(payload: unknown): ProtocolNegotiationResult {
    const negotiation = negotiateProtocol({
      channel: 'native',
      localRange: NATIVE_PROTOCOL_RANGE,
      localCapabilities: HOST_NATIVE_CAPABILITIES,
      peerPayload: payload,
      legacyPeerCapabilities: LEGACY_EXTENSION_NATIVE_CAPABILITIES,
    });
    this.extensionProtocol = negotiation;
    this.canvasIdentity = undefined;
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      const fields = payload as Record<string, unknown>;
      const scope = fields.canvasIdentity as Record<string, unknown> | undefined;
      if (
        negotiation.ok &&
        scope &&
        typeof scope.profileScope === 'string' &&
        typeof scope.browserInstanceId === 'string' &&
        /^[a-f0-9-]{36}$/i.test(scope.profileScope) &&
        /^[a-f0-9-]{36}$/i.test(scope.browserInstanceId)
      ) {
        this.canvasIdentity = {
          profileScope: scope.profileScope,
          browserInstanceId: scope.browserInstanceId,
        };
      }
      const identity: ExtensionHandshakeIdentity = {
        ...(typeof fields.extensionId === 'string' && fields.extensionId.trim()
          ? { extensionId: fields.extensionId.trim() }
          : {}),
        ...(typeof fields.extensionVersion === 'string' && fields.extensionVersion.trim()
          ? { extensionVersion: fields.extensionVersion.trim() }
          : {}),
        ...(typeof fields.extensionBuildId === 'string' && fields.extensionBuildId.trim()
          ? { extensionBuildId: fields.extensionBuildId.trim() }
          : {}),
      };
      if (identity.extensionId || identity.extensionVersion || identity.extensionBuildId) {
        this.extensionIdentity = identity;
      }
    }
    return negotiation;
  }

  private buildHostProtocolFields(): Record<string, unknown> {
    const negotiation = this.extensionProtocol;
    const hostBuildFingerprint =
      typeof this.associatedServer?.getBuildFingerprint === 'function'
        ? this.associatedServer.getBuildFingerprint()
        : undefined;
    return {
      protocol: negotiation?.ok ? negotiation.negotiatedProtocol : NATIVE_PROTOCOL_RANGE.max,
      protocolRange: { ...NATIVE_PROTOCOL_RANGE },
      capabilities: [...HOST_NATIVE_CAPABILITIES],
      ...(negotiation ? { negotiation: summarizeNegotiation(negotiation) } : {}),
      hostVersion: CURRENT_VERSION,
      ...(hostBuildFingerprint ? { hostBuildFingerprint } : {}),
    };
  }

  public setServer(serverInstance: Server): void {
    this.associatedServer = serverInstance;
  }

  // add message handler to wait for start server
  public start(): void {
    try {
      this.setupOverviewInvalidation();
      this.setupMessageHandling();
    } catch (error: any) {
      process.exit(1);
    }
  }

  private setupOverviewInvalidation(): void {
    this.overviewInvalidationUnsubscribe?.();
    this.overviewInvalidationUnsubscribe = onOverviewInvalidation((event) => {
      if (!this.isConnected || this.outputError) return;
      if (event.revoked) {
        if (this.overviewInvalidationTimer) {
          clearTimeout(this.overviewInvalidationTimer);
          this.overviewInvalidationTimer = undefined;
        }
        this.pendingOverviewInvalidation = undefined;
        this.sendMessage({
          type: NativeMessageType.OVERVIEW_INVALIDATED,
          payload: event,
        });
        return;
      }
      this.pendingOverviewInvalidation = event;
      if (!this.overviewInvalidationTimer) {
        this.overviewInvalidationTimer = setTimeout(() => {
          this.overviewInvalidationTimer = undefined;
          const pending = this.pendingOverviewInvalidation;
          this.pendingOverviewInvalidation = undefined;
          if (!pending || !this.isConnected || this.outputError) return;
          this.sendMessage({
            type: NativeMessageType.OVERVIEW_INVALIDATED,
            payload: pending,
          });
        }, OVERVIEW_INVALIDATION_COALESCE_MS).unref();
      }
    });
  }

  private setupMessageHandling(): void {
    let chunks: Buffer[] = [];
    let bufferedBytes = 0;
    let expectedLength = -1;
    let frameBodyTimer: NodeJS.Timeout | undefined;
    const MAX_MESSAGES_PER_TICK = 100; // Safety guard to avoid long-running loops per readable tick

    const clearFrameBodyTimer = () => {
      if (frameBodyTimer) {
        clearTimeout(frameBodyTimer);
        frameBodyTimer = undefined;
      }
    };

    const resetInput = () => {
      chunks = [];
      bufferedBytes = 0;
      expectedLength = -1;
      clearFrameBodyTimer();
    };

    // Copy exactly `count` bytes off the chunk queue. Only allocates when a
    // frame spans multiple chunks, so steady-state parsing never re-concatenates
    // the whole buffered input (avoiding O(N^2) growth on fragmented stdin).
    const takeBytes = (count: number): Buffer => {
      bufferedBytes -= count;
      if (chunks.length > 0 && chunks[0]!.length === count) return chunks.shift()!;
      const output = Buffer.allocUnsafe(count);
      let offset = 0;
      while (offset < count) {
        const head = chunks[0]!;
        const needed = count - offset;
        if (head.length <= needed) {
          head.copy(output, offset);
          offset += head.length;
          chunks.shift();
        } else {
          head.copy(output, offset, 0, needed);
          chunks[0] = head.subarray(needed);
          offset += needed;
        }
      }
      return output;
    };

    const armFrameBodyTimer = () => {
      clearFrameBodyTimer();
      frameBodyTimer = setTimeout(() => {
        frameBodyTimer = undefined;
        console.error(
          `[NativeHost] Stalled Native Messaging frame body: ${expectedLength} bytes were not received in time`,
        );
        resetInput();
        this.sendError('Native Messaging frame body timed out');
      }, FRAME_BODY_TIMEOUT_MS);
      frameBodyTimer.unref?.();
    };

    const readHeaderIfAvailable = (): boolean => {
      if (expectedLength !== -1) return true;
      if (bufferedBytes < 4) return false;
      const header = takeBytes(4);
      expectedLength = header.readUInt32LE(0);
      if (expectedLength <= 0 || expectedLength > MAX_MESSAGE_SIZE_BYTES) {
        console.error(
          `[NativeHost] Fatal protocol framing error: invalid message length ${expectedLength} (cap: ${MAX_MESSAGE_SIZE_BYTES})`,
        );
        this.sendError(`Invalid message length: ${expectedLength} (exceeds Chrome 1MB limit)`);
        resetInput();
        if (!IS_TEST_ENVIRONMENT) {
          setTimeout(() => process.exit(1), 50);
        }
        return false;
      }
      armFrameBodyTimer();
      return true;
    };

    const dispatchFrame = (messageBuffer: Buffer) => {
      let message: any;
      try {
        message = JSON.parse(messageBuffer.toString());
      } catch (error: any) {
        this.sendError(`Failed to parse message: ${error.message}`);
        return;
      }
      const handler = this.handleMessage(message)
        .catch((error: any) => {
          const errMsg = error instanceof Error ? error.message : String(error);
          console.error('Unhandled error processing native message:', error);
          if (message && typeof message === 'object' && message.requestId) {
            this.sendMessage({
              type: responseTypeForInbound(message),
              responseToRequestId: message.requestId,
              error: errMsg,
            });
          } else {
            this.sendError(`Unhandled error processing message: ${errMsg}`);
          }
        })
        .finally(() => {
          this.inFlightHandlers.delete(handler);
        });
      this.inFlightHandlers.add(handler);
    };

    const processAvailable = () => {
      let processed = 0;
      while (processed < MAX_MESSAGES_PER_TICK) {
        if (!readHeaderIfAvailable()) break;
        if (bufferedBytes < expectedLength) break;
        const messageBuffer = takeBytes(expectedLength);
        expectedLength = -1;
        clearFrameBodyTimer();
        processed++;
        dispatchFrame(messageBuffer);
      }

      // If we hit the cap but still have at least one complete message pending, schedule to continue soon
      if (processed === MAX_MESSAGES_PER_TICK) {
        setImmediate(processAvailable);
      }
    };

    // Synchronously drain every complete frame still buffered at EOF.
    const drainOnEnd = () => {
      let guard = 0;
      while (guard++ < 100000) {
        if (!readHeaderIfAvailable()) break;
        if (bufferedBytes < expectedLength) break;
        const messageBuffer = takeBytes(expectedLength);
        expectedLength = -1;
        clearFrameBodyTimer();
        dispatchFrame(messageBuffer);
      }
    };

    stdin.on('readable', () => {
      let chunk;
      while ((chunk = stdin.read()) !== null) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        chunks.push(buffer);
        bufferedBytes += buffer.length;
        processAvailable();
      }
    });

    stdin.on('end', () => {
      void this.finishOnEnd(drainOnEnd);
    });

    stdin.on('error', () => {
      clearFrameBodyTimer();
      this.cleanup();
    });

    stdout.on('error', (error) => {
      this.failOutput(error);
      this.cleanup();
    });
  }

  private async finishOnEnd(drain: () => void): Promise<void> {
    try {
      drain();
    } catch {
      // Draining is best-effort; cleanup below always runs.
    }
    // Wait for handlers dispatched by drain() to settle so their responses are
    // queued before we flush and shut down.
    await this.awaitInFlightHandlers(EOF_IN_FLIGHT_TIMEOUT_MS);
    await this.flushOutputWithTimeout(OUTPUT_DRAIN_TIMEOUT_MS);
    this.cleanup();
  }

  private async awaitInFlightHandlers(timeoutMs: number): Promise<void> {
    if (this.inFlightHandlers.size === 0) return;
    const pending = Promise.all(
      [...this.inFlightHandlers].map((promise) => promise.catch(() => undefined)),
    );
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      void pending.then(finish, finish);
      const timer = setTimeout(finish, Math.max(0, timeoutMs));
      timer.unref?.();
    });
  }

  private retireChunks(chunkId: string): ChunkRecord | undefined {
    const record = this.incomingChunks.get(chunkId);
    if (record) {
      clearTimeout(record.timer);
      this.incomingChunks.delete(chunkId);
      this.incomingBytes -= record.bytes;
    }
    this.retiredChunks.set(chunkId, Date.now() + RETIRED_CHUNK_RETENTION_MS);
    this.pruneRetiredChunks();
    return record;
  }

  private pruneRetiredChunks(now: number = Date.now()): void {
    // Evict expired entries first so recent (still-useful) retirements survive.
    for (const [chunkId, expiresAt] of this.retiredChunks) {
      if (expiresAt <= now) this.retiredChunks.delete(chunkId);
    }
    // Only enforce a hard upper bound when unexpired entries themselves flood.
    if (this.retiredChunks.size > RETIRED_CHUNK_HIGH_WATER) {
      let excess = this.retiredChunks.size - RETIRED_CHUNK_HIGH_WATER;
      for (const chunkId of this.retiredChunks.keys()) {
        if (excess-- <= 0) break;
        this.retiredChunks.delete(chunkId);
      }
    }
  }

  private reportChunkFailure(
    reason: string,
    requestId: unknown,
    responseToRequestId: unknown,
  ): void {
    if (typeof responseToRequestId === 'string' && optionalMessageId(responseToRequestId)) {
      const pending = this.pendingRequests.get(responseToRequestId);
      if (pending) {
        this.pendingRequests.delete(responseToRequestId);
        this.dropQueuedRequest(responseToRequestId);
        pending.reject(actionTransportError(reason, 'native_chunk_invalid', pending.dispatched));
      }
      console.error('[NativeHost]', reason);
    } else if (typeof requestId === 'string' && optionalMessageId(requestId)) {
      this.sendMessage({
        type: 'file_operation_response',
        responseToRequestId: requestId,
        error: reason,
      });
    } else {
      this.sendError(reason);
    }
  }

  private async handleChunk(message: any): Promise<void> {
    const { chunkId, index, total, chunk, requestId, responseToRequestId } = message;
    if (typeof chunkId !== 'string' || !optionalMessageId(chunkId)) {
      this.reportChunkFailure('Invalid Native Messaging chunk ID', requestId, responseToRequestId);
      return;
    }
    if ((this.retiredChunks.get(chunkId) ?? 0) > Date.now()) return;
    this.retiredChunks.delete(chunkId);

    const decline = (reason: string) => {
      const record = this.retireChunks(chunkId);
      this.reportChunkFailure(
        reason,
        record ? record.requestId : requestId,
        record ? record.responseToRequestId : responseToRequestId,
      );
    };
    if (
      message.__chunked__ !== true ||
      !Number.isInteger(total) ||
      total < 1 ||
      total > MAX_CHUNK_COUNT ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= total ||
      typeof chunk !== 'string' ||
      !chunk ||
      !optionalMessageId(requestId) ||
      !optionalMessageId(responseToRequestId)
    ) {
      decline('Invalid Native Messaging chunk envelope');
      return;
    }

    let record = this.incomingChunks.get(chunkId);
    if (!record) {
      if (this.incomingChunks.size >= MAX_QUEUED_MESSAGES) {
        decline('Too many incomplete Native Messaging messages');
        return;
      }
      record = {
        total,
        requestId,
        responseToRequestId,
        received: new Map(),
        bytes: 0,
        timer: setTimeout(
          () => decline('Incomplete Native Messaging message expired'),
          CHUNK_TIMEOUT_MS,
        ).unref(),
      };
      this.incomingChunks.set(chunkId, record);
    }

    if (
      record.total !== total ||
      record.requestId !== requestId ||
      record.responseToRequestId !== responseToRequestId ||
      record.received.has(index)
    ) {
      decline('Duplicate or inconsistent Native Messaging chunk');
      return;
    }
    const bytes = Buffer.byteLength(chunk);
    if (
      record.bytes + bytes > MAX_ASSEMBLED_BYTES ||
      this.incomingBytes + bytes > MAX_BUFFERED_BYTES
    ) {
      decline('Native Messaging chunk buffer limit exceeded');
      return;
    }
    record.bytes += bytes;
    this.incomingBytes += bytes;
    record.received.set(index, chunk);
    if (record.received.size !== total) return;

    this.retireChunks(chunkId);
    let fullMessage: any;
    try {
      const parts = [...record.received].sort(([left], [right]) => left - right);
      fullMessage = JSON.parse(parts.map(([, part]) => part).join(''));
    } catch {
      this.reportChunkFailure(
        'Invalid JSON in Native Messaging chunks',
        requestId,
        responseToRequestId,
      );
      return;
    }
    if (
      !fullMessage ||
      typeof fullMessage !== 'object' ||
      Array.isArray(fullMessage) ||
      fullMessage.__chunked__ ||
      (requestId !== undefined && fullMessage.requestId !== requestId) ||
      (responseToRequestId !== undefined && fullMessage.responseToRequestId !== responseToRequestId)
    ) {
      this.reportChunkFailure(
        'Invalid assembled Native Messaging message',
        requestId,
        responseToRequestId,
      );
      return;
    }
    await this.handleMessage(fullMessage);
  }

  private async handleMessage(message: any): Promise<void> {
    if (this.outputError) return;
    if (!message || typeof message !== 'object') {
      this.sendError('Invalid message format');
      return;
    }

    if (message.__chunked__) return this.handleChunk(message);

    this.isConnected = true;

    if (message.responseToRequestId) {
      const requestId = message.responseToRequestId;
      const pending = this.pendingRequests.get(requestId);

      if (pending) {
        clearTimeout(pending.timeoutId);
        if (message.error) {
          pending.reject(new Error(message.error));
        } else {
          pending.resolve(message.payload);
        }
        this.pendingRequests.delete(requestId);
      } else {
        // just ignore
      }
      return;
    }

    // Handle directive messages from Chrome
    try {
      switch (message.type) {
        case NativeMessageType.START:
          // An explicit extension port wins; otherwise honor the same
          // environment configuration (CHROME_MCP_PORT > MCP_HTTP_PORT) that
          // HTTP-only clients resolve.
          await this.startServer(startPortFromMessage(message), message.payload);
          break;
        case NativeMessageType.STOP:
          await this.stopServer();
          break;
        // Keep ping/pong for simple liveness detection, but this differs from request-response pattern
        case 'ping_from_extension':
          this.sendMessage({ type: 'pong_to_extension' });
          break;
        case 'file_operation':
          await this.handleFileOperation(message);
          break;
        case NativeMessageType.MANAGEMENT_OPERATION:
          await this.handleManagementOperation(message);
          break;
        case 'get_server_info':
        case 'get_token': {
          if (message.type === 'get_server_info' && message.payload !== undefined) {
            const hasExplicitFields =
              typeof message.payload !== 'object' ||
              message.payload === null ||
              Array.isArray(message.payload) ||
              Object.keys(message.payload).length > 0;
            if (hasExplicitFields || !this.extensionProtocol) {
              const negotiation = this.negotiateExtensionPayload(message.payload);
              if (!negotiation.ok) {
                this.sendMessage({
                  type: NativeMessageType.ERROR_FROM_NATIVE_HOST,
                  payload: {
                    code: negotiation.errorCode,
                    message: negotiation.errorMessage,
                    hint: negotiation.hint,
                    protocolRange: { ...NATIVE_PROTOCOL_RANGE },
                    negotiation: summarizeNegotiation(negotiation),
                  },
                });
              }
            }
          }
          const isRunning = this.associatedServer?.isRunning === true;
          this.sendMessage({
            type: 'server_info_response',
            responseToRequestId: message.requestId,
            payload: {
              isRunning,
              port: this.associatedServer?.port ?? getBrowserPawPort(),
              instanceId: this.associatedServer?.instanceId,
              ...(isRunning ? { token: getBridgeToken() } : {}),
              ...this.buildHostProtocolFields(),
            },
          });
          break;
        }
        default:
          // Double check when message type is not supported
          if (!message.responseToRequestId) {
            this.sendError(
              `Unknown message type or non-response message: ${message.type || 'no type'}`,
            );
          }
      }
    } catch (error: any) {
      this.sendError(`Failed to handle directive message: ${error.message}`);
    }
  }

  /**
   * Handle file operations from the extension
   */
  private async handleFileOperation(message: any): Promise<void> {
    try {
      const result = await fileHandler.handleFileRequest(message.payload);

      if (message.requestId) {
        // Send response back with the request ID
        this.sendMessage({
          type: 'file_operation_response',
          responseToRequestId: message.requestId,
          payload: result,
        });
      } else {
        // No request ID, just send result
        this.sendMessage({
          type: 'file_operation_result',
          payload: result,
        });
      }
    } catch (error: any) {
      const errorResponse = {
        success: false,
        error: error.message || 'Unknown error during file operation',
      };

      if (message.requestId) {
        this.sendMessage({
          type: 'file_operation_response',
          responseToRequestId: message.requestId,
          error: errorResponse.error,
        });
      } else {
        this.sendError(`File operation failed: ${errorResponse.error}`);
      }
    }
  }

  private async handleManagementOperation(message: any): Promise<void> {
    const response = await handleManagementOperation(message.payload, {
      host: this,
      server: this.associatedServer,
      nativeOptions: true,
      onMediaProgress: (payload) =>
        this.sendMessage({
          type: NativeMessageType.MEDIA_INSTALL_PROGRESS,
          responseToRequestId: message.requestId,
          payload,
        }),
    });
    this.sendMessage({
      type: NativeMessageType.MANAGEMENT_OPERATION_RESPONSE,
      responseToRequestId: message.requestId,
      payload: response,
    });
  }

  /**
   * Send request to Chrome and wait for response
   * @param messagePayload Data to send to Chrome
   * @param timeoutMs Timeout for waiting response (milliseconds)
   * @returns Promise, resolves to Chrome's returned payload on success, rejects on failure
   */
  public sendRequestToExtensionAndWait(
    messagePayload: any,
    messageType: string = 'request_data',
    timeoutMs: number = TIMEOUTS.DEFAULT_REQUEST_TIMEOUT,
    signal?: AbortSignal,
  ): Promise<any> {
    if (!this.isConnected) {
      return Promise.reject(
        Object.assign(new Error('Chrome extension is not connected'), { requestDispatched: false }),
      );
    }
    if (this.extensionProtocol && !this.extensionProtocol.ok) {
      return Promise.reject(
        Object.assign(
          new Error(
            this.extensionProtocol.errorMessage ??
              'Chrome extension and Native Host do not share a compatible protocol.',
          ),
          {
            code: this.extensionProtocol.errorCode ?? 'protocol_incompatible',
            hint: this.extensionProtocol.hint,
            requestDispatched: false,
          },
        ),
      );
    }
    if (
      messageType === NativeMessageType.CALL_TOOL &&
      this.extensionProtocol?.ok === true &&
      !hasCapability(this.extensionProtocol, NATIVE_CAPABILITIES.CORE_TOOLS_V1)
    ) {
      return Promise.reject(
        Object.assign(
          new Error(
            'Connected extension does not support core browser tool execution (missing capability "core.tools.v1").',
          ),
          {
            code: 'capability_unsupported',
            hint: 'Update and reload the BrowserPaw extension.',
            requestDispatched: false,
          },
        ),
      );
    }

    return new Promise((resolve, reject) => {
      const requestId = uuidv4(); // Generate unique request ID
      let settled = false;
      let timeoutId: NodeJS.Timeout | undefined;
      const cleanup = () => {
        if (timeoutId) {
          clearTimeout(timeoutId);
          timeoutId = undefined;
        }
        signal?.removeEventListener('abort', onAbort);
      };
      // Single idempotent settle path: every terminal branch delegates here so
      // timeout/abort cleanup is not duplicated at each early return.
      const settleOnce = (run: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        run();
      };
      const resolveOnce = (value: any) => settleOnce(() => resolve(value));
      const rejectOnce = (error: unknown) => settleOnce(() => reject(error));
      const onAbort = () => {
        if (settled) return;
        const pending = this.pendingRequests.get(requestId);
        this.dropQueuedRequest(requestId);
        if (!pending?.dispatched) {
          this.pendingRequests.delete(requestId);
          rejectOnce(actionTransportError('Request cancelled before dispatch', 'cancelled', false));
          return;
        }
        this.sendMessage({
          type: NativeMessageType.CANCEL_TOOL,
          payload: { requestId },
        });
        if (settled) return;
        if (timeoutId) clearTimeout(timeoutId);
        timeoutId = setTimeout(() => {
          this.pendingRequests.delete(requestId);
          rejectOnce(
            Object.assign(new Error('Request cancellation was not acknowledged by Chrome'), {
              requestDispatched: true,
              code: 'cancellation_unacknowledged',
            }),
          );
        }, CANCEL_ACK_TIMEOUT_MS);
        if (pending) pending.timeoutId = timeoutId;
      };

      let serialized: string;
      try {
        serialized = JSON.stringify({
          type: messageType,
          payload: messagePayload,
          requestId,
        });
      } catch (err: any) {
        rejectOnce(
          Object.assign(new Error(`Failed to serialize outgoing request: ${err?.message || err}`), {
            requestDispatched: false,
          }),
        );
        return;
      }

      if (signal?.aborted) {
        rejectOnce(
          Object.assign(new Error('Request cancelled before dispatch'), {
            requestDispatched: false,
          }),
        );
        return;
      }

      timeoutId = setTimeout(() => {
        const pending = this.pendingRequests.get(requestId);
        this.dropQueuedRequest(requestId);
        if (pending?.dispatched) {
          this.sendMessage({ type: NativeMessageType.CANCEL_TOOL, payload: { requestId } });
        }
        this.pendingRequests.delete(requestId);
        rejectOnce(
          Object.assign(new Error(`Request timed out after ${timeoutMs}ms`), {
            requestDispatched: pending?.dispatched === true,
          }),
        );
      }, timeoutMs);

      // Store request's resolve/reject functions and timeout ID
      this.pendingRequests.set(requestId, {
        resolve: resolveOnce,
        reject: rejectOnce,
        dispatched: false,
        timeoutId,
      });
      signal?.addEventListener('abort', onAbort, { once: true });

      // Send message with requestId to Chrome
      this.sendMessage(
        {
          type: messageType, // Define a request type, e.g. 'request_data'
          payload: messagePayload,
          requestId: requestId, // <--- Key: include request ID
        },
        serialized,
      );
    });
  }

  /**
   * Start Fastify server (now accepts Server instance)
   */
  private async startServer(port: number, startPayload?: unknown): Promise<void> {
    const server = this.associatedServer;
    if (!server) {
      this.sendError('Internal error: server instance not set');
      return;
    }
    const negotiation = this.negotiateExtensionPayload(startPayload);
    try {
      // A requested port change must actually move the listener; otherwise the
      // extension would keep talking to a stale port.
      if (server.isRunning && server.port !== port && server.requestedPort !== port) {
        await server.stop();
      }
      await server.start(port, this);

      if (!negotiation.ok) {
        this.sendMessage({
          type: NativeMessageType.ERROR_FROM_NATIVE_HOST,
          payload: {
            code: negotiation.errorCode,
            message: negotiation.errorMessage,
            hint: negotiation.hint,
            protocolRange: { ...NATIVE_PROTOCOL_RANGE },
            negotiation: summarizeNegotiation(negotiation),
          },
        });
        return;
      }

      this.sendMessage({
        type: NativeMessageType.SERVER_STARTED,
        payload: {
          port: server.port,
          instanceId: server.instanceId,
          token: getBridgeToken(),
          ...this.buildHostProtocolFields(),
        },
      });
    } catch (error: any) {
      this.sendError(`Failed to start server: ${error.message}`);
    }
  }

  /**
   * Stop Fastify server
   */
  private async stopServer(): Promise<void> {
    if (!this.associatedServer) {
      this.sendError('Internal error: server instance not set');
      return;
    }
    try {
      // Check status through associatedServer
      if (!this.associatedServer.isRunning) {
        this.sendMessage({
          type: NativeMessageType.ERROR,
          payload: { message: 'Server is not running' },
        });
        return;
      }

      await this.associatedServer.stop();
      // this.serverStarted = false; // Server should update its own status after successful stop

      this.sendMessage({ type: NativeMessageType.SERVER_STOPPED }); // Distinguish from previous 'stopped'
    } catch (error: any) {
      this.sendError(`Failed to stop server: ${error.message}`);
    }
  }

  /**
   * Send message to Chrome extension
   */
  public sendMessage(message: any, preSerialized?: string): void {
    const requestId = typeof message?.requestId === 'string' ? message.requestId : undefined;
    try {
      if (this.outputError) throw this.outputError;
      const messageString = preSerialized ?? JSON.stringify(message);
      const bytes = Buffer.byteLength(messageString);
      if (bytes > MAX_ASSEMBLED_BYTES) {
        throw new RangeError('Native Messaging output limit exceeded');
      }
      const control = isControlMessage(message);
      if (!control && this.outputQueue.length >= MAX_QUEUED_MESSAGES)
        throw new RangeError('Native Messaging output limit exceeded');
      const frames = this.encodeFrames(message, messageString, bytes);
      const bufferedBytes = frames.reduce((sum, frame) => sum + frame.length, 0);
      if (control) {
        // Reserved priority lane: a saturated data queue must never drop a
        // cancel, error, or handshake frame.
        if (this.controlBytes + bufferedBytes > MAX_CONTROL_QUEUE_BYTES)
          throw new RangeError('Native Messaging control buffer limit exceeded');
        this.controlQueue.push({ frames, bytes: bufferedBytes, requestId });
        this.controlBytes += bufferedBytes;
      } else {
        if (this.outputBytes + bufferedBytes > MAX_OUTPUT_QUEUE_BYTES)
          throw new RangeError('Native Messaging output buffer limit exceeded');
        this.outputQueue.push({ frames, bytes: bufferedBytes, requestId });
        this.outputBytes += bufferedBytes;
      }
      this.flushOutput();
    } catch (error) {
      console.error('[NativeHost] Failed to queue Native Messaging output:', error);
      if (!requestId) return;
      const pending = this.pendingRequests.get(requestId);
      if (pending) {
        this.pendingRequests.delete(requestId);
        pending.reject(
          actionTransportError(
            'Could not queue the Native Messaging request',
            'native_write_failed',
            false,
          ),
        );
      }
    }
  }

  private encodeFrames(message: any, messageString: string, bytes: number): Buffer[] {
    const CHUNK_THRESHOLD_BYTES = 900 * 1024;
    const MAX_CHUNK_ENVELOPE_BYTES = 800 * 1024; // 800KB safe ceiling per chunk envelope

    if (bytes >= CHUNK_THRESHOLD_BYTES) {
      const chunkId = uuidv4();
      const totalChars = messageString.length;

      const sampleEnvelope = {
        __chunked__: true,
        chunkId,
        index: 0,
        total: 1,
        chunk: '',
        responseToRequestId: message.responseToRequestId,
        requestId: message.requestId,
      };
      const envelopeOverhead = Buffer.byteLength(JSON.stringify(sampleEnvelope), 'utf8');
      // Budget the escaped JSON bytes directly (no repeated JSON.stringify in a
      // shrinking loop). The margin covers per-chunk index/total digits.
      const budget = MAX_CHUNK_ENVELOPE_BYTES - envelopeOverhead - 64;
      if (budget <= 0) throw new RangeError('Native Messaging chunk envelope is too large');

      const slices: string[] = [];
      let index = 0;
      while (index < totalChars) {
        let cursor = index;
        let accumulated = 0;
        while (cursor < totalChars) {
          const code = messageString.charCodeAt(cursor);
          let units = 1;
          let cost: number;
          if (code >= 0xd800 && code <= 0xdbff) {
            const next = messageString.charCodeAt(cursor + 1);
            if (next >= 0xdc00 && next <= 0xdfff) {
              units = 2;
              cost = 4;
            } else {
              cost = 6;
            }
          } else if (code >= 0xdc00 && code <= 0xdfff) {
            cost = 6;
          } else {
            cost = jsonEscapedCharBytes(code);
          }
          if (cursor > index && accumulated + cost > budget) break;
          accumulated += cost;
          cursor += units;
        }
        slices.push(messageString.slice(index, cursor));
        if (slices.length > MAX_CHUNK_COUNT)
          throw new RangeError('Too many Native Messaging chunks');
        index = cursor;
      }

      return slices.map((chunk, chunkIndex) =>
        frameMessage(
          Buffer.from(
            JSON.stringify({ ...sampleEnvelope, chunk, index: chunkIndex, total: slices.length }),
          ),
        ),
      );
    }
    return [frameMessage(Buffer.from(messageString))];
  }

  private dropQueuedRequest(requestId: string): void {
    const dataIndex = this.outputQueue.findIndex((message) => message.requestId === requestId);
    if (dataIndex !== -1) {
      const [message] = this.outputQueue.splice(dataIndex, 1);
      this.outputBytes -= message.bytes;
      return;
    }
    const controlIndex = this.controlQueue.findIndex((message) => message.requestId === requestId);
    if (controlIndex !== -1) {
      const [message] = this.controlQueue.splice(controlIndex, 1);
      this.controlBytes -= message.bytes;
    }
  }

  private flushOutput(): void {
    if (this.outputFlushing || this.outputBlocked || this.outputError) return;
    this.outputFlushing = true;
    try {
      while (!this.outputError) {
        const useControl = this.controlQueue.length > 0;
        const message = useControl ? this.controlQueue[0] : this.outputQueue[0];
        if (!message) break;
        const frame = message.frames.shift()!;
        message.bytes -= frame.length;
        if (useControl) this.controlBytes -= frame.length;
        else this.outputBytes -= frame.length;
        if (!message.frames.length) {
          if (useControl) this.controlQueue.shift();
          else this.outputQueue.shift();
        }
        const pending = message.requestId ? this.pendingRequests.get(message.requestId) : undefined;
        if (pending) pending.dispatched = true;
        const writable = stdout.write(frame, (error) => {
          if (error) this.failOutput(error);
        });
        if (!writable && !this.outputError) {
          this.outputBlocked = true;
          stdout.once('drain', this.resumeOutput);
          this.armDrainTimer();
          return;
        }
      }
    } catch (error) {
      this.failOutput(error instanceof Error ? error : new Error(String(error)));
    } finally {
      this.outputFlushing = false;
    }
  }

  private armDrainTimer(): void {
    this.clearDrainTimer();
    this.drainTimer = setTimeout(() => {
      this.drainTimer = undefined;
      if (this.outputBlocked) this.failOutput(new Error('Native Messaging stdout drain timed out'));
    }, OUTPUT_DRAIN_TIMEOUT_MS);
    this.drainTimer.unref?.();
  }

  private clearDrainTimer(): void {
    if (this.drainTimer) {
      clearTimeout(this.drainTimer);
      this.drainTimer = undefined;
    }
  }

  private async flushOutputWithTimeout(timeoutMs: number): Promise<void> {
    if (this.outputQueue.length === 0 && this.controlQueue.length === 0) return;
    this.flushOutput();
    const deadline = Date.now() + timeoutMs;
    await new Promise<void>((resolve) => {
      const check = () => {
        if (
          (this.outputQueue.length === 0 && this.controlQueue.length === 0) ||
          this.outputError ||
          Date.now() >= deadline
        ) {
          resolve();
          return;
        }
        setTimeout(check, 25).unref?.();
      };
      setTimeout(check, 25).unref?.();
    });
  }

  private failOutput(error: Error): void {
    if (this.outputError) return;
    this.outputError = error;
    this.isConnected = false;
    this.extensionProtocol = null;
    this.extensionIdentity = null;
    this.canvasIdentity = undefined;
    this.clearDrainTimer();
    stdout.removeListener('drain', this.resumeOutput);
    this.outputQueue.length = 0;
    this.outputBytes = 0;
    this.controlQueue.length = 0;
    this.controlBytes = 0;
    console.error('[NativeHost] Native Messaging output failed:', error);
    const pendingRequests = this.pendingRequests;
    this.pendingRequests = new Map();
    for (const pending of pendingRequests.values()) {
      pending.reject(
        actionTransportError(
          'Native Messaging output failed',
          'native_write_failed',
          pending.dispatched,
        ),
      );
    }
  }

  /**
   * Send error message to Chrome extension (mainly for sending non-request-response type errors)
   */
  private sendError(errorMessage: string): void {
    this.sendMessage({
      type: NativeMessageType.ERROR_FROM_NATIVE_HOST, // Use more explicit type
      payload: { message: errorMessage },
    });
  }

  /**
   * Clean up resources
   */
  private cleanup(): void {
    this.isConnected = false;
    this.overviewInvalidationUnsubscribe?.();
    this.overviewInvalidationUnsubscribe = undefined;
    if (this.overviewInvalidationTimer) {
      clearTimeout(this.overviewInvalidationTimer);
      this.overviewInvalidationTimer = undefined;
    }
    this.pendingOverviewInvalidation = undefined;
    this.extensionProtocol = null;
    this.extensionIdentity = null;
    this.canvasIdentity = undefined;
    this.clearDrainTimer();
    stdout.removeListener('drain', this.resumeOutput);
    this.outputQueue.length = 0;
    this.outputBytes = 0;
    this.controlQueue.length = 0;
    this.controlBytes = 0;
    // Reject all pending requests
    this.pendingRequests.forEach((pending) => {
      clearTimeout(pending.timeoutId);
      pending.reject(
        Object.assign(new Error('Native host is shutting down or Chrome disconnected.'), {
          requestDispatched: pending.dispatched,
        }),
      );
    });
    this.pendingRequests.clear();
    this.incomingChunks.forEach((record) => clearTimeout(record.timer));
    this.incomingChunks.clear();
    this.retiredChunks.clear();
    this.incomingBytes = 0;

    if (IS_TEST_ENVIRONMENT) {
      if (this.associatedServer?.isRunning) {
        void this.associatedServer.stop().catch(() => undefined);
      }
      return;
    }

    setTimeout(() => process.exit(0), 1000).unref();

    if (this.associatedServer && this.associatedServer.isRunning) {
      this.associatedServer
        .stop()
        .then(() => {
          process.exit(0);
        })
        .catch(() => {
          process.exit(1);
        });
    } else {
      process.exit(0);
    }
  }
}

const nativeMessagingHostInstance = new NativeMessagingHost();
export default nativeMessagingHostInstance;
