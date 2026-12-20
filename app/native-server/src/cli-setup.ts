import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  accessSync,
  closeSync,
  constants,
  cpSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  lstatSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, win32 } from 'node:path';
import {
  HOST_NAME,
  CHROME_WEB_STORE_EXTENSION_ID,
  EDGE_ADDONS_EXTENSION_ID,
  CLI_CLIENT_CAPABILITIES,
  CLI_HOST_PROTOCOL_RANGE,
  CURRENT_VERSION,
  LATEST_EXTENSION_VERSION,
  LEGACY_HOST_CLI_CAPABILITIES,
  extensionReleaseAssetUrl,
  isCompatibleExtensionVersion,
  isNewerVersion,
  negotiateProtocol,
  summarizeNegotiation,
  type ParsedCommand,
} from 'chrome-mcp-shared';
import {
  assertSystemRuntimePaths,
  BrowserType,
  detectInstalledBrowsers,
  getBrowserConfig,
} from './scripts/browser-config';
import {
  inspectExtension,
  ownsInstalledExtension,
  readExtensionManifest,
  stageBundledExtension,
} from './cli-extension-install';
import { installSkill, upgradeInstalledSkill, type InstalledSkillScope } from './skill-install';
import { loadLearnedWorkflows, syncLearnedRouting } from './learned-recipes';
import {
  ensureExistingHostSnapshotted,
  getRedactedHostUpdateDiagnostics,
  readSlotBundleFingerprint,
  recoverInterruptedHostUpdate,
  registerInstalledSlotFromSetup,
} from './host-updater';
import { ensureInitialPreferences } from './preferences';
import type { requestHost as hostRequest } from './command-client';
import { acquireLock, assertNoLinks, atomicWrite, readJson, renameWithRetry } from './cli-files';

const installationRoot = () =>
  resolve(process.env.BROWSERPAW_HOME || join(homedir(), '.browserpaw'));
export { CHROME_WEB_STORE_EXTENSION_ID, EDGE_ADDONS_EXTENSION_ID };
const files = ['host.cjs', 'run_host.bat', 'run_host.sh'];
type SkillMode = 'managed' | 'disabled' | 'plugin';

interface Installation {
  version: string;
  hostVersion?: string;
  hostFingerprint?: string;
  skillVersion?: string;
  skillStale?: boolean;
  skillSyncError?: string;
  browsers: BrowserType[];
  skillMode?: SkillMode;
  skillPath?: string;
  skillScope?: InstalledSkillScope;
  skillPaths?: string[];
  extensionId: string;
  extraExtensionIds?: string[];
  extensionDigest?: string;
  extensionUnmanaged?: boolean;
  systemRegistration?: boolean;
}

interface PluginCacheDrift {
  ecosystem: 'codex' | 'claude' | 'dsh' | 'hermes';
  name: string;
  version: string;
  path: string;
}

const PLUGIN_PACKAGE_NAMES = new Set([
  'browserpaw',
  'browserpaw-claude',
  'dsh-browserpaw',
  'browserpaw-hermes',
]);

function scanPluginCaches(): { scanned: number; drift: PluginCacheDrift[] } {
  const home = homedir();
  const roots: Array<{ ecosystem: PluginCacheDrift['ecosystem']; path: string; depth: number }> = [
    {
      ecosystem: 'codex',
      path: join(home, '.codex', 'plugins', 'cache', 'browserpaw', 'browserpaw'),
      depth: 1,
    },
    { ecosystem: 'claude', path: join(home, '.claude', 'plugins'), depth: 3 },
    { ecosystem: 'dsh', path: join(home, '.ds-bot', 'profiles'), depth: 5 },
    { ecosystem: 'dsh', path: join(home, '.dsh', 'profiles'), depth: 5 },
    { ecosystem: 'hermes', path: join(home, '.hermes'), depth: 4 },
  ];
  const drift: PluginCacheDrift[] = [];
  let scanned = 0;
  let visited = 0;
  const seenRoots = new Set<string>();

  const walk = (
    ecosystem: PluginCacheDrift['ecosystem'],
    directory: string,
    depth: number,
    maxDepth: number,
  ) => {
    if (visited++ > 4000 || depth > maxDepth) return;
    let entries: Array<{
      name: string;
      isFile(): boolean;
      isDirectory(): boolean;
      isSymbolicLink(): boolean;
    }>;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    const packageFile = entries.find((entry) => entry.isFile() && entry.name === 'package.json');
    if (packageFile) {
      try {
        const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
        if (
          typeof manifest?.name === 'string' &&
          typeof manifest?.version === 'string' &&
          PLUGIN_PACKAGE_NAMES.has(manifest.name)
        ) {
          scanned += 1;
          if (manifest.version !== CURRENT_VERSION) {
            drift.push({
              ecosystem,
              name: manifest.name,
              version: manifest.version,
              path: directory,
            });
          }
          return;
        }
      } catch {}
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (entry.name === '.git' || entry.name === '.cache') continue;
      walk(ecosystem, join(directory, entry.name), depth + 1, maxDepth);
    }
  };

  for (const root of roots) {
    let resolved: string;
    try {
      resolved = realpathSync(root.path);
    } catch {
      continue;
    }
    if (seenRoots.has(resolved)) continue;
    seenRoots.add(resolved);
    walk(root.ecosystem, resolved, 0, root.depth);
  }
  return { scanned, drift };
}

function hasLearnedData(root: string): boolean {
  for (const directory of ['skills', 'recipes']) {
    try {
      if (readdirSync(join(root, directory)).some((name) => name.endsWith('.json'))) return true;
    } catch {
      continue;
    }
  }
  return false;
}

const EXTENSION_ID_PATTERN = /^[a-p]{32}$/;

function normalizeExtraExtensionId(value: unknown): string {
  if (typeof value !== 'string')
    throw new Error('Use --extension-id with a 32-character store extension ID.');
  const normalized = value.trim().toLowerCase();
  if (!EXTENSION_ID_PATTERN.test(normalized))
    throw new Error('Store extension IDs must be exactly 32 letters between a and p.');
  return normalized;
}

