import type { OverviewCanvasSlotView as Slot, WorkflowStepView } from 'chrome-mcp-shared';

export type BoardGuide = 'search' | 'team' | 'extract' | 'workflow' | 'gateway';
export type BoardCard = Slot & { guide?: BoardGuide; entries?: Slot[]; stackKey?: string };
const indexes = [0, 1, 2] as const;

export const teamSources = [
  { label: 'Codex', color: '#159aff', domain: 'github.com', name: 'GitHub', icon: 'github' },
  { label: 'Hermes', color: '#f68816', domain: 'developer.mozilla.org', name: 'MDN', icon: 'mdn' },
  { label: 'DeepSeek', color: '#0bb987', domain: 'arxiv.org', name: 'arXiv', icon: 'arxiv' },
] as const;

export const teamScenes = [
  { chapter: 0, actor: 0, phase: 'thinking', caption: 'boardActionRead', duration: 2470 },
  { chapter: 0, actor: 0, phase: 'acting', caption: 'boardActionClick', duration: 1850 },
  { chapter: 1, actor: 1, phase: 'question', caption: 'boardActionPick', duration: 2260 },
  { chapter: 1, actor: 1, phase: 'thinking', caption: 'boardActionReview', duration: 2160 },
  { chapter: 2, actor: 2, phase: 'retrying', caption: 'boardActionRetry', duration: 2290 },
  { chapter: 2, actor: 2, phase: 'thinking', caption: 'boardActionResearch', duration: 2230 },
  { chapter: 3, actor: 0, phase: 'done', caption: 'boardActionDone', duration: 3350 },
] as const;

export function teamReaction(random = Math.random) {
  const place = random() < 0.5 ? 1 : 2;
  const roll = random();
  const phase = roll < 0.32 ? 'thinking' : roll < 0.56 ? 'question' : 'reading';
  return { place, phase } as const;
}

export function workflowPreviewSteps(steps: readonly WorkflowStepView[] = []) {
  const stopped = steps.findIndex(
    (step) => step.siteRestricted || step.status === 'blocked' || step.status === 'failed',
  );
  const current =
    stopped >= 0
      ? stopped
      : steps.findIndex((step) => step.status === 'running' || step.status === 'pending');
  const start = Math.max(0, (current < 0 ? steps.length : current + 1) - 3);
  return steps.slice(start, start + 3);
}

export function boardKey(card: BoardCard): string {
  return card.stackKey ?? card.taskId ?? `guide:${card.guide}`;
}

function siteKey(domain: string) {
  return domain
    .toLowerCase()
    .replace(/^www\./, '')
    .replace(/\.$/, '');
}

export function cardGroupKey(card: BoardCard): string {
  if (card.workflowId) return `workflow:${card.workflowId}`;
  const domain = card.entries?.[0]?.domain ?? card.domain;
  if (card.rootKind === 'task' && domain) return `site:${siteKey(domain)}`;
  if (
    card.rootKind === 'local' &&
    !card.isLive &&
    card.status === 'completed' &&
    (card.category === 'search' || card.category === 'extract')
  )
    return `local:${card.category}`;
  return boardKey(card);
}

function activeEntry(entries: readonly Slot[]) {
  return (
    entries.find((item) => item.status === 'needs_handoff') ??
    entries.find((item) => item.status === 'blocked') ??
    entries.find((item) => item.isLive || item.status === 'running')
  );
}

export function pickBoardCover(
  card: BoardCard,
  rememberedCovers: ReadonlyMap<string, string>,
  activeProtectedId?: string | null,
): BoardCard {
  const { entries, slotIndex } = card;
  if (!entries?.length) return card;
  const remembered = rememberedCovers.get(cardGroupKey(card));
  const cover =
    entries.find((item) => item.taskId === activeProtectedId) ??
    activeEntry(entries) ??
    entries.find((item) => item.taskId === remembered) ??
    entries[0];
  return cover.taskId === card.taskId ? card : { ...cover, slotIndex, entries };
}

export function isProtectedBoardCard(card: BoardCard, pinnedWorkflowId?: string | null): boolean {
  return (
    (!!card.workflowId && card.workflowId === pinnedWorkflowId) ||
    !!activeEntry([card, ...(card.entries ?? card.stackedTasks ?? [])])
  );
}

// Only remember group keys between snapshots, never stale task or site data.
export function restoreBoardSlots(
  cards: readonly BoardCard[],
  guides: readonly BoardCard[],
  keys: readonly string[],
  pinnedWorkflowId?: string | null,
): BoardCard[] {
  if (!keys.length) return [...cards];
  const pool = new Map([...cards, ...guides].map((card) => [cardGroupKey(card), card]));
  const restored = cards.map((card) => {
    if (!isProtectedBoardCard(card, pinnedWorkflowId)) return;
    pool.delete(cardGroupKey(card));
    return card;
  });
  for (const card of cards) {
    const { slotIndex } = card;
    const key = keys[slotIndex];
    const match = pool.get(key);
    if (restored[slotIndex] || !match) continue;
    restored[slotIndex] = { ...match, slotIndex };
    pool.delete(key);
  }
  return cards.map((card, index) => {
    if (restored[index]) return restored[index];
    const fallback = pool.get(cardGroupKey(card)) ?? pool.values().next().value!;
    pool.delete(cardGroupKey(fallback));
    return { ...fallback, slotIndex: card.slotIndex };
  });
}

