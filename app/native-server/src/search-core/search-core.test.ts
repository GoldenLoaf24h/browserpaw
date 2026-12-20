import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FetchDeps } from '../webfetch/fetch';
import {
  InMemoryCredentialVault,
  addApiKeyProfile,
  deduplicateAndMergeHits,
  fuseAndRankCandidates,
  getSearchCoreConfigView,
  resetSearchCoreStateForTests,
  runSearchCore,
  updateSearchCoreSettings,
} from './index';
import type { RawSourceHit } from './types';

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

  beforeEach(() => {
    resetSearchCoreStateForTests();
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-search-core-'));
  });

  afterEach(() => {
    fs.rmSync(tempHome, { recursive: true, force: true });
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
});
