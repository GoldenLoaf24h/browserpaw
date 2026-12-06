/**
 * Console filtering helpers shared by the snapshot and persistent-buffer
 * console tools. Kept separate to avoid duplicating the level/pattern
 * semantics between `console.ts` and `console-buffer.ts`.
 */

export function isErrorLevel(level?: string): boolean {
  const normalized = (level || '').toLowerCase();
  return normalized === 'error' || normalized === 'assert';
}

export function matchesPattern(pattern: RegExp, text: string): boolean {
  pattern.lastIndex = 0;
  return pattern.test(text);
}
