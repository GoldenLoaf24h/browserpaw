import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { OverviewCanvasSlotView as Slot, WorkflowStepView } from 'chrome-mcp-shared';
import {
  boardKey,
  buildBoardCards,
  cardGroupKey,
  isProtectedBoardCard,
  pickBoardCover,
  rotateBoardSlots,
  restoreBoardSlots,
  workflowPreviewSteps,
  teamScenes,
  teamReaction,
  teamSources,
} from '../entrypoints/options/board-items';
import { retrySymbols } from '../utils/agent-cursor-copy';

function slot(slotIndex: Slot['slotIndex'], extra: Partial<Slot> = {}): Slot {
  return {
    slotIndex,
    kind: 'task',
    rootKind: 'local',
    category: 'search',
    taskId: `item-${slotIndex}`,
    status: 'completed',
    finishedAt: `2026-12-28T06:0${slotIndex}:00Z`,
    isLive: false,
    ...extra,
  };
}

describe('overview board projection', () => {
  it('shows the same real steps on the board and workflow card, including the first blocker', () => {
    const steps: WorkflowStepView[] = Array.from({ length: 6 }, (_, index) => ({
      id: String(index),
      label: 'Step ' + index,
      status: 'completed',
    }));
    expect(workflowPreviewSteps()).toEqual([]);
    expect(workflowPreviewSteps(steps)).toEqual(steps.slice(3));
    steps[4].status = 'running';
    expect(workflowPreviewSteps(steps)).toEqual(steps.slice(2, 5));
    steps[1].status = 'blocked';
    expect(workflowPreviewSteps(steps)).toEqual(steps.slice(0, 3));
    expect(steps).toHaveLength(6);
  });
  it('surfaces a restricted step even when its stored status is completed', () => {
    const steps: WorkflowStepView[] = Array.from({ length: 7 }, (_, index) => ({
      id: String(index),
      label: `Step ${index}`,
      status: index === 6 ? 'running' : 'completed',
      siteRestricted: index === 2,
    }));
    expect(workflowPreviewSteps(steps)).toEqual(steps.slice(0, 3));
    expect(steps[2].status).toBe('completed');
  });
  it('hands one source to each writer before building the outline', () => {
    expect(teamSources.map(({ domain }) => domain)).toEqual([
      'github.com',
      'developer.mozilla.org',
      'arxiv.org',
    ]);
    expect(teamScenes.map(({ chapter }) => chapter)).toEqual([0, 0, 1, 1, 2, 2, 3]);
    for (const [index, source] of teamSources.entries()) {
      const frames = teamScenes.filter((scene) => scene.chapter === index);
      expect(frames.every((scene) => teamSources[scene.actor] === source)).toBe(true);
      expect(frames.reduce((duration, scene) => duration + scene.duration, 0)).toBeGreaterThan(
        3300,
      );
    }
    expect(teamScenes.filter((scene) => scene.phase === 'retrying')).toMatchObject([
      { chapter: 2, actor: 2 },
    ]);
    expect(teamScenes[teamScenes.length - 1]).toMatchObject({ chapter: 3, phase: 'done' });
  });
  it('chooses incidental reactions only for supporting pointers, never a false error or retry', () => {
    expect(teamReaction(() => 0)).toEqual({ place: 1, phase: 'thinking' });
    expect(teamReaction(() => 0.52)).toEqual({ place: 2, phase: 'question' });
    expect(teamReaction(() => 0.97)).toEqual({ place: 2, phase: 'reading' });
  });
  it('keeps guides distinct from jobs and active work', () => {
    const empty = buildBoardCards([]);
    expect(empty.map(boardKey)).toEqual(['guide:search', 'guide:team', 'guide:extract']);
    expect(buildBoardCards([], null, true).map(boardKey)).toEqual([
      'guide:workflow',
      'guide:team',
      'guide:gateway',
    ]);
    expect(empty.every((card) => card.kind === 'empty' && !card.taskId && !card.isLive)).toBe(true);
    const work = [
      slot(0, { status: 'running', isLive: true }),
      slot(1, { status: 'failed' }),
      slot(2, { rootKind: 'task' }),
    ];
    expect(buildBoardCards(work)).toEqual(work);
  });
  it('groups local completions only, retains every entry and keeps the inspected result in front', () => {
    const jobs = [slot(0), slot(1), slot(2, { category: 'extract' })];
    const cards = buildBoardCards(jobs);
    expect(cards.map(boardKey)).toEqual(['item-1', 'guide:team', 'item-2']);
    expect(cards[0].entries?.map(boardKey)).toEqual(['item-1', 'item-0']);
    expect(buildBoardCards(jobs, 'item-0')[0].taskId).toBe('item-0');
    expect(jobs[1].slotIndex).toBe(1);
    expect(buildBoardCards([jobs[1], jobs[1]]).filter((card) => card.taskId)).toHaveLength(1);
  });
  it('restores the selected member when a handoff arrives and leaves space for another site', () => {
    const head = slot(0, {
      rootKind: 'task',
      domain: 'example.org',
      status: 'needs_handoff',
      isLive: true,
      tabId: 3,
    });
    const other = slot(0, {
      taskId: 'before',
      rootKind: 'task',
      domain: 'blog.example.org',
      tabId: 9,
    });
    const job = slot(1, { rootKind: 'task', domain: 'independent.io' });
    const input = [{ ...head, stackedTasks: [other] }, job];
    const cards = buildBoardCards(input, 'before');
    expect(cards.map(boardKey)).toEqual(['before', 'item-1', 'guide:extract']);
    expect(cards[0].entries?.map((item) => item.tabId)).toEqual([3, 9]);
    expect(cards[0].tabId).toBe(9);
    expect(buildBoardCards(input)[0].status).toBe('needs_handoff');
    const legacy = buildBoardCards([
      head,
      job,
      { ...other, domain: 'www.example.org', slotIndex: 2 },
    ]);
    expect(legacy[0].entries).toHaveLength(2);
    expect(legacy[2].guide).toBe('extract');
  });
  it('flattens a legacy stack, deduplicates member ids and prioritizes blocked work', () => {
    const task = (index: Slot['slotIndex'], status: Slot['status']) =>
      slot(index, {
        rootKind: 'task',
        domain: 'example.org',
        status,
        isLive: status !== 'completed',
      });
    const first = task(0, 'running');
    const middle = task(1, 'completed');
    const last = task(2, 'blocked');
    const cards = buildBoardCards([first, { ...middle, stackedTasks: [{ ...first }] }, last]);
    expect(cards[0].taskId).toBe(last.taskId);
    expect(cards[0].entries).toHaveLength(3);
    expect(cards[0].entries?.some((entry) => entry.stackedTasks)).toBe(false);
    expect(cards[1].guide).toBeTruthy();
    expect(cards[2].guide).toBeTruthy();
  });

  it('expands sanitized history without repeating the selected item or consuming a second slot', () => {
    const recent = slot(2, {
      resultCount: 0,
      stackedResults: [{ taskId: 'older', resultCount: 7, finishedAt: '2026-12-28T05:00:00Z' }],
    });
    const jobs = [
      recent,
      slot(0, { category: 'extract' }),
      slot(1, { rootKind: 'workflow', workflowId: 'pin', category: 'general' }),
    ];
    const projected = buildBoardCards(jobs);
    expect(projected.map(boardKey)).toEqual(['item-2', 'item-1', 'item-0']);
    expect(projected[0].entries?.map(boardKey)).toEqual(['item-2', 'older']);
    expect(projected[0].entries?.map((item) => item.resultCount)).toEqual([0, 7]);
    expect(buildBoardCards(jobs, 'older')[0]).toMatchObject({
      taskId: 'older',
      resultCount: 7,
      updatedAt: '2026-12-28T05:00:00Z',
    });
  });
  it('preserves the fetch position when a second search is running', () => {
    const jobs = [
      slot(0, { status: 'running', isLive: true }),
      slot(1),
      slot(2, { category: 'extract' }),
    ];
    expect(buildBoardCards(jobs).map(boardKey)).toEqual(jobs.map(boardKey));
  });
  it('never moves or hides a pinned or independent task to make room for local results', () => {
    const workflow = slot(2, {
      workflowId: 'pin',
      rootKind: 'workflow',
      status: 'idle',
      category: 'general',
    });
    const jobs = [slot(0, { rootKind: 'task' }), slot(1, { category: 'extract' }), workflow];
    expect(buildBoardCards(jobs).map(boardKey)).toEqual(jobs.map(boardKey));
    expect(buildBoardCards([workflow])[2]).toBe(workflow);
  });
  it('limits retry lettering to three or four different neutral symbols', () => {
    for (let index = 0; index < 24; index++) {
      const value = retrySymbols();
      expect(value).toMatch(/^[@#%&*]{3,4}$/);
      expect(new Set(value).size).toBe(value.length);
    }
  });
});

describe('board rotation and cover retention', () => {
  const guides = [...buildBoardCards([]), ...buildBoardCards([], null, true)];
  const pin = slot(0, { workflowId: 'pin', rootKind: 'workflow', status: 'idle' });
  const live = slot(1, { rootKind: 'task', domain: 'example.org', status: 'running' });
  const history = slot(2, { category: 'extract' });
  const options = { pinnedWorkflowId: 'pin', random: () => 0 };

  it.each(['running', 'needs_handoff', 'blocked'] as const)(
    'protects %s work even behind a historical cover or without a live cursor',
    (status) => {
      const member = { ...live, status };
      expect(isProtectedBoardCard(member)).toBe(true);
      expect(isProtectedBoardCard({ ...history, entries: [history, member] })).toBe(true);
      expect(isProtectedBoardCard({ ...history, isLive: true })).toBe(true);
      expect(isProtectedBoardCard(pin)).toBe(false);
      expect(isProtectedBoardCard(pin, 'pin')).toBe(true);
    },
  );
  it.each(['auto', 'manual'] as const)('locks exact positions during %s swaps', (mode) => {
    const cards = [pin, live, history];
    const next = rotateBoardSlots(cards, guides, { ...options, mode });
    expect(next[0]).toBe(pin);
    expect(next[1]).toBe(live);
    expect(next[2].guide).toBeTruthy();
    expect(next[2].slotIndex).toBe(2);
    expect(cards[2]).toBe(history);
    const full = [pin, live, { ...history, status: 'needs_handoff' as const }];
    expect(rotateBoardSlots(full, guides, { ...options, mode })).toEqual(full);
  });
  it('changes one random slot automatically and every eligible slot manually', () => {
    const cards = [pin, { ...live, status: 'completed' as const }, history];
    const next = rotateBoardSlots(cards, guides, { ...options, mode: 'auto', random: () => 0.99 });
    expect(next[0]).toBe(pin);
    expect(next[1]).toBe(cards[1]);
    expect(next[2].guide).toBeTruthy();
    const batch = rotateBoardSlots(cards, guides, { ...options, mode: 'manual' });
    expect(batch[0]).toBe(pin);
    expect(batch.slice(1).every((card) => card.guide)).toBe(true);
    expect(batch.map((card) => card.slotIndex)).toEqual([0, 1, 2]);
    expect(new Set(batch.map(cardGroupKey)).size).toBe(3);
  });
  it('changes all three guides without duplicates even with only five unique cards', () => {
    const cards = buildBoardCards([]);
    const batch = rotateBoardSlots(cards, guides, { ...options, mode: 'manual' });
    expect(batch.every((card, index) => boardKey(card) !== boardKey(cards[index]))).toBe(true);
    expect(new Set(batch.map(boardKey)).size).toBe(3);
    expect(batch.map(boardKey)).toEqual(
      expect.arrayContaining(['guide:workflow', 'guide:gateway']),
    );
    const cycled = rotateBoardSlots(cards, cards, { ...options, mode: 'auto' });
    expect(cycled.every((card, index) => boardKey(card) !== boardKey(cards[index]))).toBe(true);
    expect(new Set(cycled.map(boardKey)).size).toBe(3);
    expect(cycled.map((card) => card.slotIndex)).toEqual([0, 1, 2]);
    const singleFree = [pin, live, history];
    expect(rotateBoardSlots(singleFree, singleFree, { ...options, mode: 'auto' })).toEqual(
      singleFree,
    );
    expect(rotateBoardSlots(singleFree, singleFree, { ...options, mode: 'auto' })[0]).toBe(pin);
  });
  it('resolves rotations against fresh snapshots and immediately restores protected work', () => {
    const keys = ['guide:gateway', 'guide:team', 'guide:workflow'];
    const cards = [pin, live, history];
    const projected = restoreBoardSlots(cards, guides, keys, 'pin');
    expect(projected.map(boardKey)).toEqual(['item-0', 'item-1', 'guide:workflow']);
    const updated = { ...live, actionLabel: 'Read' };
    const handoff = { ...history, status: 'needs_handoff' as const };
    expect(restoreBoardSlots([pin, updated, handoff], guides, keys, 'pin')).toEqual([
      pin,
      updated,
      handoff,
    ]);
    const moved = restoreBoardSlots(cards, guides, [
      cardGroupKey(history),
      'guide:team',
      'guide:gateway',
    ]);
    expect(moved[0]).toMatchObject({ taskId: history.taskId, slotIndex: 0 });
    const removed = restoreBoardSlots(buildBoardCards([]), guides, moved.map(cardGroupKey));
    expect(removed.some((card) => card.taskId)).toBe(false);
    expect(new Set(removed.map(cardGroupKey)).size).toBe(3);
  });
  it('remembers the last inspected member only after urgent and live work', () => {
    const head = { ...live, status: 'completed' as const };
    const older = { ...head, domain: 'www.example.org', taskId: 'older' };
    const card = { ...head, entries: [head, older] };
    const remembered = new Map([[cardGroupKey(card), 'older']]);
    const cover = pickBoardCover(card, remembered);
    expect(cover.taskId).toBe('older');
    expect(cardGroupKey(cover)).toBe(cardGroupKey(card));
    expect(cover.entries).toBe(card.entries);
    expect(pickBoardCover(card, new Map()).taskId).toBe(head.taskId);
    const running = { ...card, entries: [live, older] };
    expect(pickBoardCover(running, remembered).taskId).toBe(live.taskId);
    const urgent = { ...head, taskId: 'urgent', status: 'blocked' as const };
    const waiting = { ...head, taskId: 'waiting', status: 'needs_handoff' as const };
    const blocked = { ...card, entries: [live, older, urgent] };
    expect(pickBoardCover(blocked, remembered).taskId).toBe('urgent');
    const handoff = { ...card, entries: [...blocked.entries, waiting] };
    expect(pickBoardCover(handoff, remembered).taskId).toBe('waiting');
    expect(pickBoardCover(handoff, remembered, 'older').taskId).toBe('older');
    expect(pickBoardCover(card, new Map([[cardGroupKey(card), 'gone']])).taskId).toBe(head.taskId);
  });
  it('remembers local history by capability while keeping live local jobs independent', () => {
    const card = buildBoardCards([slot(0), slot(1)])[0];
    const cover = pickBoardCover(card, new Map([[cardGroupKey(card), 'item-0']]));
    expect(cover).toMatchObject({ taskId: 'item-0', slotIndex: 0 });
    expect(cardGroupKey(cover)).toBe(cardGroupKey(card));
    expect(cardGroupKey(cover)).not.toBe(cardGroupKey(history));
    expect(cardGroupKey(cover)).not.toBe(cardGroupKey(slot(2, { isLive: true })));
  });
});

describe('overview canvas source contracts', () => {
  const read = (name: string) =>
    readFileSync(resolve(__dirname, '../entrypoints/options/components', name), 'utf8');
  const canvas = read('OverviewCanvas.vue');
  const preview = read('BoardPreview.vue');

  it('rotates one slot per single-shot 7s timer and never polls', () => {
    expect(canvas).not.toMatch(/setInterval/);
    expect(canvas).toMatch(/window\.setTimeout\([\s\S]*?7_000\)/);
    expect(canvas).toContain("window.setTimeout(() => rotate('auto'), 7_000)");
    expect(canvas).toContain('watch(rotationPaused, scheduleRotation)');
    expect(canvas).toContain('clearTransientInteraction');
    expect(canvas).toMatch(/class="bp-chip bp-swap"/);
    expect(canvas).toContain("t('boardSwapBatch')");
    expect(canvas).toContain('v-if="!selectedSlot && !loading"');
    expect(canvas).not.toMatch(/toggleExplore|exploring/);
  });
  it('pauses rotation only for a hovered or keyboard-focused card, not the whole canvas', () => {
    const paused = canvas.match(/const rotationPaused = computed\([\s\S]*?\n\);/)?.[0] ?? '';
    expect(paused).toContain('hoveredSlot.value !== undefined');
    expect(paused).toContain('focusedSlot.value !== undefined');
    expect(paused).not.toMatch(/\bhovered\.value\b/);
    expect(paused).not.toMatch(/\bfocused\.value\b/);
    expect(canvas).not.toMatch(
      /@(?:pointerenter|pointerleave|focusin|focusout)="(?:hovered|focused)\b/,
    );
  });
  it('keeps the middle card smaller and the selected card clear of the notelet', () => {
    expect(canvas).toMatch(/data-slot='1'\] \{[^}]*--wide: min\(24\.5cqw, 58cqh, 268px\)/);
    expect(canvas).toMatch(
      /\.bp-float\.is-selected \{[^}]*left: 26%;[^}]*top: 52%;[^}]*--wide: min\(29cqw, 72cqh, 310px\)/,
    );
  });
  it('renders real stacked sheets with the prototype motion contract', () => {
    expect(canvas).toMatch(/v-for="\(entry, rank\) in deckSheets\(slot\)"/);
    expect(canvas).toContain('@click="rank === 0 ? clearSelection() : pick(entry.taskId)"');
    expect(canvas).toContain('new WeakMap<HTMLElement, Animation>()');
    expect(canvas).toMatch(/offset: 0\.38\b/);
    expect(canvas).toMatch(/offset: 0\.386\b/);
    expect(canvas).toMatch(/\],\s*560,\s*'linear'/);
    expect(canvas).toContain('getComputedStyle(sheet)');
    expect(canvas).toContain('<Transition :css="!quiet" name="bp-turn">');
    expect(canvas).toMatch(/\.bp-canvas \.bp-deck \{\s*transform: none !important/);
  });
  it('labels task switchers by name only and restores focus after Escape', () => {
    const label = canvas.match(/function entryLabel\([\s\S]*?\n\}\n/)?.[0] ?? '';
    expect(label).not.toBe('');
    expect(label).not.toMatch(/statusText|entryTime/);
    for (const key of ['ArrowLeft', 'ArrowRight', 'Home', 'End']) expect(canvas).toContain(key);
    expect(canvas).toMatch(/function clearSelection\(\)[\s\S]*?nextTick\([\s\S]*?\.focus\(/);
  });
  it('hides restricted step details and links to site policy', () => {
    expect(canvas).toMatch(/v-if="step\.siteRestricted"[\s\S]*?boardRestrictedStep[\s\S]*?v-else/);
    expect(canvas).toContain("t('boardViewSitePolicy')");
    expect(canvas).toContain('openSitePolicyRules()');
    expect(canvas).toContain('resolveSiteTint');
    expect(preview).toContain("t('boardRestrictedStep')");
    expect(preview).toMatch(/siteRestricted \? 'blocked'/);
    expect(preview).toContain('<i-lucide-lock-keyhole v-if="steps[index - 1].siteRestricted"');
  });
  it('shows the site icon and no longer tints the middle screenshot on hover', () => {
    expect(preview).toMatch(/<SiteIcon\s+v-if="card\.domain && !card\.guide && art !== 'flow'/);
    expect(preview).not.toMatch(/\.bp-shot:nth-child\(2\)/);
    expect(preview).not.toMatch(/\.bp-shot\s*\{[^}]*transition/);
  });
  it('allows clicking the selected card or front sheet to return to overview', () => {
    expect(canvas).toContain(
      ':inert="!!selectedSlot && (boardKey(slot) !== selectedKey || !!slot.entries?.length)"',
    );
    expect(canvas).toContain('@click="rank === 0 ? clearSelection() : pick(entry.taskId)"');
    expect(canvas).toMatch(
      /\.bp-canvas \.bp-sheet\[aria-pressed='true'\]\s*\{\s*cursor:\s*pointer;/,
    );
    expect(canvas).toContain("boardKey(slot) === selectedKey ? t('canvasBackToOverview') : null");
  });
  it('does not reference removed settings exports', () => {
    expect(canvas).not.toMatch(/pureCore|cleanOutCache|cacheFillPercent|cleaningCache/);
  });
});
