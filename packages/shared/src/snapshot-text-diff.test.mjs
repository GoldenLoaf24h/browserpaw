import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import test from 'node:test';

import {
  SNAPSHOT_DIFF_MAX_EDITS,
  SNAPSHOT_TEXT_MAX_BYTES,
  buildSnapshotTextDiff,
  countUnicodeChars,
  diffLines,
  formatUnifiedDiff,
  truncateTextToChars,
  truncateTextToBytes,
  utf8ByteLength,
} from '../dist/index.mjs';

test('diffLines produces minimal Myers edits and reconstructs target exactly', () => {
  const oldLines = ['a', 'b', 'c', 'd', 'e', 'f'];
  const newLines = ['a', 'b', 'x', 'd', 'y', 'e', 'f'];
  const res = diffLines(oldLines, newLines);
  assert.equal(res.overBudget, false);
  assert.equal(res.editCount, 3);

  const reconstructedOld = res.edits.filter((op) => op.type !== 'insert').map((op) => op.line);
  const reconstructedNew = res.edits.filter((op) => op.type !== 'delete').map((op) => op.line);
  assert.deepEqual(reconstructedOld, oldLines);
  assert.deepEqual(reconstructedNew, newLines);
});

test('diffLines aborts when exceeding maxEdits budget', () => {
  const oldLines = Array.from({ length: 40 }, (_, index) => `old-${index}`);
  const newLines = Array.from({ length: 40 }, (_, index) => `new-${index}`);
  const res = diffLines(oldLines, newLines, 10);
  assert.equal(res.overBudget, true);
  assert.equal(res.edits.length, 0);
});

test('formatUnifiedDiff emits hunks with @@ headers and context lines', () => {
  const oldLines = Array.from(
    { length: 20 },
    (_, index) => `[e${index + 1}] button "Item ${index + 1}"`,
  );
  const newLines = [...oldLines];
  newLines[10] = '[e11] button "Item 11 Updated"';
  const diff = diffLines(oldLines, newLines);
  const unified = formatUnifiedDiff(diff.edits, 2);
  assert.match(unified, /^@@ -9,5 \+9,5 @@/m);
  assert.ok(unified.includes('-[e11] button "Item 11"'));
  assert.ok(unified.includes('+[e11] button "Item 11 Updated"'));
  assert.ok(unified.includes(' [e9] button "Item 9"'));
  assert.ok(!unified.includes('[e1] button "Item 1"'));
});

test('buildSnapshotTextDiff returns diff when smaller than full text and falls back when larger', () => {
  const baseLines = Array.from(
    { length: 30 },
    (_, index) => `[e${index + 1}] link "Row ${index + 1}"`,
  );
  const smallEdit = [...baseLines];
  smallEdit[15] = '[e16] link "Row 16 Changed"';
  const compact = buildSnapshotTextDiff(baseLines.join('\n'), smallEdit.join('\n'));
  assert.equal(compact.meta.mode, 'diff');
  assert.equal(compact.meta.fallback, undefined);
  assert.ok(compact.meta.outputBytes < compact.meta.fullBytes);
  assert.ok(compact.text.includes('+[e16] link "Row 16 Changed"'));

  const shortOld = 'line1\nline2';
  const shortNew = 'lineA\nlineB';
  const fallback = buildSnapshotTextDiff(shortOld, shortNew);
  assert.equal(fallback.meta.mode, 'full');
  assert.equal(fallback.meta.fallback, 'diff-longer');
  assert.equal(fallback.text, shortNew);
});

test('buildSnapshotTextDiff handles no-baseline, unchanged, edit-budget, and 16KiB UTF-8 truncation', () => {
  assert.equal(SNAPSHOT_TEXT_MAX_BYTES, 16384);
  assert.equal(SNAPSHOT_DIFF_MAX_EDITS, 2048);

  const noBaseline = buildSnapshotTextDiff(null, 'hello\nworld');
  assert.equal(noBaseline.meta.mode, 'full');
  assert.equal(noBaseline.meta.fallback, 'no-baseline');

  const unchanged = buildSnapshotTextDiff('a\r\nb', 'a\nb');
  assert.equal(unchanged.meta.mode, 'unchanged');
  assert.equal(unchanged.text, '(unchanged)');

  const budgetFallback = buildSnapshotTextDiff('a\nb\nc\nd\ne', '1\n2\n3\n4\n5', { maxEdits: 2 });
  assert.equal(budgetFallback.meta.mode, 'full');
  assert.equal(budgetFallback.meta.fallback, 'edit-budget');

  const cjkAndEmoji = '中文测试🚀\n'.repeat(2500);
  const truncated = truncateTextToBytes(cjkAndEmoji, 512);
  assert.equal(truncated.truncated, true);
  assert.ok(truncated.bytes <= 512);
  assert.equal(utf8ByteLength(truncated.text), Buffer.byteLength(truncated.text, 'utf8'));
  assert.ok(!/[\uD800-\uDBFF]$/.test(truncated.text));
});

test('countUnicodeChars counts code points without splitting surrogate pairs', () => {
  assert.equal(countUnicodeChars('hello'), 5);
  assert.equal(countUnicodeChars('中文测试'), 4);
  assert.equal(countUnicodeChars('a🚀b'), 3);
  assert.equal(countUnicodeChars('🚀🚀'), 2);
});

test('truncateTextToChars truncates ASCII by characters and preserves short text', () => {
  assert.deepEqual(truncateTextToChars('hello', 10), {
    text: 'hello',
    truncated: false,
    chars: 5,
    bytes: 5,
  });

  const truncated = truncateTextToChars('abcdefghijklmnopqrstuvwxyz', 12, '...');
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.text, 'abcdefghi...');
  assert.equal(truncated.chars, 12);
  assert.equal(truncated.bytes, 12);
});

test('truncateTextToChars respects CJK character count instead of UTF-8 bytes', () => {
  const text = '中文测试内容'.repeat(20);
  const truncated = truncateTextToChars(text, 20);
  assert.equal(truncated.truncated, true);
  assert.ok(truncated.chars <= 20);
  assert.equal(countUnicodeChars(truncated.text), truncated.chars);
  assert.ok(truncated.bytes > truncated.chars);
  assert.ok(!/[\uD800-\uDBFF]$/.test(truncated.text));
});

test('truncateTextToChars counts emoji as one character and handles tiny limits', () => {
  const emoji = truncateTextToChars('🚀🚀🚀🚀🚀', 3, '...');
  assert.equal(emoji.text, '...');
  assert.equal(emoji.chars, 3);
  assert.equal(emoji.bytes, 3);

  const oneEmoji = truncateTextToChars('🚀🚀', 1, '...');
  assert.equal(oneEmoji.text, '🚀');
  assert.equal(oneEmoji.chars, 1);
  assert.equal(oneEmoji.bytes, 4);

  const zero = truncateTextToChars('🚀', 0, '...');
  assert.deepEqual(zero, { text: '', truncated: true, chars: 0, bytes: 0 });
});

test('truncateTextToChars prefers a newline break when it preserves at least half the body', () => {
  const text = 'alpha\nbeta\ngamma\ndelta\nepsilon';
  const truncated = truncateTextToChars(text, 16, '\n...');
  assert.equal(truncated.text, 'alpha\nbeta\n...');
  assert.ok(truncated.chars <= 16);
});
