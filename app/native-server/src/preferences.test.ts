import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CapabilityChoiceRecord, CapabilityStableSource } from 'chrome-mcp-shared';
import {
  canonicalizeCapabilitySource,
  capabilityChoiceKey,
  capabilityChoicesPath,
  clearCapabilityChoice,
  computeChoicesSignature,
  ensureInitialPreferences,
  getCapabilityChoice,
  preferencesPath,
  readCapabilityChoices,
  readCapabilityChoicesResult,
  readNativePreferences,
  readNativePreferencesResult,
  setCapabilityChoice,
  writeCapabilityChoices,
  writeNativePreferences,
} from './preferences';
import {
  discoverOfficialForUrl,
  isOfficialCatalogId,
  isOfficialDiscoveryAllowed,
  loadTrustedOfficialCatalogEntries,
} from './official-discovery';
import { PUBLISHED_READ_ONLY_PROGRAMS, programHash } from './skill-read-program';

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-preferences-'));
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

const defaults = { autoDiscoverOfficialPlugins: true, pureCore: false, mirrorEnabled: false };
const failSafe = { autoDiscoverOfficialPlugins: false, pureCore: true, mirrorEnabled: false };

describe('native preferences', () => {
  it.each([false, true])(
    'enables discovery when preferences are missing (upgrade: %s)',
    (upgrade) => {
      expect(readNativePreferencesResult(home)).toEqual({
        status: 'missing',
        preferences: defaults,
      });
      expect(ensureInitialPreferences(home, upgrade)).toEqual(defaults);
      expect(JSON.parse(fs.readFileSync(preferencesPath(home), 'utf8'))).toEqual(defaults);
    },
  );

  it.each([
    [{ pureCore: true }, false],
    [{ pureCore: false }, true],
    [{ autoDiscoverOfficialPlugins: false, pureCore: false }, false],
    [{ autoDiscoverOfficialPlugins: true, pureCore: true }, true],
    [{ mirrorEnabled: true }, true],
  ] as const)('resolves %j on upgrade without rewriting it', (raw, enabled) => {
    const original = JSON.stringify(raw);
    fs.writeFileSync(preferencesPath(home), original);
    expect(readNativePreferencesResult(home)).toMatchObject({ status: 'valid', raw });
    expect(ensureInitialPreferences(home, true)).toMatchObject({
      autoDiscoverOfficialPlugins: enabled,
      pureCore: !enabled,
    });
    expect(fs.readFileSync(preferencesPath(home), 'utf8')).toBe(original);
  });

  it('persists consistent booleans, including on legacy and mirror-only edits', () => {
    expect(writeNativePreferences(home, { pureCore: true })).toEqual(failSafe);
    expect(writeNativePreferences(home, { mirrorEnabled: true })).toEqual({
      ...failSafe,
      mirrorEnabled: true,
    });
    writeNativePreferences(home, { autoDiscoverOfficialPlugins: true, pureCore: true });
    expect(JSON.parse(fs.readFileSync(preferencesPath(home), 'utf8'))).toEqual({
      ...defaults,
      mirrorEnabled: true,
    });
    for (const key of ['autoDiscoverOfficialPlugins', 'pureCore']) {
      expect(() => writeNativePreferences(home, { [key]: 'false' })).toThrow(/boolean/);
    }
  });

  it.each(['{', '[]', 'null', '{}'.padEnd(64 * 1024 + 1)])(
    'fails closed and preserves invalid preferences #%#',
    (original) => {
      fs.writeFileSync(preferencesPath(home), original);
      expect(readNativePreferencesResult(home)).toMatchObject({
        status: 'error',
        error: expect.stringContaining('preferences.json'),
      });
      expect(readNativePreferences(home)).toEqual(failSafe);
      expect(ensureInitialPreferences(home, false)).toEqual(failSafe);
      expect(() => writeNativePreferences(home, { mirrorEnabled: true })).toThrow(/overwrite/i);
      expect(fs.readFileSync(preferencesPath(home), 'utf8')).toBe(original);
    },
  );

  it('distinguishes a missing home from a file in its place', () => {
    const root = path.join(home, 'settings');
    expect(readNativePreferencesResult(root).status).toBe('missing');
    expect(readCapabilityChoicesResult(root).status).toBe('missing');
    fs.writeFileSync(root, 'keep');
    expect(readNativePreferencesResult(root).status).toBe('error');
    expect(ensureInitialPreferences(root, true)).toEqual(failSafe);
    expect(readCapabilityChoicesResult(root).status).toBe('error');
    expect(fs.readFileSync(root, 'utf8')).toBe('keep');
  });

  it('rejects non-files and permission failures instead of initializing preferences', () => {
    fs.mkdirSync(preferencesPath(home));
    expect(readNativePreferencesResult(home).status).toBe('error');
    expect(ensureInitialPreferences(home, true)).toEqual(failSafe);
    expect(fs.statSync(preferencesPath(home)).isDirectory()).toBe(true);
    fs.rmdirSync(preferencesPath(home));
    fs.writeFileSync(preferencesPath(home), '{}');
    const read = jest.spyOn(fs, 'readFileSync').mockImplementation(() => {
      throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
    });
    const result = readNativePreferencesResult(home);
    const initial = ensureInitialPreferences(home, true);
    const write = () => writeNativePreferences(home, { pureCore: false });
    expect(write).toThrow(/overwrite/i);
    read.mockRestore();
    expect(result).toMatchObject({
      status: 'error',
      error: expect.stringContaining('Permission denied'),
    });
    expect(initial).toEqual(failSafe);
    expect(fs.readFileSync(preferencesPath(home), 'utf8')).toBe('{}');
  });

  it('does not follow or replace preferences or choice file links', () => {
    const target = path.join(home, 'outside.json');
    fs.writeFileSync(target, '{"version":1,"choices":[]}');
    for (const file of [preferencesPath(home), capabilityChoicesPath(home)]) {
      try {
        fs.symlinkSync(target, file, 'file');
      } catch (error) {
        if (process.platform !== 'win32' || (error as NodeJS.ErrnoException).code !== 'EPERM')
          throw error;
        fs.symlinkSync(home, file, 'junction');
      }
    }
    expect(readNativePreferencesResult(home).status).toBe('error');
    expect(ensureInitialPreferences(home, true)).toEqual(failSafe);
    expect(() => writeNativePreferences(home, { mirrorEnabled: true })).toThrow(/overwrite/i);
    expect(readCapabilityChoicesResult(home).status).toBe('error');
    expect(() => writeCapabilityChoices(home, [])).toThrow(/overwrite/i);
    expect(fs.lstatSync(preferencesPath(home)).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(capabilityChoicesPath(home)).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target, 'utf8')).toBe('{"version":1,"choices":[]}');
  });
});

