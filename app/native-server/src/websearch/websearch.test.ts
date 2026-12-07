import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { parseCommand } from 'chrome-mcp-shared';
import { dispatchCommand } from '../command-dispatch';
import { recordSiteOutcome } from '../site-memory';
import { WebfetchError } from '../webfetch/fetch';
import type { WebfetchResult } from '../webfetch';
import { resetThrottleRegistry } from '../webfetch/throttle-registry';
import * as websearchModule from './index';
import {
  decodeHtmlEntities,
  parseBingRssXml,
  parseDuckDuckGoHtml,
  resolveProviderOrder,
  sanitizeSecretMessage,
  unwrapDuckDuckGoUrl,
} from './providers';
import { canonicalizeSearchUrl, normalizeAndDedupeHits, selectItemsForFetch } from './rank';
import type { RawSearchHit, WebsearchResult, WebsearchResultItem } from './types';

const PUBLIC_IP = { address: '93.184.216.34', family: 4 };
const publicLookup = async () => [PUBLIC_IP];

function fetchMock(handler: (url: string, init?: RequestInit) => Promise<Response>): typeof fetch {
  return jest.fn(handler) as unknown as typeof fetch;
}

function makeResponse(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      ...headers,
    },
  });
}

function bingRssSample(): string {
  return `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0">
  <channel>
    <title>Bing Search</title>
    <item>
      <title><![CDATA[TypeScript Handbook &amp; Guide]]></title>
      <link>https://www.typescriptlang.org/docs/handbook/intro.html?utm_source=bing&amp;ref=1#top</link>
      <description>&lt;b&gt;Official&lt;/b&gt; TypeScript docs &#8212; learn types &amp;amp; tooling.</description>
      <pubDate>Mon, 01 Dec 2026 00:00:00 GMT</pubDate>
    </item>
    <item>
      <title>中文 TypeScript 教程</title>
      <link>https://ts.example.org/zh/guide?fbclid=abc123</link>
      <description>面向工程实践的 TypeScript 中文参考手册。</description>
    </item>
    <item>
      <title>Duplicate Handbook</title>
      <link>https://typescriptlang.org/docs/handbook/intro.html?ref=1&amp;gclid=xyz</link>
      <description>Duplicate entry should be merged.</description>
    </item>
    <item>
      <title>Internal Secret</title>
      <link>http://127.0.0.1:8080/admin</link>
      <description>Must be filtered out.</description>
    </item>
  </channel>
</rss>`;
}

function ddgHtmlSample(): string {
  return `<!doctype html>
<html>
<body>
  <div class="result">
    <a class="result__a" rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.python.org%2F3%2Flibrary%2Fasyncio.html%3Futm_medium%3Dddg&amp;rut=123">Python Asyncio &amp; Tasks</a>
    <a class="result__snippet">Asynchronous I/O event loop reference for Python 3.</a>
  </div>
  <div class="result">
    <a href='https://realpython.com/async-io-python/?spm=track' class='result__a'>Async IO in Python</a>
    <div class='result__snippet'>A complete walkthrough with <b>practical</b> examples.</div>
  </div>
</body>
</html>`;
}

