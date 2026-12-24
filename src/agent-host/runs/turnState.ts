import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { TURN_EXIT_REASONS, TURN_OUTCOMES } from '../../shared/events';
import { ChatControlsPatch } from '../../shared/sessions';
import { PlanStep, TodoItem } from '../../shared/tools';
import type { TurnStateHandle, TurnStateStore } from '../contracts';
import { InvalidSessionIdError, isValidSessionId } from '../transcriptStore';
import { renameWithRetry, writeFileAtomic } from '../fsRetry';

/**
 * A row of the durable inbox: admitted before work on a prompt or a tool call
 * starts, settled when it ends. A row still 'pending' at the next start
 * means the host died mid-way; it is reported to the model and never replayed.
 */
export const InboxRow = z.object({
  id: z.string().min(1).max(128),
  kind: z.enum(['prompt', 'tool-call']),
  turnId: z.string().max(64),
  name: z.string().max(64).optional(),
  effect: z.enum(['read', 'write']).optional(),
  /** One line saying what it was, for the "interrupted" note. */
  summary: z.string().max(500).optional(),
  at: z.string(),
  state: z.enum(['pending', 'done', 'failed', 'cancelled']),
});
export type InboxRow = z.infer<typeof InboxRow>;

const Open = z.object({ done: z.number().int().min(0), total: z.number().int().min(0) });

/**
 * Everything about a conversation that is not transcript: what the model is
 * keeping track of, the user's switches, and where the last turn stood.
 * Validated on load; a file that fails validation is set aside and the
 * conversation starts with empty state.
 */
export const TurnState = z.object({
  version: z.literal(1).default(1),
  botId: z.string().max(64).optional(),
  /** The task this conversation is working on; kept across a resume so budgets and undo cover the whole task. */
  taskId: z.string().max(96).optional(),
  /** The user's per-chat switches. Unset fields fall back to the bot's preset and the app setting. */
  controls: ChatControlsPatch.default({}),
  /** Stamped with the turn that wrote it: a list from an earlier task never drives nudges. */
  todo: z.object({ turnId: z.string(), items: z.array(TodoItem).max(100), deliverable: z.string().max(500).optional() }).optional(),
  /** What the model pinned with the notes tool. */
  notes: z.string().max(20_000).default(''),
  plan: z
    .object({ turnId: z.string(), steps: z.array(PlanStep).max(50), state: z.enum(['proposed', 'approved', 'rejected']) })
    .optional(),
  last: z
    .object({
      turnId: z.string(),
      exit: z.enum(TURN_EXIT_REASONS),
      outcome: z.enum(TURN_OUTCOMES),
      open: Open.optional(),
      reason: z.string().max(2000).optional(),
      at: z.string(),
    })
    .optional(),
  /** Present while a turn is in flight. Found at start-up, it means that turn was interrupted. */
  checkpoint: z
    .object({ turnId: z.string(), runId: z.string(), step: z.number().int().min(0), round: z.number().int().min(0), startedAt: z.string() })
    .optional(),
  inbox: z.array(InboxRow).max(500).default([]),
  /** The call guard's saved counters (opaque to everything but the guard). */
  guard: z.unknown().optional(),
  /**
   * The system prompt of this conversation as it was first built, and a hash
   * of what it was built from that must change it: the bot's definition, the
   * names of the tools offered, the profile, the list of skills and the
   * workspace's instruction file. While the hash stays the same the stored
   * text is sent again, byte for byte, whatever happened to memory or the
   * date in between: a prompt that changes mid-conversation throws away the
   * server's cache of everything after it.
   */
  frozenPrompt: z.object({ key: z.string().max(128), text: z.string().max(400_000), date: z.string().max(10).optional() }).optional(),
  /**
   * What this conversation has taken in so far that somebody other than the owner wrote: `other` for a web
   * page, a document, an add-on's answer, another bot's words and the like; `mailFrom` for the senders of the
   * mail it read. Kept with the conversation, not with one turn: what was read in an earlier turn is still in
   * front of the model in a later one, after a resume and after a restart. It only ever grows. Written when
   * the conversation's first turn starts (learned trust; tools/executor.ts). ABSENT MEANS NOT KNOWN, and not
   * known counts as "it has": a conversation from before this was kept, or one whose state was lost.
   */
  takenIn: z.object({ other: z.boolean(), mailFrom: z.array(z.string().max(320)).max(200) }).optional(),
  /**
   * What decides whether the app may start a turn here by itself when a background job comes back
   * (fleet/carryOn.ts). `model` is from the owner's last message: such a turn runs on the model the owner was
   * using here and never on another one. `inARow` counts the turns started this way since that message, and
   * nothing but the owner's next one sets it back. `starts` are those of the last hour. `said` is set once the
   * conversation has been told that no more are started.
   */
  carryOn: z
    .object({
      model: z.string().max(400),
      inARow: z.number().int().min(0).default(0),
      starts: z.array(z.string().max(64)).max(100).default([]),
      said: z.boolean().optional(),
    })
    .optional()
    // Something odd in here costs the conversation this one convenience, never the rest of its state.
    .catch(undefined),
  /** Tools the bot may use that were not offered last turn because the list had to stay short; the owner is told when this changes. */
  leftOutTools: z.array(z.string().max(64)).max(200).optional(),
});
export type TurnState = z.infer<typeof TurnState>;

