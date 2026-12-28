import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { ApprovalChoice, ApprovalItem, ApprovalRequestInput } from '../../shared/approvals';
import { DEFAULT_BOT_ID } from '../../shared/bots';
import type { AuditInput } from '../../shared/audit';
import {
  DISCORD_APPROVAL_CODE_BYTES,
  DISCORD_APPROVAL_MAX_OPEN,
  DISCORD_APPROVAL_MAX_PER_HOUR,
  DISCORD_APPROVAL_OTHERS_MAX_OPEN,
  DISCORD_APPROVAL_OTHERS_MAX_PER_HOUR,
  OWNER_DM_WAITS_PER_TURN,
} from '../../shared/discordApprovals';
import type { DiscordApprovalAnswer, DiscordApprovalButton, DiscordApprovalEdit, DiscordApprovalPosted, DiscordApprovalVerdict, NotPosted } from '../../shared/discordApprovals';
import type { OwnerPlace } from '../../shared/ownerPlaces';
import { isMessagingSession, sessionKindOfId } from '../../shared/sessions';
import type { Settings } from '../../shared/settings';
import type { AuditLog } from '../audit/auditLog';
import type { DmStyle } from './dmStyle';
import type { AnswerOrigin, Settled } from './inbox';
import { QuietTime } from './quietTime';
import { BUTTON_LABELS, REQUEST_WORDS, approvalMessage, fromOthers, queuedApprovedWords, withOutcome } from './requestWords';

/**
 * Answering a bot's request from the owner's own direct messages on a messaging service. There are two of these,
 * one for Discord (discordApprovals.ts) and one for Telegram (telegramApprovals.ts); an `ApprovalPlace` says what is
 * different about each. They share nothing while they run: each has its own switch, queue, limits and messages, so
 * one that is slow or fails keeps nothing from the other.
 *
 * When a request of a bot starts waiting for a person, or is left for later by a run with nobody present, and the
 * owner switched "Send approval requests from all my bots" on for this service, this writes a short form of the
 * request (requestWords.ts) and has the agent host post it, with buttons, into the direct-message
 * conversation with the one account the owner marked as themselves. A request that is being waited on offers
 * what the app's card offers; one that was left for later offers "Approve" and "Decline", and an answer does
 * what the same answer on the Approvals page does. It is also what the inbox asks before it waits on a turn
 * that answers the owner's own direct messages (`mayWait`). A pressed button comes back through the host as a bare report: this account, this channel, this
 * message, this button. Everything that decides is here, in the main process:
 *
 * - the switch, the bot and the owner's account are read from this process's own settings at that moment;
 * - the press must come from that account, in a direct message with it, on the very message this process had
 *   posted for that request;
 * - it must carry the request's single-use code. The code is made here from the system's random source, is
 *   kept in memory only, is compared in constant time, and is dropped the moment the request is answered or
 *   ends, wherever that happens. It is never written to a file, a log or the activity record, and it is not
 *   part of anything the page or a model is given;
 * - the answer must be one this process itself offered for that request;
 * - and then the answer goes through the inbox's ordinary `decide`, marked with where it was given, so the record
 *   is written first and every rule about what an answer may cover holds as it does for the window. The first
 *   answer wins, wherever it comes from: the inbox then says that the request ended, and the message on the other
 *   service loses its buttons.
 *
 * What is taken on trust: the agent host holds the connection, so which account pressed is the host's
 * word. The code limits what a host that lies could do: it can only answer a request this process chose to put
 * there, and only with an answer that was offered there. Nothing a person types there, nothing a
 * model writes and nothing a tool returns reaches this file: there is one way in, `press`, and the only thing
 * that calls it is the supervisor's handler for the host's report of a pressed button.
 *
 * A message that could not be posted leaves its request waiting in the app, as it would without this. What is done
 * then depends on why (`notPosted`): one that may have arrived all the same is never sent again and counts for the
 * hour; one that was put off is made again when the time is over that the service asked for; one that was refused is
 * not tried again until the owner's settings for this change.
 *
 * Nothing here survives a restart. After one, an old button is answered "This request has to be answered in
 * waivebot" and its message loses its buttons.
 */

/** A button as this class makes it. `data` is what comes back when it is pressed. */
export interface OfferedButton {
  label: string;
  style: DiscordApprovalButton['style'];
  data: string;
}

/** A pressed button, read from the host's report. */
export interface Pressed {
  userId: string;
  channelId: string;
  messageId: string;
  /** Pressed in a direct message with that account, and not where other people are. */
  direct: boolean;
  /** What the button says it is. Null for one that is not this feature's. Without `approvalId` the request is found by the code. */
  named: { answer: DiscordApprovalAnswer; code: string; approvalId?: string } | null;
}

/** The inbox as the two places are given it. */
export interface AnswerableInbox extends ReturnType<OwnerApprovalsDeps['inbox']> {
  decide(id: string, choice: ApprovalChoice, origin: AnswerOrigin): Promise<boolean>;
}

/** What is different from one service to the other. */
export interface ApprovalPlace {
  /** Where an answer from here is said to come from, and how a conversation there is named (`discord-<channel>`). */
  id: Exclude<AnswerOrigin, 'app'>;
  /** Who the owner is there. */
  who: OwnerPlace;
  /** How a message is written there. */
  style: DmStyle;
  /** The owner's switch, the account they marked, the bot that answers there and the one that answers that account. Undefined bot: the default one. */
  settings(settings: Settings): { on: boolean; ownerUserId: string | undefined; botId: string | undefined; ownerBotId: string | undefined; botName: string | undefined };
  /** The direct-message channel with this account, where it is known before a message was posted there. */
  channelOf(ownerUserId: string): string | null;
  /** What a button carries. */
  data(answer: DiscordApprovalAnswer, approvalId: string, code: string): string;
  /** The host's report in the words of this class; null when it does not read as one. */
  read(raw: unknown): Pressed | null;
}

