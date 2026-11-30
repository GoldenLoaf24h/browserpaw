import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const extensionRoot = (() => {
  try {
    return fileURLToPath(new URL('..', import.meta.url));
  } catch {
    return path.resolve(process.cwd());
  }
})();
const SKIP_DIRS = new Set(['node_modules', '.output', '.wxt', 'dist', 'tests', 'inject-scripts']);

function walkSourceFiles(dir: string, output: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walkSourceFiles(path.join(dir, entry.name), output);
      continue;
    }
    if (/\.(ts|tsx|vue)$/.test(entry.name)) output.push(path.join(dir, entry.name));
  }
  return output;
}

function splitTopLevelArgs(source: string, openParenIndex: number): string[] {
  const args: string[] = [];
  let current = '';
  let depth = 0;
  let quote: string | null = null;
  let escaped = false;
  for (let index = openParenIndex; index < source.length; index++) {
    const char = source[index];
    if (quote) {
      current += char;
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      current += char;
      continue;
    }
    if (char === '(' || char === '[' || char === '{') {
      depth++;
      if (depth > 1) current += char;
      continue;
    }
    if (char === ')' || char === ']' || char === '}') {
      depth--;
      if (depth === 0) {
        if (current.trim()) args.push(current.trim());
        break;
      }
      current += char;
      continue;
    }
    if (char === ',' && depth === 1) {
      args.push(current.trim());
      current = '';
      continue;
    }
    current += char;
  }
  return args;
}

function collectCalledEntrypoints(source: string): string[] {
  const names: string[] = [];
  let searchFrom = 0;
  while (true) {
    const callIndex = source.indexOf('executeInPage', searchFrom);
    if (callIndex === -1) break;
    let cursor = callIndex + 'executeInPage'.length;
    while (cursor < source.length && /\s/.test(source[cursor])) cursor++;
    if (source[cursor] === '<') {
      let depth = 0;
      while (cursor < source.length) {
        if (source[cursor] === '<') depth++;
        else if (source[cursor] === '>') {
          depth--;
          if (depth === 0) {
            cursor++;
            break;
          }
        }
        cursor++;
      }
    }
    while (cursor < source.length && /\s/.test(source[cursor])) cursor++;
    if (source[cursor] !== '(') {
      searchFrom = callIndex + 1;
      continue;
    }
    const secondArg = splitTopLevelArgs(source, cursor)[1];
    const literal = secondArg?.match(/^(['"`])([A-Za-z0-9_$]+)\1$/);
    if (literal) names.push(literal[2]);
    searchFrom = callIndex + 1;
  }
  return names;
}

function registeredEntrypoints(source: string): Set<string> {
  const start = source.lastIndexOf('__MCP_INPAGE__ = {');
  expect(start).toBeGreaterThanOrEqual(0);
  const end = source.indexOf('\n  };', start);
  expect(end).toBeGreaterThan(start);
  const body = source.slice(start, end);
  const registered = new Set<string>();
  for (const line of body.split('\n')) {
    const match = line.match(/^\s+([A-Za-z_$][\w$]*)\s*[:,]/);
    if (match) registered.add(match[1]);
  }
  return registered;
}

describe('in-page engine registration', () => {
  it('registers every entrypoint used by executeInPage call sites', () => {
    const engineSource = readFileSync(
      path.join(extensionRoot, 'entrypoints/inpage-engine.ts'),
      'utf8',
    );
    const registered = registeredEntrypoints(engineSource);
    const called = new Set<string>();
    for (const file of walkSourceFiles(extensionRoot)) {
      for (const name of collectCalledEntrypoints(readFileSync(file, 'utf8'))) {
        called.add(name);
      }
    }

    const missing = [...called].filter((name) => !registered.has(name)).sort();
    expect(missing).toEqual([]);
    expect(registered.has('inPageCheckCaptcha')).toBe(true);
    expect(registered.has('inPageRenderHighlights')).toBe(true);
  });

  it('derives the engine version from the build instead of a hand-edited date', () => {
    const engineSource = readFileSync(
      path.join(extensionRoot, 'entrypoints/inpage-engine.ts'),
      'utf8',
    );
    expect(engineSource).toContain('__BROWSERPAW_INPAGE_ENGINE_VERSION__');
    expect(engineSource).not.toMatch(/const\s+ENGINE_VERSION\s*=\s*'\d{4}-\d{2}-\d{2}\.\d+'/);
  });
});
