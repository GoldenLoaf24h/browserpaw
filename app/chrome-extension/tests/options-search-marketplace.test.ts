import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  TOAST_DURATION_MS,
  formatToastMessage,
  isSearchProviderReady,
} from '../entrypoints/options/composables/useOptionsCenter';
import type {
  MarketplacePluginView,
  SearchKeyHealthState,
  SearchProviderConfigView,
} from 'chrome-mcp-shared';
import {
  compactCapabilityName,
  siteCapabilityPreview,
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
  it('trims the official site prefix only, preserving user names and unrelated initials', () => {
    const official = makePlugin();
    const [site] = groupPlugins([official]);
    expect(compactCapabilityName(site, official, 'X 可见主题串读取')).toBe('可见主题串');
    expect(compactCapabilityName(site, official, 'X post reader')).toBe('post');
    expect(compactCapabilityName(site, official, 'XML reader')).toBe('XML');
    const custom = makePlugin({
      sourceLabel: 'custom',
      trustTier: undefined,
      sourceType: 'recipe',
      installSource: 'custom',
    });
    expect(compactCapabilityName(site, custom, 'X local reader')).toBe('X local reader');
    const notes = makePlugin({ domains: ['xiaohongshu.com'] });
    expect(compactCapabilityName(groupPlugins([notes])[0], notes, '小红书点点 AI 搜索')).toBe(
      '点点 AI 搜索',
    );
  });

  it('shows the most informative complete actions and counts only the remainder', () => {
    const plugins = [
      'xiaohongshu-visible-search',
      'xiaohongshu-dots-search',
      'xiaohongshu-note-detail',
      'xiaohongshu-author-summary',
      'xiaohongshu-media-discovery',
    ].map((id) => makePlugin({ id, domains: ['xiaohongshu.com'] }));
    const [site] = groupPlugins(plugins);
    const names = [
      '小红书笔记搜索',
      '小红书点点 AI 搜索',
      '小红书笔记详情',
      '小红书博主主页',
      '小红书图文/视频资源发现',
    ];
    expect(siteCapabilityPreview(site, names, 'zh-CN')).toEqual({
      preview: '笔记搜索 · 点点 AI 搜索',
      more: 3,
      highlight: '点点 AI 搜索',
      full: names.join(' · '),
    });
    const [subset] = groupPlugins([plugins[2]]);
    expect(siteCapabilityPreview(subset, [names[2]], 'zh-CN')).toMatchObject({
      highlight: '笔记详情',
      more: 0,
    });
  });

  it('keeps the primary X actions visible without clipping translated text', () => {
    const [site] = groupPlugins(
      ['x-search-thread', 'x-post-detail', 'x-visible-thread', 'x-user-posts'].map((id) =>
        makePlugin({ id }),
      ),
    );
    const names = ['Post search', 'Article and media reader', 'Visible threads', 'User posts'];
    expect(siteCapabilityPreview(site, names, 'en')).toEqual({
      preview: 'Search · Articles & media',
      more: 2,
      highlight: 'Threads',
      full: names.join(' · '),
    });
  });

  it('does not promote a custom name to an official highlight or split a long action', () => {
    const [site] = groupPlugins([
      makePlugin({ id: 'x-visible-thread', sourceLabel: 'custom' }),
      makePlugin(),
    ]);
    const local = 'My personal research workflow with notes';
    expect(siteCapabilityPreview(site, [local, 'X search'], 'en')).toMatchObject({
      preview: local,
      more: 1,
      highlight: local,
    });
  });
});

