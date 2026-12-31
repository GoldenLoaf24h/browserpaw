import { requireGatewayTarget } from '../gateway-policy';
import { setTimeout as delay } from 'node:timers/promises';
import { parseRetryAfterMs } from 'chrome-mcp-shared';
import { browserPawHome } from '../learned-recipes';
import { buildSiteMemoryEscalation, lookupSiteMemory, recordSiteOutcome } from '../site-memory';
import { detectAntiBotChallenge, detectJsShellEscalation, type AntiBotCode } from './anti-bot';
import { decodeResponseBody } from './decode';
import {
  WEBFETCH_DEFAULT_TIMEOUT_MS,
  WEBFETCH_MAX_BYTES,
  WEBFETCH_MAX_TIMEOUT_MS,
  WebfetchError,
  assertStaticSafeUrl,
  fetchWebPage,
  transportFailure,
  type FetchDeps,
} from './fetch';
import { extractWebContent, type WebfetchFormat, type WebfetchTier } from './extract';

export type { WebfetchFormat, WebfetchTier } from './extract';
export type {
  BridgePluginInspection,
  BridgeSkillDefinition,
  PluginBridgeSkillInvoker,
  SiteCapabilityPreflightResult,
  WebfetchCapabilityDeps,
  WebfetchCapabilityRequest,
  WebfetchCapabilityResponse,
  WebfetchPluginBridgeResult,
} from '../search-core/plugin-bridge';

export interface WebfetchOptions {
  format?: WebfetchFormat;
  maxChars?: number;
  timeoutMs?: number;
  raw?: boolean;
  headers?: Record<string, string>;
  noThrottle?: boolean;
  noMemory?: boolean;
}

export interface WebfetchRunOptions extends WebfetchOptions {
  url: string;
}

export interface WebfetchEscalation {
  recommended: true;
  code: AntiBotCode;
  vendor?: string;
  reason: string;
  suggestedCommand: string;
  retryAfterMs?: number;
  fromMemory?: boolean;
}

export interface WebfetchResult {
  ok: boolean;
  url: string;
  finalUrl: string;
  status: number;
  contentType: string;
  title?: string;
  format: WebfetchFormat;
  tier: WebfetchTier;
  content: string;
  bytes: number;
  reducedTextBytes?: number;
  chars?: number;
  truncated: boolean;
  redirects: number;
  retries?: number;
  durationMs: number;
  byline?: string;
  excerpt?: string;
  siteName?: string;
  escalation?: WebfetchEscalation;
}

export interface WebfetchDeps extends FetchDeps {
  homeDir?: string;
  now?: () => number;
  siteMemory?: false;
  onHtml?: (html: string, finalUrl: string, headers: Record<string, string>) => void;
}

export function resolveSiteMemoryHome(deps: WebfetchDeps): string | undefined {
  if (deps.siteMemory === false) return undefined;
  if (deps.homeDir) return deps.homeDir;
  if (process.env.BROWSERPAW_HOME) return process.env.BROWSERPAW_HOME;
  if (deps.fetchImpl || deps.lookupImpl) return undefined;
  return browserPawHome();
}

function memoryHostFromUrl(finalUrl: string, fallbackHost: string): string {
  try {
    return new URL(finalUrl).hostname || fallbackHost;
  } catch {
    return fallbackHost;
  }
}

function suggestedBrowserCommand(url: string): string {
  return `browserpaw open ${JSON.stringify(url)} --foreground`;
}

function roughTextLength(html: string): number {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim().length;
}

