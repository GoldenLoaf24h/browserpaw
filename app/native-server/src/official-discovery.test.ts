import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  findLearnedWorkflows,
  indexedRouteHints,
  indexedRouteMatches,
  inspectLearnedWorkflow,
  loadLearnedWorkflows,
  resolvePluginRoute,
  routableWorkflows,
  syncLearnedRouting,
} from './learned-recipes';
import { loadTrustedOfficialCatalogEntries } from './official-discovery';
import { clearCapabilityChoice, setCapabilityChoice, writeNativePreferences } from './preferences';

const id = 'github-repo-readme';
const url = 'https://github.com/example/demo';
const bundle = path.resolve(__dirname, '../../../skills/browserpaw/assets/recipes');
const definition = JSON.parse(fs.readFileSync(path.join(bundle, `${id}.json`), 'utf8'));

describe('Lightweight workflow routing', () => {
  let home: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'browserpaw-discovery-'));
  });
  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(home, { recursive: true, force: true });
  });

  function localSkill(status: string, def = definition) {
    fs.mkdirSync(path.join(home, 'skills'), { recursive: true });
    fs.writeFileSync(
      path.join(home, 'skills', `${id}.json`),
      JSON.stringify({
        id,
        ...(status === 'active' ? { activeVersion: 1 } : {}),
        versions: [{ version: 1, status, definition: def }],
      }),
    );
  }

  it('uses only metadata for page hints and reports missing inputs without reading bundles', () => {
    const read = jest.spyOn(fs, 'readFileSync');
    const scan = jest.spyOn(fs, 'readdirSync');
    expect(indexedRouteMatches(url, home)).toMatchObject([{ id, missingRequiredInputs: [] }]);
    expect(indexedRouteMatches(`${url}/wiki`, home)).toEqual([]);
    expect(indexedRouteMatches('https://github.com/settings/profile', home)).toEqual([]);
    const npm = 'https://www.npmjs.com/package/@types/node';
    expect(indexedRouteMatches(npm, home)).toMatchObject([
      { id: 'npm-compare', missingRequiredInputs: ['right'] },
    ]);
    expect(resolvePluginRoute(npm, [], undefined, home).preview).toMatchObject({
      inputs: ['left'],
      missing: ['right'],
    });
    expect(findLearnedWorkflows(home, { url }).matches).toMatchObject([{ id }]);
    expect(read.mock.calls.some(([file]) => String(file).startsWith(bundle))).toBe(false);
    expect(scan.mock.calls.some(([dir]) => String(dir) === bundle)).toBe(false);
    expect(fs.readdirSync(home)).toEqual([]);
    expect(resolvePluginRoute(npm, ['right=vue'], undefined, home).args).toEqual([
      'npm-compare',
      'left=@types/node',
      'right=vue',
    ]);
  });

  it.each(['disabled', 'uninstalled'] as const)(
    'honors %s in cached and legacy indexes, direct IDs, candidates and static fallback',
    (choice) => {
      const { indexPath } = syncLearnedRouting(home);
      const index = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
      expect(indexedRouteHints(url, home)).toMatchObject([{ id }]);
      setCapabilityChoice(home, 'official', id, choice);
      const checkBlocked = () => {
        expect(indexedRouteMatches(url, home)).toEqual([]);
        expect(routableWorkflows(home).some((entry) => entry.id === id)).toBe(false);
        for (const bundledDir of [undefined, bundle]) {
          const all = loadLearnedWorkflows(home, {
            includeCandidates: true,
            includeBundled: true,
            bundledDir,
          });
          expect(all.some((entry) => entry.id === id)).toBe(false);
        }
        expect(inspectLearnedWorkflow(id, home)).toBeUndefined();
        for (const requested of [undefined, id]) {
          const route = resolvePluginRoute(url, [], requested, home);
          expect(route.args).toBeUndefined();
          expect(route.preview).not.toHaveProperty('preflight');
          expect(JSON.stringify(route)).not.toContain(id);
        }
      };
      checkBlocked();
      const legacy = index.workflows.find((entry: { id: string }) => entry.id === id);
      fs.writeFileSync(
        indexPath,
        JSON.stringify({ version: 1, workflows: [{ ...legacy, status: 'active' }] }),
      );
      localSkill('candidate');
      checkBlocked();
      localSkill('active');
      checkBlocked();
      const { workflowCount } = syncLearnedRouting(home);
      expect(workflowCount).toBe(index.workflows.length - 1);
      expect(indexedRouteHints(`${url}/releases`, home)).toMatchObject([{ id: 'github-releases' }]);
      clearCapabilityChoice(home, 'official', id);
      expect(indexedRouteHints(url, home)).toMatchObject([{ id }]);
    },
  );

  it('keeps installed workflows and matching user-owned versions independent of the switch', () => {
    syncLearnedRouting(home);
    writeNativePreferences(home, { autoDiscoverOfficialPlugins: false });
    expect(indexedRouteHints(url, home)).toEqual([]);
    expect(resolvePluginRoute(url, [], id, home).preview).not.toHaveProperty('preflight');
    localSkill('candidate');
    expect(inspectLearnedWorkflow(id, home)).toBeUndefined();
    localSkill('active');
    expect(indexedRouteHints(url, home)).toMatchObject([{ id }]);
    expect(resolvePluginRoute(url, [], id, home).args).toEqual([id, 'owner=example', 'repo=demo']);
    setCapabilityChoice(home, 'official', id, 'uninstalled');
    const personalUrl = 'https://example.org/one';
    localSkill('active', {
      ...definition,
      source: { type: 'agent', urls: [personalUrl] },
      startUrl: 'https://example.org/{{slug}}',
      domains: ['example.org'],
      inputSchema: { properties: { slug: { type: 'string' } }, required: ['slug'] },
      steps: [{ tool: 'chrome_read_dom', args: {} }],
    });
    expect(indexedRouteHints(url, home)).toEqual([]);
    expect(indexedRouteHints(personalUrl, home)).toMatchObject([{ id }]);
    expect(resolvePluginRoute(personalUrl, [], id, home).args).toEqual([id, 'slug=one']);
  });

  it.each(['preferences.json', 'capability-choices.json'])(
    'fails closed for discovery with unreadable %s',
    (file) => {
      syncLearnedRouting(home);
      fs.writeFileSync(path.join(home, file), '{');
      expect(routableWorkflows(home)).toEqual([]);
      expect(indexedRouteMatches(url, home)).toEqual([]);
      expect(resolvePluginRoute(url, [], id, home).preview).not.toHaveProperty('preflight');
      const state = JSON.parse(fs.readFileSync(syncLearnedRouting(home).indexPath, 'utf8'));
      expect(state.capabilitySummary).toMatchObject({
        bundledEnabled: false,
        routableWorkflowCount: 0,
      });
    },
  );

  it('drops withdrawn official metadata without rebuilding the index', () => {
    syncLearnedRouting(home);
    expect(indexedRouteHints(url, home)).toMatchObject([{ id }]);
    const { entries } = loadTrustedOfficialCatalogEntries(home);
    const cache = path.join(home, 'marketplace-cache');
    fs.mkdirSync(cache);
    fs.writeFileSync(
      path.join(cache, 'catalog.json'),
      JSON.stringify({
        version: 1,
        appVersion: '9.0.0',
        updatedAt: Date.now(),
        plugins: entries.filter((entry) => entry.id !== id),
      }),
    );
    expect(indexedRouteHints(url, home)).toEqual([]);
    expect(resolvePluginRoute(url, [], id, home).preview).not.toHaveProperty('preflight');
  });

  it('honors same-appVersion withdrawals only when cached plugin versions are not older', () => {
    syncLearnedRouting(home);
    const { entries, version: appVersion } = loadTrustedOfficialCatalogEntries(home);
    const cache = path.join(home, 'marketplace-cache');
    fs.mkdirSync(cache);
    const catalogFile = path.join(cache, 'catalog.json');
    fs.writeFileSync(
      catalogFile,
      JSON.stringify({
        version: 1,
        appVersion,
        updatedAt: Date.now(),
        plugins: entries
          .filter((entry) => entry.id !== id)
          .map((entry) => ({ ...entry, version: '0.0.1' })),
      }),
    );
    expect(indexedRouteHints(url, home)).toMatchObject([{ id }]);
    fs.writeFileSync(
      catalogFile,
      JSON.stringify({
        version: 1,
        appVersion,
        updatedAt: Date.now(),
        plugins: entries.filter((entry) => entry.id !== id),
      }),
    );
    expect(indexedRouteHints(url, home)).toEqual([]);
  });
});