describe('websearch URL ranking, canonicalization, and diversity', () => {
  it('strips tracking parameters and hashes while blocking private and restricted URLs', () => {
    expect(
      canonicalizeSearchUrl('https://www.Example.COM/docs/page?utm_source=x&id=42&fbclid=1#sec'),
    ).toEqual({
      url: 'https://www.example.com/docs/page?id=42',
      domain: 'example.com',
    });
    expect(canonicalizeSearchUrl('https://example.com/')).toEqual({
      url: 'https://example.com',
      domain: 'example.com',
    });

    for (const blocked of [
      '',
      'not-a-url',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'chrome://settings',
      'http://169.254.169.254/latest/meta-data/',
      'http://localhost:3000/app',
      'http://service.internal/health',
      'http://127.0.0.1/secret',
      'http://10.0.0.5/private',
      'http://192.168.1.10/router',
      'http://[::1]/loopback',
    ]) {
      expect(canonicalizeSearchUrl(blocked)).toBeNull();
    }
  });

  it('deduplicates canonical hits, preserves richer metadata, and enforces limit', () => {
    const hits: RawSearchHit[] = [
      {
        title: 'First Title',
        url: 'https://www.docs.example/guide/?utm_campaign=a',
        snippet: '',
        provider: 'bing',
      },
      {
        title: 'Duplicate Title',
        url: 'https://docs.example/guide#section',
        snippet: 'Enriched snippet',
        publishedAt: '2026-12-01',
        provider: 'bing',
      },
      {
        title: 'Second Result',
        url: 'https://another.example/post',
        snippet: 'Second snippet',
        provider: 'bing',
      },
      {
        title: 'Third Result',
        url: 'https://third.example/post',
        snippet: 'Third snippet',
        provider: 'bing',
      },
    ];

    const normalized = normalizeAndDedupeHits(hits, 2);
    expect(normalized).toHaveLength(2);
    expect(normalized[0]).toMatchObject({
      rank: 1,
      title: 'First Title',
      domain: 'docs.example',
      snippet: 'Enriched snippet',
      publishedAt: '2026-12-01',
    });
    expect(normalized[1]).toMatchObject({
      rank: 2,
      title: 'Second Result',
      domain: 'another.example',
    });
  });

  it('selects diverse domains round-robin first and backfills remaining slots', () => {
    const items: WebsearchResultItem[] = [
      {
        rank: 1,
        title: 'A1',
        url: 'https://a.example/1',
        domain: 'a.example',
        snippet: '',
        provider: 'bing',
      },
      {
        rank: 2,
        title: 'A2',
        url: 'https://a.example/2',
        domain: 'a.example',
        snippet: '',
        provider: 'bing',
      },
      {
        rank: 3,
        title: 'A3',
        url: 'https://a.example/3',
        domain: 'a.example',
        snippet: '',
        provider: 'bing',
      },
      {
        rank: 4,
        title: 'B1',
        url: 'https://b.example/1',
        domain: 'b.example',
        snippet: '',
        provider: 'bing',
      },
      {
        rank: 5,
        title: 'C1',
        url: 'https://c.example/1',
        domain: 'c.example',
        snippet: '',
        provider: 'bing',
      },
    ];

    expect(selectItemsForFetch(items, 3).map((item) => item.title)).toEqual(['A1', 'B1', 'C1']);
    expect(selectItemsForFetch(items, 5).map((item) => item.title)).toEqual([
      'A1',
      'B1',
      'C1',
      'A2',
      'A3',
    ]);
  });
});

