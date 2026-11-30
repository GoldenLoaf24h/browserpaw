import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile, rename, rm } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  commandLockKeys,
  NativeMessageType,
  parseCommand,
  CURRENT_VERSION,
  type ParsedCommand,
} from 'chrome-mcp-shared';
import type { NativeMessagingHost } from '../native-messaging-host';
import { batchCommands, CommandError, dispatchCommand } from '../command-dispatch';
import { commandTabReservation } from '../command-tab-reservation';
import { tryParseCallResult } from '../browser-tasks';
import { readTaskLedger, taskLedgerFile } from '../browser-task-ledger';
import { initializeBridgeToken, isValidBridgeToken, TOKEN_DIR } from './token';

export { getBridgeToken, isValidBridgeToken } from './token';

class CommandLockError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'CommandLockError';
  }
}

function send(reply: ServerResponse, code: number, payload: unknown) {
  if (reply.destroyed || reply.writableEnded) return;
  reply.writeHead(code, { 'content-type': 'application/json' });
  reply.end(JSON.stringify(payload));
}

async function body(request: IncomingMessage) {
  const max = 8 * 1024 * 1024;
  if (Number(request.headers['content-length']) > max)
    throw new CommandError('Request body is too large.');
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > max) throw new CommandError('Request body is too large.');
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  } catch {
    throw new CommandError('Expected a JSON request object.');
  }
}

