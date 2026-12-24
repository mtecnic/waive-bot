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
  DiscordApprovalPress,
  OWNER_DM_WAITS_PER_TURN,
  discordApprovalCustomId,
  parseDiscordApprovalCustomId,
} from '../../shared/discordApprovals';
import type { DiscordApprovalAnswer, DiscordApprovalButton, DiscordApprovalEdit, DiscordApprovalPost, DiscordApprovalPosted, DiscordApprovalVerdict } from '../../shared/discordApprovals';
import { discordOwner, discordOwnerProblem } from '../../shared/discordOwner';
import { isMessagingSession, sessionKindOfId } from '../../shared/sessions';
import type { Settings } from '../../shared/settings';
import type { AuditLog } from '../audit/auditLog';
import { DISCORD_BUTTON_LABELS, DISCORD_WORDS, discordApprovalMessage, fromOthers, queuedApprovedWords, withOutcome } from './discordWords';
import type { AnswerOrigin, Settled } from './inbox';

/**
 * Answering a bot's request from the owner's own direct messages on Discord.
 *
 * When a request of the bot the owner put on Discord starts waiting for a person, or is left for later by a
 * run with nobody present, and the owner switched "Send approval requests from all my bots to my Discord DMs" on, this writes a short form of
 * the request (discordWords.ts) and has the agent host post it, with buttons, into the direct-message
 * conversation with the one account the owner marked as themselves. A request that is being waited on offers
 * what the app's card offers; one that was left for later offers "Approve" and "Decline", and an answer does
 * what the same answer on the Approvals page does. It is also what the inbox asks before it waits on a turn
 * that answers the owner's own direct messages (`mayWait`). A pressed button comes back through the host as a bare report: this account, this channel, this
 * message, this button. Everything that decides is here, in the main process:
 *
 * - the switch, the bot and the owner's account are read from this process's own settings at that moment;
 * - the press must come from that account, outside any server, in a direct-message channel, on the very
 *   message this process had posted for that request;
 * - it must carry the request's single-use code. The code is made here from the system's random source, is
 *   kept in memory only, is compared in constant time, and is dropped the moment the request is answered or
 *   ends, wherever that happens. It is never written to a file, a log or the activity record, and it is not
 *   part of anything the page or a model is given;
 * - the answer must be one this process itself offered for that request;
 * - and then the answer goes through the inbox's ordinary `decide`, marked as given on Discord, so the record
 *   is written first and every rule about what an answer may cover holds as it does for the window.
 *
 * What is taken on trust: the agent host holds the Discord connection, so which account pressed is the host's
 * word. The code limits what a host that lies could do: it can only answer a request this process chose to put
 * on Discord, and only with an answer that was offered there. Nothing a person types on Discord, nothing a
 * model writes and nothing a tool returns reaches this file: there is one way in, `press`, and the only thing
 * that calls it is the supervisor's handler for the host's report of a pressed button.
 *
 * Nothing here survives a restart. After one, an old button is answered "This request has to be answered in
 * waivebot" and its message loses its buttons.
 */

