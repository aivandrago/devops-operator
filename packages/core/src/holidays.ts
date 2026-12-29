/**
 * Public holidays for agent schedules (SPEC §5.21.1), offline: a table of rules bundled with dop, no network and no
 * package to keep up to date. Each country is its national public holidays (days off for most people), by rule: a fixed
 * date, Easter (Western or Orthodox) plus days, the n-th weekday of a month, and the countries' own moves (a Saturday or
 * Sunday holiday observed on the Friday or Monday). One-off days a government moves by decree (Russia's bridge days,
 * say) are not rules: add them as custom dates of the schedule.
 */

export interface Holiday { date: string; name: string }

type Rule =
  | { fixed: [number, number] }
  | { easter: number; orthodox?: boolean }
  | { nth: [number, number, number] } // month, weekday (0 = Sunday), n (1..5, -1 = last)
  | { fn: (y: number) => [number, number, number] | undefined }; // year → [y, m, d] or none that year

type Observe = 'us' | 'gb' | 'ie' | 'none';
interface Calendar { title: string; observe?: Observe; days: [string, Rule][] }

const pad = (n: number) => String(n).padStart(2, '0');
const ymd = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;
/** A date as [y, m, d] after adding days (UTC calendar arithmetic, no time zone involved). */
function plus(y: number, m: number, d: number, days: number): [number, number, number] {
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return [t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()];
}
const weekday = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d)).getUTCDay();

/** Western Easter Sunday (the anonymous Gregorian computus). */
export function easter(y: number): [number, number, number] {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return [y, month, day];
}
/** Orthodox Easter Sunday in the Gregorian calendar (Meeus' Julian computus, + 13 days: right for 1900–2099). */
export function orthodoxEaster(y: number): [number, number, number] {
  const a = y % 4, b = y % 7, c = y % 19, d = (19 * c + 15) % 30, e = (2 * a + 4 * b - d + 34) % 7;
  const month = Math.floor((d + e + 114) / 31), day = ((d + e + 114) % 31) + 1;
  return plus(y, month, day, 13);
}
function nth(y: number, m: number, wd: number, n: number): [number, number, number] {
  if (n > 0) { const first = weekday(y, m, 1); return [y, m, 1 + ((wd - first + 7) % 7) + 7 * (n - 1)]; }
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return [y, m, last - ((weekday(y, m, last) - wd + 7) % 7)];
}

const F = (m: number, d: number): Rule => ({ fixed: [m, d] });
const E = (n: number): Rule => ({ easter: n });
const O = (n: number): Rule => ({ easter: n, orthodox: true });
const N = (m: number, wd: number, n: number): Rule => ({ nth: [m, wd, n] });
const NEW_YEAR: [string, Rule] = ['New Year\'s Day', F(1, 1)];
const XMAS: [string, Rule] = ['Christmas Day', F(12, 25)];

