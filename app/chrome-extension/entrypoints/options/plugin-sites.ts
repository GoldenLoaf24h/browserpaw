import {
  normalizeLearningHost,
  type MarketplacePluginView,
  type MediaDependencyTool,
} from 'chrome-mcp-shared';

const sites = [
  ['x.com', 'X (Twitter)', '推特 X', 'x', 'twitter.com'],
  ['zhihu.com', 'Zhihu', '知乎', 'zhihu'],
  ['bilibili.com', 'Bilibili', '哔哩哔哩', 'bilibili'],
  ['xiaohongshu.com', 'Xiaohongshu', '小红书', 'redbook', 'xhslink.com'],
  ['reddit.com', 'Reddit', 'Reddit', 'reddit'],
  ['github.com', 'GitHub'],
  ['youtube.com', 'YouTube', '', '', 'youtu.be'],
  ['npmjs.com', 'npm', '', '', 'npmjs.org'],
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

const MEDIA_TOOL_MAP: Record<string, MediaDependencyTool[]> = {
  'youtube-video-read': ['yt-dlp', 'ffmpeg'],
  'youtube-search-videos': ['yt-dlp', 'ffmpeg'],
  'bilibili-video-detail': ['yt-dlp', 'ffmpeg'],
  'bilibili-popular-videos': ['yt-dlp', 'ffmpeg'],
  'x-post-detail': ['yt-dlp', 'gallery-dl'],
  'xiaohongshu-visible-search': ['gallery-dl', 'yt-dlp'],
};

export function pluginMediaTools(plugin: MarketplacePluginView): MediaDependencyTool[] {
  if (MEDIA_TOOL_MAP[plugin.id]) return MEDIA_TOOL_MAP[plugin.id];
  if (plugin.category === 'video') return ['yt-dlp', 'ffmpeg'];
  return [];
}

export function hasMediaExport(plugin: MarketplacePluginView) {
  return pluginMediaTools(plugin).length > 0;
}
