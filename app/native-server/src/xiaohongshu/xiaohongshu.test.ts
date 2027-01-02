import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { XIAOHONGSHU_LOGIN_STATES } from 'chrome-mcp-shared';
import { setSelectedChromeProfile } from '../chrome-profiles';
import { redactDiagnosticText } from '../diagnostic-redaction';
import { appendEventLog, eventsLogPath } from '../event-log';
import { validator } from '../schema-validation';
import { assertNoPersistedSecrets } from '../secret-scan';
import {
  XiaohongshuQrHandoffStore,
  classifyXiaohongshuLoginState,
  cropQrRegionFromPng,
  decodePng,
  encodePng,
  evaluateXiaohongshuExecutionGate,
} from './index';

const RECIPES_DIR = path.resolve(__dirname, '../../../../skills/browserpaw/assets/recipes');

function loadRecipe(id: string): {
  id: string;
  steps: Array<{ tool: string; args: { code: string } }>;
  outputSchema: Record<string, unknown>;
} {
  return JSON.parse(fs.readFileSync(path.join(RECIPES_DIR, `${id}.json`), 'utf8')) as {
    id: string;
    steps: Array<{ tool: string; args: { code: string } }>;
    outputSchema: Record<string, unknown>;
  };
}

async function executeRecipeCode(
  code: string,
  input: Record<string, unknown>,
  href: string,
  document: Record<string, unknown>,
  state: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const parsed = new URL(href);
  const location = { origin: parsed.origin, href: parsed.href, pathname: parsed.pathname };
  const fn = new Function(
    'input',
    'location',
    'document',
    'URL',
    'setTimeout',
    'globalThis',
    `return (async () => {${code}})();`,
  ) as (...args: unknown[]) => Promise<unknown>;
  return (await fn(input, location, document, URL, (cb: () => void) => cb(), {
    window: { __INITIAL_STATE__: state },
  })) as Record<string, unknown>;
}

function makeSyntheticPng(width: number, height: number): Buffer {
  const rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 4;
      // Paint a bright QR square at x=[20..44], y=[16..40]
      const inQr = x >= 20 && x < 44 && y >= 16 && y < 40;
      rgba[idx] = inQr ? 16 : 240;
      rgba[idx + 1] = inQr ? 16 : 242;
      rgba[idx + 2] = inQr ? 16 : 246;
      rgba[idx + 3] = 255;
    }
  }
  return encodePng(width, height, 6, rgba);
}

describe('FX-12 Xiaohongshu login state machine and Profile enforcement', () => {
  let tempRoot: string;
  let homeDir: string;
  let userDataDir: string;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'browserpaw-xhs-'));
    homeDir = path.join(tempRoot, 'home');
    userDataDir = path.join(tempRoot, 'chrome');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(path.join(userDataDir, 'Default'), { recursive: true });
    fs.mkdirSync(path.join(userDataDir, 'Profile 2'), { recursive: true });
    fs.writeFileSync(
      path.join(userDataDir, 'Local State'),
      JSON.stringify({
        profile: {
          info_cache: {
            Default: { name: 'Personal' },
            'Profile 2': { name: 'Xiaohongshu Research' },
          },
        },
      }),
    );
  });

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('distinguishes all 8 frozen login states and separates empty results from auth failures', () => {
    const observed = new Set<string>();

    const readyPublic = classifyXiaohongshuLoginState({
      url: 'https://www.xiaohongshu.com/search_result?keyword=coffee',
      hasContentItems: true,
    });
    expect(readyPublic).toMatchObject({
      state: 'ready_public',
      ready: true,
      authenticated: false,
      isEmptyResult: false,
    });
    observed.add(readyPublic.state);

    const emptyPublic = classifyXiaohongshuLoginState({
      url: 'https://www.xiaohongshu.com/search_result?keyword=zzzz-none',
      hasContentItems: false,
      hasEmptyStateMarker: true,
      bodyText: '暂无相关内容',
    });
    expect(emptyPublic).toMatchObject({
      state: 'ready_public',
      ready: true,
      isEmptyResult: true,
    });

    const readyAuth = classifyXiaohongshuLoginState({
      url: 'https://www.xiaohongshu.com/explore/0123456789abcdef01234567',
      hasContentItems: true,
      hasAuthenticatedSession: true,
    });
    expect(readyAuth).toMatchObject({
      state: 'ready_authenticated',
      ready: true,
      authenticated: true,
    });
    observed.add(readyAuth.state);

    const loginPage = classifyXiaohongshuLoginState({
      url: 'https://www.xiaohongshu.com/login',
      hasLoginModal: true,
    });
    expect(loginPage).toMatchObject({
      state: 'login_page_detected',
      ready: false,
      userActionRequired: true,
      isEmptyResult: false,
    });
    observed.add(loginPage.state);

    const qrLogin = classifyXiaohongshuLoginState({
      url: 'https://www.xiaohongshu.com/search_result?keyword=coffee',
      hasLoginModal: true,
      hasQrElement: true,
      bodyText: '扫码登录小红书',
    });
    expect(qrLogin).toMatchObject({
      state: 'qr_login_available',
      ready: false,
      qrAvailable: true,
      recoveryAction: 'open_qr_handoff',
    });
    observed.add(qrLogin.state);

    const smsLogin = classifyXiaohongshuLoginState({
      url: 'https://www.xiaohongshu.com/search_result?keyword=coffee',
      hasLoginModal: true,
      hasSmsInput: true,
      bodyText: '手机号验证码登录',
    });
    expect(smsLogin).toMatchObject({
      state: 'sms_login_available',
      ready: false,
      qrAvailable: false,
      recoveryAction: 'complete_sms_login',
    });
    observed.add(smsLogin.state);

    const captcha = classifyXiaohongshuLoginState({
      url: 'https://www.xiaohongshu.com/search_result?keyword=coffee',
      hasCaptcha: true,
    });
    expect(captcha).toMatchObject({
      state: 'captcha_required',
      ready: false,
      recoveryAction: 'solve_captcha_in_browser',
    });
    observed.add(captcha.state);

    const timeout = classifyXiaohongshuLoginState({
      url: 'https://www.xiaohongshu.com/search_result?keyword=coffee',
      timedOut: true,
    });
    expect(timeout).toMatchObject({
      state: 'loading_timeout',
      ready: false,
      recoveryAction: 'retry_after_load',
    });
    observed.add(timeout.state);

    const blocked = classifyXiaohongshuLoginState({
      url: 'https://www.xiaohongshu.com/search_result?keyword=coffee',
      httpStatus: 461,
    });
    expect(blocked).toMatchObject({
      state: 'blocked_or_unsupported',
      ready: false,
      recoveryAction: 'check_access_or_profile',
    });
    observed.add(blocked.state);

    expect([...observed].sort()).toEqual([...XIAOHONGSHU_LOGIN_STATES].sort());
  });

  it('refuses execution when Chrome Profile is unconfigured or deleted without silently picking Default', () => {
    const unconfigured = evaluateXiaohongshuExecutionGate({
      capability: 'search',
      homeDir,
      userDataDir,
    });
    expect(unconfigured).toMatchObject({
      ok: false,
      code: 'profile_not_configured',
      pluginId: 'xiaohongshu-visible-search',
    });

    setSelectedChromeProfile({
      siteOrPluginId: 'xiaohongshu',
      profileDirectory: 'Profile 2',
      homeDir,
      userDataDir,
    });
    fs.rmSync(path.join(userDataDir, 'Profile 2'), { recursive: true, force: true });

    const missing = evaluateXiaohongshuExecutionGate({
      capability: 'note_detail',
      homeDir,
      userDataDir,
    });
    expect(missing).toMatchObject({
      ok: false,
      code: 'profile_unavailable',
      profileDirectory: 'Profile 2',
      pluginId: 'xiaohongshu-note-detail',
    });
  });
});

