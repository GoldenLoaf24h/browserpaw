import { canonicalizeSearchUrl } from './dedupe';
import type { RawSourceHit, SearchCoreTimeRange } from './types';

const DAY_MS = 86_400_000;
const MAX_CLOCK_SKEW_MS = 5 * 60_000;
const windowDays = { day: 1, week: 7, month: 30, year: 365 };
const relativeUnits: Record<string, number> = {
  second: 1000,
  minute: 60_000,
  hour: 3_600_000,
  day: DAY_MS,
  week: DAY_MS * 7,
  month: DAY_MS * 30,
  year: DAY_MS * 365,
  秒: 1000,
  分钟: 60_000,
  小时: 3_600_000,
  天: DAY_MS,
  日: DAY_MS,
  周: DAY_MS * 7,
  星期: DAY_MS * 7,
  月: DAY_MS * 30,
  个月: DAY_MS * 30,
  年: DAY_MS * 365,
};

export function normalizePublicationDate(
  value: string | undefined,
  now: number,
): string | undefined {
  const raw = value
    ?.trim()
    .toLowerCase()
    .replace(/^(?:published|updated|posted|发布于|更新于)\s*[:：]?\s*/i, '');
  if (!raw) return undefined;

  let timestamp = Number.NaN;
  if (/^(?:just\s+now|刚刚|刚才|today|今天)$/i.test(raw)) {
    timestamp = now;
  } else if (/^(?:yesterday|昨天)(?:\s+\d{1,2}:\d{2})?$/i.test(raw)) {
    timestamp = now - DAY_MS;
  } else if (/^前天(?:\s+\d{1,2}:\d{2})?$/i.test(raw)) {
    timestamp = now - 2 * DAY_MS;
  } else {
    const articleRelative = /^(?:a|an)\s+(second|minute|hour|day|week|month|year)\s+ago$/i.exec(
      raw,
    );
    const halfRelative = /^半\s*(?:个)?(小时|天|月|个月|年)前$/.exec(raw);
    const relative =
      /^(\d{1,6})\s*(?:(second|minute|hour|day|week|month|year)s?\s+ago|(?:个)?(秒|分钟|小时|天|日|周|星期|月|个月|年)前)$/.exec(
        raw,
      );
    const cjkDate =
      /^(\d{4})\s*[年/.]\s*(\d{1,2})\s*[月/.]\s*(\d{1,2})\s*日?(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(
        raw,
      );
    if (articleRelative) {
      timestamp = now - relativeUnits[articleRelative[1]];
    } else if (halfRelative) {
      timestamp = now - Math.round(0.5 * relativeUnits[halfRelative[1]]);
    } else if (relative) {
      timestamp = now - Number(relative[1]) * relativeUnits[relative[2] ?? relative[3]];
    } else if (cjkDate) {
      const year = Number(cjkDate[1]);
      const month = Number(cjkDate[2]);
      const day = Number(cjkDate[3]);
      const hour = Number(cjkDate[4] ?? 0);
      const minute = Number(cjkDate[5] ?? 0);
      const second = Number(cjkDate[6] ?? 0);
      if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
        timestamp = Date.UTC(year, month - 1, day, hour, minute, second);
      }
    } else {
      timestamp = Date.parse(raw);
    }
  }

  if (!Number.isFinite(timestamp) || timestamp > now + MAX_CLOCK_SKEW_MS) return undefined;
  return new Date(Math.min(timestamp, now)).toISOString();
}

export function constrainHits(
  hits: RawSourceHit[],
  site: string | undefined,
  time: SearchCoreTimeRange | undefined,
  now: number,
): { hits: RawSourceHit[]; note?: string } {
  const accepted: RawSourceHit[] = [];
  const cutoff = time ? now - windowDays[time] * DAY_MS : undefined;
  let excludedUrls = 0;
  let excludedDates = 0;
  let invalidDates = 0;
  for (const hit of hits) {
    const canonical = canonicalizeSearchUrl(hit.url);
    const host = canonical && new URL(canonical.url).hostname.replace(/\.$/, '');
    if (!host || (site && host !== site && !host.endsWith(`.${site}`))) {
      excludedUrls++;
      continue;
    }
    const publishedAt = normalizePublicationDate(hit.publishedAt, now);
    if (hit.publishedAt && !publishedAt) invalidDates++;
    if (cutoff !== undefined && (!publishedAt || Date.parse(publishedAt) < cutoff)) {
      excludedDates++;
      continue;
    }
    accepted.push({ ...hit, publishedAt });
  }
  const note = [
    excludedUrls && `Rejected URLs outside the allowed scope: ${excludedUrls}.`,
    invalidDates && `Invalid publication dates: ${invalidDates}.`,
    excludedDates && `Outside time window or undated: ${excludedDates}.`,
  ]
    .filter(Boolean)
    .join(' ');
  return { hits: accepted, note: note || undefined };
}
