import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { AuditInput } from '../../shared/audit';
import { DISCORD_OWNER_NEEDS, discordOwner, discordOwnerProblem } from '../../shared/discordOwner';
import type { DiscordOwner, DiscordOwnerProblem } from '../../shared/discordOwner';
import { RESULT_KEEP_MS, RESULT_MAX_PER_HOUR } from '../../shared/discordResults';
import type { DiscordResultPost, DiscordResultPosted } from '../../shared/discordResults';
import { Routine, RUN_SUMMARY_CHARS } from '../../shared/routines';
import type { ResultPlace, RoutineRun } from '../../shared/routines';
import type { SessionItem } from '../../shared/sessions';
import type { Settings } from '../../shared/settings';
import { payloadHash } from '../approvals/hash';
import { AUDIT_REDACTED } from '../audit/auditLog';
import type { AuditLog } from '../audit/auditLog';
import { quarantineFile, writeFileAtomic } from '../settingsStore';
import { RESULT_WORDS, resultLine, resultMessages, wholeAnswer } from './words';
import type { ResultLine } from './words';

/**
 * Sending the result of a scheduled task to the owner's own direct messages on Discord.
 *
 * Everything that decides is here, in the main process; the agent host only posts a finished text to an account
 * it is told (shared/discordResults.ts).
 *
 * - *Which tasks.* The owner's choice (`Routine.alsoSendTo`) arrives with a save from the page and is kept in a
 *   file of this process's own, not with the task: the task lives in the agent host, where the bots are, and what
 *   the host says about the choice is ignored. A bot's scheduling tool does not pass here, so it cannot make one.
 * - *For the task as the owner saved it.* With the choice goes a hash of the task's bot, name, instructions and
 *   start. Whenever the host says a task changed, and again when a run has ended, the task as it is now is
 *   compared with it. If anything but the owner's form has changed one of these, nothing is sent and the choice is off until the owner makes it again: a steered bot
 *   that could rewrite a task must not come by a way out of this computer that the owner gave to another text.
 * - *To whom.* The account marked "This is me", still on the approved list, through the bot on Discord the choice
 *   was made for (shared/discordOwner.ts, the same look as for approvals). Moving or removing the mark, or
 *   another Discord bot, ends every choice at once; it is never carried over to another account.
 * - *When.* While the connection is up and "Pause all bots" is off. What cannot be sent waits here, on disk, for
 *   a day at most.
 * - *Once.* A run's id is written down before anything is posted, and so is "this message is being posted now".
 *   If the app ends, or the connection breaks, before it is known what became of that message, it is never sent
 *   again: a result can then be missing on Discord, and is in the app, but does not arrive twice.
 *
 * Nothing here is ever shown to a model, and nothing written on Discord comes back here.
 */

