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
import { readNativePreferences } from './preferences';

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

function bundledRecipesSignature(directory: string): string {
  try {
    if (fs.lstatSync(directory).isSymbolicLink()) return 'symlink';
    return fs
      .readdirSync(directory)
      .filter((item) => /^[a-z][a-z0-9-]*\.json$/.test(item))
      .sort()
      .map((name) => {
        const stat = fs.lstatSync(path.join(directory, name));
        if (stat.isSymbolicLink()) return `${name}:symlink`;
        return `${name}:${stat.size}:${stat.mtimeMs}`;
      })
      .join('|');
  } catch {
    return `unreadable:${Date.now()}`;
  }
}

export function createBrowserServices(
  call: BrowserCall,
  storageDir?: string,
  bundledRecipesDir?: string,
) {
  const tasks = new BrowserTaskManager({ call, storageDir });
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
    ...(storageDir ? { root: path.join(storageDir, 'skills') } : {}),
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
  let readySignature: string | undefined;

  function prepareBundledSkills(id: string, needsFullIndex: boolean, action?: string) {
    const prepared = bundleQueue.then(async () => {
      const directory = bundledRecipesDir ?? resolveBundledRecipesDir();
      const invalidateIfUnavailable = () => {
        const warning = bundledRecipesWarning(directory);
        if (warning) {
          readySignature = undefined;
          skills.invalidateBundledSkills();
        }
        return warning;
      };
      const warning = invalidateIfUnavailable();
      if (warning) return warning;
      // Pure Core keeps ~/.browserpaw/skills clean until the user explicitly
      // installs or activates a plugin, so bulk materialization is skipped.
      const pureCore = readNativePreferences(storageDir).pureCore;
      const blockedByPureCore =
        pureCore &&
        (needsFullIndex || (action !== undefined && !['run', 'get', 'validate'].includes(action)));
      if (blockedByPureCore) return invalidateIfUnavailable();
      try {
        if (needsFullIndex) {
          const signature = `${directory}|${bundledRecipesSignature(directory)}`;
          if (readySignature !== signature) {
            await skills.loadBundledSkills(directory);
            readySignature = signature;
          }
        } else {
          await skills.loadBundledSkill(directory, id);
        }
      } catch (error) {
        const unavailable = invalidateIfUnavailable();
        if (unavailable) return unavailable;
        throw error;
      }
      return invalidateIfUnavailable();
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
    const needsFullIndex = action === 'find' || action === 'list' || !id;
    const warning =
      action === 'propose' ? undefined : await prepareBundledSkills(id, needsFullIndex, action);
    const diagnostics = warning ? { warnings: [warning] } : undefined;
    const version = typeof args.version === 'number' ? args.version : undefined;
    try {
      switch (args.action) {
        case 'find':
          value = await skills.find(
            String(args.url || ''),
            String(args.intent || ''),
            signal ? { signal } : undefined,
          );
          break;
        case 'list':
          value = skills.list();
          break;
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
