import { parseSemver, compareSemver } from './version';

export interface ProtocolRange {
  min: number;
  max: number;
}

export type ProtocolChannel = 'native' | 'cli_host';
export type NegotiationMode = 'negotiated' | 'legacy' | 'rejected';
export type ProtocolErrorCode = 'protocol_incompatible' | 'protocol_invalid';

export const NATIVE_PROTOCOL_MIN = 1;
export const NATIVE_PROTOCOL_MAX = 1;
export const NATIVE_LEGACY_PROTOCOL_VERSION = 1;
export const NATIVE_PROTOCOL_RANGE: Readonly<ProtocolRange> = Object.freeze({
  min: NATIVE_PROTOCOL_MIN,
  max: NATIVE_PROTOCOL_MAX,
});

export const CLI_HOST_PROTOCOL_MIN = 1;
export const CLI_HOST_PROTOCOL_MAX = 1;
export const CLI_HOST_LEGACY_PROTOCOL_VERSION = 1;
export const CLI_HOST_PROTOCOL_RANGE: Readonly<ProtocolRange> = Object.freeze({
  min: CLI_HOST_PROTOCOL_MIN,
  max: CLI_HOST_PROTOCOL_MAX,
});

export const MIN_COMPATIBLE_LEGACY_HOST_VERSION = '5.2.0';

export const NATIVE_CAPABILITIES = Object.freeze({
  CORE_TOOLS_V1: 'core.tools.v1',
  CHUNKING_V1: 'transport.chunking.v1',
  MANAGEMENT_V1: 'management.v1',
  FILE_OPERATIONS_V1: 'file_operations.v1',
  DOCTOR_VERBOSE_V1: 'doctor.verbose.v1',
  OBSERVE_TEXT_DIFF_V1: 'observe.text_diff.v1',
  OBSERVE_HINT_V1: 'observe.hint.v1',
  AGENT_PHASE_V1: 'agent.phase.v1',
  AGENT_SWARM_V1: 'agent.swarm.v1',
  VISUAL_FALLBACK_V1: 'visual.fallback.v1',
  OVERVIEW_CANVAS_V1: 'overview.canvas.v1',
  OBSERVE_COMPACT_DELTA_V1: 'observe.compact_delta.v1',
  GRACEFUL_RECONNECT_V1: 'host.graceful_reconnect.v1',
} as const);

export const CLI_HOST_CAPABILITIES = Object.freeze({
  RUN_V1: 'cli.run.v1',
  STATUS_FRESH_V1: 'cli.status.fresh.v1',
  RESTART_V1: 'cli.restart.v1',
  UNIFIED_ROUTE_SUMMARY_V1: 'cli.unified_route_summary.v1',
  HOST_STAGED_UPDATE_V1: 'cli.host_staged_update.v1',
  WORKFLOW_KIND_V1: 'cli.workflow_kind.v1',
  TASK_RESEARCH_V1: 'cli.task_research.v1',
  GATEWAY_CLIENTS_V1: 'cli.gateway_clients.v1',
  MCP_HOST_V1: 'cli.mcp_host.v1',
  CROSS_SITE_WORKFLOW_V1: 'cli.cross_site_workflow.v1',
} as const);

export const LEGACY_EXTENSION_NATIVE_CAPABILITIES: readonly string[] = Object.freeze([
  NATIVE_CAPABILITIES.CORE_TOOLS_V1,
  NATIVE_CAPABILITIES.CHUNKING_V1,
  NATIVE_CAPABILITIES.MANAGEMENT_V1,
  NATIVE_CAPABILITIES.FILE_OPERATIONS_V1,
  NATIVE_CAPABILITIES.DOCTOR_VERBOSE_V1,
  NATIVE_CAPABILITIES.OBSERVE_TEXT_DIFF_V1,
  NATIVE_CAPABILITIES.GRACEFUL_RECONNECT_V1,
]);

export const LEGACY_HOST_NATIVE_CAPABILITIES: readonly string[] = Object.freeze([
  NATIVE_CAPABILITIES.CORE_TOOLS_V1,
  NATIVE_CAPABILITIES.CHUNKING_V1,
  NATIVE_CAPABILITIES.MANAGEMENT_V1,
  NATIVE_CAPABILITIES.FILE_OPERATIONS_V1,
]);

