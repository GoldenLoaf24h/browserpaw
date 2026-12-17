export const SNAPSHOT_TEXT_MAX_BYTES = 16 * 1024;
export const SNAPSHOT_DIFF_MAX_EDITS = 2048;
export const SNAPSHOT_DIFF_CONTEXT_LINES = 1;
const SNAPSHOT_DIFF_MAX_TRACE_CELLS = 512 * 1024;
const SNAPSHOT_DIFF_REINDEX_PROBE_EDITS = 32;
const REF_PREFIX_REGEX = /^(\s*)\[(e?)(\d+)\]/;
const TABLE_REF_ATTR_REGEX =
  /(?<!\S)(?:(table-ref|row-ref)=(\d+)|headerRefs="(\d+(?:[\s,]+\d+)*)")(?=\s|$)|"(?:\\.|[^"\\])*"/g;
const TABLE_REF_ROLE_REGEX =
  /^(?:\[[\w-]+\]\s+)*(?:table|grid|row|header|columnheader|rowheader|cell|gridcell)(?=\s|$)/;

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
  addedLines?: number;
  removedLines?: number;
  hunkCount?: number;
  reindexedLines?: number;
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
  const frontier = new Int32Array(2 * offset + 1).fill(-1);
  frontier[offset + 1] = 0;
  const trace: Array<{ low: number; data: Int32Array }> = [];
  let traceCells = 0;

  let foundDepth = -1;
  for (let depth = 0; depth <= maxDepth; depth++) {
    const low = Math.max(-depth, -midNewLen);
    const high = Math.min(depth, midOldLen);
    const span = Math.max(0, high - low + 1);
    traceCells += span;
    if (traceCells > SNAPSHOT_DIFF_MAX_TRACE_CELLS) {
      return { overBudget: true, editCount: depth + 1, edits: [] };
    }
    const stepSnapshot = new Int32Array(span).fill(-1);
    const startDiag = (low + depth) % 2 === 0 ? low : low + 1;
    const prevLow = depth > 0 ? Math.max(-(depth - 1), -midNewLen) : 0;
    const prevHigh = depth > 0 ? Math.min(depth - 1, midOldLen) : 0;
    for (let diagonal = startDiag; diagonal <= high; diagonal += 2) {
      let oldPos: number;
      if (depth === 0) {
        oldPos = 0;
      } else {
        const prevRight = diagonal - 1 >= prevLow ? frontier[offset + diagonal - 1] : -1;
        const prevDown = diagonal + 1 <= prevHigh ? frontier[offset + diagonal + 1] : -1;
        if (
          diagonal === -depth ||
          prevRight < 0 ||
          (diagonal !== depth && prevDown >= 0 && prevRight < prevDown)
        ) {
          oldPos = prevDown;
        } else {
          oldPos = prevRight + 1;
        }
      }
      if (oldPos < 0) continue;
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
      stepSnapshot[diagonal - low] = oldPos;
      if (oldPos >= midOldLen && newPos >= midNewLen) {
        foundDepth = depth;
        break;
      }
    }
    trace.push({ low, data: stepSnapshot });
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
    const prevFrame = trace[depth - 1];
    const prevSnapshot = prevFrame.data;
    const prevLow = prevFrame.low;
    const readPrev = (diag: number): number => {
      const idx = diag - prevLow;
      return idx >= 0 && idx < prevSnapshot.length ? prevSnapshot[idx] : -1;
    };
    const curDiag = curOld - curNew;

    let prevDiag: number;
    const prevRight = readPrev(curDiag - 1);
    const prevDown = readPrev(curDiag + 1);
    if (
      curDiag === -depth ||
      prevRight < 0 ||
      (curDiag !== depth && prevDown >= 0 && prevRight < prevDown)
    ) {
      prevDiag = curDiag + 1;
    } else {
      prevDiag = curDiag - 1;
    }

    const prevOld = readPrev(prevDiag);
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

function summarizeEdits(
  edits: readonly TextDiffOp[],
  contextLines: number,
): { addedLines: number; removedLines: number; hunkCount: number } {
  const ctx = Math.max(0, Math.floor(contextLines));
  let addedLines = 0;
  let removedLines = 0;
  let hunkCount = 0;
  let lastHunkEnd = -2;
  for (let index = 0; index < edits.length; index++) {
    const type = edits[index].type;
    if (type === 'equal') continue;
    if (type === 'insert') addedLines++;
    else removedLines++;
    const hunkStart = Math.max(0, index - ctx);
    const hunkEnd = Math.min(edits.length - 1, index + ctx);
    if (hunkStart <= lastHunkEnd + 1) {
      lastHunkEnd = Math.max(lastHunkEnd, hunkEnd);
    } else {
      hunkCount++;
      lastHunkEnd = hunkEnd;
    }
  }
  return { addedLines, removedLines, hunkCount };
}

function lineHasTableRefAttr(line: string): boolean {
  return line.includes('table-ref=') || line.includes('row-ref=') || line.includes('headerRefs=');
}

function hasConsistentTableRefShift(
  oldLine: string,
  newLine: string,
  delta: number,
  oldToNewRef?: ReadonlyMap<number, number>,
): boolean {
  if (!lineHasTableRefAttr(oldLine)) return true;
  const tableRefs = (line: string) =>
    Array.from(line.matchAll(TABLE_REF_ATTR_REGEX)).filter((match) => match[1] || match[3]);
  const oldMatches = tableRefs(oldLine);
  const newMatches = tableRefs(newLine);
  if (oldMatches.length !== newMatches.length) return false;
  const isTokenConsistent = (oldNum: number, newNum: number): boolean => {
    if (oldToNewRef && oldToNewRef.has(oldNum)) {
      return oldToNewRef.get(oldNum) === newNum;
    }
    if (delta === 0) return newNum === oldNum;
    return newNum === oldNum || newNum - oldNum === delta;
  };
  for (let index = 0; index < oldMatches.length; index++) {
    const oldMatch = oldMatches[index];
    const newMatch = newMatches[index];
    if (oldMatch[1] !== newMatch[1]) return false;
    if (oldMatch[1]) {
      const oldNum = Number(oldMatch[2]);
      const newNum = Number(newMatch[2]);
      if (!isTokenConsistent(oldNum, newNum)) return false;
    } else {
      const oldNums = (oldMatch[3] || '')
        .trim()
        .split(/[\s,]+/)
        .map(Number);
      const newNums = (newMatch[3] || '')
        .trim()
        .split(/[\s,]+/)
        .map(Number);
      if (oldNums.length !== newNums.length) return false;
      for (let refIdx = 0; refIdx < oldNums.length; refIdx++) {
        if (!isTokenConsistent(oldNums[refIdx], newNums[refIdx])) {
          return false;
        }
      }
    }
  }
  return true;
}

interface RefShiftRange {
  prefix: string;
  oldStart: number;
  oldEnd: number;
  newStart: number;
  newEnd: number;
  delta: number;
}

interface NumericRef {
  prefix: string;
  num: number;
}

function indexRefLines(lines: readonly string[], hasTableRefs: boolean) {
  const refs = new Array<NumericRef | undefined>(lines.length);
  let hasRefs = false;
  const normalized = lines.map((line, index) => {
    const match = REF_PREFIX_REGEX.exec(line);
    if (!match) return line;
    const num = Number(match[3]);
    if (!Number.isSafeInteger(num)) return line;
    refs[index] = { prefix: match[2], num };
    hasRefs = true;
    const body = line.slice(match[0].length - 1);
    const key = match[1] ? match[1] + body : body;
    if (
      !hasTableRefs ||
      !lineHasTableRefAttr(key) ||
      !TABLE_REF_ROLE_REGEX.test(body.slice(1).trimStart())
    )
      return key;
    return key.replace(
      TABLE_REF_ATTR_REGEX,
      (token, attrName?: string, _ref?: string, headers?: string) =>
        attrName ? `${attrName}=#` : headers ? 'headerRefs="#"' : token,
    );
  });
  return { refs, normalized, hasRefs };
}

function formatSignedDelta(delta: number): string {
  return delta >= 0 ? `+${delta}` : `${delta}`;
}

function formatRefShiftRangesInner(ranges: readonly RefShiftRange[]): string {
  if (ranges.length === 0) return '';
  const maxVisible = 3;
  const parts = ranges.slice(0, maxVisible).map((range) => {
    const sign = formatSignedDelta(range.delta);
    const prefix = range.prefix;
    if (range.oldStart === range.oldEnd) {
      return `[${prefix}${range.oldStart}]->[${prefix}${range.newStart}] ${sign}`;
    }
    return `[${prefix}${range.oldStart}..${prefix}${range.oldEnd}]->[${prefix}${range.newStart}..${prefix}${range.newEnd}] ${sign}`;
  });
  if (ranges.length > maxVisible) {
    const firstDelta = ranges[0].delta;
    const uniformDelta = ranges.every((range) => range.delta === firstDelta);
    const hidden = ranges.slice(maxVisible);
    if (uniformDelta) {
      parts.push(`+${hidden.length} more, all ${formatSignedDelta(firstDelta)}`);
    } else {
      const restFirst = hidden[0].delta;
      const restUniform = hidden.every((range) => range.delta === restFirst);
      if (restUniform) {
        parts.push(`+${hidden.length} more, rest ${formatSignedDelta(restFirst)}`);
      } else {
        let minDelta = hidden[0].delta;
        let maxDelta = hidden[0].delta;
        for (let index = 1; index < hidden.length; index++) {
          if (hidden[index].delta < minDelta) minDelta = hidden[index].delta;
          if (hidden[index].delta > maxDelta) maxDelta = hidden[index].delta;
        }
        parts.push(
          `+${hidden.length} more, deltas ${formatSignedDelta(minDelta)}..${formatSignedDelta(maxDelta)}`,
        );
      }
    }
  }
  return parts.join('; ');
}

function formatRefShiftRanges(ranges: readonly RefShiftRange[]): string {
  const inner = formatRefShiftRangesInner(ranges);
  return inner ? ` (${inner})` : '';
}

export function summarizeRefShiftPairs(
  pairs: ReadonlyArray<readonly [number, number]>,
  prefix = '',
): string | undefined {
  const shifted = pairs
    .filter(
      ([oldNum, newNum]) =>
        Number.isSafeInteger(oldNum) && Number.isSafeInteger(newNum) && oldNum !== newNum,
    )
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (shifted.length === 0) return undefined;
  const ranges: RefShiftRange[] = [];
  for (const [oldNum, newNum] of shifted) {
    const delta = newNum - oldNum;
    const tail = ranges[ranges.length - 1];
    if (tail && tail.delta === delta && oldNum === tail.oldEnd + 1 && newNum === tail.newEnd + 1) {
      tail.oldEnd = oldNum;
      tail.newEnd = newNum;
    } else {
      ranges.push({
        prefix,
        oldStart: oldNum,
        oldEnd: oldNum,
        newStart: newNum,
        newEnd: newNum,
        delta,
      });
    }
  }
  const inner = formatRefShiftRangesInner(ranges);
  return inner || undefined;
}

function tryReindexedRefDiff(
  oldLines: readonly string[],
  newLines: readonly string[],
  maxEdits: number,
  contextLines: number,
  hasTableRefAttrs: boolean,
): {
  text: string;
  editCount: number;
  reindexedLines: number;
  addedLines: number;
  removedLines: number;
  hunkCount: number;
} | null {
  const before = indexRefLines(oldLines, hasTableRefAttrs);
  if (!before.hasRefs) return null;
  const after = indexRefLines(newLines, hasTableRefAttrs);
  if (!after.hasRefs) return null;
  const normalizedDiff = diffLines(before.normalized, after.normalized, maxEdits);
  if (normalizedDiff.overBudget) return null;

  let oldToNewRef: Map<number, number> | undefined;
  if (hasTableRefAttrs) {
    oldToNewRef = new Map<number, number>();
    let scanOldIdx = 0;
    let scanNewIdx = 0;
    for (const op of normalizedDiff.edits) {
      if (op.type === 'equal') {
        const oldRef = before.refs[scanOldIdx++];
        const newRef = after.refs[scanNewIdx++];
        if (oldRef && newRef && oldRef.prefix === newRef.prefix) {
          oldToNewRef.set(oldRef.num, newRef.num);
        }
      } else if (op.type === 'delete') {
        scanOldIdx++;
      } else {
        scanNewIdx++;
      }
    }
  }

  let oldIdx = 0;
  let newIdx = 0;
  let reindexedLines = 0;
  let extraEdits = 0;
  const shiftRanges: RefShiftRange[] = [];
  const mappedEdits: TextDiffOp[] = [];
  for (const op of normalizedDiff.edits) {
    if (op.type === 'equal') {
      const oldLine = oldLines[oldIdx++];
      const newLine = newLines[newIdx++];
      if (oldLine !== newLine) {
        const oldRef = before.refs[oldIdx - 1];
        const newRef = after.refs[newIdx - 1];
        if (oldRef && newRef && oldRef.prefix === newRef.prefix) {
          const delta = newRef.num - oldRef.num;
          if (
            hasTableRefAttrs &&
            !hasConsistentTableRefShift(oldLine, newLine, delta, oldToNewRef)
          ) {
            mappedEdits.push({ type: 'delete', line: oldLine });
            mappedEdits.push({ type: 'insert', line: newLine });
            extraEdits += 2;
            continue;
          }
          reindexedLines++;
          if (delta !== 0) {
            const tail = shiftRanges[shiftRanges.length - 1];
            if (
              tail &&
              tail.prefix === oldRef.prefix &&
              tail.delta === delta &&
              oldRef.num === tail.oldEnd + 1 &&
              newRef.num === tail.newEnd + 1
            ) {
              tail.oldEnd = oldRef.num;
              tail.newEnd = newRef.num;
            } else {
              shiftRanges.push({
                prefix: oldRef.prefix,
                oldStart: oldRef.num,
                oldEnd: oldRef.num,
                newStart: newRef.num,
                newEnd: newRef.num,
                delta,
              });
            }
          }
        } else {
          mappedEdits.push({ type: 'delete', line: oldLine });
          mappedEdits.push({ type: 'insert', line: newLine });
          extraEdits += 2;
          continue;
        }
      }
      mappedEdits.push({ type: 'equal', line: newLine });
    } else if (op.type === 'delete') {
      mappedEdits.push({ type: 'delete', line: oldLines[oldIdx++] });
    } else {
      mappedEdits.push({ type: 'insert', line: newLines[newIdx++] });
    }
  }
  if (reindexedLines === 0) return null;

  const body = formatUnifiedDiff(mappedEdits, contextLines);
  const rangeSummary = formatRefShiftRanges(shiftRanges);
  const header = `# reindexed: ${reindexedLines} unchanged line${reindexedLines === 1 ? '' : 's'} shifted refs${rangeSummary}`;
  const text = body ? `${header}\n${body}` : header;
  const counts = summarizeEdits(mappedEdits, contextLines);
  return {
    text,
    editCount: normalizedDiff.editCount + extraEdits,
    reindexedLines,
    ...counts,
  };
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
        addedLines: 0,
        removedLines: 0,
        hunkCount: 0,
        fullBytes,
        outputBytes: utf8ByteLength(unchangedText),
        truncated: false,
        budgetBytes,
      },
    };
  }

  const oldLines = splitSnapshotLines(normalizedPrev);
  const newLines = splitSnapshotLines(normalizedCurr);
  let cachedReindexed: ReturnType<typeof tryReindexedRefDiff> | undefined;
  const getReindexed = () => {
    if (cachedReindexed === undefined) {
      cachedReindexed = tryReindexedRefDiff(
        oldLines,
        newLines,
        maxEdits,
        contextLines,
        lineHasTableRefAttr(normalizedPrev) || lineHasTableRefAttr(normalizedCurr),
      );
    }
    return cachedReindexed;
  };
  const buildReindexedResponse = (
    reindexed: NonNullable<ReturnType<typeof tryReindexedRefDiff>>,
  ): SnapshotTextDiffResult => {
    const truncatedReindexed = truncateTextToBytes(reindexed.text, budgetBytes);
    return {
      text: truncatedReindexed.text,
      meta: {
        mode: 'diff',
        editCount: reindexed.editCount,
        addedLines: reindexed.addedLines,
        removedLines: reindexed.removedLines,
        hunkCount: reindexed.hunkCount,
        reindexedLines: reindexed.reindexedLines,
        fullBytes,
        outputBytes: truncatedReindexed.bytes,
        truncated: truncatedReindexed.truncated,
        budgetBytes,
      },
    };
  };

  const hasRefLines =
    maxEdits > SNAPSHOT_DIFF_REINDEX_PROBE_EDITS &&
    (oldLines.some((line) => REF_PREFIX_REGEX.test(line)) ||
      newLines.some((line) => REF_PREFIX_REGEX.test(line)));
  let diffResult = diffLines(
    oldLines,
    newLines,
    hasRefLines ? SNAPSHOT_DIFF_REINDEX_PROBE_EDITS : maxEdits,
  );
  if (diffResult.overBudget && hasRefLines) {
    const reindexed = getReindexed();
    if (
      reindexed &&
      reindexed.reindexedLines >= 2 &&
      (reindexed.editCount <= SNAPSHOT_DIFF_REINDEX_PROBE_EDITS ||
        reindexed.reindexedLines >= reindexed.editCount) &&
      utf8ByteLength(reindexed.text) < fullBytes
    ) {
      return buildReindexedResponse(reindexed);
    }
    diffResult = diffLines(oldLines, newLines, maxEdits);
  }

  if (diffResult.overBudget) {
    const reindexed = getReindexed();
    if (reindexed && utf8ByteLength(reindexed.text) < fullBytes) {
      return buildReindexedResponse(reindexed);
    }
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
    const reindexed = getReindexed();
    if (reindexed && utf8ByteLength(reindexed.text) < fullBytes) {
      return buildReindexedResponse(reindexed);
    }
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

  if (diffResult.editCount >= 4) {
    const reindexed = getReindexed();
    if (reindexed && reindexed.reindexedLines >= 2 && utf8ByteLength(reindexed.text) < diffBytes) {
      return buildReindexedResponse(reindexed);
    }
  }

  const truncatedDiff = truncateTextToBytes(unified, budgetBytes);
  const counts = summarizeEdits(diffResult.edits, contextLines);
  return {
    text: truncatedDiff.text,
    meta: {
      mode: 'diff',
      editCount: diffResult.editCount,
      addedLines: counts.addedLines,
      removedLines: counts.removedLines,
      hunkCount: counts.hunkCount,
      fullBytes,
      outputBytes: truncatedDiff.bytes,
      truncated: truncatedDiff.truncated,
      budgetBytes,
    },
  };
}
