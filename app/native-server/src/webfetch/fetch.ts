import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import {
  isCloudMetadataUrl,
  isPrivateOrLoopbackIp,
  isRestrictedChromeUrl,
  parseRetryAfterMs,
} from 'chrome-mcp-shared';
import { notifyHostBackoff, normalizeThrottleHost } from './throttle-registry';

export const WEBFETCH_MAX_BYTES = 5 * 1024 * 1024;
export const WEBFETCH_MAX_REDIRECTS = 5;
export const WEBFETCH_DEFAULT_TIMEOUT_MS = 15_000;
export const WEBFETCH_MAX_TIMEOUT_MS = 60_000;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 60_000;
const CROSS_ORIGIN_STRIPPED_HEADERS = new Set(['cookie', 'authorization', 'proxy-authorization']);
const LOCAL_HOSTNAME_SUFFIXES = ['.localhost', '.local', '.lan', '.internal', '.home.arpa'];

function isPublicHostnameForFakeIp(hostname: string): boolean {
  if (!hostname.includes('.')) return false;
  return !LOCAL_HOSTNAME_SUFFIXES.some((suffix) => hostname.endsWith(suffix));
}

export type WebfetchErrorCode =
  | 'INVALID_URL'
  | 'UNSUPPORTED_SCHEME'
  | 'RESTRICTED_URL'
  | 'PRIVATE_NETWORK'
  | 'DNS_RESOLUTION'
  | 'TOO_MANY_REDIRECTS'
  | 'SIZE_LIMIT'
  | 'TIMEOUT'
  | 'FETCH_FAILED';

export class WebfetchError extends Error {
  constructor(
    message: string,
    readonly code: WebfetchErrorCode,
  ) {
    super(message);
    this.name = 'WebfetchError';
  }
}

export interface LookupAddress {
  address: string;
  family: number;
}

export interface FetchDeps {
  fetchImpl?: typeof fetch;
  lookupImpl?: (hostname: string, options: { all: true }) => Promise<LookupAddress[]>;
}

export interface FetchWebPageOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
  allowPrivateNetwork?: boolean;
}

export interface FetchWebPageResult {
  status: number;
  finalUrl: string;
  contentType: string;
  headers: Record<string, string>;
  body: Uint8Array;
  bytes: number;
  redirects: number;
  durationMs: number;
}

function headerValue(headers: Record<string, string>, name: string): string {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return value;
  }
  return '';
}

function normalizedHost(hostname: string): string {
  return hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
}

function withoutSensitiveHeaders(headers: Record<string, string>): Record<string, string> {
  const filtered: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!CROSS_ORIGIN_STRIPPED_HEADERS.has(key.toLowerCase())) filtered[key] = value;
  }
  return filtered;
}

function responseHeaders(response: Response): Record<string, string> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  return headers;
}

export function assertStaticSafeUrl(url: URL, allowPrivateNetwork = false): string {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new WebfetchError(
      `Unsupported URL scheme "${url.protocol}". Only http: and https: are allowed.`,
      'UNSUPPORTED_SCHEME',
    );
  }
  if (isRestrictedChromeUrl(url.href) || isCloudMetadataUrl(url.href)) {
    throw new WebfetchError(`Restricted URL rejected: ${url.href}`, 'RESTRICTED_URL');
  }
  const hostname = normalizedHost(url.hostname);
  if (!hostname) throw new WebfetchError('URL has no hostname.', 'INVALID_URL');
  if (allowPrivateNetwork) return hostname;
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    throw new WebfetchError(
      `Private, loopback, or link-local address rejected: ${hostname}`,
      'PRIVATE_NETWORK',
    );
  }
  if (isIP(hostname) !== 0) {
    if (isPrivateOrLoopbackIp(hostname)) {
      throw new WebfetchError(
        `Private, loopback, or link-local address rejected: ${hostname}`,
        'PRIVATE_NETWORK',
      );
    }
  }
  return hostname;
}

async function assertSafeUrl(
  url: URL,
  lookupImpl: NonNullable<FetchDeps['lookupImpl']>,
  allowPrivateNetwork: boolean,
): Promise<void> {
  const hostname = assertStaticSafeUrl(url, allowPrivateNetwork);
  if (allowPrivateNetwork || isIP(hostname) !== 0) return;

  let addresses: LookupAddress[];
  try {
    addresses = await lookupImpl(hostname, { all: true });
  } catch (error) {
    throw new WebfetchError(
      `DNS resolution failed for ${hostname}: ${error instanceof Error ? error.message : String(error)}`,
      'DNS_RESOLUTION',
    );
  }
  if (addresses.length === 0) {
    throw new WebfetchError(
      `DNS resolution returned no addresses for ${hostname}.`,
      'DNS_RESOLUTION',
    );
  }
  const allowBenchmarkRange = isPublicHostnameForFakeIp(hostname);
  for (const address of addresses) {
    if (isPrivateOrLoopbackIp(address.address, { allowBenchmarkRange })) {
      throw new WebfetchError(
        `DNS address for ${hostname} resolves to a private, loopback, or link-local address: ${address.address}`,
        'PRIVATE_NETWORK',
      );
    }
  }
}

function parseContentLength(headers: Record<string, string>): number | undefined {
  const value = headerValue(headers, 'content-length').trim();
  if (!/^\d+$/.test(value)) return undefined;
  const length = Number(value);
  return Number.isSafeInteger(length) && length >= 0 ? length : undefined;
}

