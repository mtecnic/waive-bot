import { z } from 'zod';
import type { TodoItem } from '../../../shared/tools';
import type { ToolSpec } from '../../contracts';
import { statusLine } from '../guardrails';

/** The most steps one list holds. A longer plan is a sign the steps are too small to be worth tracking. */
export const MAX_TODO_ITEMS = 20;
const MAX_TEXT_CHARS = 300;

/** Other words models use for the three states. */
const STATUS_WORDS: Record<string, TodoItem['status']> = {
  pending: 'pending',
  todo: 'pending',
  open: 'pending',
  not_started: 'pending',
  in_progress: 'in_progress',
  'in-progress': 'in_progress',
  inprogress: 'in_progress',
  active: 'in_progress',
  doing: 'in_progress',
  started: 'in_progress',
  done: 'done',
  completed: 'done',
  complete: 'done',
  finished: 'done',
};

/** The keys a step's text was sent under in failed calls of the earlier projects. */
const TEXT_KEYS = ['text', 'content', 'task', 'title', 'description', 'step'] as const;

/**
 * One step as models actually send it, read as what it meant: a bare string
 * is a pending step, the text may sit under another common key, and the state
 * may be spelled another way. Only shape is repaired; a step with no text at
 * all is still an error.
 */
function normaliseItem(raw: unknown): unknown {
  if (typeof raw === 'string') return { text: raw };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return raw;
  const item = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const key = TEXT_KEYS.find((name) => typeof item[name] === 'string');
  if (key !== undefined) out['text'] = item[key];
  if (typeof item['id'] === 'string' || typeof item['id'] === 'number') out['id'] = String(item['id']);
  if (typeof item['status'] === 'string') out['status'] = STATUS_WORDS[item['status'].trim().toLowerCase()] ?? item['status'];
  else if (item['done'] === true || item['completed'] === true) out['status'] = 'done';
  return out;
}

const Item = z.preprocess(
  normaliseItem,
  z.object({
    // Never required: a step's id can be derived from its place in the list, and a required field that can be
    // derived is a field models fail on again and again.
    id: z.string().max(64).optional().describe('Optional short id; its position in the list is used when left out'),
    text: z.string().trim().min(1).max(MAX_TEXT_CHARS).describe('One step, in a few words'),
    status: z.enum(['pending', 'in_progress', 'done']).default('pending').describe('pending, in_progress or done'),
  }),
);

const Args = z.object({
  items: z
    .array(Item)
    .max(MAX_TODO_ITEMS)
    .describe(`The WHOLE list every time, in order (at most ${MAX_TODO_ITEMS} steps). It replaces the previous list; an empty list clears it.`),
  deliverable: z
    .string()
    .trim()
    .max(500)
    .optional()
    .describe('What this task will hand over when it is finished, e.g. "report.md in the workspace" or "an answer in the chat". Say it once, with the first list.'),
});
type Args = z.infer<typeof Args>;

/**
 * The model's working list for a task with several steps. It lives in the
 * conversation's turn state, not in a file the model rewrites, so the page
 * draws its progress card from structured data and the list survives
 * whatever is removed from context.
 *
 * The list is stamped with the turn that wrote it: a list left over from an
 * earlier task must never drive the reminders of a new one.
 */
export const todoTool: ToolSpec<Args> = {
  name: 'manage_todos',
  description:
    'Your task list for work that takes three or more steps. Call it first with every step, then call it again with the whole list each time a step changes state (pending, in_progress, done). The user sees it as a progress card. Always send the full list, not only what changed. Not for single-step requests.',
  category: 'planning',
  effect: 'read',
  bookkeeping: true,
  schema: Args,
  timeoutMs: 5000,
  maxInputBytes: 32_768,
  maxOutputBytes: 8192,
  network: 'none',
  contentKind: 'other',
  run(args, ctx) {
    const seen = new Set<string>();
    const items: TodoItem[] = args.items.map((item, index) => {
      let id = item.id !== undefined && item.id.trim() !== '' ? item.id.trim() : String(index + 1);
      // Two steps under one id would make the progress card tick the wrong one.
      if (seen.has(id)) id = `${id}-${index + 1}`;
      seen.add(id);
      return { id, text: item.text, status: item.status };
    });
    const previous = ctx.turnState.get().todo;
    // A deliverable declared earlier in this same turn stands until it is replaced.
    const deliverable = args.deliverable !== undefined && args.deliverable !== '' ? args.deliverable : previous?.turnId === ctx.turnId ? previous.deliverable : undefined;
    ctx.turnState.update((state) => {
      if (items.length === 0) delete state.todo;
      else state.todo = { turnId: ctx.turnId, items, ...(deliverable !== undefined ? { deliverable } : {}) };
    });
    ctx.emit({ type: 'todo', items, ...(deliverable !== undefined ? { deliverable } : {}) });

    const done = items.filter((item) => item.status === 'done').length;
    const next = items.find((item) => item.status === 'in_progress') ?? items.find((item) => item.status === 'pending');
    const summary = items.length === 0 ? 'Task list cleared' : `Task list saved: ${done} of ${items.length} done`;
    const lines = [statusLine(true, summary)];
    if (next !== undefined) lines.push(`Next: ${next.text}`);
    else if (items.length > 0) lines.push('Every step is done. Finish with what you promised to hand over.');
    if (deliverable !== undefined) lines.push(`Deliverable: ${deliverable}`);
    return Promise.resolve({ ok: true, modelText: lines.join('\n'), summary });
  },
};
