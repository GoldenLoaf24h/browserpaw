import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import {
  isCloudMetadataUrl,
  isPrivateOrLoopbackIp,
  isPublicHostnameForFakeIp,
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
export const CROSS_ORIGIN_ALLOWED_HEADERS = new Set([
  'accept',
  'accept-language',
  'accept-encoding',
  'user-agent',
  'cache-control',
  'pragma',
]);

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
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'WebfetchError';
  }
}

export interface LookupAddress {
  address: string;
  family: number;
}

const TRANSIENT_CODES = new Set([
  'ECONNRESET',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);

export function transportFailure(error: unknown): { code?: string; transient: boolean } {
  let cause = error;
  for (let depth = 0; depth < 4 && cause && typeof cause === 'object'; depth++) {
    const detail = cause as { code?: unknown; cause?: unknown };
    if (
      typeof detail.code === 'string' &&
      /^(?:E[A-Z_]+|UND_ERR_[A-Z_]+|CERT_[A-Z_]+)$/.test(detail.code)
    ) {
      return { code: detail.code, transient: TRANSIENT_CODES.has(detail.code) };
    }
    cause = detail.cause;
  }
  return { transient: false };
}

export interface FetchDeps {
  fetchImpl?: typeof fetch;
  lookupImpl?: (hostname: string, options: { all: true }) => Promise<LookupAddress[]>;
  validateUrl?: (url: URL, signal: AbortSignal) => void | Promise<void>;
}

export interface FetchWebPageOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
  allowPrivateNetwork?: boolean;
  perKeyRateLimit?: boolean;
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

function crossOriginSafeHeaders(headers: Record<string, string>): Record<string, string> {
  const filtered: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (CROSS_ORIGIN_ALLOWED_HEADERS.has(key.toLowerCase())) filtered[key] = value;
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
  if (url.username || url.password) {
    throw new WebfetchError('URLs containing credentials are not allowed.', 'INVALID_URL');
  }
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
  signal: AbortSignal,
): Promise<LookupAddress[]> {
  const hostname = assertStaticSafeUrl(url, allowPrivateNetwork);
  if (allowPrivateNetwork || isIP(hostname) !== 0) return [];

  let addresses: LookupAddress[];
  let onAbort: () => void;
  const interrupted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(createAbortError());
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    addresses = await Promise.race([lookupImpl(hostname, { all: true }), interrupted]);
  } catch (error) {
    if (signal.aborted) throw new WebfetchError('DNS lookup interrupted.', 'FETCH_FAILED');
    throw new WebfetchError(
      `DNS resolution failed for ${hostname}: ${error instanceof Error ? error.message : String(error)}`,
      'DNS_RESOLUTION',
      error,
    );
  } finally {
    signal.removeEventListener('abort', onAbort!);
  }
  if (addresses.length === 0) {
    throw new WebfetchError(
      `DNS resolution returned no addresses for ${hostname}.`,
      'DNS_RESOLUTION',
    );
  }
  const allowBenchmarkRange = isPublicHostnameForFakeIp(hostname, {
    strictBenchmarkIp: process.env.BROWSERPAW_STRICT_BENCHMARK_IP === '1',
  });
  for (const address of addresses) {
    if (isPrivateOrLoopbackIp(address.address, { allowBenchmarkRange })) {
      throw new WebfetchError(
        `DNS address for ${hostname} resolves to a private, loopback, or link-local address: ${address.address}`,
        'PRIVATE_NETWORK',
      );
    }
  }
  return addresses;
}

export function createPinnedLookup(addresses: readonly LookupAddress[]): LookupFunction {
  const pinned = addresses.map(({ address, family }) => ({ address, family }));
  return (_hostname, options, callback) => {
    const requestedFamily =
      typeof options === 'number'
        ? options
        : typeof options?.family === 'number'
          ? options.family
          : 0;
    const matching =
      requestedFamily === 4 || requestedFamily === 6
        ? pinned.filter((entry) => entry.family === requestedFamily)
        : pinned;
    const wantAll = typeof options === 'object' && options !== null && options.all === true;
    if (matching.length === 0) {
      const error = Object.assign(new Error('No validated addresses available.'), {
        code: 'ENOTFOUND',
      });
      if (wantAll) callback(error, []);
      else callback(error, '', 0);
      return;
    }
    if (wantAll) {
      callback(
        null,
        matching.map(({ address, family }) => ({ address, family })),
      );
      return;
    }
    callback(null, matching[0].address, matching[0].family);
  };
}

export interface NativeFetchResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  const wanted = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === wanted);
}

