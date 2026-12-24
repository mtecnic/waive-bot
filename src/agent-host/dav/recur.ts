import { Work } from './work';

/**
 * When a repeating entry takes place (RFC 5545, RRULE), for the forms people
 * really use: every so many days, weeks, months or years, on certain
 * weekdays or days of the month, so many times or until a day.
 *
 * Worked out on the wall clock, as the rule is written: "every Monday at 9"
 * stays at 9 when the clocks change. A rule with anything in it this does
 * not know is not worked out at all. The caller then shows the entry once
 * and says that it repeats, because a wrong day is worse than none.
 */

export interface RepeatRule {
  freq: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY';
  interval: number;
  count?: number;
  /** As written: a date, a wall-clock time, or with "Z" an instant. */
  until?: string;
  /** Weekday 0 (Sunday) to 6, with the number in front of it ("2MO", "-1FR"); 0 for every one. */
  byDay: { nth: number; day: number }[];
  byMonthDay: number[];
  byMonth: number[];
  bySetPos: number[];
  /** The day a week begins on. */
  weekStart: number;
}

const DAY = 86_400_000;
const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

/** A rule longer than this is not one a calendar program writes. */
const MAX_RULE_CHARS = 1000;
/** Different entries in one list ("BYMONTHDAY=1,15"): as many as a month has days, counted from either end. */
const MAX_LIST = 62;

/** The numbers of a list, each once however often it is written: the days are the same, only the work is not. */
function numbers(value: string, low: number, high: number): number[] | null {
  const out = new Set<number>();
  for (const part of value.split(',')) {
    if (!/^[+-]?\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < low || n > high || n === 0) return null;
    out.add(n);
  }
  return out.size > MAX_LIST ? null : [...out];
}

/** Reads a rule, or null for one with a part that is not worked out here (hours, weeks of the year, days of the year). */
export function readRule(value: string): RepeatRule | null {
  if (value.length > MAX_RULE_CHARS) return null;
  const parts = new Map<string, string>();
  for (const part of value.trim().toUpperCase().split(';')) {
    if (part === '') continue;
    const equals = part.indexOf('=');
    const name = part.slice(0, equals);
    if (equals < 1 || parts.has(name)) return null;
    parts.set(name, part.slice(equals + 1));
  }
  const freq = parts.get('FREQ');
  if (freq !== 'DAILY' && freq !== 'WEEKLY' && freq !== 'MONTHLY' && freq !== 'YEARLY') return null;
  const rule: RepeatRule = { freq, interval: 1, byDay: [], byMonthDay: [], byMonth: [], bySetPos: [], weekStart: 1 };
  for (const [name, text] of parts) {
    switch (name) {
      case 'FREQ':
        break;
      case 'INTERVAL':
      case 'COUNT': {
        if (!/^\d{1,6}$/.test(text) || Number(text) < 1) return null;
        rule[name === 'COUNT' ? 'count' : 'interval'] = Number(text);
        break;
      }
      case 'UNTIL':
        if (!/^\d{8}(T\d{6}Z?)?$/.test(text)) return null;
        rule.until = text;
        break;
      case 'WKST': {
        const day = WEEKDAYS.indexOf(text);
        if (day === -1) return null;
        rule.weekStart = day;
        break;
      }
      case 'BYDAY':
        for (const part of text.split(',')) {
          const found = /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/.exec(part);
          const nth = found?.[1] === undefined ? 0 : Number(found[1]);
          if (found === null || (found[1] !== undefined && (nth === 0 || Math.abs(nth) > 53))) return null;
          const day = WEEKDAYS.indexOf(found[2] ?? '');
          if (!rule.byDay.some((entry) => entry.nth === nth && entry.day === day)) rule.byDay.push({ nth, day });
        }
        if (rule.byDay.length > MAX_LIST) return null;
        break;
      case 'BYMONTHDAY':
      case 'BYMONTH':
      case 'BYSETPOS': {
        const read = numbers(text, name === 'BYMONTH' ? 1 : name === 'BYMONTHDAY' ? -31 : -366, name === 'BYMONTH' ? 12 : name === 'BYMONTHDAY' ? 31 : 366);
        if (read === null) return null;
        rule[name === 'BYMONTH' ? 'byMonth' : name === 'BYMONTHDAY' ? 'byMonthDay' : 'bySetPos'] = read;
        break;
      }
      default:
        return null;
    }
  }
  // Combinations the standard does not define, or that mean something this does not work out.
  if (rule.count !== undefined && rule.until !== undefined) return null;
  if ((freq === 'DAILY' || freq === 'WEEKLY') && (rule.byDay.some((entry) => entry.nth !== 0) || rule.bySetPos.length > 0)) return null;
  if (freq === 'WEEKLY' && rule.byMonthDay.length > 0) return null;
  if (rule.bySetPos.length > 0 && rule.byDay.length + rule.byMonthDay.length === 0) return null;
  return rule;
}

