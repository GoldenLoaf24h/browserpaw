import { stdin, stdout } from 'process';
import type { Server } from './server';
import { randomUUID as uuidv4 } from 'node:crypto';
import { NativeMessageType } from 'chrome-mcp-shared';
import { TIMEOUTS, getBrowserPawPort } from './constant';
import fileHandler from './file-handler';
import { handleManagementOperation } from './management-service';
import { getBridgeToken } from './server/token';

const CANCEL_ACK_TIMEOUT_MS = 5000;
const MAX_MESSAGE_SIZE_BYTES = 1024 * 1024;
const MAX_ASSEMBLED_BYTES = 80 * MAX_MESSAGE_SIZE_BYTES;
const MAX_BUFFERED_BYTES = 128 * MAX_MESSAGE_SIZE_BYTES;
const MAX_CHUNK_COUNT = 256;
const MAX_QUEUED_MESSAGES = 100;
const CHUNK_TIMEOUT_MS = 30000;

interface PendingRequest {
  resolve: (value: any) => void;
  reject: (reason?: any) => void;
  dispatched: boolean;
  timeoutId?: NodeJS.Timeout;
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
  private incomingChunks = new Map<string, ChunkRecord>();
  private retiredChunks = new Map<string, number>();
  private incomingBytes = 0;
  private outputQueue: OutgoingMessage[] = [];
  private outputBytes = 0;
  private outputBlocked = false;
  private outputFlushing = false;
  private outputError?: Error;
  private resumeOutput = () => {
    this.outputBlocked = false;
    this.flushOutput();
  };
  public isConnected = false;

  public setServer(serverInstance: Server): void {
    this.associatedServer = serverInstance;
  }

  // add message handler to wait for start server
  public start(): void {
    try {
      this.setupMessageHandling();
    } catch (error: any) {
      process.exit(1);
    }
  }

  private setupMessageHandling(): void {
    let buffer = Buffer.alloc(0);
    let expectedLength = -1;
    const MAX_MESSAGES_PER_TICK = 100; // Safety guard to avoid long-running loops per readable tick

    const processAvailable = () => {
      let processed = 0;
      while (processed < MAX_MESSAGES_PER_TICK) {
        // Read length header when needed
        if (expectedLength === -1) {
          if (buffer.length < 4) break; // not enough for header
          expectedLength = buffer.readUInt32LE(0);
          buffer = buffer.slice(4);

          // Validate length header: Chrome strictly caps messages at 1MB
          if (expectedLength <= 0 || expectedLength > MAX_MESSAGE_SIZE_BYTES) {
            console.error(
              `[NativeHost] Fatal protocol framing error: invalid message length ${expectedLength} (cap: ${MAX_MESSAGE_SIZE_BYTES})`,
            );
            this.sendError(`Invalid message length: ${expectedLength} (exceeds Chrome 1MB limit)`);
            expectedLength = -1;
            buffer = Buffer.alloc(0);
            if (process.env.NODE_ENV !== 'test') {
              setTimeout(() => process.exit(1), 50);
            }
            break;
          }
        }

        // Wait for complete body
        if (buffer.length < expectedLength) break;

        const messageBuffer = buffer.slice(0, expectedLength);
        buffer = buffer.slice(expectedLength);
        expectedLength = -1;
        processed++;

        try {
          const message = JSON.parse(messageBuffer.toString());
          this.handleMessage(message).catch((error: any) => {
            const errMsg = error instanceof Error ? error.message : String(error);
            console.error('Unhandled error processing native message:', error);
            if (message && typeof message === 'object' && message.requestId) {
              this.sendMessage({
                type: 'file_operation_response',
                responseToRequestId: message.requestId,
                error: errMsg,
              });
            } else {
              this.sendError(`Unhandled error processing message: ${errMsg}`);
            }
          });
        } catch (error: any) {
          this.sendError(`Failed to parse message: ${error.message}`);
        }
      }

      // If we hit the cap but still have at least one complete message pending, schedule to continue soon
      if (processed === MAX_MESSAGES_PER_TICK) {
        setImmediate(processAvailable);
      }
    };

    stdin.on('readable', () => {
      let chunk;
      while ((chunk = stdin.read()) !== null) {
        buffer = Buffer.concat([buffer, chunk]);
        processAvailable();
      }
    });

    stdin.on('end', () => {
      this.cleanup();
    });

    stdin.on('error', () => {
      this.cleanup();
    });

    stdout.on('error', (error) => {
      this.failOutput(error);
      this.cleanup();
    });
  }

