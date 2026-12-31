import type { CallToolResult } from 'chrome-mcp-shared';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { validator } from './schema-validation';
import {
  CURRENT_VERSION,
  NATIVE_TOOL_NAMES,
  TOOL_SCHEMAS,
  type NativeToolName,
} from 'chrome-mcp-shared';
import {
  BrowserTaskManager,
  tryParseCallResult,
  withStructuredPayload,
  type BrowserCall,
} from './browser-tasks';
import { BrowserSkillStore, type SkillDefinition } from './browser-skills';
import {
  capabilityChoiceKey,
  readCapabilityChoicesResult,
  readNativePreferencesResult,
} from './preferences';
import {
  discoverOfficialForUrl,
  isOfficialCatalogId,
  isOfficialDiscoveryAllowed,
  loadTrustedOfficialCatalogEntries,
} from './official-discovery';
import { gatewayRequestPolicy } from './gateway-policy';
import { browserPawHome } from './learned-recipes';
import { getSelectedChromeProfile, verifySelectedChromeProfile } from './chrome-profiles';
import { XIAOHONGSHU_PLUGIN_IDS } from './xiaohongshu/capabilities';

function resolveBundledRecipesDir(): string {
  const besideHost = path.join(__dirname, 'recipes');
  if (fs.lstatSync(path.join(__dirname, 'host-sync-pending'), { throwIfNoEntry: false }))
    return besideHost;
  const candidates = [
    besideHost,
    path.resolve(__dirname, '..', '..', '..', 'skills', 'browserpaw', 'assets', 'recipes'),
    path.join(__dirname, '..', 'dist', 'v5', 'recipes'),
    path.join(__dirname, '..', 'dist', 'recipes'),
  ];
  const directory = candidates.find((candidate) => fs.existsSync(candidate));
  if (!directory) throw new Error('Bundled BrowserPaw recipes are missing');
  return directory;
}

type BundledSkillWarning = { code: string; message: string };

function bundledRecipesWarning(directory: string): BundledSkillWarning | undefined {
  const hostDirectory = path.dirname(directory);
  const versionFile = path.join(hostDirectory, 'host-version.txt');
  try {
    if (fs.lstatSync(path.join(hostDirectory, 'host-sync-pending'), { throwIfNoEntry: false })) {
      return {
        code: 'bundled_skills_sync_pending',
        message:
          'Bundled skills are unavailable until setup completes. Run browserpaw setup again if synchronization has stopped.',
      };
    }
    const stat = fs.lstatSync(versionFile, { throwIfNoEntry: false });
    if (!stat || (stat.isFile() && fs.readFileSync(versionFile, 'utf8').trim() === CURRENT_VERSION))
      return undefined;
  } catch {}
  return {
    code: 'bundled_skills_version_mismatch',
    message:
      'Bundled skill files do not match this host. Run browserpaw setup and reconnect the extension.',
  };
}

