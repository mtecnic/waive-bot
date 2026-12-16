import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { ApprovalRequestInput } from '../../shared/approvals';
import type { MailboxConfig, SendRule } from '../../shared/mail';
import { grantFor, MailSendPayload, ownDomainsOf, sendCapsFor, sendRuleCovers } from '../../shared/mail';
import type { Settings } from '../../shared/settings';
import { trifectaGate } from '../../shared/trifecta';
import type { TrifectaFacts } from '../../shared/trifecta';
import { quarantineFile, writeFileAtomic } from '../settingsStore';
import { payloadHash } from './hash';
import type { SendRuleGate } from './inbox';

export interface SendRulesDeps {
  settings(): Settings;
  /** approvals/ under the profile folder: send-counts.json lives here. */
  dir: string;
  now(): Date;
  /** What this computer was measured to do, for SEC5. Absent means nothing was measured: the strict answer. */
  trifectaFacts?(): TrifectaFacts;
}

const COUNTS_VERSION = 1;
/** An allowance that was given but not yet used still counts against the cap for as long as its token lives. */
const RESERVATION_MS = 5 * 60 * 1000;

const CountsFile = z.object({
  version: z.literal(COUNTS_VERSION),
  /** The local calendar day these counts belong to. */
  day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  /** When this day's window was opened: the moment of its first counted send. Never moved by later ones. */
  openedAt: z.string().max(64),
  /** Sends by one bot from one mailbox, keyed "<botId>|<mailboxId>". */
  perBot: z.record(z.string().max(200), z.number().int().min(0)),
  /** Sends from one mailbox, whoever asked. */
  perMailbox: z.record(z.string().max(100), z.number().int().min(0)),
  /** The day on which the counts could not be read, so no rule is trusted until the day after. */
  distrustDay: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});
type CountsFile = z.infer<typeof CountsFile>;

/** The local calendar day, as the owner's clock shows it: a daily cap starts again at their midnight. */
export function localDay(now: Date): string {
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
}

const botKey = (botId: string, mailboxId: string): string => `${botId}|${mailboxId}`;

interface Reservation {
  hash: string;
  botKey: string;
  mailboxId: string;
  expiresMs: number;
}

/**
 * The standing send rules, as the approvals inbox consults them (E8).
 *
 * A rule is the only way a message leaves without a person saying yes to it,
 * so everything about it is deterministic and happens here, in the main
 * process: the payload is the exact message (the same one the approval is
 * bound to and the send path rebuilds), the conditions are plain comparisons
 * against settings, and the two facts that need the mail store (is this a
 * reply in a thread the recipients were on; did a machine start the thread)
 * are computed by the host's own code from its cache. No model output is an
 * input, and there is no "the model thinks this is fine".
 *
 * A rule allows only when
 *   - it is switched on and is for this bot and this mailbox, and the bot
 *     still holds the permission to send from it;
 *   - at least one of its conditions is switched on (a rule with none would
 *     be "send anything", which is not something a rule may say);
 *   - every condition that is switched on holds;
 *   - the thread was not started by an automatic sender;
 *   - the message has no attachment;
 *   - today's count for this bot and mailbox is below the rule's daily cap,
 *     and the mailbox's own daily ceiling is not reached.
 *
 * Counts are kept in approvals/send-counts.json. They belong to a local
 * calendar day: the first send after midnight opens a new window (its day
 * and opening time are written then, and never moved by later sends), and
 * until that happens yesterday's file is simply read as "nothing yet today"
 * (P-322). The earlier project pushed its window forward on every
 * call, so a steady trickle never reset. If the file cannot be read no rule
 * matches for the rest of that day: an allowance fails closed.
 */