/**
 * What the conversation of a run has taken in from other people, with what started the run itself. No record, or
 * one that cannot be read, is not known, and not known is "it has". A run that something from outside started, or
 * whose task another bot wrote, has read a stranger's words before its first tool call.
 */
export function takenInBy(run: { turnState: { get(): TurnState }; outsideInput?: boolean }): { other: boolean; mailFrom: string[] } {
  let seen: TurnState['takenIn'];
  try {
    seen = run.turnState.get().takenIn;
  } catch {
    seen = undefined;
  }
  if (seen === undefined) return { other: true, mailFrom: [] };
  return { other: seen.other || run.outsideInput === true, mailFrom: [...seen.mailFrom].sort() };
}

export function emptyTurnState(): TurnState {
  return TurnState.parse({});
}

/** Settled rows kept for reference once the inbox is this full; pending rows are never dropped. */
const INBOX_KEEP = 200;

function trimInbox(state: TurnState): void {
  if (state.inbox.length <= INBOX_KEEP) return;
  let excess = state.inbox.length - INBOX_KEEP;
  state.inbox = state.inbox.filter((row) => {
    if (excess > 0 && row.state !== 'pending') {
      excess -= 1;
      return false;
    }
    return true;
  });
}

function makeHandle(initial: TurnState, changed: () => void): TurnStateHandle {
  const state = initial;
  return {
    get: () => state,
    update(fn) {
      fn(state);
      changed();
    },
    admit(row) {
      // Admitting the same id twice (a retried step) must not leave two rows, one of them pending for ever.
      state.inbox = state.inbox.filter((existing) => existing.id !== row.id);
      state.inbox.push({ ...row, state: 'pending' });
      trimInbox(state);
      changed();
    },
    settle(id, outcome) {
      const row = state.inbox.find((existing) => existing.id === id);
      if (row === undefined || row.state !== 'pending') return;
      row.state = outcome;
      changed();
    },
  };
}

/** A handle that keeps its state in memory only, for turns that own no conversation file (a gateway reply). */
export function memoryTurnStateHandle(): TurnStateHandle {
  return makeHandle(emptyTurnState(), () => undefined);
}

export interface InterruptedWork {
  /** What the model is told, in the app's voice. */
  note: string;
  /** One line for the page. */
  notice: string;
  /** Rows that were still pending. */
  rows: InboxRow[];
}

/**
 * What an earlier turn left unfinished, when the host died under it. A
 * checkpoint from another turn means that turn never reached its end.
 * Nothing found here is ever run again: a half-finished write or command is
 * reported, and the model decides, with the user, what to do about it.
 */
