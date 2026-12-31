import { describe, it, expect, vi } from 'vitest';

function buildSample(overrides: Record<string, unknown>) {
  return {
    treeString: '',
    elementCount: 0,
    interactiveCount: 0,
    compressionRatio: 1,
    indexMap: {},
    indexedElements: [],
    pages_up: 0,
    pages_down: 0,
    scrollInfo: { pages_up: 0, pages_down: 0 },
    ...overrides,
  };
}

async function runReadDom(
  args: Record<string, unknown>,
  sample: Record<string, unknown>,
  axNodes: unknown[],
) {
  const mod = await import('../entrypoints/background/tools/browser/read-dom');
  const engine = await import('../entrypoints/background/tools/browser/in-page-engine');
  const { cdpSessionManager } = await import('../utils/cdp-session-manager');
  const pageSpy = vi
    .spyOn(engine, 'executeInPage')
    .mockResolvedValue([{ frameId: 0, result: { ...sample } }] as any);
  const attachedSpy = vi.spyOn(cdpSessionManager, 'isAttached').mockReturnValue(true);
  const cdpSpy = vi
    .spyOn(cdpSessionManager, 'sendCommand')
    .mockResolvedValue({ nodes: axNodes } as any);
  (mod.readDOMTool as any).resolveAffinityTab = async () => ({
    id: 1,
    url: 'https://x.test',
    title: 'X',
  });

  const res = await mod.readDOMTool.execute(args as any);
  pageSpy.mockRestore();
  attachedSpy.mockRestore();
  cdpSpy.mockRestore();
  return JSON.parse(res.content[0].text as string);
}