function writeJson(path: string, value: unknown) {
  atomicWrite(path, JSON.stringify(value, null, 2) + '\n');
}

function isValidInstallationRecord(raw: unknown): raw is Installation {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const record = raw as Record<string, unknown>;
  if (typeof record.version !== 'string' || !record.version) return false;
  if (typeof record.extensionId !== 'string' || !record.extensionId) return false;
  if (
    record.extraExtensionIds !== undefined &&
    (!Array.isArray(record.extraExtensionIds) ||
      !record.extraExtensionIds.every(
        (id) => typeof id === 'string' && EXTENSION_ID_PATTERN.test(id),
      ))
  )
    return false;
  if (!Array.isArray(record.browsers)) return false;
  return record.browsers.every(
    (browser) =>
      browser === BrowserType.CHROME ||
      browser === BrowserType.CHROMIUM ||
      browser === BrowserType.EDGE,
  );
}

function readInstallationRecord(
  path: string,
  quarantineCorrupt = false,
): { record?: Installation; corrupt: boolean } {
  try {
    const raw = readJson(path);
    if (raw === undefined) return { corrupt: false };
    if (isValidInstallationRecord(raw)) return { record: raw, corrupt: false };
    if (quarantineCorrupt) {
      const backup = `${path}.corrupt.${Date.now()}-${process.pid}`;
      renameWithRetry(path, backup);
      console.error(
        `BrowserPaw installation record was invalid; moved it to ${backup} and recovered.`,
      );
    }
    return { corrupt: true };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    if (quarantineCorrupt) {
      const backup = `${path}.corrupt.${Date.now()}-${process.pid}`;
      renameWithRetry(path, backup);
      console.error(
        `BrowserPaw installation record was corrupt; moved it to ${backup} and recovered.`,
      );
    }
    return { corrupt: true };
  }
}

function allowedOriginsFor(
  extensionId: string,
  extraExtensionIds: readonly string[] = [],
): string[] {
  const extras = [...new Set(extraExtensionIds)].sort();
  return [
    ...new Set([extensionId, CHROME_WEB_STORE_EXTENSION_ID, EDGE_ADDONS_EXTENSION_ID, ...extras]),
  ].map((id) => `chrome-extension://${id}/`);
}

function manifestFor(root: string, extensionId: string, extraExtensionIds: readonly string[] = []) {
  return {
    name: HOST_NAME,
    description: 'BrowserPaw Native Messaging host',
    path: join(root, 'host', process.platform === 'win32' ? 'run_host.bat' : 'run_host.sh'),
    type: 'stdio',
    allowed_origins: allowedOriginsFor(extensionId, extraExtensionIds),
  };
}

function registrationLocation(browser: BrowserType, system?: boolean) {
  const config = getBrowserConfig(browser);
  return system
    ? { path: config.systemManifestPath, key: config.systemRegistryKey }
    : { path: config.userManifestPath, key: config.registryKey };
}

function samePath(
  left: string | undefined,
  right: string | undefined,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (typeof left !== 'string' || typeof right !== 'string' || !left || !right) return false;
  if (platform === 'win32')
    return win32.resolve(left).toLowerCase() === win32.resolve(right).toLowerCase();
  return resolve(left) === resolve(right);
}

