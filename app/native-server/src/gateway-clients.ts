import * as crypto from 'node:crypto';
import * as path from 'node:path';
import {
  GATEWAY_PERMISSION_SCOPES,
  type GatewayClientView,
  type GatewayPermissionScope,
  type GatewayStatusPayload,
  type GatewayTailscaleMode,
  type GatewayTailscaleStatus,
} from 'chrome-mcp-shared';
import { atomicWrite, ensureDirectory, readJson } from './cli-files';
import { isGatewayTailscaleMode, type StoredGatewayTailscaleConfig } from './gateway-tailscale';

const STORE_VERSION = 1 as const;
const MAX_CLIENTS = 64;
const MAX_DOMAINS = 32;
const MAX_PROFILES = 16;
const MAX_WORKFLOWS = 64;
const LAST_USED_THROTTLE_MS = 30_000;
const VALID_SCOPES = new Set<GatewayPermissionScope>(GATEWAY_PERMISSION_SCOPES);
const DOMAIN_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const SAFE_ID_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,119}$/i;

interface StoredGatewayClient {
  id: string;
  name: string;
  scopes: GatewayPermissionScope[];
  mcpEnabled: boolean;
  allowedDomains?: string[];
  allowedProfileScopes?: string[];
  allowedWorkflowIds?: string[];
  allowedTaskIds?: string[];
  tokenHint: string;
  tokenSalt: string;
  tokenHash: string;
  createdAt: string;
  lastUsedAt?: string;
  revokedAt?: string;
}

interface GatewayClientsStore {
  version: typeof STORE_VERSION;
  clients: StoredGatewayClient[];
  externalEnabled?: boolean;
  tailscale?: StoredGatewayTailscaleConfig;
}

const lastUsedMemory = new Map<string, number>();

export function gatewayClientsFilePath(homeDir: string): string {
  return path.join(homeDir, 'gateway-clients.json');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function normalizeScopes(rawScopes: unknown, mcpEnabled: boolean): GatewayPermissionScope[] {
  if (
    rawScopes !== undefined &&
    (!Array.isArray(rawScopes) ||
      rawScopes.some(
        (scope) => typeof scope !== 'string' || !VALID_SCOPES.has(scope as GatewayPermissionScope),
      ))
  )
    throw new Error('Unsupported gateway permission scope.');
  const picked = new Set<GatewayPermissionScope>();
  if (Array.isArray(rawScopes)) {
    for (const item of rawScopes) {
      if (typeof item === 'string' && VALID_SCOPES.has(item as GatewayPermissionScope)) {
        picked.add(item as GatewayPermissionScope);
      }
    }
  }
  if (mcpEnabled) picked.add('mcp');
  else picked.delete('mcp');
  return GATEWAY_PERMISSION_SCOPES.filter((scope) => picked.has(scope));
}

function normalizeDomains(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new Error('Provide an array of access restrictions.');
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') throw new Error('Each access restriction must be a string.');
    const host = item
      .trim()
      .toLowerCase()
      .replace(/^\.+|\.+$/g, '')
      .replace(/^\*\./, '');
    if (!DOMAIN_PATTERN.test(host)) throw new Error('Enter bare domains without a scheme or path.');
    if (seen.has(host)) continue;
    seen.add(host);
    out.push(host);
    if (out.length > MAX_DOMAINS) throw new Error('Too many domains.');
  }
  return out.length > 0 ? out : undefined;
}

function normalizeSafeIds(raw: unknown, max: number): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new Error('Provide an array of access restrictions.');
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') throw new Error('Each access restriction must be a string.');
    const trimmed = item.trim();
    if (!SAFE_ID_PATTERN.test(trimmed)) throw new Error('Invalid profile, task or workflow ID.');
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length > max) throw new Error('Too many identifiers.');
  }
  return out.length > 0 ? out : undefined;
}

export function isGatewayDomainAllowed(hostname: string, allowedDomains?: string[]): boolean {
  if (!allowedDomains || allowedDomains.length === 0) return true;
  const host = hostname
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, '');
  if (!host) return false;
  return allowedDomains.some((raw) => {
    const domain = raw
      .trim()
      .toLowerCase()
      .replace(/^\.+|\.+$/g, '');
    if (!domain) return false;
    return host === domain || host.endsWith(`.${domain}`);
  });
}

