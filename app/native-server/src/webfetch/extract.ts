import { Readability } from '@mozilla/readability';
import {
  SNAPSHOT_TEXT_MAX_BYTES,
  countUnicodeChars,
  truncateTextToBytes,
  truncateTextToChars,
  utf8ByteLength,
} from 'chrome-mcp-shared';
import TurndownService from 'turndown';

export type WebfetchFormat = 'markdown' | 'text' | 'html';
export type WebfetchTier =
  'readability' | 'semantic-fallback' | 'raw' | 'direct' | 'unsupported' | 'none';

export interface ExtractWebContentInput {
  html: string;
  url: string;
  contentType: string;
  format?: WebfetchFormat;
  raw?: boolean;
  maxBytes?: number;
  maxChars?: number;
}

export interface WebContentExtraction {
  title?: string;
  byline?: string;
  excerpt?: string;
  siteName?: string;
  content: string;
  format: WebfetchFormat;
  tier: WebfetchTier;
  rawBytes: number;
  extractedBytes: number;
  outputBytes: number;
  outputChars: number;
  truncated: boolean;
  textLength: number;
  unsupportedReason?: string;
}

const REMOVED_SELECTORS = [
  'script',
  'style',
  'noscript',
  'svg',
  'iframe',
  'template',
  'nav',
  'header',
  'footer',
  'aside',
  '[role="navigation"]',
  '[role="banner"]',
  '[role="contentinfo"]',
];

type ParseHTML = typeof import('linkedom').parseHTML;
let parseHTMLImpl: ParseHTML | undefined;

export function parseHTML(html: string): ReturnType<ParseHTML> {
  parseHTMLImpl ??= (require('linkedom') as typeof import('linkedom')).parseHTML;
  return parseHTMLImpl(html);
}

function normalizedContentType(contentType: string): string {
  return contentType.split(';', 1)[0].trim().toLowerCase();
}