export const EXTENSION_NATIVE_CAPABILITIES: readonly string[] = Object.freeze([
  NATIVE_CAPABILITIES.CORE_TOOLS_V1,
  NATIVE_CAPABILITIES.OBSERVE_HINT_V1,
  NATIVE_CAPABILITIES.AGENT_PHASE_V1,
  NATIVE_CAPABILITIES.AGENT_SWARM_V1,
  NATIVE_CAPABILITIES.VISUAL_FALLBACK_V1,
  NATIVE_CAPABILITIES.OVERVIEW_CANVAS_V1,
  NATIVE_CAPABILITIES.CHUNKING_V1,
  NATIVE_CAPABILITIES.MANAGEMENT_V1,
  NATIVE_CAPABILITIES.FILE_OPERATIONS_V1,
  NATIVE_CAPABILITIES.DOCTOR_VERBOSE_V1,
  NATIVE_CAPABILITIES.OBSERVE_TEXT_DIFF_V1,
  NATIVE_CAPABILITIES.GRACEFUL_RECONNECT_V1,
]);

export const HOST_NATIVE_CAPABILITIES: readonly string[] = Object.freeze([
  NATIVE_CAPABILITIES.CORE_TOOLS_V1,
  NATIVE_CAPABILITIES.OBSERVE_HINT_V1,
  NATIVE_CAPABILITIES.AGENT_PHASE_V1,
  NATIVE_CAPABILITIES.AGENT_SWARM_V1,
  NATIVE_CAPABILITIES.VISUAL_FALLBACK_V1,
  NATIVE_CAPABILITIES.OVERVIEW_CANVAS_V1,
  NATIVE_CAPABILITIES.CHUNKING_V1,
  NATIVE_CAPABILITIES.MANAGEMENT_V1,
  NATIVE_CAPABILITIES.FILE_OPERATIONS_V1,
  NATIVE_CAPABILITIES.DOCTOR_VERBOSE_V1,
  NATIVE_CAPABILITIES.OBSERVE_TEXT_DIFF_V1,
  NATIVE_CAPABILITIES.GRACEFUL_RECONNECT_V1,
]);

export const LEGACY_HOST_CLI_CAPABILITIES: readonly string[] = Object.freeze([
  CLI_HOST_CAPABILITIES.RUN_V1,
  CLI_HOST_CAPABILITIES.STATUS_FRESH_V1,
  CLI_HOST_CAPABILITIES.RESTART_V1,
]);

export const CLI_CLIENT_CAPABILITIES: readonly string[] = Object.freeze([
  CLI_HOST_CAPABILITIES.RUN_V1,
  CLI_HOST_CAPABILITIES.STATUS_FRESH_V1,
  CLI_HOST_CAPABILITIES.RESTART_V1,
  CLI_HOST_CAPABILITIES.UNIFIED_ROUTE_SUMMARY_V1,
  CLI_HOST_CAPABILITIES.HOST_STAGED_UPDATE_V1,
  CLI_HOST_CAPABILITIES.WORKFLOW_KIND_V1,
  CLI_HOST_CAPABILITIES.TASK_RESEARCH_V1,
]);

export const HOST_CLI_CAPABILITIES: readonly string[] = Object.freeze([
  CLI_HOST_CAPABILITIES.RUN_V1,
  CLI_HOST_CAPABILITIES.STATUS_FRESH_V1,
  CLI_HOST_CAPABILITIES.RESTART_V1,
  CLI_HOST_CAPABILITIES.UNIFIED_ROUTE_SUMMARY_V1,
  CLI_HOST_CAPABILITIES.HOST_STAGED_UPDATE_V1,
  CLI_HOST_CAPABILITIES.WORKFLOW_KIND_V1,
  CLI_HOST_CAPABILITIES.TASK_RESEARCH_V1,
]);

export const CAPABILITY_NAME_PATTERN = /^[a-z][a-z0-9_.-]*\.v[1-9][0-9]*$/;
const MAX_CAPABILITIES_COUNT = 256;
const MAX_CAPABILITY_LENGTH = 96;

