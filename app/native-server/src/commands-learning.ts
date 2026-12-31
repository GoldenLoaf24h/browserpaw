import {
  normalizeLearningHost,
  type LearningSettings,
  type ParsedCommand,
} from 'chrome-mcp-shared';
import {
  claimLearningBatch,
  releaseLearningBatch,
  readClaimedEvidence,
  clearLearning,
  configureLearning,
  getLearningStatus,
  listLearningSuggestions,
  runLearning,
  summarizeLearningSuggestion,
} from './activity-learning';
import { argumentCount, CommandError, integer } from './command-utils';
import { browserPawHome } from './learned-recipes';

function learningSuggestions(command: ParsedCommand, homeDir: string, agentId?: string) {
  const { domain, id, limit, brief } = command.options;
  const host = normalizeLearningHost(domain);
  if (domain !== undefined && !host) {
    throw new CommandError('--domain must be an exact hostname without a URL or port.');
  }
  const maxItems = limit === undefined ? 24 : integer(limit, '--limit', 1, 24);
  if (id !== undefined && (limit !== undefined || brief))
    throw new CommandError(
      '--id selects one evidence brief and cannot be combined with --limit or --brief.',
    );
  const suggestions = listLearningSuggestions(homeDir).filter(
    (item) => !host || host === item.host,
  );
  if (id === undefined) {
    const selected = suggestions.slice(0, maxItems);
    return {
      suggestions: selected.map(summarizeLearningSuggestion),
      ...(!brief && selected.length
        ? {
            next: 'In Options, preview and authorize one packet for the Agent ID from context learn status. Then run context learn claim ID.',
          }
        : {}),
      ...(suggestions.length > maxItems ? { total: suggestions.length } : {}),
    };
  }
  const item = suggestions.find((entry) => entry.id === id);
  if (!item) {
    throw new CommandError(
      'No matching retained pattern. Run browserpaw context learn run, then context learn suggest.',
      'learning_suggestion_not_found',
    );
  }
  return readClaimedEvidence(item.id, agentId, homeDir);
}

export function runLearningCommand(
  command: ParsedCommand,
  homeDir = browserPawHome(),
  agentId?: string,
  idle = false,
) {
  argumentCount(
    command,
    [
      'context learn promote',
      'context learn claim',
      'context learn release',
      'context learn complete',
    ].includes(command.name)
      ? 1
      : 0,
  );
  switch (command.name) {
    case 'context learn start': {
      const domain = normalizeLearningHost(command.options.domain);
      if (command.options.domain !== undefined && !domain) {
        throw new CommandError('--domain must be an exact hostname without a URL or port.');
      }
      return configureLearning((settings: LearningSettings) => {
        if (!domain) {
          return settings.hosts.length || settings.excludedHosts
            ? { cliEnabled: true }
            : { cliEnabled: true, excludedHosts: [] };
        }
        if (settings.excludedHosts) {
          throw new CommandError('Site exclusions are active. Change learning sites in Options.');
        }
        if (
          typeof domain === 'string' &&
          !settings.hosts.includes(domain) &&
          settings.clicksEnabled
        ) {
          throw new CommandError('Change allowed sites in Options while click capture is enabled.');
        }
        return {
          ...settings,
          cliEnabled: true,
          hosts:
            typeof domain === 'string' ? [...new Set([...settings.hosts, domain])] : settings.hosts,
        };
      }, homeDir);
    }
    case 'context learn stop':
      return configureLearning(
        (settings: LearningSettings) => ({ ...settings, cliEnabled: false }),
        homeDir,
      );
    case 'context learn status':
      return { ...getLearningStatus(homeDir), ...(agentId ? { agentId } : {}) };
    case 'context learn clear':
      if (command.options.yes !== true)
        throw new CommandError('Pass --yes to delete learning data.');
      return clearLearning(homeDir);
    case 'context learn run':
      return runLearning({ homeDir });
    case 'context learn suggest':
      return learningSuggestions(command, homeDir, agentId);
    case 'context learn claim': {
      if (!agentId)
        throw new CommandError(
          'Identify this Agent session before requesting evidence.',
          'agent_identity_required',
        );
      const claim = claimLearningBatch({
        agentId,
        homeDir,
        suggestionIds: [command.operands[0]],
        idle,
      });
      if (!claim.claimed)
        throw new CommandError(
          'Cannot claim this packet. Check the current Agent, approval, activity and revision in Options.',
          claim.reason ?? 'learning_claim_denied',
        );
      return claim;
    }
    case 'context learn complete':
    case 'context learn release': {
      if (!agentId)
        throw new CommandError('Use the original Agent session.', 'agent_identity_required');
      const response = releaseLearningBatch({
        agentId,
        homeDir,
        batchId: command.operands[0],
        outcome: command.name === 'context learn complete' ? 'completed' : 'released',
      });
      if (!response.released)
        throw new CommandError(
          'This claim is no longer available to the current Agent.',
          response.reason ?? 'learning_release_denied',
        );
      return response;
    }
    case 'context learn promote':
      throw new CommandError(
        'Direct promotion without Agent analysis is disabled. Inspect suggestions with `browserpaw context learn suggest`, curate and optimize the workflow as an Agent with origin "learned" and curation { by: "agent", summary }, save via `browserpaw recipe save`, then verify with `browserpaw recipe validate ID`.',
        'agent_curation_required',
      );
    default:
      throw new CommandError(`Unsupported local learning command ${command.name}.`);
  }
}
