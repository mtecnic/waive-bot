import { readdir, readFile, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { z } from 'zod';
import type { AuditInput } from '../../shared/audit';
import { REMINDER_MAX_PER_HOUR, REMINDER_MAX_PER_HOUR_BOT, RESULT_KEEP_MS, RESULT_MAX_PER_HOUR, RESULT_MAX_PER_HOUR_OUTSIDE } from '../../shared/discordResults';
import type { DiscordResultPosted } from '../../shared/discordResults';
import { OWNER_PLACES } from '../../shared/ownerPlaces';
import type { OwnerPlace, OwnerProblem, PlaceOwner } from '../../shared/ownerPlaces';
import type { RemindersToOwner } from '../../shared/reminders';
import { isEventTrigger, ResultPlace, Routine, RUN_SUMMARY_CHARS } from '../../shared/routines';
import type { RoutineRun } from '../../shared/routines';
import type { SessionItem } from '../../shared/sessions';
import type { Settings } from '../../shared/settings';
import { DISCORD_STYLE } from '../approvals/discordWords';
import type { DmStyle } from '../approvals/dmStyle';
import { payloadHash } from '../approvals/hash';
import { QuietTime } from '../approvals/quietTime';
import type { AuditLog } from '../audit/auditLog';
import { quarantineFile, writeFileAtomic } from '../settingsStore';
import { reminderMessage, RESULT_WORDS, resultLine, resultMessages, wholeAnswer } from './words';
import type { ResultLine } from './words';

/**
 * Sending the result of a scheduled task to the owner's own direct messages on one messaging service. There is one
 * of these for Discord and one for Telegram, and each `DeliveryPlace` says what is different about it. They share
 * nothing while they run: each has its own file with its own choices, queue, limits and counts, so one that is slow,
 * refuses or cannot be reached keeps nothing from the other. Only a save and a list of the tasks are about both
 * (`saveIn`, `listIn`; places.ts holds the two).
 *
 * Everything that decides is here, in the main process; the agent host only posts a finished text to an account
 * it is told (shared/discordResults.ts, shared/telegramDm.ts).
 *
 * - *Which tasks.* The owner's choice (`Routine.alsoSendTo`) arrives with a save from the page and is kept in a
 *   file of this process's own, not with the task: the task lives in the agent host, where the bots are, and what
 *   the host says about the choice is ignored. A bot's scheduling tool does not pass here, so it cannot make one.
 * - *For the task as the owner saved it.* With the choice goes a hash of the task's bot, name, instructions and
 *   start. Whenever the host says a task changed, and again when a run has ended, the task as it is now is
 *   compared with it. If anything but the owner's form has changed one of these, nothing is sent and the choice is
 *   off until the owner makes it again: a steered bot that could rewrite a task must not come by a way out of this
 *   computer that the owner gave to another text. A run that had begun before the choice was made, or before the
 *   owner changed the task, is not sent either: it worked from another text.
 * - *What.* What the bot itself answered, as the host marks it (`RoutineRun.answered`), or one fixed line. Never
 *   the app's own report of the steps that were made.
 * - *To whom.* The account marked "This is me", still on the approved list, through the bot on that service the
 *   choice was made for (shared/ownerPlaces.ts, the same look as for approvals). Moving or removing the mark, or
 *   another bot there, ends every choice at once; it is never carried over to another account.
 * - *When.* While the connection is up and "Pause all bots" is off. All waiting is done here, where it can end:
 *   the host posts at once or says "not now", and before every message all of the above is looked at again. Where
 *   the service named a time to wait, nothing is sent there before that is over (quietTime.ts). What
 *   cannot be sent stays on disk for a day at most, also while the bots are paused or the connection is down.
 * - *Once.* A run's id is written down before anything is posted, and so is "this message is being posted now".
 *   If the app ends, or the connection breaks, before it is known what became of that message, it is never sent
 *   again: a result can then be missing there, and is in the app, but does not arrive twice.
 * - *What the log says.* A message on its way when the owner takes the choice back is called off, and the log
 *   waits for what became of it: "sent", "not sent" and "may have been sent" are each said only when they are so.
 *   A line is written once the file here says the same, so the log never has an end that a restart takes back.
 *
 * Reminders (`Routine.remind`) go the same way with one choice of the owner's for all of them, made on the same
 * page and ended by the same moves of the mark. It is for no particular text, because a reminder is set by a
 * sentence in a chat and its words are the whole of it: at most 500 characters, marked as a bot's where a bot
 * wrote them, and to nobody but the owner. They go before the results that wait.
 *
 * Nothing here is ever shown to a model, and nothing written on a messaging service comes back here.
 */

/** What is different from one service to the other. */
export interface DeliveryPlace {
  /** Who the owner is there, the place's name, and what a choice for it is called in a task. */
  who: OwnerPlace;
  /** How a message is written there. */
  style: DmStyle;
  /** What the activity log says when the service did not take a message. */
  refused: Extract<Reason, `refused-by-${string}`>;
  /** Said with every line of the activity log. Discord's lines are as they always were and say nothing. */
  logged?: ResultPlace;
}

export const DISCORD_DELIVERY: DeliveryPlace = { who: OWNER_PLACES['discord-dm'], style: DISCORD_STYLE, refused: 'refused-by-discord' };

export interface ResultDeliveryDeps {
  /** The place's own file under <userData>/results (state.json is Discord's): the owner's choices, what waits to be sent, and which runs were dealt with. */
  file: string;
  settings(): Settings;
  audit: Pick<AuditLog, 'append'>;
  /** The scheduled tasks as the agent host has them now. */
  routines(): Promise<unknown>;
  /** One run's conversation, read only when the answer is longer than the run's row in the history holds. */
  session(id: string): Promise<{ items: readonly SessionItem[] } | null>;
  /** Whether the bot is connected to the service right now. */
  online(): Promise<boolean>;
  /** Has the agent host post one message into the direct messages of one account. */
  post(message: { ownerUserId: string; content: string }): Promise<DiscordResultPosted>;
  /** The message being posted is not wanted any more. The host leaves it if it has not begun; `post` still says what became of it. */
  withdraw(): void;
  /** Secret values this process has handed out; any of them in a text is replaced before the text leaves. */
  secrets(): readonly string[];
  /** A choice was ended by something other than a save, so a page that shows it has to ask again. */
  onChoicesChanged(): void;
  /** Epoch milliseconds; tests move it. */
  now?(): number;
  /** Calls `fn` once after `ms`; the app's own timer unless a test supplies one. */
  later?(fn: () => void, ms: number): void;
}

const HOUR_MS = 60 * 60 * 1000;
/** How long after "not now" from a bot that said it was connected the next try is made. */
const RETRY_MS = 60 * 1000;
/** How many runs are remembered as dealt with. The agent host reports a run once; this is for the case that it does not. */
const MAX_HANDLED = 500;
/** Results waiting at one time (the bot was offline for a long time), and as many reminders apart from them. Beyond this they count as held back. */
const MAX_WAITING = 50;
/** The shortest time a look again is asked for. */
const MIN_WAKE_MS = 1000;

const Choice = z.object({
  routineId: z.string(),
  botId: z.string(),
  /** What it was chosen for (`PlaceOwner.key`), under the place's name. */
  places: z.record(z.string().max(40), z.object({ key: z.string() })),
  /** The hash of the task as the owner saved it (`markOf`). */
  mark: z.string(),
  /** When the owner chose this for the task as it is now, epoch milliseconds. A run that began earlier is not sent. */
  since: z.number(),
});
type Choice = z.infer<typeof Choice>;

const Waiting = z.object({
  /** The run's id; for the line that counts what was held back, how many there were. */
  id: z.string(),
  kind: z.enum(['result', 'line', 'count', 'reminder']),
  routineId: z.string().optional(),
  botId: z.string().optional(),
  /** Whom it is for (`PlaceOwner.key`). */
  key: z.string(),
  /** When the run ended, epoch milliseconds. A day after this it is not sent any more. */
  at: z.number(),
  messages: z.array(z.string()).min(1),
  /** How many of the messages have been posted. */
  sent: z.number().int().min(0),
  /** Set, and written to disk, before a message is handed to the host; taken away once it is known what became of it. */
  posting: z.boolean(),
  characters: z.number().int().min(0),
  cut: z.boolean(),
  /** From a task that something from outside starts (`isEventTrigger`): those share a smaller part of the hour. */
  outside: z.boolean(),
  /** A reminder in a bot's words: those share a smaller part of the hour as well. */
  byBot: z.boolean().optional(),
});
type Waiting = z.infer<typeof Waiting>;

const State = z.object({
  version: z.literal(1),
  choices: z.array(Choice),
  /** The owner's choice to be sent every reminder, and whom it was made for (`PlaceOwner.key`). A file from before there were any has none. */
  reminders: z.object({ key: z.string() }).nullable().default(null),
  waiting: z.array(Waiting),
  handled: z.array(z.string()),
  /** When each result of the last hour was sent, or may have been, epoch milliseconds. Kept, so a restart does not start the count afresh. */
  sentAt: z.array(z.object({ at: z.number(), outside: z.boolean(), reminder: z.boolean().optional(), byBot: z.boolean().optional() })),
  heldBack: z.object({ count: z.number().int().min(1), since: z.number(), key: z.string(), outside: z.boolean(), reminders: z.boolean().optional() }).nullable(),
});
type State = z.infer<typeof State>;

const EMPTY: State = { version: 1, choices: [], reminders: null, waiting: [], handled: [], sentAt: [], heldBack: null };

/** Why something was certainly not sent, as the activity log has it. Fixed words; the page says them in full (activity/describe.ts). */
type Reason = OwnerProblem | 'owner-changed' | 'task-unknown' | 'task-changed' | 'earlier-run' | 'too-old' | 'held-back' | 'refused-by-discord' | 'refused-by-telegram' | 'switched-off' | 'not-saved' | 'nothing-to-show';

/** What the owner's choice is for: what the task does and says it is. Not when it is switched on, or its limits. */
function markOf(routine: Routine): string {
  return payloadHash({ botId: routine.botId, name: routine.name, prompt: routine.prompt, heartbeat: routine.heartbeat, trigger: routine.trigger, ...(routine.remind !== undefined ? { remind: routine.remind } : {}) });
}

/** What the owner is sent about a run that ended like this: its answer, one line, or nothing. */
function whatToSend(status: RoutineRun['status'], paused: boolean): 'answer' | ResultLine | null {
  switch (status) {
    case 'success':
    case 'partial':
      return 'answer';
    case 'error':
      return 'failed';
    case 'over-budget':
      // The meter that stops a run at its limit also stops it when the owner pauses all bots.
      return paused ? 'paused' : 'budget';
    case 'missed':
      return 'missed';
    case 'stale':
      return 'stopped';
    default:
      // Stopped by the owner, or not started because it had run often enough: the app says so, and nobody waits for it.
      return null;
  }
}

export class ResultDelivery {
  private state: State = structuredClone(EMPTY);
  /** Saves, lists and finished runs, one after another, so that a run is never compared with a task that is half saved. */
  private tasks: Promise<unknown> = Promise.resolve();
  private writes: Promise<unknown> = Promise.resolve();
  private sending: Promise<void> | null = null;
  private sendAgain = false;
  /** The message the host was handed and has not answered for. `ended`: it was taken back meanwhile, and why. */
  private onItsWay: { entry: Waiting; ended?: Reason } | null = null;
  /** Lines for the activity log about something that is not in the file yet. */
  private lines: AuditInput[] = [];
  /** The last write failed: the file is behind what is here. */
  private unwritten = false;
  /** Goes up whenever the owner's mark, or the bot there, becomes another one. */
  private ownerMoves = 0;
  private ownerSeen: string | null | undefined;
  /** The time a look again was asked for, so that not every pass asks for one of its own. */
  private wakeAt = Number.POSITIVE_INFINITY;
  /** Set when the service asks for a wait. */
  private readonly quiet = new QuietTime(() => this.now());

  constructor(
    private readonly deps: ResultDeliveryDeps,
    readonly place: DeliveryPlace = DISCORD_DELIVERY,
  ) {}

  private owner(): PlaceOwner | null {
    return this.place.who.owner(this.deps.settings().integrations);
  }

  private problem(settings: Settings = this.deps.settings()): OwnerProblem | null {
    return this.place.who.problem(settings.integrations);
  }

  /** Reads what an earlier run of the app left. Before anything else here is called. */
  async load(): Promise<void> {
    await this.sweep();
    let text: string;
    try {
      text = await readFile(this.deps.file, 'utf8');
    } catch {
      // No file yet: every task is "in the app only".
      return;
    }
    let read: State | null = null;
    try {
      const parsed = State.safeParse(JSON.parse(text));
      if (parsed.success) read = parsed.data;
    } catch {
      // Read as damaged, below.
    }
    if (read === null) {
      // A file that cannot be read gives nobody anything: the owner chooses again.
      await this.putAside(text);
      return;
    }
    this.state = read;
    // Being posted when the app ended. It may have arrived, so it is not sent again.
    for (const entry of read.waiting.filter((candidate) => candidate.posting)) this.maybeSent(entry);
    this.reconcile();
    this.tidy();
    await this.persist();
    this.wakeForNext();
  }

  /** What a crash in the middle of a write left beside the file. It can hold a text that is long gone from the file itself. */
  private async sweep(): Promise<void> {
    const folder = dirname(this.deps.file);
    const names = await readdir(folder).catch((): string[] => []);
    for (const name of names) if (name.startsWith(`.${basename(this.deps.file)}.`) && name.endsWith('.tmp')) await rm(join(folder, name), { force: true }).catch(logFault);
  }

  /** Keeps a file that cannot be read for whoever wants to know why, without the texts that waited in it. */
  private async putAside(text: string): Promise<void> {
    try {
      await writeFileAtomic(this.deps.file, withoutTexts(text));
      await quarantineFile(this.deps.file);
    } catch (err) {
      logFault(err);
      await rm(this.deps.file, { force: true }).catch(logFault);
    }
  }

  // ---- the owner's choice -----------------------------------------------------

  /** The list of tasks for the page, as `listIn` makes it, with this place alone. */
  list(fromHost: () => Promise<unknown>): Promise<unknown> {
    return listIn([this], fromHost);
  }

  /** A save from the page, as `saveIn` does it, with this place alone. */
  save(routine: Routine, toHost: (task: Routine) => Promise<unknown>): Promise<unknown> {
    return saveIn([this], routine, toHost);
  }

  /** Not chosen for this task. Off before the task is saved: whatever happens next, nothing more of it leaves this computer. */
  async switchOff(routineId: string): Promise<void> {
    const before = this.choiceOf(routineId);
    if (before !== undefined) this.end(before, 'switched-off');
    // Also when an earlier try could not be written down: while the file still has the choice, a restart would bring it back.
    if ((before !== undefined || this.unwritten) && !(await this.persist())) throw new Error(NOT_SAVED);
  }

  /**
   * Chosen for this task. Throws when that cannot be; otherwise what to do with the task the host has saved, which
   * rejects when the choice cannot be kept for it.
   */
  choose(routine: Routine): (saved: unknown) => Promise<void> {
    const { id, name, needs } = this.place.who;
    const before = this.choiceOf(routine.id);
    const owner = this.owner();
    const problem = this.problem();
    // One made earlier for the same account stays while the service is disconnected; a new one needs all of it.
    const standing = before !== undefined && owner !== null && before.places[id]?.key === owner.key;
    if (owner === null || (problem !== null && !standing)) throw new Error(`The result cannot be sent to ${name} yet. ${needs[problem ?? 'no-owner']}`);
    const mark = markOf(routine);
    const moves = this.ownerMoves;
    return async (saved) => {
      // The host was asked, and that takes time. The choice was made for the account that was marked then.
      if (this.ownerMoves !== moves || this.owner()?.key !== owner.key) throw new Error(ownerMoved(name));
      const parsed = Routine.safeParse(saved);
      if (!parsed.success || parsed.data.id !== routine.id || markOf(parsed.data) !== mark) {
        // Not the task the owner sent. What they chose was for the one on their form.
        if (before !== undefined) this.end(before, 'task-changed');
        await this.persist();
        throw new Error(otherTask(name));
      }
      const choice: Choice = { routineId: routine.id, botId: routine.botId, places: { [id]: { key: owner.key } }, mark, since: standing && before.mark === mark ? before.since : this.now() };
      this.state.choices = [...this.state.choices.filter((other) => other.routineId !== routine.id), choice];
      const line = standing ? undefined : this.record({ botId: routine.botId, status: 'result-sending-on', detail: `routine ${routine.id}` });
      if (await this.persist()) return;
      // Taken back before any later write can hold it: a new one as if it had never been, an earlier one ends.
      this.lines = this.lines.filter((other) => other !== line);
      if (before !== undefined) this.end(choice, 'not-saved');
      this.state.choices = this.state.choices.filter((other) => other !== choice);
      throw new Error(NOT_SAVED);
    };
  }

  /** The owner deleted the task: its choice goes with it, and so does what still waited to be sent. */
  removed(routineId: string): Promise<void> {
    return this.inOrder(async () => {
      const reminders = this.state.waiting.filter((entry) => entry.kind === 'reminder' && entry.routineId === routineId);
      for (const entry of reminders) this.giveUp(entry, 'switched-off');
      if (reminders.length > 0) await this.persist();
      const choice = this.choiceOf(routineId);
      if (choice === undefined) return;
      this.end(choice, 'switched-off');
      await this.persist();
    });
  }

  /** Whether reminders are sent too, as the page shows it. */
  reminders(): RemindersToOwner {
    return { on: this.state.reminders !== null, problem: this.problem() };
  }

  /** The owner's switch for all reminders. Rejects, and changes nothing, when it cannot be done. */
  setReminders(on: boolean): Promise<RemindersToOwner> {
    return this.inOrder(async () => {
      const before = this.state.reminders;
      if (!on) {
        if (before !== null) this.endReminders('switched-off');
        if ((before !== null || this.unwritten) && !(await this.persist())) throw new Error(NOT_SAVED);
        return this.reminders();
      }
      const owner = this.owner();
      const problem = this.problem();
      if (owner === null || problem !== null) throw new Error(`Reminders cannot be sent to ${this.place.who.name} yet. ${this.place.who.needs[problem ?? 'no-owner']}`);
      if (before?.key === owner.key) return this.reminders();
      const choice = { key: owner.key };
      this.state.reminders = choice;
      const line = this.record({ status: 'result-sending-on', detail: 'reminders' });
      if (!(await this.persist())) {
        // Taken back before any later write can hold it, as for a task.
        this.lines = this.lines.filter((other) => other !== line);
        if (this.state.reminders === choice) this.state.reminders = null;
        throw new Error(NOT_SAVED);
      }
      return this.reminders();
    });
  }

  private endReminders(why: Reason): void {
    this.state.reminders = null;
    this.record({ status: 'result-sending-off', detail: `reminders; ${why}` });
    for (const entry of this.state.waiting.filter((candidate) => candidate.kind === 'reminder')) this.giveUp(entry, why);
  }

  private choiceOf(routineId: string): Choice | undefined {
    return this.state.choices.find((choice) => choice.routineId === routineId && choice.places[this.place.who.id] !== undefined);
  }

  /** Whether the owner's choice stands for this task as the host has it now. A choice for another text ends here; whoever calls writes that down (`settle`). */
  isChosen(task: Record<string, unknown>): boolean {
    const choice = typeof task['id'] === 'string' ? this.choiceOf(task['id']) : undefined;
    if (choice === undefined) return false;
    const read = Routine.safeParse(task);
    if (read.success && markOf(read.data) === choice.mark) return true;
    this.end(choice, 'task-changed');
    return false;
  }

  /** Writes down what `isChosen` ended, if it ended something. */
  async settle(): Promise<void> {
    if (this.lines.length > 0) await this.persist();
  }

  /** Ends a choice, and with it whatever of the task's still waits. */
  private end(choice: Choice, why: Reason): void {
    this.state.choices = this.state.choices.filter((other) => other !== choice);
    this.record({ botId: choice.botId, status: 'result-sending-off', detail: `routine ${choice.routineId}; ${why}` });
    for (const entry of this.state.waiting.filter((candidate) => candidate.routineId === choice.routineId)) this.giveUp(entry, why);
  }

  /** Ends what was chosen for an account or a bot that is no longer the owner's. True when something ended. */
  private reconcile(): boolean {
    const here = this.place.who.id;
    let owner: PlaceOwner | null;
    try {
      owner = this.owner();
    } catch {
      return false;
    }
    const key = owner?.key ?? null;
    if (this.ownerSeen !== undefined && this.ownerSeen !== key) this.ownerMoves += 1;
    this.ownerSeen = key;
    const gone = this.state.choices.filter((choice) => choice.places[here] !== undefined && choice.places[here].key !== owner?.key);
    for (const choice of gone) this.end(choice, 'owner-changed');
    const reminders = this.state.reminders !== null && this.state.reminders.key !== owner?.key;
    if (reminders) this.endReminders('owner-changed');
    if (this.state.heldBack !== null && this.state.heldBack.key !== owner?.key) this.state.heldBack = null;
    return gone.length > 0 || reminders;
  }

  /**
   * The agent host says a task was saved. Looked at now and not only when a run ends, so that a task changed for
   * one run and then changed back does not pass for the one the owner saved.
   */
  onRoutinesChanged(): void {
    if (this.state.choices.length === 0) return;
    void this.inOrder(async () => {
      const before = this.state.choices.length;
      const list = await this.deps.routines();
      if (Array.isArray(list)) for (const entry of list as unknown[]) if (typeof entry === 'object' && entry !== null) this.isChosen(entry as Record<string, unknown>);
      if (this.state.choices.length === before) return;
      await this.persist();
      this.deps.onChoicesChanged();
    }).catch(logFault);
  }

  /** The owner's settings changed: the mark may have moved, or the bots may have been resumed. */
  onSettingsChanged(): void {
    if (this.reconcile()) {
      void this.persist();
      this.deps.onChoicesChanged();
    }
    this.kick();
  }

  /** The bot's connection to the service is up (again): what waited for it is sent now. */
  onOnline(): void {
    this.kick();
  }

  // ---- a run that ended -------------------------------------------------------

  /** A scheduled run ended, or was missed. A quiet check-in that found nothing is never reported here (scheduler/engine.ts). */
  onRunFinished(run: RoutineRun): void {
    void this.inOrder(() => (run.reminder !== undefined ? this.reminderDue(run, run.reminder) : this.finished(run))).catch(logFault);
  }

  /** A reminder came due. Its words are in the run, so nothing has to be asked of the host. */
  private async reminderDue(run: RoutineRun, { by, botId }: NonNullable<RoutineRun['reminder']>): Promise<void> {
    const choice = this.state.reminders;
    if (choice === null || run.status !== 'success' || this.state.handled.includes(run.id)) return;
    this.tidy();
    this.state.handled = [...this.state.handled, run.id].slice(-MAX_HANDLED);
    const settings = this.deps.settings();
    const problem = this.problem(settings);
    const due = Date.parse(run.scheduledFor);
    const written = reminderMessage({
      text: run.summary ?? '',
      by,
      bot: settings.bots.find((bot) => bot.id === botId)?.name ?? 'a bot',
      at: Number.isFinite(due) ? due : this.now(),
      late: run.lateByMs !== undefined,
      secrets: this.deps.secrets(),
    }, this.place.style);
    if (problem !== null || written === null) this.notSent({ runId: run.id, routineId: run.routineId, why: problem ?? 'nothing-to-show', botId, reminder: true });
    else {
      const entry: Waiting = { id: run.id, kind: 'reminder', routineId: run.routineId, botId, key: choice.key, at: this.now(), messages: [written.message], sent: 0, posting: false, characters: written.characters, cut: false, outside: false, ...(by === 'bot' ? { byBot: true } : {}) };
      // Before the results that wait, after the reminders before it, and never between two messages of one result.
      const results = this.state.waiting.findIndex((other) => other.kind !== 'reminder' && other.sent === 0 && !other.posting);
      this.state.waiting.splice(results === -1 ? this.state.waiting.length : results, 0, entry);
      this.makeRoom(entry);
    }
    await this.persist();
    this.kick();
  }

  /**
   * Beyond `MAX_WAITING` one has to go: from outside first, so that those cannot push out what the owner's other
   * tasks have to say, and of the reminders first one that a bot wrote. Reminders and results never make room for
   * each other.
   */
  private makeRoom(newest: Waiting): void {
    const same = (other: Waiting): boolean => (other.kind === 'reminder') === (newest.kind === 'reminder');
    if (this.state.waiting.filter(same).length <= MAX_WAITING) return;
    const unsent = this.unsent().filter(same);
    this.holdBack(unsent.find((other) => other.outside || other.byBot === true) ?? unsent[0] ?? newest);
  }

  private async finished(run: RoutineRun): Promise<void> {
    const choice = this.choiceOf(run.routineId);
    if (choice === undefined || this.state.handled.includes(run.id)) return;
    const settings = this.deps.settings();
    const what = whatToSend(run.status, settings.background.paused);
    if (what === null) return;
    this.tidy();
    // From here on this run is dealt with, whatever is decided about it.
    this.state.handled = [...this.state.handled, run.id].slice(-MAX_HANDLED);
    const refuse = async (why: Reason): Promise<void> => {
      this.notSent({ runId: run.id, routineId: run.routineId, why });
      await this.persist();
    };

    let task: Routine | undefined;
    try {
      const list = await this.deps.routines();
      task = z.array(z.unknown()).parse(list).flatMap((entry) => {
        const parsed = Routine.safeParse(entry);
        return parsed.success && parsed.data.id === run.routineId ? [parsed.data] : [];
      })[0];
    } catch {
      task = undefined;
    }
    if (task === undefined) return refuse('task-unknown');
    if (markOf(task) !== choice.mark) {
      // Not as the owner saved it, and not by their form: see the head of this file.
      this.end(choice, 'task-changed');
      await refuse('task-changed');
      this.deps.onChoicesChanged();
      return;
    }
    // Begun before the owner chose this, or before they changed the task: what it did, it did with another text. One
    // that does not say when it began is taken for such a one; only a missed run never began at all.
    if (run.status !== 'missed' && !(Date.parse(run.startedAt ?? '') >= choice.since)) return refuse('earlier-run');
    const problem = this.problem(settings);
    if (problem !== null) return refuse(problem);
    const key = choice.places[this.place.who.id]?.key ?? '';

    const named = { task: task.name, bot: settings.bots.find((bot) => bot.id === task.botId)?.name ?? 'a bot', secrets: this.deps.secrets() };
    const ended = Date.parse(run.finishedAt ?? '');
    const at = Number.isFinite(ended) ? ended : this.now();
    const entry: Waiting = { id: run.id, kind: 'line', routineId: task.id, botId: task.botId, key, at, messages: [], sent: 0, posting: false, characters: 0, cut: false, outside: isEventTrigger(task.trigger) };
    if (what === 'answer') {
      const { text, more } = await this.answerOf(run);
      const { messages, characters, cut } = resultMessages({ ...named, at, text, finished: run.status === 'success', more }, this.place.style);
      if (messages.length > 0) Object.assign(entry, { kind: 'result', messages, characters, cut });
      // Finished with nothing to say: nothing is sent, and the log says so when there was something in it all the same.
      // Stopped half way with nothing to say: that is worth a line.
      else if (run.status === 'success') return text.trim() === '' ? void (await this.persist()) : await refuse('nothing-to-show');
    }
    if (entry.messages.length === 0) {
      const due = Date.parse(run.scheduledFor);
      const line = resultLine({ ...named, at: what === 'missed' && Number.isFinite(due) ? due : at, line: what === 'answer' ? 'failed' : what }, this.place.style);
      Object.assign(entry, { messages: [line], characters: line.length });
    }
    // The mark may have moved while the answer was being read. Nothing else ends a choice before this run's turn is over.
    if (this.choiceOf(run.routineId) !== choice) return refuse('owner-changed');
    this.state.waiting.push(entry);
    this.makeRoom(entry);
    await this.persist();
    this.kick();
  }

  /**
   * What the bot answered: from the run's row where that holds all of it, else from the conversation the run had.
   * Nothing where the row holds the app's own words: a run that never came to an answer has a report of its steps
   * there, with the names of files and sites, and that is for the app only.
   */
  private async answerOf(run: RoutineRun): Promise<{ text: string; more: boolean }> {
    const summary = run.answered === true ? (run.summary ?? '') : '';
    if (summary.length < RUN_SUMMARY_CHARS) return { text: summary, more: false };
    try {
      const session = run.sessionId === undefined ? null : await this.deps.session(run.sessionId);
      const whole = session === null ? null : wholeAnswer(session.items, summary);
      if (whole !== null) return { text: whole, more: false };
    } catch (err) {
      logFault(err);
    }
    return { text: summary, more: true };
  }

  // ---- sending ------------------------------------------------------------------

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Sends what waits, one pass at a time. A call during a pass makes one more pass after it. */
  private kick(): void {
    if (this.sending !== null) {
      this.sendAgain = true;
      return;
    }
    this.sending = this.sendWaiting()
      .catch(logFault)
      .finally(() => {
        this.sending = null;
        if (!this.sendAgain) return;
        this.sendAgain = false;
        this.kick();
      });
  }

  /** Asks for a look again after `ms`, an hour at most: a longer time is asked for in steps, so a clock that is set anew cannot stretch it. */
  private wakeIn(ms: number): void {
    const wait = Math.min(Math.max(ms, MIN_WAKE_MS), HOUR_MS);
    const now = this.now();
    const at = now + wait;
    // One that is asked for already and comes sooner will do. One that should have come by now does not count.
    if (this.wakeAt > now && at >= this.wakeAt) return;
    this.wakeAt = at;
    const again = (): void => {
      if (this.wakeAt === at) this.wakeAt = Number.POSITIVE_INFINITY;
      this.kick();
    };
    if (this.deps.later !== undefined) this.deps.later(again, wait);
    // Something that waits to be sent must not keep the app from closing.
    else setTimeout(again, wait).unref();
  }

  /** A look again for what time alone changes: a text that gets a day old, and the count of what was held back. */
  private wakeForNext(): void {
    const due = this.state.waiting.map((entry) => entry.at + RESULT_KEEP_MS);
    if (this.state.heldBack !== null) due.push(this.state.heldBack.since + HOUR_MS);
    const first = this.state.waiting[0];
    const quiet = first === undefined ? 0 : this.quiet.left(first.key);
    if (quiet > 0) due.push(this.now() + quiet);
    if (due.length > 0) this.wakeIn(Math.min(...due) - this.now());
  }

  private async sendWaiting(): Promise<void> {
    try {
      await this.sendWhatMay();
    } finally {
      this.wakeForNext();
    }
  }

  private async sendWhatMay(): Promise<void> {
    for (;;) {
      // Before anything else, so that a text does not stay on disk for longer because the bots are paused or offline.
      if (this.tidy() || this.unwritten) await this.persist();
      // Paused: everything stays where it is, a message half sent included, until the owner resumes (`onSettingsChanged`).
      if (this.paused() !== false) return;
      const entry = this.state.waiting[0];
      // The service asked to be left alone, and that is not over yet, whoever called. `wakeForNext` comes back then.
      if (entry === undefined || this.quiet.left(entry.key) > 0) return;
      let online = false;
      try {
        online = await this.deps.online();
      } catch {
        // The agent host is not there, so neither is the connection.
      }
      // `onOnline` comes back here when it is up.
      if (!online) return;
      // More than the hour has room for (after a long time offline, mostly): the oldest are the ones to miss.
      const tooMany = this.tooMany();
      if (tooMany !== undefined) {
        this.holdBack(tooMany);
        await this.persist();
        continue;
      }
      // Ended while the host was asked.
      if (!this.state.waiting.includes(entry)) continue;
      entry.posting = true;
      if (!(await this.persist())) {
        // Without the mark on disk a crash could send it twice. It waits.
        entry.posting = false;
        return;
      }
      // Looked at in the very moment of posting: what was true before the waits above may not be any more.
      const to = this.recipient(entry);
      if (to === null || this.paused() !== false) {
        entry.posting = false;
        if (to === null && this.state.waiting.includes(entry)) this.giveUp(entry, 'owner-changed');
        await this.persist();
        continue;
      }
      if (to === 'not-connected') {
        // The owner disconnected the bot. It waits, as it does while the bot is offline.
        entry.posting = false;
        await this.persist();
        return;
      }
      const onItsWay: NonNullable<typeof this.onItsWay> = { entry };
      this.onItsWay = onItsWay;
      let answer: DiscordResultPosted;
      try {
        answer = await this.deps.post({ ownerUserId: to.userId, content: entry.messages[entry.sent] as string });
      } catch (err) {
        logFault(err);
        answer = { ok: false, why: 'unknown' };
      }
      this.onItsWay = null;
      entry.posting = false;
      const { ended } = onItsWay;
      if (answer.ok) {
        this.countSent(entry);
        entry.sent += 1;
        if (entry.sent === entry.messages.length) this.done(entry);
        // Taken back while this part was on its way: the rest is not sent.
        else if (ended !== undefined) this.giveUp(entry, ended);
      } else if (answer.why === 'unknown') this.maybeSent(entry);
      else if (ended !== undefined) this.giveUp(entry, ended);
      else if (answer.why === 'refused') this.giveUp(entry, this.place.refused);
      await this.persist();
      if (!answer.ok && answer.why === 'later') {
        // For everything that waits here, and also when this one was taken back meanwhile.
        if (answer.waitMs !== undefined) this.quiet.ask(entry.key, answer.waitMs);
        else if (ended === undefined) this.wakeIn(RETRY_MS);
        if (ended === undefined) return;
      }
    }
  }

  /** Whether all bots are paused; null while the settings cannot be read, which sends nothing either. */
  private paused(): boolean | null {
    try {
      return this.deps.settings().background.paused;
    } catch {
      return null;
    }
  }

  /** The account a waiting message may go to, from the settings as they are now; null when it may not go at all. */
  private recipient(entry: Waiting): PlaceOwner | 'not-connected' | null {
    const owner = this.owner();
    if (!this.state.waiting.includes(entry) || owner === null || owner.key !== entry.key) return null;
    if (entry.kind === 'reminder' ? this.state.reminders?.key !== entry.key : entry.kind !== 'count' && this.choiceOf(entry.routineId ?? '') === undefined) return null;
    return this.problem() === null ? owner : 'not-connected';
  }

  /** Results of which nothing has been posted yet, oldest first: the ones the hour's limit is for. */
  private unsent(): Waiting[] {
    return this.state.waiting.filter((entry) => entry.kind !== 'count' && entry.sent === 0 && !entry.posting);
  }

  /** The oldest one there is no more room for in this hour: those from outside, and those a bot wrote, first by their own smaller share. */
  private tooMany(): Waiting | undefined {
    const reminders = this.unsent().filter((entry) => entry.kind === 'reminder');
    const told = this.state.sentAt.filter((sent) => sent.reminder === true);
    const byBot = reminders.filter((entry) => entry.byBot === true);
    if (byBot.length > REMINDER_MAX_PER_HOUR_BOT - told.filter((sent) => sent.byBot === true).length) return byBot[0];
    if (reminders.length > REMINDER_MAX_PER_HOUR - told.length) return byBot[0] ?? reminders[0];
    const results = this.unsent().filter((entry) => entry.kind !== 'reminder');
    const outside = results.filter((entry) => entry.outside);
    if (outside.length > RESULT_MAX_PER_HOUR_OUTSIDE - this.state.sentAt.filter((sent) => sent.outside).length) return outside[0];
    return results.length > RESULT_MAX_PER_HOUR - this.state.sentAt.filter((sent) => sent.reminder !== true).length ? results[0] : undefined;
  }

  /** Counts a result for the hour's limit when its first message has gone, or may have. */
  private countSent(entry: Waiting): void {
    if (entry.sent === 0 && entry.kind !== 'count') this.state.sentAt.push({ at: this.now(), outside: entry.outside, ...(entry.kind === 'reminder' ? { reminder: true } : {}), ...(entry.byBot === true ? { byBot: true } : {}) });
  }

  /**
   * Lets go of what is a day old, and turns what was held back in the last hour into the one line that counts it.
   * True when a text came or went, so that the file has to be written.
   */
  private tidy(): boolean {
    const now = this.now();
    // The clock was set back: a time that has not come yet is taken for now. Otherwise the hour, or the day, would
    // last until the clock is there again.
    for (const sent of this.state.sentAt) sent.at = Math.min(sent.at, now);
    for (const entry of this.state.waiting) entry.at = Math.min(entry.at, now);
    for (const choice of this.state.choices) choice.since = Math.min(choice.since, now);
    if (this.state.heldBack !== null) this.state.heldBack.since = Math.min(this.state.heldBack.since, now);

    const before = [...this.state.waiting];
    this.state.sentAt = this.state.sentAt.filter((sent) => sent.at > now - HOUR_MS);
    // The count is for an owner who is still sent something. Once nothing is, there is nothing to say.
    if (this.state.choices.length === 0 && this.state.reminders === null) this.state.heldBack = null;
    const held = this.state.heldBack;
    if (held !== null && held.since + HOUR_MS <= now) {
      this.state.heldBack = null;
      const line = RESULT_WORDS.heldBack(held.count, held.outside, held.reminders);
      // Not between two messages of one result.
      const first = this.state.waiting[0];
      this.state.waiting.splice(first !== undefined && (first.sent > 0 || first.posting) ? 1 : 0, 0, { id: `${held.count} held back`, kind: 'count', key: held.key, at: held.since, messages: [line], sent: 0, posting: false, characters: line.length, cut: false, outside: false });
    }
    for (const entry of this.state.waiting.filter((candidate) => candidate.at <= now - RESULT_KEEP_MS)) this.giveUp(entry, 'too-old');
    return before.length !== this.state.waiting.length || before.some((entry, index) => entry !== this.state.waiting[index]);
  }

  private holdBack(entry: Waiting): void {
    const held = this.state.heldBack;
    const same = held !== null && held.key === entry.key ? held : null;
    const reminders = same?.reminders === true || entry.kind === 'reminder';
    this.state.heldBack = { count: (same?.count ?? 0) + 1, since: same?.since ?? this.now(), key: entry.key, outside: same?.outside === true || entry.outside, ...(reminders ? { reminders } : {}) };
    this.giveUp(entry, 'held-back');
  }

  private done(entry: Waiting): void {
    this.state.waiting = this.state.waiting.filter((other) => other !== entry);
    if (entry.kind === 'count') return void this.record({ status: 'result-count-sent', detail: entry.id });
    this.record({
      ...(entry.botId !== undefined ? { botId: entry.botId } : {}),
      runId: entry.id,
      status: 'result-sent',
      detail: `${about(entry)}; ${entry.characters} characters in ${entry.messages.length} message${entry.messages.length === 1 ? '' : 's'}${entry.cut ? '; cut' : ''}`,
    });
  }

  /**
   * Takes an entry out for good. The result is in the app, as it always is. One whose message the host has right
   * now is called off, and stays until the host has said what became of it: only then is it known what to write.
   */
  private giveUp(entry: Waiting, why: Reason): void {
    if (this.onItsWay?.entry === entry) {
      this.onItsWay.ended ??= why;
      this.deps.withdraw();
      return;
    }
    this.state.waiting = this.state.waiting.filter((other) => other !== entry);
    if (entry.kind === 'count' || entry.routineId === undefined) return;
    this.notSent({ runId: entry.id, routineId: entry.routineId, why, part: partOf(entry), botId: entry.botId, reminder: entry.kind === 'reminder' });
  }

  /** Takes an entry out whose message was handed over and never answered for. It may have arrived, so it counts as sent, and is not sent again. */
  private maybeSent(entry: Waiting): void {
    this.countSent(entry);
    this.state.waiting = this.state.waiting.filter((other) => other !== entry);
    if (entry.kind === 'count') return void this.record({ status: 'result-count-maybe-sent', detail: entry.id });
    this.record({ ...(entry.botId !== undefined ? { botId: entry.botId } : {}), runId: entry.id, status: 'result-maybe-sent', detail: `${about(entry)}; may-not-have-arrived${partOf(entry)}` });
  }

  private notSent(what: { runId: string; routineId: string; why: Reason; part?: string; botId?: string | undefined; reminder?: boolean }): void {
    this.record({
      ...(what.botId !== undefined ? { botId: what.botId } : {}),
      runId: what.runId,
      status: 'result-not-sent',
      detail: `${what.reminder === true ? 'reminder' : 'routine'} ${what.routineId}; ${what.why}${what.part ?? ''}`,
    });
  }

  /**
   * One line of the activity log: which task, when, how long, and which place where that is not Discord. Never a word of the text, and not the task's name.
   * It is written by the next `persist`, once the file says the same.
   */
  private record(entry: Pick<AuditInput, 'botId' | 'status' | 'detail' | 'runId'>): AuditInput {
    const { runId, ...rest } = entry;
    const line: AuditInput = { kind: 'schedule', action: 'send-result', ...(this.place.logged !== undefined ? { resource: this.place.logged } : {}), ...rest, ...(runId !== undefined ? { runId: runId.slice(0, 96) } : {}) };
    this.lines.push(line);
    return line;
  }

  // ---- keeping it ---------------------------------------------------------------

  /**
   * Writes everything as it is when this write's turn comes, and then the lines of the activity log that go with
   * it. False when it could not be written; it is then tried again until it can, and the lines wait.
   */
  private persist(): Promise<boolean> {
    const written = this.writes.then(async () => {
      const lines = this.lines;
      this.lines = [];
      try {
        await writeFileAtomic(this.deps.file, `${JSON.stringify(this.state)}\n`);
      } catch (err) {
        logFault(err);
        this.lines = [...lines, ...this.lines];
        this.unwritten = true;
        this.wakeIn(RETRY_MS);
        return false;
      }
      this.unwritten = false;
      for (const line of lines) void this.deps.audit.append(line).catch(logFault);
      return true;
    });
    this.writes = written;
    return written;
  }

  /** One task after another. Whoever holds more than one place at a time takes them in the same order as everybody else (`exclusively`). */
  inOrder<T>(task: () => Promise<T>): Promise<T> {
    const run = this.tasks.then(task, task);
    this.tasks = run.catch(() => undefined);
    return run;
  }

  /** Resolves when nothing asked for so far is still under way. For tests. */
  async settled(): Promise<void> {
    for (;;) {
      const [tasks, writes, sending] = [this.tasks, this.writes, this.sending];
      await Promise.all([tasks, writes, sending]);
      if (tasks === this.tasks && writes === this.writes && this.sending === null) return;
    }
  }
}

const NOT_SAVED = 'Where this result is sent could not be saved on this computer. Try again.';
const ownerMoved = (place: string): string => `The task is saved, but its result is not sent to ${place}: the account marked as yours, or the bot there, changed at the same moment. Choose it again.`;
const otherTask = (place: string): string => `The result is not sent to ${place}: the task that was saved is not the one on your form. Look at it and save it again.`;

/** Runs `task` while no run, save or list is dealt with at any of these places. */
function exclusively<T>(places: readonly ResultDelivery[], task: () => Promise<T>): Promise<T> {
  const [first, ...others] = places;
  return first === undefined ? task() : first.inOrder(() => exclusively(others, task));
}

/** A task with the owner's choices as they stand at these places. What the host says about them is left out. */
function withChoices(places: readonly ResultDelivery[], entry: unknown): unknown {
  if (typeof entry !== 'object' || entry === null) return entry;
  const { alsoSendTo: _notTheHosts, ...task } = entry as Record<string, unknown>;
  const chosen = places.filter((delivery) => delivery.isChosen(task)).map((delivery) => delivery.place.who.id);
  return chosen.length === 0 ? task : { ...task, alsoSendTo: ResultPlace.options.filter((place) => chosen.includes(place)) };
}

/**
 * The list of tasks for the page, each with the owner's choices as they stand here. A choice whose task is no longer
 * the one the owner saved ends now.
 */
export function listIn(places: readonly ResultDelivery[], fromHost: () => Promise<unknown>): Promise<unknown> {
  return exclusively(places, async () => {
    const list = await fromHost();
    const shown = Array.isArray(list) ? list.map((entry: unknown) => withChoices(places, entry)) : list;
    for (const delivery of places) await delivery.settle();
    return shown;
  });
}

/**
 * A save from the page. The task goes to the host without the choices, and each place keeps its own once the host
 * has taken the task. Rejects when one of them cannot be made: then nothing is saved at all, and what was chosen
 * before stands. When a place cannot keep its choice after the task was saved, the other place still keeps its own,
 * and the owner is told about the one that did not.
 */
export function saveIn(places: readonly ResultDelivery[], routine: Routine, toHost: (task: Routine) => Promise<unknown>): Promise<unknown> {
  return exclusively(places, async () => {
    const { alsoSendTo, ...task } = routine;
    const wanted = places.filter((delivery) => alsoSendTo?.includes(delivery.place.who.id) === true);
    const keep = wanted.map((delivery) => delivery.choose(task));
    for (const delivery of places) if (!wanted.includes(delivery)) await delivery.switchOff(routine.id);
    const saved = await toHost(task);
    const faults = new Set<string>();
    for (const step of keep) await step(saved).catch((err: unknown) => faults.add(err instanceof Error ? err.message : NOT_SAVED));
    if (faults.size > 0) throw new Error([...faults].join(' '));
    return withChoices(places, saved);
  });
}

/** What a line of the activity log is about. */
const about = (entry: Waiting): string => `${entry.kind === 'reminder' ? 'reminder' : 'routine'} ${entry.routineId ?? ''}`;

/** For a result of which some messages have arrived. */
const partOf = (entry: Waiting): string => (entry.sent > 0 ? `; ${entry.sent} of ${entry.messages.length} messages were sent` : '');

/**
 * A damaged file without anything somebody wrote. Of the strings only those that look like an id or a name of
 * this file's own are kept, and of what is between them only what is nothing but JSON: where a quotation mark is
 * missing, a text stands there, and its numbers are part of it.
 */
export function withoutTexts(damaged: string): string {
  return damaged.replace(/"(?:[^"\\]|\\[\s\S])*"?|[^"]+/g, (part) => {
    if (part.startsWith('"')) return /^"[\w.:-]{0,96}"$/.test(part) ? part : '""';
    return /^[\d{}[\],:.\s-]*$/.test(part.replace(/true|false|null/g, '')) ? part : ' ';
  });
}

/** Only the error's name: a message could echo what it was handling. */
function logFault(err: unknown): void {
  console.error('[results]', err instanceof Error ? err.name : typeof err);
}
