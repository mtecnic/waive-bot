import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { AuditInput } from '../../shared/audit';
import { isPlainBranchName } from '../../shared/gitTrust';
import { atomAuditKey, atomCovers, atomKey, domainAtom, LEARN_MAX_COUNT, LEARN_MIN_GAP_MS, LearnedAtom, LearnedRule, LEARNED_PUSH_DAILY_CAP, LEARNED_RULE_IDLE_DAYS } from '../../shared/learnedTrust';
import type { AuditLog } from '../audit/auditLog';
import { writeFileAtomic } from '../fsRetry';
import { quarantineFile, readFileIfExists } from '../settingsStore';

/**
 * Learned trust, as the main process keeps it: how often in a row the owner allowed each narrow pattern, and
 * the rules that came of it (shared/learnedTrust.ts says what a pattern is).
 *
 * Everything in here is made of the owner's own answers, handed over by the approvals inbox at the moment the
 * owner gives one. There is no call that takes a count or a rule from anywhere else: not from the agent host,
 * not from the page, not from a file a bot can reach. The file itself lives beside the standing permissions,
 * in the app's own data, which no bot may read or write.
 *
 * It fails closed. A file that cannot be read (damaged, another shape, a newer version) is set aside for the
 * owner and the store starts empty: no rule, no count. A rule that could not be written down is not in force.
 */

/**
 * Version 2: Git rules are for three kinds (looking, changing without discarding, fetching), judged against
 * lists of what is harmless. A file of version 1 was written while the kinds and the checks were still being
 * settled; every Git rule and Git count in it is dropped when it is first read, once, and what they covered
 * asks again. Nothing is converted. Mail rules and counts are kept.
 */
const STORE_VERSION = 2;
const FILE_NAME = 'learned.json';
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_RULES = 2000;
const MAX_STREAKS = 5000;
/** More than every bot there can be (64) could use up in a day, several times over. */
const MAX_PUSHES = 10_000;

const Streak = z.object({
  botId: z.string().min(1).max(64),
  atom: LearnedAtom,
  /** When each counted answer was given, oldest first. ISO 8601. */
  answers: z.array(z.string().max(64)).max(LEARN_MAX_COUNT),
});
type Streak = z.infer<typeof Streak>;

/** One push that went by rule. ISO 8601. */
const Push = z.object({ botId: z.string().min(1).max(64), at: z.string().max(64) });
type Push = z.infer<typeof Push>;

/**
 * The file as a whole. Each rule and each count is read by itself afterwards: one whose shape this build does
 * not know (a kind of pattern an earlier build wrote and this one no longer has) is dropped and the others are
 * kept. Dropping one rule can only make something ask again.
 */
const LearnedFile = z.object({
  version: z.union([z.literal(1), z.literal(STORE_VERSION)]),
  rules: z.array(z.unknown()).max(MAX_RULES),
  streaks: z.array(z.unknown()).max(MAX_STREAKS),
  /**
   * The pushes that went by rule lately, for the daily limit. Read as a whole: a list that is there and cannot be
   * read makes the file unreadable, so the limit is never lost while a rule stays in force. Added later.
   */
  pushes: z.array(Push).max(MAX_PUSHES).default([]),
  /** What each rule's bot and mailbox looked like when this was last written, so a change can be noticed after a restart. */
  seen: z.object({ workspaces: z.record(z.string().max(64), z.string().max(4096)), mailboxes: z.record(z.string().max(64), z.string().max(320)) }).prefault({ workspaces: {}, mailboxes: {} }),
});
type LearnedFile = z.infer<typeof LearnedFile>;

export interface LearnedTrustDeps {
  /** approvals/ under the profile folder: learned.json lives here, beside grants.json. */
  dir: string;
  now(): Date;
  audit: Pick<AuditLog, 'append'>;
  /** Called after the list of rules changed, so a page that shows it can read it again. */
  onChange?(): void;
  /** Test builds only: how far apart two answers must be to count as two, instead of LEARN_MIN_GAP_MS. */
  minGapMsOverride?: number;
}

