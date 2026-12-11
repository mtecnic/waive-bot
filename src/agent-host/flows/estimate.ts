import { FLOW_CONFIRM_ABOVE_AGENT_RUNS, FLOW_FAN_OUT_WARNING, flowProblem } from '../../shared/flowTemplates';
import type { FlowDefinition, FlowEstimate, FlowStep } from '../../shared/flows';
import { resolveItems } from './items';
import type { ItemSourceDeps } from './items';

/**
 * How many turns a flow would start, worked out before it runs and without
 * starting anything. Where a count cannot be known yet (items that an
 * earlier step will write, a goal loop that stops when its check passes)
 * the answer is a range.
 */

/** Said with every estimate of a flow that fans out (requirement D2's note on what fan-out costs). */
export const FAN_OUT_WARNING = FLOW_FAN_OUT_WARNING;

/** Above this many turns the page asks for a second click before it starts. */
export const CONFIRM_ABOVE_AGENT_RUNS = FLOW_CONFIRM_ABOVE_AGENT_RUNS;

interface Range {
  min: number;
  max: number;
}

/** Why a step that works through files or lines has nothing to do, and what to change. Names the place as the owner wrote it. */
function nothingFound(over: Extract<FlowStep, { kind: 'each' }>['over']): string {
  if (over.from === 'files') {
    const where = over.folder === '.' ? "the bot's own folder" : `the folder "${over.folder.slice(0, 200)}"`;
    const kinds = over.suffixes !== undefined && over.suffixes.length > 0 ? ` ending in ${over.suffixes.join(' or ')}` : '';
    return `No files${kinds} were found in ${where} (folders inside it are not looked into). Put the files there, or change the folder in this step.`;
  }
  if (over.from === 'lines') return `The list file "${over.path.slice(0, 200)}" has no lines. Add one item to a line, or name another file in this step.`;
  return 'There is nothing in its list to work on.';
}

/** A step's own turns, before anything a `verify` step adds by sending it back. */
async function stepRange(step: FlowStep, deps: ItemSourceDeps | null): Promise<Range & { unknown?: boolean; problem?: string }> {
  switch (step.kind) {
    case 'ask':
      return { min: 1, max: 1 };
    case 'each': {
      if (step.over.from === 'list') {
        const n = Math.min(step.over.items.length, step.maxItems);
        return { min: n, max: n };
      }
      if (step.over.from === 'step' || deps === null) return { min: 0, max: step.maxItems, unknown: true };
      const found = await resolveItems(step.over, step.botId, step.maxItems, deps).catch(() => null);
      if (found === null) return { min: 0, max: step.maxItems, unknown: true };
      if (!found.ok) return { min: 0, max: 0, problem: found.message };
      // Nothing to work on is not an error, but "this would not start any bot" alone is a dead end: say where
      // the step looked and what to change.
      if (found.items.length === 0) return { min: 0, max: 0, problem: nothingFound(step.over) };
      return { min: found.items.length, max: found.items.length };
    }
    case 'until': {
      // A reviewer is asked after every turn that did not end the loop.
      const per = step.check?.kind === 'reviewer' ? 2 : 1;
      return { min: per, max: step.maxTurns * per, unknown: true };
    }
    case 'verify':
      return step.check.kind === 'reviewer' ? { min: 1, max: 1 } : { min: 0, max: 0 };
    case 'report':
      return step.botId !== undefined ? { min: 1, max: 1 } : { min: 0, max: 0 };
  }
}

export async function estimateFlow(flow: FlowDefinition, deps: ItemSourceDeps | null): Promise<FlowEstimate> {
  const ranges = new Map<string, Range>();
  let min = 0;
  let max = 0;
  let unknown = false;
  let fansOut = false;
  const problems: string[] = [];

  for (const step of flow.steps) {
    const range = await stepRange(step, deps);
    if (range.unknown === true) unknown = true;
    if (range.problem !== undefined) problems.push(`Step "${step.id}": ${range.problem}`);
    if (step.kind === 'each') fansOut = true;
    ranges.set(step.id, range);
    min += range.min;
    max += range.max;
    if (step.kind === 'verify' && step.onFail === 'retry' && step.retries > 0) {
      // Each time a check sends a step back, that step's turns are spent again, and a reviewer is asked again.
      const target = ranges.get(step.of) ?? { min: 0, max: 0 };
      max += step.retries * (target.max + range.max);
      unknown = true;
    }
  }

  const cap = flow.budget.maxAgentRuns;
  const notes: string[] = [];
  if (problems.length > 0) notes.push(problems.join(' '));
  if (max > cap) notes.push(`This workflow is allowed ${cap} turns in all and stops when it has started that many, whatever is left to do.`);
  if (unknown) notes.push('The exact number depends on what the bots find and on how soon a check passes.');
  if (fansOut || max > 1) notes.push(FAN_OUT_WARNING);
  if (max > CONFIRM_ABOVE_AGENT_RUNS) notes.push('Everything a workflow spends counts as one task against your limits.');
  return { agentRuns: { min: Math.min(min, cap), max: Math.min(max, cap) }, note: notes.join(' ') };
}

export { flowProblem };
