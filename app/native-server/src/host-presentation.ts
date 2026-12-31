import {
  CLI_HOST_PROTOCOL_RANGE,
  CURRENT_VERSION,
  HOST_CLI_CAPABILITIES,
  type CallToolResult,
  type MarketplaceCapabilitySummary,
  type ParsedCommand,
  type ProtocolNegotiationSummary,
} from 'chrome-mcp-shared';
import { commandDisplayAgent } from './command-tab-reservation';
import {
  browserPawHome,
  indexedRouteHints,
  loadLearnedWorkflows,
  resolvePluginRoute,
  routableWorkflows,
} from './learned-recipes';
import { readNativePreferences } from './preferences';
import {
  NATIVE_FALLBACK_COMMAND,
  buildCapabilitySummaryFromState,
  computeTreePreview,
  dedupeIdenticalDiffText,
  formatAgentTextDiffSummary,
  type PresentationFields,
} from './result-presentation';

const MAX_ROUTE_HINT_SCOPES = 256;
const lastRouteHintByScope = new Map<string, string>();

export function resetRouteHintDedupeForTests(): void {
  lastRouteHintByScope.clear();
}

function rememberRouteHintSignature(scopeKey: string, signature: string | undefined): void {
  lastRouteHintByScope.delete(scopeKey);
  if (!signature) return;
  lastRouteHintByScope.set(scopeKey, signature);
  while (lastRouteHintByScope.size > MAX_ROUTE_HINT_SCOPES) {
    const oldest = lastRouteHintByScope.keys().next().value;
    if (oldest === undefined) break;
    lastRouteHintByScope.delete(oldest);
  }
}

