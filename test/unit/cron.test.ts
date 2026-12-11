import { describe, expect, it } from 'vitest';
import { describeTrigger, EMPTY_WHEN, fromTrigger, needsAttention, plainError, runLabel, toLocalInput, toTrigger } from '../../src/renderer/src/features/routines/schedule';
import { CronError, formatInZone, isValidTimezone, lastRunAtOrBefore, localTimezone, nextRun, occurrencesBetween, parseCron } from '../../src/agent-host/scheduler/cron';

const iso = (date: Date | null): string | null => (date === null ? null : date.toISOString());

function nextRuns(expr: string, from: string, timezone: string, n: number): (string | null)[] {
  const spec = parseCron(expr);
  const out: (string | null)[] = [];
  let cursor: Date | null = new Date(from);
  for (let i = 0; i < n && cursor !== null; i += 1) {
    cursor = nextRun(spec, cursor, timezone);
    out.push(iso(cursor));
  }
  return out;
}
const next = (expr: string, from: string, timezone = 'UTC'): string | null => iso(nextRun(parseCron(expr), new Date(from), timezone));

/**
 * [expression, zone, start, next three times]. The table of the earlier
 * project, whose values were produced by a reference implementation,
 * with two deliberate differences marked below.
 */
const VECTORS: [string, string, string, string[]][] = [
  ['*/15 * * * *', 'UTC', '2026-10-05T10:07:30Z', ['2026-10-05T10:15:00.000Z', '2026-10-05T10:30:00.000Z', '2026-10-05T10:45:00.000Z']],
  ['5/20 * * * *', 'UTC', '2026-10-05T10:50:00Z', ['2026-10-05T11:05:00.000Z', '2026-10-05T11:25:00.000Z', '2026-10-05T11:45:00.000Z']],
  ['1-10/3 * * * *', 'UTC', '2026-10-05T10:04:00Z', ['2026-10-05T10:07:00.000Z', '2026-10-05T10:10:00.000Z', '2026-10-05T11:01:00.000Z']],
  ['0 22-2 * * *', 'UTC', '2026-10-05T23:30:00Z', ['2026-10-06T00:00:00.000Z', '2026-10-06T01:00:00.000Z', '2026-10-06T02:00:00.000Z']],
  ['0 9 * * mon-fri', 'UTC', '2026-10-09T10:00:00Z', ['2026-10-12T09:00:00.000Z', '2026-10-13T09:00:00.000Z', '2026-10-14T09:00:00.000Z']],
  ['0 9 * * 7', 'UTC', '2026-10-05T10:00:00Z', ['2026-10-11T09:00:00.000Z', '2026-10-18T09:00:00.000Z', '2026-10-25T09:00:00.000Z']],
  // Day of month and day of week both restricted: either is enough.
  ['0 0 1,15 * 1', 'UTC', '2026-10-01T00:00:00Z', ['2026-10-05T00:00:00.000Z', '2026-10-12T00:00:00.000Z', '2026-10-15T00:00:00.000Z']],
  ['0 0 13 * 5', 'UTC', '2026-10-05T00:00:00Z', ['2026-10-09T00:00:00.000Z', '2026-10-13T00:00:00.000Z', '2026-10-16T00:00:00.000Z']],
  ['0 0 */10 * 1', 'UTC', '2026-10-01T00:00:00Z', ['2026-10-05T00:00:00.000Z', '2026-10-11T00:00:00.000Z', '2026-10-12T00:00:00.000Z']],
  // A whole-range day of month written without `*` still counts beside a plain weekday list.
  ['0 0 1-31 * 1', 'UTC', '2026-10-05T12:00:00Z', ['2026-10-06T00:00:00.000Z', '2026-10-07T00:00:00.000Z', '2026-10-08T00:00:00.000Z']],
  ['0 0 * * 5#2', 'UTC', '2026-10-01T00:00:00Z', ['2026-10-09T00:00:00.000Z', '2026-11-13T00:00:00.000Z', '2026-12-11T00:00:00.000Z']],
  ['0 0 L * *', 'UTC', '2026-02-10T00:00:00Z', ['2026-02-28T00:00:00.000Z', '2026-03-31T00:00:00.000Z', '2026-04-30T00:00:00.000Z']],
  ['0 0 1 jan-mar *', 'UTC', '2026-10-05T00:00:00Z', ['2027-01-01T00:00:00.000Z', '2027-02-01T00:00:00.000Z', '2027-03-01T00:00:00.000Z']],
  ['0 9 * * *', 'America/New_York', '2026-10-05T14:00:00Z', ['2026-10-06T13:00:00.000Z', '2026-10-07T13:00:00.000Z', '2026-10-08T13:00:00.000Z']],
  // Spring forward: 02:30 does not exist on 2026-03-08 in New York. A fixed time runs at the end of the gap.
  ['30 2 * * *', 'America/New_York', '2026-03-07T12:00:00Z', ['2026-03-08T07:00:00.000Z', '2026-03-09T06:30:00.000Z', '2026-03-10T06:30:00.000Z']],
  // Fall back: 01:30 happens twice on 2026-11-01 in New York. DIFFERENT from the earlier project, which ran at both:
  // a fixed daily time runs once, at the first.
  ['30 1 * * *', 'America/New_York', '2026-10-31T12:00:00Z', ['2026-11-01T05:30:00.000Z', '2026-11-02T06:30:00.000Z', '2026-11-03T06:30:00.000Z']],
  ['0 9 * * *', 'Asia/Kathmandu', '2026-10-05T00:00:00Z', ['2026-10-05T03:15:00.000Z', '2026-10-06T03:15:00.000Z', '2026-10-07T03:15:00.000Z']],
  ['@weekly', 'UTC', '2026-10-05T00:00:00Z', ['2026-10-11T00:00:00.000Z', '2026-10-18T00:00:00.000Z', '2026-10-25T00:00:00.000Z']],
  ['0 12 29 2 *', 'UTC', '2026-03-01T00:00:00Z', ['2028-02-29T12:00:00.000Z', '2032-02-29T12:00:00.000Z', '2036-02-29T12:00:00.000Z']],
];

