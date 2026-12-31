import { AsyncLocalStorage } from 'node:async_hooks';
import type { GatewayClientView, GatewayPermissionScope } from 'chrome-mcp-shared';
import {
  authorizeGatewayClientById,
  isGatewayDomainAllowed,
  sameGatewayGrant,
} from './gateway-clients';

export class GatewayDenied extends Error {
  readonly code = 'forbidden';
}

interface GatewayExecution {
  client: GatewayClientView;
  homeDir: string;
  profileScope?: string;
  currentProfile: () => string | undefined;
  allowPlugins: boolean;
  allowBrowserEscalation: boolean;
}

export const gatewayRequestPolicy = new AsyncLocalStorage<GatewayExecution>();

const READER_COMMANDS = new Set([
  'open',
  'observe',
  'find',
  'links',
  'text',
  'read',
  'extract',
  'wait',
]);

export function isReadOnlyPluginCommand(name: string) {
  return READER_COMMANDS.has(name);
}

export function checkLiveGrant(scope?: GatewayPermissionScope) {
  const grant = gatewayRequestPolicy.getStore();
  if (!grant) return;
  const result = authorizeGatewayClientById(grant.homeDir, grant.client.id, scope);
  if (
    !result.ok ||
    !sameGatewayGrant(grant.client, result.client) ||
    grant.profileScope !== grant.currentProfile()
  ) {
    throw new GatewayDenied(
      'Client permissions or browser profile changed. Check the client grant.',
    );
  }
  return grant;
}

export function requireGatewayTarget(hostname: string, scope: GatewayPermissionScope) {
  const grant = checkLiveGrant(scope);
  if (grant && !isGatewayDomainAllowed(hostname, grant.client.allowedDomains)) {
    throw new GatewayDenied('Target is outside the authorized domains.');
  }
}

export function checkResearchTarget(target: string, site?: string) {
  const grant = gatewayRequestPolicy.getStore();
  if (!grant) return;
  if (site) requireGatewayTarget(site, 'search');
  for (const match of target.matchAll(/(?:^|\s)site:([^\s]+)/gi))
    requireGatewayTarget(match[1], 'search');
}
