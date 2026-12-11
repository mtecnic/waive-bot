/**
 * Ledger row P-381: the friction report. Pure over trace spans; every row
 * dated; command failures apart; the longest run of failures in one task.
 */
import { join } from 'node:path';
import { createElement } from 'react';
import type { FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { buildFrictionReport, FRICTION_TOP_ROWS, HARNESS_ERROR_STATUSES } from '../../src/agent-host/traces/friction';
import { emptyFrictionReport } from '../../src/shared/friction';
import type { FrictionReport } from '../../src/shared/friction';
import { ToolResultStatus } from '../../src/shared/tools';
import type { TraceSpan } from '../../src/shared/traces';

// The node type check does not read .tsx files, so the panel is loaded by path, as the other page tests do.
interface PanelModule {
  FrictionReportView: FunctionComponent<{ report: FrictionReport; now: Date }>;
  frictionSummary(report: FrictionReport): string;
  frictionKindLabel(key: string): string;
  lastSeenText(iso: string, now: Date): string;
  isOldRow(iso: string, now: Date): boolean;
  FRICTION_KIND_LABELS: Record<string, string>;
  FRICTION_PERIODS: { days: number; label: string }[];
}
const panel = (await import(join(__dirname, '..', '..', 'src', 'renderer', 'src', 'features', 'insights', 'FrictionPanel.tsx'))) as PanelModule;

const NOW = new Date('2026-09-11T12:00:00.000Z');
const SINCE = new Date('2026-08-12T12:00:00.000Z');
const DAY = 86_400_000;
const T1 = '1'.repeat(32);
const T2 = '2'.repeat(32);
let seq = 0;

function call(traceId: string, tool: string, status: string, daysAgo: number, offsetMs = 0): TraceSpan {
  const start = NOW.getTime() - daysAgo * DAY + offsetMs;
  seq += 1;
  return { traceId, spanId: seq.toString(16).padStart(16, '0'), name: 'tool call', kind: 'tool-call', startUnixMs: start, endUnixMs: start + 10, status: status === 'ok' ? 'ok' : 'error', attributes: { 'gen_ai.tool.name': tool, 'waivebot.tool.status': status } };
}
function model(traceId: string, daysAgo: number, offsetMs = 0): TraceSpan {
  const start = NOW.getTime() - daysAgo * DAY + offsetMs;
  seq += 1;
  return { traceId, spanId: seq.toString(16).padStart(16, '0'), name: 'model call', kind: 'model-call', startUnixMs: start, endUnixMs: start + 10, status: 'ok', attributes: {} };
}
function task(traceId: string, daysAgo: number): TraceSpan {
  const start = NOW.getTime() - daysAgo * DAY;
  seq += 1;
  return { traceId, spanId: seq.toString(16).padStart(16, '0'), name: 'task', kind: 'task', startUnixMs: start, endUnixMs: start + 60_000, status: 'ok', attributes: {} };
}
const build = (spans: TraceSpan[]): FrictionReport => buildFrictionReport(spans, { since: SINCE, now: NOW });

describe('P-381: the report', () => {
  it('nothing recorded is the empty report', () => {
    expect(build([])).toEqual(emptyFrictionReport(SINCE.toISOString()));
  });

  // How each way a call can end is counted. Every status the app knows is in the table.
  const outcomes: { tool: string; status: ToolResultStatus; harness: boolean; command: boolean }[] = [
    { tool: 'edit_file', status: 'ok', harness: false, command: false },
    { tool: 'edit_file', status: 'truncated', harness: false, command: false },
    { tool: 'edit_file', status: 'error', harness: true, command: false },
    { tool: 'edit_file', status: 'invalid_args', harness: true, command: false },
    { tool: 'nope', status: 'unknown_tool', harness: true, command: false },
    { tool: 'web_fetch', status: 'timeout', harness: true, command: false },
    { tool: 'web_fetch', status: 'policy_refused', harness: true, command: false },
    { tool: 'search_files', status: 'blocked', harness: true, command: false },
    { tool: 'web_fetch', status: 'rate_limited', harness: true, command: false },
    // The owner's no, a stop and a skipped call are nobody's failure.
    { tool: 'mail_send', status: 'denied', harness: false, command: false },
    { tool: 'edit_file', status: 'cancelled', harness: false, command: false },
    { tool: 'edit_file', status: 'skipped', harness: false, command: false },
    // A command's own failure is the work, not friction...
    { tool: 'run_command', status: 'error', harness: false, command: true },
    { tool: 'run_command', status: 'timeout', harness: false, command: true },
    { tool: 'run_command', status: 'ok', harness: false, command: false },
    // ...but the app refusing or rejecting a command is the app's doing.
    { tool: 'run_command', status: 'policy_refused', harness: true, command: false },
    { tool: 'run_command', status: 'invalid_args', harness: true, command: false },
  ];
  it('the table names every status there is', () => {
    expect([...new Set(outcomes.map((row) => row.status))].sort()).toEqual([...ToolResultStatus.options].sort());
  });
  it.each(outcomes)('$tool ending "$status": harness error $harness, command failure $command', ({ tool, status, harness, command }) => {
    const report = build([call(T1, tool, status, 1)]);
    expect(report.toolCalls).toBe(1);
    expect(report.harnessErrors).toBe(harness ? 1 : 0);
    expect(report.commandFailures).toBe(command ? 1 : 0);
    expect(report.byKind).toHaveLength(harness ? 1 : 0);
    expect(report.byTool).toHaveLength(harness ? 1 : 0);
    expect(HARNESS_ERROR_STATUSES.includes(status)).toBe(harness || command);
  });

  it('counts by kind and by tool, each row with its first and last day', () => {
    const spans = [
      call(T1, 'edit_file', 'invalid_args', 20),
      call(T1, 'edit_file', 'invalid_args', 12),
      call(T2, 'edit_file', 'invalid_args', 3),
      call(T2, 'web_fetch', 'policy_refused', 2),
      call(T2, 'edit_file', 'error', 1),
      call(T2, 'read_file', 'ok', 1, 50),
      call(T2, 'run_command', 'timeout', 1, 60),
      call(T2, 'run_command', 'error', 1, 70),
    ];
    const report = build(spans);
    const iso = (daysAgo: number): string => new Date(NOW.getTime() - daysAgo * DAY).toISOString();
    expect(report).toMatchObject({ since: SINCE.toISOString(), toolCalls: 8, harnessErrors: 5, commandFailures: 2, errorRate: 5 / 8 });
    expect(report.byKind).toEqual([
      { key: 'invalid_args', count: 3, first: iso(20), last: iso(3) },
      { key: 'error', count: 1, first: iso(1), last: iso(1) },
      { key: 'policy_refused', count: 1, first: iso(2), last: iso(2) },
    ]);
    expect(report.byTool).toEqual([
      { key: 'edit_file', count: 4, first: iso(20), last: iso(1) },
      { key: 'web_fetch', count: 1, first: iso(2), last: iso(2) },
    ]);
  });

  it('the order of the records does not matter, and equal counts are ranked by name', () => {
    const spans = [call(T1, 'b_tool', 'error', 2), call(T1, 'a_tool', 'error', 5), call(T1, 'c_tool', 'error', 1)];
    expect(build(spans).byTool.map((row) => row.key)).toEqual(['a_tool', 'b_tool', 'c_tool']);
    expect(build([...spans].reverse())).toEqual(build(spans));
  });

  it('only the period asked for is counted, so a solved problem drops out by itself', () => {
    const spans = [call(T1, 'edit_file', 'invalid_args', 60), call(T1, 'edit_file', 'invalid_args', 45), call(T2, 'edit_file', 'ok', 2)];
    expect(build(spans)).toMatchObject({ toolCalls: 1, harnessErrors: 0, byKind: [] });
    const wider = buildFrictionReport(spans, { since: new Date(NOW.getTime() - 90 * DAY), now: NOW });
    expect(wider.byKind).toEqual([expect.objectContaining({ key: 'invalid_args', count: 2 })]);
  });

  it('each table holds the top rows only', () => {
    const spans: TraceSpan[] = [];
    for (let n = 0; n < 20; n += 1) for (let k = 0; k <= n; k += 1) spans.push(call(T1, `tool_${String(n).padStart(2, '0')}`, 'error', 1, n * 100 + k));
    const report = build(spans);
    expect(report.byTool).toHaveLength(FRICTION_TOP_ROWS);
    expect(report.byTool[0]).toMatchObject({ key: 'tool_19', count: 20 });
    expect(report.harnessErrors).toBe(210);
  });

  describe('the longest run of failures in one task', () => {
    const run = (statuses: [string, string][], traceId = T1): TraceSpan[] => statuses.map(([tool, status], index) => call(traceId, tool, status, 1, index * 1000));

    it('a success ends a run', () => {
      const report = build(run([['edit_file', 'error'], ['edit_file', 'error'], ['read_file', 'ok'], ['edit_file', 'error'], ['edit_file', 'invalid_args'], ['edit_file', 'error']]));
      expect(report.longestErrorRun).toEqual({ count: 3, traceId: T1 });
    });

    it('a failed command is part of a run, though it is not counted as a harness error', () => {
      const report = build(run([['edit_file', 'error'], ['run_command', 'timeout'], ['run_command', 'error'], ['edit_file', 'policy_refused']]));
      expect(report.longestErrorRun.count).toBe(4);
      expect(report.harnessErrors).toBe(2);
    });

    it('the owner saying no neither ends a run nor adds to it', () => {
      const report = build(run([['edit_file', 'error'], ['mail_send', 'denied'], ['edit_file', 'error']]));
      expect(report.longestErrorRun.count).toBe(2);
    });

    it('a run does not carry over from one task to another, and the task with the longest is named', () => {
      const spans = [...run([['edit_file', 'error'], ['edit_file', 'error']], T1), ...run([['edit_file', 'error'], ['edit_file', 'error'], ['edit_file', 'error']], T2)];
      // Mixed together in time, as two tasks running side by side are.
      expect(build(spans).longestErrorRun).toEqual({ count: 3, traceId: T2 });
    });

    it('no failures: no run and no task named', () => {
      expect(build(run([['read_file', 'ok']])).longestErrorRun).toEqual({ count: 0 });
    });
  });

  describe('tasks that ended on a failed call', () => {
    it('a finished task whose last act was a failed call, with no model call after it', () => {
      const spans = [task(T1, 1), model(T1, 1, 100), call(T1, 'edit_file', 'ok', 1, 200), model(T1, 1, 300), call(T1, 'edit_file', 'error', 1, 400)];
      expect(build(spans).deadEndTasks).toBe(1);
    });
    it('a failing command as the last act counts too', () => {
      expect(build([task(T1, 1), call(T1, 'run_command', 'timeout', 1, 400)]).deadEndTasks).toBe(1);
    });
    it('not when the model spoke after the failure', () => {
      const spans = [task(T1, 1), call(T1, 'edit_file', 'error', 1, 400), model(T1, 1, 500)];
      expect(build(spans).deadEndTasks).toBe(0);
    });
    it('not when the last call worked, and not when it was only refused by the owner', () => {
      expect(build([task(T1, 1), call(T1, 'edit_file', 'error', 1, 100), call(T1, 'edit_file', 'ok', 1, 200)]).deadEndTasks).toBe(0);
      expect(build([task(T1, 1), call(T1, 'mail_send', 'denied', 1, 100)]).deadEndTasks).toBe(0);
    });
    it('not while the task is still going (no task record yet)', () => {
      expect(build([call(T1, 'edit_file', 'error', 1, 400)]).deadEndTasks).toBe(0);
    });
  });

  it('holds names, counts and times only, and survives records it does not understand', () => {
    const odd = [
      { ...call(T1, 'edit_file', 'error', 1), attributes: {} },
      { ...call(T1, 'edit_file', 'error', 1), startUnixMs: Number.NaN },
      { ...call(T1, 'x'.repeat(500), 'error', 1) },
      null as unknown as TraceSpan,
    ];
    const report = build(odd);
    expect(report.toolCalls).toBe(2);
    expect(report.byTool.every((row) => row.key.length <= 80)).toBe(true);
    expect(Object.keys(report).sort()).toEqual(['byKind', 'byTool', 'commandFailures', 'deadEndTasks', 'errorRate', 'harnessErrors', 'longestErrorRun', 'since', 'toolCalls']);
  });
});

describe('P-381: the panel', () => {
  const report = build([
    call(T1, 'edit_file', 'invalid_args', 28),
    call(T1, 'edit_file', 'invalid_args', 20),
    call(T2, 'web_fetch', 'policy_refused', 0, -60_000),
    call(T2, 'read_file', 'ok', 0, -50_000),
    call(T2, 'run_command', 'timeout', 0, -40_000),
  ]);

  it('has plain words for every kind of failure it can show', () => {
    for (const status of HARNESS_ERROR_STATUSES) expect(panel.FRICTION_KIND_LABELS[status], status).toBeTypeOf('string');
    expect(panel.frictionKindLabel('something_new')).toBe('something_new');
    expect(panel.FRICTION_PERIODS.map((period) => period.days)).toEqual([7, 30, 90]);
  });

  it('says when a row was last seen, and marks one not seen for a week as old', () => {
    const local = new Date(2026, 8, 11, 12, 0, 0);
    expect(panel.lastSeenText(new Date(2026, 8, 11, 9, 0, 0).toISOString(), local)).toBe('today');
    expect(panel.lastSeenText(new Date(2026, 8, 10, 23, 0, 0).toISOString(), local)).toBe('yesterday');
    expect(panel.lastSeenText(new Date(2026, 7, 30, 12, 0, 0).toISOString(), local)).toBe('12 days ago');
    expect(panel.lastSeenText('nonsense', local)).toBe('unknown');
    expect(panel.isOldRow(new Date(2026, 8, 5, 12, 0, 0).toISOString(), local)).toBe(false);
    expect(panel.isOldRow(new Date(2026, 8, 4, 12, 0, 0).toISOString(), local)).toBe(true);
  });

  it('the summary line is in whole numbers', () => {
    expect(panel.frictionSummary(emptyFrictionReport('x'))).toBe('No tool was used in this period, so there is nothing to count yet.');
    expect(panel.frictionSummary(report)).toBe('Your bots used a tool 5 times; 3 of those (60 in 100) failed or were refused.');
    expect(panel.frictionSummary({ ...report, harnessErrors: 0, errorRate: 0 })).toContain('none of those failed because of the app');
    expect(panel.frictionSummary({ ...report, toolCalls: 1000, harnessErrors: 2, errorRate: 0.002 })).toContain('(less than 1 in 100)');
  });

  it('renders one row per kind and per tool with "last seen", the old one visibly old', () => {
    const html = renderToStaticMarkup(createElement(panel.FrictionReportView, { report, now: NOW }));
    expect(html.match(/data-testid="friction-row"/g)).toHaveLength(4);
    expect(html).toContain('Last seen');
    expect(html).toMatch(/data-key="invalid_args" data-old="yes"[^>]*>.*?The bot filled in a tool wrongly.*?20 days ago \(not seen lately: probably solved\)/);
    expect(html).toMatch(/data-key="policy_refused" data-old="no"[^>]*>.*?today/);
    expect(html).toContain('Commands that ran and failed or ran out of time: 1.');
    expect(html).toContain('a failing test is part of the work');
  });

  it('with nothing counted it shows the one line and no table', () => {
    const html = renderToStaticMarkup(createElement(panel.FrictionReportView, { report: emptyFrictionReport(SINCE.toISOString()), now: NOW }));
    expect(html).toContain('nothing to count yet');
    expect(html).not.toContain('<table');
  });
});
