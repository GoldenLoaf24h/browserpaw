export type AntiBotCode = 'BROWSER_FALLBACK' | 'RATE_LIMITED';

export interface AntiBotDetection {
  blocked: boolean;
  vendor?: string;
  code?: AntiBotCode;
  reason?: string;
}

export interface AntiBotInput {
  status: number;
  headers: Record<string, string>;
  html: string;
  title?: string;
  textLength?: number;
}

export interface JsShellEscalation {
  isJsShell: boolean;
  reason?: string;
}

function headerValue(headers: Record<string, string>, name: string): string {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return value;
  }
  return '';
}

function roughTextLength(html: string): number {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim().length;
}

function challengeReason(vendor: string): AntiBotDetection {
  return {
    blocked: true,
    vendor,
    code: 'BROWSER_FALLBACK',
    reason: `${vendor} bot challenge detected; use browser navigation to complete verification.`,
  };
}

export function detectAntiBotChallenge(input: AntiBotInput): AntiBotDetection {
  const html = input.html ?? '';
  const lower = html.toLowerCase();
  const status = input.status;
  const blockedStatus = status === 403 || status === 429 || status === 503;
  const textLength = input.textLength ?? roughTextLength(html);
  const tinyChallengePage = html.length < 15 * 1024;
  const server = headerValue(input.headers, 'server').toLowerCase();
  const cfMitigated = headerValue(input.headers, 'cf-mitigated').toLowerCase();
  const cfRay = headerValue(input.headers, 'cf-ray');
  const cloudflareSignature = [
    'just a moment...',
    'cf-browser-verification',
    '/cdn-cgi/challenge-platform',
    'challenge-error-text',
    'cf-turnstile',
    'attention required! | cloudflare',
  ].some((marker) => lower.includes(marker));

  if (
    blockedStatus &&
    (cfMitigated.includes('challenge') ||
      ((server.includes('cloudflare') || Boolean(cfRay)) && cloudflareSignature))
  ) {
    return challengeReason('Cloudflare');
  }

  const datadomeSignature = [
    'captcha-delivery.com',
    'geo.captcha-delivery.com',
    'datadome',
    'dd_cookie_test',
  ].some((marker) => lower.includes(marker));
  if (
    Boolean(headerValue(input.headers, 'x-datadome')) &&
    datadomeSignature &&
    (blockedStatus || tinyChallengePage)
  ) {
    return challengeReason('DataDome');
  }

  const perimeterSignature = ['_pxcaptcha', 'px-captcha', 'perimeterx', '_pxhd'].some((marker) =>
    lower.includes(marker),
  );
  if (perimeterSignature && (blockedStatus || tinyChallengePage)) {
    return challengeReason('PerimeterX');
  }

  if (
    blockedStatus &&
    (lower.includes('_abck') || headerValue(input.headers, 'cookie').includes('_abck')) &&
    /access denied/i.test(html)
  ) {
    return challengeReason('Akamai Bot Manager');
  }

  const captchaInterstitial = [
    'hcaptcha.com',
    'h-captcha',
    'recaptcha/api.js',
    'g-recaptcha',
    'recaptcha challenge',
  ].some((marker) => lower.includes(marker));
  if (captchaInterstitial && (blockedStatus || tinyChallengePage) && textLength < 400) {
    return challengeReason('CAPTCHA');
  }

  if (status === 429) {
    return {
      blocked: true,
      code: 'RATE_LIMITED',
      reason: 'HTTP 429 Too Many Requests',
    };
  }

  return { blocked: false };
}

export function detectJsShellEscalation(input: {
  html: string;
  extractedTextLength: number;
  contentType: string;
}): JsShellEscalation {
  const contentType = input.contentType.split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'text/html' && contentType !== 'application/xhtml+xml') {
    return { isJsShell: false };
  }
  const sparseHydration =
    input.extractedTextLength < 1200 &&
    input.html.length >= 100_000 &&
    input.extractedTextLength * 100 < input.html.length &&
    /(?:__NEXT_DATA__|self\.__next_f|data-astro-cid|<astro-island\b|<script\b[^>]*type=["']module["']|data-reactroot|__NUXT__)/i.test(
      input.html,
    );
  if (sparseHydration && !/<table\b/i.test(input.html)) {
    return {
      isJsShell: true,
      reason:
        'Sparse text in a large hydrated page; render in a browser to check for missing dynamic content.',
    };
  }
  if (input.extractedTextLength >= 200 || input.html.length < 400) {
    return { isJsShell: false };
  }

  const noscript = input.html.match(/<noscript\b[^>]*>([\s\S]*?)<\/noscript>/gi)?.join(' ') ?? '';
  if (
    /enable\s+javascript|requires\s+javascript|javascript\s+is\s+(?:disabled|required)|run\s+javascript/i.test(
      noscript,
    )
  ) {
    return {
      isJsShell: true,
      reason:
        'HTTP response contains a JavaScript-required shell; browser rendering is needed for dynamic content.',
    };
  }

  const mountPattern = /<div\b[^>]*\bid=["'](?:root|app|__next|svelte)["'][^>]*>/gi;
  let emptyMount = false;
  for (let match = mountPattern.exec(input.html); match; match = mountPattern.exec(input.html)) {
    const start = (match.index ?? 0) + match[0].length;
    const closing = input.html.toLowerCase().indexOf('</div>', start);
    if (closing >= 0 && input.html.slice(start, closing).trim().length === 0) {
      emptyMount = true;
      break;
    }
  }
  const hasModuleScript = /<script\b[^>]*type=["']module["']/i.test(input.html);
  if (emptyMount && (hasModuleScript || /<script\b/i.test(input.html))) {
    return {
      isJsShell: true,
      reason: 'HTTP response contains an empty application mount point and client-side scripts.',
    };
  }

  const scriptPattern = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let scriptCount = 0;
  let scriptBytes = 0;
  for (let match = scriptPattern.exec(input.html); match; match = scriptPattern.exec(input.html)) {
    scriptCount++;
    scriptBytes += match[0].length;
  }
  if (scriptCount >= 8 || scriptBytes / Math.max(1, input.html.length) >= 0.25) {
    return {
      isJsShell: true,
      reason: 'HTTP response is script-heavy with too little server-rendered text.',
    };
  }

  return { isJsShell: false };
}