export function interruptedWork(state: TurnState, currentTurnId: string): InterruptedWork | null {
  const checkpoint = state.checkpoint;
  const rows = state.inbox.filter((row) => row.state === 'pending' && row.turnId !== currentTurnId);
  if ((checkpoint === undefined || checkpoint.turnId === currentTurnId) && rows.length === 0) return null;
  const calls = rows.filter((row) => row.kind === 'tool-call');
  const lines = calls.map((row) => `- ${row.name ?? 'a tool call'}${row.summary !== undefined ? `: ${row.summary}` : ''}`);
  const note =
    'Interrupted: the previous turn in this conversation was cut short (the app closed or restarted) before it finished.' +
    (lines.length > 0
      ? ` These actions had started and their outcome is unknown; they were NOT run again:\n${lines.join('\n')}\n` +
        'Check the current state (for example read the file) before repeating any of them.'
      : ' No action was in progress, but its last reply may be missing.');
  const notice =
    calls.length > 0
      ? `The last turn was interrupted while ${calls.length === 1 ? 'an action was' : `${calls.length} actions were`} in progress. Nothing was repeated.`
      : 'The last turn was interrupted before it finished.';
  return { note, notice, rows };
}

/**
 * State lives in `<dir>/<sessionId>.state.json`. Every change is written
 * soon after it is made, without the caller waiting: the supervisor can kill
 * the host at any moment, so there is no "save on exit" to rely on.
 */
export function createTurnStateStore(dir: string): TurnStateStore {
  interface Entry {
    handle: TurnStateHandle;
    dirty: boolean;
    writing: Promise<void> | null;
  }
  const entries = new Map<string, Promise<Entry>>();

  const fileFor = (sessionId: string): string => {
    if (!isValidSessionId(sessionId)) throw new InvalidSessionIdError();
    return join(dir, `${sessionId}.state.json`);
  };

  const read = async (sessionId: string): Promise<TurnState> => {
    const file = fileFor(sessionId);
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch {
      return emptyTurnState();
    }
    try {
      return TurnState.parse(JSON.parse(text));
    } catch {
      // Unreadable state is set aside, not deleted: it may matter for working out what went wrong.
      await renameWithRetry(file, `${file}.invalid`).catch(() => undefined);
      return emptyTurnState();
    }
  };

  const write = async (sessionId: string, entry: Entry): Promise<void> => {
    const file = fileFor(sessionId);
    while (entry.dirty) {
      entry.dirty = false;
      const body = JSON.stringify(entry.handle.get());
      try {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        // Whole file or nothing: a kill mid-write leaves the previous state, never half of the new one.
        await writeFileAtomic(file, body, { mode: 0o600 });
      } catch {
        // The state stays in memory; the next change writes it again.
      }
    }
  };

  const entryFor = (sessionId: string): Promise<Entry> => {
    let pending = entries.get(sessionId);
    if (pending === undefined) {
      pending = read(sessionId).then((state) => {
        const entry: Entry = {
          handle: makeHandle(state, () => {
            entry.dirty = true;
            if (entry.writing !== null) return;
            entry.writing = write(sessionId, entry).finally(() => {
              entry.writing = null;
            });
          }),
          dirty: false,
          writing: null,
        };
        return entry;
      });
      entries.set(sessionId, pending);
      // A failed first read must not poison the session for the rest of the process.
      pending.catch(() => entries.delete(sessionId));
    }
    return pending;
  };

  return {
    async load(sessionId) {
      const known = entries.get(sessionId);
      if (known !== undefined) return structuredClone((await known).handle.get());
      return read(sessionId);
    },
    async handle(sessionId) {
      return (await entryFor(sessionId)).handle;
    },
    async flush() {
      for (;;) {
        const all = await Promise.all([...entries.values()].map((pending) => pending.catch(() => null)));
        const writing = all.flatMap((entry) => (entry?.writing != null ? [entry.writing] : []));
        if (writing.length === 0) return;
        await Promise.all(writing);
      }
    },
  };
}