function normalizeText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function normalizeMarkdown(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const output: string[] = [];
  let fence = '';
  for (const line of lines) {
    if (fence) {
      output.push(line);
      if (line.trim() === fence) fence = '';
      continue;
    }
    const trimmed = line.trimEnd();
    fence = trimmed.match(/^(`{3,})/)?.[1] ?? '';
    if (trimmed || output.at(-1)) output.push(trimmed);
  }
  return output.join('\n').trim();
}

function roughBodyTextLength(html: string): number {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim().length;
}

function cleanDocument(document: Document): void {
  for (const selector of REMOVED_SELECTORS) {
    for (const element of Array.from(document.querySelectorAll(selector))) element.remove();
  }
}

export function resolveDocumentBase(document: Document, url: string): string {
  const href = document.querySelector('base[href]')?.getAttribute('href');
  if (!href) return url;
  const resolved = URL.parse(href, url);
  return resolved &&
    ['http:', 'https:'].includes(resolved.protocol) &&
    !resolved.username &&
    !resolved.password
    ? resolved.href
    : url;
}

function parseDocument(html: string, url: string): Document {
  const parsed = parseHTML(html);
  const document = parsed.document as Document & {
    documentURI?: string;
    URL?: string;
  };
  try {
    document.documentURI = url;
    document.URL = url;
  } catch {
    // linkedom documents are best-effort; Readability also handles a missing base URI.
  }
  const base = resolveDocumentBase(document, url);
  for (const element of Array.from(document.querySelectorAll('a[href], img[src], img[data-src]'))) {
    const attribute = element.localName === 'a' ? 'href' : 'src';
    const source = element.getAttribute(attribute)?.trim();
    const raw =
      attribute === 'src' && (!source || source.startsWith('data:'))
        ? element.getAttribute('data-src')?.trim()
        : source;
    element.removeAttribute('data-src');
    element.removeAttribute(attribute);
    if (!raw) continue;
    try {
      const target = new URL(raw, base);
      if (['https:', 'http:'].includes(target.protocol) && !target.username && !target.password) {
        element.setAttribute(attribute, target.href);
      }
    } catch {
      continue;
    }
  }
  return document;
}

function titleOf(document: Document): string | undefined {
  const title = document.querySelector('title')?.textContent?.trim();
  return title || undefined;
}

function markdownConverter(): TurndownService {
  const converter = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
  });
  converter.remove(['script', 'style', 'noscript']);
  converter.addRule('preformatted', {
    filter: 'pre',
    replacement: (_, node) => {
      const code = (node.textContent ?? '').replace(/\n$/, '');
      const language =
        (node.querySelector('code') ?? node).className?.match(
          /(?:^|\s)language-([\w+#.-]+)/,
        )?.[1] ?? '';
      let length = 3;
      for (const match of code.matchAll(/`{3,}/g)) length = Math.max(length, match[0].length + 1);
      const fence = '`'.repeat(length);
      return '\n\n' + fence + language + '\n' + code + '\n' + fence + '\n\n';
    },
  });
  const cells = new WeakMap<Element, string>();
  converter.addRule('tableCell', {
    filter: ['th', 'td', 'caption'],
    replacement: (content, node) => {
      cells.set(
        node,
        content
          .trim()
          .replace(/\s*\n+\s*/g, '<br>')
          .replace(/(?<!\\)\|/g, '\\|'),
      );
      return ' ' + content.trim() + ' ';
    },
  });
  converter.addRule('dataTable', {
    filter: 'table',
    replacement: (content, node) => {
      const rows = Array.from(node.querySelectorAll('tr'));
      const width = rows[0]?.children.length ?? 0;
      if (
        !width ||
        node.querySelector('table, [rowspan], [colspan]') ||
        rows.some((row) => row.children.length !== width)
      ) {
        return '\n\n' + content.trim() + '\n\n';
      }
      const lines = rows.map(
        (row) =>
          '| ' + Array.from(row.children, (cell) => cells.get(cell) ?? '').join(' | ') + ' |',
      );
      if (!rows[0].querySelector('th')) lines.unshift('|' + '  |'.repeat(width));
      lines.splice(1, 0, '|' + ' --- |'.repeat(width));
      const caption = node.querySelector('caption');
      if (caption && cells.has(caption)) lines.unshift(cells.get(caption)!, '');
      return '\n\n' + lines.join('\n') + '\n\n';
    },
  });
  return converter;
}

function trimOptional(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed || undefined;
}

function finalize(
  content: string,
  rawBytes: number,
  textLength: number,
  input: ExtractWebContentInput,
  tier: WebfetchTier,
  metadata: Partial<WebContentExtraction> = {},
): WebContentExtraction {
  const maxBytes =
    typeof input.maxBytes === 'number' && Number.isFinite(input.maxBytes) && input.maxBytes > 0
      ? Math.floor(input.maxBytes)
      : undefined;
  const maxChars =
    typeof input.maxChars === 'number' && Number.isFinite(input.maxChars) && input.maxChars > 0
      ? Math.floor(input.maxChars)
      : undefined;

  let output = content;
  let truncated = false;
  if (maxChars !== undefined) {
    const charResult = truncateTextToChars(output, maxChars);
    output = charResult.text;
    truncated = charResult.truncated;
  }
  if (maxBytes !== undefined) {
    const byteResult = truncateTextToBytes(output, maxBytes);
    output = byteResult.text;
    truncated = truncated || byteResult.truncated;
  } else if (maxChars === undefined) {
    const defaultResult = truncateTextToBytes(output, SNAPSHOT_TEXT_MAX_BYTES);
    output = defaultResult.text;
    truncated = defaultResult.truncated;
  }

  const outputBytes = utf8ByteLength(output);
  return {
    ...metadata,
    content: output,
    format: input.format ?? 'markdown',
    tier,
    rawBytes,
    extractedBytes: truncated ? utf8ByteLength(content) : outputBytes,
    outputBytes,
    outputChars: countUnicodeChars(output),
    truncated,
    textLength,
  };
}

