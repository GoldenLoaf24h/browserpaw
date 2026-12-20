import { isSearchCoreApiProvider } from 'chrome-mcp-shared';
import { parseRetryAfterMs } from 'chrome-mcp-shared';
import { decodeResponseBody } from '../../webfetch/decode';
import { fetchWebPage, WebfetchError } from '../../webfetch/fetch';
import {
  notifyHostBackoff,
  normalizeThrottleHost,
  runThrottledForHost,
} from '../../webfetch/throttle-registry';
import { redactSearchSecrets } from '../credentials';
import {
  SearchCoreProviderError,
  type ProviderSearchContext,
  type SearchCoreProviderName,
} from '../types';

export const DEFAULT_SEARCH_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
export const SEARCH_MAX_BYTES = 1024 * 1024;
export const MAX_BACKOFF_MS = 60_000;

export function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#x([0-9a-fA-F]+);/g, (_whole, hex: string) => {
      const codePoint = Number.parseInt(hex, 16);
      return Number.isFinite(codePoint) ? String.fromCodePoint(codePoint) : '';
    })
    .replace(/&#(\d+);/g, (_whole, decimal: string) => {
      const codePoint = Number.parseInt(decimal, 10);
      return Number.isFinite(codePoint) ? String.fromCodePoint(codePoint) : '';
    })
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

export function stripHtmlTags(raw: string): string {
  return decodeHtmlEntities(raw.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractHtmlAttribute(tagAttrs: string, attrName: string): string {
  const pattern = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i');
  const match = pattern.exec(tagAttrs);
  return match ? (match[1] ?? match[2] ?? '') : '';
}

async function runSourceThrottle<T>(
  host: string,
  noThrottle: boolean,
  signal: AbortSignal,
  task: () => Promise<T>,
): Promise<T> {
  return runThrottledForHost(normalizeThrottleHost(host), task, {
    signal,
    disabled: noThrottle,
  });
}

export async function fetchSourceGet(
  provider: SearchCoreProviderName,
  url: string,
  headers: Record<string, string>,
  context: ProviderSearchContext,
): Promise<{ status: number; text: string; contentType: string; headers: Record<string, string> }> {
  const parsed = new URL(url);
  try {
    const response = await runSourceThrottle(
      parsed.hostname,
      context.noThrottle,
      context.signal,
      () =>
        fetchWebPage(
          url,
          {
            headers,
            timeoutMs: context.timeoutMs,
            maxBytes: SEARCH_MAX_BYTES,
            signal: context.signal,
            allowPrivateNetwork: false,
          },
          context.deps,
        ),
    );
    return {
      status: response.status,
      text: decodeResponseBody(response.body, response.contentType).text,
      contentType: response.contentType,
      headers: response.headers,
    };
  } catch (error) {
    if (context.signal.aborted) {
      throw new SearchCoreProviderError(
        `Search provider ${provider} aborted.`,
        'ABORTED',
        provider,
        undefined,
        context.keyProfileId,
      );
    }
    const rawMessage = error instanceof Error ? error.message : String(error);
    const safeMessage = redactSearchSecrets(rawMessage, context.secretsToRedact);
    if (error instanceof WebfetchError && error.code === 'TIMEOUT') {
      throw new SearchCoreProviderError(
        safeMessage,
        'TIMEOUT',
        provider,
        undefined,
        context.keyProfileId,
      );
    }
    throw new SearchCoreProviderError(
      safeMessage,
      'NETWORK_ERROR',
      provider,
      undefined,
      context.keyProfileId,
    );
  }
}

async function readBoundedText(
  response: Response,
  provider: SearchCoreProviderName,
  keyProfileId?: string,
): Promise<string> {
  const body = response.body;
  if (!body || typeof body.getReader !== 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > SEARCH_MAX_BYTES) {
      throw new SearchCoreProviderError(
        `Provider ${provider} response exceeded ${SEARCH_MAX_BYTES} bytes.`,
        'PARSE_ERROR',
        provider,
        undefined,
        keyProfileId,
      );
    }
    return text;
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > SEARCH_MAX_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new SearchCoreProviderError(
          `Provider ${provider} response exceeded ${SEARCH_MAX_BYTES} bytes.`,
          'PARSE_ERROR',
          provider,
          undefined,
          keyProfileId,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8');
}

export async function fetchSourcePostJson(
  provider: SearchCoreProviderName,
  url: string,
  headers: Record<string, string>,
  payload: Record<string, unknown>,
  context: ProviderSearchContext,
): Promise<{ status: number; text: string; headers: Record<string, string> }> {
  const parsed = new URL(url);
  const fetchImpl = context.deps.fetchImpl ?? fetch;

  const execute = async () => {
    const controller = new AbortController();
    let didTimeout = false;
    const timer = setTimeout(() => {
      didTimeout = true;
      controller.abort();
    }, context.timeoutMs);
    const onAbort = () => controller.abort();
    if (context.signal.aborted) controller.abort();
    else context.signal.addEventListener('abort', onAbort, { once: true });

    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...headers,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const responseHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        responseHeaders[key.toLowerCase()] = value;
      });
      const declaredLength = Number.parseInt(responseHeaders['content-length'] ?? '', 10);
      if (Number.isFinite(declaredLength) && declaredLength > SEARCH_MAX_BYTES) {
        throw new SearchCoreProviderError(
          `Provider ${provider} response exceeded ${SEARCH_MAX_BYTES} bytes.`,
          'PARSE_ERROR',
          provider,
          undefined,
          context.keyProfileId,
        );
      }
      const text = await readBoundedText(response, provider, context.keyProfileId);
      if (response.status === 429 || response.status === 503) {
        const retryAfterMs = parseRetryAfterMs(
          responseHeaders['retry-after'] ?? '',
          context.now(),
          MAX_BACKOFF_MS,
        );
        notifyHostBackoff(
          normalizeThrottleHost(parsed.hostname),
          retryAfterMs > 0 ? retryAfterMs : 1_000,
        );
      }
      return { status: response.status, text, headers: responseHeaders };
    } catch (error) {
      if (error instanceof SearchCoreProviderError) throw error;
      if (context.signal.aborted) {
        throw new SearchCoreProviderError(
          `Search provider ${provider} aborted.`,
          'ABORTED',
          provider,
          undefined,
          context.keyProfileId,
        );
      }
      if (didTimeout) {
        throw new SearchCoreProviderError(
          `Search provider ${provider} timed out after ${context.timeoutMs}ms.`,
          'TIMEOUT',
          provider,
          undefined,
          context.keyProfileId,
        );
      }
      const safeMessage = redactSearchSecrets(
        error instanceof Error ? error.message : String(error),
        context.secretsToRedact,
      );
      throw new SearchCoreProviderError(
        safeMessage,
        'NETWORK_ERROR',
        provider,
        undefined,
        context.keyProfileId,
      );
    } finally {
      clearTimeout(timer);
      context.signal.removeEventListener('abort', onAbort);
    }
  };

  return runSourceThrottle(parsed.hostname, context.noThrottle, context.signal, execute);
}

