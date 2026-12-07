export const SNAPSHOT_TEXT_MAX_BYTES = 16 * 1024;
export const SNAPSHOT_DIFF_MAX_EDITS = 2048;
export const SNAPSHOT_DIFF_CONTEXT_LINES = 2;

export type TextDiffOpType = 'equal' | 'insert' | 'delete';

export interface TextDiffOp {
  type: TextDiffOpType;
  line: string;
}

export interface MyersDiffResult {
  overBudget: boolean;
  editCount: number;
  edits: TextDiffOp[];
}

export type SnapshotTextDiffMode = 'full' | 'diff' | 'unchanged';
export type SnapshotTextDiffFallback = 'no-baseline' | 'edit-budget' | 'diff-longer';

export interface SnapshotTextDiffMeta {
  mode: SnapshotTextDiffMode;
  fallback?: SnapshotTextDiffFallback;
  editCount?: number;
  fullBytes: number;
  outputBytes: number;
  truncated: boolean;
  budgetBytes: number;
}

export interface SnapshotTextDiffResult {
  text: string;
  meta: SnapshotTextDiffMeta;
}

export interface BuildSnapshotTextDiffOptions {
  maxBytes?: number;
  maxEdits?: number;
  contextLines?: number;
}

export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const nextCode = text.charCodeAt(index + 1);
      if (nextCode >= 0xdc00 && nextCode <= 0xdfff) {
        bytes += 4;
        index++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export function countUnicodeChars(text: string): number {
  let chars = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const nextCode = text.charCodeAt(index + 1);
      if (nextCode >= 0xdc00 && nextCode <= 0xdfff) {
        index++;
      }
    }
    chars++;
  }
  return chars;
}

export function truncateTextToBytes(
  text: string,
  maxBytes: number = SNAPSHOT_TEXT_MAX_BYTES,
  suffix = '\n... [truncated]',
): { text: string; truncated: boolean; bytes: number } {
  const limit = Math.max(0, Math.floor(maxBytes));
  const totalBytes = utf8ByteLength(text);
  if (totalBytes <= limit) {
    return { text, truncated: false, bytes: totalBytes };
  }
  const suffixBytes = utf8ByteLength(suffix);
  const effectiveSuffix = suffixBytes <= limit ? suffix : '';
  const bodyLimit = limit - utf8ByteLength(effectiveSuffix);

  let usedBytes = 0;
  let cutIndex = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    let stepChars = 1;
    let charBytes = 3;
    if (code < 0x80) {
      charBytes = 1;
    } else if (code < 0x800) {
      charBytes = 2;
    } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const nextCode = text.charCodeAt(index + 1);
      if (nextCode >= 0xdc00 && nextCode <= 0xdfff) {
        charBytes = 4;
        stepChars = 2;
      }
    }
    if (usedBytes + charBytes > bodyLimit) {
      break;
    }
    usedBytes += charBytes;
    cutIndex = index + stepChars;
    if (stepChars === 2) {
      index++;
    }
  }

  let sliced = text.slice(0, cutIndex);
  const lastNewline = sliced.lastIndexOf('\n');
  if (lastNewline > 0 && lastNewline >= sliced.length - 160) {
    sliced = sliced.slice(0, lastNewline);
  }
  const output = sliced + effectiveSuffix;
  return {
    text: output,
    truncated: true,
    bytes: utf8ByteLength(output),
  };
}

export function truncateTextToChars(
  text: string,
  maxChars: number,
  suffix = '\n... [truncated]',
): { text: string; truncated: boolean; chars: number; bytes: number } {
  const limit = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : 0;
  const totalChars = countUnicodeChars(text);
  if (totalChars <= limit) {
    return { text, truncated: false, chars: totalChars, bytes: utf8ByteLength(text) };
  }

  const suffixChars = countUnicodeChars(suffix);
  const effectiveSuffix = suffixChars <= limit ? suffix : '';
  const bodyLimit = limit - countUnicodeChars(effectiveSuffix);

  let usedChars = 0;
  let cutIndex = 0;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    let stepChars = 1;
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const nextCode = text.charCodeAt(index + 1);
      if (nextCode >= 0xdc00 && nextCode <= 0xdfff) {
        stepChars = 2;
      }
    }
    usedChars++;
    if (usedChars > bodyLimit) break;
    cutIndex = index + stepChars;
    if (stepChars === 2) index++;
  }

  let sliced = text.slice(0, cutIndex);
  const lastNewline = sliced.lastIndexOf('\n');
  if (
    lastNewline > 0 &&
    countUnicodeChars(sliced.slice(0, lastNewline)) >= Math.ceil(bodyLimit / 2)
  ) {
    sliced = sliced.slice(0, lastNewline);
  }

  const output = sliced + effectiveSuffix;
  return {
    text: output,
    truncated: true,
    chars: countUnicodeChars(output),
    bytes: utf8ByteLength(output),
  };
}

