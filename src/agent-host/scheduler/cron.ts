/** Thrown for an expression that cannot be scheduled. The message is plain language for the routine form. */
export class CronError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CronError';
  }
}

/** A parsed five-field expression: the allowed values of each field. */
export interface CronSpec {
  minutes: number[];
  hours: number[];
  daysOfMonth: number[];
  months: number[];
  daysOfWeek: number[];
  /** Day-of-month and day-of-week are both restricted: either matching is enough, as cron has always done. */
  dayIsUnion: boolean;
  source: string;
  /** `L` in the day-of-month field: the last day of the month. */
  lastDayOfMonth?: boolean;
  /** `15W`: the working day nearest to that day, within the month. */
  nearestWeekdays?: number[];
  /** `5#2`: the second Friday of the month, as [weekday, n]. */
  nthWeekdays?: [number, number][];
  /** `L5`: the last Friday of the month. */
  lastWeekdays?: number[];
}

/*
 * A small five-field cron parser and next-run calculation with no
 * dependency, ported from the earlier project's scheduler.
 *
 *   fields: minute hour day-of-month month day-of-week
 *   `*`, `?` (day fields only), lists `a,b`, ranges `a-b` (wrapping allowed:
 *   `22-2`, `fri-mon`), steps `* /n`, `a-b/n`, `a/n`
 *   month and weekday names (jan…dec, sun…sat, any case); weekday 7 is Sunday
 *   @yearly @annually @monthly @weekly @daily @midnight @hourly
 *   `L` (last day of month), `nW` (nearest working day), `x#n` (n-th weekday),
 *   `Lx` (last weekday x of the month)
 *
 * Day-of-month and day-of-week: when BOTH are restricted a day matches if
 * EITHER does. A field that expands to its whole range counts as `*`, unless
 * the other day field is written without any `*`.
 *
 * Clock changes. A run is set on the wall clock of its time zone:
 *   - a time skipped by the spring change runs at the end of the gap when
 *     its hour is fixed ("every day at 02:30" still runs that day), and is
 *     skipped when the hour is `*` (the next hour runs anyway);
 *   - a time that happens twice in autumn runs ONCE when its hour is fixed,
 *     at the first of the two, and at both when the hour is `*`, since both
 *     are real hours of an hourly job.
 * The second rule differs from the earlier project, which ran a daily job twice
 * on that night; a report sent twice is a defect its owner notices.
 *
 * An unknown time zone is an error. The earlier project fell back to UTC, which
 * runs a job hours off without a word.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** Far enough to find 29 February across a skipped leap year (2096 to 2104). */
const SEARCH_YEARS = 9;

const MONTH_NAMES = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DOW_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

const ALIASES: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
};

interface FieldDef {
  key: 'minute' | 'hour' | 'dom' | 'month' | 'dow';
  label: string;
  min: number;
  max: number;
  names?: string[];
  nameBase?: number;
}

const FIELDS: readonly FieldDef[] = [
  { key: 'minute', label: 'minute', min: 0, max: 59 },
  { key: 'hour', label: 'hour', min: 0, max: 23 },
  { key: 'dom', label: 'day of the month', min: 1, max: 31 },
  { key: 'month', label: 'month', min: 1, max: 12, names: MONTH_NAMES, nameBase: 1 },
  { key: 'dow', label: 'day of the week', min: 0, max: 7, names: DOW_NAMES, nameBase: 0 },
];

interface ParsedField {
  text: string;
  values: Set<number>;
  star: boolean;
  last: boolean;
  nearest: number[];
  nth: [number, number][];
  lastDow: number[];
}

function parseValue(token: string, field: FieldDef): number {
  if (/^\d+$/.test(token)) {
    const n = Number.parseInt(token, 10);
    if (n < field.min || n > field.max) throw new CronError(`The ${field.label} must be between ${field.min} and ${field.max}; ${n} is not.`);
    return n;
  }
  const index = field.names?.indexOf(token) ?? -1;
  if (index >= 0) return index + (field.nameBase ?? 0);
  throw new CronError(`The ${field.label} part is not something a schedule can use.`);
}

