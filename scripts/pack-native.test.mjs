import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  REQUIRED_NATIVE_PACKAGE_DIRECTORIES,
  REQUIRED_NATIVE_PACKAGE_FILES,
  assertRequiredNativePackageEntries,
  normalizeTarballEntries,
  packNativeTarball,
} from './pack-native.mjs';

const COMPLETE_ENTRIES = [
  ...REQUIRED_NATIVE_PACKAGE_FILES,
  ...REQUIRED_NATIVE_PACKAGE_DIRECTORIES.map((directory) => `${directory}/fixture.bin`),
];

test('tarball entry normalization rejects traversal and non-package roots', () => {
  const stdout = ['package/', ...COMPLETE_ENTRIES.map((entry) => `package/${entry}`)].join('\n');
  assert.deepEqual(normalizeTarballEntries(stdout), COMPLETE_ENTRIES);
  assert.throws(() => normalizeTarballEntries('package/../escape.js'), /Unsafe tarball entry/);
  assert.throws(() => normalizeTarballEntries('outside/package.json'), /outside package/);
});

test('required native package entries cover CLI, host, extension, skill, recipes, and notices', () => {
  assert.doesNotThrow(() => assertRequiredNativePackageEntries(COMPLETE_ENTRIES));
  assert.throws(
    () =>
      assertRequiredNativePackageEntries(
        COMPLETE_ENTRIES.filter((entry) => entry !== 'dist/v5/host.cjs'),
      ),
    /dist\/v5\/host\.cjs/,
  );
  assert.throws(
    () =>
      assertRequiredNativePackageEntries(
        COMPLETE_ENTRIES.filter((entry) => !entry.startsWith('dist/v5/recipes/')),
      ),
    /dist\/v5\/recipes\//,
  );
});

test('packNativeTarball validates the npm filename and tarball contents', async () => {
  const root = mkdtempSync(join(tmpdir(), 'paw-pack-native-'));
  try {
    mkdirSync(join(root, 'app', 'native-server'), { recursive: true });
    const packDestination = join(root, 'pack');
    const runNpm = () => ({
      status: 0,
      stdout: JSON.stringify([{ filename: 'browserpaw-1.0.0.tgz', files: [] }]),
      stderr: '',
    });
    const runTar = () => ({
      status: 0,
      stdout: COMPLETE_ENTRIES.map((entry) => `package/${entry}`).join('\n'),
      stderr: '',
    });

    const packed = await packNativeTarball({
      repoRoot: root,
      packDestination,
      runNpm,
      runTar,
    });
    assert.equal(packed.tarball, join(packDestination, 'browserpaw-1.0.0.tgz'));
    assert.deepEqual(packed.entries, COMPLETE_ENTRIES);

    await assert.rejects(
      () =>
        packNativeTarball({
          repoRoot: root,
          packDestination,
          runNpm: () => ({
            status: 0,
            stdout: JSON.stringify([{ filename: '../escape.tgz' }]),
            stderr: '',
          }),
          runTar,
        }),
      /unsafe tarball filename/,
    );

    await assert.rejects(
      () =>
        packNativeTarball({
          repoRoot: root,
          packDestination,
          runNpm,
          runTar: () => ({
            status: 0,
            stdout: 'package/../escape.js',
            stderr: '',
          }),
        }),
      /Unsafe tarball entry/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
