import type { CallToolResult, ParsedCommand } from 'chrome-mcp-shared';

const diagnosticCommands = new Set([
  'network show',
  'network stop',
  'network list',
  'cookies list',
  'storage get',
]);
const hidden = '<redacted>';
const sensitiveKey =
  /authorization|cookie|token|password|passphrase|secret|credential|apikey|session(id|key|value)|sessid|phpsessid|jsessionid|session|jwt|csrf|xsrf|qrimage|qrbase64|qrpayload|qrbounds/i;

const networkUrlCommands = new Set(['network list', 'network stop', 'network show']);
const networkUrlFields = new Set([
  'url',
  'taburl',
  'tabtitle',
  'frameurl',
  'documenturl',
  'initiator',
  'redirecturl',
  'referer',
  'referrer',
  'origin',
  'contentlocation',
  'location',
  'refresh',
]);

// Matches an opening tag whose attribute values may legitimately contain `>`
// inside quotes, so a `>` in a quoted value must not terminate the tag early.
const HTML_TAG =
  /<([a-zA-Z][\w:-]*)((?:\s+[^\s=/>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)(\s*)(\/?)>/g;
const HTML_ATTRIBUTE = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
const HTML_ATTRIBUTE_VALUE = /([\w:-]+)(\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)/g;

function isSensitive(key: string) {
  const normalized = key.replace(/[^a-z\d]/gi, '');
  return (
    (sensitiveKey.test(normalized) || /^auth$/i.test(normalized)) &&
    !/^cookies$|cookie(name|count)$/i.test(normalized)
  );
}

function isNetworkUrlField(command: string, key: string) {
  if (!networkUrlCommands.has(command)) return false;
  return networkUrlFields.has(key.replace(/[^a-z\d]/gi, '').toLowerCase());
}

function redactSemicolonPairs(text: string): string {
  const pattern = text.includes(';')
    ? /(^|;\s*)([A-Za-z0-9_.~+-]+)=([^;\s]*)/gm
    : /(^|;\s*)([A-Za-z0-9_.~+-]+)=([^;\s&]*)/gm;
  return text.replace(pattern, (whole, prefix: string, key: string) => {
    try {
      return isSensitive(decodeURIComponent(key)) ? `${prefix}${key}=${hidden}` : whole;
    } catch {
      return `${prefix}${key}=${hidden}`;
    }
  });
}

function redactHtmlAttributes(text: string): string {
  return text.replace(
    HTML_TAG,
    (whole, tagName: string, attributes: string, trailing: string, selfClosing: string) => {
      if (!attributes) return whole;
      let sensitive = false;
      let passwordInput = false;
      const lowerTag = tagName.toLowerCase();
      for (const match of attributes.matchAll(HTML_ATTRIBUTE)) {
        const name = match[1].toLowerCase();
        const value = match[2] ?? match[3] ?? match[4] ?? '';
        if ((name === 'name' || name === 'id' || name === 'key') && isSensitive(value)) {
          sensitive = true;
          break;
        }
        if (lowerTag === 'input') {
          if (name === 'type' && /^password$/i.test(value)) passwordInput = true;
          else if (name === 'autocomplete' && /^(?:current-password|new-password)$/i.test(value))
            passwordInput = true;
        }
      }
      if (!sensitive && !passwordInput) return whole;
      const secretAttribute = lowerTag === 'meta' ? /^(?:content|value)$/i : /^value$/i;
      const redacted = attributes.replace(
        HTML_ATTRIBUTE_VALUE,
        (attribute, name: string, separator: string) =>
          secretAttribute.test(name) ? `${name}${separator}"${hidden}"` : attribute,
      );
      return `<${tagName}${redacted}${trailing}${selfClosing}>`;
    },
  );
}

function redactText(text: string, redactAllQueryValues = false) {
  const redacted = text
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z\d._~+/=-]+/gi, hidden)
    .replace(/\beyJ[A-Za-z\d_-]+\.[A-Za-z\d_-]+\.[A-Za-z\d_-]+\b/g, hidden)
    .replace(/"(qrImageDataUrl|qrImage|qrBase64|qrPayload)"\s*:\s*"[^"]*"/gi, `"$1":"${hidden}"`)
    .replace(/data:image\/(?:png|jpeg|webp);base64,[A-Za-z\d+/=]{24,}/gi, hidden)
    .replace(/([?&])([^#=&?\s]{1,128})=([^#&\s]*)/g, (whole, prefix, key) => {
      try {
        return redactAllQueryValues || isSensitive(decodeURIComponent(key))
          ? prefix + key + '=' + hidden
          : whole;
      } catch {
        return prefix + key + '=' + hidden;
      }
    })
    .replace(/(https?:\/\/)[^/?#\s]+@/gi, '$1' + hidden + '@');
  return redactSemicolonPairs(redactHtmlAttributes(redacted)).replace(
    /^(\s*(?:authorization|proxy-authorization|cookie|set-cookie)\s*:\s*).+$/gim,
    '$1' + hidden,
  );
}

function redactValue(value: unknown, command: string): unknown {
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, command));
  if (!value || typeof value !== 'object') return value;
  const fields = value as Record<string, unknown>;
  const label = fields.name ?? fields.key;
  return Object.fromEntries(
    Object.entries(fields).map(([key, item]) => {
      const fieldIsSensitive =
        isSensitive(key) ||
        (key === 'value' &&
          typeof label === 'string' &&
          (command === 'cookies list' || isSensitive(label)));
      if (fieldIsSensitive && item != null) return [key, hidden];
      if (isNetworkUrlField(command, key) && typeof item === 'string')
        return [key, redactText(item, true)];
      if (
        (/^(?:request|response)Body$/i.test(key) ||
          (command === 'storage get' && key === 'value')) &&
        typeof item === 'string'
      )
        return [key, redactBody(item, command)];
      return [key, redactValue(item, command)];
    }),
  );
}

function redactBody(text: string, command: string) {
  try {
    const parsed: unknown = JSON.parse(text);
    const safe = redactValue(parsed, command);
    return JSON.stringify(parsed) === JSON.stringify(safe) ? text : JSON.stringify(safe);
  } catch {
    const safe = new URLSearchParams(text);
    if (/^[^=\s&]+=[^&]*(?:&[^=\s&]+=[^&]*)*$/.test(text) && [...safe.keys()].some(isSensitive)) {
      for (const key of [...safe.keys()]) if (isSensitive(key)) safe.set(key, hidden);
      return safe.toString();
    }
    return redactText(text);
  }
}

function redactObject(data: Record<string, unknown>, command: string, bytes?: number) {
  const sanitized = redactValue(data, command) as Record<string, unknown>;
  const file = sanitized.file;
  if (bytes !== undefined && file && typeof file === 'object') sanitized.file = { ...file, bytes };
  return { ...sanitized, redacted: true };
}

export function isDiagnosticCommand(command: ParsedCommand) {
  return diagnosticCommands.has(command.name);
}

export function redactDiagnosticText(text: string) {
  return redactText(text);
}

export function protectDiagnosticResult(
  command: ParsedCommand,
  result: CallToolResult,
  forDisk = false,
): CallToolResult {
  if (!isDiagnosticCommand(command) || (!forDisk && command.options.reveal === true)) return result;
  let bytes: number | undefined;
  const resources = result.content.map((block) => {
    if (block.type !== 'resource') return block;
    const resource = block.resource;
    if (typeof resource.blob === 'string') {
      const body = redactBody(Buffer.from(resource.blob, 'base64').toString('utf8'), command.name);
      bytes = Buffer.byteLength(body);
      return { ...block, resource: { ...resource, blob: Buffer.from(body).toString('base64') } };
    }
    if (typeof resource.text === 'string')
      return { ...block, resource: { ...resource, text: redactBody(resource.text, command.name) } };
    return block;
  });
  return {
    ...result,
    content: resources.map((block) => {
      if (block.type !== 'text') return block;
      try {
        const data: unknown = JSON.parse(block.text);
        if (data && typeof data === 'object' && !Array.isArray(data))
          return {
            ...block,
            text: JSON.stringify(
              redactObject(data as Record<string, unknown>, command.name, bytes),
            ),
          };
      } catch {
        return { ...block, text: redactText(block.text) };
      }
      return { ...block, text: redactText(block.text) };
    }),
    ...(result.structuredContent
      ? { structuredContent: redactObject(result.structuredContent, command.name, bytes) }
      : {}),
  };
}
