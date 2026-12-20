import {
  normalizeLearningHost,
  pluginMediaToolsFor,
  resolveMarketplaceSourceLabel,
  type MarketplacePluginView,
  type MarketplaceSourceLabel,
  type MediaDependencyTool,
} from 'chrome-mcp-shared';

const sites = [
  ['x.com', 'X (Twitter)', '推特 X', 'x', 'twitter.com'],
  ['zhihu.com', 'Zhihu', '知乎', 'zhihu'],
  ['bilibili.com', 'Bilibili', '哔哩哔哩', 'bilibili'],
  ['xiaohongshu.com', 'Xiaohongshu', '小红书', 'redbook', 'xhslink.com'],
  ['reddit.com', 'Reddit', 'Reddit', 'reddit'],
  ['github.com', 'GitHub', '', 'github'],
  ['youtube.com', 'YouTube', '', '', 'youtu.be'],
  ['npmjs.com', 'npm', '', 'npm', 'npmjs.org'],
  ['douban.com', 'Douban', '豆瓣'],
  ['v2ex.com', 'V2EX'],
  ['news.ycombinator.com', 'Hacker News'],
  ['developer.mozilla.org', 'MDN'],
  ['arxiv.org', 'arXiv'],
] as const;

export function pluginSite(plugin: MarketplacePluginView) {
  const host = normalizeLearningHost(plugin.domains[0])?.replace(/^www\./, '');
  const site =
    host &&
    sites.find(([domain, , , , alias]) =>
      [domain, alias].some((name) => name && (host === name || host.endsWith(`.${name}`))),
    );
  const [domain, name, chinese, icon] = site || [];
  return {
    key: domain || host || `plugin:${plugin.id}`,
    domain: domain || host,
    name: name || host || plugin.name,
    nameZh: chinese || name || host || plugin.nameZh || plugin.name,
    icon,
  };
}

export type PluginSite = ReturnType<typeof pluginSite> & { plugins: MarketplacePluginView[] };

export const SITE_SOURCE_LABEL_ORDER: readonly MarketplaceSourceLabel[] = [
  'official',
  'learned',
  'custom',
  'reviewed-third-party',
  'imported-third-party',
];

export function pluginSourceLabel(plugin: MarketplacePluginView): MarketplaceSourceLabel {
  if (plugin.trustTier === 'reviewed-third-party') return 'reviewed-third-party';
  if (plugin.trustTier === 'imported-third-party') return 'imported-third-party';
  if (
    plugin.sourceLabel &&
    SITE_SOURCE_LABEL_ORDER.includes(plugin.sourceLabel) &&
    !(plugin.sourceLabel === 'official' && plugin.trustTier && plugin.trustTier !== 'official')
  ) {
    return plugin.sourceLabel;
  }
  return resolveMarketplaceSourceLabel(plugin);
}

export interface SiteBlockSummary {
  totalCount: number;
  installedCount: number;
  activeCount: number;
  sourceLabels: MarketplaceSourceLabel[];
  hasLoginRequired: boolean;
  hasProfileRequired: boolean;
  mediaTools: MediaDependencyTool[];
  researchCapableCount: number;
  researchEnabledCount: number;
}

export function summarizeSiteBlock(site: PluginSite): SiteBlockSummary {
  const labelSet = new Set<MarketplaceSourceLabel>();
  const mediaSet = new Set<MediaDependencyTool>();
  let installedCount = 0;
  let activeCount = 0;
  let hasLoginRequired = false;
  let hasProfileRequired = false;
  let researchCapableCount = 0;
  let researchEnabledCount = 0;

  for (const plugin of site.plugins) {
    labelSet.add(pluginSourceLabel(plugin));
    if (plugin.installed) installedCount += 1;
    if (plugin.active) activeCount += 1;
    if (plugin.loginRequired) hasLoginRequired = true;
    if (plugin.profileRequired) hasProfileRequired = true;
    if (plugin.researchCapable !== false && plugin.domains.length > 0) {
      researchCapableCount += 1;
    }
    if (plugin.researchEnabled) researchEnabledCount += 1;
    for (const tool of pluginMediaTools(plugin)) mediaSet.add(tool);
  }

  return {
    totalCount: site.plugins.length,
    installedCount,
    activeCount,
    sourceLabels: SITE_SOURCE_LABEL_ORDER.filter((label) => labelSet.has(label)),
    hasLoginRequired,
    hasProfileRequired,
    mediaTools: [...mediaSet],
    researchCapableCount,
    researchEnabledCount,
  };
}

export function groupPlugins(plugins: MarketplacePluginView[]): PluginSite[] {
  const groups = new Map<string, PluginSite>();
  for (const plugin of plugins) {
    const site = pluginSite(plugin);
    const group = groups.get(site.key);
    if (group) group.plugins.push(plugin);
    else groups.set(site.key, { ...site, plugins: [plugin] });
  }
  return [...groups.values()];
}

export function pluginMediaTools(plugin: MarketplacePluginView): MediaDependencyTool[] {
  if (plugin.mediaTools?.length) return [...plugin.mediaTools];
  return pluginMediaToolsFor(plugin.id, plugin.category);
}

export function hasMediaExport(plugin: MarketplacePluginView) {
  return pluginMediaTools(plugin).length > 0;
}