export function isGatewayProfileAllowed(
  profileScope: string | undefined,
  allowedProfileScopes?: string[],
): boolean {
  if (!allowedProfileScopes || allowedProfileScopes.length === 0) return true;
  if (!profileScope) return false;
  return allowedProfileScopes.includes(profileScope);
}

export function isGatewayWorkflowAllowed(
  workflowId: string,
  allowedWorkflowIds?: string[],
): boolean {
  if (!allowedWorkflowIds || allowedWorkflowIds.length === 0) return true;
  return allowedWorkflowIds.includes(workflowId);
}

function hashToken(token: string, saltHex: string): string {
  return crypto.scryptSync(token, saltHex, 32).toString('hex');
}

function readStore(homeDir: string): GatewayClientsStore {
  try {
    const raw = readJson<unknown>(gatewayClientsFilePath(homeDir));
    if (!isPlainRecord(raw) || !Array.isArray(raw.clients)) {
      return { version: STORE_VERSION, clients: [] };
    }
    const clients: StoredGatewayClient[] = [];
    for (const entry of raw.clients.slice(0, MAX_CLIENTS)) {
      if (!isPlainRecord(entry)) continue;
      if (
        typeof entry.id !== 'string' ||
        !entry.id ||
        typeof entry.name !== 'string' ||
        !entry.name ||
        typeof entry.tokenSalt !== 'string' ||
        typeof entry.tokenHash !== 'string' ||
        typeof entry.tokenHint !== 'string' ||
        typeof entry.createdAt !== 'string'
      ) {
        continue;
      }
      const mcpEnabled = entry.mcpEnabled === true;
      try {
        const allowedDomains = normalizeDomains(entry.allowedDomains);
        const allowedTaskIds = normalizeSafeIds(entry.allowedTaskIds, MAX_WORKFLOWS);
        const allowedProfileScopes = normalizeSafeIds(entry.allowedProfileScopes, MAX_PROFILES);
        const allowedWorkflowIds = normalizeSafeIds(entry.allowedWorkflowIds, MAX_WORKFLOWS);
        clients.push({
          id: entry.id,
          name: entry.name.slice(0, 80),
          scopes: normalizeScopes(entry.scopes, mcpEnabled),
          mcpEnabled,
          ...(allowedDomains ? { allowedDomains } : {}),
          ...(allowedTaskIds ? { allowedTaskIds } : {}),
          ...(allowedProfileScopes ? { allowedProfileScopes } : {}),
          ...(allowedWorkflowIds ? { allowedWorkflowIds } : {}),
          tokenHint: entry.tokenHint,
          tokenSalt: entry.tokenSalt,
          tokenHash: entry.tokenHash,
          createdAt: entry.createdAt,
          ...(typeof entry.lastUsedAt === 'string' ? { lastUsedAt: entry.lastUsedAt } : {}),
          ...(typeof entry.revokedAt === 'string' ? { revokedAt: entry.revokedAt } : {}),
        });
      } catch {
        continue;
      }
    }
    let tailscale: StoredGatewayTailscaleConfig | undefined;
    if (isPlainRecord(raw.tailscale) && isGatewayTailscaleMode(raw.tailscale.mode)) {
      const servePort =
        typeof raw.tailscale.servePort === 'number' &&
        Number.isSafeInteger(raw.tailscale.servePort) &&
        raw.tailscale.servePort >= 1 &&
        raw.tailscale.servePort <= 65535
          ? raw.tailscale.servePort
          : undefined;
      tailscale = {
        mode: raw.tailscale.mode,
        ...(servePort ? { servePort } : {}),
      };
    }
    return {
      version: STORE_VERSION,
      externalEnabled: raw.externalEnabled !== false,
      ...(tailscale ? { tailscale } : {}),
      clients,
    };
  } catch {
    return { version: STORE_VERSION, clients: [] };
  }
}

