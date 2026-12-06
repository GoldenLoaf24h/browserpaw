export const MAX_NATIVE_MESSAGE_BYTES = 1024 * 1024; // 1MB physical Native Messaging ceiling
export const CHUNK_THRESHOLD_BYTES = 950 * 1024; // 950KB threshold for transparent chunking
export const CHUNK_SIZE = 850 * 1024; // 850KB per chunk safe slice
export const MAX_CHUNKS_PER_MESSAGE = 256;
// Keep these aligned with app/native-server/src/native-messaging-host.ts
// (MAX_ASSEMBLED_BYTES = 80MB, MAX_BUFFERED_BYTES = 128MB) so the extension and
// the native host agree on how large a chunked message may become.
export const MAX_CHUNK_GROUP_BYTES = 80 * 1024 * 1024;
export const MAX_REASSEMBLY_TOTAL_BYTES = 128 * 1024 * 1024;
export const MAX_REASSEMBLY_GROUPS = 32;
export const CHUNK_GROUP_TTL_MS = 30_000;

const CHUNK_ENVELOPE_RESERVE_BYTES = 1024;

export interface ChunkedMessageEnvelope {
  __chunked__: true;
  chunkId: string;
  index: number;
  total: number;
  chunk: string;
  responseToRequestId?: string;
  requestId?: string;
}

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Byte cost of a single UTF-16 code unit after JSON.stringify re-escapes it
 * inside the chunk envelope. Mirrors the native host's budgeting so a chunk
 * full of quotes/backslashes cannot inflate past Chrome's 1MB port limit.
 */
function jsonEscapedCharBytes(code: number): number {
  if (code === 0x22 || code === 0x5c) return 2;
  if (code < 0x20) {
    if (code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d) {
      return 2;
    }
    return 6;
  }
  if (code < 0x80) return 1;
  if (code < 0x800) return 2;
  return 3;
}

/**
 * Split a serialized message into slices whose JSON-escaped UTF-8 size stays
 * within CHUNK_SIZE. The scan is linear and never splits a surrogate pair.
 */
function sliceSerializedMessage(serialized: string): string[] {
  const budget = Math.max(1, CHUNK_SIZE - CHUNK_ENVELOPE_RESERVE_BYTES);
  const slices: string[] = [];
  const length = serialized.length;
  let start = 0;

  while (start < length) {
    let cursor = start;
    let bytes = 0;
    while (cursor < length) {
      const code = serialized.charCodeAt(cursor);
      let units = 1;
      let cost: number;
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = serialized.charCodeAt(cursor + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          units = 2;
          cost = 4;
        } else {
          // Lone high surrogate: JSON.stringify emits a \uXXXX escape.
          cost = 6;
        }
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        cost = 6;
      } else {
        cost = jsonEscapedCharBytes(code);
      }
      if (cursor > start && bytes + cost > budget) break;
      bytes += cost;
      cursor += units;
    }
    if (cursor === start) {
      // Defensive fallback: always make progress.
      cursor = Math.min(length, start + 1);
    }
    slices.push(serialized.slice(start, cursor));
    start = cursor;
  }

  return slices;
}

/**
 * Native Messaging transparent chunking & 1MB physical ceiling defense:
 * If message is >= 950KB, chunks it transparently into slices comfortably under 1MB.
 */
