import { computed, onScopeDispose, ref, watch } from 'vue';
import type { PluginSite } from './plugin-sites';
import { getCachedSiteIcon, resolveSiteIcon, siteIconGeneration } from './site-icon-resolver';
import { sampleDominantHueFromImage } from './site-color';

export type SiteIconInput = Pick<PluginSite, 'name' | 'domain'> &
  Partial<Pick<PluginSite, 'icon' | 'plugins'>>;

export const INLINE_BRAND_ICONS = new Set([
  'youtube',
  'linkedin',
  'google-maps',
  'douban',
  'v2ex',
  'hacker-news',
  'mdn',
  'arxiv',
]);

let defaultFaviconSignaturePromise: Promise<Uint8ClampedArray | null> | undefined;

export function resetDefaultFaviconSignatureForTests(): void {
  defaultFaviconSignaturePromise = undefined;
}

export function sampleIconPixels(img: HTMLImageElement): Uint8ClampedArray | null {
  if (!img.naturalWidth || !img.naturalHeight) return null;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 16;
    canvas.height = 16;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.clearRect(0, 0, 16, 16);
    ctx.drawImage(img, 0, 0, 16, 16);
    return ctx.getImageData(0, 0, 16, 16).data;
  } catch {
    return null;
  }
}

export function loadDefaultFaviconSignature(): Promise<Uint8ClampedArray | null> {
  if (defaultFaviconSignaturePromise) return defaultFaviconSignaturePromise;
  if (typeof Image === 'undefined' || !chrome.runtime?.id) {
    defaultFaviconSignaturePromise = Promise.resolve(null);
    return defaultFaviconSignaturePromise;
  }
  defaultFaviconSignaturePromise = new Promise((resolve) => {
    const probe = new Image();
    const timer = setTimeout(() => resolve(null), 1500);
    probe.onload = () => {
      clearTimeout(timer);
      resolve(sampleIconPixels(probe));
    };
    probe.onerror = () => {
      clearTimeout(timer);
      resolve(null);
    };
    try {
      const url = new URL(chrome.runtime.getURL('_favicon/'));
      url.searchParams.set('pageUrl', 'https://browserpaw-missing-favicon.invalid/');
      url.searchParams.set('size', '64');
      probe.src = url.href;
    } catch {
      clearTimeout(timer);
      resolve(null);
    }
  });
  return defaultFaviconSignaturePromise;
}

export async function isMissingChromeFavicon(img: HTMLImageElement): Promise<boolean> {
  const pixels = sampleIconPixels(img);
  if (!pixels) return false;
  let opaquePixels = 0;
  for (let i = 3; i < pixels.length; i += 4) {
    if (pixels[i] > 16) opaquePixels += 1;
  }
  if (opaquePixels === 0) return true;
  const baseline = await loadDefaultFaviconSignature();
  if (!baseline || baseline.length !== pixels.length) return false;
  let totalDiff = 0;
  for (let i = 0; i < pixels.length; i += 1) {
    totalDiff += Math.abs(pixels[i] - baseline[i]);
  }
  return totalDiff / pixels.length < 4;
}

export function useSiteIcon(getSite: () => SiteIconInput) {
  const failed = ref(new Set<string>());
  const remoteDataUrl = ref<string | undefined>(undefined);
  const localMissing = ref(false);
  let requestSeq = 0;

  const inlineBrand = computed(() => {
    const icon = getSite().icon;
    return icon && INLINE_BRAND_ICONS.has(icon) ? icon : '';
  });

  const localFaviconSrc = computed(() => {
    const site = getSite();
    if (inlineBrand.value || site.icon || !site.domain || !chrome.runtime?.id) return '';
    const favicon = new URL(chrome.runtime.getURL('_favicon/'));
    favicon.searchParams.set('pageUrl', `https://${site.domain}/`);
    favicon.searchParams.set('size', '64');
    return favicon.href;
  });

  async function fetchRemoteFallback(domain: string, seq: number): Promise<void> {
    const cached = getCachedSiteIcon(domain);
    if (cached) {
      if (seq === requestSeq) remoteDataUrl.value = cached;
      return;
    }
    const fetched = await resolveSiteIcon(domain);
    if (seq !== requestSeq) return;
    if (fetched) {
      remoteDataUrl.value = fetched;
    }
  }

  watch(
    [() => getSite().icon, () => getSite().domain, () => siteIconGeneration.value],
    ([icon, domain]) => {
      requestSeq += 1;
      const seq = requestSeq;
      failed.value.clear();
      localMissing.value = false;
      remoteDataUrl.value = undefined;
      if (icon || !domain) {
        return;
      }
      if (!localFaviconSrc.value) {
        localMissing.value = true;
        void fetchRemoteFallback(domain, seq);
      }
    },
    { immediate: true },
  );

  onScopeDispose(() => {
    requestSeq += 1;
  });

  const src = computed(() => {
    const site = getSite();
    if (inlineBrand.value) return '';
    if (site.icon) return `/images/sites/${site.icon}.png`;
    if (!localMissing.value && localFaviconSrc.value && !failed.value.has(localFaviconSrc.value)) {
      return localFaviconSrc.value;
    }
    if (remoteDataUrl.value && !failed.value.has(remoteDataUrl.value)) return remoteDataUrl.value;
    return '';
  });

  async function onImageLoad(event: Event): Promise<void> {
    const target = event.target as HTMLImageElement | null;
    const domain = getSite().domain;
    if (!target || !domain) return;
    const currentSrc = src.value;
    if (currentSrc && currentSrc === localFaviconSrc.value && !remoteDataUrl.value) {
      const seq = requestSeq;
      const missing = await isMissingChromeFavicon(target);
      if (seq !== requestSeq) return;
      if (missing) {
        localMissing.value = true;
        failed.value.add(currentSrc);
        void fetchRemoteFallback(domain, seq);
        return;
      }
    }
    sampleDominantHueFromImage(domain, target);
  }

  function onImageError(): void {
    const currentSrc = src.value;
    if (currentSrc) failed.value.add(currentSrc);
    const domain = getSite().domain;
    if (currentSrc && currentSrc === localFaviconSrc.value && !localMissing.value && domain) {
      localMissing.value = true;
      void fetchRemoteFallback(domain, requestSeq);
    }
  }

  const monogram = computed(() => {
    const site = getSite();
    const label = (site.name || site.domain || '').trim();
    if (!label) return '';
    return label.slice(0, 2).toUpperCase();
  });

  return {
    inlineBrand,
    localFaviconSrc,
    remoteDataUrl,
    localMissing,
    failed,
    src,
    monogram,
    onImageLoad,
    onImageError,
  };
}
