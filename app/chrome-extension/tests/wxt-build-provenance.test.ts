// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { createBuildInfo } from '../../../scripts/extension-artifacts.mjs';
import config from '../wxt.config';

vi.mock('../../../scripts/extension-artifacts.mjs', () => ({
  createBuildInfo: vi.fn(),
  writeBuildProvenance: vi.fn(),
}));

describe('WXT build provenance', () => {
  it('loads the entrypoint discovery config before shared output exists', async () => {
    const viteConfig = await config.vite?.({
      mode: 'production',
      command: 'build',
      browser: 'chrome',
      manifestVersion: 3,
    });
    expect(viteConfig?.define).toBeUndefined();
    expect(createBuildInfo).not.toHaveBeenCalled();
  });

  it('requires build metadata for compilation and the development server', () => {
    const buildHook = config.hooks?.['vite:build:extendConfig'];
    const devHook = config.hooks?.['vite:devServer:extendConfig'];

    vi.mocked(createBuildInfo).mockImplementation(() => {
      throw new Error('Shared build output is missing');
    });
    expect(() => buildHook?.([], { mode: 'production' })).toThrow('Shared build output is missing');
    expect(() => devHook?.({ mode: 'development' })).toThrow('Shared build output is missing');
  });
});
