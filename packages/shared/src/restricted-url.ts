const CLOUD_METADATA_IPV4_HOSTS = new Set([
  '169.254.169.254',
  '169.254.169.253',
  '169.254.170.2',
  '169.254.170.23',
  '169.254.0.2',
  '100.100.100.200',
]);

const CLOUD_METADATA_HOSTNAMES = new Set([
  'instance-data',
  'instance-data.ec2.internal',
  'metadata.google.internal',
  'metadata.goog',
  'metadata.internal',
]);

const CLOUD_METADATA_HOSTNAME_SUFFIXES = [
  '.metadata.google.internal',
  '.metadata.goog',
  '.metadata.internal',
];

const CHROMIUM_ERROR_PAGE_URL = /^[a-z][a-z0-9+.-]*-error:\/\/chromewebdata(?:[/:?#]|$)/i;

const LOCAL_HOSTNAME_SUFFIXES = [
  '.localhost',
  '.local',
  '.localdomain',
  '.internal',
  '.lan',
  '.home.arpa',
  '.home',
  '.corp',
  '.intranet',
  '.private',
];

export function parseIpv4Octets(host: string): number[] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
    octets.push(value);
  }
  return octets;
}

export function parseIpv6Groups(rawHost: string): number[] | null {
  const withoutZone = rawHost.split('%')[0];
  if (!withoutZone.includes(':')) return null;
  const halves = withoutZone.split('::');
  if (halves.length > 2) return null;

  const parseSide = (segment: string): number[] | null => {
    if (!segment) return [];
    const tokens = segment.split(':');
    const groups: number[] = [];
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index];
      if (token.includes('.')) {
        if (index !== tokens.length - 1) return null;
        const octets = parseIpv4Octets(token);
        if (!octets) return null;
        groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(token)) return null;
        groups.push(parseInt(token, 16));
      }
    }
    return groups;
  };

  const left = parseSide(halves[0]);
  if (!left) return null;
  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseSide(halves[1]);
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function ipv4FromHighLow(highWord: number, lowWord: number): string {
  return [(highWord >>> 8) & 0xff, highWord & 0xff, (lowWord >>> 8) & 0xff, lowWord & 0xff].join(
    '.',
  );
}

function extractEmbeddedIpv4FromIpv6(groups: number[]): number[] | null {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  const isIpv4Mapped = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff;
  const isIpv4Translated =
    g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0;
  const isIpv4Compatible =
    g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && (g6 !== 0 || g7 > 1);
  const isNat64 = g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;
  if (isIpv4Mapped || isIpv4Translated || isIpv4Compatible || isNat64) {
    return [(g6 >>> 8) & 0xff, g6 & 0xff, (g7 >>> 8) & 0xff, g7 & 0xff];
  }
  if (g0 === 0x2002) {
    return [(g1 >>> 8) & 0xff, g1 & 0xff, (g2 >>> 8) & 0xff, g2 & 0xff];
  }
  return null;
}

function isCloudMetadataIpv6(groups: number[]): boolean {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  if (
    g0 === 0xfd00 &&
    g1 === 0x0ec2 &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0 &&
    g6 === 0 &&
    g7 === 0x0254
  ) {
    return true;
  }
  const embedded = extractEmbeddedIpv4FromIpv6(groups);
  if (embedded) {
    return CLOUD_METADATA_IPV4_HOSTS.has(embedded.join('.'));
  }
  return false;
}

export function isCloudMetadataUrl(url: string | undefined | null): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url.trim());
    const host = parsed.hostname
      .toLowerCase()
      .replace(/^\[|\]$/g, '')
      .replace(/\.+$/, '');
    if (!host) return false;
    if (CLOUD_METADATA_IPV4_HOSTS.has(host) || CLOUD_METADATA_HOSTNAMES.has(host)) {
      return true;
    }
    if (CLOUD_METADATA_HOSTNAME_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
      return true;
    }
    const ipv6Groups = parseIpv6Groups(host);
    if (ipv6Groups) {
      return isCloudMetadataIpv6(ipv6Groups);
    }
    return false;
  } catch {
    return false;
  }
}

export interface PrivateIpCheckOptions {
  /**
   * Allow RFC 2544 benchmark range (198.18.0.0/15), commonly used by local TUN
   * proxies (Clash/Mihomo/Surge/sing-box) as synthetic Fake-IP mappings for
   * public hostnames. Keep false for literal IP URLs and local hostnames.
   */
  allowBenchmarkRange?: boolean;
}

export function isBenchmarkOrFakeIpv4(octets: readonly number[]): boolean {
  return octets.length === 4 && octets[0] === 198 && (octets[1] === 18 || octets[1] === 19);
}

export function isBenchmarkOrFakeIp(rawIp: string | undefined | null): boolean {
  if (!rawIp) return false;
  const normalized = rawIp
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (!normalized) return false;
  const ipv4 = parseIpv4Octets(normalized);
  if (ipv4) return isBenchmarkOrFakeIpv4(ipv4);
  const groups = parseIpv6Groups(normalized);
  if (!groups) return false;
  const embedded = extractEmbeddedIpv4FromIpv6(groups);
  return embedded ? isBenchmarkOrFakeIpv4(embedded) : false;
}

function isNumericIpv4Hostname(hostname: string): boolean {
  const parts = hostname.split('.');
  if (parts.length === 0 || parts.length > 4) return false;
  return parts.every((part) => {
    if (!part) return false;
    if (/^0x[0-9a-f]+$/i.test(part)) return true;
    if (/^0[0-7]+$/.test(part)) return true;
    return /^\d+$/.test(part);
  });
}