export function splitSnapshotLines(text: string): string[] {
  if (text.length === 0) return [];
  const normalized = text.replace(/\r\n/g, '\n');
  return normalized.split('\n');
}

export function diffLines(
  oldLines: readonly string[],
  newLines: readonly string[],
  maxEdits: number = SNAPSHOT_DIFF_MAX_EDITS,
): MyersDiffResult {
  const budget = Math.max(0, Math.floor(maxEdits));
  const oldLen = oldLines.length;
  const newLen = newLines.length;

  let prefixLen = 0;
  const minLen = Math.min(oldLen, newLen);
  while (prefixLen < minLen && oldLines[prefixLen] === newLines[prefixLen]) {
    prefixLen++;
  }

  let suffixLen = 0;
  const maxSuffix = minLen - prefixLen;
  while (
    suffixLen < maxSuffix &&
    oldLines[oldLen - 1 - suffixLen] === newLines[newLen - 1 - suffixLen]
  ) {
    suffixLen++;
  }

  const midOldStart = prefixLen;
  const midOldLen = oldLen - prefixLen - suffixLen;
  const midNewStart = prefixLen;
  const midNewLen = newLen - prefixLen - suffixLen;

  if (midOldLen === 0 && midNewLen === 0) {
    const edits: TextDiffOp[] = [];
    for (let index = 0; index < oldLen; index++) {
      edits.push({ type: 'equal', line: oldLines[index] });
    }
    return { overBudget: false, editCount: 0, edits };
  }

  if (Math.abs(midOldLen - midNewLen) > budget) {
    return { overBudget: true, editCount: budget + 1, edits: [] };
  }

  if (midOldLen === 0) {
    if (midNewLen > budget) {
      return { overBudget: true, editCount: midNewLen, edits: [] };
    }
    const edits: TextDiffOp[] = [];
    for (let index = 0; index < prefixLen; index++) {
      edits.push({ type: 'equal', line: oldLines[index] });
    }
    for (let index = 0; index < midNewLen; index++) {
      edits.push({ type: 'insert', line: newLines[midNewStart + index] });
    }
    for (let index = oldLen - suffixLen; index < oldLen; index++) {
      edits.push({ type: 'equal', line: oldLines[index] });
    }
    return { overBudget: false, editCount: midNewLen, edits };
  }

  if (midNewLen === 0) {
    if (midOldLen > budget) {
      return { overBudget: true, editCount: midOldLen, edits: [] };
    }
    const edits: TextDiffOp[] = [];
    for (let index = 0; index < prefixLen; index++) {
      edits.push({ type: 'equal', line: oldLines[index] });
    }
    for (let index = 0; index < midOldLen; index++) {
      edits.push({ type: 'delete', line: oldLines[midOldStart + index] });
    }
    for (let index = oldLen - suffixLen; index < oldLen; index++) {
      edits.push({ type: 'equal', line: oldLines[index] });
    }
    return { overBudget: false, editCount: midOldLen, edits };
  }

  const maxDepth = Math.min(budget, midOldLen + midNewLen);
  const offset = maxDepth + 1;
  const frontier = new Int32Array(2 * offset + 1);
  const trace: Int32Array[] = [];

  let foundDepth = -1;
  for (let depth = 0; depth <= maxDepth; depth++) {
    const stepSnapshot = new Int32Array(2 * depth + 1);
    for (let diagonal = -depth; diagonal <= depth; diagonal += 2) {
      let oldPos: number;
      if (
        diagonal === -depth ||
        (diagonal !== depth && frontier[offset + diagonal - 1] < frontier[offset + diagonal + 1])
      ) {
        oldPos = frontier[offset + diagonal + 1];
      } else {
        oldPos = frontier[offset + diagonal - 1] + 1;
      }
      let newPos = oldPos - diagonal;
      while (
        oldPos >= 0 &&
        newPos >= 0 &&
        oldPos < midOldLen &&
        newPos < midNewLen &&
        oldLines[midOldStart + oldPos] === newLines[midNewStart + newPos]
      ) {
        oldPos++;
        newPos++;
      }
      frontier[offset + diagonal] = oldPos;
      stepSnapshot[diagonal + depth] = oldPos;
      if (oldPos >= midOldLen && newPos >= midNewLen) {
        foundDepth = depth;
        break;
      }
    }
    trace.push(stepSnapshot);
    if (foundDepth !== -1) {
      break;
    }
  }

  if (foundDepth === -1) {
    return { overBudget: true, editCount: maxDepth + 1, edits: [] };
  }

  const reversedMidEdits: TextDiffOp[] = [];
  let curOld = midOldLen;
  let curNew = midNewLen;

  for (let depth = foundDepth; depth > 0; depth--) {
    const prevSnapshot = trace[depth - 1];
    const prevOffset = depth - 1;
    const curDiag = curOld - curNew;

    let prevDiag: number;
    if (
      curDiag === -depth ||
      (curDiag !== depth &&
        prevSnapshot[curDiag - 1 + prevOffset] < prevSnapshot[curDiag + 1 + prevOffset])
    ) {
      prevDiag = curDiag + 1;
    } else {
      prevDiag = curDiag - 1;
    }

    const prevOld = prevSnapshot[prevDiag + prevOffset];
    const prevNew = prevOld - prevDiag;
    const midOld = prevDiag === curDiag + 1 ? prevOld : prevOld + 1;
    const midNew = midOld - curDiag;

    while (curOld > midOld && curNew > midNew) {
      curOld--;
      curNew--;
      reversedMidEdits.push({ type: 'equal', line: oldLines[midOldStart + curOld] });
    }

    if (curOld > prevOld) {
      reversedMidEdits.push({ type: 'delete', line: oldLines[midOldStart + prevOld] });
    } else {
      reversedMidEdits.push({ type: 'insert', line: newLines[midNewStart + prevNew] });
    }

    curOld = prevOld;
    curNew = prevNew;
  }

  while (curOld > 0 && curNew > 0) {
    curOld--;
    curNew--;
    reversedMidEdits.push({ type: 'equal', line: oldLines[midOldStart + curOld] });
  }

  const edits: TextDiffOp[] = [];
  for (let index = 0; index < prefixLen; index++) {
    edits.push({ type: 'equal', line: oldLines[index] });
  }
  for (let index = reversedMidEdits.length - 1; index >= 0; index--) {
    edits.push(reversedMidEdits[index]);
  }
  for (let index = oldLen - suffixLen; index < oldLen; index++) {
    edits.push({ type: 'equal', line: oldLines[index] });
  }

  return { overBudget: false, editCount: foundDepth, edits };
}

