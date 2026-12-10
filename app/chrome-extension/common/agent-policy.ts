import { assertTaskDomainUrl, normalizeTaskDomains } from 'chrome-mcp-shared';
import { createErrorResponse } from './tool-handler';

export interface AgentSitePolicy {
  mode: 'blocklist' | 'allowlist';
  hosts: string[];
}

export function normalizeAgentSitePolicy(value: unknown): AgentSitePolicy | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || !('mode' in value) || !('hosts' in value))
    throw new Error('Invalid BrowserPaw site policy.');
  const { mode, hosts } = value;
  if ((mode !== 'blocklist' && mode !== 'allowlist') || !Array.isArray(hosts))
    throw new Error('Invalid BrowserPaw site policy.');
  return { mode, hosts: normalizeTaskDomains(hosts, 'BrowserPaw site policy') };
}

export async function readAgentControl() {
  const [local, session] = await Promise.all([
    chrome.storage.local.get(['agentPausePersistent', 'agentSitePolicy']),
    chrome.storage.session.get('agentControlEnabled'),
  ]);
  if (
    (local.agentPausePersistent !== undefined && typeof local.agentPausePersistent !== 'boolean') ||
    (session.agentControlEnabled !== undefined && typeof session.agentControlEnabled !== 'boolean')
  )
    throw new Error('Invalid BrowserPaw pause preference.');
  return {
    persistentPaused: local.agentPausePersistent === true,
    sessionPaused: session.agentControlEnabled === false,
    sitePolicy: normalizeAgentSitePolicy(local.agentSitePolicy),
  };
}

export class AgentSitePolicyError extends Error {
  readonly code = 'site_policy_blocked';

  constructor(message = 'The page or destination is blocked by the BrowserPaw site policy.') {
    super(message);
  }
}

export function assertAgentSiteUrl(policy: AgentSitePolicy, url: string | undefined) {
  if (policy.mode === 'allowlist' && !policy.hosts.length) throw new AgentSitePolicyError();
  try {
    assertTaskDomainUrl(
      {
        allowDomains: policy.mode === 'allowlist' ? policy.hosts : [],
        denyDomains: policy.mode === 'blocklist' ? policy.hosts : [],
      },
      url,
    );
  } catch {
    throw new AgentSitePolicyError();
  }
}

export function assertAgentSiteTab(
  policy: AgentSitePolicy,
  tab: chrome.tabs.Tab | undefined,
  initialNavigation = false,
) {
  if (!tab || !(tab.url || tab.pendingUrl)) throw new AgentSitePolicyError();
  if (tab.pendingUrl) assertAgentSiteUrl(policy, tab.pendingUrl);
  if (tab.url && !(initialNavigation && tab.url === 'about:blank' && tab.pendingUrl))
    assertAgentSiteUrl(policy, tab.url);
}

export async function assertAgentSiteFrames(
  policy: AgentSitePolicy,
  tabId: number,
  frameIds: ReadonlySet<number> | 'all',
): Promise<void> {
  if (frameIds === 'all') {
    const frames = await chrome.webNavigation.getAllFrames({ tabId });
    const activeFrames = frames?.filter(
      (frame) => !frame.documentLifecycle || frame.documentLifecycle === 'active',
    );
    if (!activeFrames?.some(({ frameId }) => frameId === 0)) {
      throw new AgentSitePolicyError(
        'The frames of this tab could not be verified against the BrowserPaw site policy.',
      );
    }
    for (const frame of activeFrames) assertAgentSiteUrl(policy, frame.url);
    return;
  }
  for (const frameId of frameIds) {
    const frame = await chrome.webNavigation.getFrame({ tabId, frameId });
    assertAgentSiteUrl(policy, frame?.url);
  }
}

export function agentSitePolicyResult(
  error: AgentSitePolicyError,
  dispatched = false,
  receipt: Record<string, unknown> = {},
) {
  const data = {
    ...receipt,
    success: false,
    code: error.code,
    status: dispatched ? 'unknown' : 'blocked',
    ...(dispatched ? { outcome: 'unknown' } : {}),
    dispatched,
    requestDispatched: dispatched,
    retry: false,
    error: error.message,
  };
  return {
    ...createErrorResponse(JSON.stringify(data)),
    structuredContent: data,
  };
}