describe('websearch parsers and provider orchestration', () => {
  beforeEach(() => {
    resetThrottleRegistry();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('parses Bing RSS with EN/ZH content, CDATA, and HTML entities', () => {
    expect(decodeHtmlEntities('<![CDATA[A &amp; B &#x27;C&#39;]]>')).toBe("A & B 'C'");
    const hits = parseBingRssXml(bingRssSample());
    expect(hits).toHaveLength(4);
    expect(hits[0]).toMatchObject({
      title: 'TypeScript Handbook & Guide',
      snippet: 'Official TypeScript docs — learn types & tooling.',
      publishedAt: 'Mon, 01 Dec 2026 00:00:00 GMT',
      provider: 'bing',
    });
    expect(hits[1]).toMatchObject({
      title: '中文 TypeScript 教程',
      snippet: '面向工程实践的 TypeScript 中文参考手册。',
    });
  });

  it('unwraps DuckDuckGo redirect links and parses attribute-order variants', () => {
    expect(
      unwrapDuckDuckGoUrl(
        '//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fa%3Fb%3D1&amp;rut=9',
      ),
    ).toBe('https://example.org/a?b=1');

    const hits = parseDuckDuckGoHtml(ddgHtmlSample());
    expect(hits).toHaveLength(2);
    expect(hits[0]).toMatchObject({
      title: 'Python Asyncio & Tasks',
      url: 'https://docs.python.org/3/library/asyncio.html?utm_medium=ddg',
      snippet: 'Asynchronous I/O event loop reference for Python 3.',
    });
    expect(hits[1]).toMatchObject({
      title: 'Async IO in Python',
      url: 'https://realpython.com/async-io-python/?spm=track',
      snippet: 'A complete walkthrough with practical examples.',
    });
  });

  it('orders configured API providers before keyless fallbacks in auto mode', () => {
    expect(resolveProviderOrder('auto', {})).toEqual(['bing', 'duckduckgo']);
    expect(
      resolveProviderOrder('auto', {
        EXA_API_KEY: 'exa-key',
        BROWSERPAW_SEARXNG_URL: 'http://127.0.0.1:8080',
        BRAVE_SEARCH_API_KEY: 'brave-key',
      }),
    ).toEqual(['searxng', 'brave', 'exa', 'bing', 'duckduckgo']);
    expect(resolveProviderOrder('duckduckgo', { BRAVE_SEARCH_API_KEY: 'brave-key' })).toEqual([
      'duckduckgo',
    ]);
  });

  it('applies site, time, and lang filters to Bing RSS and deduplicates results', async () => {
    let requestedUrl = '';
    const fetchImpl = fetchMock(async (url) => {
      requestedUrl = url;
      return makeResponse(bingRssSample(), 200, { 'content-type': 'application/rss+xml' });
    });

    const result = await websearchModule.runWebsearch(
      {
        query: 'typescript handbook',
        site: 'typescriptlang.org',
        time: 'week',
        lang: 'zh-CN',
        provider: 'bing',
        noThrottle: true,
      },
      new AbortController().signal,
      { fetchImpl, lookupImpl: publicLookup, env: {} },
    );

    expect(result.ok).toBe(true);
    expect(result.provider).toBe('bing');
    expect(result.effectiveQuery).toBe('typescript handbook site:typescriptlang.org');
    expect(requestedUrl).toContain('format=rss');
    expect(requestedUrl).toContain('setlang=zh-CN');
    expect(requestedUrl).toContain('ex1%3A%22ez2%22');
    expect(result.results).toHaveLength(2);
    expect(result.results[0].url).toBe(
      'https://www.typescriptlang.org/docs/handbook/intro.html?ref=1',
    );
    expect(result.results[1].url).toBe('https://ts.example.org/zh/guide');
    expect(result.citations).toHaveLength(2);
  });

  it('fails over from Bing anti-bot challenge to DuckDuckGo automatically', async () => {
    const fetchImpl = fetchMock(async (url) => {
      if (url.includes('bing.com')) {
        return makeResponse(
          '<html><title>Just a moment...</title><body>cf-browser-verification</body></html>',
          403,
          { 'content-type': 'text/html', server: 'cloudflare', 'cf-mitigated': 'challenge' },
        );
      }
      return makeResponse(ddgHtmlSample(), 200, { 'content-type': 'text/html' });
    });

    const result = await websearchModule.runWebsearch(
      { query: 'python asyncio', noThrottle: true },
      new AbortController().signal,
      { fetchImpl, lookupImpl: publicLookup, env: {} },
    );

    expect(result.ok).toBe(true);
    expect(result.provider).toBe('duckduckgo');
    expect(result.attemptedProviders).toHaveLength(2);
    expect(result.attemptedProviders[0]).toMatchObject({
      provider: 'bing',
      ok: false,
      code: 'HTTP_ERROR',
    });
    expect(result.attemptedProviders[1]).toMatchObject({
      provider: 'duckduckgo',
      ok: true,
      resultCount: 2,
    });
    expect(result.results[0].url).toBe('https://docs.python.org/3/library/asyncio.html');
  });

  it('returns BROWSER_FALLBACK escalation when all providers fail including DDG 202 anti-bot', async () => {
    const fetchImpl = fetchMock(async (url) => {
      if (url.includes('bing.com')) {
        return makeResponse('<html><body>Please complete the challenge</body></html>', 200, {
          'content-type': 'text/html',
        });
      }
      return makeResponse('<html><body>anomaly-modal bots use duckduckgo</body></html>', 202, {
        'content-type': 'text/html',
      });
    });

    const result = await websearchModule.runWebsearch(
      { query: 'blocked query', noThrottle: true },
      new AbortController().signal,
      { fetchImpl, lookupImpl: publicLookup, env: {} },
    );

    expect(result.ok).toBe(false);
    expect(result.code).toBe('ALL_PROVIDERS_FAILED');
    expect(result.attemptedProviders.map((entry) => entry.code)).toEqual([
      'PARSE_ERROR',
      'ANTI_BOT',
    ]);
    expect(result.escalation).toMatchObject({
      recommended: true,
      code: 'BROWSER_FALLBACK',
    });
    expect(result.escalation?.suggestedCommand).toContain(
      'browserpaw open "https://www.bing.com/search?q=blocked%20query"',
    );
  });

  it('supports searxng subpath URLs and validates non-http protocols', async () => {
    let seenUrl = '';
    const fetchImpl = fetchMock(async (url) => {
      seenUrl = url;
      return makeResponse(
        JSON.stringify({
          results: [
            {
              title: 'SearXNG Hit',
              url: 'https://docs.example.org/searx',
              content: 'Self-hosted hit',
              publishedDate: '2026-12-02',
            },
          ],
        }),
        200,
        { 'content-type': 'application/json' },
      );
    });

    const ok = await websearchModule.runWebsearch(
      { query: 'self hosted', provider: 'searxng', time: 'month', lang: 'en', noThrottle: true },
      new AbortController().signal,
      {
        fetchImpl,
        lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }],
        env: { BROWSERPAW_SEARXNG_URL: 'http://127.0.0.1:8888/searxng' },
      },
    );
    expect(ok.ok).toBe(true);
    expect(seenUrl).toContain('http://127.0.0.1:8888/searxng/search?');
    expect(seenUrl).toContain('format=json');
    expect(ok.results[0]).toMatchObject({
      title: 'SearXNG Hit',
      publishedAt: '2026-12-02',
      provider: 'searxng',
    });

    const invalid = await websearchModule.runWebsearch(
      { query: 'bad url', provider: 'searxng', noThrottle: true },
      new AbortController().signal,
      {
        fetchImpl,
        lookupImpl: publicLookup,
        env: { BROWSERPAW_SEARXNG_URL: 'file:///etc/passwd' },
      },
    );
    expect(invalid.ok).toBe(false);
    expect(invalid.code).toBe('INVALID_QUERY');
  });

  it.each([
    [
      'brave' as const,
      { BRAVE_SEARCH_API_KEY: 'brave-secret-1234' },
      JSON.stringify({
        web: {
          results: [
            {
              title: 'Brave Hit',
              url: 'https://brave.example/doc',
              description: 'Brave snippet',
              age: '2 days ago',
            },
          ],
        },
      }),
      'Brave Hit',
    ],
    [
      'tavily' as const,
      { TAVILY_API_KEY: 'tavily-secret-1234' },
      JSON.stringify({
        results: [
          {
            title: 'Tavily Hit',
            url: 'https://tavily.example/doc',
            content: 'Tavily snippet',
            published_date: '2026-12-03',
          },
        ],
      }),
      'Tavily Hit',
    ],
    [
      'exa' as const,
      { EXA_API_KEY: 'exa-secret-1234' },
      JSON.stringify({
        results: [
          {
            title: 'Exa Hit',
            url: 'https://exa.example/doc',
            text: 'Exa snippet',
            publishedDate: '2026-12-04',
          },
        ],
      }),
      'Exa Hit',
    ],
    [
      'serper' as const,
      { SERPER_API_KEY: 'serper-secret-1234' },
      JSON.stringify({
        organic: [
          {
            title: 'Serper Hit',
            link: 'https://serper.example/doc',
            snippet: 'Serper snippet',
            date: '3 hours ago',
          },
        ],
      }),
      'Serper Hit',
    ],
  ])(
    'executes API provider %s and parses structured results',
    async (provider, env, body, title) => {
      const fetchImpl = fetchMock(async () =>
        makeResponse(body, 200, { 'content-type': 'application/json' }),
      );
      const result = await websearchModule.runWebsearch(
        { query: 'api search', provider, time: 'day', lang: 'en-US', noThrottle: true },
        new AbortController().signal,
        { fetchImpl, lookupImpl: publicLookup, env },
      );

      expect(result.ok).toBe(true);
      expect(result.provider).toBe(provider);
      expect(result.results[0]).toMatchObject({ title, provider });
    },
  );

  it('reports MISSING_API_KEY without escalation and redacts leaked API keys in errors', async () => {
    const missing = await websearchModule.runWebsearch(
      { query: 'test', provider: 'brave', noThrottle: true },
      new AbortController().signal,
      { fetchImpl: fetchMock(async () => makeResponse('')), lookupImpl: publicLookup, env: {} },
    );
    expect(missing.ok).toBe(false);
    expect(missing.code).toBe('MISSING_API_KEY');
    expect(missing.escalation).toBeUndefined();

    const secret = 'tvly-super-secret-token-9999';
    expect(sanitizeSecretMessage(`Auth failed for ${secret}`, [secret])).toBe(
      'Auth failed for <redacted>',
    );

    const leakedFetch = fetchMock(async () =>
      makeResponse(`Invalid key ${secret} rejected`, 401, { 'content-type': 'text/plain' }),
    );
    const failed = await websearchModule.runWebsearch(
      { query: 'test', provider: 'tavily', noThrottle: true },
      new AbortController().signal,
      { fetchImpl: leakedFetch, lookupImpl: publicLookup, env: { TAVILY_API_KEY: secret } },
    );
    expect(failed.ok).toBe(false);
    expect(failed.error).not.toContain(secret);
    expect(failed.error).toContain('<redacted>');
    expect(JSON.stringify(failed.attemptedProviders)).not.toContain(secret);
  });

  it('handles HTTP 429 rate-limit response cleanly', async () => {
    const fetchImpl = fetchMock(async () =>
      makeResponse('Too Many Requests', 429, { 'retry-after': '2' }),
    );
    const result = await websearchModule.runWebsearch(
      { query: 'rate limited', provider: 'exa', noThrottle: true },
      new AbortController().signal,
      { fetchImpl, lookupImpl: publicLookup, env: { EXA_API_KEY: 'exa-key-1234' } },
    );
    expect(result.ok).toBe(false);
    expect(result.code).toBe('RATE_LIMITED');
  });
});