export interface ProtocolOfferExtraction {
  present: boolean;
  valid: boolean;
  legacyProtocolOnly: boolean;
  protocol?: number;
  protocolRange?: ProtocolRange;
  capabilities?: string[];
  peerNegotiation?: {
    ok?: boolean;
    errorCode?: string;
    errorMessage?: string;
    hint?: string;
  };
  errorCode?: 'protocol_invalid';
  errorMessage?: string;
}

export interface ProtocolNegotiationOptions {
  channel: ProtocolChannel;
  localRange: ProtocolRange;
  localCapabilities: readonly string[];
  peerPayload: unknown;
  legacyPeerCapabilities: readonly string[];
  legacyProtocolVersion?: number;
}

export interface ProtocolNegotiationResult {
  ok: boolean;
  channel: ProtocolChannel;
  mode: NegotiationMode;
  negotiatedProtocol?: number;
  localRange: ProtocolRange;
  peerRange?: ProtocolRange;
  localCapabilities: string[];
  peerCapabilities: string[];
  capabilities: string[];
  missingCapabilities: string[];
  degradedReasons: string[];
  errorCode?: ProtocolErrorCode;
  errorMessage?: string;
  hint?: string;
}

export interface ProtocolNegotiationSummary {
  ok: boolean;
  channel: ProtocolChannel;
  mode: NegotiationMode;
  negotiatedProtocol?: number;
  localRange: ProtocolRange;
  peerRange?: ProtocolRange;
  capabilities: string[];
  missingCapabilities: string[];
  degradedReasons: string[];
  errorCode?: ProtocolErrorCode;
  errorMessage?: string;
  hint?: string;
}

export interface CapabilityCheckResult {
  ok: boolean;
  code?: 'capability_unsupported' | ProtocolErrorCode;
  message?: string;
  hint?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function uniqueSorted(items: readonly string[]): string[] {
  return [...new Set(items)].sort();
}

export function isValidCapabilityName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_CAPABILITY_LENGTH &&
    CAPABILITY_NAME_PATTERN.test(value)
  );
}

export function parseProtocolRange(
  value: unknown,
): { ok: true; range: ProtocolRange } | { ok: false; reason: string } {
  if (!isPlainObject(value)) {
    return { ok: false, reason: 'protocolRange must be an object with integer min and max.' };
  }
  const { min, max } = value;
  if (!isPositiveInteger(min) || !isPositiveInteger(max)) {
    return { ok: false, reason: 'protocolRange.min and protocolRange.max must be integers >= 1.' };
  }
  if (min > max) {
    return {
      ok: false,
      reason: `protocolRange.min (${min}) cannot exceed protocolRange.max (${max}).`,
    };
  }
  return { ok: true, range: { min, max } };
}

export function parseProtocolRangeHeader(
  value: unknown,
): { ok: true; range: ProtocolRange } | { ok: false; reason: string } {
  if (typeof value !== 'string') {
    return { ok: false, reason: 'Protocol range header must be a string.' };
  }
  const trimmed = value.trim();
  const match = /^([1-9][0-9]*)(?:-([1-9][0-9]*))?$/.exec(trimmed);
  if (!match) {
    return {
      ok: false,
      reason: `Malformed protocol range header "${trimmed}". Expected "<min>-<max>".`,
    };
  }
  const min = Number(match[1]);
  const max = Number(match[2] ?? match[1]);
  return parseProtocolRange({ min, max });
}

export function formatProtocolRangeHeader(range: ProtocolRange): string {
  return `${range.min}-${range.max}`;
}

export function parseCapabilities(
  value: unknown,
): { ok: true; capabilities: string[] } | { ok: false; reason: string } {
  if (!Array.isArray(value)) {
    return { ok: false, reason: 'capabilities must be an array of versioned capability names.' };
  }
  if (value.length > MAX_CAPABILITIES_COUNT) {
    return {
      ok: false,
      reason: `capabilities exceeds maximum allowed count (${MAX_CAPABILITIES_COUNT}).`,
    };
  }
  const normalized: string[] = [];
  for (const entry of value) {
    if (!isValidCapabilityName(entry)) {
      return {
        ok: false,
        reason: `Invalid capability name "${String(entry)}". Expected "<feature>.v<N>".`,
      };
    }
    normalized.push(entry);
  }
  return { ok: true, capabilities: uniqueSorted(normalized) };
}

