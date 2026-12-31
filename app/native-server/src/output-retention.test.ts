import { afterEach, beforeEach, expect, it, jest } from '@jest/globals';
import { CURRENT_VERSION } from 'chrome-mcp-shared';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import * as cliFiles from './cli-files';
import { pruneOutput, writeTemporaryCopyMarker } from './output-retention';

const week = 7 * 24 * 60 * 60 * 1000;
const created = Date.UTC(2026, 0, 1);
const now = created + week;
let home: string;
let root: string;
let current: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'browserpaw-receipt-test-'));
  root = join(home, 'out');
  current = join(root, 'misc', randomUUID());
  mkdirSync(current, { recursive: true });
});

afterEach(() => {
  jest.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

const body = 'bookmarks fixture';
const markerName = '.tmp-copy-bookmarks.marker.json';

function writeJson(path: string, value: unknown) {
  writeFileSync(path, JSON.stringify(value));
}

function writeLedger(id: string, status: string, extra: Record<string, unknown> = {}) {
  writeJson(join(home, 'tasks.json'), {
    version: 1,
    tasks: {
      [id]: {
        id,
        name: 'fixture',
        status,
        maxPages: 1,
        createdAt: created,
        updatedAt: created,
        pages: [],
        pendingCreations: [],
        ...extra,
      },
    },
  });
}

function fixture(taskId: string | null = null) {
  const requestId = randomUUID();
  const directory = join(root, taskId ?? 'misc', requestId);
  mkdirSync(directory, { recursive: true });
  const temp = join(directory, 'bookmarks');
  const formal = join(home, `${requestId}.html`);
  const marker = join(directory, markerName);
  writeFileSync(temp, body);
  writeFileSync(formal, body);
  utimesSync(temp, new Date(created), new Date(created));
  const input = { requestId, taskId, tempFileName: 'bookmarks', formalPath: formal };
  const record = {
    ...input,
    version: 1,
    kind: 'temporary-copy',
    createdAt: new Date(created).toISOString(),
    sizeBytes: Buffer.byteLength(body),
    sha256: createHash('sha256').update(body).digest('hex'),
  };
  writeJson(marker, record);
  return { directory, temp, formal, marker, input, record };
}

function expectRetained(copy: ReturnType<typeof fixture>) {
  expect(existsSync(copy.temp)).toBe(true);
  expect(existsSync(copy.marker)).toBe(true);
}

it('keeps every unmarked request even after 200 requests and ten minutes', async () => {
  const files = Array.from({ length: 205 }, () => {
    const directory = join(root, 'misc', randomUUID());
    mkdirSync(directory);
    const path = join(directory, 'result.json');
    writeFileSync(path, '{}');
    const old = new Date(now - 11 * 60 * 1000);
    utimesSync(directory, old, old);
    return path;
  });
  await pruneOutput(root, current, now);
  expect(files.filter(existsSync)).toHaveLength(files.length);
});

it('preserves old unmarked outputs, standalone exports and legacy request directories', async () => {
  for (const name of ['bookmarks', 'result.json', 'item-1.png', 'item-2.bin', 'export.pdf']) {
    const directory = join(root, 'misc', randomUUID());
    mkdirSync(directory);
    writeFileSync(join(directory, name), 'standalone');
    const old = new Date(created - 1000);
    utimesSync(directory, old, old);
    await pruneOutput(root, current, now);
    expect(existsSync(join(directory, name))).toBe(true);
  }
});

it.each([-1, 0, 1])('enforces the seven-day boundary with an offset of %i ms', async (delta) => {
  const copy = fixture();
  await pruneOutput(root, current, now + delta);
  await pruneOutput(root, current, now + delta);
  expect(existsSync(copy.temp)).toBe(delta < 0);
  expect(existsSync(copy.marker)).toBe(delta < 0);
  expect(existsSync(copy.directory)).toBe(delta < 0);
  expect(readFileSync(copy.formal, 'utf8')).toBe(body);
});

it('uses the later of the marker timestamp and file modification time', async () => {
  const fileNewer = fixture();
  const markerNewer = fixture();
  const date = new Date(created + 1);
  utimesSync(fileNewer.temp, date, date);
  writeJson(markerNewer.marker, { ...markerNewer.record, createdAt: date.toISOString() });
  await pruneOutput(root, current, now);
  expectRetained(fileNewer);
  expectRetained(markerNewer);
});

it('ignores future timestamps, invalid clocks, and the current request', async () => {
  const copy = fixture();
  const future = fixture();
  utimesSync(future.temp, new Date(now + 1), new Date(now + 1));
  await pruneOutput(root, current, NaN);
  await pruneOutput(root, current, Infinity);
  await pruneOutput(root, copy.directory, now);
  expectRetained(copy);
  expectRetained(future);
});

it('removes only the verified pair from a mixed request directory', async () => {
  const copy = fixture();
  const siblings = ['result.json', 'receipt.json', 'item-1.png', 'item-2.bin', 'standalone.pdf'];
  for (const name of siblings)
    writeFileSync(join(copy.directory, name), name.endsWith('.json') ? '{"ok":true}' : 'untouched');
  await pruneOutput(root, current, now);
  expect(readdirSync(copy.directory).sort()).toEqual(siblings.sort());
  expect(readFileSync(copy.formal, 'utf8')).toBe(body);
});

it('retains corrupt, malformed, mismatched and forged markers', async () => {
  const broken = fixture();
  writeFileSync(broken.marker, '{');
  const invalid = [
    { version: 2 },
    { kind: 'export' },
    { taskId: randomUUID() },
    { requestId: randomUUID() },
    { tempFileName: '../bookmarks' },
    { tempFileName: 'result.json' },
    { createdAt: '2025-02-30T00:00:00.000Z' },
    { createdAt: '1/1/2025' },
    { createdAt: new Date(now + 1).toISOString() },
    { formalPath: '' },
    { formalPath: 'relative' },
    { sizeBytes: -1 },
    { sizeBytes: 1.5 },
    { sizeBytes: 42 },
    { sha256: 'not a digest' },
    { sha256: '0'.repeat(64) },
  ].map((changes) => {
    const copy = fixture();
    writeJson(copy.marker, { ...copy.record, ...changes });
    return copy;
  });
  await pruneOutput(root, current, now);
  for (const copy of [broken, ...invalid]) expectRetained(copy);
});

it('never authorizes another file name, even with a matching digest and sidecar', async () => {
  const copy = fixture();
  unlinkSync(copy.marker);
  for (const name of ['result.json', 'item-1.png', 'item-2.bin', 'user.txt', 'trace.zip']) {
    const path = join(copy.directory, name);
    writeFileSync(path, body);
    utimesSync(path, new Date(created), new Date(created));
    writeJson(join(copy.directory, `.tmp-copy-${name}.marker.json`), {
      ...copy.record,
      tempFileName: name,
    });
  }
  const entries = readdirSync(copy.directory);
  await pruneOutput(root, current, now);
  expect(readdirSync(copy.directory)).toEqual(entries);
});

it.each(['active', 'running', 'paused', 'unknown', 'finished', 'cancelled'])(
  'requires a known terminal task status: %s',
  async (status) => {
    const id = randomUUID();
    const copy = fixture(id);
    writeLedger(id, status);
    await pruneOutput(root, current, now);
    const terminal = status === 'finished' || status === 'cancelled';
    expect(existsSync(copy.temp)).toBe(!terminal);
    expect(existsSync(dirname(copy.directory))).toBe(!terminal);
    expect(readFileSync(copy.formal, 'utf8')).toBe(body);
  },
);

it('does not assume termination when a task or ledger is missing, unreadable or corrupt', async () => {
  const id = randomUUID();
  const copy = fixture(id);
  const ledger = join(home, 'tasks.json');
  for (const value of [
    undefined,
    '{',
    '{"version":1,"tasks":{}}',
    '{"version":1,"tasks":[]}',
    JSON.stringify({ version: 1, tasks: { [id]: { id, status: 'finished' } } }),
  ]) {
    if (value) writeFileSync(ledger, value);
    await pruneOutput(root, current, now);
    expectRetained(copy);
  }
  rmSync(ledger);
  mkdirSync(ledger);
  await pruneOutput(root, current, now);
  expectRetained(copy);
});

it('requires the formal copy to exist as an independent regular file', async () => {
  const missing = fixture();
  rmSync(missing.formal);
  const directory = fixture();
  rmSync(directory.formal);
  mkdirSync(directory.formal);
  const empty = fixture();
  writeFileSync(empty.formal, '');
  await pruneOutput(root, current, now);
  for (const copy of [missing, directory, empty]) expectRetained(copy);
});

it('rejects a formal copy whose content differs from the marker digest', async () => {
  const sameLength = fixture();
  writeFileSync(sameLength.formal, 'bookmarks fiXture');
  const longer = fixture();
  writeFileSync(longer.formal, `${body}!`);
  const shorter = fixture();
  writeFileSync(shorter.formal, body.slice(1));
  await pruneOutput(root, current, now);
  for (const copy of [sameLength, longer, shorter]) expectRetained(copy);
});

it('rejects a hard link alias and a formal path inside the managed root', async () => {
  const alias = fixture();
  rmSync(alias.formal);
  linkSync(alias.temp, alias.formal);
  const inside = fixture();
  const managed = join(inside.directory, 'formal.html');
  writeFileSync(managed, body);
  writeJson(inside.marker, { ...inside.record, formalPath: managed });
  const self = fixture();
  writeJson(self.marker, { ...self.record, formalPath: self.temp });
  await pruneOutput(root, current, now);
  for (const copy of [alias, inside, self]) expectRetained(copy);
});

it('rejects symlinks and junctions anywhere in the candidate paths', async () => {
  const linkedTemp = fixture();
  const decoy = join(home, 'decoy');
  writeFileSync(decoy, body);
  rmSync(linkedTemp.temp);
  symlinkSync(decoy, linkedTemp.temp, 'file');
  const linkedFormal = fixture();
  rmSync(linkedFormal.formal);
  symlinkSync(linkedFormal.temp, linkedFormal.formal, 'file');
  const linkedMarker = fixture();
  rmSync(linkedMarker.marker);
  symlinkSync(linkedMarker.marker.replace(markerName, 'decoy-marker.json'), linkedMarker.marker);
  writeJson(linkedMarker.marker.replace(markerName, 'decoy-marker.json'), linkedMarker.record);
  const linkedDirectory = fixture();
  const moved = join(home, 'moved');
  renameSync(linkedDirectory.directory, moved);
  symlinkSync(moved, linkedDirectory.directory, 'junction');
  await pruneOutput(root, current, now);
  for (const copy of [linkedTemp, linkedFormal, linkedMarker, linkedDirectory])
    expectRetained(copy);
});

it('retains copies referenced by workflows, receipts, siblings or the task ledger', async () => {
  const workflowAbs = fixture();
  const workflowEscaped = fixture();
  const workflowRel = fixture();
  const nestedPath = (value: unknown) =>
    Array.from({ length: 66 }).reduce<unknown>((acc) => ({ nested: acc }), value);
  writeJson(join(home, 'workflows.json'), {
    version: 2,
    pinnedWorkflowId: null,
    workflows: [
      { id: 'wf-abs', output: workflowAbs.temp.toUpperCase() },
      { id: 'wf-escaped', output: workflowEscaped.temp },
      { id: 'wf-rel', output: `misc/${basename(workflowRel.directory)}/bookmarks` },
    ],
  });

  const receiptRef = fixture();
  writeJson(join(receiptRef.directory, 'result.json'), { artifact: 'bookmarks' });
  const textSiblingRef = fixture();
  writeFileSync(
    join(textSiblingRef.directory, 'notes.txt'),
    `kept at ${textSiblingRef.temp.replace(/\\/g, '/')}`,
  );
  const corruptSibling = fixture();
  writeFileSync(join(corruptSibling.directory, 'result.json'), '{');
  const dirSibling = fixture();
  mkdirSync(join(dirSibling.directory, 'nested'));

  const taskId = randomUUID();
  const ledgerRef = fixture(taskId);
  writeLedger(taskId, 'finished', {
    pages: [{ url: 'https://example.test', note: ledgerRef.temp }],
  });

  await pruneOutput(root, current, now);
  for (const copy of [
    workflowAbs,
    workflowEscaped,
    workflowRel,
    receiptRef,
    textSiblingRef,
    corruptSibling,
    dirSibling,
    ledgerRef,
  ]) {
    expectRetained(copy);
  }

  const deepWorkflow = fixture();
  writeJson(join(home, 'workflows.json'), {
    version: 2,
    pinnedWorkflowId: null,
    workflows: [{ id: 'wf-deep', data: nestedPath(deepWorkflow.temp) }],
  });
  await pruneOutput(root, current, now);
  expectRetained(deepWorkflow);

  writeFileSync(join(home, 'workflows.json'), '{');
  await pruneOutput(root, current, now);
  expectRetained(deepWorkflow);

  rmSync(join(home, 'workflows.json'));
  mkdirSync(join(home, 'workflows.json'));
  await pruneOutput(root, current, now);
  expectRetained(deepWorkflow);
});

it('re-verifies inside the shared lock and retains on concurrent mutations', async () => {
  const realAcquireLock = cliFiles.acquireLock;
  const runWithMutation = async (mutate: () => void) => {
    jest.spyOn(cliFiles, 'acquireLock').mockImplementation((target, options) => {
      mutate();
      return realAcquireLock(target, options);
    });
    await pruneOutput(root, current, now);
    jest.restoreAllMocks();
  };

  const refAdded = fixture();
  await runWithMutation(() => {
    writeJson(join(refAdded.directory, 'result.json'), { path: refAdded.temp });
  });
  expectRetained(refAdded);

  const taskId = randomUUID();
  const taskResumed = fixture(taskId);
  writeLedger(taskId, 'finished');
  await runWithMutation(() => {
    writeLedger(taskId, 'active');
  });
  expectRetained(taskResumed);
  rmSync(join(home, 'tasks.json'));

  const formalChanged = fixture();
  await runWithMutation(() => {
    writeFileSync(formalChanged.formal, 'bookmarks fiXture');
  });
  expectRetained(formalChanged);

  const tempSwapped = fixture();
  const decoy = join(home, 'toctou-decoy');
  writeFileSync(decoy, body);
  await runWithMutation(() => {
    rmSync(tempSwapped.temp);
    symlinkSync(decoy, tempSwapped.temp, 'file');
  });
  expectRetained(tempSwapped);
  expect(readFileSync(decoy, 'utf8')).toBe(body);

  const formalSwapped = fixture();
  await runWithMutation(() => {
    rmSync(formalSwapped.formal);
    symlinkSync(formalSwapped.temp, formalSwapped.formal, 'file');
  });
  expectRetained(formalSwapped);

  const markerSwapped = fixture();
  await runWithMutation(() => {
    const next = { ...markerSwapped.record, createdAt: new Date(created + 1000).toISOString() };
    rmSync(markerSwapped.marker);
    writeJson(markerSwapped.marker, next);
  });
  expectRetained(markerSwapped);
});

it('writes validated temporary-copy markers and rejects unsafe inputs', async () => {
  const valid = fixture();
  rmSync(valid.marker);
  const createdAt = new Date(created).toISOString();
  const markerPath = await writeTemporaryCopyMarker(root, {
    ...valid.input,
    createdAt,
  });
  expect(markerPath).toBe(valid.marker);
  expect(JSON.parse(readFileSync(markerPath, 'utf8'))).toEqual(valid.record);
  expect(readdirSync(valid.directory).some((name) => name.endsWith('.tmp'))).toBe(false);

  const badInputs = [
    { ...valid.input, requestId: 'not-a-uuid' },
    { ...valid.input, taskId: 'not-a-uuid' },
    { ...valid.input, tempFileName: 'result.json' },
    { ...valid.input, tempFileName: '../bookmarks' },
    { ...valid.input, createdAt: '2025-02-30T00:00:00.000Z' },
    { ...valid.input, formalPath: 'relative.html' },
    { ...valid.input, formalPath: join(valid.directory, 'inside.html') },
  ];
  for (const input of badInputs) {
    await expect(writeTemporaryCopyMarker(root, input)).rejects.toThrow();
  }

  const referenced = fixture();
  rmSync(referenced.marker);
  writeJson(join(referenced.directory, 'result.json'), { path: referenced.temp });
  await expect(writeTemporaryCopyMarker(root, referenced.input)).rejects.toThrow();
  expect(existsSync(referenced.marker)).toBe(false);

  const mismatched = fixture();
  rmSync(mismatched.marker);
  writeFileSync(mismatched.formal, 'different content');
  await expect(writeTemporaryCopyMarker(root, mismatched.input)).rejects.toThrow();
  expect(existsSync(mismatched.marker)).toBe(false);

  const aliased = fixture();
  rmSync(aliased.marker);
  rmSync(aliased.formal);
  linkSync(aliased.temp, aliased.formal);
  await expect(writeTemporaryCopyMarker(root, aliased.input)).rejects.toThrow();
  expect(existsSync(aliased.marker)).toBe(false);

  const mutated = fixture();
  rmSync(mutated.marker);
  const realAcquireLock = cliFiles.acquireLock;
  jest.spyOn(cliFiles, 'acquireLock').mockImplementation((target, options) => {
    writeJson(join(mutated.directory, 'result.json'), { ref: 'bookmarks' });
    return realAcquireLock(target, options);
  });
  await expect(writeTemporaryCopyMarker(root, mutated.input)).rejects.toThrow();
  expect(existsSync(mutated.marker)).toBe(false);
});

it('marks only independent, unreferenced, successful bookmark exports in command-client', async () => {
  const token = 'a'.repeat(64);
  writeFileSync(join(home, 'token'), token, { mode: 0o600 });
  const exportBody =
    '<!DOCTYPE NETSCAPE-Bookmark-file-1><DL><DT><A HREF="https://example.test">Example</A></DL>';
  let hostResult: Record<string, unknown> = {};
  const server = createServer((req, res) => {
    if (req.headers['x-browserpaw-token'] !== token) {
      res.writeHead(401).end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ result: hostResult }));
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP port');
  try {
    writeFileSync(
      join(home, 'host.json'),
      JSON.stringify({ port: address.port, pid: process.pid, version: CURRENT_VERSION }),
    );
    jest.replaceProperty(process, 'env', {
      ...process.env,
      BROWSERPAW_HOME: home,
      BROWSERPAW_NO_UPDATE_CHECK: '1',
      BROWSERPAW_NO_AUTO_UPDATE: '1',
    });
    const stdout: string[] = [];
    jest.spyOn(console, 'log').mockImplementation((...args) => {
      stdout.push(args.map(String).join(' '));
    });
    const { runCommands } = await import('./command-client');

    const runExport = async (outPath: string, result: Record<string, unknown>) => {
      stdout.length = 0;
      hostResult = result;
      const code = await runCommands(['bookmark', 'export', '--out', outPath, '--json']);
      const receipt = JSON.parse(stdout[0] ?? '{}') as { ok?: boolean; requestId?: string };
      return {
        code,
        receipt,
        directory: join(root, 'misc', String(receipt.requestId)),
      };
    };

    const okOut = join(home, 'exported-ok.html');
    const ok = await runExport(okOut, {
      content: [{ type: 'text', text: exportBody }],
      structuredContent: { count: 1 },
    });
    expect(ok.code).toBe(0);
    expect(ok.receipt.ok).toBe(true);
    expect(readFileSync(okOut, 'utf8')).toBe(exportBody);
    const writtenMarker = join(ok.directory, markerName);
    expect(existsSync(writtenMarker)).toBe(true);
    expect(JSON.parse(readFileSync(writtenMarker, 'utf8'))).toMatchObject({
      version: 1,
      kind: 'temporary-copy',
      taskId: null,
      requestId: ok.receipt.requestId,
      tempFileName: 'bookmarks',
      formalPath: okOut,
      sizeBytes: Buffer.byteLength(exportBody),
      sha256: createHash('sha256').update(exportBody).digest('hex'),
    });

    const refOut = join(home, 'exported-ref.html');
    const refRun = await runExport(refOut, {
      content: [{ type: 'text', text: exportBody }],
      structuredContent: { note: 'bookmarks' },
    });
    expect(refRun.code).toBe(0);
    expect(readFileSync(refOut, 'utf8')).toBe(exportBody);
    expect(existsSync(join(refRun.directory, markerName))).toBe(false);

    const taskMismatchOut = join(home, 'exported-task-mismatch.html');
    const taskMismatch = await runExport(taskMismatchOut, {
      content: [{ type: 'text', text: exportBody }],
      structuredContent: { taskId: randomUUID() },
    });
    expect(taskMismatch.code).toBe(0);
    expect(readFileSync(taskMismatchOut, 'utf8')).toBe(exportBody);
    expect(existsSync(join(taskMismatch.directory, markerName))).toBe(false);

    const softFailOut = join(home, 'exported-soft-fail.html');
    const softFail = await runExport(softFailOut, {
      content: [{ type: 'text', text: exportBody }],
      structuredContent: { ok: false, error: 'partial failure' },
    });
    expect(softFail.code).toBe(1);
    expect(existsSync(join(softFail.directory, markerName))).toBe(false);

    const lockFailOut = join(home, 'exported-lock-fail.html');
    jest.spyOn(cliFiles, 'acquireLock').mockImplementation(() => {
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    });
    const lockFail = await runExport(lockFailOut, {
      content: [{ type: 'text', text: exportBody }],
      structuredContent: { count: 1 },
    });
    expect(lockFail.code).toBe(0);
    expect(readFileSync(lockFailOut, 'utf8')).toBe(exportBody);
    expect(existsSync(join(lockFail.directory, markerName))).toBe(false);
  } finally {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
});