describe('websearch parallel --fetch integration', () => {
  beforeEach(() => {
    resetThrottleRegistry();
  });

  it('fetches diverse top pages in parallel and categorizes ok, escalated, blocked, and error', async () => {
    const rss = `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0"><channel>
  <item><title>Ok Page</title><link>https://ok.example/article</link><description>Good page</description></item>
  <item><title>Escalated Page</title><link>https://cf.example/protected</link><description>CF page</description></item>
  <item><title>Blocked Page</title><link>https://rebind.example/private</link><description>DNS private</description></item>
  <item><title>Error Page</title><link>https://broken.example/timeout</link><description>Broken page</description></item>
</channel></rss>`;

    const fetchImpl = fetchMock(async () =>
      makeResponse(rss, 200, { 'content-type': 'application/rss+xml' }),
    );

    let inFlight = 0;
    let maxInFlight = 0;
    const mockWebfetch = jest.fn(async (opts: { url: string }): Promise<WebfetchResult> => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 15));
      inFlight--;

      if (opts.url.includes('ok.example')) {
        return {
          ok: true,
          url: opts.url,
          finalUrl: opts.url,
          status: 200,
          contentType: 'text/html',
          title: 'Extracted Title',
          format: 'markdown',
          tier: 'readability',
          content: '# Extracted Article',
          bytes: 2048,
          truncated: false,
          redirects: 0,
          durationMs: 25,
        };
      }
      if (opts.url.includes('cf.example')) {
        return {
          ok: false,
          url: opts.url,
          finalUrl: opts.url,
          status: 403,
          contentType: 'text/html',
          format: 'markdown',
          tier: 'raw',
          content: '',
          bytes: 512,
          truncated: false,
          redirects: 0,
          durationMs: 18,
          escalation: {
            recommended: true,
            code: 'BROWSER_FALLBACK',
            vendor: 'cloudflare',
            reason: 'cloudflare bot challenge detected',
            suggestedCommand: `browserpaw open ${JSON.stringify(opts.url)} --foreground`,
          },
        };
      }
      if (opts.url.includes('rebind.example')) {
        throw new WebfetchError('Blocked private IP', 'PRIVATE_NETWORK');
      }
      throw new Error('socket hang up');
    });

    const result = await websearchModule.runWebsearch(
      {
        query: 'parallel fetch test',
        provider: 'bing',
        fetchCount: 4,
        fetchChars: 2000,
        format: 'markdown',
        noThrottle: true,
      },
      new AbortController().signal,
      { fetchImpl, lookupImpl: publicLookup, runWebfetch: mockWebfetch, env: {} },
    );

    expect(result.ok).toBe(true);
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(result.fetchedCount).toBe(1);
    expect(result.results[0].fetched).toMatchObject({
      status: 'ok',
      tier: 'readability',
      content: '# Extracted Article',
    });
    expect(result.results[1].fetched).toMatchObject({
      status: 'escalated',
      httpStatus: 403,
    });
    expect(result.results[2].fetched).toMatchObject({
      status: 'blocked',
      code: 'private_network',
    });
    expect(result.results[3].fetched).toMatchObject({
      status: 'error',
      code: 'fetch_failed',
      error: 'socket hang up',
    });
    expect(result.fallbackUrls).toEqual([
      {
        url: 'https://cf.example/protected',
        code: 'BROWSER_FALLBACK',
        reason: 'cloudflare bot challenge detected',
        suggestedCommand: 'browserpaw open "https://cf.example/protected" --foreground',
      },
    ]);
    expect(result.citations.map((entry) => entry.fetched)).toEqual([true, false, false, false]);
  });
});