const daysInMonth = (year: number, month: number): number => new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
const weekdayOf = (day: number): number => new Date(day).getUTCDay();

/** The days of one month (as midnights) a monthly rule, or a yearly one with months, falls on. */
function daysOfMonth(rule: RepeatRule, year: number, month: number, startDay: number, work: Work): number[] {
  work.step(8 + rule.byMonthDay.length + (rule.byDay.length === 0 ? 0 : 31 * (4 + rule.byDay.length + rule.byMonthDay.length)));
  const size = daysInMonth(year, month);
  const at = (day: number): number => Date.UTC(year, month, day);
  const wanted = rule.byMonthDay.map((day) => (day > 0 ? day : size + 1 + day)).filter((day) => day >= 1 && day <= size);
  if (rule.byDay.length === 0) {
    const days = rule.byMonthDay.length > 0 ? wanted : startDay <= size ? [startDay] : [];
    return days.map(at);
  }
  const out: number[] = [];
  for (let day = 1; day <= size; day += 1) {
    if (rule.byMonthDay.length > 0 && !wanted.includes(day)) continue;
    const weekday = weekdayOf(at(day));
    const nth = Math.floor((day - 1) / 7) + 1;
    const fromEnd = -(Math.floor((size - day) / 7) + 1);
    if (rule.byDay.some((entry) => entry.day === weekday && (entry.nth === 0 || entry.nth === nth || entry.nth === fromEnd))) out.push(at(day));
  }
  return out;
}

/** The days of one year a yearly rule falls on. */
function daysOfYear(rule: RepeatRule, year: number, start: Date, work: Work): number[] {
  const startDay = start.getUTCDate();
  if (rule.byMonth.length > 0) return rule.byMonth.flatMap((month) => daysOfMonth(rule, year, month - 1, startDay, work));
  if (rule.byDay.length === 0) {
    if (rule.byMonthDay.length > 0) return Array.from({ length: 12 }, (_unused, month) => daysOfMonth(rule, year, month, startDay, work)).flat();
    return daysOfMonth(rule, year, start.getUTCMonth(), startDay, work);
  }
  // Without months the number in front of a weekday counts through the whole year.
  work.step(366 * (4 + rule.byDay.length + rule.byMonthDay.length));
  const first = Date.UTC(year, 0, 1);
  const size = Math.round((Date.UTC(year + 1, 0, 1) - first) / DAY);
  const out: number[] = [];
  for (let i = 0; i < size; i += 1) {
    const day = first + i * DAY;
    const date = new Date(day);
    if (rule.byMonthDay.length > 0) {
      const inMonth = daysInMonth(year, date.getUTCMonth());
      if (!rule.byMonthDay.some((entry) => (entry > 0 ? entry : inMonth + 1 + entry) === date.getUTCDate())) continue;
    }
    const nth = Math.floor(i / 7) + 1;
    const fromEnd = -(Math.floor((size - 1 - i) / 7) + 1);
    if (rule.byDay.some((entry) => entry.day === date.getUTCDay() && (entry.nth === 0 || entry.nth === nth || entry.nth === fromEnd))) out.push(day);
  }
  return out;
}

function bySetPos(rule: RepeatRule, days: number[], work: Work): number[] {
  work.step(days.length * (2 + rule.bySetPos.length));
  const sorted = [...new Set(days)].sort((a, b) => a - b);
  if (rule.bySetPos.length === 0) return sorted;
  return sorted.filter((_day, i) => rule.bySetPos.includes(i + 1) || rule.bySetPos.includes(i - sorted.length));
}

/** So many days, weeks, months or years are looked at for one entry; a rule that needs more is not worked out. */
export const MAX_PERIODS = 20_000;