export interface OwnerApprovalsDeps {
  settings(): Settings;
  audit: Pick<AuditLog, 'append'>;
  /** The inbox, asked for when needed: it is made after this and listens to it. */
  inbox(): { list(): ApprovalItem[]; grants(): { scope: string; payloadHash?: string }[] };
  /** Gives the inbox an answer, marked with where it came from. The mark is written where the place is described, and nowhere here. */
  decide(id: string, choice: ApprovalChoice): Promise<boolean>;
  /** Has the agent host post one message into the direct messages of one account. Rejecting counts as "it may have been posted". */
  post(message: { ownerUserId: string; content: string; buttons: OfferedButton[] }): Promise<DiscordApprovalPosted>;
  /** Has the agent host take the buttons off one of the bot's messages. False or rejecting counts as not done. */
  edit(edit: DiscordApprovalEdit): Promise<boolean>;
  /** The system's random source; tests leave it alone. */
  randomBytes?(size: number): Buffer;
  /**
   * A background task ran once and ended when it had to ask; a yes to what it asked is only worth something if
   * the task then runs again. The Approvals page starts it again after such a yes, and this is the same step
   * for a yes given here: 'more-waiting' while other requests of that task still wait (nothing is
   * started), 'failed' when it could not be started. Absent: nothing is started.
   */
  restartTask?(item: ApprovalItem): Promise<'started' | 'more-waiting' | 'failed'>;
  /**
   * A request that is being waited on was said to come from the owner's own direct messages here, and does not. It is
   * answered in the app only: whoever else shows it takes its message back (`withdraw`).
   */
  onNotTheOwners?(approvalId: string): void;
  /** Epoch milliseconds; tests move it. */
  now?(): number;
  /** Calls `fn` once after `ms`; the app's own timer unless a test supplies one. */
  later?(fn: () => void, ms: number): void;
}

/** One request that has (or is getting) a message with buttons. */
interface Sent {
  approvalId: string;
  botId: string;
  /** The account the message was sent to. An owner marked later is not this one. */
  ownerUserId: string;
  /** What the owner's settings said this was switched on for when the message was made (`targetKey`). */
  key: string;
  /** The single-use code as it stands in the buttons. Null once used, or once the request ended. */
  code: string | null;
  /** The code's hash, by which a button that names no request finds it. Kept after the code is gone, to know a second press. */
  codeHash: string;
  answers: ReadonlySet<DiscordApprovalAnswer>;
  content: string;
  /** Where the message is. Null until the host has said it was posted. */
  place: { channelId: string; messageId: string } | null;
  /** Nobody could say whether the message was posted. It is not sent again, and one that is there all the same answers nothing. */
  uncertain: boolean;
  /** The answer that was taken from here, if one was. */
  taken: DiscordApprovalAnswer | null;
  /** The line that says how the request ended, once it has. */
  ended: string | null;
  /** Whether a run was waiting on the request, or it had been left for later, and what it is: for the words it ends with. */
  item: Pick<ApprovalItem, 'state' | 'kind' | 'action' | 'sessionId'>;
  /** Set while a press is being decided for a background task's request: its last line waits for the restart. */
  restarting: boolean;
  /** Set in motion by other people (left for later by a turn that answered somebody on a platform): counted against their smaller allowance. */
  others: boolean;
  /** For a message that waited: the action's hash and rule key, to tell from the agent host's own record what became of it after an allow. */
  payloadHash: string;
  ruleKey: string;
}

/** How long after an allow the app listens for what became of a message that was waiting. */
const SEND_WATCH_MS = 15 * 60 * 1000;
/** How many turns' counts of waited requests are kept. */
const MAX_TURNS_COUNTED = 200;

const HOUR_MS = 60 * 60 * 1000;
/** When a message that was put off is made again, where the service named no time. */
const RETRY_MS = 60 * 1000;
/** The shortest time a look again is asked for. */
const MIN_LOOK_MS = 1000;

/** How many ended requests are remembered, so that a second press on one is not mistaken for a button from before a restart. */
const MAX_REMEMBERED = 200;
/** How many requests can have a refused press written to the activity log. One line each; beyond this, none. */
const MAX_RECORDED = 2000;

const BUTTON_STYLES: Record<DiscordApprovalAnswer, DiscordApprovalButton['style']> = { once: 'success', always: 'secondary', task: 'secondary', deny: 'danger' };

const CHOICES: Record<DiscordApprovalAnswer, ApprovalChoice> = {
  once: { decision: 'allow', scope: 'allow-once' },
  always: { decision: 'allow', scope: 'always-allow' },
  task: { decision: 'allow', scope: 'allow-for-task' },
  deny: { decision: 'deny' },
};

const hashOf = (code: string): string => createHash('sha256').update(code, 'utf8').digest('hex');