/** `a-b` stepping by `step`; when a is past b the range wraps round the end of the field. */
function expandRange(a: number, b: number, step: number, field: FieldDef): number[] {
  const out: number[] = [];
  // Weekday 7 is another name for 0, so weekday ranges wrap over 0..6.
  const high = field.key === 'dow' ? 6 : field.max;
  if (a <= b) {
    for (let v = a; v <= b; v += step) out.push(v);
    return out;
  }
  const sequence: number[] = [];
  for (let v = a; v <= high; v += 1) sequence.push(v);
  for (let v = field.min; v <= b; v += 1) sequence.push(v);
  for (let i = 0; i < sequence.length; i += step) out.push(sequence[i] as number);
  return out;
}

function parseField(text: string, field: FieldDef): ParsedField {
  const isDow = field.key === 'dow';
  const isDay = isDow || field.key === 'dom';
  const result: ParsedField = { text, values: new Set(), star: false, last: false, nearest: [], nth: [], lastDow: [] };
  const add = (v: number): void => {
    result.values.add(isDow && v === 7 ? 0 : v);
  };

  if (text === '*' || (text === '?' && isDay)) {
    result.star = true;
    for (let v = field.min; v <= (isDow ? 6 : field.max); v += 1) add(v);
    return result;
  }

  const items = text.split(',');
  for (const item of items) {
    if (item === '') throw new CronError(`The ${field.label} part has an empty entry in its list.`);

    if (field.key === 'dom') {
      if (item === 'l') {
        result.last = true;
        continue;
      }
      const nearest = /^(\d+)w$/.exec(item);
      if (nearest !== null) {
        if (items.length > 1) throw new CronError('"W" (nearest working day) can only be used with a single day.');
        const n = Number.parseInt(nearest[1] as string, 10);
        if (n < 1 || n > 31) throw new CronError(`The day of the month must be between 1 and 31; ${n} is not.`);
        result.nearest.push(n);
        continue;
      }
    }
    if (isDow) {
      const nth = /^([a-z]{3}|\d+)#(\d+)$/.exec(item);
      if (nth !== null) {
        const weekday = parseValue(nth[1] as string, field) % 7;
        const n = Number.parseInt(nth[2] as string, 10);
        if (n < 1 || n > 5) throw new CronError(`"#" picks the first to fifth such weekday of a month; ${n} is not possible.`);
        result.nth.push([weekday, n]);
        continue;
      }
      const lastDow = /^l(\d+)$/.exec(item);
      if (lastDow !== null) {
        result.lastDow.push(parseValue(lastDow[1] as string, field) % 7);
        continue;
      }
    }

    const match = /^([^/]+)(?:\/(\d+))?$/.exec(item);
    if (match === null) throw new CronError(`The ${field.label} part is not something a schedule can use.`);
    const base = match[1] as string;
    const hasStep = match[2] !== undefined;
    const step = hasStep ? Number.parseInt(match[2] as string, 10) : 1;
    if (hasStep && step < 1) throw new CronError('A step ("/n") must be at least 1.');

    let low: number;
    let high: number;
    if (base === '*' || (base === '?' && isDay)) {
      low = field.min;
      high = isDow ? 6 : field.max;
    } else if (base.includes('-')) {
      const ends = base.split('-');
      if (ends.length !== 2 || ends[0] === '' || ends[1] === '') throw new CronError(`The ${field.label} part has a range that is not complete.`);
      low = parseValue(ends[0] as string, field);
      high = parseValue(ends[1] as string, field);
      if (isDow) {
        // 7 is Sunday: 0-7 is the whole week, mon-7 wraps round to Sunday.
        if (low === 0 && high === 7) high = 6;
        else {
          low %= 7;
          high %= 7;
        }
      }
    } else {
      low = parseValue(base, field);
      if (isDow) low %= 7;
      high = hasStep ? (isDow ? 6 : field.max) : low;
    }
    for (const v of expandRange(low, high, step, field)) add(v);
  }
  return result;
}

