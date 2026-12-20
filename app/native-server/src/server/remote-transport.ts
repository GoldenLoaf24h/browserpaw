import type { IncomingMessage } from 'node:http';
import type { LocalManagementBoundaryView } from 'chrome-mcp-shared';
import { LOCAL_MANAGEMENT_BOUNDARY } from '../search-core/config';

export interface RemoteTransportAuthDecision {
  allowed: boolean;
  reason?: string;
}

export interface RemoteAccessTransportHook {
  readonly enabled: boolean;
  readonly mode: 'disabled' | 'reserved_v1';
  readonly listenHost: '127.0.0.1';
  describe(): LocalManagementBoundaryView;
  authorizeRequest?(request: IncomingMessage): RemoteTransportAuthDecision;
}

export function createLocalOnlyTransportHook(): RemoteAccessTransportHook {
  return Object.freeze({
    enabled: false,
    mode: 'disabled' as const,
    listenHost: '127.0.0.1' as const,
    describe: () => ({ ...LOCAL_MANAGEMENT_BOUNDARY }),
    authorizeRequest: () => ({
      allowed: false,
      reason: 'Remote access transport is disabled in this release.',
    }),
  });
}

export const DEFAULT_LOCAL_ONLY_TRANSPORT: RemoteAccessTransportHook =
  createLocalOnlyTransportHook();
