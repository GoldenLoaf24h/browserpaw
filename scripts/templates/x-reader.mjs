async function readX(input, mode, doc, page) {
  const search = mode === 'x-search-thread';
  const profile = mode === 'x-profile-posts';
  const detail = mode === 'x-post-detail';
  const thread = mode === 'x-visible-thread';
  const query = String(input.query || '').trim();
  const username = String(input.username || input.author || '').replace(/^@/, '');
  const postId = String(input.postId || '');
  const limit = Math.max(1, Math.min(100, Number(input.limit) || 30));
  const validOrigin = /^https:\/\/(?:(?:mobile|www)\.)?(?:x|twitter)\.com$/i;
  const origin = validOrigin.test(page?.origin)
    ? page.origin.replace(/\/\/(mobile|www)\./, '//')
    : '';
  const path = search ? '/search' : profile ? `/${username}` : `/${username}/status/${postId}`;
  const source = new URL(path, detail || !origin ? 'https://x.com' : origin);
  if (search) {
    source.searchParams.set('q', query);
    source.searchParams.set('src', 'typed_query');
    source.searchParams.set('f', 'live');
  }
  const sources = { page: source.href };
  const failure = (status, message) => ({
    success: false,
    status,
    message,
    requiresLogin: status === 'requires_auth',
    ...(search ? { query, limit } : profile ? { username } : { author: username, postId }),
    source: source.href,
  });
  if (!origin || !doc) return failure('page_not_ready', 'X page origin is not ready.');
  const prefix =
    (search
      ? 'search:' + encodeURIComponent(query)
      : profile
        ? 'profile:' + username
        : (detail ? 'detail:' : 'thread:') + username + ':' + postId) + ':';
  const prior = input.cursor ? input.cursor.slice(prefix.length).split(',') : [];
  if (
    input.cursor &&
    (!input.cursor.startsWith(prefix) ||
      prior.length > 300 ||
      prior.some((value) => !/^[0-9]{1,24}$/.test(value)))
  ) {
    return failure('invalid_cursor', 'Use the cursor returned for this timeline.');
  }
  const all = (root, selector) => Array.from(root?.querySelectorAll?.(selector) || []);
  const first = (root, selector) => root?.querySelector?.(selector);
  const textOf = (node) => String(node?.innerText ?? node?.textContent ?? '').trim();
  const visible = (node) => {
    if (
      !node ||
      node.hidden ||
      node.getAttribute?.('aria-hidden') === 'true' ||
      node.hasAttribute?.('hidden')
    )
      return false;
    const style = doc.defaultView?.getComputedStyle?.(node) ?? node.style;
    if (style?.display === 'none' || style?.visibility === 'hidden') return false;
    const rect = node.getBoundingClientRect?.();
    if (rect) return rect.width > 0 && rect.height > 0;
    return !node.getClientRects || node.getClientRects().length > 0;
  };
  const own = (article, node) => {
    if (!node) return false;
    const owner = node.closest?.('article');
    if (owner && owner !== article) return false;
    const quote = node.closest?.(
      'div[role="link"], [data-testid="quoteTweet"], [data-testid="card.wrapper"]',
    );
    return !quote || quote === article || (article.contains && !article.contains(quote));
  };
  const select = (article, ...selectors) => {
    for (const selector of selectors) {
      const nodes = all(article, selector);
      const node = (nodes.length ? nodes : [first(article, selector)]).find(
        (item) => own(article, item) && visible(item),
      );
      if (node) return node;
    }
  };
  const socialText = (article) =>
    textOf(
      select(
        article,
        '[data-testid="socialContext"], [data-testid="SocialContext"]',
        '[id$="-social"]',
      ),
    );
  const isAd = (article) => {
    if (
      article.closest?.('[data-testid="placementTracking"]') ||
      first(article, '[data-testid="placementTracking"]')
    )
      return true;
    if (/\b(?:promoted|sponsored|ad)\b|推广|广告/i.test(socialText(article))) return true;
    return all(article, 'span').some((node) => {
      if (!/^(?:Ad|Promoted|Sponsored|广告|推广)$/i.test(textOf(node))) return false;
      return (
        own(article, node) &&
        !node.closest?.(
          '[data-testid="tweetText"], [data-testid="User-Name"], [id$="-author"], [id$="-text"], [lang]',
        )
      );
    });
  };
  const articlesOf = (root) => {
    const articles = all(root, 'article');
    return (articles.length ? articles : all(root, 'article[data-testid="tweet"]')).filter(
      (article) =>
        !article.parentElement?.closest?.('article') && visible(article) && !isAd(article),
    );
  };
  const identityOf = (article) => {
    const oldTime = select(article, 'a[href] time');
    const links = [
      oldTime?.closest?.('a[href]'),
      ...all(article, 'a:has(time)'),
      ...all(article, 'a[id$="-time"][href]'),
    ];
    if (detail || thread) {
      links.push(
        ...all(article, 'a[href*="/status/"]').filter((link) =>
          /\d{1,2}:\d\d|\d{4}年|\d{1,2}月\d{1,2}日|\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b|\d+\s*(?:s|m|h|d|秒|分钟|小时|天)/i.test(
            textOf(link),
          ),
        ),
      );
    }
    for (const link of links) {
      if (!own(article, link)) continue;
      const href = link.href || link.getAttribute?.('href');
      if (!href) continue;
      try {
        const url = new URL(href, origin);
        const match = /^\/([A-Za-z0-9_]{1,15})\/status\/(\d{1,24})\/?$/.exec(url.pathname);
        if (!match || !validOrigin.test(url.origin) || url.username || url.password) continue;
        const time = first(link, 'time') ?? oldTime;
        const publishedAt = time?.dateTime || time?.getAttribute?.('datetime') || textOf(link);
        return {
          author: match[1],
          postId: match[2],
          url: `${origin}/${match[1]}/status/${match[2]}`,
          publishedAt,
        };
      } catch {
        continue;
      }
    }
    return null;
  };
  const postText = (article) =>
    textOf(
      select(
        article,
        '[data-testid="tweetText"]',
        '[id$="-text"]',
        'div[dir="auto"][lang]',
        'div[dir="auto"].whitespace-pre-wrap',
      ),
    );
  const parentOf = (article, id) => {
    try {
      const key = Object.keys(article).find(
        (name) => name.startsWith('__reactFiber') || name.startsWith('__reactInternalInstance'),
      );
      let fiber = key && article[key];
      for (let depth = 0; fiber && depth < 35; depth++, fiber = fiber.return) {
        const props = fiber.memoizedProps ?? fiber.pendingProps;
        const tweet = props?.tweet;
        const relay = props?.timelineTweet?.tweet_results;
        const result = relay?.result;
        if (tweet?.id_str === id && typeof tweet.in_reply_to_status_id_str === 'string')
          return tweet.in_reply_to_status_id_str;
        if (
          (result?.rest_id ?? relay?.rest_id ?? relay?.permalink?.restId) === id &&
          /^\d+$/.test(result?.reply_to_results?.rest_id)
        )
          return result.reply_to_results.rest_id;
      }
    } catch {
      return null;
    }
    return null;
  };
  const readProfile = () => {
    const name = first(doc, '[data-testid="UserName"]') ?? first(doc, 'main h1');
    const bio =
      first(doc, '[data-testid="UserDescription"]') ??
      all(doc, 'main div[dir="auto"].whitespace-pre-wrap').find(
        (node) =>
          !node.closest('article, aside, [role="complementary"], [role="listitem"]') &&
          node.parentElement?.querySelector('h1'),
      );
    return {
      username,
      displayName: textOf(name).split('\n')[0] || username,
      bio: textOf(bio).slice(0, 600),
      url: source.href,
    };
  };
  const emptyState = () => {
    const element =
      first(doc, 'main [data-testid="emptyState"]') ??
      first(doc, '[data-testid="emptyState"]') ??
      first(doc, 'main');
    if (!visible(element) || all(element, 'article').length) return undefined;
    const normalize = (value) =>
      value.replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/\s+/g, ' ').trim().toLowerCase();
    const text = normalize(textOf(element));
    if (profile) {
      if (/account doesn't exist|此账号不存在|account suspended/.test(text))
        return failure('not_found', 'X account does not exist or is suspended.');
      if (!/hasn't posted|haven't posted|还没有发帖|尚未发布/.test(text)) return undefined;
    } else {
      const escaped = normalize(query).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const exact = `["']${escaped}["']`;
      if (
        !new RegExp(
          `no results for (?:${exact}|${escaped}(?=$|[^a-z0-9_]))|(?:没有关于|没有找到|沒有關於|沒有找到)\\s*${exact}\\s*的(?:结果|結果)`,
        ).test(text)
      )
        return undefined;
    }
    return {
      success: true,
      status: 'empty',
      coverage: 'visible_only',
      posts: [],
      sources,
      requestedCount: limit,
      returnedCount: 0,
      hasMore: false,
      stopReason: 'end_of_results',
      ...(search ? { query, limit } : { profile: readProfile() }),
    };
  };
  const readDetail = (article, identity) => {
    const text = postText(article);
    const longText = textOf(
      select(
        article,
        '[data-testid=twitterArticleReadView], [data-testid=twitterArticleRichTextView], .public-DraftEditor-content',
        '[id$="-article"]',
      ),
    );
    const media = all(
      article,
      '[data-testid=tweetPhoto] img, [id$="-attachments"] img, a[href*="/photo/"] img, video',
    )
      .filter((node) => own(article, node) && visible(node))
      .map((node) => ({
        kind: node.localName === 'video' ? 'video' : 'image',
        description: node.getAttribute('alt') || node.getAttribute('aria-label') || '',
      }));
    if (!text && !longText && !media.length) return undefined;
    return {
      success: true,
      coverage: 'visible_only',
      author: username,
      postId,
      publishedAt: identity.publishedAt,
      text,
      article: longText,
      media,
      sources,
    };
  };
  const timeline = [];
  const timelineIds = new Set(prior);
  const readPosts = (articles) => {
    const posts = thread ? [] : timeline;
    const seen = thread ? new Set() : timelineIds;
    const priorIds = new Set(prior);
    const emittedIds = thread ? [...priorIds] : [];
    let focalSection;
    let focalPost;
    for (const article of articles) {
      const identity = identityOf(article);
      if (!identity || seen.has(identity.postId)) continue;
      if (!search && identity.author.toLowerCase() !== username.toLowerCase()) continue;
      if (profile && /\b(?:reposted|retweeted)\b|转推|转帖/i.test(socialText(article))) continue;
      if (detail || thread) {
        if (!seen.size && identity.postId !== postId) continue;
        if (detail) return readDetail(article, identity);
        const section =
          article.closest?.('section[aria-labelledby]') || article.closest?.('section');
        if (!seen.size) focalSection = section;
        if (section !== focalSection) continue;
      }
      const parentId = thread ? parentOf(article, identity.postId) : null;
      if (thread && seen.size && !seen.has(parentId)) continue;
      const text = postText(article);
      if (thread && !seen.size && (!text || !identity.publishedAt)) return undefined;
      if (thread) seen.add(identity.postId);
      if (!text || (thread && !identity.publishedAt)) continue;
      seen.add(identity.postId);
      if (thread) {
        const entry = { ...identity, parentId, text };
        if (!focalPost) focalPost = entry;
        if (priorIds.has(identity.postId)) continue;
        posts.push(entry);
        emittedIds.push(identity.postId);
      }
      else {
        const name = profile
          ? textOf(select(article, '[data-testid="User-Name"]', '[id$="-author"]')).split('\n')[0]
          : '';
        posts.push({
          author: name || `@${identity.author}`,
          text,
          url: identity.url,
          publishedAt: identity.publishedAt,
        });
      }
      if (posts.length >= limit) break;
    }
    if (!posts.length && !(thread && focalPost && priorIds.size)) return undefined;
    const context = search
      ? { query, limit, returnedCount: posts.length }
      : profile
        ? { profile: readProfile() }
        : { focal: focalPost || posts[0] };
    const result = {
      success: true,
      status: 'ok',
      coverage: 'visible_only',
      ...context,
      posts,
      sources,
    };
    const cursorIds = thread ? emittedIds : [...seen];
    result.requestedCount = limit;
    result.returnedCount = posts.length;
    result.hasMore =
      posts.length === limit &&
      cursorIds.length <= 300 &&
      (prefix + cursorIds.join(',')).length <= 10000;
    const atEnd = all(doc, '[data-testid="emptyState"], [data-testid="timelineEnd"]').some(visible);
    result.stopReason = posts.length === limit
      ? 'limit'
      : atEnd || (thread && priorIds.size && !posts.length)
        ? 'end_of_results'
        : 'loading_stalled';
    if (result.hasMore) result.nextCursor = prefix + cursorIds.join(',');
    return result;
  };
  let ready = false;
  let unreadable = false;
  let bestThreadResult;
  let stableThreadAttempts = 0;
  let lastCount = 0;
  let stalled = 0;
  const listing = search || profile;
  const attempts = listing ? 120 : 40;
  const deadline = Date.now() + 17_000;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (
      /^\/(?:i\/flow\/login|login)(?:\/|$)/.test(page.pathname) ||
      all(doc, 'form').some(
        (form) =>
          visible(form) &&
          all(
            form,
            'input[autocomplete="username"], input[name="text"], input[type="password"]',
          ).some(visible),
      )
    ) {
      return failure('requires_auth', 'X requires authentication to read this page.');
    }
    ready =
      page.pathname.replace(/\/$/, '').toLowerCase() === path.toLowerCase() &&
      (!search || new URL(page.href).searchParams.get('q')?.trim() === query);
    if (!ready && detail) return failure('wrong_post', 'X is displaying a different post.');
    if (ready) {
      const articles = articlesOf(doc);
      const result = articles.length
        ? readPosts(articles)
        : search || profile
          ? emptyState()
          : undefined;
      if (result) {
        if (detail || result.status !== 'ok' || result.posts.length >= limit) return result;
        if (!thread) {
          if (!doc.scrollingElement || stalled >= 32 || attempt === attempts - 1) return result;
          stalled = lastCount === timeline.length ? stalled + 1 : 0;
          lastCount = timeline.length;
        } else {
          if (!bestThreadResult || result.posts.length > bestThreadResult.posts.length) {
            bestThreadResult = result;
            stableThreadAttempts = 0;
          } else if (result.posts.length === bestThreadResult.posts.length) {
            stableThreadAttempts++;
            if (stableThreadAttempts >= 6) return bestThreadResult;
          }
        }
      }
      if ((search || profile) && articles.length && doc.scrollingElement) {
        const scroller = doc.scrollingElement;
        // Advance through rendered cards before X recycles them on long timelines.
        const lastTop = articles.at(-1).getBoundingClientRect?.().top ?? 0;
        scroller.scrollTop += Math.max(400, Math.floor(scroller.clientHeight * 0.8), lastTop);
      }
      unreadable =
        articles.length > 0 &&
        (search || profile || articles.some((article) => identityOf(article)?.postId === postId));
    }
    if (listing && Date.now() >= deadline) break;
    if (attempt < attempts - 1) await new Promise((resolve) => setTimeout(resolve, listing ? 125 : 250));
  }
  if (!ready) return failure('page_not_ready', 'X did not reach the requested page.');
  if (bestThreadResult) return bestThreadResult;
  if (timeline.length) return readPosts([]);
  return unreadable
    ? failure(
        'unreadable',
        'Visible X posts did not expose readable content and matching status links.',
      )
    : failure('loading_timeout', 'Requested X posts did not become visible within the timeout window.');
}

export function xReaderProgram(id) {
  const reader = readX.toString().replace(/\r\n/g, '\n');
  return `return (${reader})(input, ${JSON.stringify(id)}, typeof document === 'undefined' ? null : document, typeof location === 'undefined' ? null : location);`;
}
