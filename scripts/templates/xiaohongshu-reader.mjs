/* global document, location */
function pageTools() {
  const root = 'https://www.xiaohongshu.com';
  const page = () => new URL(location.href);
  const wait = (ms = 250) => new Promise((resolve) => setTimeout(resolve, ms));
  const unwrap = (value) => value?._rawValue ?? value?.value ?? value;
  const state = () => globalThis.window?.__INITIAL_STATE__ ?? {};
  const clean = (raw) =>
    typeof raw === 'string' || typeof raw === 'number'
      ? String(raw)
          .replace(/[\u200b\ufeff]/g, '')
          .replace(
            /([?&])(?:xsec_token|xsec_source|session_?id|conversation_?id|access_token|auth_token|signature)=[^&\s<>"'，。；）)]+/gi,
            '',
          )
          .replace(/\r\n?/g, '\n')
          .trim()
      : '';
  const line = (raw) => clean(raw).replace(/\s+/g, ' ');
  const text = (node) => clean(node?.innerText || node?.textContent);
  const single = (sel) => document.querySelector(sel);
  const many = (sel) => [...(document.querySelectorAll?.(sel) || [])];
  const visible = (sel) => Boolean(single(sel)?.getClientRects?.().length);
  const id = (raw) =>
    typeof raw === 'string' && /^[\da-f]{24}$/i.test(raw) ? raw.toLowerCase() : '';
  const count = (raw) => {
    const value = line(raw);
    return /^\d[\d,]*(?:\.\d+)?(?:[万亿wWkKmM])?\+?$/.test(value) ? value : '';
  };
  const noteUrl = (key) => root + '/explore/' + key;
  const userUrl = (key) => root + '/user/profile/' + key;
  function cdn(raw) {
    if (typeof raw !== 'string' || !raw) return '';
    try {
      const url = new URL(raw, root);
      if (
        !/^https?:$/.test(url.protocol) ||
        !/(^|\.)xhscdn\.com$/i.test(url.hostname) ||
        url.username ||
        url.password ||
        url.port ||
        url.pathname === '/'
      )
        return '';
      return 'https://' + url.hostname + url.pathname;
    } catch {
      return '';
    }
  }
  const failed = (status, extra) => ({ success: false, status, ...extra });
  const coverage = () =>
    unwrap(state().user?.loggedIn) === true ||
    visible(
      '.user-side-nav, [data-testid=user-avatar], a[href*="/user/profile/"].side-bar-link, a.link-wrapper[href*="/user/profile/"], a.bottom-channel[href*="/user/profile/"]',
    )
      ? 'authenticated_page'
      : 'visible_only';
  function gate() {
    const url = page();
    if (url.origin !== root && url.origin !== 'https://xiaohongshu.com')
      return failed('wrong_site');
    if (
      /^\/(?:captcha|verify)(?:\/|$)/i.test(url.pathname) ||
      visible('.captcha-container, [class*=captcha], #red-captcha')
    )
      return failed('captcha_required');
    if (/^\/(?:website-)?login(?:\/|$)/i.test(url.pathname)) {
      return failed(
        /安全限制|访问受限|环境异常|risk|security/i.test(text(document.body))
          ? 'blocked'
          : 'requires_auth',
        { requiresLogin: true, source: url.origin + url.pathname },
      );
    }
    if (visible('.login-container, .login-modal, .login-modal-container')) {
      if (visible('.qrcode-img, [class*=qrcode]')) return failed('qr_login_available');
      if (visible('input[type=tel], .sms-login')) return failed('sms_login_available');
      return failed('requires_auth');
    }
    if (url.pathname === '/404' || url.pathname === '/404/') {
      return url.searchParams.get('error_code') === '300031' ||
        /暂时无法浏览/.test(text(document.body))
        ? failed('note_unavailable', {
            recovery:
              'Read the note from a current search or profile result, then retry using its noteId and authorId.',
          })
        : failed('not_found');
    }
    const message = text(
      single(
        '.error-container, .error-page, .error-reason, .access-limit, [data-testid=page-error]',
      ),
    );
    if (/访问受限|网络环境存在安全限制|操作频繁|访问频繁/.test(message)) return failed('blocked');
    if (/用户不存在|笔记不存在|笔记已删除|该账号已注销/.test(message)) return failed('not_found');
    if (/未连接到服务器|网络异常|网络开小差/.test(message)) return failed('network_error');
  }
  return {
    root,
    page,
    wait,
    unwrap,
    state,
    clean,
    line,
    text,
    single,
    many,
    visible,
    id,
    count,
    noteUrl,
    userUrl,
    cdn,
    failed,
    coverage,
    gate,
  };
}

async function readList(input, tools, author) {
  const {
    page,
    wait,
    unwrap,
    state,
    clean,
    line,
    text,
    single,
    many,
    visible,
    id,
    count,
    noteUrl,
    userUrl,
    cdn,
    failed,
    coverage,
    gate,
    root,
  } = tools;
  const query = line(input.query);
  const userId = id(input.userId);
  const limit = input.limit ?? 30;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return failed('invalid_limit');
  if (author ? !userId : !query) return failed(author ? 'invalid_user' : 'invalid_query');
  const normalize = (value) => line(value).normalize('NFKC').toLowerCase();
  const matchMode = input.match ?? 'related';
  const prefix = author
    ? 'author:' + userId + ':'
    : matchMode + ':' + encodeURIComponent(query) + ':';
  if (input.cursor && !input.cursor.startsWith(prefix)) return failed('invalid_cursor');
  const prior = input.cursor ? input.cursor.slice(prefix.length).split(',') : [];
  if (prior.length > 300 || prior.some((key) => !id(key))) return failed('invalid_cursor');
  const seen = new Set(prior.map((key) => id(key)));
  const termPattern = /[a-z0-9]+(?:[.][a-z0-9]+)*|[\p{Script=Han}]+|[\p{L}\p{N}]+/gu;
  const tokens = normalize(query).match(termPattern) || [];
  const terms = new Set();
  for (const part of tokens) {
    if (/^\p{Script=Han}{3,}$/u.test(part)) {
      const chars = Array.from(part);
      for (let index = 1; index < chars.length; index++) terms.add(chars[index - 1] + chars[index]);
    } else terms.add(part);
  }
  const versions = tokens.filter((term) => /[0-9]/.test(term));
  const compact = (value) => normalize(value).replace(/[\s.-]+/g, '');
  function relevant(title) {
    if (author || matchMode === 'site') return true;
    const normalized = normalize(title);
    if (!tokens.length) return normalized.includes(normalize(query));
    const parts = normalized.match(termPattern) || [];
    const exactPart = (term) => parts.includes(term);
    const hasShortWord = tokens.some((term) => /^[a-z0-9]{1,3}$/.test(term));
    if (versions.length) {
      const values = normalized.match(/\d+(?:\.\d+)*/g) || [];
      if (
        versions.some((term) =>
          (term.match(/\d+(?:\.\d+)*/g) || []).some((value) => !values.includes(value)),
        )
      )
        return false;
    }
    const full =
      compact(title).includes(compact(query)) &&
      (!hasShortWord || tokens.every((term) => !/^[a-z0-9]{1,3}$/.test(term) || exactPart(term)));
    if (matchMode === 'exact' || full) return full;
    if (versions.some((term) => !exactPart(term) && !compact(title).includes(compact(term))))
      return false;
    let matches = 0;
    for (const term of terms) {
      const hit = /^[a-z0-9.+-]+$/i.test(term)
        ? exactPart(term) ||
          (term.length > 3 && compact(title).includes(compact(term))) ||
          (/\d/.test(term) && compact(title).includes(compact(term)))
        : normalized.includes(term);
      if (hit) matches++;
    }
    return matches >= Math.max(1, Math.ceil(terms.size * 0.3));
  }
  const scanned = new Set();
  let filtered = 0;
  const found = new Map();
  function collect(noteId, card, node) {
    if (!noteId || found.has(noteId) || found.size > limit) return;
    if (seen.has(noteId)) {
      scanned.add(noteId);
      return;
    }
    const child = (sel) => node?.querySelector?.(sel);
    const title = line(
      card?.displayTitle ||
        card?.title ||
        card?.desc?.split?.('\n')?.[0]?.slice(0, 120) ||
        text(child('.title, [data-testid=note-title]')),
    );
    if (!title || scanned.has(noteId)) return;
    scanned.add(noteId);
    if (!relevant(title)) {
      filtered++;
      return;
    }
    const user = card?.user;
    const link = child(
      '.author[href*="/user/profile/"], .author-wrapper a[href*="/user/profile/"]',
    );
    const authorId =
      id(user?.userId) || id(link?.pathname?.match(/^\/user\/profile\/([\da-f]{24})\/?$/i)?.[1]);
    if (author && authorId && authorId !== userId) return;
    const entry = { noteId, title, url: noteUrl(noteId) };
    if (card?.type === 'normal' || card?.type === 'video') entry.type = card.type;
    const name = line(
      user?.nickname ||
        user?.nickName ||
        text(child('.author .name, .author-wrapper .name, [data-testid=note-author]')),
    );
    if (!author && name && name !== title) entry.author = name;
    if (authorId || author) entry.authorId = authorId || userId;
    const stats = card?.interactInfo;
    for (const [key, raw] of Object.entries({
      likes:
        stats?.likedCount ?? text(child('.like-wrapper .count, .count, [data-testid=note-likes]')),
      collects: stats?.collectedCount,
      comments: stats?.commentCount,
      shares: stats?.sharedCount ?? stats?.shareCount,
    })) {
      if (count(raw)) entry[key] = count(raw);
    }
    const cover = cdn(
      card?.cover?.urlDefault ||
        card?.cover?.urlPre ||
        child('img[src]')?.getAttribute?.('src') ||
        child('img')?.src,
    );
    if (cover) entry.coverUrl = cover;
    found.set(noteId, entry);
  }
  function profileData(user) {
    const data = unwrap(user?.userPageData);
    const info = data?.basicInfo;
    const nickname = line(
      info?.nickname || text(single('.user-name, [data-testid=author-nickname]')),
    );
    if (!nickname) return null;
    const redId = line(
      info?.redId || text(single('.user-redId, [data-testid=author-red-id]')),
    ).replace(/^小红书号[：:]\s*/, '');
    const bio = clean(info?.desc ?? text(single('.user-desc, [data-testid=author-bio]')));
    const stats = {};
    const keys = ['follows', 'fans', 'likesAndCollects'];
    if (Array.isArray(data?.interactions)) {
      for (const item of data.interactions) {
        const key = item?.type === 'interaction' ? 'likesAndCollects' : item?.type;
        if (item?.show !== false && keys.includes(key) && count(item.count))
          stats[key] = count(item.count);
      }
    } else {
      many('.user-interactions .count, [data-testid=author-stat]')
        .slice(0, 3)
        .forEach((node, index) => {
          const value = count(text(node));
          if (value) stats[keys[index]] = value;
        });
    }
    return { userId, nickname, redId, bio, stats };
  }
  let lastSize = 0,
    stable = 0,
    scrolls = 0;
  for (let attempt = 0; attempt < 40; attempt++) {
    const problem = gate();
    if (problem) return problem;
    const url = page();
    const { user, search } = state();
    const view = unwrap(search?.searchContext);
    if (author) {
      if (id(url.pathname.match(/^\/user\/profile\/([\da-f]{24})\/?$/i)?.[1]) !== userId)
        return failed('wrong_author');
      const displayedId = id(unwrap(user?.userPageData)?.basicInfo?.userId);
      if (displayedId && displayedId !== userId) return failed('wrong_author');
      if (unwrap(user?.bannedInfo)?.serverBanned) return failed('account_restricted');
      if (unwrap(user?.userFetchingStatus) === 'rejected')
        return failed(
          /不存在|已注销/.test(text(single('.error, .user-error')))
            ? 'not_found'
            : 'profile_load_failed',
        );
    } else {
      if (url.pathname !== '/search_result' || line(url.searchParams.get('keyword')) !== query)
        return failed('wrong_search');
      if (line(view?.keyword) && line(view.keyword) !== query) {
        if (attempt >= 10) return failed('wrong_search');
        await wait();
        continue;
      }
    }
    const profile = author ? profileData(user) : null;
    const feed = author ? unwrap(user?.notes)?.[0] : unwrap(search?.feeds);
    const cards = new Map();
    for (const card of many('section.note-item, [data-testid=note-item]')) {
      if (
        !card.getClientRects?.().length ||
        card.closest?.('.recommend-feed, .related-notes, [data-ad]')
      )
        continue;
      const link = card.querySelector?.('a[href*="/explore/"], a[href*="/search_result/"]');
      const noteId = id(
        link?.pathname?.match(/^\/(?:explore|search_result)\/([\da-f]{24})\/?$/i)?.[1],
      );
      if (noteId && link.origin === url.origin) cards.set(noteId, card);
    }
    if (Array.isArray(feed) && feed.length) {
      for (const item of feed) {
        if (
          (item?.modelType && item.modelType !== 'note') ||
          !item?.noteCard ||
          item.adsInfo ||
          item.adInfo ||
          item.noteCard.adsInfo ||
          item.noteCard.isAd
        )
          continue;
        const noteId = id(item.id);
        collect(noteId, item.noteCard, cards.get(noteId));
      }
    } else if (!Array.isArray(feed)) {
      for (const [noteId, card] of cards) collect(noteId, null, card);
    }
    const available = author ? unwrap(user?.noteQueries)?.[0]?.hasMore : unwrap(search?.hasMore);
    const explicitEmpty =
      !found.size && visible('.no-results, .empty-result, .no-data, [data-testid=empty-results]');
    const settled = author
      ? unwrap(user?.userFetchingStatus) === 'fulfilled' &&
        unwrap(user?.noteQueries)?.[0]?.loading === false
      : unwrap(search?.loading) === false && line(view?.keyword) === query;
    const atEnd =
      available === false && Array.isArray(feed) && (feed.length > 0 || (settled && attempt >= 5));
    stable = lastSize === scanned.size ? stable + 1 : 0;
    lastSize = scanned.size;
    const reached = found.size >= limit;
    const done = explicitEmpty || atEnd;
    const examined =
      !author &&
      matchMode !== 'site' &&
      !done &&
      (scanned.size >= seen.size + Math.max(28, limit * 4) ||
        (scanned.size >= 15 && found.size === 0 && filtered === scanned.size));
    const timedOut = examined || attempt === 39 || (stable >= 9 && scanned.size > 0 && scrolls > 0);
    if (
      (!author || profile) &&
      (reached || done || timedOut || (!document.scrollingElement && found.size))
    ) {
      if (!found.size && !done && !filtered) return failed('loading_timeout');
      if (!scanned.size && feed?.some?.((item) => item?.noteCard) && !explicitEmpty)
        return failed('unreadable');
      const notes = [...found.values()].slice(0, limit);
      const ids = [...seen, ...notes.map((note) => note.noteId)];
      const hasMore =
        ids.length <= 300 &&
        (prefix + ids.join(',')).length <= 10000 &&
        (found.size > limit ||
          (!done && reached && (available === true || Boolean(document.scrollingElement))));
      const source = author
        ? userUrl(userId)
        : root + '/search_result?keyword=' + encodeURIComponent(query);
      return {
        success: true,
        coverage:
          document.scrollingElement && !reached && !done && !examined
            ? 'partial_due_to_loading'
            : coverage(),
        ...(profile || { query, match: matchMode, filteredCount: filtered }),
        notes,
        hasMore,
        ...(hasMore ? { nextCursor: prefix + ids.join(',') } : {}),
        requestedCount: limit,
        returnedCount: notes.length,
        stopReason: reached
          ? 'limit'
          : examined
            ? 'relevance_limit'
            : done
              ? 'end_of_results'
              : 'loading_stalled',
        sources: { page: source },
      };
    }
    if (
      attempt >= 1 &&
      !done &&
      scrolls < 15 &&
      stable % 3 === 1 &&
      document.scrollingElement &&
      (feed?.length || found.size)
    ) {
      document.scrollingElement.scrollTop = document.scrollingElement.scrollHeight;
      scrolls++;
    }
    await wait();
  }
  return failed('loading_timeout');
}

async function readNote(input, tools, mediaOnly) {
  const {
    page,
    wait,
    unwrap,
    state,
    clean,
    line,
    text,
    single,
    many,
    id,
    count,
    noteUrl,
    userUrl,
    cdn,
    failed,
    coverage,
    gate,
  } = tools;
  const noteId = id(input.noteId);
  if (!noteId) return failed('invalid_note');
  const sourceId = id(input.authorId);
  const sourceQuery = line(input.fromQuery);
  const rawCursor = input.cursor === undefined || input.cursor === null ? '' : String(input.cursor);
  if (rawCursor && !/^\d+$/.test(rawCursor)) return failed('invalid_cursor');
  const offset = rawCursor ? Number(rawCursor) : 0;
  if (!Number.isSafeInteger(offset) || offset < 0) return failed('invalid_cursor');
  const maxComments = mediaOnly ? 0 : (input.maxComments ?? 30);
  const maxItems = input.maxItems ?? 30;
  function pagination(returnedCount, hasMore) {
    return {
      returnedCount,
      hasMore,
      ...(hasMore ? { nextCursor: String(offset + returnedCount) } : {}),
    };
  }
  const sourceMissing = () =>
    failed('note_source_missing', {
      recovery:
        'Open a fresh Xiaohongshu search or profile and use a listed noteId. Pass authorId or fromQuery to specify the source.',
    });
  async function openCard() {
    const visited = new Set();
    let idle = 0;
    for (let step = 0; step < 35; step++) {
      const failure = gate();
      if (failure) return failure;
      const url = page();
      const profileMatch = sourceId && url.pathname === '/user/profile/' + sourceId;
      const searchMatch =
        sourceQuery &&
        url.pathname === '/search_result' &&
        line(url.searchParams.get('keyword')) === sourceQuery;
      if (!profileMatch && !searchMatch) return sourceMissing();
      if (profileMatch && unwrap(state().user?.userFetchingStatus) === 'rejected')
        return failed('profile_load_failed');
      const initial = visited.size;
      for (const anchor of many(
        'section.note-item a.cover[href], [data-testid=note-item] a.title[href]',
      )) {
        if (
          !anchor.getClientRects?.().length ||
          (anchor.target && anchor.target !== '_self') ||
          anchor.hasAttribute?.('download')
        )
          continue;
        let href;
        try {
          href = new URL(anchor.href);
        } catch {
          continue;
        }
        if (href.origin !== url.origin || href.username || href.password) continue;
        const match = href.pathname.match(
          /^\/(?:explore|search_result|discovery\/item|user\/profile\/([a-f0-9]{24}))\/([a-f0-9]{24})\/?$/i,
        );
        if (!match || (match[1] && id(match[1]) !== sourceId)) continue;
        visited.add(id(match[2]));
        if (id(match[2]) !== noteId) continue;
        anchor.click();
        return;
      }
      const scroll = document.scrollingElement;
      if (!scroll) return sourceMissing();
      idle = initial === visited.size ? idle + 1 : 0;
      if ((idle > 6 && visited.size) || visited.size >= 160) break;
      if (visited.size) scroll.scrollTop += Math.max(420, Math.round(scroll.clientHeight * 1.1));
      await wait();
    }
    return sourceMissing();
  }
  const direct = /^\/(?:explore|discovery\/item|search_result)\/([a-f0-9]{24})\/?$/i;
  const source = !direct.test(page().pathname) && (sourceId || sourceQuery);
  if (source) {
    const error = await openCard();
    if (error) return error;
  }
  const current = () => unwrap(state().note?.noteDetailMap)?.[noteId];
  const timestamp = (raw) => {
    if (!Number.isFinite(Number(raw)) || Number(raw) <= 0 || Number(raw) > 8640000000000000)
      return '';
    return new Date(Number(raw) * (Number(raw) < 1e11 ? 1000 : 1)).toISOString();
  };
  function streams(value) {
    const candidates = Object.values(value || {})
      .flat()
      .filter((item) => item && cdn(item.masterUrl || item.master_url || item.url));
    const score = (item) => Number(item.width || 0) * Number(item.height || 0);
    return candidates.sort(
      (left, right) =>
        Number(right.format === 'mp4') - Number(left.format === 'mp4') ||
        score(right) - score(left),
    )[0];
  }
  function metadata(media) {
    const result = {};
    for (const [key, raw] of Object.entries({
      width: media?.width,
      height: media?.height,
      durationMs: media?.duration,
      sizeBytes: media?.size,
    })) {
      if (Number.isSafeInteger(Number(raw)) && Number(raw) > 0) result[key] = Number(raw);
    }
    return result;
  }
  function readMedia(note) {
    const items = [];
    const seen = new Set();
    const push = (kind, url, more = {}) => {
      if (!url || seen.has(url)) return;
      seen.add(url);
      items.push({ index: items.length + 1, kind, url, ...more });
    };
    const images = Array.isArray(note?.imageList) ? note.imageList : [];
    const video = streams(note?.video?.media?.stream);
    const hasVideo =
      note?.type === 'video' ||
      (!note?.type &&
        Boolean(
          single(
            '.media-container video:not(.live-video), video.player-video, [data-testid=note-video]',
          ),
        ));
    if (video && note?.type === 'video') {
      const posterUrl = cdn(images[0]?.urlDefault || images[0]?.urlPre);
      push('video', cdn(video.masterUrl || video.master_url || video.url), {
        ...metadata(video),
        ...(posterUrl ? { posterUrl } : {}),
      });
    } else if (!note || hasVideo) {
      for (const node of many(
        '.media-container video:not(.live-video), video.player-video, [data-testid=note-video]',
      )) {
        if (node.closest?.('.live-photo, .live-video') || node.classList?.contains('live-video'))
          continue;
        const posterUrl = cdn(node.getAttribute?.('poster'));
        const url =
          cdn(node.getAttribute?.('src')) ||
          cdn(node.currentSrc) ||
          cdn(node.querySelector?.('source')?.getAttribute?.('src'));
        push('video', url, posterUrl ? { posterUrl } : {});
      }
    }
    if (note?.type !== 'video') {
      for (const img of images) {
        const motion = img?.livePhoto ? streams(img.stream) : undefined;
        const motionUrl = cdn(motion?.masterUrl || motion?.master_url || motion?.url);
        push('image', cdn(img?.urlDefault) || cdn(img?.urlPre), {
          ...metadata(img),
          ...(img?.livePhoto ? { livePhoto: true } : {}),
          ...(motionUrl ? { motionUrl } : {}),
        });
      }
      if (!items.some((item) => item.kind === 'image')) {
        for (const img of many(
          '.swiper-slide img, .note-slider-img, .media-container img, [data-testid=note-image]',
        )) {
          if (img.closest?.('.swiper-slide-duplicate')) continue;
          const alt = line(img.getAttribute?.('alt'));
          push('image', cdn(img.getAttribute?.('src')) || cdn(img.src), alt ? { alt } : {});
        }
      }
    }
    return { items, hasVideo: hasVideo || items.some((item) => item.kind === 'video') };
  }
  async function readComments() {
    const comments = [];
    const seen = new Set();
    function completed(commentStatus, more = false) {
      const hasMore = comments.length > maxComments || (more && comments.length > 0);
      const pageComments = comments.slice(0, maxComments);
      return {
        comments: pageComments,
        commentStatus: hasMore ? 'limit' : commentStatus,
        ...pagination(pageComments.length, hasMore),
      };
    }
    if (!maxComments) return completed('not_requested');
    function push(item) {
      const key = item.id || [item.author, item.content].join('\u0000');
      if (seen.has(key) || !item.content || comments.length > maxComments) return;
      seen.add(key);
      if (seen.size > offset) comments.push(item);
    }
    let misses = 0;
    for (let attempt = 0; attempt < 50; attempt++) {
      const record = current()?.comments;
      if (!record) {
        for (const item of many('.comments-container .comment-item, [data-testid=note-comment]')) {
          const author = line(
            text(
              item.querySelector?.('.author-wrapper .name, .name, [data-testid=comment-author]'),
            ),
          );
          const content = text(
            item.querySelector?.('.content, .note-text, [data-testid=comment-content]'),
          );
          const likes = count(
            text(item.querySelector?.('.like .count, [data-testid=comment-likes]')),
          );
          push({ author, content, ...(likes ? { likes } : {}) });
        }
        return completed('visible_only');
      }
      const previous = seen.size;
      for (const entry of Array.isArray(record.list) ? record.list : []) {
        if (!entry || entry.invalid || (entry.noteId && id(entry.noteId) !== noteId)) continue;
        const row = { author: line(entry.userInfo?.nickname), content: clean(entry.content) };
        if (id(entry.id)) row.id = id(entry.id);
        if (id(entry.userInfo?.userId)) row.authorId = id(entry.userInfo.userId);
        if (timestamp(entry.createTime)) row.publishedAt = timestamp(entry.createTime);
        if (count(entry.likeCount)) row.likes = count(entry.likeCount);
        if (count(entry.subCommentCount)) row.replyCount = count(entry.subCommentCount);
        push(row);
      }
      if (comments.length > maxComments || (comments.length === maxComments && record.hasMore))
        return completed('limit', true);
      if (
        record.hasMore === false &&
        !record.loading &&
        (record.firstRequestFinish || record.list?.length)
      )
        return completed('end_of_results');
      misses = seen.size === previous && !record.loading ? misses + 1 : 0;
      if (misses >= 10) break;
      if (record.hasMore && !record.loading) {
        const container = single('.note-container .note-scroller, .note-scroller');
        if (container) container.scrollTop = container.scrollHeight;
        else if (document.scrollingElement)
          document.scrollingElement.scrollTop = document.scrollingElement.scrollHeight;
      }
      await wait();
      if (gate() || !page().pathname.toLowerCase().endsWith(noteId)) break;
    }
    return completed('loading_stalled');
  }
  for (let attempt = 0; attempt < 32; attempt++) {
    const problem = gate();
    if (problem) return problem;
    const path = page().pathname;
    const matched = id(
      path.match(direct)?.[1] ||
        path.match(/^\/user\/profile\/[a-f0-9]{24}\/([a-f0-9]{24})\/?$/i)?.[1],
    );
    if (matched !== noteId) {
      if (source && !matched && attempt < 12) {
        await wait();
        continue;
      }
      return failed('wrong_note');
    }
    const note = current()?.note;
    if (note?.noteId && id(note.noteId) !== noteId) return failed('wrong_note');
    if (sourceId && note?.user?.userId && id(note.user.userId) !== sourceId)
      return failed('wrong_author');
    const ready =
      !!note?.noteId &&
      !!note.user?.userId &&
      (note.time ||
        note.lastUpdateTime ||
        (Object.hasOwn(note, 'desc') && Object.hasOwn(note, 'tagList')));
    if (state().note && !ready && attempt < 22) {
      await wait();
      continue;
    }
    if ((source && !ready) || (note && !ready))
      return failed('note_unavailable', {
        recovery: 'The site did not finish loading this note. Verify the source card in Chrome.',
      });
    const title = line(
      note?.title ??
        text(single('#detail-title, .note-content .title, [data-testid=note-detail-title]')),
    );
    const content = clean(
      note?.desc ??
        text(single('#detail-desc, .note-content .desc, [data-testid=note-detail-desc]')),
    ).replace(/#([^#\n]+?)\[话题\]#/g, '#$1');
    const { items, hasVideo } = readMedia(note);
    const common = {
      success: true,
      coverage: coverage(),
      noteId,
      title,
      type: hasVideo ? 'video' : items.some((item) => item.livePhoto) ? 'live_photo' : 'normal',
      sources: { page: noteUrl(noteId) },
    };
    if (mediaOnly && items.length) {
      const media = items.slice(offset, offset + maxItems);
      const recommendedTools = [];
      if (media.some((item) => item.kind === 'image')) recommendedTools.push('gallery-dl');
      if (media.some((item) => item.kind === 'video' || item.motionUrl))
        recommendedTools.push('yt-dlp');
      return {
        ...common,
        media,
        recommendedTools,
        availableCount: items.length,
        ...pagination(media.length, offset + media.length < items.length),
      };
    }
    if (!mediaOnly && (title || content || items.length || hasVideo)) {
      const authorLink = single(
        '.author-wrapper a[href*="/user/profile/"], a[data-testid=note-author-link]',
      );
      const userId =
        id(note?.user?.userId) ||
        id(authorLink?.pathname?.match(/^\/user\/profile\/([a-f0-9]{24})\/?$/i)?.[1]);
      if (sourceId && userId && sourceId !== userId) return failed('wrong_author');
      const author = {
        name: line(
          note?.user?.nickname ||
            note?.user?.nickName ||
            text(
              single(
                '.author-wrapper .username, .author-container .name, [data-testid=note-author-name]',
              ),
            ),
        ),
        ...(userId ? { userId, url: userUrl(userId) } : {}),
      };
      const publishedAt =
        timestamp(note?.time) ||
        text(single('.bottom-container .date, .note-content .date, [data-testid=note-date]'));
      const updatedAt = timestamp(note?.lastUpdateTime);
      const tags = [
        ...new Set(
          (note?.tagList?.length
            ? note.tagList.map((item) => item?.name)
            : many('#hash-tag, a.tag, [data-testid=note-tag]').map(text)
          )
            .map((t) => line(t).replace(/^#/, ''))
            .filter(Boolean),
        ),
      ].slice(0, 20);
      const stats = {};
      const raw = note?.interactInfo;
      for (const [key, value] of Object.entries({
        likes: raw?.likedCount ?? text(single('.like-wrapper .count, [data-testid=note-likes]')),
        collects:
          raw?.collectedCount ??
          text(single('.collect-wrapper .count, [data-testid=note-collects]')),
        comments:
          raw?.commentCount ??
          text(single('.chat-wrapper .count, [data-testid=note-comments-count]')),
        shares: raw?.shareCount ?? raw?.sharedCount,
      })) {
        if (count(value)) stats[key] = count(value);
      }
      const imageItems = items.filter((item) => item.kind === 'image');
      const images = imageItems.map((item) => item.url);
      const contentLimit = 16_000;
      const contentTruncated = content.length > contentLimit;
      // Avoid splitting a surrogate pair at the output boundary.
      const visibleContent = contentTruncated
        ? content.slice(0, contentLimit).replace(/[\uD800-\uDBFF]$/u, '')
        : content;
      const comments = await readComments();
      const failedGate = gate();
      if (failedGate) return failedGate;
      if (path !== page().pathname) return failed('wrong_note');
      return {
        ...common,
        content: visibleContent,
        contentTruncated,
        author,
        publishedAt,
        ...(updatedAt ? { updatedAt } : {}),
        ...(offset === 0 ? { tags, images } : {}),
        stats,
        imageCount: imageItems.length,
        hasVideo,
        ...(hasVideo && items.find((item) => item.posterUrl)
          ? { posterUrl: items.find((item) => item.posterUrl).posterUrl }
          : {}),
        ...comments,
      };
    }
    await wait();
  }
  return failed(mediaOnly ? 'media_unavailable' : 'loading_timeout');
}

async function readDots(input, tools) {
  const {
    root,
    page,
    wait,
    unwrap,
    state,
    clean,
    line,
    text,
    single,
    many,
    id,
    noteUrl,
    userUrl,
    cdn,
    failed,
    gate,
    coverage,
  } = tools;
  const normalize = (raw) =>
    line(
      line(raw).replace(
        /(?:^|\s)site:(?:www\.)?(?:xiaohongshu\.com|xhslink\.com)(?:\/\S*)?(?=\s|$)/gi,
        ' ',
      ),
    );
  const query = normalize(input.query);
  if (!query) return failed('invalid_query');
  const maxSources = input.maxSources ?? 30;
  // A new Dots conversation can reorder cards and omit their note links.
  const fingerprint = (value) => {
    let hash = 2166136261;
    for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
    return (hash >>> 0).toString(36);
  };
  const prefix = 'dots:' + fingerprint(query) + ':';
  const cursor = input.cursor || '';
  const legacy = /^\d+$/.test(cursor);
  if (cursor && !legacy && !cursor.startsWith(prefix)) return failed('invalid_cursor');
  const offset = legacy ? Number(cursor) : 0;
  const prior = new Set(cursor.startsWith(prefix) ? cursor.slice(prefix.length).split(',') : []);
  const target = offset + prior.size + maxSources + 1;
  const budget = input.maxWaitMs ?? 25000;
  const end = Date.now() + budget;
  const sources = { page: root + '/ai_chat_tab?searchKeyWord=' + encodeURIComponent(query) };
  const safeUrl = (raw) => {
    try {
      const link = new URL(raw);
      if (link.protocol !== 'https:' || link.username || link.password) return '';
      if (/(^|\.)xiaohongshu\.com$/.test(link.hostname)) return link.origin + link.pathname;
      for (const key of Array.from(link.searchParams.keys()))
        if (!/^(?:lang|page|p|id|q|v|article|post)$/i.test(key)) link.searchParams.delete(key);
      link.hash = '';
      return link.href;
    } catch {
      return '';
    }
  };
  const stripHtml = (value) =>
    clean(value)
      .replace(/<(?:script|style)\b[^>]*>[\s\S]*?<\/(?:script|style)>/gi, '')
      .replace(/<(?:br|\/p|\/div)\b[^>]*>/gi, '\n')
      .replace(/<\/?[a-z][^>]*>/gi, '')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/(?:https?:\/\/|xhsdiscover:\/\/)[^\s)\]<>"'，。；]+/gi, safeUrl)
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(
        /(?:xsec_token|xsec_source|conversation_?id|session_?id|access_token)\s*=\s*[^&\s]*/gi,
        '',
      )
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  const active = () => unwrap(state().conversation?.activeConversation);
  const currentRound = () => {
    const rows = unwrap(active()?.rounds);
    const last = Object.values(rows || {}).at(-1);
    return normalize(unwrap(last?.userMessage)?.text) === query ? last : undefined;
  };
  const issue = () => {
    const failure = gate();
    if (failure) return failure;
    const url = page();
    const current = normalize(url.searchParams.get('searchKeyWord'));
    if (url.pathname !== '/ai_chat_tab' || (current && current !== query))
      return failed('wrong_search');
  };
  const linkedNote = (url) =>
    id(
      url.match(
        /^https:\/\/(?:www\.)?xiaohongshu\.com\/(?:explore|search_result|discovery\/item|user\/profile\/[a-f0-9]{24})\/([a-f0-9]{24})\/?$/i,
      )?.[1],
    );
  function buildSources(records, blocks) {
    const results = [];
    const seen = new Map();
    function add(raw, relation) {
      if (!raw) return;
      const url = safeUrl(raw.link || raw.url || raw.href);
      const fromUrl = linkedNote(url);
      const stated = id(
        raw.noteId || raw.note_id || (raw.type === 'note' && (raw.entity_id || raw.id)),
      );
      if (stated && fromUrl && fromUrl !== stated) return;
      const noteId = stated || fromUrl;
      if (
        !noteId &&
        (raw.type === 'note' ||
          raw.noteId ||
          raw.note_id ||
          !url ||
          cdn(url) ||
          /(^|\.)xiaohongshu\.com$/i.test(new URL(url).hostname))
      )
        return;
      const key = noteId ? noteUrl(noteId) : url;
      const authorId = id(raw.userId || raw.user?.userId || raw.user_id);
      const author = line(raw.sourceNickname || raw.user?.nickname);
      const title = stripHtml(raw.title || raw.displayTitle || raw.innerText);
      if (seen.has(key)) {
        const previous = seen.get(key);
        if (previous.authorId && authorId && previous.authorId !== authorId) return;
        if (!previous.author && author) previous.author = author;
        if (!previous.title && title) previous.title = title;
        if (!previous.authorId && authorId) previous.authorId = authorId;
        return;
      }
      if (results.length >= target) return;
      const webId = line(raw.entity_id || raw.id);
      const citation = {
        index: results.length + 1,
        type: noteId ? 'note' : 'web',
        id: noteId || (/^[\w-]{1,80}$/.test(webId) ? webId : 'web-' + (results.length + 1)),
        url: key,
        relation,
      };
      if (title) citation.title = title;
      if (authorId) citation.authorId = authorId;
      if (author) citation.author = author;
      if (raw.time && line(raw.time)) citation.time = line(raw.time);
      const imageUrl = cdn(raw.image_url || raw.imageUrl || raw.cover?.urlDefault || raw.url);
      if (imageUrl) citation.imageUrl = imageUrl;
      results.push(citation);
      seen.set(key, citation);
    }
    for (const row of records) add(row, 'reference');
    for (const block of blocks)
      for (const link of block?.querySelectorAll?.('a[href]') || []) add(link, 'link');
    return { results, add };
  }
  function formatAnswer(markdown, results) {
    const answer = String(markdown || '').replace(/::dqa:quote:(\{[^\n]*?\}\})/g, (_full, body) => {
      try {
        const marker = JSON.parse(body);
        const ids = String(marker.params?.entity_id || marker.entity_id || '')
          .split(',')
          .map(line);
        const numbers = [
          ...new Set(
            ids.map((key) => results.find((row) => row.id === key)?.index).filter(Boolean),
          ),
        ];
        return numbers.length ? ' ' + numbers.map((value) => '[' + value + ']').join('') : '';
      } catch {
        return '';
      }
    });
    return stripHtml(answer);
  }
  async function loadedReferences(ai) {
    if (!ai?.conversationId || !ai.msgId || Date.now() >= end) return [];
    try {
      const endpoint = 'https://so.xiaohongshu.com/api/sns/web/v1/search/dqa/onebox/detail';
      for (const entry of performance.getEntriesByType('resource').reverse()) {
        if (!entry.name.startsWith(endpoint + '?')) continue;
        const url = new URL(entry.name);
        const messageId = url.searchParams.get('message_id');
        if (
          !messageId ||
          ai.msgId !== 'ai-' + messageId ||
          ai.conversationId !== url.searchParams.get('conversation_id')
        )
          continue;
        // The drawer omits note links and can return fewer items than its requested size.
        url.searchParams.set('size', '100');
        const response = await fetch(url.href, {
          credentials: 'include',
          redirect: 'error',
          signal: AbortSignal.timeout(Math.max(1, Math.min(3000, end - Date.now()))),
        });
        if (!response.ok) break;
        const body = await response.json();
        if (body?.code !== 0 || !Array.isArray(body.data?.items)) break;
        return body.data.items
          .filter((item) => item?.type === 'note' && id(item.id))
          .map((item) => ({
            noteId: item.id,
            title: line(item.title) || line(item.content).slice(0, 100),
            authorId: id(item.user_id),
            author: line(item.nick_name),
          }));
      }
    } catch {
      // Keep the visible cards when the page request is unavailable.
    }
    return [];
  }
  async function referenceCards(container, allowance, ai) {
    const toggle = container?.querySelector?.('.progress-wrapper');
    const result = [];
    if (!allowance || Date.now() + 150 >= end) return result;
    const selector =
      '.xhs-sq-source-panel .xhs-sq-source-card, .xhs-drawer-reference .xhs-sq-source-card';
    const localCards = () => [...(container?.querySelectorAll?.(selector) ?? [])];
    if (!localCards().length) {
      if (!toggle) return result;
      if (!single(selector)) toggle.click();
    }
    const seen = new Set();
    let pendingCount = 0;
    for (let poll = 0; poll < 20 && Date.now() < end; poll++) {
      if (issue() || !currentRound()) break;
      const scoped = localCards();
      const cards = scoped.length ? scoped : many(selector);
      if (cards.length <= pendingCount) {
        await wait(120);
        continue;
      }
      if (!pendingCount) {
        for (const row of await loadedReferences(ai)) {
          if (seen.has(row.noteId)) continue;
          seen.add(row.noteId);
          result.push(row);
          if (result.length >= allowance) return result;
        }
      }
      for (const card of cards) {
        const title = line(text(card.querySelector('.xhs-sq-source-card__title')));
        const author = card.querySelector('a.xhs-sq-source-card__author');
        const authorId = id(author?.pathname?.match(/^\/user\/profile\/([a-f0-9]{24})\/?$/i)?.[1]);
        const targets = new Set(
          [
            id(card.getAttribute?.('data-note-id')),
            ...[...card.querySelectorAll('a[href]')].map((link) => linkedNote(safeUrl(link.href))),
          ].filter(Boolean),
        );
        const noteId = targets.size === 1 ? [...targets][0] : '';
        const key = noteId || authorId + ' ' + title;
        if (!title || seen.has(key)) continue;
        seen.add(key);
        const excerpt = line(text(card.querySelector('.xhs-sq-source-card__content'))).slice(
          0,
          360,
        );
        result.push({
          title,
          noteId,
          ...(excerpt ? { excerpt } : {}),
          ...(authorId ? { authorId, authorUrl: userUrl(authorId) } : {}),
          ...(text(author) ? { author: line(text(author)) } : {}),
        });
        if (result.length >= allowance) return result;
      }
      const more = cards
        .at(-1)
        ?.closest?.('.xhs-sq-source-panel')
        ?.querySelector('.xhs-sq-source-panel__more');
      if (!more || more.disabled) break;
      pendingCount = cards.length;
      more.click();
      poll = 0;
      await wait(120);
    }
    return result;
  }
  async function finish(raw, finished, ai, blocks, legacy) {
    const groups = Array.isArray(ai?.dataFragments) ? ai.dataFragments : [];
    const refs =
      legacy ||
      groups.flatMap((f) => [
        ...(Array.isArray(f?.referenceNoteList) ? f.referenceNoteList : []),
        ...(Array.isArray(f?.noteList) ? f.noteList : []),
      ]);
    const { results: linked, add } = buildSources(refs, blocks);
    const cards =
      finished && ai
        ? await referenceCards(many('.ai-message').at(-1), target - linked.length, ai)
        : [];
    const error = issue();
    if (error) return error;
    if (ai && unwrap(currentRound()?.aiMessage) !== ai) return failed('wrong_search');
    const images = (Array.isArray(ai?.agentElements) ? ai.agentElements : []).flatMap((element) =>
      Array.isArray(element?.content?.imageList) ? element.content.imageList : [],
    );
    const related = [];
    for (const { noteId, ...card } of cards) {
      if (noteId)
        add(
          { noteId, title: card.title, userId: card.authorId, sourceNickname: card.author },
          'reference',
        );
      else related.push(card);
    }
    const unlinked = related.filter(
      (card) =>
        !linked.some(
          (entry) =>
            card.authorId && entry.authorId === card.authorId && entry.title === card.title,
        ),
    );
    const keys = (row) => {
      const ids = row.url ? [fingerprint(row.url)] : [];
      if (row.title) ids.push(fingerprint((row.authorId || row.author || '') + '\n' + row.title));
      return ids;
    };
    const fresh = (row) => !keys(row).some((key) => prior.has(key));
    const available = linked.filter(fresh);
    const remaining = unlinked.filter(fresh);
    const results = available.slice(offset, offset + maxSources);
    const cardOffset = Math.max(0, offset - available.length);
    const sourceCards = remaining.slice(cardOffset, cardOffset + maxSources - results.length);
    const returnedCount = results.length + sourceCards.length;
    for (const row of [...available, ...remaining].slice(0, offset + returnedCount)) {
      for (const key of keys(row)) prior.add(key);
    }
    const hasMore =
      prior.size <= 1000 &&
      (prefix + [...prior].join(',')).length <= 10000 &&
      available.length + remaining.length > offset + returnedCount;
    const answer = formatAnswer(raw, results);
    if (!answer) return failed('loading_timeout');
    const media = buildSources([], []);
    for (const image of images)
      if (!results.some((row) => row.id === id(image?.noteId))) media.add(image, 'illustration');
    const illustrations = media.results.slice(0, maxSources - results.length - sourceCards.length);
    return {
      success: true,
      coverage: finished ? (legacy ? 'authenticated_page' : coverage()) : 'partial_due_to_loading',
      query,
      finished,
      answer,
      requestedCount: maxSources,
      returnedCount,
      hasMore,
      ...(hasMore ? { nextCursor: prefix + [...prior].join(',') } : {}),
      citationCoverage: results.length
        ? sourceCards.length
          ? 'mixed'
          : 'linked'
        : sourceCards.length
          ? 'cards_only'
          : 'none',
      citations: results,
      ...(sourceCards.length ? { sourceCards } : {}),
      ...(illustrations.length ? { illustrations } : {}),
      sources,
    };
  }
  async function legacyResult(key) {
    const api = 'https://edith.xiaohongshu.com/api/sns/agentspark/web/conversation/detail';
    const apiUrl =
      api + '?session_id=' + encodeURIComponent(key) + '&biz=xhs_dots_pc&count=20&in_order=false';
    try {
      const response = await fetch(apiUrl, {
        credentials: 'include',
        signal: AbortSignal.timeout(Math.max(1, Math.min(3000, end - Date.now()))),
      });
      if (response.status === 461) return failed('captcha_required');
      if (response.status === 401 || response.status === 403) return failed('requires_auth');
      if (!response.ok) return;
      const detail = await response.json();
      if (detail.code === 461) return failed('captcha_required');
      if (detail.code === -100 || detail.code === 401) return failed('requires_auth');
      if (detail.code || !Array.isArray(detail.data?.messages)) return;
      const rows = detail.data.messages;
      const payloads = (msg) =>
        Array.isArray(msg?.msg_info?.payloads) ? msg.msg_info.payloads : [];
      const question = rows
        .slice()
        .reverse()
        .find(
          (msg) =>
            msg.sender_id !== 'diandian-agent' &&
            payloads(msg).some(
              (item) =>
                item.content_type === 4 &&
                normalize(item.inputs?.map((row) => row.info?.text).join(' ')) === query,
            ),
        );
      if (!question?.msg_id) return;
      const replies = rows.filter(
        (msg) => msg.sender_id === 'diandian-agent' && msg.reply_to === question.msg_id,
      );
      const responseItems = replies.flatMap(payloads);
      const markdown = responseItems
        .filter((item) => item.content_type === 8)
        .flatMap((item) => item.elements || [])
        .map((item) => item.markdown?.text)
        .filter(Boolean)
        .join('\n\n');
      const refs = responseItems
        .filter((item) => item.content_type === 9)
        .flatMap((item) => item.thinking?.response || []);
      if (markdown) {
        sources.api = api + '?biz=xhs_dots_pc';
        return finish(
          markdown,
          replies.some((msg) => msg.msg_info?.extra?.finish_reason === 'stop'),
          null,
          [],
          refs,
        );
      }
    } catch {
      return;
    }
  }
  let latest;
  let requested = false;
  for (let attempt = 0; attempt <= Math.ceil(budget / 250); attempt++) {
    const error = issue();
    if (error) return error;
    const round = currentRound();
    const ai = unwrap(round?.aiMessage);
    const container = many('.ai-message').at(-1);
    const queryInUrl = normalize(page().searchParams.get('searchKeyWord'));
    const matching = !!round || (!active() && queryInUrl === query);
    if (matching) {
      const blocks = [
        ...(container?.querySelectorAll?.('.xhs-ai-md-container .markdown-block') || []),
      ];
      if (!blocks.length && !container) {
        const node = single('[data-testid=dots-answer], .answer-markdown, .ai-answer');
        if (node) blocks.push(node);
      }
      const raw = clean(ai?.text) || blocks.map(text).filter(Boolean).join('\n\n');
      if (raw) {
        const finished =
          ai?.isFinished === true ||
          round?.isComplete === true ||
          (!!container?.classList?.contains('ai-message-finished') &&
            (!round || Object.values(unwrap(active()?.rounds) || {}).at(-1) === round));
        if (finished && stripHtml(raw)) return finish(raw, true, ai, blocks);
        latest = { raw, ai, blocks };
      }
      const key =
        page().searchParams.get('conversationId') || page().searchParams.get('conversation_id');
      if (
        !container &&
        !state().conversation &&
        !raw &&
        !requested &&
        attempt >= 2 &&
        /^[\da-f-]{8,64}$/i.test(key || '') &&
        typeof fetch === 'function'
      ) {
        requested = true;
        const result = await legacyResult(key);
        if (result) return result;
      }
    }
    if (Date.now() >= end) break;
    await wait(Math.min(250, end - Date.now()));
  }
  if (latest) return finish(latest.raw, false, latest.ai, latest.blocks);
  return failed(active() && !currentRound() ? 'wrong_search' : 'loading_timeout');
}

export const xiaohongshuReaderIds = [
  'visible-search',
  'author-summary',
  'note-detail',
  'media-discovery',
  'dots-search',
].map((suffix) => 'xiaohongshu-' + suffix);

export function xiaohongshuReaderProgram(id) {
  if (!xiaohongshuReaderIds.includes(id)) throw new Error('Unknown Xiaohongshu reader');
  const reader = id.endsWith('dots-search')
    ? readDots
    : id.endsWith('visible-search') || id.endsWith('author-summary')
      ? readList
      : readNote;
  const mode = id.endsWith('author-summary') || id.endsWith('media-discovery');
  const body = `return (${reader.toString()})(input, (${pageTools.toString()})(), ${mode});`;
  return body.replace(/\r\n/g, '\n');
}
