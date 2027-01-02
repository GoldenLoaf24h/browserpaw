import { canvasKey } from '../canvas-state';
import { isReadOnlyPluginCommand } from '../gateway-policy';
import {
  CURRENT_VERSION,
  type GatewayClientView,
  type GatewayPermissionScope,
  type ParsedCommand,
} from 'chrome-mcp-shared';
import {
  authorizeGatewayClientById,
  sameGatewayGrant,
  isGatewayDomainAllowed,
  isGatewayProfileAllowed,
  isGatewayWorkflowAllowed,
} from '../gateway-clients';
import { inspectLearnedWorkflow, resolveWorkflowKind, type SavedRecipe } from '../learned-recipes';

export { gatewayRequestPolicy } from '../gateway-policy';

const OBSERVE_COMMANDS = new Set([
  'tabs',
  'tab list',
  'window list',
  'group list',
  'read',
  'observe',
  'text',
  'markdown',
  'snapshot',
  'screenshot',
  'grep',
  'find',
  'links',
  'title',
  'url',
  'context',
  'page info',
  'history search',
  'history visits',
  'history top',
  'bookmark tree',
  'bookmark search',
]);

const INTERACT_COMMANDS = new Set([
  'open',
  'nav',
  'click',
  'dblclick',
  'hover',
  'focus',
  'type',
  'fill',
  'select',
  'check',
  'uncheck',
  'press',
  'drag',
  'scroll',
  'back',
  'forward',
  'reload',
  'tab new',
  'tab focus',
  'tab switch',
  'tab move',
  'tab close',
  'window open',
  'window focus',
  'window close',
  'group create',
  'group update',
  'group ungroup',
  'group close',
  'javascript',
  'eval',
  'wait',
  'ask-human',
  'task start',
  'task list',
  'task status',
  'task resume',
  'task finish',
  'task cancel',
  'task borrow',
  'task release',
  'upload',
  'download',
  'batch',
]);

const PLUGIN_READ_COMMANDS = new Set(['recipe list', 'recipe find', 'recipe show', 'recipe run']);
const LEARNING_READ_COMMANDS = new Set(['context learn status', 'context learn suggest']);

const DENIED_PREFIXES = [
  'host ',
  'plugin install',
  'plugin uninstall',
  'plugin media ',
  'cookies',
  'storage',
  'network',
  'downloads ',
  'bookmark add',
  'bookmark mkdir',
  'bookmark mv',
  'bookmark rename',
  'bookmark rm',
  'bookmark dedupe',
  'bookmark export',
  'history rm',
  'context clear',
  'context learn start',
  'context learn stop',
  'context learn run',
  'context learn promote',
  'context learn clear',
  'recipe save',
  'recipe patch',
  'recipe validate',
  'recipe lint',
  'recipe record',
  'recipe export',
  'recipe install',
  'recipe rollback',
  'recipe rm',
  'task prune',
];

export function extractBearerToken(authHeader: string | string[] | undefined): string | null {
  const value = Array.isArray(authHeader) ? authHeader[0] : authHeader;
  if (typeof value !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/i.exec(value.trim());
  return match ? match[1] : null;
}

function parseHttpHost(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.hostname.toLowerCase();
  } catch {
    return null;
  }
}

