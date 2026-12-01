import type { PageAsset } from 'chrome-mcp-shared';
import { scrubUrl } from '@/utils/url-sanitizer';

const MAX_SOURCE_LENGTH = 300;

export function describeAssetSource(
  source: string,
): Pick<PageAsset, 'src' | 'srcKind' | 'mimeType' | 'byteLength' | 'srcTruncated'> {
  const normalizedSource = source.trimStart();
  if (/^data:/i.test(normalizedSource)) {
    const separator = normalizedSource.indexOf(',');
    const mimeType =
      /^data:([\w!#$&^.+-]{1,64}\/[\w!#$&^.+-]{1,64})(?=[;,]|$)/i
        .exec(normalizedSource)?.[1]
        .toLowerCase() ?? 'text/plain';
    const isBase64 =
      separator >= 12 && /^;base64$/i.test(normalizedSource.slice(separator - 7, separator));
    const byteLength = /[^\p{ASCII}]/u.test(source)
      ? new TextEncoder().encode(source).byteLength
      : source.length;
    return {
      src: `data:${mimeType}${isBase64 ? ';base64' : ''},<omitted ${byteLength} source bytes>`,
      srcKind: 'data-uri',
      mimeType,
      byteLength,
      srcTruncated: true,
    };
  }

  const safeSource = scrubUrl(source);
  if (safeSource.length > MAX_SOURCE_LENGTH) {
    return {
      src: safeSource.slice(0, MAX_SOURCE_LENGTH - 1) + '…',
      srcKind: 'url',
      srcTruncated: true,
    };
  }
  return { src: safeSource, srcKind: 'url' };
}
