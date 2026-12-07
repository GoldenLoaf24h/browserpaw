import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { parseCommand } from 'chrome-mcp-shared';
import { handleBrowserCall } from './browser-dispatch';
import { dispatchCommand } from './command-dispatch';
import { classifyTabIntent } from './commands-context';
import { appendEventLog } from './event-log';
import { activateRecipeCandidate, saveRecipeCandidate } from './learned-recipes';
import { recordSiteOutcome } from './site-memory';

jest.mock('./browser-dispatch', () => ({
  handleBrowserCall: jest.fn(),
  updateRecipeRecording: jest.fn(),
}));

const mockBrowserCall = jest.mocked(handleBrowserCall);

function callResult(payload: Record<string, unknown>, isError = false) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError,
  };
}

describe('context commands and awareness aggregation', () => {
  let homeDir: string;
  const previousHome = process.env.BROWSERPAW_HOME;

  beforeEach(() => {
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-context-'));
    process.env.BROWSERPAW_HOME = homeDir;
    mockBrowserCall.mockReset();
  });

  afterEach(() => {
    if (previousHome === undefined) delete process.env.BROWSERPAW_HOME;
    else process.env.BROWSERPAW_HOME = previousHome;
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  it('classifies common tab intents deterministically', () => {
    expect(classifyTabIntent('chrome://extensions')).toBe('browser');
    expect(classifyTabIntent('http://127.0.0.1:3000/dev')).toBe('local');
    expect(classifyTabIntent('https://github.com/org/repo/issues/1')).toBe('code');
    expect(classifyTabIntent('https://docs.python.org/3/library/')).toBe('docs');
    expect(classifyTabIntent('https://www.google.com/search?q=browserpaw')).toBe('search');
    expect(classifyTabIntent('https://x.com/home')).toBe('social');
    expect(classifyTabIntent('https://www.youtube.com/watch?v=123')).toBe('media');
    expect(classifyTabIntent('https://mail.google.com/mail/u/0/')).toBe('mail');
    expect(classifyTabIntent('https://www.notion.so/workspace')).toBe('work');
    expect(classifyTabIntent('https://www.amazon.com/dp/B000')).toBe('shopping');
    expect(classifyTabIntent('https://example.org/about')).toBe('web');
  });

  it('aggregates active tab, ranked related tabs, tasks, frequent domains, recipes, and site memory', async () => {
    recordSiteOutcome(
      {
        hostOrUrl: 'docs.example.test',
        verdict: 'browser_required',
        code: 'JS_SHELL',
        reason: 'SPA mount point.',
      },
      { homeDir },
    );
    const saved = saveRecipeCandidate(
      {
        id: 'docs-reader',
        name: 'Docs Reader',
        domains: ['docs.example.test'],
        steps: [['text', '--content']],
      },
      homeDir,
    );
    activateRecipeCandidate(saved.recipe, homeDir);
    saveRecipeCandidate(
      {
        id: 'draft-reader',
        name: 'Draft Reader',
        domains: ['draft.example.test'],
        steps: [['text', '--content']],
      },
      homeDir,
    );
    for (let index = 0; index < 5; index++) {
      appendEventLog({
        type: 'command_completed',
        command: 'webfetch',
        ok: true,
        domain: 'frequent.example.test',
      });
    }
    appendEventLog({
      type: 'command_completed',
      command: 'webfetch',
      ok: true,
      domain: 'docs.example.test',
    });

    mockBrowserCall.mockImplementation(async (name) => {
      if (name === 'chrome_task') {
        return callResult({
          ok: true,
          action: 'list',
          tasks: [
            {
              id: '11111111-1111-4111-8111-111111111111',
              name: 'research',
              status: 'active',
              currentTabId: 20,
              pageCount: 1,
              updatedAt: Date.now(),
            },
          ],
          staleCount: 0,
          staleActiveCount: 0,
        });
      }
      if (name === 'get_windows_and_tabs') {
        return callResult({
          browserInstanceId: 'inst-1',
          windows: [
            {
              windowId: 1,
              focused: true,
              tabs: [
                {
                  tabId: 10,
                  windowId: 1,
                  url: 'https://user:secret@docs.example.test/guide/intro',
                  title: 'Guide Intro',
                  active: true,
                  status: 'complete',
                  discarded: false,
                  isAgentManaged: false,
                  groupId: 7,
                  openerTabId: 11,
                  pinned: true,
                },
                {
                  tabId: 11,
                  windowId: 1,
                  url: 'https://other.example.test/index',
                  title: 'Opener Tab',
                  active: false,
                  status: 'complete',
                  discarded: false,
                  isAgentManaged: false,
                },
                {
                  tabId: 12,
                  windowId: 1,
                  url: 'https://grouped.example.test/ref',
                  title: 'Same Group',
                  active: false,
                  status: 'complete',
                  discarded: false,
                  isAgentManaged: false,
                  groupId: 7,
                },
                {
                  tabId: 13,
                  windowId: 1,
                  url: 'https://child.example.test/detail',
                  title: 'Opened From Active',
                  active: false,
                  status: 'complete',
                  discarded: false,
                  isAgentManaged: false,
                  openerTabId: 10,
                },
                {
                  tabId: 14,
                  windowId: 1,
                  url: 'https://window-peer.example.test/page',
                  title: 'Same Window Peer',
                  active: false,
                  status: 'complete',
                  discarded: false,
                  isAgentManaged: false,
                },
              ],
            },
            {
              windowId: 2,
              focused: false,
              tabs: [
                {
                  tabId: 20,
                  windowId: 2,
                  url: 'https://docs.example.test/api',
                  title: 'API Docs',
                  active: true,
                  status: 'complete',
                  discarded: false,
                  isAgentManaged: true,
                },
                {
                  tabId: 21,
                  windowId: 2,
                  url: 'https://unrelated.example.test/',
                  title: 'Unrelated Window Tab',
                  active: false,
                  status: 'complete',
                  discarded: false,
                  isAgentManaged: false,
                },
              ],
            },
          ],
        });
      }
      throw new Error(`Unexpected call: ${name}`);
    });

    const response = await dispatchCommand(
      parseCommand(['context', '--limit', '10']),
      new AbortController().signal,
    );
    expect(response.isError).toBe(false);
    const data = response.structuredContent as Record<string, any>;

    expect(data.browser).toMatchObject({
      connected: true,
      browserInstanceId: 'inst-1',
      windowCount: 2,
      tabCount: 7,
      agentTabCount: 1,
      focusedWindowId: 1,
    });
    expect(data.activeTab).toMatchObject({
      tabId: 10,
      domain: 'docs.example.test',
      url: 'https://docs.example.test/guide/intro',
      intent: 'docs',
      selectionSource: 'focused_window',
      groupId: 7,
      pinned: true,
    });
    expect(JSON.stringify(data.activeTab)).not.toContain('secret');
    expect(data.activeTab.siteMemory).toMatchObject({
      domain: 'docs.example.test',
      verdict: 'browser_required',
    });
    expect(data.activeTab.matchingRecipes).toEqual([
      expect.objectContaining({ id: 'docs-reader', status: 'active' }),
    ]);
    expect(
      data.relatedTabs.map((tab: Record<string, unknown>) => [tab.tabId, tab.relation]),
    ).toEqual([
      [12, 'same_group'],
      [11, 'opener'],
      [13, 'opened_from'],
      [20, 'same_domain'],
      [14, 'same_window'],
    ]);
    expect(data.tasks).toMatchObject({ total: 1, activeCount: 1 });
    expect(data.frequentDomains).toEqual([
      { domain: 'frequent.example.test', count: 5 },
      {
        domain: 'docs.example.test',
        count: 1,
        siteMemory: { verdict: 'browser_required', preferredMethod: 'browser' },
      },
    ]);
    expect(data.recipes.candidateCount).toBe(1);
    expect(data.recipes.activeCount).toBeGreaterThanOrEqual(1);
    expect(data.recipes.suggestions).toEqual([
      {
        domain: 'frequent.example.test',
        count: 5,
        suggestedCommand: 'browserpaw recipe record start --task <TASK_ID>',
      },
    ]);
    expect(data.siteMemory).toMatchObject({
      total: 1,
      browserRequiredCount: 1,
      httpOkCount: 0,
      browserRequiredDomains: ['docs.example.test'],
    });
  });

  it('supports --tab and --task focus selection and degrades cleanly when offline or --no-browser', async () => {
    mockBrowserCall.mockImplementation(async (name) => {
      if (name === 'chrome_task') {
        return callResult({
          ok: true,
          action: 'list',
          tasks: [
            {
              id: '22222222-2222-4222-8222-222222222222',
              name: 'focused-task',
              status: 'active',
              currentTabId: 44,
              pageCount: 1,
              updatedAt: Date.now(),
            },
          ],
        });
      }
      return callResult({ error: 'Extension disconnected' }, true);
    });

    const noBrowser = await dispatchCommand(
      parseCommand(['context', '--no-browser']),
      new AbortController().signal,
    );
    expect(noBrowser.structuredContent).toMatchObject({
      ok: true,
      browser: { connected: false, skipped: true, tabCount: 0 },
      activeTab: null,
    });
    expect(mockBrowserCall).toHaveBeenCalledTimes(1);
    expect(mockBrowserCall).toHaveBeenCalledWith(
      'chrome_task',
      { action: 'list' },
      undefined,
      expect.any(AbortSignal),
    );

    await expect(
      dispatchCommand(
        parseCommand(['context', '--no-browser', '--tab', '10']),
        new AbortController().signal,
      ),
    ).rejects.toThrow('--tab cannot be combined with --no-browser.');

    const offline = await dispatchCommand(parseCommand(['context']), new AbortController().signal);
    expect(offline.isError).toBe(false);
    expect(offline.structuredContent).toMatchObject({
      ok: true,
      browser: { connected: false, error: 'Extension disconnected' },
      activeTab: null,
    });

    mockBrowserCall.mockImplementation(async (name) => {
      if (name === 'chrome_task') {
        return callResult({
          ok: true,
          action: 'list',
          tasks: [
            {
              id: '22222222-2222-4222-8222-222222222222',
              name: 'focused-task',
              status: 'active',
              currentTabId: 44,
              pageCount: 1,
              updatedAt: Date.now(),
            },
          ],
        });
      }
      return callResult({
        browserInstanceId: 'inst-2',
        windows: [
          {
            windowId: 1,
            focused: true,
            tabs: [
              { tabId: 40, windowId: 1, url: 'https://a.example.test/', title: 'A', active: true },
              { tabId: 44, windowId: 1, url: 'https://b.example.test/', title: 'B', active: false },
            ],
          },
        ],
      });
    });

    const byTask = await dispatchCommand(
      parseCommand(['context', '--task', '22222222-2222-4222-8222-222222222222']),
      new AbortController().signal,
    );
    expect((byTask.structuredContent as Record<string, any>).activeTab).toMatchObject({
      tabId: 44,
      selectionSource: 'task_page',
    });
    expect((byTask.structuredContent as Record<string, any>).tasks.focusedTask).toMatchObject({
      id: '22222222-2222-4222-8222-222222222222',
      currentTabId: 44,
    });

    await expect(
      dispatchCommand(parseCommand(['context', '--tab', '999']), new AbortController().signal),
    ).rejects.toThrow('Tab 999 was not found.');
  });

  it('runs context memory and context clear with zero browser calls and strict validation', async () => {
    recordSiteOutcome(
      {
        hostOrUrl: 'cf.example.test',
        verdict: 'browser_required',
        code: 'BROWSER_FALLBACK',
        vendor: 'Cloudflare',
        reason: 'Challenge',
      },
      { homeDir },
    );
    recordSiteOutcome(
      {
        hostOrUrl: 'ok.example.test',
        verdict: 'http_ok',
        code: 'HTTP_OK',
        reason: 'OK',
      },
      { homeDir },
    );

    const listed = await dispatchCommand(
      parseCommand(['context', 'memory', '--verdict', 'browser_required']),
      new AbortController().signal,
    );
    expect(listed.isError).toBe(false);
    expect(listed.structuredContent).toMatchObject({
      ok: true,
      total: 1,
      returned: 1,
      summary: { browserRequired: 1, httpOk: 1 },
    });
    expect(mockBrowserCall).not.toHaveBeenCalled();

    await expect(
      dispatchCommand(
        parseCommand(['context', 'memory', '--domain', 'https://cf.example.test']),
        new AbortController().signal,
      ),
    ).rejects.toThrow('--domain must be a bare public hostname');
    await expect(
      dispatchCommand(
        parseCommand(['context', 'memory', '--verdict', 'invalid']),
        new AbortController().signal,
      ),
    ).rejects.toThrow('--verdict must be browser_required or http_ok.');

    await expect(
      dispatchCommand(parseCommand(['context', 'clear']), new AbortController().signal),
    ).rejects.toThrow('Pass --yes to clear all local site memory');

    const clearedOne = await dispatchCommand(
      parseCommand(['context', 'clear', '--domain', 'cf.example.test']),
      new AbortController().signal,
    );
    expect(clearedOne.structuredContent).toMatchObject({
      ok: true,
      scope: 'domain',
      domain: 'cf.example.test',
      clearedCount: 1,
      remainingCount: 1,
    });

    const clearedAll = await dispatchCommand(
      parseCommand(['context', 'clear', '--yes']),
      new AbortController().signal,
    );
    expect(clearedAll.structuredContent).toMatchObject({
      ok: true,
      scope: 'all',
      clearedCount: 1,
      remainingCount: 0,
    });
    expect(mockBrowserCall).not.toHaveBeenCalled();
  });
});