function defaultHint(channel: ProtocolChannel, errorCode: ProtocolErrorCode): string {
  if (channel === 'native') {
    if (errorCode === 'protocol_invalid') {
      return 'Reload the BrowserPaw extension and run browserpaw setup to ensure both sides run valid BrowserPaw builds.';
    }
    return 'Run browserpaw setup to update the Native Host or update and reload the BrowserPaw Chrome extension so both sides share a supported protocol version.';
  }
  if (errorCode === 'protocol_invalid') {
    return 'Restart the BrowserPaw Native Host or run browserpaw setup to repair corrupted local protocol metadata.';
  }
  return 'Run browserpaw setup or restart the BrowserPaw Native Host so the CLI and running Host share a supported protocol version.';
}

export function extractProtocolOffer(
  payload: unknown,
  options: { allowBareProtocolVersion?: boolean } = {},
): ProtocolOfferExtraction {
  if (payload === undefined || payload === null) {
    return { present: false, valid: true, legacyProtocolOnly: false };
  }
  if (!isPlainObject(payload)) {
    return {
      present: true,
      valid: false,
      legacyProtocolOnly: false,
      errorCode: 'protocol_invalid',
      errorMessage: 'Protocol negotiation payload must be a JSON object.',
    };
  }

  const hasProtocol = payload.protocol !== undefined;
  const hasRange = payload.protocolRange !== undefined;
  const hasCapabilities = payload.capabilities !== undefined;
  const hasNegotiation = payload.negotiation !== undefined;

  if (!hasProtocol && !hasRange && !hasCapabilities && !hasNegotiation) {
    return { present: false, valid: true, legacyProtocolOnly: false };
  }

  let protocol: number | undefined;
  if (hasProtocol) {
    if (!isPositiveInteger(payload.protocol)) {
      return {
        present: true,
        valid: false,
        legacyProtocolOnly: false,
        errorCode: 'protocol_invalid',
        errorMessage: `Invalid protocol version "${String(payload.protocol)}". Expected a positive integer.`,
      };
    }
    protocol = payload.protocol;
  }

  let protocolRange: ProtocolRange | undefined;
  if (hasRange) {
    const parsedRange = parseProtocolRange(payload.protocolRange);
    if (!parsedRange.ok) {
      return {
        present: true,
        valid: false,
        legacyProtocolOnly: false,
        errorCode: 'protocol_invalid',
        errorMessage: parsedRange.reason,
      };
    }
    protocolRange = parsedRange.range;
  }

  if (protocol !== undefined && protocolRange !== undefined) {
    if (protocol < protocolRange.min || protocol > protocolRange.max) {
      return {
        present: true,
        valid: false,
        legacyProtocolOnly: false,
        errorCode: 'protocol_invalid',
        errorMessage: `Reported protocol (${protocol}) falls outside protocolRange (${protocolRange.min}-${protocolRange.max}).`,
      };
    }
  }

  let capabilities: string[] | undefined;
  if (hasCapabilities) {
    if (!hasRange && protocol === undefined) {
      return {
        present: true,
        valid: false,
        legacyProtocolOnly: false,
        errorCode: 'protocol_invalid',
        errorMessage: 'capabilities was provided without protocolRange.',
      };
    }
    const parsedCaps = parseCapabilities(payload.capabilities);
    if (!parsedCaps.ok) {
      return {
        present: true,
        valid: false,
        legacyProtocolOnly: false,
        errorCode: 'protocol_invalid',
        errorMessage: parsedCaps.reason,
      };
    }
    capabilities = parsedCaps.capabilities;
  }

  let peerNegotiation: ProtocolOfferExtraction['peerNegotiation'];
  if (hasNegotiation) {
    if (!isPlainObject(payload.negotiation)) {
      return {
        present: true,
        valid: false,
        legacyProtocolOnly: false,
        errorCode: 'protocol_invalid',
        errorMessage: 'negotiation metadata must be a JSON object.',
      };
    }
    if (payload.negotiation.ok !== undefined && typeof payload.negotiation.ok !== 'boolean') {
      return {
        present: true,
        valid: false,
        legacyProtocolOnly: false,
        errorCode: 'protocol_invalid',
        errorMessage: 'negotiation.ok must be a boolean when provided.',
      };
    }
    peerNegotiation = {
      ...(typeof payload.negotiation.ok === 'boolean' ? { ok: payload.negotiation.ok } : {}),
      ...(typeof payload.negotiation.errorCode === 'string'
        ? { errorCode: payload.negotiation.errorCode }
        : {}),
      ...(typeof payload.negotiation.errorMessage === 'string'
        ? { errorMessage: payload.negotiation.errorMessage }
        : {}),
      ...(typeof payload.negotiation.hint === 'string' ? { hint: payload.negotiation.hint } : {}),
    };
  }

  const legacyProtocolOnly =
    Boolean(options.allowBareProtocolVersion) &&
    hasProtocol &&
    !hasRange &&
    !hasCapabilities &&
    !hasNegotiation;

  return {
    present: true,
    valid: true,
    legacyProtocolOnly,
    ...(protocol !== undefined ? { protocol } : {}),
    ...(protocolRange ? { protocolRange } : {}),
    ...(capabilities ? { capabilities } : {}),
    ...(peerNegotiation ? { peerNegotiation } : {}),
  };
}

