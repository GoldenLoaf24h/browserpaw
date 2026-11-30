import assert from 'node:assert/strict';
import test from 'node:test';

import {
  EXTENSION_RELEASE_ASSET,
  GITHUB_API_RELEASES_URL,
  checkVersionUpdate,
  compareSemver,
  parseSemver,
} from '../dist/index.mjs';

function release(tag, assets = []) {
  return {
    tag_name: tag,
    html_url: `https://github.com/GoldenLoaf24h/browserpaw/releases/tag/${tag}`,
    draft: false,
    prerelease: false,
    assets: assets.map((name) => ({ name })),
  };
}

test('parseSemver rejects trailing hyphens and malformed prereleases', () => {
  assert.equal(parseSemver('v5.0.2-'), null);
  assert.equal(parseSemver('5.0.2-'), null);
  assert.equal(parseSemver('5.0.2-alpha..1'), null);
  assert.equal(parseSemver('5.0.2-rc.1')?.prerelease, 'rc.1');
});

test('compareSemver uses SemVer ASCII code-point order for prerelease identifiers', () => {
  assert.equal(compareSemver('5.0.2-ALPHA', '5.0.2-alpha'), -1);
  assert.equal(compareSemver('5.0.2-alpha', '5.0.2-ALPHA'), 1);
  assert.equal(compareSemver('5.0.2-rc.2', '5.0.2-rc.10'), -1);
  assert.equal(compareSemver('5.0.2', '5.0.2-rc.1'), 1);
});

test('checkVersionUpdate paginates until a release carries the exact extension asset', async () => {
  const pageOne = Array.from({ length: 30 }, (_, index) => release(`v5.1.${30 - index}`));
  const pageTwo = [
    release('v5.0.9', ['browserpaw-skill.zip']),
    release('v5.0.5', [EXTENSION_RELEASE_ASSET, 'browserpaw-skill.zip']),
  ];
  const requested = [];
  const fetchFn = async (url) => {
    requested.push(String(url));
    return {
      status: 200,
      headers: { get: () => '"etag-page"' },
      json: async () => (requested.length === 1 ? pageOne : pageTwo),
    };
  };

  const result = await checkVersionUpdate({
    currentVersion: '5.0.1',
    requiredAssetName: EXTENSION_RELEASE_ASSET,
    fetchFn,
    storage: { get: () => null, set: () => undefined },
  });

  assert.equal(requested.length, 2);
  assert.equal(requested[0], GITHUB_API_RELEASES_URL);
  assert.match(requested[1], /[?&]page=2(?:&|$)/);
  assert.equal(result.hasUpdate, true);
  assert.equal(result.latestVersion, 'v5.0.5');
});

test('checkVersionUpdate stops at the first published release carrying the asset', async () => {
  const fetchFn = async () => ({
    status: 200,
    headers: { get: () => undefined },
    json: async () => [
      release('v5.0.9', [EXTENSION_RELEASE_ASSET]),
      release('v5.0.8', [EXTENSION_RELEASE_ASSET]),
    ],
  });
  const result = await checkVersionUpdate({
    currentVersion: '5.0.1',
    requiredAssetName: EXTENSION_RELEASE_ASSET,
    fetchFn,
    storage: { get: () => null, set: () => undefined },
  });
  assert.equal(result.latestVersion, 'v5.0.9');
});

test('checkVersionUpdate keeps the abort timer armed while reading a slow body', async () => {
  let aborted = false;
  const fetchFn = async (_url, options) => ({
    status: 200,
    headers: { get: () => undefined },
    json: () =>
      new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('aborted while reading body'));
        });
      }),
  });

  const started = Date.now();
  const result = await checkVersionUpdate({
    currentVersion: '5.0.1',
    requiredAssetName: EXTENSION_RELEASE_ASSET,
    timeoutMs: 40,
    fetchFn,
    storage: { get: () => null, set: () => undefined },
  });

  assert.equal(aborted, true);
  assert.ok(Date.now() - started < 1000, 'body read must not outlive the timeout');
  assert.equal(result.hasUpdate, false);
  assert.equal(result.latestVersion, '5.0.1');
});
