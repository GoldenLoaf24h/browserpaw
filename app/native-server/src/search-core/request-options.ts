import { isSearchCoreProviderId, type SearchCoreRequest } from 'chrome-mcp-shared';

export function parseSourceOptions(
  body: Record<string, unknown>,
  invalid: (message: string) => Error,
) {
  const options: Pick<SearchCoreRequest, 'providers' | 'sourcePolicy' | 'cursor'> = {};
  if (body.providers !== undefined) {
    if (
      !Array.isArray(body.providers) ||
      !body.providers.length ||
      !body.providers.every(isSearchCoreProviderId)
    ) {
      throw invalid('Specify a non-empty list of supported providers.');
    }
    options.providers = body.providers;
  }
  if (body.provider !== undefined && body.provider !== 'auto') {
    if (options.providers || !isSearchCoreProviderId(body.provider)) {
      throw invalid('Specify either a supported provider or a list of providers.');
    }
    options.providers = [body.provider];
  }
  if (
    body.sourcePolicy === 'auto' ||
    body.sourcePolicy === 'keyless_only' ||
    body.sourcePolicy === 'api_only' ||
    body.sourcePolicy === 'all_enabled' ||
    body.sourcePolicy === 'plugin_only'
  ) {
    options.sourcePolicy = body.sourcePolicy;
  } else if (body.sourcePolicy !== undefined) throw invalid('Unsupported source policy.');
  for (const field of ['limit', 'timeoutMs', 'fetchCount', 'fetchChars', 'maxChars']) {
    if (body[field] !== undefined && !Number.isSafeInteger(body[field])) {
      throw invalid(`${field} must be an integer.`);
    }
  }
  if (body.cursor !== undefined) {
    if (typeof body.cursor !== 'string' || !body.cursor.trim()) {
      throw invalid('cursor must be a non-empty string.');
    }
    options.cursor = body.cursor.trim();
  }
  if (body.site !== undefined && (typeof body.site !== 'string' || !body.site.trim())) {
    throw invalid('Specify a non-empty site domain.');
  }
  return options;
}