export interface DiscordApprovalsDeps {
  settings(): Settings;
  audit: Pick<AuditLog, 'append'>;
  /** The inbox, asked for when needed: it is made after this and listens to it. */
  inbox(): { list(): ApprovalItem[]; decide(id: string, choice: ApprovalChoice, origin: AnswerOrigin): Promise<boolean>; grants(): { scope: string; payloadHash?: string }[] };
  /** Has the agent host post one message into the direct messages of one account. Rejecting counts as not posted. */
  post(message: DiscordApprovalPost): Promise<DiscordApprovalPosted>;
  /** Has the agent host take the buttons off one of the bot's messages. False or rejecting counts as not done. */
  edit(edit: DiscordApprovalEdit): Promise<boolean>;
  /** The system's random source; tests leave it alone. */
  randomBytes?(size: number): Buffer;
  /**
   * A background task ran once and ended when it had to ask; a yes to what it asked is only worth something if
   * the task then runs again. The Approvals page starts it again after such a yes, and this is the same step
   * for a yes given on Discord: 'more-waiting' while other requests of that task still wait (nothing is
   * started), 'failed' when it could not be started. Absent: nothing is started.
   */
  restartTask?(item: ApprovalItem): Promise<'started' | 'more-waiting' | 'failed'>;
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
  answers: ReadonlySet<DiscordApprovalAnswer>;
  content: string;
  /** Where the message is. Null until the host has said it was posted. */
  place: { channelId: string; messageId: string } | null;
  /** The answer that was taken from Discord, if one was. */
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

/** Equal or not, in a time that does not depend on where two texts first differ, or on their lengths. */
function sameCode(given: string, expected: string): boolean {
  const a = createHash('sha256').update(given, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}

export class DiscordApprovals {
  /** Requests with a message that can still be answered, or one on its way. At most DISCORD_APPROVAL_MAX_OPEN. */
  private readonly open = new Map<string, Sent>();
  /** Requests that ended, newest last: a press on one of them is a second press, and its message can be put right again. */
  private readonly ended = new Map<string, Sent>();
  /** Waiting requests beyond the limit, oldest first. They are counted in one message and get their own when there is room. */
  private readonly over: string[] = [];
  private note: { channelId: string; messageId: string; count: number } | null = null;
  /** Requests for which a refused press is already in the activity log ('' stands for every request that is not open). */
  private readonly recorded = new Set<string>();
  /** One call to Discord at a time, in the order they were asked for. */
  private queue: Promise<unknown> = Promise.resolve();
  /** When each approval message of the last hour was posted, oldest first, and whether other people set it in motion. */
  private readonly made: { at: number; others: boolean }[] = [];
  /** How many requests of each turn in the owner's direct messages have been waited on, by the turn's run id. */
  private readonly waits = new Map<string, number>();
  /** Messages that waited and were allowed from Discord, by the hash of what was allowed, until the app knows whether they went out. */
  private readonly watched = new Map<string, { sent: Sent; since: number }>();
  private retrying = false;
  /** What the switch was given for when something was last sent or counted (`target().key`); null while it is off. */
  private keyInForce: string | null = null;
  /** The direct-message channel with the owner, once Discord has named it for a message that was posted. */
  private ownerChannel: { ownerUserId: string; channelId: string } | null = null;

  constructor(private readonly deps: DiscordApprovalsDeps) {}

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
    const discord = settings.integrations.discord;
    const marked = discordOwner(discord);
    if (!discord.approvalsInDm || discordOwnerProblem(discord) !== null || marked === null) return null;
    const owner = marked.userId;
    // "Pause all bots": nothing is sent to Discord and nothing is answered from there until the owner resumes.
    if (settings.background.paused) return null;
    // The bot the owner put on Discord. Requests of every bot of the app arrive through its connection: it carries
    // them, and the message says so when it is another bot that asks.
    const carrierBotId = discord.botId ?? DEFAULT_BOT_ID;
    // The bot that answers the owner's own direct messages there: the one named for that person, else the platform's.
    const ownerBotId = discord.userPolicies[owner]?.botId ?? carrierBotId;
    // What the switch was given for: this account, through this bot on Discord. A message is good only while
    // both are as they were when the message was made.
    const carrierName = settings.bots.find((bot) => bot.id === carrierBotId)?.name ?? discord.botName ?? 'your bot';
    return { ownerUserId: owner, carrierBotId, carrierName, ownerBotId, key: marked.key, bots: new Set(settings.bots.map((bot) => bot.id)) };
  }

  /**
   * The owner's settings changed. If what this is switched on for is no longer what an open message was made
   * for (switched off, the owner mark moved or its account no longer approved, another Discord bot connected),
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
      sent.code = null;
      sent.ended = DISCORD_WORDS.answerInApp;
      this.open.delete(sent.approvalId);
      this.remember(sent);
      if (sent.place !== null) this.enqueue(() => this.finish(sent));
    }
    const changed = this.keyInForce !== null && this.keyInForce !== key;
    this.keyInForce = key;
    if (changed) {
      // What was only counted was counted for the settings as they were.
      this.over.length = 0;
      const note = this.note;
      this.note = null;
      if (note !== null) this.enqueue(() => this.deps.edit({ channelId: note.channelId, messageId: note.messageId, content: DISCORD_WORDS.restInApp }).catch(logFault));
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
   * sent, through the one Discord connection the app has; the message names the bot that asks. A request the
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
   * inbox's `ownerAtMessaging`). What this process can see for itself: answering from Discord is switched on,
   * the request is that bot's, and the conversation is one on Discord; and, once Discord has named the owner's
   * direct-message channel for a message posted there, that the conversation is that channel. That the turn
   * really answers the owner is the agent host's word, as is everything else about who wrote what on Discord.
   * A host that says so falsely gains a request that waits, in a conversation judged by the stricter rules for
   * messaging: no more than it has from a request of the app's own chat, which waits as well.
   */
  mayWait(request: ApprovalRequestInput): boolean {
    const target = this.target();
    // Only the bot that answers the owner's own direct messages there: no other bot's turn is the owner's.
    if (target === null || request.botId !== target.ownerBotId || !target.bots.has(request.botId)) return false;
    const id = request.sessionId;
    if (id === undefined || !id.startsWith('discord-')) return false;
    // One turn is waited on a few times and no more: a turn that asks again and again is not kept going for ever.
    if ((this.waits.get(request.runId) ?? 0) >= OWNER_DM_WAITS_PER_TURN) return false;
    const known = this.ownerChannel;
    return known === null || known.ownerUserId !== target.ownerUserId || id === `discord-${known.channelId}`;
  }

  private consider(item: ApprovalItem): void {
    const target = this.target();
    // Any bot of this app, as long as it still exists: the request arrives through the one connection the app has.
    if (target === null || (item.state !== 'pending' && item.state !== 'queued') || !target.bots.has(item.botId)) return;
    // Not a bot asking in a conversation: the owner started this themselves in the app's window (a draft sent from
    // the Mail page, an entry made on the calendar page) or the app raised it for them. They are at the app and
    // are answered there. Such a request is known by having no conversation, the same sign learned trust goes by
    // (learnedGate.ts). The agent host writes that field, and the main process cannot check it; the only thing a
    // host gains by leaving it out is that the request is not sent to Discord and waits in the app.
    if (this.open.has(item.id) || this.ended.has(item.id) || this.over.includes(item.id)) return;
    this.keyInForce = target.key;
    this.followUp(item);
    // Not a bot asking in a conversation (see above): looked at for what it says about an allowed message, and no further.
    if (item.sessionId === undefined) return;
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
   * hour, of which five for them. A message counts toward the hour once it was posted (one that is on its way
   * counts meanwhile; one that could not be posted does not). Where the hour is what stands in the way, the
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
      const wait = Math.max(1000, (holds?.at ?? now) + HOUR_MS - now);
      if (this.deps.later !== undefined) this.deps.later(again, wait);
      // A counted request must not keep the app from closing.
      else setTimeout(again, wait).unref();
    }
    return false;
  }

