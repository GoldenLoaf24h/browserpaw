import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { auditStoreBuild, buildAndPackStore, repoRoot } from './store-pack.mjs';

export { repoRoot };

const CWS_PROFILE = {
  shortLabel: 'CWS',
  storeName: 'Chrome Web Store',
  envKey: 'BROWSERPAW_CWS_BUILD',
  outBaseRelative: '.wxt/cws-output',
  artifactsRelative: '.artifacts/chrome-web-store',
  zipPrefix: 'browserpaw-chrome-web-store',
  manifestRevision: 1,
  auditFileName: 'CWS-AUDIT-REPORT.json',
  hardeningKey: 'cwsHardening',
  copyPrivacy: false,
};

export function auditCwsBuild(cwsOutDir, expectedVersion) {
  return auditStoreBuild(cwsOutDir, expectedVersion, CWS_PROFILE);
}

export function buildAndPackCws(root = repoRoot) {
  return buildAndPackStore(root, CWS_PROFILE);
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  try {
    const report = buildAndPackCws();
    console.log('[PACK-CWS] Passed all Chrome Web Store compliance gates.');
    console.log(`[PACK-CWS] Archive: ${report.zipPath}`);
    console.log(
      `[PACK-CWS] Size: ${report.sizeBytes.toLocaleString()} bytes (${report.entryCount} files)`,
    );
    console.log(`[PACK-CWS] SHA-256: ${report.sha256}`);
    console.log(
      '[PACK-CWS] Static security hits: eval/new Function=0, off-store updater=0, storage.sync=0',
    );
  } catch (error) {
    console.error(`[PACK-CWS-ERROR] ${error.message}`);
    process.exit(1);
  }
}
