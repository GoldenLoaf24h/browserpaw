import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const chromeDefault =
  'C:\\Users\\Lenovo\\.cache\\puppeteer\\chrome\\win64-154.0.8037.57\\chrome-win64\\chrome.exe';
const extensionDefault = resolve(repoRoot, 'app/chrome-extension/.output/chrome-mv3');
const deployedExtension = 'D:\\workspace\\browserpaw';
const temporaryBase = resolve(repoRoot, 'app/chrome-extension/.wxt/tmp-build');
const cwsAssetsDir = resolve(repoRoot, '.artifacts/chrome-web-store/assets');
const edgeAssetsDir = resolve(repoRoot, '.artifacts/edge-addons/assets');
const readmeImagesDir = resolve(repoRoot, 'docs/images/readme');
const dshPluginDir = resolve(repoRoot, 'plugins/browserpaw-dsh');
const marketplaceCatalogPath = resolve(
  dshPluginDir,
  'skills/browserpaw/assets/marketplace/catalog.json',
);
const iconSourcePath = resolve(repoRoot, 'app/chrome-extension/public/icon/128.png');
const cwsReportPath = resolve(repoRoot, '.artifacts/chrome-web-store/ASSETS-REPORT.json');
const edgeReportPath = resolve(repoRoot, '.artifacts/edge-addons/ASSETS-REPORT.json');
const staleCwsAssets = [
  resolve(cwsAssetsDir, 'screenshot-3-marketplace.png'),
  resolve(cwsAssetsDir, 'screenshot-4-welcome.png'),
];

const colors = {
  ink: '#111722',
  muted: '#5b6678',
  faint: '#7e899b',
  accent: '#2f6cf2',
  accentDeep: '#1f4fbd',
  teal: '#0f9c83',
  violet: '#7467f2',
  paper: '#f5f7fb',
  paperDeep: '#edf1f8',
  dark: '#0b1018',
  darkPanel: '#111925',
};

const dailyCommands = [34, 48, 29, 62, 84, 71, 45, 92, 118, 105, 88, 134, 148, 162];
const dailySuccesses = [33, 47, 29, 60, 82, 70, 44, 90, 115, 103, 86, 132, 146, 160];
const dailySaved = [420, 610, 380, 790, 1080, 910, 560, 1180, 1520, 1340, 1120, 1740, 1920, 2140];
const dailyTasks = [7, 8, 5, 11, 14, 12, 8, 15, 18, 17, 14, 20, 22, 24];

const workflowRows = [
  { id: 'github-triage', name: 'GitHub PR & Issue Triage', count: 186 },
  { id: 'docs-api-lookup', name: 'Docs & API Lookup', count: 142 },
  { id: 'hacker-news-digest', name: 'Hacker News Digest', count: 98 },
  { id: 'youtube-summary', name: 'YouTube Summary', count: 74 },
];

const domainRows = [
  { domain: 'github.com', count: 264 },
  { domain: 'developer.mozilla.org', count: 148 },
  { domain: 'docs.python.org', count: 112 },
  { domain: 'news.ycombinator.com', count: 86 },
];

const controlHosts = [
  'mail.google.com',
  'chase.com',
  'billing.stripe.com',
  '1password.com',
  'admin.internal',
];

const learningHosts = ['github.com', 'linear.app', 'notion.so', 'figma.com'];
const installedPluginIds = new Set([
  'github-repo-search',
  'github-issue-thread',
  'hackernews-top-stories',
  'youtube-video-read',
  'arxiv-paper-search',
  'mdn-search',
]);

