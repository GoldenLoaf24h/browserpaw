import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FetchDeps } from '../webfetch/fetch';
import {
  InMemoryCredentialVault,
  WindowsDpapiCredentialVault,
  addApiKeyProfile,
  exportSearchCoreConfigForBackup,
  getSearchCoreConfigView,
  loadSearchCoreConfig,
  redactSearchSecrets,
  removeProviderKeyProfiles,
  resetSearchCoreStateForTests,
  runSearchCore,
  searchCoreConfigPath,
} from './index';

const publicLookup: NonNullable<FetchDeps['lookupImpl']> = async () => [
  { address: '93.184.216.34', family: 4 },
];

function fetchMock(
  fn: (url: string, init?: RequestInit) => Promise<Response>,
): NonNullable<FetchDeps['fetchImpl']> {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return fn(url, init);
  }) as NonNullable<FetchDeps['fetchImpl']>;
}

describe('Search Core credential profiles, rotation, cooldown & redaction (Phase 1)', () => {
  let tempHome: string;

  beforeEach(() => {
    resetSearchCoreStateForTests();
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-search-creds-'));
  });

  afterEach(() => {
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it('FX-04: rotates from a rate-limited (429) key to the next healthy key and enters cooldown', async () => {
    const vault = new InMemoryCredentialVault();
    const nowMs = Date.parse('2026-12-20T08:00:00.000Z');
    const key1 = addApiKeyProfile({
      provider: 'exa',
      label: 'Exa Primary',
      secret: 'exa-key-primary-aaaa',
      homeDir: tempHome,
      vault,
      now: () => nowMs,
    });
    const key2 = addApiKeyProfile({
      provider: 'exa',
      label: 'Exa Backup',
      secret: 'exa-key-backup-bbbb',
      homeDir: tempHome,
      vault,
      now: () => nowMs + 1,
    });

    const usedKeys: string[] = [];
    const fetchImpl = fetchMock(async (_url, init) => {
      const headers = new Headers(init?.headers);
      const apiKey = headers.get('x-api-key') ?? '';
      usedKeys.push(apiKey);
      if (apiKey === 'exa-key-primary-aaaa') {
        return new Response('Rate limited on primary', {
          status: 429,
          headers: { 'retry-after': '45' },
        });
      }
      return new Response(
        JSON.stringify({
          results: [
            {
              title: 'Rotated Success',
              url: 'https://rotated.example/doc',
              text: 'Succeeded after key rotation',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const result = await runSearchCore(
      { query: 'rotation test', provider: 'exa', noThrottle: true },
      new AbortController().signal,
      {
        fetchImpl,
        lookupImpl: publicLookup,
        env: {},
        homeDir: tempHome,
        credentialVault: vault,
        now: () => nowMs + 100,
      },
    );

    expect(result.ok).toBe(true);
    expect(usedKeys).toEqual(['exa-key-primary-aaaa', 'exa-key-backup-bbbb']);
    expect(result.results[0].sources[0].keyProfileId).toBe(key2.id);

    const view = getSearchCoreConfigView({ homeDir: tempHome, env: {}, nowMs: nowMs + 200 });
    const exaView = view.providers.find((p) => p.provider === 'exa')!;
    expect(exaView.keys.find((k) => k.id === key1.id)?.health).toBe('cooldown');
    expect(exaView.keys.find((k) => k.id === key2.id)?.health).toBe('healthy');
  });

  it('FX-07: never leaks secrets into config JSON, config views, errors, or backups', async () => {
    const vault = new InMemoryCredentialVault();
    const secret = 'sk-ultra-secret-exa-778899';
    addApiKeyProfile({
      provider: 'exa',
      label: 'Sensitive Key',
      secret,
      homeDir: tempHome,
      vault,
    });

    const rawDiskConfig = fs.readFileSync(searchCoreConfigPath(tempHome), 'utf8');
    expect(rawDiskConfig).not.toContain(secret);
    expect(rawDiskConfig).toContain('••••8899');

    const view = getSearchCoreConfigView({
      homeDir: tempHome,
      env: { EXA_API_KEY: 'env-secret-4455' },
    });
    const viewJson = JSON.stringify(view);
    expect(viewJson).not.toContain(secret);
    expect(viewJson).not.toContain('env-secret-4455');

    const backupJson = JSON.stringify(exportSearchCoreConfigForBackup(tempHome));
    expect(backupJson).not.toContain(secret);
    expect(backupJson).not.toContain('keys');

    const fetchImpl = fetchMock(
      async () => new Response(`Unauthorized token ${secret} Bearer other-secret`, { status: 401 }),
    );
    const failed = await runSearchCore(
      { query: 'leak check', provider: 'exa', noThrottle: true },
      new AbortController().signal,
      { fetchImpl, lookupImpl: publicLookup, env: {}, homeDir: tempHome, credentialVault: vault },
    );
    expect(failed.ok).toBe(false);
    expect(failed.code).toBe('AUTH_FAILED');
    expect(JSON.stringify(failed)).not.toContain(secret);
    expect(JSON.stringify(failed)).not.toContain('other-secret');
    expect(redactSearchSecrets(`key=${secret}`, [secret])).toBe('key=<redacted>');

    const removedCount = removeProviderKeyProfiles({
      provider: 'exa',
      homeDir: tempHome,
      vault,
    });
    expect(removedCount).toBe(1);
    expect(vault.listSecretIds(tempHome)).toEqual([]);
    expect(loadSearchCoreConfig(tempHome).keys).toEqual([]);
  });

  if (process.platform === 'win32') {
    it('encrypts and decrypts secrets via Windows DPAPI CurrentUser without storing plaintext on disk', () => {
      const dpapiVault = new WindowsDpapiCredentialVault();
      const secret = 'win-dpapi-test-secret-9900';
      dpapiVault.setSecret(tempHome, 'key_dpapi_1', secret);

      const rawDisk = fs.readFileSync(path.join(tempHome, 'search-credentials.dpapi.json'), 'utf8');
      expect(rawDisk).not.toContain(secret);
      expect(dpapiVault.getSecret(tempHome, 'key_dpapi_1')).toBe(secret);

      dpapiVault.deleteSecret(tempHome, 'key_dpapi_1');
      expect(dpapiVault.getSecret(tempHome, 'key_dpapi_1')).toBeUndefined();
    });
  }
});