export function extractInlineSiteHosts(query: string): string[] {
  const hosts: string[] = [];
  for (const match of query.matchAll(/\bsite:([^\s]+)/gi)) {
    const raw = match[1]
      .trim()
      .replace(/^["']|["']$/g, '')
      .toLowerCase();
    const candidate = raw.includes('://') ? parseHttpHost(raw) : raw.split('/')[0]?.split(':')[0];
    if (candidate) hosts.push(candidate);
  }
  return hosts;
}

export type GatewayCommandClassification =
  | {
      ok: true;
      requiredScopes: GatewayPermissionScope[];
      urls: string[];
      sites: string[];
      tabIds: number[];
      pluginId?: string;
      requiresTabUrlCheck: boolean;
      checksActiveTabIfMissing: boolean;
      disallowsPluginPivot?: boolean;
    }
  | { ok: false; code: 'forbidden'; message: string };

export function classifyGatewayCommand(command: ParsedCommand): GatewayCommandClassification {
  const name = String(command.name);
  if (
    name === 'setup' ||
    name === 'doctor' ||
    name === 'agent state' ||
    DENIED_PREFIXES.some((prefix) => name === prefix.trim() || name.startsWith(prefix))
  ) {
    return {
      ok: false,
      code: 'forbidden',
      message: `Command "${name}" is not available to external gateway clients.`,
    };
  }

  const urls: string[] = [];
  const sites: string[] = [];
  const tabIds: number[] = [];
  if (typeof command.options.site === 'string' && command.options.site.trim()) {
    sites.push(command.options.site.trim().toLowerCase());
  }
  if (typeof command.options.url === 'string' && /^https?:\/\//i.test(command.options.url.trim())) {
    urls.push(command.options.url.trim());
  }
  for (const operand of command.operands) {
    if (/^https?:\/\//i.test(operand.trim())) urls.push(operand.trim());
  }
  if (typeof command.options.tab === 'string' || typeof command.options.tab === 'number') {
    const id = Number(command.options.tab);
    if (Number.isSafeInteger(id) && id > 0) tabIds.push(id);
  }

  if (['tab close', 'tab focus', 'tab move'].includes(name)) {
    for (const operand of command.operands.slice(0, name === 'tab move' ? 1 : undefined)) {
      const id = Number(operand);
      if (!Number.isSafeInteger(id) || id < 1)
        return { ok: false, code: 'forbidden', message: 'Select an explicit tab ID.' };
      tabIds.push(id);
    }
  }
  if (name === 'websearch') {
    const query = command.operands.join(' ');
    sites.push(...extractInlineSiteHosts(query));
    return {
      ok: true,
      requiredScopes: Number(command.options.fetch ?? 0) > 0 ? ['search', 'webfetch'] : ['search'],
      urls,
      sites,
      tabIds: [],
      requiresTabUrlCheck: false,
      checksActiveTabIfMissing: false,
    };
  }

  if (name === 'webfetch') {
    const pluginId =
      typeof command.options.plugin === 'string' && command.options.plugin.trim()
        ? command.options.plugin.trim()
        : undefined;
    const requiredScopes: GatewayPermissionScope[] = ['webfetch'];
    if (!pluginId && !/^https?:\/\//i.test(command.operands[0] ?? ''))
      requiredScopes.push('search');
    sites.push(...extractInlineSiteHosts(command.operands.join(' ')));
    if (pluginId || command.options.input !== undefined) {
      requiredScopes.push('plugins');
    }
    return {
      ok: true,
      requiredScopes,
      urls,
      sites,
      tabIds: [],
      pluginId,
      requiresTabUrlCheck: false,
      checksActiveTabIfMissing: false,
      disallowsPluginPivot: !pluginId,
    };
  }

  if (PLUGIN_READ_COMMANDS.has(name)) {
    const pluginId =
      name === 'recipe run' || name === 'recipe show' ? command.operands[0]?.trim() : undefined;
    return {
      ok: true,
      requiredScopes: ['plugins'],
      urls,
      sites,
      tabIds,
      pluginId,
      requiresTabUrlCheck: tabIds.length > 0,
      checksActiveTabIfMissing: false,
    };
  }

  if (LEARNING_READ_COMMANDS.has(name)) {
    return {
      ok: true,
      requiredScopes: ['learning'],
      urls: [],
      sites: [],
      tabIds: [],
      requiresTabUrlCheck: false,
      checksActiveTabIfMissing: false,
    };
  }

  if (OBSERVE_COMMANDS.has(name)) {
    const isList =
      name === 'tabs' || name === 'tab list' || name === 'window list' || name === 'group list';
    return {
      ok: true,
      requiredScopes: ['observe'],
      urls,
      sites,
      tabIds,
      requiresTabUrlCheck: !isList && tabIds.length > 0,
      checksActiveTabIfMissing: !isList && name !== 'context' && tabIds.length === 0,
    };
  }

  if (INTERACT_COMMANDS.has(name)) {
    const isNavOnly =
      name === 'open' ||
      name === 'navigate' ||
      name === 'tab new' ||
      name === 'task start' ||
      name === 'task list' ||
      name === 'task status' ||
      name === 'task finish' ||
      name === 'task cancel';
    return {
      ok: true,
      requiredScopes: ['interact'],
      urls,
      sites,
      tabIds,
      requiresTabUrlCheck: tabIds.length > 0,
      checksActiveTabIfMissing: !isNavOnly && name !== 'batch' && tabIds.length === 0,
    };
  }

  return {
    ok: false,
    code: 'forbidden',
    message: `Command "${name}" is not allowed for external gateway clients.`,
  };
}

export function checkGatewayClientTargetConstraints(
  client: GatewayClientView,
  options: {
    requiredScopes?: GatewayPermissionScope[];
    urls?: string[];
    sites?: string[];
    profileScope?: string;
    workflowId?: string;
  },
): { ok: true } | { ok: false; code: 'forbidden'; message: string } {
  if (options.requiredScopes) {
    for (const scope of options.requiredScopes) {
      if (scope === 'mcp' && !client.mcpEnabled) {
        return { ok: false, code: 'forbidden', message: 'MCP access is disabled for this client.' };
      }
      if (!client.scopes.includes(scope)) {
        return {
          ok: false,
          code: 'forbidden',
          message: `Gateway client lacks required scope "${scope}".`,
        };
      }
    }
  }
  if (
    !isGatewayProfileAllowed(options.profileScope, client.allowedProfileScopes) &&
    !isGatewayProfileAllowed(
      options.profileScope ? canvasKey(options.profileScope) : undefined,
      client.allowedProfileScopes,
    )
  ) {
    return {
      ok: false,
      code: 'forbidden',
      message: 'Gateway client is not authorized for the active browser profile.',
    };
  }
  if (
    options.workflowId &&
    !isGatewayWorkflowAllowed(options.workflowId, client.allowedWorkflowIds)
  ) {
    return {
      ok: false,
      code: 'forbidden',
      message: `Gateway client is not authorized for workflow "${options.workflowId}".`,
    };
  }
  if (client.allowedDomains?.length) {
    for (const site of options.sites ?? []) {
      if (!isGatewayDomainAllowed(site, client.allowedDomains)) {
        return {
          ok: false,
          code: 'forbidden',
          message: `Domain "${site}" is outside this client's allowed domains.`,
        };
      }
    }
    for (const rawUrl of options.urls ?? []) {
      const host = parseHttpHost(rawUrl);
      if (!host || !isGatewayDomainAllowed(host, client.allowedDomains)) {
        return {
          ok: false,
          code: 'forbidden',
          message: `URL host is outside this client's allowed domains.`,
        };
      }
    }
  }
  return { ok: true };
}

export function checkGatewayPluginDomainAccess(
  client: GatewayClientView,
  homeDir: string,
  pluginId: string,
  requestedKind: unknown = 'skill',
  execute = true,
): { ok: true } | { ok: false; code: 'forbidden'; message: string } {
  const deny = (message: string) => ({ ok: false as const, code: 'forbidden' as const, message });
  let installed;
  try {
    const kind = resolveWorkflowKind(
      pluginId,
      homeDir,
      requestedKind === null ? undefined : requestedKind,
    );
    if (kind) installed = inspectLearnedWorkflow(pluginId, homeDir, undefined, true, kind);
  } catch {
    return deny('Select an unambiguous installed capability.');
  }
  if (!installed || installed.summary.status !== 'active')
    return deny('Select an active installed capability.');
  if (execute && installed.summary.kind === 'recipe') {
    const { steps } = installed.definition as SavedRecipe;
    if (
      !client.scopes.includes('interact') &&
      steps.some(([name]) => !isReadOnlyPluginCommand(name))
    ) {
      return deny('This recipe requires interaction permission.');
    }
  }
  const { domains } = installed.summary;
  if (!domains.length) {
    return {
      ok: false,
      code: 'forbidden',
      message: `Cannot verify domain boundaries for plugin "${pluginId}".`,
    };
  }
  if (!domains.every((domain) => isGatewayDomainAllowed(domain, client.allowedDomains))) {
    return {
      ok: false,
      code: 'forbidden',
      message: `Plugin "${pluginId}" spans domains outside this client's allowlist.`,
    };
  }
  return { ok: true };
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export function buildMcpToolsForClient(client: GatewayClientView): McpToolDefinition[] {
  const tools: McpToolDefinition[] = [];
  const scopes = new Set(client.scopes);
  const domainHint = client.allowedDomains?.length
    ? ` Restricted to domains: ${client.allowedDomains.join(', ')}.`
    : '';

  if (scopes.has('search')) {
    tools.push({
      name: 'browserpaw_websearch',
      description: `Search the web using BrowserPaw Native Search Core.${domainHint}`,
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          site: { type: 'string' },
          limit: { type: 'integer', minimum: 1, maximum: 100 },
          cursor: { type: 'string' },
          time: { type: 'string', enum: ['day', 'week', 'month', 'year'] },
          lang: { type: 'string' },
          ...(scopes.has('webfetch')
            ? { fetchCount: { type: 'integer', minimum: 0, maximum: 5 } }
            : {}),
          noCache: { type: 'boolean' },
          providers: { type: 'array', items: { type: 'string' } },
        },
        required: ['query'],
        additionalProperties: false,
      },
    });
  }
  if (scopes.has('webfetch')) {
    tools.push({
      name: 'browserpaw_webfetch',
      description: `Fetch public HTTP(S) content as Markdown or text.${scopes.has('plugins') ? ' May route to allowed site plugins.' : ' Site plugin pivoting is disabled.'}${domainHint}`,
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string' },
          format: { type: 'string', enum: ['markdown', 'text'] },
          maxChars: { type: 'integer', minimum: 100, maximum: 200000 },
          crawl: { type: 'integer', minimum: 1, maximum: 8 },
          depth: { type: 'integer', minimum: 0, maximum: 3 },
        },
        required: ['url'],
        additionalProperties: false,
      },
    });
  }
  if (scopes.has('plugins')) {
    tools.push(
      {
        name: 'browserpaw_route',
        description: `Resolve matching BrowserPaw site plugins for a URL.${domainHint}`,
        inputSchema: {
          type: 'object',
          properties: { url: { type: 'string' } },
          required: ['url'],
          additionalProperties: false,
        },
      },
      {
        name: 'browserpaw_plugin_run',
        description: `Run an installed read-only BrowserPaw site plugin.${domainHint}`,
        inputSchema: {
          type: 'object',
          properties: {
            pluginId: { type: 'string' },
            url: { type: 'string' },
            inputs: { type: 'object' },
          },
          required: ['pluginId'],
          additionalProperties: false,
        },
      },
    );
  }
  if (scopes.has('observe')) {
    tools.push(
      {
        name: 'browserpaw_tabs',
        description: `List browser tabs visible to this client.${domainHint}`,
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      },
      {
        name: 'browserpaw_read_page',
        description: `Read visible structured text from an authorized browser tab.${domainHint}`,
        inputSchema: {
          type: 'object',
          properties: { tabId: { type: 'integer', minimum: 1 } },
          required: ['tabId'],
          additionalProperties: false,
        },
      },
    );
  }
  if (scopes.has('interact')) {
    tools.push(
      {
        name: 'browserpaw_open',
        description: `Open an authorized URL in the browser.${domainHint}`,
        inputSchema: {
          type: 'object',
          properties: { url: { type: 'string' } },
          required: ['url'],
          additionalProperties: false,
        },
      },
      {
        name: 'browserpaw_click',
        description: `Click an indexed element in an authorized tab.${domainHint}`,
        inputSchema: {
          type: 'object',
          properties: {
            tabId: { type: 'integer', minimum: 1 },
            target: { type: 'string' },
          },
          required: ['tabId', 'target'],
          additionalProperties: false,
        },
      },
    );
  }
  if (scopes.has('workflows')) {
    const wfHint = client.allowedWorkflowIds?.length
      ? ` Restricted to workflows: ${client.allowedWorkflowIds.join(', ')}.`
      : '';
    tools.push(
      {
        name: 'browserpaw_workflow_list',
        description: `List workflows visible to this client.${wfHint}`,
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      },
      {
        name: 'browserpaw_workflow_resume',
        description: `Resume an authorized workflow checkpoint.${wfHint}`,
        inputSchema: {
          type: 'object',
          properties: { id: { type: 'string' } },
          required: ['id'],
          additionalProperties: false,
        },
      },
    );
  }
  if (scopes.has('learning')) {
    tools.push({
      name: 'browserpaw_learning_suggest',
      description: 'Read sanitized local learning evidence suggestions.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    });
  }
  if (
    scopes.has('observe') ||
    scopes.has('interact') ||
    scopes.has('plugins') ||
    scopes.has('search') ||
    scopes.has('webfetch')
  ) {
    tools.push({
      name: 'browserpaw_command',
      description: `Execute any authorized BrowserPaw CLI command argv (snapshot, nav, click, fill, press, scroll, extract, screenshot, tab, task, run, websearch, webfetch).${domainHint}`,
      inputSchema: {
        type: 'object',
        properties: {
          argv: {
            type: 'array',
            items: { type: 'string' },
            minItems: 1,
            maxItems: 64,
          },
        },
        required: ['argv'],
        additionalProperties: false,
      },
    });
  }
  return tools;
}

export interface McpRpcHandlers {
  homeDir: string;
  client: GatewayClientView;
  signal: AbortSignal;
  executeTool: (
    client: GatewayClientView,
    toolName: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<{
    ok: boolean;
    status: number;
    payload: unknown;
    requiredScopes: GatewayPermissionScope[];
    rpcErrorCode?: number;
  }>;
}

export async function handleMcpJsonRpc(
  body: Record<string, unknown>,
  ctx: McpRpcHandlers,
): Promise<{ status: number; response: Record<string, unknown> | null }> {
  const id = body.id === undefined ? null : body.id;
  const method = typeof body.method === 'string' ? body.method : '';
  const isNotification = body.id === undefined && method.startsWith('notifications/');
  const rpcError = (status: number, code: number, message: string) => ({
    status,
    response: { jsonrpc: '2.0', id, error: { code, message } },
  });

  const live = authorizeGatewayClientById(ctx.homeDir, ctx.client.id, 'mcp');
  if (!live.ok) {
    return rpcError(live.code === 'forbidden' ? 403 : 401, -32001, `Gateway client ${live.code}.`);
  }

  if (body.jsonrpc !== '2.0' || !method) return rpcError(400, -32600, 'Invalid JSON-RPC request.');
  if (method === 'initialize') {
    const version = (body.params as { protocolVersion?: unknown } | undefined)?.protocolVersion;
    const requestedProtocol =
      typeof version === 'string' &&
      ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'].includes(version)
        ? version
        : '2025-11-25';
    return {
      status: 200,
      response: {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: requestedProtocol,
          capabilities: { tools: {} },
          serverInfo: { name: 'browserpaw-local-gateway', version: CURRENT_VERSION },
        },
      },
    };
  }
  if (isNotification || method === 'notifications/initialized') {
    return { status: 202, response: null };
  }
  if (method === 'ping') {
    return { status: 200, response: { jsonrpc: '2.0', id, result: {} } };
  }
  if (method === 'tools/list') {
    return {
      status: 200,
      response: {
        jsonrpc: '2.0',
        id,
        result: { tools: buildMcpToolsForClient(live.client) },
      },
    };
  }
  if (method === 'tools/call') {
    const params =
      body.params && typeof body.params === 'object' && !Array.isArray(body.params)
        ? (body.params as Record<string, unknown>)
        : {};
    const toolName = typeof params.name === 'string' ? params.name.trim() : '';
    const args =
      params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
        ? (params.arguments as Record<string, unknown>)
        : {};
    if (!toolName) return rpcError(400, -32602, 'Tool name is required.');
    const allowedNames = new Set(buildMcpToolsForClient(live.client).map((tool) => tool.name));
    if (!allowedNames.has(toolName)) {
      return rpcError(403, -32003, `Tool "${toolName}" is not permitted for this client.`);
    }
    const outcome = await ctx.executeTool(live.client, toolName, args, ctx.signal);
    const recheck = authorizeGatewayClientById(ctx.homeDir, ctx.client.id, 'mcp');
    if (!recheck.ok) {
      return rpcError(
        recheck.code === 'forbidden' ? 403 : 401,
        -32001,
        `Gateway client ${recheck.code}.`,
      );
    }
    if (ctx.signal.aborted || !sameGatewayGrant(recheck.client, live.client))
      return rpcError(403, -32003, 'Authorization changed during the call.');
    for (const scope of outcome.requiredScopes) {
      if (!recheck.client.scopes.includes(scope)) {
        return rpcError(403, -32003, `Scope "${scope}" was revoked while the call was running.`);
      }
    }
    if (!outcome.ok) {
      if (typeof outcome.rpcErrorCode === 'number') {
        const message =
          outcome.payload &&
          typeof outcome.payload === 'object' &&
          typeof (outcome.payload as { message?: unknown }).message === 'string'
            ? (outcome.payload as { message: string }).message
            : 'Invalid MCP tool request.';
        return rpcError(outcome.status, outcome.rpcErrorCode, message);
      }
      return {
        status: outcome.status,
        response: {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: JSON.stringify(outcome.payload) }],
          },
        },
      };
    }
    return {
      status: 200,
      response: {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(outcome.payload) }],
        },
      },
    };
  }
  return rpcError(404, -32601, `Unknown MCP method "${method}".`);
}
