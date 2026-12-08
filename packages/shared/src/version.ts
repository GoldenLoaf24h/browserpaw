/**
 * BrowserPaw Version & Update Checker
 * Provides SemVer parsing/comparison, sliding-TTL/ETag GitHub releases caching,
 * and single-turn agent notification formatting.
 */

export const GITHUB_REPO_OWNER = 'GoldenLoaf24h';
export const GITHUB_REPO_NAME = 'browserpaw';
export const GITHUB_REPO_URL = `https://github.com/${GITHUB_REPO_OWNER}/${GITHUB_REPO_NAME}`;
export const GITHUB_API_LATEST_RELEASE_URL = `https://api.github.com/repos/${GITHUB_REPO_OWNER}/${GITHUB_REPO_NAME}/releases/latest`;
export const GITHUB_RELEASES_PER_PAGE = 30;
export const GITHUB_API_RELEASES_URL = `https://api.github.com/repos/${GITHUB_REPO_OWNER}/${GITHUB_REPO_NAME}/releases?per_page=${GITHUB_RELEASES_PER_PAGE}`;
export const EXTENSION_RELEASE_ASSET = 'browserpaw-extension.zip';
export const CHROME_WEB_STORE_EXTENSION_ID = 'kdghgnagnmhiajodpddfjelnfcdmdkac';
export const EDGE_ADDONS_EXTENSION_ID = 'kicdjjpdheljnbcoepjpaaecjlinobfo';
export const CURRENT_VERSION = '5.2.0';
export const LATEST_EXTENSION_VERSION = '5.2.0';
export const MIN_COMPATIBLE_EXTENSION_VERSION = '5.0.0';
export const DEFAULT_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour sliding TTL
export const DEFAULT_MAX_SLIDING_WINDOW_MS = 24 * 60 * 60 * 1000; // 24 hours maximum sliding window

export function extensionReleaseAssetUrl(version: string = LATEST_EXTENSION_VERSION): string {
  const clean = version.trim().replace(/^[vV]/, '');
  return `${GITHUB_REPO_URL}/releases/download/v${clean}/${EXTENSION_RELEASE_ASSET}`;
}

export interface SemVerParsed {
  major: number;
  minor: number;
  patch: number;
  build?: number;
  prerelease?: string;
  raw: string;
}

/**
 * Strict SemVer parser that normalizes 'v' prefix, whitespace, and handles pre-releases.
 * Returns null if the version string is invalid or cannot be parsed safely.
 */
