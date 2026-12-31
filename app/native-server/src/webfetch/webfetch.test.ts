import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Readability } from '@mozilla/readability';
import { countUnicodeChars, parseCommand, utf8ByteLength } from 'chrome-mcp-shared';
import { dispatchCommand } from '../command-dispatch';
import { lookupSiteMemory } from '../site-memory';
import { detectAntiBotChallenge, detectJsShellEscalation } from './anti-bot';
import { decodeResponseBody, detectCharset } from './decode';
import { extractWebContent } from './extract';
import {
  WEBFETCH_MAX_BYTES,
  WEBFETCH_MAX_REDIRECTS,
  createPinnedLookup,
  fetchWebPage,
  pinnedHttpFetch,
  type FetchDeps,
} from './fetch';
import * as webfetchModule from './index';
import {
  MAX_TRACKED_HOSTS,
  getThrottleRegistryStats,
  notifyHostBackoff,
  resetThrottleRegistry,
  runThrottledForHost,
} from './throttle-registry';

jest.mock('linkedom', () => {
  const { createRequire } = require('node:module');
  const path = require('node:path');
  const requireFromExtension = createRequire(
    path.resolve(__dirname, '../../../chrome-extension/package.json'),
  );
  const { JSDOM } = requireFromExtension('jsdom');
  return {
    parseHTML: (html: string) => ({ document: new JSDOM(html).window.document }),
  };
});

const PUBLIC_IP = { address: '93.184.216.34', family: 4 };
const publicLookup = async () => [PUBLIC_IP];

function fetchMock(handler: (url: string, init?: RequestInit) => Promise<Response>): typeof fetch {
  return jest.fn(handler) as unknown as typeof fetch;
}

function textResponse(body: string, status = 200, headers: Record<string, string> = {}) {
  return new Response(body, {
    status,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      ...headers,
    },
  });
}

