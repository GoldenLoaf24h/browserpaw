const SNIFF_BYTES = 2048;

function attributeValue(tag: string, name: string): string | undefined {
  const pattern = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'/>]+))`, 'i');
  const match = pattern.exec(tag);
  const value = (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').trim();
  return value || undefined;
}

function charsetParameter(value: string): string | undefined {
  const match = /(?:^|;)\s*charset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^;\s]*))/i.exec(value);
  const label = (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').trim();
  return label || undefined;
}

function validateCharset(label: string): string {
  try {
    return new TextDecoder(label, { fatal: false }).encoding;
  } catch {
    return 'utf-8';
  }
}

function sniffMarkupCharset(body: Uint8Array): string | undefined {
  const snippet = Buffer.from(body.subarray(0, SNIFF_BYTES)).toString('latin1');
  const metaTags = snippet.match(/<meta\b[^>]*>/gi) ?? [];
  for (const tag of metaTags) {
    const direct = attributeValue(tag, 'charset');
    if (direct) return direct;

    const httpEquiv = attributeValue(tag, 'http-equiv');
    if (httpEquiv?.toLowerCase() !== 'content-type') continue;
    const content = attributeValue(tag, 'content');
    const fromContent = content ? charsetParameter(content) : undefined;
    if (fromContent) return fromContent;
  }

  const xml = /<\?xml\b[^>]*\bencoding\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'?>]+))/i.exec(snippet);
  const xmlEncoding = (xml?.[1] ?? xml?.[2] ?? xml?.[3] ?? '').trim();
  return xmlEncoding || undefined;
}

function isMarkupContentType(contentType: string): boolean {
  const mime = contentType.split(';', 1)[0].trim().toLowerCase();
  return (
    !mime ||
    mime === 'text/html' ||
    mime === 'application/xhtml+xml' ||
    mime === 'application/xml' ||
    mime === 'text/xml' ||
    mime.endsWith('+xml')
  );
}

export function detectCharset(body: Uint8Array, contentType: string): string {
  if (body.length >= 3 && body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf) {
    return 'utf-8';
  }
  if (body.length >= 2 && body[0] === 0xff && body[1] === 0xfe) {
    return 'utf-16le';
  }
  if (body.length >= 2 && body[0] === 0xfe && body[1] === 0xff) {
    return 'utf-16be';
  }

  const headerCharset = charsetParameter(contentType);
  if (headerCharset) return validateCharset(headerCharset);

  if (isMarkupContentType(contentType)) {
    const markupCharset = sniffMarkupCharset(body);
    if (markupCharset) return validateCharset(markupCharset);
  }

  return 'utf-8';
}

export function decodeResponseBody(
  body: Uint8Array,
  contentType: string,
): { text: string; charset: string } {
  const charset = detectCharset(body, contentType);
  return {
    text: new TextDecoder(charset, { fatal: false }).decode(body),
    charset,
  };
}
