/**
 * The Workflows page's logic, and the page drawn once without a window to
 * hold its test ids and its plain-text rule in place.
 */
import { createElement, type FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  blankFlow,
  canResume,
  canStop,
  checkDraft,
  checkOfKind,
  countsText,
  estimateText,
  flowFromTemplate,
  flowJson,
  listFromText,
  moveStep,
  needsSecondClick,
  newStep,
  parseFlowJson,
  plainIssue,
  removeStep,
  replaceStep,
  sourceOfKind,
  startLabel,
  stepCounts,
  stepStatusLabel,
  suffixesFromText,
  uniqueId,
  usageText,
  withFlow,
  withoutFlow,
} from '../../../src/renderer/src/features/flows/flowsModel';
import { defaultBot } from '../../../src/shared/bots';
import { FLOW_TEMPLATES } from '../../../src/shared/flowTemplates';
import { FlowDefinition, FlowStep } from '../../../src/shared/flows';
import type { FlowCheck, FlowEachSource, FlowRun } from '../../../src/shared/flows';
import { Settings } from '../../../src/shared/settings';

const bots = [
  { ...defaultBot(), id: 'assistant', name: 'Assistant' },
  { ...defaultBot(), id: 'bookkeeper', name: 'Bookkeeper' },
];
const settings = Settings.parse({ bots });
const BOT_IDS = bots.map((bot) => bot.id);
const everyFile = FLOW_TEMPLATES[0];
if (everyFile === undefined) throw new Error('no template');

describe('making a workflow', () => {
  it('a ready-made one is copied with its own id and the chosen bot in every step, and is valid to save', () => {
    const first = flowFromTemplate(everyFile, 'bookkeeper', settings);
    expect(first.id).toBe('every-file');
    expect(first.steps.filter((step) => 'botId' in step && step.botId !== undefined).every((step) => 'botId' in step && step.botId === 'bookkeeper')).toBe(true);
    expect(checkDraft(first, BOT_IDS)).toMatchObject({ ok: true });
    // The template itself is not touched.
    expect(everyFile.flow.steps[0]).toMatchObject({ botId: 'assistant' });

    const withOne = withFlow(settings, first, null) as Settings;
    const second = flowFromTemplate(everyFile, 'assistant', withOne);
    expect(second.id).toBe('every-file-2');
    const withTwo = withFlow(withOne, second, null) as Settings;
    expect(Settings.safeParse(withTwo).success).toBe(true);
    expect(withTwo.flows.map((flow) => flow.id)).toEqual(['every-file', 'every-file-2']);
  });

  it('an empty one, every kind of new step, check and item source is valid as made', () => {
    const blank = blankFlow('assistant', settings);
    expect(checkDraft(blank, BOT_IDS)).toMatchObject({ ok: true });
    let flow = blank;
    for (const kind of ['ask', 'each', 'verify', 'until', 'report'] as const) {
      const step = newStep(kind, 'assistant', flow.steps);
      expect(FlowStep.safeParse(step).success, kind).toBe(true);
      flow = { ...flow, steps: [...flow.steps, step] };
    }
    expect(checkDraft(flow, BOT_IDS)).toMatchObject({ ok: true });
    expect(new Set(flow.steps.map((step) => step.id)).size).toBe(flow.steps.length);
    for (const kind of ['not-empty', 'contains', 'matches', 'json', 'file-exists', 'command', 'reviewer'] as FlowCheck['kind'][]) {
      expect(FlowStep.safeParse({ kind: 'verify', id: 'c', of: 'first', check: checkOfKind(kind, 'assistant') }).success, kind).toBe(true);
    }
    for (const from of ['list', 'lines', 'files', 'step'] as FlowEachSource['from'][]) {
      expect(FlowStep.safeParse({ kind: 'each', id: 'e', botId: 'assistant', prompt: 'x', over: sourceOfKind(from, 'first') }).success, from).toBe(true);
    }
    expect(uniqueId('Weekly Report!', ['weekly-report'])).toBe('weekly-report-2');
    expect(uniqueId('', [])).toBe('workflow');
  });

  it('steps can be changed, moved and removed, and the last one cannot be removed', () => {
    const flow = flowFromTemplate(everyFile, 'assistant', settings);
    expect(moveStep(flow, 0, 1).steps.map((step) => step.id)).toEqual(['answered', 'files', 'summary']);
    expect(moveStep(flow, 0, -1)).toBe(flow);
    expect(removeStep(flow, 1).steps.map((step) => step.id)).toEqual(['files', 'summary']);
    const one = { ...flow, steps: flow.steps.slice(0, 1) };
    expect(removeStep(one, 0)).toBe(one);
    expect(replaceStep(flow, 2, { kind: 'report', id: 'end' }).steps[2]).toEqual({ kind: 'report', id: 'end' });
    expect(listFromText(' a \n\n b\r\n')).toEqual(['a', 'b']);
    expect(suffixesFromText('txt, .md *.PDF  bad/one .txt')).toEqual(['.txt', '.md', '.PDF']);
  });
});

