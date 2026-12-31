import fs from 'node:fs';
import path from 'node:path';
import { effectScope, nextTick, ref } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NativeMessageType } from 'chrome-mcp-shared';
import {
  clearSiteColorCache,
  resolveSiteHue,
  resolveSiteTint,
  rgbToHue,
  sampleDominantHueFromImage,
  setSiteColorProfileScope,
  siteColorRevision,
} from '../entrypoints/options/site-color';
import {
  getCachedSiteIcon,
  invalidateSiteIconCache,
  resolveSiteIcon,
  setSiteIconProfileScope,
  siteIconGeneration,
} from '../entrypoints/options/site-icon-resolver';
import {
  isMissingChromeFavicon,
  resetDefaultFaviconSignatureForTests,
  useSiteIcon,
  type SiteIconInput,
} from '../entrypoints/options/site-icon-state';

const extensionRoot = path.resolve(__dirname, '..');

function makeSolidPixels(r: number, g: number, b: number, a: number): Uint8ClampedArray {
  const data = new Uint8ClampedArray(16 * 16 * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
    data[i + 3] = a;
  }
  return data;
}

function makeFakeImage(src: string, naturalWidth = 32, naturalHeight = 32): HTMLImageElement {
  return {
    src,
    naturalWidth,
    naturalHeight,
  } as unknown as HTMLImageElement;
}

function stubCanvasByImagePixels(pixelMap: Map<string, Uint8ClampedArray>): void {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => {
    let lastDrawnSrc = '';
    return {
      clearRect: vi.fn(),
      drawImage: vi.fn((img: HTMLImageElement) => {
        lastDrawnSrc = img?.src ?? '';
      }),
      getImageData: vi.fn(() => ({
        data: pixelMap.get(lastDrawnSrc) ?? makeSolidPixels(0, 0, 0, 0),
      })),
    } as unknown as CanvasRenderingContext2D;
  });
}

function stubProbeImage(onSrc: (probe: any, src: string) => void): void {
  class MockImage {
    naturalWidth = 32;
    naturalHeight = 32;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    private _src = '';
    get src() {
      return this._src;
    }
    set src(value: string) {
      this._src = value;
      onSrc(this, value);
    }
  }
  vi.stubGlobal('Image', MockImage);
}

