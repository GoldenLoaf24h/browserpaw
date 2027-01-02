import assert from 'node:assert/strict';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, writeFile, mkdir, rm, cp } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { runChromeBenchmark, serveBenchmarkForm } from './chrome-benchmark.mjs';

const exec = promisify(execFile);
const chrome = process.env.BROWSERPAW_TEST_CHROME;
if (!chrome) throw new Error('Point BROWSERPAW_TEST_CHROME at Chrome for Testing.');
const benchmarkOnly = process.env.BROWSERPAW_TEST_BENCHMARK === 'only';
const benchmarkEnabled = benchmarkOnly || process.env.BROWSERPAW_TEST_BENCHMARK === '1';
let cli = resolve(process.env.BROWSERPAW_TEST_CLI ?? 'app/native-server/dist/v5/cli.cjs');
const output = resolve(process.env.BROWSERPAW_TEST_RECEIPTS ?? '.artifacts/cli-live');
await mkdir(output, { recursive: true });
const root = await mkdtemp(join(tmpdir(), 'browserpaw-v5-live-'));
const env = {
  ...process.env,
  BROWSERPAW_HOME: join(root, 'data'),
  BROWSERPAW_NO_UPDATE_CHECK: '1',
  HOME: root,
  TMPDIR: root,
  TEMP: root,
  TMP: root,
  APPDATA: join(root, 'AppData'),
  ...(process.platform === 'win32'
    ? { USERPROFILE: root, LOCALAPPDATA: join(root, 'LocalAppData') }
    : {}),
};
const productionHost = 'com.browserpaw.nativehost';
const registration = 'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\' + productionHost;
const report = { status: 'failed', checks: [], startedAt: new Date().toISOString() };

