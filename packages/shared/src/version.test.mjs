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

test('checkVersionUpdate follows the release links beyond five pages', async () => {
  const latestAssetPage = [
    release('v5.0.9', ['browserpaw-skill.zip']),
    release('v5.0.5', [EXTENSION_RELEASE_ASSET, 'browserpaw-skill.zip']),
  ];
  const requested = [];
  const fetchFn = async (url) => {
    requested.push(String(url));
    const page = requested.length;
    return {
      status: 200,
      headers: {
        get: (key) =>
          key === 'link' && page < 6
            ? `<${GITHUB_API_RELEASES_URL}&page=${page + 1}>; rel="next"`
            : null,
      },
      json: async () => (page === 6 ? latestAssetPage : [release(`v5.1.${6 - page}`)]),
    };
  };

  const result = await checkVersionUpdate({
    currentVersion: '5.0.1',
    requiredAssetName: EXTENSION_RELEASE_ASSET,
    fetchFn,
    storage: { get: () => null, set: () => undefined },
  });

  assert.equal(requested.length, 6);
  assert.equal(requested[0], GITHUB_API_RELEASES_URL);
  assert.match(requested[1], /[?&]page=2(?:&|$)/);
  assert.equal(result.hasUpdate, true);
  assert.equal(result.latestVersion, 'v5.0.5');
});

test('asset discovery does not revalidate older pages with a first-page ETag', async () => {
  const requested = [];
  const result = await checkVersionUpdate({
    currentVersion: '5.0.1',
    requiredAssetName: EXTENSION_RELEASE_ASSET,
    forceRefresh: true,
    storage: {
      get: () => ({
        latestVersion: 'v5.0.1',
        requiredAssetName: EXTENSION_RELEASE_ASSET,
        etag: '"page-one"',
      }),
      set: () => undefined,
    },
    fetchFn: async (url, { headers }) => {
      requested.push(headers['If-None-Match']);
      const pageTwo = String(url).endsWith('&page=2');
      return {
        status: 200,
        headers: {
          get: (key) =>
            !pageTwo && key === 'link' ? `<${GITHUB_API_RELEASES_URL}&page=2>; rel="next"` : null,
        },
        json: async () => [release('v5.0.2', pageTwo ? [EXTENSION_RELEASE_ASSET] : [])],
      };
    },
  });

  assert.deepEqual(requested, [undefined, undefined]);
  assert.equal(result.hasUpdate, true);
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