export function negotiateProtocol(options: ProtocolNegotiationOptions): ProtocolNegotiationResult {
  const {
    channel,
    localRange,
    localCapabilities,
    peerPayload,
    legacyPeerCapabilities,
    legacyProtocolVersion = channel === 'native'
      ? NATIVE_LEGACY_PROTOCOL_VERSION
      : CLI_HOST_LEGACY_PROTOCOL_VERSION,
  } = options;

  const normalizedLocalCapabilities = uniqueSorted(localCapabilities);
  const parsedLocal = parseProtocolRange(localRange);
  if (!parsedLocal.ok) {
    return {
      ok: false,
      channel,
      mode: 'rejected',
      localRange: { min: localRange.min, max: localRange.max },
      localCapabilities: normalizedLocalCapabilities,
      peerCapabilities: [],
      capabilities: [],
      missingCapabilities: normalizedLocalCapabilities,
      degradedReasons: ['local_protocol_range_invalid'],
      errorCode: 'protocol_invalid',
      errorMessage: parsedLocal.reason,
      hint: defaultHint(channel, 'protocol_invalid'),
    };
  }

  const offer = extractProtocolOffer(peerPayload, {
    allowBareProtocolVersion: channel === 'cli_host',
  });

  if (!offer.valid) {
    const errorCode: ProtocolErrorCode = 'protocol_invalid';
    return {
      ok: false,
      channel,
      mode: 'rejected',
      localRange: parsedLocal.range,
      localCapabilities: normalizedLocalCapabilities,
      peerCapabilities: [],
      capabilities: [],
      missingCapabilities: normalizedLocalCapabilities,
      degradedReasons: ['protocol_metadata_invalid'],
      errorCode,
      errorMessage: offer.errorMessage ?? 'Peer sent malformed protocol metadata.',
      hint: defaultHint(channel, errorCode),
    };
  }

  if (offer.peerNegotiation?.ok === false) {
    const errorCode: ProtocolErrorCode =
      offer.peerNegotiation.errorCode === 'protocol_invalid'
        ? 'protocol_invalid'
        : 'protocol_incompatible';
    return {
      ok: false,
      channel,
      mode: 'rejected',
      localRange: parsedLocal.range,
      ...(offer.protocolRange ? { peerRange: offer.protocolRange } : {}),
      localCapabilities: normalizedLocalCapabilities,
      peerCapabilities: offer.capabilities ?? [],
      capabilities: [],
      missingCapabilities: normalizedLocalCapabilities,
      degradedReasons: [`peer_rejected_negotiation:${errorCode}`],
      errorCode,
      errorMessage:
        offer.peerNegotiation.errorMessage ??
        `Peer rejected ${channel} protocol negotiation (${errorCode}).`,
      hint: offer.peerNegotiation.hint ?? defaultHint(channel, errorCode),
    };
  }

  if (!offer.present) {
    const peerRange: ProtocolRange = {
      min: legacyProtocolVersion,
      max: legacyProtocolVersion,
    };
    const overlapMin = Math.max(parsedLocal.range.min, peerRange.min);
    const overlapMax = Math.min(parsedLocal.range.max, peerRange.max);
    if (overlapMin > overlapMax) {
      const errorCode: ProtocolErrorCode = 'protocol_incompatible';
      return {
        ok: false,
        channel,
        mode: 'rejected',
        localRange: parsedLocal.range,
        peerRange,
        localCapabilities: normalizedLocalCapabilities,
        peerCapabilities: [],
        capabilities: [],
        missingCapabilities: normalizedLocalCapabilities,
        degradedReasons: ['legacy_protocol_no_longer_supported'],
        errorCode,
        errorMessage: `Legacy ${channel} protocol v${legacyProtocolVersion} is outside local supported range v${parsedLocal.range.min}-v${parsedLocal.range.max}.`,
        hint: defaultHint(channel, errorCode),
      };
    }

    const peerCapabilities = uniqueSorted(legacyPeerCapabilities);
    const peerCapSet = new Set(peerCapabilities);
    const capabilities = normalizedLocalCapabilities.filter((cap) => peerCapSet.has(cap));
    const missingCapabilities = normalizedLocalCapabilities.filter((cap) => !peerCapSet.has(cap));
    const degradedReasons = [
      'legacy_peer_without_negotiation',
      ...missingCapabilities.map((cap) => `missing_capability:${cap}`),
    ];

    return {
      ok: true,
      channel,
      mode: 'legacy',
      negotiatedProtocol: overlapMax,
      localRange: parsedLocal.range,
      peerRange,
      localCapabilities: normalizedLocalCapabilities,
      peerCapabilities,
      capabilities,
      missingCapabilities,
      degradedReasons,
    };
  }

  const peerRange: ProtocolRange | undefined =
    offer.protocolRange ??
    (offer.protocol !== undefined ? { min: offer.protocol, max: offer.protocol } : undefined);

  if (!peerRange) {
    const errorCode: ProtocolErrorCode = 'protocol_invalid';
    return {
      ok: false,
      channel,
      mode: 'rejected',
      localRange: parsedLocal.range,
      localCapabilities: normalizedLocalCapabilities,
      peerCapabilities: [],
      capabilities: [],
      missingCapabilities: normalizedLocalCapabilities,
      degradedReasons: ['protocol_range_missing'],
      errorCode,
      errorMessage: 'Peer provided partial negotiation metadata without a protocol range.',
      hint: defaultHint(channel, errorCode),
    };
  }

  const overlapMin = Math.max(parsedLocal.range.min, peerRange.min);
  const overlapMax = Math.min(parsedLocal.range.max, peerRange.max);
  if (overlapMin > overlapMax) {
    const errorCode: ProtocolErrorCode = 'protocol_incompatible';
    return {
      ok: false,
      channel,
      mode: 'rejected',
      localRange: parsedLocal.range,
      peerRange,
      localCapabilities: normalizedLocalCapabilities,
      peerCapabilities: offer.capabilities ?? [],
      capabilities: [],
      missingCapabilities: normalizedLocalCapabilities,
      degradedReasons: ['no_common_protocol_version'],
      errorCode,
      errorMessage: `No common ${channel} protocol version: local supports v${parsedLocal.range.min}-v${parsedLocal.range.max}, peer supports v${peerRange.min}-v${peerRange.max}.`,
      hint: defaultHint(channel, errorCode),
    };
  }

  if (offer.legacyProtocolOnly) {
    const peerCapabilities = uniqueSorted(legacyPeerCapabilities);
    const peerCapSet = new Set(peerCapabilities);
    const capabilities = normalizedLocalCapabilities.filter((cap) => peerCapSet.has(cap));
    const missingCapabilities = normalizedLocalCapabilities.filter((cap) => !peerCapSet.has(cap));
    const degradedReasons = [
      'legacy_peer_without_capabilities',
      ...missingCapabilities.map((cap) => `missing_capability:${cap}`),
    ];
    return {
      ok: true,
      channel,
      mode: 'legacy',
      negotiatedProtocol: overlapMax,
      localRange: parsedLocal.range,
      peerRange,
      localCapabilities: normalizedLocalCapabilities,
      peerCapabilities,
      capabilities,
      missingCapabilities,
      degradedReasons,
    };
  }

  const peerCapabilities = offer.capabilities ? uniqueSorted(offer.capabilities) : [];
  const peerCapSet = new Set(peerCapabilities);
  const capabilities = normalizedLocalCapabilities.filter((cap) => peerCapSet.has(cap));
  const missingCapabilities = normalizedLocalCapabilities.filter((cap) => !peerCapSet.has(cap));
  const degradedReasons = [
    ...(offer.capabilities === undefined ? ['peer_omitted_capabilities'] : []),
    ...missingCapabilities.map((cap) => `missing_capability:${cap}`),
  ];

  return {
    ok: true,
    channel,
    mode: 'negotiated',
    negotiatedProtocol: overlapMax,
    localRange: parsedLocal.range,
    peerRange,
    localCapabilities: normalizedLocalCapabilities,
    peerCapabilities,
    capabilities,
    missingCapabilities,
    degradedReasons,
  };
}