describe('webfetch security and transport', () => {
  beforeEach(() => {
    resetThrottleRegistry();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([
    ['http://127.0.0.1/', 'PRIVATE_NETWORK'],
    ['http://localhost/', 'PRIVATE_NETWORK'],
    ['http://169.254.169.254/latest/meta-data/', 'RESTRICTED_URL'],
    ['http://[::1]/', 'PRIVATE_NETWORK'],
    ['file:///etc/passwd', 'UNSUPPORTED_SCHEME'],
  ])('blocks SSRF target %s', async (url, code) => {
    const deps: FetchDeps = {
      fetchImpl: fetchMock(async () => textResponse('should not be fetched')),
      lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }],
    };
    await expect(fetchWebPage(url, {}, deps)).rejects.toMatchObject({ code });
  });

  it('blocks DNS answers that include any private address', async () => {
    const deps: FetchDeps = {
      fetchImpl: fetchMock(async () => textResponse('should not be fetched')),
      lookupImpl: async () => [
        PUBLIC_IP,
        { address: '10.0.0.5', family: 4 },
        { address: '192.168.1.1', family: 4 },
        { address: '169.254.169.254', family: 4 },
      ],
    };
    await expect(fetchWebPage('https://mixed.example/', {}, deps)).rejects.toMatchObject({
      code: 'PRIVATE_NETWORK',
    });
  });

  it('allows RFC 2544 TUN Fake-IP DNS results for public hostnames while blocking literal and local targets', async () => {
    const fetchImpl = fetchMock(async () => textResponse('fake-ip ok'));
    const ok = await fetchWebPage(
      'https://example.com/article',
      {},
      { fetchImpl, lookupImpl: async () => [{ address: '198.19.129.69', family: 4 }] },
    );
    expect(ok.status).toBe(200);
    expect(new TextDecoder().decode(ok.body)).toBe('fake-ip ok');

    await expect(
      fetchWebPage('http://198.19.129.69/', {}, { fetchImpl, lookupImpl: publicLookup }),
    ).rejects.toMatchObject({ code: 'PRIVATE_NETWORK' });

    await expect(
      fetchWebPage(
        'http://router.local/',
        {},
        { fetchImpl, lookupImpl: async () => [{ address: '198.19.129.69', family: 4 }] },
      ),
    ).rejects.toMatchObject({ code: 'PRIVATE_NETWORK' });

    await expect(
      fetchWebPage(
        'https://mixed-fake.example/',
        {},
        {
          fetchImpl,
          lookupImpl: async () => [
            { address: '198.19.129.69', family: 4 },
            { address: '10.0.0.1', family: 4 },
          ],
        },
      ),
    ).rejects.toMatchObject({ code: 'PRIVATE_NETWORK' });
  });

  it('rejects Fake-IP DNS results for public hostnames in strict benchmark mode', async () => {
    const previous = process.env.BROWSERPAW_STRICT_BENCHMARK_IP;
    process.env.BROWSERPAW_STRICT_BENCHMARK_IP = '1';
    try {
      await expect(
        fetchWebPage(
          'https://example.com/article',
          {},
          {
            fetchImpl: fetchMock(async () => textResponse('should not be fetched')),
            lookupImpl: async () => [{ address: '198.18.0.10', family: 4 }],
          },
        ),
      ).rejects.toMatchObject({ code: 'PRIVATE_NETWORK' });
    } finally {
      if (previous === undefined) delete process.env.BROWSERPAW_STRICT_BENCHMARK_IP;
      else process.env.BROWSERPAW_STRICT_BENCHMARK_IP = previous;
    }
  });

  it('rejects credential-bearing URLs and redirect hops before dispatch without echoing userinfo', async () => {
    const target = 'https://example:synthetic-password@public.example/path';
    const fetchImpl = fetchMock(
      async () => new Response(null, { status: 302, headers: { location: target } }),
    );
    const deps = { fetchImpl, lookupImpl: publicLookup };
    await expect(fetchWebPage(target, {}, deps)).rejects.toMatchObject({
      code: 'INVALID_URL',
      message: 'URLs containing credentials are not allowed.',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    await expect(fetchWebPage('https://public.example/start', {}, deps)).rejects.toMatchObject({
      code: 'INVALID_URL',
      message: 'URLs containing credentials are not allowed.',
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('resolves Markdown destinations against the response URL without retaining unsafe targets', () => {
    const result = extractWebContent({
      url: 'https://docs.example/guide/page',
      contentType: 'text/html',
      format: 'markdown',
      html: `<html><body><article><p>${'Text for the article. '.repeat(25)}<a href="../audio">audio</a><img src="./pic.png" alt="pic"/><a href="javascript:void(0)">unsafe</a><a href="https://name:synthetic-password@docs.example/">ignored</a></p></article></body></html>`,
    });
    expect(result.content).toContain('https://docs.example/audio');
    expect(result.content).toContain('https://docs.example/guide/pic.png');
    expect(result.content).not.toMatch(/javascript:|synthetic-password/);
  });

  it('rejects every redirect hop that targets a private address', async () => {
    const fetchImpl = fetchMock(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'http://127.0.0.1/secret' },
        }),
    );
    await expect(
      fetchWebPage('https://public.example/start', {}, { fetchImpl, lookupImpl: publicLookup }),
    ).rejects.toMatchObject({ code: 'PRIVATE_NETWORK' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('uses a strict safe-header allowlist on cross-origin redirects', async () => {
    let calls = 0;
    const fetchImpl = fetchMock(async (_url, init) => {
      calls++;
      const headers = new Headers(init?.headers);
      if (calls === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://other.example/next' },
        });
      }
      expect(headers.get('cookie')).toBeNull();
      expect(headers.get('authorization')).toBeNull();
      expect(headers.get('proxy-authorization')).toBeNull();
      expect(headers.get('x-api-key')).toBeNull();
      expect(headers.get('x-auth-token')).toBeNull();
      expect(headers.get('referer')).toBeNull();
      expect(headers.get('x-custom')).toBeNull();
      expect(headers.get('accept')).toBe('text/html');
      expect(headers.get('user-agent')).toBe('BrowserPaw-Test');
      expect(headers.get('accept-language')).toBe('zh-CN');
      return textResponse('ok');
    });
    await fetchWebPage(
      'https://public.example/start',
      {
        headers: {
          Cookie: 'session=secret',
          Authorization: 'Bearer token',
          'Proxy-Authorization': 'Basic proxy',
          'X-Api-Key': 'api-key',
          'X-Auth-Token': 'auth-token',
          Referer: 'https://public.example/start',
          'X-Custom': 'custom',
          Accept: 'text/html',
          'User-Agent': 'BrowserPaw-Test',
          'Accept-Language': 'zh-CN',
        },
      },
      { fetchImpl, lookupImpl: publicLookup },
    );
  });

  it('preserves cookies and authorization on same-origin redirects', async () => {
    let calls = 0;
    const fetchImpl = fetchMock(async (_url, init) => {
      calls++;
      const headers = new Headers(init?.headers);
      if (calls === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: '/next' },
        });
      }
      expect(headers.get('cookie')).toBe('session=secret');
      expect(headers.get('authorization')).toBe('Bearer token');
      expect(headers.get('x-api-key')).toBe('same-origin-key');
      expect(headers.get('x-custom')).toBe('same-origin-custom');
      return textResponse('ok');
    });
    await fetchWebPage(
      'https://public.example/start',
      {
        headers: {
          Cookie: 'session=secret',
          Authorization: 'Bearer token',
          'X-Api-Key': 'same-origin-key',
          'X-Custom': 'same-origin-custom',
        },
      },
      { fetchImpl, lookupImpl: publicLookup },
    );
  });

  it('fails cleanly when redirects exceed the configured maximum', async () => {
    let redirects = 0;
    const fetchImpl = fetchMock(async () => {
      redirects++;
      return new Response(null, {
        status: 302,
        headers: { location: `/next-${redirects}` },
      });
    });
    await expect(
      fetchWebPage('https://public.example/start', {}, { fetchImpl, lookupImpl: publicLookup }),
    ).rejects.toMatchObject({ code: 'TOO_MANY_REDIRECTS' });
    expect(redirects).toBe(WEBFETCH_MAX_REDIRECTS + 1);
  });

  it('createPinnedLookup supports all-address and single-address callback modes', async () => {
    const addresses = [
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    ];
    const lookup = createPinnedLookup(addresses);

    const all = await new Promise<Array<{ address: string; family: number }>>((resolve, reject) => {
      lookup('public.example', { all: true }, (error, result) => {
        if (error) reject(error);
        else resolve(result as Array<{ address: string; family: number }>);
      });
    });
    expect(all).toEqual(addresses);

    const single = await new Promise<{ address: string; family: number | undefined }>(
      (resolve, reject) => {
        lookup('public.example', { all: false }, (error, address, family) => {
          if (error) reject(error);
          else resolve({ address: address as string, family });
        });
      },
    );
    expect(single).toEqual({ address: '93.184.216.34', family: 4 });

    const ipv6Only = await new Promise<{ address: string; family: number | undefined }>(
      (resolve, reject) => {
        lookup('public.example', { family: 6 }, (error, address, family) => {
          if (error) reject(error);
          else resolve({ address: address as string, family });
        });
      },
    );
    expect(ipv6Only).toEqual({ address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 });
  });

  it('pinnedHttpFetch uses the pinned lookup, decompresses gzip, and enforces both size limits', async () => {
    const gzipBody = gzipSync(Buffer.from('pinned gzip payload '.repeat(20)));
    const largeDecompressed = gzipSync(Buffer.from('x'.repeat(4096)));
    const server = http.createServer((request, response) => {
      response.on('error', () => {});
      if (request.url === '/gzip') {
        response.writeHead(200, {
          'content-type': 'text/plain; charset=utf-8',
          'content-encoding': 'gzip',
          'content-length': String(gzipBody.byteLength),
        });
        response.end(gzipBody);
        return;
      }
      if (request.url === '/large-decompressed') {
        response.writeHead(200, {
          'content-type': 'text/plain',
          'content-encoding': 'gzip',
        });
        response.end(largeDecompressed);
        return;
      }
      if (request.url === '/redirect') {
        response.writeHead(302, { location: '/gzip' });
        response.end('ignored redirect body');
        return;
      }
      if (request.url === '/empty-gzip') {
        response.writeHead(429, {
          'content-type': 'text/plain',
          'content-encoding': 'gzip',
          'retry-after': '1',
        });
        response.end();
        return;
      }
      if (request.url === '/hang') return;
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.write(Buffer.alloc(128, 0x61));
      response.end(Buffer.alloc(128, 0x62));
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });

    try {
      const port = (server.address() as AddressInfo).port;
      const signal = new AbortController().signal;
      const base = `http://pinned-only.invalid:${port}`;
      const pinned = [{ address: '127.0.0.1', family: 4 }];

      const gzipResponse = await pinnedHttpFetch(new URL(`${base}/gzip`), pinned, {}, 1024, signal);
      expect(new TextDecoder().decode(gzipResponse.body)).toBe('pinned gzip payload '.repeat(20));

      const redirectResponse = await pinnedHttpFetch(
        new URL(`${base}/redirect`),
        pinned,
        {},
        1024,
        signal,
      );
      expect(redirectResponse.status).toBe(302);
      expect(redirectResponse.body).toHaveLength(0);

      const emptyGzip = await pinnedHttpFetch(
        new URL(`${base}/empty-gzip`),
        pinned,
        {},
        1024,
        signal,
      );
      expect(emptyGzip.status).toBe(429);
      expect(emptyGzip.body).toHaveLength(0);

      const nativePage = await fetchWebPage(`http://127.0.0.1:${port}/gzip`, {
        allowPrivateNetwork: true,
        maxBytes: 1024,
      });
      expect(new TextDecoder().decode(nativePage.body)).toBe('pinned gzip payload '.repeat(20));

      await expect(
        fetchWebPage(`http://127.0.0.1:${port}/large-wire`, {
          allowPrivateNetwork: true,
          maxBytes: 64,
        }),
      ).rejects.toMatchObject({ code: 'SIZE_LIMIT' });
      await expect(
        fetchWebPage(`http://127.0.0.1:${port}/hang`, {
          allowPrivateNetwork: true,
          timeoutMs: 40,
        }),
      ).rejects.toMatchObject({ code: 'TIMEOUT' });

      const callerAbort = new AbortController();
      setTimeout(() => callerAbort.abort(), 20);
      await expect(
        fetchWebPage(`http://127.0.0.1:${port}/hang`, {
          allowPrivateNetwork: true,
          timeoutMs: 1000,
          signal: callerAbort.signal,
        }),
      ).rejects.toMatchObject({ code: 'FETCH_FAILED' });

      await expect(
        pinnedHttpFetch(new URL(`${base}/large-decompressed`), pinned, {}, 64, signal),
      ).rejects.toMatchObject({ code: 'SIZE_LIMIT' });
      await expect(
        pinnedHttpFetch(new URL(`${base}/large-wire`), pinned, {}, 64, signal),
      ).rejects.toMatchObject({ code: 'SIZE_LIMIT' });
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('fails fast when Content-Length exceeds the 5 MiB cap', async () => {
    const deps: FetchDeps = {
      fetchImpl: fetchMock(
        async () =>
          new Response(null, {
            status: 200,
            headers: { 'content-length': String(WEBFETCH_MAX_BYTES + 1) },
          }),
      ),
      lookupImpl: publicLookup,
    };
    await expect(fetchWebPage('https://public.example/large', {}, deps)).rejects.toMatchObject({
      code: 'SIZE_LIMIT',
    });
  });

  it('aborts an oversized chunked stream without Content-Length', async () => {
    const chunk = new Uint8Array(WEBFETCH_MAX_BYTES + 1);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk);
        controller.close();
      },
    });
    const deps: FetchDeps = {
      fetchImpl: fetchMock(async () => new Response(stream, { status: 200 })),
      lookupImpl: publicLookup,
    };
    await expect(fetchWebPage('https://public.example/large', {}, deps)).rejects.toMatchObject({
      code: 'SIZE_LIMIT',
    });
  });

  it('applies the per-host dual gate and resets registry state', async () => {
    let active = 0;
    let maximum = 0;
    const task = () =>
      runThrottledForHost('Example.Test', async () => {
        active++;
        maximum = Math.max(maximum, active);
        await new Promise((resolve) => setTimeout(resolve, 20));
        active--;
      });
    await Promise.all([task(), task(), task(), task()]);
    expect(maximum).toBe(2);
    expect(getThrottleRegistryStats().hostCount).toBe(1);
    resetThrottleRegistry();
    expect(getThrottleRegistryStats().hostCount).toBe(0);
  });

  it('honors Retry-After by backing off the host throttle', async () => {
    const deps: FetchDeps = {
      fetchImpl: fetchMock(
        async () =>
          new Response('', {
            status: 429,
            headers: { 'retry-after': '0.05' },
          }),
      ),
      lookupImpl: publicLookup,
    };
    await fetchWebPage('https://public.example/limited', {}, deps);
    const started = Date.now();
    await runThrottledForHost('public.example', async () => undefined);
    expect(Date.now() - started).toBeGreaterThanOrEqual(35);
  });

  it('records an explicit host backoff', async () => {
    notifyHostBackoff('backoff.example', 50);
    const started = Date.now();
    await runThrottledForHost('backoff.example', async () => undefined);
    expect(Date.now() - started).toBeGreaterThanOrEqual(35);
  });

  it('keeps the host throttle map bounded', () => {
    for (let index = 0; index < 300; index++) {
      notifyHostBackoff(`host-${index}.example`, 1);
    }
    expect(getThrottleRegistryStats().hostCount).toBeLessThanOrEqual(256);
  });

  it('runs host throttling outside global throttling so a backed-off host cannot starve others', async () => {
    notifyHostBackoff('slow.example', 200);
    const slowTasks = Array.from({ length: 6 }, () =>
      runThrottledForHost('slow.example', async () => undefined),
    );
    const started = Date.now();
    const fastTask = runThrottledForHost('fast.example', async () => Date.now() - started);
    const outcome = await Promise.race([
      fastTask.then((elapsed) => ({ kind: 'fast' as const, elapsed })),
      new Promise<{ kind: 'timeout' }>((resolve) =>
        setTimeout(() => resolve({ kind: 'timeout' }), 50),
      ),
    ]);

    expect(outcome.kind).toBe('fast');
    if (outcome.kind === 'fast') expect(outcome.elapsed).toBeLessThan(50);
    await Promise.all(slowTasks);
  });

  it('caps active host throttles at MAX_TRACKED_HOSTS and routes overflow to a shared gate', async () => {
    const controller = new AbortController();
    const releases: Array<() => void> = [];
    const tasks = Array.from({ length: MAX_TRACKED_HOSTS + 44 }, (_, index) =>
      runThrottledForHost(
        `active-${index}.example`,
        () =>
          new Promise<void>((resolve) => {
            releases.push(resolve);
          }),
        { signal: controller.signal },
      ),
    );

    for (let attempt = 0; attempt < 20 && releases.length < 6; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(releases).toHaveLength(6);
    expect(getThrottleRegistryStats().hostCount).toBe(MAX_TRACKED_HOSTS);

    controller.abort();
    for (const release of releases) release();
    const results = await Promise.allSettled(tasks);
    expect(results.some((result) => result.status === 'fulfilled')).toBe(true);
    expect(getThrottleRegistryStats().hostCount).toBeLessThanOrEqual(MAX_TRACKED_HOSTS);
  });

  it('returns a structured browser fallback for a Cloudflare challenge response', async () => {
    const deps: FetchDeps = {
      fetchImpl: fetchMock(
        async () =>
          new Response('<title>Just a moment...</title><div id="challenge-error-text"></div>', {
            status: 403,
            headers: {
              'content-type': 'text/html',
              'cf-mitigated': 'challenge',
              server: 'cloudflare',
            },
          }),
      ),
      lookupImpl: publicLookup,
    };
    const result = await webfetchModule.runWebfetch(
      { url: 'https://public.example/protected' },
      new AbortController().signal,
      deps,
    );
    expect(result.ok).toBe(false);
    expect(result.chars).toBe(0);
    expect(result.escalation).toMatchObject({
      recommended: true,
      code: 'BROWSER_FALLBACK',
      vendor: 'Cloudflare',
    });
  });

  it('keeps metadata but never reports an empty client-rendered shell as a successful fetch', async () => {
    const html = [
      '<html><head><title>Client app</title></head><body>',
      '<div id="root"></div>',
      '<noscript>Enable JavaScript</noscript>',
      `<script>${'window.state = "loading";'.repeat(40)}</script>`,
      '</body></html>',
    ].join('');
    const deps: FetchDeps = {
      fetchImpl: fetchMock(
        async () =>
          new Response(html, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          }),
      ),
      lookupImpl: publicLookup,
    };
    const result = await webfetchModule.runWebfetch(
      { url: 'https://public.example/app' },
      new AbortController().signal,
      deps,
    );
    expect(result.ok).toBe(false);
    expect(result.title === 'Client app' || result.title === undefined).toBe(true);
    expect(result.escalation).toMatchObject({
      code: 'BROWSER_FALLBACK',
      recommended: true,
    });
  });
});

describe('Tier-3 anti-bot detection', () => {
  it('detects a dual-feature Cloudflare 403 challenge', () => {
    expect(
      detectAntiBotChallenge({
        status: 403,
        headers: { 'cf-mitigated': 'challenge', server: 'cloudflare' },
        html: '<html><title>Just a moment...</title><div id="challenge-error-text"></div></html>',
      }),
    ).toMatchObject({ blocked: true, vendor: 'Cloudflare', code: 'BROWSER_FALLBACK' });
  });

  it('does not flag a normal article that discusses Cloudflare', () => {
    expect(
      detectAntiBotChallenge({
        status: 200,
        headers: { server: 'cloudflare', 'cf-ray': 'abc123' },
        html: '<article><h1>Cloudflare outage analysis</h1><p>Just a moment... is a common challenge phrase.</p></article>',
      }).blocked,
    ).toBe(false);
  });

  it('classifies a plain 429 as rate limited', () => {
    expect(
      detectAntiBotChallenge({
        status: 429,
        headers: {},
        html: 'Too many requests',
      }),
    ).toMatchObject({ blocked: true, code: 'RATE_LIMITED' });
  });

  it('detects a thin SPA JavaScript shell', () => {
    const html = [
      '<html><head><title>App</title></head><body>',
      '<div id="root"></div>',
      '<noscript>Enable JavaScript to use this application</noscript>',
      `<script>${'window.__DATA__ = "loading";'.repeat(30)}</script>`,
      '</body></html>',
    ].join('');
    expect(
      detectJsShellEscalation({
        html,
        extractedTextLength: 0,
        contentType: 'text/html; charset=utf-8',
      }),
    ).toMatchObject({ isJsShell: true });
  });

  it('flags sparse hydrated output even when it exceeds the generic shell threshold', () => {
    const html = `<html><body><main>Overview</main><script>self.__next_f.push("${'x'.repeat(110000)}")</script></body></html>`;
    expect(
      detectJsShellEscalation({ html, extractedTextLength: 804, contentType: 'text/html' })
        .isJsShell,
    ).toBe(true);
    expect(
      detectJsShellEscalation({ html, extractedTextLength: 5400, contentType: 'text/html' })
        .isJsShell,
    ).toBe(false);
  });

  it('does not flag legitimate short static HTML', () => {
    expect(
      detectJsShellEscalation({
        html: '<html><body><h1>Hello</h1><p>Short note</p></body></html>',
        extractedTextLength: 15,
        contentType: 'text/html',
      }),
    ).toEqual({ isJsShell: false });
  });
});

describe('content extraction', () => {
  it('extracts realistic articles with Tier-1 Readability and Turndown', () => {
    const article = `
      <html>
        <head><title>Reliable HTTP extraction</title></head>
        <body>
          <nav>Advertisement navigation</nav>
          <article>
            <h1>Reliable HTTP extraction</h1>
            <p>This article explains how to fetch a page without a browser and preserve the useful
            main content while removing navigation, scripts, and visual noise from the response.</p>
            <h2>Security boundaries</h2>
            <p>Every redirect is checked independently so a public host cannot redirect into a
            private network address. The body is streamed and bounded before it reaches memory.</p>
            <p>Read the <a href="https://example.com/guide">implementation guide</a> for details.</p>
            <pre><code>const result = await fetchPage(url);</code></pre>
            <p>The final output is clean Markdown with headings, links, and fenced code blocks that
            remain easy to scan in a terminal or a structured JSON result.</p>
          </article>
          <script>window.ads = true;</script>
        </body>
      </html>`;
    const extracted = extractWebContent({
      html: article,
      url: 'https://example.com/article',
      contentType: 'text/html; charset=utf-8',
      format: 'markdown',
    });
    expect(extracted.tier).toBe('readability');
    const limited = extractWebContent({
      html: article,
      url: 'https://example.com/article',
      contentType: 'text/html; charset=utf-8',
      format: 'markdown',
      maxChars: 24,
    });
    expect(limited.truncated).toBe(true);
    expect(limited.extractedBytes).toBe(extracted.outputBytes);
    expect(limited.extractedBytes).toBeGreaterThan(limited.outputBytes);
    expect(extracted.content).toContain('## Security boundaries');
    expect(extracted.content).toContain('https://example.com/guide');
    expect(extracted.content).toContain('```');
    expect(extracted.content).not.toContain('Advertisement navigation');
    expect(extracted.content).not.toContain('window.ads');
  });

  it('preserves documentation tables, escaped pipes and highlighted pre blocks in Markdown', () => {
    const article =
      '<html><body><main><h1>文档</h1><p>' +
      '说明文字'.repeat(60) +
      '</p>' +
      '<table><caption>Options</caption><thead><tr><th>Name</th><th>Default</th></tr></thead>' +
      '<tbody><tr><td><a href="./flags">A|B</a></td><td><code>1</code></td></tr>' +
      '<tr><td>Optional</td><td></td></tr></tbody></table>' +
      '<pre><span>if valid:</span>\n    print(&quot;```&quot;)\n\n\n    return value</pre>' +
      '<p>After sample</p></main></body></html>';
    const extracted = extractWebContent({
      html: article,
      url: 'https://example.com/reference/article',
      contentType: 'text/html',
      format: 'markdown',
    });
    expect(extracted.content).toContain('Options');
    expect(extracted.content).toContain('| Name | Default |\n| --- | --- |');
    expect(extracted.content).toContain('| [A\\|B](https://example.com/reference/flags) | `1` |');
    expect(extracted.content).toContain('| Optional |  |');
    expect(extracted.content).toContain(
      '````\nif valid:\n    print("```")\n\n\n    return value\n````',
    );
    expect(extracted.content).toContain('After sample');
  });

  it('falls back to semantic extraction when Readability declines a non-article page', () => {
    const html = `
      <html><head><title>Status board</title></head><body>
        <nav>Global navigation</nav>
        <main>
          <section><h2>Service A</h2><p>Operational since the morning maintenance window.</p></section>
          <section><h2>Service B</h2><p>Degraded response times are under investigation.</p></section>
          <section><h2>Service C</h2><p>No incidents to report at this time.</p></section>
          <section><h2>Service D</h2><p>Metrics are within the expected operating range.</p></section>
        </main>
        <footer>Status page footer</footer>
      </body></html>`;
    const parse = jest.spyOn(Readability.prototype, 'parse').mockReturnValueOnce(null);
    try {
      const extracted = extractWebContent({
        html,
        url: 'https://status.example/',
        contentType: 'text/html',
        format: 'markdown',
      });
      expect(extracted.tier).toBe('semantic-fallback');
      expect(extracted.content).toContain('Service A');
      expect(extracted.content).not.toContain('Global navigation');
    } finally {
      parse.mockRestore();
    }
  });

  it.each([
    ['application/json', '{"name":"张三","count":2}', '张三'],
    ['text/plain', 'plain text body', 'plain text body'],
    ['text/markdown', '# Existing Markdown', '# Existing Markdown'],
  ])('passes through %s directly', (contentType, body, expected) => {
    const extracted = extractWebContent({
      html: body,
      url: 'https://example.com/data',
      contentType,
      format: 'markdown',
    });
    expect(extracted.tier).toBe('direct');
    expect(extracted.content).toContain(expected);
  });

  it('applies a UTF-8 byte cap to extracted output', () => {
    const extracted = extractWebContent({
      html: '{"text":"张三张三张三张三张三"}',
      url: 'https://example.com/data.json',
      contentType: 'application/json',
      format: 'markdown',
      maxBytes: 24,
    });
    expect(extracted.truncated).toBe(true);
    expect(extracted.outputBytes).toBeLessThanOrEqual(24);
  });

  it('applies maxChars as a Unicode character cap instead of a UTF-8 byte cap', () => {
    const source = '中文🚀'.repeat(40);
    const extracted = extractWebContent({
      html: source,
      url: 'https://example.com/unicode.txt',
      contentType: 'text/plain',
      format: 'text',
      maxChars: 20,
    });
    expect(extracted.truncated).toBe(true);
    expect(extracted.outputChars).toBeLessThanOrEqual(20);
    expect(extracted.outputBytes).toBeGreaterThan(20);
    expect(countUnicodeChars(extracted.content)).toBe(extracted.outputChars);
    expect(utf8ByteLength(extracted.content)).toBe(extracted.outputBytes);
    expect(!/[\uD800-\uDBFF]$/.test(extracted.content)).toBe(true);
  });

  it('keeps maxBytes as an additional hard cap when maxChars is also provided', () => {
    const extracted = extractWebContent({
      html: '中文🚀'.repeat(40),
      url: 'https://example.com/unicode.txt',
      contentType: 'text/plain',
      format: 'text',
      maxChars: 20,
      maxBytes: 10,
    });
    expect(extracted.truncated).toBe(true);
    expect(extracted.outputChars).toBeLessThanOrEqual(20);
    expect(extracted.outputBytes).toBeLessThanOrEqual(10);
  });

  it('returns structured browser fallback for binary content', () => {
    const extracted = extractWebContent({
      html: '%PDF-1.7',
      url: 'https://example.com/file.pdf',
      contentType: 'application/pdf',
      format: 'markdown',
    });
    expect(extracted.tier).toBe('unsupported');
    expect(extracted.unsupportedReason).toContain('application/pdf');
  });

  it('returns raw HTML when format is html without conversion', () => {
    const html = '<html><body><h1>Raw</h1><script>keepMe()</script></body></html>';
    const extracted = extractWebContent({
      html,
      url: 'https://example.com/raw',
      contentType: 'text/html',
      format: 'html',
    });
    expect(extracted.tier).toBe('raw');
    expect(extracted.content).toContain('keepMe()');
  });
});

describe('charset decoding', () => {
  const gbkChinese = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]);

  it('decodes a charset parameter from the Content-Type header', () => {
    const decoded = decodeResponseBody(gbkChinese, 'text/plain; charset="GBK"');
    expect(decoded).toEqual({ text: '中文', charset: 'gbk' });
    expect(detectCharset(gbkChinese, 'text/plain; charset="GBK"')).toBe('gbk');
  });

  it('sniffs HTML meta charset and http-equiv content declarations', () => {
    const direct = decodeResponseBody(
      Buffer.concat([Buffer.from('<meta charset="gb18030"><p>'), gbkChinese, Buffer.from('</p>')]),
      'text/html',
    );
    expect(direct.charset).toBe('gb18030');
    expect(direct.text).toContain('中文');

    const httpEquiv = decodeResponseBody(
      Buffer.concat([
        Buffer.from('<meta http-equiv="Content-Type" content="text/html; charset=gbk">'),
        gbkChinese,
      ]),
      'text/html',
    );
    expect(httpEquiv.charset).toBe('gbk');
    expect(httpEquiv.text).toContain('中文');
  });

  it('sniffs XML declarations and falls back to UTF-8 for invalid labels', () => {
    const xml = decodeResponseBody(
      Buffer.concat([
        Buffer.from('<?xml version="1.0" encoding="GBK"?><root>'),
        gbkChinese,
        Buffer.from('</root>'),
      ]),
      'application/xml',
    );
    expect(xml.charset).toBe('gbk');
    expect(xml.text).toContain('中文');

    const invalid = decodeResponseBody(
      Buffer.from('中文', 'utf8'),
      'text/html; charset=definitely-not-a-real-charset',
    );
    expect(invalid).toEqual({ text: '中文', charset: 'utf-8' });
  });

  it('lets a UTF-8 BOM override an incompatible header charset', () => {
    const body = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('中文', 'utf8')]);
    expect(detectCharset(body, 'text/plain; charset=gbk')).toBe('utf-8');
    expect(decodeResponseBody(body, 'text/plain; charset=gbk')).toEqual({
      text: '中文',
      charset: 'utf-8',
    });
  });
});

