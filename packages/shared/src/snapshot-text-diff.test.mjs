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
  summarizeRefShiftPairs,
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

test('buildSnapshotTextDiff detects full-page ref reindexing with compact shift ranges', () => {
  const oldLines = Array.from(
    { length: 40 },
    (_, index) => `[${index + 1}] link "Article ${index + 1}"`,
  );
  const newLines = [
    '[1] button "Dismiss cookie banner"',
    ...oldLines.map((_line, index) => `[${index + 2}] link "Article ${index + 1}"`),
  ];
  const diff = buildSnapshotTextDiff(oldLines.join('\n'), newLines.join('\n'));
  assert.equal(diff.meta.mode, 'diff');
  assert.equal(diff.meta.reindexedLines, 40);
  assert.equal(diff.meta.addedLines, 1);
  assert.equal(diff.meta.removedLines, 0);
  assert.ok(
    diff.text.startsWith('# reindexed: 40 unchanged lines shifted refs ([1..40]->[2..41] +1)'),
  );
  assert.ok(diff.text.includes('+[1] button "Dismiss cookie banner"'));
  assert.ok(diff.meta.outputBytes < diff.meta.fullBytes * 0.2);
});

test('buildSnapshotTextDiff collapses partial tail ref shifts even when raw diff fits below full size', () => {
  const oldLines = Array.from(
    { length: 50 },
    (_, index) => `[e${index + 1}] button "Row ${index + 1}"`,
  );
  const newLines = [
    ...oldLines.slice(0, 40),
    '[e41] alert "Validation failed"',
    ...oldLines.slice(40).map((_, offset) => `[e${42 + offset}] button "Row ${41 + offset}"`),
  ];
  const diff = buildSnapshotTextDiff(oldLines.join('\n'), newLines.join('\n'));
  assert.equal(diff.meta.mode, 'diff');
  assert.equal(diff.meta.reindexedLines, 10);
  assert.equal(diff.meta.addedLines, 1);
  assert.ok(diff.text.includes('([e41..e50]->[e42..e51] +1)'));
  assert.ok(diff.text.includes('+[e41] alert "Validation failed"'));
});

test('buildSnapshotTextDiff notes uniform shift across non-contiguous viewport refs', () => {
  const refNums = [2, 7, 14, 21, 33, 45, 58, 72, 85, 99, 112, 128];
  const oldLines = refNums.map((num, idx) => `[${num}] button "Action Item Number ${idx + 1}"`);
  const newLines = [
    '[1] banner "Updated"',
    ...refNums.map((num, idx) => `[${num + 1}] button "Action Item Number ${idx + 1}"`),
  ];
  const diff = buildSnapshotTextDiff(oldLines.join('\n'), newLines.join('\n'));
  assert.equal(diff.meta.mode, 'diff');
  assert.equal(diff.meta.reindexedLines, 12);
  assert.ok(diff.text.includes('+9 more, all +1'));
  assert.ok(diff.text.includes('+[1] banner "Updated"'));
});

test('buildSnapshotTextDiff collapses shifted table internal refs while preserving real table moves', () => {
  const oldLines = [
    '[10] table "Orders"',
    '[11] columnheader "Item" table-ref=10 row-ref=11 row=1 column=1',
    '[12] columnheader "Price" table-ref=10 row-ref=11 row=1 column=2',
    ...Array.from(
      { length: 20 },
      (_, idx) =>
        `[${13 + idx}] cell "Row ${idx + 1}" table-ref=10 row-ref=${13 + idx} row=${idx + 2} column=1 headerRefs="11 12"`,
    ),
  ];
  const shiftedNewLines = [
    '[1] alert "Saved successfully"',
    '[11] table "Orders"',
    '[12] columnheader "Item" table-ref=11 row-ref=12 row=1 column=1',
    '[13] columnheader "Price" table-ref=11 row-ref=12 row=1 column=2',
    ...Array.from(
      { length: 20 },
      (_, idx) =>
        `[${14 + idx}] cell "Row ${idx + 1}" table-ref=11 row-ref=${14 + idx} row=${idx + 2} column=1 headerRefs="12 13"`,
    ),
  ];
  const diff = buildSnapshotTextDiff(oldLines.join('\n'), shiftedNewLines.join('\n'));
  assert.equal(diff.meta.mode, 'diff');
  assert.equal(diff.meta.reindexedLines, 23);
  assert.equal(diff.meta.addedLines, 1);
  assert.equal(diff.meta.removedLines, 0);
  assert.ok(diff.text.includes('([10..32]->[11..33] +1)'));

  const movedTableLines = [...shiftedNewLines];
  movedTableLines[5] =
    '[15] cell "Row 2" table-ref=99 row-ref=15 row=3 column=1 headerRefs="12 13"';
  const movedDiff = buildSnapshotTextDiff(oldLines.join('\n'), movedTableLines.join('\n'));
  assert.equal(movedDiff.meta.mode, 'diff');
  assert.ok(movedDiff.text.includes('table-ref=99'));

  const beforeLabel = JSON.stringify('Quoted "value" table-ref=10');
  const afterLabel = JSON.stringify('Quoted "value" table-ref=11');
  const textBefore = [...oldLines];
  const textAfter = [...shiftedNewLines];
  textBefore[9] = textBefore[9].replace('"Row 7"', beforeLabel);
  textAfter[10] = textAfter[10].replace('"Row 7"', afterLabel);
  const changedLabel = buildSnapshotTextDiff(textBefore.join('\n'), textAfter.join('\n'));
  assert.equal(changedLabel.meta.addedLines, 2);
  assert.equal(changedLabel.meta.removedLines, 1);
  assert.ok(changedLabel.text.includes(`-[19] cell ${beforeLabel}`));
  assert.ok(changedLabel.text.includes(`+[20] cell ${afterLabel}`));
});