export const CALENDARS: Record<string, Calendar> = {
  NL: { title: 'Netherlands', days: [NEW_YEAR, ['Easter Sunday', E(0)], ['Easter Monday', E(1)],
    // King's Day: 27 April, the 26th when the 27th is a Sunday
    ['King\'s Day', { fn: (y) => (weekday(y, 4, 27) === 0 ? [y, 4, 26] : [y, 4, 27]) }],
    // Liberation Day is a day off every five years (2025, 2030, …)
    ['Liberation Day', { fn: (y) => (y % 5 === 0 ? [y, 5, 5] : undefined) }],
    ['Ascension Day', E(39)], ['Whit Sunday', E(49)], ['Whit Monday', E(50)], XMAS, ['Boxing Day', F(12, 26)]] },
  RU: { title: 'Russia', days: [['New Year holidays', F(1, 1)], ['New Year holidays', F(1, 2)], ['New Year holidays', F(1, 3)], ['New Year holidays', F(1, 4)],
    ['New Year holidays', F(1, 5)], ['New Year holidays', F(1, 6)], ['Orthodox Christmas', F(1, 7)], ['New Year holidays', F(1, 8)],
    ['Defender of the Fatherland Day', F(2, 23)], ['International Women\'s Day', F(3, 8)], ['Spring and Labour Day', F(5, 1)], ['Victory Day', F(5, 9)],
    ['Russia Day', F(6, 12)], ['Unity Day', F(11, 4)]] },
  DE: { title: 'Germany (national)', days: [NEW_YEAR, ['Good Friday', E(-2)], ['Easter Monday', E(1)], ['Labour Day', F(5, 1)], ['Ascension Day', E(39)],
    ['Whit Monday', E(50)], ['German Unity Day', F(10, 3)], XMAS, ['Second Day of Christmas', F(12, 26)]] },
  GB: { title: 'United Kingdom (England and Wales)', observe: 'gb', days: [NEW_YEAR, ['Good Friday', E(-2)], ['Easter Monday', E(1)],
    ['Early May bank holiday', N(5, 1, 1)], ['Spring bank holiday', N(5, 1, -1)], ['Summer bank holiday', N(8, 1, -1)], XMAS, ['Boxing Day', F(12, 26)]] },
  IE: { title: 'Ireland', observe: 'ie', days: [NEW_YEAR,
    // St Brigid's Day: the first Monday of February, or 1 February when that is a Friday
    ['St Brigid\'s Day', { fn: (y) => (weekday(y, 2, 1) === 5 ? [y, 2, 1] : nth(y, 2, 1, 1)) }],
    ['St Patrick\'s Day', F(3, 17)], ['Easter Monday', E(1)], ['May bank holiday', N(5, 1, 1)], ['June bank holiday', N(6, 1, 1)],
    ['August bank holiday', N(8, 1, 1)], ['October bank holiday', N(10, 1, -1)], XMAS, ['St Stephen\'s Day', F(12, 26)]] },
  US: { title: 'United States (federal)', observe: 'us', days: [NEW_YEAR, ['Martin Luther King Jr. Day', N(1, 1, 3)], ['Washington\'s Birthday', N(2, 1, 3)],
    ['Memorial Day', N(5, 1, -1)], ['Juneteenth', F(6, 19)], ['Independence Day', F(7, 4)], ['Labor Day', N(9, 1, 1)], ['Columbus Day', N(10, 1, 2)],
    ['Veterans Day', F(11, 11)], ['Thanksgiving Day', N(11, 4, 4)], XMAS] },
  FR: { title: 'France', days: [NEW_YEAR, ['Easter Monday', E(1)], ['Labour Day', F(5, 1)], ['Victory in Europe Day', F(5, 8)], ['Ascension Day', E(39)],
    ['Whit Monday', E(50)], ['Bastille Day', F(7, 14)], ['Assumption', F(8, 15)], ['All Saints\' Day', F(11, 1)], ['Armistice Day', F(11, 11)], XMAS] },
  BE: { title: 'Belgium', days: [NEW_YEAR, ['Easter Monday', E(1)], ['Labour Day', F(5, 1)], ['Ascension Day', E(39)], ['Whit Monday', E(50)],
    ['National Day', F(7, 21)], ['Assumption', F(8, 15)], ['All Saints\' Day', F(11, 1)], ['Armistice Day', F(11, 11)], XMAS] },
  LU: { title: 'Luxembourg', days: [NEW_YEAR, ['Easter Monday', E(1)], ['Labour Day', F(5, 1)], ['Europe Day', F(5, 9)], ['Ascension Day', E(39)],
    ['Whit Monday', E(50)], ['National Day', F(6, 23)], ['Assumption', F(8, 15)], ['All Saints\' Day', F(11, 1)], XMAS, ['St Stephen\'s Day', F(12, 26)]] },
  ES: { title: 'Spain (national)', days: [NEW_YEAR, ['Epiphany', F(1, 6)], ['Good Friday', E(-2)], ['Labour Day', F(5, 1)], ['Assumption', F(8, 15)],
    ['National Day', F(10, 12)], ['All Saints\' Day', F(11, 1)], ['Constitution Day', F(12, 6)], ['Immaculate Conception', F(12, 8)], XMAS] },
  PT: { title: 'Portugal', days: [NEW_YEAR, ['Good Friday', E(-2)], ['Easter Sunday', E(0)], ['Freedom Day', F(4, 25)], ['Labour Day', F(5, 1)],
    ['Corpus Christi', E(60)], ['Portugal Day', F(6, 10)], ['Assumption', F(8, 15)], ['Republic Day', F(10, 5)], ['All Saints\' Day', F(11, 1)],
    ['Restoration of Independence', F(12, 1)], ['Immaculate Conception', F(12, 8)], XMAS] },
  IT: { title: 'Italy', days: [NEW_YEAR, ['Epiphany', F(1, 6)], ['Easter Sunday', E(0)], ['Easter Monday', E(1)], ['Liberation Day', F(4, 25)],
    ['Labour Day', F(5, 1)], ['Republic Day', F(6, 2)], ['Assumption', F(8, 15)], ['All Saints\' Day', F(11, 1)], ['Immaculate Conception', F(12, 8)],
    XMAS, ['St Stephen\'s Day', F(12, 26)]] },
  AT: { title: 'Austria', days: [NEW_YEAR, ['Epiphany', F(1, 6)], ['Easter Monday', E(1)], ['Labour Day', F(5, 1)], ['Ascension Day', E(39)],
    ['Whit Monday', E(50)], ['Corpus Christi', E(60)], ['Assumption', F(8, 15)], ['National Day', F(10, 26)], ['All Saints\' Day', F(11, 1)],
    ['Immaculate Conception', F(12, 8)], XMAS, ['St Stephen\'s Day', F(12, 26)]] },
  CH: { title: 'Switzerland (national and most cantons)', days: [NEW_YEAR, ['Good Friday', E(-2)], ['Easter Monday', E(1)], ['Ascension Day', E(39)],
    ['Whit Monday', E(50)], ['National Day', F(8, 1)], XMAS, ['St Stephen\'s Day', F(12, 26)]] },
  PL: { title: 'Poland', days: [NEW_YEAR, ['Epiphany', F(1, 6)], ['Easter Sunday', E(0)], ['Easter Monday', E(1)], ['Labour Day', F(5, 1)],
    ['Constitution Day', F(5, 3)], ['Whit Sunday', E(49)], ['Corpus Christi', E(60)], ['Assumption', F(8, 15)], ['All Saints\' Day', F(11, 1)],
    ['Independence Day', F(11, 11)], ['Christmas Eve', { fn: (y) => (y >= 2025 ? [y, 12, 24] : undefined) }], XMAS, ['Second Day of Christmas', F(12, 26)]] },
  CZ: { title: 'Czechia', days: [NEW_YEAR, ['Good Friday', E(-2)], ['Easter Monday', E(1)], ['Labour Day', F(5, 1)], ['Liberation Day', F(5, 8)],
    ['Saints Cyril and Methodius', F(7, 5)], ['Jan Hus Day', F(7, 6)], ['Statehood Day', F(9, 28)], ['Independence Day', F(10, 28)],
    ['Freedom and Democracy Day', F(11, 17)], ['Christmas Eve', F(12, 24)], XMAS, ['St Stephen\'s Day', F(12, 26)]] },
  DK: { title: 'Denmark', days: [NEW_YEAR, ['Maundy Thursday', E(-3)], ['Good Friday', E(-2)], ['Easter Sunday', E(0)], ['Easter Monday', E(1)],
    ['Ascension Day', E(39)], ['Whit Sunday', E(49)], ['Whit Monday', E(50)], ['Constitution Day', F(6, 5)], XMAS, ['Second Day of Christmas', F(12, 26)]] },
  SE: { title: 'Sweden', days: [NEW_YEAR, ['Epiphany', F(1, 6)], ['Good Friday', E(-2)], ['Easter Monday', E(1)], ['May Day', F(5, 1)], ['Ascension Day', E(39)],
    ['National Day', F(6, 6)], ['Midsummer Eve', { fn: (y) => [y, 6, 19 + ((5 - weekday(y, 6, 19) + 7) % 7)] }],
    ['All Saints\' Day', { fn: (y) => { for (let d = 31; d <= 37; d++) { const x = plus(y, 10, d, 0); if (weekday(...x) === 6) return x; } return undefined; } }],
    ['Christmas Eve', F(12, 24)], XMAS, ['Second Day of Christmas', F(12, 26)], ['New Year\'s Eve', F(12, 31)]] },
  NO: { title: 'Norway', days: [NEW_YEAR, ['Maundy Thursday', E(-3)], ['Good Friday', E(-2)], ['Easter Sunday', E(0)], ['Easter Monday', E(1)],
    ['Labour Day', F(5, 1)], ['Constitution Day', F(5, 17)], ['Ascension Day', E(39)], ['Whit Sunday', E(49)], ['Whit Monday', E(50)], XMAS, ['Second Day of Christmas', F(12, 26)]] },
  FI: { title: 'Finland', days: [NEW_YEAR, ['Epiphany', F(1, 6)], ['Good Friday', E(-2)], ['Easter Monday', E(1)], ['May Day', F(5, 1)], ['Ascension Day', E(39)],
    ['Midsummer Eve', { fn: (y) => [y, 6, 19 + ((5 - weekday(y, 6, 19) + 7) % 7)] }], ['Independence Day', F(12, 6)],
    ['Christmas Eve', F(12, 24)], XMAS, ['Second Day of Christmas', F(12, 26)]] },
  UA: { title: 'Ukraine', days: [NEW_YEAR, ['International Women\'s Day', F(3, 8)], ['Orthodox Easter', O(0)], ['Labour Day', F(5, 1)], ['Constitution Day', F(6, 28)],
    ['Independence Day', F(8, 24)], ['Defenders Day', F(10, 1)], XMAS] },
  GE: { title: 'Georgia', days: [NEW_YEAR, ['New Year holiday', F(1, 2)], ['Orthodox Christmas', F(1, 7)], ['Epiphany', F(1, 19)], ['Mother\'s Day', F(3, 3)],
    ['Women\'s Day', F(3, 8)], ['National Unity Day', F(4, 9)], ['Orthodox Good Friday', O(-2)], ['Orthodox Easter', O(0)], ['Orthodox Easter Monday', O(1)],
    ['Victory Day', F(5, 9)], ['St Andrew\'s Day', F(5, 12)], ['Independence Day', F(5, 26)], ['Assumption', F(8, 28)], ['Svetitskhovloba', F(10, 14)], ['St George\'s Day', F(11, 23)]] },
  CA: { title: 'Canada (federal)', days: [NEW_YEAR, ['Good Friday', E(-2)], ['Victoria Day', { fn: (y) => [y, 5, 24 - ((weekday(y, 5, 24) + 6) % 7)] }],
    ['Canada Day', F(7, 1)], ['Labour Day', N(9, 1, 1)], ['Thanksgiving', N(10, 1, 2)], ['Remembrance Day', F(11, 11)], XMAS, ['Boxing Day', F(12, 26)]] },
};