const repoId = 'github-repo-readme';
const repoUrl = 'https://github.com/example/demo';
const choice: CapabilityChoiceRecord = {
  source: 'official',
  capabilityId: repoId,
  state: 'uninstalled',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

describe('persistent capability choices', () => {
  it('merges official delivery methods without merging user or third-party identities', () => {
    for (const installSource of ['mirror', 'github', 'bundled']) {
      expect(canonicalizeCapabilitySource({ installSource })).toBe('official');
    }
    expect(canonicalizeCapabilitySource({ sourceType: 'builtin' })).toBe('official');
    expect(canonicalizeCapabilitySource({ trustTier: 'official' })).toBe('official');
    expect(canonicalizeCapabilitySource({ sourceLabel: 'learned', installSource: 'custom' })).toBe(
      'learned',
    );
    expect(canonicalizeCapabilitySource({ sourceType: 'agent', sourceLabel: 'custom' })).toBe(
      'custom',
    );
    expect(canonicalizeCapabilitySource({ sourceType: 'recipe', sourceLabel: 'official' })).toBe(
      'custom',
    );
    expect(canonicalizeCapabilitySource({ sourceType: 'recipe', sourceLabel: 'learned' })).toBe(
      'learned',
    );
    expect(
      canonicalizeCapabilitySource({ trustTier: 'reviewed-third-party', installSource: 'github' }),
    ).toBe('reviewed-third-party');
    expect(
      canonicalizeCapabilitySource({ trustTier: 'imported-third-party', sourceType: 'builtin' }),
    ).toBe('imported-third-party');
    expect(canonicalizeCapabilitySource({ source: 'unknown' })).toBe('custom');
  });

  it('keeps missing, disabled and uninstalled separate by source across reads and guarded clears', () => {
    const sources: CapabilityStableSource[] = [
      'custom',
      'imported-third-party',
      'reviewed-third-party',
      'learned',
    ];
    expect(readCapabilityChoicesResult(home).status).toBe('missing');
    expect(getCapabilityChoice(home, 'official', repoId)).toBeUndefined();
    const initial = computeChoicesSignature(home);
    for (const source of sources) setCapabilityChoice(home, source, repoId, 'disabled');
    expect(discoverOfficialForUrl(home, repoUrl)).toHaveLength(1);
    setCapabilityChoice(home, 'official', repoId, 'disabled');
    setCapabilityChoice(home, 'official', repoId, 'uninstalled', choice.updatedAt);
    const { status, map } = readCapabilityChoicesResult(home);
    expect(status).toBe('valid');
    expect(map.get(capabilityChoiceKey('official', repoId))).toEqual(choice);
    expect(getCapabilityChoice(home, 'official', repoId)).toBe('uninstalled');
    expect(computeChoicesSignature(home)).not.toBe(initial);
    expect(clearCapabilityChoice(home, 'official', repoId, 'disabled').changed).toBe(false);
    expect(getCapabilityChoice(home, 'official', repoId)).toBe('uninstalled');
    expect(clearCapabilityChoice(home, 'official', repoId, 'uninstalled').changed).toBe(true);
    expect(clearCapabilityChoice(home, 'official', repoId).changed).toBe(false);
    expect(getCapabilityChoice(home, 'official', repoId)).toBeUndefined();
    for (const source of sources)
      expect(getCapabilityChoice(home, source, repoId)).toBe('disabled');
    expect(fs.readdirSync(home)).toEqual(['capability-choices.json']);
  });

  it('deduplicates and sorts before writing, keeping signatures independent of input order', () => {
    const other = { ...choice, source: 'custom' as const };
    const written = writeCapabilityChoices(home, [{ ...choice, state: 'disabled' }, other, choice]);
    expect(written).toEqual([other, choice]);
    expect(JSON.parse(fs.readFileSync(capabilityChoicesPath(home), 'utf8'))).toEqual({
      version: 1,
      choices: written,
    });
    const signature = computeChoicesSignature(home);
    writeCapabilityChoices(home, [choice, other]);
    expect(readCapabilityChoices(home)).toEqual(written);
    expect(computeChoicesSignature(home)).toEqual(signature);
    expect(() => setCapabilityChoice(home, 'official', '../invalid', 'disabled')).toThrow(
      /invalid/i,
    );
    expect(() =>
      writeCapabilityChoices(
        home,
        Array.from({ length: 3000 }, (_, index) => ({
          ...choice,
          capabilityId: `plugin-${index}`,
        })),
      ),
    ).toThrow(/limit/);
    expect(readCapabilityChoices(home)).toEqual(written);
  });

  it.each([
    '{',
    '{"version":2,"choices":[]}',
    '{"version":1,"choices":{}}',
    '{"version":1,"choices":[]}'.padEnd(256 * 1024 + 1),
    ...[
      { source: 'untrusted' },
      { capabilityId: '' },
      { state: 'active' },
      { updatedAt: 'bad' },
    ].map((patch) => JSON.stringify({ version: 1, choices: [{ ...choice, ...patch }] })),
  ])('stops discovery and prevents all overwrites for corrupt choices #%#', (original) => {
    fs.writeFileSync(capabilityChoicesPath(home), original);
    expect(readCapabilityChoicesResult(home)).toMatchObject({ status: 'error', choices: [] });
    expect(computeChoicesSignature(home)).toBe('error');
    expect(isOfficialDiscoveryAllowed(home, repoId)).toEqual({
      allowed: false,
      reason: 'choices_error',
    });
    expect(discoverOfficialForUrl(home, repoUrl)).toEqual([]);
    expect(() => setCapabilityChoice(home, 'official', repoId, 'disabled')).toThrow(/overwrite/i);
    expect(() => clearCapabilityChoice(home, 'official', repoId)).toThrow(/overwrite/i);
    expect(() => writeCapabilityChoices(home, [])).toThrow(/overwrite/i);
    expect(fs.readFileSync(capabilityChoicesPath(home), 'utf8')).toBe(original);
  });
});

describe('official plugin discovery', () => {
  it('keeps the read-only metadata projection aligned with bundled input schemas', () => {
    const catalog = require('../../../skills/browserpaw/assets/marketplace/catalog.json');
    const { entries } = loadTrustedOfficialCatalogEntries(home);
    expect(entries.map(({ id }) => id)).toEqual(
      catalog.plugins.map(({ id }: { id: string }) => id),
    );
    for (const entry of entries) {
      const recipe = JSON.parse(
        fs.readFileSync(path.resolve(__dirname, '../../..', entry.recipePath), 'utf8'),
      );
      expect(recipe.source.type).toBe('builtin');
      expect(recipe.steps).toHaveLength(1);
      expect(recipe.steps[0].tool).toBe('chrome_javascript');
      expect(programHash(recipe.steps[0].args.code)).toBe(PUBLISHED_READ_ONLY_PROGRAMS[entry.id]);
      expect(entry.discovery?.readOnly).toBe(true);
      expect(entry.discovery?.urlPatterns.length).toBeGreaterThan(0);
      const { properties, required } = recipe.inputSchema;
      expect(entry.discovery?.inputs?.map(({ name }) => name).sort()).toEqual(
        Object.keys(properties).sort(),
      );
      for (const input of entry.discovery?.inputs ?? []) {
        expect(Boolean(input.required)).toBe(required.includes(input.name));
        expect(input.defaultValue).toEqual(properties[input.name].default);
      }
    }
  });

  it('matches repository paths and declared queries without reading recipes or writing files', () => {
    const read = jest.spyOn(fs, 'readFileSync');
    const write = jest.spyOn(fs, 'writeFileSync');
    const scan = jest.spyOn(fs, 'readdirSync');
    const result = discoverOfficialForUrl(home, `${repoUrl}/?token=ignore`);
    const search = discoverOfficialForUrl(
      home,
      'https://www.youtube.com/results?search_query=Vue+%26+TS&ignored=private',
    );
    expect(write).not.toHaveBeenCalled();
    expect(scan).not.toHaveBeenCalled();
    expect(read.mock.calls.map(([file]) => file)).toEqual([]);
    jest.restoreAllMocks();
    expect(fs.readdirSync(home)).toEqual([]);
    expect(result).toMatchObject([
      {
        entry: { id: repoId },
        matchedPattern: 'https://github.com/{{owner}}/{{repo}}',
        extractedParams: { owner: 'example', repo: 'demo' },
        missingRequiredInputs: [],
      },
    ]);
    expect(search).toMatchObject([
      {
        entry: { id: 'youtube-search-videos' },
        extractedParams: { query: 'Vue & TS' },
        missingRequiredInputs: [],
      },
    ]);
    expect(JSON.stringify([result, search])).not.toContain('private');
  });

  it('returns independent catalog entries and matching results, including all nested metadata', () => {
    const catalog = loadTrustedOfficialCatalogEntries(home);
    const repo = catalog.entries.find(({ id }) => id === repoId)!;
    const expected = structuredClone(repo);
    repo.domains.push('other.test');
    repo.discovery!.urlPatterns.length = 0;
    repo.discovery!.inputs![0].name = 'other';
    catalog.entries.length = 0;
    const match = discoverOfficialForUrl(home, repoUrl)[0];
    expect(match.entry).toEqual(expected);
    match.entry.discovery!.readOnly = false;
    expect(discoverOfficialForUrl(home, repoUrl)[0].entry).toEqual(expected);
  });

  it('keeps separate read-only matches for the same URL and checks all captured IDs', () => {
    const authorId = 'abcdefabcdefabcdefabcdef';
    const noteId = '0123456789abcdef01234567';
    const url = `https://www.xiaohongshu.com/user/profile/${authorId}/${noteId}`;
    const matches = discoverOfficialForUrl(home, url);
    expect(matches.map(({ entry }) => entry.id).sort()).toEqual([
      'xiaohongshu-media-discovery',
      'xiaohongshu-note-detail',
    ]);
    for (const match of matches) {
      expect(match.extractedParams).toEqual({ authorId, noteId });
      expect(match.missingRequiredInputs).toEqual([]);
    }
    setCapabilityChoice(home, 'official', 'xiaohongshu-media-discovery', 'disabled');
    expect(discoverOfficialForUrl(home, url).map(({ entry }) => entry.id)).toEqual([
      'xiaohongshu-note-detail',
    ]);
    expect(discoverOfficialForUrl(home, url.replace(authorId, 'abc'))).toEqual([]);
    expect(discoverOfficialForUrl(home, url.replace(noteId, 'abc'))).toEqual([]);
  });

  it('reports only inputs missing after URL extraction, defaults and user-supplied values', () => {
    const url = 'https://www.npmjs.com/package/@types/node';
    expect(discoverOfficialForUrl(home, url)).toMatchObject([
      {
        entry: { id: 'npm-compare' },
        extractedParams: { left: '@types/node' },
        missingRequiredInputs: ['right'],
      },
    ]);
    expect(discoverOfficialForUrl(home, url, { right: 'vue' })[0].missingRequiredInputs).toEqual(
      [],
    );
    for (const params of [null, [], { right: '  ' }, Object.create({ right: 'vue' })]) {
      expect(discoverOfficialForUrl(home, url, params)[0].missingRequiredInputs).toEqual(['right']);
    }
    expect(discoverOfficialForUrl(home, 'https://www.xiaohongshu.com/search_result')).toMatchObject(
      [
        {
          entry: { id: 'xiaohongshu-visible-search' },
          missingRequiredInputs: ['query'],
        },
      ],
    );
    expect(discoverOfficialForUrl(home, 'https://x.com/i/web/status/123')).toMatchObject([
      {
        entry: { id: 'x-visible-thread' },
        missingRequiredInputs: ['author'],
      },
    ]);
  });

  it('rejects hostile hosts, ambiguous input, invalid paths and unsupported routes', () => {
    for (const url of [
      'not a URL',
      'file:///example',
      'https://unexpected.github.com/example/demo',
      'https://github.com.evil.test/example/demo',
      'https://name@github.com/example/demo',
      'https://github.com:8443/example/demo',
      'https://github.com/settings/profile',
      'https://github.com/example%2Fdemo/other',
      'https://github.com/search?q=test&type=issues',
      `${repoUrl}/releases/tag/v1`,
      'https://www.youtube.com/watch?v=abc',
      'https://www.youtube.com/watch?v=abc123xyz45&v=abc123xyz46',
      'https://www.xiaohongshu.com/search_result?keyword=tea&keyword=coffee',
      'https://npmjs.com/package/foo/bar',
      'https://x.com/home',
    ])
      expect(discoverOfficialForUrl(home, url)).toEqual([]);
  });

  it.each(['disabled', 'uninstalled'] as const)(
    'excludes just the %s capability across reloads',
    (state) => {
      const releases = 'github-releases';
      expect(discoverOfficialForUrl(home, `${repoUrl}/releases`)[0].entry.id).toBe(releases);
      setCapabilityChoice(home, 'official', releases, state);
      expect(isOfficialDiscoveryAllowed(home, releases)).toEqual({
        allowed: false,
        reason: `user_${state}`,
      });
      expect(discoverOfficialForUrl(home, `${repoUrl}/releases`)).toEqual([]);
      expect(discoverOfficialForUrl(home, repoUrl)[0].entry.id).toBe(repoId);
      clearCapabilityChoice(home, 'official', releases);
      expect(isOfficialDiscoveryAllowed(home, releases)).toEqual({ allowed: true });
    },
  );

  it('pauses discovery when preferences are off or unreadable', () => {
    writeNativePreferences(home, { autoDiscoverOfficialPlugins: false });
    expect(isOfficialDiscoveryAllowed(home, repoId)).toEqual({
      allowed: false,
      reason: 'disabled_by_preference',
    });
    expect(discoverOfficialForUrl(home, repoUrl)).toEqual([]);
    fs.writeFileSync(preferencesPath(home), '{');
    expect(isOfficialDiscoveryAllowed(home, repoId)).toEqual({
      allowed: false,
      reason: 'preferences_error',
    });
    expect(discoverOfficialForUrl(home, repoUrl)).toEqual([]);
  });

  it('never grants trust to new IDs, code or routes supplied through marketplace caches', () => {
    const directory = path.join(home, 'marketplace-cache');
    const file = path.join(directory, 'catalog.json');
    fs.mkdirSync(directory);
    const repo = loadTrustedOfficialCatalogEntries(home).entries.find(({ id }) => id === repoId)!;
    const poison = {
      ...repo,
      id: 'community-reader',
      trustTier: 'official',
      domains: ['other.test'],
      recipePath: 'skills/browserpaw/assets/recipes/community-reader.json',
      discovery: { urlPatterns: ['https://other.test/{{owner}}/{{repo}}'], readOnly: true },
    };
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        appVersion: '9.0.0',
        updatedAt: Date.now(),
        plugins: [poison, { ...repo, discovery: poison.discovery }],
      }),
    );
    expect(isOfficialCatalogId(poison.id, home)).toBe(false);
    expect(isOfficialDiscoveryAllowed(home, poison.id)).toEqual({
      allowed: false,
      reason: 'not_official',
    });
    expect(discoverOfficialForUrl(home, 'https://other.test/example/demo')).toEqual([]);
    expect(discoverOfficialForUrl(home, repoUrl)[0].entry.discovery).toEqual(repo.discovery);
    fs.writeFileSync(file, '{'.padEnd(2 * 1024 * 1024));
    expect(discoverOfficialForUrl(home, repoUrl)[0].entry.id).toBe(repoId);
  });
});
