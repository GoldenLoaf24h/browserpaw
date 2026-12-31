interface BundledRecipeRoute {
  hosts: readonly string[];
  paths: readonly string[];
  excludedFirstSegments?: readonly string[];
}

const bilibili = ['bilibili.com', 'www.bilibili.com', 'm.bilibili.com'];
const douban = [
  'douban.com',
  'www.douban.com',
  'search.douban.com',
  'movie.douban.com',
  'book.douban.com',
];
const github = ['github.com'];
const hackerNews = ['news.ycombinator.com', 'hacker-news.firebaseio.com'];
const googleMaps = ['maps.google.com', 'www.google.com', 'google.com'];
const linkedin = ['linkedin.com', 'www.linkedin.com'];
const reddit = ['reddit.com', 'www.reddit.com', 'old.reddit.com'];
const v2ex = ['v2ex.com', 'www.v2ex.com'];
const x = ['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'];
const youtube = ['youtube.com', 'www.youtube.com', 'm.youtube.com'];
const zhihu = ['zhihu.com', 'www.zhihu.com'];

export const BUNDLED_RECIPE_ROUTES: Readonly<
  Partial<Record<string, readonly BundledRecipeRoute[]>>
> = {
  'arxiv-paper-search': [
    {
      hosts: ['arxiv.org', 'export.arxiv.org'],
      paths: ['/search/?query={{query}}&searchtype=all', '/api/query?search_query=all:{{query}}'],
    },
  ],
  'bilibili-popular-videos': [{ hosts: bilibili, paths: ['/v/popular/all'] }],
  'bilibili-video-detail': [{ hosts: bilibili, paths: ['/video/{{bvid}}'] }],
  'douban-subject-search': [
    {
      hosts: douban,
      paths: ['/search?q={{query}}'],
    },
  ],
  'github-issue-thread': [
    {
      hosts: github,
      paths: ['/{{owner}}/{{repo}}/issues/{{number}}', '/{{owner}}/{{repo}}/pull/{{number}}'],
    },
    { hosts: ['api.github.com'], paths: ['/repos/{{owner}}/{{repo}}/issues/{{number}}'] },
  ],
  'github-releases': [
    {
      hosts: github,
      paths: [
        '/{{owner}}/{{repo}}/releases',
        '/{{owner}}/{{repo}}/releases/latest',
        '/{{owner}}/{{repo}}/releases/tag/{{tag}}',
      ],
    },
  ],
  'github-repo-readme': [
    {
      hosts: github,
      paths: ['/{{owner}}/{{repo}}'],
      excludedFirstSegments: [
        'account',
        'apps',
        'collections',
        'dashboard',
        'enterprise',
        'explore',
        'features',
        'marketplace',
        'new',
        'notifications',
        'orgs',
        'search',
        'settings',
        'sponsors',
        'topics',
        'trending',
        'users',
      ],
    },
    {
      hosts: ['api.github.com'],
      paths: ['/repos/{{owner}}/{{repo}}', '/repos/{{owner}}/{{repo}}/readme'],
    },
  ],
  'github-repo-search': [
    { hosts: github, paths: ['/search?q={{query}}&type=repositories'] },
    { hosts: ['api.github.com'], paths: ['/search/repositories?q={{query}}'] },
  ],
  'google-maps-place-detail': [
    { hosts: googleMaps, paths: ['/maps/place/{{placeName}}', '/maps/search/{{query}}'] },
  ],
  'google-maps-place-reviews': [
    { hosts: googleMaps, paths: ['/maps/place/{{placeName}}', '/maps/search/{{query}}'] },
  ],
  'google-maps-place-search': [
    { hosts: googleMaps, paths: ['/maps/search/{{query}}', '/maps/search?q={{query}}'] },
  ],
  'hackernews-top-stories': [
    {
      hosts: hackerNews,
      paths: [
        '/news',
        '/item?id={{storyId}}',
        '/v0/{{feed}}stories.json',
        '/v0/item/{{storyId}}.json',
      ],
    },
  ],
  'mdn-search': [
    {
      hosts: ['developer.mozilla.org'],
      paths: ['/en-US/search?q={{query}}', '/api/v1/search?q={{query}}'],
    },
  ],
  'linkedin-company-read': [{ hosts: linkedin, paths: ['/company/{{companySlug}}'] }],
  'linkedin-job-detail': [{ hosts: linkedin, paths: ['/jobs/view/{{jobId}}'] }],
  'linkedin-job-search': [{ hosts: linkedin, paths: ['/jobs/search?keywords={{keywords}}'] }],
  'linkedin-profile-read': [{ hosts: linkedin, paths: ['/in/{{profileHandle}}'] }],
  'npm-compare': [
    {
      hosts: ['npmjs.com', 'www.npmjs.com'],
      paths: ['/package/{{package}}', '/package/{{scope}}/{{package}}'],
    },
    {
      hosts: ['registry.npmjs.org'],
      paths: ['/{{package}}/latest', '/{{scope}}/{{package}}/latest'],
    },
    {
      hosts: ['api.npmjs.org'],
      paths: [
        '/downloads/point/last-week/{{package}}',
        '/downloads/point/last-week/{{scope}}/{{package}}',
      ],
    },
  ],
  'reddit-post-read': [{ hosts: reddit, paths: ['/r/{{subreddit}}/comments/{{postId}}/**'] }],
  'reddit-search': [
    { hosts: reddit, paths: ['/search?q={{query}}', '/r/{{subreddit}}/search?q={{query}}'] },
  ],
  'reddit-subreddit-posts': [
    {
      hosts: reddit,
      paths: [
        '/r/{{subreddit}}',
        '/r/{{subreddit}}/hot',
        '/r/{{subreddit}}/new',
        '/r/{{subreddit}}/top',
        '/r/{{subreddit}}/rising',
      ],
    },
  ],
  'v2ex-node-topics': [
    {
      hosts: v2ex,
      paths: [
        '/go/{{node}}',
        '/api/topics/hot.json',
        '/api/topics/latest.json',
        '/api/topics/show.json?node_name={{node}}',
      ],
    },
  ],
  'v2ex-topic-read': [
    {
      hosts: v2ex,
      paths: [
        '/t/{{topicId}}',
        '/api/topics/show.json?id={{topicId}}',
        '/api/replies/show.json?topic_id={{topicId}}',
      ],
    },
  ],
  'x-profile-posts': [
    {
      hosts: x,
      paths: ['/{{username}}'],
      excludedFirstSegments: [
        'about',
        'compose',
        'download',
        'explore',
        'hashtag',
        'home',
        'i',
        'intent',
        'login',
        'logout',
        'messages',
        'notifications',
        'privacy',
        'search',
        'settings',
        'share',
        'signup',
        'tos',
      ],
    },
  ],
  'x-search-thread': [{ hosts: x, paths: ['/search?q={{query}}'] }],
  'x-post-detail': [{ hosts: x, paths: ['/{{author}}/status/{{postId}}'] }],
  'xiaohongshu-visible-search': [
    {
      hosts: ['www.xiaohongshu.com', 'xiaohongshu.com'],
      paths: ['/search_result?keyword={{query}}', '/search_result'],
    },
  ],
  'xiaohongshu-dots-search': [
    {
      hosts: ['www.xiaohongshu.com', 'xiaohongshu.com'],
      paths: ['/ai_chat_tab?searchKeyWord={{query}}', '/ai_chat_tab'],
    },
  ],
  'xiaohongshu-note-detail': [
    {
      hosts: ['www.xiaohongshu.com', 'xiaohongshu.com'],
      paths: [
        '/explore/{{noteId}}',
        '/discovery/item/{{noteId}}',
        '/search_result/{{noteId}}',
        '/user/profile/{{authorId}}/{{noteId}}',
      ],
    },
  ],
  'xiaohongshu-author-summary': [
    {
      hosts: ['www.xiaohongshu.com', 'xiaohongshu.com'],
      paths: ['/user/profile/{{userId}}'],
    },
  ],
  'xiaohongshu-media-discovery': [
    {
      hosts: ['www.xiaohongshu.com', 'xiaohongshu.com'],
      paths: [
        '/explore/{{noteId}}',
        '/discovery/item/{{noteId}}',
        '/search_result/{{noteId}}',
        '/user/profile/{{authorId}}/{{noteId}}',
      ],
    },
  ],
  'x-visible-thread': [
    { hosts: x, paths: ['/{{author}}/status/{{postId}}', '/i/web/status/{{postId}}'] },
  ],
  'youtube-search-videos': [{ hosts: youtube, paths: ['/results?search_query={{query}}'] }],
  'youtube-video-read': [
    { hosts: youtube, paths: ['/watch?v={{videoId}}'] },
    { hosts: ['youtu.be'], paths: ['/{{videoId}}'] },
  ],
  'zhihu-public-search': [
    {
      hosts: zhihu,
      paths: ['/search?type=content&q={{query}}'],
    },
  ],
};
