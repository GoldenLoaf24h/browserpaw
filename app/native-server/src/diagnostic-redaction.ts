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
  /authorization|cookie|token|password|passphrase|secret|credential|apikey|session(id|key|value)|jwt|csrf|xsrf/i;

function isSensitive(key: string) {
  const normalized = key.replace(/[^a-z\d]/gi, '');
  return (
    (sensitiveKey.test(normalized) || /^auth$/i.test(normalized)) &&
    !/^cookies$|cookie(name|count)$/i.test(normalized)
  );
}

function redactText(text: string, redactAllQueryValues = false) {
  return text
    .replace(/\b(?:Bearer|Basic)\s+[A-Za-z\d._~+/=-]+/gi, hidden)
    .replace(/\beyJ[A-Za-z\d_-]+\.[A-Za-z\d_-]+\.[A-Za-z\d_-]+\b/g, hidden)
    .replace(/([?&])([^#=&\s]+)=([^#&\s]*)/g, (whole, prefix, key) => {
      try {
        return redactAllQueryValues || isSensitive(decodeURIComponent(key))
          ? prefix + key + '=' + hidden
          : whole;
      } catch {
        return prefix + key + '=' + hidden;
      }
    })
    .replace(/(https?:\/\/)[^/?#\s]+@/gi, '$1' + hidden + '@')
    .replace(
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
      if (command === 'network list' && key === 'url' && typeof item === 'string')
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
