import {
  normalizeLearningHost,
  type LearningSettings,
  type ParsedCommand,
} from 'chrome-mcp-shared';
import {
  clearLearning,
  configureLearning,
  getLearningStatus,
  listLearningSuggestions,
  runLearning,
} from './activity-learning';
import { argumentCount, CommandError } from './command-utils';
import { browserPawHome, saveRecipeCandidate } from './learned-recipes';
import { recipeCandidateReceipt, recordedRecipe } from './recipe-offline';

export function runLearningCommand(command: ParsedCommand, homeDir = browserPawHome()) {
  argumentCount(command, command.name === 'context learn promote' ? 1 : 0);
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
      return getLearningStatus(homeDir);
    case 'context learn clear':
      if (command.options.yes !== true)
        throw new CommandError('Pass --yes to delete learning data.');
      return clearLearning(homeDir);
    case 'context learn run':
      return runLearning({ homeDir });
    case 'context learn suggest':
      return { suggestions: listLearningSuggestions(homeDir) };
    case 'context learn promote': {
      const id = command.options.id;
      if (typeof id !== 'string') throw new CommandError('Choose a new recipe ID with --id NAME.');
      const suggestion = listLearningSuggestions(homeDir).find(
        (item) => item.id === command.operands[0],
      );
      if (!suggestion) {
        throw new CommandError('Learning suggestion not found. Run context learn run and suggest.');
      }
      const saved = saveRecipeCandidate(
        {
          ...recordedRecipe(id, suggestion.steps),
          origin: 'learned',
          domains: [suggestion.host],
        },
        homeDir,
        { createOnly: true },
      );
      return recipeCandidateReceipt(saved.recipe, saved.file, homeDir);
    }
    default:
      throw new CommandError(`Unsupported local learning command ${command.name}.`);
  }
}
