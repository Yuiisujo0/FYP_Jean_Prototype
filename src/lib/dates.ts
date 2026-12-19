/**
 * Dates as company spreadsheets write them, read the same way everywhere in the engine (filters, sorting, calculated
 * columns). A date becomes a day number (days since 1970-01-01, UTC), so comparing and subtracting dates is plain arithmetic.
 *
 * Read: 2026-11-07 (also with a time), 7/11/2026, 7-11-2026, 7.11.2026, 2026/11/07, 7 Nov 2026, 7 November 2026,
 * 7-Nov-2026, Nov 7, 2026. Slashes, dashes and dots with the year last are read DAY FIRST (7/11/2026 is 7 November), as
 * Malaysian and British sheets write them; only when that is impossible (the second number is over 12) is the first number
 * taken as the month. Whether a column needed that rule is reported, so a person can confirm it (src/lib/review.ts).
 *
 * Relative words are worked out from `today`, which the run is given (so a test, or a re-run of last month's check, can fix
 * it): today, yesterday, tomorrow, today - 7 days, today + 2 weeks, 30 days ago, 3 months ago.
 *
 * Periods, for `during`: this month, last month, next month, this year, last year, this week, last week, 2026-11, 2026,
 * November 2026, Nov 2026.
 */

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6,
  jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11,
  dec: 12, december: 12,
};
export const isMonthName = (w: string | undefined) => !!w && MONTHS[w.toLowerCase().replace(/[.,]$/, '')] !== undefined;