function digestArtifactMap(artifacts) {
  const lines = Object.keys(artifacts)
    .sort()
    .map((relPath) => `${relPath}:${artifacts[relPath]}`);
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

async function digestDirectory(dir) {
  const files = [];
  const walk = async (current) => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && entry.name !== 'browserpaw-build.json') {
        files.push(relative(dir, full).split('\\').join('/'));
      }
    }
  };
  await walk(dir);
  const hash = createHash('sha256');
  for (const relPath of files.sort()) {
    hash.update(`path:${relPath}\0`);
    hash.update(await readFile(join(dir, relPath)));
    hash.update('\0');
  }
  return { digest: hash.digest('hex'), fileCount: files.length };
}
let browser;
let registered = false;
let dispatched = 0;
let formSubmissions = 0;
let markDispatch;
const dispatchStarted = new Promise((resolve) => {
  markDispatch = resolve;
});
const fixture = createServer((request, response) => {
  response.setHeader('connection', 'close');
  if (request.url === '/dispatch-marker') {
    if (request.method === 'POST') {
      dispatched++;
      markDispatch();
    }
    return response.end('marked');
  }
  if (request.url === '/file') {
    response.writeHead(200, {
      'content-type': 'text/plain',
      'content-disposition': 'attachment; filename="fixture.txt"',
    });
    return response.end('browserpaw fixture download');
  }
  if (request.url === '/frame') {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    return response.end(
      '<label>Frame input <input id="inner"></label><nav><a href="/frame-link">Frame link</a></nav>',
    );
  }
  if (request.url?.split('?')[0] === '/debug-json') {
    response.setHeader('content-type', 'application/json');
    return response.end(JSON.stringify({ fixture: 'native-response' }));
  }
  if (/^\/(?:click|fill|wait)-network\?/.test(request.url)) {
    setTimeout(() => {
      response.writeHead(201, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      response.end('{"token":"fixture-body-value"}');
    }, 150);
    return;
  }
  if (request.url === '/recipe-target') {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    return response.end(
      '<!doctype html><meta charset="utf-8"><title>Recipe Target Page</title><h1>Recipe Target Heading</h1>',
    );
  }
  if (request.url === '/recipe-interactive') {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    return response.end(`<!doctype html><meta charset="utf-8"><title>Interactive Recipe</title>
      <label>Recipe name <input id="recipe-name"></label>
      <label>Recipe flavor <select id="recipe-flavor"><option>Vanilla</option><option>Mint</option></select></label>
      <button onclick="document.querySelector('output').textContent =
        document.querySelector('input').value + ' / ' + document.querySelector('select').value">Apply recipe</button>
      <output></output>`);
  }
  if (benchmarkEnabled && serveBenchmarkForm(request, response)) return;
  if (request.url === '/slow-destination') {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    setTimeout(() => {
      response.end(`<!doctype html><style>
        body { margin: 0; }
        h1 { margin: 0; height: 34px; }
        .controls { display: flex; align-items: center; height: 32px; }
        .mid-spacer { height: 174px; }
        .mid-input { display: block; box-sizing: border-box; height: 30px; }
        .spacer { height: calc(100vh - 398px); }
        textarea { display: block; box-sizing: border-box; height: 30px; }
        .mid-floating { position: fixed; inset: 220px 0 auto; height: 96px; background: white; }
        footer { position: fixed; inset: auto 0 48px; height: 100px; background: white; }
        .bottom-strip { position: fixed; inset: auto 0 0; height: 48px; background: #eee; }
      </style><main>
        <h1>Slow destination</h1>
        <div class="controls">
          <input id="destination" autofocus>
          <select><option value="chosen">Selected label</option><option value="other">Other label</option></select>
        </div>
        <div class="mid-spacer"></div><input id="mid-note" class="mid-input" aria-label="Mid-covered note">
        <div class="spacer"></div><textarea id="note" aria-label="Covered note"></textarea>
        <div style="height: 300px"></div>
      </main><div class="mid-floating">Mid floating panel</div><footer>Floating bar</footer><aside class="bottom-strip">Bottom strip</aside><div id="scrim" style="display:none;position:fixed;inset:0;background:rgba(0,0,0,0.45)"></div>`);
    }, 1050);
    return;
  }
  response.setHeader('content-type', 'text/html; charset=utf-8');
  if (request.url === '/' && request.method === 'POST') {
    formSubmissions++;
    return response.end(
      '<!doctype html><h1>Fixture form submitted</h1><a href="/slow-destination">Open slow destination</a>',
    );
  }
  response.end(`<!doctype html><meta charset="utf-8"><title>BrowserPaw test</title>
  <label>Public name<input id="name"></label>
  <section id="time-samples"><span id="appointment">12:30</span> <span id="countdown" role="timer">12:30</span></section>
  <div id="editor" role="textbox" aria-label="Editor" contenteditable="true">Empty draft</div>
  <button id="reveal" onclick="document.body.append('Dynamic result')">Reveal</button>
  <label>Choice<select id="choice"><option value="one">One</option><option value="two">Two</option></select></label>
  <label><input type="checkbox" id="updates"> Receive updates</label>
  <svg hidden><symbol id="pin-symbol"><title>Pin item</title><path d="M0 0H10V10H0Z"/></symbol></svg>
  <button id="pin" aria-pressed="false"><svg width="12" height="12"><use href="#pin-symbol"/></svg></button>
  <label>Colors<select id="colors" multiple><option value="blue">Blue</option><option value="red">Red</option></select></label>
  <label>Upload<input type="file" id="upload"></label><iframe src="/frame"></iframe>
  <p><button id="dialog" onclick="alert('fixture alert')">Alert fixture</button></p>
  <dialog id="notice" aria-label="Notice"><button onclick="this.parentElement.close()">Close</button></dialog>
  <p><a href="/file">Download fixture</a></p><nav><a href="/main-link">Main link</a></nav>
  <form method="post" action="/"><button type="submit">Submit fixture form</button></form>
  <label>Controlled choice<select id="controlled-choice"><option value="old">Old</option><option value="new">New</option></select></label>
  <script>
    globalThis.widgetEvents = [];
    globalThis.controlledChangeCount = 0;
    document.getElementById('controlled-choice').addEventListener('change', (event) => {
      controlledChangeCount++;
      const control = event.target;
      queueMicrotask(() => { control.value = 'old'; });
    });
    for (const type of ['input', 'change']) {
      document.addEventListener(type, (event) => {
        if (['choice', 'updates'].includes(event.target.id)) {
          widgetEvents.push(event.target.id + ':' + type);
        }
      });
    }
  </script>`);
});

function invokeCli(args) {
  const separator = args.indexOf('--');
  const jsonArgs =
    separator < 0
      ? [...args, '--json']
      : [...args.slice(0, separator), '--json', ...args.slice(separator)];
  return exec(process.execPath, [cli, ...jsonArgs], {
    env,
    timeout: 40000,
    maxBuffer: 8 * 1024 * 1024,
  });
}

async function run(label, args, expected = 0) {
  const expectedCodes = Array.isArray(expected) ? expected : [expected];
  let result;
  try {
    result = await invokeCli(args);
    assert.ok(expectedCodes.includes(0));
  } catch (error) {
    if (typeof error.stdout === 'string')
      await writeFile(join(output, label + '.json'), error.stdout);
    if (expectedCodes.includes(error.code) && typeof error.stdout === 'string') {
      report.checks.push(label);
      return JSON.parse(error.stdout);
    }
    throw new Error(`${label}: ${error.stdout || error.message}`);
  }
  await writeFile(join(output, label + '.json'), result.stdout);
  report.checks.push(label);
  const receipt = JSON.parse(result.stdout);
  assert.equal(receipt.ok, true);
  return receipt.data;
}

async function waitForHost(previousPid = 0) {
  const deadline = Date.now() + 16000;
  while (Date.now() < deadline && browser.exitCode === null) {
    const record = await readFile(join(env.BROWSERPAW_HOME, 'host.json'), 'utf8').then(
      JSON.parse,
      () => undefined,
    );
    if (record?.pid && record.pid !== previousPid) {
      const ready = await fetch('http://127.0.0.1:' + record.port + '/ping', {
        signal: AbortSignal.timeout(1000),
      }).then(
        (response) => response.ok,
        () => false,
      );
      if (ready) return record;
    }
    await delay(200);
  }
  throw new Error('Timed out waiting for the isolated Native Messaging host.');
}

async function loadExtension(child, path) {
  const send = child.stdio[3];
  const receive = child.stdio[4];
  let buffer = '';
  const replies = new Map();
  receive.setEncoding('utf8');
  receive.on('data', (chunk) => {
    buffer += chunk;
    let separator;
    while ((separator = buffer.indexOf('\0')) !== -1) {
      const message = JSON.parse(buffer.slice(0, separator));
      buffer = buffer.slice(separator + 1);
      replies.get(message.id)?.(message);
    }
  });
  let id = 0;
  const request = async (method, params, sessionId) => {
    const requestId = ++id;
    const reply = new Promise((resolve) => replies.set(requestId, resolve));
    send.write(
      JSON.stringify({
        id: requestId,
        method,
        params,
        ...(sessionId ? { sessionId } : {}),
      }) + '\0',
    );
    const result = await Promise.race([
      reply,
      delay(8000).then(() => {
        throw new Error(method + ' timed out');
      }),
    ]);
    replies.delete(requestId);
    if (result.error) throw new Error(result.error.message);
    return result.result;
  };
  const version = await request('Browser.getVersion');
  const installed = await request('Extensions.loadUnpacked', { path });
  return { version: version.product, extensionId: installed.id, request };
}

async function setPopupWindowMode(cdp, extensionId, mode) {
  const target = await cdp.request('Target.createTarget', {
    url: `chrome-extension://${extensionId}/popup.html`,
  });
  const attached = await cdp.request('Target.attachToTarget', {
    targetId: target.targetId,
    flatten: true,
  });
  const sessionId = attached.sessionId;
  try {
    await cdp.request('Runtime.enable', {}, sessionId);
    const findButton = `[...document.querySelectorAll('[aria-labelledby="window-mode"] button')]
      .find((item) => item.textContent.trim().toLowerCase() === ${JSON.stringify(mode)})`;
    const deadline = Date.now() + 8000;
    let found = false;
    while (Date.now() < deadline) {
      const result = await cdp.request(
        'Runtime.evaluate',
        {
          expression: `(() => {
            const button = ${findButton};
            if (!button || button.matches(':disabled')) return { found: false };
            button.click();
            return { found: true };
          })()`,
          returnByValue: true,
        },
        sessionId,
      );
      if (result.result?.value?.found) {
        found = true;
        break;
      }
      await delay(100);
    }
    assert.ok(found, `Popup Window Mode control was not available for ${mode}.`);
    const stored = await cdp.request(
      'Runtime.evaluate',
      {
        expression: `new Promise((resolve) => chrome.storage.local.get('agentWindowMode', resolve))`,
        awaitPromise: true,
        returnByValue: true,
      },
      sessionId,
    );
    assert.equal(stored.result?.value?.agentWindowMode, mode);
    const selected = await cdp.request(
      'Runtime.evaluate',
      {
        expression: `(${findButton})?.getAttribute('aria-pressed')`,
        returnByValue: true,
      },
      sessionId,
    );
    assert.equal(selected.result?.value, 'true');
  } finally {
    await cdp.request('Target.closeTarget', { targetId: target.targetId }).catch(() => {});
  }
}

async function verifyConnectionGuidance(cdp, extensionId, extensionVersion, hostPid) {
  const targets = [];
  try {
    for (const page of ['popup.html', 'options.html']) {
      const popup = page === 'popup.html';
      const route = popup ? page : page + '#agent-control-settings';
      const versionSelector = popup ? '.footer .version' : '.sidebar-brand small';
      const target = await cdp.request('Target.createTarget', {
        url: `chrome-extension://${extensionId}/${route}`,
      });
      const context = { targetId: target.targetId, page };
      targets.push(context);
      const { sessionId } = await cdp.request('Target.attachToTarget', {
        targetId: target.targetId,
        flatten: true,
      });
      context.sessionId = sessionId;
      await cdp.request('Runtime.enable', {}, sessionId);
      const deadline = Date.now() + 8000;
      let connected = false;
      while (Date.now() < deadline) {
        const result = await cdp.request(
          'Runtime.evaluate',
          {
            expression: `document.querySelector(${JSON.stringify(versionSelector)})?.textContent.trim() === ${JSON.stringify(
              `v${extensionVersion}`,
            )} && [...document.querySelectorAll('[role="status"]')].some((node) => node.textContent.trim() === 'Connected')`,
            returnByValue: true,
          },
          sessionId,
        );
        if (result.result?.value === true) {
          connected = true;
          break;
        }
        await delay(100);
      }
      assert.ok(connected, `${page} did not show the live connection and extension version.`);
      await cdp.request(
        'Runtime.evaluate',
        {
          expression: `globalThis.browserPawDisconnectEvidence = new Promise((resolve) => {
            const observer = new MutationObserver(() => {
              const main = document.querySelector('main');
              const text = main?.innerText || '';
              if (!text.includes('The BrowserPaw Native Host disconnected.')) return;
              clearTimeout(timeout);
              observer.disconnect();
              resolve(text);
            });
            const timeout = setTimeout(() => {
              observer.disconnect();
              resolve('');
            }, 6000);
            observer.observe(document.querySelector('main'), {
              childList: true,
              characterData: true,
              subtree: true,
            });
          }); void 0`,
        },
        sessionId,
      );
    }
    process.kill(hostPid);
    for (const { sessionId, page } of targets) {
      const result = await cdp.request(
        'Runtime.evaluate',
        {
          expression: 'globalThis.browserPawDisconnectEvidence',
          awaitPromise: true,
          returnByValue: true,
        },
        sessionId,
      );
      assert.match(result.result?.value || '', /Offline[\s\S]*browserpaw doctor --fix/, page);
      report.checks.push(`${page}-disconnect-guidance`);
    }
  } finally {
    for (const { targetId } of targets) {
      await cdp.request('Target.closeTarget', { targetId }).catch(() => {});
    }
  }
}

try {
  if (!process.env.BROWSERPAW_TEST_CLI) {
    execFileSync(process.execPath, [resolve('app/native-server/scripts/pack-assets.cjs')], {
      stdio: 'inherit',
    });
  } else if (!existsSync(join(dirname(cli), 'extension', 'manifest.json'))) {
    throw new Error(
      `Missing packaged extension under ${join(dirname(cli), 'extension')}. Run node app/native-server/scripts/pack-assets.cjs or pass a packed CLI.`,
    );
  }
  const sourceExtensionDir = join(dirname(cli), 'extension');
  const sourceProvenancePath = join(sourceExtensionDir, 'browserpaw-build.json');
  assert.ok(
    existsSync(sourceProvenancePath),
    `Packed CLI must include extension provenance at ${sourceProvenancePath}`,
  );
  const sourceProvenance = JSON.parse(await readFile(sourceProvenancePath, 'utf8'));
  report.sourceBuildId = sourceProvenance.buildId;
  report.sourceArtifactDigest = digestArtifactMap(sourceProvenance.artifacts || {});
  if (process.platform === 'win32') {
    const testHost = 'com.browserpaw.fixture_' + randomUUID().replaceAll('-', '');
    const portProbe = createServer();
    portProbe.listen(0, '127.0.0.1');
    await once(portProbe, 'listening');
    const testPort = portProbe.address().port;
    await new Promise((resolve) => portProbe.close(resolve));
    const isolated = join(root, 'package');
    await cp(dirname(cli), isolated, { recursive: true });
    cli = join(isolated, 'cli.cjs');
    for (const [file, defaultPort] of [
      [cli, /\bDEFAULT_SERVER_PORT\s*=\s*12307\b/],
      [join(isolated, 'host.cjs'), /\bDEFAULT_SERVER_PORT\s*=\s*12307\b/],
      [join(isolated, 'extension', 'background.js'), /\bDEFAULT_PORT\s*:\s*12307\b/],
    ]) {
      const source = await readFile(file, 'utf8');
      assert.match(source, defaultPort, `Missing default port in test bundle: ${file}`);
      await writeFile(
        file,
        source
          .replaceAll(productionHost, testHost)
          .replace(defaultPort, (assignment) => assignment.replace('12307', String(testPort))),
      );
    }
    const isolatedExtension = join(isolated, 'extension');
    const identityHash = createHash('sha256')
      .update(`${sourceProvenance.identityHash}:${testHost}:${testPort}`)
      .digest('hex');
    const buildId = `paw-${identityHash.slice(0, 12)}`;
    const engineVersion = `inpage-${identityHash.slice(0, 16)}`;
    const originalEngineVersion = `inpage-${sourceProvenance.identityHash.slice(0, 16)}`;
    const artifacts = { ...sourceProvenance.artifacts };
    for (const relativePath of Object.keys(artifacts).filter((path) => path.endsWith('.js'))) {
      const file = join(isolatedExtension, relativePath);
      const previousText = await readFile(file, 'utf8');
      const nextText = previousText
        .replaceAll(sourceProvenance.buildId, buildId)
        .replaceAll(originalEngineVersion, engineVersion);
      if (nextText !== previousText) await writeFile(file, nextText);
      artifacts[relativePath] = createHash('sha256').update(nextText).digest('hex');
    }
    await writeFile(
      join(isolatedExtension, 'browserpaw-build.json'),
      JSON.stringify({ ...sourceProvenance, identityHash, buildId, artifacts }, null, 2) + '\n',
    );
    report.isolatedBuildId = buildId;
    env.BROWSERPAW_PORT = String(testPort);
    report.isolatedHostName = testHost;
    report.isolatedPort = testPort;
    // Hash the whole isolated bundle (CLI, host, background, skill, recipes) so
    // the variant digest covers every rewritten or copied test byte, not just
    // the extension folder.
    const isolatedVariant = await digestDirectory(isolated);
    report.isolatedVariantDigest = isolatedVariant.digest;
    report.isolatedVariantFileCount = isolatedVariant.fileCount;
    report.isolatedRewriteApplied = true;
  } else {
    report.isolatedVariantDigest = report.sourceArtifactDigest;
    report.isolatedRewriteApplied = false;
  }
  registered = true;
  const setup = await run('setup', ['setup']);
  assert.equal(setup.skillScope, 'user');
  assert.ok(setup.skillPath.endsWith(join('.agents', 'skills', 'browserpaw')));
  const build = JSON.parse(await readFile(join(setup.extension, 'browserpaw-build.json'), 'utf8'));
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const url = 'http://127.0.0.1:' + fixture.address().port;
  await mkdir(join(root, 'profile', 'Default'), { recursive: true });
  await mkdir(join(root, 'downloads'));
  if (process.platform === 'win32') {
    await mkdir(join(root, 'LocalAppData'), { recursive: true });
  } else {
    const linuxHosts = join(root, '.config', 'google-chrome', 'NativeMessagingHosts');
    const macHosts = join(
      root,
      'Library',
      'Application Support',
      'Google',
      'Chrome',
      'NativeMessagingHosts',
    );
    const sourceHosts = existsSync(linuxHosts) ? linuxHosts : macHosts;
    await cp(sourceHosts, join(root, 'profile', 'NativeMessagingHosts'), { recursive: true });
  }
  await writeFile(
    join(root, 'profile', 'Default', 'Preferences'),
    JSON.stringify({
      download: { default_directory: join(root, 'downloads'), prompt_for_download: false },
      intl: { accept_languages: 'en-US,en' },
    }),
  );
  browser = spawn(
    chrome,
    [
      '--user-data-dir=' + join(root, 'profile'),
      '--remote-debugging-pipe',
      '--lang=en-US',
      '--no-sandbox',
      '--enable-unsafe-extension-debugging',
      '--no-first-run',
      '--no-default-browser-check',
      '--enable-logging',
      '--log-file=' + join(root, 'chrome.log'),
      url + '/borrowed',
    ],
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], env, windowsHide: true },
  );
  browser.on('error', (error) => {
    report.browserError = error.message;
  });
  const loaded = await loadExtension(browser, setup.extension);
  assert.equal(loaded.extensionId, setup.extensionId);
  const firstHost = await waitForHost();
  report.chromeVersion = loaded.version;
  const status = await run('status', ['status']);
  assert.equal(status.pid, firstHost.pid);
  assert.equal(status.extension.buildId, build.buildId);
  const strictStatus = await run('status-build-verified', [
    'status',
    '--extension-dir',
    setup.extension,
    '--strict-build',
  ]);
  assert.equal(strictStatus.buildComparison, 'match');
  report.buildId = status.extension.buildId;
  report.extensionVersion = status.extension.manifestVersion;
  if (benchmarkOnly) report.mode = 'benchmark';
  if (benchmarkEnabled)
    await runChromeBenchmark(url, invokeCli, report, join(env.BROWSERPAW_HOME, 'out'));
  if (!benchmarkOnly) await runAcceptance({ url, loaded, setup, build, firstHost });
  report.status = 'passed';
} finally {
  await teardown();
}