describe('cron: next runs (P-290)', () => {
  it('steps, ranges, lists, names, weekdays, day-of-month OR day-of-week, time zones and clock changes', () => {
    for (const [expr, timezone, start, expected] of VECTORS) {
      expect(nextRuns(expr, start, timezone, 3), `${expr} @ ${timezone} from ${start}`).toEqual(expected);
    }
  });

  it('the next run is strictly after the starting time', () => {
    expect(next('0 9 * * *', '2026-10-05T09:00:00Z')).toBe('2026-10-06T09:00:00.000Z');
    expect(next('* * * * *', '2026-10-05T09:00:59.999Z')).toBe('2026-10-05T09:01:00.000Z');
    expect(next('30 8 * * *', '2026-10-05T09:00:00Z')).toBe('2026-10-06T08:30:00.000Z');
  });

  it('day of month and day of week', () => {
    const from = '2026-10-01T00:00:00Z'; // a Thursday
    // `*` as the weekday: only the day of the month restricts.
    expect(next('0 0 15 * *', from)).toBe('2026-10-15T00:00:00.000Z');
    // `*` as the day of the month: only the weekday restricts (Monday).
    expect(next('0 0 * * 1', from)).toBe('2026-10-05T00:00:00.000Z');
    // Both restricted: either (the 2nd, or a Monday).
    expect(next('0 0 2 * mon', from)).toBe('2026-10-02T00:00:00.000Z');
    expect(next('0 0 2 * mon', '2026-10-02T00:00:00Z')).toBe('2026-10-05T00:00:00.000Z');
    // 0 and 7 are both Sunday; names ignore case.
    expect(next('0 0 * * 0', from)).toBe('2026-10-04T00:00:00.000Z');
    expect(next('0 0 * * SUN', from)).toBe('2026-10-04T00:00:00.000Z');
    expect(next('0 0 * OCT Sun', from)).toBe('2026-10-04T00:00:00.000Z');
    // Lists and ranges in one field.
    expect(nextRuns('0 1,5-6 * * *', from, 'UTC', 4)).toEqual(['2026-10-01T01:00:00.000Z', '2026-10-01T05:00:00.000Z', '2026-10-01T06:00:00.000Z', '2026-10-02T01:00:00.000Z']);
    expect(parseCron('0 0 2 * mon').dayIsUnion).toBe(true);
    expect(parseCron('0 0 2 * *').dayIsUnion).toBe(false);
  });

  it('the specials: nearest working day and the last such weekday of a month', () => {
    // 15 Aug 2026 is a Saturday: the nearest working day is Friday the 14th.
    expect(next('0 9 15W * *', '2026-08-01T00:00:00Z')).toBe('2026-08-14T09:00:00.000Z');
    // The last Friday of October 2026 is the 30th.
    expect(next('0 9 * * L5', '2026-10-01T00:00:00Z')).toBe('2026-10-30T09:00:00.000Z');
  });

  it('an expression that never matches a date gives null instead of searching for ever', () => {
    expect(nextRun(parseCron('0 0 30 2 *'), new Date('2026-01-01T00:00:00Z'), 'UTC')).toBeNull();
    expect(nextRun(parseCron('0 0 31 4,6,9,11 *'), new Date('2026-01-01T00:00:00Z'), 'UTC')).toBeNull();
  });
});

