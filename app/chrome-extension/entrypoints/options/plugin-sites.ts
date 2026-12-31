import {
  normalizeLearningHost,
  pluginMediaToolsFor,
  resolveMarketplaceSourceLabel,
  type MarketplacePluginView,
  type MarketplaceSourceLabel,
  type MediaDependencyTool,
} from 'chrome-mcp-shared';
import type { ResolvedLanguage } from '@/common/i18n';

const sites = [
  ['x.com', 'X (Twitter)', '推特 X', 'x', 'twitter.com'],
  ['zhihu.com', 'Zhihu', '知乎', 'zhihu'],
  ['bilibili.com', 'Bilibili', '哔哩哔哩', 'bilibili'],
  ['xiaohongshu.com', 'Xiaohongshu', '小红书', 'redbook', 'xhslink.com'],
  ['reddit.com', 'Reddit', 'Reddit', 'reddit'],
  ['github.com', 'GitHub', '', 'github'],
  ['youtube.com', 'YouTube', '', 'youtube', 'youtu.be'],
  ['linkedin.com', 'LinkedIn', '领英', 'linkedin'],
  ['maps.google.com', 'Google Maps', 'Google 地图', 'google-maps', 'google.com'],
  ['npmjs.com', 'npm', '', 'npm', 'npmjs.org'],
  ['douban.com', 'Douban', '豆瓣', 'douban'],
  ['v2ex.com', 'V2EX', '', 'v2ex'],
  ['news.ycombinator.com', 'Hacker News', '', 'hacker-news'],
  ['developer.mozilla.org', 'MDN', '', 'mdn'],
  ['arxiv.org', 'arXiv', '', 'arxiv'],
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

export function compactCapabilityName(
  site: PluginSite,
  plugin: MarketplacePluginView,
  label: string,
) {
  if (pluginSourceLabel(plugin) !== 'official') return label;
  const names = [site.name, site.nameZh, ...(site.key === 'x.com' ? ['X'] : [])];
  const prefix = names.find((name) => {
    if (!label.startsWith(name)) return false;
    return /[\u3400-\u9fff]/u.test(name) || /^\s/.test(label.slice(name.length));
  });
  const action = label.slice(prefix?.length ?? 0).trim();
  return action.replace(/(?:读取| reader)$/iu, '').trim() || label;
}

const cardActions: Readonly<Record<string, readonly [string, string]>> = {
  'x-search-thread': ['Search', '帖子搜索'],
  'x-post-detail': ['Articles & media', '长文与媒体'],
  'x-visible-thread': ['Threads', '主题串'],
  'xiaohongshu-visible-search': ['Note search', '笔记搜索'],
  'xiaohongshu-dots-search': ['Dots AI', '点点 AI 搜索'],
  'github-repo-search': ['Repos', '仓库搜索'],
  'github-repo-readme': ['README', 'README'],
  'youtube-video-read': ['Timed captions', '时间轴字幕'],
  'bilibili-popular-videos': ['Trending', '热门视频'],
  'npm-compare': ['Compare versions & downloads', '版本与周下载量对比'],
  'douban-subject-search': ['Films, books & music', '电影、图书与音乐搜索'],
  'hackernews-top-stories': ['Top, new & best stories', '热门、最新与最佳故事'],
};

const featuredActions = new Set([
  'x-visible-thread',
  'xiaohongshu-dots-search',
  'youtube-video-read',
  'bilibili-popular-videos',
]);

export function siteCapabilityPreview(
  site: PluginSite,
  names: string[],
  language: ResolvedLanguage,
) {
  const labels = site.plugins.map((plugin, index) => {
    const short =
      pluginSourceLabel(plugin) === 'official' &&
      Object.hasOwn(cardActions, plugin.id) &&
      cardActions[plugin.id];
    return short
      ? short[language === 'zh-CN' ? 1 : 0]
      : compactCapabilityName(site, plugin, names[index]);
  });
  const featured = site.plugins.findIndex(
    (plugin) => pluginSourceLabel(plugin) === 'official' && featuredActions.has(plugin.id),
  );
  const shown = labels.slice(0, 3);
  while (shown.length > 1) {
    const units = shown.join('  ').replace(/[\u0100-\u{10ffff}]/gu, 'xx').length;
    const lineBudget = shown.length === labels.length ? 30 : 28;
    if (units <= lineBudget) break;
    shown.pop();
  }
  return {
    preview: shown.join(' · '),
    more: labels.length - shown.length,
    highlight: labels[Math.max(0, featured)],
    full: names.join(' · '),
  };
}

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
