/**
 * Agent schedules (SPEC §5.21.1): when an agent is on duty. Weekly windows in local time of one IANA time zone, public
 * holidays (holidays.ts, offline) and days of one's own. Pure code over Intl: no network, no model, no package.
 *
 * - A window starts on each of its days at `from` and ends at `to`; a `to` at or before `from` ends the next day
 *   (19:00–09:00 is a night). 00:00–24:00 is the whole day.
 * - A holiday is on duty the whole day (allDay, the default), or watched like a Sunday (allDay: false).
 * - Times are wall-clock: across a DST change a night is an hour shorter or longer, never shifted. A time the clock
 *   skips (02:30 on the spring-forward night) starts at the first minute after the jump.
 */
import type { AgentSchedule } from '@devops-operator/resources';
import { holidayOn, nextHolidays, type Holiday } from './holidays.js';

export type Schedule = AgentSchedule;
export const DAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
type Day = typeof DAY_KEYS[number];
const DAY_WORD: Record<Day, string> = { mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat', sun: 'Sun' };
const MIN = 60_000;
const DAY_MS = 86_400_000;

// ---------------------------------------------------------------- time zones
const fmts = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string): Intl.DateTimeFormat {
  let f = fmts.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short' });
    fmts.set(tz, f);
  }
  return f;
}
/** Is this a time zone the runtime knows? */
export function validTimezone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz) return false;
  try { fmt(tz); return true; } catch { return false; }
}