export function formatUnifiedDiff(
  edits: readonly TextDiffOp[],
  contextLines: number = SNAPSHOT_DIFF_CONTEXT_LINES,
): string {
  const ctx = Math.max(0, Math.floor(contextLines));
  const changeIndices: number[] = [];
  for (let index = 0; index < edits.length; index++) {
    if (edits[index].type !== 'equal') {
      changeIndices.push(index);
    }
  }
  if (changeIndices.length === 0) {
    return '';
  }

  const oldLineNumbers = new Int32Array(edits.length + 1);
  const newLineNumbers = new Int32Array(edits.length + 1);
  let oldNum = 1;
  let newNum = 1;
  for (let index = 0; index < edits.length; index++) {
    oldLineNumbers[index] = oldNum;
    newLineNumbers[index] = newNum;
    const opType = edits[index].type;
    if (opType !== 'insert') oldNum++;
    if (opType !== 'delete') newNum++;
  }
  oldLineNumbers[edits.length] = oldNum;
  newLineNumbers[edits.length] = newNum;

  const hunks: Array<{ start: number; end: number }> = [];
  for (const changeIndex of changeIndices) {
    const hunkStart = Math.max(0, changeIndex - ctx);
    const hunkEnd = Math.min(edits.length - 1, changeIndex + ctx);
    const prevHunk = hunks[hunks.length - 1];
    if (prevHunk && hunkStart <= prevHunk.end + 1) {
      prevHunk.end = Math.max(prevHunk.end, hunkEnd);
    } else {
      hunks.push({ start: hunkStart, end: hunkEnd });
    }
  }

  const outputLines: string[] = [];
  for (const hunk of hunks) {
    let oldCount = 0;
    let newCount = 0;
    for (let index = hunk.start; index <= hunk.end; index++) {
      const opType = edits[index].type;
      if (opType !== 'insert') oldCount++;
      if (opType !== 'delete') newCount++;
    }
    const oldStart =
      oldCount === 0 ? Math.max(0, oldLineNumbers[hunk.start] - 1) : oldLineNumbers[hunk.start];
    const newStart =
      newCount === 0 ? Math.max(0, newLineNumbers[hunk.start] - 1) : newLineNumbers[hunk.start];
    outputLines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (let index = hunk.start; index <= hunk.end; index++) {
      const op = edits[index];
      if (op.type === 'equal') {
        outputLines.push(` ${op.line}`);
      } else if (op.type === 'delete') {
        outputLines.push(`-${op.line}`);
      } else {
        outputLines.push(`+${op.line}`);
      }
    }
  }

  return outputLines.join('\n');
}

