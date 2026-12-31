import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NATIVE_CAPABILITIES, NATIVE_PROTOCOL_RANGE, NativeMessageType } from 'chrome-mcp-shared';
import { formatDuration, resolveUiLanguage, translateMessage } from '../common/i18n';
import { callManagement } from '../common/management-client';

const extensionRoot = path.resolve(__dirname, '..');
const optionsRoot = path.join(extensionRoot, 'entrypoints/options');
const optionsSource = [
  path.join(optionsRoot, 'App.vue'),
  path.join(optionsRoot, 'composables/useOptionsCenter.ts'),
  ...fs
    .readdirSync(path.join(optionsRoot, 'components'))
    .filter((file) => file.endsWith('Tab.vue'))
    .sort()
    .map((file) => path.join(optionsRoot, 'components', file)),
]
  .map((file) => fs.readFileSync(file, 'utf8'))
  .join('\n');
const chartsSource = fs.readFileSync(
  path.join(extensionRoot, 'entrypoints/options/components/InsightCharts.vue'),
  'utf8',
);
const welcomeSource = fs.readFileSync(
  path.join(extensionRoot, 'entrypoints/options/components/WelcomeModal.vue'),
  'utf8',
);
const welcomeFieldSource = fs.readFileSync(
  path.join(extensionRoot, 'entrypoints/options/components/WelcomeField.vue'),
  'utf8',
);
const siteIconResolverSource = fs.readFileSync(
  path.join(extensionRoot, 'entrypoints/options/site-icon-resolver.ts'),
  'utf8',
);
const i18nSource = fs.readFileSync(path.join(extensionRoot, 'common/i18n.ts'), 'utf8');

type MessageListener = (
  message: any,
  sender: any,
  sendResponse: (response: any) => void,
) => unknown;

function makePort(overrides: Record<string, any> = {}) {
  return {
    postMessage: vi.fn(),
    disconnect: vi.fn(),
    onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
    onDisconnect: { addListener: vi.fn(), removeListener: vi.fn() },
    ...overrides,
  } as any;
}

async function importNativeHost() {
  vi.resetModules();
  const runtime = chrome.runtime as any;
  runtime.onStartup ??= { addListener: vi.fn(), removeListener: vi.fn() };
  runtime.onInstalled ??= { addListener: vi.fn(), removeListener: vi.fn() };
  runtime.getURL ??= vi.fn((value: string) => `chrome-extension://test/${value}`);
  return import('../entrypoints/background/native-host');
}

async function loadListener(
  nativeHost: typeof import('../entrypoints/background/native-host'),
  port: any,
  connect: boolean,
): Promise<MessageListener> {
  const runtime = chrome.runtime as any;
  runtime.connectNative = vi.fn().mockReturnValue(port);
  if (connect) {
    nativeHost.connectNativeHost(12345);
    port.postMessage.mockClear();
  }
  (chrome.runtime.onMessage.addListener as any).mockClear();
  nativeHost.initNativeHostListener();
  const calls = (chrome.runtime.onMessage.addListener as any).mock.calls;
  return calls[calls.length - 1][0] as MessageListener;
}

const optionsSender = () => ({
  id: chrome.runtime.id,
  frameId: 0,
  url: chrome.runtime.getURL('options.html?welcome=1#agent-control-settings'),
  tab: { id: 1 },
});

describe('i18n bilingual resolution', () => {
  it('resolves auto language and translates both dictionaries', () => {
    expect(resolveUiLanguage('auto', 'zh-CN')).toBe('zh-CN');
    expect(resolveUiLanguage('auto', 'en')).toBe('en');
    expect(resolveUiLanguage('zh-CN', 'en')).toBe('zh-CN');
    expect(translateMessage('zh-CN', 'agentControl')).toBe('代理控制');
    expect(translateMessage('en', 'navOverview')).toBe('Overview');
    expect(translateMessage('zh-CN', 'hostsCount', { count: 4 })).toContain('4');
    expect(translateMessage('en', 'hostsCount', { count: 4 })).toContain('4');
    expect(formatDuration(125, 'en')).toContain('minutes');
    expect(i18nSource).toContain('uiLanguage');
    expect(i18nSource).toContain('themePreference');
    expect(i18nSource).toContain('chrome.storage.onChanged.addListener');
  });
});

