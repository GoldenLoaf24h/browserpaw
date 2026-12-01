import { createHash } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { isNewerVersion, parseSemver } from 'chrome-mcp-shared';

const provenanceName = 'browserpaw-build.json';
const { assertNoLinks } = require('./cli-files.cjs') as { assertNoLinks(path: string): void };

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function readExtensionManifest(directory: string) {
  const path = join(directory, 'manifest.json');
  assertNoLinks(path);
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  if (
    manifest?.name !== 'browserpaw' ||
    typeof manifest.key !== 'string' ||
    !Buffer.from(manifest.key, 'base64').length ||
    typeof manifest.version !== 'string' ||
    !parseSemver(manifest.version)
  )
    throw new Error('Invalid BrowserPaw extension manifest.');
  const id = sha256(Buffer.from(manifest.key, 'base64'))
    .slice(0, 32)
    .replace(/[\da-f]/g, (digit) => String.fromCharCode(97 + Number.parseInt(digit, 16)));
  return { id, version: manifest.version as string };
}

export function inspectExtension(directory: string) {
  const manifest = readExtensionManifest(directory);
  const provenancePath = join(directory, provenanceName);
  assertNoLinks(provenancePath);
  const bytes = readFileSync(provenancePath);
  const evidence = JSON.parse(bytes.toString('utf8'));
  if (
    !/^paw-[a-z0-9-]+$/.test(evidence?.buildId) ||
    evidence.buildMode !== 'production' ||
    !evidence.artifacts ||
    !Object.prototype.hasOwnProperty.call(evidence.artifacts, 'manifest.json')
  )
    throw new Error('Invalid extension build provenance.');
  const files = new Set<string>();
  function visit(path: string, prefix = '') {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const absolute = join(path, entry.name);
      const relative = prefix + entry.name;
      if (entry.isDirectory()) visit(absolute, relative + '/');
      else if (!entry.isFile()) throw new Error(`Invalid extension entry: ${relative}`);
      else if (relative !== provenanceName) {
        if (
          !Object.prototype.hasOwnProperty.call(evidence.artifacts, relative) ||
          sha256(readFileSync(absolute)) !== evidence.artifacts[relative]
        )
          throw new Error(`Extension file differs from build provenance: ${relative}`);
        files.add(relative);
      }
    }
  }
  visit(directory);
  if (files.size !== Object.keys(evidence.artifacts).length)
    throw new Error('Extension files are missing from the recorded build.');
  return { ...manifest, buildId: evidence.buildId as string, digest: sha256(bytes), files };
}

export interface ExtensionInstallState {
  extensionId: string;
  extensionDigest?: string;
  extensionUnmanaged?: boolean;
}

export function ownsInstalledExtension(target: string, previous: ExtensionInstallState): boolean {
  try {
    const installed = inspectExtension(target);
    return (
      installed.id === previous.extensionId &&
      !previous.extensionUnmanaged &&
      (!previous.extensionDigest || installed.digest === previous.extensionDigest)
    );
  } catch {
    return false;
  }
}

export function stageBundledExtension(
  source: string,
  bundled: ReturnType<typeof inspectExtension>,
  target: string,
  previous: ExtensionInstallState | undefined,
) {
  assertNoLinks(target);
  const exists = lstatSync(target, { throwIfNoEntry: false });
  const nonempty = Boolean(exists && readdirSync(target).length);
  let installed: ReturnType<typeof inspectExtension> | undefined;
  if (nonempty) {
    try {
      installed = inspectExtension(target);
    } catch {
      return { bundled, prepared: false, preserved: true };
    }
    if (
      installed.id !== bundled.id ||
      (previous && installed.id !== previous.extensionId) ||
      (previous?.extensionDigest && installed.digest !== previous.extensionDigest) ||
      isNewerVersion(installed.version, bundled.version)
    )
      return { bundled, prepared: false, preserved: true };
    if (installed.digest === bundled.digest)
      return { bundled, prepared: false, digest: installed.digest };
    if (!previous || previous.extensionUnmanaged)
      return { bundled, prepared: false, preserved: true };
  }
  replaceExtensionFiles(source, target, bundled, installed?.files ?? new Set());
  return { bundled, prepared: true, digest: bundled.digest };
}

function replaceExtensionFiles(
  source: string,
  target: string,
  bundled: ReturnType<typeof inspectExtension>,
  previousFiles: ReadonlySet<string>,
) {
  const staging = mkdtempSync(target + '.staging-');
  const incoming = join(staging, 'incoming');
  const backup = join(staging, 'backup');
  const changed: string[] = [];
  const oldFiles = new Set(previousFiles);
  if (oldFiles.size > 0) oldFiles.add(provenanceName);
  const nextFiles = [
    ...[...bundled.files].filter((file) => file !== 'manifest.json'),
    'manifest.json',
    provenanceName,
  ];
  let keepBackup = false;
  try {
    cpSync(source, incoming, { recursive: true, dereference: false });
    if (inspectExtension(incoming).digest !== bundled.digest)
      throw new Error('Staged extension differs from the bundled build.');
    mkdirSync(target, { recursive: true });
    for (const file of oldFiles) {
      const saved = join(backup, file);
      mkdirSync(dirname(saved), { recursive: true });
      copyFileSync(join(target, file), saved);
    }
    const nextSet = new Set(nextFiles);
    for (const file of oldFiles) {
      if (nextSet.has(file)) continue;
      unlinkSync(join(target, file));
      changed.push(file);
    }
    for (const file of nextFiles) {
      const destination = join(target, file);
      assertNoLinks(destination);
      mkdirSync(dirname(destination), { recursive: true });
      renameSync(join(incoming, file), destination);
      changed.push(file);
    }
    if (inspectExtension(target).digest !== bundled.digest)
      throw new Error('Installed extension differs from the bundled build.');
  } catch (error) {
    try {
      for (const file of changed.reverse()) {
        const destination = join(target, file);
        if (oldFiles.has(file)) renameSync(join(backup, file), destination);
        else unlinkSync(destination);
      }
    } catch (restoreError) {
      keepBackup = true;
      throw new Error(
        `Extension rollback needs recovery from ${backup}: ${String(error)}; ${String(restoreError)}`,
      );
    }
    throw error;
  } finally {
    if (!keepBackup) rmSync(staging, { recursive: true, force: true });
  }
}