export function safePostMessage(
  port: chrome.runtime.Port | null | undefined,
  msg: any,
  fallbackRequestId?: string,
): boolean {
  if (!port) return false;
  try {
    const serialized = JSON.stringify(msg);
    const byteLength = utf8ByteLength(serialized);

    if (byteLength >= CHUNK_THRESHOLD_BYTES) {
      const chunkId =
        typeof crypto !== 'undefined' && crypto.randomUUID
          ? crypto.randomUUID()
          : `chunk_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;

      const slices = sliceSerializedMessage(serialized);
      if (slices.length > MAX_CHUNKS_PER_MESSAGE) {
        console.error(
          `[NativeHost] Message requires ${slices.length} chunks, exceeding the ${MAX_CHUNKS_PER_MESSAGE} limit`,
        );
        return false;
      }

      const total = slices.length;
      for (let i = 0; i < total; i++) {
        const slice = slices[i];
        const chunkEnvelope: ChunkedMessageEnvelope = {
          __chunked__: true,
          chunkId,
          index: i,
          total,
          chunk: slice,
          responseToRequestId: msg?.responseToRequestId || fallbackRequestId,
          requestId: msg?.requestId,
        };
        port.postMessage(chunkEnvelope);
      }
      return true;
    }

    port.postMessage(msg);
    return true;
  } catch (err) {
    console.error('[NativeHost] Failed in safePostMessage:', err);
    return false;
  }
}

/**
 * Reassembles incoming chunked messages sent from Native Host or Extension.
 */
export class ChunkReassembler {
  private incoming = new Map<
    string,
    {
      total: number;
      received: Map<number, string>;
      timer: any;
      bytes: number;
      expiresAt: number;
    }
  >();
  private totalBytes = 0;

  public processMessage(message: any, onComplete: (fullMessage: any) => void): boolean {
    if (!message || message.__chunked__ !== true) return false;
    const { chunkId, index, total, chunk } = message;
    if (typeof chunkId !== 'string' || !chunkId) return true;
    if (!Number.isInteger(total) || total < 1 || total > MAX_CHUNKS_PER_MESSAGE) return true;
    if (!Number.isInteger(index) || index < 0 || index >= total) return true;
    if (typeof chunk !== 'string') return true;

    this.pruneExpired();
    let record = this.incoming.get(chunkId);
    const chunkBytes = utf8ByteLength(chunk);
    if (!record) {
      if (this.incoming.size >= MAX_REASSEMBLY_GROUPS) {
        this.dropOldestGroup();
      }
      if (
        chunkBytes > MAX_CHUNK_GROUP_BYTES ||
        this.totalBytes + chunkBytes > MAX_REASSEMBLY_TOTAL_BYTES
      ) {
        console.warn(
          `[ChunkReassembler] Dropping chunk group ${chunkId}: first chunk of ${chunkBytes} bytes exceeds limits (group cap ${MAX_CHUNK_GROUP_BYTES}, total cap ${MAX_REASSEMBLY_TOTAL_BYTES}).`,
        );
        return true;
      }
      record = {
        total,
        received: new Map(),
        timer: setTimeout(() => this.dropGroup(chunkId), CHUNK_GROUP_TTL_MS),
        bytes: 0,
        expiresAt: Date.now() + CHUNK_GROUP_TTL_MS,
      };
      this.incoming.set(chunkId, record);
    } else if (record.total !== total || record.received.has(index)) {
      // A poisoned or duplicate group must not keep consuming memory.
      console.warn(
        `[ChunkReassembler] Dropping poisoned/duplicate chunk group ${chunkId} (existing total=${record.total}, incoming total=${total}, duplicate index=${index}).`,
      );
      this.dropGroup(chunkId);
      return true;
    }

    if (
      record.bytes + chunkBytes > MAX_CHUNK_GROUP_BYTES ||
      this.totalBytes + chunkBytes > MAX_REASSEMBLY_TOTAL_BYTES
    ) {
      console.warn(
        `[ChunkReassembler] Dropping chunk group ${chunkId}: accumulated ${record.bytes + chunkBytes} bytes exceeds limits (group cap ${MAX_CHUNK_GROUP_BYTES}, total cap ${MAX_REASSEMBLY_TOTAL_BYTES}).`,
      );
      this.dropGroup(chunkId);
      return true;
    }
    record.bytes += chunkBytes;
    this.totalBytes += chunkBytes;
    record.received.set(index, chunk);
    if (record.received.size === total) {
      const pieces: string[] = [];
      for (let i = 0; i < total; i++) {
        pieces.push(record.received.get(i) || '');
      }
      this.dropGroup(chunkId);
      try {
        const full = JSON.parse(pieces.join(''));
        onComplete(full);
      } catch (e) {
        console.error('[ChunkReassembler] JSON parse failed on assembled message:', e);
      }
    }
    return true;
  }

  private dropGroup(chunkId: string): void {
    const record = this.incoming.get(chunkId);
    if (!record) return;
    clearTimeout(record.timer);
    this.incoming.delete(chunkId);
    this.totalBytes = Math.max(0, this.totalBytes - record.bytes);
  }

  private dropOldestGroup(): void {
    const oldest = this.incoming.keys().next().value;
    if (typeof oldest === 'string') {
      this.dropGroup(oldest);
    }
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [chunkId, record] of this.incoming) {
      if (record.expiresAt <= now) {
        this.dropGroup(chunkId);
      }
    }
  }

  public clear(): void {
    for (const record of this.incoming.values()) {
      clearTimeout(record.timer);
    }
    this.incoming.clear();
    this.totalBytes = 0;
  }
}