export function hasCapability(
  negotiation: ProtocolNegotiationResult | ProtocolNegotiationSummary | null | undefined,
  capability: string,
): boolean {
  if (!negotiation || !negotiation.ok) return false;
  return negotiation.capabilities.includes(capability);
}

export function requireCapability(
  negotiation: ProtocolNegotiationResult | ProtocolNegotiationSummary | null | undefined,
  capability: string,
  featureDescription: string,
): CapabilityCheckResult {
  if (!negotiation) {
    return {
      ok: false,
      code: 'capability_unsupported',
      message: `${featureDescription} requires capability "${capability}", which is unavailable before handshake.`,
      hint: 'Check connection state with browserpaw status and retry.',
    };
  }
  if (!negotiation.ok) {
    const errorCode: ProtocolErrorCode = negotiation.errorCode ?? 'protocol_incompatible';
    return {
      ok: false,
      code: errorCode,
      message:
        negotiation.errorMessage ??
        `${featureDescription} cannot run because ${negotiation.channel} protocol negotiation failed.`,
      hint: negotiation.hint ?? defaultHint(negotiation.channel, errorCode),
    };
  }
  if (!negotiation.capabilities.includes(capability)) {
    return {
      ok: false,
      code: 'capability_unsupported',
      message: `${featureDescription} is not supported by the connected peer (missing capability "${capability}").`,
      hint:
        negotiation.channel === 'native'
          ? 'Update and reload the BrowserPaw extension or use an equivalent supported command.'
          : 'Run browserpaw setup or restart the BrowserPaw Native Host to enable this capability.',
    };
  }
  return { ok: true };
}