/** What the store needs to know of the settings to notice that a rule's ground has gone. */
export interface LearnedSurroundings {
  botIds: ReadonlySet<string>;
  /** Each bot's own folder as resolved now. A bot that is missing here has no usable folder. */
  workspaces: ReadonlyMap<string, string>;
  /** Each connected mailbox's address by its id. */
  mailboxes: ReadonlyMap<string, string>;
  /** Which bot may send from which mailbox now, as "<botId>|<mailboxId>". Left out: not looked at. */
  maySend?: ReadonlySet<string>;
  /** Whether the owner has it switched on that a push can be learned. Left out: not looked at. */
  gitPush?: boolean;
}

const streakKey = (botId: string, atom: LearnedAtom): string => `${botId}\u0000${atomKey(atom)}`;

export class LearnedTrust {
  private ruleList: LearnedRule[] = [];
  private readonly streaks = new Map<string, Streak>();
  private pushes: Push[] = [];
  private seen: LearnedFile['seen'] = { workspaces: {}, mailboxes: {} };
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly deps: LearnedTrustDeps) {}

  private get file(): string {
    return join(this.deps.dir, FILE_NAME);
  }

  /** Reads what was learned before. An unreadable file is kept aside and nothing is taken from it. */
  async load(): Promise<void> {
    this.ruleList = [];
    this.streaks.clear();
    this.pushes = [];
    this.seen = { workspaces: {}, mailboxes: {} };
    let raw: string | null;
    try {
      raw = await readFileIfExists(this.file);
    } catch {
      raw = '';
    }
    if (raw === null) return;
    let parsed: LearnedFile | null = null;
    try {
      const result = LearnedFile.safeParse(JSON.parse(raw));
      if (result.success) parsed = result.data;
    } catch {
      /* not JSON */
    }
    if (parsed === null) {
      await quarantineFile(this.file).catch(() => undefined);
      await this.record({ kind: 'grant', status: 'learned-rules-unreadable', detail: 'the file of learned rules could not be read; it was set aside and no learned rule is in force' });
      return;
    }
    // A file from before the Git kinds and checks were settled: nothing about Git is taken from it.
    const earlier = parsed.version !== STORE_VERSION;
    const keeps = (atom: LearnedAtom): boolean => stillAPattern(atom) && !(earlier && atom.type === 'git');
    let dropped = 0;
    for (const entry of parsed.rules) {
      const rule = LearnedRule.safeParse(entry);
      if (rule.success && keeps(rule.data.atom)) this.ruleList.push({ ...rule.data });
      else dropped += 1;
    }
    for (const entry of parsed.streaks) {
      const streak = Streak.safeParse(entry);
      if (streak.success && keeps(streak.data.atom)) this.streaks.set(streakKey(streak.data.botId, streak.data.atom), { ...streak.data, answers: [...streak.data.answers] });
      else dropped += 1;
    }
    this.pushes = parsed.pushes.map((entry) => ({ ...entry }));
    this.seen = { workspaces: { ...parsed.seen.workspaces }, mailboxes: { ...parsed.seen.mailboxes } };
    if (dropped > 0 || earlier) await this.save().catch(logFault);
    if (dropped > 0) {
      await this.record({ kind: 'grant', status: 'learned-rule-removed', detail: `${dropped} learned rule${dropped === 1 ? '' : 's'} or count${dropped === 1 ? '' : 's'} of a kind this version does not have; what they covered asks again` });
    }
    await this.expire();
  }

  /** Every rule in force, oldest first. */
  rules(): LearnedRule[] {
    const now = this.deps.now().getTime();
    return this.ruleList.filter((rule) => !idle(rule, now)).map((rule) => ({ ...rule, answers: [...rule.answers] }));
  }

  /**
   * The rules that together cover a request, or null when any part of it is covered by none. A request with
   * several atoms (a message to several people) is covered only when every one of them is.
   */
  covering(botId: string, atoms: readonly LearnedAtom[]): LearnedRule[] | null {
    if (atoms.length === 0) return null;
    const now = this.deps.now().getTime();
    const mine = this.ruleList.filter((rule) => rule.botId === botId && !idle(rule, now));
    const used = new Map<string, LearnedRule>();
    for (const atom of atoms) {
      const rule = mine.find((candidate) => atomCovers(candidate.atom, atom));
      if (rule === undefined) return null;
      used.set(rule.id, rule);
    }
    return [...used.values()];
  }

  /** Whether this bot has a learned rule for writing to this address from this mailbox, of any kind. */
  knowsAddress(botId: string, mailboxId: string, address: string): boolean {
    const to = address.trim().toLowerCase();
    const now = this.deps.now().getTime();
    return this.ruleList.some(
      (rule) => rule.botId === botId && !idle(rule, now) && rule.atom.type === 'mail' && rule.atom.mailboxId === mailboxId && atomCovers({ ...rule.atom, reply: false, attachments: true }, { type: 'mail', mailboxId, to, reply: false, attachments: false }),
    );
  }

  /**
   * How many times in a row the owner has allowed this request's pattern: the smallest count among the parts
   * that no rule covers yet. Zero when there is nothing left to learn (every part is covered) or nothing at all.
   */
  count(botId: string, atoms: readonly LearnedAtom[]): number {
    const open = this.uncovered(botId, atoms);
    if (open.length === 0) return 0;
    return Math.min(...open.map((atom) => this.streaks.get(streakKey(botId, atom))?.answers.length ?? 0));
  }

  /** The parts of a request no rule covers yet. */
  uncovered(botId: string, atoms: readonly LearnedAtom[]): LearnedAtom[] {
    return atoms.filter((atom) => this.covering(botId, [atom]) === null);
  }

  /**
   * The owner allowed a request of this pattern. Called by the inbox for an answer a person gave in the app,
   * never for an answer a rule or a standing permission gave. An answer that follows the one before it within
   * a few seconds is not counted: several clicks in a row are one decision. Returns the count afterwards.
   */
  async noteAllowed(botId: string, atoms: readonly LearnedAtom[]): Promise<number> {
    const now = this.deps.now();
    let changed = false;
    for (const atom of this.uncovered(botId, atoms)) {
      const key = streakKey(botId, atom);
      const streak = this.streaks.get(key) ?? { botId, atom, answers: [] };
      const last = streak.answers[streak.answers.length - 1];
      const lastMs = last === undefined ? Number.NEGATIVE_INFINITY : Date.parse(last);
      // A time that cannot be read, or one in the future (the clock was set back), is not "long ago".
      if (Number.isFinite(lastMs) || last === undefined) {
        if (now.getTime() - lastMs < (this.deps.minGapMsOverride ?? LEARN_MIN_GAP_MS)) continue;
      } else {
        streak.answers = [];
      }
      streak.answers = [...streak.answers, now.toISOString()].slice(-LEARN_MAX_COUNT);
      this.streaks.delete(key);
      this.streaks.set(key, streak);
      changed = true;
    }
    if (changed) {
      this.trimStreaks();
      await this.save().catch(logFault);
    }
    return this.count(botId, atoms);
  }

  /**
   * The owner said no to a request of this pattern. One no is enough: the count starts again, and every rule
   * that covers any part of the request is gone. Returns the rules that were removed.
   */
  async noteDenied(botId: string, atoms: readonly LearnedAtom[]): Promise<LearnedRule[]> {
    let changed = false;
    for (const atom of atoms) changed = this.streaks.delete(streakKey(botId, atom)) || changed;
    const removed = this.ruleList.filter((rule) => rule.botId === botId && atoms.some((atom) => atomCovers(rule.atom, atom)));
    if (removed.length > 0) {
      const gone = new Set(removed.map((rule) => rule.id));
      this.ruleList = this.ruleList.filter((rule) => !gone.has(rule.id));
      // A rule for a whole domain goes with its own counts too, so it is not offered again at the very next request.
      for (const [key, streak] of [...this.streaks]) if (streak.botId === botId && removed.some((rule) => atomCovers(rule.atom, streak.atom))) this.streaks.delete(key);
    }
    if (!changed && removed.length === 0) return [];
    await this.save().catch(logFault);
    for (const rule of removed) await this.record({ kind: 'grant', botId: rule.botId, status: 'learned-rule-removed', resource: atomAuditKey(rule.atom), detail: `learned rule ${rule.id}; the owner did not allow a request it covered` });
    if (removed.length > 0) this.changed();
    return removed;
  }

  /**
   * Makes the rules for a request the owner has allowed often enough. `domains`: for these mail domains the rule
   * is "anyone at the domain" instead of the one address; a public mail provider is never taken. The record in
   * the activity log is written first; without it nothing is made. Returns the rules made (none when every part
   * was covered already, or the record or the file could not be written).
   */
  async create(botId: string, atoms: readonly LearnedAtom[], how: LearnedRule['how'], domains: readonly string[] = []): Promise<LearnedRule[]> {
    const now = this.deps.now();
    const wanted = new Map<string, { atom: LearnedAtom; answers: string[] }>();
    for (const atom of this.uncovered(botId, atoms)) {
      const answers = this.streaks.get(streakKey(botId, atom))?.answers ?? [];
      const wide = atom.type === 'mail' && domains.includes(atom.to.slice(atom.to.lastIndexOf('@') + 1)) ? domainAtom(atom) : null;
      const made = wide ?? atom;
      const key = atomKey(made);
      const earlier = wanted.get(key);
      // A rule for a domain is learned from the answers for every address at it in this request.
      wanted.set(key, { atom: made, answers: [...new Set([...(earlier?.answers ?? []), ...answers])].sort().slice(-LEARN_MAX_COUNT) });
    }
    if (wanted.size === 0) return [];
    const made: LearnedRule[] = [...wanted.values()].map(({ atom, answers }) => ({ id: `lr-${randomUUID()}`, botId, atom, createdAt: now.toISOString(), how, answers, uses: 0 }));
    for (const rule of made) {
      try {
        await this.deps.audit.append({ kind: 'grant', botId, status: how === 'full-auto' ? 'learned-rule-made-automatically' : 'learned-rule-made', resource: atomAuditKey(rule.atom), detail: `learned rule ${rule.id}; from ${rule.answers.length} answers in a row` });
      } catch (err) {
        logFault(err);
        return [];
      }
    }
    const before = this.ruleList;
    this.ruleList = [...this.ruleList, ...made].slice(-MAX_RULES);
    // The counts have done their work; a rule taken back later is learned afresh.
    for (const atom of atoms) this.streaks.delete(streakKey(botId, atom));
    try {
      await this.save();
    } catch (err) {
      // Not written down means not in force.
      logFault(err);
      this.ruleList = before;
      return [];
    }
    this.changed();
    return made;
  }

  /** How many pushes of this bot went by rule within the last 24 hours. */
  pushesLately(botId: string): number {
    const now = this.deps.now().getTime();
    return this.pushes.filter((entry) => entry.botId === botId && lately(entry, now)).length;
  }

  /**
   * Takes one place against the daily limit of pushes by rule. False when the limit is reached, and when the
   * place could not be written down: a push nobody counted is one the limit does not hold for.
   */
  async takePush(botId: string): Promise<boolean> {
    const now = this.deps.now();
    if (this.pushesLately(botId) >= LEARNED_PUSH_DAILY_CAP) return false;
    this.pushes = [...this.pushes.filter((entry) => lately(entry, now.getTime())), { botId, at: now.toISOString() }].slice(-MAX_PUSHES);
    try {
      await this.save();
      return true;
    } catch (err) {
      logFault(err);
      return false;
    }
  }

  /** A rule answered a request: when, and one more use. Best effort; the answer does not wait for the file. */
  noteUsed(rules: readonly LearnedRule[]): void {
    const at = this.deps.now().toISOString();
    const ids = new Set(rules.map((rule) => rule.id));
    this.ruleList = this.ruleList.map((rule) => (ids.has(rule.id) ? { ...rule, lastUsedAt: at, uses: rule.uses + 1 } : rule));
    void this.save().catch(logFault);
    this.changed();
  }

  /**
   * The owner said no to a request whose pattern cannot be worked out at that moment (the repository's settings
   * are not ones a rule may run under just then, learning was switched off, a file on the message is not the
   * bot's own). A no still unlearns: every rule and count of this bot that `matches` is gone. Wider than
   * `noteDenied`, because all that is known is who the message was for or where the command was to run.
   * `ofOtherBots`: what goes of what the other bots learned. Only for a push: that no is about the folder.
   */
  async forget(botId: string, matches: (atom: LearnedAtom) => boolean, ofOtherBots: (atom: LearnedAtom) => boolean = () => false): Promise<LearnedRule[]> {
    const goes = (entry: { botId: string; atom: LearnedAtom }): boolean => (entry.botId === botId ? matches(entry.atom) : ofOtherBots(entry.atom));
    const removed = this.ruleList.filter(goes);
    let changed = removed.length > 0;
    if (changed) {
      const gone = new Set(removed.map((rule) => rule.id));
      this.ruleList = this.ruleList.filter((rule) => !gone.has(rule.id));
    }
    for (const [key, streak] of [...this.streaks]) {
      if (goes(streak)) {
        this.streaks.delete(key);
        changed = true;
      }
    }
    if (!changed) return [];
    await this.save().catch(logFault);
    for (const rule of removed) await this.record({ kind: 'grant', botId: rule.botId, status: 'learned-rule-removed', resource: atomAuditKey(rule.atom), detail: `learned rule ${rule.id}; the owner did not allow a request it could have covered` });
    if (removed.length > 0) this.changed();
    return removed;
  }

  /** The owner took a rule back. */
  async revoke(id: string): Promise<boolean> {
    const rule = this.ruleList.find((entry) => entry.id === id);
    if (rule === undefined) return false;
    this.ruleList = this.ruleList.filter((entry) => entry.id !== id);
    await this.save().catch(logFault);
    await this.record({ kind: 'grant', botId: rule.botId, status: 'learned-rule-taken-back', resource: atomAuditKey(rule.atom), detail: `learned rule ${rule.id}` });
    this.changed();
    return true;
  }

  /**
   * Drops what no longer has ground to stand on: rules and counts of a bot that was removed; Git rules and
   * counts of a bot whose own folder is another one now; rules and counts for a push once the owner switched
   * those off (switching them on again starts from nothing); mail rules and counts of a mailbox that is gone, has
   * another address, or that the bot may no longer send from. Called at start and whenever settings change.
   */
  async reconcile(now: LearnedSurroundings): Promise<void> {
    const reasonFor = (botId: string, atom: LearnedAtom): string | null => {
      if (!now.botIds.has(botId)) return 'the bot was removed';
      if (atom.type === 'git') {
        const before = this.seen.workspaces[botId];
        const current = now.workspaces.get(botId);
        if (before !== undefined && current !== before) return 'the bot’s folder was changed';
        if (atom.kind === 'push' && now.gitPush === false) return 'sending with Git without asking was switched off';
      }
      if (atom.type === 'mail') {
        const before = this.seen.mailboxes[atom.mailboxId];
        const current = now.mailboxes.get(atom.mailboxId);
        if (current === undefined) return 'the mailbox was removed';
        if (before !== undefined && current !== before) return 'the mailbox was changed';
        // Taking a mailbox away from a bot ends what the bot had learned for it; giving it back starts from nothing.
        if (now.maySend !== undefined && !now.maySend.has(`${botId}|${atom.mailboxId}`)) return 'the bot may no longer send from the mailbox';
      }
      return null;
    };
    const removed: { rule: LearnedRule; why: string }[] = [];
    this.ruleList = this.ruleList.filter((rule) => {
      const why = reasonFor(rule.botId, rule.atom);
      if (why !== null) removed.push({ rule, why });
      return why === null;
    });
    let changed = removed.length > 0;
    for (const [key, streak] of [...this.streaks]) {
      if (reasonFor(streak.botId, streak.atom) !== null) {
        this.streaks.delete(key);
        changed = true;
      }
    }
    const workspaces = Object.fromEntries([...now.workspaces].filter(([id]) => now.botIds.has(id)));
    const mailboxes = Object.fromEntries(now.mailboxes);
    if (JSON.stringify(workspaces) !== JSON.stringify(this.seen.workspaces) || JSON.stringify(mailboxes) !== JSON.stringify(this.seen.mailboxes)) {
      this.seen = { workspaces, mailboxes };
      // Only written when there is something learned to protect: an empty store stays no file at all.
      changed = changed || this.ruleList.length > 0 || this.streaks.size > 0;
    }
    if (!changed) return;
    await this.save().catch(logFault);
    for (const { rule, why } of removed) await this.record({ kind: 'grant', botId: rule.botId, status: 'learned-rule-removed', resource: atomAuditKey(rule.atom), detail: `learned rule ${rule.id}; ${why}` });
    if (removed.length > 0) this.changed();
  }

  /** Removes rules that were not used for sixty days, and counts whose last answer is that old. */
  async expire(): Promise<void> {
    const now = this.deps.now().getTime();
    const gone = this.ruleList.filter((rule) => idle(rule, now));
    let changed = gone.length > 0;
    if (changed) this.ruleList = this.ruleList.filter((rule) => !idle(rule, now));
    for (const [key, streak] of [...this.streaks]) {
      const last = Date.parse(streak.answers[streak.answers.length - 1] ?? '');
      if (!Number.isFinite(last) || now - last > LEARNED_RULE_IDLE_DAYS * DAY_MS) {
        this.streaks.delete(key);
        changed = true;
      }
    }
    if (!changed) return;
    await this.save().catch(logFault);
    for (const rule of gone) await this.record({ kind: 'grant', botId: rule.botId, status: 'learned-rule-expired', resource: atomAuditKey(rule.atom), detail: `learned rule ${rule.id}; not used for ${LEARNED_RULE_IDLE_DAYS} days` });
    if (gone.length > 0) this.changed();
  }

  /** Resolves when everything asked for so far is written. For closing down and for tests. */
  async settled(): Promise<void> {
    await this.writing;
  }

  private trimStreaks(): void {
    while (this.streaks.size > MAX_STREAKS) {
      const oldest = this.streaks.keys().next();
      if (oldest.done === true) break;
      this.streaks.delete(oldest.value);
    }
  }

  private save(): Promise<void> {
    const snapshot: LearnedFile = { version: STORE_VERSION, rules: this.ruleList, streaks: [...this.streaks.values()], pushes: this.pushes, seen: this.seen };
    const text = `${JSON.stringify(snapshot, null, 2)}\n`;
    const write = async (): Promise<void> => {
      await mkdir(this.deps.dir, { recursive: true });
      await writeFileAtomic(this.file, text, { mode: 0o600 });
    };
    const run = this.writing.then(write, write);
    this.writing = run.catch(() => undefined);
    return run;
  }

  private changed(): void {
    try {
      this.deps.onChange?.();
    } catch (err) {
      logFault(err);
    }
  }

  private async record(entry: AuditInput): Promise<void> {
    await this.deps.audit.append(entry).catch(logFault);
  }
}