const sorted = (values: Set<number>): number[] => [...values].sort((a, b) => a - b);

/** Five fields (minute hour day-of-month month day-of-week) with lists, ranges, steps and names. Throws CronError. */
export function parseCron(expr: string): CronSpec {
  if (typeof expr !== 'string') throw new CronError('A schedule has to be text.');
  let text = expr.trim().toLowerCase();
  if (text === '') throw new CronError('The schedule is empty.');
  if (text.startsWith('@')) {
    const alias = ALIASES[text];
    // A bare shortcut only: " @daily" with stray spaces is a typing slip worth pointing out.
    if (alias === undefined || text.length !== expr.length) throw new CronError('That shortcut is not known. Use @hourly, @daily, @weekly, @monthly or @yearly.');
    text = alias;
  }
  const parts = text.split(/\s+/);
  if (parts.length !== 5) {
    throw new CronError(`A schedule has five parts (minute, hour, day of the month, month, day of the week); this one has ${parts.length}.`);
  }
  const [minute, hour, dom, month, dow] = parts.map((part, index) => parseField(part, FIELDS[index] as FieldDef)) as [ParsedField, ParsedField, ParsedField, ParsedField, ParsedField];
  if (dom.nearest.length > 0 && (dom.last || dom.values.size > 0)) throw new CronError('"W" (nearest working day) can only be used with a single day.');

  // A day field that covers its whole range counts as "any day", unless the other day field is written without any `*`.
  const domFull = dom.values.size === 31 && !dom.last && dom.nearest.length === 0;
  const dowFull = dow.values.size === 7 && dow.nth.length === 0 && dow.lastDow.length === 0;
  const domStar = dom.star || (domFull && dow.text.includes('*'));
  const dowStar = dow.star || (dowFull && dom.text.includes('*'));

  return {
    minutes: sorted(minute.values),
    hours: sorted(hour.values),
    // A field that counts as "any day" is stored as every day, so matching needs no separate flag.
    daysOfMonth: domStar ? Array.from({ length: 31 }, (_, i) => i + 1) : sorted(dom.values),
    months: sorted(month.values),
    daysOfWeek: dowStar ? [0, 1, 2, 3, 4, 5, 6] : sorted(dow.values),
    dayIsUnion: !domStar && !dowStar,
    source: expr.trim(),
    ...(dom.last ? { lastDayOfMonth: true } : {}),
    ...(dom.nearest.length > 0 ? { nearestWeekdays: dom.nearest } : {}),
    ...(dow.nth.length > 0 ? { nthWeekdays: dow.nth } : {}),
    ...(dow.lastDow.length > 0 ? { lastWeekdays: dow.lastDow } : {}),
  };
}

