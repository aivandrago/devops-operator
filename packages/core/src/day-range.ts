/**
 * The time ranges of the day timeline (Inbox → History, /api/day): 24 hours, 7 days, 30 days (owner 2026-12-22,
 * "15 minutes and 1 hour go; 24 h, a week, a month"). Each range has its bars: hourly for 24 h, 6-hourly for 7 days,
 * daily for 30 days. The ranges of before (8h, 1h, 15m), kept in preferences and old links, read as 24h.
 */
const H = 3_600_000;

export type DayRange = '24h' | '7d' | '30d';

export const DAY_RANGES: Record<DayRange, { ms: number; bucketMs: number; label: string }> = {
  '24h': { ms: 24 * H, bucketMs: H, label: '24 h' },
  '7d': { ms: 7 * 24 * H, bucketMs: 6 * H, label: '7 days' },
  '30d': { ms: 30 * 24 * H, bucketMs: 24 * H, label: '30 days' },
};

/** The ranges of before: they read as 24h, silently. */
export const OLD_DAY_RANGES = ['8h', '1h', '15m'] as const;

/** A known range as it is, an old one as 24h; anything else undefined (the API refuses it). */
export function dayRange(v: unknown): DayRange | undefined {
  if (typeof v !== 'string') return undefined;
  if (v in DAY_RANGES) return v as DayRange;
  return (OLD_DAY_RANGES as readonly string[]).includes(v) ? '24h' : undefined;
}