describe('webfetch dispatch integration', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('parses options and dispatches without creating page context', async () => {
    const result = {
      ok: true,
      url: 'https://example.test/article',
      finalUrl: 'https://example.test/article',
      status: 200,
      contentType: 'text/html',
      format: 'text' as const,
      tier: 'readability' as const,
      content: 'hello',
      bytes: 5,
      truncated: false,
      redirects: 0,
      durationMs: 1,
    };
    const run = jest.spyOn(webfetchModule, 'runWebfetch').mockResolvedValue(result);

    const response = await dispatchCommand(
      parseCommand([
        'webfetch',
        'https://example.test/article',
        '--format',
        'text',
        '--max-chars',
        '1200',
        '--timeout',
        '3000',
        '--header',
        'X-Test: a:b',
        '--no-throttle',
        '--no-memory',
      ]),
      new AbortController().signal,
    );

    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'https://example.test/article',
        format: 'text',
        maxChars: 1200,
        timeoutMs: 3000,
        headers: { 'X-Test': 'a:b' },
        noThrottle: true,
        noMemory: true,
      }),
      expect.any(AbortSignal),
    );
    expect(response.structuredContent).toMatchObject(result);
    expect(response.structuredContent).toMatchObject({
      selectedPath: 'native_http',
      intent: 'url',
      coverage: 'public_http',
    });
    expect(Array.isArray((response.structuredContent as { citations?: unknown }).citations)).toBe(
      true,
    );
    expect(response.isError).toBe(false);
  });

  it('rejects invalid option values before network access', async () => {
    await expect(
      dispatchCommand(
        parseCommand(['webfetch', 'https://example.test/', '--format', 'pdf']),
        new AbortController().signal,
      ),
    ).rejects.toThrow('--format must be one of markdown, text, or html.');
    await expect(
      dispatchCommand(
        parseCommand(['webfetch', 'https://example.test/', '--timeout', '0']),
        new AbortController().signal,
      ),
    ).rejects.toThrow('Timeout must be an integer from 1 to 60000.');
  });

  it('recovers an interrupted public read once but never replays custom headers', async () => {
    const reset = Object.assign(new Error('reset before response'), { code: 'ECONNRESET' });
    const fetchImpl = jest
      .fn<typeof fetch>()
      .mockRejectedValueOnce(reset)
      .mockResolvedValueOnce(new Response('recovered'))
      .mockRejectedValueOnce(reset);
    const url = 'https://public.example/read';
    const deps = { fetchImpl, lookupImpl: publicLookup };
    const signal = new AbortController().signal;
    expect(await webfetchModule.runWebfetch({ url }, signal, deps)).toMatchObject({
      ok: true,
      retries: 1,
      content: 'recovered',
    });
    await expect(
      webfetchModule.runWebfetch({ url, headers: { 'X-Test': 'yes' } }, signal, deps),
    ).rejects.toMatchObject({ code: 'FETCH_FAILED' });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('bounds DNS resolution by the same deadline as the transport', async () => {
    const fetchImpl = jest.fn<typeof fetch>();
    await expect(
      fetchWebPage(
        'https://public.example/page',
        { timeoutMs: 40 },
        {
          fetchImpl,
          lookupImpl: () => new Promise(() => undefined),
        },
      ),
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('reports TIMEOUT when a streaming body hangs past timeoutMs', async () => {
    const fetchImpl: typeof fetch = async (_url, init) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('<html><body>partial'));
          init?.signal?.addEventListener('abort', () => {
            controller.error(new DOMException('Aborted', 'AbortError'));
          });
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    };
    await expect(
      fetchWebPage(
        'https://example.test/slow-body',
        { timeoutMs: 40 },
        { fetchImpl, lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }] },
      ),
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
  });

  it('runWebfetch honors maxChars in Unicode code points and reports chars plus bytes', async () => {
    const source = '中文🚀'.repeat(40);
    const deps: FetchDeps = {
      fetchImpl: fetchMock(
        async () =>
          new Response(source, {
            status: 200,
            headers: { 'content-type': 'text/plain; charset=utf-8' },
          }),
      ),
      lookupImpl: publicLookup,
    };
    const result = await webfetchModule.runWebfetch(
      { url: 'https://public.example/unicode.txt', format: 'text', maxChars: 20 },
      new AbortController().signal,
      deps,
    );
    expect(result.ok).toBe(true);
    expect(result.chars).toBeLessThanOrEqual(20);
    expect(result.chars).toBe(countUnicodeChars(result.content));
    expect(result.bytes).toBe(utf8ByteLength(result.content));
    expect(result.bytes).toBeGreaterThan(20);
    expect(!/[\uD800-\uDBFF]$/.test(result.content)).toBe(true);
  });

  it('runWebfetch decodes non-UTF-8 bodies using the response charset', async () => {
    const deps: FetchDeps = {
      fetchImpl: fetchMock(
        async () =>
          new Response(Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), {
            status: 200,
            headers: { 'content-type': 'text/plain; charset=gbk' },
          }),
      ),
      lookupImpl: publicLookup,
    };
    const result = await webfetchModule.runWebfetch(
      { url: 'https://public.example/gbk.txt', format: 'text' },
      new AbortController().signal,
      deps,
    );
    expect(result.ok).toBe(true);
    expect(result.content).toBe('中文');
    expect(result.chars).toBe(2);
    expect(result.bytes).toBe(6);
  });

  it('does not leak stripped nav/footer markup when semantic cleanup leaves empty content', () => {
    const html =
      '<html><head><title>Empty</title></head><body><nav>Top Menu</nav><footer>Secret Footer</footer><script>console.log(1)</script></body></html>';
    const extracted = extractWebContent({
      html,
      url: 'https://example.test/empty',
      contentType: 'text/html',
      format: 'markdown',
    });
    expect(extracted.tier).toBe('semantic-fallback');
    expect(extracted.content).toBe('');
  });

  it('throws WebfetchError(INVALID_URL) on malformed URLs in runWebfetch', async () => {
    await expect(
      webfetchModule.runWebfetch({ url: 'not-a-valid-url' }, new AbortController().signal),
    ).rejects.toMatchObject({ code: 'INVALID_URL' });
  });

  it('maps WebfetchError to CommandError for invalid input and structured CallToolResult for runtime blocks', async () => {
    await expect(
      dispatchCommand(
        parseCommand(['webfetch', 'file:///etc/passwd']),
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      name: 'Error',
      code: 'unsupported_scheme',
    });

    const blocked = await dispatchCommand(
      parseCommand(['webfetch', 'http://127.0.0.1/']),
      new AbortController().signal,
    );
    expect(blocked.isError).toBe(true);
    expect(blocked.structuredContent).toMatchObject({
      ok: false,
      status: 'blocked',
      code: 'private_network',
      url: 'http://127.0.0.1/',
    });
  });
});

