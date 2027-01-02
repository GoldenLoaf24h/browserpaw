import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FetchDeps } from '../webfetch/fetch';
import { resetThrottleRegistry } from '../webfetch/throttle-registry';
import {
  InMemoryCredentialVault,
  addApiKeyProfile,
  computeProviderCredentialHash,
  deduplicateAndMergeHits,
  fuseAndRankCandidates,
  getSearchCoreConfigView,
  loadSearchCoreConfig,
  resetSearchCoreStateForTests,
  runSearchCore,
  updateProviderVerificationMetadata,
  updateSearchCoreSettings,
  updateSearchProviderSettings,
  upsertCustomSearchApi,
} from './index';
import { saveSearchCoreConfig } from './config';
import { canonicalizeSearchUrl } from './dedupe';
import { normalizePublicationDate } from './constraints';
import { tokenizeSearchQuery } from './rank-fusion';
import { parseBingHtml } from './sources/bing';
import { parseDuckDuckGoHtml } from './sources/duckduckgo';
import type { RawSourceHit } from './types';

jest.mock('linkedom', () => {
  const { createRequire } = require('node:module');
  const { JSDOM } = createRequire(
    require('node:path').resolve(__dirname, '../../../chrome-extension/package.json'),
  )('jsdom');
  return { parseHTML: (html: string) => ({ document: new JSDOM(html).window.document }) };
});

const publicLookup: NonNullable<FetchDeps['lookupImpl']> = async () => [
  { address: '93.184.216.34', family: 4 },
];

function makeResponse(body: string, status = 200, headers: Record<string, string> = {}): Response {
  const merged: Record<string, string> = {
    'content-type': 'text/html; charset=utf-8',
    ...headers,
  };
  return new Response(body, { status, headers: merged });
}

function fetchMock(
  fn: (url: string, init?: RequestInit) => Promise<Response>,
): NonNullable<FetchDeps['fetchImpl']> {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return fn(url, init);
  }) as NonNullable<FetchDeps['fetchImpl']>;
}

function bingRss(items: Array<{ title: string; url: string; snippet: string; pubDate?: string }>) {
  const body = items
    .map(
      (item) =>
        `<item><title>${item.title}</title><link>${item.url}</link><description>${item.snippet}</description>${item.pubDate ? `<pubDate>${item.pubDate}</pubDate>` : ''}</item>`,
    )
    .join('');
  return `<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel>${body}</channel></rss>`;
}

function ddgHtml(items: Array<{ title: string; url: string; snippet: string }>) {
  return items
    .map(
      (item) =>
        `<div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent(item.url)}">${item.title}</a><a class="result__snippet">${item.snippet}</a></div>`,
    )
    .join('');
}

