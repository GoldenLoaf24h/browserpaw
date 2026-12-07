import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const FORBIDDEN_FILE_PATTERNS = [
  /^browserpaw-build\.json$/i,
  /\.map$/i,
  /\.md$/i,
  /(?:^|\/)\.env(?:\.|$)/i,
  /(?:^|\/)(?:\.DS_Store|Thumbs\.db)$/i,
];

const FORBIDDEN_JS_PATTERNS = [
  { id: 'no-eval', pattern: /\beval\s*\(/g, reason: 'MV3 Blue Argon prohibits eval()' },
  {
    id: 'no-new-function',
    pattern: /\bnew\s+Function\b/g,
    reason: 'MV3 Blue Argon prohibits new Function()',
  },
  {
    id: 'no-function-ctor',
    pattern: /\bFunction\s*\(/g,
    reason: 'MV3 Blue Argon prohibits Function() constructor',
  },
  {
    id: 'no-document-write',
    pattern: /\bdocument\.write\s*\(/g,
    reason: 'Avoid unsafe document.write()',
  },
  {
    id: 'no-import-scripts',
    pattern: /\bimportScripts\s*\(/g,
    reason: 'MV3 prohibits dynamic remote script loading',
  },
  {
    id: 'no-storage-sync',
    pattern: /\bstorage\.sync\b/g,
    reason: 'Privacy disclosure declares local-only storage',
  },
  {
    id: 'no-offstore-update-fetcher',
    pattern: /application\/vnd\.github|browserpaw_version_cache/g,
    reason: 'Store builds must rely solely on store updates and never fetch GitHub Releases',
  },
];

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let index = 0; index < buffer.length; index += 1) {
    crc = CRC32_TABLE[(crc ^ buffer[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function createZipBuffer(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const dosTime = 0;
  const dosDate = ((2026 - 1980) << 9) | (12 << 5) | 3;

  for (const file of files) {
    const nameBytes = Buffer.from(file.relPath, 'utf8');
    const uncompressed = file.data;
    const compressed = deflateRawSync(uncompressed, { level: 9 });
    const checksum = crc32(uncompressed);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBytes, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBytes);

    offset += localHeader.length + nameBytes.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const endRecord = Buffer.alloc(22);
  endRecord.writeUInt32LE(0x06054b50, 0);
  endRecord.writeUInt16LE(0, 4);
  endRecord.writeUInt16LE(0, 6);
  endRecord.writeUInt16LE(files.length, 8);
  endRecord.writeUInt16LE(files.length, 10);
  endRecord.writeUInt32LE(centralDir.length, 12);
  endRecord.writeUInt32LE(offset, 16);
  endRecord.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, endRecord]);
}

function collectFiles(rootDir, currentDir = rootDir, entries = []) {
  const dirents = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const dirent of dirents) {
    const fullPath = join(currentDir, dirent.name);
    if (dirent.isDirectory()) {
      collectFiles(rootDir, fullPath, entries);
    } else if (dirent.isFile()) {
      entries.push({
        relPath: relative(rootDir, fullPath).replace(/\\/g, '/'),
        fullPath,
        data: readFileSync(fullPath),
      });
    }
  }
  return entries;
}

function readPngDimensions(buffer) {
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buffer.length < 24 || !buffer.subarray(0, 8).equals(pngSig)) {
    return null;
  }
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
  };
}

function assertRelativeEntry(relPath, fileMap, label) {
  const cleaned = String(relPath || '').replace(/^\//, '');
  if (!cleaned || cleaned.includes('..') || /^[a-zA-Z]:/.test(cleaned)) {
    throw new Error(`Invalid manifest path for ${label}: ${String(relPath)}`);
  }
  if (!fileMap.has(cleaned)) {
    throw new Error(`Missing manifest asset for ${label}: ${cleaned}`);
  }
  return cleaned;
}

/**
 * Audit a built store package against MV3 hardening rules shared by the
 * Chrome Web Store and Microsoft Edge Add-ons, plus profile-specific checks.
 */
export function auditStoreBuild(outDir, expectedVersion, profile) {
  const files = collectFiles(outDir);
  const fileMap = new Map(files.map((entry) => [entry.relPath, entry]));
  const errors = [];
  const shortLabel = profile.shortLabel;

  for (const file of files) {
    for (const forbidden of FORBIDDEN_FILE_PATTERNS) {
      if (forbidden.test(file.relPath)) {
        errors.push(`Forbidden file present in ${shortLabel} bundle: ${file.relPath}`);
      }
    }
  }

  for (const required of ['manifest.json', 'LICENSE', 'NOTICE']) {
    if (!fileMap.has(required)) {
      errors.push(`Missing required file: ${required}`);
    }
  }

  const manifestEntry = fileMap.get('manifest.json');
  const manifest = manifestEntry ? JSON.parse(manifestEntry.data.toString('utf8')) : null;
  if (!manifest) {
    throw new Error(`${shortLabel} build is missing manifest.json`);
  }

  if (manifest.manifest_version !== 3) {
    errors.push(`manifest_version must be 3, got ${manifest.manifest_version}`);
  }
  if (manifest.version !== expectedVersion) {
    errors.push(`manifest.version (${manifest.version}) !== expected (${expectedVersion})`);
  }
  if ('key' in manifest) {
    errors.push(`manifest.json must not include "key" for ${profile.storeName} upload`);
  }
  if (typeof manifest.name !== 'string' || !manifest.name.trim() || manifest.name.length > 75) {
    errors.push(`Invalid manifest.name: ${String(manifest.name)}`);
  }
  if (
    typeof manifest.description !== 'string' ||
    !manifest.description.trim() ||
    manifest.description.length > 132
  ) {
    errors.push(
      `manifest.description must be 1..132 chars, got ${manifest.description?.length ?? 0}`,
    );
  }

  const csp = manifest.content_security_policy?.extension_pages || '';
  if (!csp.includes("script-src 'self'") || /unsafe-eval|unsafe-inline/i.test(csp)) {
    errors.push(`CSP failed strict MV3 check: ${csp}`);
  }

  const iconChecks = [];
  const iconTables = [
    ['manifest.icons', manifest.icons || {}],
    ['manifest.action.default_icon', manifest.action?.default_icon || {}],
  ];
  for (const [label, table] of iconTables) {
    for (const [sizeKey, rel] of Object.entries(table)) {
      const cleaned = assertRelativeEntry(rel, fileMap, `${label}[${sizeKey}]`);
      const expectedPx = Number.parseInt(sizeKey, 10);
      const dims = readPngDimensions(fileMap.get(cleaned).data);
      if (!dims || dims.width !== expectedPx || dims.height !== expectedPx) {
        errors.push(
          `Icon dimension mismatch for ${label}[${sizeKey}] (${cleaned}): got ${dims ? `${dims.width}x${dims.height}` : 'not a PNG'}`,
        );
      } else {
        iconChecks.push({
          label: `${label}[${sizeKey}]`,
          path: cleaned,
          width: dims.width,
          height: dims.height,
        });
      }
    }
  }

  assertRelativeEntry(manifest.action?.default_popup, fileMap, 'action.default_popup');
  assertRelativeEntry(manifest.background?.service_worker, fileMap, 'background.service_worker');
  assertRelativeEntry(manifest.options_ui?.page, fileMap, 'options_ui.page');
  for (const cs of manifest.content_scripts || []) {
    for (const js of cs.js || []) assertRelativeEntry(js, fileMap, 'content_scripts.js');
  }
  for (const war of manifest.web_accessible_resources || []) {
    for (const resource of war.resources || []) {
      assertRelativeEntry(resource, fileMap, 'web_accessible_resources');
    }
  }

  const jsViolations = [];
  const embeddedUrls = new Set();
  const urlRegex = /https?:\/\/[A-Za-z0-9._:/?=&%#-]+/g;
  for (const file of files) {
    if (!file.relPath.endsWith('.js')) continue;
    const text = file.data.toString('utf8');
    for (const match of text.matchAll(urlRegex)) {
      embeddedUrls.add(`${file.relPath} -> ${match[0]}`);
    }
    for (const rule of FORBIDDEN_JS_PATTERNS) {
      const matches = [...text.matchAll(rule.pattern)];
      if (matches.length > 0) {
        jsViolations.push({
          file: file.relPath,
          rule: rule.id,
          count: matches.length,
          reason: rule.reason,
        });
        errors.push(
          `${rule.id} failed in ${file.relPath} (${matches.length} hit(s)): ${rule.reason}`,
        );
      }
    }
  }

  if (profile.extraManifestChecks) {
    profile.extraManifestChecks(manifest, errors);
  }

  return {
    passed: errors.length === 0,
    errors,
    files,
    manifest,
    iconChecks,
    jsViolations,
    embeddedUrls: [...embeddedUrls].sort(),
  };
}

export function buildAndPackStore(root, profile) {
  const rootPkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
  const projectVersion = rootPkg.version;
  const version = profile.manifestRevision
    ? `${projectVersion}.${profile.manifestRevision}`
    : projectVersion;
  const extRoot = resolve(root, 'app/chrome-extension');
  const tmpBuildDir = resolve(extRoot, '.wxt/tmp-build');
  const storeBaseOut = resolve(extRoot, profile.outBaseRelative);
  const storeOutDir = resolve(storeBaseOut, 'chrome-mv3');
  const artifactsDir = resolve(root, profile.artifactsRelative);

  mkdirSync(tmpBuildDir, { recursive: true });
  mkdirSync(artifactsDir, { recursive: true });
  rmSync(storeBaseOut, { recursive: true, force: true });

  const pnpmCmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  const built = spawnSync(pnpmCmd, ['--filter', 'chrome-mcp-server', 'build'], {
    cwd: root,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    timeout: 180000,
    env: {
      ...process.env,
      [profile.envKey]: '1',
      TEMP: tmpBuildDir,
      TMP: tmpBuildDir,
      TMPDIR: tmpBuildDir,
    },
  });
  if (built.error) throw built.error;
  if (built.status !== 0) {
    throw new Error(
      `${profile.shortLabel} extension build failed (exit ${built.status}):\n${built.stdout}\n${built.stderr}`,
    );
  }

  if (profile.manifestRevision) {
    const manifestPath = resolve(storeOutDir, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    if (manifest.version !== projectVersion) {
      throw new Error(`Extension build version ${manifest.version} must match ${projectVersion}.`);
    }
    manifest.version = version;
    manifest.version_name = projectVersion;
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  }

  const audit = auditStoreBuild(storeOutDir, version, profile);
  if (!audit.passed) {
    throw new Error(
      `${profile.storeName} compliance audit failed:\n- ${audit.errors.join('\n- ')}`,
    );
  }

  const zipFilename = `${profile.zipPrefix}-${version}.zip`;
  const zipPath = resolve(artifactsDir, zipFilename);
  const zipBuffer = createZipBuffer(audit.files);
  writeFileSync(zipPath, zipBuffer);

  const zipSize = statSync(zipPath).size;
  if (zipSize > 2 * 1024 * 1024) {
    throw new Error(`${profile.shortLabel} ZIP unexpectedly exceeded 2 MiB: ${zipSize} bytes`);
  }
  const sha256 = createHash('sha256').update(zipBuffer).digest('hex');

  const report = {
    generatedAt: new Date().toISOString(),
    version,
    passed: true,
    zipPath,
    zipFilename,
    sizeBytes: zipSize,
    sha256,
    entryCount: audit.files.length,
    manifest: {
      manifest_version: audit.manifest.manifest_version,
      name: audit.manifest.name,
      version: audit.manifest.version,
      version_name: audit.manifest.version_name,
      description: audit.manifest.description,
      descriptionLength: audit.manifest.description.length,
      hasKey: 'key' in audit.manifest,
      permissions: audit.manifest.permissions,
      host_permissions: audit.manifest.host_permissions,
      csp: audit.manifest.content_security_policy?.extension_pages,
    },
    staticSecurityChecks: {
      evalOrNewFunctionHits: 0,
      documentWriteHits: 0,
      importScriptsHits: 0,
      storageSyncHits: 0,
      offStoreUpdateFetcherHits: 0,
    },
    iconChecksCount: audit.iconChecks.length,
    embeddedUrls: audit.embeddedUrls,
    ...(profile.extraReport ? profile.extraReport(audit.manifest) : {}),
  };

  writeFileSync(
    resolve(artifactsDir, profile.auditFileName),
    JSON.stringify(report, null, 2) + '\n',
    'utf8',
  );

  const diffSummary = {
    sourceBuildDir: storeOutDir,
    storeZip: zipPath,
    sha256,
    sizeBytes: zipSize,
    entryCount: audit.files.length,
    [profile.hardeningKey]: {
      removedKey: true,
      removedInternalBuildProvenance: true,
      removedScriptingNewFunctionFallback: true,
      disabledOffStoreGithubUpdateCheck: true,
      name: audit.manifest.name,
      description: audit.manifest.description,
      descriptionLength: audit.manifest.description.length,
      version: audit.manifest.version,
      permissionsCount: audit.manifest.permissions.length,
      ...(profile.extraReport ? profile.extraReport(audit.manifest) : {}),
    },
  };
  writeFileSync(
    resolve(artifactsDir, 'MANIFEST-DIFF.json'),
    JSON.stringify(diffSummary, null, 2) + '\n',
    'utf8',
  );

  if (profile.copyPrivacy) {
    const privacySource = resolve(root, 'PRIVACY.md');
    if (existsSync(privacySource)) {
      copyFileSync(privacySource, resolve(artifactsDir, 'PRIVACY.md'));
    }
  }

  return report;
}
