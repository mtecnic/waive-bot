import { FLOW_CONFIRM_ABOVE_AGENT_RUNS, flowProblem } from '../../../../shared/flowTemplates';
import type { FlowTemplate } from '../../../../shared/flowTemplates';
import { FlowDefinition } from '../../../../shared/flows';
import type { FlowCheck, FlowEachSource, FlowEstimate, FlowRun, FlowRunState, FlowStep, FlowStepState } from '../../../../shared/flows';
import type { Settings } from '../../../../shared/settings';

/**
 * The Workflows page's logic, kept apart from the page so it can be tested
 * without a window: making a workflow from a ready-made one, keeping the
 * form and the raw text in step, and turning a run's recorded state into
 * the words and counts the owner reads.
 *
 * A run's report, previews and messages can carry text a bot wrote. Nothing
 * here reads them for meaning: they are passed through to be shown as plain
 * text.
 */

export const MAX_FLOWS = 64;
export const MAX_STEPS = 50;

export const STEP_KIND_LABELS: Readonly<Record<FlowStep['kind'], string>> = {
  ask: 'Ask a bot once',
  each: 'Do the same for every item',
  verify: 'Check a result',
  until: 'Keep going until a check passes',
  report: 'Write the summary',
};

export const STEP_KIND_HELP: Readonly<Record<FlowStep['kind'], string>> = {
  ask: 'One bot is asked one thing. Its answer is this step’s result.',
  each: 'A bot is asked the same thing once for each item, several at a time.',
  verify: 'The app checks the result of an earlier step. The check decides pass or fail and nothing else.',
  until: 'A bot works on one goal, turn after turn, until the check passes or a limit is reached.',
  report: 'One summary at the end. The app writes it from what it recorded, or a bot writes it if you name one.',
};

export const CHECK_LABELS: Readonly<Record<FlowCheck['kind'], string>> = {
  'not-empty': 'The result is not empty',
  contains: 'The result contains some text',
  matches: 'The result matches a pattern',
  json: 'The result is valid JSON',
  'file-exists': 'A file is there',
  command: 'A command succeeds',
  reviewer: 'Another bot says PASS',
};

export const SOURCE_LABELS: Readonly<Record<FlowEachSource['from'], string>> = {
  list: 'A list typed here',
  lines: 'The lines of a file',
  files: 'The files in a folder',
  step: 'The lines of an earlier step’s result',
};

export const ON_FAIL_LABELS: Readonly<Record<'stop' | 'retry' | 'continue', string>> = {
  stop: 'Stop the workflow',
  retry: 'Do the step again',
  continue: 'Note it and carry on',
};

const slug = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);

/** An id nothing else in `taken` has: the base, or the base with a number after it. */
export function uniqueId(base: string, taken: readonly string[], max = 48): string {
  const root = slug(base) || 'workflow';
  if (!taken.includes(root)) return root.slice(0, max);
  for (let n = 2; n < 10_000; n += 1) {
    const candidate = `${root.slice(0, max - String(n).length - 1)}-${n}`;
    if (!taken.includes(candidate)) return candidate;
  }
  return `${root.slice(0, max - 6)}-${Date.now() % 100_000}`;
}

/** Every place a step names a bot gets `botId`. A reviewer keeps its own bot when that bot exists. */
function withBot(step: FlowStep, botId: string, known: readonly string[]): FlowStep {
  const check = (found: FlowCheck): FlowCheck => (found.kind === 'reviewer' && !known.includes(found.botId) ? { ...found, botId } : found);
  switch (step.kind) {
    case 'ask':
    case 'each':
      return { ...step, botId };
    case 'until':
      return { ...step, botId, ...(step.check !== undefined ? { check: check(step.check) } : {}) };
    case 'verify':
      return { ...step, check: check(step.check) };
    case 'report':
      return step.botId !== undefined ? { ...step, botId } : step;
  }
}

/** A copy of a ready-made workflow for the owner to keep: its own id, and the bot they picked in every step. */
export function flowFromTemplate(template: FlowTemplate, botId: string, settings: Pick<Settings, 'flows' | 'bots'>): FlowDefinition {
  const known = settings.bots.map((bot) => bot.id);
  return {
    ...structuredClone(template.flow),
    id: uniqueId(template.flow.id, settings.flows.map((flow) => flow.id)),
    name: template.flow.name,
    steps: template.flow.steps.map((step) => withBot(structuredClone(step), botId, known)),
  };
}

export function blankFlow(botId: string, settings: Pick<Settings, 'flows'>): FlowDefinition {
  return FlowDefinition.parse({
    id: uniqueId('my-workflow', settings.flows.map((flow) => flow.id)),
    name: 'My workflow',
    steps: [
      { kind: 'ask', id: 'first', botId, prompt: 'Say what this bot should do.' },
      { kind: 'report', id: 'summary' },
    ],
  });
}