describe('site-icon-resolver', () => {
  let storageData: Record<string, unknown>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-30T08:00:00Z'));
    storageData = {};
    (chrome.storage.local.get as ReturnType<typeof vi.fn>).mockImplementation(
      async (key: string) => {
        return key in storageData ? { [key]: storageData[key] } : {};
      },
    );
    (chrome.storage.local.set as ReturnType<typeof vi.fn>).mockImplementation(
      async (patch: Record<string, unknown>) => {
        Object.assign(storageData, patch);
      },
    );
    (chrome.storage.local.remove as ReturnType<typeof vi.fn>).mockImplementation(
      async (key: string) => {
        delete storageData[key];
      },
    );
    (chrome.runtime.sendMessage as ReturnType<typeof vi.fn>).mockReset();
    setSiteIconProfileScope('default');
    invalidateSiteIconCache(true);
  });

  afterEach(() => {
    invalidateSiteIconCache(true);
    setSiteIconProfileScope('default');
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('normalizes domains, deduplicates in-flight fetches, and respects 7d hit / 6h miss TTLs', async () => {
    let resolveMsg!: (value: any) => void;
    (chrome.runtime.sendMessage as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveMsg = resolve;
        }),
    );

    const p1 = resolveSiteIcon('WWW.Example.COM');
    const p2 = resolveSiteIcon('example.com');
    await vi.waitFor(() => expect(chrome.runtime.sendMessage).toHaveBeenCalledTimes(1));
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({
      type: NativeMessageType.MANAGEMENT_OPERATION,
      payload: { action: 'site_icon_fetch', params: { domain: 'example.com' } },
    });

    resolveMsg({ ok: true, data: { dataUrl: 'data:image/png;base64,AAA' } });
    expect(await Promise.all([p1, p2])).toEqual([
      'data:image/png;base64,AAA',
      'data:image/png;base64,AAA',
    ]);
    expect(getCachedSiteIcon('www.example.com')).toBe('data:image/png;base64,AAA');

    // Cached hit avoids another management call for < 7 days
    vi.advanceTimersByTime(6 * 24 * 60 * 60 * 1000);
    expect(await resolveSiteIcon('example.com')).toBe('data:image/png;base64,AAA');
    expect(chrome.runtime.sendMessage).toHaveBeenCalledTimes(1);

    // After 7 days, hit expires and refetches; non-data:image URL is treated as miss (6h TTL)
    vi.advanceTimersByTime(2 * 24 * 60 * 60 * 1000);
    expect(getCachedSiteIcon('example.com')).toBeUndefined();
    (chrome.runtime.sendMessage as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: true,
      data: { dataUrl: 'https://unsafe.example/icon.png' },
    });
    expect(await resolveSiteIcon('example.com')).toBeUndefined();
    expect(chrome.runtime.sendMessage).toHaveBeenCalledTimes(2);

    // Within 6h miss TTL, does not refetch
    vi.advanceTimersByTime(5 * 60 * 60 * 1000);
    expect(await resolveSiteIcon('example.com')).toBeUndefined();
    expect(chrome.runtime.sendMessage).toHaveBeenCalledTimes(2);

    // Past 6h miss TTL, retries
    vi.advanceTimersByTime(2 * 60 * 60 * 1000);
    (chrome.runtime.sendMessage as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: true,
      data: { dataUrl: 'data:image/png;base64,BBB' },
    });
    expect(await resolveSiteIcon('example.com')).toBe('data:image/png;base64,BBB');
    expect(chrome.runtime.sendMessage).toHaveBeenCalledTimes(3);
  });

  it('evicts cached icons on domain_not_allowed / canvas_access_denied and drops late responses on revocation or profile switch', async () => {
    setSiteIconProfileScope('profile-a');
    (chrome.runtime.sendMessage as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: true,
      data: { dataUrl: 'data:image/png;base64,PROFA' },
    });
    expect(await resolveSiteIcon('alpha.test')).toBe('data:image/png;base64,PROFA');

    let resolveLate!: (value: any) => void;
    (chrome.runtime.sendMessage as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLate = resolve;
        }),
    );
    const pendingLate = resolveSiteIcon('beta.test');
    await vi.waitFor(() => expect(chrome.runtime.sendMessage).toHaveBeenCalledTimes(2));

    const genBefore = siteIconGeneration.value;
    setSiteIconProfileScope('profile-b');
    expect(siteIconGeneration.value).toBeGreaterThan(genBefore);
    expect(getCachedSiteIcon('alpha.test')).toBeUndefined();
    expect(getCachedSiteIcon('alpha.test', 'profile-a')).toBe('data:image/png;base64,PROFA');

    resolveLate({ ok: true, data: { dataUrl: 'data:image/png;base64,LATE' } });
    expect(await pendingLate).toBeUndefined();
    expect(getCachedSiteIcon('beta.test', 'profile-a')).toBeUndefined();
    expect(getCachedSiteIcon('beta.test', 'profile-b')).toBeUndefined();

    (chrome.runtime.sendMessage as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: false,
      code: 'domain_not_allowed',
    });
    expect(await resolveSiteIcon('restricted.test')).toBeUndefined();
    expect(getCachedSiteIcon('restricted.test')).toBeUndefined();

    (chrome.runtime.sendMessage as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: true,
      data: { dataUrl: 'data:image/png;base64,RESTORED' },
    });
    expect(await resolveSiteIcon('restricted.test')).toBe('data:image/png;base64,RESTORED');

    let resolveRevoked!: (value: any) => void;
    (chrome.runtime.sendMessage as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRevoked = resolve;
        }),
    );
    const revokedFetch = resolveSiteIcon('revoked.test');
    await vi.waitFor(() => expect(chrome.runtime.sendMessage).toHaveBeenCalledTimes(5));
    invalidateSiteIconCache(true);
    resolveRevoked({ ok: true, data: { dataUrl: 'data:image/png;base64,SHOULD_DROP' } });
    expect(await revokedFetch).toBeUndefined();
    expect(getCachedSiteIcon('revoked.test')).toBeUndefined();
    expect(chrome.storage.local.remove).toHaveBeenCalledWith('browserpawSiteIconCache');
  });

  it('ignores stale async storage hydration after invalidateSiteIconCache(true)', async () => {
    let resolveHydrate!: (value: Record<string, unknown>) => void;
    (chrome.storage.local.get as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveHydrate = resolve;
        }),
    );

    const firstCall = resolveSiteIcon('stale.test');
    invalidateSiteIconCache(true);
    resolveHydrate({
      browserpawSiteIconCache: {
        'default::stale.test': {
          dataUrl: 'data:image/png;base64,STALE_DISK',
          fetchedAt: Date.now(),
        },
      },
    });
    const result = await firstCall;
    expect(result).toBeUndefined();
    expect(chrome.runtime.sendMessage).not.toHaveBeenCalled();
    expect(getCachedSiteIcon('stale.test')).toBeUndefined();
  });

  it('drops hydration and makes zero site_icon_fetch calls when profile switches during hydration', async () => {
    let resolveHydrate!: (value: Record<string, unknown>) => void;
    (chrome.storage.local.get as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveHydrate = resolve;
        }),
    );

    const call = resolveSiteIcon('hydrate-switch.test');
    setSiteIconProfileScope('profile-next');
    resolveHydrate({
      browserpawSiteIconCache: {
        'default::hydrate-switch.test': {
          dataUrl: 'data:image/png;base64,OLD_PROFILE',
          fetchedAt: Date.now(),
        },
      },
    });
    expect(await call).toBeUndefined();
    expect(chrome.runtime.sendMessage).not.toHaveBeenCalled();
    expect(getCachedSiteIcon('hydrate-switch.test', 'default')).toBeUndefined();
    expect(getCachedSiteIcon('hydrate-switch.test', 'profile-next')).toBeUndefined();
  });

  it('evicts cached icons on canvas_access_denied and does not cache offline errors as 6h misses', async () => {
    (chrome.runtime.sendMessage as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: true,
      data: { dataUrl: 'data:image/png;base64,INITIAL' },
    });
    expect(await resolveSiteIcon('denied.test')).toBe('data:image/png;base64,INITIAL');

    // Expire hit so refetch hits canvas_access_denied and clears memory entry
    vi.advanceTimersByTime(8 * 24 * 60 * 60 * 1000);
    (chrome.runtime.sendMessage as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: false,
      code: 'canvas_access_denied',
    });
    expect(await resolveSiteIcon('denied.test')).toBeUndefined();
    expect(getCachedSiteIcon('denied.test')).toBeUndefined();

    // Offline / native_no_response returns undefined without caching a 6h miss
    (chrome.runtime.sendMessage as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: false,
      code: 'native_no_response',
    });
    expect(await resolveSiteIcon('offline.test')).toBeUndefined();

    (chrome.runtime.sendMessage as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: true,
      data: { dataUrl: 'data:image/png;base64,RECOVERED' },
    });
    expect(await resolveSiteIcon('offline.test')).toBe('data:image/png;base64,RECOVERED');
    expect(chrome.runtime.sendMessage).toHaveBeenCalledTimes(4);
  });
});

