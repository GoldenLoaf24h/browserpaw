import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { CURRENT_VERSION } from 'chrome-mcp-shared';
import {
  inspectExtension,
  ownsInstalledExtension,
  stageBundledExtension,
} from './cli-extension-install';

const provenance = 'browserpaw-build.json';

function writeExtension(directory: string, buildId: string, files: Record<string, string>) {
  const manifest = JSON.stringify({
    name: 'browserpaw',
    version: CURRENT_VERSION,
    key: Buffer.from('test extension key').toString('base64'),
    description: buildId,
  });
  const artifacts = Object.fromEntries(
    Object.entries({ ...files, 'manifest.json': manifest }).map(([name, contents]) => {
      const location = path.join(directory, name);
      fs.mkdirSync(path.dirname(location), { recursive: true });
      fs.writeFileSync(location, contents, 'utf8');
      return [name, createHash('sha256').update(contents).digest('hex')];
    }),
  );
  fs.writeFileSync(
    path.join(directory, provenance),
    JSON.stringify({ buildId, buildMode: 'production', artifacts }),
    'utf8',
  );
  return inspectExtension(directory);
}

describe('managed extension deployment', () => {
  let root: string;
  let source: string;
  let target: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(tmpdir(), 'browserpaw-install-extension-'));
    source = path.join(root, 'bundle');
    target = path.join(root, 'extension');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function prepareUpgrade() {
    const original = writeExtension(target, 'paw-old', {
      'popup.html': 'old popup',
      'chunks/obsolete.js': 'old asset',
    });
    const bundled = writeExtension(source, 'paw-new', {
      'popup.html': 'new popup',
      'chunks/new.js': 'new asset',
    });
    const previous = { extensionId: original.id, extensionDigest: original.digest };
    return { original, bundled, previous };
  }

  it('stages a same-version rebuild and verifies the installed file inventory', () => {
    const { bundled, previous } = prepareUpgrade();
    const rename = jest.spyOn(fs, 'renameSync');

    expect(stageBundledExtension(source, bundled, target, previous)).toEqual({
      bundled,
      prepared: true,
      digest: bundled.digest,
    });

    expect(inspectExtension(target)).toEqual(bundled);
    expect(fs.existsSync(path.join(target, 'chunks', 'obsolete.js'))).toBe(false);
    expect(
      rename.mock.calls.map(([, destination]) => path.basename(String(destination))).slice(-2),
    ).toEqual(['manifest.json', provenance]);
    expect(fs.readdirSync(root).sort()).toEqual(['bundle', 'extension']);
  });

  it('restores overwritten and obsolete assets and removes new files on final evidence failure', () => {
    const { original, bundled, previous } = prepareUpgrade();
    const evidencePath = path.join(target, provenance);
    const rename = fs.renameSync;
    jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === evidencePath && path.basename(path.dirname(String(from))) === 'incoming') {
        expect(fs.readFileSync(path.join(target, 'popup.html'), 'utf8')).toBe('new popup');
        expect(fs.readFileSync(path.join(target, 'chunks', 'new.js'), 'utf8')).toBe('new asset');
        expect(fs.existsSync(path.join(target, 'chunks', 'obsolete.js'))).toBe(false);
        throw new Error('simulated provenance replacement failure');
      }
      rename(from, to);
    });

    expect(() => stageBundledExtension(source, bundled, target, previous)).toThrow(
      'simulated provenance replacement failure',
    );
    expect(inspectExtension(target)).toEqual(original);
    expect(ownsInstalledExtension(target, previous)).toBe(true);
    expect(fs.readdirSync(root).sort()).toEqual(['bundle', 'extension']);

    jest.restoreAllMocks();
    expect(stageBundledExtension(source, bundled, target, previous).prepared).toBe(true);
    expect(inspectExtension(target)).toEqual(bundled);
  });

  it('preserves a valid extension marked as unmanaged', () => {
    const { original, bundled, previous } = prepareUpgrade();
    const unmanaged = { ...previous, extensionUnmanaged: true };

    expect(stageBundledExtension(source, bundled, target, unmanaged)).toEqual({
      bundled,
      prepared: false,
      preserved: true,
    });
    expect(inspectExtension(target)).toEqual(original);
    expect(ownsInstalledExtension(target, unmanaged)).toBe(false);
    expect(fs.readdirSync(root).sort()).toEqual(['bundle', 'extension']);
  });
});
