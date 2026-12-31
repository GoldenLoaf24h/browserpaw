import { ref } from 'vue';
import type { SiteIconFetchPayload } from 'chrome-mcp-shared';
import { callManagement } from '@/common/management-client';

interface CachedSiteIcon {
  dataUrl?: string;
  fetchedAt: number;
}

const STORAGE_KEY = 'browserpawSiteIconCache';
const HIT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MISS_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_CLIENT_ENTRIES = 128;

const memoryCache = new Map<string, CachedSiteIcon>();
const inflight = new Map<string, Promise<string | undefined>>();
let storageHydrated: Promise<void> | undefined;
let activeProfileScope = 'default';
let cacheGeneration = 0;
export const siteIconGeneration = ref(0);
export const siteIconMemoryCount = ref(0);

function syncMemoryCount(): void {
  siteIconMemoryCount.value = memoryCache.size;
}

export function getSiteIconMemoryCacheCount(): number {
  return memoryCache.size;
}

function cacheKey(domain: string, profileScope = activeProfileScope): string {
  return `${profileScope}::${domain}`;
}

export function setSiteIconProfileScope(profileScope?: string): void {
  const next = profileScope?.trim() || 'default';
  if (next === activeProfileScope) return;
  activeProfileScope = next;
  cacheGeneration += 1;
  siteIconGeneration.value = cacheGeneration;
  inflight.clear();
}

export function invalidateSiteIconCache(clearStorage = false): void {
  cacheGeneration += 1;
  siteIconGeneration.value = cacheGeneration;
  inflight.clear();
  if (clearStorage) {
    storageHydrated = undefined;
    memoryCache.clear();
    syncMemoryCount();
    try {
      void chrome.storage?.local?.remove?.(STORAGE_KEY);
    } catch {
      // Best-effort clear.
    }
  }
}

async function hydrateCache(): Promise<void> {
  if (storageHydrated) return storageHydrated;
  const generation = cacheGeneration;
  storageHydrated = (async () => {
    try {
      const stored = await chrome.storage.local.get(STORAGE_KEY);
      if (generation !== cacheGeneration) return;
      const map = stored?.[STORAGE_KEY];
      if (map && typeof map === 'object') {
        for (const [domain, entry] of Object.entries(map as Record<string, unknown>)) {
          if (
            entry &&
            typeof entry === 'object' &&
            typeof (entry as CachedSiteIcon).fetchedAt === 'number'
          ) {
            const normalizedKey = domain.includes('::') ? domain : cacheKey(domain, 'default');
            memoryCache.set(normalizedKey, entry as CachedSiteIcon);
          }
        }
        syncMemoryCount();
      }
    } catch {
      // Ignore storage unavailability in tests/private contexts.
    }
  })();
  return storageHydrated;
}

async function persistCache(): Promise<void> {
  try {
    const serialized: Record<string, CachedSiteIcon> = {};
    const now = Date.now();
    const fresh = [...memoryCache.entries()]
      .filter(([, entry]) => {
        const ttl = entry.dataUrl ? HIT_TTL_MS : MISS_TTL_MS;
        return now - entry.fetchedAt < ttl;
      })
      .sort((left, right) => right[1].fetchedAt - left[1].fetchedAt)
      .slice(0, MAX_CLIENT_ENTRIES);
    for (const [key, entry] of fresh) {
      serialized[key] = entry;
    }
    await chrome.storage.local.set({ [STORAGE_KEY]: serialized });
  } catch {
    // Best-effort cache persistence.
  }
}

export function getCachedSiteIcon(
  domain: string,
  profileScope = activeProfileScope,
): string | undefined {
  const normalized = domain
    .trim()
    .toLowerCase()
    .replace(/^www\./, '');
  if (!normalized) return undefined;
  const entry = memoryCache.get(cacheKey(normalized, profileScope));
  if (!entry?.dataUrl) return undefined;
  if (Date.now() - entry.fetchedAt >= HIT_TTL_MS) return undefined;
  return entry.dataUrl;
}

export async function resolveSiteIcon(
  domain: string,
  profileScope = activeProfileScope,
): Promise<string | undefined> {
  const key = domain
    .trim()
    .toLowerCase()
    .replace(/^www\./, '');
  if (!key) return undefined;
  const generation = cacheGeneration;
  await hydrateCache();
  if (generation !== cacheGeneration) return undefined;

  const scopedKey = cacheKey(key, profileScope);
  const existing = memoryCache.get(scopedKey);
  if (existing) {
    const ttl = existing.dataUrl ? HIT_TTL_MS : MISS_TTL_MS;
    if (Date.now() - existing.fetchedAt < ttl) {
      return existing.dataUrl;
    }
  }

  const pending = inflight.get(scopedKey);
  if (pending) return pending;

  const task: Promise<string | undefined> = (async () => {
    try {
      const response = await callManagement<SiteIconFetchPayload>('site_icon_fetch', {
        domain: key,
      });
      if (generation !== cacheGeneration) return undefined;
      if (!response.ok) {
        if (response.code === 'domain_not_allowed' || response.code === 'canvas_access_denied') {
          memoryCache.delete(scopedKey);
          syncMemoryCount();
        }
        return undefined;
      }
      const dataUrl =
        typeof response.data?.dataUrl === 'string' &&
        response.data.dataUrl.startsWith('data:image/')
          ? response.data.dataUrl
          : undefined;
      memoryCache.set(scopedKey, { dataUrl, fetchedAt: Date.now() });
      syncMemoryCount();
      void persistCache();
      return dataUrl;
    } catch {
      return undefined;
    }
  })();
  void task.finally(() => {
    if (inflight.get(scopedKey) === task) inflight.delete(scopedKey);
  });

  inflight.set(scopedKey, task);
  return task;
}
