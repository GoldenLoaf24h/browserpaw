import {
  pluginMediaToolsFor,
  stripQrPayloadForAgent,
  type MediaDependencyTool,
  type XiaohongshuCapability,
  type XiaohongshuHandoffAgentView,
  type XiaohongshuLoginState,
} from 'chrome-mcp-shared';
import { verifySelectedChromeProfile, type ProfileVerificationResult } from '../chrome-profiles';
import { classifyXiaohongshuLoginState, type XiaohongshuPageSignals } from './login-state';
import {
  defaultXiaohongshuHandoffStore,
  type QrCropBounds,
  type XiaohongshuQrHandoffStore,
} from './qr-handoff';

export const XIAOHONGSHU_CAPABILITY_PLUGIN_MAP: Readonly<Record<XiaohongshuCapability, string>> =
  Object.freeze({
    search: 'xiaohongshu-visible-search',
    dots_search: 'xiaohongshu-dots-search',
    note_detail: 'xiaohongshu-note-detail',
    author_summary: 'xiaohongshu-author-summary',
    media_discovery: 'xiaohongshu-media-discovery',
  });

export const XIAOHONGSHU_PLUGIN_IDS: readonly string[] = Object.freeze(
  Object.values(XIAOHONGSHU_CAPABILITY_PLUGIN_MAP),
);

export type XiaohongshuCoverage = 'visible_only' | 'authenticated_page' | 'partial_due_to_loading';

export interface XiaohongshuPreflightOutcome {
  ok: boolean;
  capability: XiaohongshuCapability;
  pluginId: string;
  state?: XiaohongshuLoginState;
  code?: string;
  message?: string;
  profileDirectory?: string;
  profileName?: string;
  handoff?: XiaohongshuHandoffAgentView;
  mediaTools: MediaDependencyTool[];
}

/**
 * Enforces explicit Chrome Profile verification + login-state evaluation before
 * executing any Xiaohongshu research capability. If QR login is detected, stores
 * the cropped QR strictly in the local user handoff surface and returns only the
 * stripped agent view (zero QR image bytes).
 */
export function evaluateXiaohongshuExecutionGate(options: {
  capability: XiaohongshuCapability;
  signals?: XiaohongshuPageSignals;
  screenshotPng?: Buffer;
  qrBounds?: QrCropBounds;
  qrImageDataUrl?: string;
  homeDir?: string;
  userDataDir?: string;
  manageBaseUrl?: string;
  handoffStore?: XiaohongshuQrHandoffStore;
  nowMs?: number;
}): XiaohongshuPreflightOutcome {
  const pluginId = XIAOHONGSHU_CAPABILITY_PLUGIN_MAP[options.capability];
  const mediaTools = pluginMediaToolsFor(pluginId, 'social');
  const profileCheck: ProfileVerificationResult = verifySelectedChromeProfile(pluginId, {
    homeDir: options.homeDir,
    userDataDir: options.userDataDir,
  });

  if (!profileCheck.ok) {
    return {
      ok: false,
      capability: options.capability,
      pluginId,
      code: profileCheck.code,
      message: profileCheck.message,
      ...(profileCheck.profileDirectory ? { profileDirectory: profileCheck.profileDirectory } : {}),
      mediaTools,
    };
  }

  if (!options.signals) {
    return {
      ok: true,
      capability: options.capability,
      pluginId,
      profileDirectory: profileCheck.profile.directory,
      profileName: profileCheck.profile.displayName,
      mediaTools,
    };
  }

  const assessment = classifyXiaohongshuLoginState(options.signals);
  if (assessment.ready) {
    return {
      ok: true,
      capability: options.capability,
      pluginId,
      state: assessment.state,
      profileDirectory: profileCheck.profile.directory,
      profileName: profileCheck.profile.displayName,
      message: assessment.recoveryMessage,
      mediaTools,
    };
  }

  const store = options.handoffStore ?? defaultXiaohongshuHandoffStore;
  const handoff = store.createHandoff({
    profileDirectory: profileCheck.profile.directory,
    profileName: profileCheck.profile.displayName,
    state: assessment.state,
    recoveryMessage: assessment.recoveryMessage,
    screenshotPng: assessment.qrAvailable ? options.screenshotPng : undefined,
    qrBounds: assessment.qrAvailable ? options.qrBounds : undefined,
    qrImageDataUrl: assessment.qrAvailable ? options.qrImageDataUrl : undefined,
    manageBaseUrl: options.manageBaseUrl,
    nowMs: options.nowMs,
  });

  return {
    ok: false,
    capability: options.capability,
    pluginId,
    state: assessment.state,
    code: assessment.state,
    message: assessment.recoveryMessage,
    profileDirectory: profileCheck.profile.directory,
    profileName: profileCheck.profile.displayName,
    handoff: stripQrPayloadForAgent(handoff),
    mediaTools,
  };
}