describe('Search Core multi-source aggregation (Phase 1)', () => {
  let tempHome: string;

  function enableApi(provider: Parameters<typeof computeProviderCredentialHash>[0], key?: string) {
    updateProviderVerificationMetadata({
      provider,
      status: 'verified',
      credentialHash: computeProviderCredentialHash(provider, loadSearchCoreConfig(tempHome), key),
      homeDir: tempHome,
    });
    updateSearchProviderSettings(provider, { enabled: true }, tempHome);
  }

  beforeEach(() => {
    resetSearchCoreStateForTests();
    resetThrottleRegistry();
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-search-core-'));
  });

  afterEach(() => {
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it('enforces domain and publication windows before fusion and forwards structured site constraints', async () => {
    enableApi('exa', 'test-key-only');
    enableApi('tavily', 'test-key-only');
    const payloads: Record<string, unknown>[] = [];
    const now = Date.parse('2026-12-23T12:00:00Z');
    const fetchImpl = fetchMock(async (url, init) => {
      if (url.includes('bing.com')) {
        return makeResponse(
          bingRss([
            {
              title: 'Other',
              url: 'https://x.com.example.org/post',
              snippet: 'Astra',
              pubDate: '2 hours ago',
            },
            { title: 'Old', url: 'https://x.com/old', snippet: 'Astra', pubDate: '2 days ago' },
            { title: 'Missing date', url: 'https://x.com/none', snippet: 'Astra' },
            {
              title: 'Unknown date',
              url: 'https://x.com/bad',
              snippet: 'Astra',
              pubDate: 'yesterday-ish',
            },
          ]),
        );
      }
      payloads.push(JSON.parse(String(init?.body)));
      if (url.includes('tavily.com')) {
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test-key-only');
        expect(String(init?.body)).not.toContain('test-key-only');
      }
      return Response.json({
        results: [
          {
            title: 'GPT-6.3 Astra',
            url: 'https://mobile.x.com/valid',
            text: 'Astra',
            content: 'Astra',
            publishedDate: '2026-12-23T08:00:00Z',
            published_date: '2026-12-23T08:00:00Z',
          },
        ],
      });
    });
    const result = await runSearchCore(
      {
        query: 'gpt6.3 Astra',
        site: 'X.COM',
        limit: 5,
        time: 'day',
        providers: ['bing', 'exa', 'tavily'],
        noThrottle: true,
      },
      new AbortController().signal,
      {
        homeDir: tempHome,
        fetchImpl,
        lookupImpl: publicLookup,
        now: () => now,
        env: { EXA_API_KEY: 'test-key-only', TAVILY_API_KEY: 'test-key-only' },
      },
    );
    expect(payloads).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          includeDomains: ['x.com'],
          numResults: 10,
          query: 'gpt6.3 Astra',
        }),
        expect.objectContaining({ include_domains: ['x.com'], max_results: 10, time_range: 'day' }),
      ]),
    );
    expect(result.provider).toBe('multi');
    expect(result.providersUsed).toEqual(['exa', 'tavily']);
    expect(result.results).toHaveLength(1);
    expect(result.results[0]).toMatchObject({
      relevanceScore: 1,
      domain: 'mobile.x.com',
      publishedAt: '2026-12-23T08:00:00.000Z',
    });
    expect(result.citations[0].sources).toHaveLength(2);
    expect(result.attemptedSources[0]).toMatchObject({ code: 'NO_RESULTS', resultCount: 0 });
  });

  it('reuses partial searches briefly while preserving source diagnostics, then tries again', async () => {
    let clock = Date.now();
    let calls = 0;
    // Simulate an API provider that was verified and enabled with an env key now absent.
    const baseline = loadSearchCoreConfig(tempHome);
    updateProviderVerificationMetadata({
      provider: 'exa',
      status: 'verified',
      credentialHash: computeProviderCredentialHash('exa', baseline, 'prev-env-key'),
      homeDir: tempHome,
    });
    updateSearchProviderSettings('exa', { enabled: true }, tempHome);
    const deps = {
      homeDir: tempHome,
      env: {},
      lookupImpl: publicLookup,
      enableRuntimeCache: true,
      now: () => clock,
      fetchImpl: fetchMock(async (url) => {
        calls++;
        return url.includes('bing.com')
          ? makeResponse(
              bingRss([{ title: 'Astra', url: 'https://example.org/doc', snippet: 'Astra' }]),
            )
          : makeResponse('challenge', 202);
      }),
    };
    const run = () =>
      runSearchCore(
        { query: 'gpt6.3 Astra', noThrottle: true },
        new AbortController().signal,
        deps,
      );
    const first = await run();
    expect(first).toMatchObject({ ok: true, partial: true, cached: false });
    expect(first.skippedSources).toContainEqual({ provider: 'exa', code: 'MISSING_API_KEY' });
    expect(await run()).toMatchObject({ partial: true, cached: true });
    expect(calls).toBe(4);
    clock += 15_001;
    expect((await run()).cached).toBe(false);
    expect(calls).toBe(8);
  });

  it('recovers a scoped query when RSS ignores site and the other primary is challenged', async () => {
    const seen: string[] = [];
    const fetchImpl = fetchMock(async (url) => {
      const address = new URL(url);
      seen.push(address.hostname);
      if (url.includes('bing.com'))
        return makeResponse(
          bingRss([{ title: 'Unrelated', url: 'https://other.example/', snippet: '' }]),
        );
      if (url.includes('duckduckgo.com')) return makeResponse('challenge', 202);
      if (url.includes('yahoo.co.jp')) {
        expect(address.searchParams.get('p')).toContain('site:example.org');
        return makeResponse(`<div class="Algo"><a class="sw-Card__titleInner" href="https://example.org/guide?utm_source=a"><h3>Introducing SDK‑3.2</h3></a><div class="sw-Card__summary">2026/12/19 Guide</div></div>
          <div class="Algo"><a href="https://example.org/guide"><h3>Same URL</h3></a></div>
          <div class="Algo sponsored"><a href="https://example.org/ad"><h3>Ad</h3></a></div>`);
      }
      return makeResponse(`<div class="Layout--left"><section><h3><a href="https://example.org/guide">Introducing SDK 3.2</a></h3><div>Guide and samples</div></section>
        <section><h3><a href="https://example.org/older">SDK 3.20</a></h3><div>Other version</div></section></div>`);
    });
    const deps = {
      homeDir: tempHome,
      env: { EXA_API_KEY: 'unused' },
      lookupImpl: publicLookup,
      fetchImpl,
    };
    const query = 'SDK3.2 site:example.org';
    const run = (site?: string) =>
      runSearchCore(
        { query, site, sourcePolicy: 'keyless_only' },
        new AbortController().signal,
        deps,
      );
    const result = await run();
    expect(result.providersUsed).toEqual(['yahoo_jp', 'seznam']);
    expect(result.results.map((hit) => hit.url)).toEqual([
      'https://example.org/guide',
      'https://example.org/older',
    ]);
    expect(result.results[0].sources).toHaveLength(2);
    expect(result.results[1].relevanceScore).toBe(0);
    expect((await run('other.example')).code).toBe('INVALID_INPUT');
    expect(seen).toHaveLength(4);
    expect(
      (
        await runSearchCore(
          { query, sourcePolicy: 'api_only', provider: 'bing' },
          new AbortController().signal,
          deps,
        )
      ).code,
    ).toBe('INVALID_INPUT');
    expect(seen).toHaveLength(4);
  });

  it('bounds slow adaptive sources after two usable providers without cancelling the whole search', async () => {
    const transport = fetchMock(async (url, init) => {
      if (url.includes('bing.com'))
        return makeResponse(
          bingRss([{ title: 'Docs', url: 'https://example.org/guide', snippet: 'docs' }]),
        );
      if (url.includes('duckduckgo.com'))
        return makeResponse(
          ddgHtml([{ title: 'Guide', url: 'https://example.org/guide', snippet: 'guide' }]),
        );
      return new Promise<Response>((_resolve, reject) => {
        const stop = () => reject(new Error('aborted'));
        if (init?.signal?.aborted) stop();
        else init?.signal?.addEventListener('abort', stop, { once: true });
      });
    });
    const result = await runSearchCore(
      {
        query: 'guide',
        site: 'example.org',
        sourcePolicy: 'keyless_only',
        limit: 1,
        noThrottle: true,
      },
      new AbortController().signal,
      { homeDir: tempHome, env: {}, lookupImpl: publicLookup, fetchImpl: transport },
    );
    expect(result).toMatchObject({ ok: true, partial: true, timedOut: false, aborted: false });
    expect(result.providersUsed).toEqual(['bing', 'duckduckgo']);
    expect(result.attemptedSources.filter((entry) => entry.code === 'ENOUGH_RESULTS')).toHaveLength(
      2,
    );
  });

  it('checks verification, credentials and the switch even for explicit providers', async () => {
    const fetchImpl = jest.fn();
    const deps = { homeDir: tempHome, env: { EXA_API_KEY: 'sample' }, fetchImpl };
    const search = () =>
      runSearchCore({ query: 'docs', provider: 'exa' }, new AbortController().signal, deps);
    expect((await search()).code).toBe('UNVERIFIED_API');
    expect(() => updateSearchProviderSettings('exa', { enabled: true }, tempHome)).toThrow(
      /verify/i,
    );
    enableApi('exa', 'sample');
    updateSearchProviderSettings('exa', { enabled: false }, tempHome);
    expect((await search()).code).toBe('DISABLED_API');
    deps.env.EXA_API_KEY = 'changed';
    const result = await runSearchCore(
      { query: 'docs', providers: ['exa'] },
      new AbortController().signal,
      deps,
    );
    expect(result.code).toBe('UNVERIFIED_API');
    expect(result.escalation).toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('does not escalate an entirely unconfigured provider list to a browser', async () => {
    const result = await runSearchCore(
      { query: 'docs', providers: ['brave', 'tavily', 'serper'] },
      new AbortController().signal,
      { homeDir: tempHome, env: {} },
    );
    expect(result.code).toBe('MISSING_API_KEY');
    expect(result.escalation).toBeUndefined();
  });

  it('distinguishes malformed API data from empty results and discards echoed credentials', async () => {
    const secret = 'fixture-echo-value';
    enableApi('exa', secret);
    const run = (body: unknown) =>
      runSearchCore(
        { query: 'docs', provider: 'exa', noThrottle: true },
        new AbortController().signal,
        {
          homeDir: tempHome,
          env: { EXA_API_KEY: secret },
          lookupImpl: publicLookup,
          fetchImpl: fetchMock(async () => makeResponse(JSON.stringify(body))),
        },
      );
    expect((await run({ unexpected: [] })).code).toBe('PARSE_ERROR');
    expect((await run({ results: [] })).code).toBe('NO_RESULTS');
    const result = await run({
      results: [
        null,
        { title: 'echo', url: `https://example.org/?key=${secret}` },
        { title: 'Docs', url: 'https://docs.example.org/' },
      ],
    });
    expect(result.ok).toBe(true);
    expect(result.results).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it('labels stale successes only on transient failures and honors noCache and scope', async () => {
    let clock = Date.now();
    let calls = 0;
    const deps = {
      homeDir: tempHome,
      env: {},
      lookupImpl: publicLookup,
      enableRuntimeCache: true,
      now: () => clock,
      fetchImpl: fetchMock(async () =>
        ++calls === 1
          ? makeResponse(
              bingRss([{ title: 'Docs', url: 'https://docs.example.org/', snippet: 'docs' }]),
            )
          : makeResponse('', calls === 4 ? 400 : 502),
      ),
    };
    const run = (noCache = false, site?: string) =>
      runSearchCore(
        { query: 'docs', provider: 'bing', noCache, site },
        new AbortController().signal,
        deps,
      );
    expect((await run()).ok).toBe(true);
    expect((await run(true)).ok).toBe(false);
    expect((await run()).cached).toBe(true);
    clock += 120_001;
    expect(await run()).toMatchObject({
      cached: true,
      partial: true,
      staleAgeMs: 120_001,
      attemptedSources: [{ code: 'HTTP_ERROR', httpStatus: 502 }],
    });
    expect(await run()).toMatchObject({
      ok: false,
      cached: false,
      attemptedSources: [{ httpStatus: 400 }],
    });
    expect((await run(false, 'example.org')).ok).toBe(false);
    clock += 180_000;
    expect((await run()).ok).toBe(false);
  });

  it('recovers scoped results only if a previously contributing source is down, not newly empty', async () => {
    let clock = Date.now();
    let mode = 'ok';
    const deps = {
      homeDir: tempHome,
      env: {},
      lookupImpl: publicLookup,
      enableRuntimeCache: true,
      now: () => clock,
      fetchImpl: fetchMock(async (url) => {
        if (url.includes('bing.com'))
          return makeResponse(
            bingRss([{ title: 'Other', url: 'https://other.example/', snippet: 'offsite' }]),
          );
        if (mode === 'offline') return makeResponse('', 503);
        if (mode === 'empty') return makeResponse('No results found');
        return makeResponse(
          '<div class="Algo"><a href="https://example.org/guide"><h3>Docs</h3></a></div>',
        );
      }),
    };
    const run = () =>
      runSearchCore(
        { query: 'docs', site: 'example.org', providers: ['bing', 'yahoo_jp'], noThrottle: true },
        new AbortController().signal,
        deps,
      );
    expect(await run()).toMatchObject({ ok: true, providersUsed: ['yahoo_jp'] });
    clock += 16_000;
    mode = 'offline';
    expect(await run()).toMatchObject({
      ok: true,
      cached: true,
      partial: true,
      staleAgeMs: 16_000,
    });
    mode = 'empty';
    expect(await run()).toMatchObject({ ok: false, cached: false });
  });

  it('backfills empty content and rejects redirects outside a scoped search before transport', async () => {
    const visits: string[] = [];
    const fetchImpl = fetchMock(async (url) => {
      if (url.includes('bing.com'))
        return makeResponse(
          bingRss(
            ['one', 'two', 'three', 'four'].map((item) => ({
              title: item,
              url: `https://${item}.example.org/page`,
              snippet: item,
            })),
          ),
        );
      visits.push(url);
      if (url.includes('one.'))
        return makeResponse('', 302, { location: 'https://other.example/doc' });
      if (url.includes('two.')) return makeResponse('  ', 200, { 'content-type': 'text/plain' });
      return makeResponse('Read the docs', 200, { 'content-type': 'text/plain' });
    });
    const result = await runSearchCore(
      { query: 'docs', provider: 'bing', site: 'example.org', fetchCount: 2 },
      new AbortController().signal,
      { fetchImpl, lookupImpl: publicLookup, env: {}, homeDir: tempHome, siteMemory: false },
    );
    expect(result).toMatchObject({ ok: true, partial: true, fetchFailures: 2, fetchedCount: 2 });
    expect(result.citations.filter((item) => item.fetched)).toHaveLength(2);
    expect(result.results.find((item) => item.domain === 'one.example.org')?.extractionStatus).toBe(
      'blocked',
    );
    expect(result.results[0].extractionStatus).toBe('ok');
    expect(result.citations[0]).toMatchObject({
      index: 1,
      url: result.results[0].url,
      fetched: true,
    });
    expect(visits).not.toContain('https://other.example/doc');
  });

  it('rejects invalid input before dispatch and sends browser fallbacks to the intended site or engine', async () => {
    const fetchImpl = jest.fn(async () => new Response('challenge', { status: 202 }));
    const deps = { homeDir: tempHome, env: {}, lookupImpl: publicLookup, fetchImpl };
    const signal = new AbortController().signal;
    expect((await runSearchCore({ query: 'q'.repeat(513) }, signal, deps)).code).toBe(
      'INVALID_QUERY',
    );
    expect((await runSearchCore({ query: 'query', site: 'x.com/other' }, signal, deps)).code).toBe(
      'INVALID_INPUT',
    );
    expect((await runSearchCore({ query: 'query', fetchCount: 0.5 }, signal, deps)).code).toBe(
      'INVALID_INPUT',
    );
    expect(
      (await runSearchCore({ query: 'query', provider: 'bing', providers: ['exa'] }, signal, deps))
        .code,
    ).toBe('INVALID_INPUT');
    expect(fetchImpl).not.toHaveBeenCalled();
    const request = { query: 'Astra', provider: 'duckduckgo' as const, noThrottle: true };
    expect((await runSearchCore(request, signal, deps)).escalation?.suggestedCommand).toContain(
      'https://duckduckgo.com/?q=Astra',
    );
    expect(
      (await runSearchCore({ ...request, site: 'x.com' }, signal, deps)).escalation
        ?.suggestedCommand,
    ).toContain('https://x.com/search?q=Astra');
  });

  it('FX-01: aggregates two keyless sources concurrently, merges duplicates, and ranks deterministically', async () => {
    const seenUrls: string[] = [];
    const fetchImpl = fetchMock(async (url) => {
      seenUrls.push(url);
      if (url.includes('bing.com')) {
        return makeResponse(
          bingRss([
            {
              title: 'TypeScript Handbook',
              url: 'http://www.typescriptlang.org/docs/handbook/?utm_source=bing',
              snippet: 'Short snippet',
            },
            {
              title: 'Bing Unique Result',
              url: 'https://bing-only.example/typescript-guide',
              snippet: 'TypeScript tips from Bing',
            },
          ]),
          200,
          { 'content-type': 'application/rss+xml' },
        );
      }
      return makeResponse(
        ddgHtml([
          {
            title: 'TypeScript Handbook',
            url: 'https://www.typescriptlang.org/docs/handbook/',
            snippet: 'Official comprehensive TypeScript Handbook documentation.',
          },
          {
            title: 'DuckDuckGo Unique Result',
            url: 'https://ddg-only.example/typescript-notes',
            snippet: 'TypeScript reference from DuckDuckGo',
          },
        ]),
      );
    });

    const result = await runSearchCore(
      { query: 'typescript handbook', noThrottle: true },
      new AbortController().signal,
      { fetchImpl, lookupImpl: publicLookup, env: {}, homeDir: tempHome },
    );

    expect(result.ok).toBe(true);
    expect(result.partial).toBe(false);
    expect(result.selectedPath).toBe('search_core');
    expect(result.providersUsed.sort()).toEqual(['bing', 'duckduckgo']);
    expect(result.dedupedCount).toBe(1);
    expect(result.results).toHaveLength(3);
    // Corroborated hit from both Bing and DuckDuckGo ranks #1, upgraded to HTTPS, with merged sources.
    expect(result.results[0].canonicalUrl).toBe('https://www.typescriptlang.org/docs/handbook');
    expect(result.results[0].sources.map((s) => s.id).sort()).toEqual(['bing', 'duckduckgo']);
    expect(result.results[0].snippet).toContain('Official comprehensive');
    expect(seenUrls.some((u) => u.includes('bing.com'))).toBe(true);
    expect(seenUrls.some((u) => u.includes('duckduckgo.com'))).toBe(true);
  });

  it('FX-02: merges two API providers (Brave + Exa) with keyless sources via rank fusion', async () => {
    const vault = new InMemoryCredentialVault();
    addApiKeyProfile({
      provider: 'brave',
      label: 'Brave Main',
      secret: 'brave-secret-token-1111',
      homeDir: tempHome,
      vault,
    });
    addApiKeyProfile({
      provider: 'exa',
      label: 'Exa Main',
      secret: 'exa-secret-token-2222',
      homeDir: tempHome,
      vault,
    });
    const loaded = loadSearchCoreConfig(tempHome);
    for (const provider of ['brave', 'exa'] as const) {
      updateProviderVerificationMetadata({
        provider,
        status: 'verified',
        credentialHash: computeProviderCredentialHash(provider, loaded),
        homeDir: tempHome,
      });
      updateSearchProviderSettings(provider, { enabled: true }, tempHome);
    }

    const fetchImpl = fetchMock(async (url) => {
      if (url.includes('api.search.brave.com')) {
        return makeResponse(
          JSON.stringify({
            web: {
              results: [
                {
                  title: 'Rust Async Guide',
                  url: 'https://rust-lang.org/async-book',
                  description: 'Brave Rust async guide',
                },
              ],
            },
          }),
          200,
          { 'content-type': 'application/json' },
        );
      }
      if (url.includes('api.exa.ai')) {
        return makeResponse(
          JSON.stringify({
            results: [
              {
                title: 'Rust Async Guide',
                url: 'https://rust-lang.org/async-book?utm_campaign=exa',
                text: 'Deep semantic match on Rust async concurrency.',
                publishedDate: '2026-12-18T00:00:00.000Z',
              },
              {
                title: 'Tokio Runtime Internals',
                url: 'https://tokio.rs/tokio/tutorial',
                text: 'Tokio async runtime tutorial',
                publishedDate: '2026-12-19T00:00:00.000Z',
              },
            ],
          }),
          200,
          { 'content-type': 'application/json' },
        );
      }
      if (url.includes('bing.com')) {
        return makeResponse(
          bingRss([
            {
              title: 'Rust Async Overview',
              url: 'https://blog.rust.example/async',
              snippet: 'Overview of async Rust',
            },
          ]),
          200,
          { 'content-type': 'application/rss+xml' },
        );
      }
      return makeResponse(
        ddgHtml([
          {
            title: 'Rust Async Reference',
            url: 'https://docs.rs/futures',
            snippet: 'Futures crate docs',
          },
        ]),
      );
    });

    const result = await runSearchCore(
      { query: 'rust async runtime', noThrottle: true },
      new AbortController().signal,
      {
        fetchImpl,
        lookupImpl: publicLookup,
        env: {},
        homeDir: tempHome,
        credentialVault: vault,
        now: () => Date.parse('2026-12-20T00:00:00.000Z'),
      },
    );

    expect(result.ok).toBe(true);
    expect(result.providersUsed.sort()).toEqual(['bing', 'brave', 'duckduckgo', 'exa']);
    expect(result.results[0].canonicalUrl).toBe('https://rust-lang.org/async-book');
    expect(result.results[0].sources.map((s) => s.id).sort()).toEqual(['brave', 'exa']);
    expect(result.results[0].publishedAt).toBe('2026-12-18T00:00:00.000Z');
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('brave-secret-token-1111');
    expect(serialized).not.toContain('exa-secret-token-2222');
  });

  it('FX-03: source ordering permutation never displaces a unique higher-quality result with a duplicate', () => {
    const hitsOrderA: RawSourceHit[] = [
      {
        title: 'Low Quality Duplicate Page',
        url: 'https://dup.example/page?utm_source=1',
        snippet: '',
        provider: 'bing',
        rankInSource: 4,
      },
      {
        title: 'Low Quality Duplicate Page',
        url: 'https://dup.example/page',
        snippet: '',
        provider: 'bing',
        rankInSource: 5,
      },
      {
        title: 'Authoritative Kubernetes Scheduling Guide',
        url: 'https://kubernetes.io/docs/concepts/scheduling-eviction/',
        snippet: 'Complete official guide to Kubernetes scheduling and eviction policies.',
        provider: 'duckduckgo',
        rankInSource: 1,
      },
    ];
    const hitsOrderB = [...hitsOrderA].reverse();

    const runFusion = (hits: RawSourceHit[]) => {
      const { candidates } = deduplicateAndMergeHits(hits);
      return fuseAndRankCandidates(candidates, {
        query: 'kubernetes scheduling guide',
        limit: 5,
        domainDiversityCap: 2,
        nowMs: Date.parse('2026-12-20T00:00:00.000Z'),
        providerWeight: () => 1.0,
        providerHealthFactor: () => 1.0,
      });
    };

    const rankedA = runFusion(hitsOrderA);
    const rankedB = runFusion(hitsOrderB);

    expect(rankedA.map((r) => r.canonicalUrl)).toEqual(rankedB.map((r) => r.canonicalUrl));
    expect(rankedA[0].canonicalUrl).toBe('https://kubernetes.io/docs/concepts/scheduling-eviction');
  });

  it('prefers an exact project path and delays translated siblings until other pages are exhausted', () => {
    const base = 'https://example.org';
    const { candidates } = deduplicateAndMergeHits([
      {
        provider: 'bing',
        rankInSource: 1,
        title: 'Paw Docs Discussions',
        url: base + '/paw/docs/forum',
        snippet: 'Talk',
      },
      {
        provider: 'seznam',
        rankInSource: 1,
        title: 'Paw Docs Discussions',
        url: base + '/paw/docs/forum',
        snippet: 'Talk',
      },
      {
        provider: 'yahoo_jp',
        rankInSource: 1,
        title: 'Paw Docs ガイド',
        url: base + '/ja-JP/paw/docs',
        snippet: 'Guide',
      },
      {
        provider: 'yahoo_jp',
        rankInSource: 2,
        title: 'Paw Docs 中文版',
        url: base + '/zh-Hans-CN/paw/docs',
        snippet: 'Guide',
      },
      {
        provider: 'duckduckgo',
        rankInSource: 4,
        title: 'Paw Docs',
        url: base + '/paw/docs',
        snippet: 'Guide',
      },
      {
        provider: 'bing',
        rankInSource: 5,
        title: 'Paw samples',
        url: base + '/samples',
        snippet: 'Example',
      },
    ]);
    const rank = (lang?: string) =>
      fuseAndRankCandidates(candidates, {
        query: 'Docs Paw',
        lang,
        limit: 3,
        explicitSite: 'example.org',
        domainDiversityCap: 2,
        nowMs: Date.now(),
        providerWeight: () => 1,
        providerHealthFactor: () => 1,
      }).map((item) => item.url);
    expect(rank()).toEqual([base + '/paw/docs', base + '/paw/docs/forum', base + '/samples']);
    expect(rank('ja-JP')).toContain(base + '/ja-JP/paw/docs');
    expect(rank('ja-JP')).not.toContain(base + '/paw/docs');
    expect(rank('zh-CN')).toContain(base + '/zh-Hans-CN/paw/docs');
    expect(rank('zh-Hans')).not.toContain(base + '/paw/docs');
  });

  it('FX-05: returns truthful partial=true when one source returns malformed JSON/HTML and another succeeds', async () => {
    const fetchImpl = fetchMock(async (url) => {
      if (url.includes('bing.com')) {
        return makeResponse('<html><body>Not valid RSS at all</body></html>', 200, {
          'content-type': 'text/html',
        });
      }
      return makeResponse(
        ddgHtml([
          {
            title: 'Working Result',
            url: 'https://valid.example/article',
            snippet: 'Reliable content from surviving source.',
          },
        ]),
      );
    });

    const result = await runSearchCore(
      { query: 'malformed resilience', noThrottle: true },
      new AbortController().signal,
      { fetchImpl, lookupImpl: publicLookup, env: {}, homeDir: tempHome },
    );

    expect(result.ok).toBe(true);
    expect(result.partial).toBe(true);
    expect(result.providersUsed).toEqual(['duckduckgo']);
    expect(result.attemptedSources.find((a) => a.provider === 'bing')).toMatchObject({
      ok: false,
      code: 'PARSE_ERROR',
    });
    expect(result.results).toHaveLength(1);
  });

  it('FX-06: respects AbortSignal cancellation and reports aborted=true cleanly', async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchImpl = fetchMock(async () => makeResponse(''));

    const result = await runSearchCore(
      { query: 'cancelled query', noThrottle: true },
      controller.signal,
      { fetchImpl, lookupImpl: publicLookup, env: {}, homeDir: tempHome },
    );

    expect(result.ok).toBe(false);
    expect(result.aborted).toBe(true);
    expect(result.code).toBe('ABORTED');
  });

  it('enforces domain diversity cap unless explicit site constraint is provided, and defaults autoAddResearchPlugins to false', async () => {
    const defaultView = getSearchCoreConfigView({ homeDir: tempHome, env: {} });
    expect(defaultView.autoAddResearchPlugins).toBe(false);
    expect(defaultView.localManagement.listenHost).toBe('127.0.0.1');
    expect(defaultView.localManagement.remoteTransportEnabled).toBe(false);

    updateSearchCoreSettings({ domainDiversityCap: 1 }, tempHome);

    const fetchImpl = fetchMock(async (url) => {
      if (url.includes('bing.com')) {
        return makeResponse(
          bingRss([
            { title: 'Same Domain 1', url: 'https://same.example/1', snippet: 'search topic' },
            { title: 'Same Domain 2', url: 'https://same.example/2', snippet: 'search topic' },
            { title: 'Other Domain', url: 'https://other.example/1', snippet: 'search topic' },
          ]),
          200,
          { 'content-type': 'application/rss+xml' },
        );
      }
      return makeResponse(ddgHtml([]));
    });

    const diverse = await runSearchCore(
      { query: 'search topic', provider: 'bing', limit: 2, noThrottle: true },
      new AbortController().signal,
      { fetchImpl, lookupImpl: publicLookup, env: {}, homeDir: tempHome },
    );
    expect(diverse.results.map((r) => r.domain)).toEqual(['same.example', 'other.example']);

    const siteScoped = await runSearchCore(
      {
        query: 'search topic',
        provider: 'bing',
        site: 'same.example',
        limit: 2,
        noThrottle: true,
      },
      new AbortController().signal,
      { fetchImpl, lookupImpl: publicLookup, env: {}, homeDir: tempHome },
    );
    expect(siteScoped.results.map((r) => r.domain)).toEqual(['same.example', 'same.example']);
  });

  it('tokenizes multilingual scripts, enforces short ASCII boundaries, and strips Chinese query fillers', () => {
    expect(tokenizeSearchQuery('prohlížeč ブラウザ 브라우저')).toEqual(
      expect.arrayContaining(['prohlížeč', 'ブラウザ', '브라우저']),
    );
    const zhTokens = tokenizeSearchQuery('请问浏览器的代理怎么配置呢');
    expect(zhTokens).toEqual(expect.arrayContaining(['浏览器', '代理', '配置']));
    expect(zhTokens).not.toContain('请问');

    const { candidates } = deduplicateAndMergeHits([
      {
        provider: 'bing',
        rankInSource: 1,
        title: 'Google Cloud Build Guide',
        url: 'https://cloud.example/build-guide',
        snippet: 'Build cloud services quickly.',
      },
      {
        provider: 'bing',
        rankInSource: 2,
        title: 'Go UI Toolkit Documentation',
        url: 'https://goui.example/docs',
        snippet: 'Official Go UI framework.',
      },
    ]);
    const ranked = fuseAndRankCandidates(candidates, {
      query: 'go ui',
      limit: 2,
      domainDiversityCap: 2,
      nowMs: Date.now(),
      providerWeight: () => 1,
      providerHealthFactor: () => 1,
    });
    expect(ranked[0].url).toBe('https://goui.example/docs');
    expect(
      ranked.find((item) => item.url === 'https://cloud.example/build-guide')?.relevanceScore,
    ).toBe(0);
  });

  it('produces arrival-order-identical near-duplicate merges and preserves functional ref params while stripping tracking', () => {
    expect(
      canonicalizeSearchUrl(
        'https://github.com/org/repo/tree/docs?ref=main&vd_source=abc&spm_id_from=333&srsltid=xyz',
      )?.url,
    ).toBe('https://github.com/org/repo/tree/docs?ref=main');

    const pair: RawSourceHit[] = [
      {
        provider: 'seznam',
        rankInSource: 3,
        title: 'BrowserPaw Native Search Architecture Overview',
        url: 'http://docs.example.org/search/architecture?print=1',
        snippet: 'Short summary.',
        publishedAt: '2026-12-22T00:00:00.000Z',
      },
      {
        provider: 'exa',
        rankInSource: 1,
        title: 'BrowserPaw Native Search Architecture Overview Guide',
        url: 'https://docs.example.org/search/architecture',
        snippet: 'Detailed architecture guide for multi-source search fusion and deduplication.',
        publishedAt: '2026-12-21T00:00:00.000Z',
      },
    ];
    const forward = deduplicateAndMergeHits(pair);
    const reverse = deduplicateAndMergeHits([...pair].reverse());
    expect(forward.candidates[0]).toMatchObject({
      url: reverse.candidates[0].url,
      canonicalUrl: reverse.candidates[0].canonicalUrl,
      title: reverse.candidates[0].title,
      snippet: reverse.candidates[0].snippet,
      publishedAt: reverse.candidates[0].publishedAt,
    });
    expect(forward.candidates[0].canonicalUrl).toBe('https://docs.example.org/search/architecture');
  });

  it('filters DuckDuckGo sponsored ads, falls back from empty Bing RSS to Bing HTML, and normalizes CJK/skewed dates', async () => {
    const ddgParsed = parseDuckDuckGoHtml(`
      <div class="result results_links result--ad">
        <a class="result__a" href="https://duckduckgo.com/y.js?ad_domain=ad.example&uddg=https%3A%2F%2Fad.example%2F">Sponsored Ad</a>
        <a class="result__snippet">Buy now</a>
      </div>
      <div class="result results_links">
        <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Forganic.example%2Fguide">Organic Guide</a>
        <a class="result__snippet">Real organic documentation</a>
      </div>
    `);
    expect(ddgParsed.map((hit) => hit.url)).toEqual(['https://organic.example/guide']);

    const targetB64 = Buffer.from('https://openai.com/index/astra/', 'utf8').toString('base64url');
    const bingHtml = `
      <ol id="b_results">
        <li class="b_algo">
          <h2><a href="https://www.bing.com/ck/a?!&&p=1&u=a1${targetB64}">OpenAI Astra Release</a></h2>
          <div class="b_caption"><p><span class="news_dt">2026年12月23日</span> · Official release notes.</p></div>
        </li>
      </ol>
    `;
    expect(parseBingHtml(bingHtml)[0]).toMatchObject({
      title: 'OpenAI Astra Release',
      url: 'https://openai.com/index/astra/',
      snippet: 'Official release notes.',
    });

    const fallbackRes = await runSearchCore(
      { query: 'astra', provider: 'bing', site: 'openai.com', noThrottle: true },
      new AbortController().signal,
      {
        homeDir: tempHome,
        env: {},
        lookupImpl: publicLookup,
        fetchImpl: fetchMock(async (url) =>
          url.includes('format=rss')
            ? makeResponse(bingRss([]), 200, { 'content-type': 'application/rss+xml' })
            : makeResponse(bingHtml, 200, { 'content-type': 'text/html' }),
        ),
      },
    );
    expect(fallbackRes.ok).toBe(true);
    expect(fallbackRes.results[0]?.url).toBe('https://openai.com/index/astra');

    const now = Date.parse('2026-12-24T08:00:00.000Z');
    expect(normalizePublicationDate('2026年12月23日', now)).toBe('2026-12-23T00:00:00.000Z');
    expect(normalizePublicationDate('昨天 14:30', now)).toBe('2026-12-23T08:00:00.000Z');
    expect(normalizePublicationDate('an hour ago', now)).toBe('2026-12-24T07:00:00.000Z');
    expect(normalizePublicationDate(new Date(now + 120_000).toISOString(), now)).toBe(
      new Date(now).toISOString(),
    );
    expect(normalizePublicationDate(new Date(now + 600_000).toISOString(), now)).toBeUndefined();
  });

  it('dispatches reserve sources when primary sources collide on one homepage (S1)', async () => {
    const seenUrls: string[] = [];
    const response = await runSearchCore(
      {
        query: 'TypeScript 中文手册 泛型',
        sourcePolicy: 'keyless_only',
        limit: 5,
        noThrottle: true,
      },
      new AbortController().signal,
      {
        homeDir: tempHome,
        env: {},
        lookupImpl: publicLookup,
        fetchImpl: fetchMock(async (url) => {
          seenUrls.push(url);
          if (url.includes('bing.com') && url.includes('format=rss')) {
            return makeResponse(
              bingRss([
                {
                  title: 'TypeScript 中文手册',
                  url: 'https://ts.example.org/docs/',
                  snippet: 'Handbook homepage.',
                },
              ]),
              200,
              { 'content-type': 'application/rss+xml' },
            );
          }
          if (url.includes('duckduckgo.com')) {
            return makeResponse(
              ddgHtml([
                {
                  title: 'TypeScript 中文手册',
                  url: 'https://ts.example.org/docs/',
                  snippet: 'Handbook homepage.',
                },
              ]),
            );
          }
          if (url.includes('search.yahoo.co.jp')) {
            return makeResponse(
              `<div class="Algo"><a class="sw-Card__titleInner" href="https://ts.example.org/docs/generics">TypeScript 中文手册 泛型</a><p class="sw-Card__summary">泛型专章文档</p></div>`,
            );
          }
          if (url.includes('search.seznam.cz')) {
            return makeResponse(
              `<div id="searchpage-root"><article><h3><a href="https://ts.example.org/docs/generics-advanced">TypeScript 泛型进阶</a></h3><p>高级泛型约束</p></article></div>`,
            );
          }
          return makeResponse('', 200);
        }),
      },
    );
    expect(response.ok).toBe(true);
    expect(seenUrls.some((url) => url.includes('search.yahoo.co.jp'))).toBe(true);
    expect(seenUrls.some((url) => url.includes('search.seznam.cz'))).toBe(true);
    expect(response.results[0]).toMatchObject({
      url: 'https://ts.example.org/docs/generics',
      title: 'TypeScript 中文手册 泛型',
    });
  });

  it('never merges distinct versions, post IDs, or homepage/chapter documents (S2)', () => {
    const { candidates } = deduplicateAndMergeHits([
      {
        provider: 'bing',
        rankInSource: 1,
        title: 'Official Astra Model Release Notes 6.3',
        url: 'https://docs.example.com/models/astra-6-3',
        snippet: 'Details exclusively about release 6.3.',
      },
      {
        provider: 'duckduckgo',
        rankInSource: 1,
        title: 'Official Astra Model Release Notes 6.4',
        url: 'https://docs.example.com/models/astra-6-4',
        snippet: 'Details exclusively about release 6.4.',
      },
      {
        provider: 'bing',
        rankInSource: 2,
        title: 'TypeScript Handbook Reference Guide Overview',
        url: 'https://ts.example.com/docs',
        snippet: 'Homepage index.',
      },
      {
        provider: 'seznam',
        rankInSource: 2,
        title: 'TypeScript Handbook Reference Guide Overview',
        url: 'https://ts.example.com/docs/generics',
        snippet: 'Generics chapter body.',
      },
    ]);
    expect(candidates).toHaveLength(4);
    expect(candidates.find((c) => c.url.endsWith('6-3'))?.snippet).toBe(
      'Details exclusively about release 6.3.',
    );
    expect(candidates.find((c) => c.url.endsWith('6-4'))?.snippet).toBe(
      'Details exclusively about release 6.4.',
    );
    const ranked = fuseAndRankCandidates(candidates, {
      query: 'GPT-6.3-Astra release notes',
      limit: 5,
      domainDiversityCap: 2,
      nowMs: Date.parse('2026-12-27T00:00:00.000Z'),
      providerWeight: () => 1.0,
      providerHealthFactor: () => 1.0,
    });
    expect(ranked[0]?.url).toBe('https://docs.example.com/models/astra-6-3');
    expect(tokenizeSearchQuery('GPT-6.3-Astra')).toEqual(tokenizeSearchQuery('gpt6.3 Astra'));
  });
  it('keeps document identities, meaningful anchors and functional parameters separate', () => {
    const paths = [
      '/chapter/types',
      '/chapter/classes',
      '/chapter/classes#members',
      '/chapter/classes#extends',
      '/topic?ref=alpha',
      '/topic?ref=beta',
      '/topic?lang=de',
      '/topic?lang=en',
      '/topic?id=1',
      '/topic?id=2',
      '/topic?source=abc',
      '/topic?source=xyz',
    ];
    const documents = paths.map((route, index): RawSourceHit => ({
      provider: 'bing',
      rankInSource: index + 1,
      title: 'Language Handbook Reference Guide',
      snippet: 'This guide explains the whole reference in detail.',
      url: 'https://docs.example.org' + route,
    }));
    const result = deduplicateAndMergeHits(documents);
    expect(result.candidates.map((item) => item.url)).toEqual(documents.map((item) => item.url));
    expect(deduplicateAndMergeHits([...documents].reverse())).toEqual(result);
  });

  it('selects a single original hit for every displayed title, snippet, URL and date', () => {
    const duplicates: RawSourceHit[] = [
      {
        provider: 'bing',
        rankInSource: 1,
        title: 'Guide',
        snippet: 'Long detailed explanation from a single upstream',
        url: 'https://docs.example.org/read',
        publishedAt: '2026-04-10T12:00:00Z',
      },
      {
        provider: 'seznam',
        rankInSource: 1,
        title: 'An alternative and much longer title',
        snippet: 'Brief',
        url: 'https://docs.example.org/read?utm_source=search',
        publishedAt: '2025-04-10T12:00:00Z',
      },
    ];
    const { candidates } = deduplicateAndMergeHits(duplicates);
    expect(candidates).toHaveLength(1);
    const item = candidates[0];
    expect(duplicates.find((hit) => hit.provider === item.primaryProvider)).toMatchObject({
      title: item.title,
      snippet: item.snippet,
      publishedAt: item.publishedAt,
    });
    expect(item.sources).toHaveLength(2);
  });

  it.each(['GPT-6.3-Astra', 'gpt6.3 Astra', 'GPT-6.3 Astra', 'v6.3'])(
    'does not report unrelated documents as evidence for %s',
    async (query) => {
      const hits = [
        {
          title: 'Home gardening guide',
          url: 'https://green.example.org/garden',
          snippet: 'Growing tomatoes',
        },
      ];
      const response = await runSearchCore(
        { query, providers: ['bing', 'duckduckgo'], noThrottle: true },
        new AbortController().signal,
        {
          homeDir: tempHome,
          env: {},
          lookupImpl: publicLookup,
          fetchImpl: fetchMock(async (url) =>
            makeResponse(url.includes('bing.com') ? bingRss(hits) : ddgHtml(hits)),
          ),
        },
      );
      expect(response).toMatchObject({ ok: false, code: 'NO_RESULTS', results: [] });
      expect(response.gaps?.length).toBeGreaterThan(0);
    },
  );

  it('ranks the requested version ahead of a more popular conflicting version', () => {
    const wrong = {
      title: 'Astra Language Model 6.4',
      url: 'https://release.example/6-4',
      snippet: 'Astra release 6.4',
      rankInSource: 1,
    };
    const versions: RawSourceHit[] = [
      { provider: 'bing', ...wrong },
      { provider: 'seznam', ...wrong },
      { provider: 'yahoo_jp', ...wrong },
      {
        provider: 'duckduckgo',
        title: 'Astra Language Model 6.3',
        url: 'https://release.example/6-3',
        snippet: 'Astra release 6.3',
        rankInSource: 4,
      },
    ];
    for (const query of ['gpt6.3 Astra', 'GPT-6.3-Astra', 'v6.3']) {
      const results = fuseAndRankCandidates(deduplicateAndMergeHits(versions).candidates, {
        query,
        limit: 4,
        domainDiversityCap: 2,
        nowMs: 0,
        providerWeight: () => 1,
        providerHealthFactor: () => 1,
      });
      expect(results[0]).toMatchObject({
        title: versions[3].title,
        url: versions[3].url,
        snippet: versions[3].snippet,
      });
    }
  });

  it('defaults limit to 30, migrates legacy defaultLimit 8, and paginates with cursor', async () => {
    fs.writeFileSync(
      path.join(tempHome, 'search-core.json'),
      JSON.stringify({
        version: 1,
        defaultLimit: 8,
        providers: { exa: { enabled: true } },
        keys: [],
      }),
    );
    const migrated = loadSearchCoreConfig(tempHome);
    expect(migrated.defaultLimit).toBe(30);
    expect(migrated.providers.exa.enabled).toBe(false);
    const migratedOnDisk = JSON.parse(
      fs.readFileSync(path.join(tempHome, 'search-core.json'), 'utf8'),
    ) as { defaultLimit: number; providers: { exa: { enabled: boolean } } };
    expect(migratedOnDisk.defaultLimit).toBe(30);
    expect(migratedOnDisk.providers.exa.enabled).toBe(false);
    const migratedStat = fs.statSync(path.join(tempHome, 'search-core.json')).mtimeMs;
    loadSearchCoreConfig(tempHome);
    expect(fs.statSync(path.join(tempHome, 'search-core.json')).mtimeMs).toBe(migratedStat);

    saveSearchCoreConfig(
      {
        ...migrated,
        providers: {
          ...migrated.providers,
          exa: { ...migrated.providers.exa, enabled: true },
        },
      },
      tempHome,
    );
    const persisted = JSON.parse(
      fs.readFileSync(path.join(tempHome, 'search-core.json'), 'utf8'),
    ) as { providers: { exa: { enabled: boolean } } };
    expect(persisted.providers.exa.enabled).toBe(false);

    const items = Array.from({ length: 12 }, (_, idx) => ({
      title: `Pagination item ${idx + 1}`,
      url: `https://page${idx + 1}.example.org/doc`,
      snippet: `Result snippet ${idx + 1}`,
    }));
    const fetchImpl = fetchMock(async (url) =>
      url.includes('bing.com')
        ? makeResponse(bingRss(items), 200, { 'content-type': 'application/rss+xml' })
        : makeResponse('challenge', 202),
    );
    const first = await runSearchCore(
      { query: 'pagination item', provider: 'bing', limit: 5, noThrottle: true },
      new AbortController().signal,
      { fetchImpl, lookupImpl: publicLookup, env: {}, homeDir: tempHome },
    );
    expect(first.ok).toBe(true);
    expect(first.requestedCount).toBe(5);
    expect(first.returnedCount).toBe(5);
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).toBeTruthy();
    expect(first.stopReason).toBe('limit_reached');

    const second = await runSearchCore(
      {
        query: 'pagination item',
        provider: 'bing',
        limit: 5,
        cursor: first.nextCursor,
        noThrottle: true,
      },
      new AbortController().signal,
      { fetchImpl, lookupImpl: publicLookup, env: {}, homeDir: tempHome },
    );
    expect(second.ok).toBe(true);
    expect(second.results).toHaveLength(5);
    expect(second.results[0].url).not.toBe(first.results[0].url);
    expect(second.hasMore).toBe(true);
  });

  it('supports custom POST search APIs with templates and field mapping', async () => {
    const vault = new InMemoryCredentialVault();
    const { definition } = upsertCustomSearchApi(
      {
        name: 'Acme Search',
        templateId: 'blank',
        icon: { kind: 'preset', value: 'sparkles' },
        endpointUrl: 'https://search.acme.example/v1/query',
        method: 'POST',
        authMode: 'bearer',
        bodyTemplate: '{"q":"{{query}}","top_k":{{limit}}}',
        mapping: {
          resultsPath: 'data.items',
          titlePath: 'heading',
          urlPath: 'href',
          snippetPath: 'summary',
        },
      },
      tempHome,
    );
    addApiKeyProfile({
      provider: definition.id,
      label: 'Acme Key',
      secret: 'acme-secret-9988',
      homeDir: tempHome,
      vault,
    });
    enableApi(definition.id);
    const fetchImpl = fetchMock(async (_url, init) => {
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer acme-secret-9988');
      const body = JSON.parse(String(init?.body ?? '{}'));
      expect(body).toEqual({ q: 'acme docs', top_k: 10 });
      return makeResponse(
        JSON.stringify({
          data: {
            items: [
              {
                heading: 'Acme API Guide',
                href: 'https://docs.acme.example/guide',
                summary: 'Official Acme API reference',
              },
            ],
          },
        }),
        200,
        { 'content-type': 'application/json' },
      );
    });
    const result = await runSearchCore(
      { query: 'acme docs', provider: definition.id, limit: 5, noThrottle: true },
      new AbortController().signal,
      { fetchImpl, lookupImpl: publicLookup, env: {}, homeDir: tempHome, credentialVault: vault },
    );
    expect(result.ok).toBe(true);
    expect(result.results[0]).toMatchObject({
      title: 'Acme API Guide',
      url: 'https://docs.acme.example/guide',
      snippet: 'Official Acme API reference',
    });
  });
});