export interface OccurrencesInput {
  rule: RepeatRule;
  /** The first time, on the wall clock (see zones.ts). It always counts as the first occurrence. */
  start: number;
  /** Occurrences that begin on the wall clock from here ... */
  from: number;
  /** ... to here, both included. */
  to: number;
  /** Whether an occurrence is still within the rule's UNTIL. */
  withinUntil(wall: number): boolean;
  /** No more than so many are wanted, the earliest ones. */
  max?: number;
  /** What may be spent on it. */
  work?: Work;
}

/**
 * The wall-clock beginnings of an entry's occurrences in a stretch of time, in order, or null when there are too many
 * days, weeks, months or years to look at. Throws a TooMuchWorkError when it takes more than `work` allows.
 */
export function occurrences(input: OccurrencesInput): number[] | null {
  const { rule, start, from, to, work = new Work() } = input;
  const startDate = new Date(start);
  const startDay = Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth(), startDate.getUTCDate());
  const timeOfDay = start - startDay;
  const out: number[] = [];
  let left = rule.count ?? Number.POSITIVE_INFINITY;
  const max = input.max ?? Number.POSITIVE_INFINITY;
  /** Takes one occurrence. False once nothing later can count any more. */
  const take = (wall: number): boolean => {
    work.step();
    if (left <= 0 || wall > to || out.length >= max || !input.withinUntil(wall)) return false;
    left -= 1;
    if (wall >= from) out.push(wall);
    return true;
  };
  if (!take(start)) return out;

  const weekOf = (day: number): number => day - ((weekdayOf(day) - rule.weekStart + 7) % 7) * DAY;
  const inMonths = (day: number): boolean => rule.byMonth.length === 0 || rule.byMonth.includes(new Date(day).getUTCMonth() + 1);
  /** The days of the period with this number, counted from the one the entry begins in. */
  const period = (n: number): { begins: number; days: number[] } => {
    const step = n * rule.interval;
    if (rule.freq === 'DAILY') {
      const day = startDay + step * DAY;
      const date = new Date(day);
      const size = daysInMonth(date.getUTCFullYear(), date.getUTCMonth());
      const fits =
        inMonths(day) &&
        (rule.byDay.length === 0 || rule.byDay.some((entry) => entry.day === date.getUTCDay())) &&
        (rule.byMonthDay.length === 0 || rule.byMonthDay.some((entry) => (entry > 0 ? entry : size + 1 + entry) === date.getUTCDate()));
      return { begins: day, days: fits ? [day] : [] };
    }
    if (rule.freq === 'WEEKLY') {
      const week = weekOf(startDay) + step * 7 * DAY;
      const wanted = rule.byDay.length > 0 ? new Set(rule.byDay.map((entry) => entry.day)) : new Set([startDate.getUTCDay()]);
      return { begins: week, days: Array.from({ length: 7 }, (_unused, i) => week + i * DAY).filter((day) => wanted.has(weekdayOf(day)) && inMonths(day)) };
    }
    if (rule.freq === 'MONTHLY') {
      const begins = Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth() + step, 1);
      const date = new Date(begins);
      return { begins, days: inMonths(begins) ? bySetPos(rule, daysOfMonth(rule, date.getUTCFullYear(), date.getUTCMonth(), startDate.getUTCDate(), work), work) : [] };
    }
    const year = startDate.getUTCFullYear() + step;
    return { begins: Date.UTC(year, 0, 1), days: bySetPos(rule, daysOfYear(rule, year, startDate, work), work) };
  };

  // An entry that has repeated for years is not counted through from its first day, unless its number of times is limited.
  let n = 0;
  if (rule.count === undefined && from > start) {
    const gone = from - start;
    const size = { DAILY: DAY, WEEKLY: 7 * DAY, MONTHLY: 31 * DAY, YEARLY: 366 * DAY }[rule.freq] * rule.interval;
    n = Math.max(0, Math.floor(gone / size) - 1);
  }
  for (let looked = 0; ; n += 1, looked += 1) {
    if (looked > MAX_PERIODS) return null;
    work.step(8 + rule.byDay.length + rule.byMonthDay.length);
    const { begins, days } = period(n);
    if (!Number.isFinite(begins)) return null;
    if (begins > to) return out;
    for (const day of days) {
      const wall = day + timeOfDay;
      // The first one is taken already; what the rule would give before it does not count.
      if (wall > start && !take(wall)) return out;
    }
  }
}