const DAY_MS = 86_400_000;
/** Day number of a calendar date, or null if there is no such date (31 April, 29 February 2027). */
function dayOf(y: number, m: number, d: number): number | null {
  if (!(y >= 1000 && y <= 9999 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
  const t = Date.UTC(y, m - 1, d);
  const back = new Date(t);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== m - 1 || back.getUTCDate() !== d) return null;
  return Math.round(t / DAY_MS);
}

/** The calendar date of a day number, as 2026-11-07. */
export function isoOf(day: number): string {
  const d = new Date(day * DAY_MS);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

/** 7 November 2026, for messages a person reads. */
export function longDate(day: number): string {
  const d = new Date(day * DAY_MS);
  return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}

/** Today in this browser's own time zone, as 2026-12-12. */
export function localToday(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export interface ReadDate {
  day: number;
  /** Written with slashes, dashes or dots where both numbers could be the month (3/4/2026): read day first. */
  dayFirst: boolean;
}

const TIME = String.raw`(?:[ T]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:\s*[ap]m)?)?`;
const ISO = new RegExp(String.raw`^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})${TIME}$`, 'i');
const NUMERIC = new RegExp(String.raw`^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})${TIME}$`, 'i');
const DAY_MONTH = new RegExp(String.raw`^(\d{1,2})(?:st|nd|rd|th)?[\s-]+([a-z]+)\.?,?[\s-]+(\d{4})${TIME}$`, 'i');
const MONTH_DAY = new RegExp(String.raw`^([a-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})${TIME}$`, 'i');

/** A cell or a written value read as a calendar date, or null if it is not one. Numbers on their own are never dates. */
export function readDate(text: string): ReadDate | null {
  const s = text.trim();
  if (s.length < 8 || s.length > 40) return null;
  let m = ISO.exec(s);
  if (m) { const day = dayOf(+m[1], +m[2], +m[3]); return day === null ? null : { day, dayFirst: false }; }
  m = NUMERIC.exec(s);
  if (m) {
    const a = +m[1], b = +m[2], y = +m[3];
    if (b > 12 && a <= 12) { const day = dayOf(y, a, b); return day === null ? null : { day, dayFirst: false }; }
    const day = dayOf(y, b, a);
    return day === null ? null : { day, dayFirst: a <= 12 && a !== b };
  }
  m = DAY_MONTH.exec(s);
  if (m && isMonthName(m[2])) { const day = dayOf(+m[3], MONTHS[m[2].toLowerCase()], +m[1]); return day === null ? null : { day, dayFirst: false }; }
  m = MONTH_DAY.exec(s);
  if (m && isMonthName(m[1])) { const day = dayOf(+m[3], MONTHS[m[1].toLowerCase()], +m[2]); return day === null ? null : { day, dayFirst: false }; }
  return null;
}

export const dayNumber = (text: string): number | null => readDate(text)?.day ?? null;

/** Today as a day number. `today` is an ISO date (2026-12-12). */
export function todayNumber(today: string): number {
  const d = dayNumber(today);
  if (d === null) throw new Error(`“${today}” is not a date.`);
  return d;
}

/** The day number `months` calendar months after `day` (the 31st becomes the last day of a shorter month). */
function addMonths(day: number, months: number): number {
  const d = new Date(day * DAY_MS);
  const y = d.getUTCFullYear(), m = d.getUTCMonth() + months, dd = d.getUTCDate();
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return Math.round(Date.UTC(y, m, Math.min(dd, last)) / DAY_MS);
}

function shift(day: number, n: number, unit: string): number {
  const u = unit.toLowerCase().replace(/s$/, '');
  if (u === 'day') return day + n;
  if (u === 'week') return day + 7 * n;
  if (u === 'month') return addMonths(day, n);
  return addMonths(day, 12 * n);   // year
}

const UNIT = '(days?|weeks?|months?|years?)';
const RELATIVE = new RegExp(String.raw`^today\s*(?:([+-])\s*(\d+)\s*${UNIT})?$`, 'i');
const AGO = new RegExp(String.raw`^(\d+)\s*${UNIT}\s+(ago|from now)$`, 'i');

/** A relative date (today, today - 7 days, 30 days ago, yesterday) as a day number, or null if `text` is not one. */
export function readRelative(text: string, today: number): number | null {
  const s = text.trim().toLowerCase().replace(/\s+/g, ' ');
  if (s === 'yesterday') return today - 1;
  if (s === 'tomorrow') return today + 1;
  let m = RELATIVE.exec(s);
  if (m) return m[1] ? shift(today, (m[1] === '-' ? -1 : 1) * +m[2], m[3]) : today;
  m = AGO.exec(s);
  if (m) return shift(today, (m[3] === 'ago' ? -1 : 1) * +m[1], m[2]);
  return null;
}

/** True if a written value names a date, a relative date or a period: such a value turns a comparison into a date comparison. */
export function looksLikeDate(text: string): boolean {
  return readDate(text) !== null || readRelative(text, 0) !== null;
}

/** A written value as a day number: a calendar date or a relative one. */
export function valueDay(text: string, today: number): number | null {
  return readDate(text)?.day ?? readRelative(text, today);
}

export interface Period { from: number; to: number; label: string }

/** A period (this month, last year, 2026-11, November 2026) as its first and last day, or null if `text` is not one. */
export function readPeriod(text: string, today: number): Period | null {
  const s = text.trim().toLowerCase().replace(/\s+/g, ' ');
  const t = new Date(today * DAY_MS);
  const y = t.getUTCFullYear(), mo = t.getUTCMonth() + 1;
  const month = (yy: number, mm: number): Period => {
    const from = dayOf(yy, mm, 1)!;
    return { from, to: addMonths(from, 1) - 1, label: longDate(from).replace(/^1 /, '') };
  };
  const year = (yy: number): Period => ({ from: dayOf(yy, 1, 1)!, to: dayOf(yy, 12, 31)!, label: String(yy) });
  let m = /^(this|last|previous|next) (month|year|week)$/.exec(s);
  if (m) {
    const step = m[1] === 'this' ? 0 : m[1] === 'next' ? 1 : -1;
    if (m[2] === 'month') { const first = addMonths(dayOf(y, mo, 1)!, step); const d = new Date(first * DAY_MS); return month(d.getUTCFullYear(), d.getUTCMonth() + 1); }
    if (m[2] === 'year') return year(y + step);
    const monday = today - ((t.getUTCDay() + 6) % 7) + 7 * step;   // weeks start on Monday
    return { from: monday, to: monday + 6, label: `the week of ${longDate(monday)}` };
  }
  m = /^(\d{4})-(\d{1,2})$/.exec(s);
  if (m && +m[2] >= 1 && +m[2] <= 12) return month(+m[1], +m[2]);
  m = /^([a-z]+)\.?,? (\d{4})$/.exec(s);
  if (m && isMonthName(m[1])) return month(+m[2], MONTHS[m[1]]);
  m = /^(\d{4})$/.exec(s);
  if (m && +m[1] >= 1000) return year(+m[1]);
  return null;
}
