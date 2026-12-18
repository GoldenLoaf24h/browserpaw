import type { SiteIconFetchPayload } from 'chrome-mcp-shared';
import { callManagement } from '@/common/management-client';

interface CachedSiteIcon {
  dataUrl?: string;
  fetchedAt: number;
}

const STORAGE_KEY = 'browserpawSiteIconCache';
const HIT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MISS_TTL_MS = 6 * 60 * 60 * 1000;

const memoryCache = new Map<string, CachedSiteIcon>();
const inflight = new Map<string, Promise<string | undefined>>();
let storageHydrated: Promise<void> | undefined;

async function hydrateCache(): Promise<void> {
  if (storageHydrated) return storageHydrated;
  storageHydrated = (async () => {
    try {
      const stored = await chrome.storage.local.get(STORAGE_KEY);
      const map = stored?.[STORAGE_KEY];
      if (map && typeof map === 'object') {
        for (const [domain, entry] of Object.entries(map as Record<string, unknown>)) {
          if (
            entry &&
            typeof entry === 'object' &&
            typeof (entry as CachedSiteIcon).fetchedAt === 'number'
          ) {
            memoryCache.set(domain, entry as CachedSiteIcon);
          }
        }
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
    for (const [domain, entry] of memoryCache.entries()) {
      const ttl = entry.dataUrl ? HIT_TTL_MS : MISS_TTL_MS;
      if (now - entry.fetchedAt < ttl) {
        serialized[domain] = entry;
      }
    }
    await chrome.storage.local.set({ [STORAGE_KEY]: serialized });
  } catch {
    // Best-effort cache persistence.
  }
}

export function getCachedSiteIcon(domain: string): string | undefined {
  const entry = memoryCache.get(domain.toLowerCase());
  if (!entry?.dataUrl) return undefined;
  if (Date.now() - entry.fetchedAt >= HIT_TTL_MS) return undefined;
  return entry.dataUrl;
}

export async function resolveSiteIcon(domain: string): Promise<string | undefined> {
  const key = domain
    .trim()
    .toLowerCase()
    .replace(/^www\./, '');
  if (!key) return undefined;
  await hydrateCache();

  const existing = memoryCache.get(key);
  if (existing) {
    const ttl = existing.dataUrl ? HIT_TTL_MS : MISS_TTL_MS;
    if (Date.now() - existing.fetchedAt < ttl) {
      return existing.dataUrl;
    }
  }

  const pending = inflight.get(key);
  if (pending) return pending;

  const task = (async () => {
    try {
      const response = await callManagement<SiteIconFetchPayload>('site_icon_fetch', {
        domain: key,
      });
      const dataUrl =
        response.ok &&
        typeof response.data?.dataUrl === 'string' &&
        response.data.dataUrl.startsWith('data:image/')
          ? response.data.dataUrl
          : undefined;
      memoryCache.set(key, { dataUrl, fetchedAt: Date.now() });
      void persistCache();
      return dataUrl;
    } catch {
      return undefined;
    } finally {
      inflight.delete(key);
    }
  })();

  inflight.set(key, task);
  return task;
}
