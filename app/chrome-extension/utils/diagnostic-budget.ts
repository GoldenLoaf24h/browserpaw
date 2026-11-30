const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

export function utf8Bytes(value: string): number {
  return encoder.encode(value).byteLength;
}

export function truncateDiagnosticText(value: string, maxBytes: number): string {
  if (value.length * 3 <= maxBytes) return value;
  const prefix = new Uint8Array(maxBytes);
  const { read, written } = encoder.encodeInto(value, prefix);
  return read === value.length ? value : decoder.decode(prefix.subarray(0, written));
}

export function diagnosticJsonWithinBudget(value: unknown, maxBytes: number): string | undefined {
  let minimumSize = 0;
  try {
    const json = JSON.stringify(value, (key, field: unknown) => {
      minimumSize += key.length + (typeof field === 'string' ? field.length : 0);
      minimumSize += 1;
      if (minimumSize > maxBytes) throw new RangeError('Diagnostic byte budget exceeded.');
      return field;
    });
    return json && utf8Bytes(json) <= maxBytes ? json : undefined;
  } catch {
    return undefined;
  }
}