async function runAcceptance({ url, loaded, setup, build, firstHost }) {
  const settingsUrl = `chrome-extension://${setup.extensionId}/options.html#agent-control-settings`;
  const { targetId: settingsTarget } = await loaded.request('Target.createTarget', {
    url: settingsUrl,
  });
  try {
    const { sessionId } = await loaded.request('Target.attachToTarget', {
      targetId: settingsTarget,
      flatten: true,
    });
    await loaded.request('Runtime.enable', {}, sessionId);
    const settings = async (expression) => {
      const response = await loaded.request(
        'Runtime.evaluate',
        {
          expression,
          awaitPromise: true,
          returnByValue: true,
        },
        sessionId,
      );
      assert.ok(!response.exceptionDetails, response.exceptionDetails?.exception?.description);
      return response.result.value;
    };
    const deadline = Date.now() + 8000;
    let ready = false;
    while (Date.now() < deadline && !ready) {
      try {
        ready = await settings(
          `location.href === ${JSON.stringify(settingsUrl)} && document.readyState === 'complete'`,
        );
      } catch (error) {
        if (!/execution context/i.test(error.message)) throw error;
      }
      if (!ready) await delay(100);
    }
    assert.ok(ready, 'The Options page did not load.');
    const management = await settings(`(async () => {
      const request = (action) => chrome.runtime.sendMessage({
        type: 'management_operation',
        payload: { action },
      });
      const [insights, marketplace] = await Promise.all([
        request('get_insights'),
        request('marketplace_list'),
      ]);
      return {
        insights: insights?.ok && typeof insights.data?.totalCommands === 'number',
        marketplace: marketplace?.ok && marketplace.data?.plugins?.some(
          (plugin) => plugin.id === 'hackernews-top-stories',
        ),
      };
    })()`);
    assert.equal(management.insights, true, 'Options did not receive Native Host insights.');
    assert.equal(management.marketplace, true, 'Options did not receive the marketplace catalog.');
    report.checks.push('options-native-management');

    const captureUi = async (file, full = false) => {
      if (process.env.BROWSERPAW_TEST_UI_SCREENSHOTS !== '1') return;
      const { data } = await loaded.request(
        'Page.captureScreenshot',
        { format: 'png', captureBeyondViewport: full },
        sessionId,
      );
      await writeFile(join(output, file), Buffer.from(data, 'base64'));
    };
    if (process.env.BROWSERPAW_TEST_UI_SCREENSHOTS === '1') {
      await settings("document.querySelector('.sidebar-nav button').click()");
      await delay(490);
      await captureUi('overview.png', true);
      await settings("document.querySelectorAll('.sidebar-nav button')[2].click()");
      await delay(520);
      await captureUi('marketplace.png');
      await settings("document.querySelectorAll('.sidebar-nav button')[3].click()");
      await delay(490);
      await captureUi('backup.png');
      await settings("document.querySelectorAll('.sidebar-nav button')[4].click()");
      await delay(520);
      await captureUi('diagnostics.png');
      await settings(
        "(async () => { await chrome.storage.local.set({ themePreference: 'dark' }); document.querySelectorAll('.sidebar-nav button')[0].click(); })()",
      );
      await delay(520);
      await captureUi('overview-dark.png', true);
      await settings(
        "(async () => { await chrome.storage.local.set({ themePreference: 'auto' }); document.querySelectorAll('.sidebar-nav button')[1].click(); })()",
      );
      await delay(490);
    }
    await loaded.request(
      'Emulation.setEmulatedMedia',
      {
        features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
      },
      sessionId,
    );
    await settings("document.querySelector('.header-actions button').click()");
    await delay(550);
    assert.equal(
      await settings(
        "getComputedStyle(document.querySelector('.welcome-field')).backgroundImage !== 'none'",
      ),
      true,
      'First-run guide must render its dot field.',
    );
    await captureUi('welcome.png');
    if (process.env.BROWSERPAW_TEST_UI_SCREENSHOTS === '1') {
      await settings("document.querySelector('.welcome-next').click()");
      await delay(420);
      await settings("document.querySelector('.welcome-next').click()");
      await delay(460);
      await captureUi('welcome-step3.png');
      await settings("document.querySelector('.welcome-quiet').click()");
      await delay(420);
      await settings("document.querySelector('.welcome-quiet').click()");
      await delay(420);
    }
    const dotField = await settings(`(async () => {
      const field = document.querySelector('.welcome-field');
      const toggle = document.querySelector('.welcome-motion-toggle');
      const canvas = field.querySelector('canvas');
      const moving = async () => {
        await new Promise(requestAnimationFrame);
        const before = canvas.toDataURL();
        await new Promise(resolve => setTimeout(resolve, 180));
        await new Promise(requestAnimationFrame);
        return before !== canvas.toDataURL();
      };
      const running = field.dataset.paused === 'false' && await moving();
      toggle.click();
      await new Promise(requestAnimationFrame);
      const paused = toggle.getAttribute('aria-pressed') === 'true' && !(await moving());
      toggle.click();
      await new Promise(requestAnimationFrame);
      const resumed = toggle.getAttribute('aria-pressed') === 'false' && await moving();
      return { running, paused, resumed };
    })()`);
    assert.deepEqual(dotField, { running: true, paused: true, resumed: true });
    const guide = await settings(`(async () => {
      const heading = () => document.querySelector('.welcome-scene:not(.wizard-leave-active) h2');
      const first = heading().textContent;
      document.querySelector('.welcome-next').click();
      await new Promise(requestAnimationFrame);
      const forward = document.querySelector('.welcome-scenes').dataset.direction;
      const second = heading().textContent;
      document.querySelector('.welcome-quiet').click();
      await new Promise(requestAnimationFrame);
      return {
        first, second, forward,
        backward: document.querySelector('.welcome-scenes').dataset.direction,
        returned: heading().textContent === first,
      };
    })()`);
    assert.equal(guide.forward, 'forward');
    assert.notEqual(guide.first, guide.second);
    assert.equal(guide.backward, 'backward');
    assert.equal(guide.returned, true);
    await loaded.request(
      'Emulation.setEmulatedMedia',
      {
        features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
      },
      sessionId,
    );
    const reducedMotion = await settings(`(async () => {
      const deadline = performance.now() + 1000;
      while (document.querySelector('.welcome-motion-toggle') && performance.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const canvas = document.querySelector('.welcome-field canvas');
      const before = canvas.toDataURL();
      await new Promise(resolve => setTimeout(resolve, 180));
      const scenes = document.querySelector('.welcome-scenes');
      return {
        still: before === canvas.toDataURL(),
        toggleHidden: !document.querySelector('.welcome-motion-toggle'),
        travel: getComputedStyle(scenes).getPropertyValue('--step-travel').trim(),
      };
    })()`);
    assert.deepEqual(reducedMotion, { still: true, toggleHidden: true, travel: '0px' });
    await loaded.request('Emulation.setEmulatedMedia', { features: [] }, sessionId);
    await settings("document.querySelector('.welcome-close').click()");
    report.checks.push('options-setup-bidirectional-and-reduced-motion');

    const readPause =
      "(await chrome.storage.local.get('agentPausePersistent')).agentPausePersistent";
    await settings(`(async () => {
      for (let attempt = 0; attempt < 70; attempt++) {
        const button = document.querySelector('#persistent-pause-toggle');
        if (button && !button.matches(':disabled')) { button.click(); break; }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      for (let attempt = 0; attempt < 25; attempt++) {
        const button = document.querySelector('#persistent-pause-toggle');
        if (${readPause} === true && button && !button.matches(':disabled')) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error('Persistent pause was not saved');
    })()`);
    const paused = await run('persistent-pause-blocks-tools', ['tabs'], 1);
    assert.match(paused.error.message, /paused/i);
    await settings(`(async () => {
      const button = document.querySelector('#persistent-pause-toggle');
      if (!button || button.matches(':disabled')) throw new Error('Persistent pause button unavailable');
      button.click();
      for (let attempt = 0; attempt < 25; attempt++) {
        if (${readPause} === false && !button.matches(':disabled')) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error('Persistent pause was not cleared');
    })()`);
    const popupUrl = `chrome-extension://${setup.extensionId}/popup.html`;
    const { targetId: popupTarget } = await loaded.request('Target.createTarget', {
      url: popupUrl,
    });
    try {
      const { sessionId: popupSession } = await loaded.request('Target.attachToTarget', {
        targetId: popupTarget,
        flatten: true,
      });
      await loaded.request('Runtime.enable', {}, popupSession);
      const popupEval = async (expression) => {
        const response = await loaded.request(
          'Runtime.evaluate',
          { expression, awaitPromise: true, returnByValue: true },
          popupSession,
        );
        assert.ok(!response.exceptionDetails, response.exceptionDetails?.exception?.description);
        return response.result.value;
      };
      for (let attempt = 0; attempt < 40; attempt++) {
        const readyPopup = await popupEval(
          "Boolean(document.querySelector('.controls .switch') && !document.querySelector('.controls').disabled)",
        );
        if (readyPopup) break;
        await delay(50);
      }
      await popupEval(`(async () => {
        document.querySelectorAll('[aria-labelledby="cursor-mode"] button')[1].click();
        await new Promise((r) => setTimeout(r, 40));
        document.querySelectorAll('[aria-labelledby="window-mode"] button')[1].click();
        await new Promise((r) => setTimeout(r, 40));
        document.querySelector('.controls .switch').click();
      })()`);
      const syncedToOptions = await settings(`(async () => {
        for (let attempt = 0; attempt < 30; attempt++) {
          const cursor = document.querySelector('.control-visual-grid .segmented:not(.two) .segment-label')?.dataset.position;
          const win = document.querySelector('.control-visual-grid .segmented.two .segment-label')?.dataset.position;
          const control = document.querySelector('#agent-control-toggle')?.getAttribute('aria-checked');
          if (cursor === 'auto' && win === 'window' && control === 'false') {
            return { cursor, win, control };
          }
          await new Promise((r) => setTimeout(r, 50));
        }
        return {
          cursor: document.querySelector('.control-visual-grid .segmented:not(.two) .segment-label')?.dataset.position,
          win: document.querySelector('.control-visual-grid .segmented.two .segment-label')?.dataset.position,
          control: document.querySelector('#agent-control-toggle')?.getAttribute('aria-checked'),
        };
      })()`);
      assert.deepEqual(syncedToOptions, { cursor: 'auto', win: 'window', control: 'false' });
      await settings(`(async () => {
        document.querySelectorAll('.control-visual-grid .segmented:not(.two) button')[2].click();
        document.querySelectorAll('.control-visual-grid .segmented.two button')[0].click();
        document.querySelector('#agent-control-toggle').click();
      })()`);
      const syncedToPopup = await popupEval(`(async () => {
        for (let attempt = 0; attempt < 30; attempt++) {
          const cursor = document.querySelector('[aria-labelledby="cursor-mode"] .indicator')?.classList.contains('always');
          const win = document.querySelector('[aria-labelledby="window-mode"] .indicator')?.classList.contains('tab');
          const control = document.querySelector('.controls .switch')?.getAttribute('aria-checked');
          if (cursor && win && control === 'true') return { cursor, win, control };
          await new Promise((r) => setTimeout(r, 50));
        }
        return {
          cursor: document.querySelector('[aria-labelledby="cursor-mode"] .indicator')?.classList.contains('always'),
          win: document.querySelector('[aria-labelledby="window-mode"] .indicator')?.classList.contains('tab'),
          control: document.querySelector('.controls .switch')?.getAttribute('aria-checked'),
        };
      })()`);
      assert.deepEqual(syncedToPopup, { cursor: true, win: true, control: 'true' });
      report.checks.push('options-popup-live-sync');
    } finally {
      await loaded.request('Target.closeTarget', { targetId: popupTarget }).catch(() => {});
    }
    const menus = await settings(`(async () => {
      const toggle = document.querySelector('[aria-controls="site-policy-drawer"]');
      if (toggle.getAttribute('aria-expanded') === 'false') toggle.click();
      await new Promise(requestAnimationFrame);
      const mode = document.querySelector('#site-policy-mode');
      const list = document.getElementById(mode.getAttribute('aria-controls'));
      mode.focus();
      const key = (key) => mode.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
      const opacityDuration = () => {
        const style = getComputedStyle(list);
        const index = style.transitionProperty.split(', ').indexOf('opacity');
        const durations = style.transitionDuration.split(', ');
        return index < 0 ? null : durations[index % durations.length];
      };
      key('ArrowDown');
      await new Promise(requestAnimationFrame);
      const opened = mode.getAttribute('aria-expanded') === 'true' && !list.inert;
      const openDuration = opacityDuration();
      key('Escape');
      await new Promise(requestAnimationFrame);
      const escaped = list.inert && document.activeElement === mode;
      const closeDuration = opacityDuration();
      key('End');
      await new Promise(requestAnimationFrame);
      const secondOptionFocused = mode.getAttribute('aria-activedescendant') === list.lastElementChild.id;
      key('Enter');
      await new Promise(requestAnimationFrame);
      return { opened, escaped, openDuration, closeDuration, secondOptionFocused,
        selected: list.lastElementChild.getAttribute('aria-selected') === 'true' };
    })()`);
    assert.ok(menus.opened && menus.escaped && menus.secondOptionFocused && menus.selected);
    assert.equal(menus.openDuration, '0.25s');
    assert.equal(menus.closeDuration, '0.15s');
    await settings("document.querySelector('#site-policy-mode').click()");
    await delay(490);
    await captureUi('settings.png');
    await settings(`(async () => {
      const mode = document.querySelector('#site-policy-mode');
      mode.click();
      const host = document.querySelector('#site-policy .host-chip-builder input');
      host.value = '127.0.0.1';
      host.dispatchEvent(new Event('input', { bubbles: true }));
      host.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      await Promise.resolve();
      const submit = document.querySelector('#site-policy button[type="submit"]');
      submit.click();
      for (let attempt = 0; attempt < 25; attempt++) {
        const { agentSitePolicy } = await chrome.storage.local.get('agentSitePolicy');
        if (agentSitePolicy?.mode === 'allowlist' && agentSitePolicy.hosts.includes('127.0.0.1') &&
          !submit.matches(':disabled')) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error('Site policy was not saved');
    })()`);
    report.checks.push('options-select-keyboard-and-motion');
    const denied = await run('extension-site-policy-blocks-open', ['open', 'http://localhost/'], 1);
    assert.equal(denied.error.code, 'site_policy_blocked');
    assert.equal(denied.data.requestDispatched, false);
    await settings(`(async () => {
      const button = document.querySelector('#site-policy-clear');
      if (!button || button.matches(':disabled')) throw new Error('Site policy clear button unavailable');
      button.click();
      for (let attempt = 0; attempt < 25; attempt++) {
        if (!(await chrome.storage.local.get('agentSitePolicy')).agentSitePolicy) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error('Site policy was not cleared');
    })()`);
  } finally {
    await loaded.request('Target.closeTarget', { targetId: settingsTarget }).catch(() => {});
  }
  const { targetInfos } = await loaded.request('Target.getTargets');
  const welcomeUrl = `chrome-extension://${setup.extensionId}/options.html?welcome=1`;
  for (const info of targetInfos || []) {
    if (info.type === 'page' && info.url === welcomeUrl) {
      report.checks.push('welcome-auto-opened');
      await loaded.request('Target.closeTarget', { targetId: info.targetId }).catch(() => {});
    }
  }
  const windowModeBefore = await run('doctor-before-window-mode', ['doctor']);
  const windowModeWasEnabled = windowModeBefore.host.extension.checks.some(
    (check) => check.name === 'Window Isolation Mode' && /Mode: window/.test(check.detail),
  );
  await setPopupWindowMode(loaded, setup.extensionId, 'window');
  report.windowMode = 'window';
  const windowMode = await run('doctor-window-mode', ['doctor']);
  assert.ok(
    windowMode.host.extension.checks.some(
      (check) => check.name === 'Window Isolation Mode' && /Mode: window/.test(check.detail),
    ),
    'Popup Window Mode must be visible to the extension doctor.',
  );
  let before;
  let external;
  for (let attempt = 0; attempt < 20; attempt++) {
    before = await run('initial-tabs', ['tabs']);
    external = before.windows
      .flatMap((window) => window.tabs)
      .find((tab) => tab.url === url + '/borrowed');
    if (external?.tabId) break;
    report.checks.pop();
    await delay(250);
  }
  assert.ok(external?.tabId, 'Missing the Chrome-started fixture tab.');
  const borrowedWindowId = before.windows.find((window) =>
    window.tabs.some((tab) => tab.tabId === external.tabId),
  )?.windowId;
  assert.ok(borrowedWindowId, 'Missing the Chrome-started fixture window.');
  const scopedTask = await run('task-domain-start', [
    'task',
    'start',
    'Domain-scoped fixture',
    '--allow-domain',
    '127.0.0.1',
    '--deny-domain',
    'excluded.invalid',
  ]);
  const domainContext = ['--task', scopedTask.task.id];
  const blockedOpen = await run(
    'task-domain-open-blocked',
    ['open', 'https://excluded.invalid/', ...domainContext],
    1,
  );
  assert.equal(blockedOpen.error.code, 'domain_policy_blocked');
  assert.equal(blockedOpen.data.dispatched, false);
  await run('task-domain-open-allowed', ['open', url + '/recipe-target', ...domainContext]);
  const blockedNavigation = await run(
    'task-domain-navigation-blocked',
    ['nav', 'https://excluded.invalid/', ...domainContext],
    1,
  );
  assert.equal(blockedNavigation.error.code, 'domain_policy_blocked');
  const scopedPage = await run('task-domain-observe', ['observe', ...domainContext]);
  assert.equal(scopedPage.tabUrl, url + '/recipe-target');
  const scopedEval = await run('eval-structured-read', [
    'eval',
    '({ title: document.title, items: [1, 2] })',
    ...domainContext,
  ]);
  assert.deepEqual(scopedEval.resultValue, { title: 'Recipe Target Page', items: [1, 2] });
  assert.equal(scopedEval.urlChanged, false);
  assert.equal(scopedEval.chainedSnapshot, undefined);
  const evalNavigation = await run('eval-task-same-origin-navigation', [
    'eval',
    '(() => { setTimeout(() => location.assign("/eval-target"), 25); return "scheduled"; })()',
    '--allow-navigation',
    ...domainContext,
  ]);
  assert.equal(evalNavigation.navigation?.status, 'committed');
  assert.equal(evalNavigation.currentUrl, url + '/eval-target');
  assert.equal(evalNavigation.urlChanged, true);
  const afterEvalNavigation = await run('eval-after-task-renewal', [
    'eval',
    'location.pathname',
    ...domainContext,
  ]);
  assert.equal(afterEvalNavigation.result, '/eval-target');
  const effect = await run('eval-observe-visible-effects', [
    'eval',
    `(() => {
      document.body.insertAdjacentHTML('afterbegin', '<label for="proxy-choice"><span>Proxy choice</span></label><input id="proxy-choice" type="checkbox" style="opacity:0">');
      const choice = document.getElementById('proxy-choice');
      globalThis.proxyEvents = [];
      for (const name of ['input', 'change']) choice.addEventListener(name, () => proxyEvents.push(name));
      return 'created';
    })()`,
    '--observe',
    ...domainContext,
  ]);
  assert.equal(effect.result, 'created');
  assert.equal(effect.urlChanged, false);
  assert.ok(effect.chainedSnapshot?.deltaSummary.added > 0);
  await run('click-associated-label', ['click', 'css:#proxy-choice', ...domainContext]);
  await run('fill-associated-label', ['fill', 'css:#proxy-choice', 'false', ...domainContext]);
  const proxyState = await run('verify-associated-label-events', [
    'eval',
    '({ checked: document.getElementById("proxy-choice").checked, events: proxyEvents })',
    ...domainContext,
  ]);
  assert.deepEqual(proxyState.resultValue, {
    checked: false,
    events: ['input', 'change', 'input', 'change'],
  });
  await run('mount-observation-assets', [
    'eval',
    `(() => {
      const list = document.createElement('section');
      list.id = 'asset-observation';
      const image = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><!--' + 'hidden-payload'.repeat(400) + '--></svg>');
      for (const title of ['Asset one', 'Asset two']) {
        const button = document.createElement('button');
        button.textContent = title;
        button.style.cssText = 'width: 80px; height: 80px; background-image: url("' + image + '")';
        list.append(button);
      }
      document.body.prepend(list);
      return 'mounted';
    })()`,
    ...domainContext,
  ]);
  const assetScope = ['observe', '--scope', '#asset-observation button', '--max', '1'];
  const firstAssets = await run('observe-first-asset-page', [...assetScope, ...domainContext]);
  assert.equal(firstAssets.hasMore, true);
  assert.equal(firstAssets.nextCursor, 1);
  assert.equal(firstAssets.assetsCount, 2);
  assert.equal(firstAssets.assets[0].srcKind, 'data-uri');
  assert.doesNotMatch(JSON.stringify(firstAssets.assets), /hidden-payload/);
  const nextAssets = await run('observe-next-asset-page', [
    ...assetScope,
    '--cursor',
    String(firstAssets.nextCursor),
    ...domainContext,
  ]);
  assert.match(nextAssets.treeString, /Asset two/);
  assert.equal(nextAssets.hasMore, false);
  await run(
    'eval-navigation-requires-adoption',
    ['eval', 'location.assign("/eval-pending"); "scheduled"', ...domainContext],
    [0, 4],
  );
  const pendingEval = await run(
    'eval-blocked-on-pending-document',
    ['eval', 'location.pathname', ...domainContext],
    1,
  );
  assert.match(pendingEval.error.message, /resume.*--adopt/);
  const adoptedEval = await run('eval-adopt-and-observe', [
    'task',
    'resume',
    '--adopt',
    '--observe',
    ...domainContext,
  ]);
  assert.equal(adoptedEval.observation?.status, 'observed');
  assert.equal(adoptedEval.observation.data?.tabUrl, url + '/eval-pending');
  await run('task-domain-finish', ['task', 'finish', ...domainContext]);
  const start = await run('task-start', ['task', 'start', 'CLI acceptance']);
  const taskId = start.task.id;
  const task = (label, args, code) => run(label, [...args, '--task', taskId], code);
  const opened = await task('task-open', ['open', url]);
  assert.notEqual(
    opened.windowId,
    borrowedWindowId,
    'Window mode must create a separate OS window.',
  );
  const windowTaskId = opened.task.id;
  const history = await run('history-search', ['history', 'search', url, '--since', '1h']);
  assert.ok(history.items.some((item) => item.url?.startsWith(url)));
  const top = await run('history-top', ['history', 'top', '--since', '1h']);
  assert.ok(top.domains.some((item) => item.domain === '127.0.0.1' && item.visits > 0));
  const folder = await run('bookmark-mkdir', ['bookmark', 'mkdir', 'BrowserPaw E2E']);
  const added = await run('bookmark-add', [
    'bookmark',
    'add',
    url,
    '--title',
    'BrowserPaw E2E link',
    '--folder',
    folder.id,
  ]);
  await run('bookmark-add-duplicate', ['bookmark', 'add', url, '--folder', folder.id]);
  const duplicates = await run('bookmark-dedupe-preview', [
    'bookmark',
    'dedupe',
    '--folder',
    folder.id,
  ]);
  assert.equal(duplicates.groups.length, 1);
  const deduped = await run('bookmark-dedupe-apply', [
    'bookmark',
    'dedupe',
    '--folder',
    folder.id,
    '--apply',
  ]);
  assert.equal(deduped.removed.length, 1);
  assert.equal(duplicates.groups[0].keep, added.bookmark.id);
  const subfolder = await run('bookmark-subfolder', [
    'bookmark',
    'mkdir',
    'Archive',
    '--folder',
    folder.id,
  ]);
  await run('bookmark-move', ['bookmark', 'mv', added.bookmark.id, '--folder', subfolder.id]);
  await run('bookmark-rename', [
    'bookmark',
    'rename',
    added.bookmark.id,
    'BrowserPaw E2E archived',
  ]);
  const found = await run('bookmark-search', ['bookmark', 'search', 'BrowserPaw E2E archived']);
  assert.equal(found.items[0].parentId, subfolder.id);
  const exported = await run('bookmark-export', [
    'bookmark',
    'export',
    '--out',
    join(root, 'bookmarks.html'),
    '--folder',
    folder.id,
    '--format',
    'html',
  ]);
  assert.match(
    await readFile(exported.outputPath, 'utf8'),
    /NETSCAPE-Bookmark-file-1[\s\S]*BrowserPaw E2E archived/,
  );
  await run('bookmark-cleanup', ['bookmark', 'rm', folder.id, '--recursive']);
  await task('storage-set', ['storage', 'set', 'browserpaw-fixture', 'ready']);
  const stored = await task('storage-get', ['storage', 'get', 'browserpaw-fixture']);
  assert.equal(stored.value, 'ready');
  await task('storage-rm', ['storage', 'rm', 'browserpaw-fixture']);
  await run('cookie-set', [
    'cookies',
    'set',
    url,
    'browserpaw_fixture',
    'ready',
    '--expires',
    '7d',
  ]);
  const cookies = await run('cookies-list', ['cookies', 'list', '--url', url]);
  const cookie = cookies.items.find((item) => item.name === 'browserpaw_fixture');
  assert.ok(cookie && !Object.hasOwn(cookie, 'value'));
  assert.ok(
    typeof cookie.expirationDate === 'number' &&
      cookie.expirationDate > Date.now() / 1000 + 6 * 86400,
    'cookies set --expires 7d must set a future expiration timestamp.',
  );
  await run('cookie-rm', ['cookies', 'rm', url, 'browserpaw_fixture']);
  const tabsByTitle = await run('tabs-search', ['tabs', 'BrowserPaw test', '--limit', '10']);
  assert.ok(tabsByTitle.tabs.some((item) => item.tabId === opened.tabId));
  const tabsByContent = await run('tabs-content-search', ['tabs', 'Public name', '--content']);
  assert.ok(tabsByContent.tabs.some((item) => item.tabId === opened.tabId && item.snippet));
  const separate = await run('window-open', ['window', 'open', url + '/window', '--background']);
  assert.ok(separate.tabId && separate.windowId && separate.created);
  const windowList = await run('window-list', ['window', 'list']);
  assert.ok(windowList.windows.some((item) => item.windowId === separate.windowId));
  const grouped = await run('group-create', [
    'group',
    'create',
    String(separate.tabId),
    '--title',
    'Fixture',
  ]);
  await run('group-list', ['group', 'list', '--window', String(separate.windowId)]);
  await run('group-ungroup', ['group', 'ungroup', String(separate.tabId)]);
  assert.ok(grouped.group.id);
  assert.equal(grouped.group.windowId, separate.windowId);
  await run('window-close', ['window', 'close', String(separate.windowId)]);
  const links = await task('text-links', ['text', '--links']);
  assert.ok(links.links.some((link) => link.url === url + '/file'));
  const scrolled = await task('scroll-until', ['scroll', '--selector', '#reveal', '--max', '2']);
  assert.equal(scrolled.found, true);
  const metrics = await task('performance-metrics', ['perf', 'metrics']);
  assert.ok(metrics.metrics && Object.keys(metrics.metrics).length > 0);
  await task('perf-trace-start', ['perf', 'trace', 'start']);
  await task('perf-trace-activity', ['eval', 'document.title']);
  const trace = await task('perf-trace-stop', [
    'perf',
    'trace',
    'stop',
    '--out',
    join(root, 'trace.json'),
  ]);
  assert.ok(JSON.parse(await readFile(trace.outputPath, 'utf8')));
  await task('perf-trace-timed-start', ['perf', 'trace', 'start', '--duration', '200']);
  await delay(1500);
  await task('perf-trace-timed-analyze', ['perf', 'trace', 'analyze']);
  const timedTrace = await task('perf-trace-timed-export', [
    'perf',
    'trace',
    'stop',
    '--out',
    join(root, 'timed-trace.json'),
  ]);
  const traceBytes = await readFile(timedTrace.outputPath);
  assert.equal(timedTrace.file.bytes, traceBytes.byteLength);
  assert.ok(Array.isArray(JSON.parse(traceBytes).traceEvents));
  await task('network-body-start', ['network', 'start', '--bodies', '--filter', '/debug-json']);
  await task('network-body-request', ['eval', 'fetch("/debug-json").then(r => r.json())']);
  await delay(400);
  const captured = await task('network-body-list', ['network', 'list', '--status', '200']);
  const request = captured.requests.find((entry) => entry.url === url + '/debug-json');
  assert.ok(request, 'Expected a captured fixture response.');
  const responseBody = await task('network-body-export', [
    'network',
    'show',
    String(request.id),
    '--out',
    join(root, 'response.json'),
  ]);
  const responseBodyBytes = await readFile(responseBody.outputPath);
  assert.equal(JSON.parse(responseBodyBytes).fixture, 'native-response');
  assert.equal(responseBody.file.bytes, responseBodyBytes.byteLength);
  await task('network-body-stop', ['network', 'stop']);
  await task('mount-network-controls', [
    'eval',
    `(() => {
      const fixture = document.createElement('section');
      fixture.id = 'network-controls';
      const button = document.createElement('button');
      button.id = 'click-network';
      button.textContent = 'Send fixture request';
      button.onclick = () => void fetch('/click-network?token=fixture-query-value');
      const input = document.createElement('input');
      input.id = 'fill-network';
      input.addEventListener('input', () => {
        if (input.value === 'network sample') void fetch('/fill-network?token=fixture-query-value');
      });
      fixture.append(button, input);
      document.body.prepend(fixture);
    })()`,
  ]);
  for (const action of ['click', 'fill']) {
    const result = await task(`${action}-network-settle`, [
      action,
      `css:#${action}-network`,
      ...(action === 'fill' ? ['network sample'] : []),
      '--wait-network',
      '--network-timeout',
      '2000',
      '--capture-network',
    ]);
    assert.equal(result.networkSettled, true);
    assert.equal(result.networkResult.url, `${url}/${action}-network`);
    assert.equal(result.networkResult.status, 201);
    assert.equal(result.networkResult.metadataOnly, true);
    assert.equal(result.networkResult.data, null);
  }
  await task('schedule-network-response', [
    'eval',
    `(() => {
      const send = () => void fetch('/wait-network?token=fixture-query-value');
      globalThis.fixtureResponseTimer = setInterval(send, 250);
      setTimeout(() => clearInterval(globalThis.fixtureResponseTimer), 5000);
    })()`,
  ]);
  const responseWait = await task('wait-for-network-response', [
    'wait',
    '--response',
    '/wait-network[?]/',
    '--status',
    '201',
    '--timeout',
    '5000',
  ]);
  assert.equal(responseWait.url, url + '/wait-network');
  assert.equal(responseWait.status, 201);
  assert.ok(responseWait.timingMs >= 0);
  await task('unmount-network-controls', [
    'eval',
    'clearInterval(globalThis.fixtureResponseTimer); document.querySelector("#network-controls").remove()',
  ]);
  await task('emulate-viewport', ['emulate', '--viewport', '420x700']);
  const viewport = await task('emulate-read-width', ['eval', 'innerWidth']);
  assert.equal(Number(viewport.result), 420);
  await task('emulate-reset', ['emulate', 'reset']);
  const pdf = await task('print-pdf', ['pdf', '--out', join(root, 'page.pdf')]);
  assert.equal((await readFile(pdf.outputPath)).subarray(0, 4).toString(), '%PDF');
  const ownedTabId = opened.task.currentTabId;
  const timeScope = ['--scope', '#time-samples > span'];
  const timeBaseline = await task('observe-time-baseline', ['observe', ...timeScope, '--delta']);
  assert.match(timeBaseline.treeString, /#appointment/);
  assert.match(timeBaseline.treeString, /#countdown/);
  await task('update-time-samples', [
    'eval',
    'document.querySelectorAll("#time-samples > span").forEach(el => el.textContent = "12:29")',
  ]);
  const timeDelta = await task('observe-time-delta', ['observe', ...timeScope, '--delta']);
  assert.equal(timeDelta.isDelta, true);
  assert.deepEqual(
    timeDelta.modified.map((element) => [element.attributes?.id, element.text]),
    [['appointment', '12:29']],
  );
  let observed = await task('observe', ['observe']);
  assert.match(observed.treeString, /"Pin item".*#pin.*pressed=false/);
  const lookup = (label) => {
    const rows = observed.treeString.split('\n').filter((line) => line.includes(label));
    const match = rows.map((line) => /^\s*\[(\d+)\]/.exec(line)).find(Boolean);
    assert.ok(match, `Missing ref for ${label}`);
    return match[1];
  };
  await task('fill-label', ['fill', 'label:Public name', '示例']);
  await task('fill-rich', ['fill', 'css:#editor', 'Line one\n第二行']);
  await task('select', ['select', 'css:#choice', 'two']);
  await task('fill-checkbox', ['fill', 'css:#updates', 'true']);
  await task('fill-checkbox-repeat', ['fill', 'css:#updates', 'true']);
  const widgetEvents = await task('verify-widget-events', ['eval', 'widgetEvents']);
  assert.deepEqual(widgetEvents.resultValue, [
    'choice:input',
    'choice:change',
    'updates:input',
    'updates:change',
  ]);
  assert.deepEqual(JSON.parse(widgetEvents.result), widgetEvents.resultValue);
  const controlled = await task(
    'select-controlled-rollback',
    ['select', 'css:#controlled-choice', 'new'],
    4,
  );
  assert.equal(controlled.outcome, 'unknown');
  assert.equal(controlled.error.retry, false);
  const controlledState = await task('verify-controlled-select-once', [
    'eval',
    '({value: document.getElementById("controlled-choice").value, changes: controlledChangeCount})',
  ]);
  assert.deepEqual(controlledState.resultValue, { value: 'old', changes: 1 });
  await task('show-fixture-overlay', ['eval', 'document.querySelector("#notice").showModal()']);
  const dismissed = await task('dismiss-fixture-overlay', ['dismiss', '--max', '1']);
  assert.equal(dismissed.dismissedCount, 1);
  const dismissAgain = await task('dismiss-closed-fixture-overlay', ['dismiss', '--max', '1']);
  assert.equal(dismissAgain.dismissedCount, 0);
  observed = await task('observe-colors', ['observe']);
  await task('multi-select', ['select', lookup('#colors'), 'blue', 'red']);
  await task('click-ref', ['click', lookup('Reveal')]);
  await task('wait', ['wait', '--text', 'Dynamic result']);
  const values = await task('verify-form', [
    'eval',
    '({name:document.querySelector("#name").value, editor:document.querySelector("#editor").innerText, choice:document.querySelector("#choice").value})',
  ]);
  assert.match(JSON.stringify(values), /示例/);
  assert.match(JSON.stringify(values), /第二行/);
  assert.equal(JSON.parse(values.result).choice, 'two');
  assert.equal(values.resultValue.choice, 'two');
  const frame = await task('frame-inventory', [
    'eval',
    'document.querySelector("iframe").contentDocument.querySelector("#inner").id',
  ]);
  assert.match(JSON.stringify(frame), /inner/);
  observed = await task('frame-observe', ['observe']);
  const frameId = /Frame input[^\n]*frame="(\d+)"/.exec(observed.treeString)?.[1];
  assert.ok(frameId, 'Missing child frame identity.');
  const frameLinks = await task('frame-text-links', [
    'text',
    'css:body',
    '--links',
    '--frame',
    frameId,
  ]);
  assert.deepEqual(
    frameLinks.links.map((link) => link.text),
    ['Frame link'],
    'Frame-scoped link extraction must not fall back to the main document.',
  );
  await assert.rejects(
    exec(
      process.execPath,
      [
        cli,
        'text',
        'css:#missing-link-root',
        '--links',
        '--frame',
        frameId,
        '--task',
        taskId,
        '--json',
      ],
      { env, timeout: 40000, maxBuffer: 8 * 1024 * 1024 },
    ),
    'A missing frame-scoped link target must fail instead of returning main-document links.',
  );
  await task('frame-fill', [
    'fill',
    lookup('Frame input'),
    '--frame',
    frameId,
    'Child frame',
  ]);
  const frameValue = await task('frame-verify', [
    'eval',
    'document.querySelector("iframe").contentDocument.querySelector("#inner").value',
  ]);
  assert.match(JSON.stringify(frameValue), /Child frame/);
  const upload = join(root, 'upload.txt');
  await writeFile(upload, 'fixture upload');
  await task('upload', ['upload', 'css:#upload', upload]);
  const uploaded = await task('verify-upload', [
    'eval',
    'document.querySelector("#upload").files[0].name',
  ]);
  assert.match(JSON.stringify(uploaded), /upload.txt/);
  await task('network-start', ['network', 'start', '--bodies']);
  await task('fetch', ['fetch', url + '/debug-json']);
  await task('fetch-diagnostic-secret', ['fetch', url + '/debug-json?token=fixture-query-value']);
  await delay(250);
  await task('network-stop', ['network', 'stop']);
  const retainedNetwork = await task('network-list-after-stop', [
    'network',
    'list',
    '--status',
    '200',
  ]);
  const retainedRequest = retainedNetwork.requests.find(
    (request) => request.url === url + '/debug-json',
  );
  assert.ok(retainedRequest, 'network stop must retain captured requests for network list.');
  assert.ok(retainedNetwork.requests.some(({ url }) => /token=.*redacted/.test(url)));
  assert.doesNotMatch(JSON.stringify(retainedNetwork), /fixture-query-value/);
  const retainedBody = await task('network-show-after-stop', [
    'network',
    'show',
    String(retainedRequest.id),
    '--out',
    join(root, 'retained-response.json'),
  ]);
  assert.equal(
    JSON.parse(await readFile(retainedBody.outputPath, 'utf8')).fixture,
    'native-response',
  );
  await task('network-clear-after-stop', ['network', 'clear']);
  await task('console', ['console']);
  const batch = join(root, 'batch.json');
  await writeFile(
    batch,
    JSON.stringify([
      ['fill', 'css:#name', 'Batch changed'],
      ['text', 'css:#reveal'],
    ]),
  );
  await task('batch', ['batch', batch]);
  const recipe = join(root, 'recipe.json');
  await writeFile(
    recipe,
    JSON.stringify({
      id: 'test-fixture',
      name: 'Fixture Reveal Reader',
      description: 'Read reveal button text from the local test fixture',
      keywords: ['fixture', 'reveal'],
      steps: [['text', 'css:#reveal']],
    }),
  );
  await run('recipe-save', ['recipe', 'save', recipe]);
  await task('recipe-validate', ['recipe', 'validate', 'test-fixture']);
  const foundRecipe = await run('recipe-find', ['recipe', 'find', 'reveal']);
  assert.equal(foundRecipe.matches[0].id, 'test-fixture');
  const syncedSkill = await readFile(join(setup.skillPath, 'SKILL.md'), 'utf8');
  assert.match(syncedSkill, /browserpaw recipe find <query>/);
  assert.doesNotMatch(syncedSkill, /test-fixture/);
  await task('recipe-run', ['recipe', 'run', 'test-fixture']);
  await run('recipe-patch-stale', [
    'recipe',
    'patch',
    'test-fixture',
    '--step',
    '0',
    '--',
    'wait',
    'css:#missing-recipe-target',
    '--timeout',
    '200',
  ]);
  const staleRecipe = await task(
    'recipe-validate-stale',
    ['recipe', 'validate', 'test-fixture'],
    1,
  );
  assert.equal(staleRecipe.data.failedStepIndex, 0);
  await task('recipe-run-after-failed-repair', ['recipe', 'run', 'test-fixture']);
  await run('recipe-patch-repair', [
    'recipe',
    'patch',
    'test-fixture',
    '--step',
    '0',
    '--',
    'text',
    'css:#name',
  ]);
  await task('recipe-validate-repair', ['recipe', 'validate', 'test-fixture']);
  await run('recipe-remove', ['recipe', 'rm', 'test-fixture']);
  const clearedSkill = await readFile(join(setup.skillPath, 'SKILL.md'), 'utf8');
  assert.doesNotMatch(clearedSkill, /test-fixture/);
  const screenshot = join(output, `screenshot-${build.buildId}.png`);
  const position = await task('coordinate-target', [
    'eval',
    '({x:document.querySelector("#reveal").getBoundingClientRect().left+5,y:document.querySelector("#reveal").getBoundingClientRect().top+5})',
  ]);
  const image = await task('screenshot', ['screenshot', '--out', screenshot]);
  const png = await readFile(screenshot);
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.equal(image.format, 'png');
  assert.ok(image.captureId);
  const point = JSON.parse(position.result);
  const x = Math.round((point.x - image.originX) * image.scaleFactor);
  const y = Math.round((point.y - image.originY) * image.scaleFactor);
  await task('coordinate-click', ['click', `@${x},${y}`, '--capture', image.captureId]);
  observed = await task('observe-download', ['observe']);
  const scoped = await task('download-scoped', ['download', lookup('Download fixture')]);
  assert.equal(scoped.browserCompleted, true);
  assert.ok(scoped.download.guid);
  const downloaded = await task('download-file', [
    'download',
    '--url',
    url + '/file',
    '--out',
    join(output, build.buildId),
  ]);
  assert.equal(await readFile(downloaded.filePath, 'utf8'), 'browserpaw fixture download');
  await task('task-borrow', ['task', 'borrow', String(external.tabId)]);
  const borrowed = ['--tab', String(external.tabId)];
  const repeatBorrow = await task('task-borrow-again', ['task', 'borrow', String(external.tabId)]);
  assert.equal(repeatBorrow.task.pages.filter((page) => page.tabId === external.tabId).length, 1);
  const beforeBorrowedNav = await run('tabs-before-borrowed-nav', ['tabs']);
  const fixtureTab = ({ windows }) =>
    windows.flatMap(({ tabs }) => tabs).find(({ tabId }) => tabId === external.tabId);
  assert.equal(fixtureTab(beforeBorrowedNav)?.active, true);
  const borrowedNav = await task('nav-active-borrowed-tab', [
    'nav',
    url + '/borrowed-next',
    ...borrowed,
  ]);
  assert.equal(borrowedNav.tabId, external.tabId);
  const afterBorrowedNav = await run('tabs-after-borrowed-nav', ['tabs']);
  const tabIds = ({ windows }) =>
    windows.flatMap(({ tabs }) => tabs.map(({ tabId }) => tabId)).sort();
  assert.deepEqual(tabIds(afterBorrowedNav), tabIds(beforeBorrowedNav));
  assert.equal(fixtureTab(afterBorrowedNav)?.isAgentManaged, false);
  const observedBorrowedNav = await task('observe-navigated-borrowed-tab', [
    'observe',
    ...borrowed,
  ]);
  assert.equal(observedBorrowedNav.tabUrl, url + '/borrowed-next');
  await task('adopt-navigated-borrowed-tab', ['task', 'resume', '--adopt']);
  await task('restore-borrowed-fixture-url', ['nav', url + '/borrowed', ...borrowed]);
  await task('adopt-restored-borrowed-tab', ['task', 'resume', '--adopt']);
  const owned = ['--tab', String(ownedTabId)];
  const pageBefore = opened.task.pages.find((page) => page.tabId === ownedTabId);
  observed = await task('observe-before-submit', ['observe', ...owned]);
  assert.equal(observed.tabUrl, pageBefore.url);
  await task('submit-form-same-url', ['click', lookup('Submit fixture form'), ...owned]);
  const blockedFinish = await task('task-finish-pending-document', ['task', 'finish'], 1);
  assert.equal(blockedFinish.error.code, 'unverified');
  assert.match(blockedFinish.error.message, /task resume --task .* --adopt/);
  const pending = blockedFinish.data.task.pages.find((page) => page.tabId === ownedTabId);
  assert.equal(pending.url, pageBefore.url);
  assert.equal(pending.documentId, pageBefore.documentId);
  assert.ok(pending.pendingDocumentId);
  assert.notEqual(pending.pendingDocumentId, pending.documentId);
  const inspected = await task('observe-submitted-tab', ['observe', ...owned]);
  assert.equal(inspected.tabUrl, pageBefore.url);
  assert.match(inspected.treeString, /Fixture form submitted/);
  await task('task-resume-without-adopt', ['task', 'resume'], 1);
  const resumed = await task('task-resume-adopt', ['task', 'resume', '--adopt']);
  const verified = resumed.task.pages.find((page) => page.tabId === ownedTabId);
  assert.equal(verified.identityVerified, true);
  assert.equal(verified.documentId, pending.pendingDocumentId);
  assert.equal(verified.pendingDocumentId, undefined);
  observed = await task('observe-after-resume', ['observe', ...owned]);
  assert.match(observed.treeString, /Fixture form submitted/);
  const crossed = await task('click-delayed-navigation', [
    'click',
    lookup('Open slow destination'),
    ...owned,
  ]);
  assert.equal(crossed.navigation?.status, 'committed');
  assert.equal(crossed.urlChanged, true);
  assert.equal(crossed.chainedSnapshot?.currentUrl, url + '/slow-destination');
  assert.equal(crossed.chainedSnapshot.activeElement?.id, 'destination');
  const inspectedDestination = await task('observe-delayed-navigation', ['observe', ...owned]);
  assert.match(inspectedDestination.treeString, /Slow destination/);
  const adoptedDestination = await task('adopt-delayed-navigation', ['task', 'resume', '--adopt']);
  assert.equal(
    adoptedDestination.task.pages.find((page) => page.tabId === ownedTabId)?.documentId,
    crossed.navigation.documentId,
  );
  observed = await task('observe-occluded-control', ['observe', '--selector', 'main', ...owned]);
  assert.match(observed.treeString, /Mid-covered note.*scroll down to reveal/);
  assert.match(observed.treeString, /Covered note.*scroll down to reveal/);
  const midNote = lookup('Mid-covered note');
  const note = lookup('Covered note');
  assert.equal(
    crossed.perceptiveDelta?.activeInputs.find((input) => input.tagName === 'select')?.value,
    'chosen',
  );
  const filledMidNote = await task('fill-mid-floating-occluded', [
    'fill',
    midNote,
    'Revealed past mid panel',
    ...owned,
  ]);
  assert.equal(filledMidNote.chainedSnapshot?.activeElement?.id, 'mid-note');
  const longValue = 'First line\n' + 'Long note text. '.repeat(10);
  const filledNote = await task('fill-occluded-long-value', ['fill', note, longValue, ...owned]);
  assert.equal(filledNote.chainedSnapshot?.activeElement?.id, 'note');
  for (const [preview, length] of [
    [filledNote.chainedSnapshot.activeElement, 60],
    [filledNote.perceptiveDelta?.activeInputs.find((input) => input.tagName === 'textarea'), 80],
  ]) {
    assert.equal(preview?.value, longValue.slice(0, length));
    assert.equal(preview.valueLength, longValue.length);
    assert.equal(preview.valueTruncated, true);
  }
  await task('show-classless-scrim', [
    'eval',
    ...owned,
    'document.getElementById("scrim").style.display = "block"; "scrim-visible"',
  ]);
  const scrimObserved = await task('observe-under-classless-scrim', [
    'observe',
    '--selector',
    'main',
    ...owned,
  ]);
  assert.doesNotMatch(scrimObserved.treeString, /Mid-covered note/);
  assert.doesNotMatch(scrimObserved.treeString, /Covered note/);
  await task('task-finish', ['task', 'finish']);
  assert.equal(formSubmissions, 1, 'Task recovery must never replay the form submission.');
  const inventory = await run('tabs-after-finish', ['tabs']);
  assert.ok(
    inventory.windows.some((window) => window.tabs.some((tab) => tab.tabId === external.tabId)),
  );
  assert.ok(
    inventory.windows.every((window) => window.tabs.every((tab) => tab.tabId !== ownedTabId)),
  );
  assert.ok(
    inventory.windows.every((window) => window.windowId !== opened.windowId),
    'Window mode task finish must remove the dedicated window.',
  );
  assert.ok(
    inventory.windows.some((window) => window.tabs.some((tab) => tab.tabId === external.tabId)),
    'Window mode cleanup must preserve the borrowed fixture tab.',
  );
  assert.equal(windowTaskId, taskId);
  const restoredWindowMode = windowModeWasEnabled ? 'window' : 'tab';
  await setPopupWindowMode(loaded, setup.extensionId, restoredWindowMode);
  report.restoredWindowMode = restoredWindowMode;
  const interruptedTab = await run('open-for-disconnect', ['open', url]);
  const tab = ['--tab', String(interruptedTab.tabId)];
  const tabOpenRecipe = join(root, 'tab-open-recipe.json');
  await writeFile(
    tabOpenRecipe,
    JSON.stringify({
      id: 'tab-open-read',
      name: 'Tab Scoped Open Reader',
      description: 'Navigate the selected tab via open and read its heading',
      keywords: ['fixture', 'tab', 'open'],
      steps: [
        ['open', url + '/recipe-target'],
        ['text', 'css:h1'],
      ],
    }),
  );
  await run('recipe-tab-save', ['recipe', 'save', tabOpenRecipe]);
  const tabsBeforeRecipe = await run('tabs-before-recipe-tab', ['tabs']);
  const flatBeforeTabs = tabsBeforeRecipe.windows.flatMap((window) => window.tabs);
  const recipeOnTab = await run('recipe-run-on-tab', ['recipe', 'run', 'tab-open-read', ...tab]);
  assert.match(JSON.stringify(recipeOnTab), /Recipe Target Heading/);
  const tabsAfterRecipe = await run('tabs-after-recipe-tab', ['tabs']);
  const flatAfterTabs = tabsAfterRecipe.windows.flatMap((window) => window.tabs);
  assert.equal(
    flatAfterTabs.length,
    flatBeforeTabs.length,
    'recipe run --tab with open must not create extra tabs.',
  );
  const targetAfterRecipe = flatAfterTabs.find((item) => item.tabId === interruptedTab.tabId);
  assert.equal(targetAfterRecipe?.title, 'Recipe Target Page');
  assert.equal(targetAfterRecipe?.url, url + '/recipe-target');
  const preservedOtherTab = flatAfterTabs.find((item) => item.tabId === external.tabId);
  assert.equal(preservedOtherTab?.url, url + '/borrowed');
  assert.equal(preservedOtherTab?.title, 'BrowserPaw test');
  await run('recipe-tab-remove', ['recipe', 'rm', 'tab-open-read']);
  const recording = await run('recipe-record-task', ['task', 'start', 'Recipe recording']);
  const recordingScope = ['--task', recording.task.id];
  await run('recipe-record-start', ['recipe', 'record', 'start', ...recordingScope]);
  await run('recipe-record-open', ['open', url + '/recipe-target', ...recordingScope]);
  await run('recipe-record-text', ['text', ...recordingScope]);
  const recorded = await run('recipe-record-candidate', [
    'recipe',
    'record',
    ...recordingScope,
    '--id',
    'recorded-fixture',
  ]);
  assert.equal(recorded.status, 'candidate');
  assert.equal(recorded.recordedSteps, 2);
  await run('recipe-record-task-finish', ['task', 'finish', ...recordingScope]);
  const linted = await run('recipe-record-lint', ['recipe', 'lint', 'recorded-fixture']);
  assert.equal(linted.valid, true);
  const input = `url_1=${url}/recipe-target`;
  await run('recipe-record-dry-run', [
    'recipe',
    'validate',
    'recorded-fixture',
    '--dry-run',
    input,
  ]);
  await run('recipe-record-validate', ['recipe', 'validate', 'recorded-fixture', input]);
  const replayed = await run('recipe-record-replay', ['recipe', 'run', 'recorded-fixture', input]);
  assert.match(JSON.stringify(replayed), /Recipe Target Heading/);
  await run('recipe-record-remove', ['recipe', 'rm', 'recorded-fixture']);
  const interactive = await run('recipe-interactive-task', ['task', 'start', 'Interactive recipe']);
  const interactiveScope = ['--task', interactive.task.id];
  await run('recipe-interactive-start', ['recipe', 'record', 'start', ...interactiveScope]);
  await run('recipe-interactive-open', ['open', url + '/recipe-interactive', ...interactiveScope]);
  const interactiveObservation = await run('recipe-interactive-observe', [
    'observe',
    ...interactiveScope,
  ]);
  const recipeRef = (label) => {
    const row = interactiveObservation.treeString.split('\n').find((line) => line.includes(label));
    const match = /^\s*\[(\d+)\]/.exec(row ?? '');
    assert.ok(match, `Missing an observed ref for ${label}.`);
    return match[1];
  };
  const recordedFill = await run('recipe-interactive-fill', [
    'fill',
    recipeRef('Recipe name'),
    'recording-only-value',
    ...interactiveScope,
  ]);
  assert.ok(recordedFill.recordedLocator);
  const recordedSelect = await run('recipe-interactive-select', [
    'select',
    recipeRef('Recipe flavor'),
    'Mint',
    ...interactiveScope,
  ]);
  assert.ok(recordedSelect.recordedLocator);
  const recordedClick = await run('recipe-interactive-click', [
    'click',
    recipeRef('Apply recipe'),
    ...interactiveScope,
  ]);
  assert.ok(recordedClick.recordedLocator);
  await run('recipe-interactive-read', ['text', ...interactiveScope]);
  const interactiveCandidate = await run('recipe-interactive-save', [
    'recipe',
    'record',
    '--id',
    'interactive-fixture',
    ...interactiveScope,
  ]);
  assert.equal(interactiveCandidate.recordedSteps, 6);
  await run('recipe-interactive-finish', ['task', 'finish', ...interactiveScope]);
  const interactiveDefinition = await run('recipe-interactive-definition', [
    'recipe',
    'show',
    'interactive-fixture',
    '--definition',
  ]);
  assert.doesNotMatch(JSON.stringify(interactiveDefinition), /recording-only-value/);
  const interactiveInputs = [
    `url_1=${url}/recipe-interactive`,
    'input_3=replayed-value',
    'input_4=Mint',
  ];
  await run('recipe-interactive-lint', ['recipe', 'lint', 'interactive-fixture']);
  await run('recipe-interactive-dry-run', [
    'recipe',
    'validate',
    'interactive-fixture',
    '--dry-run',
    ...interactiveInputs,
  ]);
  const manualValidation = await run(
    'recipe-interactive-manual-only',
    ['recipe', 'validate', 'interactive-fixture', ...interactiveInputs],
    1,
  );
  assert.equal(manualValidation.error.code, 'manual_validation_required');
  const interactiveReplay = await run('recipe-interactive-replay', [
    'recipe',
    'run',
    'interactive-fixture',
    ...interactiveInputs,
  ]);
  assert.match(JSON.stringify(interactiveReplay), /replayed-value \/ Mint/);
  await run('recipe-interactive-remove', ['recipe', 'rm', 'interactive-fixture']);
  await run('nav-after-recipe-tab', ['nav', url, ...tab]);
  await run('dialog-trigger', ['click', 'css:#dialog', ...tab], [0, 1, 4]);
  await run('dialog-accept', ['dialog', 'accept', ...tab]);
  const interrupted = run(
    'dispatch-outcome-unknown',
    [
      'eval',
      'await fetch("/dispatch-marker",{method:"POST"}); await new Promise(resolve=>setTimeout(resolve,5000)); true',
      ...tab,
    ],
    4,
  );
  await Promise.race([
    dispatchStarted,
    delay(10000).then(() => {
      throw new Error('Action was not dispatched');
    }),
  ]);
  process.kill(firstHost.pid);
  assert.equal((await interrupted).outcome, 'unknown');
  const restarted = await waitForHost(firstHost.pid);
  const afterRestart = await run('status-after-reconnect', ['status']);
  assert.equal(afterRestart.pid, restarted.pid);
  assert.equal(dispatched, 1);
  await run('close-after-reconnect', ['tab', 'close', String(interruptedTab.tabId)]);
  const extensionFile = join(setup.extension, 'browserpaw-build.json');
  const extensionBefore = await readFile(extensionFile, 'utf8');
  const markerFile = join(setup.skillPath, '.browserpaw-skill.json');
  const marker = JSON.parse(await readFile(markerFile, 'utf8'));
  await writeFile(markerFile, JSON.stringify({ ...marker, version: '4.99.0' }));
  const upgrade = await run('setup-updates-skill', ['setup']);
  assert.equal(upgrade.extensionPrepared, false);
  assert.deepEqual(upgrade.updatedSkillPaths, [setup.skillPath]);
  assert.equal(JSON.parse(await readFile(markerFile, 'utf8')).version, marker.version);
  assert.equal(await readFile(extensionFile, 'utf8'), extensionBefore);
  assert.match(upgrade.releaseAsset, /browserpaw-extension\.zip$/);
  const statusAfterSetup = await run('setup-leaves-loaded-extension-running', ['status']);
  assert.equal(statusAfterSetup.pid, restarted.pid);
  assert.equal(statusAfterSetup.extension.buildId, build.buildId);
  const unownedCloseTarget = await run('open-unowned-close-target', [
    'open',
    url + '/cleanup-target',
  ]);
  await run('unowned-close', ['tab', 'close', String(unownedCloseTarget.tabId)]);
  await verifyConnectionGuidance(loaded, setup.extensionId, report.extensionVersion, restarted.pid);
}

async function teardown() {
  fixture.close();
  fixture.closeAllConnections();
  const chromeRunning = () => browser && browser.exitCode === null && browser.signalCode === null;
  if (chromeRunning()) {
    browser.kill();
    const exited = await Promise.race([
      once(browser, 'exit').then(() => true),
      delay(3500).then(() => false),
    ]);
    if (!exited && chromeRunning()) {
      browser.kill('SIGKILL');
      await Promise.race([once(browser, 'exit'), delay(1500)]);
    }
    if (chromeRunning()) {
      report.cleanupError = [report.cleanupError, 'Chrome did not exit after teardown.']
        .filter(Boolean)
        .join(' ');
    }
  }
  if (registered)
    await run('uninstall', ['uninstall']).catch((error) => {
      report.cleanupError = [report.cleanupError, error.message].filter(Boolean).join(' ');
    });
  if (report.isolatedHostName) {
    const key = registration.replace(productionHost, report.isolatedHostName);
    const keyExists = () =>
      exec('reg.exe', ['query', key]).then(
        () => true,
        (error) => {
          if (error.code === 1) return false;
          throw error;
        },
      );
    try {
      if (await keyExists()) await exec('reg.exe', ['delete', key, '/f']);
      assert.equal(await keyExists(), false, 'The isolated Native host key still exists.');
      report.isolatedRegistrationRemoved = true;
    } catch (error) {
      report.cleanupError = [report.cleanupError, error.message].filter(Boolean).join(' ');
    }
  }
  const diagnostics = await readFile(join(env.BROWSERPAW_HOME, 'logs', 'host.log'), 'utf8').catch(
    () => '',
  );
  if (diagnostics) await writeFile(join(output, 'host.log'), diagnostics);
  if (report.status !== 'passed') {
    const chromeLog = await readFile(join(root, 'chrome.log'), 'utf8').catch(() => '');
    if (chromeLog) await writeFile(join(output, 'chrome.log'), chromeLog);
  }
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(
    (error) => {
      report.cleanupError = [
        report.cleanupError,
        `Could not remove isolated test state: ${error.message}`,
      ]
        .filter(Boolean)
        .join(' ');
    },
  );
  if (report.cleanupError) {
    report.status = 'failed';
    process.exitCode = 1;
    console.error(report.cleanupError);
  }
  await writeFile(join(output, 'runtime-report.json'), JSON.stringify(report, null, 2) + '\n');
}
