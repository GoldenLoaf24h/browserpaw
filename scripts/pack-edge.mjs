import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { auditStoreBuild, buildAndPackStore, repoRoot } from './store-pack.mjs';

export { repoRoot };

const CHROME_BRAND = /chrome/i;

function auditEdgeCertification(manifest, errors) {
  if ('update_url' in manifest) {
    errors.push(
      'Microsoft Edge Add-ons rejects manifest.update_url; Edge updates are managed by Partner Center.',
    );
  }
  if (typeof manifest.name === 'string' && CHROME_BRAND.test(manifest.name)) {
    errors.push(
      `Microsoft Edge Add-ons requires Edge-branded metadata; manifest.name mentions Chrome: ${manifest.name}`,
    );
  }
  if (typeof manifest.description === 'string') {
    if (CHROME_BRAND.test(manifest.description)) {
      errors.push(
        `Microsoft Edge Add-ons requires Edge-branded metadata; manifest.description mentions Chrome: ${manifest.description}`,
      );
    }
    if (!manifest.description.includes('Microsoft Edge')) {
      errors.push('manifest.description must name Microsoft Edge for the Edge Add-ons listing.');
    }
  }
}

const EDGE_PROFILE = {
  shortLabel: 'Edge',
  storeName: 'Microsoft Edge Add-ons',
  envKey: 'BROWSERPAW_EDGE_BUILD',
  outBaseRelative: '.wxt/edge-output',
  artifactsRelative: '.artifacts/edge-addons',
  zipPrefix: 'browserpaw-edge-addons',
  auditFileName: 'EDGE-AUDIT-REPORT.json',
  hardeningKey: 'edgeHardening',
  copyPrivacy: true,
  extraManifestChecks: auditEdgeCertification,
  extraReport: () => ({
    edgeCertification: {
      updateUrlAbsent: true,
      chromeFreeManifest: true,
      microsoftEdgeBranded: true,
    },
  }),
};

export function auditEdgeBuild(edgeOutDir, expectedVersion) {
  return auditStoreBuild(edgeOutDir, expectedVersion, EDGE_PROFILE);
}

export function buildAndPackEdge(root = repoRoot) {
  return buildAndPackStore(root, EDGE_PROFILE);
}

const isDirectRun = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  try {
    const report = buildAndPackEdge();
    console.log('[PACK-EDGE] Passed all Microsoft Edge Add-ons compliance gates.');
    console.log(`[PACK-EDGE] Archive: ${report.zipPath}`);
    console.log(
      `[PACK-EDGE] Size: ${report.sizeBytes.toLocaleString()} bytes (${report.entryCount} files)`,
    );
    console.log(`[PACK-EDGE] SHA-256: ${report.sha256}`);
    console.log(
      '[PACK-EDGE] Static security hits: eval/new Function=0, off-store updater=0, storage.sync=0',
    );
  } catch (error) {
    console.error(`[PACK-EDGE-ERROR] ${error.message}`);
    process.exit(1);
  }
}
