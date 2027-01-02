import lookupTimeZone from '@photostructure/tz-lookup';

type RecipeIdentity = { id: string; source?: { type?: string } };

const jobWindows: Record<string, string> = {
  day: 'r86400',
  week: 'r604800',
  month: 'r2592000',
};

export function resolveBundledStartUrl(
  recipe: RecipeIdentity,
  expanded: string,
  inputs: Record<string, unknown>,
): string {
  if (recipe.source?.type !== 'builtin') return expanded;
  if (recipe.id === 'arxiv-paper-search') {
    const url = new URL(expanded);
    const offset = inputs.cursor ?? (Number(inputs.page ?? 1) - 1) * Number(inputs.limit ?? 30);
    url.searchParams.set('size', '100');
    url.searchParams.set('start', String(offset));
    return url.href;
  }
  if (recipe.id === 'douban-subject-search') {
    const url = new URL(expanded);
    const categories = new Map([
      ['book', '1001'],
      ['movie', '1002'],
      ['music', '1003'],
    ]);
    url.searchParams.set('cat', categories.get(String(inputs.category)) ?? '1002');
    return url.href;
  }
  if (recipe.id === 'mdn-search' && inputs.locale) {
    const url = new URL(expanded);
    url.pathname = '/' + encodeURIComponent(String(inputs.locale)) + '/search';
    return url.href;
  }
  if (recipe.id === 'v2ex-node-topics') {
    const node = String(inputs.node || 'hot');
    if (node.toLowerCase() === 'latest') return 'https://www.v2ex.com/recent';
    if (node.toLowerCase() === 'hot') return 'https://www.v2ex.com/?tab=hot';
    return 'https://www.v2ex.com/go/' + encodeURIComponent(node);
  }
  if (recipe.id === 'reddit-post-read') {
    const url = new URL(expanded);
    url.searchParams.set('sort', String(inputs.sort || 'confidence'));
    if (inputs.commentId) {
      url.pathname += '_/' + encodeURIComponent(String(inputs.commentId)) + '/';
      url.searchParams.set('context', '0');
    }
    return url.href;
  }
  if (recipe.id === 'reddit-search' || recipe.id === 'reddit-subreddit-posts') {
    const url = new URL(expanded);
    if (recipe.id === 'reddit-search') {
      if (inputs.subreddit) {
        url.pathname = '/r/' + encodeURIComponent(String(inputs.subreddit)) + '/search/';
        url.searchParams.set('restrict_sr', '1');
      }
      url.searchParams.set('sort', String(inputs.sort || 'relevance'));
    }
    if (inputs.t) url.searchParams.set('t', String(inputs.t));
    const after = inputs.cursor ?? inputs.after;
    if (after && !/^dom_\d+$/.test(String(after))) url.searchParams.set('after', String(after));
    return url.href;
  }
  if (recipe.id === 'hackernews-top-stories') {
    if (inputs.feed === 'new') return 'https://news.ycombinator.com/newest';
    if (inputs.feed === 'best') return 'https://news.ycombinator.com/best';
  }
  if (
    (recipe.id === 'xiaohongshu-note-detail' || recipe.id === 'xiaohongshu-media-discovery') &&
    /^https:\/\/www\.xiaohongshu\.com\/explore\/[\da-f]{24}$/i.test(expanded)
  ) {
    if (typeof inputs.fromQuery === 'string' && inputs.fromQuery.trim())
      return (
        'https://www.xiaohongshu.com/search_result?keyword=' +
        encodeURIComponent(inputs.fromQuery.trim())
      );
    if (typeof inputs.authorId === 'string' && /^[\da-f]{24}$/i.test(inputs.authorId))
      return 'https://www.xiaohongshu.com/user/profile/' + inputs.authorId.toLowerCase();
  }
  if (
    recipe.id === 'linkedin-job-search' &&
    expanded.startsWith('https://www.linkedin.com/jobs/search/?')
  ) {
    const url = new URL(expanded);
    const location = String(inputs.location ?? '').trim();
    const time = jobWindows[String(inputs.timeWindow)];
    if (location) url.searchParams.set('location', location);
    if (typeof time === 'string') url.searchParams.set('f_TPR', time);
    url.searchParams.set('start', String(inputs.cursor ?? inputs.start ?? 0).split(':')[0]);
    return url.href;
  }
  if (!expanded.startsWith('https://www.google.com/maps/search/')) return expanded;
  const query = String(inputs.query ?? '').trim();
  if (recipe.id === 'google-maps-place-search') {
    const city = String(inputs.city ?? '').trim();
    if (city && !query.toLowerCase().includes(city.toLowerCase())) {
      return 'https://www.google.com/maps/search/' + encodeURIComponent(query + ' ' + city) + '/';
    }
  }
  if (
    (recipe.id === 'google-maps-place-detail' || recipe.id === 'google-maps-place-reviews') &&
    inputs.placeId
  ) {
    const params = new URLSearchParams({ api: '1', query, query_place_id: String(inputs.placeId) });
    return 'https://www.google.com/maps/search/?' + params;
  }
  return expanded;
}

export function resolvePlaceTimeZone(recipe: RecipeIdentity, result: unknown): void {
  if (recipe.id !== 'google-maps-place-detail' || recipe.source?.type !== 'builtin') return;
  const place = (result as { place?: Record<string, unknown> } | null)?.place;
  if (!place || place.timeZone !== null || place.timeZoneSource !== 'unknown') return;
  const { lat, lng } = place;
  if (
    typeof lat !== 'number' ||
    typeof lng !== 'number' ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    Math.abs(lat) > 90 ||
    Math.abs(lng) > 180
  )
    return;
  place.timeZone = lookupTimeZone(lat, lng);
  place.timeZoneSource = 'coordinate_estimate';
}