/**
 * Whether a stored pattern is still one this build would make. A Git rule for fetching names its address with
 * the scheme, and over ssh with the user ("https://host/path", "ssh://user@host/path"), and one for a push also
 * its branch; a rule for looking or changing names neither. An ssh address without its user is from a version
 * that did not tell two users on one computer apart: the rule is dropped, and what it covered asks again.
 */
function stillAPattern(atom: LearnedAtom): boolean {
  // A mail rule names an address in plain printable characters (or "@domain").
  if (atom.type === 'mail') return /^[\x21-\x7e]+$/.test(atom.to);
  if (atom.type !== 'git') return true;
  const addressed = atom.remote !== undefined && /^(https:\/\/|ssh:\/\/[^/@]+@)/.test(atom.remote);
  if (atom.kind === 'push') return addressed && atom.branch !== undefined && isPlainBranchName(atom.branch);
  return (atom.kind === 'fetch' ? addressed : atom.remote === undefined) && atom.branch === undefined;
}

/** Whether a push still counts for the daily limit. A time that cannot be read, or one in the future (the clock was set back), counts. */
function lately(entry: Push, nowMs: number): boolean {
  const at = Date.parse(entry.at);
  return !Number.isFinite(at) || nowMs - at < DAY_MS;
}

/** Whether a rule has gone unused for too long. A time that cannot be read counts as too long ago. */
function idle(rule: LearnedRule, nowMs: number): boolean {
  const last = Date.parse(rule.lastUsedAt ?? rule.createdAt);
  return !Number.isFinite(last) || nowMs - last > LEARNED_RULE_IDLE_DAYS * DAY_MS;
}

/** Only the error's name: a message could echo a path or an address. */
function logFault(err: unknown): void {
  console.error('[learned-trust]', err instanceof Error ? err.name : typeof err);
}