/** A new step of a kind, with the smallest content that is valid, pointing at the step before it where it needs one. */
export function newStep(kind: FlowStep['kind'], botId: string, steps: readonly FlowStep[]): FlowStep {
  const id = uniqueId(kind === 'verify' ? 'check' : kind === 'report' ? 'summary' : kind, steps.map((step) => step.id), 32);
  const earlier = [...steps].reverse().find((step) => step.kind === 'ask' || step.kind === 'each' || step.kind === 'until')?.id ?? '';
  switch (kind) {
    case 'ask':
      return { kind, id, botId, prompt: 'Say what this bot should do.' };
    case 'each':
      return { kind, id, botId, over: { from: 'files', folder: '.' }, prompt: 'Do this for {{item}}.', maxParallel: 4, maxItems: 128 };
    case 'verify':
      return { kind, id, of: earlier === '' ? 'first' : earlier, check: { kind: 'not-empty' }, onFail: 'stop', retries: 0 };
    case 'until':
      return { kind, id, botId, goal: 'Say what should be true when this is finished.', maxTurns: 25, noProgressLimit: 3 };
    case 'report':
      return { kind, id };
  }
}

/** A check of another kind, keeping nothing of the old one but the bot where both name one. */
export function checkOfKind(kind: FlowCheck['kind'], botId: string): FlowCheck {
  switch (kind) {
    case 'not-empty':
    case 'json':
      return { kind };
    case 'contains':
      return { kind, text: 'text to look for' };
    case 'matches':
      return { kind, pattern: '^.+$' };
    case 'file-exists':
      return { kind, path: 'result.txt' };
    case 'command':
      return { kind, command: 'npm test' };
    case 'reviewer':
      return { kind, botId, question: 'Does this do what was asked?' };
  }
}

export function sourceOfKind(from: FlowEachSource['from'], earlierStepId: string): FlowEachSource {
  switch (from) {
    case 'list':
      return { from, items: ['first item'] };
    case 'lines':
      return { from, path: 'list.txt' };
    case 'files':
      return { from, folder: '.' };
    case 'step':
      return { from, stepId: earlierStepId === '' ? 'first' : earlierStepId };
  }
}

/** A typed list: one item per line that has something on it. */
export function listFromText(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

/** File endings as typed ("txt, .md") made into the form the workflow keeps (".txt", ".md"). */
export function suffixesFromText(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/[\s,;]+/)) {
    const cleaned = raw.trim().replace(/^\*?\.?/, '');
    if (/^[A-Za-z0-9]{1,12}$/.test(cleaned) && !out.includes(`.${cleaned}`)) out.push(`.${cleaned}`);
  }
  return out.slice(0, 16);
}

export function replaceStep(flow: FlowDefinition, index: number, step: FlowStep): FlowDefinition {
  return { ...flow, steps: flow.steps.map((old, i) => (i === index ? step : old)) };
}

export function removeStep(flow: FlowDefinition, index: number): FlowDefinition {
  return flow.steps.length <= 1 ? flow : { ...flow, steps: flow.steps.filter((_step, i) => i !== index) };
}

export function moveStep(flow: FlowDefinition, index: number, by: -1 | 1): FlowDefinition {
  const to = index + by;
  if (to < 0 || to >= flow.steps.length) return flow;
  const steps = [...flow.steps];
  const [moved] = steps.splice(index, 1);
  if (moved === undefined) return flow;
  steps.splice(to, 0, moved);
  return { ...flow, steps };
}

export function flowJson(flow: FlowDefinition): string {
  return JSON.stringify(flow, null, 2);
}

export type DraftCheck = { ok: true; flow: FlowDefinition } | { ok: false; message: string };

/**
 * Whether a draft can be saved: the shared schema first (the same one main
 * and the runtime use), then what a schema cannot see, such as a check that
 * points at a later step or a bot that is gone.
 */
export function checkDraft(value: unknown, botIds: readonly string[]): DraftCheck {
  const parsed = FlowDefinition.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, message: `This cannot be saved yet. ${issue === undefined ? GENERIC_PROBLEM : plainIssue(issue)}` };
  }
  const problem = flowProblem(parsed.data, (botId) => botIds.includes(botId));
  return problem === null ? { ok: true, flow: parsed.data } : { ok: false, message: problem };
}

const GENERIC_PROBLEM = 'Something in this workflow is not filled in correctly.';
const STEP_KINDS = 'ask, each, verify, until, report';

interface SchemaIssue {
  code?: string;
  path: readonly PropertyKey[];
}

