import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * Regression for heuristic rule 13: /ping must prove BrowserPaw Native Host
 * identity, not merely that some HTTP server answered 200.
 */
describe('native host /ping identity', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const reply = (body: unknown, ok = true) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok,
        status: ok ? 200 : 503,
        json: async () => body,
      })),
    );
  };

  it('rejects a plain HTTP 200 with a non-JSON body', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => {
          throw new Error('not json');
        },
      })),
    );
    const { verifyServerViaHttp } = await import('../entrypoints/background/native-host');
    expect(await verifyServerViaHttp(9101, 'instance-1')).toBe(false);
  });

  it('rejects JSON that does not name the BrowserPaw native host service', async () => {
    reply({ status: 'ok' });
    const { verifyServerViaHttp } = await import('../entrypoints/background/native-host');
    expect(await verifyServerViaHttp(9102, 'instance-1')).toBe(false);
  });

  it('rejects a non-ok HTTP status even with a valid body', async () => {
    reply({ status: 'ok', service: 'browserpaw-native-host' }, false);
    const { verifyServerViaHttp } = await import('../entrypoints/background/native-host');
    expect(await verifyServerViaHttp(9103, 'instance-1')).toBe(false);
  });

  it('accepts a verified BrowserPaw identity', async () => {
    reply({
      status: 'ok',
      service: 'browserpaw-native-host',
      instanceId: 'instance-1',
    });
    const { verifyServerViaHttp } = await import('../entrypoints/background/native-host');
    expect(await verifyServerViaHttp(9104, 'instance-1')).toBe(true);
  });

  it('requires an instance id from Native Messaging before treating HTTP as proof', async () => {
    reply({
      status: 'ok',
      service: 'browserpaw-native-host',
      instanceId: 'instance-1',
    });
    const { verifyServerViaHttp } = await import('../entrypoints/background/native-host');
    expect(await verifyServerViaHttp(9104)).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects a different instance id on the same port', async () => {
    reply({
      status: 'ok',
      service: 'browserpaw-native-host',
      instanceId: 'instance-2',
    });
    const { verifyServerViaHttp } = await import('../entrypoints/background/native-host');
    expect(await verifyServerViaHttp(9105, 'instance-1')).toBe(false);
  });

  it('accepts /ping with optional protocol negotiation metadata while still requiring matching instanceId', async () => {
    reply({
      status: 'ok',
      service: 'browserpaw-native-host',
      version: '5.2.0',
      protocol: 1,
      protocolRange: { min: 1, max: 1 },
      capabilities: ['cli.run.v1', 'cli.status.fresh.v1'],
      instanceId: 'instance-proto',
      pid: 4242,
    });
    const { verifyServerViaHttp } = await import('../entrypoints/background/native-host');
    expect(await verifyServerViaHttp(9106, 'instance-proto')).toBe(true);
    expect(await verifyServerViaHttp(9106, 'wrong-instance')).toBe(false);
  });
});
