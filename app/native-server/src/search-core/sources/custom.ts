import type { CustomSearchApiDefinition } from 'chrome-mcp-shared';
import {
  interpolateTemplateString as interpolateString,
  renderCustomApiBodyTemplate,
  type CustomApiTemplateVars,
} from '../config';
import { redactSearchSecrets } from '../credentials';
import {
  SearchCoreProviderError,
  type ProviderSearchContext,
  type RawSourceHit,
  type SearchProviderAdapter,
} from '../types';
import {
  DEFAULT_SEARCH_USER_AGENT,
  assertSourceHttpSuccess,
  fetchSourceGet,
  fetchSourcePostJson,
} from './common';

const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);
type TemplateVars = CustomApiTemplateVars;

function parsePathSegments(path: string): Array<string | number> {
  const trimmed = path.trim();
  if (!trimmed || trimmed === '.' || trimmed === '$') return [];
  const normalized = trimmed.replace(/^\$\.?/, '');
  const segments: Array<string | number> = [];
  for (const part of normalized.split('.')) {
    if (!part) continue;
    const tokenPattern = /([^[\]]+)|\[(\d+)\]/g;
    let match: RegExpExecArray | null;
    while ((match = tokenPattern.exec(part)) !== null) {
      if (match[1] !== undefined) {
        if (FORBIDDEN_PATH_SEGMENTS.has(match[1])) return [];
        segments.push(match[1]);
      } else if (match[2] !== undefined) {
        segments.push(Number.parseInt(match[2], 10));
      }
    }
  }
  return segments;
}

export function readMappedPath(root: unknown, path: string | undefined): unknown {
  if (path === undefined) return undefined;
  const trimmed = path.trim();
  if (!trimmed || trimmed === '.' || trimmed === '$') return root;
  const segments = parsePathSegments(trimmed);
  if (!segments.length) return undefined;
  let cursor: unknown = root;
  for (const segment of segments) {
    if (cursor === null || cursor === undefined) return undefined;
    if (typeof segment === 'number') {
      if (!Array.isArray(cursor)) return undefined;
      cursor = cursor[segment];
    } else {
      if (typeof cursor !== 'object' || Array.isArray(cursor)) return undefined;
      if (!Object.prototype.hasOwnProperty.call(cursor, segment)) return undefined;
      cursor = (cursor as Record<string, unknown>)[segment];
    }
  }
  return cursor;
}

function setNestedObjectField(target: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path
    .split('.')
    .map((part) => part.trim())
    .filter((part) => part && !FORBIDDEN_PATH_SEGMENTS.has(part));
  if (!parts.length) return;
  let cursor: Record<string, unknown> = target;
  for (let index = 0; index < parts.length - 1; index += 1) {
    const key = parts[index];
    const existing = cursor[key];
    if (!existing || typeof existing !== 'object' || Array.isArray(existing)) {
      cursor[key] = {};
    }
    cursor = cursor[key] as Record<string, unknown>;
  }
  cursor[parts[parts.length - 1]] = value;
}

export { renderCustomApiBodyTemplate };