const CHECK_FIELDS: Readonly<Record<string, string>> = {
  kind: 'choose a kind of check.',
  text: 'write the text the result must contain (500 characters at most).',
  pattern: 'write the pattern to look for (200 characters at most).',
  path: 'name the file to look for.',
  command: 'write the command to run.',
  question: 'write the question for the bot that judges.',
  botId: 'choose the bot that judges.',
};

const SOURCE_FIELDS: Readonly<Record<string, string>> = {
  from: 'choose where the items come from.',
  items: 'list at least one item, and leave no item empty.',
  path: 'name the file that holds the items.',
  folder: 'name the folder whose files are the items.',
  suffixes: 'a file ending looks like .txt or .pdf.',
  stepId: 'choose the step whose lines are the items.',
};

const STEP_NUMBERS: Readonly<Record<string, string>> = {
  maxParallel: 'how many run at once must be between 1 and 16.',
  maxItems: 'the most items must be between 1 and 1024.',
  retries: 'the number of tries again must be between 0 and 3.',
  maxTurns: 'the most turns must be between 1 and 200.',
  noProgressLimit: 'the turns without a change must be between 1 and 20.',
};

const BUDGET_FIELDS: Readonly<Record<string, string>> = {
  maxAgentRuns: 'The limit on turns must be a whole number between 1 and 1024.',
  maxParallel: 'How many turns run at once must be between 1 and 16.',
  maxTokens: 'The limit on tokens must be at least 1,000.',
  maxCostUsd: 'The limit on cost must be a number from 0 up.',
  maxMinutes: 'The limit on time must be between 1 and 1440 minutes.',
};

/**
 * One problem the schema found, in the owner's words. The schema's own
 * message is written for programmers ("Too small: expected string to have
 * >=1 characters") and is never shown: the sentence is chosen from where the
 * problem is and what kind it is, and anything not foreseen gets a plain
 * sentence that at least says which step.
 */
export function plainIssue(issue: SchemaIssue): string {
  const [first, second, third, fourth] = issue.path.map((part) => (typeof part === 'symbol' ? '' : part));
  const long = issue.code === 'too_big';
  switch (first) {
    case 'name':
      return long ? 'The name of the workflow is too long (80 characters at most).' : 'Give the workflow a name.';
    case 'description':
      return 'The description is too long (1,000 characters at most).';
    case 'inputLabel':
      return long ? 'The question asked at the start is too long (120 characters at most).' : 'Write the question that is asked at the start, or switch that question off.';
    case 'id':
      return 'The workflow needs a short name of its own for the app: small letters, digits and dashes.';
    case 'budget':
      return (typeof second === 'string' ? BUDGET_FIELDS[second] : undefined) ?? 'One of the limits is outside what is allowed.';
    case 'steps':
      break;
    default:
      return GENERIC_PROBLEM;
  }
  if (typeof second !== 'number') {
    if (issue.code === 'custom') return 'Two steps have the same short name. Give each step its own.';
    if (long) return 'A workflow can have 50 steps at most.';
    return 'A workflow needs at least one step.';
  }
  const step = `Step ${String(second + 1)}`;
  const fallback = `Something in ${step.toLowerCase()} is not filled in correctly.`;
  switch (third) {
    case undefined:
    case 'kind':
      return `${step} has a kind this app does not know. Use one of: ${STEP_KINDS}.`;
    case 'id':
      return `${step} needs a short name: small letters, digits and dashes, 32 at most.`;
    case 'prompt':
      return long ? `${step}: the text is too long (8,000 characters at most).` : `${step}: write what to ask.`;
    case 'goal':
      return long ? `${step}: the goal is too long (8,000 characters at most).` : `${step}: write the goal.`;
    case 'botId':
      return `${step}: choose a bot.`;
    case 'of':
      return `${step}: choose which step to check.`;
    case 'onFail':
      return `${step}: choose what happens when the check fails.`;
    case 'tools':
      return `${step}: the list of tools is not valid.`;
    case 'check':
      return `${step}: ${(typeof fourth === 'string' ? CHECK_FIELDS[fourth] : undefined) ?? CHECK_FIELDS['kind'] ?? ''}`;
    case 'over':
      return `${step}: ${(typeof fourth === 'string' ? SOURCE_FIELDS[fourth] : undefined) ?? SOURCE_FIELDS['from'] ?? ''}`;
    default: {
      const number = typeof third === 'string' ? STEP_NUMBERS[third] : undefined;
      if (number !== undefined) return `${step}: ${number}`;
      return fallback;
    }
  }
}

/** The raw text view. What is typed there is data for the schema and nothing else: it is parsed, never run. */
export function parseFlowJson(text: string, botIds: readonly string[]): DraftCheck {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, message: 'This is not valid JSON yet. Check for a missing comma, quote or bracket.' };
  }
  return checkDraft(raw, botIds);
}