describe('FX-13 Xiaohongshu cropped QR privacy handoff', () => {
  let tempRoot: string;
  let homeDir: string;
  let userDataDir: string;
  let prevHomeEnv: string | undefined;

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'browserpaw-xhs-qr-'));
    homeDir = path.join(tempRoot, 'home');
    userDataDir = path.join(tempRoot, 'chrome');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.mkdirSync(path.join(userDataDir, 'Profile 2'), { recursive: true });
    fs.writeFileSync(
      path.join(userDataDir, 'Local State'),
      JSON.stringify({
        profile: { info_cache: { 'Profile 2': { name: 'XHS Account' } } },
      }),
    );
    setSelectedChromeProfile({
      siteOrPluginId: 'xiaohongshu',
      profileDirectory: 'Profile 2',
      homeDir,
      userDataDir,
    });
    prevHomeEnv = process.env.BROWSERPAW_HOME;
    process.env.BROWSERPAW_HOME = homeDir;
  });

  afterEach(() => {
    if (prevHomeEnv === undefined) delete process.env.BROWSERPAW_HOME;
    else process.env.BROWSERPAW_HOME = prevHomeEnv;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('crops only the QR region, exposes it solely on user surface, blocks persistence/logging, and destroys on completion or expiry', () => {
    const fullPng = makeSyntheticPng(80, 64);
    const cropped = cropQrRegionFromPng(fullPng, { x: 20, y: 16, width: 24, height: 24 }, 4);
    expect(cropped.appliedBounds.width).toBe(32);
    expect(cropped.appliedBounds.height).toBe(32);
    expect(cropped.croppedDataUrl.startsWith('data:image/png;base64,')).toBe(true);
    const decodedCrop = decodePng(Buffer.from(cropped.croppedDataUrl.split(',')[1], 'base64'));
    expect(decodedCrop.width).toBe(32);
    expect(decodedCrop.height).toBe(32);

    const store = new XiaohongshuQrHandoffStore();
    const now = Date.parse('2026-12-20T09:10:00.000Z');
    const gate = evaluateXiaohongshuExecutionGate({
      capability: 'search',
      signals: {
        url: 'https://www.xiaohongshu.com/search_result?keyword=coffee',
        hasLoginModal: true,
        hasQrElement: true,
      },
      screenshotPng: fullPng,
      qrBounds: { x: 20, y: 16, width: 24, height: 24 },
      homeDir,
      userDataDir,
      handoffStore: store,
      nowMs: now,
    });

    expect(gate.ok).toBe(false);
    expect(gate.state).toBe('qr_login_available');
    expect(gate.handoff).toBeDefined();
    const handoffId = gate.handoff!.handoffId;

    // 1) Local user surface has the cropped QR data URL.
    const userSurface = store.getUserSurface(handoffId, now + 1000);
    expect(userSurface?.qrImageDataUrl?.startsWith('data:image/png;base64,')).toBe(true);
    const surfacePng = decodePng(Buffer.from(userSurface!.qrImageDataUrl!.split(',')[1], 'base64'));
    expect(surfacePng.width).toBeLessThan(80);
    expect(surfacePng.height).toBeLessThan(64);
    expect(userSurface?.handoffUrl).toBeUndefined();

    // 2) Agent output and serialized gate have ZERO QR image bytes.
    const agentJson = JSON.stringify({
      gate,
      agentView: store.getAgentView(handoffId, now + 1000),
    });
    expect(agentJson).not.toContain('data:image/png');
    expect(agentJson).not.toContain(userSurface!.qrImageDataUrl!.slice(-24));
    expect(agentJson).not.toContain('qrImageDataUrl');
    expect(agentJson).not.toContain('qrBounds');

    // 3) Diagnostic redaction strips any accidental QR payload string.
    const redacted = redactDiagnosticText(
      JSON.stringify({ qrImageDataUrl: cropped.croppedDataUrl, note: 'safe' }),
    );
    expect(redacted).not.toContain('data:image/png');
    expect(redacted).not.toContain(cropped.croppedDataUrl.slice(-24));

    // 4) Event log strips transient QR fields before writing to disk.
    appendEventLog({
      ts: new Date(now).toISOString(),
      command: 'xhs_login_status',
      ok: false,
      qrImageDataUrl: cropped.croppedDataUrl,
      nested: { qrBase64: cropped.croppedDataUrl.split(',')[1] },
    });
    const logText = fs.readFileSync(eventsLogPath(), 'utf8');
    expect(logText).not.toContain('data:image/png');
    expect(logText).not.toContain(cropped.croppedDataUrl.slice(-24));

    // 5) Learning / skill persistence rejects QR payloads outright.
    expect(() => assertNoPersistedSecrets({ preview: cropped.croppedDataUrl }, 'recipe')).toThrow(
      /credential-like/i,
    );

    // 6) Completing login destroys the transient QR crop in memory.
    const polled = store.pollLoginCompletion(
      handoffId,
      {
        url: 'https://www.xiaohongshu.com/search_result?keyword=coffee',
        hasAuthenticatedSession: true,
        hasContentItems: true,
      },
      now + 5000,
    );
    expect(polled.completed).toBe(true);
    expect(JSON.stringify(polled)).not.toContain('data:image/png');
    expect(store.getUserSurface(handoffId, now + 5000)).toBeNull();
    expect(store.size(now + 5000)).toBe(0);

    // 7) Expiry TTL also purges transient handoff automatically.
    const expiring = store.createHandoff({
      profileDirectory: 'Profile 2',
      profileName: 'XHS Account',
      state: 'qr_login_available',
      recoveryMessage: 'Scan QR',
      screenshotPng: fullPng,
      qrBounds: { x: 20, y: 16, width: 24, height: 24 },
      ttlMs: 60_000,
      nowMs: now,
    });
    expect(store.getUserSurface(expiring.handoffId, now + 10_000)?.qrImageDataUrl).toContain(
      'data:image/png;base64,',
    );
    expect(store.getUserSurface(expiring.handoffId, now + 61_000)).toBeNull();
  });
});