function writeStore(homeDir: string, store: GatewayClientsStore): void {
  ensureDirectory(homeDir);
  atomicWrite(
    gatewayClientsFilePath(homeDir),
    JSON.stringify(
      {
        version: STORE_VERSION,
        externalEnabled: store.externalEnabled !== false,
        ...(store.tailscale ? { tailscale: store.tailscale } : {}),
        clients: store.clients.slice(0, MAX_CLIENTS),
      },
      null,
      2,
    ),
  );
}

function toClientView(record: StoredGatewayClient): GatewayClientView {
  return {
    id: record.id,
    name: record.name,
    scopes: [...record.scopes],
    mcpEnabled: record.mcpEnabled,
    ...(record.allowedDomains?.length ? { allowedDomains: [...record.allowedDomains] } : {}),
    ...(record.allowedTaskIds?.length ? { allowedTaskIds: [...record.allowedTaskIds] } : {}),
    ...(record.allowedProfileScopes?.length
      ? { allowedProfileScopes: [...record.allowedProfileScopes] }
      : {}),
    ...(record.allowedWorkflowIds?.length
      ? { allowedWorkflowIds: [...record.allowedWorkflowIds] }
      : {}),
    tokenHint: record.tokenHint,
    createdAt: record.createdAt,
    ...(record.lastUsedAt ? { lastUsedAt: record.lastUsedAt } : {}),
    ...(record.revokedAt ? { revokedAt: record.revokedAt } : {}),
  };
}

export function buildGatewayStatusPayload(
  homeDir: string,
  port: number,
  running: boolean,
  options?: { tailscale?: GatewayTailscaleStatus },
): GatewayStatusPayload {
  const safePort = Number.isInteger(port) && port > 0 && port <= 65535 ? port : 0;
  const live = running && safePort > 0;
  const store = readStore(homeDir);
  const tailscale = options?.tailscale;
  const remoteActive = Boolean(
    live && tailscale?.remoteApiBaseUrl && store.externalEnabled !== false,
  );
  return {
    listenHost: '127.0.0.1',
    port: safePort,
    running: live,
    externalEnabled: store.externalEnabled !== false,
    apiBaseUrl: live ? `http://127.0.0.1:${safePort}/v1` : '',
    mcpEndpointUrl: live ? `http://127.0.0.1:${safePort}/mcp` : '',
    remoteTransportEnabled: remoteActive,
    remoteTransportInterface: remoteActive ? 'tailscale_v1' : 'reserved_v1',
    ...(tailscale ? { tailscale } : {}),
    clients: store.clients.map(toClientView),
  };
}

export function isGatewayExternalEnabled(homeDir: string): boolean {
  return readStore(homeDir).externalEnabled !== false;
}

export function getGatewayTailscaleConfig(homeDir: string): StoredGatewayTailscaleConfig {
  return readStore(homeDir).tailscale ?? { mode: 'disabled' };
}

export function configureGatewayTailscale(
  homeDir: string,
  input: { mode: GatewayTailscaleMode; servePort?: number },
): StoredGatewayTailscaleConfig {
  if (!isGatewayTailscaleMode(input.mode)) {
    throw new Error('Unsupported Tailscale gateway mode.');
  }
  let servePort: number | undefined;
  if (input.servePort !== undefined) {
    if (
      typeof input.servePort !== 'number' ||
      !Number.isSafeInteger(input.servePort) ||
      input.servePort < 1 ||
      input.servePort > 65535
    ) {
      throw new Error('Tailscale serve port must be an integer between 1 and 65535.');
    }
    servePort = input.servePort;
  }
  const store = readStore(homeDir);
  store.tailscale = {
    mode: input.mode,
    ...(servePort ? { servePort } : {}),
  };
  writeStore(homeDir, store);
  return store.tailscale;
}

export function configureGatewayAccess(homeDir: string, enabled: boolean) {
  const store = readStore(homeDir);
  store.externalEnabled = enabled;
  writeStore(homeDir, store);
}

export function sameGatewayGrant(previous: GatewayClientView, current: GatewayClientView): boolean {
  const scope = (client: GatewayClientView) =>
    JSON.stringify([
      client.id,
      client.scopes,
      client.mcpEnabled,
      client.allowedDomains,
      client.allowedProfileScopes,
      client.allowedTaskIds,
      client.allowedWorkflowIds,
      client.revokedAt,
    ]);
  return scope(previous) === scope(current);
}