function parseArgs(argv) {
  const options = {
    chrome: process.env.BROWSERPAW_CHROME || chromeDefault,
    extensionDir: '',
    keepTemp: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === '--chrome') {
      options.chrome = argv[++index] ?? '';
    } else if (value === '--extension-dir') {
      options.extensionDir = argv[++index] ?? '';
    } else if (value === '--keep-temp') {
      options.keepTemp = true;
    } else if (value === '--help' || value === '-h') {
      console.log(
        'Usage: node scripts/generate-store-assets.mjs [--chrome PATH] [--extension-dir PATH]',
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${value}`);
    }
  }
  if (!options.extensionDir) {
    options.extensionDir = existsSync(extensionDefault) ? extensionDefault : deployedExtension;
  }
  return {
    chrome: resolve(options.chrome),
    extensionDir: resolve(options.extensionDir),
    keepTemp: options.keepTemp,
  };
}

function isoDate(date) {
  return date.toISOString().slice(0, 10);
}

function addDays(date, amount) {
  const next = new Date(date);
  next.setUTCDate(next.getUTCDate() + amount);
  return next;
}

function buildInsights() {
  const end = new Date('2026-12-07T00:00:00.000Z');
  const start = addDays(end, -13);
  const daily14 = dailyCommands.map((commands, index) => {
    const date = addDays(start, index);
    return {
      date: isoDate(date),
      commands,
      tasks: dailyTasks[index],
      successes: dailySuccesses[index],
      secondsSaved: dailySaved[index],
    };
  });

  const heatStart = new Date('2026-10-13T00:00:00.000Z');
  const weekdayOffsets = [0, 13, -7, 22, 9, -12, 17];
  const weekendValues = {
    saturday: [0, 22, 0, 38, 0, 57, 0, 74],
    sunday: [0, 0, 27, 0, 44, 0, 66, 0],
  };
  const heatmap56 = Array.from({ length: 56 }, (_, index) => {
    const date = addDays(heatStart, index);
    const week = Math.floor(index / 7);
    const weekday = date.getUTCDay();
    let count;
    if (weekday === 6) count = weekendValues.saturday[week];
    else if (weekday === 0) count = weekendValues.sunday[week];
    else count = 30 + week * 12 + weekdayOffsets[weekday];
    count = Math.max(0, Math.min(162, count));
    const level = count === 0 ? 0 : count < 24 ? 1 : count < 65 ? 2 : count < 124 ? 3 : 4;
    return { date: isoDate(date), count, level };
  });

  return {
    firstSeenAt: '2026-10-26T09:10:00.000Z',
    companionDays: 42,
    totalCommands: 1284,
    successfulCommands: 1218,
    totalTasks: 186,
    activePluginsCount: 6,
    estimatedSecondsSaved: 24480,
    streakDays: 9,
    daily14,
    heatmap56,
    categories: [
      { key: 'observe', count: 590, share: 590 / 1284 },
      { key: 'interact', count: 360, share: 360 / 1284 },
      { key: 'recipes', count: 205, share: 205 / 1284 },
      { key: 'tasks', count: 129, share: 129 / 1284 },
    ],
    topWorkflows: workflowRows,
    topDomains: domainRows,
    badges: [
      { id: 'first-link', unlocked: true, progress: 1, target: 1 },
      { id: 'centurion', unlocked: true, progress: 100, target: 100 },
      { id: 'curator', unlocked: true, progress: 6, target: 5 },
    ],
  };
}

function buildLearningStatus() {
  return {
    settings: {
      cliEnabled: true,
      clicksEnabled: true,
      hosts: learningHosts,
      schedule: 'nightly',
      customTime: '02:00',
      retention: 'month',
    },
    eventCount: 1428,
    suggestionCount: 12,
    lastRunAt: '2026-12-07T02:00:00.000Z',
    sites: [
      {
        host: 'github.com',
        clickCount: 428,
        cliCount: 214,
        topClicks: [
          { role: 'link', count: 181 },
          { role: 'button', count: 126 },
          { role: 'tab', count: 47 },
        ],
      },
      {
        host: 'linear.app',
        clickCount: 306,
        cliCount: 168,
        topClicks: [
          { role: 'button', count: 142 },
          { role: 'menuitem', count: 88 },
          { role: 'link', count: 53 },
        ],
      },
      {
        host: 'notion.so',
        clickCount: 248,
        cliCount: 121,
        topClicks: [
          { role: 'button', count: 104 },
          { role: 'link', count: 78 },
          { role: 'summary', count: 29 },
        ],
      },
      {
        host: 'figma.com',
        clickCount: 196,
        cliCount: 86,
        topClicks: [
          { role: 'tab', count: 92 },
          { role: 'button', count: 61 },
          { role: 'menuitem', count: 24 },
        ],
      },
    ],
  };
}

function buildDiagnostics(version = '5.2.0') {
  const now = Date.parse('2026-12-07T13:28:00.000Z');
  const events = [
    ['open', 'https://github.com/GoldenLoaf24h/browserpaw', true],
    ['observe', 'https://github.com/GoldenLoaf24h/browserpaw', true],
    ['text', 'developer.mozilla.org', true],
    ['screenshot', 'docs.python.org', true],
    ['click', 'linear.app', true],
    ['fill', 'notion.so', true],
    ['network', 'news.ycombinator.com', true],
    ['recipe', 'github-repo-search', true],
    ['task', 'docs-api-lookup', true],
    ['backup', 'secret-free JSON snapshot', true],
    ['diagnostics', 'native host health', true],
    ['learning', 'nightly consolidation', true],
  ];
  return {
    cliVersion: version,
    port: 12307,
    pid: 27404,
    instanceId: '8d9a4e52-70c4-4f16-9e7a-2b3e59c9164a',
    hostRunning: true,
    extensionConnected: true,
    extensionVersion: version,
    extensionBuildId: 'paw-e9ddd0b09c0e',
    events: events.map(([command, status, ok], index) => ({
      ts: new Date(now - index * 193_000).toISOString(),
      type: command === 'diagnostics' ? 'diagnostic' : 'task_action',
      command,
      ok,
      status,
      domain: typeof status === 'string' && status.includes('.') ? status : undefined,
      taskId: index < 4 ? 'task-store-preview' : undefined,
    })),
    outCache: {
      directory: '~/.browserpaw/out',
      totalBytes: 6_812_160,
      bucketCount: 47,
      fileCount: 118,
      activeTaskBuckets: 2,
    },
  };
}

function buildMarketplaceState(catalog) {
  return {
    preferences: {
      pureCore: false,
      mirrorEnabled: true,
    },
    plugins: catalog.plugins.map((plugin) => ({
      id: plugin.id,
      name: plugin.name,
      nameZh: plugin.nameZh,
      description: plugin.description,
      descriptionZh: plugin.descriptionZh,
      category: plugin.category,
      iconKey: plugin.iconKey,
      domains: plugin.domains,
      version: plugin.version,
      sha256: plugin.sha256,
      installed: installedPluginIds.has(plugin.id),
      active: installedPluginIds.has(plugin.id),
      disabled: false,
      sourceType: 'recipe',
      installSource: installedPluginIds.has(plugin.id) ? 'bundled' : undefined,
    })),
    mirrorChain: [
      'https://ghproxy.net/https://github.com/',
      'https://mirror.ghproxy.com/https://github.com/',
      'https://github.com/',
    ],
  };
}

function createMockState(theme, edge, version = '5.2.0') {
  const insights = buildInsights();
  const learning = buildLearningStatus();
  const diagnostics = buildDiagnostics(version);
  return {
    theme,
    edge,
    insights,
    learning,
    diagnostics,
    marketplace: null,
    local: {
      uiLanguage: 'en',
      optionsLanguage: 'en',
      themePreference: theme,
      optionsTheme: theme,
      agentPausePersistent: false,
      agentControlLocked: false,
      agentControlEnabled: true,
      agentCursorMode: 'auto',
      agentWindowMode: 'tab',
      agentSitePolicy: { mode: 'blocklist', hosts: controlHosts },
      welcomeCompleted: true,
      welcomeStarterMode: 'pure',
    },
    session: {
      agentControlEnabled: true,
    },
  };
}

function buildCaptureShim(mock) {
  const serializable = {
    ...mock,
    marketplace: mock.marketplace,
  };
  return `(() => {
    const DATA = ${JSON.stringify(serializable)};
    const localValues = { ...DATA.local };
    const sessionValues = { ...DATA.session };
    const nativeConnection = {
      connected: true,
      serverStatus: {
        isRunning: true,
        port: 12307,
        lastUpdated: Date.now()
      }
    };
    const selectValues = (store, keys) => {
      if (keys == null) return { ...store };
      if (typeof keys === 'string') return { [keys]: store[keys] };
      if (Array.isArray(keys)) {
        const result = {};
        for (const key of keys) {
          if (key in store) result[key] = store[key];
        }
        return result;
      }
      if (typeof keys === 'object') {
        const result = {};
        for (const [key, fallback] of Object.entries(keys)) {
          result[key] = key in store ? store[key] : fallback;
        }
        return result;
      }
      return {};
    };
    const management = (action, params) => {
      if (action === 'get_insights') return { ok: true, data: DATA.insights };
      if (action === 'marketplace_list') return { ok: true, data: DATA.marketplace };
      if (action === 'learning.status') return { ok: true, data: DATA.learning };
      if (action === 'learning.run') return { ok: true, data: DATA.learning };
      if (action === 'diagnostics_summary') return { ok: true, data: DATA.diagnostics };
      if (action === 'preferences_get') {
        return { ok: true, data: { preferences: DATA.marketplace.preferences } };
      }
      if (action === 'preferences_set') {
        const next = {
          ...DATA.marketplace.preferences,
          pureCore: Boolean(params?.pureCore),
          mirrorEnabled: Boolean(params?.mirrorEnabled)
        };
        return { ok: true, data: { preferences: next } };
      }
      return { ok: true, data: {} };
    };
    const replaceMethod = (target, name, value) => {
      try {
        Object.defineProperty(target, name, {
          configurable: true,
          enumerable: true,
          writable: true,
          value
        });
      } catch {}
    };
    try {
      replaceMethod(chrome.storage.local, 'get', async (keys) => selectValues(localValues, keys));
      replaceMethod(chrome.storage.local, 'set', async (values) => {
        Object.assign(localValues, values);
      });
      if (chrome.storage.session) {
        replaceMethod(chrome.storage.session, 'get', async (keys) => selectValues(sessionValues, keys));
        replaceMethod(chrome.storage.session, 'set', async (values) => {
          Object.assign(sessionValues, values);
        });
      }
      replaceMethod(chrome.runtime, 'sendMessage', async (message) => {
        if (message?.type === 'management_operation') {
          return management(message.payload?.action, message.payload?.params);
        }
        if (message?.type === 'get_server_status') {
          return { success: true, ...nativeConnection };
        }
        return { success: false };
      });
      if (chrome.runtime.onMessage) {
        const originalAddListener = chrome.runtime.onMessage.addListener.bind(
          chrome.runtime.onMessage
        );
        replaceMethod(chrome.runtime.onMessage, 'addListener', (listener) => {
          originalAddListener((message, sender, sendResponse) => {
            if (message?.type === 'server_status_changed') return undefined;
            return listener(message, sender, sendResponse);
          });
        });
        replaceMethod(chrome.runtime.onMessage, 'removeListener', () => undefined);
      }
      if (chrome.action) {
        replaceMethod(chrome.action, 'getUserSettings', async () => ({ isOnToolbar: true }));
      }
    } catch {}
    window.__BROWSERPAW_STORE_MOCK__ = DATA;
  })();`;
}

class CdpClient {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Set();
    socket.addEventListener('message', (event) => this.handleMessage(event.data));
    socket.addEventListener('close', () => {
      for (const pending of this.pending.values()) {
        pending.reject(new Error('CDP connection closed'));
      }
      this.pending.clear();
    });
  }

  static async connect(url) {
    const socket = new WebSocket(url);
    await new Promise((resolvePromise, rejectPromise) => {
      const timeout = setTimeout(
        () => rejectPromise(new Error('Timed out opening CDP socket')),
        15_000,
      );
      socket.addEventListener('open', () => {
        clearTimeout(timeout);
        resolvePromise();
      });
      socket.addEventListener('error', () => {
        clearTimeout(timeout);
        rejectPromise(new Error('Could not open CDP socket'));
      });
    });
    return new CdpClient(socket);
  }

  handleMessage(raw) {
    let message;
    try {
      message = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8'));
    } catch {
      return;
    }
    if (message.id) {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message));
      else pending.resolve(message.result);
      return;
    }
    for (const listener of this.listeners) listener(message);
  }

  send(method, params = {}, sessionId) {
    const id = this.nextId++;
    const message = { id, method, params };
    if (sessionId) message.sessionId = sessionId;
    return new Promise((resolvePromise, rejectPromise) => {
      this.pending.set(id, { resolve: resolvePromise, reject: rejectPromise });
      this.socket.send(JSON.stringify(message));
    });
  }

  onEvent(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  waitForEvent(method, sessionId, timeoutMs = 20_000) {
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        off();
        rejectPromise(new Error(`Timed out waiting for ${method}`));
      }, timeoutMs);
      const off = this.onEvent((message) => {
        if (message.method !== method) return;
        if (sessionId && message.sessionId !== sessionId) return;
        clearTimeout(timer);
        off();
        resolvePromise(message.params);
      });
    });
  }

  close() {
    try {
      this.socket.close();
    } catch {}
  }
}

async function poll(fn, predicate, timeoutMs, label) {
  const started = Date.now();
  let lastError;
  while (Date.now() - started < timeoutMs) {
    try {
      const value = await fn();
      if (predicate(value)) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 80));
  }
  const suffix = lastError instanceof Error ? `: ${lastError.message}` : '';
  throw new Error(`Timed out waiting for ${label}${suffix}`);
}

async function launchChrome(options, runRoot) {
  if (!existsSync(options.chrome))
    throw new Error(`Chrome executable not found: ${options.chrome}`);
  if (!existsSync(join(options.extensionDir, 'manifest.json'))) {
    throw new Error(`Extension manifest not found: ${options.extensionDir}`);
  }
  const profile = join(runRoot, 'chrome-profile');
  await mkdir(profile, { recursive: true });
  const child = spawn(
    options.chrome,
    [
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--disable-extensions-except=' + options.extensionDir,
      '--load-extension=' + options.extensionDir,
      '--allow-file-access-from-files',
      '--hide-scrollbars',
      '--force-device-scale-factor=1',
      '--window-position=-32000,-32000',
      '--window-size=1440,960',
      'about:blank',
    ],
    {
      stdio: 'ignore',
      windowsHide: true,
    },
  );
  let exit;
  child.once('exit', (code) => {
    exit = { code };
  });
  const port = await poll(
    async () => {
      const path = join(profile, 'DevToolsActivePort');
      if (!existsSync(path)) return '';
      const content = await readFile(path, 'utf8');
      return content.split(/\r?\n/)[0]?.trim() ?? '';
    },
    (value) => /^\d+$/.test(value),
    20_000,
    'Chrome DevTools port',
  );
  const version = await poll(
    async () => {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      return response.ok ? response.json() : null;
    },
    (value) => Boolean(value?.webSocketDebuggerUrl),
    10_000,
    'Chrome DevTools metadata',
  );
  return { child, exit, port, version, profile };
}

function deriveExtensionId(manifest) {
  if (typeof manifest.key !== 'string' || !manifest.key) {
    throw new Error(
      'The extension manifest has no key; a stable extension page cannot be derived.',
    );
  }
  const digest = createHash('sha256').update(Buffer.from(manifest.key, 'base64')).digest();
  return Array.from(digest.subarray(0, 16))
    .flatMap((byte) => [byte >> 4, byte & 15])
    .map((nibble) => String.fromCharCode(97 + nibble))
    .join('');
}

async function createPage(cdp, sessionId) {
  return {
    sessionId,
    send: (method, params) => cdp.send(method, params, sessionId),
    evaluate: async (expression, options = {}) => {
      const response = await cdp.send(
        'Runtime.evaluate',
        {
          expression,
          awaitPromise: options.awaitPromise ?? true,
          returnByValue: options.returnByValue ?? true,
          userGesture: true,
        },
        sessionId,
      );
      if (response.exceptionDetails) {
        const description =
          response.exceptionDetails.exception?.description ??
          response.exceptionDetails.text ??
          'Unknown page evaluation error';
        throw new Error(description);
      }
      return response.result?.value;
    },
  };
}

async function openTarget(cdp) {
  const target = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const attached = await cdp.send('Target.attachToTarget', {
    targetId: target.targetId,
    flatten: true,
  });
  return {
    targetId: target.targetId,
    page: await createPage(cdp, attached.sessionId),
    sessionId: attached.sessionId,
  };
}

async function closeTarget(cdp, targetId) {
  try {
    await cdp.send('Target.closeTarget', { targetId });
  } catch {}
}

async function setViewport(page, width, height) {
  await page.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false,
    screenWidth: width,
    screenHeight: height,
  });
}

async function waitForDocument(page) {
  await poll(
    () => page.evaluate('document.readyState'),
    (state) => state === 'complete',
    20_000,
    'document readiness',
  );
  await page.evaluate('document.fonts?.ready ?? Promise.resolve()');
}

async function waitFor(page, expression, label, timeoutMs = 20_000) {
  await poll(() => page.evaluate(`Boolean(${expression})`), Boolean, timeoutMs, label);
}

function chromeCopyReplacementSource() {
  return `(() => {
    const replace = (value) => value.replace(/\\bChrome\\b/g, 'Microsoft Edge');
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      if (node.nodeValue && /\\bChrome\\b/.test(node.nodeValue)) node.nodeValue = replace(node.nodeValue);
    }
    for (const element of document.querySelectorAll('[aria-label], [title], [placeholder], [alt]')) {
      for (const attribute of ['aria-label', 'title', 'placeholder', 'alt']) {
        const current = element.getAttribute(attribute);
        if (current && /\\bChrome\\b/.test(current)) element.setAttribute(attribute, replace(current));
      }
    }
    if (/\\bChrome\\b/.test(document.title)) document.title = replace(document.title);
    return !/\\bChrome\\b/.test(document.body.innerText);
  })()`;
}

async function installCaptureChrome(page) {
  await page.evaluate(`(() => {
    const style = document.createElement('style');
    style.dataset.browserpawStoreCapture = 'true';
    style.textContent = [
      '::-webkit-scrollbar{display:none!important;width:0!important;height:0!important}',
      'html{scrollbar-width:none!important}',
      '.toast{display:none!important}'
    ].join('');
    document.documentElement.appendChild(style);
    document.documentElement.style.scrollBehavior = 'auto';
  })()`);
}

async function settle(page, pauseMs = 420) {
  await page.evaluate('document.fonts?.ready ?? Promise.resolve()');
  await page.evaluate(
    `Promise.all(Array.from(document.images, (image) => image.complete ? Promise.resolve() : new Promise((resolve) => { image.addEventListener('load', resolve, { once: true }); image.addEventListener('error', resolve, { once: true }); })))`,
  );
  await new Promise((resolvePromise) => setTimeout(resolvePromise, pauseMs));
}

async function capturePage(cdp, page, path, options = {}) {
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 0, y: 0 });
  const metrics = await page.send('Page.getLayoutMetrics');
  const content = metrics.cssContentSize ?? metrics.contentSize;
  const width = Math.ceil(content.width);
  const height = options.viewportOnly ? options.height : Math.ceil(content.height);
  const result = await page.send('Page.captureScreenshot', {
    format: 'png',
    fromSurface: true,
    captureBeyondViewport: !options.viewportOnly,
    clip: {
      x: 0,
      y: 0,
      width: options.width ?? width,
      height,
      scale: 1,
    },
  });
  const buffer = Buffer.from(result.data, 'base64');
  await writeFile(path, buffer);
  return { path, width: options.width ?? width, height };
}

async function captureOptionsPage(cdp, extensionId, spec) {
  const target = await openTarget(cdp);
  const { page } = target;
  const consoleErrors = [];
  const offEvent = cdp.onEvent((message) => {
    if (message.sessionId !== target.sessionId) return;
    if (message.method === 'Runtime.exceptionThrown') {
      consoleErrors.push(
        message.params.exceptionDetails?.exception?.description ??
          message.params.exceptionDetails?.text ??
          'Runtime exception',
      );
    }
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
      consoleErrors.push(
        message.params.args
          .map((argument) => argument.value ?? argument.description ?? '')
          .join(' '),
      );
    }
  });
  try {
    await page.send('Page.enable');
    await page.send('Runtime.enable');
    await page.send('Emulation.setDeviceMetricsOverride', {
      width: spec.width,
      height: spec.height,
      deviceScaleFactor: 1,
      mobile: false,
      screenWidth: spec.width,
      screenHeight: spec.height,
    });
    await page.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    await page.send('Page.addScriptToEvaluateOnNewDocument', {
      source: buildCaptureShim(spec.mock),
    });
    const loaded = cdp.waitForEvent('Page.loadEventFired', target.sessionId, 25_000);
    const url = new URL(`chrome-extension://${extensionId}/options.html`);
    if (spec.hash) url.hash = spec.hash;
    if (spec.search) url.search = spec.search;
    await page.send('Page.navigate', { url: url.toString() });
    await loaded;
    await waitForDocument(page);
    await waitFor(page, spec.readyExpression, spec.readyLabel ?? 'options page readiness');
    if (spec.afterReady) await page.evaluate(spec.afterReady);
    if (spec.mock.edge) {
      const clean = await page.evaluate(chromeCopyReplacementSource());
      if (!clean) throw new Error(`Edge capture still contains "Chrome": ${spec.name}`);
    }
    await page.evaluate('window.scrollTo(0, 0)');
    await installCaptureChrome(page);
    await settle(page, spec.pauseMs ?? 500);
    const connectionAlert = await page.evaluate(
      `document.querySelector('.connection-alert')?.innerText ?? ''`,
    );
    if (connectionAlert) {
      const diagnostics = await page.evaluate(`({
        mockInstalled: Boolean(window.__BROWSERPAW_STORE_MOCK__),
        sendMessage: String(chrome.runtime.sendMessage).slice(0, 120),
        storageGet: String(chrome.storage.local.get).slice(0, 120),
        status: document.querySelector('.status-pill')?.innerText ?? ''
      })`);
      throw new Error(
        `Connection alert visible in ${spec.name}: ${connectionAlert} :: ${JSON.stringify(diagnostics)}`,
      );
    }
    const toast = await page.evaluate(`Boolean(document.querySelector('.toast'))`);
    if (toast) throw new Error(`Unexpected toast in ${spec.name}`);
    if (consoleErrors.length) {
      throw new Error(`Console errors in ${spec.name}: ${consoleErrors.join(' | ')}`);
    }
    return await capturePage(cdp, page, spec.output, {
      width: spec.width,
      height: spec.height,
      viewportOnly: spec.viewportOnly,
    });
  } finally {
    offEvent();
    await closeTarget(cdp, target.targetId);
  }
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function dataUri(buffer, mime = 'image/png') {
  return `data:${mime};base64,${buffer.toString('base64')}`;
}

async function inlineImage(path) {
  return dataUri(await readFile(path));
}

function baseSlideStyles() {
  return `
    *{box-sizing:border-box}
    html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#f5f7fb}
    body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI Variable Display","Segoe UI",Arial,sans-serif;color:${colors.ink};-webkit-font-smoothing:antialiased;text-rendering:geometricPrecision}
    .slide{position:relative;width:1280px;height:800px;overflow:hidden;background:
      radial-gradient(72% 58% at 50% -12%,rgba(255,255,255,.98),rgba(255,255,255,0) 72%),
      radial-gradient(44% 50% at 11% 7%,rgba(72,126,255,.13),rgba(72,126,255,0) 72%),
      radial-gradient(38% 45% at 92% 17%,rgba(112,95,244,.09),rgba(112,95,244,0) 72%),
      linear-gradient(180deg,#f8fafd 0%,#eef2f9 100%);
      color:${colors.ink}}
    .slide.dark{background:
      radial-gradient(58% 55% at 50% -18%,rgba(67,98,255,.23),rgba(67,98,255,0) 72%),
      radial-gradient(42% 48% at 9% 16%,rgba(44,201,169,.12),rgba(44,201,169,0) 74%),
      radial-gradient(44% 50% at 94% 8%,rgba(152,101,255,.15),rgba(152,101,255,0) 72%),
      linear-gradient(180deg,#0c111a 0%,#101825 100%);
      color:#f6f8fc}
    .slide::before{content:"";position:absolute;inset:0;background-image:radial-gradient(circle,rgba(80,102,139,.18) 1px,transparent 1.2px);background-size:21px 21px;opacity:.55;mask-image:linear-gradient(180deg,rgba(0,0,0,.9),rgba(0,0,0,.25) 72%,rgba(0,0,0,.55))}
    .slide.dark::before{background-image:radial-gradient(circle,rgba(226,235,255,.15) 1px,transparent 1.2px);opacity:.44}
    .ambient{position:absolute;border-radius:999px;filter:blur(70px);opacity:.55;pointer-events:none}
    .ambient.one{width:380px;height:380px;left:-110px;top:210px;background:rgba(75,136,255,.14)}
    .ambient.two{width:360px;height:360px;right:-90px;top:90px;background:rgba(116,103,242,.12)}
    .dark .ambient.one{background:rgba(38,114,255,.24)}
    .dark .ambient.two{background:rgba(30,185,151,.15)}
    .lockup{position:absolute;z-index:8;top:47px;left:50%;transform:translateX(-50%);width:960px;text-align:center}
    .eyebrow{display:inline-flex;align-items:center;gap:8px;min-height:29px;padding:0 14px;border-radius:999px;background:rgba(255,255,255,.74);border:1px solid rgba(255,255,255,.9);box-shadow:0 7px 18px -13px rgba(26,50,92,.55),inset 0 1px 0 rgba(255,255,255,.95);color:#2459c9;font-size:11px;line-height:1;font-weight:760;letter-spacing:.115em;text-transform:uppercase}
    .eyebrow::before{content:"";width:6px;height:6px;border-radius:99px;background:linear-gradient(180deg,#62a1ff,#2f6cf2);box-shadow:0 0 0 4px rgba(47,108,242,.09)}
    .dark .eyebrow{background:rgba(255,255,255,.07);border-color:rgba(255,255,255,.12);color:#a9c5ff;box-shadow:0 12px 28px -18px rgba(0,0,0,.9),inset 0 1px 0 rgba(255,255,255,.08)}
    h1{margin:13px 0 0;font-size:47px;line-height:1.03;letter-spacing:-.049em;font-weight:800;text-wrap:balance}
    .subtitle{max-width:860px;margin:10px auto 0;color:${colors.muted};font-size:16.5px;line-height:1.45;letter-spacing:-.012em;text-wrap:balance}
    .dark .subtitle{color:#9da9bc}
    .browser{position:absolute;z-index:5;left:50%;transform:translateX(-50%);border-radius:26px;background:rgba(255,255,255,.74);border:1px solid rgba(255,255,255,.94);box-shadow:0 2px 0 rgba(255,255,255,.85) inset,0 1px 2px rgba(18,35,68,.08),0 18px 38px -24px rgba(28,46,83,.38),0 42px 100px -38px rgba(25,46,92,.42);overflow:hidden;isolation:isolate}
    .dark .browser{background:rgba(255,255,255,.06);border-color:rgba(255,255,255,.16);box-shadow:0 1px 0 rgba(255,255,255,.07) inset,0 26px 70px -30px rgba(0,0,0,.9),0 60px 120px -50px rgba(0,0,0,.95)}
    .titlebar{height:34px;display:grid;grid-template-columns:88px minmax(0,1fr) 88px;align-items:center;padding:0 14px;background:linear-gradient(180deg,#fbfcfe 0%,#f2f5fa 100%);border-bottom:1px solid rgba(45,61,88,.09);position:relative;z-index:3}
    .dark .titlebar{background:linear-gradient(180deg,#182130 0%,#111925 100%);border-bottom-color:rgba(255,255,255,.08)}
    .traffic{display:flex;gap:7px;align-items:center}
    .traffic i{width:10px;height:10px;border-radius:99px;box-shadow:inset 0 0 0 .65px rgba(0,0,0,.08)}
    .traffic i:nth-child(1){background:#ff6159}.traffic i:nth-child(2){background:#ffbd2e}.traffic i:nth-child(3){background:#28c840}
    .edge .traffic i:nth-child(1){background:linear-gradient(135deg,#0c9d7f,#2a7cf0)}.edge .traffic i:nth-child(2){background:linear-gradient(135deg,#34b7a0,#2f8af3)}.edge .traffic i:nth-child(3){background:linear-gradient(135deg,#68d3c0,#58a4ff)}
    .titlebar-label{min-width:0;text-align:center;color:#697487;font-size:11.5px;font-weight:650;letter-spacing:.01em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .dark .titlebar-label{color:#aeb9ca}
    .titlebar-right{display:flex;justify-content:flex-end;align-items:center;gap:6px;color:#8690a0;font-size:10px;font-weight:610}
    .secure-dot{width:7px;height:7px;border-radius:99px;background:#2bc58a;box-shadow:0 0 0 3px rgba(43,197,138,.1)}
    .viewport{position:relative;overflow:hidden;background:#f5f7fb}
    .dark .viewport{background:#111827}
    .viewport img{display:block;width:100%;height:auto;transform:translateY(var(--pan,0px))}
    .viewport.split{display:flex}
    .viewport.split .pane{height:100%;background-repeat:no-repeat;flex:none}
    .viewport.split .pane.main{flex:1;min-width:0;position:relative}
    .viewport.split .pane.main::before{content:"";position:absolute;left:0;right:0;top:0;height:14px;background:linear-gradient(180deg,rgba(245,247,251,.9),rgba(245,247,251,0));pointer-events:none;z-index:1}
    .viewport::after{content:"";position:absolute;left:0;right:0;bottom:0;height:24px;background:linear-gradient(180deg,rgba(245,247,251,0),rgba(245,247,251,.72));pointer-events:none;opacity:.72}
    .dark .viewport::after{background:linear-gradient(180deg,rgba(12,17,26,0),rgba(12,17,26,.62))}
    .browser.small .titlebar{height:31px}
    .promo{position:relative;overflow:hidden;background:
      radial-gradient(66% 66% at 48% -20%,rgba(255,255,255,.98),rgba(255,255,255,0) 72%),
      radial-gradient(42% 60% at 10% 10%,rgba(70,129,255,.13),rgba(70,129,255,0) 72%),
      radial-gradient(44% 58% at 94% 15%,rgba(117,103,244,.1),rgba(117,103,244,0) 72%),
      linear-gradient(180deg,#f8fafd,#edf2f9)}
    .promo::before{content:"";position:absolute;inset:0;background-image:radial-gradient(circle,rgba(79,99,134,.17) 1px,transparent 1.2px);background-size:18px 18px;opacity:.52;mask-image:linear-gradient(180deg,rgba(0,0,0,.9),rgba(0,0,0,.22))}
    .promo .brand{display:flex;align-items:center;gap:13px}
    .promo .brand img{width:52px;height:52px;object-fit:contain;filter:drop-shadow(0 10px 16px rgba(35,73,137,.17))}
    .promo .brand strong{font-size:26px;letter-spacing:-.035em;font-weight:800}
    .promo h1{margin:14px 0 0;font-size:40px;line-height:1.02;letter-spacing:-.05em}
    .promo .subtitle{margin:11px 0 0;font-size:15px;line-height:1.42;color:#59667a;max-width:420px}
    .promo .chips{display:flex;flex-wrap:wrap;gap:7px;margin-top:17px}
    .promo .chip{display:inline-flex;align-items:center;min-height:28px;padding:0 12px;border-radius:999px;background:rgba(255,255,255,.8);border:1px solid rgba(255,255,255,.95);box-shadow:0 7px 20px -16px rgba(33,54,92,.5),inset 0 1px 0 rgba(255,255,255,.9);color:#4d5b70;font-size:11px;font-weight:670}
    .promo .chip.accent{background:rgba(232,241,255,.94);border-color:rgba(175,204,255,.65);color:#2458c1}
    .promo .window-stack{position:absolute;right:54px;top:46px;width:820px;height:468px}
    .promo .window{position:absolute;border-radius:20px;overflow:hidden;border:1px solid rgba(255,255,255,.9);box-shadow:0 1px 0 rgba(255,255,255,.8) inset,0 28px 60px -30px rgba(20,38,80,.5)}
    .promo .window .titlebar{height:29px;grid-template-columns:66px minmax(0,1fr) 66px;padding:0 11px}
    .promo .window .titlebar-label{font-size:9.5px}
    .promo .window .traffic i{width:8px;height:8px}
    .dark-promo{background:
      radial-gradient(58% 70% at 48% -20%,rgba(47,91,240,.28),rgba(47,91,240,0) 72%),
      radial-gradient(40% 52% at 8% 18%,rgba(41,198,161,.14),rgba(41,198,161,0) 70%),
      linear-gradient(180deg,#0b1018,#111a27);color:#f7f9fd}
    .dark-promo::before{background-image:radial-gradient(circle,rgba(228,237,255,.16) 1px,transparent 1.2px)}
  `;
}

function browserFrame({
  image,
  title,
  platform = 'chrome',
  width,
  top,
  viewportHeight,
  pan = 0,
  splitX = 0,
  asideX = 0,
  asidePan = 0,
  small = false,
  dark = false,
  style = '',
}) {
  const split = splitX ? Math.round((splitX / 1440) * width) : 0;
  const aside = asideX ? Math.round((asideX / 1440) * width) : 0;
  const asidePane =
    split && aside
      ? `<div class="pane aside" style="width:${width - aside}px;background-image:url('${image}');background-size:${width}px auto;background-position:-${aside}px ${asidePan}px"></div>`
      : '';
  const viewport = split
    ? `<div class="viewport split" style="height:${viewportHeight}px">
      <div class="pane side" style="width:${split}px;background-image:url('${image}');background-size:${width}px auto"></div>
      <div class="pane main" style="background-image:url('${image}');background-size:${width}px auto;background-position:-${split}px ${pan}px"></div>
      ${asidePane}
    </div>`
    : `<div class="viewport" style="height:${viewportHeight}px">
      <img src="${image}" style="--pan:${pan}px" alt="">
    </div>`;
  return `<div class="browser ${platform}${small ? ' small' : ''}${dark ? ' dark-browser' : ''}" style="top:${top}px;width:${width}px;${style}">
    <div class="titlebar">
      <div class="traffic"><i></i><i></i><i></i></div>
      <span class="titlebar-label">${escapeHtml(title)}</span>
      <span class="titlebar-right"><i class="secure-dot"></i>Local</span>
    </div>
    ${viewport}
  </div>`;
}

function renderStandardSlide({
  eyebrow,
  title,
  subtitle,
  image,
  titlebar,
  platform,
  dark = false,
  frameWidth = 1160,
  viewportHeight = 560,
  frameTop = 196,
  pan = 0,
  splitX = 0,
  asideX = 0,
  asidePan = 0,
}) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>${baseSlideStyles()}</style></head>
  <body><main class="slide ${dark ? 'dark ' : ''}${platform === 'edge' ? 'edge' : ''}">
    <div class="ambient one"></div><div class="ambient two"></div>
    <header class="lockup">
      <span class="eyebrow">${escapeHtml(eyebrow)}</span>
      <h1>${escapeHtml(title)}</h1>
      <p class="subtitle">${escapeHtml(subtitle)}</p>
    </header>
    ${browserFrame({
      image,
      title: titlebar,
      platform,
      width: frameWidth,
      top: frameTop,
      viewportHeight,
      pan,
      splitX,
      asideX,
      asidePan,
      dark,
    })}
  </main></body></html>`;
}

function renderDarkSlide({ eyebrow, title, subtitle, darkImage, lightImage, platform }) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>${baseSlideStyles()}
    .dark-window{position:absolute;z-index:4;transform:none;border-radius:24px;overflow:hidden;border:1px solid rgba(255,255,255,.14);box-shadow:0 1px 0 rgba(255,255,255,.1) inset,0 36px 90px -34px rgba(0,0,0,.95)}
    .dark-window .titlebar{height:32px;grid-template-columns:76px minmax(0,1fr) 76px}
    .dark-window .titlebar-label{font-size:10.5px}
    .front-window{position:absolute;z-index:6;transform:none;border-radius:24px;overflow:hidden;border:1px solid rgba(255,255,255,.9);box-shadow:0 2px 0 rgba(255,255,255,.8) inset,0 30px 80px -28px rgba(0,0,0,.72)}
    .front-window .titlebar{height:32px;grid-template-columns:76px minmax(0,1fr) 76px}
    .front-window .titlebar-label{font-size:10.5px}
    .dark-window .viewport,.front-window .viewport{overflow:hidden}
    .dark-window img,.front-window img{display:block;width:100%;height:auto}
  </style></head>
  <body><main class="slide dark ${platform === 'edge' ? 'edge' : ''}">
    <div class="ambient one"></div><div class="ambient two"></div>
    <header class="lockup" style="top:46px">
      <span class="eyebrow">${escapeHtml(eyebrow)}</span>
      <h1>${escapeHtml(title)}</h1>
      <p class="subtitle">${escapeHtml(subtitle)}</p>
    </header>
    <section class="browser dark-window" style="left:62px;top:209px;width:846px">
      <div class="titlebar"><div class="traffic"><i></i><i></i><i></i></div><span class="titlebar-label">${escapeHtml(platform === 'edge' ? 'BrowserPaw for Microsoft Edge — Dark overview' : 'BrowserPaw — Dark overview')}</span><span class="titlebar-right"><i class="secure-dot"></i>Local</span></div>
      <div class="viewport" style="height:472px"><img src="${darkImage}" alt=""></div>
    </section>
    <section class="browser front-window" style="left:459px;top:309px;width:761px">
      <div class="titlebar"><div class="traffic"><i></i><i></i><i></i></div><span class="titlebar-label">${escapeHtml(platform === 'edge' ? 'BrowserPaw for Microsoft Edge — Backup' : 'BrowserPaw — Backup & restore')}</span><span class="titlebar-right"><i class="secure-dot"></i>Local</span></div>
      <div class="viewport" style="height:376px"><img src="${lightImage}" alt=""></div>
    </section>
  </main></body></html>`;
}

