import type { PlanStep, TodoItem } from '../../shared/tools';

/** The most steps a plan may have; a longer list is a sign the model wrote something other than a plan. */
const MAX_PLAN_STEPS = 50;
/** Model calls allowed per open plan step, and the fixed allowance for checking the result. */
const STEPS_PER_PLAN_ITEM = 3;
const PLAN_OVERHEAD_STEPS = 8;

const STEP_LINE_RE = /^\s{0,3}(\d{1,2})[.)]\s+(\S.*)$/;

/**
 * The numbered steps of a plan the model wrote as text. Empty when the text
 * holds no list.
 *
 * The format is strict on purpose: lines "1. text" or "1) text", numbered
 * from 1 without gaps. Anything looser turns ordinary prose with a number in
 * it into plan steps, and the user would then be asked to approve nonsense.
 * Lines that are not steps (a heading, a closing sentence) are ignored;
 * indented text under a step is not part of it.
 */
export function parsePlanSteps(text: string): PlanStep[] {
  const steps: PlanStep[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = STEP_LINE_RE.exec(line);
    if (match === null) continue;
    const n = Number(match[1]);
    if (n !== steps.length + 1) {
      // A second list, or numbering that does not start at 1: keep what was read so far only if it is a list already.
      if (n === 1 && steps.length > 0) break;
      if (steps.length === 0) continue;
      break;
    }
    const stepText = (match[2] ?? '').replace(/\*\*/g, '').trim().slice(0, 500);
    if (stepText === '') continue;
    steps.push({ n, text: stepText, status: 'pending' });
    if (steps.length >= MAX_PLAN_STEPS) break;
  }
  return steps;
}

/** What the planning call is asked for. Sent with no tools, so the reply can only be the plan. */
export const PLAN_REQUEST_NOTE =
  'Before doing anything, write a plan for the user to approve. Reply with a numbered list only, one step per line, ' +
  'in the form "1. what will be done". Use between 2 and 12 steps. Each step must be one concrete piece of work in ' +
  'plain language. Do not start the work and do not call any tool.';

/**
 * Model calls for a round that carries out an approved plan: the base, or
 * enough for every open step, whichever is larger. Never told to the model.
 */
export function planStepBudget(base: number, openSteps: number): number {
  if (openSteps <= 0) return base;
  return Math.max(base, openSteps * STEPS_PER_PLAN_ITEM + PLAN_OVERHEAD_STEPS);
}

const PLAN_TODO_PREFIX = 'plan-';

/** The approved plan as a task list, so the model ticks steps off with the tool it already has. */
export function planAsTodo(steps: PlanStep[]): TodoItem[] {
  return steps.map((step) => ({ id: `${PLAN_TODO_PREFIX}${step.n}`, text: step.text, status: step.status }));
}

/** Plan steps with their status taken from the matching task-list items. Returns the same array when nothing changed. */
export function syncPlanFromTodo(steps: PlanStep[], todo: TodoItem[] | undefined): PlanStep[] {
  if (todo === undefined) return steps;
  const byId = new Map(todo.map((item) => [item.id, item.status]));
  let changed = false;
  const next = steps.map((step) => {
    const status = byId.get(`${PLAN_TODO_PREFIX}${step.n}`);
    if (status === undefined || status === step.status) return step;
    changed = true;
    return { ...step, status };
  });
  return changed ? next : steps;
}