export class Server {
  readonly instanceId = randomUUID();
  private host: NativeMessagingHost | null = null;
  private starting?: Promise<void>;
  private buildFingerprint?: string;
  private readonly requests = new Map<string, AbortController>();
  private readonly context = new Set<string>();
  private readonly discoveryPath = join(TOKEN_DIR, 'host.json');
  private readonly server = createServer((request, reply) => {
    void this.dispatch(request, reply).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof CommandLockError)
        send(reply, error.status, { code: error.code, message });
      else if (error instanceof CommandError) send(reply, 400, { code: error.code, message });
      else send(reply, 500, { code: 'command_failed', message });
    });
  });

  get isRunning() {
    return this.server.listening;
  }

  get port() {
    const address = this.server.address();
    return address && typeof address !== 'string' ? address.port : undefined;
  }

  setNativeHost(host: NativeMessagingHost) {
    this.host = host;
  }

  async start(port: number, host: NativeMessagingHost): Promise<void> {
    if (this.isRunning) return;
    if (this.starting) return this.starting;
    this.host = host;
    this.starting = (async () => {
      await initializeBridgeToken();
      const maxAttempts = port > 0 ? 15 : 1;
      for (let attempt = 1; ; attempt++) {
        try {
          await new Promise<void>((resolve, reject) => {
            this.server.once('error', reject);
            this.server.listen(port, '127.0.0.1', () => {
              this.server.removeListener('error', reject);
              resolve();
            });
          });
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE' && attempt < maxAttempts) {
            await delay(150);
            continue;
          }
          throw error;
        }
      }
      this.buildFingerprint ??= await this.computeBuildFingerprint();
      const temporary = this.discoveryPath + '.' + process.pid + '.tmp';
      try {
        await writeFile(
          temporary,
          JSON.stringify({
            port: this.port,
            pid: process.pid,
            version: CURRENT_VERSION,
            protocol: 1,
            service: 'browserpaw-native-host',
            instanceId: this.instanceId,
            ...(this.buildFingerprint ? { buildFingerprint: this.buildFingerprint } : {}),
          }),
          { flag: 'wx', mode: 0o600 },
        );
        await rename(temporary, this.discoveryPath);
      } catch (error) {
        await this.stop();
        throw error;
      } finally {
        await rm(temporary, { force: true });
      }
    })();
    try {
      await this.starting;
    } finally {
      this.starting = undefined;
    }
  }

  async stop(): Promise<void> {
    for (const request of this.requests.values()) request.abort();
    if (!this.server.listening) return;
    await new Promise<void>((resolve, reject) => {
      this.server.close((error) => (error ? reject(error) : resolve()));
      this.server.closeAllConnections();
    });
  }

  private async computeBuildFingerprint(): Promise<string | undefined> {
    const entry = process.argv[1];
    const candidates = [
      ...(entry && (basename(entry) === 'host.cjs' || basename(entry) === 'index.ts')
        ? [entry]
        : []),
      join(__dirname, 'host.cjs'),
    ];
    for (const candidate of candidates) {
      try {
        const bytes = await readFile(candidate);
        return createHash('sha256').update(bytes).digest('hex').slice(0, 16);
      } catch {
        // Try the next candidate; source tests do not ship a bundled host.cjs.
      }
    }
    return undefined;
  }

  private async dispatch(request: IncomingMessage, reply: ServerResponse) {
    const host = request.headers.host;
    if (host !== `127.0.0.1:${this.port}` || request.headers.origin)
      return send(reply, 403, { code: 'forbidden', message: 'Use the local BrowserPaw CLI.' });
    if (request.method === 'GET' && request.url === '/ping')
      return send(reply, 200, {
        status: 'ok',
        service: 'browserpaw-native-host',
        version: CURRENT_VERSION,
        protocol: 1,
        instanceId: this.instanceId,
        pid: process.pid,
      });
    const token = request.headers['x-browserpaw-token'];
    if (typeof token !== 'string' || !isValidBridgeToken(token))
      return send(reply, 401, {
        code: 'unauthorized',
        message: 'Local BrowserPaw credentials are invalid.',
      });

    if (request.method === 'GET' && request.url === '/v1/status') {
      const connected = this.host?.isConnected === true;
      const extension = connected
        ? tryParseCallResult(
            await dispatchCommand(
              { name: 'doctor', operands: [], options: {} },
              AbortSignal.timeout(2500),
            ),
          )
        : undefined;
      return send(reply, 200, {
        protocol: 1,
        version: CURRENT_VERSION,
        service: 'browserpaw-native-host',
        instanceId: this.instanceId,
        ...(this.buildFingerprint ? { buildFingerprint: this.buildFingerprint } : {}),
        connected,
        pid: process.pid,
        port: this.port,
        extension,
      });
    }
    if (request.method !== 'POST') return send(reply, 404, { code: 'not_found' });
    if (request.url === '/v1/restart') {
      if (this.requests.size)
        return send(reply, 409, { message: 'Browser commands are in flight.' });
      const host = this.host;
      if (!host?.isConnected)
        return send(reply, 503, { message: 'Browser extension is disconnected.' });
      reply.once('finish', () => {
        void host
          .sendRequestToExtensionAndWait({}, 'reload_extension', 2000)
          .catch((error: unknown) => {
            console.error('Extension reload was not acknowledged:', error);
          })
          .finally(() => {
            void this.stop().catch(() => {});
          });
      });
      return send(reply, 202, { reloadRequested: true });
    }
    if (request.url !== '/v1/run' && request.url !== '/v1/cancel')
      return send(reply, 404, { code: 'not_found' });
    const { requestId, argv, input } = await body(request);
    if (typeof requestId !== 'string' || !/^[a-f0-9-]{36}$/i.test(requestId))
      throw new CommandError('Expected a valid request ID.');
    if (request.url === '/v1/cancel') {
      const controller = this.requests.get(requestId);
      controller?.abort();
      return send(reply, 200, { cancelled: Boolean(controller) });
    }
    if (!Array.isArray(argv) || !argv.length || argv.some((part) => typeof part !== 'string'))
      throw new CommandError('Expected a CLI argument array.');
    let command;
    try {
      command = parseCommand(argv);
    } catch (error) {
      throw new CommandError(error instanceof Error ? error.message : String(error));
    }
    const batch = command.name === 'batch' ? batchCommands(input, command.options) : undefined;
    const keys = await this.resolveCommandLocks(batch ? [command, ...batch] : [command]);
    if (this.requests.has(requestId) || [...keys].some((key) => this.context.has(key)))
      return send(reply, 409, {
        code: 'busy',
        message: 'A command is already running for this page, task, or profile command group.',
      });
    const controller = new AbortController();
    const abort = () => controller.abort();
    let active = true;
    const reserveTab = (tabId: number) => {
      if (!active) return false;
      const key = `tab:${tabId}`;
      if (keys.has(key)) return true;
      if (this.context.has(key)) return false;
      this.context.add(key);
      keys.add(key);
      return true;
    };
    this.requests.set(requestId, controller);
    for (const key of keys) this.context.add(key);
    reply.once('close', abort);
    try {
      const result = await commandTabReservation.run(reserveTab, () =>
        dispatchCommand(command, controller.signal, input, batch),
      );
      send(reply, 200, { result });
    } finally {
      active = false;
      reply.removeListener('close', abort);
      this.requests.delete(requestId);
      for (const key of keys) this.context.delete(key);
    }
  }

  private async resolveCommandLocks(commands: ParsedCommand[]): Promise<Set<string>> {
    const keys = new Set<string>();
    const taskIds = new Set<string>();
    for (const { name, operands, options } of commands) {
      if (name === 'task cancel') continue;
      for (const key of commandLockKeys(options, name, operands)) keys.add(key);
      if (typeof options.task === 'string') taskIds.add(options.task);
    }
    let ledger: Awaited<ReturnType<typeof readTaskLedger>>['ledger'] | undefined;
    if (taskIds.size > 0) {
      try {
        ledger = (await readTaskLedger(taskLedgerFile())).ledger;
      } catch {
        // A missing or unreadable ledger still keeps the task-level lock.
      }
    }
    if (ledger) {
      for (const taskId of taskIds) {
        const task = ledger.tasks[taskId];
        if (!task) continue;
        for (const page of task.pages) {
          if (page.state === 'active' && Number.isSafeInteger(page.tabId) && page.tabId > 0)
            keys.add(`tab:${page.tabId}`);
        }
        for (const pending of task.pendingCreations) {
          const tabId = pending.tabId;
          if (typeof tabId === 'number' && Number.isSafeInteger(tabId) && tabId > 0)
            keys.add(`tab:${tabId}`);
        }
      }
    }

    const mutation = await this.resolveCommandMutationTabs(commands);
    if (mutation.tabIds.size > 0) {
      try {
        ledger ??= (await readTaskLedger(taskLedgerFile())).ledger;
      } catch (error) {
        throw new CommandLockError(
          409,
          'task_ledger_unavailable',
          `Cannot verify active task pages before ${mutation.command}; refusing to mutate their tabs: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const conflicts = [...mutation.tabIds].flatMap((tabId) => {
        const owners = Object.values(ledger!.tasks).filter(
          (task) =>
            task.status === 'active' &&
            task.pages.some(
              (page) =>
                page.state === 'active' &&
                page.tabId === tabId &&
                page.browserInstanceId === mutation.browserInstanceId,
            ),
        );
        return owners.length > 0
          ? [`tab ${tabId} is held by active task ${owners.map((task) => task.id).join(', ')}`]
          : [];
      });
      if (conflicts.length > 0) {
        throw new CommandLockError(
          409,
          'active_task_tab',
          `Refusing ${mutation.command} while ${conflicts.join('; ')}.`,
        );
      }
      for (const tabId of mutation.tabIds) keys.add(`tab:${tabId}`);
    }
    return keys;
  }

  private async resolveCommandMutationTabs(
    commands: ParsedCommand[],
  ): Promise<{ command: string; tabIds: Set<number>; browserInstanceId?: string }> {
    const tabIds = new Set<number>();
    const windowIds = new Set<number>();
    const groupIds = new Set<number>();
    const names = new Set<string>();
    let explicitGroupTabs = false;
    for (const command of commands) {
      const name = String(command.name);
      if (name === 'group create' || name === 'group ungroup') {
        names.add(name);
        explicitGroupTabs = true;
        for (const operand of command.operands) {
          if (/^\d+$/.test(operand)) {
            const tabId = Number(operand);
            if (Number.isSafeInteger(tabId) && tabId > 0) tabIds.add(tabId);
          }
        }
      } else if (name === 'group close' || name === 'window close') {
        names.add(name);
        const operand = command.operands[0];
        if (!operand || !/^\d+$/.test(operand)) continue;
        const id = Number(operand);
        if (!Number.isSafeInteger(id) || id <= 0) continue;
        if (name === 'group close') groupIds.add(id);
        else windowIds.add(id);
      }
    }
    if (names.size === 0) return { command: 'tab mutation', tabIds };

    const commandLabel = [...names].join('/');
    let browserInstanceId: string | undefined;
    if (windowIds.size > 0 || groupIds.size > 0 || (explicitGroupTabs && tabIds.size > 0)) {
      const inventory = await this.extensionCommandData('get_windows_and_tabs', {});
      browserInstanceId =
        typeof inventory.browserInstanceId === 'string' && inventory.browserInstanceId
          ? inventory.browserInstanceId
          : undefined;
      if (!browserInstanceId) {
        throw new CommandLockError(
          409,
          'tab_scope_unresolved',
          `Cannot identify the current browser instance; refusing ${commandLabel}.`,
        );
      }
      if (windowIds.size > 0) {
        const windows = Array.isArray(inventory.windows) ? inventory.windows : [];
        for (const windowId of windowIds) {
          const window = windows.find(
            (candidate) =>
              candidate &&
              typeof candidate === 'object' &&
              (candidate as { windowId?: unknown }).windowId === windowId,
          ) as { tabs?: Array<{ tabId?: unknown }> } | undefined;
          if (!window || !Array.isArray(window.tabs)) {
            throw new CommandLockError(
              409,
              'tab_scope_unresolved',
              `Cannot resolve tabs for window ${windowId}; refusing ${commandLabel}.`,
            );
          }
          for (const tab of window.tabs) {
            if (typeof tab?.tabId === 'number' && Number.isSafeInteger(tab.tabId) && tab.tabId > 0)
              tabIds.add(tab.tabId);
          }
        }
      }
    }
    if (groupIds.size > 0) {
      const listing = await this.extensionCommandData('chrome_tab_group_list', {});
      const groups = Array.isArray(listing.groups) ? listing.groups : [];
      for (const groupId of groupIds) {
        const group = groups.find(
          (candidate) =>
            candidate &&
            typeof candidate === 'object' &&
            ((candidate as { id?: unknown }).id === groupId ||
              (candidate as { groupId?: unknown }).groupId === groupId),
        ) as { tabIds?: unknown } | undefined;
        if (!group || !Array.isArray(group.tabIds)) {
          throw new CommandLockError(
            409,
            'tab_scope_unresolved',
            `Cannot resolve tabs for group ${groupId}; refusing ${commandLabel}.`,
          );
        }
        for (const tabId of group.tabIds) {
          if (typeof tabId === 'number' && Number.isSafeInteger(tabId) && tabId > 0)
            tabIds.add(tabId);
        }
      }
    }
    return { command: commandLabel, tabIds, browserInstanceId };
  }

  private async extensionCommandData(
    name: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!this.host?.isConnected)
      throw new CommandLockError(
        409,
        'tab_scope_unresolved',
        `Chrome extension is disconnected; refusing to ${name} without resolvable tab locks.`,
      );
    try {
      const response = await this.host.sendRequestToExtensionAndWait(
        { name, args },
        NativeMessageType.CALL_TOOL,
        15000,
      );
      if (response?.status !== 'success' || !response.data)
        throw new Error(response?.error || 'extension request failed');
      if (response.data.isError === true) throw new Error('extension tool returned an error');
      const data = tryParseCallResult(response.data);
      if (!data) throw new Error('extension tool returned no JSON payload');
      return data;
    } catch (error) {
      throw new CommandLockError(
        409,
        'tab_scope_unresolved',
        `Cannot resolve tab locks for ${name}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

export default new Server();