test('buildSnapshotTextDiff handles 500-line ref-shifted snapshots cleanly via fast reindex path', () => {
  const oldLines = Array.from(
    { length: 500 },
    (_, idx) => `[${idx + 1}] link "Result item number ${idx + 1} with summary text"`,
  );
  const newLines = [
    '[1] alert "Filters updated"',
    ...oldLines.map(
      (_, idx) => `[${idx + 2}] link "Result item number ${idx + 1} with summary text"`,
    ),
  ];
  const diff = buildSnapshotTextDiff(oldLines.join('\n'), newLines.join('\n'));
  assert.equal(diff.meta.mode, 'diff');
  assert.equal(diff.meta.reindexedLines, 500);
  assert.equal(diff.meta.addedLines, 1);
  assert.equal(diff.meta.removedLines, 0);
  assert.ok(diff.text.includes('([1..500]->[2..501] +1)'));
  assert.ok(diff.meta.outputBytes < diff.meta.fullBytes * 0.05);
});

test('buildSnapshotTextDiff reports hidden multi-delta shift summaries and summarizeRefShiftPairs compacts pairs', () => {
  const oldLines = [
    '[2] link "Dashboard Overview and Metrics" href="/dashboard/overview" #nav-item-a',
    '[6] link "Customer Billing and Invoices" href="/billing/invoices" #nav-item-b',
    '[10] link "Team Permissions and Roles" href="/settings/permissions" #nav-item-c',
    '[14] link "API Keys and Webhook Secrets" href="/developer/webhooks" #nav-item-d',
    '[18] link "Audit Logs and Activity Feed" href="/security/audit-logs" #nav-item-e',
    '[22] link "Organization Profile Settings" href="/settings/organization" #nav-item-f',
  ];
  const newLines = [
    '[1] banner "Top notice"',
    '[3] link "Dashboard Overview and Metrics" href="/dashboard/overview" #nav-item-a',
    '[7] link "Customer Billing and Invoices" href="/billing/invoices" #nav-item-b',
    '[11] link "Team Permissions and Roles" href="/settings/permissions" #nav-item-c',
    '[12] alert "Mid notice"',
    '[16] link "API Keys and Webhook Secrets" href="/developer/webhooks" #nav-item-d',
    '[20] link "Audit Logs and Activity Feed" href="/security/audit-logs" #nav-item-e',
    '[24] link "Organization Profile Settings" href="/settings/organization" #nav-item-f',
  ];
  const diff = buildSnapshotTextDiff(oldLines.join('\n'), newLines.join('\n'));
  assert.equal(diff.meta.mode, 'diff');
  assert.ok(diff.text.includes('+3 more, rest +2'));

  assert.equal(
    summarizeRefShiftPairs([
      [3, 4],
      [1, 2],
      [2, 3],
      [10, 12],
      [11, 13],
    ]),
    '[1..3]->[2..4] +1; [10..11]->[12..13] +2',
  );
  assert.equal(summarizeRefShiftPairs([[5, 5]]), undefined);
});