describe('webfetch local site memory integration', () => {
  let homeDir: string;

  beforeEach(() => {
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-webfetch-memory-'));
    resetThrottleRegistry();
  });

  afterEach(() => {
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  it('learns anti-bot blocks, short-circuits subsequent fetches in 0ms, and self-corrects via --no-memory', async () => {
    const fetchImpl = jest
      .fn<(url: string, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(
        new Response(
          '<html><head><title>Just a moment...</title></head><body><div id="challenge-error-text"></div></body></html>',
          {
            status: 403,
            headers: {
              'content-type': 'text/html',
              server: 'cloudflare',
              'cf-mitigated': 'challenge',
            },
          },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          `<html><head><title>Recovered Article</title></head><body><article><h1>Recovered</h1><p>${'Readable content paragraph. '.repeat(20)}</p></article></body></html>`,
          {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          `<html><head><title>Recovered Again</title></head><body><article><h1>Still OK</h1><p>${'More clean content. '.repeat(20)}</p></article></body></html>`,
          {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          },
        ),
      );

    const deps: webfetchModule.WebfetchDeps = {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      lookupImpl: publicLookup,
      homeDir,
    };

    const first = await webfetchModule.runWebfetch(
      { url: 'https://cf-mem.example.test/page-1' },
      new AbortController().signal,
      deps,
    );
    expect(first.ok).toBe(false);
    expect(first.escalation).toMatchObject({
      recommended: true,
      code: 'BROWSER_FALLBACK',
      vendor: 'Cloudflare',
    });
    expect(lookupSiteMemory('cf-mem.example.test', { homeDir })?.verdict).toBe('browser_required');
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const second = await webfetchModule.runWebfetch(
      { url: 'https://cf-mem.example.test/page-2' },
      new AbortController().signal,
      deps,
    );
    expect(second.ok).toBe(false);
    expect(second.durationMs).toBe(0);
    expect(second.escalation).toMatchObject({
      recommended: true,
      code: 'BROWSER_FALLBACK',
      vendor: 'Cloudflare',
      fromMemory: true,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const bypassed = await webfetchModule.runWebfetch(
      { url: 'https://cf-mem.example.test/page-3', noMemory: true },
      new AbortController().signal,
      deps,
    );
    expect(bypassed.ok).toBe(true);
    expect(bypassed.escalation).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(lookupSiteMemory('cf-mem.example.test', { homeDir })?.verdict).toBe('http_ok');

    const third = await webfetchModule.runWebfetch(
      { url: 'https://cf-mem.example.test/page-4' },
      new AbortController().signal,
      deps,
    );
    expect(third.ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('records JS-shell on finalUrl host without poisoning redirector and allows --raw bypass', async () => {
    const shellHtml = [
      '<html><head><title>SPA</title></head><body>',
      '<div id="root"></div><noscript>Enable JavaScript</noscript>',
      `<script>${'window.__x=1;'.repeat(50)}</script></body></html>`,
    ].join('');
    const fetchImpl = jest
      .fn<(url: string, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: 'https://spa-target.example.test/app' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(shellHtml, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(shellHtml, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
      );

    const deps: webfetchModule.WebfetchDeps = {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      lookupImpl: publicLookup,
      homeDir,
    };

    const first = await webfetchModule.runWebfetch(
      { url: 'https://short.example.test/go' },
      new AbortController().signal,
      deps,
    );
    expect(first.escalation?.code).toBe('BROWSER_FALLBACK');
    expect(lookupSiteMemory('short.example.test', { homeDir })).toBeUndefined();
    expect(lookupSiteMemory('spa-target.example.test', { homeDir })).toMatchObject({
      verdict: 'browser_required',
      code: 'JS_SHELL',
    });

    const rawResult = await webfetchModule.runWebfetch(
      { url: 'https://spa-target.example.test/app', raw: true, format: 'html' },
      new AbortController().signal,
      deps,
    );
    expect(rawResult.ok).toBe(true);
    expect(rawResult.content).toContain('<div id="root"></div>');
    expect(lookupSiteMemory('spa-target.example.test', { homeDir })?.verdict).toBe(
      'browser_required',
    );
  });

  it('does not poison site memory on transient HTTP 429 or binary MIME responses', async () => {
    const fetchImpl = jest
      .fn<(url: string, init?: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(
        new Response('slow down', {
          status: 429,
          headers: { 'content-type': 'text/plain', 'retry-after': '1' },
        }),
      )
      .mockResolvedValueOnce(
        new Response('%PDF-1.7', {
          status: 200,
          headers: { 'content-type': 'application/pdf' },
        }),
      );
    const deps: webfetchModule.WebfetchDeps = {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      lookupImpl: publicLookup,
      homeDir,
    };

    const rateLimited = await webfetchModule.runWebfetch(
      { url: 'https://rate.example.test/a', noThrottle: true },
      new AbortController().signal,
      deps,
    );
    expect(rateLimited.escalation?.code).toBe('RATE_LIMITED');
    expect(lookupSiteMemory('rate.example.test', { homeDir })).toBeUndefined();

    const binary = await webfetchModule.runWebfetch(
      { url: 'https://files.example.test/doc.pdf', noThrottle: true },
      new AbortController().signal,
      deps,
    );
    expect(binary.tier).toBe('unsupported');
    expect(binary.chars).toBe(0);
    expect(lookupSiteMemory('files.example.test', { homeDir })).toBeUndefined();
  });
});
