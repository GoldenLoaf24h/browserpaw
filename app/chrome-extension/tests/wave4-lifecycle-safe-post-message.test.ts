import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ChunkReassembler,
  MAX_CHUNK_GROUP_BYTES,
  MAX_NATIVE_MESSAGE_BYTES,
  MAX_REASSEMBLY_GROUPS,
  CHUNK_GROUP_TTL_MS,
  safePostMessage,
} from '../utils/safe-post-message';

function makePort() {
  return { postMessage: vi.fn(), disconnect: vi.fn() } as any;
}

function jsonBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

describe('Wave 4 lifecycle: safePostMessage chunking', () => {
  it('chunks a >950KB payload, keeps every wire message under the 1MB ceiling, and reassembles exactly', () => {
    const port = makePort();
    const payload = {
      kind: 'big-payload',
      body: `${'a'.repeat(980 * 1024)}${'😀'.repeat(2000)}tail`,
    };

    expect(safePostMessage(port, payload)).toBe(true);
    const envelopes = port.postMessage.mock.calls.map((call: any[]) => call[0]);
    expect(envelopes.length).toBeGreaterThan(1);

    for (const envelope of envelopes) {
      expect(envelope.__chunked__).toBe(true);
      expect(typeof envelope.chunkId).toBe('string');
      expect(jsonBytes(envelope)).toBeLessThanOrEqual(MAX_NATIVE_MESSAGE_BYTES);
      // A slice must never begin with a low surrogate or end with a high one.
      const first = envelope.chunk.charCodeAt(0);
      const last = envelope.chunk.charCodeAt(envelope.chunk.length - 1);
      expect(first >= 0xdc00 && first <= 0xdfff).toBe(false);
      expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
    }

    const reassembler = new ChunkReassembler();
    let reconstructed: any;
    for (const envelope of envelopes) {
      reassembler.processMessage(envelope, (full) => {
        reconstructed = full;
      });
    }
    expect(reconstructed).toEqual(payload);
  });

  it('posts small payloads verbatim without chunking', () => {
    const port = makePort();
    expect(safePostMessage(port, { hello: 'world' })).toBe(true);
    expect(port.postMessage).toHaveBeenCalledTimes(1);
    expect(port.postMessage).toHaveBeenCalledWith({ hello: 'world' });
  });
});

describe('Wave 4 lifecycle: ChunkReassembler bounds', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('caps concurrent partial chunk groups and drops the oldest', () => {
    const reassembler = new ChunkReassembler();
    for (let i = 0; i < MAX_REASSEMBLY_GROUPS + 15; i++) {
      reassembler.processMessage(
        { __chunked__: true, chunkId: `group-${i}`, index: 0, total: 2, chunk: 'x' },
        () => {},
      );
    }
    const incoming = (reassembler as any).incoming as Map<string, unknown>;
    expect(incoming.size).toBeLessThanOrEqual(MAX_REASSEMBLY_GROUPS);
    // Oldest groups are evicted first while the newest survive.
    expect(incoming.has(`group-${MAX_REASSEMBLY_GROUPS + 14}`)).toBe(true);
    expect(incoming.has('group-0')).toBe(false);
  });

  it('expires abandoned partial groups after the TTL and reclaims their bytes', () => {
    vi.useFakeTimers();
    const reassembler = new ChunkReassembler();
    reassembler.processMessage(
      { __chunked__: true, chunkId: 'ttl', index: 0, total: 2, chunk: 'a'.repeat(1024) },
      () => {},
    );
    expect((reassembler as any).incoming.size).toBe(1);
    expect((reassembler as any).totalBytes).toBeGreaterThan(0);

    vi.advanceTimersByTime(CHUNK_GROUP_TTL_MS + 10);
    expect((reassembler as any).incoming.size).toBe(0);
    expect((reassembler as any).totalBytes).toBe(0);
  });

  it('drops poisoned groups (duplicate index or mismatched total) instead of retaining them', () => {
    const reassembler = new ChunkReassembler();
    reassembler.processMessage(
      { __chunked__: true, chunkId: 'dup', index: 0, total: 2, chunk: 'a' },
      () => {},
    );
    reassembler.processMessage(
      { __chunked__: true, chunkId: 'dup', index: 0, total: 2, chunk: 'a' },
      () => {},
    );
    expect((reassembler as any).incoming.has('dup')).toBe(false);

    reassembler.processMessage(
      { __chunked__: true, chunkId: 'mismatch', index: 0, total: 2, chunk: 'a' },
      () => {},
    );
    reassembler.processMessage(
      { __chunked__: true, chunkId: 'mismatch', index: 1, total: 3, chunk: 'a' },
      () => {},
    );
    expect((reassembler as any).incoming.has('mismatch')).toBe(false);
  });

  it('rejects malformed envelopes without allocating a group', () => {
    const reassembler = new ChunkReassembler();
    expect(
      reassembler.processMessage(
        { __chunked__: true, chunkId: 'bad-total', index: 0, total: 0, chunk: 'a' },
        () => {},
      ),
    ).toBe(true);
    expect(
      reassembler.processMessage(
        { __chunked__: true, chunkId: 'bad-index', index: 5, total: 2, chunk: 'a' },
        () => {},
      ),
    ).toBe(true);
    expect(
      reassembler.processMessage(
        { __chunked__: true, chunkId: 'bad-chunk', index: 0, total: 2, chunk: 123 },
        () => {},
      ),
    ).toBe(true);
    expect((reassembler as any).incoming.size).toBe(0);
  });

  it('rejects a single chunk that already exceeds the per-group byte ceiling', () => {
    const reassembler = new ChunkReassembler();
    const oversized = 'a'.repeat(MAX_CHUNK_GROUP_BYTES + 1);
    expect(
      reassembler.processMessage(
        { __chunked__: true, chunkId: 'oversized', index: 0, total: 2, chunk: oversized },
        () => {},
      ),
    ).toBe(true);
    expect((reassembler as any).incoming.size).toBe(0);
    expect((reassembler as any).totalBytes).toBe(0);
  });

  it('releases its byte accounting once a group completes', () => {
    const reassembler = new ChunkReassembler();
    let complete: any;
    reassembler.processMessage(
      { __chunked__: true, chunkId: 'done', index: 0, total: 2, chunk: '{"a":' },
      () => {},
    );
    reassembler.processMessage(
      { __chunked__: true, chunkId: 'done', index: 1, total: 2, chunk: '1}' },
      (full) => {
        complete = full;
      },
    );
    expect(complete).toEqual({ a: 1 });
    expect((reassembler as any).incoming.size).toBe(0);
    expect((reassembler as any).totalBytes).toBe(0);
  });
});
