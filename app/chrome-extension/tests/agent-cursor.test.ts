import { describe, it, expect, vi, beforeEach } from 'vitest';
import { localizeCursorNote } from '../utils/agent-cursor-copy';
import {
  animateAgentCursor,
  formatAgentCursorAction,
  hideAgentCursor,
} from '../entrypoints/background/tools/browser/agent-cursor';
import fs from 'node:fs';
import path from 'node:path';

describe('Agent Cursor (Virtual Mouse) Tests', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('formats action notes with the visible target instead of a numeric ref', () => {
    expect(
      formatAgentCursorAction('click', {
        tagName: 'button',
        text: '  Sign\n in  ',
      }),
    ).toBe('Clicking button "Sign in"');
    expect(
      formatAgentCursorAction('hover', {
        tagName: 'a',
        attributes: { 'aria-label': 'Documentation' },
      }),
    ).toBe('Hovering over link "Documentation"');
    expect(
      formatAgentCursorAction('double_click', {
        tagName: 'input',
        inputType: 'search',
        attributes: { placeholder: 'Search BrowserPaw' },
      }),
    ).toBe('Double-clicking search box "Search BrowserPaw"');
    expect(
      formatAgentCursorAction('click', {
        tagName: 'button',
        text: 'Visible label',
        attributes: { 'aria-label': 'ARIA label' },
      }),
    ).toBe('Clicking button "ARIA label"');
    expect(
      formatAgentCursorAction('click', {
        tagName: 'input',
        text: '   ',
        attributes: { placeholder: 'Email address' },
      }),
    ).toBe('Clicking input "Email address"');
    expect(
      formatAgentCursorAction('click', {
        tagName: 'span',
        role: 'presentation',
        text: 'Open menu',
      }),
    ).toBe('Clicking "Open menu"');
    expect(
      formatAgentCursorAction('click', {
        tagName: 'div',
        role: 'generic',
      }),
    ).toBe('Clicking');
    expect(formatAgentCursorAction('click', { tagName: 'visual_target' })).toBe('Clicking');
    expect(formatAgentCursorAction('right_click')).toBe('Right-clicking');
    expect(formatAgentCursorAction('click', { tagName: 'button', text: 'x'.repeat(80) })).toMatch(
      /^Clicking button "x{41}\.\.\."$/,
    );
    expect(formatAgentCursorAction('click', { tagName: 'button', text: '[654]' })).toBe(
      'Clicking button',
    );
    expect(formatAgentCursorAction('click', { tagName: 'button', text: '2' })).toBe(
      'Clicking button "2"',
    );
  });

  it('translates built-in cursor captions without changing target text or echoing private fields', () => {
    const note = formatAgentCursorAction('click', { tagName: 'button', text: 'Save draft' });
    expect(localizeCursorNote(note, true)).toBe('点击「Save draft」');
    expect(localizeCursorNote(note, false)).toBe('Clicking button "Save draft"');
    expect(localizeCursorNote('Scrolling back up', true)).toBe('向上滚动');
    expect(localizeCursorNote('Clicking through an explanation', true)).toBe(
      'Clicking through an explanation',
    );
    for (const attributes of [
      { type: 'password' },
      { autocomplete: 'section-cart cc-number' },
      { autocomplete: 'one-time-code' },
    ]) {
      expect(
        formatAgentCursorAction('fill', { tagName: 'input', text: 'do-not-echo', attributes }),
      ).not.toContain('do-not-echo');
    }
  });

  it('verifies cursor asset cursor-chat.png exists and has valid PNG header', () => {
    const assetPath = path.resolve(__dirname, '../public/images/cursor-chat.png');
    expect(fs.existsSync(assetPath)).toBe(true);

    const buf = fs.readFileSync(assetPath);
    // PNG signature: 89 50 4E 47 0D 0A 1A 0A
    expect(buf[0]).toBe(0x89);
    expect(buf[1]).toBe(0x50);
    expect(buf[2]).toBe(0x4e);
    expect(buf[3]).toBe(0x47);
    expect(buf.length).toBeGreaterThan(1000);
  });

  it('sends AGENT_CURSOR_MOVE with expected coordinates and sequence', async () => {
    let sentMessage: any = null;
    (globalThis as any).chrome = {
      runtime: {
        onMessage: { addListener: vi.fn() },
      },
      tabs: {
        sendMessage: vi.fn().mockImplementation(async (_tabId, msg) => {
          sentMessage = msg;
          return { ok: true };
        }),
      },
    };

    // Animate with immediate: true to skip wait
    await animateAgentCursor(101, 350, 420, { immediate: true });

    expect(sentMessage).toBeTruthy();
    expect(sentMessage.type).toBe('AGENT_CURSOR_MOVE');
    expect(sentMessage.x).toBe(350);
    expect(sentMessage.y).toBe(420);
    expect(typeof sentMessage.moveSequence).toBe('number');
  });

  it('safely handles timeouts without throwing when waiting for arrival', async () => {
    (globalThis as any).chrome = {
      runtime: {
        onMessage: { addListener: vi.fn() },
      },
      tabs: {
        sendMessage: vi.fn().mockResolvedValue({ ok: true }),
      },
    };

    const start = Date.now();
    // Wait with a short 50ms timeout
    await animateAgentCursor(102, 100, 200, { waitForArrival: true, timeoutMs: 50 });
    const elapsed = Date.now() - start;

    expect(elapsed).toBeGreaterThanOrEqual(40);
  });

  it('sends AGENT_CURSOR_HIDE on hideAgentCursor', async () => {
    let sentMessage: any = null;
    (globalThis as any).chrome = {
      runtime: {
        onMessage: { addListener: vi.fn() },
      },
      tabs: {
        sendMessage: vi.fn().mockImplementation(async (_tabId, msg) => {
          sentMessage = msg;
          return { ok: true };
        }),
      },
    };

    await hideAgentCursor(103);
    expect(sentMessage).toBeTruthy();
    expect(sentMessage.type).toBe('AGENT_CURSOR_HIDE');
  });

  it('verifies content script initializes cursor with strict hidden state', () => {
    const contentScriptPath = path.resolve(__dirname, '../entrypoints/agent-cursor.content.ts');
    const source = fs.readFileSync(contentScriptPath, 'utf-8');

    // Verify cursorContainer is styled hidden and opacity 0 on mount
    expect(source).toContain("cursorContainer.style.opacity = '0'");
    expect(source).toContain("cursorContainer.style.visibility = 'hidden'");
    // Verify renderCursor hides cursor when vis <= 0.001
    expect(source).toContain('if (vis <= 0.001)');
    // Verify initial call to renderCursor()
    expect(source).toContain('renderCursor();');
  });

  it('verifies human intervention ignores enter key in input elements and cleans up on cancel', () => {
    const contentScriptPath = path.resolve(__dirname, '../entrypoints/agent-cursor.content.ts');
    const source = fs.readFileSync(contentScriptPath, 'utf-8');

    const banner = source.slice(
      source.indexOf("if (message.type === 'HUMAN_INTERVENTION_REQUEST')"),
      source.indexOf("if (message.type === 'HUMAN_INTERVENTION_CANCEL')"),
    );
    expect(banner).not.toContain("'Enter'");
    expect(banner).toContain('if (!event.isTrusted) return');
    expect(banner).toContain("continueBtn.addEventListener('click', onDone)");
    expect(banner).toContain("window.removeEventListener('pagehide', onPageHide)");
    expect(source).toContain('activeInterventionCleanup');
    expect(source).toContain('window.removeEventListener');
  });

  it('verifies action note passing and last cursor position tracking in background', async () => {
    let sentMoveMessage: any = null;
    let sentClickMessage: any = null;
    let sentNoteMessage: any = null;
    (globalThis as any).chrome = {
      runtime: {
        onMessage: { addListener: vi.fn() },
      },
      tabs: {
        sendMessage: vi.fn().mockImplementation(async (_tabId, msg) => {
          if (msg.type === 'AGENT_CURSOR_MOVE') sentMoveMessage = msg;
          if (msg.type === 'AGENT_CURSOR_CLICK') sentClickMessage = msg;
          if (msg.type === 'AGENT_CURSOR_SET_NOTE') sentNoteMessage = msg;
          return { ok: true };
        }),
      },
    };

    const { animateAgentCursorClick, getLastKnownCursorPosition, setAgentCursorNote } =
      await import('../entrypoints/background/tools/browser/agent-cursor');

    await animateAgentCursor(105, 520, 640, {
      immediate: true,
      actionNote: 'Clicking submit button',
    });

    expect(sentMoveMessage).toBeTruthy();
    expect(sentMoveMessage.type).toBe('AGENT_CURSOR_MOVE');
    expect(sentMoveMessage.x).toBe(520);
    expect(sentMoveMessage.y).toBe(640);
    expect(sentMoveMessage.actionNote).toBe('Clicking submit button');

    const lastPos = getLastKnownCursorPosition(105);
    expect(lastPos).toEqual({ x: 520, y: 640 });

    // Subsequent move forwards previous coordinates (fromX, fromY) to eliminate teleportation
    let sentSecondMove: any = null;
    (globalThis as any).chrome.tabs.sendMessage.mockImplementationOnce(
      async (_tabId: number, msg: any) => {
        sentSecondMove = msg;
        return { ok: true };
      },
    );
    await animateAgentCursor(105, 700, 800, { immediate: true });
    expect(sentSecondMove.fromX).toBe(520);
    expect(sentSecondMove.fromY).toBe(640);
    expect(sentSecondMove.x).toBe(700);
    expect(sentSecondMove.y).toBe(800);

    await animateAgentCursorClick(105, 520, 640, 'Clicking submit button');
    expect(sentClickMessage).toBeTruthy();
    expect(sentClickMessage.type).toBe('AGENT_CURSOR_CLICK');
    expect(sentClickMessage.actionNote).toBe('Clicking submit button');

    await setAgentCursorNote(105, 'Scrolling timeline', 3000);
    expect(sentNoteMessage).toBeTruthy();
    expect(sentNoteMessage.type).toBe('AGENT_CURSOR_SET_NOTE');
    expect(sentNoteMessage.note).toBe('Scrolling timeline');
    expect(sentNoteMessage.durationMs).toBe(3000);
  });

  it('verifies content script contains actionTooltip badge, smooth width morph without blinking caret, and zero-teleportation mechanics', () => {
    const contentScriptPath = path.resolve(__dirname, '../entrypoints/agent-cursor.content.ts');
    const source = fs.readFileSync(contentScriptPath, 'utf-8');

    // Tooltip badge element with smooth non-linear width transition and no blinking caret
    expect(source).toContain('codex-agent-tooltip');
    expect(source).toContain('bp-bubble-resize');
    expect(source).not.toContain('codex-agent-caret');
    expect(source).toContain('showActionNote');
    expect(source).toContain('hideActionNote');
    expect(source).toContain('updateTooltipPosition');

    // Cross-navigation position persistence via background fromX/fromY (anti-bot stealth: no sessionStorage)
    expect(source).not.toContain('browserpaw_agent_cursor_last_pos');
    expect(source).not.toContain('sessionStorage.setItem');
    expect(source).toContain('fromX');
    expect(source).toContain('fromY');

    // Strictly prohibited mouse teleportation: natural entry gliding instead of instant snapping
    expect(source).toContain('hasInteracted = true');

    expect(source).not.toContain('autoIdleTimer');
    expect(source).not.toContain("window.addEventListener('mousemove'");
    expect(source).toContain('scrollIntent.reached(');
    expect(source).toContain("window.addEventListener('wheel'");
    expect(source).toContain('AGENT_CURSOR_SET_NOTE');
  });

  it('verifies smart-scroll incorporates cursor gliding, note support, and progressive multi-step wheel easing', () => {
    const smartScrollPath = path.resolve(
      __dirname,
      '../entrypoints/background/tools/browser/smart-scroll.ts',
    );
    const source = fs.readFileSync(smartScrollPath, 'utf-8');

    // Animate cursor before scrolling
    expect(source).toContain('animateAgentCursor');
    expect(source).toContain('actionNote: scrollLabel');
    expect(source).toContain('Scrolling down timeline');

    // Progressive multi-step wheel easing with exact accumulated step tracking
    expect(source).toContain('Math.cos((Math.PI * i) / STEPS)');
    expect(source).toContain('accumulatedX += stepX');
    expect(source).toContain('accumulatedY += stepY');
  });

  it('verifies content script distinguishes CDP events from user takeover and avoids stalling when cursor is off', () => {
    const contentScriptPath = path.resolve(__dirname, '../entrypoints/agent-cursor.content.ts');
    const source = fs.readFileSync(contentScriptPath, 'utf-8');

    expect(source).toContain('matchesInput(event, expectedClick)');
    expect(source).toContain('matchesInput(event, expectedWheel)');
    expect(source).toContain('event instanceof KeyboardEvent');
    expect(source).toContain('!event.isTrusted');

    // cursorMode === 'off' sends arrival callback to prevent stalling
    expect(source).toContain("if (cursorMode === 'off')");
    expect(source).toContain('triggerArrivalCallback(moveSequence);');

    // Superseded moveSequence acknowledges previous sequence immediately
    expect(source).toContain(
      'if (pendingMoveSequence !== null && pendingMoveSequence !== moveSequence)',
    );
  });

  it('signals the visual press before physical input without waiting for motion to finish', () => {
    // 1. interact-index.ts
    const interactPath = path.resolve(
      __dirname,
      '../entrypoints/background/tools/browser/interact-index.ts',
    );
    const interactSrc = fs.readFileSync(interactPath, 'utf-8');
    expect(interactSrc).toContain('await animateAgentCursorClick(tabId, x, y, actNote);');
    expect(interactSrc).not.toMatch(/void animateAgentCursorClick\(/);
    expect(interactSrc).not.toContain('waitForArrival: true,');
    const dragSrc = fs.readFileSync(
      path.resolve(__dirname, '../entrypoints/background/tools/browser/interact-drag.ts'),
      'utf-8',
    );
    expect(dragSrc).toContain('animateAgentCursor(tabId, endPoint.x, endPoint.y,');
    expect(dragSrc).not.toContain('waitForArrival: true,');
    expect(dragSrc).not.toContain('await dragCursorArrivalPromise;');

    // 2. fill-core.ts
    const fillCorePath = path.resolve(
      __dirname,
      '../entrypoints/background/tools/browser/fill-core.ts',
    );
    const fillCoreSrc = fs.readFileSync(fillCorePath, 'utf-8');
    expect(fillCoreSrc).not.toContain('waitForArrival: true,');
    expect(fillCoreSrc).not.toMatch(
      /await animateAgentCursor\([\s\S]*?\);\s*void animateAgentCursorClick\(/,
    );
    expect(fillCoreSrc).toContain(
      'await animateAgentCursorClick(tabId, targetX, targetY, fillNote);',
    );

    // 3. batch-actions.ts
    const batchPath = path.resolve(
      __dirname,
      '../entrypoints/background/tools/browser/batch-actions.ts',
    );
    const batchSrc = fs.readFileSync(batchPath, 'utf-8');
    expect(batchSrc).not.toContain('waitForArrival: true,');
    expect(batchSrc).not.toMatch(/void animateAgentCursorClick\(/);
    expect(batchSrc).toContain(
      'await animateAgentCursorClick(tabId, targetX, targetY, batchActNote);',
    );
  });

  it('ignores failed and late phase deliveries and clears a previous handoff on retry', async () => {
    const {
      beginTabAgentActivity,
      endTabAgentActivity,
      relayAgentPhase,
      getLiveSwarmSnapshot,
      cleanupTabCursorState,
    } = await import('../entrypoints/background/tools/browser/agent-cursor');
    const sendMessage = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('chrome', { tabs: { sendMessage } });
    const allowed = async () => true;
    const event = { tabId: 222, phase: 'question', handoffReason: 'choose', agentId: 'codex-a' };
    const current = () =>
      getLiveSwarmSnapshot()
        .find((tab) => tab.tabId === 222)
        ?.agents.find((item) => item.agentId === 'codex-a');
    try {
      beginTabAgentActivity(222);
      endTabAgentActivity(222);
      sendMessage.mockRejectedValueOnce(new Error('closed'));
      expect(await relayAgentPhase(event, allowed)).toBe(false);
      expect(current()).toBeUndefined();
      expect(await relayAgentPhase(event, allowed)).toBe(true);
      expect(current()?.handoffReason).toBe('choose');
      expect(
        await relayAgentPhase(
          { tabId: 222, agentId: 'codex-a', phase: 'retrying', retryKey: 'other-path' },
          allowed,
        ),
      ).toBe(true);
      expect(current()?.handoffReason).toBeUndefined();
      sendMessage.mockImplementationOnce(async () => cleanupTabCursorState(222, true));
      expect(await relayAgentPhase(event, allowed)).toBe(false);
      expect(current()).toBeUndefined();
    } finally {
      cleanupTabCursorState(222, true);
      vi.unstubAllGlobals();
    }
  });

  it('relays allowlisted hooks only to recent quiet tabs without forwarding arbitrary hook fields', async () => {
    const { beginTabAgentActivity, endTabAgentActivity, relayAgentPhase, cleanupTabCursorState } =
      await import('../entrypoints/background/tools/browser/agent-cursor');
    const sendMessage = vi.fn().mockResolvedValue({ ok: true });
    const allowed = vi.fn(async () => true);
    const event = { tabId: 42, phase: 'thinking', documentId: 'document-A', prompt: 'untrusted' };
    vi.stubGlobal('chrome', { tabs: { sendMessage } });
    vi.useFakeTimers();
    try {
      expect(await relayAgentPhase(event, allowed)).toBe(false);
      beginTabAgentActivity(42, 'reading');
      expect(await relayAgentPhase(event, allowed)).toBe(false);
      endTabAgentActivity(42);
      sendMessage.mockClear();
      expect(await relayAgentPhase({ ...event, phase: 'free text' }, allowed)).toBe(false);
      expect(await relayAgentPhase(event, async () => false)).toBe(false);
      expect(sendMessage).not.toHaveBeenCalled();
      expect(await relayAgentPhase(event, allowed)).toBe(true);
      expect(await relayAgentPhase(event, allowed)).toBe(false);
      expect(sendMessage.mock.calls).toEqual([
        [
          42,
          {
            type: 'AGENT_PHASE',
            phase: 'thinking',
            agentId: 'primary',
            agentLabel: 'BrowserPaw',
            agentColor: '#F24E1E',
            role: 'primary',
          },
          { documentId: 'document-A' },
        ],
      ]);
      await vi.advanceTimersByTimeAsync(31_000);
      expect(await relayAgentPhase(event, allowed)).toBe(false);
      beginTabAgentActivity(42);
      endTabAgentActivity(42);
      const pending = relayAgentPhase(event, allowed);
      cleanupTabCursorState(42, true);
      expect(await pending).toBe(false);
      expect(await relayAgentPhase(event, allowed)).toBe(false);
    } finally {
      cleanupTabCursorState(42);
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('verifies background agent-cursor lifecycle cleanup on tab removal and reload', async () => {
    (globalThis as any).chrome = {
      runtime: {
        onMessage: { addListener: vi.fn() },
      },
      tabs: {
        sendMessage: vi.fn().mockResolvedValue({ ok: true }),
      },
    };

    const { animateAgentCursor, getLastKnownCursorPosition, cleanupTabCursorState } =
      await import('../entrypoints/background/tools/browser/agent-cursor');

    // Seed a position
    await animateAgentCursor(999, 150, 250, { immediate: true });
    expect(getLastKnownCursorPosition(999)).toEqual({ x: 150, y: 250 });

    // When tab 999 navigates/loads or is closed, cached position and pending arrivals are evicted
    cleanupTabCursorState(999);
    expect(getLastKnownCursorPosition(999)).toBeNull();

    // Verify background agent-cursor contains onRemoved and onUpdated listeners
    const agentCursorPath = path.resolve(
      __dirname,
      '../entrypoints/background/tools/browser/agent-cursor.ts',
    );
    const source = fs.readFileSync(agentCursorPath, 'utf-8');
    expect(source).toContain('chrome.tabs.onRemoved?.addListener');
    expect(source).toContain('chrome.tabs.onUpdated?.addListener');
    expect(source).toContain('cleanupTabCursorState(closedTabId)');
    expect(source).toContain('cleanupTabCursorState(updatedTabId, true)');
  });

  it('verifies double-click and multi-click dispatches animateAgentCursorClick per click across all tools', () => {
    // 1. interact-index.ts
    const interactPath = path.resolve(
      __dirname,
      '../entrypoints/background/tools/browser/interact-index.ts',
    );
    const interactSrc = fs.readFileSync(interactPath, 'utf-8');
    // Ensure second click in double_click has animateAgentCursorClick
    const dblMatch = interactSrc.match(/action === 'double_click'[\s\S]*?clickCount: 2/);
    expect(dblMatch).toBeTruthy();
    expect(dblMatch![0].match(/await animateAgentCursorClick\(/g)?.length).toBe(2);

    // 2. batch-actions.ts
    const batchPath = path.resolve(
      __dirname,
      '../entrypoints/background/tools/browser/batch-actions.ts',
    );
    const batchSrc = fs.readFileSync(batchPath, 'utf-8').replace(/\r\n/g, '\n');
    const batchDblMatch = batchSrc.match(
      /else if \(item\.type === 'double_click'\)[\s\S]*?(?=} else if \(item\.type === 'hover'\))/,
    );
    expect(batchDblMatch).toBeTruthy();
    expect(batchDblMatch![0].match(/await animateAgentCursorClick\(/g)?.length).toBe(2);
    expect(batchDblMatch![0].match(/setTimeout\(\w+, 35\)/g)).toHaveLength(2);

    // 3. interaction.ts ClickTool
    const interactionPath = path.resolve(
      __dirname,
      '../entrypoints/background/tools/browser/interaction.ts',
    );
    const interactionSrc = fs.readFileSync(interactionPath, 'utf-8').replace(/\r\n/g, '\n');
    // Legacy click delegates physical dispatch to the shared interact-index executor.
    expect(interactionSrc).toMatch(/await interactIndexTool\.execute\(\s*\{/);
  });

  it('verifies safe 350ms arrival timeout ceiling is enforced across tools without premature clipping', () => {
    const interactSrc = fs.readFileSync(
      path.resolve(__dirname, '../entrypoints/background/tools/browser/interact-index.ts'),
      'utf-8',
    );
    expect(interactSrc).not.toContain('timeoutMs: 200');
    expect(interactSrc).not.toContain('timeoutMs: 250');

    const fillCoreSrc = fs.readFileSync(
      path.resolve(__dirname, '../entrypoints/background/tools/browser/fill-core.ts'),
      'utf-8',
    );
    expect(fillCoreSrc).not.toContain('timeoutMs: 200');

    const batchSrc = fs.readFileSync(
      path.resolve(__dirname, '../entrypoints/background/tools/browser/batch-actions.ts'),
      'utf-8',
    );
    expect(batchSrc).not.toContain('timeoutMs: 200');
    expect(batchSrc).not.toContain('timeoutMs: 250');
  });

  it('verifies content script uses 3D depth press, bare expression badges, smooth bubble resize, and silences when cursor is off', () => {
    const contentScriptPath = path.resolve(__dirname, '../entrypoints/agent-cursor.content.ts');
    const source = fs.readFileSync(contentScriptPath, 'utf-8').replace(/\r\n/g, '\n');

    // 3D depth press replaces flat click ripples
    expect(source).toContain('bp-press-3d');
    expect(source).not.toContain('clickRipple');

    // Bare shoulder expressions replace corner .agent-phase dock
    expect(source).toContain('bp-pose-think');
    expect(source).toContain('bp-pose-ask');
    expect(source).toContain('bp-pose-snag');
    expect(source).toContain('bp-pose-fail');
    expect(source).not.toContain('.agent-phase');

    // Non-linear bubble resize replaces blinking typewriter caret
    expect(source).toContain('bp-bubble-resize');
    expect(source).not.toContain('caretRemoveTimer');
    expect(source).not.toContain('typewriterTimer');

    // cursorMode === 'off' guard in showActionNote and triggerClickAnimation
    expect(source).toContain("if (cursorMode === 'off') {\n      hideActionNote();\n      return;");
    expect(source).toContain(
      "const triggerClickAnimation = (clickX?: number, clickY?: number, note?: string) => {\n    if (cursorMode === 'off') return;",
    );

    expect(source).toContain("setPhase('idle')");
  });

  it('keeps a unique palette and unique names across tabs without stealing primary state on peer exit', async () => {
    const {
      beginTabAgentActivity,
      endTabAgentActivity,
      getLiveSwarmSnapshot,
      cleanupTabCursorState,
      relayAgentPhase,
    } = await import('../entrypoints/background/tools/browser/agent-cursor');
    const sendMessage = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('chrome', { tabs: { sendMessage } });
    const actors = (tabId: number) =>
      getLiveSwarmSnapshot().find((item) => item.tabId === tabId)?.agents ?? [];
    try {
      for (let index = 1; index <= 12; index++) {
        const identity = { agentId: 'codex-research-' + index, color: '#1ABCFE' as const };
        beginTabAgentActivity(300, 'reading', identity);
        endTabAgentActivity(300, 100, false, identity);
      }
      expect(new Set(actors(300).map((agent) => agent.color)).size).toBe(12);
      expect(new Set(actors(300).map((agent) => agent.label)).size).toBe(12);
      const last = actors(300)[0];
      for (const tabId of [301, 302]) {
        beginTabAgentActivity(tabId, 'reading', last);
        endTabAgentActivity(tabId, 100, false, last);
        expect(actors(tabId)[0]).toMatchObject({ color: last.color, label: last.label });
      }
      const peer = actors(300)[1];
      await relayAgentPhase(
        { tabId: 300, agentId: peer.agentId, phase: 'thinking', role: 'secondary' },
        async () => true,
      );
      expect(actors(300)[0].agentId).toBe(last.agentId);
      await relayAgentPhase({ tabId: 300, agentId: peer.agentId, phase: 'done' }, async () => true);
      expect(actors(300)[0].agentId).toBe(last.agentId);
      expect(actors(300).some((agent) => agent.agentId === peer.agentId)).toBe(false);
      expect(actors(301)).toHaveLength(1);
    } finally {
      for (const tabId of [300, 301, 302]) cleanupTabCursorState(tabId);
      vi.unstubAllGlobals();
    }
  });

  it('assigns deterministic swarm cursor colors, tracks primary/peer agents, and relays question/retrying phases', async () => {
    const {
      resolveAgentIdentity,
      beginTabAgentActivity,
      endTabAgentActivity,
      relayAgentPhase,
      getLiveSwarmSnapshot,
      cleanupTabCursorState,
    } = await import('../entrypoints/background/tools/browser/agent-cursor');
    const sendMessage = vi.fn().mockResolvedValue({ ok: true });
    const allowed = vi.fn(async () => true);
    vi.stubGlobal('chrome', { tabs: { sendMessage } });
    try {
      const alpha = resolveAgentIdentity({ agentId: 'research-alpha' });
      const alphaAgain = resolveAgentIdentity({ agentId: 'research-alpha' });
      const beta = resolveAgentIdentity({ agentId: 'checkout-beta' });
      expect(alpha.color).toBe(alphaAgain.color);
      expect(alpha.color).toMatch(/^#[0-9a-f]{6}$/i);
      expect(beta.color).toMatch(/^#[0-9a-f]{6}$/i);

      beginTabAgentActivity(77, 'acting', { agentId: 'research-alpha' });
      beginTabAgentActivity(77, 'reading', { agentId: 'checkout-beta' });
      const snapshot = getLiveSwarmSnapshot();
      const tabEntry = snapshot.find((item) => item.tabId === 77);
      expect(tabEntry).toBeTruthy();
      expect(tabEntry!.primaryAgentId).toBe('checkout-beta');
      expect(tabEntry!.agents.map((item) => item.agentId)).toEqual(
        expect.arrayContaining(['research-alpha', 'checkout-beta']),
      );
      endTabAgentActivity(77, 100, false, { agentId: 'research-alpha' });
      endTabAgentActivity(77, 100, false, { agentId: 'checkout-beta' });
      sendMessage.mockClear();

      expect(
        await relayAgentPhase(
          {
            tabId: 77,
            phase: 'question',
            agentId: 'research-alpha',
            handoffReason: 'choose',
          },
          allowed,
        ),
      ).toBe(true);
      expect(
        await relayAgentPhase(
          {
            tabId: 77,
            phase: 'retrying',
            agentId: 'research-alpha',
            retryKey: 'retry-1',
          },
          allowed,
        ),
      ).toBe(true);
      expect(sendMessage).toHaveBeenCalledWith(
        77,
        expect.objectContaining({
          type: 'AGENT_PHASE',
          phase: 'question',
          agentId: 'research-alpha',
          handoffReason: 'choose',
          peers: expect.arrayContaining([
            expect.objectContaining({
              agentId: 'checkout-beta',
              role: 'primary',
              phase: 'done',
            }),
          ]),
        }),
        { frameId: 0 },
      );
      expect(sendMessage).toHaveBeenCalledWith(
        77,
        expect.objectContaining({
          type: 'AGENT_PHASE',
          phase: 'retrying',
          agentId: 'research-alpha',
          retryKey: 'retry-1',
        }),
        { frameId: 0 },
      );
    } finally {
      cleanupTabCursorState(77);
      vi.unstubAllGlobals();
    }
  });

  it('verifies 90% cursor scaling and cross-tab seamless physical Bezier trajectory', async () => {
    const contentScriptPath = path.resolve(__dirname, '../entrypoints/agent-cursor.content.ts');
    const contentSrc = fs.readFileSync(contentScriptPath, 'utf-8');
    expect(contentSrc).toContain('const CURSOR_BASE_SCALE = 0.9;');
    expect(contentSrc).toContain('CURSOR_BASE_SCALE');
    expect(contentSrc).toContain("mode: 'bezier'");
    expect(contentSrc).toContain('buildArcCandidates');

    const backgroundScriptPath = path.resolve(
      __dirname,
      '../entrypoints/background/tools/browser/agent-cursor.ts',
    );
    const bgSrc = fs.readFileSync(backgroundScriptPath, 'utf-8');
    expect(bgSrc).toContain('lastGlobalCursorPosition');
    expect(bgSrc).toContain('lastTabCursorPositions.get(tabId) || lastGlobalCursorPosition');
    expect(bgSrc).toContain('cleanupTabCursorState(updatedTabId, true)');
  });
  it('A-01: arrival message with mismatched sender id or mismatched sender tab id does not release the waiter', async () => {
    let messageListener: any = null;
    let sentMsg: any = null;
    vi.resetModules();
    (globalThis as any).chrome = {
      runtime: {
        id: 'valid-extension-id',
        onMessage: {
          addListener: vi.fn((fn) => {
            messageListener = fn;
          }),
        },
      },
      tabs: {
        sendMessage: vi.fn().mockImplementation(async (_tabId, msg) => {
          sentMsg = msg;
          return { ok: true };
        }),
        onRemoved: { addListener: vi.fn() },
        onUpdated: { addListener: vi.fn() },
      },
    };
    const mod = await import('../entrypoints/background/tools/browser/agent-cursor');
    let resolved = false;
    const waitPromise = mod
      .animateAgentCursor(501, 100, 200, { waitForArrival: true, timeoutMs: 250 })
      .then(() => {
        resolved = true;
      });
    await new Promise((r) => setTimeout(r, 10));
    expect(sentMsg).toBeTruthy();
    const seq = sentMsg.moveSequence;
    // Mismatched sender extension ID: must NOT release waiter
    messageListener(
      { type: 'AGENT_CURSOR_ARRIVED', moveSequence: seq },
      { id: 'mismatched-extension-id', tab: { id: 501 } },
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(resolved).toBe(false);
    // Mismatched sender tab ID: must NOT release waiter
    messageListener(
      { type: 'AGENT_CURSOR_ARRIVED', moveSequence: seq },
      { id: 'valid-extension-id', tab: { id: 999 } },
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(resolved).toBe(false);
    // Valid sender extension ID and tab ID: releases waiter
    messageListener(
      { type: 'AGENT_CURSOR_ARRIVED', moveSequence: seq },
      { id: 'valid-extension-id', tab: { id: 501 } },
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(resolved).toBe(true);
    await waitPromise;
  });

  it('does not block waiting for arrival when the tab window is unfocused or minimized', async () => {
    const sent: any[] = [];
    (globalThis as any).chrome = {
      runtime: { onMessage: { addListener: vi.fn() } },
      tabs: {
        get: vi.fn().mockResolvedValue({ id: 502, active: true, windowId: 7 }),
        sendMessage: vi.fn().mockImplementation(async (_tabId, msg) => {
          sent.push(msg);
          return { ok: true };
        }),
      },
      windows: {
        get: vi.fn().mockResolvedValue({ id: 7, focused: false, state: 'minimized' }),
      },
    };

    const start = Date.now();
    await animateAgentCursor(502, 220, 310, { waitForArrival: true, timeoutMs: 350 });
    const elapsed = Date.now() - start;

    expect(elapsed).toBeLessThan(150);
    expect(sent).toHaveLength(1);
    expect(sent[0].type).toBe('AGENT_CURSOR_MOVE');
  });
});