export interface ResultDeliveryDeps {
  /** <userData>/results/state.json: the owner's choices, what waits to be sent, and which runs were dealt with. */
  file: string;
  settings(): Settings;
  audit: Pick<AuditLog, 'append'>;
  /** The scheduled tasks as the agent host has them now. */
  routines(): Promise<unknown>;
  /** One run's conversation, read only when the answer is longer than the run's row in the history holds. */
  session(id: string): Promise<{ items: readonly SessionItem[] } | null>;
  /** Whether the bot is connected to Discord right now. */
  online(): Promise<boolean>;
  /** Has the agent host post one message into the direct messages of one account. */
  post(message: DiscordResultPost): Promise<DiscordResultPosted>;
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
/** Results waiting at one time (the bot was offline for a long time). Beyond this they count as held back. */
const MAX_WAITING = 50;
/** Shorter values would turn ordinary words into the mark. The same limit as the activity log's. */
const MIN_SECRET_CHARS = 6;

const Choice = z.object({
  routineId: z.string(),
  botId: z.string(),
  /** Per place: what it was chosen for (`DiscordOwner.key`). By name, so another place is another entry and not another file. */
  places: z.record(z.string().max(40), z.object({ key: z.string() })),
  /** The hash of the task as the owner saved it (`markOf`). */
  mark: z.string(),
});
type Choice = z.infer<typeof Choice>;

const Waiting = z.object({
  /** The run's id; for the line that counts what was held back, one of its own. */
  id: z.string(),
  kind: z.enum(['result', 'line', 'count']),
  routineId: z.string().optional(),
  botId: z.string().optional(),
  /** Whom it is for (`DiscordOwner.key`). */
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
});
type Waiting = z.infer<typeof Waiting>;

const State = z.object({
  version: z.literal(1),
  choices: z.array(Choice),
  waiting: z.array(Waiting),
  handled: z.array(z.string()),
  /** When each result of the last hour was sent, epoch milliseconds. Kept, so a restart does not start the count afresh. */
  sentAt: z.array(z.number()),
  heldBack: z.object({ count: z.number().int().min(1), since: z.number(), key: z.string() }).nullable(),
});
type State = z.infer<typeof State>;

const EMPTY: State = { version: 1, choices: [], waiting: [], handled: [], sentAt: [], heldBack: null };
const DM: ResultPlace = 'discord-dm';

/** Why something was not sent, as the activity log has it. Fixed words; the page says them in full (activity/describe.ts). */
type Reason = DiscordOwnerProblem | 'owner-changed' | 'task-unknown' | 'task-changed' | 'too-old' | 'held-back' | 'refused-by-discord' | 'may-not-have-arrived' | 'switched-off';

/** What the owner's choice is for: what the task does and says it is. Not when it is switched on, or its limits. */
function markOf(routine: Routine): string {
  return payloadHash({ botId: routine.botId, name: routine.name, prompt: routine.prompt, heartbeat: routine.heartbeat, trigger: routine.trigger });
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
  /** The time a look again was asked for, so that not every pass asks for one of its own. */
  private wakeAt = Number.POSITIVE_INFINITY;

  constructor(private readonly deps: ResultDeliveryDeps) {}

  /** Reads what an earlier run of the app left. Before anything else here is called. */
  async load(): Promise<void> {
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
      await quarantineFile(this.deps.file).catch(logFault);
      return;
    }
    this.state = read;
    // Being posted when the app ended. It may have arrived, so it is not sent again.
    for (const entry of read.waiting.filter((candidate) => candidate.posting)) this.giveUp(entry, 'may-not-have-arrived');
    this.reconcile();
    await this.persist();
  }

  // ---- the owner's choice -----------------------------------------------------

  /**
   * The list of tasks for the page, each with the owner's choice as it stands here. What the host says about the
   * choice is left out, and a choice whose task is no longer the one the owner saved ends now.
   */
  list(fromHost: () => Promise<unknown>): Promise<unknown> {
    return this.inOrder(async () => {
      const list = await fromHost();
      return Array.isArray(list) ? list.map((entry: unknown) => this.withChoice(entry)) : list;
    });
  }

  /**
   * A save from the page. The task goes to the host without the choice, and the choice is kept here once the host
   * has taken the task. Rejects when the choice cannot be made: then nothing is saved at all.
   */
  save(routine: Routine, toHost: (task: Routine) => Promise<unknown>): Promise<unknown> {
    return this.inOrder(async () => {
      const { alsoSendTo, ...task } = routine;
      const wanted = alsoSendTo?.includes(DM) === true;
      const before = this.choiceOf(routine.id);
      const discord = this.deps.settings().integrations.discord;
      const owner = discordOwner(discord);
      if (!wanted) {
        // Off before the task is saved: whatever happens next, nothing more of it leaves this computer.
        if (before !== undefined) {
          this.end(before, 'switched-off');
          if (!(await this.persist())) throw new Error(NOT_SAVED);
        }
        return this.withChoice(await toHost(task));
      }
      const problem = discordOwnerProblem(discord);
      // One made earlier for the same account stays while Discord is disconnected; a new one needs all of it.
      const standing = before !== undefined && owner !== null && before.places[DM]?.key === owner.key;
      if (owner === null || (problem !== null && !standing)) throw new Error(`The result cannot be sent to Discord yet. ${DISCORD_OWNER_NEEDS[problem ?? 'no-owner']}`);
      const saved = await toHost(task);
      const parsed = Routine.safeParse(saved);
      this.state.choices = [...this.state.choices.filter((choice) => choice.routineId !== routine.id), { routineId: routine.id, botId: routine.botId, places: { [DM]: { key: owner.key } }, mark: markOf(parsed.success ? parsed.data : task) }];
      if (!(await this.persist())) {
        this.state.choices = this.state.choices.filter((choice) => choice.routineId !== routine.id);
        throw new Error(NOT_SAVED);
      }
      if (!standing) this.record({ botId: routine.botId, status: 'result-sending-on', detail: `routine ${routine.id}` });
      return this.withChoice(saved);
    });
  }