function directContent(
  content: string,
  input: ExtractWebContentInput,
  sourceBytes: number,
  tier: WebfetchTier = 'direct',
): WebContentExtraction {
  return finalize(content, sourceBytes, content.length, input, tier);
}

function unsupportedContent(
  contentType: string,
  input: ExtractWebContentInput,
  sourceBytes: number,
): WebContentExtraction {
  const reason = `Unsupported binary content type "${contentType}". Use browser navigation if the resource must be rendered or downloaded.`;
  return finalize('', sourceBytes, 0, input, 'unsupported', {
    unsupportedReason: reason,
  });
}

function extractReadability(
  html: string,
  url: string,
  input: ExtractWebContentInput,
  bodyTextLength: number,
  sourceBytes: number,
): WebContentExtraction | undefined {
  let article: ReturnType<Readability['parse']>;
  const document = parseDocument(html, url);
  try {
    article = new Readability(document).parse();
  } catch {
    return undefined;
  }
  if (!article?.content) return undefined;

  const articleText = normalizeText(article.textContent ?? '');
  const meaningful =
    articleText.length >= 160 ||
    (bodyTextLength > 0 && articleText.length >= Math.ceil(bodyTextLength * 0.6));
  if (!meaningful) return undefined;

  const content =
    input.format === 'text'
      ? articleText
      : normalizeMarkdown(markdownConverter().turndown(article.content));
  if (!content) return undefined;

  return finalize(content, sourceBytes, articleText.length, input, 'readability', {
    title: trimOptional(article.title) ?? titleOf(document),
    byline: trimOptional(article.byline),
    excerpt: trimOptional(article.excerpt),
    siteName: trimOptional(article.siteName),
  });
}

function extractSemantic(
  html: string,
  url: string,
  input: ExtractWebContentInput,
  sourceBytes: number,
): WebContentExtraction {
  const document = parseDocument(html, url);
  const title = titleOf(document);
  cleanDocument(document);
  const candidate =
    document.querySelector('article, main, [role="main"]') ??
    document.body ??
    document.documentElement;
  const rawText = normalizeText(candidate?.textContent ?? '');
  const markup = candidate?.innerHTML ?? '';
  const content =
    input.format === 'text'
      ? rawText
      : markup.trim()
        ? normalizeMarkdown(markdownConverter().turndown(markup))
        : '';
  return finalize(content, sourceBytes, rawText.length, input, 'semantic-fallback', {
    title,
  });
}

export function extractWebContent(input: ExtractWebContentInput): WebContentExtraction {
  const decoded = input.html;
  const contentType = normalizedContentType(input.contentType) || 'text/html';
  const sourceBytes = utf8ByteLength(decoded);
  const format = input.format ?? 'markdown';

  if (input.raw) {
    return finalize(decoded, sourceBytes, decoded.length, { ...input, format }, 'raw');
  }

  if (
    format === 'html' &&
    (contentType === 'text/html' || contentType === 'application/xhtml+xml')
  ) {
    return finalize(decoded, sourceBytes, decoded.length, input, 'raw');
  }

  if (contentType === 'application/json' || contentType.endsWith('+json')) {
    let content = decoded;
    try {
      content = JSON.stringify(JSON.parse(decoded), null, 2);
    } catch {
      // Invalid JSON still has useful text, so return it unchanged.
    }
    return directContent(content, input, sourceBytes);
  }

  if (
    contentType === 'text/markdown' ||
    contentType === 'text/plain' ||
    (contentType.startsWith('text/') && contentType !== 'text/html')
  ) {
    return directContent(decoded, input, sourceBytes);
  }

  if (contentType !== 'text/html' && contentType !== 'application/xhtml+xml') {
    return unsupportedContent(contentType, input, sourceBytes);
  }

  const bodyTextLength = roughBodyTextLength(decoded);
  const readability = extractReadability(decoded, input.url, input, bodyTextLength, sourceBytes);
  if (readability) return readability;
  return extractSemantic(decoded, input.url, input, sourceBytes);
}