/** Equal or not, in a time that does not depend on where two texts first differ, or on their lengths. */
function sameCode(given: string, expected: string): boolean {
  const a = createHash('sha256').update(given, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}

export class OwnerApprovals {
  /** Requests with a message that can still be answered, or one on its way. At most DISCORD_APPROVAL_MAX_OPEN. */
  private readonly open = new Map<string, Sent>();
  /** Requests that ended, newest last: a press on one of them is a second press, and its message can be put right again. */
  private readonly ended = new Map<string, Sent>();
  /** Waiting requests beyond the limit, oldest first. They are counted in one message and get their own when there is room. */
  private readonly over: string[] = [];
  /** The message that counts them. Without a place: one that may have arrived or was refused, so there is nothing to bring up to date and no second one is sent. */
  private note: { place: { channelId: string; messageId: string } | null; count: number } | null = null;
  /** Requests the service would not take a message for. Not tried again until what this is switched on for changes. */
  private readonly refused = new Set<string>();
  /** Requests for which a refused press is already in the activity log ('' stands for every request that is not open). */
  private readonly recorded = new Set<string>();
  /** One call to the service at a time, in the order they were asked for. */
  private queue: Promise<unknown> = Promise.resolve();
  /** When each approval message of the last hour was posted, oldest first, and whether other people set it in motion. */
  private readonly made: { at: number; others: boolean }[] = [];
  /** How many requests of each turn in the owner's direct messages have been waited on, by the turn's run id. */
  private readonly waits = new Map<string, number>();
  /** Messages that waited and were allowed from here, by the hash of what was allowed, until the app knows whether they went out. */
  private readonly watched = new Map<string, { sent: Sent; since: number }>();
  private retrying = false;
  /** Set when the service asks for a wait. */
  private readonly quiet = new QuietTime(() => this.now());
  /** The time a look at everything that waits was asked for (`lookAgain`). */
  private lookAt: number | null = null;
  /** Goes up whenever what this was switched on for changes. */
  private changes = 0;
  /** What the switch was given for when something was last sent or counted (`target().key`); null while it is off. */
  private keyInForce: string | null = null;
  /** The direct-message channel with the owner, once the service has named it for a message that was posted. */
  private ownerChannel: { ownerUserId: string; channelId: string } | null = null;

  constructor(
    private readonly place: ApprovalPlace,
    private readonly deps: OwnerApprovalsDeps,
  ) {}

  /** Only the error's name: a message could echo what it was handling. */
  private readonly logFault = (err: unknown): void => {
    console.error(`[approvals] ${this.place.id}`, err instanceof Error ? err.name : typeof err);
  };

  /**
   * The owner's account and the bot this is switched on for, from the settings as they are now; null while it
   * is off. The mark "this is me" counts only on somebody who is still on the approved list, as everywhere.
   */
  private target(): { ownerUserId: string; carrierBotId: string; carrierName: string; ownerBotId: string; key: string; bots: ReadonlySet<string> } | null {
    let settings: Settings;
    try {
      settings = this.deps.settings();
    } catch {
      return null;
    }
    const here = this.place.settings(settings);
    const marked = this.place.who.owner(settings.integrations);
    if (!here.on || this.place.who.problem(settings.integrations) !== null || marked === null) return null;
    // "Pause all bots": nothing is sent there and nothing is answered from there until the owner resumes.
    if (settings.background.paused) return null;
    // The bot the owner put on this service. Requests of every bot of the app arrive through its connection: it
    // carries them, and the message says so when it is another bot that asks.
    const carrierBotId = here.botId ?? DEFAULT_BOT_ID;
    // The bot that answers the owner's own direct messages there: the one named for that person, else the platform's.
    const ownerBotId = here.ownerBotId ?? carrierBotId;
    // What the switch was given for: this account, through this bot there. A message is good only while
    // both are as they were when the message was made.
    const carrierName = settings.bots.find((bot) => bot.id === carrierBotId)?.name ?? here.botName ?? 'your bot';
    return { ownerUserId: marked.userId, carrierBotId, carrierName, ownerBotId, key: marked.key, bots: new Set(settings.bots.map((bot) => bot.id)) };
  }

  /**
   * The owner's settings changed. If what this is switched on for is no longer what an open message was made
   * for (switched off, the owner mark moved or its account no longer approved, another bot connected there),
   * or the bot that asked was removed, that message's code is dropped now, before anything else, and the
   * message is edited to say that the request has to be answered in the app. Switching back on revives
   * nothing: a withdrawn message stays withdrawn, and its request waits in the app.
   */
  onSettingsChanged(): void {
    const target = this.target();
    const key = target?.key ?? null;
    for (const sent of [...this.open.values()]) {
      // A request of a bot that no longer exists is nobody's to answer here.
      if (sent.key === key && target?.bots.has(sent.botId) === true) continue;
      this.takeBack(sent);
    }
    const changed = this.keyInForce !== null && this.keyInForce !== key;
    this.keyInForce = key;
    if (changed) {
      this.changes += 1;
      this.refused.clear();
      // What was only counted was counted for the settings as they were.
      this.over.length = 0;
      const place = this.note?.place ?? null;
      this.note = null;
      if (place !== null) this.enqueue(() => this.restNote(place));
    }
  }

  /** The last words of the message that counts, once it counts nothing any more for whoever has it. */
  private restNote(place: { channelId: string; messageId: string }): Promise<unknown> {
    return this.deps.edit({ ...place, content: REQUEST_WORDS.restInApp }).catch(this.logFault);
  }

  /** Nothing here answers this request any more: its code is dropped, and its message says that the app is where to answer. */
  private takeBack(sent: Sent): void {
    sent.code = null;
    sent.ended = REQUEST_WORDS.answerInApp;
    if (this.open.get(sent.approvalId) === sent) this.open.delete(sent.approvalId);
    this.remember(sent);
    if (sent.place !== null) this.enqueue(() => this.finish(sent));
  }

  /** Another place found out that this request is to be answered in the app only (`onNotTheOwners`). */
  withdraw(approvalId: string): void {
    const sent = this.open.get(approvalId);
    if (sent !== undefined) this.takeBack(sent);
    const at = this.over.indexOf(approvalId);
    if (at !== -1) {
      this.over.splice(at, 1);
      this.enqueue(() => this.syncNote());
    }
  }

  private remember(sent: Sent): void {
    this.ended.set(sent.approvalId, sent);
    if (this.ended.size > MAX_REMEMBERED) {
      const oldest = this.ended.keys().next();
      if (oldest.done !== true) this.ended.delete(oldest.value);
    }
  }

  /**
   * A request has started waiting for a person (the inbox's `onWaiting`). A request of any bot of this app is
   * sent, through the one connection the app has to this service; the message names the bot that asks. A request the
   * owner started in the app's own window is not sent.
   */
  onWaiting(item: ApprovalItem): void {
    // A request of a turn in the owner's own direct messages that is being waited on: counted for that turn (`mayWait`).
    if (item.state === 'pending' && isMessagingSession(item.sessionId)) {
      this.waits.set(item.runId, (this.waits.get(item.runId) ?? 0) + 1);
      if (this.waits.size > MAX_TURNS_COUNTED) {
        const oldest = this.waits.keys().next();
        if (oldest.done !== true) this.waits.delete(oldest.value);
      }
    }
    this.consider(item);
  }

  /**
   * A request was left for later by a run with nobody present (the inbox's `onQueued`): a scheduled or
   * mail-started task, a background task, a turn that answers other people on a messaging platform. It is sent
   * like a waiting one, with "Approve" and "Decline" only, and an answer does what the same answer on the
   * Approvals page does.
   */
  onQueued(item: ApprovalItem): void {
    this.consider(item);
  }

  /**
   * Whether a turn on a messaging platform that says the owner is at the other end may be waited on (the
   * inbox's `ownerAtMessaging`). What this process can see for itself: answering from this service is switched on,
   * the request is that bot's, and the conversation is one on this service; and that it is the owner's
   * direct-message channel, where that is known (`channelOf`, or a message was posted there before). That the turn
   * really answers the owner is the agent host's word, as is everything else about who wrote what there.
   * A host that says so falsely gains a request that waits, in a conversation judged by the stricter rules for
   * messaging: no more than it has from a request of the app's own chat, which waits as well.
   */
  mayWait(request: ApprovalRequestInput): boolean {
    const target = this.target();
    // Only the bot that answers the owner's own direct messages there: no other bot's turn is the owner's.
    if (target === null || request.botId !== target.ownerBotId || !target.bots.has(request.botId)) return false;
    const id = request.sessionId;
    if (id === undefined || !id.startsWith(`${this.place.id}-`)) return false;
    // One turn is waited on a few times and no more: a turn that asks again and again is not kept going for ever.
    if ((this.waits.get(request.runId) ?? 0) >= OWNER_DM_WAITS_PER_TURN) return false;
    const known = this.place.channelOf(target.ownerUserId) ?? (this.ownerChannel?.ownerUserId === target.ownerUserId ? this.ownerChannel.channelId : null);
    return known === null || id === `${this.place.id}-${known}`;
  }

  private consider(item: ApprovalItem): void {
    const target = this.target();
    // Any bot of this app, as long as it still exists: the request arrives through the one connection the app has.
    if (target === null || (item.state !== 'pending' && item.state !== 'queued') || !target.bots.has(item.botId)) return;
    // Not a bot asking in a conversation: the owner started this themselves in the app's window (a draft sent from
    // the Mail page, an entry made on the calendar page) or the app raised it for them. They are at the app and
    // are answered there. Such a request is known by having no conversation, the same sign learned trust goes by
    // (learnedGate.ts). The agent host writes that field, and the main process cannot check it; the only thing a
    // host gains by leaving it out is that the request is not sent and waits in the app.
    if (this.open.has(item.id) || this.ended.has(item.id) || this.over.includes(item.id)) return;
    this.keyInForce = target.key;
    this.followUp(item);
    // Not a bot asking in a conversation (see above): looked at for what it says about an allowed message, and no further.
    if (item.sessionId === undefined) return;
    // The service asked to be left alone: what waits then is looked at when that is over (`lookAgain`), and not before.
    if (this.refused.has(item.id) || this.quiet.left(target.key) > 0) return;
    if (!this.room(fromOthers(item))) {
      this.over.push(item.id);
      this.enqueue(() => this.syncNote());
      return;
    }
    this.send(item, target);
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /**
   * Whether one more approval message may be made now. Two limits, each with a part that requests set in motion
   * by other people may use: fewer than five open, of which two for them; fewer than twenty posted in the last
   * hour, of which five for them. A message counts toward the hour once it was posted, or may have been (one that is
   * on its way counts meanwhile; one that was certainly not posted does not). Where the hour is what stands in the way, the
   * counted requests are looked at again when the message that holds the place is an hour old.
   */
  private room(others: boolean): boolean {
    const now = this.now();
    while (this.made.length > 0 && (this.made[0]?.at ?? 0) <= now - HOUR_MS) this.made.shift();
    const open = [...this.open.values()];
    if (open.length >= DISCORD_APPROVAL_MAX_OPEN) return false;
    if (others && open.filter((sent) => sent.others).length >= DISCORD_APPROVAL_OTHERS_MAX_OPEN) return false;
    const onTheWay = open.filter((sent) => sent.place === null);
    const hourAll = this.made.length + onTheWay.length >= DISCORD_APPROVAL_MAX_PER_HOUR;
    const hourOthers = others && this.made.filter((entry) => entry.others).length + onTheWay.filter((sent) => sent.others).length >= DISCORD_APPROVAL_OTHERS_MAX_PER_HOUR;
    if (!hourAll && !hourOthers) return true;
    if (!this.retrying) {
      this.retrying = true;
      const again = (): void => {
        this.retrying = false;
        this.enqueue(() => this.fillUp());
      };
      const holds = hourAll ? this.made[0] : this.made.find((entry) => entry.others);
      this.after(again, (holds?.at ?? now) + HOUR_MS - now);
    }
    return false;
  }

  private after(run: () => void, ms: number): void {
    const wait = Math.max(MIN_LOOK_MS, ms);
    if (this.deps.later !== undefined) this.deps.later(run, wait);
    // A request that waits for its message must not keep the app from closing.
    else setTimeout(run, wait).unref();
  }

  /** Has everything that waits looked at again after `ms`. One that is asked for already and comes sooner will do. */
  private lookAgain(ms: number): void {
    const now = this.now();
    const at = now + Math.max(MIN_LOOK_MS, ms);
    if (this.lookAt !== null && this.lookAt > now && this.lookAt <= at) return;
    this.lookAt = at;
    this.after(() => {
      if (this.lookAt === at) this.lookAt = null;
      const key = this.target()?.key;
      const quiet = key === undefined ? 0 : this.quiet.left(key);
      if (quiet > 0) return this.lookAgain(quiet);
      this.onOnline();
      this.enqueue(() => this.fillUp());
    }, ms);
  }

  /** The service, or the host, said "not now". */
  private putOff(key: string, waitMs: number | undefined): void {
    if (waitMs !== undefined) this.quiet.ask(key, waitMs);
    this.lookAgain(waitMs ?? RETRY_MS);
  }

  /** What is done about a request whose message is not known to have been posted. It waits in the app in any case. */
  private notPosted(sent: Sent, { why, waitMs }: NotPosted): void {
    sent.code = null;
    if (this.open.get(sent.approvalId) === sent) this.open.delete(sent.approvalId);
    if (why === 'later') return this.putOff(sent.key, waitMs);
    if (why === 'refused') {
      if (sent.ended === null) this.refused.add(sent.approvalId);
      return;
    }
    // It may be there, with buttons. It counts as sent, is not sent a second time, and answers nothing.
    this.made.push({ at: this.now(), others: sent.others });
    sent.uncertain = true;
    if (sent.ended !== null) return;
    sent.ended = REQUEST_WORDS.answerInApp;
    this.remember(sent);
  }

  /**
   * What became of a message that was waiting and was allowed from here, told from what the agent host
   * writes to the activity log: sent, or not accepted by the mail service. The message's last line is then
   * written from that, not from what the allow was meant to do.
   */
  onHostRecord(entry: AuditInput): void {
    if (entry.kind !== 'mail' || entry.payloadHash === undefined) return;
    const watched = this.watched.get(entry.payloadHash);
    if (watched === undefined || (entry.status !== 'sent' && entry.status !== 'send-failed')) return;
    this.watched.delete(entry.payloadHash);
    this.conclude(watched.sent, entry.status === 'sent' ? REQUEST_WORDS.approvedSent : REQUEST_WORDS.approvedNotSent);
  }

  /**
   * The other thing that can become of such a message: its draft was changed after it was left waiting. The
   * host then asks about the changed message, which has another hash, the permission that was just given is not
   * used, and the new request waits in the app. Seen here as a request to send that the app itself raised for
   * a draft (it has no conversation), for the same bot and mailbox, while the permission is still unused.
   */
  private followUp(item: ApprovalItem): void {
    if (this.watched.size === 0) return;
    const now = this.now();
    for (const [hash, watched] of [...this.watched]) if (watched.since <= now - SEND_WATCH_MS) this.watched.delete(hash);
    if (item.state !== 'queued' || item.kind !== 'mail-send' || item.sessionId !== undefined) return;
    let unused: Set<string | undefined>;
    try {
      unused = new Set(this.deps.inbox().grants().filter((grant) => grant.scope === 'next-run').map((grant) => grant.payloadHash));
    } catch {
      return;
    }
    for (const [hash, watched] of [...this.watched]) {
      if (watched.sent.botId !== item.botId || watched.sent.ruleKey !== item.ruleKey || hash === item.payloadHash || !unused.has(hash)) continue;
      this.watched.delete(hash);
      this.conclude(watched.sent, REQUEST_WORDS.approvedChanged);
    }
  }

  /** Writes a message's last line again, now that more is known. */
  private conclude(sent: Sent, words: string): void {
    sent.ended = words;
    if (sent.place !== null) this.enqueue(() => this.finish(sent));
  }

  /**
   * The bot's connection to the service is up (again). What waits in the inbox and has no message is looked at as
   * if it had just been asked: a request left for later that outlived a restart, and one that was asked while
   * the bot was offline. Within the same limits, and never a request whose message was withdrawn.
   */
  onOnline(): void {
    if (this.target() === null) return;
    let items: ApprovalItem[];
    try {
      items = this.deps.inbox().list();
    } catch {
      return;
    }
    for (const item of items) this.consider(item);
  }

  /** A request left the inbox (the inbox's `onSettled`): its code is dropped now, and its message is brought up to date. */
  onSettled(item: ApprovalItem, how: Settled): void {
    this.refused.delete(item.id);
    // Taken back by the bot's own turn, because the owner chose another level: it is asked again, and that is one wait.
    const waited = this.waits.get(item.runId) ?? 0;
    if (how.outcome === 'cancelled' && item.state === 'pending' && isMessagingSession(item.sessionId) && waited > 0) this.waits.set(item.runId, waited - 1);
    const sent = this.open.get(item.id);
    if (sent === undefined) {
      const at = this.over.indexOf(item.id);
      if (at === -1) return;
      this.over.splice(at, 1);
      this.enqueue(() => this.syncNote());
      return;
    }
    sent.code = null;
    sent.ended = outcomeWords(this.place.id, how, sent);
    this.open.delete(item.id);
    this.remember(sent);
    // A message still on its way is finished by the step that posts it. One whose task is about to be started
    // again gets its last line when that is known (`press`).
    if (sent.place !== null && !sent.restarting) this.enqueue(() => this.finish(sent));
    this.enqueue(() => this.fillUp());
  }

  /**
   * A button was pressed, as the agent host reports it. Returns what to tell the presser; whatever it returns,
   * nothing has changed unless every check passed and the inbox took the answer.
   */
  async press(raw: unknown): Promise<DiscordApprovalVerdict> {
    const press = this.place.read(raw);
    if (press === null) return 'ignored';
    const { named } = press;
    const { sent, before } = this.requestOf(press);

    let owner: string | undefined;
    try {
      owner = this.place.settings(this.deps.settings()).ownerUserId;
    } catch {
      owner = undefined;
    }
    // Who: the account the owner marked as themselves, as the settings say now. Anybody else is told so and nothing more.
    if (owner === undefined || press.userId !== owner) return this.refuse(sent, 'pressed by another account', 'not-yours');
    // Where: a direct message. A press where other people are is never an answer, whoever made it.
    if (!press.direct) return this.refuse(sent, 'not pressed in a direct message', 'ignored');
    const target = this.target();
    if (target === null) {
      // Switched off since the message was sent: it is answered in the app, and the buttons go.
      this.tidy(press);
      return this.refuse(sent, `approvals on ${this.place.style.name} are switched off`, 'in-app');
    }
    if (named === null) return this.refuse(undefined, 'not a button of this app', 'ignored');
    if (sent === undefined) {
      if (before?.uncertain === true) {
        // It was not known to have arrived, and here it is. Nothing was kept to answer it with.
        this.tidyStale(press);
        return this.refuse(undefined, 'a button of a message that was not known to have arrived', 'in-app');
      }
      if (before !== undefined) {
        // A second press: the request is already answered. Its message is put right again in case that did not arrive.
        if (before.place !== null && press.channelId === before.place.channelId && press.messageId === before.place.messageId) this.enqueue(() => this.finish(before));
        return this.refuse(undefined, 'pressed again after the request had ended', 'ignored');
      }
      // Not a request this run of the app put there: a button from before a restart, as a rule. Its message
      // loses its buttons, unless it is the message of a request that can still be answered there: a button that
      // names another request must not cost that one its buttons.
      this.tidyStale(press);
      return this.refuse(undefined, 'a button of a request that is not open here', 'in-app');
    }
    if (sent.ownerUserId !== press.userId) return this.refuse(sent, 'sent to another account', 'ignored');
    if (sent.key !== target.key) return this.refuse(sent, 'the settings this was sent under have changed', 'ignored');
    // Whose request it is no longer decides anything here (any bot's is sent); that its bot still exists does.
    if (!target.bots.has(sent.botId)) return this.refuse(sent, 'the bot that asked was removed', 'ignored');
    if (sent.place === null || press.channelId !== sent.place.channelId || press.messageId !== sent.place.messageId) {
      // An older message for the same request (it was sent again after a restart): its buttons answer nothing, and go.
      this.tidyStale(press);
      return this.refuse(sent, 'not pressed on the message that was sent', 'ignored');
    }
    if (sent.code === null) return this.refuse(sent, 'the code was used already', 'ignored');
    if (!sameCode(named.code, sent.code)) return this.refuse(sent, 'wrong code', 'ignored');
    if (!sent.answers.has(named.answer)) return this.refuse(sent, 'an answer that was not offered', 'ignored');

    // Single use: gone before anything is decided, so nothing that arrives meanwhile can use it a second time.
    sent.code = null;
    sent.taken = named.answer;
    // A background task's request that was left for later: allowing it also starts the task again, as the
    // Approvals page does. Looked up before the answer is given, while the request is still in the list.
    const again =
      named.answer !== 'deny' && sent.item.state === 'queued' && sent.item.sessionId !== undefined && sessionKindOfId(sent.item.sessionId) === 'background' && this.deps.restartTask !== undefined
        ? (this.deps
            .inbox()
            .list()
            .find((entry) => entry.id === sent.approvalId) ?? null)
        : null;
    sent.restarting = again !== null;
    let taken = false;
    try {
      taken = await this.deps.decide(sent.approvalId, CHOICES[named.answer]);
    } catch (err) {
      this.logFault(err);
    }
    if (again !== null) {
      let restarted: 'started' | 'more-waiting' | 'failed' = 'failed';
      if (taken) {
        try {
          restarted = (await this.deps.restartTask?.(again)) ?? 'failed';
        } catch (err) {
          this.logFault(err);
        }
        sent.ended = queuedApprovedWords(sent.item, restarted);
      }
      sent.restarting = false;
      if (sent.ended !== null && sent.place !== null) this.enqueue(() => this.finish(sent));
    }
    if (!taken) {
      sent.taken = null;
      // The request ended in that same moment (answered in the app, expired, withdrawn): its message says so.
      return this.refuse(sent, 'the request was no longer waiting', 'ignored');
    }
    // A message that was waiting: its last line says "Approved" for now, and what became of it once that is known.
    if (named.answer !== 'deny' && sent.item.state === 'queued' && sent.item.kind === 'mail-send') {
      this.watched.set(sent.payloadHash, { sent, since: this.now() });
      if (this.watched.size > 50) {
        const oldest = this.watched.keys().next();
        if (oldest.done !== true) this.watched.delete(oldest.value);
      }
    }
    return 'accepted';
  }

  /** Resolves when no call to the service asked for so far is still under way. For closing down, and for tests. */
  async settled(): Promise<void> {
    for (;;) {
      const seen = this.queue;
      await seen;
      if (seen === this.queue) return;
    }
  }

  private send(item: ApprovalItem, target: { ownerUserId: string; carrierBotId: string; carrierName: string; key: string }): void {
    const { ownerUserId } = target;
    const message = approvalMessage(this.place.style, item, item.botId !== target.carrierBotId ? { carrierName: target.carrierName } : {});
    const code = (this.deps.randomBytes ?? randomBytes)(DISCORD_APPROVAL_CODE_BYTES).toString('base64url');
    const sent: Sent = {
      approvalId: item.id,
      botId: item.botId,
      ownerUserId,
      key: target.key,
      code,
      codeHash: hashOf(code),
      answers: new Set(message.answers),
      content: message.content,
      place: null,
      uncertain: false,
      taken: null,
      ended: null,
      item: { state: item.state, kind: item.kind, action: item.action, ...(item.sessionId !== undefined ? { sessionId: item.sessionId } : {}) },
      restarting: false,
      others: fromOthers(item),
      payloadHash: item.payloadHash,
      ruleKey: item.ruleKey,
    };
    this.open.set(item.id, sent);
    const buttons = message.answers.map((answer): OfferedButton => ({ label: BUTTON_LABELS[answer], style: BUTTON_STYLES[answer], data: this.place.data(answer, item.id, code) }));
    this.enqueue(async () => {
      // Looked at again at the moment of posting: the request may have ended while this waited its turn, the
      // settings may no longer be the ones it was made for, and the service may have asked for a wait to the message
      // before this one. Then nothing is posted at all.
      if (sent.ended !== null || this.target()?.key !== sent.key || this.quiet.left(sent.key) > 0) {
        sent.code = null;
        if (this.open.get(item.id) === sent) this.open.delete(item.id);
        return;
      }
      let posted: DiscordApprovalPosted = { ok: false, why: 'unknown' };
      try {
        posted = await this.deps.post({ ownerUserId, content: message.content, buttons });
      } catch (err) {
        this.logFault(err);
      }
      if (!posted.ok) return this.notPosted(sent, posted);
      sent.place = { channelId: posted.channelId, messageId: posted.messageId };
      // Posted: from now on it counts toward the hour.
      this.made.push({ at: this.now(), others: sent.others });
      this.ownerChannel = { ownerUserId, channelId: posted.channelId };
      // A request that is being waited on because its turn was said to answer the owner's own direct messages
      // must come from the very conversation the message went to. If the service names another channel for the
      // owner, it does not, and nothing outside the app answers it: it waits there for as long as it waits.
      // A turn on the other service is looked at by the one who sends there.
      if (sent.ended === null && item.state === 'pending' && item.sessionId?.startsWith(`${this.place.id}-`) === true && item.sessionId !== `${this.place.id}-${posted.channelId}`) {
        sent.code = null;
        sent.ended = REQUEST_WORDS.answerInApp;
        if (this.open.get(item.id) === sent) this.open.delete(item.id);
        this.remember(sent);
        this.deps.onNotTheOwners?.(item.id);
      }
      // Answered, withdrawn or expired while the message was on its way.
      if (sent.ended !== null && !sent.restarting) await this.finish(sent);
    });
  }

  /** Says on the message how the request ended, and takes its buttons off. */
  private async finish(sent: Sent): Promise<void> {
    if (sent.place === null || sent.ended === null) return;
    await this.deps.edit({ ...sent.place, content: withOutcome(this.place.style, sent.content, sent.ended) }).catch(this.logFault);
  }

  private openAt(press: Pressed): Sent | undefined {
    return [...this.open.values()].find((sent) => sent.place !== null && sent.place.channelId === press.channelId && sent.place.messageId === press.messageId);
  }

  /**
   * The request a button is for: `sent` while it can be answered, `before` once it has ended. A button that names its
   * request is taken at its word here, and `press` checks the code. One that has only the code is looked up by the
   * code's hash; when no request has it but the message is one that can still be answered, it is that request with a
   * wrong code. Whether the button stands on that request's own message is for `press` to check as well.
   */
  private requestOf(press: Pressed): { sent?: Sent | undefined; before?: Sent | undefined } {
    const { named } = press;
    if (named === null) return {};
    if (named.approvalId !== undefined) {
      const sent = this.open.get(named.approvalId);
      return sent !== undefined ? { sent } : { before: this.ended.get(named.approvalId) };
    }
    const hash = hashOf(named.code);
    const has = (sent: Sent): boolean => sent.codeHash === hash;
    const sent = [...this.open.values()].find(has);
    if (sent !== undefined) return { sent };
    const before = [...this.ended.values()].find(has);
    return before !== undefined ? { before } : { sent: this.openAt(press) };
  }

  /** Takes the buttons off a message nothing here can answer any more. Only ever for a press that came from the owner's own direct messages. */
  private tidy(press: Pressed): void {
    this.enqueue(() => this.deps.edit({ channelId: press.channelId, messageId: press.messageId }).catch(this.logFault));
  }

  /** As `tidy`, unless the message is the one of a request that can still be answered there: a button that names another request must not cost that one its buttons. */
  private tidyStale(press: Pressed): void {
    if (this.openAt(press) === undefined) this.tidy(press);
  }

  /** Room became free: the requests that were only counted get a message of their own, oldest first. */
  private async fillUp(): Promise<void> {
    const target = this.target();
    if (target !== null && this.over.length > 0 && this.quiet.left(target.key) === 0) {
      let list: ApprovalItem[] = [];
      try {
        list = this.deps.inbox().list();
      } catch (err) {
        this.logFault(err);
      }
      const byId = new Map(list.map((entry) => [entry.id, entry]));
      // A request somebody is waiting on goes ahead of the ones that were left for later; otherwise oldest first.
      const order = [...this.over].sort((a, b) => Number(byId.get(b)?.state === 'pending') - Number(byId.get(a)?.state === 'pending'));
      for (const id of order) {
        const item = byId.get(id);
        const stillThere = item !== undefined && (item.state === 'pending' || item.state === 'queued');
        // Judged again as if it had just been asked: the settings may have changed since it was counted.
        if (stillThere && target.bots.has(item.botId) && item.sessionId !== undefined && !this.room(fromOthers(item))) {
          // No room of its kind. One of the other kind further down may still fit, unless nothing fits at all.
          if (!this.room(false)) break;
          continue;
        }
        this.over.splice(this.over.indexOf(id), 1);
        if (stillThere && target.bots.has(item.botId) && item.sessionId !== undefined) this.send(item, target);
      }
    }
    await this.syncNote();
  }

  /** The one message that counts what is waiting beyond the limit. */
  private async syncNote(): Promise<void> {
    const count = this.over.length;
    const { note, changes } = this;
    if (note === null) {
      const target = this.target();
      if (count === 0 || target === null || this.quiet.left(target.key) > 0) return;
      let posted: DiscordApprovalPosted = { ok: false, why: 'unknown' };
      try {
        posted = await this.deps.post({ ownerUserId: target.ownerUserId, content: REQUEST_WORDS.waiting(count), buttons: [] });
      } catch (err) {
        this.logFault(err);
      }
      if (!posted.ok && posted.why === 'later') return this.putOff(target.key, posted.waitMs);
      const place = posted.ok ? { channelId: posted.channelId, messageId: posted.messageId } : null;
      // The mark moved, or this was switched off, while the message was on its way: it went to whoever was the owner
      // then. It is not kept as the owner's now, and it says that there is nothing more to hear from it.
      if (this.changes !== changes || this.target()?.key !== target.key) {
        if (place !== null) await this.restNote(place);
        return;
      }
      this.note = { place, count };
      return;
    }
    if (note.count === count) return;
    const done = note.place !== null && (await this.deps.edit({ ...note.place, content: count === 0 ? REQUEST_WORDS.noMore : REQUEST_WORDS.waiting(count) }).catch(() => false));
    // Given its last words meanwhile (`onSettingsChanged`).
    if (this.note !== note) return;
    if (count === 0) this.note = null;
    else if (done) note.count = count;
  }

  /**
   * A press that changes nothing. Written to the activity log once per request, however often it happens, and
   * once in all for presses on requests that are not open here; never with the button's own text.
   */
  private refuse(sent: Sent | undefined, why: string, verdict: DiscordApprovalVerdict): DiscordApprovalVerdict {
    const key = sent?.approvalId ?? '';
    if (!this.recorded.has(key) && this.recorded.size < MAX_RECORDED) {
      this.recorded.add(key);
      void this.deps.audit
        .append({
          kind: 'approval',
          ...(sent !== undefined ? { botId: sent.botId } : {}),
          status: `${this.place.id}-answer-refused`,
          detail: `${sent !== undefined ? `approval ${sent.approvalId}; ` : ''}${why}; nothing was changed; further ones ${sent !== undefined ? 'for this request' : 'like it'} are not recorded`,
        })
        .catch(this.logFault);
    }
    return verdict;
  }

  private enqueue(task: () => Promise<unknown>): void {
    const run = this.queue.then(task, task);
    this.queue = run.catch(this.logFault);
  }
}

/** The line a message ends with once its request has ended. */
function outcomeWords(here: ApprovalPlace['id'], how: Settled, sent: Pick<Sent, 'taken' | 'item'>): string {
  const { taken, item } = sent;
  if (how.origin === 'app') return REQUEST_WORDS.inApp;
  if (how.origin !== undefined && how.origin !== here) return REQUEST_WORDS.elsewhere(how.origin === 'discord' ? 'Discord' : 'Telegram');
  if (how.origin === here && item.state === 'queued') return how.outcome === 'denied' ? REQUEST_WORDS.dismissed : queuedApprovedWords(item);
  // The owner's own direct-message turn waited as long as such a turn waits, and a lock or a door as long as those do.
  if (how.outcome === 'expired' && item.state === 'pending' && (isMessagingSession(item.sessionId) || item.action === 'home-secure')) return REQUEST_WORDS.timeUp;
  if (how.origin === here) {
    if (how.outcome === 'denied') return REQUEST_WORDS.declined;
    // Without an answer of its own it was covered by a "for this task" given under another message.
    if (how.outcome === 'approved') return taken === 'always' ? REQUEST_WORDS.approvedAlways : taken === 'once' ? REQUEST_WORDS.approved : REQUEST_WORDS.approvedTask;
  }
  return REQUEST_WORDS.gone;
}