  /** The owner deleted the task: its choice goes with it, and so does what still waited to be sent. */
  removed(routineId: string): Promise<void> {
    return this.inOrder(async () => {
      const choice = this.choiceOf(routineId);
      if (choice === undefined) return;
      this.end(choice, 'switched-off');
      await this.persist();
    });
  }

  private choiceOf(routineId: string): Choice | undefined {
    return this.state.choices.find((choice) => choice.routineId === routineId && choice.places[DM] !== undefined);
  }

  private withChoice(entry: unknown): unknown {
    if (typeof entry !== 'object' || entry === null) return entry;
    const { alsoSendTo: _notTheHosts, ...rest } = entry as Record<string, unknown>;
    const choice = typeof rest['id'] === 'string' ? this.choiceOf(rest['id']) : undefined;
    if (choice === undefined) return rest;
    const task = Routine.safeParse(rest);
    if (!task.success || markOf(task.data) !== choice.mark) {
      this.end(choice, 'task-changed');
      void this.persist();
      return rest;
    }
    return { ...rest, alsoSendTo: [DM] };
  }

  /** Ends a choice, and with it whatever of the task's still waits. */
  private end(choice: Choice, why: Reason): void {
    this.state.choices = this.state.choices.filter((other) => other !== choice);
    this.record({ botId: choice.botId, status: 'result-sending-off', detail: `routine ${choice.routineId}; ${why}` });
    for (const entry of this.state.waiting.filter((candidate) => candidate.routineId === choice.routineId)) this.giveUp(entry, why);
  }