describe('chrome_read_dom AX fusion frame identity', () => {
  it('does not let a main-frame AX node mutate a same-id/name subframe element, but fuses a matching backendNodeId', async () => {
    const sample = buildSample({
      treeString: [
        '[1] div "Same" #shared',
        '[2] div "Same" #shared',
        '[3] div "Same" #shared',
      ].join('\n'),
      elementCount: 3,
      interactiveCount: 2,
      indexMap: {
        1: { selector: 'div', tagName: 'div' },
        2: { selector: 'div', frameId: '2', tagName: 'div' },
        3: { selector: 'div', frameId: '2', tagName: 'div' },
      },
      indexedElements: [
        {
          index: 1,
          tagName: 'div',
          text: 'Same',
          attributes: { id: 'shared' },
          rect: { x: 0, y: 0, width: 10, height: 10 },
          isInteractive: false,
        },
        {
          index: 2,
          tagName: 'div',
          text: 'Same',
          attributes: { id: 'shared' },
          rect: { x: 0, y: 0, width: 10, height: 10 },
          isInteractive: false,
        },
        {
          index: 3,
          tagName: 'div',
          text: 'Same',
          attributes: { id: 'shared' },
          backendNodeId: 222,
          rect: { x: 0, y: 0, width: 10, height: 10 },
          isInteractive: false,
        },
      ],
    });

    const axNodes = [
      {
        nodeId: '1',
        role: { value: 'RootWebArea' },
        frameId: 'main-token',
      },
      {
        frameId: 'main-token',
        role: { value: 'button' },
        name: { value: 'Same' },
        properties: [{ name: 'id', value: { value: 'shared' } }],
      },
      {
        frameId: '2',
        role: { value: 'link' },
        name: { value: 'Same' },
        backendDOMNodeId: 222,
        properties: [{ name: 'id', value: { value: 'shared' } }],
      },
    ];

    const payload = await runReadDom({ includeDetails: true }, sample, axNodes);
    const byIndex = new Map<number, any>(
      payload.indexedElements.map((element: any) => [element.index, element]),
    );

    expect(byIndex.get(1).role).toBe('button');
    expect(byIndex.get(1).isInteractive).toBe(true);
    expect(byIndex.get(2).role).toBeUndefined();
    expect(byIndex.get(2).isInteractive).toBe(false);
    expect(byIndex.get(3).role).toBe('link');
    expect(byIndex.get(3).isInteractive).toBe(true);
  });

  it('still fuses a unique same-frame name in the main frame', async () => {
    const sample = buildSample({
      treeString: '[1] div "Only Here"',
      elementCount: 1,
      interactiveCount: 1,
      indexMap: { 1: { selector: 'div', tagName: 'div' } },
      indexedElements: [
        {
          index: 1,
          tagName: 'div',
          text: 'Only Here',
          attributes: {},
          rect: { x: 0, y: 0, width: 10, height: 10 },
          isInteractive: false,
        },
      ],
    });
    const axNodes = [
      { nodeId: '1', role: { value: 'RootWebArea' }, frameId: 'main-token' },
      { frameId: 'main-token', role: { value: 'button' }, name: { value: 'Only Here' } },
    ];

    const payload = await runReadDom({ includeDetails: true }, sample, axNodes);
    expect(payload.indexedElements[0].role).toBe('button');
    expect(payload.indexedElements[0].isInteractive).toBe(true);
  });

  it('does not force-attach CDP for AX fusion when no debugger session is attached', async () => {
    const mod = await import('../entrypoints/background/tools/browser/read-dom');
    const engine = await import('../entrypoints/background/tools/browser/in-page-engine');
    const { cdpSessionManager } = await import('../utils/cdp-session-manager');
    const sample = buildSample({
      treeString: '[1] div "Only Here"',
      elementCount: 1,
      interactiveCount: 0,
      indexMap: { 1: { selector: 'div', tagName: 'div' } },
      indexedElements: [
        {
          index: 1,
          tagName: 'div',
          text: 'Only Here',
          attributes: {},
          rect: { x: 0, y: 0, width: 10, height: 10 },
          isInteractive: false,
        },
      ],
    });
    const pageSpy = vi
      .spyOn(engine, 'executeInPage')
      .mockResolvedValue([{ frameId: 0, result: sample }] as any);
    const attachedSpy = vi.spyOn(cdpSessionManager, 'isAttached').mockReturnValue(false);
    const cdpSpy = vi.spyOn(cdpSessionManager, 'sendCommand');
    (mod.readDOMTool as any).resolveAffinityTab = async () => ({
      id: 1,
      url: 'https://x.test',
      title: 'X',
    });

    const res = await mod.readDOMTool.execute({ includeDetails: true } as any);
    pageSpy.mockRestore();
    attachedSpy.mockRestore();
    expect(cdpSpy).not.toHaveBeenCalled();
    cdpSpy.mockRestore();
    const payload = JSON.parse(res.content[0].text as string);
    expect(payload.indexedElements[0].role).toBeUndefined();
  });

  it('skips full-tree CDP AX fusion on large documents even when CDP is attached', async () => {
    const mod = await import('../entrypoints/background/tools/browser/read-dom');
    const engine = await import('../entrypoints/background/tools/browser/in-page-engine');
    const { cdpSessionManager } = await import('../utils/cdp-session-manager');
    const sample = buildSample({
      treeString: '[1] span "JavaScript"',
      elementCount: 1,
      interactiveCount: 0,
      documentNodeCount: 2500,
      indexMap: { 1: { selector: 'span', tagName: 'span' } },
      indexedElements: [
        {
          index: 1,
          tagName: 'span',
          text: 'JavaScript',
          attributes: {},
          rect: { x: 0, y: 0, width: 10, height: 10 },
          isInteractive: false,
        },
      ],
    });
    const pageSpy = vi
      .spyOn(engine, 'executeInPage')
      .mockResolvedValue([{ frameId: 0, result: sample }] as any);
    const attachedSpy = vi.spyOn(cdpSessionManager, 'isAttached').mockReturnValue(true);
    const cdpSpy = vi.spyOn(cdpSessionManager, 'sendCommand');
    (mod.readDOMTool as any).resolveAffinityTab = async () => ({
      id: 1,
      url: 'https://en.wikipedia.org/wiki/JavaScript',
      title: 'JavaScript',
    });

    const res = await mod.readDOMTool.execute({ includeDetails: true } as any);
    pageSpy.mockRestore();
    attachedSpy.mockRestore();
    expect(cdpSpy).not.toHaveBeenCalled();
    cdpSpy.mockRestore();
    const payload = JSON.parse(res.content[0].text as string);
    expect(payload.indexedElements[0].role).toBeUndefined();
  });
});