describe('site-color', () => {
  beforeEach(() => {
    setSiteColorProfileScope('default');
    clearSiteColorCache();
  });

  afterEach(() => {
    clearSiteColorCache();
    setSiteColorProfileScope('default');
    vi.restoreAllMocks();
  });

  it('filters neutral, overly dark, and overly bright pixels in rgbToHue and computes crisp hues', () => {
    expect(rgbToHue(128, 128, 128)).toBeUndefined();
    expect(rgbToHue(20, 10, 10)).toBeUndefined();
    expect(rgbToHue(250, 235, 235)).toBeUndefined();
    expect(rgbToHue(240, 40, 40)).toBe(0);
    expect(rgbToHue(30, 200, 30)).toBe(120);
    expect(rgbToHue(30, 120, 230)).toBe(213);
  });

  it('prioritizes sampled hue > brand exact > subdomain suffix > deterministic non-purple fallback', () => {
    expect(resolveSiteHue('www.xiaohongshu.com')).toBe(352);
    expect(resolveSiteHue('gist.github.com')).toBe(218);

    const fallback1 = resolveSiteHue('custom-intranet.example');
    const fallback2 = resolveSiteHue('custom-intranet.example');
    expect(fallback1).toBe(fallback2);
    expect([196, 168, 212, 24, 148, 350, 38, 182, 224, 12]).toContain(fallback1);

    const greenPixels = makeSolidPixels(20, 185, 95, 255);
    stubCanvasByImagePixels(new Map([['chrome-extension://test/icon', greenPixels]]));
    const revBefore = siteColorRevision.value;
    const sampled = sampleDominantHueFromImage(
      'custom-intranet.example',
      makeFakeImage('chrome-extension://test/icon'),
    );
    expect(sampled).toBe(144);
    expect(siteColorRevision.value).toBe(revBefore + 1);
    expect(resolveSiteHue('custom-intranet.example')).toBe(144);

    setSiteColorProfileScope('work-profile');
    expect(resolveSiteHue('custom-intranet.example')).toBe(fallback1);

    setSiteColorProfileScope('default');
    expect(resolveSiteHue('custom-intranet.example')).toBe(144);
    clearSiteColorCache('default');
    expect(resolveSiteHue('custom-intranet.example')).toBe(fallback1);
  });

  it('produces distinct high-contrast light and dark tints', () => {
    const light = resolveSiteTint('github.com', 'site', false);
    const dark = resolveSiteTint('github.com', 'site', true);
    expect(light.hue).toBe(218);
    expect(dark.hue).toBe(218);
    expect(light.accent).toBe('hsl(218 72% 44%)');
    expect(dark.accent).toBe('hsl(218 78% 66%)');
    expect(light.accent).not.toBe(dark.accent);
    expect(light.border).not.toBe(dark.border);
  });
});

