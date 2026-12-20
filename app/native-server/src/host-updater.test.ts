import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { CURRENT_VERSION } from 'chrome-mcp-shared';
import {
  HOST_LAUNCHER_MARKER,
  HOST_PERSISTENCE_SCHEMA_VERSION,
  acquireHostUpdateLock,
  activateStagedHost,
  ensureExistingHostSnapshotted,
  getProtectedManagedVersions,
  getRedactedHostUpdateDiagnostics,
  hostBootPendingPath,
  hostLauncherFallbackPath,
  hostLauncherPath,
  installHostLauncherFiles,
  isLauncherMigrated,
  pruneHostSlots,
  readHostUpdaterState,
  recoverInterruptedHostUpdate,
  registerInstalledSlotFromSetup,
  resolveActiveHostSlot,
  rollbackHost,
  stageHostCandidate,
  upgradeHostLauncherExplicit,
  verifySlotIntegrity,
  writeHostUpdaterState,
  type UpdaterHttpResponse,
  type UpdaterRuntimeHooks,
} from './host-updater';

function makeDistDir(root: string, name: string, hostCode: string, recipeId?: string): string {
  const dir = join(root, name);
  mkdirSync(join(dir, 'recipes'), { recursive: true });
  mkdirSync(join(dir, 'marketplace'), { recursive: true });
  writeFileSync(join(dir, 'host.cjs'), hostCode, 'utf8');
  writeFileSync(
    join(dir, 'recipes', `${recipeId ?? name}.json`),
    JSON.stringify({ id: recipeId ?? name }),
  );
  writeFileSync(join(dir, 'marketplace', 'catalog.json'), JSON.stringify({ entries: [] }));
  return dir;
}

function jsonResponse(status: number, body: unknown): UpdaterHttpResponse {
  const raw = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => raw,
    json: async <T = unknown>() => JSON.parse(raw) as T,
  };
}

