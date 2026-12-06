import { afterEach, describe, expect, it, vi } from 'vitest';
import * as inPageEngine from '../entrypoints/background/tools/browser/in-page-engine';
import { captureElementScreenshot } from '../entrypoints/background/tools/browser/screenshot-capture-modes';

/**
 * Wave 2 P2: ctx.drawImage throws an opaque IndexSizeError when the source
 * crop has zero width/height. Reject the selector/index capture with a clear
 * error before any tab capture or canvas work happens.
 */
describe('Wave 2 zero-size element screenshot', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const transport = () => ({
    sendHelperMessage: vi.fn(),
    sendMessage: vi.fn(),
    captureTabPng: vi.fn(async () => 'data:image/png;base64,AAAA'),
    logInfo: vi.fn(),
  });

  it('rejects a zero-width index target before capturing the tab', async () => {
    vi.spyOn(inPageEngine, 'executeInPage').mockResolvedValue([
      {
        result: {
          success: true,
          rect: { x: 10, y: 10, width: 0, height: 20 },
          devicePixelRatio: 1,
        },
      },
    ] as any);
    const t = transport();

    await expect(captureElementScreenshot(t, 1, { targetIndex: 1 }, 1)).rejects.toThrow(
      /zero-size bounds/i,
    );
    expect(t.captureTabPng).not.toHaveBeenCalled();
  });

  it('rejects a zero-height selector target before capturing the tab', async () => {
    const t = transport();
    t.sendHelperMessage.mockResolvedValue({
      rect: { x: 0, y: 0, width: 100, height: 0 },
      devicePixelRatio: 1,
    });

    await expect(captureElementScreenshot(t, 1, { selector: '#empty' }, 1)).rejects.toThrow(
      /zero-size bounds/i,
    );
    expect(t.captureTabPng).not.toHaveBeenCalled();
  });
});