export function buildSnapshotTextDiff(
  previousText: string | null | undefined,
  currentText: string,
  options: BuildSnapshotTextDiffOptions = {},
): SnapshotTextDiffResult {
  const budgetBytes =
    typeof options.maxBytes === 'number' && options.maxBytes > 0
      ? Math.floor(options.maxBytes)
      : SNAPSHOT_TEXT_MAX_BYTES;
  const maxEdits =
    typeof options.maxEdits === 'number' && options.maxEdits >= 0
      ? Math.floor(options.maxEdits)
      : SNAPSHOT_DIFF_MAX_EDITS;
  const contextLines =
    typeof options.contextLines === 'number' && options.contextLines >= 0
      ? Math.floor(options.contextLines)
      : SNAPSHOT_DIFF_CONTEXT_LINES;

  const fullBytes = utf8ByteLength(currentText);

  if (typeof previousText !== 'string') {
    const truncatedFull = truncateTextToBytes(currentText, budgetBytes);
    return {
      text: truncatedFull.text,
      meta: {
        mode: 'full',
        fallback: 'no-baseline',
        fullBytes,
        outputBytes: truncatedFull.bytes,
        truncated: truncatedFull.truncated,
        budgetBytes,
      },
    };
  }

  const normalizedPrev = previousText.replace(/\r\n/g, '\n');
  const normalizedCurr = currentText.replace(/\r\n/g, '\n');
  if (normalizedPrev === normalizedCurr) {
    const unchangedText = '(unchanged)';
    return {
      text: unchangedText,
      meta: {
        mode: 'unchanged',
        editCount: 0,
        fullBytes,
        outputBytes: utf8ByteLength(unchangedText),
        truncated: false,
        budgetBytes,
      },
    };
  }

  const diffResult = diffLines(
    splitSnapshotLines(normalizedPrev),
    splitSnapshotLines(normalizedCurr),
    maxEdits,
  );
  if (diffResult.overBudget) {
    const truncatedFull = truncateTextToBytes(currentText, budgetBytes);
    return {
      text: truncatedFull.text,
      meta: {
        mode: 'full',
        fallback: 'edit-budget',
        editCount: diffResult.editCount,
        fullBytes,
        outputBytes: truncatedFull.bytes,
        truncated: truncatedFull.truncated,
        budgetBytes,
      },
    };
  }

  const unified = formatUnifiedDiff(diffResult.edits, contextLines);
  const diffBytes = utf8ByteLength(unified);
  if (!unified || diffBytes >= fullBytes) {
    const truncatedFull = truncateTextToBytes(currentText, budgetBytes);
    return {
      text: truncatedFull.text,
      meta: {
        mode: 'full',
        fallback: 'diff-longer',
        editCount: diffResult.editCount,
        fullBytes,
        outputBytes: truncatedFull.bytes,
        truncated: truncatedFull.truncated,
        budgetBytes,
      },
    };
  }

  const truncatedDiff = truncateTextToBytes(unified, budgetBytes);
  return {
    text: truncatedDiff.text,
    meta: {
      mode: 'diff',
      editCount: diffResult.editCount,
      fullBytes,
      outputBytes: truncatedDiff.bytes,
      truncated: truncatedDiff.truncated,
      budgetBytes,
    },
  };
}
