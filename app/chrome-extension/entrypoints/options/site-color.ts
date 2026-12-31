import { ref } from 'vue';

export interface SiteTintTokens {
  hue: number;
  accent: string;
  accentSoft: string;
  halo: string;
  border: string;
}

const BRAND_HUES: Record<string, number> = {
  'xiaohongshu.com': 352,
  'xhslink.com': 352,
  'github.com': 218,
  'gitlab.com': 18,
  'x.com': 206,
  'twitter.com': 206,
  'reddit.com': 16,
  'youtube.com': 2,
  'bilibili.com': 198,
  'zhihu.com': 214,
  'douban.com': 138,
  'v2ex.com': 215,
  'arxiv.org': 4,
  'npmjs.com': 358,
  'developer.mozilla.org': 210,
  'news.ycombinator.com': 24,
  'linkedin.com': 211,
  'google.com': 217,
  'maps.google.com': 142,
  'docs.python.org': 208,
  'wikipedia.org': 215,
  'openai.com': 168,
};

const sampledHues = new Map<string, number>();
let activeColorProfileScope = 'default';
export const siteColorRevision = ref(0);

function scopedDomainKey(domain?: string, profileScope = activeColorProfileScope): string {
  const key = normalizeDomainKey(domain);
  return key ? `${profileScope}::${key}` : '';
}

export function setSiteColorProfileScope(profileScope?: string): void {
  const next = profileScope?.trim() || 'default';
  if (next === activeColorProfileScope) return;
  activeColorProfileScope = next;
  siteColorRevision.value += 1;
}

export function clearSiteColorCache(profileScope?: string): void {
  if (profileScope) {
    const prefix = `${profileScope.trim() || 'default'}::`;
    for (const key of sampledHues.keys()) {
      if (key.startsWith(prefix)) sampledHues.delete(key);
    }
  } else {
    sampledHues.clear();
  }
  siteColorRevision.value += 1;
}

function normalizeDomainKey(domain?: string): string {
  return (domain ?? '')
    .trim()
    .toLowerCase()
    .replace(/^www\./, '');
}

function hashHue(seed: string): number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const palette = [196, 168, 212, 24, 148, 350, 38, 182, 224, 12];
  return palette[Math.abs(hash) % palette.length];
}

export function rgbToHue(r: number, g: number, b: number): number | undefined {
  const nr = r / 255;
  const ng = g / 255;
  const nb = b / 255;
  const max = Math.max(nr, ng, nb);
  const min = Math.min(nr, ng, nb);
  const delta = max - min;
  if (delta < 0.14) return undefined;
  if (max < 0.16 || min > 0.9) return undefined;
  let hue = 0;
  if (max === nr) hue = ((ng - nb) / delta) % 6;
  else if (max === ng) hue = (nb - nr) / delta + 2;
  else hue = (nr - ng) / delta + 4;
  const degrees = Math.round(hue * 60);
  return degrees < 0 ? degrees + 360 : degrees;
}

export function sampleDominantHueFromImage(
  domain: string,
  img: HTMLImageElement,
  profileScope = activeColorProfileScope,
): number | undefined {
  const key = normalizeDomainKey(domain);
  if (!key || !img.naturalWidth || !img.naturalHeight) return undefined;
  const scopedKey = scopedDomainKey(key, profileScope);
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 16;
    canvas.height = 16;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return undefined;
    ctx.drawImage(img, 0, 0, 16, 16);
    const { data } = ctx.getImageData(0, 0, 16, 16);
    const buckets = new Map<number, number>();
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 96) continue;
      const hue = rgbToHue(data[i], data[i + 1], data[i + 2]);
      if (hue === undefined) continue;
      const bucket = Math.round(hue / 12) * 12;
      buckets.set(bucket, (buckets.get(bucket) ?? 0) + 1);
    }
    let bestBucket: number | undefined;
    let bestWeight = 0;
    for (const [bucket, weight] of buckets.entries()) {
      if (weight > bestWeight) {
        bestWeight = weight;
        bestBucket = bucket;
      }
    }
    if (bestBucket !== undefined) {
      const clamped = bestBucket % 360;
      if (sampledHues.get(scopedKey) !== clamped) {
        sampledHues.set(scopedKey, clamped);
        siteColorRevision.value += 1;
      }
      return clamped;
    }
  } catch {
    // Cross-origin or headless canvas fallback.
  }
  return undefined;
}

export function resolveSiteHue(domain?: string, fallbackSeed = 'site'): number {
  void siteColorRevision.value;
  const key = normalizeDomainKey(domain);
  if (key) {
    const sampled = sampledHues.get(scopedDomainKey(key));
    if (sampled !== undefined) return sampled;
    if (BRAND_HUES[key] !== undefined) return BRAND_HUES[key];
    for (const [known, hue] of Object.entries(BRAND_HUES)) {
      if (key.endsWith(`.${known}`)) return hue;
    }
    return hashHue(key);
  }
  return hashHue(fallbackSeed);
}

export function resolveSiteTint(
  domain?: string,
  fallbackSeed = 'site',
  dark = false,
): SiteTintTokens {
  const hue = resolveSiteHue(domain, fallbackSeed);
  return dark
    ? {
        hue,
        accent: `hsl(${hue} 78% 66%)`,
        accentSoft: `hsla(${hue}, 78%, 62%, 0.16)`,
        halo: `hsla(${hue}, 82%, 62%, 0.22)`,
        border: `hsla(${hue}, 72%, 64%, 0.34)`,
      }
    : {
        hue,
        accent: `hsl(${hue} 72% 44%)`,
        accentSoft: `hsla(${hue}, 78%, 48%, 0.11)`,
        halo: `hsla(${hue}, 80%, 50%, 0.18)`,
        border: `hsla(${hue}, 68%, 46%, 0.28)`,
      };
}
