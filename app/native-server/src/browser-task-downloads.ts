import type { CallToolResult, DownloadObservation } from 'chrome-mcp-shared';
import type { BrowserInventory, BrowserTask } from './browser-task-types';
import { isRecord, tryParseCallResult, unknownActionResult } from './browser-task-results';

export function assertSourceDownloadRequest(
  args: Record<string, unknown>,
  supported: boolean,
): void {
  const fail = (message: string): never => {
    throw Object.assign(new Error(message), { requestDispatched: false });
  };
  if (args.tabId === undefined) {
    if (
      args.guid !== undefined ||
      args.clickTargetIndex !== undefined ||
      args.frameId !== undefined
    )
      fail('Source download requires a verified tabId');
    return;
  }
  if (!Number.isSafeInteger(args.tabId) || (args.tabId as number) <= 0)
    fail('Invalid download tabId');
  if ((args.guid !== undefined) === (args.clickTargetIndex !== undefined))
    fail('Source download requires exactly one observed guid or clickTargetIndex');
  if (
    args.guid !== undefined &&
    (typeof args.guid !== 'string' || !args.guid.trim() || args.guid.length > 128)
  )
    fail('Invalid download guid');
  if (
    args.clickTargetIndex !== undefined &&
    (!Number.isSafeInteger(args.clickTargetIndex) || (args.clickTargetIndex as number) <= 0)
  )
    fail('Invalid download clickTargetIndex');
  if (
    args.frameId !== undefined &&
    (args.clickTargetIndex === undefined ||
      !Number.isSafeInteger(args.frameId) ||
      (args.frameId as number) < 0)
  )
    fail('Download frameId requires a clickTargetIndex and must be a non-negative integer');
  if (!supported)
    fail(
      'Extension does not support source-scoped downloads; reload a compatible BrowserPaw build',
    );
}

export function isDownloadObservation(value: unknown): value is DownloadObservation {
  if (!isRecord(value)) return false;
  return (
    typeof value.guid === 'string' &&
    value.guid.length > 0 &&
    value.guid.length <= 128 &&
    Number.isSafeInteger(value.tabId) &&
    (value.tabId as number) > 0 &&
    typeof value.frameId === 'string' &&
    value.frameId.length > 0 &&
    typeof value.url === 'string' &&
    typeof value.suggestedFilename === 'string' &&
    typeof value.epoch === 'string' &&
    value.epoch.length > 0 &&
    ['inProgress', 'completed', 'canceled', 'unknown'].includes(String(value.state)) &&
    ['receivedBytes', 'totalBytes', 'startedAt', 'updatedAt', 'sequence'].every(
      (key) =>
        typeof value[key] === 'number' &&
        Number.isFinite(value[key]) &&
        (value[key] as number) >= 0,
    )
  );
}

export function verifySourceDownloadResult(
  args: Record<string, unknown>,
  result: CallToolResult,
): CallToolResult {
  if (args.tabId === undefined || result.isError) return result;
  const payload = tryParseCallResult(result);
  const download = payload?.download;
  if (
    payload?.success === true &&
    isDownloadObservation(download) &&
    download.tabId === args.tabId &&
    (args.guid === undefined || download.guid === args.guid) &&
    (download.state === 'completed' ||
      (args.waitForComplete === false && download.state === 'inProgress'))
  )
    return result;
  return unknownActionResult(
    new Error(
      'Download result has no matching authoritative page/GUID source or verified download state',
    ),
    result,
  );
}

export function markDownloadsHandedOff(task: BrowserTask, tabId: number): void {
  for (const download of task.downloads || []) {
    if (download.tabId === tabId && download.state === 'inProgress') {
      download.state = 'unknown';
      download.reason = 'Source page was handed to the user; subsequent completion is not verified';
      download.updatedAt = Date.now();
    }
  }
}

export function reconcileTaskDownloads(
  task: BrowserTask,
  inventory: BrowserInventory,
  result?: CallToolResult,
  sourceTabId?: number,
): NonNullable<BrowserTask['downloads']> {
  const known = new Map((task.downloads || []).map((download) => [download.guid, { ...download }]));
  const payload = result ? tryParseCallResult(result) : null;
  const receipt = payload && isRecord(payload.receipt) ? payload.receipt : null;
  const evidence = [
    payload?.download,
    ...(Array.isArray(payload?.downloads) ? payload.downloads : []),
    ...(Array.isArray(receipt?.downloads) ? receipt.downloads : []),
  ].filter(isDownloadObservation);
  const observed = new Set<string>();
  for (const page of task.pages.filter(
    (page) => page.state === 'active' && page.ownership !== 'user',
  )) {
    const tab = inventory.tabs.find((tab) => tab.tabId === page.tabId);
    const fromAction =
      page.tabId === sourceTabId
        ? evidence.filter((download) => download.tabId === page.tabId)
        : [];
    const liveSource =
      inventory.browserInstanceId === page.browserInstanceId &&
      tab?.browserInstanceId === page.browserInstanceId;
    if (!liveSource && fromAction.length === 0) continue;
    const candidates = [
      ...fromAction,
      ...(liveSource && inventory.sourceDownloads ? tab?.downloads || [] : []),
    ];
    for (const download of candidates) {
      const previous = known.get(download.guid);
      // A borrowed page may contain the user's older downloads; only explicit action evidence joins a task.
      if (
        !previous &&
        ((!inventory.sourceDownloads && !fromAction.some((item) => item.guid === download.guid)) ||
          download.startedAt < task.createdAt ||
          (page.ownership === 'borrowed' && !evidence.some((item) => item.guid === download.guid)))
      )
        continue;
      if (
        previous &&
        (previous.tabId !== page.tabId || previous.browserInstanceId !== page.browserInstanceId)
      )
        continue;
      observed.add(download.guid);
      if (previous && (previous.state === 'completed' || previous.state === 'canceled')) continue;
      if (
        previous?.epoch === download.epoch &&
        (previous.state === 'unknown' || download.sequence < previous.sequence)
      )
        continue;
      known.set(download.guid, { ...download, browserInstanceId: page.browserInstanceId });
    }
  }
  for (const download of known.values()) {
    if (download.state === 'inProgress' && !observed.has(download.guid)) {
      download.state = 'unknown';
      download.reason = 'Source download is no longer observable; completion is unverified';
      download.updatedAt = Date.now();
    }
  }
  return [...known.values()];
}