describe('the raw text view is checked with the shared schema before anything is saved', () => {
  const flow = flowFromTemplate(everyFile, 'assistant', settings);

  it('round-trips a valid workflow', () => {
    const parsed = parseFlowJson(flowJson(flow), BOT_IDS);
    expect(parsed).toEqual({ ok: true, flow });
  });

  it('refuses text that is not JSON, a shape the schema does not allow, an unknown kind of step, and a step that points the wrong way', () => {
    expect(parseFlowJson('{ "id": ', BOT_IDS)).toMatchObject({ ok: false, message: expect.stringContaining('not valid JSON') });
    expect(parseFlowJson(JSON.stringify({ ...flow, steps: [] }), BOT_IDS)).toMatchObject({ ok: false });
    expect(parseFlowJson(JSON.stringify({ ...flow, budget: { maxAgentRuns: 5000 } }), BOT_IDS)).toMatchObject({ ok: false, message: 'This cannot be saved yet. The limit on turns must be a whole number between 1 and 1024.' });
    expect(parseFlowJson(JSON.stringify({ ...flow, steps: [{ kind: 'run-shell', id: 'x', command: 'rm -rf /' }] }), BOT_IDS)).toMatchObject({ ok: false });
    expect(parseFlowJson(JSON.stringify({ ...flow, steps: [flow.steps[1], flow.steps[0]] }), BOT_IDS)).toMatchObject({ ok: false, message: expect.stringContaining('not an earlier step') });
    expect(parseFlowJson(flowJson(flow), ['someone-else'])).toMatchObject({ ok: false, message: expect.stringContaining('no longer exists') });
    expect(parseFlowJson(JSON.stringify({ ...flow, steps: [flow.steps[0], flow.steps[0]] }), BOT_IDS)).toMatchObject({ ok: false });
  });

  it('says what is wrong with a draft in plain words, by where it is, and never shows the validator\'s own message', () => {
    const say = (draft: unknown): string => {
      const result = checkDraft(draft, BOT_IDS);
      if (result.ok) throw new Error('expected a problem');
      return result.message;
    };
    const step = flow.steps[0];
    const withStep = (change: Record<string, unknown>): unknown => ({ ...flow, steps: [{ ...step, ...change }, ...flow.steps.slice(1)] });
    const cases: [unknown, string][] = [
      [{ ...flow, name: '' }, 'This cannot be saved yet. Give the workflow a name.'],
      [{ ...flow, name: 'x'.repeat(81) }, 'This cannot be saved yet. The name of the workflow is too long (80 characters at most).'],
      [{ ...flow, steps: [] }, 'This cannot be saved yet. A workflow needs at least one step.'],
      [{ ...flow, steps: [{ kind: 'run-shell', id: 'x', command: 'rm -rf /' }] }, 'This cannot be saved yet. Step 1 has a kind this app does not know. Use one of: ask, each, verify, until, report.'],
      [{ ...flow, steps: [flow.steps[0], flow.steps[0]] }, 'This cannot be saved yet. Two steps have the same short name. Give each step its own.'],
      [withStep({ id: '' }), 'This cannot be saved yet. Step 1 needs a short name: small letters, digits and dashes, 32 at most.'],
      [withStep({ id: 'Has Spaces' }), 'This cannot be saved yet. Step 1 needs a short name: small letters, digits and dashes, 32 at most.'],
      [{ ...flow, steps: [{ kind: 'ask', id: 'a', botId: 'assistant', prompt: '' }] }, 'This cannot be saved yet. Step 1: write what to ask.'],
      [{ ...flow, steps: [{ kind: 'until', id: 'a', botId: 'assistant', goal: '' }] }, 'This cannot be saved yet. Step 1: write the goal.'],
      [{ ...flow, steps: [{ kind: 'until', id: 'a', botId: 'assistant', goal: 'g', maxTurns: 900 }] }, 'This cannot be saved yet. Step 1: the most turns must be between 1 and 200.'],
      [{ ...flow, steps: [{ kind: 'ask', id: 'a', botId: 'assistant', prompt: 'p' }, { kind: 'verify', id: 'v', of: 'a', check: { kind: 'contains', text: '' } }] }, 'This cannot be saved yet. Step 2: write the text the result must contain (500 characters at most).'],
      [{ ...flow, steps: [{ kind: 'ask', id: 'a', botId: 'assistant', prompt: 'p' }, { kind: 'verify', id: 'v', of: 'a', check: { kind: 'guess' } }] }, 'This cannot be saved yet. Step 2: choose a kind of check.'],
      [{ ...flow, steps: [{ kind: 'each', id: 'e', botId: 'assistant', prompt: 'p', over: { from: 'list', items: [] } }] }, 'This cannot be saved yet. Step 1: list at least one item, and leave no item empty.'],
      [{ ...flow, inputLabel: '' }, 'This cannot be saved yet. Write the question that is asked at the start, or switch that question off.'],
      [{ ...flow, budget: { maxMinutes: 0 } }, 'This cannot be saved yet. The limit on time must be between 1 and 1440 minutes.'],
      [{ ...flow, steps: [{ kind: 'ask', id: 'a', botId: 'assistant', prompt: 'p', surprise: { deep: 1 }, tools: 'all' }] }, 'This cannot be saved yet. Step 1: the list of tools is not valid.'],
      ['not a workflow', 'This cannot be saved yet. Something in this workflow is not filled in correctly.'],
    ];
    for (const [draft, message] of cases) expect(say(draft), JSON.stringify(draft).slice(0, 120)).toBe(message);
    // Whatever is wrong, the words are never the validator's.
    for (const [draft] of cases) expect(say(draft)).not.toMatch(/expected|Too small|Too big|Invalid|discriminator|>=|\(at /);
    expect(plainIssue({ code: 'too_small', path: ['steps', 4, 'somethingNew'] })).toBe('Something in step 5 is not filled in correctly.');
  });

  it('saving replaces the workflow it was opened from, refuses a taken id and a full list, and deleting removes it', () => {
    const one = withFlow(settings, flow, null) as Settings;
    const renamed = { ...flow, id: 'invoices', name: 'Invoices' };
    const replaced = withFlow(one, renamed, flow.id) as Settings;
    expect(replaced.flows.map((entry) => entry.id)).toEqual(['invoices']);
    expect(withFlow(one, flow, null)).toBeNull();
    const full = { ...settings, flows: Array.from({ length: 64 }, (_, i) => ({ ...flow, id: `f${i}` })) };
    expect(withFlow(full, flow, null)).toBeNull();
    expect(withFlow(full, { ...flow, id: 'f3' }, 'f3')).not.toBeNull();
    expect(withoutFlow(one, flow.id).flows).toEqual([]);
  });
});

describe('before a start', () => {
  it('says how many turns in plain words and asks for a second click above 16', () => {
    expect(estimateText({ agentRuns: { min: 1, max: 1 }, note: '' })).toBe('This would ask a bot 1 turn in all.');
    expect(estimateText({ agentRuns: { min: 3, max: 21 }, note: '' })).toBe('This would ask a bot between 3 and 21 turns in all.');
    expect(estimateText({ agentRuns: { min: 0, max: 0 }, note: '' })).toBe('This would not start any bot.');
    const small = { agentRuns: { min: 16, max: 16 }, note: '' };
    const large = { agentRuns: { min: 2, max: 17 }, note: '' };
    expect(needsSecondClick(small)).toBe(false);
    expect(needsSecondClick(large)).toBe(true);
    expect(needsSecondClick(null)).toBe(false);
    expect(startLabel(small, false)).toBe('Start');
    expect(startLabel(large, false)).toBe('Start…');
    expect(startLabel(large, true)).toBe('Yes, start up to 17 turns');
  });
});

describe('a run in words', () => {
  it('counts done, failed and waiting, and tells a step that has not begun from one that waits for a yes', () => {
    const each = { stepId: 'all', kind: 'each' as const, status: 'waiting' as const, agentRuns: 5, items: { total: 6, done: 3, failed: 1 }, message: '2 items are waiting for your OK in Approvals.' };
    expect(stepCounts(each)).toEqual({ total: 6, done: 3, failed: 1, waiting: 2 });
    expect(countsText({ total: 6, done: 3, failed: 1, waiting: 2 }, 'paused')).toBe('3 of 6 done, 1 failed, 2 waiting');
    expect(countsText({ total: 6, done: 3, failed: 0, waiting: 3 }, 'running')).toBe('3 of 6 done, 3 to go');
    expect(countsText({ total: 6, done: 6, failed: 0, waiting: 0 }, 'finished')).toBe('6 of 6 done');
    expect(stepStatusLabel(each, 'paused')).toBe('Waiting for your OK');
    expect(stepStatusLabel({ stepId: 'next', kind: 'ask', status: 'waiting', agentRuns: 0 }, 'paused')).toBe('Not started');
    expect(stepStatusLabel({ stepId: 'next', kind: 'ask', status: 'waiting', agentRuns: 0 }, 'running')).toBe('Not started yet');
    expect(stepCounts({ stepId: 'a', kind: 'ask', status: 'passed', agentRuns: 1 })).toBeNull();
  });

  it('shows what was used, cost only where a price is known, and offers Stop and Resume only when they can work', () => {
    expect(usageText({ agentRuns: 4, maxAgentRuns: 128, tokens: 1500 })).toBe('4 of 128 turns used · 1500 tokens');
    expect(usageText({ agentRuns: 1, maxAgentRuns: 1, tokens: 2_400_000, costUsd: 0.256 })).toBe('1 of 1 turn used · 2.4 million tokens · about $0.26');
    expect(canStop({ state: 'running' })).toBe(true);
    expect(canStop({ state: 'paused' })).toBe(false);
    expect(canResume({ state: 'paused', resumable: true })).toBe(true);
    expect(canResume({ state: 'running', resumable: true })).toBe(false);
    expect(canResume({ state: 'failed', resumable: false })).toBe(false);
  });
});

/**
 * The page is a .tsx file, which the type check of the tests does not read (it has no JSX setting), so it is
 * loaded by a path the compiler does not follow and given its props' types here.
 */
const FEATURE = '../../../src/renderer/src/features/flows';
let FlowsView: FunctionComponent<{ settings: Settings }>;
let RunDetails: FunctionComponent<{ run: FlowRun; onStop(runId: string): void; onResume(runId: string): void }>;
beforeAll(async () => {
  const page = (await import(`${FEATURE}/FlowsView`)) as { FlowsView: typeof FlowsView; RunDetails: typeof RunDetails };
  FlowsView = page.FlowsView;
  RunDetails = page.RunDetails;
});

describe('the page', () => {
  const html = (flows: unknown[]) => renderToStaticMarkup(createElement(FlowsView, { settings: Settings.parse({ bots, flows }) }));

  it('with no workflow it offers a new one and explains in plain words what a workflow is', () => {
    const page = html([]);
    for (const id of ['flows-view', 'flow-new']) expect(page).toContain(`data-testid="${id}"`);
    expect(page).toContain('The app decides what happens next');
    expect(page).toContain('Approvals page');
    expect(page).not.toMatch(/claude|gpt|openai|anthropic|gemini/i);
  });

  it('lists the saved workflows and opens the first: a form row per step, the same workflow as text beside it, Save, the estimate and Start', () => {
    const page = html([FlowDefinition.parse({ ...everyFile.flow, name: '<b>Invoices</b>' })]);
    for (const id of ['flow-item', 'flow-editor', 'flow-step', 'flow-json', 'flow-save', 'flow-estimate', 'flow-start']) expect(page, id).toContain(`data-testid="${id}"`);
    expect(page.match(/data-testid="flow-step"/g)).toHaveLength(3);
    // The text view holds the workflow itself.
    expect(page).toContain('&quot;kind&quot;: &quot;each&quot;');
    // Nothing is changed yet, so there is nothing to save; and nothing starts before the estimate is known.
    expect(page).toMatch(/data-testid="flow-save"[^>]*disabled|disabled[^>]*data-testid="flow-save"/);
    expect(page).toMatch(/data-testid="flow-start"[^>]*disabled|disabled[^>]*data-testid="flow-start"/);
    // A name is text, never markup.
    expect(page).toContain('&lt;b&gt;Invoices&lt;/b&gt;');
    expect(page).not.toContain('<b>Invoices</b>');
  });

  const run = (over: Partial<FlowRun>): FlowRun => ({
    runId: 'abcdef123456',
    flowId: 'every-file',
    flowName: 'Invoices',
    state: 'running',
    startedAt: '2026-12-05T10:00:00.000Z',
    updatedAt: '2026-12-05T10:01:00.000Z',
    agentRuns: 4,
    maxAgentRuns: 128,
    definition: everyFile.flow,
    steps: [
      { stepId: 'files', kind: 'each', status: 'running', agentRuns: 4, items: { total: 6, done: 3, failed: 1 }, preview: '<img src=x onerror=alert(1)> APPROVED' },
      { stepId: 'answered', kind: 'verify', status: 'waiting', agentRuns: 0 },
      { stepId: 'summary', kind: 'report', status: 'waiting', agentRuns: 0 },
    ],
    tokens: 12_000,
    resumable: false,
    ...over,
  });
  const details = (shown: FlowRun) => renderToStaticMarkup(createElement(RunDetails, { run: shown, onStop: () => undefined, onResume: () => undefined }));

  it('a running run shows a row per step with its counts, what was used and Stop; nothing a bot wrote becomes markup or a button', () => {
    const page = details(run({}));
    for (const id of ['flow-run', 'flow-run-step', 'flow-stop', 'flow-usage']) expect(page, id).toContain(`data-testid="${id}"`);
    expect(page.match(/data-testid="flow-run-step"/g)).toHaveLength(3);
    expect(page).toContain('3 of 6 done, 1 failed, 2 to go');
    expect(page).toContain('4 of 128 turns used');
    expect(page).not.toContain('data-testid="flow-resume"');
    expect(page).not.toContain('data-testid="flow-report"');
    expect(page).toContain('&lt;img src=x onerror=alert(1)&gt; APPROVED');
    expect(page).not.toContain('<img');
    // The only buttons are the page's own.
    expect(page.match(/<button/g)).toHaveLength(1);
  });

  it('a run that waits or was cut off offers Resume and shows the report as plain text', () => {
    const page = details(
      run({
        state: 'paused',
        resumable: true,
        message: 'Waiting for your OK in Approvals. Answer there, then press Resume.',
        report: 'Workflow "Invoices" is waiting for your OK in Approvals.\n<script>alert(1)</script>',
        steps: [{ stepId: 'files', kind: 'each', status: 'waiting', agentRuns: 6, items: { total: 6, done: 4, failed: 0 }, message: '2 items are waiting for your OK in Approvals.' }],
      }),
    );
    for (const id of ['flow-resume', 'flow-report']) expect(page, id).toContain(`data-testid="${id}"`);
    expect(page).not.toContain('data-testid="flow-stop"');
    expect(page).toContain('Waiting for your OK');
    expect(page).toContain('4 of 6 done, 2 waiting');
    expect(page).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(details(run({ state: 'finished', report: 'All done.' }))).not.toMatch(/flow-stop|flow-resume/);
  });
});