describe('chrome_read_dom pagination continuation lines', () => {
  it('ranks by label without changing refs or dropping rows, even when fast was requested', async () => {
    const elements = ['Back', 'Continue', 'Save', 'Save', 'Save'].map((text, position) => ({
      index: position + 1,
      tagName: 'button',
      text,
      attributes: position === 2 ? { disabled: 'true' } : {},
      rect: { x: 0, y: 10, width: 50, height: 12 },
      isInteractive: true,
    }));
    const sample = buildSample({
      treeString: elements
        .map((entry) => '[' + entry.index + '] button "' + entry.text + '"')
        .join('\n'),
      elementCount: elements.length,
      interactiveCount: elements.length,
      indexMap: Object.fromEntries(elements.map((entry) => [entry.index, { tagName: 'button' }])),
      indexedElements: elements,
    });
    const top = await runReadDom(
      { hint: 'Save', fast: true, limit: 2, includeDetails: true },
      sample,
      [],
    );
    expect(top.hintSummary).toMatchObject({
      matchedElements: 3,
      actionableMatches: 2,
      topMatches: 2,
      ambiguousBest: true,
    });
    expect(top.treeString).toBe('[4] button "Save"\n[5] button "Save"');
    expect(top.totalElements).toBe(5);
    expect(top.nextCursor).toBe(2);
    const rest = await runReadDom({ hint: 'Save', cursor: top.nextCursor }, sample, []);
    expect(rest.treeString).toBe('[3] button "Save"\n[1] button "Back"\n[2] button "Continue"');
    const none = await runReadDom({ hint: 'unmatched-marker' }, sample, []);
    expect(none.hintSummary).toMatchObject({ matchedElements: 0, ambiguousBest: false });
    expect(none.treeString).toBe(sample.treeString);
    expect(JSON.stringify(none)).not.toContain('unmatched-marker');
    const clipped = await runReadDom({ hint: 'Save', maxChars: 12 }, sample, []);
    expect(clipped.hintSummary).toMatchObject({ scope: 'loaded', partial: true });
    const limited = await runReadDom(
      { hint: 'Save', viewportOnly: true },
      { ...sample, scanTruncated: true },
      [],
    );
    expect(limited.hintSummary).toMatchObject({ scope: 'viewport', partial: true });
  });

  it('keeps select omission lines with their element block across pages', async () => {
    const sample = buildSample({
      treeString: ['[1] button "A"', '~ ... 3 more options', '[2] button "B"'].join('\n'),
      elementCount: 2,
      interactiveCount: 2,
      indexMap: {
        1: { selector: 'button', tagName: 'button' },
        2: { selector: 'button', tagName: 'button' },
      },
      indexedElements: [
        {
          index: 1,
          tagName: 'button',
          text: 'A',
          attributes: {},
          rect: { x: 0, y: 0, width: 10, height: 10 },
          isInteractive: true,
        },
        {
          index: 2,
          tagName: 'button',
          text: 'B',
          attributes: {},
          rect: { x: 0, y: 0, width: 10, height: 10 },
          isInteractive: true,
        },
      ],
    });

    const page1 = await runReadDom({ cursor: 0, limit: 1 }, sample, []);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBe(1);
    expect(page1.treeString).toContain('[1] button "A"');
    expect(page1.treeString).toContain('~ ... 3 more options');
    expect(page1.treeString).not.toContain('[2]');
    expect(page1.treeString.split('~').length - 1).toBe(1);

    const page2 = await runReadDom({ cursor: 1, limit: 1 }, sample, []);
    expect(page2.hasMore).toBe(false);
    expect(page2.treeString).toContain('[2] button "B"');
    expect(page2.treeString).not.toContain('~ ... 3 more options');
    expect(page2.treeString.split('~').length - 1).toBe(0);
  });

  it('skips AX fusion when candidate div/span elements lack matchable identity or reside in subframes without backendNodeId', async () => {
    const { needsAxFusion } = await import('../entrypoints/background/tools/browser/read-dom-ax');
    expect(
      needsAxFusion(
        [
          {
            index: 1,
            tagName: 'div',
            attributes: {},
            rect: { x: 0, y: 0, width: 10, height: 10 },
            isInteractive: false,
          },
          {
            index: 2,
            tagName: 'span',
            text: 'Subframe label',
            attributes: { id: 'sub-1' },
            rect: { x: 0, y: 0, width: 10, height: 10 },
            isInteractive: false,
          },
        ],
        {
          1: { selector: 'div', tagName: 'div' },
          2: { selector: 'span', frameId: '2', tagName: 'span' },
        },
      ),
    ).toBe(false);

    expect(
      needsAxFusion(
        [
          {
            index: 1,
            tagName: 'div',
            text: 'Clickable card',
            attributes: {},
            rect: { x: 0, y: 0, width: 10, height: 10 },
            isInteractive: false,
          },
        ],
        { 1: { selector: 'div', tagName: 'div' } },
      ),
    ).toBe(true);
  });
});