describe('FX-10 Overview search entry, progressive settings, and stable motion contracts', () => {
  it('counts only healthy enabled credentials, including an independently usable fallback', () => {
    function view(health: SearchKeyHealthState, fallback?: SearchKeyHealthState) {
      return {
        kind: 'api',
        enabled: true,
        effectiveKeySource: fallback ? 'both' : 'saved_key',
        envVarStatus: fallback ? 'present' : 'missing',
        keys: [health, fallback].filter(Boolean).map((state) => ({ enabled: true, health: state })),
      } as SearchProviderConfigView;
    }
    expect(isSearchProviderReady(view('cooldown'))).toBe(false);
    expect(isSearchProviderReady(view('unavailable'))).toBe(false);
    expect(isSearchProviderReady(view('auth_failed', 'cooldown'))).toBe(false);
    expect(isSearchProviderReady(view('auth_failed', 'healthy'))).toBe(true);
    expect(isSearchProviderReady({ ...view('healthy'), enabled: false })).toBe(false);
  });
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

  it('locks the root viewport and keeps the verified bridge read-only without duplicate status text', () => {
    const welcome = fs.readFileSync(path.join(optionsRoot, 'components/WelcomeModal.vue'), 'utf8');
    const styles = fs.readFileSync(path.join(optionsRoot, 'styles/welcome.css'), 'utf8');
    const parsed = new DOMParser().parseFromString(welcome, 'text/html');
    const control = parsed.querySelector('template')?.content.querySelector('.test-conn-control');
    expect(control?.querySelector('button')?.getAttribute(':disabled')).toContain(
      "doctorState === 'ok'",
    );
    expect(control?.querySelector('[role=status]')?.classList.contains('sr-only')).toBe(true);
    expect(welcome).toMatch(/connectionOk === true\s*&&\s*response\.data\.healthy === true/);
    expect(baseCssSource).toMatch(/\.sr-only\s*\{[^}]*clip-path:\s*inset\(50%\)/);
    expect(baseCssSource).toContain('html:has(.welcome-screen');
    expect(styles).toMatch(
      /test-conn-control\[data-verified='true'\]:active\s*\{\s*transform:\s*scale/,
    );
  });

  it('keeps the three service cards below the canvas with inline settings above them', () => {
    expect(overviewSource).toContain('<OverviewCanvas />');
    expect(overviewSource).toContain('<WorkflowHeroCard mode="card" />');
    expect(overviewSource).toContain('<SearchCorePanel mode="card" />');
    expect(overviewSource).toContain('<GatewayAccessCard mode="card" />');
    expect(overviewSource).toMatch(
      /<SearchCorePanel\s+v-if="overviewPanel === 'sources'"\s+key="sources"\s+mode="panel"/,
    );
    expect(overviewSource).toContain('overview-hub');
    expect(overviewSource).not.toContain('overview-secondary');
    expect(overviewSource).not.toContain('chartBrushSuccessRate');
    expect(overviewSource).toContain('estimatedTokensSaved');
    expect(overviewSource).toMatch(/unit:\s*'M'/);
    expect(overviewSource).toContain('usageDays');
    expect(overviewSource.indexOf('<OverviewCanvas />')).toBeLessThan(
      overviewSource.indexOf('<WorkflowHeroCard mode="card" />'),
    );
    expect(overviewSource.indexOf('<WorkflowHeroCard mode="card" />')).toBeLessThan(
      overviewSource.indexOf('<SearchCorePanel mode="card" />'),
    );
    expect(overviewSource.indexOf('class="kpi-strip"')).toBeLessThan(
      overviewSource.indexOf('<OverviewCanvas />'),
    );
    expect(overviewSource).not.toContain('<InsightCharts');
    expect(searchPanelSource).not.toContain('ResizeObserver');
    expect(searchPanelSource).not.toMatch(/<select(?:\s|>)/);
  });

  it('renders Search Core as a brand-icon summary card with inline panel settings and real env/verify status', () => {
    expect(searchPanelSource).not.toContain('runCombinedSearch');
    expect(searchPanelSource).not.toContain('search-hub-form');
    expect(searchPanelSource).toContain('<ProviderBrandIcon');
    expect(searchPanelSource).toContain('<SourceFan');
    expect(searchPanelSource).toContain('role="tablist"');
    expect(searchPanelSource).toContain('role="tabpanel"');
    expect(searchPanelSource).toContain('moveFamily');
    expect(searchPanelSource).toContain('class="sources-visual"');
    expect(searchPanelSource).not.toContain('bp-drawer-portal');
    expect(searchPanelSource).toContain('class="bp-settings"');
    expect(searchPanelSource).toContain('verifySearchProvider');
    expect(searchPanelSource).toContain('effectiveKeySource');
    expect(searchPanelSource).toContain('envVarStatus');
    expect(searchPanelSource).toContain('isSearchProviderReady');
    expect(searchPanelSource).toContain('id="auto-add-research-plugins"');
    expect(searchPanelSource).toContain(
      ':checked="searchCoreConfig.autoAddResearchPlugins === true"',
    );
    expect(searchPanelSource).toContain('type="password"');
    expect(searchPanelSource).toContain('autocomplete="new-password"');
    expect(searchPanelSource).toContain("keyDraftSecret[provider] = ''");
    expect(searchPanelSource).toContain("key.health === 'healthy'");
    expect(searchPanelSource).not.toContain('local-manage-bar');
    expect(searchPanelSource).not.toContain('openLocalManageUrl');
    expect(searchPanelSource).not.toContain('manageUrl');
    expect(searchPanelSource).toContain('search-loopback-note');
    expect(searchPanelSource).toContain('panelFanProviders');
    expect(searchPanelSource).toContain('panelFanSites');
    expect(searchPanelSource).toContain('searchProviderErrors');
    expect(searchPanelSource).toContain("searchCoreError && activeFamily !== 'api'");
    expect(searchPanelSource).toContain('currentApiError');
    expect(searchPanelSource).toContain('canToggleProvider');
    expect(searchPanelSource).toContain('CUSTOM_SEARCH_API_TEMPLATES');
    expect(searchPanelSource).toContain('staticQueryParams');
    expect(searchPanelSource).toContain('headersText');
    expect(searchPanelSource).toContain('<SiteIcon');
    expect(searchPanelSource).toContain('plugins: [plugin]');
    expect(searchPanelSource).not.toContain('<i-lucide-puzzle');
    expect(baseCssSource).toContain("input[type='password']");
    expect(baseCssSource).toContain("[type='password']");
    expect(searchPanelSource).toContain('@media (prefers-reduced-motion: reduce)');

    const gatewaySource = fs.readFileSync(
      path.join(optionsRoot, 'components/GatewayAccessCard.vue'),
      'utf8',
    );
    expect(gatewaySource).toContain('configureGatewayTailscale');
    expect(gatewaySource).toContain('gatewayTailscaleTitle');
    expect(gatewaySource).toContain('tailscaleRemoteApiUrl');
    expect(gatewaySource).toContain('tailscaleRemoteMcpUrl');
  });

  it('keeps AnimatedNumber concurrent with stable width and reduced-motion safety', () => {
    expect(animatedNumberSource).not.toContain('mode="out-in"');
    expect(animatedNumberSource).toContain('grid-area: 1 / 1');
    expect(animatedNumberSource).toContain('minWidth: reservedWidth');
    expect(animatedNumberSource).toContain('font-variant-numeric: tabular-nums');
    expect(animatedNumberSource).toContain('@media (prefers-reduced-motion: reduce)');
  });

  it('keeps discovery, source-specific reinstalls and detail bounds in the marketplace', () => {
    expect(marketplaceSource).toContain('autoDiscoverOfficialPlugins');
    expect(marketplaceSource).toContain('@click="toggleAutoDiscoverOfficialPlugins"');
    expect(marketplaceSource).toContain('plugin.stableSource ?? pluginSourceLabel(plugin)');
    expect(marketplaceSource).toContain('pluginStatus(plugin)');
    expect(marketplaceSource).toContain('pluginUninstalledNote');
    expect(marketplaceSource).toContain('pluginReinstall');
    expect(marketplaceSource).toContain('pluginReinstallOfficial');
    expect(marketplaceSource).toContain('reinstallOfficialPlugin(plugin)');
    expect(marketplaceSource).toContain('marketCardEnableReady');
    expect(marketplaceSource).toContain('pluginUpdateOfficial');
    expect(marketplaceSource).toContain('marketplaceRecoveryKind');
    expect(marketplaceSource).toContain('pluginVerifyGuide');
    expect(marketplaceSource).toContain('pluginVerifyCommand');
    expect(marketplaceSource).toContain('new ResizeObserver(updateStageBounds)');
    expect(composableSource).toContain('marketplaceRecoveryKind');
    expect(composableSource).toContain('setPluginActionFailure');
    expect(composableSource).toContain("case 'verification_required'");
    expect(composableSource).toMatch(/setMarketplaceRecovery\(\s*'uninstall'/);
  });

  it('shows backup format, saved choices and conflicts before and after import', () => {
    const backupSource = fs.readFileSync(
      path.join(optionsRoot, 'components/BackupTab.vue'),
      'utf8',
    );
    expect(backupSource).toContain('backupFormatVersion');
    expect(backupSource).toContain('backupUserChoicesCount');
    expect(backupSource).toContain('backupConflictsTitle');
    expect(backupSource).toContain('skippedConflicts');
  });

  it('uses the derived diagnostics in the page summary and the diagnostics tab', () => {
    const diagnosticsSource = fs.readFileSync(
      path.join(optionsRoot, 'components/DiagnosticsTab.vue'),
      'utf8',
    );
    expect(composableSource).toContain('derivedDiagnostics.value.primaryIssue');
    expect(diagnosticsSource).toContain('derivedDiagnostics.nodes');
  });

  it('removes custom as a primary category and wires Search Core actions', () => {
    const categoryBlock = composableSource.slice(
      composableSource.indexOf('const categoryFilters'),
      composableSource.indexOf('const categoryCounts'),
    );
    expect(categoryBlock).not.toContain("value: 'custom'");
    expect(marketplaceSource).toContain('siteSourceBadges(summary.sourceLabels)');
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
    expect(marketplaceSource).toContain('repeat(auto-fill, minmax(min(100%, 220px), 1fr))');
    expect(marketplaceSource).toContain('marketSitesLabel');
    expect(marketplaceSource).not.toContain('class="plugin-source"');
    expect(marketplaceSource).toContain('marketCardInstalled');
    expect(marketplaceSource).toContain('site-card-meta');
    expect(baseCssSource).not.toMatch(/body:has\([^)]*market-overlay-portal/);
    expect(marketplaceSource).toContain("sourceFilter.value === 'all' && labels.length > 1");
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
      'search_provider_verify',
      'search_custom_api_save',
      'search_custom_api_delete',
      'overview_canvas_snapshot',
      'workflow_list',
      'workflow_pin',
      'workflow_resume',
      'workflow_delete',
      'gateway_status',
      'gateway_client_create',
      'gateway_client_update',
      'gateway_client_revoke',
      'gateway_tailscale_configure',
      'profiles_list',
      'plugin_profile_set',
      'xhs_qr_handoff_get',
      'xhs_qr_handoff_dismiss',
    ]) {
      expect(composableSource).toContain(`'${action}'`);
    }
    expect(composableSource).not.toContain("'local_management_status'");
    expect(composableSource).not.toContain('combinedSearchQuery');

    const xhsPanelSource = fs.readFileSync(
      path.join(optionsRoot, 'components/XiaohongshuProfilePanel.vue'),
      'utf8',
    );
    expect(marketplaceSource).toContain('<XiaohongshuProfilePanel');
    expect(marketplaceSource).toMatch(/<XiaohongshuProfilePanel[\s\S]*?class="shared-tools"/);
    expect(xhsPanelSource).toContain('SettingsSelect');
    expect(xhsPanelSource).toContain('selectedProfileStatuses');
    expect(xhsPanelSource).toContain('selectionNeedsReconfirm');
    expect(xhsPanelSource).toContain('xhsProfileUnavailable');
    expect(xhsPanelSource).toContain('.xhs-profile-panel .secondary-button');
    expect(xhsPanelSource).toContain('xhsHandoff.qrImageDataUrl');
    expect(xhsPanelSource).toContain('dismissXhsHandoff');
    expect(xhsPanelSource).not.toContain('localManagementStatus');
    expect(xhsPanelSource).not.toContain('manageUrl');
    expect(xhsPanelSource).not.toContain('openLocalManageUrl');
    expect(xhsPanelSource).toContain('@media (prefers-reduced-motion: reduce)');

    const appSource = fs.readFileSync(path.join(optionsRoot, 'App.vue'), 'utf8');
    const shellCssSource = fs.readFileSync(path.join(optionsRoot, 'styles/shell.css'), 'utf8');
    expect(appSource).not.toContain('page-kicker');
    expect(appSource).toContain('page-summary');
    expect(appSource).toContain('sidebar-link-row');
    expect(appSource).toContain('sidebarStarGithub');
    expect(appSource).toContain('star-icon');
    expect(appSource).toContain('--bp-scroll-comp');
    expect(baseCssSource).toContain('padding-inline-end: var(--bp-scroll-comp, 0px)');
    expect(shellCssSource).toContain('--nav-item-height: 36px');
    expect(shellCssSource).toMatch(/\.nav-sub-item\s*\{[^}]*height:\s*30px/);
    expect(shellCssSource).toMatch(
      /\.sidebar-footer\s+\.select-trigger\s*\{[^}]*min-height:\s*30px/,
    );
    expect(shellCssSource).toMatch(
      /\.sidebar-footer\s+\.select-option\s*\{[^}]*min-height:\s*28px/,
    );
    expect(shellCssSource).toMatch(/\.sidebar-link-row\s*\{[^}]*height:\s*32px/);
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
    expect(learningPanelSource).toContain('context learn suggest --id');
    expect(learningPanelSource).toContain("item.kind === 'skill'");
    expect(learningPanelSource).toContain('learningInterrupted');
    expect(learningPanelSource).toContain('handoffMode');
    expect(learningPanelSource).toContain('learningHandoffTitle');
    expect(learningPanelSource).toContain('learningOutputsTitle');
    expect(learningPanelSource).toContain('bp-learn-hero');
    expect(learningPanelSource).toContain('learning.preview');
    expect(learningPanelSource).toContain('learning.authorize');
    expect(learningPanelSource).toContain('learning.revoke');
    expect(learningPanelSource).toContain('visibleWorkflows');
    expect(learningPanelSource).toContain('receiving-agent');
    expect(learningPanelSource).toContain('context learn claim');
    expect(learningPanelSource).toMatch(/<details[^>]+class="[^"]*learning-settings/);
    expect(learningPanelSource).toContain('learningAgentCronNote');
    expect(learningPanelSource).not.toContain('learningScheduleTitle');
    expect(learningPanelSource).not.toContain('scheduleChoices');
    const asideStart = learningPanelSource.indexOf('<aside class="workbench-aside">');
    expect(asideStart).toBeGreaterThan(0);
    expect(learningPanelSource.indexOf("t('learningHandoffTitle')")).toBeLessThan(asideStart);
    expect(learningPanelSource.indexOf("t('learningOutputsTitle')")).toBeLessThan(asideStart);
    expect(learningPanelSource.indexOf("t('learningRetentionTitle')")).toBeGreaterThan(asideStart);
    expect(marketplaceSource).toContain('activateLearnedCapability');
    expect(marketplaceSource).toContain('rollbackLearnedCapability');
    expect(marketplaceSource).toContain('verificationBadgeLabel');
    expect(marketplaceSource).not.toContain('site-capability-tags');
    expect(marketplaceSource).toContain('detailScope');
    expect(marketplaceSource).toContain('hasSiteScopeSwitch');
    expect(marketplaceSource).toContain('site-card-line2');
    expect(marketplaceSource).toMatch(
      /plugin\.installed\s*&&\s*\(plugin\.active\s*\|\|\s*\(!plugin\.officialCatalogMatch\s*&&\s*\(plugin\.activeOfficialCatalogMatch\s*\|\|\s*\(!plugin\.hasCandidate\s*&&\s*!isOfficialCatalogPlugin\(plugin\)\)\)\)\)/,
    );
    expect(marketplaceSource).toMatch(/plugin\.active\s*&&\s*!plugin\.activeOfficialCatalogMatch/);
    expect(marketplaceSource).toContain('activeOfficialCatalogMatch');
    expect(marketplaceSource).not.toContain(
      'Candidate github-repo-search requires independent verification',
    );

    // Design system & motion polish contracts (typography protection, custom checkbox, chart tooltip retention)
    expect(baseCssSource).toMatch(/body\s*\{[\s\S]*?font:[\s\S]*?var\(--font-sans\)/);
    expect(baseCssSource).toContain('.paw-checkbox');
    expect(baseCssSource).toContain('.market-overlay-portal');
    expect(baseCssSource).toContain('.bp-drawer-portal');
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

  it('normalizes toast messages without periods and expires toasts after 3 seconds', () => {
    expect(TOAST_DURATION_MS).toBe(3_000);
    expect(formatToastMessage('配置已保存。')).toBe('配置已保存');
    expect(formatToastMessage('Saved.')).toBe('Saved');
    expect(formatToastMessage('第一句。第二句。')).toBe('第一句，第二句');
  });

  it('scopes API verification and key errors to the active provider card', () => {
    const panelSource = fs.readFileSync(
      path.join(optionsRoot, 'components/SearchCorePanel.vue'),
      'utf8',
    );
    const composableSource = fs.readFileSync(
      path.join(optionsRoot, 'composables/useOptionsCenter.ts'),
      'utf8',
    );
    const verifyMatch = composableSource.match(
      /async function verifySearchProvider[\s\S]*?\n {2}\}/,
    );
    expect(verifyMatch?.[0]).toContain('setSearchProviderError');
    expect(verifyMatch?.[0]).not.toContain('searchCoreError');
    expect(panelSource).toContain('v-if="searchCoreError && activeFamily !== \'api\'"');
    expect(panelSource).toContain('const currentApiError = computed(() => {');
    expect(panelSource).toMatch(
      /function selectFamily[\s\S]*?selectedApiProvider\.value = null;[\s\S]*?clearSearchCoreError\(\);/,
    );
    expect(panelSource).toContain(
      'toggleSearchApiKey(key.id, !key.enabled, currentApiProvider.provider)',
    );
    expect(panelSource).toContain('removeSearchApiKey(key.id, currentApiProvider.provider)');
  });
});