export function createGatewayClientRecord(
  homeDir: string,
  input: {
    name: string;
    scopes?: unknown;
    mcpEnabled?: boolean;
    allowedDomains?: unknown;
    allowedProfileScopes?: unknown;
    allowedWorkflowIds?: unknown;
    allowedTaskIds?: unknown;
  },
  port: number,
  running: boolean,
): { client: GatewayClientView; token: string; status: GatewayStatusPayload } {
  const name = typeof input.name === 'string' ? input.name.trim().slice(0, 80) : '';
  if (!name) throw new Error('Client name is required.');
  const store = readStore(homeDir);
  if (store.clients.length >= MAX_CLIENTS) {
    throw new Error(`Maximum of ${MAX_CLIENTS} gateway clients reached.`);
  }
  const mcpEnabled = input.mcpEnabled === true;
  const scopes = normalizeScopes(input.scopes, mcpEnabled);
  const allowedDomains = normalizeDomains(input.allowedDomains);
  const allowedTaskIds = normalizeSafeIds(input.allowedTaskIds, MAX_WORKFLOWS);
  const allowedProfileScopes = normalizeSafeIds(input.allowedProfileScopes, MAX_PROFILES);
  const allowedWorkflowIds = normalizeSafeIds(input.allowedWorkflowIds, MAX_WORKFLOWS);
  const token = `bpw_${crypto.randomBytes(24).toString('hex')}`;
  const tokenSalt = crypto.randomBytes(16).toString('hex');
  const tokenHash = hashToken(token, tokenSalt);
  const record: StoredGatewayClient = {
    id: `cli_${crypto.randomUUID().slice(0, 12)}`,
    name,
    scopes,
    mcpEnabled,
    ...(allowedDomains ? { allowedDomains } : {}),
    ...(allowedProfileScopes ? { allowedProfileScopes } : {}),
    ...(allowedWorkflowIds ? { allowedWorkflowIds } : {}),
    ...(allowedTaskIds ? { allowedTaskIds } : {}),
    tokenHint: `bpw_…${token.slice(-4)}`,
    tokenSalt,
    tokenHash,
    createdAt: new Date().toISOString(),
  };
  store.clients.unshift(record);
  writeStore(homeDir, store);
  return {
    client: toClientView(record),
    token,
    status: buildGatewayStatusPayload(homeDir, port, running),
  };
}

export function updateGatewayClientRecord(
  homeDir: string,
  id: string,
  patch: {
    name?: unknown;
    scopes?: unknown;
    mcpEnabled?: boolean;
    allowedDomains?: unknown;
    allowedProfileScopes?: unknown;
    allowedWorkflowIds?: unknown;
    allowedTaskIds?: unknown;
  },
  port: number,
  running: boolean,
): { client: GatewayClientView; status: GatewayStatusPayload } {
  const store = readStore(homeDir);
  const target = store.clients.find((item) => item.id === id);
  if (!target) throw new Error('Gateway client not found.');
  if (target.revokedAt) throw new Error('Revoked gateway clients cannot be modified.');
  const mcpEnabled = typeof patch.mcpEnabled === 'boolean' ? patch.mcpEnabled : target.mcpEnabled;
  const scopes =
    patch.scopes !== undefined
      ? normalizeScopes(patch.scopes, mcpEnabled)
      : normalizeScopes(target.scopes, mcpEnabled);
  if (patch.name !== undefined) {
    if (typeof patch.name !== 'string' || !patch.name.trim())
      throw new Error('Client name is required.');
    target.name = patch.name.trim().slice(0, 80);
  }
  target.mcpEnabled = mcpEnabled;
  target.scopes = scopes;
  if (patch.allowedDomains !== undefined) {
    const next = normalizeDomains(patch.allowedDomains);
    if (next) target.allowedDomains = next;
    else delete target.allowedDomains;
  }
  if (patch.allowedProfileScopes !== undefined) {
    const next = normalizeSafeIds(patch.allowedProfileScopes, MAX_PROFILES);
    if (next) target.allowedProfileScopes = next;
    else delete target.allowedProfileScopes;
  }
  if (patch.allowedTaskIds !== undefined) {
    target.allowedTaskIds = normalizeSafeIds(patch.allowedTaskIds, MAX_WORKFLOWS);
  }
  if (patch.allowedWorkflowIds !== undefined) {
    const next = normalizeSafeIds(patch.allowedWorkflowIds, MAX_WORKFLOWS);
    if (next) target.allowedWorkflowIds = next;
    else delete target.allowedWorkflowIds;
  }
  writeStore(homeDir, store);
  return {
    client: toClientView(target),
    status: buildGatewayStatusPayload(homeDir, port, running),
  };
}

