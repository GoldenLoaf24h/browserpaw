import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { MarketplacePluginView } from 'chrome-mcp-shared';
import {
  groupPlugins,
  pluginSourceLabel,
  summarizeSiteBlock,
} from '../entrypoints/options/plugin-sites';

const optionsRoot = path.resolve(__dirname, '../entrypoints/options');

function makePlugin(overrides: Partial<MarketplacePluginView> = {}): MarketplacePluginView {
  return {
    id: 'x-search-thread',
    name: 'X search',
    nameZh: 'X 搜索',
    description: 'Search visible posts',
    descriptionZh: '搜索可见帖子',
    category: 'social',
    iconKey: 'cat-social',
    domains: ['x.com', 'twitter.com'],
    version: '5.2.0',
    installed: false,
    active: false,
    disabled: false,
    sourceType: 'builtin',
    trustTier: 'official',
    sourceLabel: 'official',
    ...overrides,
  };
}

describe('FX-10 website block grouping and source provenance', () => {
  it('preserves distinct source labels inside a single website block and never disguises third-party as official', () => {
    const official = makePlugin({
      id: 'x-post-detail',
      installed: true,
      active: true,
      loginRequired: true,
      researchCapable: true,
      researchEnabled: true,
      mediaTools: ['yt-dlp', 'gallery-dl'],
    });
    const learned = makePlugin({
      id: 'x-learned-bookmarks',
      name: 'Learned X bookmarks',
      sourceType: 'agent',
      trustTier: undefined,
      sourceLabel: 'learned',
      installed: true,
      active: true,
      learnedId: 'x-learned-bookmarks',
    });
    const custom = makePlugin({
      id: 'x-custom-reader',
      name: 'Local custom X reader',
      sourceType: 'recipe',
      installSource: 'custom',
      trustTier: undefined,
      sourceLabel: 'custom',
      installed: true,
      active: false,
    });
    const reviewed = makePlugin({
      id: 'x-community-thread',
      name: 'Community X thread',
      trustTier: 'reviewed-third-party',
      sourceLabel: 'official',
    });
    const imported = makePlugin({
      id: 'x-imported-helper',
      name: 'Imported X helper',
      trustTier: 'imported-third-party',
      sourceLabel: 'official',
      installed: true,
      active: false,
    });

    expect(pluginSourceLabel(official)).toBe('official');
    expect(pluginSourceLabel(learned)).toBe('learned');
    expect(pluginSourceLabel(custom)).toBe('custom');
    expect(pluginSourceLabel(reviewed)).toBe('reviewed-third-party');
    expect(pluginSourceLabel(imported)).toBe('imported-third-party');

    const sites = groupPlugins([official, learned, custom, reviewed, imported]);
    expect(sites).toHaveLength(1);
    expect(sites[0].key).toBe('x.com');

    const summary = summarizeSiteBlock(sites[0]);
    expect(summary).toEqual({
      totalCount: 5,
      installedCount: 4,
      activeCount: 2,
      sourceLabels: [
        'official',
        'learned',
        'custom',
        'reviewed-third-party',
        'imported-third-party',
      ],
      hasLoginRequired: true,
      hasProfileRequired: false,
      mediaTools: ['yt-dlp', 'gallery-dl'],
      researchCapableCount: 5,
      researchEnabledCount: 1,
    });
  });
});