/** Settings with the flow added, or put in place of the one with `replacesId`. Null when there is no room or the id is taken. */
export function withFlow(settings: Settings, flow: FlowDefinition, replacesId: string | null): Settings | null {
  const others = settings.flows.filter((old) => old.id !== replacesId);
  if (others.some((old) => old.id === flow.id) || others.length >= MAX_FLOWS) return null;
  const at = replacesId === null ? -1 : settings.flows.findIndex((old) => old.id === replacesId);
  const flows = at === -1 ? [...settings.flows, flow] : settings.flows.map((old, i) => (i === at ? flow : old));
  return { ...settings, flows };
}

export function withoutFlow(settings: Settings, flowId: string): Settings {
  return { ...settings, flows: settings.flows.filter((flow) => flow.id !== flowId) };
}

// ---------------------------------------------------------------------------
// Before a start
// ---------------------------------------------------------------------------

export function needsSecondClick(estimate: FlowEstimate | null): boolean {
  return estimate !== null && estimate.agentRuns.max > FLOW_CONFIRM_ABOVE_AGENT_RUNS;
}

const turns = (n: number): string => `${n} ${n === 1 ? 'turn' : 'turns'}`;

/** "About 12 turns" or "Between 3 and 21 turns": how many times a bot would be asked. */
export function estimateText(estimate: FlowEstimate): string {
  const { min, max } = estimate.agentRuns;
  if (max === 0) return 'This would not start any bot.';
  return min === max ? `This would ask a bot ${turns(max)} in all.` : `This would ask a bot between ${min} and ${turns(max)} in all.`;
}

export function startLabel(estimate: FlowEstimate | null, armed: boolean): string {
  if (!needsSecondClick(estimate) || estimate === null) return 'Start';
  return armed ? `Yes, start up to ${turns(estimate.agentRuns.max)}` : 'Start…';
}

// ---------------------------------------------------------------------------
// A run
// ---------------------------------------------------------------------------

export const RUN_STATE_LABELS: Readonly<Record<FlowRunState, string>> = {
  running: 'Running',
  paused: 'Waiting',
  interrupted: 'Interrupted',
  budget: 'Stopped at a limit',
  finished: 'Finished',
  failed: 'Failed',
  stopped: 'Stopped',
};

export interface StepCounts {
  done: number;
  failed: number;
  /** Items neither done nor failed: still to do while the run is going, waiting for the owner or left over once it is not. */
  waiting: number;
  total: number;
}

export function stepCounts(step: FlowStepState): StepCounts | null {
  if (step.items === undefined) return null;
  const { total, done, failed } = step.items;
  return { total, done, failed, waiting: Math.max(0, total - done - failed) };
}

/** 'waiting' is what a step reads both before it starts and while it waits for a yes; the message tells them apart. */
export function stepStatusLabel(step: FlowStepState, runState: FlowRunState): string {
  switch (step.status) {
    case 'running':
      return 'Working';
    case 'passed':
      return 'Done';
    case 'failed':
      return 'Failed';
    case 'skipped':
      return 'Left out';
    case 'stopped':
      return 'Stopped';
    case 'waiting':
      if (step.message !== undefined && runState === 'paused') return 'Waiting for your OK';
      return runState === 'running' ? 'Not started yet' : 'Not started';
  }
}

export function countsText(counts: StepCounts, runState: FlowRunState): string {
  const parts = [`${counts.done} of ${counts.total} done`];
  if (counts.failed > 0) parts.push(`${counts.failed} failed`);
  if (counts.waiting > 0) parts.push(`${counts.waiting} ${runState === 'running' ? 'to go' : runState === 'paused' ? 'waiting' : 'not done'}`);
  return parts.join(', ');
}

const compact = (n: number): string => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)} million` : n >= 10_000 ? `${Math.round(n / 1000)} thousand` : String(Math.round(n)));

/** What the run has used. Cost is shown only where a price is known. */
export function usageText(run: Pick<FlowRun, 'agentRuns' | 'maxAgentRuns' | 'tokens' | 'costUsd'>): string {
  const parts = [`${run.agentRuns} of ${turns(run.maxAgentRuns)} used`, `${compact(run.tokens)} tokens`];
  if (run.costUsd !== undefined && run.costUsd > 0) parts.push(`about $${run.costUsd.toFixed(2)}`);
  return parts.join(' · ');
}

export function canStop(run: Pick<FlowRun, 'state'>): boolean {
  return run.state === 'running';
}

export function canResume(run: Pick<FlowRun, 'state' | 'resumable'>): boolean {
  return run.state !== 'running' && run.resumable;
}

export function when(iso: string): string {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? '' : at.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}