export function revokeGatewayClientRecord(
  homeDir: string,
  id: string,
  port: number,
  running: boolean,
): { client: GatewayClientView; status: GatewayStatusPayload } {
  const store = readStore(homeDir);
  const target = store.clients.find((item) => item.id === id);
  if (!target) throw new Error('Gateway client not found.');
  if (!target.revokedAt) {
    target.revokedAt = new Date().toISOString();
    target.mcpEnabled = false;
    target.scopes = [];
    delete target.allowedDomains;
    delete target.allowedProfileScopes;
    delete target.allowedWorkflowIds;
    delete target.allowedTaskIds;
    writeStore(homeDir, store);
  }
  return {
    client: toClientView(target),
    status: buildGatewayStatusPayload(homeDir, port, running),
  };
}

export function authorizeGatewayClientById(
  homeDir: string,
  clientId: string,
  requiredScope?: GatewayPermissionScope,
):
  | { ok: true; client: GatewayClientView }
  | { ok: false; code: 'unauthorized' | 'revoked' | 'forbidden' } {
  const store = readStore(homeDir);
  const record = store.clients.find((item) => item.id === clientId);
  if (!record) return { ok: false, code: 'unauthorized' };
  if (store.externalEnabled === false) return { ok: false, code: 'forbidden' };
  if (record.revokedAt) return { ok: false, code: 'revoked' };
  if (requiredScope === 'mcp' && !record.mcpEnabled) return { ok: false, code: 'forbidden' };
  if (requiredScope && !record.scopes.includes(requiredScope)) {
    return { ok: false, code: 'forbidden' };
  }
  return { ok: true, client: toClientView(record) };
}

export function authenticateGatewayClient(
  homeDir: string,
  rawToken: string,
  requiredScope?: GatewayPermissionScope,
):
  | { ok: true; client: GatewayClientView }
  | { ok: false; code: 'unauthorized' | 'revoked' | 'forbidden' } {
  const token = rawToken.trim();
  if (!token.startsWith('bpw_') || token.length < 20 || token.length > 160) {
    return { ok: false, code: 'unauthorized' };
  }
  const store = readStore(homeDir);
  for (const record of store.clients) {
    const expected = Buffer.from(record.tokenHash, 'hex');
    const actual = Buffer.from(hashToken(token, record.tokenSalt), 'hex');
    if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
      continue;
    }
    if (store.externalEnabled === false) return { ok: false, code: 'forbidden' };
    if (record.revokedAt) return { ok: false, code: 'revoked' };
    if (requiredScope === 'mcp' && !record.mcpEnabled) return { ok: false, code: 'forbidden' };
    if (requiredScope && !record.scopes.includes(requiredScope)) {
      return { ok: false, code: 'forbidden' };
    }
    const now = Date.now();
    const cacheKey = `${path.resolve(homeDir)}::${record.id}`;
    const lastRecorded = lastUsedMemory.get(cacheKey) ?? 0;
    if (now - lastRecorded >= LAST_USED_THROTTLE_MS) {
      lastUsedMemory.set(cacheKey, now);
      record.lastUsedAt = new Date(now).toISOString();
      try {
        writeStore(homeDir, store);
      } catch {
        // Non-fatal telemetry write.
      }
    }
    return { ok: true, client: toClientView(record) };
  }
  return { ok: false, code: 'unauthorized' };
}