async function readBodyWithLimit(
  response: Response,
  headers: Record<string, string>,
  maxBytes: number,
): Promise<Uint8Array> {
  const contentLength = parseContentLength(headers);
  if (contentLength !== undefined && contentLength > maxBytes) {
    await response.body?.cancel();
    throw new WebfetchError(
      `Response body exceeds the ${maxBytes}-byte limit (Content-Length ${contentLength}).`,
      'SIZE_LIMIT',
    );
  }
  if (!response.body) return new Uint8Array();

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    totalBytes += value.byteLength;
    if (totalBytes > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new WebfetchError(`Response body exceeds the ${maxBytes}-byte limit.`, 'SIZE_LIMIT');
    }
    chunks.push(value);
  }

  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

function requestTimeout(
  timeoutMs: number,
  callerSignal: AbortSignal | undefined,
): {
  signal: AbortSignal;
  cleanup: () => void;
  timedOut: () => boolean;
} {
  const controller = new AbortController();
  let didTimeout = false;
  const timer = setTimeout(() => {
    didTimeout = true;
    controller.abort();
  }, timeoutMs);

  const onAbort = () => controller.abort();
  if (callerSignal?.aborted) controller.abort();
  else callerSignal?.addEventListener('abort', onAbort, { once: true });

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onAbort);
    },
    timedOut: () => didTimeout,
  };
}

export async function fetchWebPage(
  initialUrl: string,
  options: FetchWebPageOptions = {},
  deps: FetchDeps = {},
): Promise<FetchWebPageResult> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const lookupImpl = deps.lookupImpl ?? dnsLookup;
  const maxBytes = Math.max(
    1,
    Math.min(options.maxBytes ?? WEBFETCH_MAX_BYTES, WEBFETCH_MAX_BYTES),
  );
  const timeoutMs = Math.max(
    1,
    Math.min(WEBFETCH_MAX_TIMEOUT_MS, options.timeoutMs ?? WEBFETCH_DEFAULT_TIMEOUT_MS),
  );
  const allowPrivateNetwork = options.allowPrivateNetwork === true;
  const startedAt = Date.now();

  let currentUrl: URL;
  try {
    currentUrl = new URL(initialUrl);
  } catch {
    throw new WebfetchError(`Invalid URL: ${initialUrl}`, 'INVALID_URL');
  }

  let requestHeaders: Record<string, string> = { ...(options.headers ?? {}) };
  let redirects = 0;
  const timeout = requestTimeout(timeoutMs, options.signal);

  try {
    for (;;) {
      await assertSafeUrl(currentUrl, lookupImpl, allowPrivateNetwork);
      let response: Response;
      try {
        response = await fetchImpl(currentUrl.href, {
          method: 'GET',
          redirect: 'manual',
          headers: requestHeaders,
          signal: timeout.signal,
        });
      } catch (error) {
        if (timeout.timedOut() && !options.signal?.aborted) {
          throw new WebfetchError(`Request timed out after ${timeoutMs}ms.`, 'TIMEOUT');
        }
        if (error instanceof WebfetchError) throw error;
        throw new WebfetchError(
          `Fetch failed: ${error instanceof Error ? error.message : String(error)}`,
          'FETCH_FAILED',
        );
      }

      const headers = responseHeaders(response);
      const location = headerValue(headers, 'location');
      if (REDIRECT_STATUSES.has(response.status) && location) {
        await response.body?.cancel().catch(() => {});
        if (redirects >= WEBFETCH_MAX_REDIRECTS) {
          throw new WebfetchError(
            `Too many redirects (maximum ${WEBFETCH_MAX_REDIRECTS}).`,
            'TOO_MANY_REDIRECTS',
          );
        }
        let nextUrl: URL;
        try {
          nextUrl = new URL(location, currentUrl);
        } catch {
          throw new WebfetchError(`Invalid redirect target: ${location}`, 'INVALID_URL');
        }
        if (nextUrl.origin !== currentUrl.origin) {
          requestHeaders = withoutSensitiveHeaders(requestHeaders);
        }
        currentUrl = nextUrl;
        redirects++;
        continue;
      }

      if (response.status === 429 || response.status === 503) {
        const parsed = parseRetryAfterMs(
          headerValue(headers, 'retry-after'),
          Date.now(),
          MAX_BACKOFF_MS,
        );
        notifyHostBackoff(
          normalizeThrottleHost(currentUrl.hostname),
          parsed > 0 ? parsed : DEFAULT_BACKOFF_MS,
        );
      }

      let body: Uint8Array;
      try {
        body = await readBodyWithLimit(response, headers, maxBytes);
      } catch (error) {
        if (timeout.timedOut() && !options.signal?.aborted) {
          throw new WebfetchError(`Request timed out after ${timeoutMs}ms.`, 'TIMEOUT');
        }
        if (error instanceof WebfetchError) throw error;
        throw new WebfetchError(
          `Failed reading response body: ${error instanceof Error ? error.message : String(error)}`,
          'FETCH_FAILED',
        );
      }
      return {
        status: response.status,
        finalUrl: currentUrl.href,
        contentType: headerValue(headers, 'content-type') || 'text/html',
        headers,
        body,
        bytes: body.byteLength,
        redirects,
        durationMs: Date.now() - startedAt,
      };
    }
  } finally {
    timeout.cleanup();
  }
}