describe('cron: clock changes', () => {
  it('spring: a fixed time in the gap runs at its end; with an hourly job the missing hour is simply skipped', () => {
    // Berlin, 29 March 2026: 02:00 becomes 03:00.
    expect(next('30 2 * * *', '2026-03-28T12:00:00Z', 'Europe/Berlin')).toBe('2026-03-29T01:00:00.000Z');
    expect(nextRuns('30 * * * *', '2026-03-29T00:00:00Z', 'Europe/Berlin', 3)).toEqual(['2026-03-29T00:30:00.000Z', '2026-03-29T01:30:00.000Z', '2026-03-29T02:30:00.000Z']);
  });

  it('autumn: a fixed daily time runs once, an hourly job runs in both of the repeated hours', () => {
    // Berlin, 25 October 2026: 03:00 becomes 02:00, so 02:30 happens twice (00:30Z and 01:30Z).
    expect(nextRuns('30 2 * * *', '2026-10-24T12:00:00Z', 'Europe/Berlin', 2)).toEqual(['2026-10-25T00:30:00.000Z', '2026-10-26T01:30:00.000Z']);
    expect(nextRuns('30 * * * *', '2026-10-24T23:00:00Z', 'Europe/Berlin', 3)).toEqual(['2026-10-24T23:30:00.000Z', '2026-10-25T00:30:00.000Z', '2026-10-25T01:30:00.000Z']);
    // Asked again from inside the repeated hour, the fixed daily job does not run a second time that night.
    expect(next('30 2 * * *', '2026-10-25T00:30:00Z', 'Europe/Berlin')).toBe('2026-10-26T01:30:00.000Z');
  });

  it('an unknown time zone is an error, never a silent switch to UTC', () => {
    expect(() => nextRun(parseCron('0 9 * * *'), new Date('2026-10-05T00:00:00Z'), 'Not/AZone')).toThrow(CronError);
    expect(isValidTimezone('Europe/Berlin')).toBe(true);
    expect(isValidTimezone('Mars/Base')).toBe(false);
    expect(isValidTimezone('')).toBe(false);
    expect(typeof localTimezone()).toBe('string');
    expect(formatInZone(new Date('2026-10-05T23:30:00Z'), 'Asia/Tokyo')).toBe('6 Oct 2026, 08:30');
  });
});

describe('cron: what is and is not a schedule', () => {
  it('accepts the forms people write', () => {
    const valid = ['0 9 * * *', '*/15 * * * *', '0 9 * * MON', '@daily', '@HOURLY', '0 9 * * 7', '5-1 * * * *', '0 0 * * 5#2', '0 0 L * *', '0 0 15W * *', '* * ? * *', '0 9 * * * ', '0 0 * * 0-7', '1,2-5/2,30 * * * *'];
    for (const expr of valid) expect(() => parseCron(expr), JSON.stringify(expr)).not.toThrow();
  });

  it('refuses everything else with a CronError in plain words', () => {
    const invalid = ['', '   ', 'foo', '0 9 * *', '60 * * * *', '* 24 * * *', '* * 0 * *', '* * 32 * *', '* * * 13 *', '* * * * 8', '*/0 * * * *', '? * * * *', '@reboot', ' @daily', '0 9 * * 1,', 'H * * * *', '0 9 * * Monday', '2026-03-01T09:00:00', '0 0 1W,2 * *', '0 0 * * 1#6'];
    for (const expr of invalid) {
      let thrown: unknown;
      try {
        parseCron(expr);
      } catch (err) {
        thrown = err;
      }
      expect(thrown, JSON.stringify(expr)).toBeInstanceOf(CronError);
      // The message goes on the routine form: no code words, no stack.
      expect((thrown as Error).message).not.toMatch(/undefined|NaN|Error:/);
    }
    expect(() => parseCron('61 * * * *')).toThrow(/minute must be between 0 and 59/);
    expect(() => parseCron('0 9 * *')).toThrow(/five parts/);
  });

  it('parses into plain lists of allowed values', () => {
    expect(parseCron('*/20 9-10 1,15 */6 1-5')).toMatchObject({
      minutes: [0, 20, 40],
      hours: [9, 10],
      daysOfMonth: [1, 15],
      months: [1, 7],
      daysOfWeek: [1, 2, 3, 4, 5],
      dayIsUnion: true,
      source: '*/20 9-10 1,15 */6 1-5',
    });
    expect(parseCron('0 0 * * *').daysOfMonth).toHaveLength(31);
  });
});

