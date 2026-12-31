import { parseCommand } from 'chrome-mcp-shared';
import { dispatchWebfetch } from '../commands-webfetch';
import { runWebfetchCapability } from '../search-core/plugin-bridge';
import { getThrottleRegistryStats, resetThrottleRegistry } from './throttle-registry';

jest.mock('linkedom', () => {
  const { createRequire } = require('node:module');
  const { JSDOM } = createRequire(
    require('node:path').resolve(__dirname, '../../../chrome-extension/package.json'),
  )('jsdom');
  return { parseHTML: (html: string) => ({ document: new JSDOM(html).window.document }) };
});

const origin = 'https://docs.example.org';
const html = (body: string, head = '') =>
  new Response(
    `<html><head>${head}</head><body><main><h1>Docs</h1><p>Public documentation.</p>${body}</main></body></html>`,
    { headers: { 'content-type': 'text/html' } },
  );
const lookupImpl = async () => [{ address: '93.184.216.34', family: 4 }];

describe('bounded public web crawling', () => {
  beforeEach(resetThrottleRegistry);

  it('extracts distinct pages breadth first, respecting base href, depth, nofollow and robots', async () => {
    const seen: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      expect(new Headers(init?.headers).get('user-agent')).toMatch(/^BrowserPaw/);
      expect(url.origin).toBe(origin);
      seen.push(url.pathname);
      if (url.pathname === '/robots.txt') return new Response('User-agent: *\nDisallow: /private');
      if (url.pathname === '/')
        return html(
          `
        <a href="intro?utm_campaign=test">Intro</a><a href="intro#duplicate">Same</a>
        <a rel="nofollow" href="ignore">Ignored</a><a href="/private">Private</a>
        <a href="https://elsewhere.example/">Offsite</a><a href="/logout">Action</a>
        <a href="/page?token=not-a-key">Sensitive</a><a href="two">Second</a>`,
          '<base href="/guide/">',
        );
      return html('<a href="/deep">More</a>');
    };
    const report = await runWebfetchCapability(
      { url: origin, crawl: 6, depth: 1, maxChars: 80 },
      new AbortController().signal,
      { lookupImpl, fetchImpl },
    );
    expect(seen).toEqual(['/robots.txt', '/', '/guide/intro', '/guide/two']);
    expect(report).toMatchObject({
      ok: true,
      partial: false,
      stopReason: 'EXHAUSTED',
      fetchedCount: 3,
      skipped: { duplicate: 1, robots: 1, nofollow: 1, outOfScope: 3 },
    });
    expect(report.pages?.[1]).toMatchObject({ depth: 1, parent: `${origin}/` });
    expect(report.citations).toHaveLength(3);
    expect(report.pages?.every((page) => page.chars! <= 80)).toBe(true);
  });

  it.each([
    [200, 'User-agent: BrowserPaw\nDisallow: /', 'ROBOTS_DISALLOWED'],
    [200, 'User-agent: *\nCrawl-delay: 60', 'TIMEOUT'],
    [200, '<html>Please verify</html>', 'ROBOTS_UNAVAILABLE'],
    [403, 'forbidden', 'ROBOTS_UNAVAILABLE'],
    [429, 'retry later', 'ROBOTS_UNAVAILABLE'],
    [503, 'unavailable', 'ROBOTS_UNAVAILABLE'],
  ] as const)(
    'stops before reading a page when robots returns %s %s',
    async (status, text, code) => {
      const fetchImpl = jest.fn(async () => new Response(text, { status }));
      const report = await runWebfetchCapability(
        { url: origin, crawl: 2 },
        new AbortController().signal,
        { lookupImpl, fetchImpl },
      );
      expect(report).toMatchObject({ ok: false, code, fetchedCount: 0 });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    },
  );

  it('prioritizes pagination and neighboring chapters over unrelated links', async () => {
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/robots.txt') return new Response('', { status: 404 });
      return html(
        '<a href="/other">Unrelated</a><a href="part2">Two</a>',
        '<link href="part1" rel="next">',
      );
    };
    const report = await runWebfetchCapability(
      { url: `${origin}/guide/`, crawl: 3 },
      new AbortController().signal,
      { lookupImpl, fetchImpl },
    );
    expect(report.pages?.map((page) => new URL(page.finalUrl).pathname)).toEqual([
      '/guide/',
      '/guide/part1',
      '/guide/part2',
    ]);
  });

  it('filters low-value and repeated entries before assigning queue slots', async () => {
    const seen: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/robots.txt') return new Response('User-agent: *\nDisallow: /blocked');
      seen.push(url.pathname);
      if (url.pathname !== '/') return html('<p>Chapter body</p>');
      return html(
        '<nav><a href="/legal">Legal</a></nav>' +
          '<a href="/logout">skip</a><a href="/blocked">robots</a><a href="/#self">dup</a>'.repeat(
            145,
          ) +
          '<a href="/start?srsltid=tracking">Start</a><a href="/next">Next</a>' +
          '<a rel="NEXT" href="/next#part">Continue</a>',
      );
    };
    const report = await runWebfetchCapability(
      { url: origin, crawl: 3 },
      new AbortController().signal,
      { lookupImpl, fetchImpl },
    );
    expect(seen).toEqual(['/', '/next', '/start']);
    expect(report.skipped).toMatchObject({ duplicate: 146, robots: 145, outOfScope: 145 });
    expect(report.pages?.[2].url).toBe(origin + '/start');
  });

  it('does not project a permissive bare host policy onto a www redirect', async () => {
    const seen: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(String(input));
      seen.push(url.href);
      if (url.pathname === '/robots.txt') {
        return new Response(
          'User-agent: *\nDisallow: ' + (url.hostname.startsWith('www.') ? '/secret' : ''),
        );
      }
      return new Response('', {
        status: 301,
        headers: { location: 'https://www.example.org/secret' },
      });
    };
    const report = await runWebfetchCapability(
      { url: 'https://example.org/', crawl: 2 },
      new AbortController().signal,
      { lookupImpl, fetchImpl },
    );
    expect(report.ok).toBe(false);
    expect(report.skipped?.robots).toBe(1);
    expect(seen).toEqual([
      'https://example.org/robots.txt',
      'https://example.org/',
      'https://www.example.org/robots.txt',
    ]);
  });

  it('reports truncated discovery rather than claiming that a bounded scan exhausted every link', async () => {
    const fetchImpl: typeof fetch = async (input) =>
      new URL(String(input)).pathname === '/robots.txt'
        ? new Response('', { status: 404 })
        : html('<a href="/">again</a>'.repeat(1510) + '<a href="/b">late</a>');
    const report = await runWebfetchCapability(
      { url: origin, crawl: 2 },
      new AbortController().signal,
      { lookupImpl, fetchImpl },
    );
    expect(report).toMatchObject({ frontierTruncated: true, partial: true, fetchedCount: 1 });
  });

  it('rejects a robots redirect to a regular page before issuing the request', async () => {
    const fetchImpl = jest.fn(
      async () => new Response('', { status: 302, headers: { location: '/home' } }),
    );
    const report = await runWebfetchCapability(
      { url: origin, crawl: 2 },
      new AbortController().signal,
      { lookupImpl, fetchImpl },
    );
    expect(report).toMatchObject({ ok: false, code: 'ROBOTS_UNAVAILABLE' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('checks every redirect and stops at the requested page budget without following a challenge', async () => {
    const visited: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      visited.push(url);
      if (url.endsWith('/robots.txt')) return new Response('missing', { status: 404 });
      if (url.endsWith('/go'))
        return new Response('', {
          status: 302,
          headers: { location: 'https://other.example/secret' },
        });
      if (url.endsWith('/blocked')) return new Response('Too many requests', { status: 429 });
      return html('<a href="/go">One</a><a href="/blocked">Two</a><a href="/last">Last</a>');
    };
    const report = await runWebfetchCapability(
      { url: origin, crawl: 4 },
      new AbortController().signal,
      { lookupImpl, fetchImpl },
    );
    expect(visited).toEqual(['/robots.txt', '/', '/go', '/blocked'].map((path) => origin + path));
    expect(report).toMatchObject({
      ok: true,
      partial: true,
      fetchedCount: 1,
      stopReason: 'RATE_LIMITED',
    });
    expect(report.failures?.map((item) => item.code)).toEqual(['RESTRICTED_URL', 'RATE_LIMITED']);
  });

  it('does not follow a page-wide nofollow and honors cancellation before DNS', async () => {
    const fetchImpl = jest.fn(async (url: string | Request | URL) =>
      String(url).endsWith('robots.txt')
        ? new Response('User-agent: *\nAllow: /')
        : html('<a href="/deeper">Deep</a>', '<meta name="robots" content="nofollow">'),
    );
    const request = { url: origin, crawl: 3 };
    expect(
      await runWebfetchCapability(request, AbortSignal.abort(), { lookupImpl, fetchImpl }),
    ).toMatchObject({ ok: false, code: 'ABORTED' });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(
      await runWebfetchCapability(request, new AbortController().signal, { lookupImpl, fetchImpl }),
    ).toMatchObject({ ok: true, skipped: { nofollow: 1 }, fetchedCount: 1 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['--crawl', '9'],
    ['--depth', '1'],
    ['--crawl', '3', '--depth', '4'],
    ['--crawl', '2', '--no-throttle'],
    ['--crawl', '2', '--header', 'X-Test: 1'],
    ['--crawl', '2', '--plugin', 'reader'],
    ['--crawl', '2', '--raw'],
  ])('rejects conflicting CLI arguments %s %s', async (...args) => {
    await expect(
      dispatchWebfetch(parseCommand(['webfetch', origin, ...args]), new AbortController().signal),
    ).rejects.toThrow();
  });

  it('rejects control characters in link paths before fetching and retains global request accounting', async () => {
    const seen: string[] = [];
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(String(input));
      seen.push(url.pathname);
      if (url.pathname === '/robots.txt') return new Response('', { status: 404 });
      if (url.pathname === '/')
        return html(
          '<a href="/a%00b">Null</a><a href="/a%E2%80%A8b">Newline</a><a href="/next">Read</a>',
        );
      return html('<p>Second chapter</p>');
    };
    const report = await runWebfetchCapability(
      { url: origin, crawl: 2 },
      new AbortController().signal,
      { lookupImpl, fetchImpl },
    );
    expect(report).toMatchObject({ fetchedCount: 2, skipped: { outOfScope: 2 } });
    expect(seen).toEqual(['/robots.txt', '/', '/next']);
    expect(getThrottleRegistryStats().global).toMatchObject({ inFlight: 0, windowCount: 3 });
  });

  it('treats bare domain and www. as same-scope while granting up to 12k rolling chars per page', async () => {
    const longText = 'Chapter paragraph content. '.repeat(360);
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/robots.txt') return new Response('', { status: 404 });
      if (url.hostname === 'example.org' && url.pathname === '/') {
        return new Response('', {
          status: 301,
          headers: { location: 'https://www.example.org/guide/' },
        });
      }
      if (url.pathname === '/guide/') {
        return html(`<p>${longText}</p><a href="https://example.org/guide/next">Next</a>`);
      }
      return html('<p>Second chapter</p>');
    };
    const report = await runWebfetchCapability(
      { url: 'https://example.org/', crawl: 3, depth: 1 },
      new AbortController().signal,
      { lookupImpl, fetchImpl },
    );
    expect(report.ok).toBe(true);
    expect(report.fetchedCount).toBe(2);
    expect(report.pages?.[0]?.chars).toBeGreaterThan(8000);
    expect(getThrottleRegistryStats()).toMatchObject({
      hostCount: 2,
      global: { windowCount: 5, inFlight: 0 },
    });
    expect(report.pages?.map((p) => p.finalUrl)).toEqual([
      'https://www.example.org/guide/',
      'https://example.org/guide/next',
    ]);
  });
});