export async function runWebfetch(
  options: WebfetchRunOptions,
  signal: AbortSignal,
  deps: WebfetchDeps = {},
): Promise<WebfetchResult> {
  const format = options.format ?? 'markdown';
  const maxChars =
    typeof options.maxChars === 'number' &&
    Number.isFinite(options.maxChars) &&
    options.maxChars > 0
      ? Math.floor(options.maxChars)
      : undefined;
  const timeoutMs = Math.min(
    WEBFETCH_MAX_TIMEOUT_MS,
    Math.max(1, Math.floor(options.timeoutMs ?? WEBFETCH_DEFAULT_TIMEOUT_MS)),
  );
  let url: URL;
  try {
    url = new URL(options.url);
  } catch {
    throw new WebfetchError('Invalid URL.', 'INVALID_URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new WebfetchError(
      `Unsupported URL scheme "${url.protocol}". Only http: and https: are allowed.`,
      'UNSUPPORTED_SCHEME',
    );
  }
  requireGatewayTarget(url.hostname, 'webfetch');
  assertStaticSafeUrl(url);

  const memoryHome = resolveSiteMemoryHome(deps);
  const nowMs = deps.now?.() ?? Date.now();
  if (memoryHome && options.noMemory !== true) {
    const remembered = lookupSiteMemory(url.hostname, { homeDir: memoryHome, now: nowMs });
    const shouldSkip =
      remembered?.verdict === 'browser_required' &&
      !(options.raw === true && remembered.code === 'JS_SHELL');
    if (remembered && shouldSkip) {
      return {
        ok: false,
        url: url.href,
        finalUrl: url.href,
        status: remembered.httpStatus ?? 0,
        contentType: '',
        format,
        tier: 'none',
        content: '',
        bytes: 0,
        chars: 0,
        truncated: false,
        redirects: 0,
        durationMs: 0,
        escalation: buildSiteMemoryEscalation(url.href, remembered),
      };
    }
  }

  const startedAt = Date.now();
  const deadline = AbortSignal.timeout(timeoutMs);
  const requestSignal = AbortSignal.any([signal, deadline]);
  const read = () =>
    fetchWebPage(
      url.href,
      {
        headers: options.headers,
        timeoutMs: Math.max(1, timeoutMs - (Date.now() - startedAt)),
        maxBytes: WEBFETCH_MAX_BYTES,
        signal: requestSignal,
        throttleHops: options.noThrottle !== true,
      },
      {
        ...deps,
        validateUrl(target, checkSignal) {
          requireGatewayTarget(target.hostname, 'webfetch');
          return deps.validateUrl?.(target, checkSignal);
        },
      },
    );
  let retries = 0;
  const fetched = await read()
    .catch(async (error) => {
      if (
        options.headers ||
        requestSignal.aborted ||
        !transportFailure(error).transient ||
        Date.now() - startedAt + 600 >= timeoutMs
      )
        throw error;
      retries++;
      await delay(150, undefined, { signal: requestSignal });
      return read();
    })
    .catch((error) => {
      if (deadline.aborted && !signal.aborted)
        throw new WebfetchError(`Request timed out after ${timeoutMs}ms.`, 'TIMEOUT');
      throw error;
    });
  fetched.durationMs = Date.now() - startedAt;

  const { text: html } = decodeResponseBody(fetched.body, fetched.contentType);
  const antiBot = detectAntiBotChallenge({
    status: fetched.status,
    headers: fetched.headers,
    html,
    textLength: roughTextLength(html),
  });
  if (antiBot.blocked && antiBot.code) {
    const retryAfterMs =
      antiBot.code === 'RATE_LIMITED'
        ? parseRetryAfterMs(fetched.headers['retry-after'], Date.now(), 60_000) || undefined
        : undefined;
    if (memoryHome && antiBot.code === 'BROWSER_FALLBACK') {
      recordSiteOutcome(
        {
          hostOrUrl: memoryHostFromUrl(fetched.finalUrl, url.hostname),
          verdict: 'browser_required',
          code: 'BROWSER_FALLBACK',
          vendor: antiBot.vendor,
          httpStatus: fetched.status,
          reason:
            antiBot.reason ?? `HTTP ${fetched.status} response requires browser verification.`,
        },
        { homeDir: memoryHome, now: deps.now?.() ?? Date.now() },
      );
    }
    return {
      ok: false,
      url: url.href,
      finalUrl: fetched.finalUrl,
      status: fetched.status,
      contentType: fetched.contentType,
      format,
      tier: 'none',
      content: '',
      bytes: 0,
      chars: 0,
      truncated: false,
      redirects: fetched.redirects,
      durationMs: fetched.durationMs,
      escalation: {
        recommended: true,
        code: antiBot.code,
        ...(antiBot.vendor ? { vendor: antiBot.vendor } : {}),
        reason: antiBot.reason ?? `HTTP ${fetched.status} response requires escalation.`,
        suggestedCommand:
          antiBot.code === 'RATE_LIMITED'
            ? `browserpaw webfetch ${JSON.stringify(url.href)}`
            : suggestedBrowserCommand(url.href),
        ...(retryAfterMs ? { retryAfterMs } : {}),
      },
    };
  }

  if (fetched.status < 200 || fetched.status >= 300) {
    return {
      ok: false,
      url: url.href,
      finalUrl: fetched.finalUrl,
      status: fetched.status,
      contentType: fetched.contentType,
      format,
      tier: 'none',
      content: '',
      bytes: 0,
      chars: 0,
      truncated: false,
      redirects: fetched.redirects,
      durationMs: fetched.durationMs,
    };
  }

  const extraction = extractWebContent({
    html,
    url: fetched.finalUrl,
    contentType: fetched.contentType,
    format,
    raw: options.raw === true,
    ...(maxChars !== undefined ? { maxChars } : {}),
  });

  const base: WebfetchResult = {
    ok: extraction.tier !== 'unsupported' && Boolean(extraction.content.trim()),
    url: url.href,
    finalUrl: fetched.finalUrl,
    status: fetched.status,
    contentType: fetched.contentType,
    ...(extraction.title ? { title: extraction.title } : {}),
    format: extraction.format,
    tier: extraction.tier,
    content: extraction.content,
    bytes: extraction.outputBytes,
    ...((extraction.tier === 'readability' || extraction.tier === 'semantic-fallback') &&
    extraction.rawBytes > extraction.extractedBytes
      ? { reducedTextBytes: extraction.rawBytes - extraction.extractedBytes }
      : {}),
    ...(retries ? { retries } : {}),
    chars: extraction.outputChars,
    truncated: extraction.truncated,
    redirects: fetched.redirects,
    durationMs: fetched.durationMs,
    ...(extraction.byline ? { byline: extraction.byline } : {}),
    ...(extraction.excerpt ? { excerpt: extraction.excerpt } : {}),
    ...(extraction.siteName ? { siteName: extraction.siteName } : {}),
  };

  if (extraction.tier === 'unsupported') {
    return {
      ...base,
      escalation: {
        recommended: true,
        code: 'BROWSER_FALLBACK',
        reason: extraction.unsupportedReason ?? 'Unsupported binary content type.',
        suggestedCommand: suggestedBrowserCommand(url.href),
      },
    };
  }

  if (!options.raw && fetched.status >= 200 && fetched.status < 300) {
    const jsShell = detectJsShellEscalation({
      html,
      extractedTextLength: extraction.textLength,
      contentType: fetched.contentType,
    });
    if (jsShell.isJsShell) {
      if (memoryHome) {
        recordSiteOutcome(
          {
            hostOrUrl: memoryHostFromUrl(fetched.finalUrl, url.hostname),
            verdict: 'browser_required',
            code: 'JS_SHELL',
            httpStatus: fetched.status,
            reason:
              jsShell.reason ??
              'The HTTP response appears to be a client-rendered JavaScript shell.',
          },
          { homeDir: memoryHome, now: deps.now?.() ?? Date.now() },
        );
      }
      return {
        ...base,
        ok: false,
        escalation: {
          recommended: true,
          code: 'BROWSER_FALLBACK',
          reason:
            jsShell.reason ?? 'The HTTP response appears to be a client-rendered JavaScript shell.',
          suggestedCommand: suggestedBrowserCommand(url.href),
        },
      };
    }
    if (memoryHome && base.ok) {
      recordSiteOutcome(
        {
          hostOrUrl: memoryHostFromUrl(fetched.finalUrl, url.hostname),
          verdict: 'http_ok',
          code: 'HTTP_OK',
          httpStatus: fetched.status,
          lastTier: extraction.tier,
          reason: `HTTP extraction succeeded via ${extraction.tier}.`,
        },
        { homeDir: memoryHome, now: deps.now?.() ?? Date.now() },
      );
    }
  }

  if (base.ok && /^(?:text\/html|application\/xhtml\+xml)\b/i.test(fetched.contentType)) {
    deps.onHtml?.(html, fetched.finalUrl, fetched.headers);
  }
  return base;
}