/* ---------------------------- day matching ---------------------------- */

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function weekdayOf(year: number, month: number, day: number): number {
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

/** The Monday-to-Friday day nearest to day n, without leaving the month. */
function nearestWeekday(year: number, month: number, n: number): number {
  const last = daysInMonth(year, month);
  const day = Math.min(n, last);
  const weekday = weekdayOf(year, month, day);
  if (weekday === 6) return day === 1 ? 3 : day - 1;
  if (weekday === 0) return day === last ? day - 2 : day + 1;
  return day;
}

function domMatches(spec: CronSpec, year: number, month: number, day: number): boolean {
  if (spec.daysOfMonth.includes(day)) return true;
  if (spec.lastDayOfMonth === true && day === daysInMonth(year, month)) return true;
  return (spec.nearestWeekdays ?? []).some((n) => nearestWeekday(year, month, n) === day);
}

function dowMatches(spec: CronSpec, year: number, month: number, day: number): boolean {
  const weekday = weekdayOf(year, month, day);
  if (spec.daysOfWeek.includes(weekday)) return true;
  if ((spec.nthWeekdays ?? []).some(([w, n]) => w === weekday && Math.ceil(day / 7) === n)) return true;
  const last = daysInMonth(year, month);
  return (spec.lastWeekdays ?? []).some((w) => w === weekday && day + 7 > last);
}

function dayMatches(spec: CronSpec, year: number, month: number, day: number): boolean {
  const dom = domMatches(spec, year, month, day);
  const dow = dowMatches(spec, year, month, day);
  return spec.dayIsUnion ? dom || dow : dom && dow;
}

/**
 * The smallest wall-clock time at or after `wall` that matches, as "local
 * milliseconds" (Date.UTC of the local fields). Null when there is none
 * within the search horizon.
 */
function nextWallMatch(spec: CronSpec, wall: number): number | null {
  let t = Math.ceil(wall / MINUTE_MS) * MINUTE_MS;
  const endYear = new Date(t).getUTCFullYear() + SEARCH_YEARS;
  for (;;) {
    const date = new Date(t);
    const year = date.getUTCFullYear();
    if (year > endYear) return null;
    const month = date.getUTCMonth() + 1;
    const day = date.getUTCDate();
    if (!spec.months.includes(month)) {
      t = Date.UTC(year, month, 1);
      continue;
    }
    if (dayMatches(spec, year, month, day)) {
      const hour0 = date.getUTCHours();
      const minute0 = date.getUTCMinutes();
      for (const hour of spec.hours) {
        if (hour < hour0) continue;
        for (const minute of spec.minutes) {
          if (hour === hour0 && minute < minute0) continue;
          return Date.UTC(year, month - 1, day, hour, minute);
        }
      }
    }
    t = Date.UTC(year, month - 1, day + 1);
  }
}

/* ----------------------------- time zones ----------------------------- */

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timezone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timezone);
  if (formatter === undefined) {
    try {
      formatter = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone,
        hourCycle: 'h23',
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
        second: 'numeric',
      });
    } catch {
      throw new CronError('That time zone is not known. Use a name like "Europe/Berlin" or "America/New_York".');
    }
    formatters.set(timezone, formatter);
  }
  return formatter;
}

/** Whether a name is a time zone this computer knows. */
export function isValidTimezone(timezone: string): boolean {
  if (typeof timezone !== 'string' || timezone.trim() === '') return false;
  try {
    formatterFor(timezone);
    return true;
  } catch {
    return false;
  }
}

/** The wall clock of an instant in a zone, as local milliseconds. */
function wallMs(instant: number, timezone: string): number {
  const fields: Record<string, number> = {};
  for (const part of formatterFor(timezone).formatToParts(new Date(instant))) {
    if (part.type !== 'literal') fields[part.type] = Number.parseInt(part.value, 10);
  }
  const base = Date.UTC(fields['year'] ?? 0, (fields['month'] ?? 1) - 1, fields['day'] ?? 1, (fields['hour'] ?? 0) % 24, fields['minute'] ?? 0, fields['second'] ?? 0);
  return base + (((instant % 1000) + 1000) % 1000);
}

/** The zone's distance from UTC at an instant, in milliseconds. */
function offsetAt(instant: number, timezone: string): number {
  const whole = Math.floor(instant / 1000) * 1000;
  return wallMs(whole, timezone) - whole;
}

/**
 * The instants at which the zone's wall clock shows `wall`: none in a spring
 * gap, two in an autumn overlap. Also the offsets in force a day before and
 * after, so the caller can tell a gap from an ordinary miss.
 */
function instantsForWall(wall: number, timezone: string): { instants: number[]; before: number; after: number } {
  const before = offsetAt(wall - DAY_MS, timezone);
  const after = offsetAt(wall + DAY_MS, timezone);
  const instants: number[] = [];
  for (const offset of before === after ? [before] : [before, after]) {
    const instant = wall - offset;
    if (wallMs(instant, timezone) === wall && !instants.includes(instant)) instants.push(instant);
  }
  if (instants.length === 0 && before === after) {
    // More than one change within a day either side (rare): try the offsets nearby.
    for (let k = -26; k <= 26; k += 1) {
      const instant = wall - offsetAt(wall + k * HOUR_MS, timezone);
      if (wallMs(instant, timezone) === wall && !instants.includes(instant)) instants.push(instant);
    }
  }
  instants.sort((a, b) => a - b);
  return { instants, before, after };
}

