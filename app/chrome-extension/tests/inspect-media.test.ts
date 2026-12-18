// @vitest-environment jsdom

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { InspectMediaTool } from '../entrypoints/background/tools/browser/inspect-media';
import { screenshotTool } from '../entrypoints/background/tools/browser/screenshot';
import {
  inPageCollectMediaCandidates,
  mergeAndRankDiscoveredMedia,
  sanitizeDownloadFilename,
} from '../entrypoints/background/tools/browser/media-discovery';

describe('InspectMediaTool (High-Fidelity Media Extraction)', () => {
  let tool: InspectMediaTool;

  beforeEach(() => {
    tool = new InspectMediaTool();
    (globalThis as any).chrome = {
      tabs: {
        get: vi.fn(async (id: number) => ({ id, windowId: 1, url: 'https://example.com' })),
        query: vi.fn(async () => [
          { id: 1, active: true, windowId: 1, url: 'https://example.com' },
        ]),
      },
      scripting: {
        executeScript: vi.fn(),
      },
    };
  });

  it('rejects calls without index or selector', async () => {
    const res = await tool.execute({} as any);
    expect(res.isError).toBe(true);
    expect((res.content[0] as any).text).toContain('must be provided');
  });

  it('returns lossless in-memory image when canvas/img is directly extractable', async () => {
    (chrome.scripting.executeScript as any).mockResolvedValueOnce([
      {
        result: {
          found: true,
          method: 'in-memory-canvas',
          tag: 'canvas',
          width: 200,
          height: 80,
          dataUrl:
            'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        },
      },
    ]);

    const res = await tool.execute({ tabId: 1, index: 5 });
    expect(res.isError).toBe(false);
    const parsed = JSON.parse((res.content[0] as any).text);
    expect(parsed.success).toBe(true);
    expect(parsed.extractionTrack).toBe('in-memory-canvas');
    expect(res.content[1].type).toBe('image');
  });

  it('falls back to super-sampled screenshot crop when in-memory extraction cannot read pixels', async () => {
    (chrome.scripting.executeScript as any).mockResolvedValueOnce([
      {
        result: {
          found: true,
          method: 'requires-crop',
          tag: 'div',
          rect: { x: 10, y: 10, width: 100, height: 40 },
        },
      },
    ]);

    vi.spyOn(screenshotTool, 'execute').mockResolvedValueOnce({
      content: [
        { type: 'text', text: JSON.stringify({ success: true }) },
        { type: 'image', data: 'fakebase64', mimeType: 'image/png' },
      ],
      isError: false,
    });

    const res = await tool.execute({ tabId: 1, index: 12, zoom: 2.5 });
    expect(res.isError).toBe(false);
    const parsed = JSON.parse((res.content[0] as any).text);
    expect(parsed.extractionTrack).toBe('super-sampled-crop');
    expect(parsed.zoom).toBe(2.5);
  });

  it('discovers page media, subtitles, streams, and canvas across frames while filtering segment flooding', async () => {
    (chrome.scripting.executeScript as any).mockResolvedValueOnce([
      {
        frameId: 0,
        result: {
          candidates: [
            {
              kind: 'video',
              url: 'blob:https://example.com/1234',
              title: 'Demo Stream',
              source: 'dom',
              isBlob: true,
            },
            {
              kind: 'stream',
              url: 'https://cdn.example.com/video/master.m3u8?token=abc',
              source: 'performance',
            },
            {
              kind: 'video',
              url: 'https://cdn.example.com/video/seg-001.ts',
              source: 'performance',
              isSegment: true,
            },
            {
              kind: 'subtitle',
              url: 'https://cdn.example.com/subs/en.vtt',
              title: 'English',
              language: 'en',
              source: 'dom',
            },
          ],
        },
      },
    ]);

    const res = await tool.execute({ tabId: 1, discover: true });
    expect(res.isError).toBe(false);
    const parsed = JSON.parse((res.content[0] as any).text);
    expect(parsed.success).toBe(true);
    expect(parsed.hasMseBlob).toBe(true);
    expect(
      parsed.resources.some((r: any) => r.kind === 'stream' && r.cliHint?.includes('ffmpeg')),
    ).toBe(true);
    expect(parsed.resources.some((r: any) => r.kind === 'subtitle' && r.downloadableDirectly)).toBe(
      true,
    );
    expect(parsed.resources.some((r: any) => r.url.includes('seg-001.ts'))).toBe(false);
  });
});

describe('media-discovery helpers', () => {
  it('keeps a video poster classified as an image and skips BrowserPaw overlay canvases', () => {
    document.body.innerHTML =
      '<video poster="https://example.com/poster"></video><canvas id="content"></canvas>' +
      '<div id="codex-agent-overlay-root"><canvas id="browserpaw-wave"></canvas></div>';
    const timingEntries = vi.fn(() => [
      { name: 'https://example.com/poster', initiatorType: 'video' },
      { name: 'https://example.com/actual.mp4', initiatorType: 'video' },
    ]);
    vi.stubGlobal('performance', { ...performance, getEntriesByType: timingEntries });
    try {
      const { candidates } = inPageCollectMediaCandidates(20);
      expect(
        candidates.filter((candidate) => candidate.url === 'https://example.com/poster'),
      ).toEqual([expect.objectContaining({ kind: 'image' })]);
      expect(candidates.filter((candidate) => candidate.kind === 'canvas')).toEqual([
        expect.objectContaining({ selector: '#content' }),
      ]);
      expect(candidates).toContainEqual(
        expect.objectContaining({ kind: 'video', url: 'https://example.com/actual.mp4' }),
      );
    } finally {
      vi.unstubAllGlobals();
      document.body.replaceChildren();
    }
  });

  it('sanitizes filenames across Windows reserved characters and device names', () => {
    expect(sanitizeDownloadFilename('CON', 'mp4')).toBe('CON_file.mp4');
    expect(sanitizeDownloadFilename('bad<>:"/\\|?*name.mp4')).toBe('bad_name.mp4');
    const merged = mergeAndRankDiscoveredMedia({
      pageUrl: 'https://example.com/watch',
      frameResults: [
        {
          frameId: 0,
          result: {
            candidates: [
              {
                kind: 'video',
                url: 'https://cdn.example.com/clip%20final.mp4?token=secret',
                source: 'dom',
              },
            ],
          },
        },
      ],
    });
    expect(merged.resources[0].suggestedFilename).toBe('clip final.mp4');
  });

  it('flags DRM media honestly without suggesting bypasses', () => {
    const merged = mergeAndRankDiscoveredMedia({
      pageUrl: 'https://example.com/watch',
      pageTitle: 'DRM Video',
      frameResults: [
        {
          frameId: 0,
          result: {
            candidates: [
              {
                kind: 'video',
                url: 'https://cdn.example.com/drm.mp4',
                source: 'dom',
                drmProtected: true,
              },
            ],
          },
        },
      ],
    });
    expect(merged.hasDrm).toBe(true);
    expect(merged.resources[0].recommendedAction).toBe('drm_protected');
    expect(merged.resources[0].downloadableDirectly).toBe(false);
  });
});