/** The calendars a schedule may name, for a picker. */
export const HOLIDAY_CALENDARS: { code: string; title: string }[] = Object.entries(CALENDARS).map(([code, c]) => ({ code, title: c.title })).sort((a, b) => a.title.localeCompare(b.title));

function dateOf(r: Rule, y: number): [number, number, number] | undefined {
  if ('fixed' in r) return [y, r.fixed[0], r.fixed[1]];
  if ('easter' in r) { const e = r.orthodox ? orthodoxEaster(y) : easter(y); return plus(...e, r.easter); }
  if ('nth' in r) return nth(y, r.nth[0], r.nth[1], r.nth[2]);
  return r.fn(y);
}

const cache = new Map<string, Holiday[]>();
/** The public holidays of a country in a year, in date order; [] for a code the table has no calendar of. */
export function holidaysIn(code: string, year: number): Holiday[] {
  const key = `${code}:${year}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const c = CALENDARS[code];
  if (!c) return [];
  const out: Holiday[] = [];
  const taken = new Set<string>();
  const add = (d: [number, number, number], name: string) => { const k = ymd(...d); if (d[0] === year && !taken.has(k)) { taken.add(k); out.push({ date: k, name }); } };
  const base = c.days.map(([name, r]) => ({ name, d: dateOf(r, year) })).filter((x): x is { name: string; d: [number, number, number] } => !!x.d);
  for (const x of base) add(x.d, x.name);
  // a holiday on a weekend is observed on a weekday too: US Saturday → Friday, Sunday → Monday; GB and IE the next
  // free weekday (Christmas on a Saturday: Monday 27th and Tuesday 28th)
  if (c.observe === 'us') {
    for (const x of base) { const wd = weekday(...x.d); if (wd === 6) add(plus(...x.d, -1), `${x.name} (observed)`); if (wd === 0) add(plus(...x.d, 1), `${x.name} (observed)`); }
  } else if (c.observe === 'gb' || c.observe === 'ie') {
    const fixedNames = new Set(c.days.filter(([, r]) => 'fixed' in r).map(([n]) => n));
    for (const x of base.filter((b) => fixedNames.has(b.name)).sort((a, b) => ymd(...a.d).localeCompare(ymd(...b.d)))) {
      const wd = weekday(...x.d);
      if (wd !== 0 && wd !== 6) continue;
      let d = x.d;
      do d = plus(...d, 1); while (weekday(...d) === 0 || weekday(...d) === 6 || taken.has(ymd(...d)));
      add(d, `${x.name} (substitute day)`);
    }
  }
  out.sort((a, b) => a.date.localeCompare(b.date));
  cache.set(key, out);
  return out;
}

/** The holiday a local date (YYYY-MM-DD) is in these calendars or in the custom dates, or undefined. */
export function holidayOn(date: string, calendars: readonly string[] = [], dates: readonly string[] = []): Holiday | undefined {
  for (const d of dates) {
    const [a, b] = d.split('..');
    if (date === a || (b && date >= a! && date <= b)) return { date, name: 'a day of your own' };
  }
  const y = Number(date.slice(0, 4));
  for (const c of calendars) { const h = holidaysIn(c, y).find((x) => x.date === date); if (h) return { date, name: `${h.name} (${c})` }; }
  return undefined;
}

/** The next holidays from a date on (inclusive), at most `n`, over the next 400 days. */
export function nextHolidays(from: string, calendars: readonly string[] = [], dates: readonly string[] = [], n = 5): Holiday[] {
  const out: Holiday[] = [];
  const [y, m, d] = from.split('-').map(Number) as [number, number, number];
  for (let i = 0; i < 400 && out.length < n; i++) {
    const k = ymd(...plus(y, m, d, i));
    const h = holidayOn(k, calendars, dates);
    if (h) out.push(h);
  }
  return out;
}