/** The first instant after a spring gap that contains `wall`. */
function gapEnd(wall: number, before: number, after: number, timezone: string): number {
  let low = wall - after;
  let high = wall - before;
  while (high - low > 1000) {
    const middle = Math.floor((low + high) / 2000) * 1000;
    if (offsetAt(middle, timezone) === after) high = middle;
    else low = middle;
  }
  return high;
}

/**
 * The first time after `after` the spec matches, in the given IANA time
 * zone. Clock changes follow the rules at the top of this file. Null when
 * there is none within nine years (30 February). Throws CronError for a time
 * zone this computer does not know.
 */
export function nextRun(spec: CronSpec, after: Date, timezone: string): Date | null {
  formatterFor(timezone);
  const from = after.getTime();
  if (!Number.isFinite(from)) throw new CronError('The starting time is not a valid date.');
  const everyHour = spec.hours.length === 24;

  // Near a clock change, start a few hours early on the wall clock so a
  // repeated hour that maps to instants after `from` is not missed. Away
  // from one, wall-clock order is instant order.
  let wall: number | null = Math.floor(wallMs(from, timezone) / MINUTE_MS) * MINUTE_MS;
  if (offsetAt(from - DAY_MS, timezone) !== offsetAt(from + DAY_MS, timezone)) wall -= 3 * HOUR_MS;
  let best: number | null = null;
  let firstWall: number | null = null;
  for (;;) {
    wall = nextWallMatch(spec, wall);
    if (wall === null) break;
    if (firstWall !== null && wall > firstWall + 3 * HOUR_MS) break;
    const { instants, before, after: offsetAfter } = instantsForWall(wall, timezone);
    let candidates = instants;
    if (instants.length === 0 && !everyHour && before !== offsetAfter) candidates = [gapEnd(wall, before, offsetAfter, timezone)];
    // A fixed time that happens twice runs at the first of the two only.
    if (instants.length > 1 && !everyHour) candidates = [instants[0] as number];
    for (const instant of candidates) {
      if (instant > from && (best === null || instant < best)) {
        best = instant;
        firstWall ??= wall;
      }
    }
    // No clock change within a day of this wall time: later wall times can only be later instants.
    if (best !== null && before === offsetAfter) break;
    wall += MINUTE_MS;
  }
  return best === null ? null : new Date(best);
}

/** Every match in (from, to], oldest first, at most `cap`: what was missed while the app was closed or asleep. */
export function occurrencesBetween(spec: CronSpec, from: Date, to: Date, timezone: string, cap: number): Date[] {
  const out: Date[] = [];
  let cursor = from;
  while (out.length < cap) {
    const next = nextRun(spec, cursor, timezone);
    if (next === null || next.getTime() > to.getTime()) break;
    out.push(next);
    cursor = next;
  }
  return out;
}

/**
 * The newest match at or before `at`, or null. Found by looking back over
 * growing spans, so a job that runs every minute does not cost a walk
 * through every minute since it last ran.
 */
export function lastRunAtOrBefore(spec: CronSpec, at: Date, timezone: string): Date | null {
  const end = at.getTime();
  for (const span of [HOUR_MS, DAY_MS, 32 * DAY_MS, 367 * DAY_MS, SEARCH_YEARS * 366 * DAY_MS]) {
    // One millisecond before the span, so a match exactly at its start is found.
    let found: Date | null = null;
    let cursor = new Date(end - span - 1);
    for (;;) {
      const next = nextRun(spec, cursor, timezone);
      if (next === null || next.getTime() > end) break;
      found = next;
      cursor = next;
    }
    if (found !== null) return found;
  }
  return null;
}

/** The time zone this computer is set to. */
export function localTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/** An instant as people read it on the wall clock of a zone: "8 Oct 2026, 09:00". */
export function formatInZone(date: Date, timezone: string): string {
  try {
    return new Intl.DateTimeFormat('en-GB', { timeZone: timezone, day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date);
  } catch {
    return date.toISOString();
  }
}
