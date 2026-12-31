import { describe, it, expect, vi, beforeEach } from 'vitest';
import { doctorTool } from '../entrypoints/background/tools/browser/doctor';

describe('DoctorTool buildId and verbose reporting', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('offline'));

    // Accurate test mocks matching extension environment
    (globalThis as any).chrome = {
      storage: {
        local: { get: vi.fn().mockResolvedValue({}) },
        session: { get: vi.fn().mockResolvedValue({}) },
      },
      tabs: {
        query: vi.fn().mockResolvedValue([]),
      },
      windows: {
        getAll: vi.fn().mockResolvedValue([]),
      },
      runtime: {
        id: 'test-extension-id',
        getManifest: vi.fn().mockReturnValue({ version: '4.1.2' }),
      },
    };
  });

  it('safely defaults to unbuilt in test environment and reports buildId on verbose', async () => {
    const res = await doctorTool.execute({ verbose: true });
    expect(res.isError).toBe(false);
    expect(res.content).toHaveLength(1);

    const payload = JSON.parse(res.content[0].text);
    expect(payload.success).toBe(true);
    expect(payload.buildId).toBe('unbuilt');
    expect(payload.manifestVersion).toBe('4.1.2');
    expect(payload.extensionId).toBe('test-extension-id');
  });

  it('omits buildId when verbose is false or omitted', async () => {
    const res = await doctorTool.execute({});
    expect(res.isError).toBe(false);

    const payload = JSON.parse(res.content[0].text);
    expect(payload.buildId).toBeUndefined();
  });

  it('reports when the popup pauses Agent Control', async () => {
    vi.mocked(chrome.storage.session.get).mockResolvedValue({ agentControlEnabled: false });
    const result = await doctorTool.execute({ verbose: true });
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content[0].text).agentControlEnabled).toBe(false);
  });

  it('reports persistent pause even when the session permits tools', async () => {
    vi.mocked(chrome.storage.local.get).mockResolvedValue({ agentPausePersistent: true });
    const result = await doctorTool.execute({});
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      agentControlEnabled: false,
      checks: expect.arrayContaining([
        expect.objectContaining({
          name: 'Agent Automation Switch',
          detail: expect.stringContaining('Paused across browser restarts'),
        }),
      ]),
    });
  });

  it('leaves diagnostics available when the stored policy is invalid', async () => {
    vi.mocked(chrome.storage.local.get).mockResolvedValue({
      agentSitePolicy: { mode: 'allowlist', hosts: ['https://example.test'] },
    });
    const result = await doctorTool.execute({});
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      agentControlEnabled: false,
      healthy: false,
      checks: expect.arrayContaining([
        expect.objectContaining({
          name: 'Agent Automation Switch',
          status: 'fail',
          detail: expect.stringContaining('Unavailable'),
        }),
      ]),
    });
  });

  it('keeps doctor healthy when control is intentionally paused or cursor is off', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: true } as Response);
    vi.mocked(chrome.storage.local.get).mockResolvedValue({
      agentPausePersistent: true,
      agentCursorMode: 'off',
    });
    const result = await doctorTool.execute({ verbose: true });
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      healthy: true,
      serverStatus: 'connected',
      controlState: 'persistent_paused',
      cursorMode: 'off',
      checks: expect.arrayContaining([
        expect.objectContaining({ name: 'Agent Automation Switch', status: 'info' }),
        expect.objectContaining({ name: 'Virtual Cursor Engine', status: 'info' }),
      ]),
    });
  });

  it('marks doctor unhealthy when the local server port is unreachable', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: false, status: 503 } as Response);
    const result = await doctorTool.execute({});
    expect(result.isError).toBe(false);
    expect(JSON.parse(result.content[0].text)).toMatchObject({
      healthy: false,
      serverStatus: 'unreachable',
      checks: expect.arrayContaining([
        expect.objectContaining({
          name: expect.stringContaining('Native Server Port'),
          status: 'fail',
        }),
      ]),
    });
  });
});