test('buildSnapshotTextDiff tracks exact oldToNewRef across mixed table/row shift regions', () => {
  const oldLines = [
    '[10] table "Orders"',
    '[11] columnheader "Item" table-ref=10 row-ref=11 row=1 column=1',
    '[12] columnheader "Price" table-ref=10 row-ref=11 row=1 column=2',
    '[13] row table-ref=10',
    '[14] cell "Widget A" table-ref=10 row-ref=13 row=2 column=1 headerRefs="11 12"',
    '[15] cell "$10" table-ref=10 row-ref=13 row=2 column=2 headerRefs="11 12"',
    '[16] row table-ref=10',
    '[17] cell "Widget B" table-ref=10 row-ref=16 row=3 column=1 headerRefs="11 12"',
    '[18] cell "$20" table-ref=10 row-ref=16 row=3 column=2 headerRefs="11 12"',
  ];
  // Toast inserted before table (+1 for table & headers) plus new row inserted inside table (+2 for later rows/cells).
  const newLines = [
    '[1] alert "Saved"',
    '[11] table "Orders"',
    '[12] columnheader "Item" table-ref=11 row-ref=12 row=1 column=1',
    '[13] columnheader "Price" table-ref=11 row-ref=12 row=1 column=2',
    '[14] row table-ref=11',
    '[15] row table-ref=11',
    '[16] cell "Widget A" table-ref=11 row-ref=15 row=2 column=1 headerRefs="12 13"',
    '[17] cell "$10" table-ref=11 row-ref=15 row=2 column=2 headerRefs="12 13"',
    '[18] row table-ref=11',
    '[19] cell "Widget B" table-ref=11 row-ref=18 row=3 column=1 headerRefs="12 13"',
    '[20] cell "$20" table-ref=11 row-ref=18 row=3 column=2 headerRefs="12 13"',
  ];
  const diff = buildSnapshotTextDiff(oldLines.join('\n'), newLines.join('\n'));
  assert.equal(diff.meta.mode, 'diff');
  assert.equal(diff.meta.reindexedLines, 9);
  assert.equal(diff.meta.addedLines, 2);
  assert.equal(diff.meta.removedLines, 0);
  assert.ok(diff.text.includes('[10..12]->[11..13] +1; [13..18]->[15..20] +2'));

  // A cell re-parented to table-ref=12 (happens to equal 10 + cell delta +2, but table 10 moved to 11) must be caught.
  const reparentedLines = [...newLines];
  reparentedLines[6] =
    '[16] cell "Widget A" table-ref=12 row-ref=15 row=2 column=1 headerRefs="12 13"';
  const reparentedDiff = buildSnapshotTextDiff(oldLines.join('\n'), reparentedLines.join('\n'));
  assert.equal(reparentedDiff.meta.mode, 'diff');
  assert.ok(reparentedDiff.text.includes('table-ref=12'));
  assert.ok(reparentedDiff.meta.removedLines >= 1);

  // Net-zero own-ref delta (insert before table +1, delete before row -1) with shifted internal table refs must not emit +0 range or fake edit.
  const netZeroOld = [
    '[10] table "Orders"',
    '[11] columnheader "Item" table-ref=10 row-ref=11 row=1 column=1',
    '[12] banner "Temp notice"',
    '[13] row table-ref=10',
    '[14] cell "Widget A" table-ref=10 row-ref=13 row=2 column=1 headerRefs="11"',
    '[15] cell "Widget B" table-ref=10 row-ref=13 row=2 column=2 headerRefs="11"',
    '[16] cell "Widget C" table-ref=10 row-ref=13 row=2 column=3 headerRefs="11"',
  ];
  const netZeroNew = [
    '[1] alert "Pinned"',
    '[11] table "Orders"',
    '[12] columnheader "Item" table-ref=11 row-ref=12 row=1 column=1',
    '[13] row table-ref=11',
    '[14] cell "Widget A" table-ref=11 row-ref=13 row=2 column=1 headerRefs="12"',
    '[15] cell "Widget B" table-ref=11 row-ref=13 row=2 column=2 headerRefs="12"',
    '[16] cell "Widget C" table-ref=11 row-ref=13 row=2 column=3 headerRefs="12"',
  ];
  const netZeroDiff = buildSnapshotTextDiff(netZeroOld.join('\n'), netZeroNew.join('\n'));
  assert.equal(netZeroDiff.meta.mode, 'diff');
  assert.equal(netZeroDiff.meta.addedLines, 1);
  assert.equal(netZeroDiff.meta.removedLines, 1);
  assert.ok(!netZeroDiff.text.includes('+0'));
  assert.ok(netZeroDiff.text.includes('+[1] alert "Pinned"'));
  assert.ok(netZeroDiff.text.includes('-[12] banner "Temp notice"'));
});