export interface PublicHostnameFakeIpOptions {
  strictBenchmarkIp?: boolean;
}

/**
 * Returns true only for hostnames that are plausibly public DNS names. Local
 * suffixes and every literal IPv4 form (including integer, hex, octal, dotted
 * shorthand, and IPv6) are rejected so RFC 2544 Fake-IP allowances can never
 * be applied to a literal address or local-only target.
 */
export function isPublicHostnameForFakeIp(
  hostname: string,
  options?: PublicHostnameFakeIpOptions,
): boolean {
  if (options?.strictBenchmarkIp) {
    return false;
  }
  if (typeof hostname !== 'string') return false;
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (!normalized || normalized.startsWith('.')) return false;
  if (normalized.includes(':')) return false;
  if (isNumericIpv4Hostname(normalized)) return false;
  if (!normalized.includes('.')) return false;
  return !LOCAL_HOSTNAME_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

export function isPrivateOrLoopbackIpv4(
  octets: readonly number[],
  options?: PrivateIpCheckOptions,
): boolean {
  if (octets.length !== 4) return false;
  const [first, second, third] = octets;
  if (first === 0) return true;
  if (first === 10) return true;
  if (first === 100 && second >= 64 && second <= 127) return true;
  if (first === 127) return true;
  if (first === 169 && second === 254) return true;
  if (first === 172 && second >= 16 && second <= 31) return true;
  if (first === 192 && second === 0 && (third === 0 || third === 2)) return true;
  if (first === 192 && second === 168) return true;
  if (!options?.allowBenchmarkRange && first === 198 && (second === 18 || second === 19)) {
    return true;
  }
  if (first === 198 && second === 51 && third === 100) return true;
  if (first === 203 && second === 0 && third === 113) return true;
  if (first >= 224) return true;
  return false;
}

export function isPrivateOrLoopbackIp(
  rawIp: string | undefined | null,
  options?: PrivateIpCheckOptions,
): boolean {
  if (!rawIp) return false;
  const normalized = rawIp
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (!normalized) return false;
  const ipv4 = parseIpv4Octets(normalized);
  if (ipv4) {
    return isPrivateOrLoopbackIpv4(ipv4, options);
  }
  if (!normalized.includes(':')) return false;
  const groups = parseIpv6Groups(normalized);
  if (!groups) return true;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  const isUnspecified =
    g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 0;
  const isLoopback =
    g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1;
  if (isUnspecified || isLoopback) return true;
  // IPv4-compatible ::/96 (deprecated) is a common SSRF bypass form; block it entirely.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true;
  // IPv4-translated ::ffff:0:0/96.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return true;
  // NAT64 well-known prefix 64:ff9b::/96 and local-use 64:ff9b:1::/48.
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true;
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 1) return true;
  // Site-local unicast fec0::/10 (deprecated).
  if ((g0 & 0xffc0) === 0xfec0) return true;
  if ((g0 & 0xfe00) === 0xfc00) return true;
  if ((g0 & 0xffc0) === 0xfe80) return true;
  // Discard-only 100::/64.
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
  // Teredo 2001:0::/32 and documentation 2001:db8::/32.
  if (g0 === 0x2001 && g1 === 0x0000) return true;
  if (g0 === 0x2001 && g1 === 0x0db8) return true;
  if ((g0 & 0xff00) === 0xff00) return true;
  const embedded = extractEmbeddedIpv4FromIpv6(groups);
  if (embedded) {
    return isPrivateOrLoopbackIpv4(embedded, options);
  }
  return CLOUD_METADATA_IPV4_HOSTS.has(ipv4FromHighLow(g6, g7)) && isCloudMetadataIpv6(groups);
}

export function isChromiumErrorPageUrl(url: string | undefined | null): boolean {
  return typeof url === 'string' && CHROMIUM_ERROR_PAGE_URL.test(url.trim());
}

export function isErrorPageInjectionError(error: unknown): boolean {
  if (!error) return false;
  const message = error instanceof Error ? error.message : String(error);
  return /is showing error page/i.test(message);
}

export function errorPageInjectionErrorMessage(url: string | undefined | null): string {
  return (
    'Chrome is showing an error page for this tab. Reload or navigate to a working page before retrying: ' +
    (url || 'unknown URL')
  );
}

export function isRestrictedChromeUrl(url: string | undefined | null): boolean {
  if (!url) return false;
  const lowerUrl = url.trim().toLowerCase();
  return (
    isChromiumErrorPageUrl(lowerUrl) ||
    lowerUrl.startsWith('chrome://') ||
    lowerUrl.startsWith('edge://') ||
    lowerUrl.startsWith('devtools://') ||
    lowerUrl.startsWith('chrome-extension://') ||
    lowerUrl.startsWith('view-source:') ||
    lowerUrl.startsWith('https://chrome.google.com/webstore') ||
    lowerUrl.startsWith('https://chromewebstore.google.com') ||
    lowerUrl.startsWith('https://microsoftedge.microsoft.com/') ||
    isCloudMetadataUrl(lowerUrl)
  );
}

export function restrictedUrlErrorMessage(url: string | undefined | null): string {
  if (isChromiumErrorPageUrl(url)) {
    return errorPageInjectionErrorMessage(url);
  }
  if (isCloudMetadataUrl(url)) {
    return (
      'Security Restriction: Navigation or requests to cloud instance metadata service (' +
      (url || 'unknown URL') +
      ') are strictly forbidden.'
    );
  }
  return (
    'Cannot operate on this browser internal page or web store page due to security restrictions: ' +
    (url || 'unknown URL')
  );
}
