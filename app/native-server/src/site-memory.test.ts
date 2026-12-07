import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import {
  MAX_SITE_MEMORY_ENTRIES,
  SITE_MEMORY_TTL_MS,
  clearSiteMemory,
  listSiteMemory,
  lookupSiteMemory,
  normalizeSiteHost,
  readSiteMemory,
  recordSiteOutcome,
  siteMemoryPath,
} from './site-memory';

describe('local site memory store', () => {
  let homeDir: string;

  beforeEach(() => {
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-site-memory-'));
  });

  afterEach(() => {
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  it('normalizes bare public hostnames and rejects local/private/credentialed targets', () => {
    expect(normalizeSiteHost('EXAMPLE.COM.')).toBe('example.com');
    expect(normalizeSiteHost('https://Docs.Python.Org:443/3/library/?q=secret#hash')).toBe(
      'docs.python.org',
    );
    expect(normalizeSiteHost('sub.example.test:8443')).toBe('sub.example.test');
    expect(normalizeSiteHost('93.184.216.34')).toBe('93.184.216.34');
    expect(normalizeSiteHost('2606:4700::1111')).toBe('2606:4700::1111');
    expect(normalizeSiteHost('2606:4700:0000::1111')).toBe('2606:4700::1111');
    expect(normalizeSiteHost('[2606:4700::1111]:443')).toBe('2606:4700::1111');
    expect(normalizeSiteHost('https://[2606:4700::1111]:443/docs')).toBe('2606:4700::1111');

    for (const rejected of [
      '',
      'localhost',
      'sub.localhost',
      'http://localhost:3000/app',
      '127.0.0.1',
      '192.168.1.10',
      '::1',
      '[::1]:443',
      'fe80::1',
      'fc00::1',
      '[example.com]:443',
      'example.com:99999',
      'file:///etc/passwd',
      'https://user:pass@example.com/private',
      'example.com/path',
      'not a host',
      'singlelabel',
    ]) {
      expect(normalizeSiteHost(rejected)).toBeUndefined();
    }
  });

  it('persists only bare hostnames without URL paths, queries, or credentials and self-corrects on http_ok', () => {
    const t0 = Date.parse('2026-12-07T00:00:00.000Z');
    const first = recordSiteOutcome(
      {
        hostOrUrl: 'https://protected.example.test/secret/path?token=abc123',
        verdict: 'browser_required',
        code: 'BROWSER_FALLBACK',
        vendor: 'Cloudflare',
        httpStatus: 403,
        reason: 'Cloudflare challenge detected.',
      },
      { homeDir, now: t0 },
    );
    expect(first).toMatchObject({
      domain: 'protected.example.test',
      verdict: 'browser_required',
      preferredMethod: 'browser',
      code: 'BROWSER_FALLBACK',
      vendor: 'Cloudflare',
      httpStatus: 403,
      hitCount: 1,
      successCount: 0,
      escalationCount: 1,
    });

    const rawDisk = fs.readFileSync(siteMemoryPath(homeDir), 'utf8');
    expect(rawDisk).toContain('protected.example.test');
    expect(rawDisk).not.toContain('/secret/path');
    expect(rawDisk).not.toContain('token=abc123');

    const t1 = t0 + 60_000;
    const corrected = recordSiteOutcome(
      {
        hostOrUrl: 'protected.example.test',
        verdict: 'http_ok',
        code: 'HTTP_OK',
        httpStatus: 200,
        lastTier: 'readability',
        reason: 'HTTP extraction succeeded via readability.',
      },
      { homeDir, now: t1 },
    );
    expect(corrected).toMatchObject({
      domain: 'protected.example.test',
      verdict: 'http_ok',
      preferredMethod: 'http',
      code: 'HTTP_OK',
      lastTier: 'readability',
      hitCount: 2,
      successCount: 1,
      escalationCount: 1,
      firstSeenAt: new Date(t0).toISOString(),
      lastSeenAt: new Date(t1).toISOString(),
    });
    expect(corrected?.vendor).toBeUndefined();
    expect(lookupSiteMemory('https://protected.example.test/any', { homeDir, now: t1 })).toEqual(
      corrected,
    );
  });

  it('expires entries past TTL and reports pruned count', () => {
    const t0 = Date.parse('2026-12-07T00:00:00.000Z');
    recordSiteOutcome(
      {
        hostOrUrl: 'stale.example.test',
        verdict: 'browser_required',
        code: 'JS_SHELL',
        reason: 'Empty root mount.',
      },
      { homeDir, now: t0, ttlMs: 120_000 },
    );
    recordSiteOutcome(
      {
        hostOrUrl: 'fresh.example.test',
        verdict: 'http_ok',
        code: 'HTTP_OK',
        reason: 'OK',
      },
      { homeDir, now: t0, ttlMs: SITE_MEMORY_TTL_MS },
    );

    const later = t0 + 180_000;
    expect(lookupSiteMemory('stale.example.test', { homeDir, now: later })).toBeUndefined();
    expect(lookupSiteMemory('fresh.example.test', { homeDir, now: later })?.verdict).toBe(
      'http_ok',
    );
    const listed = listSiteMemory({ homeDir, now: later });
    expect(listed.total).toBe(1);
    expect(listed.expiredPruned).toBe(1);
    expect(listed.entries.map((entry) => entry.domain)).toEqual(['fresh.example.test']);
  });

  it('enforces LRU capacity cap at MAX_SITE_MEMORY_ENTRIES', () => {
    const base = Date.parse('2026-12-07T00:00:00.000Z');
    const initialSites: Record<string, unknown> = {};
    for (let index = 0; index < MAX_SITE_MEMORY_ENTRIES; index++) {
      const seenAt = new Date(base + index * 1000).toISOString();
      const domain = `site-${String(index).padStart(3, '0')}.example.test`;
      initialSites[domain] = {
        domain,
        verdict: 'http_ok',
        preferredMethod: 'http',
        reason: 'OK',
        code: 'HTTP_OK',
        hitCount: 1,
        successCount: 1,
        escalationCount: 0,
        firstSeenAt: seenAt,
        lastSeenAt: seenAt,
        expiresAt: new Date(base + SITE_MEMORY_TTL_MS).toISOString(),
      };
    }
    fs.writeFileSync(
      siteMemoryPath(homeDir),
      JSON.stringify({ version: 1, updatedAt: new Date(base).toISOString(), sites: initialSites }),
    );

    recordSiteOutcome(
      {
        hostOrUrl: 'newest.example.test',
        verdict: 'browser_required',
        code: 'BROWSER_FALLBACK',
        reason: 'Challenge',
      },
      { homeDir, now: base + 999_999 },
    );

    const store = readSiteMemory(homeDir, base + 999_999);
    expect(Object.keys(store.sites)).toHaveLength(MAX_SITE_MEMORY_ENTRIES);
    expect(store.sites['newest.example.test']).toBeDefined();
    expect(store.sites['site-000.example.test']).toBeUndefined();
    expect(store.sites['site-001.example.test']).toBeDefined();
  });

  it('recovers cleanly from corrupt files and quarantines them on write', () => {
    const file = siteMemoryPath(homeDir);
    fs.writeFileSync(file, '{not-valid-json');
    expect(readSiteMemory(homeDir).sites).toEqual({});

    const now = Date.parse('2026-12-07T01:00:00.000Z');
    const saved = recordSiteOutcome(
      {
        hostOrUrl: 'recovered.example.test',
        verdict: 'browser_required',
        code: 'JS_SHELL',
        reason: 'SPA shell',
      },
      { homeDir, now },
    );
    expect(saved?.domain).toBe('recovered.example.test');
    expect(fs.existsSync(`${file}.corrupt.${now}`)).toBe(true);
    expect(lookupSiteMemory('recovered.example.test', { homeDir, now })?.verdict).toBe(
      'browser_required',
    );
  });

  it('clears one domain or all remembered domains cleanly', () => {
    const now = Date.parse('2026-12-07T02:00:00.000Z');
    recordSiteOutcome(
      { hostOrUrl: 'alpha.example.test', verdict: 'browser_required', reason: 'CF' },
      { homeDir, now },
    );
    recordSiteOutcome(
      { hostOrUrl: 'beta.example.test', verdict: 'http_ok', reason: 'OK' },
      { homeDir, now },
    );

    const single = clearSiteMemory({ homeDir, domain: 'alpha.example.test', now });
    expect(single).toMatchObject({
      clearedCount: 1,
      remainingCount: 1,
      clearedDomains: ['alpha.example.test'],
    });
    expect(lookupSiteMemory('alpha.example.test', { homeDir, now })).toBeUndefined();
    expect(lookupSiteMemory('beta.example.test', { homeDir, now })).toBeDefined();

    const missing = clearSiteMemory({ homeDir, domain: 'missing.example.test', now });
    expect(missing).toMatchObject({ clearedCount: 0, remainingCount: 1, clearedDomains: [] });

    const all = clearSiteMemory({ homeDir, now });
    expect(all).toMatchObject({
      clearedCount: 1,
      remainingCount: 0,
      clearedDomains: ['beta.example.test'],
    });
    expect(listSiteMemory({ homeDir, now }).entries).toEqual([]);
  });
});
