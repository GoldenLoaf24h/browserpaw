export interface EvaluationResultMeta {
  valueType: string;
  structuralTruncated: boolean;
  capsHit?: string[];
  unsupportedType?: string;
}

export function encodeEvaluationValue(value: unknown) {
  const caps = new Set<string>();
  const ancestors = new Set<object>();
  let unsupportedType: string | undefined;
  let valueType: string = typeof value;
  let nodesRemaining = 5000;
  let charactersRemaining = 512 * 1024;
  function unsupported(type: string) {
    unsupportedType ??= type;
  }
  function walk(input: unknown, depth: number, nested = false): unknown {
    if (--nodesRemaining < 0) {
      caps.add('nodes');
      return '[MaxNodes]';
    }
    if (depth < 0) {
      caps.add('depth');
      return '[MaxDepth]';
    }
    if (typeof input === 'string') {
      if (input.length > 10_000) caps.add('string');
      const length = Math.min(input.length, 10_000);
      if (length > charactersRemaining) caps.add('transport');
      const kept = Math.min(length, charactersRemaining);
      charactersRemaining -= kept;
      return input.length === kept ? input : input.slice(0, kept);
    }
    if (typeof input === 'bigint') return walk(`${input}n`, depth, true);
    if (typeof input === 'number' && !Number.isFinite(input)) {
      unsupported('non-finite number');
      return nested ? null : String(input);
    }
    if (typeof input === 'undefined') {
      if (nested) unsupported('undefined');
      return nested ? undefined : 'undefined';
    }
    if (typeof input === 'symbol' || typeof input === 'function') {
      unsupported(typeof input);
      return typeof input === 'symbol' ? '[Symbol]' : '[Function]';
    }
    if (input === null) {
      if (!nested) valueType = 'null';
      return input;
    }
    if (typeof input !== 'object') return input;
    if (ancestors.has(input)) {
      unsupported('circular reference');
      return '[Circular]';
    }
    ancestors.add(input);
    try {
      if (Array.isArray(input)) {
        if (!nested) valueType = 'array';
        const output: unknown[] = [];
        const length = Math.min(input.length, 200);
        if (length < input.length) caps.add('array');
        for (let index = 0; index < length && nodesRemaining >= 0; index++) {
          // Page scripts can intercept Array.prototype.push in the main world.
          output[index] = walk(input[index], depth - 1, true) ?? null;
        }
        return output;
      }
      const prototype = Object.getPrototypeOf(input);
      if (prototype && Object.getPrototypeOf(prototype) !== null) {
        const tag = Object.prototype.toString.call(input).slice(8, -1);
        const type = ['Map', 'Set', 'Date', 'RegExp', 'Error'].includes(tag)
          ? tag
          : typeof Node !== 'undefined' && input instanceof Node
            ? 'DOM node'
            : 'non-plain object';
        if (!nested) valueType = type;
        unsupported(type);
        if (type === 'Date') {
          const timestamp = Date.prototype.getTime.call(input);
          return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
        }
        return `[${type}]`;
      }
      const output: Record<string, unknown> = Object.create(null);
      const keys = Object.keys(input);
      if (keys.length > 200) caps.add('keys');
      for (const key of keys.slice(0, 200)) {
        if (nodesRemaining < 0) break;
        if (key.length > charactersRemaining) {
          caps.add('transport');
          break;
        }
        charactersRemaining -= key.length;
        const descriptor = Object.getOwnPropertyDescriptor(input, key);
        if (!descriptor || !('value' in descriptor)) {
          unsupported('accessor property');
          continue;
        }
        const property = walk(descriptor.value, depth - 1, true);
        if (property !== undefined) output[key] = property;
      }
      return output;
    } catch {
      unsupported('unreadable object');
      return '[Unreadable object]';
    } finally {
      ancestors.delete(input);
    }
  }
  const encoded = walk(value, 6);
  const resultMeta: EvaluationResultMeta = { valueType, structuralTruncated: caps.size > 0 };
  if (caps.size) resultMeta.capsHit = Array.from(caps);
  if (unsupportedType) resultMeta.unsupportedType = unsupportedType;
  return {
    __browserpawEvaluationValue: 1,
    value: encoded,
    resultMeta,
  };
}

export function decodeEvaluationValue(value: unknown): {
  value: unknown;
  meta?: EvaluationResultMeta;
} {
  if (
    value &&
    typeof value === 'object' &&
    '__browserpawEvaluationValue' in value &&
    value.__browserpawEvaluationValue === 1 &&
    'resultMeta' in value &&
    value.resultMeta &&
    typeof value.resultMeta === 'object' &&
    'value' in value
  ) {
    return { value: value.value, meta: value.resultMeta as EvaluationResultMeta };
  }
  return { value };
}