describe('websearch dispatch integration and option validation', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('dispatches websearch through command-dispatch with all options', async () => {
    const stubResult: WebsearchResult = {
      ok: true,
      query: 'typescript handbook',
      effectiveQuery: 'typescript handbook site:typescriptlang.org',
      provider: 'bing',
      attemptedProviders: [{ provider: 'bing', ok: true, resultCount: 1, durationMs: 10 }],
      results: [
        {
          rank: 1,
          title: 'TypeScript',
          url: 'https://www.typescriptlang.org/docs',
          domain: 'typescriptlang.org',
          snippet: 'Docs',
          provider: 'bing',
        },
      ],
      citations: [
        {
          index: 1,
          title: 'TypeScript',
          url: 'https://www.typescriptlang.org/docs',
          domain: 'typescriptlang.org',
          fetched: false,
        },
      ],
      fetchedCount: 0,
      fallbackUrls: [],
      durationMs: 12,
    };
    const spy = jest.spyOn(websearchModule, 'runWebsearch').mockResolvedValue(stubResult);

    const response = await dispatchCommand(
      parseCommand([
        'websearch',
        'typescript',
        'handbook',
        '--limit',
        '5',
        '--provider',
        'bing',
        '--site',
        'typescriptlang.org',
        '--time',
        'month',
        '--lang',
        'en-US',
        '--fetch',
        '2',
        '--fetch-chars',
        '1500',
        '--format',
        'text',
        '--timeout',
        '8000',
        '--no-throttle',
        '--no-memory',
      ]),
      new AbortController().signal,
    );

    expect(spy).toHaveBeenCalledWith(
      {
        query: 'typescript handbook',
        limit: 5,
        provider: 'bing',
        site: 'typescriptlang.org',
        time: 'month',
        lang: 'en-US',
        fetchCount: 2,
        fetchChars: 1500,
        format: 'text',
        timeoutMs: 8000,
        noThrottle: true,
        noMemory: true,
      },
      expect.any(AbortSignal),
    );
    expect(response.isError).toBe(false);
    expect(response.structuredContent).toEqual(stubResult);
  });

  it('marks isError=true when runWebsearch fails', async () => {
    jest.spyOn(websearchModule, 'runWebsearch').mockResolvedValue({
      ok: false,
      query: 'broken',
      effectiveQuery: 'broken',
      attemptedProviders: [],
      results: [],
      citations: [],
      fetchedCount: 0,
      fallbackUrls: [],
      durationMs: 5,
      code: 'ALL_PROVIDERS_FAILED',
      error: 'All failed',
    });

    const response = await dispatchCommand(
      parseCommand(['websearch', 'broken']),
      new AbortController().signal,
    );
    expect(response.isError).toBe(true);
    expect(response.structuredContent).toMatchObject({ ok: false, code: 'ALL_PROVIDERS_FAILED' });
  });

  it.each([
    [['websearch'], 'non-empty search query'],
    [['websearch', 'q', '--provider', 'unknown'], '--provider must be one of'],
    [['websearch', 'q', '--site', 'https://example.com'], '--site must be a bare domain name'],
    [['websearch', 'q', '--time', 'decade'], '--time must be one of'],
    [['websearch', 'q', '--lang', '12345'], '--lang must be a valid language tag'],
    [['websearch', 'q', '--format', 'html'], '--format must be markdown or text'],
    [['websearch', 'q', '--limit', '0'], 'Result limit'],
    [['websearch', 'q', '--limit', '21'], 'Result limit'],
    [['websearch', 'q', '--fetch', '9'], 'Fetch count'],
    [['websearch', 'q', '--fetch-chars', '100'], 'Fetch character limit'],
    [['websearch', 'q', '--timeout', '500'], 'Timeout'],
  ])('rejects invalid CLI options %j', async (argv, expectedError) => {
    await expect(dispatchCommand(parseCommand(argv), new AbortController().signal)).rejects.toThrow(
      expectedError,
    );
  });

  it('short-circuits remembered browser_required hosts in websearch --fetch unless --no-memory is set', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-websearch-memory-'));
    try {
      recordSiteOutcome(
        {
          hostOrUrl: 'blocked.example.test',
          verdict: 'browser_required',
          code: 'BROWSER_FALLBACK',
          vendor: 'Cloudflare',
          httpStatus: 403,
          reason: 'Cloudflare challenge.',
        },
        { homeDir },
      );
      const rss = `<?xml version="1.0"?><rss><channel>
        <item><title>Blocked Page</title><link>https://blocked.example.test/doc</link><description>Protected</description></item>
        <item><title>Open Page</title><link>https://open.example.test/doc</link><description>Public</description></item>
      </channel></rss>`;
      const fetchImpl = fetchMock(async () =>
        makeResponse(rss, 200, { 'content-type': 'application/xml' }),
      );
      const runWebfetch = jest.fn(async (opts: { url: string }) => ({
        ok: true,
        url: opts.url,
        finalUrl: opts.url,
        status: 200,
        contentType: 'text/html',
        title: 'Fetched Title',
        format: 'markdown' as const,
        tier: 'readability' as const,
        content: 'Clean extracted content.',
        bytes: 24,
        truncated: false,
        redirects: 0,
        durationMs: 12,
      }));

      const cached = await websearchModule.runWebsearch(
        { query: 'test memory', provider: 'bing', fetchCount: 2 },
        new AbortController().signal,
        { fetchImpl, lookupImpl: publicLookup, runWebfetch, homeDir },
      );
      expect(cached.ok).toBe(true);
      expect(cached.fetchedCount).toBe(1);
      expect(runWebfetch).toHaveBeenCalledTimes(1);
      expect(runWebfetch).toHaveBeenCalledWith(
        expect.objectContaining({ url: 'https://open.example.test/doc', noMemory: false }),
        expect.any(AbortSignal),
        expect.anything(),
      );
      expect(cached.fallbackUrls).toEqual([
        expect.objectContaining({
          url: 'https://blocked.example.test/doc',
          code: 'BROWSER_FALLBACK',
        }),
      ]);
      expect(cached.results[0].fetched?.escalation?.fromMemory).toBe(true);
      expect(cached.results[0].fetched?.durationMs).toBe(0);

      runWebfetch.mockClear();
      const bypassed = await websearchModule.runWebsearch(
        { query: 'test memory', provider: 'bing', fetchCount: 2, noMemory: true },
        new AbortController().signal,
        { fetchImpl, lookupImpl: publicLookup, runWebfetch, homeDir },
      );
      expect(bypassed.fetchedCount).toBe(2);
      expect(bypassed.fallbackUrls).toEqual([]);
      expect(runWebfetch).toHaveBeenCalledTimes(2);
      expect(runWebfetch).toHaveBeenCalledWith(
        expect.objectContaining({ url: 'https://blocked.example.test/doc', noMemory: true }),
        expect.any(AbortSignal),
        expect.anything(),
      );
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  });
});