function renderWelcomeSlide({ eyebrow, title, subtitle, image, platform, titlebar }) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>${baseSlideStyles()}
    .welcome-frame{position:absolute;z-index:4;left:50%;transform:translateX(-50%);top:194px;width:1120px;border-radius:25px;overflow:hidden;border:1px solid rgba(255,255,255,.92);box-shadow:0 2px 0 rgba(255,255,255,.8) inset,0 30px 70px -32px rgba(30,52,96,.46)}
    .welcome-frame .titlebar{height:33px}
    .welcome-frame .viewport{height:560px;overflow:hidden}
    .welcome-frame img{display:block;width:100%;height:auto;transform:translateY(-90px)}
  </style></head>
  <body><main class="slide ${platform === 'edge' ? 'edge' : ''}">
    <div class="ambient one"></div><div class="ambient two"></div>
    <header class="lockup" style="top:48px">
      <span class="eyebrow">${escapeHtml(eyebrow)}</span>
      <h1>${escapeHtml(title)}</h1>
      <p class="subtitle">${escapeHtml(subtitle)}</p>
    </header>
    <section class="welcome-frame">
      <div class="titlebar"><div class="traffic"><i></i><i></i><i></i></div><span class="titlebar-label">${escapeHtml(titlebar)}</span><span class="titlebar-right"><i class="secure-dot"></i>Connected</span></div>
      <div class="viewport"><img src="${image}" alt=""></div>
    </section>
  </main></body></html>`;
}

function renderPromoSmall({ platform, title, subtitle, icon }) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>${baseSlideStyles()}
    html,body{width:440px;height:280px}
    .promo{width:440px;height:280px;padding:34px 34px 30px}
    .promo::before{background-size:15px 15px;opacity:.45}
    .promo .brand img{width:58px;height:58px}
    .promo .brand strong{font-size:31px}
    .promo h1{font-size:34px;max-width:360px}
    .promo .subtitle{font-size:14px;max-width:330px}
    .promo .chips{margin-top:15px;gap:6px}
    .promo .chip{min-height:25px;padding:0 10px;font-size:10px}
    .brandmark{position:absolute;right:-26px;bottom:-38px;width:170px;height:170px;opacity:.08;transform:rotate(-8deg)}
  </style></head>
  <body><main class="promo ${platform === 'edge' ? 'edge' : ''}">
    <div class="brand"><img src="${icon}" alt=""><strong>BrowserPaw</strong></div>
    <h1>${escapeHtml(title)}</h1>
    <p class="subtitle">${escapeHtml(subtitle)}</p>
    <div class="chips"><span class="chip accent">No new browser</span><span class="chip">Any agent</span><span class="chip">Local-first</span></div>
    <img class="brandmark" src="${icon}" alt="">
  </main></body></html>`;
}