describe('FX-10 Overview search entry, progressive settings, and stable motion contracts', () => {
  const overviewSource = fs.readFileSync(
    path.join(optionsRoot, 'components/OverviewTab.vue'),
    'utf8',
  );
  const searchPanelSource = fs.readFileSync(
    path.join(optionsRoot, 'components/SearchCorePanel.vue'),
    'utf8',
  );
  const baseCssSource = fs.readFileSync(path.join(optionsRoot, 'styles/base.css'), 'utf8');
  const animatedNumberSource = fs.readFileSync(
    path.join(optionsRoot, 'components/AnimatedNumber.vue'),
    'utf8',
  );
  const marketplaceSource = fs.readFileSync(
    path.join(optionsRoot, 'components/MarketplaceTab.vue'),
    'utf8',
  );
  const composableSource = fs.readFileSync(
    path.join(optionsRoot, 'composables/useOptionsCenter.ts'),
    'utf8',
  );

  it('places the combined search entry prominently in Overview without ResizeObserver loops', () => {
    expect(overviewSource).toContain('<SearchCorePanel />');
    expect(overviewSource.indexOf('<SearchCorePanel />')).toBeLessThan(
      overviewSource.indexOf('<InsightCharts'),
    );
    expect(searchPanelSource).not.toContain('ResizeObserver');
    expect(searchPanelSource).not.toMatch(/<select(?:\s|>)/);
  });

  it('implements keyboard submit, progressive disclosure, opt-in default-off checkbox, secret clearing, and reduced-motion', () => {
    expect(searchPanelSource).toContain('@submit.prevent="runCombinedSearch"');
    expect(searchPanelSource).toContain('@keydown.escape.prevent="clearQuery"');
    expect(searchPanelSource).toContain('aria-controls="search-core-settings-drawer"');
    expect(searchPanelSource).toContain(':aria-expanded="settingsOpen"');
    expect(searchPanelSource).toContain('id="auto-add-research-plugins"');
    expect(searchPanelSource).toContain(
      ':checked="searchCoreConfig.autoAddResearchPlugins === true"',
    );
    expect(searchPanelSource).toContain('type="password"');
    expect(searchPanelSource).toContain('autocomplete="new-password"');
    expect(searchPanelSource).toContain("keyDraftSecret[provider] = ''");
    expect(searchPanelSource).toContain('cancelCombinedSearch');
    expect(searchPanelSource).toContain('refreshCombinedSearch');
    expect(searchPanelSource).toContain('v-model="researchDomain"');
    expect(searchPanelSource).toContain('crawlPages === count');
    expect(searchPanelSource).toContain('combinedSearchResult.pages');
    expect(searchPanelSource).toContain('safeHttpUrl(page.finalUrl)');
    expect(searchPanelSource).toContain('searchHubFound');
    expect(searchPanelSource).toContain('ENOUGH_RESULTS');
    expect(searchPanelSource).toContain('crawlStopLabel(combinedSearchResult.stopReason)');
    expect(searchPanelSource).toContain('searchDetails?.attemptedSources');
    expect(searchPanelSource).toContain('searchDetails?.staleAgeMs');
    expect(searchPanelSource).toContain("key.health === 'healthy'");
    expect(searchPanelSource).toContain('parsed.username || parsed.password');
    expect(searchPanelSource).toContain('search-escalation-box');
    expect(searchPanelSource).toContain('safeHttpUrl(');
    expect(searchPanelSource).not.toContain('local-manage-bar');
    expect(searchPanelSource).not.toContain('openLocalManageUrl');
    expect(searchPanelSource).not.toContain('manageUrl');
    expect(searchPanelSource).toContain('search-loopback-note');
    expect(baseCssSource).toContain("input[type='password']");
    expect(baseCssSource).toContain("[type='password']");
    expect(searchPanelSource).toContain('@media (prefers-reduced-motion: reduce)');
  });

  it('keeps AnimatedNumber concurrent with stable width and reduced-motion safety', () => {
    expect(animatedNumberSource).not.toContain('mode="out-in"');
    expect(animatedNumberSource).toContain('grid-area: 1 / 1');
    expect(animatedNumberSource).toContain('minWidth: reservedWidth');
    expect(animatedNumberSource).toContain('font-variant-numeric: tabular-nums');
    expect(animatedNumberSource).toContain('@media (prefers-reduced-motion: reduce)');
  });

  it('removes custom as a primary category and wires Search Core actions', () => {
    const categoryBlock = composableSource.slice(
      composableSource.indexOf('const categoryFilters'),
      composableSource.indexOf('const categoryCounts'),
    );
    expect(categoryBlock).not.toContain("value: 'custom'");
    expect(marketplaceSource).toContain('siteSourceBadges(site)');
    expect(marketplaceSource).toContain('summarizeSiteBlock(site)');
    expect(marketplaceSource).toContain('toggleResearchPlugin');
    expect(marketplaceSource).toContain('<ViewStack motion="soft"');
    expect(marketplaceSource).toContain(':key="marketplaceView"');
    expect(marketplaceSource).not.toContain(':key="`grid-');
    expect(marketplaceSource).not.toContain('isViewSwitching');
    expect(marketplaceSource).not.toContain('data-animate=');
    expect(marketplaceSource).toMatch(
      /\.featured-fold\s*\{[\s\S]*?transition:\s*grid-template-rows\s+320ms/,
    );
    expect(marketplaceSource).toContain('height: 106px');
    expect(marketplaceSource).toContain('height: 56px');
    expect(marketplaceSource).toContain('text-overflow: ellipsis');
    expect(marketplaceSource).toContain('grid-auto-rows: 1fr');
    for (const action of [
      'search_config_get',
      'search_config_set',
      'search_provider_set',
      'search_key_add',
      'search_key_toggle',
      'search_key_remove',
      'search_provider_reset',
      'search_execute',
      'search_cancel',
      'webfetch_execute',
      'local_management_status',
      'profiles_list',
      'plugin_profile_set',
      'xhs_qr_handoff_get',
      'xhs_qr_handoff_dismiss',
    ]) {
      expect(composableSource).toContain(`'${action}'`);
    }

    const xhsPanelSource = fs.readFileSync(
      path.join(optionsRoot, 'components/XiaohongshuProfilePanel.vue'),
      'utf8',
    );
    expect(marketplaceSource).toContain('<XiaohongshuProfilePanel');
    expect(marketplaceSource).toMatch(/<XiaohongshuProfilePanel[\s\S]*?class="shared-tools"/);
    expect(xhsPanelSource).toContain('SettingsSelect');
    expect(xhsPanelSource).toContain('.xhs-profile-panel .secondary-button');
    expect(xhsPanelSource).toContain('xhsHandoff.qrImageDataUrl');
    expect(xhsPanelSource).toContain('dismissXhsHandoff');
    expect(xhsPanelSource).not.toContain('localManagementStatus');
    expect(xhsPanelSource).not.toContain('manageUrl');
    expect(xhsPanelSource).not.toContain('openLocalManageUrl');
    expect(xhsPanelSource).toContain('@media (prefers-reduced-motion: reduce)');

    const appSource = fs.readFileSync(path.join(optionsRoot, 'App.vue'), 'utf8');
    const shellCssSource = fs.readFileSync(path.join(optionsRoot, 'styles/shell.css'), 'utf8');
    expect(appSource).toContain('sidebar-link-row');
    expect(appSource).toContain('sidebarStarGithub');
    expect(appSource).toContain('star-icon');
    expect(shellCssSource).toMatch(
      /\.sidebar-footer\s+\.select-trigger\s*\{[\s\S]*?min-height:\s*36px/,
    );
    expect(shellCssSource).toMatch(/\.sidebar-link-row\s*\{[\s\S]*?height:\s*36px/);
    expect(shellCssSource).toMatch(
      /\.sidebar-link-icon\.star-icon\s+:is\(path,\s*polygon\)\s*\{[\s\S]*?fill:\s*var\(--warning-fill\)/,
    );

    // FX-16: learned capability activation & rollback presentation in LearningPanel and MarketplaceTab
    const learningPanelSource = fs.readFileSync(
      path.join(optionsRoot, 'components/LearningPanel.vue'),
      'utf8',
    );
    expect(composableSource).toContain("'learning.activate'");
    expect(composableSource).toContain("'learning.rollback'");
    expect(composableSource).toContain('pluginRemovedWithLearned');
    expect(learningPanelSource).toContain("'learning.activate'");
    expect(learningPanelSource).toContain("'learning.rollback'");
    expect(learningPanelSource).toContain("'learning.delete'");
    expect(learningPanelSource).toContain('item.verifyCommand');
    expect(learningPanelSource).toContain('learning-capability-row');
    expect(learningPanelSource).toContain('!item.candidateVerified');
    expect(learningPanelSource).toContain('candidateCapabilityBadge');
    expect(learningPanelSource).not.toContain('context learn promote');
    const asideStart = learningPanelSource.indexOf('<aside class="workbench-aside">');
    expect(asideStart).toBeGreaterThan(0);
    expect(learningPanelSource.indexOf("t('learningCapabilitiesTitle')")).toBeLessThan(asideStart);
    expect(learningPanelSource.indexOf("t('learningScheduleTitle')")).toBeGreaterThan(asideStart);
    expect(marketplaceSource).toContain('activateLearnedCapability');
    expect(marketplaceSource).toContain('rollbackLearnedCapability');
    expect(marketplaceSource).toContain('verificationBadgeLabel');
    expect(marketplaceSource).toMatch(
      /plugin\.installed\s*&&\s*\(plugin\.active\s*\|\|\s*!plugin\.hasCandidate\)/,
    );

    // Design system & motion polish contracts (typography protection, custom checkbox, chart tooltip retention)
    expect(baseCssSource).toMatch(/body\s*\{[\s\S]*?font:[\s\S]*?var\(--font-sans\)/);
    expect(baseCssSource).toContain('.paw-checkbox');
    expect(baseCssSource).toContain('.market-overlay-portal');
    expect(searchPanelSource).toContain('coverageLabel(item.coverage)');
    expect(searchPanelSource).toContain('pluginLabel(pluginUsed.pluginId)');
    expect(searchPanelSource).toContain('skeleton-shimmer');
    expect(marketplaceSource).not.toContain('var(--ink-primary)');
    expect(marketplaceSource).not.toMatch(/\.market-scrim\s*\{[^}]*border-radius:/);

    const chartsSource = fs.readFileSync(
      path.join(optionsRoot, 'components/InsightCharts.vue'),
      'utf8',
    );
    expect(chartsSource).toMatch(/class="mini-segmented compare-metric"[\s\S]*?class="mini-thumb"/);
    expect(chartsSource).toContain('displayHovered');
    expect(chartsSource).toContain('displayHoverCell');
  });
});