export interface LocalParts { y: number; m: number; d: number; hh: number; mm: number; ss: number; wd: number; date: string }
const WD: Record<string, number> = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
/** The wall clock of an instant in a time zone; wd 0 = Monday. */
export function localParts(tz: string, t: number): LocalParts {
  const p: Record<string, string> = {};
  for (const x of fmt(tz).formatToParts(new Date(t))) p[x.type] = x.value;
  const y = Number(p.year), m = Number(p.month), d = Number(p.day);
  return { y, m, d, hh: Number(p.hour) % 24, mm: Number(p.minute), ss: Number(p.second), wd: WD[p.weekday!] ?? 0, date: `${p.year}-${p.month}-${p.day}` };
}
/** How far the zone's clock is ahead of UTC at an instant, in ms. */
function offset(tz: string, t: number): number {
  const p = localParts(tz, t);
  return Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm, p.ss) - Math.floor(t / 1000) * 1000;
}
/** The instant a wall-clock time of a local date happens; a skipped time: the first instant after the jump. */
export function localToUtc(tz: string, date: string, minutes: number): number {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const guess = Date.UTC(y, m - 1, d, 0, minutes);
  const t1 = guess - offset(tz, guess);
  const t2 = guess - offset(tz, t1);
  if (t2 === t1) return t1;
  // two offsets meet here: the one that gives back the asked wall time (an ambiguous hour: the first), else the later
  const back = (t: number) => { const p = localParts(tz, t); return p.date === date && p.hh * 60 + p.mm === minutes % 1440; };
  if (back(Math.min(t1, t2))) return Math.min(t1, t2);
  if (back(Math.max(t1, t2))) return Math.max(t1, t2);
  return Math.max(t1, t2);
}
const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const weekdayOf = (date: string): number => (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7;
const toMin = (hhmm: string) => { const [h, m] = hhmm.split(':').map(Number) as [number, number]; return h * 60 + m; };

// ---------------------------------------------------------------- windows of a date
type Seg = [number, number];
/** The minutes of one local date the agent is on duty, merged: [from, to) pairs within 0..1440. */
export function segmentsOn(s: Schedule, date: string): { segs: Seg[]; holiday?: Holiday } {
  const h = s.holidays;
  const holiday = holidayOn(date, h?.calendars ?? [], h?.dates ?? []);
  const yHoliday = holidayOn(addDays(date, -1), h?.calendars ?? [], h?.dates ?? []);
  const dayAs = (d: string, hol: Holiday | undefined): Day => (hol && h?.allDay === false ? 'sun' : DAY_KEYS[weekdayOf(d)]!);
  const today = dayAs(date, holiday);
  const yesterday = dayAs(addDays(date, -1), yHoliday);
  const segs: Seg[] = [];
  if (holiday && h?.allDay !== false) segs.push([0, 1440]);
  for (const w of s.watch ?? []) {
    const a = toMin(w.from), b = toMin(w.to);
    if (w.days.includes(today)) segs.push(b > a ? [a, b] : [a, 1440]);
    if (w.days.includes(yesterday) && b <= a && b > 0) segs.push([0, b]);
  }
  segs.sort((x, y) => x[0] - y[0]);
  const out: Seg[] = [];
  for (const x of segs) { const l = out[out.length - 1]; if (l && x[0] <= l[1]) l[1] = Math.max(l[1], x[1]); else out.push([x[0], x[1]]); }
  return { segs: out, ...(holiday ? { holiday } : {}) };
}

/** The on-duty stretches as instants, merged across midnight, for the local dates from `from` (inclusive) for `days`. */
export function intervals(s: Schedule, fromDate: string, days: number): { start: number; end: number; holiday?: string }[] {
  const out: { start: number; end: number; holiday?: string }[] = [];
  for (let i = 0; i < days; i++) {
    const date = addDays(fromDate, i);
    const { segs, holiday } = segmentsOn(s, date);
    for (const [a, b] of segs) {
      const start = localToUtc(s.timezone, date, a);
      const end = b >= 1440 ? localToUtc(s.timezone, addDays(date, 1), 0) : localToUtc(s.timezone, date, b);
      if (end <= start) continue;
      const l = out[out.length - 1];
      if (l && start <= l.end) { l.end = Math.max(l.end, end); if (holiday && !l.holiday) l.holiday = holiday.name; } else out.push({ start, end, ...(holiday ? { holiday: holiday.name } : {}) });
    }
  }
  return out;
}

export interface Duty {
  on: boolean;
  /** On: when this stretch ends (absent: not within the next weeks, i.e. always on). */
  until?: number;
  /** Off: when the next stretch starts; on: when the one after starts. */
  next?: number;
  /** When the current stretch began (on), or the last one ended (off), within the last two weeks. */
  since?: number;
  /** The holiday that makes today a duty day, if any. */
  holiday?: string;
  timezone: string;
}

/** On duty now? And until when, or from when. Looks 2 weeks back and a month ahead, and up to 13 months for holidays. */
export function dutyAt(s: Schedule, t: number): Duty {
  const tz = s.timezone;
  const today = localParts(tz, t).date;
  const near = intervals(s, addDays(today, -14), 30);
  const horizon = localToUtc(tz, addDays(today, 16), 0);
  const cur = near.find((x) => x.start <= t && t < x.end);
  const from = cur ? cur.end : t;
  let nx = near.find((x) => x.start > from);
  if (!nx && from < horizon) nx = intervals(s, addDays(today, 16), 384).find((x) => x.start > from);
  if (cur) {
    // the holiday of today, when today is one (not one the stretch began with days ago)
    const todays = segmentsOn(s, today).holiday?.name;
    // a stretch that runs to the end of the month looked at: always on (no end to say)
    const always = cur.end >= horizon;
    return { on: true, ...(always ? {} : { until: cur.end }), ...(nx && !always ? { next: nx.start } : {}), since: cur.start, ...(todays ? { holiday: todays } : {}), timezone: tz };
  }
  const prev = near.filter((x) => x.end <= t).pop();
  return { on: false, ...(nx ? { next: nx.start } : {}), ...(prev ? { since: prev.end } : {}), timezone: tz };
}

/** The last stretch on duty that ended at or before t (the night a morning report is about), within 8 days. */
export function lastShift(s: Schedule, t: number): { start: number; end: number } | undefined {
  const today = localParts(s.timezone, t).date;
  return intervals(s, addDays(today, -8), 9).filter((x) => x.end <= t).pop();
}

// ---------------------------------------------------------------- words
/** "09:00", "Mon 09:00" or "2 Jan 09:00" in the schedule's zone, as near as it is from `now`. */
export function clockWord(tz: string, t: number, now: number): string {
  const p = localParts(tz, t);
  const n = localParts(tz, now);
  const hm = `${String(p.hh).padStart(2, '0')}:${String(p.mm).padStart(2, '0')}`;
  if (p.date === n.date) return hm;
  if (t - now < 6 * DAY_MS && t > now) return `${DAY_WORD[DAY_KEYS[p.wd]!]} ${hm}`;
  return `${p.d} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][p.m - 1]} ${hm}`;
}
/** "on duty until 09:00" / "off duty, next shift at 19:00" (and the holiday, when one makes it). */
export function dutyLine(d: Duty, now: number): string {
  if (d.on) return `on duty${d.until ? ` until ${clockWord(d.timezone, d.until, now)}` : ''}${d.holiday ? ` (${d.holiday})` : ''}`;
  return `off duty${d.next ? `, next shift at ${clockWord(d.timezone, d.next, now)}` : ''}`;
}
/** The windows in words: "Mon–Fri 19:00–09:00, Sat–Sun all day". */
export function windowsLine(s: Schedule): string {
  const days = (ds: readonly string[]) => {
    const idx = [...new Set(ds)].map((x) => DAY_KEYS.indexOf(x as Day)).filter((i) => i >= 0).sort((a, b) => a - b);
    const runs: string[] = [];
    for (let i = 0; i < idx.length;) {
      let j = i;
      while (j + 1 < idx.length && idx[j + 1] === idx[j]! + 1) j++;
      runs.push(j > i ? `${DAY_WORD[DAY_KEYS[idx[i]!]!]}–${DAY_WORD[DAY_KEYS[idx[j]!]!]}` : DAY_WORD[DAY_KEYS[idx[i]!]!]);
      i = j + 1;
    }
    return runs.join(', ');
  };
  const ws = (s.watch ?? []).map((w) => `${days(w.days)} ${w.from === '00:00' && w.to === '24:00' ? 'all day' : `${w.from}–${w.to}`}`);
  const h = s.holidays;
  const hol = h && ((h.calendars ?? []).length || (h.dates ?? []).length) ? `${h.allDay === false ? 'holidays as Sundays' : 'holidays all day'}${(h.calendars ?? []).length ? ` (${(h.calendars ?? []).join(', ')})` : ''}` : '';
  return [...ws, hol].filter(Boolean).join(', ') || 'no window';
}

/** The problems of a schedule that the schema cannot see: the zone, ranges of dates, people and windows of no length. */
export function scheduleProblems(s: Schedule, people?: { name: string; roles: string[] }[]): string[] {
  const out: string[] = [];
  if (!validTimezone(s.timezone)) out.push(`timezone: ${s.timezone} is not a time zone (an IANA name, e.g. Europe/Amsterdam)`);
  for (const [i, w] of (s.watch ?? []).entries()) if (w.from === w.to && w.from !== '00:00') out.push(`watch[${i}]: from and to are the same (${w.from}); 00:00–24:00 is the whole day`);
  for (const d of s.holidays?.dates ?? []) {
    const [a, b] = d.split('..');
    if (Number.isNaN(Date.parse(`${a}T00:00:00Z`)) || (b && (Number.isNaN(Date.parse(`${b}T00:00:00Z`)) || b < a!))) out.push(`holidays.dates: ${d} is not a date or a range from an earlier to a later day`);
  }
  for (const [i, e] of (s.escalate ?? []).entries()) {
    if (!!e.person === !!e.role) out.push(`escalate[${i}]: a person or a role, one of them`);
    if (people && e.person && !people.some((p) => p.name === e.person)) out.push(`escalate[${i}]: no person ${e.person} in this profile`);
    if (people && e.role && !people.some((p) => p.roles.includes(e.role!))) out.push(`escalate[${i}]: nobody has the role ${e.role}`);
    if (e.channels.includes('slack') && !e.slack) out.push(`escalate[${i}]: slack needs the channel or user it posts to (slack: "#oncall")`);
    if (e.channels.includes('telegram') && !e.telegram) out.push(`escalate[${i}]: telegram needs the chat id (telegram: "123456")`);
  }
  return out;
}

/** A duration such as 15m in ms (the schema's pattern). */
export function durationMs(d: string | undefined, fallback: number): number {
  const m = /^([0-9]+)(s|m|h|d)$/.exec(d ?? '');
  if (!m) return fallback;
  return Number(m[1]) * { s: 1000, m: MIN, h: 60 * MIN, d: DAY_MS }[m[2] as 's' | 'm' | 'h' | 'd'];
}

/** The holidays ahead in the schedule's calendars and dates (for the Schedule tab). */
export function upcomingHolidays(s: Schedule, t: number, n = 5): Holiday[] {
  return nextHolidays(localParts(s.timezone, t).date, s.holidays?.calendars ?? [], s.holidays?.dates ?? [], n);
}