function renderPromoLarge({ platform, icon, lightImage, darkImage }) {
  const edge = platform === 'edge';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>${baseSlideStyles()}
    html,body{width:1400px;height:560px}
    .promo{width:1400px;height:560px}
    .promo .intro{position:absolute;left:74px;top:86px;width:470px;z-index:8}
    .promo .brand img{width:62px;height:62px}
    .promo .brand strong{font-size:33px}
    .promo h1{font-size:56px;max-width:430px;margin-top:22px}
    .promo .subtitle{font-size:17px;max-width:430px;margin-top:13px}
    .promo .chips{margin-top:21px}
    .promo .window-stack{right:46px;top:38px;width:844px;height:484px}
    .promo .window.light{left:108px;top:66px;z-index:2;width:710px}
    .promo .window.dark{left:0;top:0;z-index:1;width:670px}
    .promo .window .viewport{overflow:hidden}
    .promo .window.light .viewport{height:374px}
    .promo .window.dark .viewport{height:348px}
    .promo .window img{display:block;width:100%;height:auto}
    .promo .window.dark img{opacity:.97}
    .promo .orb{position:absolute;right:26px;bottom:22px;width:210px;height:210px;border-radius:999px;background:radial-gradient(circle,rgba(87,139,255,.23),rgba(87,139,255,0) 68%);filter:blur(20px)}
    .promo .badge{position:absolute;right:66px;top:41px;z-index:7;display:flex;align-items:center;gap:7px;height:29px;padding:0 12px;border-radius:999px;background:rgba(255,255,255,.9);border:1px solid rgba(255,255,255,.95);box-shadow:0 12px 30px -20px rgba(24,43,78,.55);font-size:10.5px;font-weight:700;color:#3e4b60}
    .promo .badge i{width:7px;height:7px;border-radius:99px;background:#2ec78d;box-shadow:0 0 0 4px rgba(46,199,141,.1)}
  </style></head>
  <body><main class="promo ${edge ? 'edge' : ''}">
    <div class="intro">
      <div class="brand"><img src="${icon}" alt=""><strong>BrowserPaw</strong></div>
      <h1>Any agent. Your real browser.</h1>
      <p class="subtitle">Let Claude Code, Codex, or any CLI agent drive the ${edge ? 'Edge' : 'Chrome'} you already use. No new browser, no data migration, no built-in agent.</p>
      <div class="chips"><span class="chip accent">${edge ? 'Microsoft Edge Add-on' : 'Chrome MV3'}</span><span class="chip">Vision fallback</span><span class="chip">Site marketplace</span></div>
    </div>
    <div class="window-stack">
      <div class="orb"></div>
      <section class="window dark" style="background:#111925">
        <div class="titlebar"><div class="traffic"><i></i><i></i><i></i></div><span class="titlebar-label">${edge ? 'BrowserPaw for Microsoft Edge — Dark overview' : 'BrowserPaw for Chrome — Dark overview'}</span><span class="titlebar-right"><i class="secure-dot"></i>Local</span></div>
        <div class="viewport"><img src="${darkImage}" alt=""></div>
      </section>
      <section class="window light" style="background:#fff">
        <div class="titlebar"><div class="traffic"><i></i><i></i><i></i></div><span class="titlebar-label">${edge ? 'BrowserPaw for Microsoft Edge — Overview' : 'BrowserPaw for Chrome — Overview'}</span><span class="titlebar-right"><i class="secure-dot"></i>Local</span></div>
        <div class="viewport"><img src="${lightImage}" alt=""></div>
      </section>
    </div>
    <div class="badge"><i></i>${edge ? 'Microsoft Edge Add-on' : 'Chrome Web Store'}</div>
  </main></body></html>`;
}

async function renderHtml(cdp, runRoot, name, html, width, height) {
  const target = await openTarget(cdp);
  const { page } = target;
  try {
    await page.send('Page.enable');
    await page.send('Runtime.enable');
    await setViewport(page, width, height);
    await page.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    const file = join(runRoot, `${name}.html`);
    await writeFile(file, html, 'utf8');
    const loaded = cdp.waitForEvent('Page.loadEventFired', target.sessionId, 20_000);
    await page.send('Page.navigate', { url: pathToFileURL(file).href });
    await loaded;
    await waitForDocument(page);
    await settle(page, 180);
    const result = await page.send('Page.captureScreenshot', {
      format: 'png',
      fromSurface: true,
      captureBeyondViewport: false,
    });
    return Buffer.from(result.data, 'base64');
  } finally {
    await closeTarget(cdp, target.targetId);
  }
}

async function renderCanvasPng(cdp, runRoot, name, expression) {
  const target = await openTarget(cdp);
  const { page } = target;
  try {
    await page.send('Page.enable');
    await page.send('Runtime.enable');
    await setViewport(page, 16, 16);
    const file = join(runRoot, `${name}.html`);
    await writeFile(file, '<!doctype html><html><body></body></html>', 'utf8');
    const loaded = cdp.waitForEvent('Page.loadEventFired', target.sessionId, 20_000);
    await page.send('Page.navigate', { url: pathToFileURL(file).href });
    await loaded;
    const dataUrl = await page.evaluate(expression);
    const match = /^data:image\/png;base64,(.+)$/.exec(String(dataUrl));
    if (!match) throw new Error(`Canvas did not return a PNG for ${name}`);
    return Buffer.from(match[1], 'base64');
  } finally {
    await closeTarget(cdp, target.targetId);
  }
}

function iconCanvasExpression(source, size, padding, tile) {
  return `(async () => {
    const source = ${JSON.stringify(source)};
    const image = new Image();
    image.src = source;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = ${size};
    canvas.height = ${size};
    const context = canvas.getContext('2d');
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    ${tile ? tileDrawingScript(size) : ''}
    const inner = ${size} - ${padding} * 2;
    context.drawImage(image, ${padding}, ${padding}, inner, inner);
    return canvas.toDataURL('image/png');
  })()`;
}

function tileDrawingScript(size) {
  const inset = Math.round(size * 0.052);
  const radius = Math.round(size * 0.225);
  return `
    const inset = ${inset};
    const tileSize = ${size} - inset * 2;
    const radius = ${radius};
    const gradient = context.createLinearGradient(inset, inset, inset + tileSize, inset + tileSize);
    gradient.addColorStop(0, '#ffffff');
    gradient.addColorStop(.6, '#f4f8ff');
    gradient.addColorStop(1, '#e8f0ff');
    context.save();
    context.shadowColor = 'rgba(39,76,146,.18)';
    context.shadowBlur = ${Math.round(size * 0.05)};
    context.shadowOffsetY = ${Math.round(size * 0.018)};
    context.beginPath();
    context.roundRect(inset, inset, tileSize, tileSize, radius);
    context.fillStyle = gradient;
    context.fill();
    context.restore();
    context.save();
    context.beginPath();
    context.roundRect(inset + .75, inset + .75, tileSize - 1.5, tileSize - 1.5, radius - .75);
    context.strokeStyle = 'rgba(70,108,178,.14)';
    context.lineWidth = 1.5;
    context.stroke();
    context.restore();
  `;
}

function pngMetadata(buffer) {
  const signature = '89504e470d0a1a0a';
  if (buffer.subarray(0, 8).toString('hex') !== signature) {
    throw new Error('Not a PNG file');
  }
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  const bitDepth = buffer[24];
  const colorType = buffer[25];
  const modes = { 0: 'L', 2: 'RGB', 3: 'P', 4: 'LA', 6: 'RGBA' };
  const mode = modes[colorType] ?? `CT${colorType}`;
  return {
    width,
    height,
    mode,
    hasAlpha: colorType === 4 || colorType === 6,
    bitDepth,
  };
}

async function writeAsset(targetPath, buffer) {
  await writeFile(targetPath, buffer);
}

async function assetEntry(path, expected) {
  const buffer = await readFile(path);
  const metadata = pngMetadata(buffer);
  if (metadata.width !== expected.width || metadata.height !== expected.height) {
    throw new Error(
      `${basename(path)} is ${metadata.width}x${metadata.height}, expected ${expected.width}x${expected.height}`,
    );
  }
  if (metadata.mode !== expected.mode) {
    throw new Error(`${basename(path)} is ${metadata.mode}, expected ${expected.mode}`);
  }
  return {
    file: basename(path),
    width: metadata.width,
    height: metadata.height,
    mode: metadata.mode,
    hasAlpha: metadata.hasAlpha,
    sizeBytes: buffer.length,
    bytes: buffer.length,
    sha256: createHash('sha256').update(buffer).digest('hex'),
  };
}

function reportEntries(entries) {
  return Promise.all(entries.map(([path, expected]) => assetEntry(path, expected)));
}

async function ensureReportLocation() {
  await mkdir(dirname(cwsReportPath), { recursive: true });
  await mkdir(cwsAssetsDir, { recursive: true });
  await mkdir(edgeAssetsDir, { recursive: true });
}

function assertNoChromeCopy(html, label) {
  if (/\bChrome\b/i.test(html)) throw new Error(`Edge composition contains Chrome copy: ${label}`);
}

async function writeJson(path, value) {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  await access(options.chrome);
  await ensureReportLocation();
  await mkdir(temporaryBase, { recursive: true });
  const runRoot = await mkdtemp(join(temporaryBase, 'store-assets-run-'));
  let chrome;
  let cdp;
  try {
    const manifest = JSON.parse(
      await readFile(join(options.extensionDir, 'manifest.json'), 'utf8'),
    );
    const extensionId = deriveExtensionId(manifest);
    const catalog = JSON.parse(await readFile(marketplaceCatalogPath, 'utf8'));
    const marketplace = buildMarketplaceState(catalog);
    const raw = {};
    chrome = await launchChrome(options, runRoot);
    cdp = await CdpClient.connect(chrome.version.webSocketDebuggerUrl);

    const rawSpecs = [
      {
        key: 'overviewLight',
        name: 'overview-light',
        theme: 'light',
        edge: false,
        hash: '#overview',
        width: 1440,
        height: 960,
        readyExpression: `document.querySelectorAll('.pulse-line, .pulse-bar').length > 0 && !document.querySelector('.activity-placeholder')`,
        afterReady: `(async () => {
          const primary = document.querySelector('[aria-label="Primary metric"].mini-segmented');
          const saved = Array.from(primary?.querySelectorAll('button') ?? []).find((button) => button.textContent?.trim() === 'Saved');
          saved?.click();
          const overlay = document.querySelector('[aria-label="Overlay"].mini-segmented');
          const compare = Array.from(overlay?.querySelectorAll('button') ?? []).find((button) => button.textContent?.trim() === 'Compare');
          compare?.click();
          await new Promise((resolve) => setTimeout(resolve, 80));
          const compareGroup = document.querySelector('[aria-label="Compare with"].mini-segmented');
          const commands = Array.from(compareGroup?.querySelectorAll('button') ?? []).find((button) => button.textContent?.trim() === 'Commands');
          commands?.click();
          await new Promise((resolve) => setTimeout(resolve, 80));
          return true;
        })()`,
        pauseMs: 900,
      },
      {
        key: 'overviewDark',
        name: 'overview-dark',
        theme: 'dark',
        edge: false,
        hash: '#overview',
        width: 1440,
        height: 960,
        readyExpression: `document.documentElement.dataset.theme === 'dark' && document.querySelectorAll('.pulse-line, .pulse-bar').length > 0 && !document.querySelector('.activity-placeholder')`,
        afterReady: `(async () => {
          const primary = document.querySelector('[aria-label="Primary metric"].mini-segmented');
          const saved = Array.from(primary?.querySelectorAll('button') ?? []).find((button) => button.textContent?.trim() === 'Saved');
          saved?.click();
          const overlay = document.querySelector('[aria-label="Overlay"].mini-segmented');
          const compare = Array.from(overlay?.querySelectorAll('button') ?? []).find((button) => button.textContent?.trim() === 'Compare');
          compare?.click();
          await new Promise((resolve) => setTimeout(resolve, 80));
          const compareGroup = document.querySelector('[aria-label="Compare with"].mini-segmented');
          const commands = Array.from(compareGroup?.querySelectorAll('button') ?? []).find((button) => button.textContent?.trim() === 'Commands');
          commands?.click();
          await new Promise((resolve) => setTimeout(resolve, 80));
          return true;
        })()`,
        pauseMs: 900,
      },
      {
        key: 'control',
        name: 'control-light',
        theme: 'light',
        edge: false,
        hash: '#agent-control-settings',
        width: 1580,
        height: 1080,
        readyExpression: `document.querySelectorAll('.host-chip').length >= 5 && document.querySelector('.toggle.on')`,
        pauseMs: 500,
      },
      {
        key: 'learning',
        name: 'learning-light',
        theme: 'light',
        edge: false,
        hash: '#learning',
        width: 1580,
        height: 1080,
        readyExpression: `document.querySelectorAll('.learning-site-row').length >= 4 && document.querySelector('.learning-metric strong')?.textContent?.includes('1428')`,
        pauseMs: 600,
      },
      {
        key: 'marketplace',
        name: 'marketplace-light',
        theme: 'light',
        edge: false,
        hash: '#marketplace',
        width: 1440,
        height: 960,
        readyExpression: `document.querySelectorAll('.plugin-card').length >= 21 && !document.querySelector('.marketplace-loading')`,
        afterReady: `(() => {
          const sort = Array.from(document.querySelectorAll('.sort-toggle'));
          if (sort.length && sort[0].getAttribute('aria-pressed') !== 'true') sort[0].click();
          return true;
        })()`,
        pauseMs: 700,
      },
      {
        key: 'backup',
        name: 'backup-light',
        theme: 'light',
        edge: false,
        hash: '#backup',
        width: 1440,
        height: 960,
        readyExpression: `document.querySelectorAll('.snapshot-manifest .manifest-item').length >= 4`,
        pauseMs: 500,
      },
      {
        key: 'welcome',
        name: 'welcome-light',
        theme: 'light',
        edge: false,
        hash: '',
        search: '?welcome=1',
        width: 1440,
        height: 960,
        viewportOnly: true,
        readyExpression: `document.querySelector('.welcome-screen') && document.querySelector('.welcome-state.online')`,
        pauseMs: 700,
      },
      {
        key: 'welcomeEdge',
        name: 'welcome-edge',
        theme: 'light',
        edge: true,
        hash: '',
        search: '?welcome=1',
        width: 1440,
        height: 960,
        viewportOnly: true,
        readyExpression: `document.querySelector('.welcome-screen') && document.querySelector('.welcome-state.online')`,
        pauseMs: 700,
      },
    ];

    for (const spec of rawSpecs) {
      const mock = createMockState(spec.theme, spec.edge, manifest.version);
      mock.marketplace = marketplace;
      const output = join(runRoot, `${spec.name}.png`);
      raw[spec.key] = await captureOptionsPage(cdp, extensionId, {
        ...spec,
        mock,
        output,
      });
      console.log(
        `[STORE-ASSETS] Captured ${spec.name} ${raw[spec.key].width}x${raw[spec.key].height}`,
      );
    }

    for (const key of [
      'overviewLight',
      'overviewDark',
      'control',
      'learning',
      'marketplace',
      'backup',
    ]) {
      const spec = rawSpecs.find((candidate) => candidate.key === key);
      if (!spec) throw new Error(`Missing base capture spec: ${key}`);
      const edgeKey = `edge${key.charAt(0).toUpperCase()}${key.slice(1)}`;
      const edgeSpec = {
        ...spec,
        key: edgeKey,
        name: `${spec.name}-edge`,
        edge: true,
      };
      const mock = createMockState(edgeSpec.theme, true, manifest.version);
      mock.marketplace = marketplace;
      const output = join(runRoot, `${edgeSpec.name}.png`);
      raw[edgeKey] = await captureOptionsPage(cdp, extensionId, {
        ...edgeSpec,
        mock,
        output,
      });
      console.log(
        `[STORE-ASSETS] Captured ${edgeSpec.name} ${raw[edgeKey].width}x${raw[edgeKey].height}`,
      );
    }

    const iconSource = await readFile(iconSourcePath);
    const iconData = dataUri(iconSource);
    const icon128 = await renderCanvasPng(
      cdp,
      runRoot,
      'icon-128',
      iconCanvasExpression(iconData, 128, 8, false),
    );
    const icon300 = await renderCanvasPng(
      cdp,
      runRoot,
      'icon-300',
      iconCanvasExpression(iconData, 300, 39, true),
    );
    const icon128Edge = await renderCanvasPng(
      cdp,
      runRoot,
      'icon-128-edge',
      iconCanvasExpression(iconData, 128, 7, true),
    );

    const [
      overviewLight,
      overviewDark,
      controlLight,
      learningLight,
      marketplaceLight,
      backupLight,
      welcomeLight,
      welcomeEdge,
      edgeOverviewLight,
      edgeOverviewDark,
      edgeControl,
      edgeLearning,
      edgeMarketplace,
      edgeBackup,
    ] = await Promise.all(
      [
        raw.overviewLight,
        raw.overviewDark,
        raw.control,
        raw.learning,
        raw.marketplace,
        raw.backup,
        raw.welcome,
        raw.welcomeEdge,
        raw.edgeOverviewLight,
        raw.edgeOverviewDark,
        raw.edgeControl,
        raw.edgeLearning,
        raw.edgeMarketplace,
        raw.edgeBackup,
      ].map((entry) => inlineImage(entry.path)),
    );
    const iconInline = dataUri(iconSource);

    const cwsScreens = {
      'screenshot-1-overview.png': renderStandardSlide({
        eyebrow: 'Any agent, your browser',
        title: 'Any agent. Your real browser.',
        subtitle:
          'Claude Code, Codex, Cursor or any CLI agent drives the browser you already use — logged in, with nothing new to install.',
        image: overviewLight,
        titlebar: 'BrowserPaw for Chrome — Overview',
        platform: 'chrome',
        frameTop: 188,
        viewportHeight: 572,
      }),
      'screenshot-2-control-policy.png': renderStandardSlide({
        eyebrow: 'Control & site policy',
        title: 'Your browser. Your boundaries.',
        subtitle: 'Pause instantly, scope agents by site, and keep every decision on your machine.',
        image: controlLight,
        titlebar: 'BrowserPaw for Chrome — Control & site policy',
        platform: 'chrome',
        frameTop: 186,
        viewportHeight: 576,
      }),
      'screenshot-3-learning.png': renderStandardSlide({
        eyebrow: 'Local self-learning',
        title: 'Gets faster every run.',
        subtitle:
          'Repeated clicks and CLI routines are learned on-device and become reusable workflows — no cloud, no built-in agent.',
        image: learningLight,
        titlebar: 'BrowserPaw for Chrome — Local self-learning',
        platform: 'chrome',
        frameTop: 186,
        viewportHeight: 576,
      }),
      'screenshot-4-marketplace.png': renderStandardSlide({
        eyebrow: 'Built-in marketplace',
        title: 'Popular sites, ready for your agent.',
        subtitle:
          'Install verified read-only recipes for GitHub, YouTube, Hacker News, MDN, arXiv and more — they run in your logged-in browser.',
        image: marketplaceLight,
        titlebar: 'BrowserPaw for Chrome — Marketplace',
        platform: 'chrome',
      }),
    };

    for (const [filename, html] of Object.entries(cwsScreens)) {
      await writeAsset(
        resolve(cwsAssetsDir, filename),
        await renderHtml(cdp, runRoot, `cws-${filename.replace('.png', '')}`, html, 1280, 800),
      );
      console.log(`[STORE-ASSETS] Rendered CWS ${filename}`);
    }

    const cwsDark = renderDarkSlide({
      eyebrow: 'Private by default',
      title: 'Private by default. Portable by design.',
      subtitle:
        'A native dark theme, secret-free backups, and host diagnostics that stay on your machine.',
      darkImage: overviewDark,
      lightImage: backupLight,
      platform: 'chrome',
    });
    await writeAsset(
      resolve(cwsAssetsDir, 'screenshot-5-dark-backup.png'),
      await renderHtml(cdp, runRoot, 'cws-screenshot-5-dark-backup', cwsDark, 1280, 800),
    );

    const cwsSmall = renderPromoSmall({
      platform: 'chrome',
      title: 'Any agent. Your real browser.',
      subtitle: 'Drive the Chrome you already use — no new browser, no built-in agent.',
      icon: iconInline,
    });
    await writeAsset(
      resolve(cwsAssetsDir, 'promo-small-440x280.png'),
      await renderHtml(cdp, runRoot, 'cws-promo-small', cwsSmall, 440, 280),
    );

    const cwsLarge = renderPromoLarge({
      platform: 'chrome',
      icon: iconInline,
      lightImage: overviewLight,
      darkImage: overviewDark,
    });
    await writeAsset(
      resolve(cwsAssetsDir, 'promo-marquee-1400x560.png'),
      await renderHtml(cdp, runRoot, 'cws-promo-large', cwsLarge, 1400, 560),
    );

    await writeAsset(resolve(cwsAssetsDir, 'store-icon-128x128.png'), icon128);
    await copyFile(iconSourcePath, resolve(cwsAssetsDir, 'store-icon-128x128-fullbleed.png'));
    for (const stale of staleCwsAssets) await rm(stale, { force: true });

    const edgeScreens = {
      'screenshot-1-overview.png': renderStandardSlide({
        eyebrow: 'Any agent, your browser',
        title: 'Any agent. Your real browser.',
        subtitle:
          'Claude Code, Codex, Cursor or any CLI agent drives the browser you already use — logged in, with nothing new to install.',
        image: edgeOverviewLight,
        titlebar: 'BrowserPaw for Microsoft Edge — Overview',
        platform: 'edge',
        frameTop: 188,
        viewportHeight: 572,
      }),
      'screenshot-2-control-policy.png': renderStandardSlide({
        eyebrow: 'Control & site policy',
        title: 'Your browser. Your boundaries.',
        subtitle: 'Pause instantly, scope agents by site, and keep every decision on your machine.',
        image: edgeControl,
        titlebar: 'BrowserPaw for Microsoft Edge — Control & site policy',
        platform: 'edge',
        frameTop: 186,
        viewportHeight: 576,
      }),
      'screenshot-3-learning.png': renderStandardSlide({
        eyebrow: 'Local self-learning',
        title: 'Gets faster every run.',
        subtitle:
          'Repeated clicks and CLI routines are learned on-device and become reusable workflows — no cloud, no built-in agent.',
        image: edgeLearning,
        titlebar: 'BrowserPaw for Microsoft Edge — Local self-learning',
        platform: 'edge',
        frameTop: 186,
        viewportHeight: 576,
      }),
      'screenshot-4-marketplace.png': renderStandardSlide({
        eyebrow: 'Built-in marketplace',
        title: 'Popular sites, ready for your agent.',
        subtitle:
          'Install verified read-only recipes for GitHub, YouTube, Hacker News, MDN, arXiv and more — they run in your logged-in browser.',
        image: edgeMarketplace,
        titlebar: 'BrowserPaw for Microsoft Edge — Marketplace',
        platform: 'edge',
      }),
    };
    for (const [filename, html] of Object.entries(edgeScreens)) {
      assertNoChromeCopy(html, filename);
      await writeAsset(
        resolve(edgeAssetsDir, filename),
        await renderHtml(cdp, runRoot, `edge-${filename.replace('.png', '')}`, html, 1280, 800),
      );
      console.log(`[STORE-ASSETS] Rendered Edge ${filename}`);
    }

    const edgeDark = renderDarkSlide({
      eyebrow: 'Private by default',
      title: 'Private by default. Portable by design.',
      subtitle:
        'A native dark theme, secret-free backups, and host diagnostics that stay on your machine.',
      darkImage: edgeOverviewDark,
      lightImage: edgeBackup,
      platform: 'edge',
    });
    assertNoChromeCopy(edgeDark, 'screenshot-5-dark-backup.png');
    await writeAsset(
      resolve(edgeAssetsDir, 'screenshot-5-dark-backup.png'),
      await renderHtml(cdp, runRoot, 'edge-screenshot-5-dark-backup', edgeDark, 1280, 800),
    );

    const edgeWelcome = renderWelcomeSlide({
      eyebrow: 'Guided setup',
      title: 'Install once. Every agent works.',
      subtitle:
        'Verify the local bridge, pin BrowserPaw, and pick a starter pack — no data migration.',
      image: welcomeEdge,
      platform: 'edge',
      titlebar: 'BrowserPaw for Microsoft Edge — Setup assistant',
    });
    assertNoChromeCopy(edgeWelcome, 'screenshot-6-welcome.png');
    await writeAsset(
      resolve(edgeAssetsDir, 'screenshot-6-welcome.png'),
      await renderHtml(cdp, runRoot, 'edge-screenshot-6-welcome', edgeWelcome, 1280, 800),
    );

    const edgeSmall = renderPromoSmall({
      platform: 'edge',
      title: 'Any agent. Your real browser.',
      subtitle: 'Drive the Edge you already use — no new browser, no built-in agent.',
      icon: iconInline,
    });
    assertNoChromeCopy(edgeSmall, 'promo-small-440x280.png');
    await writeAsset(
      resolve(edgeAssetsDir, 'promo-small-440x280.png'),
      await renderHtml(cdp, runRoot, 'edge-promo-small', edgeSmall, 440, 280),
    );

    const edgeLarge = renderPromoLarge({
      platform: 'edge',
      icon: iconInline,
      lightImage: edgeOverviewLight,
      darkImage: edgeOverviewDark,
    });
    assertNoChromeCopy(edgeLarge, 'promo-large-1400x560.png');
    await writeAsset(
      resolve(edgeAssetsDir, 'promo-large-1400x560.png'),
      await renderHtml(cdp, runRoot, 'edge-promo-large', edgeLarge, 1400, 560),
    );
    await writeAsset(resolve(edgeAssetsDir, 'store-icon-300x300.png'), icon300);
    await writeAsset(resolve(edgeAssetsDir, 'store-icon-128x128.png'), icon128Edge);

    await writeAsset(
      resolve(dshPluginDir, 'assets/preview-overview.png'),
      await readFile(resolve(cwsAssetsDir, 'screenshot-1-overview.png')),
    );
    await writeAsset(
      resolve(dshPluginDir, 'assets/preview-learning.png'),
      await readFile(resolve(cwsAssetsDir, 'screenshot-3-learning.png')),
    );
    await writeAsset(
      resolve(dshPluginDir, 'assets/preview-control.png'),
      await readFile(resolve(cwsAssetsDir, 'screenshot-2-control-policy.png')),
    );
    await writeFile(
      resolve(dshPluginDir, 'screenshots.json'),
      '["assets/preview-overview.png", "assets/preview-learning.png", "assets/preview-control.png"]\n',
      'utf8',
    );

    await mkdir(readmeImagesDir, { recursive: true });
    const readmeSlides = {
      'overview.png': renderStandardSlide({
        eyebrow: 'Any agent, your browser',
        title: 'Any agent. Your real browser.',
        subtitle:
          'Claude Code, Codex, Cursor or any CLI agent drives the browser you already use — logged in, with nothing new to install.',
        image: overviewLight,
        titlebar: 'BrowserPaw — Overview',
        platform: 'chrome',
        frameTop: 188,
        viewportHeight: 572,
      }),
      'hero-dark.png': renderStandardSlide({
        eyebrow: 'Any agent, your browser',
        title: 'Any agent. Your real browser.',
        subtitle:
          'Claude Code, Codex, Cursor or any CLI agent drives the browser you already use — logged in, with nothing new to install.',
        image: overviewDark,
        titlebar: 'BrowserPaw — Dark overview',
        platform: 'chrome',
        dark: true,
        frameTop: 188,
        viewportHeight: 572,
      }),
      'control-policy.png': renderStandardSlide({
        eyebrow: 'Control & site policy',
        title: 'Your browser. Your boundaries.',
        subtitle: 'Pause instantly, scope agents by site, and keep every decision on your machine.',
        image: controlLight,
        titlebar: 'BrowserPaw — Control & site policy',
        platform: 'chrome',
        frameTop: 186,
        viewportHeight: 576,
      }),
      'learning.png': renderStandardSlide({
        eyebrow: 'Local self-learning',
        title: 'Gets faster every run.',
        subtitle:
          'Repeated clicks and CLI routines are learned on-device and become reusable workflows — no cloud, no built-in agent.',
        image: learningLight,
        titlebar: 'BrowserPaw — Local self-learning',
        platform: 'chrome',
        frameTop: 186,
        viewportHeight: 576,
      }),
      'marketplace.png': renderStandardSlide({
        eyebrow: 'Built-in marketplace',
        title: 'Popular sites, ready for your agent.',
        subtitle:
          'Install verified read-only recipes for GitHub, YouTube, Hacker News, MDN, arXiv and more — they run in your logged-in browser.',
        image: marketplaceLight,
        titlebar: 'BrowserPaw — Marketplace',
        platform: 'chrome',
      }),
      'dark-backup.png': renderDarkSlide({
        eyebrow: 'Private by default',
        title: 'Private by default. Portable by design.',
        subtitle:
          'A native dark theme, secret-free backups, and host diagnostics that stay on your machine.',
        darkImage: overviewDark,
        lightImage: backupLight,
        platform: 'chrome',
      }),
      'welcome.png': renderWelcomeSlide({
        eyebrow: 'Guided setup',
        title: 'Install once. Every agent works.',
        subtitle:
          'Verify the local bridge, pin BrowserPaw, and pick a starter pack — no data migration.',
        image: welcomeLight,
        platform: 'chrome',
        titlebar: 'BrowserPaw — Setup assistant',
      }),
    };
    for (const [filename, html] of Object.entries(readmeSlides)) {
      const png = await renderHtml(
        cdp,
        runRoot,
        `readme-${filename.replace('.png', '')}`,
        html,
        1280,
        800,
      );
      await writeAsset(resolve(readmeImagesDir, filename), png);
      console.log(`[STORE-ASSETS] Rendered README ${filename}`);
    }
    await writeAsset(
      resolve(readmeImagesDir, 'hero-light.png'),
      await readFile(resolve(readmeImagesDir, 'overview.png')),
    );

    const cwsReport = await reportEntries([
      [resolve(cwsAssetsDir, 'store-icon-128x128.png'), { width: 128, height: 128, mode: 'RGBA' }],
      [
        resolve(cwsAssetsDir, 'store-icon-128x128-fullbleed.png'),
        { width: 128, height: 128, mode: 'RGBA' },
      ],
      [
        resolve(cwsAssetsDir, 'screenshot-1-overview.png'),
        { width: 1280, height: 800, mode: 'RGB' },
      ],
      [
        resolve(cwsAssetsDir, 'screenshot-2-control-policy.png'),
        { width: 1280, height: 800, mode: 'RGB' },
      ],
      [
        resolve(cwsAssetsDir, 'screenshot-3-learning.png'),
        { width: 1280, height: 800, mode: 'RGB' },
      ],
      [
        resolve(cwsAssetsDir, 'screenshot-4-marketplace.png'),
        { width: 1280, height: 800, mode: 'RGB' },
      ],
      [
        resolve(cwsAssetsDir, 'screenshot-5-dark-backup.png'),
        { width: 1280, height: 800, mode: 'RGB' },
      ],
      [resolve(cwsAssetsDir, 'promo-small-440x280.png'), { width: 440, height: 280, mode: 'RGB' }],
      [
        resolve(cwsAssetsDir, 'promo-marquee-1400x560.png'),
        { width: 1400, height: 560, mode: 'RGB' },
      ],
    ]);

    const edgeReport = await reportEntries([
      [
        resolve(edgeAssetsDir, 'screenshot-1-overview.png'),
        { width: 1280, height: 800, mode: 'RGB' },
      ],
      [
        resolve(edgeAssetsDir, 'screenshot-2-control-policy.png'),
        { width: 1280, height: 800, mode: 'RGB' },
      ],
      [
        resolve(edgeAssetsDir, 'screenshot-3-learning.png'),
        { width: 1280, height: 800, mode: 'RGB' },
      ],
      [
        resolve(edgeAssetsDir, 'screenshot-4-marketplace.png'),
        { width: 1280, height: 800, mode: 'RGB' },
      ],
      [
        resolve(edgeAssetsDir, 'screenshot-5-dark-backup.png'),
        { width: 1280, height: 800, mode: 'RGB' },
      ],
      [
        resolve(edgeAssetsDir, 'screenshot-6-welcome.png'),
        { width: 1280, height: 800, mode: 'RGB' },
      ],
      [resolve(edgeAssetsDir, 'promo-small-440x280.png'), { width: 440, height: 280, mode: 'RGB' }],
      [
        resolve(edgeAssetsDir, 'promo-large-1400x560.png'),
        { width: 1400, height: 560, mode: 'RGB' },
      ],
      [resolve(edgeAssetsDir, 'store-icon-300x300.png'), { width: 300, height: 300, mode: 'RGBA' }],
      [resolve(edgeAssetsDir, 'store-icon-128x128.png'), { width: 128, height: 128, mode: 'RGBA' }],
    ]);

    await writeJson(cwsReportPath, cwsReport);
    await writeJson(edgeReportPath, edgeReport);

    console.log('[STORE-ASSETS] Chrome Web Store assets complete.');
    for (const entry of cwsReport) {
      console.log(
        `[STORE-ASSETS] ${entry.file} ${entry.width}x${entry.height} ${entry.mode} ${entry.sizeBytes} bytes`,
      );
    }
    console.log('[STORE-ASSETS] Microsoft Edge Add-ons assets complete.');
    for (const entry of edgeReport) {
      console.log(
        `[STORE-ASSETS] ${entry.file} ${entry.width}x${entry.height} ${entry.mode} ${entry.sizeBytes} bytes`,
      );
    }
    console.log('[STORE-ASSETS] DSH previews and screenshots.json complete.');
  } finally {
    if (cdp) {
      try {
        await cdp.send('Browser.close');
      } catch {}
      cdp.close();
    }
    if (chrome?.child && !chrome.child.killed) {
      chrome.child.kill();
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
    if (!options.keepTemp) {
      await rm(runRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
    } else {
      console.log(`[STORE-ASSETS] Temporary profiles kept at ${runRoot}`);
    }
  }
}

main().catch((error) => {
  console.error(`[STORE-ASSETS-ERROR] ${error instanceof Error ? error.stack : error}`);
  process.exitCode = 1;
});