export function rotateBoardSlots(
  cards: readonly BoardCard[],
  pool: readonly BoardCard[],
  {
    mode,
    pinnedWorkflowId,
    lastSlotIndex,
    random = Math.random,
  }: {
    mode: 'auto' | 'manual';
    pinnedWorkflowId?: string | null;
    lastSlotIndex?: number;
    random?: () => number;
  },
): BoardCard[] {
  const next = [...cards];
  const free = cards.filter((card) => !isProtectedBoardCard(card, pinnedWorkflowId));
  const unseen = new Map(pool.map((card) => [cardGroupKey(card), card]));
  for (const card of cards) unseen.delete(cardGroupKey(card));
  if (!free.length) return next;
  if (!unseen.size) {
    if (free.length < 2) return next;
    // Cycle eligible cards across their slots so rotation still advances when every pool card is visible.
    for (let index = 0; index < free.length; index++) {
      const target = free[index];
      const source = free[(index + 1) % free.length];
      next[target.slotIndex] = { ...source, slotIndex: target.slotIndex };
    }
    return next;
  }
  const choices = [...unseen.values()];
  const autoCandidates =
    mode === 'auto' && lastSlotIndex !== undefined && free.length > 1
      ? free.filter((card) => card.slotIndex !== lastSlotIndex)
      : free;
  const targets =
    mode === 'auto' ? [autoCandidates[Math.floor(random() * autoCandidates.length)]] : free;
  targets.forEach(({ slotIndex }, index) => {
    // Five guides occupy three slots; reuse a displaced card only in a different slot.
    const replacement = choices.length
      ? choices.splice(Math.floor(random() * choices.length), 1)[0]
      : targets[index - 1];
    next[slotIndex] = { ...replacement, slotIndex };
  });
  return next;
}

export function siteBoardCard(slot: Slot, protectedId?: string | null): BoardCard {
  if (slot.rootKind !== 'task' || !slot.stackedTasks?.length) return slot;
  const { stackedTasks, ...head } = slot;
  const entries = [head, ...stackedTasks];
  const current = entries.find((item) => item.taskId === protectedId) ?? head;
  return { ...current, slotIndex: slot.slotIndex, entries };
}

export function buildBoardCards(
  slots: readonly Slot[],
  protectedId?: string | null,
  tools = false,
): BoardCard[] {
  const seen = new Set<string>();
  const cards: Array<BoardCard | undefined> = [];
  const sites = new Map<string, Slot>();
  const groups = new Map<'search' | 'extract', Slot[]>();
  for (const slotIndex of indexes) {
    const slot = slots.find((entry) => entry.slotIndex === slotIndex);
    if (!slot?.taskId || slot.kind !== 'task' || seen.has(slot.taskId)) continue;
    seen.add(slot.taskId);
    const { category } = slot;
    if (
      slot.rootKind === 'local' &&
      !slot.isLive &&
      slot.status === 'completed' &&
      (category === 'search' || category === 'extract')
    ) {
      const entries = groups.get(category) ?? [];
      entries.push(slot);
      for (const { taskId, finishedAt, resultCount } of slot.stackedResults ?? []) {
        if (seen.has(taskId)) continue;
        seen.add(taskId);
        entries.push({
          kind: 'task',
          rootKind: 'local',
          slotIndex,
          category,
          title: slot.title,
          taskId,
          finishedAt,
          resultCount,
          updatedAt: finishedAt,
          status: 'completed',
          isLive: false,
        });
      }
      groups.set(category, entries);
    } else if (slot.rootKind === 'task' && slot.domain) {
      const key = siteKey(slot.domain);
      const previous = sites.get(key);
      const { stackedTasks, ...current } = slot;
      const { stackedTasks: priorMembers, ...priorHead } = previous ?? slot;
      const ordered = [
        ...(previous ? [priorHead, ...(priorMembers ?? [])] : []),
        current,
        ...(stackedTasks ?? []),
      ];
      const distinct = [...new Map(ordered.map((item) => [item.taskId, item])).values()];
      const lead = activeEntry(distinct) ?? distinct[0];
      const entry = {
        ...lead,
        slotIndex: previous?.slotIndex ?? slotIndex,
        stackedTasks: distinct.filter((item) => item.taskId !== lead.taskId),
      };
      sites.set(key, entry);
      cards[entry.slotIndex] = siteBoardCard(entry, protectedId);
    } else cards[slotIndex] = slot;
  }
  for (const [category, entries] of groups) {
    entries.sort((left, right) => (right.finishedAt || '').localeCompare(left.finishedAt || ''));
    const top = entries.find((entry) => entry.taskId === protectedId) ?? entries[0];
    const preferred = category === 'search' ? 0 : 2;
    const spare = category === 'search' ? 2 : 0;
    const otherGroup = groups.has(category === 'search' ? 'extract' : 'search');
    const slotIndex = !cards[preferred]
      ? preferred
      : !cards[spare] && (!otherGroup || cards[1])
        ? spare
        : 1;
    cards[slotIndex] = { ...top, slotIndex, entries };
  }
  const guides: BoardGuide[] = ['team', 'search', 'extract', 'workflow', 'gateway'];
  const used = new Set<BoardGuide>();
  for (const card of cards) {
    if (card?.category === 'search' || card?.category === 'extract') used.add(card.category);
    if (card?.workflowId) used.add('workflow');
  }
  const preferred: BoardGuide[] = tools
    ? ['workflow', 'team', 'gateway']
    : ['search', 'team', 'extract'];
  for (const index of [1, 0, 2] as const) {
    if (cards[index]) continue;
    const guide = used.has(preferred[index])
      ? guides.find((item) => !used.has(item))!
      : preferred[index];
    used.add(guide);
    cards[index] = {
      slotIndex: index,
      kind: 'empty',
      status: 'empty',
      isLive: false,
      guide,
      category: guide === 'search' || guide === 'extract' ? guide : 'general',
    };
  }
  return cards as BoardCard[];
}