  /**
   * What became of a message that was waiting and was allowed from Discord, told from what the agent host
   * writes to the activity log: sent, or not accepted by the mail service. The message's last line is then
   * written from that, not from what the allow was meant to do.
   */
  onHostRecord(entry: AuditInput): void {
    if (entry.kind !== 'mail' || entry.payloadHash === undefined) return;
    const watched = this.watched.get(entry.payloadHash);
    if (watched === undefined || (entry.status !== 'sent' && entry.status !== 'send-failed')) return;
    this.watched.delete(entry.payloadHash);
    this.conclude(watched.sent, entry.status === 'sent' ? DISCORD_WORDS.approvedSent : DISCORD_WORDS.approvedNotSent);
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
      this.conclude(watched.sent, DISCORD_WORDS.approvedChanged);
    }
  }

  /** Writes a message's last line again, now that more is known. */
  private conclude(sent: Sent, words: string): void {
    sent.ended = words;
    if (sent.place !== null) this.enqueue(() => this.finish(sent));
  }

  /**
   * The bot's connection to Discord is up (again). What waits in the inbox and has no message is looked at as
   * if it had just been asked: a request left for later that outlived a restart, and one that was asked while
   * the bot was offline. Within the same limits, and never a request whose message was withdrawn.
   */
  onDiscordOnline(): void {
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
    const sent = this.open.get(item.id);
    if (sent === undefined) {
      const at = this.over.indexOf(item.id);
      if (at === -1) return;
      this.over.splice(at, 1);
      this.enqueue(() => this.syncNote());
      return;
    }
    sent.code = null;
    sent.ended = outcomeWords(how, sent);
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
    const parsed = DiscordApprovalPress.safeParse(raw);
    if (!parsed.success) return 'ignored';
    const press = parsed.data;
    const named = parseDiscordApprovalCustomId(press.customId);
    const sent = named === null ? undefined : this.open.get(named.approvalId);

    let owner: string | undefined;
    try {
      owner = this.deps.settings().integrations.discord.ownerUserId;
    } catch {
      owner = undefined;
    }
    // Who: the account the owner marked as themselves, as the settings say now. Anybody else is told so and nothing more.
    if (owner === undefined || press.userId !== owner) return this.refuse(sent, 'pressed by another account', 'not-yours');
    // Where: a direct message. A press from a server is never an answer, whoever made it.
    if (press.guild || press.channelType !== 1) return this.refuse(sent, 'not pressed in a direct message', 'ignored');
    const target = this.target();
    if (target === null) {
      // Switched off since the message was sent: it is answered in the app, and the buttons go.
      this.tidy(press);
      return this.refuse(sent, 'approvals on Discord are switched off', 'in-app');
    }
    if (named === null) return this.refuse(undefined, 'not a button of this app', 'ignored');
    if (sent === undefined) {
      const before = this.ended.get(named.approvalId);
      if (before !== undefined) {
        // A second press: the request is already answered. Its message is put right again in case that did not reach Discord.
        if (before.place !== null && press.channelId === before.place.channelId && press.messageId === before.place.messageId) this.enqueue(() => this.finish(before));
        return this.refuse(undefined, 'pressed again after the request had ended', 'ignored');
      }
      // Not a request this run of the app put on Discord: a button from before a restart, as a rule. Its message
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
      taken = await this.deps.inbox().decide(sent.approvalId, CHOICES[named.answer], 'discord');
    } catch (err) {
      logFault(err);
    }
    if (again !== null) {
      let restarted: 'started' | 'more-waiting' | 'failed' = 'failed';
      if (taken) {
        try {
          restarted = (await this.deps.restartTask?.(again)) ?? 'failed';
        } catch (err) {
          logFault(err);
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

  /** Resolves when no call to Discord asked for so far is still under way. For closing down, and for tests. */
  async settled(): Promise<void> {
    for (;;) {
      const seen = this.queue;
      await seen;
      if (seen === this.queue) return;
    }
  }

  private send(item: ApprovalItem, target: { ownerUserId: string; carrierBotId: string; carrierName: string; key: string }): void {
    const { ownerUserId } = target;
    const message = discordApprovalMessage(item, item.botId !== target.carrierBotId ? { carrierName: target.carrierName } : {});
    const code = (this.deps.randomBytes ?? randomBytes)(DISCORD_APPROVAL_CODE_BYTES).toString('base64url');
    const sent: Sent = {
      approvalId: item.id,
      botId: item.botId,
      ownerUserId,
      key: target.key,
      code,
      answers: new Set(message.answers),
      content: message.content,
      place: null,
      taken: null,
      ended: null,
      item: { state: item.state, kind: item.kind, action: item.action, ...(item.sessionId !== undefined ? { sessionId: item.sessionId } : {}) },
      restarting: false,
      others: fromOthers(item),
      payloadHash: item.payloadHash,
      ruleKey: item.ruleKey,
    };
    this.open.set(item.id, sent);
    const buttons = message.answers.map((answer): DiscordApprovalButton => ({ label: DISCORD_BUTTON_LABELS[answer], style: BUTTON_STYLES[answer], customId: discordApprovalCustomId(answer, item.id, code) }));
    this.enqueue(async () => {
      // Looked at again at the moment of posting: the request may have ended while this waited its turn, and the
      // settings may no longer be the ones it was made for. Then nothing is posted at all.
      if (sent.ended !== null || this.target()?.key !== sent.key) {
        sent.code = null;
        if (this.open.get(item.id) === sent) this.open.delete(item.id);
        return;
      }
      let posted: DiscordApprovalPosted = { ok: false };
      try {
        posted = await this.deps.post({ ownerUserId, content: message.content, buttons });
      } catch (err) {
        logFault(err);
      }
      if (!posted.ok) {
        // Not on Discord, so nothing there can answer it: the request waits in the app as it always did.
        sent.code = null;
        if (this.open.get(item.id) === sent) this.open.delete(item.id);
        return;
      }
      sent.place = { channelId: posted.channelId, messageId: posted.messageId };
      // Posted: from now on it counts toward the hour.
      this.made.push({ at: this.now(), others: sent.others });
      this.ownerChannel = { ownerUserId, channelId: posted.channelId };
      // A request that is being waited on because its turn was said to answer the owner's own direct messages
      // must come from the very conversation the message went to. If Discord names another channel for the
      // owner, it does not, and nothing on Discord answers it: it waits in the app for as long as it waits.
      if (sent.ended === null && item.state === 'pending' && isMessagingSession(item.sessionId) && item.sessionId !== `discord-${posted.channelId}`) {
        sent.code = null;
        sent.ended = DISCORD_WORDS.answerInApp;
        if (this.open.get(item.id) === sent) this.open.delete(item.id);
        this.remember(sent);
      }
      // Answered, withdrawn or expired while the message was on its way.
      if (sent.ended !== null && !sent.restarting) await this.finish(sent);
    });
  }

  /** Says on the message how the request ended, and takes its buttons off. */
  private async finish(sent: Sent): Promise<void> {
    if (sent.place === null || sent.ended === null) return;
    await this.deps.edit({ ...sent.place, content: withOutcome(sent.content, sent.ended) }).catch(logFault);
  }

  /** Takes the buttons off a message nothing here can answer any more. Only ever for a press that came from the owner's own direct messages. */
  private tidy(press: DiscordApprovalPress): void {
    this.enqueue(() => this.deps.edit({ channelId: press.channelId, messageId: press.messageId }).catch(logFault));
  }

  /** As `tidy`, unless the message is the one of a request that can still be answered there: a button that names another request must not cost that one its buttons. */
  private tidyStale(press: DiscordApprovalPress): void {
    if (![...this.open.values()].some((other) => other.place !== null && other.place.channelId === press.channelId && other.place.messageId === press.messageId)) this.tidy(press);
  }

  /** Room became free: the requests that were only counted get a message of their own, oldest first. */
  private async fillUp(): Promise<void> {
    const target = this.target();
    if (target !== null && this.over.length > 0) {
      let list: ApprovalItem[] = [];
      try {
        list = this.deps.inbox().list();
      } catch (err) {
        logFault(err);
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
    if (this.note === null) {
      const target = this.target();
      if (count === 0 || target === null) return;
      let posted: DiscordApprovalPosted = { ok: false };
      try {
        posted = await this.deps.post({ ownerUserId: target.ownerUserId, content: DISCORD_WORDS.waiting(count), buttons: [] });
      } catch (err) {
        logFault(err);
      }
      if (posted.ok) this.note = { channelId: posted.channelId, messageId: posted.messageId, count };
      return;
    }
    if (this.note.count === count) return;
    const { channelId, messageId } = this.note;
    const done = await this.deps.edit({ channelId, messageId, content: count === 0 ? DISCORD_WORDS.noMore : DISCORD_WORDS.waiting(count) }).catch(() => false);
    if (count === 0) this.note = null;
    else if (done) this.note.count = count;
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
          status: 'discord-answer-refused',
          detail: `${sent !== undefined ? `approval ${sent.approvalId}; ` : ''}${why}; nothing was changed; further ones ${sent !== undefined ? 'for this request' : 'like it'} are not recorded`,
        })
        .catch(logFault);
    }
    return verdict;
  }

  private enqueue(task: () => Promise<unknown>): void {
    const run = this.queue.then(task, task);
    this.queue = run.catch(logFault);
  }
}

/** The line a message ends with once its request has ended. */
function outcomeWords(how: Settled, sent: Pick<Sent, 'taken' | 'item'>): string {
  const { taken, item } = sent;
  if (how.origin === 'app') return DISCORD_WORDS.inApp;
  if (how.origin === 'discord' && item.state === 'queued') return how.outcome === 'denied' ? DISCORD_WORDS.dismissed : queuedApprovedWords(item);
  // The owner's own direct-message turn waited as long as such a turn waits, and a lock or a door as long as those do.
  if (how.outcome === 'expired' && item.state === 'pending' && (isMessagingSession(item.sessionId) || item.action === 'home-secure')) return DISCORD_WORDS.timeUp;
  if (how.origin === 'discord') {
    if (how.outcome === 'denied') return DISCORD_WORDS.declined;
    // Without an answer of its own it was covered by a "for this task" given under another message.
    if (how.outcome === 'approved') return taken === 'always' ? DISCORD_WORDS.approvedAlways : taken === 'once' ? DISCORD_WORDS.approved : DISCORD_WORDS.approvedTask;
  }
  return DISCORD_WORDS.gone;
}

/** Only the error's name: a message could echo what it was handling. */
function logFault(err: unknown): void {
  console.error('[approvals] discord', err instanceof Error ? err.name : typeof err);
}