describe('SiteIcon runtime behavior and contracts', () => {
  beforeEach(() => {
    resetDefaultFaviconSignatureForTests();
    (chrome.runtime.sendMessage as ReturnType<typeof vi.fn>).mockReset();
    (chrome.storage.local.get as ReturnType<typeof vi.fn>).mockResolvedValue({});
    (chrome.storage.local.set as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
    (chrome.storage.local.remove as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
    setSiteIconProfileScope('default');
    invalidateSiteIconCache(true);
    setSiteColorProfileScope('default');
    clearSiteColorCache();
  });

  afterEach(() => {
    resetDefaultFaviconSignatureForTests();
    invalidateSiteIconCache(true);
    clearSiteColorCache();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('uses local _favicon/ first and makes zero site_icon_fetch calls when a real local icon loads', async () => {
    const globePixels = makeSolidPixels(120, 120, 120, 255);
    const customPixels = makeSolidPixels(220, 45, 70, 255);
    const localUrl =
      'chrome-extension://test-extension-id/_favicon/?pageUrl=https%3A%2F%2Fdocs.example%2F&size=64';
    const probeUrl =
      'chrome-extension://test-extension-id/_favicon/?pageUrl=https%3A%2F%2Fbrowserpaw-missing-favicon.invalid%2F&size=64';

    stubCanvasByImagePixels(
      new Map([
        [localUrl, customPixels],
        [probeUrl, globePixels],
      ]),
    );
    stubProbeImage((probe) => queueMicrotask(() => probe.onload?.()));

    const scope = effectScope();
    const site = ref<SiteIconInput>({ name: 'Docs', domain: 'docs.example' });
    const state = scope.run(() => useSiteIcon(() => site.value))!;

    expect(state.src.value).toBe(localUrl);
    expect(chrome.runtime.sendMessage).not.toHaveBeenCalled();

    const img = makeFakeImage(localUrl);
    await state.onImageLoad({ target: img } as unknown as Event);

    expect(state.localMissing.value).toBe(false);
    expect(state.src.value).toBe(localUrl);
    expect(chrome.runtime.sendMessage).not.toHaveBeenCalled();
    expect(resolveSiteHue('docs.example')).toBe(348);

    scope.stop();
  });

  it('falls back to site_icon_fetch when local _favicon/ matches Chrome default globe or is transparent or errors', async () => {
    const globePixels = makeSolidPixels(118, 122, 126, 255);
    const localUrl =
      'chrome-extension://test-extension-id/_favicon/?pageUrl=https%3A%2F%2Fglobe.example%2F&size=64';
    const probeUrl =
      'chrome-extension://test-extension-id/_favicon/?pageUrl=https%3A%2F%2Fbrowserpaw-missing-favicon.invalid%2F&size=64';

    stubCanvasByImagePixels(
      new Map([
        [localUrl, globePixels],
        [probeUrl, globePixels],
      ]),
    );
    stubProbeImage((probe) => queueMicrotask(() => probe.onload?.()));
    (chrome.runtime.sendMessage as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: true,
      data: { dataUrl: 'data:image/png;base64,REMOTE_OK' },
    });

    const scope = effectScope();
    const site = ref<SiteIconInput>({ name: 'Globe', domain: 'globe.example' });
    const state = scope.run(() => useSiteIcon(() => site.value))!;

    expect(state.src.value).toBe(localUrl);
    await state.onImageLoad({ target: makeFakeImage(localUrl) } as unknown as Event);
    await vi.waitFor(() => expect(state.src.value).toBe('data:image/png;base64,REMOTE_OK'));
    expect(state.localMissing.value).toBe(true);
    expect(chrome.runtime.sendMessage).toHaveBeenCalledTimes(1);

    const blankUrl = 'chrome-extension://test-extension-id/_favicon/?blank=1';
    expect(await isMissingChromeFavicon(makeFakeImage(blankUrl))).toBe(true);

    (chrome.runtime.sendMessage as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: true,
      data: { dataUrl: 'data:image/png;base64,AFTER_ERR' },
    });
    site.value = { name: 'Err', domain: 'err.example' };
    await nextTick();
    state.onImageError();
    await vi.waitFor(() => expect(state.src.value).toBe('data:image/png;base64,AFTER_ERR'));

    scope.stop();
  });

  it('drops late fallback responses on policy revocation, profile switch, or component unmount', async () => {
    let resolveRemote!: (value: any) => void;
    (chrome.runtime.sendMessage as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRemote = resolve;
        }),
    );

    const scope = effectScope();
    const site = ref<SiteIconInput>({ name: 'Secret', domain: 'secret.example' });
    const state = scope.run(() => useSiteIcon(() => site.value))!;

    state.onImageError();
    await vi.waitFor(() => expect(chrome.runtime.sendMessage).toHaveBeenCalledTimes(1));

    invalidateSiteIconCache(true);
    await nextTick();
    resolveRemote({ ok: true, data: { dataUrl: 'data:image/png;base64,STALE_REVOKED' } });
    await Promise.resolve();
    await nextTick();

    expect(state.remoteDataUrl.value).toBeUndefined();
    expect(state.src.value).not.toBe('data:image/png;base64,STALE_REVOKED');

    let resolveAfterUnmount!: (value: any) => void;
    (chrome.runtime.sendMessage as ReturnType<typeof vi.fn>).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveAfterUnmount = resolve;
        }),
    );
    state.onImageError();
    await vi.waitFor(() => expect(chrome.runtime.sendMessage).toHaveBeenCalledTimes(2));
    scope.stop();
    resolveAfterUnmount({ ok: true, data: { dataUrl: 'data:image/png;base64,AFTER_UNMOUNT' } });
    await Promise.resolve();
    expect(state.remoteDataUrl.value).toBeUndefined();
  });

  it('wires SiteIcon.vue and useOptionsCenter.ts for cache invalidation across policy, profile, denial, and offline transitions', () => {
    const siteIconVue = fs.readFileSync(
      path.join(extensionRoot, 'entrypoints/options/components/SiteIcon.vue'),
      'utf8',
    );
    const optionsCenter = fs.readFileSync(
      path.join(extensionRoot, 'entrypoints/options/composables/useOptionsCenter.ts'),
      'utf8',
    );

    expect(siteIconVue).toContain("from '../site-icon-state'");
    expect(siteIconVue).toContain('useSiteIcon');
    expect(optionsCenter).toContain('setSiteIconProfileScope');
    expect(optionsCenter).toContain('setSiteColorProfileScope');
    expect(optionsCenter).toContain('invalidateSiteIconCache');
    expect(optionsCenter).toContain('clearSiteColorCache');
  });
});