export function summarizeNegotiation(
  negotiation: ProtocolNegotiationResult,
): ProtocolNegotiationSummary {
  return {
    ok: negotiation.ok,
    channel: negotiation.channel,
    mode: negotiation.mode,
    ...(negotiation.negotiatedProtocol !== undefined
      ? { negotiatedProtocol: negotiation.negotiatedProtocol }
      : {}),
    localRange: { ...negotiation.localRange },
    ...(negotiation.peerRange ? { peerRange: { ...negotiation.peerRange } } : {}),
    capabilities: [...negotiation.capabilities],
    missingCapabilities: [...negotiation.missingCapabilities],
    degradedReasons: [...negotiation.degradedReasons],
    ...(negotiation.errorCode ? { errorCode: negotiation.errorCode } : {}),
    ...(negotiation.errorMessage ? { errorMessage: negotiation.errorMessage } : {}),
    ...(negotiation.hint ? { hint: negotiation.hint } : {}),
  };
}

export function isCompatibleLegacyHostVersion(
  hostVersion: string | null | undefined,
  cliVersion: string,
  minLegacyVersion: string = MIN_COMPATIBLE_LEGACY_HOST_VERSION,
): boolean {
  const host = parseSemver(hostVersion);
  const cli = parseSemver(cliVersion);
  const floor = parseSemver(minLegacyVersion);
  if (!host || !cli || !floor) return false;
  if (host.major !== cli.major) return false;
  return compareSemver(hostVersion!, minLegacyVersion) >= 0;
}