function registryPath(key: string | undefined): string | undefined {
  if (!key) return undefined;
  try {
    const value = execFileSync('reg.exe', ['query', key, '/ve'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    return /REG_(?:EXPAND_)?SZ\s+(.+)\s*$/.exec(value.trim())?.[1] ?? value.trim();
  } catch (error) {
    if ((error as { status?: number }).status !== 1) throw error;
    return undefined;
  }
}

function assertRegistrationOwner(
  root: string,
  browser: BrowserType,
  extensionId: string,
  system?: boolean,
  extraExtensionIds: readonly string[] = [],
) {
  const location = registrationLocation(browser, system);
  const manifest = manifestFor(root, extensionId, extraExtensionIds);
  const existing = readJson<{ path?: string }>(location.path);
  const registered = registryPath(location.key);
  if (
    (existing && !samePath(existing.path, manifest.path)) ||
    (registered && !samePath(registered, location.path))
  )
    throw new Error(`BrowserPaw is already registered from another installation: ${location.path}`);
  return { location, manifest };
}

function register(
  root: string,
  browser: BrowserType,
  extensionId: string,
  system?: boolean,
  extraExtensionIds: readonly string[] = [],
) {
  const { location, manifest } = assertRegistrationOwner(
    root,
    browser,
    extensionId,
    system,
    extraExtensionIds,
  );
  mkdirSync(dirname(location.path), { recursive: true });
  writeJson(location.path, manifest);
  if (location.key)
    execFileSync(
      'reg.exe',
      ['add', location.key, '/ve', '/t', 'REG_SZ', '/d', location.path, '/f'],
      {
        windowsHide: true,
      },
    );
}

function unregister(
  root: string,
  browser: BrowserType,
  extensionId: string,
  system?: boolean,
  extraExtensionIds: readonly string[] = [],
) {
  const location = registrationLocation(browser, system);
  const manifest = readJson<{ path?: string }>(location.path);
  if (!manifest || !samePath(manifest.path, manifestFor(root, extensionId, extraExtensionIds).path))
    return;
  if (location.key && samePath(registryPath(location.key), location.path))
    execFileSync('reg.exe', ['delete', location.key, '/ve', '/f'], { windowsHide: true });
  rmSync(location.path);
}

function replaceDirectory(destination: string, prepare: (staging: string) => void) {
  assertNoLinks(destination);
  const staging = destination + '.staging-' + randomUUID();
  const backup = destination + '.backup-' + randomUUID();
  mkdirSync(staging);
  try {
    prepare(staging);
    if (existsSync(destination)) renameWithRetry(destination, backup);
    try {
      renameWithRetry(staging, destination);
    } catch (error) {
      if (existsSync(backup)) renameWithRetry(backup, destination);
      throw error;
    }
    try {
      rmSync(backup, { recursive: true, force: true });
    } catch {
      return;
    }
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function replaceHostFile(destination: string, file: string, bytes: Buffer, mode: number) {
  const target = join(destination, file);
  assertNoLinks(target);
  if (existsSync(target) && readFileSync(target).equals(bytes)) return;
  const staging = target + '.' + randomUUID() + '.tmp';
  try {
    const fd = openSync(staging, 'wx', mode);
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameWithRetry(staging, target);
  } finally {
    rmSync(staging, { force: true });
  }
}

function installHost(
  destination: string,
  sourceDir: string = __dirname,
  version: string = CURRENT_VERSION,
): { version: string; fingerprint: string } {
  assertNoLinks(destination);
  mkdirSync(destination, { recursive: true, mode: 0o700 });
  const fingerprint = createHash('sha256')
    .update(readFileSync(join(sourceDir, 'host.cjs')))
    .digest('hex')
    .slice(0, 16);
  replaceHostFile(destination, 'host-sync-pending', Buffer.from('pending\n'), 0o600);
  for (const file of files) {
    const source = join(sourceDir, file);
    replaceHostFile(destination, file, readFileSync(source), statSync(source).mode & 0o777);
    if (file === 'run_host.sh' && process.platform !== 'win32')
      chmodSync(join(destination, file), 0o755);
  }
  replaceHostFile(
    destination,
    'node_path.txt',
    Buffer.from(realpathSync(process.execPath) + '\n'),
    0o600,
  );
  replaceDirectory(join(destination, 'recipes'), (staging) =>
    cpSync(join(sourceDir, 'recipes'), staging, { recursive: true }),
  );
  return { version, fingerprint };
}

function finishHostSync(
  root: string,
  host: ReturnType<typeof installHost>,
  skillStale: boolean,
  sourceDistDir: string,
  sourceLabel: string,
) {
  if (skillStale) return;
  const destination = join(root, 'host');
  replaceHostFile(destination, 'host-fingerprint.txt', Buffer.from(host.fingerprint + '\n'), 0o600);
  replaceHostFile(destination, 'host-version.txt', Buffer.from(host.version + '\n'), 0o600);
  rmSync(join(destination, 'host-sync-pending'), { force: true });
  registerInstalledSlotFromSetup(root, sourceDistDir, host.version, sourceLabel);
}

function checkSystemRuntime(root: string) {
  const targets = [root, join(root, 'host'), realpathSync(process.execPath)];
  for (const file of [...files, 'node_path.txt']) targets.push(join(root, 'host', file));
  for (const target of targets) assertNoLinks(target);
  assertSystemRuntimePaths(targets);
}

export function syncInstalledHostFromDist(
  root: string,
  sourceDistDir: string,
  version: string,
): boolean {
  const recordPath = join(root, 'installation.json');
  const { record: previous } = readInstallationRecord(recordPath, false);
  if (!previous) return false;
  for (const file of files) {
    if (!existsSync(join(sourceDistDir, file))) return false;
  }
  if (!existsSync(join(sourceDistDir, 'recipes'))) return false;
  assertNoLinks(root);
  const unlock = acquireLock(join(root, '.installation.lock'));
  try {
    const { record: current } = readInstallationRecord(recordPath, false);
    if (!current) return false;
    if (current.systemRegistration) checkSystemRuntime(root);
    const extensionSource = join(sourceDistDir, 'extension');
    const bundled = existsSync(join(extensionSource, 'manifest.json'))
      ? inspectExtension(extensionSource)
      : undefined;
    const extension =
      bundled?.id === current.extensionId
        ? stageBundledExtension(extensionSource, bundled, join(root, 'extension'), current)
        : undefined;
    if (existsSync(join(root, 'host', 'host.cjs'))) {
      try {
        ensureExistingHostSnapshotted(
          root,
          current.hostVersion ?? current.version ?? CURRENT_VERSION,
        );
      } catch {
        // Non-fatal: explicit sync still installs the requested host build.
      }
    }
    const host = installHost(join(root, 'host'), sourceDistDir, version);
    const skillSourceDir = join(sourceDistDir, 'skill', 'browserpaw');
    const skillPaths = new Set<string>([
      ...(Array.isArray(current.skillPaths) ? current.skillPaths : []),
      ...(current.skillPath ? [current.skillPath] : []),
    ]);
    let skillVersion = current.skillVersion;
    const skillErrors: string[] = [];
    if (current.skillMode === 'managed' && skillPaths.size > 0) {
      if (!existsSync(join(skillSourceDir, 'SKILL.md'))) {
        skillErrors.push('The packaged BrowserPaw Skill is missing.');
      } else {
        for (const candidate of skillPaths) {
          try {
            const upgraded = upgradeInstalledSkill(candidate, {
              sourceDir: skillSourceDir,
              version,
            });
            if (upgraded) skillVersion = upgraded.version;
          } catch (error) {
            skillErrors.push(`${candidate}: ${error instanceof Error ? error.message : error}`);
          }
        }
      }
    }
    ensureInitialPreferences(root, true);
    try {
      syncLearnedRouting(root, [...skillPaths]);
    } catch (error) {
      skillErrors.push(`routing: ${error instanceof Error ? error.message : error}`);
    }
    const skillStale = skillErrors.length > 0;
    writeJson(recordPath, {
      ...current,
      version: skillStale ? current.version : version,
      hostVersion: host.version,
      hostFingerprint: host.fingerprint,
      skillVersion,
      skillStale: skillStale ? true : undefined,
      skillSyncError: skillStale ? skillErrors.join('; ') : undefined,
      extensionDigest: extension?.digest ?? current.extensionDigest,
      extensionUnmanaged: extension?.digest ? undefined : current.extensionUnmanaged,
    });
    finishHostSync(root, host, skillStale, sourceDistDir, 'sync');
    return true;
  } finally {
    unlock();
  }
}

export async function manageInstallation(
  command: ParsedCommand,
  requestHost: typeof hostRequest,
  sourceDistDir = __dirname,
) {
  const root = installationRoot();
  const recordPath = join(root, 'installation.json');
  if (command.name === 'uninstall') {
    if (!existsSync(recordPath)) return { installed: false };
    const unlock = acquireLock(join(root, '.installation.lock'));
    try {
      const { record: previous } = readInstallationRecord(recordPath, true);
      if (!previous) return { installed: false };
      for (const browser of previous.browsers)
        unregister(
          root,
          browser,
          previous.extensionId,
          previous.systemRegistration,
          previous.extraExtensionIds ?? [],
        );
      const managedSkills = new Set<string>([
        ...(Array.isArray(previous.skillPaths) ? previous.skillPaths : []),
        ...(previous.skillPath ? [previous.skillPath] : []),
      ]);
      for (const candidate of managedSkills) {
        const marker = readJson<{ name?: string }>(join(candidate, '.browserpaw-skill.json'));
        if (marker?.name === 'browserpaw') rmSync(candidate, { recursive: true, force: true });
      }
      const hostDir = join(root, 'host');
      const extensionDir = join(root, 'extension');
      assertNoLinks(hostDir);
      rmSync(hostDir, { recursive: true, force: true });
      const extensionPreserved =
        existsSync(extensionDir) && !ownsInstalledExtension(extensionDir, previous);
      if (!extensionPreserved) rmSync(extensionDir, { recursive: true, force: true });
      rmSync(recordPath, { force: true });
      if (command.options.purge) {
        for (const target of [
          'tasks.json',
          'skills',
          'recipes',
          'learned-index.json',
          'out',
          'logs',
          'token',
          'host.json',
          'cli-versions',
          'cli-update.json',
        ])
          rmSync(join(root, target), { recursive: true, force: true });
      }
      return {
        installed: false,
        dataPreserved: !command.options.purge,
        ...(extensionPreserved ? { extensionPreserved: true, extension: extensionDir } : {}),
      };
    } finally {
      unlock();
    }
  }
  if (command.name === 'doctor') {
    const initialRecord = readInstallationRecord(recordPath, false);
    let previous: Installation | undefined = initialRecord.record;
    if (command.options.fix && !previous) throw new Error('Run browserpaw setup first.');
    const issues: Array<{ code: string; message: string }> = [];
    const addIssue = (code: string, message: string) => issues.push({ code, message });
    if (initialRecord.corrupt)
      addIssue(
        'installation_record_corrupt',
        'The installation record is corrupt; run browserpaw setup to rebuild it.',
      );
    if (command.options.fix && previous) {
      const unlock = acquireLock(join(root, '.installation.lock'));
      try {
        previous = readInstallationRecord(recordPath, false).record;
        if (!previous) throw new Error('Run browserpaw setup first.');
        if (previous.systemRegistration) checkSystemRuntime(root);
        for (const browser of previous.browsers) {
          try {
            register(
              root,
              browser,
              previous.extensionId,
              previous.systemRegistration,
              previous.extraExtensionIds ?? [],
            );
          } catch (error) {
            addIssue('registration_repair_failed', String(error));
          }
        }
        const hostDir = join(root, 'host');
        if (existsSync(join(hostDir, 'host.cjs')))
          replaceHostFile(
            hostDir,
            'node_path.txt',
            Buffer.from(realpathSync(process.execPath) + '\n'),
            0o600,
          );
        syncLearnedRouting(root);
        recoverInterruptedHostUpdate(root);
      } finally {
        unlock();
      }
    }
    const installedHost = existsSync(join(root, 'host', 'host.cjs'));
    const extension = join(root, 'extension');
    type DoctorHostStatus = {
      connected?: boolean;
      extension?: { manifestVersion?: string; extensionId?: string; buildId?: string };
      protocolRejected?: unknown;
      [key: string]: unknown;
    };
    const host: DoctorHostStatus | undefined = await requestHost('status?fresh=1', undefined, 4000)
      .then(async (response) => {
        if (response.status !== 404 && response.status !== 405) return response;
        await response.body?.cancel();
        return requestHost('status', undefined, 4000);
      })
      .then(async (response): Promise<DoctorHostStatus | undefined> => {
        if (response.ok) return await response.json<DoctorHostStatus>();
        if (response.status === 426) {
          const errorBody = await response.json().catch(() => undefined);
          return errorBody ? { protocolRejected: errorBody } : undefined;
        }
        return undefined;
      })
      .catch((error: unknown): DoctorHostStatus | undefined => {
        if (
          error &&
          typeof error === 'object' &&
          (error as { name?: unknown }).name === 'ProtocolNegotiationError'
        ) {
          const rejected = error as {
            code?: unknown;
            message?: unknown;
            hint?: unknown;
            negotiation?: { peerRange?: unknown };
          };
          return {
            protocolRejected: {
              code: typeof rejected.code === 'string' ? rejected.code : 'protocol_incompatible',
              message:
                typeof rejected.message === 'string'
                  ? rejected.message
                  : 'CLI and Native Host do not share a compatible protocol version.',
              ...(typeof rejected.hint === 'string' ? { hint: rejected.hint } : {}),
              ...(rejected.negotiation?.peerRange
                ? { protocolRange: rejected.negotiation.peerRange }
                : {}),
            },
          };
        }
        return undefined;
      });
    const hashFilePrefix = (filePath: string): string | undefined => {
      try {
        return createHash('sha256').update(readFileSync(filePath)).digest('hex').slice(0, 16);
      } catch {
        return undefined;
      }
    };
    const cliFingerprint = hashFilePrefix(join(__dirname, 'cli.cjs'));
    const slotDiskHost = readSlotBundleFingerprint(root);
    const diskHostFingerprint =
      slotDiskHost.fingerprint ??
      hashFilePrefix(join(root, 'host', 'host.cjs')) ??
      (() => {
        try {
          const raw = readFileSync(join(root, 'host', 'host-fingerprint.txt'), 'utf8').trim();
          return raw || undefined;
        } catch {
          return previous?.hostFingerprint;
        }
      })();
    const diskHostVersion =
      slotDiskHost.version ??
      (() => {
        try {
          const raw = readFileSync(join(root, 'host', 'host-version.txt'), 'utf8').trim();
          return raw || undefined;
        } catch {
          return previous?.hostVersion;
        }
      })();
    const updaterDiagnostics = getRedactedHostUpdateDiagnostics(root);
    const hostRecord =
      host && typeof host === 'object' && !Array.isArray(host)
        ? (host as Record<string, unknown>)
        : undefined;
    const cliHostNegotiation = hostRecord
      ? hostRecord.protocolRejected && typeof hostRecord.protocolRejected === 'object'
        ? negotiateProtocol({
            channel: 'cli_host',
            localRange: CLI_HOST_PROTOCOL_RANGE,
            localCapabilities: CLI_CLIENT_CAPABILITIES,
            peerPayload: {
              ...((hostRecord.protocolRejected as Record<string, unknown>).protocolRange
                ? {
                    protocolRange: (hostRecord.protocolRejected as Record<string, unknown>)
                      .protocolRange,
                  }
                : {}),
              negotiation: {
                ok: false,
                errorCode: (hostRecord.protocolRejected as Record<string, unknown>).code,
                errorMessage: (hostRecord.protocolRejected as Record<string, unknown>).message,
                hint: (hostRecord.protocolRejected as Record<string, unknown>).hint,
              },
            },
            legacyPeerCapabilities: LEGACY_HOST_CLI_CAPABILITIES,
          })
        : negotiateProtocol({
            channel: 'cli_host',
            localRange: CLI_HOST_PROTOCOL_RANGE,
            localCapabilities: CLI_CLIENT_CAPABILITIES,
            peerPayload: hostRecord,
            legacyPeerCapabilities: LEGACY_HOST_CLI_CAPABILITIES,
          })
      : undefined;
    const hostExtensionRecord =
      hostRecord?.extension &&
      typeof hostRecord.extension === 'object' &&
      !Array.isArray(hostRecord.extension)
        ? (hostRecord.extension as Record<string, unknown>)
        : undefined;
    const nativeProtocol =
      hostRecord?.nativeProtocol &&
      typeof hostRecord.nativeProtocol === 'object' &&
      !Array.isArray(hostRecord.nativeProtocol)
        ? (hostRecord.nativeProtocol as Record<string, unknown>)
        : hostExtensionRecord?.protocol &&
            typeof hostExtensionRecord.protocol === 'object' &&
            !Array.isArray(hostExtensionRecord.protocol)
          ? (hostExtensionRecord.protocol as Record<string, unknown>)
          : undefined;
    const handshakeIdentity =
      hostRecord?.extensionHandshakeIdentity &&
      typeof hostRecord.extensionHandshakeIdentity === 'object' &&
      !Array.isArray(hostRecord.extensionHandshakeIdentity)
        ? (hostRecord.extensionHandshakeIdentity as Record<string, unknown>)
        : undefined;
    if (cliHostNegotiation && !cliHostNegotiation.ok) {
      addIssue(
        cliHostNegotiation.errorCode ?? 'protocol_incompatible',
        cliHostNegotiation.hint ??
          cliHostNegotiation.errorMessage ??
          'CLI and Native Host do not share a compatible protocol version.',
      );
    }
    if (nativeProtocol && nativeProtocol.ok === false) {
      addIssue(
        nativeProtocol.errorCode === 'protocol_invalid'
          ? 'native_protocol_invalid'
          : 'native_protocol_incompatible',
        typeof nativeProtocol.hint === 'string'
          ? nativeProtocol.hint
          : typeof nativeProtocol.errorMessage === 'string'
            ? nativeProtocol.errorMessage
            : 'Native Host and Chrome extension do not share a compatible protocol version.',
      );
    }
    const learnedCount = loadLearnedWorkflows(root, { includeCandidates: false }).length;
    if (!installedHost)
      addIssue('host_missing', 'Run browserpaw setup to install the native host.');
    const nodePathFile = join(root, 'host', 'node_path.txt');
    let nodePath: string | undefined;
    let nodeAvailable = false;
    try {
      assertNoLinks(nodePathFile);
      nodePath = readFileSync(nodePathFile, 'utf8').trim();
      if (!isAbsolute(nodePath) || !statSync(nodePath).isFile())
        throw new Error('Invalid Node path.');
      accessSync(nodePath, constants.X_OK);
      nodeAvailable = true;
    } catch {
      if (installedHost)
        addIssue(
          'node_unavailable',
          'Run browserpaw doctor --fix to reset the native host Node path.',
        );
    }
    let installedExtension: ReturnType<typeof readExtensionManifest> | undefined;
    try {
      installedExtension = readExtensionManifest(extension);
      if (previous && installedExtension.id !== previous.extensionId)
        addIssue(
          'extension_id_mismatch',
          'The staged extension ID differs from the registered ID.',
        );
    } catch {
      addIssue('extension_unavailable', 'Run browserpaw setup to stage the bundled extension.');
    }
    const onlineVersion = host?.extension?.manifestVersion;
    const onlineExtensionId =
      typeof host?.extension?.extensionId === 'string' ? host.extension.extensionId : undefined;
    const isStoreExtension =
      onlineExtensionId === CHROME_WEB_STORE_EXTENSION_ID ||
      onlineExtensionId === EDGE_ADDONS_EXTENSION_ID;
    const extensionCompatible = host?.connected
      ? isCompatibleExtensionVersion(onlineVersion, CURRENT_VERSION)
      : undefined;
    if (!host?.connected)
      addIssue(
        'extension_disconnected',
        'Load or reload the BrowserPaw extension in chrome://extensions.',
      );
    else if (!extensionCompatible && !onlineVersion)
      addIssue(
        'extension_identity_unavailable',
        'The connected extension did not report its version. Run browserpaw status again.',
      );
    else if (!extensionCompatible)
      addIssue(
        'extension_incompatible',
        'Run browserpaw setup and reload the compatible extension in chrome://extensions.',
      );
    else if (
      !isStoreExtension &&
      installedExtension &&
      onlineVersion &&
      isNewerVersion(installedExtension.version, onlineVersion)
    )
      addIssue('extension_reload_required', 'Reload the staged extension in chrome://extensions.');
    else if (
      isStoreExtension &&
      onlineVersion &&
      isNewerVersion(LATEST_EXTENSION_VERSION, onlineVersion)
    )
      addIssue(
        'extension_update_available',
        'Update the BrowserPaw extension in chrome://extensions.',
      );
    else if (!isStoreExtension && installedExtension?.version === onlineVersion && onlineVersion) {
      try {
        const stagedBuildId = readJson<{ buildId?: string }>(
          join(extension, 'browserpaw-build.json'),
        )?.buildId;
        if (stagedBuildId && host.extension?.buildId !== stagedBuildId)
          addIssue(
            'extension_build_mismatch',
            'The online extension build differs from the staged build. Verify the loaded directory in chrome://extensions.',
          );
      } catch {
        addIssue(
          'extension_build_unavailable',
          'The staged extension build identity is unreadable.',
        );
      }
    }
    const registeredBrowsers =
      previous?.browsers.map((browser) => {
        const { path, key } = registrationLocation(browser, previous.systemRegistration);
        const expected = manifestFor(root, previous.extensionId, previous.extraExtensionIds ?? []);
        const errors: string[] = [];
        try {
          const manifest = readJson<{
            name?: string;
            path?: string;
            type?: string;
            allowed_origins?: unknown[];
          }>(path);
          if (!manifest) errors.push('missing_manifest');
          else {
            if (manifest.name !== HOST_NAME) errors.push('manifest_name');
            if (!samePath(manifest.path, expected.path) || !existsSync(expected.path))
              errors.push('host_path');
            if (manifest.type !== 'stdio') errors.push('manifest_type');
            if (
              !Array.isArray(manifest.allowed_origins) ||
              manifest.allowed_origins.length !== expected.allowed_origins.length ||
              manifest.allowed_origins.some(
                (origin: unknown, index: number) => origin !== expected.allowed_origins[index],
              )
            )
              errors.push('allowed_origins');
          }
        } catch {
          errors.push('invalid_manifest');
        }
        if (key && !samePath(registryPath(key), path)) errors.push('registry_path');
        return { browser, path, registered: errors.length === 0, errors };
      }) ?? [];
    if (registeredBrowsers.some(({ registered }) => !registered))
      addIssue(
        'registration_invalid',
        'Run browserpaw doctor --fix to repair Native Messaging registration.',
      );
    const pluginCaches = scanPluginCaches();
    if (pluginCaches.drift.length > 0) {
      const summary = pluginCaches.drift
        .slice(0, 4)
        .map((entry) => `${entry.name}@${entry.version} (${entry.ecosystem})`)
        .join(', ');
      addIssue(
        'plugin_cache_version_mismatch',
        `Plugin caches are not on ${CURRENT_VERSION}: ${summary}. Reinstall the current plugin build or run setup.`,
      );
    }
    const sanitizedHost = hostRecord ? { ...hostRecord } : undefined;
    if (sanitizedHost) delete sanitizedHost.token;
    const nativeDegradedReasons = Array.isArray(nativeProtocol?.degradedReasons)
      ? nativeProtocol.degradedReasons.filter((item): item is string => typeof item === 'string')
      : [];
    const degradedReasons = [
      ...new Set([
        ...(cliHostNegotiation?.degradedReasons ?? []),
        ...nativeDegradedReasons,
        ...(typeof hostRecord?.version === 'string' && hostRecord.version !== CURRENT_VERSION
          ? ['host_version_skew']
          : []),
        ...(diskHostFingerprint &&
        typeof hostRecord?.buildFingerprint === 'string' &&
        diskHostFingerprint !== hostRecord.buildFingerprint
          ? ['running_host_differs_from_disk']
          : []),
        ...(updaterDiagnostics.stagedSlotId &&
        updaterDiagnostics.stagedSlotId !== updaterDiagnostics.activeSlotId
          ? ['host_update_staged']
          : []),
        ...(updaterDiagnostics.launcherFallback ? ['host_update_fallback'] : []),
      ]),
    ];
    if (updaterDiagnostics.launcherFallback) {
      addIssue(
        'host_update_fallback',
        'The Native Host launcher fell back after a failed candidate start. Inspect browserpaw host status or run browserpaw host rollback.',
      );
    }
    return {
      installed: previous?.version,
      ...(previous?.hostVersion ? { hostVersion: previous.hostVersion } : {}),
      ...(previous?.hostFingerprint ? { hostFingerprint: previous.hostFingerprint } : {}),
      ...(previous?.skillVersion ? { skillVersion: previous.skillVersion } : {}),
      ...(previous?.skillStale ? { skillStale: true } : {}),
      ...(previous?.skillSyncError ? { skillSyncError: previous.skillSyncError } : {}),
      hostPresent: installedHost,
      nodePath,
      nodeAvailable,
      extension,
      extensionPresent: Boolean(installedExtension),
      extensionVersion: installedExtension?.version,
      onlineExtensionVersion: onlineVersion,
      extensionCompatible,
      registrationScope: previous?.systemRegistration ? 'system' : 'user',
      ...(previous?.skillPath
        ? {
            skillPath: previous.skillPath,
            skillScope: previous.skillScope ?? 'user',
            skillPresent: existsSync(join(previous.skillPath, 'SKILL.md')),
          }
        : {}),
      learnedHome: root,
      learnedCount,
      host: sanitizedHost,
      identities: {
        cli: {
          version: CURRENT_VERSION,
          ...(cliFingerprint ? { buildFingerprint: cliFingerprint } : {}),
          protocolRange: { ...CLI_HOST_PROTOCOL_RANGE },
        },
        diskHost: {
          present: installedHost,
          ...(diskHostVersion ? { version: diskHostVersion } : {}),
          ...(diskHostFingerprint ? { buildFingerprint: diskHostFingerprint } : {}),
          ...(slotDiskHost.slotId ? { hostSlotId: slotDiskHost.slotId } : {}),
        },
        runningHost: {
          ...(typeof hostRecord?.version === 'string' ? { version: hostRecord.version } : {}),
          ...(typeof hostRecord?.buildFingerprint === 'string'
            ? { buildFingerprint: hostRecord.buildFingerprint }
            : {}),
          ...(typeof hostRecord?.hostSlotId === 'string'
            ? { hostSlotId: hostRecord.hostSlotId }
            : {}),
          ...(typeof hostRecord?.instanceId === 'string'
            ? { instanceId: hostRecord.instanceId }
            : {}),
          ...(typeof hostRecord?.pid === 'number' ? { pid: hostRecord.pid } : {}),
          ...(typeof hostRecord?.port === 'number' ? { port: hostRecord.port } : {}),
        },
        extension: {
          ...(onlineExtensionId
            ? { extensionId: onlineExtensionId }
            : typeof handshakeIdentity?.extensionId === 'string'
              ? { extensionId: handshakeIdentity.extensionId }
              : {}),
          ...(typeof onlineVersion === 'string'
            ? { manifestVersion: onlineVersion }
            : typeof handshakeIdentity?.extensionVersion === 'string'
              ? { manifestVersion: handshakeIdentity.extensionVersion }
              : {}),
          ...(typeof host?.extension?.buildId === 'string'
            ? { buildId: host.extension.buildId }
            : typeof handshakeIdentity?.extensionBuildId === 'string'
              ? { buildId: handshakeIdentity.extensionBuildId }
              : {}),
        },
      },
      protocols: {
        ...(cliHostNegotiation ? { cliHost: summarizeNegotiation(cliHostNegotiation) } : {}),
        ...(nativeProtocol ? { native: nativeProtocol } : {}),
      },
      updater: updaterDiagnostics,
      degradedReasons,
      registeredBrowsers,
      pluginCachesScanned: pluginCaches.scanned,
      pluginCacheDrift: pluginCaches.drift,
      issues,
      next: issues[0]?.message ?? 'Run browserpaw status.',
    };
  }
  const extensionSource = join(sourceDistDir, 'extension');
  const bundled = inspectExtension(extensionSource);
  const extensionId = bundled.id;
  assertNoLinks(root);
  if (command.options.system) checkSystemRuntime(root);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  assertNoLinks(root);
  const unlock = acquireLock(join(root, '.installation.lock'));
  try {
    const { record: previous } = readInstallationRecord(recordPath, true);
    const extraExtensionIds = new Set(previous?.extraExtensionIds ?? []);
    const requestedExtraExtensionId = command.options['extension-id'];
    if (requestedExtraExtensionId !== undefined)
      extraExtensionIds.add(normalizeExtraExtensionId(requestedExtraExtensionId));
    const extraExtensionIdList = [...extraExtensionIds].sort();
    const browser = command.options.browser;
    if (
      browser !== undefined &&
      browser !== 'chrome' &&
      browser !== 'chromium' &&
      browser !== 'edge' &&
      browser !== 'all' &&
      browser !== 'auto'
    )
      throw new Error('Use --browser auto, chrome, chromium, edge, or all.');
    const browsers =
      browser === 'all'
        ? [BrowserType.CHROME, BrowserType.CHROMIUM, BrowserType.EDGE]
        : browser === 'auto'
          ? detectInstalledBrowsers()
          : browser
            ? [browser as BrowserType]
            : (previous?.browsers ?? [BrowserType.CHROME]);
    if (!browsers.length)
      throw new Error(
        'No supported browser detected. Specify --browser chrome, chromium, or edge.',
      );
    const systemRegistration = Boolean(command.options.system || previous?.systemRegistration);
    if (previous && previous.extensionId !== extensionId)
      throw new Error('The packaged extension belongs to a different installation ID.');
    if (systemRegistration && !command.options.system) checkSystemRuntime(root);
    for (const browser of browsers)
      assertRegistrationOwner(root, browser, extensionId, systemRegistration, extraExtensionIdList);
    const managedArtifactDirectory = (name: 'host' | 'extension') => {
      const directory = join(root, name);
      if (name === 'host') return files.some((file) => existsSync(join(directory, file)));
      try {
        return readJson<{ name?: string }>(join(directory, 'manifest.json'))?.name === 'browserpaw';
      } catch {
        return false;
      }
    };
    for (const name of ['host', 'extension'] as const) {
      const entry = lstatSync(join(root, name), { throwIfNoEntry: false });
      if (
        entry &&
        (!entry.isDirectory() ||
          entry.isSymbolicLink() ||
          (!previous && !managedArtifactDirectory(name)))
      )
        throw new Error(
          `Existing directory is outside the managed installation: ${join(root, name)}`,
        );
    }
    let skillPath = previous?.skillPath;
    let skillScope = previous?.skillScope;
    let skillVersion = previous?.skillVersion;
    let skillBackupPath: string | undefined;
    const skillErrors: string[] = [];
    const skillPaths = new Set<string>([
      ...(Array.isArray(previous?.skillPaths) ? previous.skillPaths : []),
      ...(previous?.skillPath ? [previous.skillPath] : []),
    ]);
    const updatedSkillPaths: string[] = [];
    const requestedScope =
      typeof command.options['skill-scope'] === 'string'
        ? command.options['skill-scope']
        : undefined;
    const requestedDir =
      typeof command.options['skill-dir'] === 'string' ? command.options['skill-dir'] : undefined;
    const replaceSkill = command.options['replace-skill'] === true;
    if (command.options['no-skill'] && (requestedScope || requestedDir || replaceSkill)) {
      throw new Error(
        'Do not combine --no-skill with --skill-scope, --skill-dir, or --replace-skill.',
      );
    }
    const usesPluginSkill =
      previous?.skillMode === 'plugin' && !requestedScope && !requestedDir && !replaceSkill;
    let skillMode: SkillMode = command.options['no-skill']
      ? 'disabled'
      : usesPluginSkill
        ? 'plugin'
        : 'managed';
    if (!command.options['no-skill'] && !usesPluginSkill) {
      const installedSkill = installSkill({
        force: true,
        replaceUnmanaged: replaceSkill,
        sourceDir: join(sourceDistDir, 'skill', 'browserpaw'),
        version: CURRENT_VERSION,
        ...(previous?.skillScope && !requestedScope && !requestedDir
          ? { scopeHint: previous.skillScope }
          : {}),
        ...(requestedScope ? { scope: requestedScope } : {}),
        ...(requestedDir
          ? { targetRoot: requestedDir }
          : !requestedScope && skillPath
            ? { targetRoot: dirname(skillPath) }
            : {}),
      });
      skillPath = installedSkill.installedPath;
      skillBackupPath = installedSkill.backupPath;
      skillVersion = installedSkill.version;
      skillScope =
        requestedScope || requestedDir
          ? installedSkill.scope
          : (previous?.skillScope ?? installedSkill.scope);
      skillMode = 'managed';
      skillPaths.add(skillPath);
      updatedSkillPaths.push(skillPath);
      for (const candidate of skillPaths) {
        if (candidate === skillPath) continue;
        try {
          const upgraded = upgradeInstalledSkill(candidate, {
            sourceDir: join(sourceDistDir, 'skill', 'browserpaw'),
            version: CURRENT_VERSION,
          });
          if (upgraded) {
            updatedSkillPaths.push(candidate);
            skillVersion = upgraded.version;
          }
        } catch (error) {
          skillErrors.push(`${candidate}: ${error instanceof Error ? error.message : error}`);
        }
      }
    }
    const extensionTarget = join(root, 'extension');
    const extension = stageBundledExtension(extensionSource, bundled, extensionTarget, previous);
    if (existsSync(join(root, 'host', 'host.cjs'))) {
      try {
        ensureExistingHostSnapshotted(
          root,
          previous?.hostVersion ?? previous?.version ?? CURRENT_VERSION,
        );
      } catch {
        // Non-fatal: setup still writes the requested host build.
      }
    }
    const host = installHost(join(root, 'host'), sourceDistDir);
    for (const browser of browsers)
      register(root, browser, extensionId, systemRegistration, extraExtensionIdList);
    for (const browser of previous?.browsers ?? []) {
      if (
        !browsers.includes(browser) ||
        Boolean(previous?.systemRegistration) !== systemRegistration
      )
        unregister(
          root,
          browser,
          previous!.extensionId,
          previous!.systemRegistration,
          extraExtensionIdList,
        );
    }
    ensureInitialPreferences(root, Boolean(previous) || hasLearnedData(root));
    let learnedCount = 0;
    try {
      learnedCount = syncLearnedRouting(root, [...skillPaths]).workflowCount;
    } catch (error) {
      skillErrors.push(`routing: ${error instanceof Error ? error.message : error}`);
    }
    const skillStale = skillErrors.length > 0;
    writeJson(recordPath, {
      version: skillStale ? (previous?.version ?? CURRENT_VERSION) : CURRENT_VERSION,
      hostVersion: host.version,
      hostFingerprint: host.fingerprint,
      skillVersion,
      skillStale: skillStale ? true : undefined,
      skillSyncError: skillStale ? skillErrors.join('; ') : undefined,
      browsers,
      skillMode,
      skillPath,
      skillScope,
      skillPaths: [...skillPaths],
      extensionId,
      extraExtensionIds: extraExtensionIdList.length ? extraExtensionIdList : undefined,
      extensionDigest: extension.digest ?? previous?.extensionDigest,
      extensionUnmanaged: extension.digest
        ? undefined
        : (previous?.extensionUnmanaged ?? !previous),
      systemRegistration,
    });
    finishHostSync(root, host, skillStale, sourceDistDir, 'setup');
    const releaseAsset = extensionReleaseAssetUrl(LATEST_EXTENSION_VERSION);
    return {
      installed: true,
      extension: join(root, 'extension'),
      extensionId,
      skillPath,
      ...(skillBackupPath ? { skillBackupPath } : {}),
      registrationScope: systemRegistration ? 'system' : 'user',
      updatedSkillPaths,
      ...(skillScope ? { skillScope } : {}),
      learnedHome: root,
      learnedCount,
      ...(skillStale ? { skillStale: true, skillSyncError: skillErrors.join('; ') } : {}),
      extensionPrepared: extension.prepared,
      ...(extension.preserved ? { extensionPreserved: true } : {}),
      ...(!extension.prepared ? { releaseAsset } : {}),
      ...(extension.digest
        ? {
            extensionBuildId: extension.bundled.buildId,
            extensionVersion: extension.bundled.version,
          }
        : {}),
      next: extension.preserved
        ? 'The existing extension directory was preserved. Check its build with browserpaw doctor or install a verified release ZIP in Chrome.'
        : previous
          ? 'Reload the BrowserPaw extension in chrome://extensions if needed, then run browserpaw status.'
          : `Install BrowserPaw from the Chrome Web Store (https://chromewebstore.google.com/detail/browserpaw/${CHROME_WEB_STORE_EXTENSION_ID}), or load the staged directory in chrome://extensions, then run browserpaw status.`,
    };
  } finally {
    unlock();
  }
}
