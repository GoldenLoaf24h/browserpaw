import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FetchDeps } from '../webfetch/fetch';
import {
  InMemoryCredentialVault,
  WindowsDpapiCredentialVault,
  addApiKeyProfile,
  buildSearchCoreConfigView,
  computeProviderCredentialHash,
  exportSearchCoreConfigForBackup,
  getSearchCoreConfigView,
  loadSearchCoreConfig,
  redactSearchSecrets,
  removeProviderKeyProfiles,
  resetSearchCoreStateForTests,
  runSearchCore,
  searchCoreConfigPath,
  updateProviderVerificationMetadata,
  updateSearchProviderSettings,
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

  function verifyAndEnable(
    provider: Parameters<typeof computeProviderCredentialHash>[0],
    envValue?: string,
  ) {
    updateProviderVerificationMetadata({
      provider,
      status: 'verified',
      credentialHash: computeProviderCredentialHash(
        provider,
        loadSearchCoreConfig(tempHome),
        envValue,
      ),
      homeDir: tempHome,
    });
    updateSearchProviderSettings(provider, { enabled: true }, tempHome);
  }

  beforeEach(() => {
    resetSearchCoreStateForTests();
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-search-creds-'));
  });

  afterEach(() => {
    fs.rmSync(tempHome, { recursive: true, force: true });
  });

  it('keeps authentication failures disabled until credentials change and honors long Retry-After', async () => {
    const vault = new InMemoryCredentialVault();
    let now = Date.now();
    const header = { 'retry-after': '900' };
    const fetchImpl = jest.fn(async () => new Response(null, { status: 429, headers: header }));
    const env = { EXA_API_KEY: 'fixture-first' };
    const run = () =>
      runSearchCore(
        { query: 'test', provider: 'exa', noThrottle: true },
        new AbortController().signal,
        { homeDir: tempHome, env, credentialVault: vault, fetchImpl, now: () => now },
      );
    const saved = addApiKeyProfile({
      provider: 'exa',
      label: 'saved',
      secret: env.EXA_API_KEY,
      homeDir: tempHome,
      vault,
    });
    verifyAndEnable('exa', env.EXA_API_KEY);
    expect((await run()).code).toBe('RATE_LIMITED');
    now += 610_000;
    expect((await run()).code).toBe('KEY_COOLDOWN');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    now += 300_000;
    fetchImpl.mockResolvedValueOnce(new Response(null, { status: 401 }));
    expect((await run()).code).toBe('AUTH_FAILED');
    now += 3_600_000;
    expect((await run()).code).toBe('AUTH_FAILED');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const provider = getSearchCoreConfigView({
      homeDir: tempHome,
      vault,
      env,
      nowMs: now,
    }).providers.find((item) => item.provider === 'exa');
    expect(provider?.keys.find((item) => item.id === saved.id)?.health).toBe('auth_failed');
    env.EXA_API_KEY = 'fixture-second';
    expect((await run()).code).toBe('UNVERIFIED_API');
    verifyAndEnable('exa', env.EXA_API_KEY);
    fetchImpl.mockResolvedValueOnce(
      Response.json({
        results: [{ title: 'Success', url: 'https://example.com/document', text: 'Text' }],
      }),
    );
    expect((await run()).ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('does not retry another credential when the upstream reports an account quota', async () => {
    const vault = new InMemoryCredentialVault();
    addApiKeyProfile({
      provider: 'exa',
      label: 'one',
      secret: 'account-first',
      homeDir: tempHome,
      vault,
    });
    verifyAndEnable('exa', 'account-second');
    const fetchImpl = jest.fn(
      async () =>
        new Response('Account quota exceeded', { status: 429, headers: { 'Retry-After': '180' } }),
    );
    const run = () =>
      runSearchCore(
        { query: 'test', provider: 'exa', noThrottle: true },
        new AbortController().signal,
        {
          homeDir: tempHome,
          env: { EXA_API_KEY: 'account-second' },
          credentialVault: vault,
          enableCircuitBreaker: true,
          fetchImpl,
        },
      );
    expect((await run()).code).toBe('RATE_LIMITED');
    expect((await run()).code).toBe('CIRCUIT_OPEN');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('distinguishes inaccessible saved credentials from missing keys without a provider request', async () => {
    const vault = new InMemoryCredentialVault();
    const profile = addApiKeyProfile({
      provider: 'exa',
      label: 'read',
      secret: 'fixture-unreadable',
      homeDir: tempHome,
      vault,
    });
    verifyAndEnable('exa');
    vault.deleteSecret(tempHome, profile.id);
    const fetchImpl = jest.fn(async () => new Response(null, { status: 401 }));
    const view = getSearchCoreConfigView({ homeDir: tempHome, vault, env: {} }).providers.find(
      (item) => item.provider === 'exa',
    );
    expect(view?.effectiveKeySource).toBe('unknown');
    expect(view?.keys[0].health).toBe('unavailable');
    const data = await runSearchCore(
      { query: 'test', provider: 'exa' },
      new AbortController().signal,
      { homeDir: tempHome, env: {}, credentialVault: vault, fetchImpl },
    );
    expect(data.code).toBe('CREDENTIAL_UNAVAILABLE');
    expect(fetchImpl).not.toHaveBeenCalled();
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
    verifyAndEnable('exa');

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
      { query: 'rotation test', provider: 'exa', timeoutMs: 1_500 },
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
    expect(result.attemptedSources[0].retries).toBe(1);
    expect(result.results[0].sources[0].keyProfileId).toBe(key2.id);

    const view = getSearchCoreConfigView({ homeDir: tempHome, vault, env: {}, nowMs: nowMs + 200 });
    const exaView = view.providers.find((p) => p.provider === 'exa')!;
    expect(exaView.keys.find((k) => k.id === key1.id)?.health).toBe('cooldown');
    expect(exaView.keys.find((k) => k.id === key2.id)?.health).toBe('healthy');
  });

  it('retries a transient connection reset once without rotating keys or following API redirects', async () => {
    const env = { EXA_API_KEY: 'first-env-profile' };
    verifyAndEnable('exa', env.EXA_API_KEY);
    const fetchImpl = jest.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.redirect).toBe('manual');
      if (fetchImpl.mock.calls.length === 1)
        throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } });
      return new Response(
        JSON.stringify({ results: [{ title: 'Recovered', url: 'https://docs.example.org/ok' }] }),
      );
    });
    const deps = { homeDir: tempHome, env, fetchImpl: fetchMock(fetchImpl) };
    const run = () =>
      runSearchCore(
        { query: 'transport', provider: 'exa', noThrottle: true },
        new AbortController().signal,
        deps,
      );
    const result = await run();
    expect(result.attemptedSources[0]).toMatchObject({ ok: true, retries: 1 });
    fetchImpl.mockRejectedValueOnce(
      Object.assign(new Error('TLS failed'), { cause: { code: 'CERT_HAS_EXPIRED' } }),
    );
    const cert = await run();
    expect(cert.error).toContain('CERT_HAS_EXPIRED');
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    fetchImpl.mockResolvedValueOnce(
      new Response(null, { status: 307, headers: { location: 'https://other.example.org/' } }),
    );
    expect((await run()).code).toBe('HTTP_ERROR');
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it('cools the environment key only for that credential and restores health after expiry', async () => {
    const env = { EXA_API_KEY: 'test-limited-key' };
    verifyAndEnable('exa', env.EXA_API_KEY);
    let clock = Date.now();
    const fetchImpl = jest.fn(
      async () => new Response(null, { status: 429, headers: { 'retry-after': '55' } }),
    );
    const run = () =>
      runSearchCore(
        { query: 'rate', provider: 'exa', noThrottle: true },
        new AbortController().signal,
        { homeDir: tempHome, env, fetchImpl, now: () => clock },
      );
    const health = () =>
      getSearchCoreConfigView({ homeDir: tempHome, env, nowMs: clock }).providers.find(
        (item) => item.provider === 'exa',
      )!.keys[0].health;
    expect((await run()).code).toBe('RATE_LIMITED');
    expect((await run()).code).toBe('KEY_COOLDOWN');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(health()).toBe('cooldown');
    clock += 55_001;
    expect(health()).toBe('healthy');
    expect((await run()).code).toBe('RATE_LIMITED');
    env.EXA_API_KEY = 'test-new-key';
    expect(health()).toBe('healthy');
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
    verifyAndEnable('exa');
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

  it('4B: distinguishes deleted live env, saved+env both, unknown env, and invalidates stale verification on credential change', () => {
    const vault = new InMemoryCredentialVault();
    const previous = process.env.EXA_API_KEY;
    process.env.EXA_API_KEY = 'stale-inherited-env-secret';
    try {
      const deletedView = getSearchCoreConfigView({
        homeDir: tempHome,
        envLookup: () => ({ status: 'missing' }),
      });
      const deletedExa = deletedView.providers.find((item) => item.provider === 'exa')!;
      expect(deletedExa.envVarStatus).toBe('missing');
      expect(deletedExa.effectiveKeySource).toBe('none');
      expect(deletedExa.keys).toEqual([]);

      const unknownView = getSearchCoreConfigView({
        homeDir: tempHome,
        envLookup: () => ({ status: 'unknown' }),
      });
      const unknownExa = unknownView.providers.find((item) => item.provider === 'exa')!;
      expect(unknownExa.envVarStatus).toBe('unknown');
      expect(unknownExa.effectiveKeySource).toBe('unknown');
      expect(unknownExa.keys).toEqual([]);

      addApiKeyProfile({
        provider: 'exa',
        label: 'Primary',
        secret: 'exa-saved-key-1111',
        homeDir: tempHome,
        vault,
      });
      const bothView = getSearchCoreConfigView({
        vault,
        homeDir: tempHome,
        envLookup: (name) =>
          name === 'EXA_API_KEY'
            ? { status: 'present', value: 'live-exa-env-2222' }
            : { status: 'missing' },
      });
      const bothExa = bothView.providers.find((item) => item.provider === 'exa')!;
      expect(bothExa.effectiveKeySource).toBe('both');
      expect(bothExa.keys.filter((item) => item.storage === 'os_credential_store')).toHaveLength(1);
      expect(bothExa.keys.filter((item) => item.storage === 'env_fallback')).toHaveLength(1);

      const cfg = loadSearchCoreConfig(tempHome);
      updateProviderVerificationMetadata({
        provider: 'exa',
        status: 'verified',
        credentialHash: computeProviderCredentialHash('exa', cfg, 'live-exa-env-2222'),
        homeDir: tempHome,
      });
      const verifiedView = buildSearchCoreConfigView({
        config: loadSearchCoreConfig(tempHome),
        envLookup: (name) =>
          name === 'EXA_API_KEY'
            ? { status: 'present', value: 'live-exa-env-2222' }
            : { status: 'missing' },
      });
      expect(
        verifiedView.providers.find((item) => item.provider === 'exa')?.verificationStatus,
      ).toBe('verified');
      const rotatedView = buildSearchCoreConfigView({
        config: loadSearchCoreConfig(tempHome),
        envLookup: (name) =>
          name === 'EXA_API_KEY'
            ? { status: 'present', value: 'live-exa-env-3333' }
            : { status: 'missing' },
      });
      expect(
        rotatedView.providers.find((item) => item.provider === 'exa')?.verificationStatus,
      ).toBe('unverified');
    } finally {
      if (previous === undefined) delete process.env.EXA_API_KEY;
      else process.env.EXA_API_KEY = previous;
    }
  });
});