describe('cron: catching up', () => {
  const daily = parseCron('0 9 * * *');

  it('lists every occurrence in (from, to], oldest first, up to the cap', () => {
    const got = occurrencesBetween(daily, new Date('2026-10-05T09:00:00Z'), new Date('2026-10-08T09:00:00Z'), 'UTC', 10).map(iso);
    expect(got).toEqual(['2026-10-06T09:00:00.000Z', '2026-10-07T09:00:00.000Z', '2026-10-08T09:00:00.000Z']);
    expect(occurrencesBetween(daily, new Date('2026-10-05T09:00:00Z'), new Date('2026-11-08T09:00:00Z'), 'UTC', 2)).toHaveLength(2);
    expect(occurrencesBetween(daily, new Date('2026-10-05T09:00:00Z'), new Date('2026-10-05T10:00:00Z'), 'UTC', 10)).toEqual([]);
  });

  it('finds the newest occurrence at or before a moment without walking through every one since', () => {
    expect(iso(lastRunAtOrBefore(daily, new Date('2026-10-08T15:00:00Z'), 'UTC'))).toBe('2026-10-08T09:00:00.000Z');
    expect(iso(lastRunAtOrBefore(daily, new Date('2026-10-08T09:00:00Z'), 'UTC'))).toBe('2026-10-08T09:00:00.000Z');
    expect(iso(lastRunAtOrBefore(parseCron('* * * * *'), new Date('2026-10-08T15:00:30Z'), 'UTC'))).toBe('2026-10-08T15:00:00.000Z');
    expect(iso(lastRunAtOrBefore(parseCron('0 12 29 2 *'), new Date('2026-10-08T15:00:00Z'), 'UTC'))).toBe('2024-02-29T12:00:00.000Z');
    expect(lastRunAtOrBefore(parseCron('0 0 30 2 *'), new Date('2026-10-08T15:00:00Z'), 'UTC')).toBeNull();
  });
});