export function assertSourceHttpSuccess(
  provider: SearchCoreProviderName,
  status: number,
  headers: Record<string, string>,
  body: string,
  context: ProviderSearchContext,
): void {
  const retryAfterHeader = headers['retry-after'] ?? '';
  const rateLimit503 =
    status === 503 &&
    ('retry-after' in headers ||
      /rate.?limit|too many requests|throttl|quota|try again later|temporarily unavailable/i.test(
        body,
      ));
  if (status === 429 || rateLimit503) {
    const retryAfterMs = parseRetryAfterMs(retryAfterHeader, context.now(), MAX_BACKOFF_MS);
    throw new SearchCoreProviderError(
      `Provider ${provider} returned HTTP ${status} (rate limited).`,
      'RATE_LIMITED',
      provider,
      retryAfterMs || undefined,
      context.keyProfileId,
    );
  }
  if ((status === 401 || status === 403) && isSearchCoreApiProvider(provider)) {
    const preview = redactSearchSecrets(
      body.slice(0, 120).replace(/\s+/g, ' '),
      context.secretsToRedact,
    );
    throw new SearchCoreProviderError(
      `Provider ${provider} authentication failed (HTTP ${status})${preview ? `: ${preview}` : ''}`,
      'AUTH_FAILED',
      provider,
      undefined,
      context.keyProfileId,
    );
  }
  if (status < 200 || status >= 300) {
    const preview = redactSearchSecrets(
      body.slice(0, 160).replace(/\s+/g, ' '),
      context.secretsToRedact,
    );
    throw new SearchCoreProviderError(
      `Provider ${provider} returned HTTP ${status}${preview ? `: ${preview}` : ''}`,
      'HTTP_ERROR',
      provider,
      undefined,
      context.keyProfileId,
    );
  }
}