export function createSendRules(deps: SendRulesDeps): SendRuleGate {
  const file = join(deps.dir, 'send-counts.json');
  let counts: CountsFile | null = null;
  let loaded = false;
  /** Set when the stored counts were unreadable: the day until whose end nothing is allowed by rule. */
  let distrustDay: string | null = null;
  let reservations: Reservation[] = [];
  let writing: Promise<void> = Promise.resolve();

  const empty = (now: Date): CountsFile => ({ version: COUNTS_VERSION, day: localDay(now), openedAt: now.toISOString(), perBot: {}, perMailbox: {} });

  /** Reads the file once. Synchronous on purpose: the inbox asks in the middle of deciding one request. */
  const load = (now: Date): void => {
    if (loaded) return;
    loaded = true;
    let raw: string;
    try {
      raw = readFileSync(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      distrustDay = localDay(now);
      return;
    }
    try {
      const parsed = CountsFile.safeParse(JSON.parse(raw));
      if (parsed.success) {
        counts = parsed.data;
        if (parsed.data.distrustDay !== undefined) distrustDay = parsed.data.distrustDay;
        return;
      }
    } catch {
      // Not JSON.
    }
    // How many were sent today is unknown, so today no rule is trusted. The damaged file is kept aside for the owner.
    distrustDay = localDay(now);
    // Written down at once, so closing and reopening the app today does not make the rules trusted again.
    const marker: CountsFile = { ...empty(now), distrustDay };
    counts = marker;
    writing = writing.then(() => quarantineFile(file)).then(
      () => undefined,
      () => undefined,
    );
    void save(marker).catch(() => undefined);
  };

  /** Today's counts. Yesterday's are not today's; nothing is written until a send is counted. */
  const today = (now: Date): { perBot: Record<string, number>; perMailbox: Record<string, number> } => {
    if (counts === null || counts.day !== localDay(now)) return { perBot: {}, perMailbox: {} };
    return counts;
  };

  const reserved = (nowMs: number): Reservation[] => {
    reservations = reservations.filter((entry) => entry.expiresMs > nowMs);
    return reservations;
  };

  function save(snapshot: CountsFile): Promise<void> {
    const run = writing.then(
      () => writeFileAtomic(file, `${JSON.stringify(snapshot, null, 2)}\n`),
      () => writeFileAtomic(file, `${JSON.stringify(snapshot, null, 2)}\n`),
    );
    writing = run.catch(() => undefined);
    return run;
  }

  const no = (reason: string): { allow: false; reason: string } => ({ allow: false, reason });

  /**
   * What every send that goes without a person has to be first, whichever kind of rule lets it through: the
   * canonical message, asked for under its own mailbox's key, with the host's facts about its thread, from a
   * mailbox that is connected, under that mailbox's own address, by a bot that may send from it.
   */
  const sendable = (
    request: ApprovalRequestInput,
  ): { ok: true; payload: MailSendPayload; mailbox: MailboxConfig; facts: NonNullable<NonNullable<ApprovalRequestInput['facts']>['mail']> } | { ok: false; reason: string } => {
    const bad = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });
    if (request.kind !== 'mail-send' || request.action !== 'send') return bad('not-a-send');
    const parsed = MailSendPayload.safeParse(request.payload);
    if (!parsed.success) return bad('payload-not-a-message');
    const payload = parsed.data;
    if (request.ruleKey !== `mail:send:${payload.mailboxId}`) return bad('key-does-not-match-mailbox');
    // Without the host's facts nothing is known about the thread, and an unknown thread is not a reply.
    const facts = request.facts?.mail;
    if (facts === undefined) return bad('no-thread-facts');
    const settings = deps.settings();
    const mailbox: MailboxConfig | undefined = settings.mail.mailboxes.find((entry) => entry.id === payload.mailboxId);
    if (mailbox === undefined || !mailbox.enabled) return bad('mailbox-not-connected');
    if (payload.from !== mailbox.address.toLowerCase()) return bad('sender-is-not-the-mailbox');
    if (!grantFor(settings, request.botId, mailbox.id).send) return bad('bot-may-not-send');
    return { ok: true, payload, mailbox, facts };
  };

  /** Whether the rule on risky combinations switches this bot's rules off. A fault while working it out says yes. */
  const gateOff = (settings: Settings, botId: string): boolean => {
    try {
      return trifectaGate(settings, botId, deps.trifectaFacts?.() ?? {}).sendRulesOff;
    } catch {
      return true;
    }
  };

  /** Today's sends by this bot from this mailbox, and from this mailbox by anyone, with the allowances given and not yet used. */
  const usedToday = (botId: string, mailboxId: string, now: Date): { byBot: number; byMailbox: number } => {
    const counted = today(now);
    const waiting = reserved(now.getTime());
    const key = botKey(botId, mailboxId);
    return {
      byBot: (counted.perBot[key] ?? 0) + waiting.filter((entry) => entry.botKey === key).length,
      byMailbox: (counted.perMailbox[mailboxId] ?? 0) + waiting.filter((entry) => entry.mailboxId === mailboxId).length,
    };
  };

  /** Held against the caps from this moment, so two requests judged before either is sent cannot both take the last place. */
  const reserve = (request: ApprovalRequestInput, mailboxId: string, now: Date): boolean => {
    let hash: string;
    try {
      hash = payloadHash(request.payload);
    } catch {
      return false;
    }
    reservations.push({ hash, botKey: botKey(request.botId, mailboxId), mailboxId, expiresMs: now.getTime() + RESERVATION_MS });
    return true;
  };

  return {
    evaluate(request, now) {
      const message = sendable(request);
      if (!message.ok) return no(message.reason);
      const { payload, mailbox, facts } = message;
      const settings = deps.settings();
      // SEC5: a rule is a way out that nobody is asked about. A bot that also reads strangers' content and holds
      // private data, without the owner's explicit yes for that combination, has no rule: every message asks.
      if (gateOff(settings, request.botId)) return no('risky-combination');

      const rules: SendRule[] = settings.mail.sendRules.filter((rule) => rule.enabled && rule.botId === request.botId && rule.mailboxId === mailbox.id);
      if (rules.length === 0) return no('no-rule');

      load(now);
      if (distrustDay !== null && distrustDay === localDay(now)) return no('counts-unreadable');

      const recipients = [...new Set([...payload.to, ...payload.cc, ...payload.bcc])];
      const context = { knownContacts: settings.mail.knownContacts, ownDomains: ownDomainsOf(mailbox) };
      const used = usedToday(request.botId, mailbox.id, now);

      let reason = 'no-rule';
      for (const rule of rules) {
        // A rule with every condition off would cover any message at all.
        if (!rule.replyInThread && !rule.recipientsKnown && !rule.recipientsOwnDomain) {
          reason = 'rule-has-no-condition';
          continue;
        }
        const verdict = sendRuleCovers(
          rule,
          { botId: request.botId, mailboxId: mailbox.id, recipients, attachmentCount: payload.attachments.length, replyInThread: facts.replyInThread, autoSubmittedThread: facts.autoSubmittedThread },
          context,
        );
        if (!verdict.covers) {
          reason = verdict.reason;
          continue;
        }
        const caps = sendCapsFor(settings, rule);
        if (caps === null) {
          reason = 'mailbox-not-connected';
          continue;
        }
        if (used.byBot >= caps.ruleDailyCap) {
          reason = 'daily-cap-reached';
          continue;
        }
        if (used.byMailbox >= caps.mailboxDailyMax) {
          reason = 'mailbox-daily-limit-reached';
          continue;
        }
        if (!reserve(request, mailbox.id, now)) return no('payload-not-a-message');
        return { allow: true, ruleId: rule.id };
      }
      return no(reason);
    },

    evaluateLearned(request, now, options) {
      const message = sendable(request);
      if (!message.ok) return no(message.reason);
      const { mailbox } = message;
      // The same switch as for a written rule. The one way round it is the owner's own "I accept this risk" at
      // Full auto, which whoever calls this has checked for every bot the request is held to.
      if (!options.gateAccepted && gateOff(deps.settings(), request.botId)) return no('risky-combination');
      load(now);
      if (distrustDay !== null && distrustDay === localDay(now)) return no('counts-unreadable');
      const used = usedToday(request.botId, mailbox.id, now);
      if (used.byBot >= options.dailyCap) return no('daily-cap-reached');
      if (used.byMailbox >= mailbox.maxSendsPerDay) return no('mailbox-daily-limit-reached');
      if (options.reserve !== false && !reserve(request, mailbox.id, now)) return no('payload-not-a-message');
      return { allow: true };
    },

    async noteSend(request) {
      const parsed = MailSendPayload.safeParse(request.payload);
      if (!parsed.success) return;
      const now = deps.now();
      load(now);
      const day = localDay(now);
      // The window opens here, with the first send of the day, and its opening time is not touched again.
      const base: CountsFile = counts !== null && counts.day === day ? counts : empty(now);
      const key = botKey(request.botId, parsed.data.mailboxId);
      const next: CountsFile = {
        ...base,
        perBot: { ...base.perBot, [key]: (base.perBot[key] ?? 0) + 1 },
        perMailbox: { ...base.perMailbox, [parsed.data.mailboxId]: (base.perMailbox[parsed.data.mailboxId] ?? 0) + 1 },
        ...(distrustDay !== null && distrustDay === day ? { distrustDay } : {}),
      };
      if (distrustDay !== null && distrustDay !== day) {
        distrustDay = null;
        delete next.distrustDay;
      }
      // In memory first: the next request is judged against this count even if the disk is slow.
      counts = next;
      try {
        const hash = payloadHash(request.payload);
        const at = reservations.findIndex((entry) => entry.hash === hash && entry.botKey === key);
        if (at >= 0) reservations.splice(at, 1);
      } catch {
        // A payload that cannot be hashed held no reservation.
      }
      await save(next);
    },
  };
}