describe('host-updater: side-by-side slots, launcher fallback, activation, and rollback', () => {
  let homeDir: string;
  let sourcesDir: string;

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), 'browserpaw-updater-home-'));
    sourcesDir = mkdtempSync(join(tmpdir(), 'browserpaw-updater-src-'));
    writeFileSync(join(homeDir, 'token'), 'a'.repeat(64), { mode: 0o600 });
  });

  afterEach(() => {
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(sourcesDir, { recursive: true, force: true });
  });

  it('snapshots an existing legacy host, stages side-by-side candidates, enforces suppression, and rejects incompatible schemas or symlinks', () => {
    const legacyHostDir = join(homeDir, 'host');
    mkdirSync(join(legacyHostDir, 'recipes'), { recursive: true });
    writeFileSync(join(legacyHostDir, 'host.cjs'), '// legacy host v5.1.0\n');
    writeFileSync(join(legacyHostDir, 'host-version.txt'), '5.1.0\n');

    const snap = ensureExistingHostSnapshotted(homeDir, '5.1.0');
    expect(snap).toBeDefined();
    expect(snap?.version).toBe('5.1.0');
    expect(resolveActiveHostSlot(homeDir)?.slot.slotId).toBe(snap?.slotId);

    const distV2 = makeDistDir(sourcesDir, 'v2', '// host build B\n', 'recipe-b');
    const firstStage = stageHostCandidate(homeDir, distV2, CURRENT_VERSION, {
      source: 'local-dir',
    });
    expect(firstStage.staged).toBe(true);
    expect(firstStage.alreadyStaged).toBe(false);
    expect(firstStage.slot).toBeDefined();
    expect(readFileSync(join(legacyHostDir, 'host.cjs'), 'utf8')).toContain('legacy host v5.1.0');
    expect(
      existsSync(
        join(homeDir, 'host', 'versions', firstStage.slot!.slotId, 'marketplace', 'catalog.json'),
      ),
    ).toBe(true);

    // Re-staging the same build is idempotent
    const repeatStage = stageHostCandidate(homeDir, distV2, CURRENT_VERSION);
    expect(repeatStage.staged).toBe(true);
    expect(repeatStage.alreadyStaged).toBe(true);

    // Staging the already-active build is a no-op
    const activeRepeat = stageHostCandidate(homeDir, legacyHostDir, '5.1.0');
    expect(activeRepeat.staged).toBe(false);
    expect(activeRepeat.alreadyActive).toBe(true);

    // Suppressed candidate is rejected unless --force is passed
    const state = readHostUpdaterState(homeDir);
    const badSlotId = firstStage.slot!.slotId;
    writeHostUpdaterState(homeDir, {
      ...state,
      suppressedSlots: {
        [badSlotId]: {
          slotId: badSlotId,
          reason: 'verify_failed',
          failedAt: new Date().toISOString(),
          retryAfter: Date.now() + 60_000,
        },
      },
    });
    const blocked = stageHostCandidate(homeDir, distV2, CURRENT_VERSION);
    expect(blocked.staged).toBe(false);
    expect(blocked.suppressed).toBe(true);
    const forced = stageHostCandidate(homeDir, distV2, CURRENT_VERSION, { force: true });
    expect(forced.staged).toBe(true);
    expect(forced.state.suppressedSlots[badSlotId]).toBeUndefined();

    // Incompatible persistence schema is rejected before activation
    expect(() =>
      stageHostCandidate(homeDir, distV2, CURRENT_VERSION, {
        persistenceSchemaVersion: HOST_PERSISTENCE_SCHEMA_VERSION + 1,
      }),
    ).toThrow(/unsupported persistence schema/i);

    // Tampered slot fails integrity verification
    const slotBundle = join(homeDir, 'host', 'versions', badSlotId, 'host.cjs');
    writeFileSync(slotBundle, '// tampered bytes\n');
    expect(verifySlotIntegrity(homeDir, forced.slot!)).toMatchObject({
      ok: false,
      reason: 'slot_integrity_mismatch',
    });

    // Symlink source bundle is rejected when symlink creation is permitted
    const symlinkDist = join(sourcesDir, 'symlink-dist');
    mkdirSync(symlinkDist, { recursive: true });
    const realTarget = join(sourcesDir, 'real-target.cjs');
    writeFileSync(realTarget, '// target\n');
    let createdLink = false;
    try {
      symlinkSync(realTarget, join(symlinkDist, 'host.cjs'));
      createdLink = true;
    } catch {
      createdLink = false;
    }
    if (createdLink) {
      expect(() => stageHostCandidate(homeDir, symlinkDist, CURRENT_VERSION)).toThrow();
    }
  });

  it('explicitly upgrades the launcher without duplicating previousSlotId or altering extensionId, and recovers interrupted updates', () => {
    const legacyHostDir = join(homeDir, 'host');
    mkdirSync(legacyHostDir, { recursive: true });
    writeFileSync(join(legacyHostDir, 'host.cjs'), '// original host\n');
    writeFileSync(join(legacyHostDir, 'host-version.txt'), '5.2.0\n');
    expect(isLauncherMigrated(homeDir)).toBe(false);

    const upgraded = upgradeHostLauncherExplicit(homeDir, {
      fallbackVersion: '5.2.0',
      readExtensionId: () => 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    });
    expect(upgraded).toMatchObject({
      upgraded: true,
      alreadyMigrated: false,
      preservedLegacyHost: true,
      extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    });
    expect(upgraded.activeSlotId).toBeDefined();
    expect(upgraded.previousSlotId).toBeUndefined();
    expect(isLauncherMigrated(homeDir)).toBe(true);
    expect(readFileSync(hostLauncherPath(homeDir), 'utf8').startsWith(HOST_LAUNCHER_MARKER)).toBe(
      true,
    );

    // Simulate a crash/power-loss during switching
    const distNew = makeDistDir(sourcesDir, 'crashed-switch', '// candidate\n');
    const staged = stageHostCandidate(homeDir, distNew, CURRENT_VERSION);
    const beforeCrash = readHostUpdaterState(homeDir);
    writeHostUpdaterState(homeDir, {
      ...beforeCrash,
      phase: 'switching',
      pendingSlotId: staged.slot!.slotId,
    });
    writeFileSync(
      hostBootPendingPath(homeDir),
      JSON.stringify({ slotId: staged.slot!.slotId, attempts: 1 }),
    );

    const recovered = recoverInterruptedHostUpdate(homeDir);
    expect(recovered.recovered).toBe(true);
    expect(recovered.state.phase).toBe('rolled_back');
    expect(recovered.state.activeSlotId).toBe(upgraded.activeSlotId);
    expect(recovered.state.pendingSlotId).toBeUndefined();
    expect(recovered.state.suppressedSlots[staged.slot!.slotId]).toBeDefined();
    expect(existsSync(hostBootPendingPath(homeDir))).toBe(false);
  });

  it('protects active, previous, staged, pending, and running slots/versions from pruning', () => {
    const d1 = makeDistDir(sourcesDir, 'p1', '// build 1\n');
    const d2 = makeDistDir(sourcesDir, 'p2', '// build 2\n');
    const d3 = makeDistDir(sourcesDir, 'p3', '// build 3\n');
    const d4 = makeDistDir(sourcesDir, 'p4', '// build 4\n');

    const r1 = registerInstalledSlotFromSetup(homeDir, d1, '5.1.0', 'setup');
    const r2 = registerInstalledSlotFromSetup(homeDir, d2, '5.1.1', 'setup');
    const s3 = stageHostCandidate(homeDir, d3, '5.1.2');
    // Mark d3 as currently running in host.json BEFORE staging d4 so pruning protects all 4
    writeFileSync(
      join(homeDir, 'host.json'),
      JSON.stringify({
        port: 12306,
        pid: process.pid,
        version: '5.1.2',
        buildFingerprint: s3.slot!.fingerprint,
        hostSlotId: s3.slot!.slotId,
      }),
    );
    const s4 = stageHostCandidate(homeDir, d4, '5.2.0');
    const state = readHostUpdaterState(homeDir);
    const pruned = pruneHostSlots(homeDir, {
      ...state,
      previousSlotId: r1.activeSlot.slotId,
      activeSlotId: r2.activeSlot.slotId,
      stagedSlotId: s4.slot!.slotId,
    });
    expect(Object.keys(pruned.slots)).toEqual(
      expect.arrayContaining([
        r1.activeSlot.slotId,
        r2.activeSlot.slotId,
        s3.slot!.slotId,
        s4.slot!.slotId,
      ]),
    );
    const protectedVersions = getProtectedManagedVersions(homeDir);
    expect([...protectedVersions]).toEqual(
      expect.arrayContaining(['5.1.0', '5.1.1', '5.1.2', '5.2.0']),
    );
  });

  it('commits activation when idle and verified, defers when busy, rolls back on verification failure or hung candidate, and supports manual rollback to legacy host', async () => {
    const distA = makeDistDir(sourcesDir, 'slotA', '// host build A\n');
    const distB = makeDistDir(sourcesDir, 'slotB', '// host build B\n');
    const setupA = registerInstalledSlotFromSetup(homeDir, distA, CURRENT_VERSION, 'setup');
    const slotA = setupA.activeSlot;
    const stageB = stageHostCandidate(homeDir, distB, CURRENT_VERSION, { source: 'local-dir' });
    const slotB = stageB.slot!;

    const port = 12306;
    let liveHost = {
      slot: slotA,
      pid: 41001,
      instanceId: 'inst-A-1',
      connected: true,
      httpListening: true,
      idle: true,
      idleReasons: [] as string[],
      handoffStatus: 202,
      handoffBody: { accepted: true, draining: true } as Record<string, unknown>,
      capabilities: [
        'cli.run.v1',
        'cli.status.fresh.v1',
        'cli.unified_route_summary.v1',
        'cli.host_staged_update.v1',
      ],
      tabsOk: true,
      extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      extensionBuildId: 'ext-build-1',
    };
    const writeDiscovery = () => {
      writeFileSync(
        join(homeDir, 'host.json'),
        JSON.stringify({
          port,
          pid: liveHost.pid,
          instanceId: liveHost.instanceId,
          version: liveHost.slot.version,
          buildFingerprint: liveHost.slot.fingerprint,
          hostSlotId: liveHost.slot.slotId,
        }),
      );
    };
    writeDiscovery();

    let nextOnHandoff: (() => void) | undefined;
    const killedPids: number[] = [];
    let clock = 1_000_000;
    const hooks: UpdaterRuntimeHooks = {
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms;
      },
      killProcess: (pid: number) => {
        killedPids.push(pid);
        if (nextOnHandoff) {
          const fn = nextOnHandoff;
          nextOnHandoff = undefined;
          fn();
        }
      },
      request: async (_reqPort, requestPath, options) => {
        if (!liveHost.httpListening) {
          throw new Error('connect ECONNREFUSED 127.0.0.1');
        }
        if (requestPath === '/ping') {
          return jsonResponse(200, {
            status: 'ok',
            service: 'browserpaw-native-host',
            version: liveHost.slot.version,
            protocol: 1,
            protocolRange: { min: 1, max: 1 },
            capabilities: liveHost.capabilities,
            instanceId: liveHost.instanceId,
            pid: liveHost.pid,
            hostSlotId: liveHost.slot.slotId,
          });
        }
        if (requestPath === '/v1/status?fresh=1') {
          return jsonResponse(200, {
            version: liveHost.slot.version,
            buildFingerprint: liveHost.slot.fingerprint,
            hostSlotId: liveHost.slot.slotId,
            instanceId: liveHost.instanceId,
            pid: liveHost.pid,
            connected: liveHost.connected,
            nativeProtocol: { ok: true, protocolVersion: 1 },
            extension: {
              manifestVersion: CURRENT_VERSION,
              extensionId: liveHost.extensionId,
              buildId: liveHost.extensionBuildId,
            },
          });
        }
        if (requestPath === '/v1/updater/idle') {
          return jsonResponse(200, {
            idle: liveHost.idle,
            reasons: liveHost.idleReasons,
            details: {},
          });
        }
        if (requestPath === '/v1/updater/handoff' && options.method === 'POST') {
          const responseStatus = liveHost.handoffStatus;
          const responseBody = liveHost.handoffBody;
          if (responseStatus === 202 && nextOnHandoff) {
            const fn = nextOnHandoff;
            nextOnHandoff = undefined;
            fn();
          }
          return jsonResponse(responseStatus, responseBody);
        }
        if (requestPath === '/v1/capabilities') {
          return jsonResponse(200, {
            pluginsMandatory: false,
            hostBuildFingerprint: liveHost.slot.fingerprint,
          });
        }
        if (requestPath === '/v1/run') {
          return jsonResponse(200, {
            result: {
              isError: !liveHost.tabsOk,
              content: [{ type: 'text', text: '{"tabs":[]}' }],
            },
          });
        }
        return jsonResponse(404, { code: 'not_found' });
      },
    };

    // 1. Busy host defers cleanly
    liveHost.idle = false;
    liveHost.idleReasons = ['active_tasks'];
    const busyRes = await activateStagedHost(homeDir, { waitIdleMs: 100, hooks });
    expect(busyRes).toMatchObject({
      ok: false,
      outcome: 'deferred_busy',
      busyReasons: ['active_tasks'],
    });

    // 2. Concurrent lock contention returns lock_busy
    liveHost.idle = true;
    liveHost.idleReasons = [];
    const releaseLock = acquireHostUpdateLock(homeDir);
    try {
      const lockRes = await activateStagedHost(homeDir, { waitIdleMs: 100, hooks });
      expect(lockRes).toMatchObject({
        ok: false,
        outcome: 'lock_busy',
        reason: 'update_lock_busy',
      });
    } finally {
      releaseLock();
    }

    // 3. Idle activation switches to B, verifies all probes, and commits
    nextOnHandoff = () => {
      liveHost = {
        ...liveHost,
        slot: slotB,
        pid: 41002,
        instanceId: 'inst-B-1',
      };
      writeDiscovery();
    };
    const committed = await activateStagedHost(homeDir, {
      waitIdleMs: 200,
      verifyTimeoutMs: 1000,
      hooks,
    });
    expect(committed).toMatchObject({
      ok: true,
      outcome: 'committed',
      activeSlotId: slotB.slotId,
      previousSlotId: slotA.slotId,
      verified: {
        pid: 41002,
        buildFingerprint: slotB.fingerprint,
        extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        extensionBuildId: 'ext-build-1',
        capabilitiesProbeOk: true,
        readOnlyTabsProbeOk: true,
        nativeProtocolOk: true,
      },
    });

    // 4. Manual rollback switches back to A (even if A advertises legacy capabilities without /v1/capabilities)
    nextOnHandoff = () => {
      liveHost = {
        ...liveHost,
        slot: slotA,
        pid: 41003,
        instanceId: 'inst-A-2',
        capabilities: ['cli.run.v1', 'cli.status.fresh.v1', 'cli.restart.v1'],
      };
      writeDiscovery();
    };
    const rolledBack = await rollbackHost(homeDir, { verifyTimeoutMs: 1000, hooks });
    expect(rolledBack).toMatchObject({
      ok: true,
      outcome: 'rolled_back',
      targetSlotId: slotA.slotId,
      previousActiveSlotId: slotB.slotId,
      reconnected: true,
      verified: {
        pid: 41003,
        buildFingerprint: slotA.fingerprint,
        readOnlyTabsProbeOk: true,
      },
    });
    // Previous active slotB was suppressed by rollback
    expect(getRedactedHostUpdateDiagnostics(homeDir).suppressedCount).toBe(1);

    // 5. Legacy host lacking HOST_STAGED_UPDATE_V1 is ineligible for activation
    stageHostCandidate(homeDir, distB, CURRENT_VERSION, { force: true });
    const ineligible = await activateStagedHost(homeDir, { hooks });
    expect(ineligible).toMatchObject({
      ok: false,
      outcome: 'ineligible',
      reason: 'host_lacks_staged_update_handoff',
    });

    // 6. Candidate that starts HTTP server but fails extension handshake (and rejects handoff with 409) is force-killed and rolled back cleanly
    liveHost.capabilities = [
      'cli.run.v1',
      'cli.status.fresh.v1',
      'cli.unified_route_summary.v1',
      'cli.host_staged_update.v1',
    ];
    const distC = makeDistDir(sourcesDir, 'slotC', '// host build C broken handshake\n');
    const stageC = stageHostCandidate(homeDir, distC, CURRENT_VERSION);
    const slotC = stageC.slot!;
    nextOnHandoff = () => {
      liveHost = {
        ...liveHost,
        slot: slotC,
        pid: 41004,
        instanceId: 'inst-C-bad',
        connected: false,
        handoffStatus: 409,
        handoffBody: { code: 'busy', reasons: ['extension_disconnected'] },
      };
      writeDiscovery();
      // When rollback force-kills PID 41004, extension reconnects to slotA
      nextOnHandoff = () => {
        liveHost = {
          ...liveHost,
          slot: slotA,
          pid: 41005,
          instanceId: 'inst-A-3',
          connected: true,
          handoffStatus: 202,
          handoffBody: { accepted: true, draining: true },
        };
        writeDiscovery();
      };
    };
    const failedActivation = await activateStagedHost(homeDir, {
      waitIdleMs: 200,
      verifyTimeoutMs: 500,
      hooks,
    });
    expect(failedActivation).toMatchObject({
      ok: false,
      outcome: 'rolled_back',
      activeSlotId: slotA.slotId,
      reason: 'extension_not_connected',
      rollbackVerified: true,
    });
    expect(killedPids).toContain(41004);
    expect(readHostUpdaterState(homeDir).suppressedSlots[slotC.slotId]).toBeDefined();

    // 7. Candidate that hangs before writing host.json is force-killed via boot-pending.json PID fallback
    const distD = makeDistDir(sourcesDir, 'slotD', '// host build D hung pre-http\n');
    const stageD = stageHostCandidate(homeDir, distD, CURRENT_VERSION);
    const slotD = stageD.slot!;
    nextOnHandoff = () => {
      // Old host removed host.json; hung candidate wrote boot-pending.json with PID 41006
      rmSync(join(homeDir, 'host.json'), { force: true });
      liveHost.httpListening = false;
      const currentState = readHostUpdaterState(homeDir);
      writeFileSync(
        hostBootPendingPath(homeDir),
        JSON.stringify({
          slotId: slotD.slotId,
          attemptId: currentState.lastAttempt?.attemptId ?? '',
          attempts: 1,
          pid: 41006,
        }),
      );
      nextOnHandoff = () => {
        liveHost = {
          ...liveHost,
          slot: slotA,
          pid: 41007,
          instanceId: 'inst-A-4',
          connected: true,
          httpListening: true,
          handoffStatus: 202,
          handoffBody: { accepted: true, draining: true },
        };
        writeDiscovery();
      };
    };
    const hungActivation = await activateStagedHost(homeDir, {
      waitIdleMs: 200,
      verifyTimeoutMs: 500,
      hooks,
    });
    expect(hungActivation).toMatchObject({
      ok: false,
      outcome: 'rolled_back',
      activeSlotId: slotA.slotId,
      reason: 'reconnect_timeout',
      rollbackVerified: true,
    });
    expect(killedPids).toContain(41006);

    // 8. When launcher already fell back to slotA, rollback does not kill the recovered slotA process
    const distE = makeDistDir(sourcesDir, 'slotE', '// host build E launcher fallback\n');
    const stageE = stageHostCandidate(homeDir, distE, CURRENT_VERSION);
    const slotE = stageE.slot!;
    const killedBeforeFallback = killedPids.length;
    nextOnHandoff = () => {
      writeFileSync(
        hostLauncherFallbackPath(homeDir),
        JSON.stringify({
          failedSlotId: slotE.slotId,
          fallbackSlotId: slotA.slotId,
          reason: 'candidate_load_error',
          at: new Date().toISOString(),
        }),
      );
      liveHost = {
        ...liveHost,
        slot: slotA,
        pid: 41008,
        instanceId: 'inst-A-5',
        connected: true,
        httpListening: true,
      };
      writeDiscovery();
    };
    const fallbackActivation = await activateStagedHost(homeDir, {
      waitIdleMs: 200,
      verifyTimeoutMs: 500,
      hooks,
    });
    expect(fallbackActivation).toMatchObject({
      ok: false,
      outcome: 'rolled_back',
      activeSlotId: slotA.slotId,
      reason: 'candidate_load_error',
      rollbackVerified: true,
    });
    expect(killedPids.length).toBe(killedBeforeFallback);
    expect(killedPids).not.toContain(41008);
  });

  it('boots active slot via host-launcher.cjs and automatically falls back on load error, async crash loop, or tampered candidate', () => {
    const distGood = makeDistDir(
      sourcesDir,
      'good-launcher',
      `process.stdout.write(JSON.stringify({
        slot: process.env.BROWSERPAW_HOST_SLOT_ID,
        launcher: process.env.BROWSERPAW_HOST_LAUNCHER_VERSION,
        ok: true,
      }));\n`,
    );
    const distSyncCrash = makeDistDir(
      sourcesDir,
      'sync-crash',
      `throw new Error('simulated_sync_crash');\n`,
    );
    const distAsyncCrash = makeDistDir(
      sourcesDir,
      'async-crash',
      `process.stderr.write('simulated_async_exit\\n'); process.exit(42);\n`,
    );

    const goodSetup = registerInstalledSlotFromSetup(homeDir, distGood, CURRENT_VERSION, 'setup');
    const goodSlot = goodSetup.activeSlot;
    installHostLauncherFiles(homeDir);
    const launcher = hostLauncherPath(homeDir);

    const runLauncher = () =>
      spawnSync(process.execPath, [launcher], {
        env: { ...process.env, BROWSERPAW_HOME: homeDir },
        encoding: 'utf8',
        timeout: 10_000,
      });

    // 1. Normal boot runs activeSlotId
    const normal = runLauncher();
    expect(normal.status).toBe(0);
    expect(JSON.parse(normal.stdout)).toEqual({
      slot: goodSlot.slotId,
      launcher: '1',
      ok: true,
    });

    // 2. Synchronous load error falls back to goodSlot immediately and records launcher-fallback.json
    const syncStaged = stageHostCandidate(homeDir, distSyncCrash, CURRENT_VERSION);
    const st1 = readHostUpdaterState(homeDir);
    writeHostUpdaterState(homeDir, {
      ...st1,
      phase: 'switching',
      pendingSlotId: syncStaged.slot!.slotId,
      lastAttempt: {
        attemptId: 'att-sync',
        slotId: syncStaged.slot!.slotId,
        version: CURRENT_VERSION,
        fingerprint: syncStaged.slot!.fingerprint,
        phase: 'switching',
        startedAt: new Date().toISOString(),
      },
    });
    const syncRun = runLauncher();
    expect(syncRun.status).toBe(0);
    expect(JSON.parse(syncRun.stdout)).toMatchObject({ slot: goodSlot.slotId, ok: true });
    expect(JSON.parse(readFileSync(hostLauncherFallbackPath(homeDir), 'utf8'))).toMatchObject({
      failedSlotId: syncStaged.slot!.slotId,
      fallbackSlotId: goodSlot.slotId,
      reason: 'candidate_load_error',
    });

    // 3. Async crash on 1st attempt -> 2nd launch detects boot-pending crash loop and falls back to goodSlot
    rmSync(hostBootPendingPath(homeDir), { force: true });
    rmSync(hostLauncherFallbackPath(homeDir), { force: true });
    const asyncStaged = stageHostCandidate(homeDir, distAsyncCrash, CURRENT_VERSION, {
      force: true,
    });
    const st2 = readHostUpdaterState(homeDir);
    writeHostUpdaterState(homeDir, {
      ...st2,
      phase: 'switching',
      pendingSlotId: asyncStaged.slot!.slotId,
      lastAttempt: {
        attemptId: 'att-async',
        slotId: asyncStaged.slot!.slotId,
        version: CURRENT_VERSION,
        fingerprint: asyncStaged.slot!.fingerprint,
        phase: 'switching',
        startedAt: new Date().toISOString(),
      },
    });
    const firstAsync = runLauncher();
    expect(firstAsync.status).toBe(42);
    const secondAsync = runLauncher();
    expect(secondAsync.status).toBe(0);
    expect(JSON.parse(secondAsync.stdout)).toMatchObject({ slot: goodSlot.slotId, ok: true });
    expect(JSON.parse(readFileSync(hostLauncherFallbackPath(homeDir), 'utf8'))).toMatchObject({
      failedSlotId: asyncStaged.slot!.slotId,
      fallbackSlotId: goodSlot.slotId,
      reason: 'candidate_boot_crash_loop',
    });

    // 4. Tampered candidate bundle fails sha256 integrity check and falls back to goodSlot
    rmSync(hostBootPendingPath(homeDir), { force: true });
    rmSync(hostLauncherFallbackPath(homeDir), { force: true });
    const tamperBundle = join(homeDir, 'host', 'versions', asyncStaged.slot!.slotId, 'host.cjs');
    writeFileSync(tamperBundle, '// tampered candidate\n');
    const tamperRun = runLauncher();
    expect(tamperRun.status).toBe(0);
    expect(JSON.parse(tamperRun.stdout)).toMatchObject({ slot: goodSlot.slotId, ok: true });
    expect(JSON.parse(readFileSync(hostLauncherFallbackPath(homeDir), 'utf8'))).toMatchObject({
      failedSlotId: asyncStaged.slot!.slotId,
      fallbackSlotId: goodSlot.slotId,
      reason: 'candidate_integrity_mismatch',
    });
    // Suppress unused warning guard if jest is imported
    expect(jest).toBeDefined();
  });

  it('uses extensionHandshakeIdentity extensionVersion and extensionBuildId when extension doctor fields are absent', async () => {
    const distA = makeDistDir(sourcesDir, 'hs-slotA', '// handshake slot A\n');
    const distB = makeDistDir(sourcesDir, 'hs-slotB', '// handshake slot B\n');
    const distC = makeDistDir(sourcesDir, 'hs-slotC', '// handshake slot C\n');
    const setupA = registerInstalledSlotFromSetup(homeDir, distA, CURRENT_VERSION, 'setup');
    const slotA = setupA.activeSlot;
    const slotB = stageHostCandidate(homeDir, distB, CURRENT_VERSION, {
      source: 'local-dir',
    }).slot!;

    const port = 12306;
    let liveHost = {
      slot: slotA,
      pid: 42001,
      instanceId: 'inst-hs-1',
      extensionVersion: '4.0.0',
      extensionBuildId: 'paw-handshake-1',
    };
    const writeDiscovery = () => {
      writeFileSync(
        join(homeDir, 'host.json'),
        JSON.stringify({
          port,
          pid: liveHost.pid,
          instanceId: liveHost.instanceId,
          version: liveHost.slot.version,
          buildFingerprint: liveHost.slot.fingerprint,
          hostSlotId: liveHost.slot.slotId,
        }),
      );
    };
    writeDiscovery();

    let nextOnHandoff: (() => void) | undefined;
    let clock = 2_000_000;
    const hooks: UpdaterRuntimeHooks = {
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms;
      },
      killProcess: () => {
        if (nextOnHandoff) {
          const callback = nextOnHandoff;
          nextOnHandoff = undefined;
          callback();
        }
      },
      request: async (_reqPort, requestPath, options) => {
        if (requestPath === '/ping') {
          return jsonResponse(200, {
            status: 'ok',
            service: 'browserpaw-native-host',
            version: liveHost.slot.version,
            protocol: 1,
            protocolRange: { min: 1, max: 1 },
            capabilities: [
              'cli.run.v1',
              'cli.status.fresh.v1',
              'cli.unified_route_summary.v1',
              'cli.host_staged_update.v1',
            ],
            instanceId: liveHost.instanceId,
            pid: liveHost.pid,
            hostSlotId: liveHost.slot.slotId,
          });
        }
        if (requestPath === '/v1/status?fresh=1') {
          return jsonResponse(200, {
            version: liveHost.slot.version,
            buildFingerprint: liveHost.slot.fingerprint,
            hostSlotId: liveHost.slot.slotId,
            instanceId: liveHost.instanceId,
            pid: liveHost.pid,
            connected: true,
            nativeProtocol: { ok: true, protocolVersion: 1 },
            extension: { healthy: true },
            extensionHandshakeIdentity: {
              extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              extensionVersion: liveHost.extensionVersion,
              extensionBuildId: liveHost.extensionBuildId,
            },
          });
        }
        if (requestPath === '/v1/updater/idle') {
          return jsonResponse(200, { idle: true, reasons: [], details: {} });
        }
        if (requestPath === '/v1/updater/handoff' && options.method === 'POST') {
          if (nextOnHandoff) {
            const callback = nextOnHandoff;
            nextOnHandoff = undefined;
            callback();
          }
          return jsonResponse(202, { accepted: true, draining: true });
        }
        if (requestPath === '/v1/capabilities') {
          return jsonResponse(200, {
            pluginsMandatory: false,
            hostBuildFingerprint: liveHost.slot.fingerprint,
          });
        }
        if (requestPath === '/v1/run' && options.method === 'POST') {
          return jsonResponse(200, { result: { isError: false, content: [] } });
        }
        return jsonResponse(404, { code: 'not_found' });
      },
    };

    // 1. Incompatible extensionVersion on extensionHandshakeIdentity is rejected before handoff
    const incompatible = await activateStagedHost(homeDir, {
      waitIdleMs: 100,
      verifyTimeoutMs: 500,
      hooks,
    });
    expect(incompatible).toMatchObject({
      ok: false,
      outcome: 'ineligible',
      reason: 'extension_incompatible',
    });

    // 2. Compatible extensionVersion and matching extensionBuildId commit cleanly
    liveHost.extensionVersion = CURRENT_VERSION;
    nextOnHandoff = () => {
      liveHost = {
        ...liveHost,
        slot: slotB,
        pid: 42002,
        instanceId: 'inst-hs-2',
      };
      writeDiscovery();
    };
    const committed = await activateStagedHost(homeDir, {
      waitIdleMs: 100,
      verifyTimeoutMs: 500,
      hooks,
    });
    expect(committed).toMatchObject({
      ok: true,
      outcome: 'committed',
      activeSlotId: slotB.slotId,
      verified: {
        extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        extensionBuildId: 'paw-handshake-1',
      },
    });

    // 3. Mismatched extensionBuildId post-switch triggers automatic rollback
    const slotC = stageHostCandidate(homeDir, distC, CURRENT_VERSION, {
      source: 'local-dir',
    }).slot!;
    nextOnHandoff = () => {
      liveHost = {
        ...liveHost,
        slot: slotC,
        pid: 42003,
        instanceId: 'inst-hs-3',
        extensionBuildId: 'paw-handshake-unexpected',
      };
      writeDiscovery();
      nextOnHandoff = () => {
        liveHost = {
          ...liveHost,
          slot: slotB,
          pid: 42004,
          instanceId: 'inst-hs-4',
          extensionBuildId: 'paw-handshake-1',
        };
        writeDiscovery();
      };
    };
    const mismatched = await activateStagedHost(homeDir, {
      waitIdleMs: 100,
      verifyTimeoutMs: 500,
      hooks,
    });
    expect(mismatched).toMatchObject({
      ok: false,
      outcome: 'rolled_back',
      activeSlotId: slotB.slotId,
      reason: 'extension_build_changed',
      rollbackVerified: true,
    });
  });

  it('defers rollbackHost while busy unless force is set and fails when live reconnect verification does not succeed', async () => {
    const distA = makeDistDir(sourcesDir, 'rb-slotA', '// rollback slot A\n');
    const distB = makeDistDir(sourcesDir, 'rb-slotB', '// rollback slot B\n');
    const setupA = registerInstalledSlotFromSetup(homeDir, distA, CURRENT_VERSION, 'setup');
    const slotA = setupA.activeSlot;
    const setupB = registerInstalledSlotFromSetup(homeDir, distB, CURRENT_VERSION, 'setup');
    const slotB = setupB.activeSlot;

    const port = 12306;
    let liveHost = {
      slot: slotB,
      pid: 43001,
      instanceId: 'inst-rb-1',
      idle: false,
      idleReasons: ['active_tasks'],
      handoffStatus: 409,
      handoffBody: { code: 'busy', reasons: ['active_tasks'] } as Record<string, unknown>,
      httpListening: true,
    };
    const writeDiscovery = () => {
      writeFileSync(
        join(homeDir, 'host.json'),
        JSON.stringify({
          port,
          pid: liveHost.pid,
          instanceId: liveHost.instanceId,
          version: liveHost.slot.version,
          buildFingerprint: liveHost.slot.fingerprint,
          hostSlotId: liveHost.slot.slotId,
        }),
      );
    };
    writeDiscovery();

    let nextOnKill: (() => void) | undefined;
    const killedPids: number[] = [];
    let clock = 3_000_000;
    const hooks: UpdaterRuntimeHooks = {
      now: () => clock,
      sleep: async (ms: number) => {
        clock += ms;
      },
      killProcess: (pid: number) => {
        killedPids.push(pid);
        if (nextOnKill) {
          const callback = nextOnKill;
          nextOnKill = undefined;
          callback();
        }
      },
      request: async (_reqPort, requestPath, options) => {
        if (!liveHost.httpListening) {
          throw new Error('connect ECONNREFUSED 127.0.0.1');
        }
        if (requestPath === '/ping') {
          return jsonResponse(200, {
            status: 'ok',
            service: 'browserpaw-native-host',
            version: liveHost.slot.version,
            protocol: 1,
            protocolRange: { min: 1, max: 1 },
            capabilities: [
              'cli.run.v1',
              'cli.status.fresh.v1',
              'cli.unified_route_summary.v1',
              'cli.host_staged_update.v1',
            ],
            instanceId: liveHost.instanceId,
            pid: liveHost.pid,
            hostSlotId: liveHost.slot.slotId,
          });
        }
        if (requestPath === '/v1/status?fresh=1') {
          return jsonResponse(200, {
            version: liveHost.slot.version,
            buildFingerprint: liveHost.slot.fingerprint,
            hostSlotId: liveHost.slot.slotId,
            instanceId: liveHost.instanceId,
            pid: liveHost.pid,
            connected: true,
            nativeProtocol: { ok: true, protocolVersion: 1 },
            extension: {
              manifestVersion: CURRENT_VERSION,
              extensionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              buildId: 'ext-build-rb',
            },
          });
        }
        if (requestPath === '/v1/updater/idle') {
          return jsonResponse(200, {
            idle: liveHost.idle,
            reasons: liveHost.idleReasons,
            details: {},
          });
        }
        if (requestPath === '/v1/updater/handoff' && options.method === 'POST') {
          return jsonResponse(liveHost.handoffStatus, liveHost.handoffBody);
        }
        if (requestPath === '/v1/capabilities') {
          return jsonResponse(200, {
            pluginsMandatory: false,
            hostBuildFingerprint: liveHost.slot.fingerprint,
          });
        }
        if (requestPath === '/v1/run' && options.method === 'POST') {
          return jsonResponse(200, { result: { isError: false, content: [] } });
        }
        return jsonResponse(404, { code: 'not_found' });
      },
    };

    // 1. Busy host defers rollbackHost without force and keeps state/process untouched
    const busyResult = await rollbackHost(homeDir, { verifyTimeoutMs: 400, hooks });
    expect(busyResult).toMatchObject({
      ok: false,
      outcome: 'deferred_busy',
      targetSlotId: slotA.slotId,
      busyReasons: ['active_tasks'],
      reconnected: false,
    });
    expect(killedPids).toEqual([]);
    expect(readHostUpdaterState(homeDir).activeSlotId).toBe(slotB.slotId);

    // 2. Force rollback succeeds while busy, but reports rollback_unverified if reconnect never arrives
    nextOnKill = () => {
      liveHost.httpListening = false;
    };
    const unverified = await rollbackHost(homeDir, {
      force: true,
      verifyTimeoutMs: 400,
      hooks,
    });
    expect(unverified).toMatchObject({
      ok: false,
      outcome: 'rollback_unverified',
      targetSlotId: slotA.slotId,
      reconnected: false,
      reason: 'reconnect_timeout',
    });
    expect(killedPids).toEqual([43001]);
    expect(readHostUpdaterState(homeDir).activeSlotId).toBe(slotA.slotId);

    // 3. Force rollback verifies cleanly when rolled-back host reconnects
    liveHost = {
      ...liveHost,
      slot: slotA,
      pid: 43002,
      instanceId: 'inst-rb-2',
      httpListening: true,
    };
    writeDiscovery();
    const verifiedRollback = await rollbackHost(homeDir, {
      slotId: slotA.slotId,
      force: true,
      verifyTimeoutMs: 500,
      hooks,
    });
    expect(verifiedRollback).toMatchObject({
      ok: true,
      outcome: 'rolled_back',
      targetSlotId: slotA.slotId,
      reconnected: true,
      verified: {
        pid: 43002,
        buildFingerprint: slotA.fingerprint,
        readOnlyTabsProbeOk: true,
      },
    });
  });
});
