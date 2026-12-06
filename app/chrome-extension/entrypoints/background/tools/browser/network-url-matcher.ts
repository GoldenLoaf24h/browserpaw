import { NETWORK_FILTERS } from '@/common/constants';

export const MAX_REQUEST_URL_PATTERN_CHARS = 200;

export function matchesRequestUrlPattern(url: string, pattern?: string): boolean {
  const trimmed = pattern?.trim();
  if (!trimmed) return true;

  const regexMatch = trimmed.match(/^\/(.+)\/([gimsuy]*)$/);
  if (regexMatch) {
    const source = regexMatch[1];
    const nestedQuantifier = /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)(?:[+*]|\{\d*,?\d*\})/;
    if (source.length <= MAX_REQUEST_URL_PATTERN_CHARS && !nestedQuantifier.test(source)) {
      try {
        const regex = new RegExp(source, regexMatch[2]);
        regex.lastIndex = 0;
        return regex.test(String(url || '').slice(0, 8192));
      } catch {}
    }
  }

  return String(url || '')
    .toLowerCase()
    .includes(trimmed.toLowerCase());
}

/**
 * Match the default ad/analytics list against the parsed hostname/path.
 * Query strings must not participate: `?provider=google-analytics.com` is data,
 * not an analytics domain.
 */
export function matchesExcludedNetworkUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  const hostname = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.toLowerCase();
  for (const pattern of NETWORK_FILTERS.EXCLUDED_DOMAINS) {
    const normalizedPattern = pattern.toLowerCase();
    const slash = normalizedPattern.indexOf('/');
    const domain = slash === -1 ? normalizedPattern : normalizedPattern.slice(0, slash);
    const pathPattern = slash === -1 ? undefined : normalizedPattern.slice(slash);
    if (hostname !== domain && !hostname.endsWith(`.${domain}`)) continue;
    if (pathPattern) {
      if (pathname !== pathPattern && !pathname.startsWith(`${pathPattern}/`)) continue;
    }
    return true;
  }
  return false;
}
