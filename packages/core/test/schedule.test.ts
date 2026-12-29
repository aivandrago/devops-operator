import { describe, expect, it } from 'vitest';
import type { AgentSchedule } from '@devops-operator/resources';
import { scheduleRefs } from '@devops-operator/resources';
import { clockWord, dutyAt, dutyLine, easter, holidayOn, holidaysIn, intervals, lastShift, localToUtc, nextHolidays, orthodoxEaster, scheduleProblems, windowsLine } from '../src/index.js';

const AMS = 'Europe/Amsterdam';
const NIGHTS: AgentSchedule['watch'] = [
  { days: ['mon', 'tue', 'wed', 'thu', 'fri'], from: '19:00', to: '09:00' },
  { days: ['mon'], from: '00:00', to: '09:00' },
  { days: ['sat', 'sun'], from: '00:00', to: '24:00' },
];
const sre = (o: Partial<AgentSchedule> = {}): AgentSchedule => ({ timezone: AMS, watch: NIGHTS, ...o });
const utc = (s: string) => Date.parse(s);

describe('agent schedule: when it is on duty', () => {
  it('a night window runs across midnight and ends the next morning', () => {
    // Wednesday 13 January 2027, 23:00 in Amsterdam (CET, UTC+1)
    const d = dutyAt(sre(), utc('2027-01-13T22:00:00Z'));
    expect(d.on).toBe(true);
    expect(d.since).toBe(utc('2027-01-13T18:00:00Z'));
    expect(d.until).toBe(utc('2027-01-14T08:00:00Z'));
    expect(d.next).toBe(utc('2027-01-14T18:00:00Z'));
    expect(dutyLine(d, utc('2027-01-13T22:00:00Z'))).toBe('on duty until Thu 09:00');
    // 02:00 the next night (Thursday local) is still the same stretch, said as today's clock
    const late = dutyAt(sre(), utc('2027-01-14T01:00:00Z'));
    expect(late.on).toBe(true);
    expect(dutyLine(late, utc('2027-01-14T01:00:00Z'))).toBe('on duty until 09:00');
  });

  it('off duty in the working day, with the next shift', () => {
    const now = utc('2027-01-13T11:00:00Z');
    const d = dutyAt(sre(), now);
    expect(d.on).toBe(false);
    expect(d.next).toBe(utc('2027-01-13T18:00:00Z'));
    expect(d.since).toBe(utc('2027-01-13T08:00:00Z'));
    expect(dutyLine(d, now)).toBe('off duty, next shift at 19:00');
  });

  it('a weekend is one stretch from Friday evening to Monday 09:00 (the Monday morning window closes the gap)', () => {
    const d = dutyAt(sre(), utc('2027-01-16T12:00:00Z'));
    expect(d).toMatchObject({ on: true, since: utc('2027-01-15T18:00:00Z'), until: utc('2027-01-18T08:00:00Z') });
    // without the Monday window, Sunday's day ends at midnight and Monday 00:00–09:00 is not covered
    const gap = dutyAt(sre({ watch: NIGHTS.filter((w) => !(w.days.length === 1 && w.days[0] === 'mon')) }), utc('2027-01-18T02:00:00Z'));
    expect(gap.on).toBe(false);
  });

  it('the clock change: windows keep local time, a night is an hour shorter or longer', () => {
    const night = sre({ watch: [{ days: ['sun'], from: '01:00', to: '04:00' }] });
    // 28 March 2027: 02:00 CET jumps to 03:00 CEST, the window is two hours long
    const spring = intervals(night, '2027-03-28', 1);
    expect(spring).toEqual([{ start: utc('2027-03-28T00:00:00Z'), end: utc('2027-03-28T02:00:00Z') }]);
    // 31 October 2027: 03:00 CEST falls back to 02:00 CET, four hours
    const autumn = intervals(night, '2027-10-31', 1);
    expect(autumn).toEqual([{ start: utc('2027-10-30T23:00:00Z'), end: utc('2027-10-31T03:00:00Z') }]);
    // a time in the gap (02:30 on 28 March, which the clock skips) is read an hour later, as the clock does: 03:30 CEST
    expect(localToUtc(AMS, '2027-03-28', 150)).toBe(utc('2027-03-28T01:30:00Z'));
    // the weekend across the spring change: Friday 19:00 CET to Monday 09:00 CEST
    const d = dutyAt(sre(), utc('2027-03-27T12:00:00Z'));
    expect(d).toMatchObject({ on: true, since: utc('2027-03-26T18:00:00Z'), until: utc('2027-03-29T07:00:00Z') });
  });

  it('a holiday is on duty the whole day: Easter Monday 2027 keeps the weekend going until Tuesday 09:00', () => {
    const s = sre({ holidays: { calendars: ['NL'], allDay: true } });
    const d = dutyAt(s, utc('2027-03-29T10:00:00Z'));
    expect(d.on).toBe(true);
    expect(d.holiday).toContain('Easter Monday (NL)');
    expect(d.until).toBe(utc('2027-03-30T07:00:00Z'));
    expect(dutyLine(d, utc('2027-03-29T10:00:00Z'))).toContain('(Easter Monday (NL))');
    // King's Day 2027 is a Tuesday: on duty at noon
    expect(dutyAt(s, utc('2027-04-27T10:00:00Z')).on).toBe(true);
    // a day of your own, and a range
    const own = sre({ holidays: { dates: ['2027-01-13', '2027-08-02..2027-08-06'], allDay: true } });
    expect(dutyAt(own, utc('2027-01-13T11:00:00Z')).on).toBe(true);
    expect(dutyAt(own, utc('2027-08-04T11:00:00Z')).on).toBe(true);
    expect(dutyAt(own, utc('2027-08-09T11:00:00Z')).on).toBe(false);
    // allDay off: a holiday counts as a Sunday (here Sunday is all day, so the same)
    const sundays = sre({ watch: [{ days: ['sun'], from: '10:00', to: '12:00' }], holidays: { calendars: ['NL'], allDay: false } });
    expect(dutyAt(sundays, utc('2027-03-29T09:30:00Z')).on).toBe(true);
    expect(dutyAt(sundays, utc('2027-03-29T12:30:00Z')).on).toBe(false);
  });

  it('around the clock has no end to say; no window and no holiday is never on duty', () => {
    const always = sre({ watch: [{ days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'], from: '00:00', to: '24:00' }] });
    const d = dutyAt(always, utc('2027-01-13T11:00:00Z'));
    expect(d.on).toBe(true);
    expect(d.until).toBeUndefined();
    expect(dutyLine(d, utc('2027-01-13T11:00:00Z'))).toBe('on duty');
    const never = dutyAt(sre({ watch: [] }), utc('2027-01-13T11:00:00Z'));
    expect(never).toMatchObject({ on: false });
    expect(never.next).toBeUndefined();
  });

  it('the last shift is the night a morning report is about', () => {
    const sh = lastShift(sre(), utc('2027-01-14T09:30:00Z'));
    expect(sh).toEqual({ start: utc('2027-01-13T18:00:00Z'), end: utc('2027-01-14T08:00:00Z') });
  });

  it('says the windows and the clock in words', () => {
    expect(windowsLine(sre({ holidays: { calendars: ['NL'], allDay: true } }))).toBe('Mon–Fri 19:00–09:00, Mon 00:00–09:00, Sat–Sun all day, holidays all day (NL)');
    expect(clockWord(AMS, utc('2027-01-20T08:00:00Z'), utc('2027-01-13T08:00:00Z'))).toBe('20 Jan 09:00');
  });

  it('finds what the schema cannot see: an unknown zone, a window of no length, a range backwards, a person nobody knows', () => {
    expect(scheduleRefs(sre({ timezone: 'Mars/Olympus' })).join(' ')).toContain('Mars/Olympus');
    expect(scheduleRefs(sre({ watch: [{ days: ['mon'], from: '10:00', to: '10:00' }] })).join(' ')).toContain('from and to');
    expect(scheduleRefs(sre({ holidays: { dates: ['2027-02-10..2027-02-01'], allDay: true } })).join(' ')).toContain('2027-02-10..2027-02-01');
    expect(scheduleRefs(sre({ escalate: [{ person: 'a', role: 'b', channels: ['bell'] }] })).length).toBeGreaterThan(0);
    expect(scheduleRefs(sre({ escalate: [{ person: 'anna', channels: ['slack'] }] })).join(' ')).toContain('slack');
    expect(scheduleRefs(sre({ escalate: [{ person: 'anna', channels: ['bell'] }] }))).toEqual([]);
    expect(scheduleProblems(sre({ escalate: [{ person: 'ghost', channels: ['bell'] }] }), [{ name: 'anna', roles: ['admin'] }]).join(' ')).toContain('ghost');
  });
});

describe('holiday calendars (offline)', () => {
  it('Easter, western and orthodox', () => {
    expect(easter(2026)).toEqual([2026, 4, 5]);
    expect(easter(2027)).toEqual([2027, 3, 28]);
    expect(orthodoxEaster(2026)).toEqual([2026, 4, 12]);
    expect(orthodoxEaster(2027)).toEqual([2027, 5, 2]);
  });

  it('the Netherlands, Russia, the United Kingdom and the United States in 2027', () => {
    const nl = holidaysIn('NL', 2027).map((h) => h.date);
    expect(nl).toEqual(['2027-01-01', '2027-03-28', '2027-03-29', '2027-04-27', '2027-05-06', '2027-05-16', '2027-05-17', '2027-12-25', '2027-12-26']);
    // Liberation Day every five years; King's Day on Saturday the 26th when the 27th is a Sunday (2025)
    expect(holidaysIn('NL', 2030).map((h) => h.date)).toContain('2030-05-05');
    expect(holidaysIn('NL', 2025).map((h) => h.date)).toContain('2025-04-26');
    const ru = holidaysIn('RU', 2027).map((h) => h.date);
    expect(ru).toEqual(expect.arrayContaining(['2027-01-01', '2027-01-07', '2027-01-08', '2027-02-23', '2027-03-08', '2027-05-01', '2027-05-09', '2027-06-12', '2027-11-04']));
    const gb = holidaysIn('GB', 2027).map((h) => h.date);
    // Christmas on a Saturday, Boxing Day on a Sunday: Monday 27th and Tuesday 28th
    expect(gb).toEqual(expect.arrayContaining(['2027-03-26', '2027-03-29', '2027-05-03', '2027-05-31', '2027-08-30', '2027-12-27', '2027-12-28']));
    const us = holidaysIn('US', 2027).map((h) => h.date);
    // Independence Day on a Sunday: observed Monday 5 July
    expect(us).toEqual(expect.arrayContaining(['2027-07-04', '2027-07-05', '2027-11-25']));
    expect(holidaysIn('XX', 2027)).toEqual([]);
  });

  it('a date in calendars and in your own dates; the next ones', () => {
    expect(holidayOn('2027-05-09', ['NL', 'RU'])?.name).toBe('Victory Day (RU)');
    expect(holidayOn('2027-05-10', ['NL', 'RU'])).toBeUndefined();
    expect(holidayOn('2027-07-15', [], ['2027-07-10..2027-07-20'])?.name).toBe('a day of your own');
    expect(nextHolidays('2027-12-20', ['NL'], [], 3).map((h) => h.date)).toEqual(['2027-12-25', '2027-12-26', '2028-01-01']);
  });
});