export function parseSemver(versionStr: string | null | undefined): SemVerParsed | null {
  if (!versionStr || typeof versionStr !== 'string') return null;
  const trimmed = versionStr.trim();
  if (!trimmed) return null;

  // Remove leading refs/tags/, release-, or 'v'/'V'
  const clean = trimmed
    .replace(/^refs\/tags\//, '')
    .replace(/^release-/i, '')
    .replace(/^[vV]/, '')
    .trim();
  if (!clean) return null;

  // Split into core version and prerelease / build metadata
  // Format: core-prerelease+build or core+build
  const plusIdx = clean.indexOf('+');
  const withoutBuild = plusIdx !== -1 ? clean.slice(0, plusIdx) : clean;

  const dashIdx = withoutBuild.indexOf('-');
  const corePart = dashIdx !== -1 ? withoutBuild.slice(0, dashIdx) : withoutBuild;
  const prereleasePart = dashIdx !== -1 ? withoutBuild.slice(dashIdx + 1) : undefined;
  // A trailing hyphen (for example "v5.0.2-") is not a valid prerelease.
  if (prereleasePart !== undefined) {
    const trimmedPrerelease = prereleasePart.trim();
    if (!trimmedPrerelease) return null;
    if (!/^[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*$/.test(trimmedPrerelease)) return null;
  }

  // Split core into numeric parts (supports 1 to 4 segments, e.g. 2.9.3 or 2.9.3.1)
  const segments = corePart.split('.');
  if (segments.length === 0 || segments.length > 4) return null;

  const numSegments: number[] = [];
  for (const seg of segments) {
    if (!/^\d+$/.test(seg)) return null;
    const num = Number.parseInt(seg, 10);
    if (!Number.isFinite(num) || num < 0) return null;
    numSegments.push(num);
  }

  const major = numSegments[0];
  const minor = numSegments.length > 1 ? numSegments[1] : 0;
  const patch = numSegments.length > 2 ? numSegments[2] : 0;
  const build = numSegments.length > 3 ? numSegments[3] : undefined;

  return {
    major,
    minor,
    patch,
    build,
    prerelease: prereleasePart && prereleasePart.trim() ? prereleasePart.trim() : undefined,
    raw: trimmed,
  };
}

/**
 * Compare two SemVer strings.
 * Returns:
 *   1 if a > b
 *  -1 if a < b
 *   0 if a === b
 *
 * Rules:
 * - Numerical comparison of major, minor, patch, and build.
 * - If core versions are identical:
 *   - Normal release > prerelease (e.g. 2.9.4 > 2.9.4-beta.1).
 *   - If both have prerelease, dot-separated identifiers are compared:
 *     numeric vs numeric -> numeric comparison;
 *     string vs string -> lexical comparison;
 *     numeric vs string -> numeric has lower precedence than string (SemVer 2.0.0 rule).
 * - If either version is unparseable, returns 0 to prevent false-positive comparisons.
 */
export function compareSemver(aStr: string, bStr: string): number {
  const a = parseSemver(aStr);
  const b = parseSemver(bStr);
  if (!a || !b) return 0;

  if (a.major !== b.major) return a.major > b.major ? 1 : -1;
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1;
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1;

  const aBuild = a.build ?? 0;
  const bBuild = b.build ?? 0;
  if (aBuild !== bBuild) return aBuild > bBuild ? 1 : -1;

  // Prerelease comparison:
  // When core parts are equal:
  // - version without prerelease > version with prerelease
  if (!a.prerelease && b.prerelease) return 1;
  if (a.prerelease && !b.prerelease) return -1;
  if (!a.prerelease && !b.prerelease) return 0;

  // Both have prereleases: compare dot-separated identifiers
  const aParts = a.prerelease!.split('.');
  const bParts = b.prerelease!.split('.');
  const maxLen = Math.max(aParts.length, bParts.length);

  for (let i = 0; i < maxLen; i++) {
    const aP = aParts[i];
    const bP = bParts[i];
    if (aP === undefined) return -1; // shorter prerelease set has lower precedence
    if (bP === undefined) return 1;
    if (aP === bP) continue;

    const aNum = /^\d+$/.test(aP) ? Number.parseInt(aP, 10) : null;
    const bNum = /^\d+$/.test(bP) ? Number.parseInt(bP, 10) : null;

    if (aNum !== null && bNum !== null) {
      return aNum > bNum ? 1 : -1;
    }
    if (aNum !== null && bNum === null) {
      return -1; // numeric identifier has lower precedence than string identifier
    }
    if (aNum === null && bNum !== null) {
      return 1;
    }
    // SemVer 2.0.0 compares alphanumeric identifiers by ASCII code-point order.
    // String relational comparison in JavaScript is code-unit order, which is
    // identical to ASCII code-point order for these characters.
    return aP < bP ? -1 : 1;
  }

  return 0;
}

/**
 * Checks whether remoteVersion is strictly newer than currentVersion.
 * Zero false-positives guaranteed:
 * - If remoteVersion or currentVersion cannot be parsed -> returns false.
 * - If remoteVersion <= currentVersion -> returns false.
 * - Returns true ONLY if remoteVersion > currentVersion.
 */
export function isNewerVersion(remoteVersion: string, currentVersion: string): boolean {
  const remote = parseSemver(remoteVersion);
  const current = parseSemver(currentVersion);
  if (!remote || !current) return false;
  return compareSemver(remote.raw, current.raw) > 0;
}

export function isCompatibleExtensionVersion(
  extensionVersion: string | null | undefined,
  cliVersion: string = CURRENT_VERSION,
  minVersion: string = MIN_COMPATIBLE_EXTENSION_VERSION,
): boolean {
  const extension = parseSemver(extensionVersion);
  const cli = parseSemver(cliVersion);
  const floor = parseSemver(minVersion);
  if (!extension || !cli || !floor) return false;
  if (extension.major !== cli.major) return false;
  return compareSemver(extension.raw, floor.raw) >= 0;
}

export interface VersionCacheEntry {
  latestVersion: string;
  releaseUrl: string;
  etag?: string;
  lastChecked: number;
  expiresAt: number;
  requiredAssetName?: string;
}

export interface VersionCacheStorage {
  get(): Promise<VersionCacheEntry | null> | VersionCacheEntry | null;
  set(entry: VersionCacheEntry): Promise<void> | void;
}

export class MemoryVersionCacheStorage implements VersionCacheStorage {
  private entry: VersionCacheEntry | null = null;
  get(): VersionCacheEntry | null {
    return this.entry;
  }
  set(entry: VersionCacheEntry): void {
    this.entry = entry;
  }
}

export const defaultMemoryCacheStorage = new MemoryVersionCacheStorage();

export interface VersionCheckResult {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  releaseUrl: string;
  checkedAt: number;
  isFromCache: boolean;
  etag?: string;
}

export interface CheckVersionUpdateOptions {
  currentVersion?: string;
  storage?: VersionCacheStorage;
  ttlMs?: number;
  maxSlidingWindowMs?: number;
  timeoutMs?: number;
  apiUrl?: string;
  fallbackReleaseUrl?: string;
  fetchFn?: typeof fetch;
  forceRefresh?: boolean;
  requiredAssetName?: string;
}

interface GitHubReleaseAssetLike {
  name?: unknown;
}

interface GitHubReleaseLike {
  tag_name?: unknown;
  name?: unknown;
  html_url?: unknown;
  draft?: unknown;
  prerelease?: unknown;
  assets?: unknown;
}

function releaseHasAsset(release: GitHubReleaseLike, assetName: string): boolean {
  if (!Array.isArray(release.assets)) return false;
  return release.assets.some(
    (asset) =>
      asset !== null &&
      typeof asset === 'object' &&
      typeof (asset as GitHubReleaseAssetLike).name === 'string' &&
      (asset as GitHubReleaseAssetLike).name === assetName,
  );
}

function findFirstMatchingRelease(
  data: unknown[],
  requiredAssetName?: string,
): GitHubReleaseLike | null {
  for (const item of data) {
    if (!item || typeof item !== 'object') continue;
    const release = item as GitHubReleaseLike;
    if (release.draft === true || release.prerelease === true) continue;
    if (requiredAssetName && !releaseHasAsset(release, requiredAssetName)) continue;
    const rawTag = String(release.tag_name || release.name || '').trim();
    const parsed = parseSemver(rawTag);
    if (!parsed || parsed.prerelease) continue;
    // GitHub returns releases newest-first. The first published release that
    // carries the exact requested asset is the extension release to advertise.
    return release;
  }
  return null;
}

function selectMatchingRelease(
  data: unknown,
  requiredAssetName?: string,
): GitHubReleaseLike | null {
  if (Array.isArray(data)) {
    return findFirstMatchingRelease(data, requiredAssetName);
  }

  if (!data || typeof data !== 'object') return null;
  const release = data as GitHubReleaseLike;
  if (requiredAssetName) {
    if (release.draft === true || release.prerelease === true) return null;
    if (!releaseHasAsset(release, requiredAssetName)) return null;
    const rawTag = String(release.tag_name || release.name || '').trim();
    if (parseSemver(rawTag)?.prerelease) return null;
  }
  return release;
}

function nextReleasePage(header: string | null | undefined, current: string): string | undefined {
  const next = header?.match(/<([^>]+)>\s*;\s*rel="next"/i)?.[1];
  if (!next) return undefined;
  const resolved = new URL(next, current);
  if (resolved.origin !== new URL(current).origin || resolved.username || resolved.password) {
    throw new Error('Unexpected origin for the next release page');
  }
  return resolved.href;
}

/**
 * Check for updates against GitHub Releases API with sliding TTL and ETag support.
 * Guaranteed to never throw unhandled exceptions and never report false-positive updates.
 */
export async function checkVersionUpdate(
  options?: CheckVersionUpdateOptions,
): Promise<VersionCheckResult> {
  const currentVersion = options?.currentVersion || CURRENT_VERSION;
  const storage = options?.storage || defaultMemoryCacheStorage;
  const ttlMs = options?.ttlMs ?? DEFAULT_CACHE_TTL_MS;
  const maxSlidingWindowMs = options?.maxSlidingWindowMs ?? DEFAULT_MAX_SLIDING_WINDOW_MS;
  const timeoutMs = options?.timeoutMs ?? 3000;
  const requiredAssetName = options?.requiredAssetName?.trim() || undefined;
  const apiUrl =
    options?.apiUrl ||
    (requiredAssetName ? GITHUB_API_RELEASES_URL : GITHUB_API_LATEST_RELEASE_URL);
  const fallbackReleaseUrl =
    options?.fallbackReleaseUrl ||
    (requiredAssetName ? `${GITHUB_REPO_URL}/releases` : `${GITHUB_REPO_URL}/releases/latest`);
  const customFetch = options?.fetchFn || (typeof fetch !== 'undefined' ? fetch : null);
  const forceRefresh = options?.forceRefresh ?? false;

  const now = Date.now();

  let cached: VersionCacheEntry | null = null;
  try {
    cached = await storage.get();
  } catch {
    cached = null;
  }
  if (cached && (cached.requiredAssetName || undefined) !== requiredAssetName) {
    cached = null;
  }

  // 1. Sliding TTL check: If cached entry exists and is within TTL and within max sliding window,
  // slide expiration and return cached entry immediately without making a network call.
  // When beyond maxSlidingWindowMs or forceRefresh is true, proceed to revalidate with ETag.
  const isWithinMaxWindow = !cached?.lastChecked || now - cached.lastChecked < maxSlidingWindowMs;
  if (
    !forceRefresh &&
    cached &&
    now < cached.expiresAt &&
    isWithinMaxWindow &&
    cached.latestVersion
  ) {
    cached.expiresAt = Math.min(
      now + ttlMs,
      cached.lastChecked ? cached.lastChecked + maxSlidingWindowMs : now + ttlMs,
    );
    try {
      await storage.set(cached);
    } catch {}

    const hasUpdate = isNewerVersion(cached.latestVersion, currentVersion);
    return {
      currentVersion,
      latestVersion: cached.latestVersion,
      hasUpdate,
      releaseUrl: cached.releaseUrl || fallbackReleaseUrl,
      checkedAt: cached.lastChecked,
      isFromCache: true,
      etag: cached.etag,
    };
  }

  // If no fetch function available, fallback safely
  if (!customFetch) {
    const latest = cached?.latestVersion || currentVersion;
    return {
      currentVersion,
      latestVersion: latest,
      hasUpdate: isNewerVersion(latest, currentVersion),
      releaseUrl: cached?.releaseUrl || fallbackReleaseUrl,
      checkedAt: cached?.lastChecked || now,
      isFromCache: !!cached,
    };
  }

  // 2. Fetch remote GitHub API with ETag and headers. The abort timer stays
  // armed through body parsing (await response.json()) so a slow body cannot
  // outlive the caller's budget.
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  try {
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github.v3+json',
    };
    // GitHub API requires User-Agent in Node.js runtime. In browsers, User-Agent is a forbidden header.
    if (typeof window === 'undefined') {
      headers['User-Agent'] = 'BrowserPaw';
    }
    if (!requiredAssetName && cached?.etag) {
      headers['If-None-Match'] = cached.etag;
    }

    const deadline = performance.now() + (requiredAssetName ? timeoutMs * 2 : timeoutMs);
    const fetchedPages = new Set<string>();
    let requestUrl: string | undefined = apiUrl;
    let matchedRelease: GitHubReleaseLike | null = null;
    let etag: string | undefined;
    let remoteFailed = false;

    while (requestUrl) {
      if (fetchedPages.has(requestUrl)) throw new Error('Repeated release page');
      const firstPage = fetchedPages.size === 0;
      fetchedPages.add(requestUrl);
      const controller = new AbortController();
      const remaining = deadline - performance.now();
      if (timeoutMs > 0) {
        if (remaining <= 0) throw new Error('Release check timed out');
        timeoutId = setTimeout(() => controller.abort(), Math.min(timeoutMs, remaining));
      }

      const res = await customFetch(requestUrl, {
        method: 'GET',
        headers,
        signal: controller.signal,
      });
      if (!requiredAssetName && firstPage) etag = res.headers?.get?.('etag') || undefined;

      // 3. Handle 304 Not Modified: Cache is still valid
      if (firstPage && res.status === 304 && cached && !requiredAssetName) {
        cached.lastChecked = now;
        cached.expiresAt = now + ttlMs; // slide TTL
        try {
          await storage.set(cached);
        } catch {}

        const hasUpdate = isNewerVersion(cached.latestVersion, currentVersion);
        return {
          currentVersion,
          latestVersion: cached.latestVersion,
          hasUpdate,
          releaseUrl: cached.releaseUrl || fallbackReleaseUrl,
          checkedAt: cached.lastChecked,
          isFromCache: true,
          etag: cached.etag,
        };
      }

      // 4. Handle 200 OK: Process new release info
      if (res.status !== 200) {
        remoteFailed = true;
        break;
      }

      const data: unknown = await res.json();
      if (timeoutId) clearTimeout(timeoutId);
      timeoutId = null;
      if (Array.isArray(data)) {
        matchedRelease = findFirstMatchingRelease(data, requiredAssetName);
        if (matchedRelease || !requiredAssetName) break;
        requestUrl = nextReleasePage(res.headers?.get?.('link'), requestUrl);
        continue;
      }
      matchedRelease = selectMatchingRelease(data, requiredAssetName);
      break;
    }

    // 5. Handle rate limit (403/429), network-level failures, or other errors:
    // fall back to existing cache if available.
    if (remoteFailed) {
      if (cached) {
        cached.expiresAt = now + Math.min(ttlMs, 5 * 60 * 1000);
        try {
          await storage.set(cached);
        } catch {}
        return {
          currentVersion,
          latestVersion: cached.latestVersion,
          hasUpdate: isNewerVersion(cached.latestVersion, currentVersion),
          releaseUrl: cached.releaseUrl || fallbackReleaseUrl,
          checkedAt: cached.lastChecked,
          isFromCache: true,
          etag: cached.etag,
        };
      }

      // Safe fallback when no cache exists and remote failed: never report
      // false-positive updates. Cache briefly to avoid hammering GitHub.
      try {
        await storage.set({
          latestVersion: currentVersion,
          releaseUrl: fallbackReleaseUrl,
          lastChecked: now,
          expiresAt: now + Math.min(ttlMs, 5 * 60 * 1000),
          ...(requiredAssetName ? { requiredAssetName } : {}),
        });
      } catch {}

      return {
        currentVersion,
        latestVersion: currentVersion,
        hasUpdate: false,
        releaseUrl: fallbackReleaseUrl,
        checkedAt: now,
        isFromCache: false,
      };
    }

    {
      const rawTag = matchedRelease
        ? String(matchedRelease.tag_name || matchedRelease.name || '').trim()
        : '';
      const releaseUrl = matchedRelease?.html_url
        ? String(matchedRelease.html_url).trim()
        : fallbackReleaseUrl;

      const remoteParsed = parseSemver(rawTag);
      // If tag is valid semver, compare; otherwise fallback to currentVersion (no update)
      const latestVersion = remoteParsed ? remoteParsed.raw : currentVersion;
      const hasUpdate = isNewerVersion(latestVersion, currentVersion);

      const entry: VersionCacheEntry = {
        latestVersion,
        releaseUrl,
        etag,
        lastChecked: now,
        expiresAt: now + ttlMs,
        ...(requiredAssetName ? { requiredAssetName } : {}),
      };

      try {
        await storage.set(entry);
      } catch {}

      return {
        currentVersion,
        latestVersion,
        hasUpdate,
        releaseUrl,
        checkedAt: now,
        isFromCache: false,
        etag,
      };
    }
  } catch {
    // Network error or unexpected exception: fallback safely
    if (cached) {
      cached.expiresAt = now + ttlMs;
      return {
        currentVersion,
        latestVersion: cached.latestVersion,
        hasUpdate: isNewerVersion(cached.latestVersion, currentVersion),
        releaseUrl: cached.releaseUrl || fallbackReleaseUrl,
        checkedAt: cached.lastChecked,
        isFromCache: true,
        etag: cached.etag,
      };
    }

    return {
      currentVersion,
      latestVersion: currentVersion,
      hasUpdate: false,
      releaseUrl: fallbackReleaseUrl,
      checkedAt: now,
      isFromCache: false,
    };
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

/**
 * Format the update notice to be presented to the agent.
 */
export function formatAgentUpdateNotice(latestVersion: string, releaseUrl: string): string {
  const cleanVer =
    latestVersion.startsWith('v') || latestVersion.startsWith('V')
      ? latestVersion
      : `v${latestVersion}`;
  return `[System Notice: A new version of BrowserPaw is available (${cleanVer}). It is recommended to update to the latest release for new features and improvements: ${releaseUrl}]`;
}