describe('Xiaohongshu hydrated pages', () => {
  const noteId = 'a'.repeat(24);
  const authorId = 'b'.repeat(24);
  const home = 'https://www.xiaohongshu.com';
  const dom = { querySelector: () => null, querySelectorAll: () => [] };
  const read = async (
    reader: string,
    inputs: Record<string, unknown>,
    path: string,
    state: Record<string, unknown>,
  ) => {
    const definition = loadRecipe('xiaohongshu-' + reader);
    const output = await executeRecipeCode(
      definition.steps[0].args.code,
      inputs,
      home + path,
      dom,
      state,
    );
    if (output.success)
      expect(validator.getValidator(definition.outputSchema)(output).valid).toBe(true);
    return output;
  };
  const card = (index: number, displayTitle: string) => ({
    id: index.toString(16).padStart(24, '0'),
    modelType: 'note',
    noteCard: {
      displayTitle,
      user: { userId: authorId, nickname: 'Author' },
      cover: { urlDefault: 'https://img.xhscdn.com/file?xsec_token=PRIVATE' },
      interactInfo: { likedCount: '0', commentCount: '2' },
    },
  });
  const search = (query: string, items: unknown[], extra: Record<string, unknown> = {}) =>
    read(
      'visible-search',
      { query, ...extra },
      '/search_result?keyword=' + encodeURIComponent(query),
      {
        search: {
          searchContext: { keyword: query },
          feeds: { _rawValue: items },
          hasMore: false,
          loading: false,
        },
      },
    );
  it('filters recommendations, ads, duplicates and wrong versions before enforcing the note budget', async () => {
    const items = [
      { ...card(1, 'GPT 6.3'), adInfo: {} },
      { ...card(2, 'GPT 6.3'), modelType: 'related' },
      card(3, 'GPT 6.30'),
      card(4, 'GPT 6.3 Astra'),
      card(4, 'GPT 6.3'),
      card(5, 'Astra forecast 6.3'),
      card(6, 'GPT-6.3 update'),
    ];
    const result = await search('GPT6.3 Astra', items, { limit: 2 });
    expect(result).toMatchObject({
      returnedCount: 2,
      requestedCount: 2,
      stopReason: 'limit',
      notes: [{ title: 'GPT 6.3 Astra', authorId, likes: '0' }, { title: 'GPT-6.3 update' }],
    });
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
    expect(
      await search('AI', [card(1, 'paid news'), card(2, 'AI research')], { match: 'exact' }),
    ).toMatchObject({ returnedCount: 1, filteredCount: 1 });
    expect(await search('unrelated', items)).toMatchObject({
      returnedCount: 0,
      stopReason: 'end_of_results',
    });
    expect(await search('unrelated', items, { match: 'site' })).toMatchObject({ returnedCount: 4 });
  });
  it('continues a search without duplicates and rejects cursors from another query', async () => {
    const items = Array.from({ length: 35 }, (_, index) => card(index, 'Coffee ' + index));
    const first = await search('coffee', items);
    expect(first).toMatchObject({ returnedCount: 30, hasMore: true });
    const cursor = first.nextCursor;
    const last = await search('coffee', items, { cursor });
    expect(last).toMatchObject({ returnedCount: 5, hasMore: false });
    expect(last.nextCursor).toBeUndefined();
    expect(last.notes).toMatchObject(items.slice(30).map(({ id }) => ({ noteId: id })));
    expect(await search('tea', items, { cursor })).toMatchObject({
      success: false,
      status: 'invalid_cursor',
    });
  });
  it('supports up to 100 notes and distinguishes cold loading from a settled empty feed', async () => {
    const items = Array.from({ length: 105 }, (_, index) => card(index, 'Coffee ' + index));
    for (const limit of [1, undefined, 50, 100])
      expect(await search('coffee', items, { limit })).toMatchObject({
        requestedCount: limit ?? 30,
        returnedCount: limit ?? 30,
      });
    expect(await search('coffee', items, { limit: 101 })).toMatchObject({
      success: false,
      status: 'invalid_limit',
    });
    expect(await search('coffee', [])).toMatchObject({
      success: true,
      returnedCount: 0,
      stopReason: 'end_of_results',
    });
    expect(
      await read('visible-search', { query: 'coffee' }, '/search_result?keyword=coffee', {
        search: { feeds: [], loading: true, hasMore: false },
      }),
    ).toMatchObject({ success: false, status: 'loading_timeout' });
  });
  it('rejects stale authors and filters cross-profile recommendations', async () => {
    const url = '/user/profile/' + authorId;
    const profile = {
      basicInfo: { nickname: 'Person', userId: authorId },
      interactions: [
        { type: 'fans', count: 12 },
        { type: 'follows', show: false, count: 21 },
      ],
    };
    const user = {
      userPageData: { _rawValue: profile },
      notes: [
        [
          card(1, 'Topic'),
          { ...card(2, 'Other'), noteCard: { title: 'Other', user: { userId: noteId } } },
        ],
      ],
      noteQueries: [{ hasMore: false }],
    };
    expect(await read('author-summary', { userId: authorId }, url, { user })).toMatchObject({
      nickname: 'Person',
      stats: { fans: '12' },
      returnedCount: 1,
      notes: [{ title: 'Topic', authorId }],
    });
    profile.basicInfo.userId = noteId;
    expect(await read('author-summary', { userId: authorId }, url, { user })).toMatchObject({
      success: false,
      status: 'wrong_author',
    });
  });
  it('distinguishes an unavailable author from a public page and a stalled partial read', async () => {
    const profile = { basicInfo: { userId: authorId, nickname: 'Public Author' } };
    const url = '/user/profile/' + authorId;
    expect(await read('author-summary', { userId: authorId }, '/login', {})).toMatchObject({
      success: false,
      status: 'requires_auth',
    });
    expect(await read('author-summary', { userId: authorId }, '/404', {})).toMatchObject({
      success: false,
      status: 'not_found',
    });
    const base = { userPageData: profile, notes: [[card(1, 'One')]] };
    expect(
      await read('author-summary', { userId: authorId }, url, {
        user: { ...base, noteQueries: [{ hasMore: false }] },
      }),
    ).toMatchObject({ success: true, coverage: 'visible_only', stopReason: 'end_of_results' });

    const definition = loadRecipe('xiaohongshu-author-summary');
    const partial = await executeRecipeCode(
      definition.steps[0].args.code,
      { userId: authorId },
      home + url,
      { ...dom, scrollingElement: { scrollTop: 0, scrollHeight: 1000 } },
      { user: { ...base, noteQueries: [{ hasMore: true }] } },
    );
    expect(validator.getValidator(definition.outputSchema)(partial).valid).toBe(true);
    expect(partial).toMatchObject({
      success: true,
      coverage: 'partial_due_to_loading',
      stopReason: 'loading_stalled',
      returnedCount: 1,
    });
  });
  const stream = {
    h264: [
      {
        masterUrl: 'https://video.xhscdn.com/media.mp4?signature=PRIVATE',
        width: 1080,
        height: 1920,
        duration: 33333,
        size: 10500,
        format: 'mp4',
      },
    ],
  };
  const note = {
    noteId,
    title: 'Example',
    user: { userId: authorId, nickname: 'Author' },
    time: 1700000000,
    desc: 'Story #Work[话题]#',
    tagList: [{ name: 'Work' }],
    imageList: [
      {
        urlDefault: 'https://img.xhscdn.com/cover.jpg?xsec_token=PRIVATE',
        livePhoto: true,
        stream,
      },
    ],
  };
  const url = '/explore/' + noteId;
  const state = {
    note: {
      noteDetailMap: {
        [noteId]: {
          note,
          comments: {
            hasMore: false,
            list: [
              { noteId: authorId, content: 'irrelevant' },
              { noteId, content: 'one' },
              { noteId, content: 'one' },
              { noteId, invalid: true, content: 'removed' },
            ],
          },
        },
      },
    },
  };
  it('identifies the right note, preserves live images, and does not count foreign or removed comments', async () => {
    expect(await read('note-detail', { noteId }, url, state)).toMatchObject({
      content: 'Story #Work',
      type: 'live_photo',
      images: ['https://img.xhscdn.com/cover.jpg'],
      hasVideo: false,
      comments: [{ content: 'one' }],
      commentStatus: 'end_of_results',
    });
    expect(await read('note-detail', { noteId, maxComments: 0 }, url, state)).toMatchObject({
      comments: [],
      commentStatus: 'not_requested',
    });
    expect(await read('note-detail', { noteId, authorId: noteId }, url, state)).toMatchObject({
      status: 'wrong_author',
    });
    expect(await read('note-detail', { noteId }, '/404?error_code=300031', state)).toMatchObject({
      success: false,
      status: 'note_unavailable',
    });
    expect(await read('media-discovery', { noteId, maxItems: 1 }, url, state)).toMatchObject({
      media: [{ kind: 'image', livePhoto: true, motionUrl: 'https://video.xhscdn.com/media.mp4' }],
    });
  });
  it('reports truncated note text, total distinct images, and the exact positive comment limit', async () => {
    const prefix = '文'.repeat(15_999);
    const imageList = Array.from({ length: 21 }, (_, index) => ({
      urlDefault: `https://img.xhscdn.com/photo-${index}.jpg`,
    }));
    const entry = {
      note: { ...note, desc: `${prefix}😀tail`, imageList: [...imageList, imageList[0]] },
      comments: {
        hasMore: false,
        list: [
          { noteId, content: 'first' },
          { noteId, content: 'second' },
        ],
      },
    };
    const output = await read('note-detail', { noteId, maxComments: 1 }, url, {
      note: { noteDetailMap: { [noteId]: entry } },
    });
    expect(output).toMatchObject({
      content: prefix,
      contentTruncated: true,
      imageCount: 21,
      images: imageList.map((image) => image.urlDefault),
      comments: [{ content: 'first' }],
      commentStatus: 'limit',
    });
    const next = await read('note-detail', { noteId, maxComments: 1, cursor: '1' }, url, {
      note: { noteDetailMap: { [noteId]: entry } },
    });
    expect(next).toMatchObject({ imageCount: 21, comments: [{ content: 'second' }] });
    expect(next).not.toHaveProperty('images');
    expect(next).not.toHaveProperty('tags');
    expect(
      await read('note-detail', { noteId, maxComments: 0 }, url, {
        note: { noteDetailMap: { [noteId]: { note: { ...note, desc: 'Short', imageList: [] } } } },
      }),
    ).toMatchObject({ content: 'Short', contentTruncated: false, imageCount: 0, images: [] });
    expect(
      await read('media-discovery', { noteId, maxItems: 2 }, url, {
        note: { noteDetailMap: { [noteId]: entry } },
      }),
    ).toMatchObject({ availableCount: 21, returnedCount: 2, recommendedTools: ['gallery-dl'] });
    expect(
      await read('media-discovery', { noteId }, url, {
        note: { noteDetailMap: { [noteId]: { note: { ...note, imageList: [] } } } },
      }),
    ).toMatchObject({ success: false, status: 'media_unavailable' });
  });
  it('keeps a video poster separate from the playable stream and reports measured metadata', async () => {
    const video = { ...note, type: 'video', video: { media: { stream } } };
    const out = await read('media-discovery', { noteId }, url, {
      note: { noteDetailMap: { [noteId]: { note: video } } },
    });
    expect(out).toMatchObject({
      availableCount: 1,
      returnedCount: 1,
      type: 'video',
      media: [
        {
          kind: 'video',
          posterUrl: 'https://img.xhscdn.com/cover.jpg',
          width: 1080,
          height: 1920,
          durationMs: 33333,
          sizeBytes: 10500,
        },
      ],
    });
    expect(JSON.stringify(out)).not.toContain('PRIVATE');
  });
  it('keeps linkless Dots cards distinct even when the cover and author match an illustration', async () => {
    const definition = loadRecipe('xiaohongshu-dots-search');
    const image = 'https://img.xhscdn.com/coffee';
    const source = (title: string, link = '') => ({
      querySelector(selector: string) {
        if (selector.includes('__title')) return { textContent: title };
        if (selector.includes('__author'))
          return { pathname: '/user/profile/' + authorId, innerText: 'Author' };
        return null;
      },
      querySelectorAll: (selector: string) =>
        selector.includes('__cover') ? [{ src: image }] : link ? [{ href: link }] : [],
    });
    const cards = [
      source('No link'),
      source('No link'),
      source('Confirmed'),
      source('Confirmed', home + '/discovery/item/' + noteId + '/?xsec_token=PRIVATE'),
    ];
    const message = { querySelector: () => ({ click() {} }), querySelectorAll: () => [] };
    const output = await executeRecipeCode(
      definition.steps[0].args.code,
      { query: 'coffee', maxSources: 3 },
      home + '/ai_chat_tab?searchKeyWord=coffee',
      {
        querySelector: (selector: string) => (selector.includes('xhs-sq-source') ? cards[0] : null),
        querySelectorAll: (selector: string) =>
          selector.includes('xhs-sq-source') ? cards : selector === '.ai-message' ? [message] : [],
      },
      {
        conversation: {
          activeConversation: {
            rounds: [
              {
                userMessage: { text: 'coffee' },
                aiMessage: {
                  text: `Answer::dqa:quote:{"params":{"entity_id":"${noteId},${noteId}"}}`,
                  isFinished: true,
                  agentElements: [
                    {
                      content: {
                        imageList: [{ userId: authorId, noteId: 'c'.repeat(24), url: image }],
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    );
    expect(validator.getValidator(definition.outputSchema)(output).valid).toBe(true);
    expect(output).toMatchObject({
      requestedCount: 3,
      returnedCount: 2,
      citationCoverage: 'mixed',
      answer: 'Answer [1]',
      citations: [
        {
          index: 1,
          title: 'Confirmed',
          id: noteId,
          authorId,
          author: 'Author',
          url: home + '/explore/' + noteId,
        },
      ],
      sourceCards: [{ title: 'No link', authorId }],
      illustrations: [{ relation: 'illustration', id: 'c'.repeat(24) }],
    });
    expect(JSON.stringify(output)).not.toContain('PRIVATE');
  });

  it('continues Dots after loading more cards and reopening in a different order', async () => {
    const definition = loadRecipe('xiaohongshu-dots-search');
    const page = (titles: string[], cursor?: string) => {
      let count = 1;
      const panel = {
        querySelector: () => (count < titles.length ? { click: () => count++ } : null),
      };
      const cards = titles.map((title) => ({
        querySelector: (selector: string) =>
          selector.includes('__title') ? { textContent: title } : null,
        querySelectorAll: () => [],
        closest: () => panel,
      }));
      const message = { querySelectorAll: () => cards.slice(0, count) };
      const rounds = [
        { userMessage: { text: 'coffee' }, aiMessage: { text: 'Answer', isFinished: true } },
      ];
      return executeRecipeCode(
        definition.steps[0].args.code,
        { query: 'coffee', maxSources: 2, cursor },
        home + '/ai_chat_tab?searchKeyWord=coffee',
        {
          querySelector: () => null,
          querySelectorAll: (selector: string) => (selector === '.ai-message' ? [message] : []),
        },
        { conversation: { activeConversation: { rounds } } },
      );
    };
    const first = await page(['A', 'B', 'C']);
    expect(validator.getValidator(definition.outputSchema)(first).valid).toBe(true);
    expect(first).toMatchObject({ hasMore: true, sourceCards: [{ title: 'A' }, { title: 'B' }] });
    const next = await page(['C', 'A', 'D', 'B'], String(first.nextCursor));
    expect(next).toMatchObject({ hasMore: false, sourceCards: [{ title: 'C' }, { title: 'D' }] });
  });
  it('collects already-visible scoped Dots source cards when no progress toggle exists', async () => {
    const definition = loadRecipe('xiaohongshu-dots-search');
    const card = (title: string, link = '') => ({
      querySelector(selector: string) {
        if (selector.includes('__title')) return { textContent: title };
        if (selector.includes('__author'))
          return { pathname: '/user/profile/' + authorId, innerText: 'Author' };
        return null;
      },
      querySelectorAll: (selector: string) =>
        selector.includes('a[href]') && link ? [{ href: link }] : [],
    });
    const scopedCards = [card('Inline Card', home + '/explore/' + noteId)];
    const staleDrawerCards = [card('Stale Drawer Card', home + '/explore/' + 'e'.repeat(24))];
    const message = {
      querySelector: () => null,
      querySelectorAll: (selector: string) =>
        selector.includes('xhs-sq-source') ? scopedCards : [],
    };
    const output = await executeRecipeCode(
      definition.steps[0].args.code,
      { query: 'coffee', maxSources: 2 },
      home + '/ai_chat_tab?searchKeyWord=coffee',
      {
        querySelector: (selector: string) =>
          selector.includes('xhs-sq-source') ? staleDrawerCards[0] : null,
        querySelectorAll: (selector: string) =>
          selector.includes('xhs-sq-source')
            ? staleDrawerCards
            : selector === '.ai-message'
              ? [message]
              : [],
      },
      {
        conversation: {
          activeConversation: {
            rounds: [
              {
                userMessage: { text: 'coffee' },
                aiMessage: { text: 'Inline answer', isFinished: true },
              },
            ],
          },
        },
      },
    );
    expect(validator.getValidator(definition.outputSchema)(output).valid).toBe(true);
    expect(output).toMatchObject({
      citationCoverage: 'linked',
      citations: [{ title: 'Inline Card', id: noteId, authorId }],
      returnedCount: 1,
    });
    expect(JSON.stringify(output)).not.toContain('Stale Drawer Card');
  });
  it('keeps the source limit while enriching duplicated Dots links and rejecting unrelated URLs', async () => {
    const rounds = [
      {
        userMessage: { text: 'coffee' },
        aiMessage: {
          text: 'Answer',
          isFinished: true,
          dataFragments: [
            {
              referenceNoteList: [
                { link: home + '/user/profile/' + authorId },
                { link: 'https://img.xhscdn.com/coffee' },
                { noteId, link: home + '/explore/' + 'c'.repeat(24) },
                { link: home + '/explore/' + noteId + '/' },
                {
                  noteId,
                  displayTitle: 'First note',
                  userId: authorId,
                  sourceNickname: 'An author',
                },
                { noteId: 'd'.repeat(24) },
              ],
            },
          ],
        },
      },
    ];
    const out = await read(
      'dots-search',
      { query: 'coffee', maxSources: 1 },
      '/ai_chat_tab?searchKeyWord=coffee',
      { conversation: { activeConversation: { rounds } } },
    );
    expect(out).toMatchObject({
      requestedCount: 1,
      returnedCount: 1,
      citationCoverage: 'linked',
      citations: [{ title: 'First note', id: noteId, authorId, author: 'An author' }],
    });
  });
  it('does not reuse an older answer or count illustrations as citations', async () => {
    const input = { query: 'coffee', maxWaitMs: 1000, maxSources: 1 };
    const path = '/ai_chat_tab?searchKeyWord=coffee&conversationId=PRIVATE';
    const active = {
      userMessage: { text: 'coffee' },
      aiMessage: {
        text: '<p>Fresh answer</p>',
        isFinished: true,
        agentElements: [
          {
            content: {
              imageList: [{ noteId, userId: authorId, url: 'https://img.xhscdn.com/image' }],
            },
          },
        ],
      },
    };
    const reader = (rounds: unknown[]) =>
      read('dots-search', input, path, { conversation: { activeConversation: { rounds } } });
    const out = await reader([active]);
    expect(out).toMatchObject({
      answer: 'Fresh answer',
      finished: true,
      citations: [],
      illustrations: [{ id: noteId, relation: 'illustration' }],
      citationCoverage: 'none',
      returnedCount: 0,
    });
    expect(JSON.stringify(out)).not.toContain('PRIVATE');
    expect(await reader([active, { userMessage: { text: 'other' } }])).toMatchObject({
      success: false,
      status: 'wrong_search',
    });
    active.aiMessage.isFinished = false;
    expect(await reader([active])).toMatchObject({
      finished: false,
      coverage: 'partial_due_to_loading',
    });
  });
});

describe('FX-14 Xiaohongshu official capability fixtures (2+ per capability)', () => {
  it('validates two independent fixtures for xiaohongshu-visible-search', async () => {
    const def = loadRecipe('xiaohongshu-visible-search');
    const validate = validator.getValidator(def.outputSchema);

    // Fixture 1: Public search with author, likes, and coverUrl
    const makeCard = (id: string, title: string, author: string, likes: string, cover: string) => ({
      getClientRects: () => [{}],
      querySelector: (sel: string) => {
        if (sel.includes('note-title')) return { innerText: title };
        if (sel.includes('/explore/'))
          return new URL(`https://www.xiaohongshu.com/explore/${id}?xsec_token=abc`);
        if (sel.includes('note-author')) return { innerText: author };
        if (sel.includes('note-likes')) return { innerText: likes };
        if (sel.startsWith('img')) return { getAttribute: () => cover, src: cover };
        return null;
      },
    });
    const out1 = await executeRecipeCode(
      def.steps[0].args.code,
      { query: '手冲咖啡', limit: 5 },
      'https://www.xiaohongshu.com/search_result?keyword=%E6%89%8B%E5%86%B2%E5%92%96%E5%95%A1',
      {
        querySelector: () => null,
        querySelectorAll: () => [
          makeCard(
            '0123456789abcdef01234567',
            '手冲咖啡入门',
            '咖啡师小李',
            '1.2万',
            'https://sns-img.xhscdn.com/a.jpg',
          ),
          makeCard(
            '0123456789abcdef01234567',
            '手冲咖啡入门',
            '咖啡师小李',
            '1.2万',
            'https://sns-img.xhscdn.com/a.jpg',
          ),
        ],
      },
    );
    expect(validate(out1).valid).toBe(true);
    expect(out1).toMatchObject({
      success: true,
      coverage: 'visible_only',
      notes: [
        {
          title: '手冲咖啡入门',
          url: 'https://www.xiaohongshu.com/explore/0123456789abcdef01234567',
          author: '咖啡师小李',
          likes: '1.2万',
          coverUrl: 'https://sns-img.xhscdn.com/a.jpg',
        },
      ],
    });

    // Fixture 2: Authenticated search page reports authenticated_page coverage
    const out2 = await executeRecipeCode(
      def.steps[0].args.code,
      { query: 'tokyo', limit: 2 },
      'https://www.xiaohongshu.com/search_result?keyword=tokyo',
      {
        querySelector: (sel: string) =>
          sel.includes('user-avatar') ? { getClientRects: () => [{}] } : null,
        querySelectorAll: () => [
          makeCard(
            'fedcba9876543210fedcba98',
            'Tokyo Coffee Map',
            'Traveler',
            '890',
            'https://sns-img.xhscdn.com/b.jpg',
          ),
        ],
      },
    );
    expect(validate(out2).valid).toBe(true);
    expect(out2.coverage).toBe('authenticated_page');
  });

  it('validates two independent fixtures for xiaohongshu-note-detail', async () => {
    const def = loadRecipe('xiaohongshu-note-detail');
    const validate = validator.getValidator(def.outputSchema);

    const buildNoteDoc = (opts: {
      title: string;
      content: string;
      author: string;
      authorId: string;
      date: string;
      tags: string[];
      images: string[];
      hasVideo: boolean;
      authed: boolean;
      comments: Array<{ author: string; content: string; likes?: string }>;
    }) => ({
      querySelector: (sel: string) => {
        if (sel.includes('captcha') || sel.includes('login')) return null;
        if (sel.includes('user-avatar')) return opts.authed ? { getClientRects: () => [{}] } : null;
        if (sel.includes('detail-title')) return { innerText: opts.title };
        if (sel.includes('detail-desc')) return { innerText: opts.content };
        if (sel.includes('note-author-name')) return { innerText: opts.author };
        if (sel.includes('note-author-link')) {
          return new URL(`https://www.xiaohongshu.com/user/profile/${opts.authorId}`);
        }
        if (sel.includes('note-date')) return { innerText: opts.date };
        if (sel.includes('note-video')) return opts.hasVideo ? {} : null;
        if (sel.includes('note-likes')) return { innerText: '356' };
        if (sel.includes('note-collects')) return { innerText: '128' };
        if (sel.includes('note-comments-count')) return { innerText: '24' };
        return null;
      },
      querySelectorAll: (sel: string) => {
        if (sel.includes('note-tag')) return opts.tags.map((tag) => ({ innerText: `#${tag}` }));
        if (sel.includes('note-image')) {
          return opts.images.map((src) => ({ getAttribute: () => src, src }));
        }
        if (sel.includes('note-comment')) {
          return opts.comments.map((c) => ({
            querySelector: (childSel: string) => {
              if (childSel.includes('comment-author')) return { innerText: c.author };
              if (childSel.includes('comment-content')) return { innerText: c.content };
              if (childSel.includes('comment-likes'))
                return c.likes ? { innerText: c.likes } : null;
              return null;
            },
          }));
        }
        return [];
      },
    });

    // Fixture 1: Image note with tags and comments
    const note1 = await executeRecipeCode(
      def.steps[0].args.code,
      { noteId: '0123456789abcdef01234567', maxComments: 5 },
      'https://www.xiaohongshu.com/explore/0123456789abcdef01234567',
      buildNoteDoc({
        title: '三分钟学会手冲参数',
        content: '粉水比 1:15，水温 92 度。',
        author: '豆子研究所',
        authorId: '111111111111111111111111',
        date: '2026-12-10',
        tags: ['手冲咖啡', '咖啡器具'],
        images: ['https://sns-img.xhscdn.com/note1-1.jpg'],
        hasVideo: false,
        authed: false,
        comments: [{ author: '读者A', content: '很实用', likes: '12' }],
      }),
    );
    expect(validate(note1).valid).toBe(true);
    expect(note1).toMatchObject({
      success: true,
      coverage: 'visible_only',
      hasVideo: false,
      tags: ['手冲咖啡', '咖啡器具'],
      comments: [{ author: '读者A', content: '很实用', likes: '12' }],
    });

    // Fixture 2: Authenticated video note via /discovery/item/:id
    const note2 = await executeRecipeCode(
      def.steps[0].args.code,
      { noteId: 'fedcba9876543210fedcba98', maxComments: 1 },
      'https://www.xiaohongshu.com/discovery/item/fedcba9876543210fedcba98',
      buildNoteDoc({
        title: '京都咖啡馆 Vlog',
        content: '实地探店三条路线。',
        author: '旅拍日记',
        authorId: '222222222222222222222222',
        date: '2026-12-12',
        tags: ['京都旅行'],
        images: [],
        hasVideo: true,
        authed: true,
        comments: [
          { author: '评论1', content: '收藏了' },
          { author: '评论2', content: '应该被 maxComments 截断' },
        ],
      }),
    );
    expect(validate(note2).valid).toBe(true);
    expect(note2).toMatchObject({
      success: true,
      coverage: 'authenticated_page',
      hasVideo: true,
      comments: [{ author: '评论1', content: '收藏了' }],
    });
  });

  it('validates two independent fixtures for xiaohongshu-author-summary', async () => {
    const def = loadRecipe('xiaohongshu-author-summary');
    const validate = validator.getValidator(def.outputSchema);

    const buildAuthorDoc = (opts: {
      nickname: string;
      redId: string;
      bio: string;
      stats: string[];
      notes: Array<{ id: string; title: string; likes?: string }>;
      authed: boolean;
    }) => ({
      querySelector: (sel: string) => {
        if (sel.includes('captcha') || sel.includes('login')) return null;
        if (sel.includes('user-avatar')) return opts.authed ? { getClientRects: () => [{}] } : null;
        if (sel.includes('author-nickname')) return { innerText: opts.nickname };
        if (sel.includes('author-red-id')) return { innerText: `小红书号：${opts.redId}` };
        if (sel.includes('author-bio')) return { innerText: opts.bio };
        return null;
      },
      querySelectorAll: (sel: string) => {
        if (sel.includes('author-stat')) return opts.stats.map((s) => ({ innerText: s }));
        if (sel.includes('note-item')) {
          return opts.notes.map((n) => ({
            getClientRects: () => [{}],
            querySelector: (childSel: string) => {
              if (childSel.includes('note-title')) return { innerText: n.title };
              if (childSel.includes('/explore/')) {
                return new URL(`https://www.xiaohongshu.com/explore/${n.id}`);
              }
              if (childSel.includes('note-likes')) return n.likes ? { innerText: n.likes } : null;
              return null;
            },
          }));
        }
        return [];
      },
    });

    // Fixture 1: Public author summary
    const author1 = await executeRecipeCode(
      def.steps[0].args.code,
      { userId: '111111111111111111111111', limit: 5 },
      'https://www.xiaohongshu.com/user/profile/111111111111111111111111',
      buildAuthorDoc({
        nickname: '咖啡烘焙师',
        redId: '9527001',
        bio: '专注浅烘手冲',
        stats: ['42', '1.8万', '6.5万'],
        notes: [{ id: '0123456789abcdef01234567', title: '手冲水温对比', likes: '520' }],
        authed: false,
      }),
    );
    expect(validate(author1).valid).toBe(true);
    expect(author1).toMatchObject({
      success: true,
      coverage: 'visible_only',
      redId: '9527001',
      stats: { follows: '42', fans: '1.8万', likesAndCollects: '6.5万' },
    });

    // Fixture 2: Authenticated author summary respecting limit
    const author2 = await executeRecipeCode(
      def.steps[0].args.code,
      { userId: '222222222222222222222222', limit: 1 },
      'https://www.xiaohongshu.com/user/profile/222222222222222222222222',
      buildAuthorDoc({
        nickname: 'Travel Studio',
        redId: 'travel88',
        bio: 'City guides',
        stats: ['10', '3400', '9800'],
        notes: [
          { id: 'aaaaaaaaaaaaaaaaaaaaaaaa', title: 'Kyoto Guide', likes: '200' },
          { id: 'bbbbbbbbbbbbbbbbbbbbbbbb', title: 'Osaka Guide', likes: '150' },
        ],
        authed: true,
      }),
    );
    expect(validate(author2).valid).toBe(true);
    expect(author2).toMatchObject({
      success: true,
      coverage: 'authenticated_page',
      notes: [
        {
          title: 'Kyoto Guide',
          url: 'https://www.xiaohongshu.com/explore/aaaaaaaaaaaaaaaaaaaaaaaa',
          likes: '200',
        },
      ],
    });
  });

  it('validates two independent fixtures for xiaohongshu-media-discovery', async () => {
    const def = loadRecipe('xiaohongshu-media-discovery');
    const validate = validator.getValidator(def.outputSchema);

    // Fixture 1: Multi-image gallery recommends gallery-dl
    const media1 = await executeRecipeCode(
      def.steps[0].args.code,
      { noteId: '0123456789abcdef01234567', maxItems: 2 },
      'https://www.xiaohongshu.com/explore/0123456789abcdef01234567',
      {
        querySelector: (sel: string) =>
          sel.includes('detail-title') ? { innerText: '咖啡照片合集' } : null,
        querySelectorAll: (sel: string) => {
          if (sel.includes('note-video')) return [];
          if (sel.includes('note-image')) {
            return [
              {
                getAttribute: (k: string) =>
                  k === 'src' ? 'https://sns-img.xhscdn.com/1.jpg' : 'Photo 1',
              },
              {
                getAttribute: (k: string) =>
                  k === 'src' ? 'https://sns-img.xhscdn.com/2.jpg' : 'Photo 2',
              },
              {
                getAttribute: (k: string) =>
                  k === 'src' ? 'https://sns-img.xhscdn.com/3.jpg' : 'Photo 3',
              },
            ];
          }
          return [];
        },
      },
    );
    expect(validate(media1).valid).toBe(true);
    expect(media1).toMatchObject({
      success: true,
      recommendedTools: ['gallery-dl'],
      media: [
        { index: 1, kind: 'image', url: 'https://sns-img.xhscdn.com/1.jpg', alt: 'Photo 1' },
        { index: 2, kind: 'image', url: 'https://sns-img.xhscdn.com/2.jpg', alt: 'Photo 2' },
      ],
    });

    // Fixture 2: Video + image note recommends both gallery-dl and yt-dlp
    const media2 = await executeRecipeCode(
      def.steps[0].args.code,
      { noteId: 'fedcba9876543210fedcba98', maxItems: 4 },
      'https://www.xiaohongshu.com/explore/fedcba9876543210fedcba98',
      {
        querySelector: (sel: string) => {
          if (sel.includes('user-avatar')) return { getClientRects: () => [{}] };
          if (sel.includes('detail-title')) return { innerText: '探店视频' };
          return null;
        },
        querySelectorAll: (sel: string) => {
          if (sel.includes('note-video')) {
            return [
              {
                getAttribute: (k: string) =>
                  k === 'src'
                    ? 'https://sns-video.xhscdn.com/clip.mp4'
                    : 'https://sns-img.xhscdn.com/poster.jpg',
              },
            ];
          }
          if (sel.includes('note-image')) {
            return [
              {
                getAttribute: (k: string) =>
                  k === 'src' ? 'https://sns-img.xhscdn.com/cover.jpg' : '',
              },
            ];
          }
          return [];
        },
      },
    );
    expect(validate(media2).valid).toBe(true);
    expect(media2).toMatchObject({
      success: true,
      coverage: 'authenticated_page',
      recommendedTools: ['gallery-dl', 'yt-dlp'],
    });
  });

  it('validates two independent fixtures and strips sensitive params for xiaohongshu-dots-search', async () => {
    const def = loadRecipe('xiaohongshu-dots-search');
    expect(() => assertNoPersistedSecrets(def, 'recipe')).not.toThrow();
    const validate = validator.getValidator(def.outputSchema);
    const runDots = async (
      input: Record<string, unknown>,
      href: string,
      document: Record<string, unknown>,
      fetchImpl?: (
        url: string,
      ) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>,
    ): Promise<Record<string, unknown>> => {
      const parsed = new URL(href);
      const location = { origin: parsed.origin, href: parsed.href, pathname: parsed.pathname };
      const fn = new Function(
        'input',
        'location',
        'document',
        'URL',
        'setTimeout',
        'fetch',
        'performance',
        `return (async () => {${def.steps[0].args.code}})();`,
      ) as (...args: unknown[]) => Promise<unknown>;
      return (await fn(input, location, document, URL, (cb: () => void) => cb(), fetchImpl, {
        getEntriesByType: () => [],
      })) as Record<string, unknown>;
    };

    const emptyDoc = { querySelector: () => null, querySelectorAll: () => [] };
    const convId = '11111111-2222-3333-4444-555555555555';
    const noteId = '0123456789abcdef01234567';
    const requestedUrls: string[] = [];

    // Fixture 1: Dots conversation API with quote markers and sensitive query params stripped
    const apiResult = await runDots(
      { query: 'site:xiaohongshu.com coffee', maxSources: 5 },
      `https://www.xiaohongshu.com/ai_chat_tab?searchKeyWord=coffee&conversationId=${convId}`,
      emptyDoc,
      async (url) => {
        requestedUrls.push(url);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            code: 0,
            data: {
              messages: [
                {
                  msg_id: 'u1',
                  sender_id: 'user-1',
                  msg_info: {
                    payloads: [{ content_type: 4, inputs: [{ info: { text: 'coffee' } }] }],
                  },
                },
                {
                  msg_id: 'a1',
                  sender_id: 'diandian-agent',
                  reply_to: 'u1',
                  msg_info: {
                    extra: { finish_reason: 'stop' },
                    payloads: [
                      {
                        content_type: 9,
                        thinking: {
                          response: [
                            {
                              type: 'note',
                              entity_id: noteId,
                              title: '手冲咖啡指南',
                              time: '2026-12-01T00:00:00Z',
                              xsec_token: 'SECRET_XSEC',
                              image_url:
                                'https://sns-img.xhscdn.com/cover.jpg?xsec_token=SECRET_XSEC',
                            },
                            {
                              type: 'web',
                              entity_id: 'w1',
                              title: 'Coffee Wiki',
                              link: 'https://example.com/coffee?token=SECRET_TOK&lang=zh',
                            },
                          ],
                        },
                      },
                      {
                        content_type: 8,
                        elements: [
                          {
                            element_type: 'markdown',
                            markdown: {
                              text: `推荐 92 度水温::dqa:quote:{"params":{"entity_id":"${noteId},w1"}}。`,
                            },
                          },
                        ],
                      },
                    ],
                  },
                },
              ],
            },
          }),
        };
      },
    );
    expect(requestedUrls[0]).toContain(`session_id=${convId}`);
    expect(validate(apiResult).valid).toBe(true);
    expect(apiResult).toMatchObject({
      success: true,
      coverage: 'authenticated_page',
      query: 'coffee',
      finished: true,
      answer: '推荐 92 度水温 [1][2]。',
      citations: [
        {
          index: 1,
          type: 'note',
          id: noteId,
          title: '手冲咖啡指南',
          url: `https://www.xiaohongshu.com/explore/${noteId}`,
          imageUrl: 'https://sns-img.xhscdn.com/cover.jpg',
        },
        {
          index: 2,
          type: 'web',
          id: 'w1',
          title: 'Coffee Wiki',
          url: 'https://example.com/coffee?lang=zh',
        },
      ],
      sources: {
        api: 'https://edith.xiaohongshu.com/api/sns/agentspark/web/conversation/detail?biz=xhs_dots_pc',
      },
    });
    expect(JSON.stringify(apiResult)).not.toContain(convId);
    expect(JSON.stringify(apiResult)).not.toContain('SECRET_XSEC');
    expect(JSON.stringify(apiResult)).not.toContain('SECRET_TOK');
    expect(JSON.stringify(apiResult)).not.toContain('session_id');

    // Fixture 2: DOM fallback when conversationId is absent
    const domFallback = await runDots(
      { query: 'travel', maxSources: 2, maxWaitMs: 1000 },
      'https://www.xiaohongshu.com/ai_chat_tab?searchKeyWord=travel',
      {
        querySelector: (sel: string) =>
          sel.includes('dots-answer')
            ? {
                innerText: '京都三日游建议优先覆盖岚山、伏见稻荷与清水寺。',
                querySelectorAll: () => [
                  {
                    href: `https://www.xiaohongshu.com/explore/${noteId}?xsec_token=SECRET_DOM`,
                    innerText: '京都路线笔记',
                  },
                ],
              }
            : null,
        querySelectorAll: () => [],
      },
    );
    expect(validate(domFallback).valid).toBe(true);
    expect(domFallback).toMatchObject({
      success: true,
      coverage: 'partial_due_to_loading',
      query: 'travel',
      finished: false,
      citations: [
        {
          index: 1,
          type: 'note',
          id: noteId,
          url: `https://www.xiaohongshu.com/explore/${noteId}`,
        },
      ],
    });
    expect(JSON.stringify(domFallback)).not.toContain('SECRET_DOM');

    // Login / captcha failure detection
    const authFail = await runDots(
      { query: 'coffee' },
      `https://www.xiaohongshu.com/ai_chat_tab?searchKeyWord=coffee&conversationId=${convId}`,
      emptyDoc,
      async () => ({ ok: false, status: 401, json: async () => ({}) }),
    );
    expect(authFail).toMatchObject({ success: false, status: 'requires_auth' });

    const captchaFail = await runDots(
      { query: 'coffee' },
      `https://www.xiaohongshu.com/ai_chat_tab?searchKeyWord=coffee&conversationId=${convId}`,
      emptyDoc,
      async () => ({ ok: false, status: 461, json: async () => ({}) }),
    );
    expect(captchaFail).toMatchObject({ success: false, status: 'captcha_required' });
  });

  it('rejects crafted PNGs whose compressed IDAT stream inflates past the declared IHDR byte budget', () => {
    const large = Buffer.from(encodePng(64, 64, 6, Buffer.alloc(64 * 64 * 4)));
    // Overwrite IHDR width and height (offsets 16..23) to declare 2x2 while keeping 64x64 IDAT data.
    large.writeUInt32BE(2, 16);
    large.writeUInt32BE(2, 20);
    expect(() => decodePng(large)).toThrow();
  });
});