export function createBrowserServices(
  call: BrowserCall,
  storageDir = browserPawHome(),
  bundledRecipesDir?: string,
  getProfileScope?: () => string | undefined,
) {
  const tasks = new BrowserTaskManager({ call, storageDir, getProfileScope });
  const requireTask = async (
    action: string,
    args: Record<string, unknown>,
    sessionId?: string,
    signal?: AbortSignal,
  ) => {
    const result = await tasks.execute({ action, ...args }, sessionId, signal);
    if (!result.ok || !result.task) {
      const { content, ...state } = result;
      throw Object.assign(new Error(result.error || 'Task operation returned no task'), state, {
        result: withStructuredPayload(content ? { content } : undefined, state),
      });
    }
    return result.task;
  };
  const skills = new BrowserSkillStore({
    root: path.join(storageDir, 'skills'),
    getReaderScope: () => {
      const profile = getProfileScope?.();
      const selection = profile && getSelectedChromeProfile('xiaohongshu', storageDir);
      return selection
        ? JSON.stringify([
            profile,
            selection.profileDirectory,
            selection.updatedAt,
            gatewayRequestPolicy.getStore()?.client.id,
          ])
        : undefined;
    },
    browser: {
      start: async (name, sessionId, signal) => ({
        taskId: (await requireTask('start', { name }, sessionId, signal)).id,
      }),
      open: async (taskId, url, sessionId, signal) => {
        const task = await requireTask('open', { taskId, url }, sessionId, signal);
        if (!task.currentTabId) throw new Error('Opened task returned no current page');
        return { tabId: task.currentTabId };
      },
      call: (taskId, name, args, sessionId, signal) =>
        tasks.callTool(taskId, name, args, sessionId, signal),
      finish: async (taskId, sessionId) => {
        await requireTask('finish', { taskId }, sessionId);
      },
    },
  });
  let bundleQueue: Promise<unknown> = Promise.resolve();
  let bundleGeneration = 0;
  const loadedBundleGeneration = new Map<string, number>();

  type StoredSkillVersion = {
    version?: number;
    status?: string;
    definition?: { source?: { type?: string } };
  };

  function readLocalSkillRecord(
    id: string,
  ): { activeVersion?: number; versions: StoredSkillVersion[] } | undefined {
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(id)) return undefined;
    const file = path.join(storageDir, 'skills', `${id}.json`);
    try {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink() || !stat.isFile()) return undefined;
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.versions))
        return undefined;
      return parsed;
    } catch {
      return undefined;
    }
  }

  function inspectTargetSkillVersion(
    id: string,
    action: string,
    requestedVersion?: number,
  ): { existsLocally: boolean; isOfficial: boolean } {
    const record = readLocalSkillRecord(id);
    if (!record) {
      return { existsLocally: false, isOfficial: isOfficialCatalogId(id) };
    }
    const versions = record.versions;
    let target: StoredSkillVersion | undefined;
    if (requestedVersion !== undefined) {
      target = versions.find((item) => item.version === requestedVersion);
    } else if (action === 'validate') {
      target =
        [...versions].reverse().find((item) => item.status === 'candidate') ??
        versions.find((item) => item.version === record.activeVersion) ??
        versions[versions.length - 1];
    } else if (action === 'run') {
      target = versions.find((item) => item.version === record.activeVersion);
    } else {
      target =
        versions.find((item) => item.version === record.activeVersion) ??
        versions[versions.length - 1];
    }
    if (!target) {
      return { existsLocally: false, isOfficial: isOfficialCatalogId(id) };
    }
    return {
      existsLocally: true,
      isOfficial: target.definition?.source?.type === 'builtin',
    };
  }

  function checkOfficialChoiceBlock(id: string): { code: string; error: string } | undefined {
    const choices = readCapabilityChoicesResult(storageDir);
    if (choices.status === 'error') {
      return {
        code: 'capability_choices_unreadable',
        error: 'Saved plugin choices could not be read; official plugin access is paused.',
      };
    }
    const choice = choices.map.get(capabilityChoiceKey('official', id));
    if (choice?.state === 'disabled') {
      return {
        code: 'official_skill_disabled',
        error: `Official skill "${id}" is disabled by your local choice.`,
      };
    }
    if (choice?.state === 'uninstalled') {
      return {
        code: 'official_skill_uninstalled',
        error: `Official skill "${id}" was uninstalled by your local choice.`,
      };
    }
    return undefined;
  }

  function isLocalOfficialSkillBlocked(id: string): boolean {
    const info = inspectTargetSkillVersion(id, 'run');
    if (!info.existsLocally || !info.isOfficial) return false;
    return Boolean(checkOfficialChoiceBlock(id));
  }

  function blockedSkillResult(code: string, error: string): CallToolResult {
    return withStructuredPayload(undefined, {
      success: false,
      status: 'blocked',
      code,
      retry: false,
      requestDispatched: false,
      error,
    });
  }

  function checkBundledAvailability(): BundledSkillWarning | undefined {
    const directory = bundledRecipesDir ?? resolveBundledRecipesDir();
    const warning = bundledRecipesWarning(directory);
    if (warning) {
      bundleGeneration += 1;
      loadedBundleGeneration.clear();
      skills.invalidateBundledSkills();
    }
    return warning;
  }

  function prepareBundledSkill(id: string) {
    const prepared = bundleQueue.then(async () => {
      const directory = bundledRecipesDir ?? resolveBundledRecipesDir();
      const warning = checkBundledAvailability();
      if (warning) return warning;
      try {
        await skills.loadBundledSkill(directory, id);
      } catch (error) {
        const unavailable = checkBundledAvailability();
        if (unavailable) return unavailable;
        throw error;
      }
      return checkBundledAvailability();
    });
    bundleQueue = prepared.catch(() => undefined);
    return prepared;
  }

  const nativeToolSet = new Set<string>(NATIVE_TOOL_NAMES);
  const isNativeToolName = (name: string): name is NativeToolName => nativeToolSet.has(name);

  async function executeTask(
    args: Record<string, unknown>,
    sessionId?: string,
    signal?: AbortSignal,
  ): Promise<CallToolResult> {
    const taskResult = await tasks.execute(args, sessionId, signal);
    if (!taskResult.ok) {
      const { content, ...state } = taskResult;
      return withStructuredPayload(content ? { content } : undefined, state);
    }
    return {
      content: [{ type: 'text', text: JSON.stringify(taskResult) }],
      isError: !taskResult.ok,
    };
  }

  async function executeSkill(
    args: Record<string, unknown>,
    sessionId?: string,
    signal?: AbortSignal,
  ): Promise<CallToolResult> {
    let value: unknown;
    const id = typeof args.id === 'string' ? args.id : '';
    const action = String(args.action ?? '');
    if (
      (action === 'run' || action === 'validate') &&
      (args.tabId !== undefined ||
        args.frameId !== undefined ||
        (action === 'validate' && args.taskId !== undefined))
    ) {
      return withStructuredPayload(undefined, {
        success: false,
        status: 'blocked',
        code: 'unsupported_skill_context',
        retry: false,
        requestDispatched: false,
        error: 'Verified skills use a new page. Validation also uses independent tasks.',
      });
    }
    if ((action === 'run' || action === 'validate') && XIAOHONGSHU_PLUGIN_IDS.includes(id)) {
      const verified = verifySelectedChromeProfile(id, {
        homeDir: storageDir,
        profileScope: getProfileScope?.(),
      });
      if (!verified.ok) {
        return withStructuredPayload(undefined, {
          success: false,
          status: 'blocked',
          code: verified.code,
          retry: false,
          requestDispatched: false,
          error:
            verified.code === 'profile_not_configured'
              ? verified.message
              : 'Open the selected Chrome Profile and confirm it in BrowserPaw Settings before running Xiaohongshu.',
        });
      }
    }
    const version = typeof args.version === 'number' ? args.version : undefined;
    if (['get', 'run', 'validate', 'disable', 'rollback'].includes(action) && !id) {
      return withStructuredPayload(undefined, {
        success: false,
        status: 'failed',
        code: 'missing_skill_id',
        retry: false,
        requestDispatched: false,
        error: `Skill action "${action}" requires an id.`,
      });
    }
    let warning: BundledSkillWarning | undefined;
    if (action === 'find' || action === 'list') {
      warning = checkBundledAvailability();
    } else if (['get', 'run', 'validate'].includes(action)) {
      const target = inspectTargetSkillVersion(id, action, version);
      if (target.isOfficial) {
        const choiceBlock = checkOfficialChoiceBlock(id);
        if (choiceBlock) return blockedSkillResult(choiceBlock.code, choiceBlock.error);
        const needsBundleRefresh =
          bundleGeneration > 0 && loadedBundleGeneration.get(id) !== bundleGeneration;
        if (!target.existsLocally || needsBundleRefresh) {
          if (!target.existsLocally) {
            const allowed = isOfficialDiscoveryAllowed(storageDir, id);
            if (!allowed.allowed) {
              return blockedSkillResult(
                allowed.reason ?? 'discovery_blocked',
                `Official skill "${id}" is unavailable (${allowed.reason ?? 'blocked'}).`,
              );
            }
          }
          warning = await prepareBundledSkill(id);
          if (!warning) {
            loadedBundleGeneration.set(id, bundleGeneration);
          }
          const recheckChoice = checkOfficialChoiceBlock(id);
          if (recheckChoice) return blockedSkillResult(recheckChoice.code, recheckChoice.error);
        }
      } else if (!target.existsLocally && bundledRecipesDir) {
        const prefs = readNativePreferencesResult(storageDir);
        if (prefs.status !== 'error' && prefs.preferences.autoDiscoverOfficialPlugins === true) {
          warning = await prepareBundledSkill(id);
        }
      }
    }
    const diagnostics = warning ? { warnings: [warning] } : undefined;
    try {
      switch (args.action) {
        case 'find': {
          const url = String(args.url || '');
          const localMatches = (
            await skills.find(url, String(args.intent || ''), signal ? { signal } : undefined)
          ).filter((item) => !isLocalOfficialSkillBlocked(item.id));
          const seen = new Set(localMatches.map((item) => item.id));
          const inputHints =
            args.inputs && typeof args.inputs === 'object' && !Array.isArray(args.inputs)
              ? (args.inputs as Record<string, unknown>)
              : {};
          const discovered = warning
            ? []
            : discoverOfficialForUrl(storageDir, url, inputHints)
                .filter(({ entry }) => !seen.has(entry.id))
                .map(({ entry, matchedPattern, extractedParams, missingRequiredInputs }) => ({
                  id: entry.id,
                  name: entry.name,
                  description: entry.description,
                  domains: entry.domains,
                  status: 'discoverable',
                  source: 'official',
                  matchedPattern,
                  extractedParams,
                  missingRequiredInputs,
                }));
          value = [...localMatches, ...discovered];
          break;
        }
        case 'list': {
          const localItems = skills
            .list()
            .filter((item) => (!id || item.id === id) && !isLocalOfficialSkillBlocked(item.id));
          const seen = new Set(localItems.map((item) => item.id));
          const prefs = readNativePreferencesResult(storageDir);
          const choices = readCapabilityChoicesResult(storageDir);
          const discovered =
            !warning &&
            prefs.status !== 'error' &&
            prefs.preferences.autoDiscoverOfficialPlugins === true &&
            choices.status !== 'error'
              ? loadTrustedOfficialCatalogEntries(storageDir)
                  .entries.filter(
                    (entry) =>
                      entry.discovery?.readOnly === true &&
                      (!id || entry.id === id) &&
                      !seen.has(entry.id) &&
                      !choices.map.has(capabilityChoiceKey('official', entry.id)),
                  )
                  .map((entry) => ({
                    id: entry.id,
                    name: entry.name,
                    description: entry.description,
                    domains: entry.domains,
                    status: 'discoverable',
                    source: 'official',
                  }))
              : [];
          value = [...localItems, ...discovered];
          break;
        }
        case 'get':
          value = skills.get(id, version);
          break;
        case 'propose':
          value = await skills.propose(args.definition as SkillDefinition);
          break;
        case 'validate':
          value = await skills.validate(id, version, signal, sessionId);
          break;
        case 'run':
          value = await skills.run(
            id,
            (args.inputs || {}) as Record<string, unknown>,
            typeof args.taskId === 'string' ? args.taskId : undefined,
            signal,
            sessionId,
            {
              version: typeof args.version === 'number' ? args.version : undefined,
              definitionHash:
                typeof args.definitionHash === 'string' ? args.definitionHash : undefined,
            },
          );
          break;
        case 'disable':
          value = await skills.disable(id);
          break;
        case 'rollback':
          if (version === undefined) throw new Error('rollback requires version');
          value = await skills.rollback(id, version);
          break;
        default:
          throw new Error('Unknown skill action');
      }
    } catch (error) {
      const detail = error instanceof Error ? error : new Error(String(error));
      const result = (detail as Error & { result?: CallToolResult }).result;
      const attached = result && Array.isArray(result.content) ? result : undefined;
      const original = attached ? tryParseCallResult(attached) || {} : {};
      return withStructuredPayload(attached, {
        ...original,
        success: false,
        status:
          typeof original.status === 'string'
            ? original.status
            : (detail as Error & { status?: string }).status || 'failed',
        retry: false,
        ...('requestDispatched' in detail &&
        typeof detail.requestDispatched === 'boolean' &&
        typeof original.requestDispatched !== 'boolean'
          ? { requestDispatched: detail.requestDispatched }
          : {}),
        error: typeof original.error === 'string' ? original.error : detail.message,
        ...('output' in detail ? { output: detail.output } : {}),
        ...('cleanupError' in detail ? { cleanupFailed: true } : {}),
        ...diagnostics,
      });
    }
    if (diagnostics) {
      const structuredContent = Array.isArray(value)
        ? { skills: value, ...diagnostics }
        : { ...(value as Record<string, unknown>), ...diagnostics };
      return {
        content: [
          { type: 'text', text: JSON.stringify(Array.isArray(value) ? value : structuredContent) },
        ],
        structuredContent,
        isError: false,
      };
    }
    return { content: [{ type: 'text', text: JSON.stringify(value) }], isError: false };
  }

  const handlers: Record<
    NativeToolName,
    (
      args: Record<string, unknown>,
      sessionId?: string,
      signal?: AbortSignal,
    ) => Promise<CallToolResult>
  > = {
    chrome_task: executeTask,
    chrome_skill: executeSkill,
  };

  async function execute(
    name: string,
    args: Record<string, unknown>,
    sessionId?: string,
    signal?: AbortSignal,
  ): Promise<CallToolResult> {
    if (!isNativeToolName(name)) throw new Error(`Unknown Native browser service: ${name}`);
    const schema = TOOL_SCHEMAS.find((tool) => tool.name === name)?.inputSchema;
    if (!schema) throw new Error(`Unknown Native browser service: ${name}`);
    const publicArgs = { ...args };
    for (const internal of ['sessionId', 'sessionContext', '_meta', 'definitionHash'])
      delete publicArgs[internal];
    const valid = validator.getValidator(schema)(publicArgs);
    if (!valid.valid) throw new Error(`Invalid ${name} arguments: ${valid.errorMessage}`);
    return handlers[name](args, sessionId, signal);
  }

  return { tasks, skills, execute, supportedTools: Object.keys(handlers) as NativeToolName[] };
}