  private retireChunks(chunkId: string): ChunkRecord | undefined {
    const record = this.incomingChunks.get(chunkId);
    if (record) {
      clearTimeout(record.timer);
      this.incomingChunks.delete(chunkId);
      this.incomingBytes -= record.bytes;
    }
    this.retiredChunks.set(chunkId, Date.now() + CHUNK_TIMEOUT_MS);
    if (this.retiredChunks.size > MAX_QUEUED_MESSAGES) {
      const oldest = this.retiredChunks.keys().next().value;
      if (oldest !== undefined) this.retiredChunks.delete(oldest);
    }
    return record;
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
          await this.startServer(getBrowserPawPort());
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
        case 'get_token':
          this.sendMessage({
            type: 'server_info_response',
            responseToRequestId: message.requestId,
            payload: {
              isRunning: this.associatedServer?.isRunning ?? false,
              port: this.associatedServer?.port ?? getBrowserPawPort(),
              instanceId: this.associatedServer?.instanceId,
              token: getBridgeToken(),
            },
          });
          break;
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

    return new Promise((resolve, reject) => {
      const requestId = uuidv4(); // Generate unique request ID
      let settled = false;
      let timeoutId: NodeJS.Timeout | undefined;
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
      const cleanup = () => {
        if (timeoutId) clearTimeout(timeoutId);
        signal?.removeEventListener('abort', onAbort);
      };
      const resolveOnce = (value: any) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const rejectOnce = (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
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
  private async startServer(port: number): Promise<void> {
    const server = this.associatedServer;
    if (!server) {
      this.sendError('Internal error: server instance not set');
      return;
    }
    try {
      await server.start(port, this);

      this.sendMessage({
        type: NativeMessageType.SERVER_STARTED,
        payload: { port: server.port, instanceId: server.instanceId, token: getBridgeToken() },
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
      if (bytes > MAX_ASSEMBLED_BYTES || this.outputQueue.length >= MAX_QUEUED_MESSAGES) {
        throw new RangeError('Native Messaging output limit exceeded');
      }
      const frames = this.encodeFrames(message, messageString, bytes);
      const bufferedBytes = frames.reduce((sum, frame) => sum + frame.length, 0);
      if (this.outputBytes + bufferedBytes > MAX_BUFFERED_BYTES)
        throw new RangeError('Native Messaging output buffer limit exceeded');
      this.outputQueue.push({ frames, bytes: bufferedBytes, requestId });
      this.outputBytes += bufferedBytes;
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
      const slices: string[] = [];
      let start = 0;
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
      const targetChunkBytes = MAX_CHUNK_ENVELOPE_BYTES - envelopeOverhead - 256;
      if (targetChunkBytes <= 0)
        throw new RangeError('Native Messaging chunk envelope is too large');

      while (start < totalChars) {
        let end = Math.min(totalChars, start + targetChunkBytes);

        // Prevent splitting a UTF-16 surrogate pair
        if (
          end < totalChars &&
          messageString.charCodeAt(end - 1) >= 0xd800 &&
          messageString.charCodeAt(end - 1) <= 0xdbff
        ) {
          end--;
        }

        while (end > start) {
          const candidateSlice = messageString.slice(start, end);
          const env = { ...sampleEnvelope, chunk: candidateSlice };
          const envBytes = Buffer.byteLength(JSON.stringify(env), 'utf8');

          if (envBytes <= MAX_CHUNK_ENVELOPE_BYTES) {
            break;
          }

          const excess = envBytes - MAX_CHUNK_ENVELOPE_BYTES;
          const trimChars = Math.max(1, Math.ceil(excess / 3));
          end -= trimChars;

          if (
            end < totalChars &&
            messageString.charCodeAt(end - 1) >= 0xd800 &&
            messageString.charCodeAt(end - 1) <= 0xdbff
          ) {
            end--;
          }
        }

        if (end <= start) {
          end =
            start + 1 < totalChars &&
            messageString.charCodeAt(start) >= 0xd800 &&
            messageString.charCodeAt(start) <= 0xdbff
              ? start + 2
              : start + 1;
        }

        slices.push(messageString.slice(start, end));
        if (slices.length > MAX_CHUNK_COUNT)
          throw new RangeError('Too many Native Messaging chunks');
        start = end;
      }

      return slices.map((chunk, index) =>
        frameMessage(
          Buffer.from(JSON.stringify({ ...sampleEnvelope, chunk, index, total: slices.length })),
        ),
      );
    }
    return [frameMessage(Buffer.from(messageString))];
  }

  private dropQueuedRequest(requestId: string): void {
    const index = this.outputQueue.findIndex((message) => message.requestId === requestId);
    if (index === -1) return;
    const [message] = this.outputQueue.splice(index, 1);
    this.outputBytes -= message.bytes;
  }

  private flushOutput(): void {
    if (this.outputFlushing || this.outputBlocked || this.outputError) return;
    this.outputFlushing = true;
    try {
      while (this.outputQueue.length > 0 && !this.outputError) {
        const message = this.outputQueue[0];
        const frame = message.frames.shift()!;
        message.bytes -= frame.length;
        this.outputBytes -= frame.length;
        if (!message.frames.length) this.outputQueue.shift();
        const pending = message.requestId ? this.pendingRequests.get(message.requestId) : undefined;
        if (pending) pending.dispatched = true;
        const writable = stdout.write(frame, (error) => {
          if (error) this.failOutput(error);
        });
        if (!writable && !this.outputError) {
          this.outputBlocked = true;
          stdout.once('drain', this.resumeOutput);
          return;
        }
      }
    } catch (error) {
      this.failOutput(error instanceof Error ? error : new Error(String(error)));
    } finally {
      this.outputFlushing = false;
    }
  }

  private failOutput(error: Error): void {
    if (this.outputError) return;
    this.outputError = error;
    this.isConnected = false;
    stdout.removeListener('drain', this.resumeOutput);
    this.outputQueue.length = 0;
    this.outputBytes = 0;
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
    stdout.removeListener('drain', this.resumeOutput);
    this.outputQueue.length = 0;
    this.outputBytes = 0;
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