describe('the routine form’s simple choices', () => {
  const now = new Date('2026-10-05T08:00:00Z');

  it('every day and every week become schedules the scheduler can read, at the time chosen', () => {
    const daily = toTrigger({ ...EMPTY_WHEN, kind: 'daily', time: '07:30' }, 'Europe/Berlin', now);
    expect(daily).toEqual({ ok: true, trigger: { kind: 'cron', expression: '30 7 * * *', timezone: 'Europe/Berlin' } });
    const weekly = toTrigger({ ...EMPTY_WHEN, kind: 'weekly', time: '18:05', weekday: 5 }, 'UTC', now);
    expect(weekly).toEqual({ ok: true, trigger: { kind: 'cron', expression: '5 18 * * 5', timezone: 'UTC' } });
    for (const result of [daily, weekly]) {
      if (!result.ok || result.trigger.kind !== 'cron') throw new Error('expected a schedule');
      expect(nextRun(parseCron(result.trigger.expression), now, result.trigger.timezone)).not.toBeNull();
    }
    // Friday 9 October 2026, 18:05 UTC.
    expect(next('5 18 * * 5', '2026-10-05T08:00:00Z')).toBe('2026-10-09T18:05:00.000Z');
  });

  it('once becomes one exact instant, and a time that has passed is refused in plain words', () => {
    const once = toTrigger({ ...EMPTY_WHEN, kind: 'once', onceAt: toLocalInput(new Date('2026-10-06T09:00:00Z')) }, 'UTC', now);
    expect(once).toEqual({ ok: true, trigger: { kind: 'once', at: '2026-10-06T09:00:00.000Z' } });
    expect(toTrigger({ ...EMPTY_WHEN, kind: 'once', onceAt: toLocalInput(new Date('2026-10-04T09:00:00Z')) }, 'UTC', now)).toEqual({ ok: false, error: 'That time has already passed. Choose a time in the future.' });
    expect(toTrigger({ ...EMPTY_WHEN, kind: 'once', onceAt: '' }, 'UTC', now).ok).toBe(false);
    expect(toTrigger({ ...EMPTY_WHEN, kind: 'daily', time: '25:00' }, 'UTC', now).ok).toBe(false);
    expect(toTrigger({ ...EMPTY_WHEN, kind: 'cron', cron: '0 9 * *' }, 'UTC', now).ok).toBe(false);
    expect(toTrigger({ ...EMPTY_WHEN, kind: 'cron', cron: ' 0 9 * * 1-5 ' }, 'UTC', now)).toEqual({ ok: true, trigger: { kind: 'cron', expression: '0 9 * * 1-5', timezone: 'UTC' } });
  });

  it('a saved schedule opens as the choice that made it; anything else opens as the advanced one', () => {
    expect(fromTrigger({ kind: 'cron', expression: '30 7 * * *', timezone: 'UTC' })).toMatchObject({ kind: 'daily', time: '07:30' });
    expect(fromTrigger({ kind: 'cron', expression: '5 18 * * 7', timezone: 'UTC' })).toMatchObject({ kind: 'weekly', time: '18:05', weekday: 0 });
    expect(fromTrigger({ kind: 'cron', expression: '*/15 9-17 * * 1-5', timezone: 'UTC' })).toMatchObject({ kind: 'cron', cron: '*/15 9-17 * * 1-5' });
    expect(fromTrigger({ kind: 'once', at: '2026-10-06T09:00:00.000Z' })).toMatchObject({ kind: 'once', onceAt: toLocalInput(new Date('2026-10-06T09:00:00.000Z')) });
    expect(describeTrigger({ kind: 'cron', expression: '30 7 * * *', timezone: 'UTC' }, 'UTC')).toBe('Every day at 07:30');
    expect(describeTrigger({ kind: 'cron', expression: '5 18 * * 5', timezone: 'Asia/Tokyo' }, 'UTC')).toBe('Every Friday at 18:05 (Asia/Tokyo time)');
    expect(describeTrigger({ kind: 'cron', expression: '*/15 * * * *', timezone: 'UTC' }, 'UTC')).toBe('Advanced schedule: */15 * * * *');
    // What the "watch a site" set-up makes for "every hour" and "every six hours" is said in words, never as an expression.
    expect(describeTrigger({ kind: 'cron', expression: '7 * * * *', timezone: 'UTC' }, 'UTC')).toBe('Every hour, at 7 minutes past');
    expect(describeTrigger({ kind: 'cron', expression: '0 * * * *', timezone: 'UTC' }, 'UTC')).toBe('Every hour');
    expect(describeTrigger({ kind: 'cron', expression: '7 */6 * * *', timezone: 'Asia/Tokyo' }, 'UTC')).toBe('Every six hours (Asia/Tokyo time)');
    for (const [, entry] of Object.entries({ hour: '7 * * * *', six: '7 */6 * * *', day: '7 8 * * *' })) {
      expect(describeTrigger({ kind: 'cron', expression: entry, timezone: 'UTC' }, 'UTC')).not.toMatch(/\*/);
    }
  });

  it('the history names missed and late runs for what they are', () => {
    const base = { id: 'r', routineId: 'a', scheduledFor: '2026-10-05T09:00:00.000Z', notified: true };
    expect(runLabel({ ...base, status: 'missed', lateByMs: 86_400_000 })).toBe('Missed (the app was not open)');
    expect(runLabel({ ...base, status: 'success', lateByMs: 6 * 3_600_000 })).toBe('Finished. Ran 6 hours late');
    expect(runLabel({ ...base, status: 'success' })).toBe('Finished');
    expect(runLabel({ ...base, status: 'stale' })).toContain('stopped unexpectedly');
    expect(needsAttention({ ...base, status: 'missed' }, new Date('2026-10-06T09:00:00Z'))).toBe(true);
    expect(needsAttention({ ...base, status: 'stale' }, new Date('2026-10-06T09:00:00Z'))).toBe(true);
    expect(needsAttention({ ...base, status: 'success' }, new Date('2026-10-06T09:00:00Z'))).toBe(false);
    expect(needsAttention({ ...base, status: 'missed' }, new Date('2026-11-06T09:00:00Z'))).toBe(false);
    expect(plainError(new Error("Error invoking remote method 'routines:save': CronError: The minute must be between 0 and 59; 61 is not."))).toBe('The minute must be between 0 and 59; 61 is not.');
    expect(plainError(new Error("Error invoking remote method 'routines:save': Error: [{\"code\":\"too_small\"}]"))).toBe('That did not work. Check the fields and try again.');
  });
});