function isFields(value: unknown): value is PresentationFields {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export interface UnifiedCapabilityRuntime {
  nativeProtocol?: ProtocolNegotiationSummary | null;
  hostBuildFingerprint?: string;
}

export interface UnifiedCapabilityCatalog {
  summary: MarketplaceCapabilitySummary;
  hostVersion: string;
  hostBuildFingerprint?: string;
  protocols: {
    cliHost: {
      range: { min: number; max: number };
      capabilities: string[];
    };
    native?: ProtocolNegotiationSummary;
  };
  nativeFallback: string;
  pluginsMandatory: false;
  workflows: Array<{
    id: string;
    name: string;
    kind: string;
    status: string;
    command: string;
    domains: string[];
    routable: boolean;
  }>;
}

export function buildUnifiedCapabilitySummary(
  homeDir = browserPawHome(),
  runtime?: UnifiedCapabilityRuntime,
): MarketplaceCapabilitySummary {
  const pureCore = readNativePreferences(homeDir).pureCore;
  const activeWorkflows = loadLearnedWorkflows(homeDir, {
    includeCandidates: false,
    includeBundled: !pureCore,
  });
  const routable = routableWorkflows(homeDir);
  return buildCapabilitySummaryFromState({
    pureCore,
    activeWorkflowCount: activeWorkflows.length,
    routableWorkflowCount: routable.length,
    nativeProtocol: runtime?.nativeProtocol,
  });
}

export function buildUnifiedCapabilityCatalog(
  homeDir = browserPawHome(),
  runtime?: UnifiedCapabilityRuntime,
): UnifiedCapabilityCatalog {
  const pureCore = readNativePreferences(homeDir).pureCore;
  const activeWorkflows = loadLearnedWorkflows(homeDir, {
    includeCandidates: false,
    includeBundled: !pureCore,
  });
  const routableIds = new Set(routableWorkflows(homeDir).map((entry) => entry.id));
  const summary = buildCapabilitySummaryFromState({
    pureCore,
    activeWorkflowCount: activeWorkflows.length,
    routableWorkflowCount: routableIds.size,
    nativeProtocol: runtime?.nativeProtocol,
  });
  return {
    summary,
    hostVersion: CURRENT_VERSION,
    ...(runtime?.hostBuildFingerprint
      ? { hostBuildFingerprint: runtime.hostBuildFingerprint }
      : {}),
    protocols: {
      cliHost: {
        range: { ...CLI_HOST_PROTOCOL_RANGE },
        capabilities: [...HOST_CLI_CAPABILITIES],
      },
      ...(runtime?.nativeProtocol ? { native: runtime.nativeProtocol } : {}),
    },
    nativeFallback: NATIVE_FALLBACK_COMMAND,
    pluginsMandatory: false,
    workflows: activeWorkflows.map((entry) => ({
      id: entry.id,
      name: entry.name,
      kind: entry.kind,
      status: entry.status,
      command: entry.command,
      domains: [...entry.domains],
      routable: routableIds.has(entry.id),
    })),
  };
}

export function resolveUnifiedPluginRoute(
  url: string,
  operands: string[],
  id?: string,
  homeDir = browserPawHome(),
) {
  const resolved = resolvePluginRoute(url, operands, id, homeDir);
  return {
    ...resolved,
    nativeFallback: NATIVE_FALLBACK_COMMAND,
    source: 'host' as const,
  };
}

function extractPayloadSlot(result: CallToolResult): {
  data: PresentationFields;
  target: 'structured' | 'content';
  contentIndex?: number;
} | null {
  if (result.structuredContent && isFields(result.structuredContent)) {
    return { data: result.structuredContent, target: 'structured' };
  }
  const content = result.content || [];
  for (let index = content.length - 1; index >= 0; index--) {
    const item = content[index];
    if (item.type !== 'text' || typeof item.text !== 'string') continue;
    try {
      const parsed = JSON.parse(item.text) as unknown;
      if (isFields(parsed)) {
        return { data: parsed, target: 'content', contentIndex: index };
      }
    } catch {
      // Preserve non-JSON diagnostic text blocks.
    }
  }
  return null;
}

function updateResultPayloadInPlace(
  result: CallToolResult,
  nextData: PresentationFields,
  slot: { target: 'structured' | 'content'; contentIndex?: number },
): CallToolResult {
  if (slot.target === 'structured') {
    return {
      ...result,
      structuredContent: nextData,
    };
  }
  const content = [...(result.content || [])];
  const existing = slot.contentIndex !== undefined ? content[slot.contentIndex] : undefined;
  if (slot.contentIndex !== undefined && existing?.type === 'text') {
    content[slot.contentIndex] = { ...existing, text: JSON.stringify(nextData) };
    return {
      ...result,
      content,
    };
  }
  return {
    ...result,
    structuredContent: nextData,
  };
}

export function applyHostResultPresentation(
  result: CallToolResult,
  command: ParsedCommand,
  homeDir = browserPawHome(),
): CallToolResult {
  const slot = extractPayloadSlot(result);
  if (!slot) return result;

  let mutated = false;
  const next: PresentationFields = { ...slot.data };
  const parsedMaxChars =
    typeof command.options['max-chars'] === 'string'
      ? Math.min(Number(command.options['max-chars']), 30000)
      : 8000;
  const forcePreviewFor = (treeString: string) =>
    Number.isFinite(parsedMaxChars) && treeString.length > parsedMaxChars;

  if (command.name === 'observe') {
    if (typeof next.treeString === 'string' && typeof next.treePreview !== 'string') {
      const preview = computeTreePreview(
        next.treeString,
        command.options['max-chars'],
        forcePreviewFor(next.treeString),
      );
      if (preview !== undefined) {
        next.treePreview = preview;
        mutated = true;
      }
    }
    const url = next.url ?? next.tabUrl;
    if (
      next.matchedRecipes === undefined &&
      !command.options.cursor &&
      !result.isError &&
      typeof url === 'string' &&
      /^https?:\/\//i.test(url)
    ) {
      try {
        const hints = indexedRouteHints(url, homeDir);
        const agentKey = commandDisplayAgent.getStore() ?? 'default';
        const taskKey = typeof command.options.task === 'string' ? command.options.task : '';
        const tabKey =
          typeof next.tabId === 'number'
            ? String(next.tabId)
            : typeof command.options.tab === 'string'
              ? command.options.tab
              : 'active';
        const scopeKey = `${homeDir}|${agentKey}|${taskKey}|${tabKey}`;
        const previous = lastRouteHintByScope.get(scopeKey);
        const signature = hints.length ? `${url}|${JSON.stringify(hints)}` : undefined;
        if (!signature) {
          rememberRouteHintSignature(scopeKey, undefined);
        } else if (previous !== signature) {
          next.matchedRecipes = hints;
          mutated = true;
          rememberRouteHintSignature(scopeKey, signature);
        }
      } catch {
        // Keep observation resilient if local routing index is unreadable.
      }
    }
  }

  if (isFields(next.observation) && typeof next.observation.treeString === 'string') {
    const obsPreview =
      typeof next.observation.treePreview === 'string'
        ? undefined
        : computeTreePreview(
            next.observation.treeString,
            command.options['max-chars'],
            forcePreviewFor(next.observation.treeString),
          );
    if (obsPreview !== undefined) {
      next.observation = {
        ...next.observation,
        treePreview: obsPreview,
      };
      mutated = true;
    }
  }
  if (
    isFields(next.observation) &&
    typeof next.observation.changeSummary !== 'string' &&
    isFields(next.observation.diffMeta)
  ) {
    const obsSummary = formatAgentTextDiffSummary(next.observation);
    if (obsSummary !== undefined) {
      next.observation = {
        ...next.observation,
        changeSummary: obsSummary,
      };
      mutated = true;
    }
  }

  if (dedupeIdenticalDiffText(next)) {
    mutated = true;
  }

  if (typeof next.changeSummary !== 'string' && isFields(next.diffMeta)) {
    const summary = formatAgentTextDiffSummary(next);
    if (summary !== undefined) {
      next.changeSummary = summary;
      mutated = true;
    }
  }

  if (!mutated) return result;
  return updateResultPayloadInPlace(result, next, slot);
}