function stringFromMapped(value: unknown): string {
  if (typeof value === 'string') return value.replace(/\s+/g, ' ').trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

function containsLeakedSecret(entry: unknown, secrets: readonly string[]): boolean {
  if (!secrets.length) return false;
  if (typeof entry === 'string') return redactSearchSecrets(entry, secrets) !== entry;
  if (Array.isArray(entry)) return entry.some((item) => containsLeakedSecret(item, secrets));
  if (entry && typeof entry === 'object') {
    return Object.values(entry as Record<string, unknown>).some((value) =>
      containsLeakedSecret(value, secrets),
    );
  }
  return false;
}

export function parseCustomApiHits(
  definition: CustomSearchApiDefinition,
  text: string,
  context: ProviderSearchContext,
): RawSourceHit[] {
  const invalid = (reason: string) =>
    new SearchCoreProviderError(
      reason,
      'PARSE_ERROR',
      definition.id,
      undefined,
      context.keyProfileId,
    );

  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw invalid(`Custom API ${definition.name} returned invalid JSON.`);
  }

  const rawEntries = readMappedPath(payload, definition.mapping.resultsPath);
  if (!Array.isArray(rawEntries)) {
    throw invalid(
      `Custom API ${definition.name} response did not contain an array at "${definition.mapping.resultsPath || '$'}".`,
    );
  }

  const hits: RawSourceHit[] = [];
  for (const entry of rawEntries) {
    if (!entry || typeof entry !== 'object') continue;
    if (containsLeakedSecret(entry, context.secretsToRedact)) continue;
    const title = stringFromMapped(readMappedPath(entry, definition.mapping.titlePath));
    const url = stringFromMapped(readMappedPath(entry, definition.mapping.urlPath));
    if (!title || !url || !/^https?:\/\//i.test(url)) continue;
    const snippet = definition.mapping.snippetPath
      ? stringFromMapped(readMappedPath(entry, definition.mapping.snippetPath))
      : '';
    const publishedAt = definition.mapping.publishedAtPath
      ? stringFromMapped(readMappedPath(entry, definition.mapping.publishedAtPath)) || undefined
      : undefined;
    hits.push({
      title,
      url,
      snippet,
      ...(publishedAt ? { publishedAt } : {}),
      provider: definition.id,
      rankInSource: hits.length + 1,
      keyProfileId: context.keyProfileId,
    });
  }

  if (rawEntries.length > 0 && hits.length === 0) {
    throw invalid(
      `Custom API ${definition.name} returned ${rawEntries.length} items, but none matched the title/url field mapping.`,
    );
  }
  return hits;
}

export function createCustomApiAdapter(
  definition: CustomSearchApiDefinition,
): SearchProviderAdapter {
  const requiresKey = definition.authMode !== 'none';
  return {
    capability: {
      provider: definition.id,
      kind: 'api',
      label: definition.name,
      requiresKey,
      defaultWeight: 1.15,
      defaultTimeoutMs: 12_000,
      nativeTimeRanges: [],
    },
    async search(context: ProviderSearchContext): Promise<RawSourceHit[]> {
      const apiKey = context.apiKey?.trim() ?? '';
      if (requiresKey && !apiKey) {
        throw new SearchCoreProviderError(
          `Custom API ${definition.name} requires an API key.`,
          'MISSING_API_KEY',
          definition.id,
        );
      }

      const page = Math.max(1, context.page ?? 1);
      const offset = Math.max(0, context.offset ?? (page - 1) * context.limit);
      const vars: TemplateVars = {
        query: context.effectiveQuery,
        limit: Math.max(1, Math.min(100, context.limit)),
        page,
        offset,
        site: context.site ?? '',
        lang: context.lang ?? '',
        time: context.time ?? '',
        apiKey,
      };

      const parsedUrl = new URL(definition.endpointUrl);
      if (definition.staticQueryParams) {
        for (const [key, value] of Object.entries(definition.staticQueryParams)) {
          parsedUrl.searchParams.set(key, interpolateString(value, vars));
        }
      }

      const headers: Record<string, string> = {
        Accept: 'application/json',
        'User-Agent': DEFAULT_SEARCH_USER_AGENT,
      };
      if (definition.headers) {
        for (const [key, value] of Object.entries(definition.headers)) {
          headers[key] = interpolateString(value, vars);
        }
      }

      if (definition.authMode === 'bearer') {
        const prefix = definition.authPrefix ?? 'Bearer ';
        headers.Authorization = `${prefix}${apiKey}`;
      } else if (definition.authMode === 'header') {
        const headerName = definition.authHeaderName?.trim() || 'X-API-Key';
        headers[headerName] = `${definition.authPrefix ?? ''}${apiKey}`;
      } else if (definition.authMode === 'query') {
        const paramName = definition.authQueryParam?.trim() || 'api_key';
        parsedUrl.searchParams.set(paramName, apiKey);
      }

      let response: { status: number; text: string; headers: Record<string, string> };
      if (definition.method === 'POST') {
        let payload: Record<string, unknown>;
        try {
          payload = renderCustomApiBodyTemplate(definition.bodyTemplate, vars);
        } catch (error) {
          throw new SearchCoreProviderError(
            `Invalid body template for ${definition.name}: ${error instanceof Error ? error.message : String(error)}`,
            'INVALID_INPUT',
            definition.id,
            undefined,
            context.keyProfileId,
          );
        }
        if (definition.authMode === 'body') {
          const fieldPath = definition.authBodyField?.trim() || 'api_key';
          setNestedObjectField(payload, fieldPath, apiKey);
        }
        response = await fetchSourcePostJson(
          definition.id,
          parsedUrl.toString(),
          headers,
          payload,
          context,
        );
      } else {
        const queryParam = definition.queryParamName?.trim() || 'q';
        parsedUrl.searchParams.set(queryParam, vars.query);
        if (definition.limitParamName?.trim()) {
          parsedUrl.searchParams.set(definition.limitParamName.trim(), String(vars.limit));
        }
        if (definition.pageParamName?.trim() && page > 1) {
          const pageValue =
            definition.pageParamName.trim().toLowerCase() === 'offset' ? offset : page;
          parsedUrl.searchParams.set(definition.pageParamName.trim(), String(pageValue));
        }
        response = await fetchSourceGet(definition.id, parsedUrl.toString(), headers, context);
      }

      assertSourceHttpSuccess(
        definition.id,
        response.status,
        response.headers,
        response.text,
        context,
      );
      const hits = parseCustomApiHits(definition, response.text, context);
      if (hits.length === 0) {
        throw new SearchCoreProviderError(
          `Custom API ${definition.name} returned 0 search results.`,
          'NO_RESULTS',
          definition.id,
          undefined,
          context.keyProfileId,
        );
      }
      return hits;
    },
  };
}