  /** Ends what was chosen for an account or a Discord bot that is no longer the owner's. True when something ended. */
  private reconcile(): boolean {
    let owner: DiscordOwner | null;
    try {
      owner = discordOwner(this.deps.settings().integrations.discord);
    } catch {
      return false;
    }
    const gone = this.state.choices.filter((choice) => choice.places[DM] !== undefined && choice.places[DM].key !== owner?.key);
    for (const choice of gone) this.end(choice, 'owner-changed');
    if (this.state.heldBack !== null && this.state.heldBack.key !== owner?.key) this.state.heldBack = null;
    return gone.length > 0;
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
      if (Array.isArray(list)) for (const entry of list as unknown[]) this.withChoice(entry);
      if (this.state.choices.length !== before) this.deps.onChoicesChanged();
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

  /** The bot's connection to Discord is up (again): what waited for it is sent now. */
  onDiscordOnline(): void {
    this.kick();
  }

  // ---- a run that ended -------------------------------------------------------

  /** A scheduled run ended, or was missed. A quiet check-in that found nothing is never reported here (scheduler/engine.ts). */
  onRunFinished(run: RoutineRun): void {
    void this.inOrder(() => this.finished(run)).catch(logFault);
  }

  private async finished(run: RoutineRun): Promise<void> {
    const choice = this.choiceOf(run.routineId);
    if (choice === undefined || this.state.handled.includes(run.id)) return;
    const settings = this.deps.settings();
    const what = whatToSend(run.status, settings.background.paused);
    if (what === null) return;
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
    const problem = discordOwnerProblem(settings.integrations.discord);
    if (problem !== null) return refuse(problem);
    const key = choice.places[DM]?.key ?? '';

    const named = { task: task.name, bot: settings.bots.find((bot) => bot.id === task.botId)?.name ?? 'a bot' };
    const ended = Date.parse(run.finishedAt ?? '');
    const at = Number.isFinite(ended) ? ended : this.now();
    const entry: Waiting = { id: run.id, kind: 'line', routineId: task.id, botId: task.botId, key, at, messages: [], sent: 0, posting: false, characters: 0, cut: false };
    if (what === 'answer') {
      const { text, more } = await this.answerOf(run);
      const { messages, characters, cut } = resultMessages({ ...named, at, text: this.withoutSecrets(text), finished: run.status === 'success', more });
      if (messages.length > 0) Object.assign(entry, { kind: 'result', messages, characters, cut });
      // Finished with nothing to say: nothing is sent. Stopped half way with nothing to say: that is worth a line.
      else if (run.status === 'success') return void (await this.persist());
    }
    if (entry.messages.length === 0) {
      const due = Date.parse(run.scheduledFor);
      const line = resultLine({ ...named, at: what === 'missed' && Number.isFinite(due) ? due : at, line: what === 'answer' ? 'failed' : what });
      Object.assign(entry, { messages: [line], characters: line.length });
    }
    // The choice may have ended while the answer was being read.
    if (this.choiceOf(run.routineId) !== choice) return refuse('switched-off');
    this.state.waiting.push(entry);
    if (this.state.waiting.length > MAX_WAITING) this.holdBack(this.unsent()[0] ?? entry);
    await this.persist();
    this.kick();
  }

  /** What the bot answered: from the run's row where that holds all of it, else from the conversation the run had. */
  private async answerOf(run: RoutineRun): Promise<{ text: string; more: boolean }> {
    const summary = run.summary ?? '';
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

  private withoutSecrets(text: string): string {
    let out = text;
    for (const secret of this.deps.secrets()) if (secret.length >= MIN_SECRET_CHARS && out.includes(secret)) out = out.split(secret).join(AUDIT_REDACTED);
    return out;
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

  private wakeIn(ms: number): void {
    const at = this.now() + ms;
    if (at >= this.wakeAt) return;
    this.wakeAt = at;
    const again = (): void => {
      if (this.wakeAt === at) this.wakeAt = Number.POSITIVE_INFINITY;
      this.kick();
    };
    if (this.deps.later !== undefined) this.deps.later(again, ms);
    // Something that waits to be sent must not keep the app from closing.
    else setTimeout(again, ms).unref();
  }

  private async sendWaiting(): Promise<void> {
    for (;;) {
      // Paused: everything stays where it is, a message half sent included, until the owner resumes (`onSettingsChanged`).
      if (this.paused() !== false) return;
      this.tidy();
      const entry = this.state.waiting[0];
      if (entry === undefined) {
        if (this.state.heldBack !== null) this.wakeIn(Math.max(1000, this.state.heldBack.since + HOUR_MS - this.now()));
        return;
      }
      let online = false;
      try {
        online = await this.deps.online();
      } catch {
        // The agent host is not there, so neither is the connection.
      }
      // `onDiscordOnline` comes back here when it is up.
      if (!online) return;
      // More than the hour has room for (after a long time offline, mostly): the oldest are the ones to miss.
      const unsent = this.unsent();
      if (unsent.length > RESULT_MAX_PER_HOUR - this.state.sentAt.length) {
        this.holdBack(unsent[0] as Waiting);
        await this.persist();
        continue;
      }
      // Ended while the host was asked.
      if (!this.state.waiting.includes(entry)) continue;
      entry.posting = true;
      if (!(await this.persist())) {
        // Without the mark on disk a crash could send it twice. It waits.
        entry.posting = false;
        this.wakeIn(RETRY_MS);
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
      let answer: DiscordResultPosted;
      try {
        answer = await this.deps.post({ ownerUserId: to.userId, content: entry.messages[entry.sent] as string });
      } catch (err) {
        logFault(err);
        answer = { ok: false, why: 'unknown' };
      }
      entry.posting = false;
      if (answer.ok) {
        if (entry.sent === 0 && entry.kind !== 'count') this.state.sentAt.push(this.now());
        entry.sent += 1;
        // Ended by the owner while it was on its way: `giveUp` has said so already.
        if (entry.sent === entry.messages.length && this.state.waiting.includes(entry)) this.done(entry);
      } else if (answer.why !== 'later') this.giveUp(entry, answer.why === 'refused' ? 'refused-by-discord' : 'may-not-have-arrived');
      await this.persist();
      if (!answer.ok && answer.why === 'later') {
        this.wakeIn(RETRY_MS);
        return;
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
  private recipient(entry: Waiting): DiscordOwner | 'not-connected' | null {
    const discord = this.deps.settings().integrations.discord;
    const owner = discordOwner(discord);
    if (!this.state.waiting.includes(entry) || owner === null || owner.key !== entry.key) return null;
    if (entry.kind !== 'count' && this.choiceOf(entry.routineId ?? '') === undefined) return null;
    return discordOwnerProblem(discord) === null ? owner : 'not-connected';
  }

  /** Results of which nothing has been posted yet, oldest first: the ones the hour's limit is for. */
  private unsent(): Waiting[] {
    return this.state.waiting.filter((entry) => entry.kind !== 'count' && entry.sent === 0 && !entry.posting);
  }

  /** Lets go of what is a day old, and turns what was held back in the last hour into the one line that counts it. */
  private tidy(): void {
    const now = this.now();
    this.state.sentAt = this.state.sentAt.filter((at) => at > now - HOUR_MS);
    // The count is for an owner who is still sent results. Once no task sends any, there is nothing to say.
    if (this.state.choices.length === 0) this.state.heldBack = null;
    const held = this.state.heldBack;
    if (held !== null && held.since + HOUR_MS <= now) {
      this.state.heldBack = null;
      const line = RESULT_WORDS.heldBack(held.count);
      // Not between two messages of one result.
      this.state.waiting.splice((this.state.waiting[0]?.sent ?? 0) > 0 ? 1 : 0, 0, { id: `held-${held.since}`, kind: 'count', key: held.key, at: held.since, messages: [line], sent: 0, posting: false, characters: line.length, cut: false });
    }
    for (const entry of this.state.waiting.filter((candidate) => candidate.at <= now - RESULT_KEEP_MS)) this.giveUp(entry, 'too-old');
  }

  private holdBack(entry: Waiting): void {
    const held = this.state.heldBack;
    this.state.heldBack = held === null || held.key !== entry.key ? { count: 1, since: this.now(), key: entry.key } : { ...held, count: held.count + 1 };
    this.giveUp(entry, 'held-back');
  }

  private done(entry: Waiting): void {
    this.state.waiting = this.state.waiting.filter((other) => other !== entry);
    if (entry.kind === 'count') return;
    this.record({
      ...(entry.botId !== undefined ? { botId: entry.botId } : {}),
      runId: entry.id,
      status: 'result-sent',
      detail: `routine ${entry.routineId ?? ''}; ${entry.characters} characters in ${entry.messages.length} message${entry.messages.length === 1 ? '' : 's'}${entry.cut ? '; cut' : ''}`,
    });
  }

  /** Takes an entry out for good. The result is in the app, as it always is. */
  private giveUp(entry: Waiting, why: Reason): void {
    this.state.waiting = this.state.waiting.filter((other) => other !== entry);
    if (entry.kind === 'count' || entry.routineId === undefined) return;
    this.notSent({ runId: entry.id, routineId: entry.routineId, why, ...(entry.sent > 0 ? { part: `${entry.sent} of ${entry.messages.length}` } : {}), ...(entry.botId !== undefined ? { botId: entry.botId } : {}) });
  }

  private notSent(what: { runId: string; routineId: string; why: Reason; part?: string; botId?: string }): void {
    this.record({
      ...(what.botId !== undefined ? { botId: what.botId } : {}),
      runId: what.runId,
      status: 'result-not-sent',
      detail: `routine ${what.routineId}; ${what.why}${what.part !== undefined ? `; ${what.part} messages were sent` : ''}`,
    });
  }

  /** One line of the activity log: which task, when, how long. Never a word of the text, and not the task's name. */
  private record(entry: Pick<AuditInput, 'botId' | 'status' | 'detail' | 'runId'>): void {
    const { runId, ...rest } = entry;
    void this.deps.audit.append({ kind: 'schedule', action: 'send-result', ...rest, ...(runId !== undefined ? { runId: runId.slice(0, 96) } : {}) }).catch(logFault);
  }

  // ---- keeping it ---------------------------------------------------------------

  /** Writes everything as it is when this write's turn comes. False when it could not be written. */
  private persist(): Promise<boolean> {
    const written = this.writes.then(async () => {
      try {
        await writeFileAtomic(this.deps.file, `${JSON.stringify(this.state)}\n`);
        return true;
      } catch (err) {
        logFault(err);
        return false;
      }
    });
    this.writes = written;
    return written;
  }

  private inOrder<T>(task: () => Promise<T>): Promise<T> {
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

/** Only the error's name: a message could echo what it was handling. */
function logFault(err: unknown): void {
  console.error('[results]', err instanceof Error ? err.name : typeof err);
}