function nativeResponseHeaders(headers: http.IncomingHttpHeaders): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    result[key] = Array.isArray(value) ? value.join(', ') : value;
  }
  return result;
}

function createAbortError(): Error {
  const error = new Error('Operation aborted');
  error.name = 'AbortError';
  return error;
}

function sizeLimitError(maxBytes: number): WebfetchError {
  return new WebfetchError(`Response body exceeds the ${maxBytes}-byte limit.`, 'SIZE_LIMIT');
}

type DecompressionStream =
  | ReturnType<typeof createGunzip>
  | ReturnType<typeof createInflate>
  | ReturnType<typeof createBrotliDecompress>;

function decompressionStream(contentEncoding: string): DecompressionStream | undefined {
  switch (contentEncoding.trim().toLowerCase()) {
    case 'gzip':
    case 'x-gzip':
      return createGunzip();
    case 'deflate':
      return createInflate();
    case 'br':
      return createBrotliDecompress();
    default:
      return undefined;
  }
}

export async function pinnedHttpFetch(
  url: URL | string,
  validatedAddresses: readonly LookupAddress[],
  headers: Record<string, string>,
  maxBytes: number,
  signal: AbortSignal,
): Promise<NativeFetchResponse> {
  const targetUrl = typeof url === 'string' ? new URL(url) : url;
  const hostname = normalizedHost(targetUrl.hostname);
  const requestHeaders = { ...headers };
  if (!hasHeader(requestHeaders, 'accept-encoding')) {
    requestHeaders['Accept-Encoding'] = 'gzip, deflate, br';
  }

  return new Promise<NativeFetchResponse>((resolve, reject) => {
    if (signal.aborted) {
      reject(createAbortError());
      return;
    }

    let request: http.ClientRequest | undefined;
    let responseStream: http.IncomingMessage | undefined;
    let decoder: DecompressionStream | undefined;
    let settled = false;

    const detachAbort = () => signal.removeEventListener('abort', onAbort);
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      detachAbort();
      responseStream?.destroy();
      decoder?.destroy();
      request?.destroy();
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    const succeed = (response: NativeFetchResponse) => {
      if (settled) return;
      settled = true;
      detachAbort();
      resolve(response);
    };
    const onAbort = () => fail(createAbortError());
    signal.addEventListener('abort', onAbort, { once: true });

    const requestOptions: http.RequestOptions & { servername?: string } = {
      agent: false,
      protocol: targetUrl.protocol,
      hostname,
      port: targetUrl.port || undefined,
      path: `${targetUrl.pathname}${targetUrl.search}`,
      method: 'GET',
      headers: requestHeaders,
      lookup: validatedAddresses.length > 0 ? createPinnedLookup(validatedAddresses) : undefined,
      ...(targetUrl.protocol === 'https:' && isIP(hostname) === 0 ? { servername: hostname } : {}),
    };

    const onResponse = (response: http.IncomingMessage) => {
      responseStream = response;
      response.on('error', fail);
      const status = response.statusCode ?? 0;
      const responseHeaders = nativeResponseHeaders(response.headers);
      const location = headerValue(responseHeaders, 'location');
      if (REDIRECT_STATUSES.has(status) && location) {
        response.resume();
        succeed({ status, headers: responseHeaders, body: new Uint8Array() });
        response.destroy();
        request?.destroy();
        return;
      }

      const contentLength = parseContentLength(responseHeaders);
      if (contentLength !== undefined && contentLength > maxBytes) {
        fail(sizeLimitError(maxBytes));
        return;
      }

      const chunks: Buffer[] = [];
      let wireBytes = 0;
      let outputBytes = 0;
      const normalizedEncoding = headerValue(responseHeaders, 'content-encoding')
        .trim()
        .toLowerCase();
      const shouldDecompress =
        normalizedEncoding === 'gzip' ||
        normalizedEncoding === 'x-gzip' ||
        normalizedEncoding === 'deflate' ||
        normalizedEncoding === 'br';
      response.on('aborted', () => fail(new Error('Response stream was aborted.')));
      response.on('close', () => {
        if (!settled && !response.complete) fail(new Error('Response stream closed prematurely.'));
      });

      const appendOutput = (chunk: Buffer | string) => {
        if (settled) return;
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        outputBytes += buffer.byteLength;
        if (outputBytes > maxBytes) {
          fail(sizeLimitError(maxBytes));
          return;
        }
        chunks.push(buffer);
      };
      const complete = () =>
        succeed({
          status,
          headers: responseHeaders,
          body: Buffer.concat(chunks, outputBytes),
        });

      if (shouldDecompress) {
        response.on('data', (chunk: Buffer) => {
          if (settled || chunk.byteLength === 0) return;
          wireBytes += chunk.byteLength;
          if (wireBytes > maxBytes) {
            fail(sizeLimitError(maxBytes));
            return;
          }
          if (!decoder) {
            decoder = decompressionStream(normalizedEncoding);
            if (!decoder) {
              appendOutput(chunk);
              return;
            }
            decoder.on('data', appendOutput);
            decoder.on('error', fail);
            decoder.on('end', complete);
            decoder.on('drain', () => {
              if (!settled) response.resume();
            });
          }
          if (!decoder.write(chunk)) response.pause();
        });
        response.on('end', () => {
          if (settled) return;
          if (decoder) decoder.end();
          else complete();
        });
      } else {
        response.on('data', (chunk: Buffer) => {
          if (settled) return;
          wireBytes += chunk.byteLength;
          if (wireBytes > maxBytes) {
            fail(sizeLimitError(maxBytes));
            return;
          }
          appendOutput(chunk);
        });
        response.on('end', complete);
      }
    };

    try {
      request =
        targetUrl.protocol === 'https:'
          ? https.request(requestOptions, onResponse)
          : http.request(requestOptions, onResponse);
      request.on('error', fail);
      request.end();
    } catch (error) {
      fail(error);
    }
  });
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
  const fetchImpl = deps.fetchImpl;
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
    throw new WebfetchError('Invalid URL.', 'INVALID_URL');
  }

  let requestHeaders: Record<string, string> = { ...(options.headers ?? {}) };
  let redirects = 0;
  const timeout = requestTimeout(timeoutMs, options.signal);

  try {
    for (;;) {
      if (timeout.signal.aborted) {
        if (timeout.timedOut() && !options.signal?.aborted) {
          throw new WebfetchError(`Request timed out after ${timeoutMs}ms.`, 'TIMEOUT');
        }
        throw new WebfetchError('Fetch failed: Operation aborted', 'FETCH_FAILED');
      }
      await deps.validateUrl?.(currentUrl, timeout.signal);
      if (timeout.signal.aborted) throw new WebfetchError('Request cancelled.', 'FETCH_FAILED');
      const validatedAddresses = await assertSafeUrl(
        currentUrl,
        lookupImpl,
        allowPrivateNetwork,
        timeout.signal,
      );
      let status: number;
      let headers: Record<string, string>;
      let body: Uint8Array;

      if (fetchImpl) {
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
            error,
          );
        }

        status = response.status;
        headers = responseHeaders(response);
        const location = headerValue(headers, 'location');
        if (REDIRECT_STATUSES.has(status) && location) {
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
            throw new WebfetchError('Invalid redirect target.', 'INVALID_URL');
          }
          if (nextUrl.origin !== currentUrl.origin) {
            requestHeaders = crossOriginSafeHeaders(requestHeaders);
          }
          currentUrl = nextUrl;
          redirects++;
          continue;
        }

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
      } else {
        let nativeResponse: NativeFetchResponse;
        try {
          nativeResponse = await pinnedHttpFetch(
            currentUrl,
            validatedAddresses,
            requestHeaders,
            maxBytes,
            timeout.signal,
          );
        } catch (error) {
          if (timeout.timedOut() && !options.signal?.aborted) {
            throw new WebfetchError(`Request timed out after ${timeoutMs}ms.`, 'TIMEOUT');
          }
          if (error instanceof WebfetchError) throw error;
          throw new WebfetchError(
            `Fetch failed: ${error instanceof Error ? error.message : String(error)}`,
            'FETCH_FAILED',
            error,
          );
        }

        status = nativeResponse.status;
        headers = nativeResponse.headers;
        const location = headerValue(headers, 'location');
        if (REDIRECT_STATUSES.has(status) && location) {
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
            throw new WebfetchError('Invalid redirect target.', 'INVALID_URL');
          }
          if (nextUrl.origin !== currentUrl.origin) {
            requestHeaders = crossOriginSafeHeaders(requestHeaders);
          }
          currentUrl = nextUrl;
          redirects++;
          continue;
        }
        body = nativeResponse.body;
      }

      if ((status === 429 && !options.perKeyRateLimit) || status === 503) {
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

      return {
        status,
        finalUrl: currentUrl.href,
        contentType: headerValue(headers, 'content-type') || 'text/html',
        headers,
        body,
        bytes: body.byteLength,
        redirects,
        durationMs: Date.now() - startedAt,
      };
    }
  } catch (error) {
    if (timeout.timedOut() && !options.signal?.aborted) {
      throw new WebfetchError(`Request timed out after ${timeoutMs}ms.`, 'TIMEOUT');
    }
    throw error;
  } finally {
    timeout.cleanup();
  }
}
