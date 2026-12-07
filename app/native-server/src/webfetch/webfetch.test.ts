import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Readability } from '@mozilla/readability';
import { parseCommand } from 'chrome-mcp-shared';
import { dispatchCommand } from '../command-dispatch';
import { lookupSiteMemory } from '../site-memory';
import { detectAntiBotChallenge, detectJsShellEscalation } from './anti-bot';
import { extractWebContent } from './extract';
import { WEBFETCH_MAX_BYTES, WEBFETCH_MAX_REDIRECTS, fetchWebPage, type FetchDeps } from './fetch';
import * as webfetchModule from './index';
import {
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

  it('strips cookies and authorization on cross-origin redirects', async () => {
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
      return textResponse('ok');
    });
    await fetchWebPage(
      'https://public.example/start',
      {
        headers: {
          Cookie: 'session=secret',
          Authorization: 'Bearer token',
          'Proxy-Authorization': 'Basic proxy',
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
      return textResponse('ok');
    });
    await fetchWebPage(
      'https://public.example/start',
      { headers: { Cookie: 'session=secret', Authorization: 'Bearer token' } },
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
    expect(result.escalation).toMatchObject({
      recommended: true,
      code: 'BROWSER_FALLBACK',
      vendor: 'Cloudflare',
    });
  });

  it('adds browser escalation for a client-rendered shell but keeps partial result data', async () => {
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
    expect(result.ok).toBe(true);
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
    expect(extracted.content).toContain('## Security boundaries');
    expect(extracted.content).toContain('https://example.com/guide');
    expect(extracted.content).toContain('```');
    expect(extracted.content).not.toContain('Advertisement navigation');
    expect(extracted.content).not.toContain('window.ads');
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
    expect(lookupSiteMemory('files.example.test', { homeDir })).toBeUndefined();
  });
});