describe('typed management client', () => {
  it('forwards the management action and params through runtime messaging', async () => {
    vi.mocked(chrome.runtime.sendMessage).mockResolvedValueOnce({
      ok: true,
      data: { value: 7 },
    });

    const response = await callManagement<{ value: number }>('get_insights', { sample: true });

    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({
      type: NativeMessageType.MANAGEMENT_OPERATION,
      payload: { action: 'get_insights', params: { sample: true } },
    });
    expect(response).toEqual({ ok: true, data: { value: 7 } });
  });

  it('returns a clean envelope when runtime messaging fails', async () => {
    vi.mocked(chrome.runtime.sendMessage).mockRejectedValueOnce(
      new Error('receiving end does not exist'),
    );
    const response = await callManagement('diagnostics_summary');
    expect(response.ok).toBe(false);
    expect(response.code).toBe('runtime_unavailable');
    expect(response.error).toContain('receiving end');
  });

  it('returns a clean envelope when the background answers nothing', async () => {
    vi.mocked(chrome.runtime.sendMessage).mockResolvedValueOnce(undefined);
    const response = await callManagement('marketplace_list');
    expect(response).toMatchObject({ ok: false, code: 'native_no_response' });
  });
});

describe('Options and onboarding source contracts', () => {
  it('keeps page navigation concurrent and returns details to the actual trigger', () => {
    const stack = fs.readFileSync(path.join(optionsRoot, 'components/ViewStack.vue'), 'utf8');
    expect(stack).toContain('prefers-reduced-motion');
    expect(stack).toContain('@enter-cancelled');
    expect(stack).toContain("element.setAttribute('inert'");
    expect(optionsSource).not.toMatch(
      /<Transition\b[^>]*name="(?:workspace|view-blur)"[^>]*mode="out-in"/,
    );
    expect(optionsSource).toContain(':data-open="showFeaturedStrip"');
    expect(optionsSource).toContain('lastTriggerButton.getBoundingClientRect()');
    expect(optionsSource).not.toContain('is-lifted');
  });

  it('wires all six sections and observability data sources', () => {
    expect(optionsSource).toContain(
      "type TabId = 'overview' | 'control' | 'learning' | 'marketplace' | 'backup' | 'diagnostics'",
    );
    expect(optionsSource).toContain('i-lucide-layout-dashboard');
    expect(optionsSource).toContain('i-lucide-shield-check');
    expect(optionsSource).toContain('LearningPanel');
    expect(optionsSource).toContain('i-lucide-store');
    expect(optionsSource).toContain('i-lucide-archive');
    expect(optionsSource).toContain('i-lucide-activity');
    expect(optionsSource).not.toMatch(/<select(?:\s|>)/);
    expect(optionsSource.match(/<SettingsSelect\b/g)).toHaveLength(3);
    expect(optionsSource).toContain('metricUsageDays');
    expect(optionsSource).toContain('metricTokens');
    expect(optionsSource).not.toContain('<InsightCharts');
    expect(optionsSource).toContain('WelcomeModal');
    expect(optionsSource).toContain('marketplace_install');
    expect(optionsSource).toContain('marketplace_preview_import');
    expect(optionsSource).toContain('navMarketplaceInstalled');
    expect(siteIconResolverSource).toContain('site_icon_fetch');
    expect(optionsSource).toContain('backup_export');
    expect(optionsSource).toContain('backup_import');
    expect(optionsSource).toContain('diagnostics_doctor');
    expect(optionsSource).not.toContain('diagnostics_clean_out');
    expect(optionsSource).toContain('diagnostics_cache_preview');
    expect(optionsSource).toContain('diagnostics_cache_clear');
    expect(optionsSource).toContain('diagnostics_task_files_preview');
    expect(optionsSource).toContain('diagnostics_task_files_delete');
    const controlSource = fs.readFileSync(
      path.join(optionsRoot, 'components/ControlPolicyTab.vue'),
      'utf8',
    );
    expect(controlSource).not.toContain('pureCore');
    expect(controlSource).not.toContain('autoDiscoverOfficialPlugins');
    expect(controlSource).toContain('id="site-policy-drawer"');
    expect(optionsSource).toContain("query.get('welcome') === '1'");
    expect(optionsSource).toContain('welcomeCompleted');
  });

  it('renders clean line/bar insight surfaces without area, step, or achievement badges', () => {
    expect(chartsSource).toContain('daily14');
    expect(chartsSource).toContain('heatmap56');
    expect(chartsSource).toContain('categories');
    expect(chartsSource).toContain('topWorkflows');
    expect(chartsSource).toContain('topDomains');
    expect(chartsSource).not.toContain('chartShapeArea');
    expect(chartsSource).not.toContain('chartShapeStep');
    expect(chartsSource).not.toContain('bento-badges');
    expect(chartsSource).toContain('viewBox');
    expect(chartsSource).toContain('@mouseenter');
  });

  it('observes the activity header instead of the card whose height depends on the SVG', () => {
    const parsed = new DOMParser().parseFromString(chartsSource, 'text/html');
    const card = parsed.querySelector('template')?.content.querySelector('.bento-activity');
    const headerRef = card?.querySelector(':scope > header')?.getAttribute('ref');
    expect(headerRef).toBeTruthy();
    expect(chartsSource).toContain(`.observe(${headerRef}.value)`);
    expect(chartsSource).not.toContain(`.observe(${card?.getAttribute('ref')}.value)`);
  });

  it('detects the toolbar pin live and persists welcome completion', () => {
    expect(welcomeSource).toContain('chrome.action?.getUserSettings?.()');
    expect(welcomeSource).toContain('setInterval');
    expect(welcomeSource).toContain('welcomeCompleted');
    expect(welcomeSource).toContain('welcomeAutoOpened');
    expect(welcomeSource).toContain('WelcomeField');
    expect(welcomeSource).toContain('changeStep(-1)');
    expect(welcomeSource).toContain('prefers-reduced-motion');
    expect(welcomeSource).toContain('toggleSite(site.key)');
    expect(welcomeSource).toContain('learning.configure');
    expect(welcomeSource).not.toContain('starterPluginIds');
    expect(welcomeSource).toContain('mirrorEnabled');
    expect(welcomeSource).toContain('diagnostics_doctor');
    expect(welcomeSource).toContain('launchConfettiBurst');
    expect(welcomeSource).toContain('card-resize-disclosure');
    expect(welcomeSource).toContain('learn-hover-btn');
    expect(welcomeSource).toContain('test-conn-btn');
    expect(welcomeFieldSource).toContain('welcome-field-canvas');
  });
});

describe('background management bridge', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete (chrome.runtime as any).connectNative;
    delete (chrome.runtime as any).lastError;
  });

  it('forwards management requests from the Options tab and resolves the matching response', async () => {
    const nativeHost = await importNativeHost();
    const port = makePort();
    const listener = await loadListener(nativeHost, port, true);
    const sendResponse = vi.fn();

    expect(
      listener(
        {
          type: NativeMessageType.MANAGEMENT_OPERATION,
          payload: { action: 'get_insights', params: { scope: 'all' } },
        },
        optionsSender(),
        sendResponse,
      ),
    ).toBe(true);

    await vi.waitFor(() => {
      expect(
        port.postMessage.mock.calls.some(
          ([message]: [any]) => message.type === NativeMessageType.MANAGEMENT_OPERATION,
        ),
      ).toBe(true);
    });
    const outbound = port.postMessage.mock.calls.find(
      ([message]: [any]) => message.type === NativeMessageType.MANAGEMENT_OPERATION,
    )?.[0];
    expect(outbound.payload).toEqual({ action: 'get_insights', params: { scope: 'all' } });
    expect(outbound.requestId).toBeTruthy();

    const nativeMessages = port.onMessage.addListener.mock.calls[0][0];
    await nativeMessages({
      type: NativeMessageType.MANAGEMENT_OPERATION_RESPONSE,
      responseToRequestId: outbound.requestId,
      payload: { ok: true, data: { totalCommands: 3 } },
    });

    await vi.waitFor(() => {
      expect(sendResponse).toHaveBeenCalledWith({ ok: true, data: { totalCommands: 3 } });
    });
  });

  it('forwards canvas metadata from Options without trusting client identity or capturing other tabs', async () => {
    (chrome.storage.local.get as ReturnType<typeof vi.fn>).mockResolvedValue({
      agentSitePolicy: { mode: 'blocklist', hosts: ['private.example'] },
    });
    (chrome.storage.session.get as ReturnType<typeof vi.fn>).mockResolvedValue({});
    const nativeHost = await importNativeHost();
    const port = makePort();
    const listener = await loadListener(nativeHost, port, true);
    const response = vi.fn();
    const message = {
      type: NativeMessageType.MANAGEMENT_OPERATION,
      payload: {
        action: 'overview_canvas_snapshot',
        params: {
          profileScope: 'spoofed',
          protectedTaskIds: ['task:1'],
          sitePolicy: { mode: 'allowlist', hosts: ['spoofed'] },
          liveDocuments: [{ tabId: 1 }],
        },
      },
    };
    const query = vi.mocked(chrome.tabs.query);
    const capture = vi.mocked(chrome.tabs.captureVisibleTab);
    query.mockClear();
    capture.mockClear();
    expect(
      listener(message, { ...optionsSender(), tab: { id: 1, incognito: true } }, response),
    ).toBe(false);
    expect(response).toHaveBeenCalledWith({ ok: false, code: 'canvas_access_denied' });
    expect(listener(message, optionsSender(), response)).toBe(true);
    const outbound = () =>
      port.postMessage.mock.calls.find(
        ([item]: [any]) => item.type === NativeMessageType.MANAGEMENT_OPERATION,
      )?.[0];
    await vi.waitFor(() => expect(outbound()).toBeTruthy());
    expect(outbound().payload).toEqual({
      action: 'overview_canvas_snapshot',
      params: {
        groupLocalHistory: true,
        groupSiteTasks: true,
        protectedTaskIds: ['task:1'],
        liveDocuments: [],
        sitePolicy: { mode: 'blocklist', hosts: ['private.example'] },
      },
    });
    expect(query).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    await port.onMessage.addListener.mock.calls[0][0]({
      type: NativeMessageType.MANAGEMENT_OPERATION_RESPONSE,
      responseToRequestId: outbound().requestId,
      payload: { ok: true, data: { slots: [] } },
    });
    expect(response).toHaveBeenCalledWith({ ok: true, data: { slots: [] } });
  });

  it('retains newly denied sites until the Host acknowledges cleanup, even with Options closed', async () => {
    const nativeHost = await importNativeHost();
    const port = makePort();
    const saved: Record<string, unknown> = {};
    vi.mocked(chrome.storage.local.get).mockResolvedValue(saved);
    vi.mocked(chrome.storage.session.get).mockResolvedValue({});
    vi.mocked(chrome.storage.local.set).mockImplementation(async (changes) => {
      Object.assign(saved, changes);
    });
    const remove = vi.mocked(chrome.storage.local.remove).mockResolvedValue(undefined);
    const listener = await loadListener(nativeHost, port, true);
    const changed = vi.mocked(chrome.storage.onChanged.addListener).mock.calls.at(-1)![0];
    const apply = (newValue: unknown) => changed({ agentSitePolicy: { newValue } }, 'local');
    const policy = { mode: 'blocklist', hosts: ['private.example'] };
    apply(policy);
    apply(undefined);
    const request = () =>
      listener(
        {
          type: NativeMessageType.MANAGEMENT_OPERATION,
          payload: { action: 'overview_canvas_snapshot' },
        },
        optionsSender(),
        vi.fn(),
      );
    const nextRequest = async () => {
      port.postMessage.mockClear();
      request();
      const find = () =>
        port.postMessage.mock.calls.find(
          ([item]: [any]) => item.payload?.action === 'overview_canvas_snapshot',
        )?.[0];
      await vi.waitFor(() => expect(find()).toBeTruthy());
      return find();
    };
    const respond = (message: any) =>
      port.onMessage.addListener.mock.calls[0][0]({
        type: NativeMessageType.MANAGEMENT_OPERATION_RESPONSE,
        responseToRequestId: message.requestId,
        payload: { ok: true, data: { restrictionsApplied: true } },
      });
    const first = await nextRequest();
    expect(first.payload.params.restrictions).toEqual([{ at: expect.any(Number), policy }]);
    apply('malformed');
    await respond(first);
    expect(remove).not.toHaveBeenCalledWith('pendingCanvasRestrictions');
    const second = await nextRequest();
    expect(second.payload.params.restrictions).toHaveLength(2);
    expect(second.payload.params.restrictions[1].policy).toEqual({ mode: 'allowlist', hosts: [] });
    await respond(second);
    await vi.waitFor(() => expect(remove).toHaveBeenCalledWith('pendingCanvasRestrictions'));
  });

  it('pushes policy restrictions immediately while connected without capturing tabs', async () => {
    const nativeHost = await importNativeHost();
    const port = makePort();
    const saved: Record<string, unknown> = {};
    vi.mocked(chrome.storage.local.get).mockResolvedValue(saved);
    vi.mocked(chrome.storage.session.get).mockResolvedValue({});
    vi.mocked(chrome.storage.local.set).mockImplementation(async (changes) => {
      Object.assign(saved, changes);
    });
    const remove = vi.mocked(chrome.storage.local.remove).mockResolvedValue(undefined);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          status: 'ok',
          service: 'browserpaw-native-host',
          instanceId: 'inst-policy-sync',
          protocol: 1,
        }),
      })),
    );
    const query = vi.mocked(chrome.tabs.query);
    query.mockClear();
    await loadListener(nativeHost, port, true);
    await port.onMessage.addListener.mock.calls[0][0]({
      type: NativeMessageType.SERVER_STARTED,
      payload: {
        port: 12345,
        instanceId: 'inst-policy-sync',
        token: 'tok-test',
        protocolRange: { ...NATIVE_PROTOCOL_RANGE },
        capabilities: [NATIVE_CAPABILITIES.OVERVIEW_CANVAS_V1],
      },
    });
    port.postMessage.mockClear();
    const changed = vi.mocked(chrome.storage.onChanged.addListener).mock.calls.at(-1)![0];
    const policy = { mode: 'allowlist', hosts: ['docs.example'] };
    changed({ agentSitePolicy: { newValue: policy } }, 'local');
    const pushed = () =>
      port.postMessage.mock.calls.find(
        ([item]: [any]) => item.payload?.action === 'overview_canvas_snapshot',
      )?.[0];
    await vi.waitFor(() => expect(pushed()).toBeTruthy());
    expect(pushed().payload.params).toMatchObject({
      sitePolicy: policy,
      liveDocuments: [],
      restrictions: [{ at: expect.any(Number), policy }],
    });
    expect(query).not.toHaveBeenCalled();
    await port.onMessage.addListener.mock.calls[0][0]({
      type: NativeMessageType.MANAGEMENT_OPERATION_RESPONSE,
      responseToRequestId: pushed().requestId,
      payload: { ok: true, data: { restrictionsApplied: true } },
    });
    await vi.waitFor(() => expect(remove).toHaveBeenCalledWith('pendingCanvasRestrictions'));
  });

  it('relays live install progress without resolving the final response or accepting late updates', async () => {
    const nativeHost = await importNativeHost();
    const port = makePort();
    const listener = await loadListener(nativeHost, port, true);
    const finish = vi.fn();
    const relay = vi.mocked(chrome.runtime.sendMessage).mockResolvedValue(undefined);
    listener(
      {
        type: NativeMessageType.MANAGEMENT_OPERATION,
        payload: { action: 'marketplace_install_media' },
      },
      optionsSender(),
      finish,
    );
    await vi.waitFor(() => expect(port.postMessage).toHaveBeenCalled());
    const outbound = port.postMessage.mock.calls.find(
      ([message]: [any]) => message.type === NativeMessageType.MANAGEMENT_OPERATION,
    )[0];
    const receive = port.onMessage.addListener.mock.calls[0][0];
    const progress = {
      type: NativeMessageType.MEDIA_INSTALL_PROGRESS,
      payload: { tool: 'yt-dlp', stage: 'downloading', percent: 41 },
    };
    const responseToRequestId = outbound.requestId;
    await receive({ ...progress, responseToRequestId });
    expect(relay).toHaveBeenCalledWith(progress);
    expect(finish).not.toHaveBeenCalled();
    await receive({
      type: NativeMessageType.MANAGEMENT_OPERATION_RESPONSE,
      responseToRequestId,
      payload: { ok: true },
    });
    expect(finish).toHaveBeenCalledTimes(1);
    relay.mockClear();
    await receive({ ...progress, responseToRequestId });
    expect(relay).not.toHaveBeenCalledWith(progress);
  });

  it('rejects management requests outside the top-level Options page', async () => {
    const nativeHost = await importNativeHost();
    const port = makePort();
    const listener = await loadListener(nativeHost, port, true);
    const message = {
      type: NativeMessageType.MANAGEMENT_OPERATION,
      payload: { action: 'marketplace_list' },
    };
    const sendResponse = vi.fn();
    for (const sender of [
      { ...optionsSender(), url: 'https://example.test/options.html' },
      { ...optionsSender(), url: chrome.runtime.getURL('popup.html'), tab: undefined },
      { ...optionsSender(), frameId: 1 },
      { ...optionsSender(), id: 'other-extension' },
    ]) {
      expect(listener(message, sender, sendResponse)).toBe(false);
    }
    expect(port.postMessage).not.toHaveBeenCalled();
    expect(sendResponse).not.toHaveBeenCalled();
  });

  it('rejects pending management calls when the Native Host disconnects', async () => {
    const nativeHost = await importNativeHost();
    const port = makePort();
    const listener = await loadListener(nativeHost, port, true);
    const sendResponse = vi.fn();

    listener(
      {
        type: NativeMessageType.MANAGEMENT_OPERATION,
        payload: { action: 'marketplace_list' },
      },
      optionsSender(),
      sendResponse,
    );
    await vi.waitFor(() => {
      expect(
        port.postMessage.mock.calls.some(
          ([message]: [any]) => message.type === NativeMessageType.MANAGEMENT_OPERATION,
        ),
      ).toBe(true);
    });

    const disconnect = port.onDisconnect.addListener.mock.calls[0][0];
    disconnect();

    expect(sendResponse).toHaveBeenCalledWith({
      ok: false,
      code: 'native_disconnected',
      error: 'Native host disconnected',
    });
  });

  it('syncs background learning capture settings immediately after Options learning.configure', async () => {
    const nativeHost = await importNativeHost();
    const port = makePort();
    const listener = await loadListener(nativeHost, port, true);
    const sendResponse = vi.fn();
    vi.mocked(chrome.storage.local.set).mockClear();

    expect(
      listener(
        {
          type: NativeMessageType.MANAGEMENT_OPERATION,
          payload: {
            action: 'learning.configure',
            params: { clicksEnabled: true, hosts: ['example.com'] },
          },
        },
        optionsSender(),
        sendResponse,
      ),
    ).toBe(true);

    await vi.waitFor(() => {
      expect(
        port.postMessage.mock.calls.some(
          ([message]: [any]) => message.type === NativeMessageType.MANAGEMENT_OPERATION,
        ),
      ).toBe(true);
    });
    const outbound = port.postMessage.mock.calls.find(
      ([message]: [any]) => message.type === NativeMessageType.MANAGEMENT_OPERATION,
    )?.[0];

    const nativeMessages = port.onMessage.addListener.mock.calls[0][0];
    const updatedSettings = {
      cliEnabled: false,
      clicksEnabled: true,
      hosts: ['example.com'],
      schedule: 'nightly',
      customTime: '02:00',
      retention: 'week',
    };
    await nativeMessages({
      type: NativeMessageType.MANAGEMENT_OPERATION_RESPONSE,
      responseToRequestId: outbound.requestId,
      payload: {
        ok: true,
        data: { settings: updatedSettings, eventCount: 0, suggestionCount: 0, sites: [] },
      },
    });

    expect(sendResponse).toHaveBeenCalledWith({
      ok: true,
      data: { settings: updatedSettings, eventCount: 0, suggestionCount: 0, sites: [] },
    });
    await vi.waitFor(() => {
      expect(chrome.storage.local.set).toHaveBeenCalledWith({
        browserpawLearningSettings: updatedSettings,
      });
    });
  });

  it('opens options.html?welcome=1 only on first install', async () => {
    const nativeHost = await importNativeHost();
    const port = makePort();
    const runtime = chrome.runtime as any;
    runtime.connectNative = vi.fn().mockReturnValue(port);
    vi.mocked(chrome.storage.local.get).mockResolvedValue({});
    nativeHost.initNativeHostListener();
    const installListener = vi.mocked(chrome.runtime.onInstalled.addListener).mock.lastCall?.[0] as
      ((details: chrome.runtime.InstalledDetails) => void) | undefined;
    expect(installListener).toBeTypeOf('function');

    installListener?.({ reason: 'install' } as chrome.runtime.InstalledDetails);

    await vi.waitFor(() => {
      expect(chrome.storage.local.set).toHaveBeenCalledWith({ welcomeAutoOpened: true });
      expect(chrome.tabs.create).toHaveBeenCalledWith({
        url: chrome.runtime.getURL('options.html?welcome=1'),
      });
    });

    vi.mocked(chrome.tabs.create).mockClear();
    vi.mocked(chrome.storage.local.get).mockResolvedValueOnce({ welcomeCompleted: true });
    installListener?.({ reason: 'install' } as chrome.runtime.InstalledDetails);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(chrome.tabs.create).not.toHaveBeenCalled();
  });
});
