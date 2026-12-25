import { access, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { ApprovalRequestInput } from '../../shared/approvals';
import type { BotDefinition } from '../../shared/bots';
import { atomKey, domainAtom, mailAtoms, mailDomainOf, LEARNED_PUSH_DAILY_CAP, LEARNED_SEND_DAILY_CAP } from '../../shared/learnedTrust';
import type { LearnedAtom, LearnedRule, LearnProgress } from '../../shared/learnedTrust';
import { grantFor, MailSendPayload } from '../../shared/mail';
import type { PermissionPreset, SandboxPolicy } from '../../shared/sandbox';
import { isMessagingSession } from '../../shared/sessions';
import type { Settings } from '../../shared/settings';
import { judgeGitRequest } from './gitCheck';
import type { GitCheckFs, GitJudgement } from './gitCheck';
import type { SendRuleGate } from './inbox';
import type { LearnedTrust } from './learned';
import { runsOutsideContainer } from './rules';

/**
 * Learned trust, as the approvals inbox consults it. Three questions, each answered by code from the request
 * exactly as the inbox holds it, from settings, and from this process's own records:
 *
 * - `judge`: does this request belong to a pattern that is counted at all, and is there a limit that makes it
 *   ask this time even with a rule;
 * - `admit`: with a rule that covers it and no limit against it, may it go now (for mail this takes its place
 *   against the daily caps);
 * - `progress`: what the card of a request that does ask should say about it.
 *
 * Nothing here takes a model's word for anything. What the agent host reports about a request (the thread a
 * reply belongs to, what the conversation has read) can only make a request ask; left out, the strict answer applies.
 */

export interface LearnedGateDeps {
  store: LearnedTrust;
  settings(): Settings;
  /** The send-rule gate, for the mailbox checks, the counts and the daily ceilings it already keeps. Absent: no mail goes by learned rule. */
  sendRules?: Pick<SendRuleGate, 'evaluateLearned'>;
  /** A bot's folders as the main process resolves them from settings. Null: the bot has no usable folder, and no Git command of it is judged. */
  policy(botId: string): Pick<SandboxPolicy, 'workspaceRoot' | 'writablePaths' | 'scratchDir' | 'deniedPaths' | 'readOnlyPaths' | 'readablePaths'> | null;
  /** The folder where everything binary from outside is kept, named by the hash of its content. Absent: a message with files never goes by rule. */
  quarantineDir?: string;
  /**
   * Whether the app's own window exists and is shown: not closed to the notification area, not minimised. The
   * main process's own look at its window (windowShown.ts). A learned Git rule answers only while this is
   * true. That a run is attended at all is the agent host's word (`unattended` on the request); this is the
   * part of "the owner is at the app" the main process can see for itself. Absent, false or a fault: a Git
   * command asks, with or without a rule. Not looked at where the owner switched on that Git rules also answer
   * while they are away (`learning.gitAlone`).
   */
  ownerAtWindow?(): boolean;
  /** Swapped in tests. */
  gitFs?: GitCheckFs;
  /** The longest a look at a repository may take for a rule to answer. Changed in tests. */
  longestLookMs?: number;
  /** Swapped in tests: whether a file with this content came from outside. */
  cameFromOutside?(sha256: string): Promise<boolean>;
}

/** Where a request stands, as the inbox worked it out: the asking bot, the level in force, and what the rule on risky combinations says. */
export interface LearnPlace {
  bot: BotDefinition;
  /** The level this request really runs at: the chat's or the bot's, and for work on a goal the strictest of its chain. */
  level: PermissionPreset;
  /** A turn that answers people on a messaging platform. */
  messaging: boolean;
  /** The owner ticked "I accept this risk" for the asker and every bot above it, at Full auto. */
  gateAccepted: boolean;
  /** The rule on risky combinations switches sending by rule off for the asker or a bot above it, and the risk was not accepted. */
  sendGated: boolean;
  /** The same for anything that reaches the network unasked. */
  networkGated: boolean;
}

export interface Judged {
  /** The pattern: what a rule would have to cover, part by part. */
  atoms: LearnedAtom[];
  /**
   * Why this request asks even where a rule covers it, or null. The owner's answer still counts for the
   * pattern: these are reasons about this moment (what the conversation has read, how much was sent today), not about
   * the pattern.
   */
  held: NonNullable<LearnProgress['held']> | null;
  /**
   * For Git: what the command prints is nothing anybody else wrote (gitCheck.ts). Said only where the owner
   * switched on that a push can be learned, which is what it is for: without it no push could follow a commit.
   */
  ownWords?: true;
}

/** Whether a rule for this is only ever made by the owner's own click, never by the app itself at Full auto: sending with Git. */
export const ownClickOnly = (atom: LearnedAtom): boolean => atom.type === 'git' && atom.kind === 'push';

/** Whether what was looked at is a push, or a line that holds one or may hold one: one a rule could answer or not. */
export const isPush = (inspected: GitJudgement | undefined): boolean => inspected !== undefined && (inspected.ok ? inspected.atom.kind === 'push' : inspected.kind === 'push' || inspected.push === true);

const LONGEST_LOOK_MS = 5000;

const within = (parent: string, child: string): boolean => {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};
/** Whether one of two folders is the other or holds it. */
const sameTree = (one: string, other: string): boolean => within(one, other) || within(other, one);

/** One name for a whole pattern: two requests are the same pattern exactly when these are equal. */
export function patternKey(atoms: readonly LearnedAtom[]): string {
  return atoms.map(atomKey).sort().join('\n');
}

export class LearnedGate {
  constructor(private readonly deps: LearnedGateDeps) {}

  /**
   * Looks at the repository of a Git command that would run outside the container: the same look a learned
   * rule needs, whether or not learning is switched on. Undefined for any other request. What it finds wrong
   * with the repository is also what the card of an ordinary request warns about.
   */
  async inspectGit(request: ApprovalRequestInput): Promise<GitJudgement | undefined> {
    if (!(request.kind === 'command' && request.action === 'shell' && runsOutsideContainer(request))) return undefined;
    const policy = this.deps.policy(request.botId);
    // Nothing was looked at, so for all this app knows it is a push: a no to it takes the learned pushes away.
    const unknown = this.learning().gitPush ? { push: true as const } : {};
    if (policy === null) return { ok: false, why: 'no-folder', ...unknown };
    const started = performance.now();
    try {
      const found = await judgeGitRequest({ request, policy, push: this.learning().gitPush, ...(this.deps.gitFs !== undefined ? { fs: this.deps.gitFs } : {}) });
      // The look is taken again when the command starts, and there the agent host waits for ten seconds and no longer.
      // Where it takes so long, a rule would only ever end in a refusal.
      if (found.ok && performance.now() - started > (this.deps.longestLookMs ?? LONGEST_LOOK_MS)) return { ok: false, why: 'look-takes-too-long', kind: found.atom.kind };
      return found;
    } catch {
      return { ok: false, why: 'check-failed', ...unknown };
    }
  }

  /**
   * For a request the owner said no to and that has no pattern at that moment: which learned patterns it could
   * have matched, as far as the stored request alone says. For a message: the same mailbox and any of its
   * recipients, of whatever kind. For a Git command: any repository at, above or below the folder it was to
   * start in, `-C` followed. For a push, only what was learned about sending (a no to sending is no no to looking):
   * from the repository it was about, and where the check could not say which one that is, from every one.
   *
   * Null, so nothing is forgotten, wherever a no says nothing about what was learned: a request that is not a
   * bot's own run in the app, or a turn that answers people on a messaging platform (somebody writing to the
   * bot there could otherwise make it ask for something to be declined, and so take the owner's rules away);
   * and a Git command of a kind that is never learned (a no to `reset --hard` is a no to that, not to `status`).
   * One exception on a messaging platform: a push in the owner's own conversation there (`ownersConversation`, which
   * the main process works out for itself). Nobody else writes in it, and a no to sending is a no to sending.
   * `inspected`: what the look at a Git command's repository found, where the caller has it.
   */
  async couldHaveMatched(request: ApprovalRequestInput, inspected?: GitJudgement, ownersConversation = false): Promise<((atom: LearnedAtom) => boolean) | null> {
    if (request.sessionId === undefined) return null;
    if (isMessagingSession(request.sessionId) && !(ownersConversation && isPush(inspected))) return null;
    if (request.kind === 'mail-send') {
      const parsed = MailSendPayload.safeParse(request.payload);
      if (!parsed.success) return null;
      const recipients = new Set([...parsed.data.to, ...parsed.data.cc, ...parsed.data.bcc].map((address) => address.trim().toLowerCase()));
      const domains = new Set([...recipients].map(mailDomainOf));
      const mailboxId = parsed.data.mailboxId;
      return (atom) => atom.type === 'mail' && atom.mailboxId === mailboxId && (atom.to.startsWith('@') ? domains.has(atom.to.slice(1)) : recipients.has(atom.to));
    }
    if (request.kind === 'command' && runsOutsideContainer(request)) {
      // Only a command a rule could have answered, had the repository been in order.
      if (inspected === undefined || !(inspected.ok || inspected.kind !== undefined || inspected.push === true)) return null;
      const push = isPush(inspected);
      // A line of several commands, one with a variable in it, a folder that cannot be read: the owner said no to
      // sending, and which repository it would have been is not known. A rule too few asks once more; one too many sends.
      if (push && !inspected.ok) return (atom) => atom.type === 'git' && atom.kind === 'push';
      const cwd = (request.payload as { cwd?: unknown } | null)?.cwd;
      if (typeof cwd !== 'string' || cwd === '') return null;
      const places = inspected.ok ? [inspected.atom.repo] : await this.bothNames([resolve(inspected.start ?? cwd)]);
      return (atom) => atom.type === 'git' && (!push || atom.kind === 'push') && places.some((place) => sameTree(atom.repo, place));
    }
    return null;
  }

  /**
   * For a push the owner said no to: what other bots learned about sending from the same place. Two bots can be given
   * one folder, and a no to sending from it is about the folder, not about who asked. The repository it was about, and
   * where the check could not say which one that is, every one in a folder the asking bot works in.
   * Only for a request `couldHaveMatched` has an answer for.
   */
  async pushesOfOtherBots(request: ApprovalRequestInput, inspected: GitJudgement | undefined): Promise<(atom: LearnedAtom) => boolean> {
    if (inspected === undefined || !isPush(inspected)) return () => false;
    let places: string[];
    if (inspected.ok) places = [inspected.atom.repo];
    else {
      const policy = this.deps.policy(request.botId);
      places = await this.bothNames(policy === null ? [] : [policy.workspaceRoot, ...policy.writablePaths]);
    }
    return (atom) => atom.type === 'git' && atom.kind === 'push' && places.some((place) => sameTree(atom.repo, place));
  }

  /**
   * Folders by the name they were given and by where they really are on the disk. A rule names its repository by the
   * second, and the two can differ without anybody meaning it: a link, or one of the short names of Windows
   * (`C:\Users\RUNNER~1`).
   */
  private async bothNames(folders: string[]): Promise<string[]> {
    const real = this.deps.gitFs !== undefined ? (path: string) => (this.deps.gitFs as GitCheckFs).realpath(path) : (path: string) => realpath(path);
    return [...folders, ...(await Promise.all(folders.map((folder) => real(folder).catch(() => folder))))];
  }

  get store(): LearnedTrust {
    return this.deps.store;
  }

  private learning(): Settings['approvals']['learning'] {
    return this.deps.settings().approvals.learning;
  }

  /** How many answers in a row make the offer, as the owner set it. */
  needed(): number {
    return this.learning().count;
  }

  /**
   * The pattern a request belongs to, or null when it belongs to none: learning is switched off, the request
   * does not come from a bot's own run in the app, the bot is read only, the turn answers people on a
   * messaging platform, or the request is one a rule must never answer (see `mailPattern` and gitCheck.ts).
   * `admitted`: this very request was let through by its rule already and is only looked at once more before it starts,
   * so the place it took against the daily limit of pushes is its own.
   */
  async judge(request: ApprovalRequestInput, place: LearnPlace, now: Date, inspected?: GitJudgement, admitted = false): Promise<Judged | null> {
    const settings = this.deps.settings();
    if (!settings.approvals.learning.enabled || place.bot.learnsTrust === false) return null;
    if (place.level === 'locked' || place.messaging) return null;
    // A request raised from the Mail page or by the app itself is not a bot's run. Only a run has a conversation.
    if (request.sessionId === undefined) return null;
    if (request.kind === 'mail-send' && request.action === 'send') return this.mailPattern(request, place, settings, now);
    if (request.kind === 'command' && request.action === 'shell' && runsOutsideContainer(request)) return this.gitPattern(request, place, inspected, admitted);
    return null;
  }

  /**
   * Mail. No pattern (so: asked every time, and never counted) for a message that is not the canonical one of
   * a connected mailbox this bot may send from, that has no readable recipient, that answers a thread started
   * by an automatic sender, or that carries a file which is not from the bot's own folder or which arrived
   * from outside, whoever handed it over.
   */
  private async mailPattern(request: ApprovalRequestInput, place: LearnPlace, settings: Settings, now: Date): Promise<Judged | null> {
    const parsed = MailSendPayload.safeParse(request.payload);
    if (!parsed.success) return null;
    const payload = parsed.data;
    const facts = request.facts?.mail;
    if (facts === undefined || request.ruleKey !== `mail:send:${payload.mailboxId}`) return null;
    const mailbox = settings.mail.mailboxes.find((entry) => entry.id === payload.mailboxId);
    if (mailbox === undefined || !mailbox.enabled || payload.from !== mailbox.address.toLowerCase()) return null;
    if (!grantFor(settings, request.botId, mailbox.id).send) return null;
    if (facts.autoSubmittedThread) return null;
    if (payload.attachments.length > 0) {
      // The host says where each file lies; this process looks for itself whether the same content ever came in from outside.
      if (facts.attachmentsOwn !== true) return null;
      for (const file of payload.attachments) if (await this.fromOutside(file.sha256)) return null;
    }
    const atoms = mailAtoms({ mailboxId: mailbox.id, recipients: [...payload.to, ...payload.cc, ...payload.bcc], replyInThread: facts.replyInThread, attachmentCount: payload.attachments.length });
    if (atoms === null) return null;

    // Known means: the bot has a rule for writing to that address. The mailbox's own address is not known by
    // being its own: anybody can put it in the From line of a message they send. What the mailbox really sent
    // is left out of what the host reports, so it never has to be recognised here.
    const known = (address: string): boolean => this.deps.store.knowsAddress(request.botId, mailbox.id, address);
    let held: Judged['held'] = null;
    if (place.level !== 'full') {
      // What the conversation has read, as the agent host kept count of it across its turns. Nothing reported means nothing is known, which is not "nothing was read".
      const read = request.facts?.untrusted;
      if (read === undefined || read.other || read.mailFrom.some((address) => !known(address))) held = 'untrusted-content';
      // A reply answers somebody. If the last thing that came in on that thread is from an address this bot has
      // no rule for, the reply is an answer to a stranger's words, whether or not this run was the one that read them.
      if (payload.inReplyTo !== undefined) {
        const from = facts.latestInboundFrom;
        if (from === undefined || (from !== null && !known(from))) held = 'untrusted-content';
      }
    }
    if (held === null && place.sendGated) held = 'risky-combination';
    if (held === null) {
      const verdict = this.deps.sendRules?.evaluateLearned?.(request, now, { dailyCap: LEARNED_SEND_DAILY_CAP, gateAccepted: place.gateAccepted, reserve: false }) ?? { allow: false as const, reason: 'no-gate' };
      if (!verdict.allow) {
        if (verdict.reason === 'risky-combination') held = 'risky-combination';
        else if (verdict.reason === 'counts-unreadable') held = 'counts-unreadable';
        else if (verdict.reason === 'daily-cap-reached' || verdict.reason === 'mailbox-daily-limit-reached') held = 'daily-cap';
        // Anything else is not about this moment: the message is not one a rule may answer.
        else return null;
      }
    }
    return { atoms, held };
  }

  /** Git outside the container. Everything about the command and its repository is decided in gitCheck.ts. */
  private async gitPattern(request: ApprovalRequestInput, place: LearnPlace, inspected: GitJudgement | undefined, admitted: boolean): Promise<Judged | null> {
    // A rule answers for a Git command only while the owner is at the app, unless they switched on that it also
    // does while they are away. With nobody present, a command no rule answers is refused (inbox.ts).
    const alone = this.learning().gitAlone;
    if (request.unattended && !alone) return null;
    const judged = inspected ?? (await this.inspectGit(request));
    if (judged === undefined || !judged.ok) return null;
    // Outside the container a command has the network whatever its kind says. A bot the rule on risky
    // combinations holds back gets nothing that reaches outside without the owner.
    if (place.networkGated) return { atoms: [judged.atom], held: 'risky-combination' };
    if (judged.atom.kind === 'push') {
      if (place.sendGated) return { atoms: [judged.atom], held: 'risky-combination' };
      // A push can carry anything the bot can read. So one never goes by rule once the conversation has read what
      // somebody else wrote. Stricter than for mail in two ways: it holds at Full auto as well, and mail from
      // anybody counts, because no address is "known" to a repository. Nothing reported means nothing is known.
      const read = request.facts?.untrusted;
      if (read === undefined || read.other || read.mailFrom.length > 0) return { atoms: [judged.atom], held: 'untrusted-content' };
      if (this.deps.store.pushesLately(request.botId) - (admitted ? 1 : 0) >= LEARNED_PUSH_DAILY_CAP) return { atoms: [judged.atom], held: 'daily-cap' };
    }
    // "At the app" is the agent host's word as far as `unattended` goes: a chat the owner started stays attended
    // after they closed the window to the notification area or walked away with it minimised. What the main
    // process can see is its own window. Not shown: the command asks, as it would without a rule.
    if (!alone && !this.ownerAtWindow()) return { atoms: [judged.atom], held: 'window-away' };
    // What the repository holds is what the command finds only while nobody else can write there (agent-host/tools/folderTurns.ts).
    if (request.facts?.folderQuiet !== true) return { atoms: [judged.atom], held: 'folder-in-use' };
    return { atoms: [judged.atom], held: null, ...(judged.ownWords === true && this.learning().gitPush ? { ownWords: true as const } : {}) };
  }

  /** The main process's own look at whether its window is shown. Anything but a clear yes is a no. */
  private ownerAtWindow(): boolean {
    try {
      return this.deps.ownerAtWindow?.() === true;
    } catch {
      return false;
    }
  }

  /**
   * The last look before a request goes by rule. For mail and for a push this takes a place against the daily
   * caps, so two judged at the same moment cannot both take the last one. False means: ask.
   */
  async admit(request: ApprovalRequestInput, place: LearnPlace, now: Date, judged: Judged): Promise<boolean> {
    if (judged.atoms.some((atom) => atom.type === 'git' && atom.kind === 'push')) return this.deps.store.takePush(request.botId).catch(() => false);
    if (request.kind !== 'mail-send') return true;
    try {
      return this.deps.sendRules?.evaluateLearned?.(request, now, { dailyCap: LEARNED_SEND_DAILY_CAP, gateAccepted: place.gateAccepted })?.allow === true;
    } catch {
      return false;
    }
  }

  /**
   * What a waiting card of a Git command says now, from the pattern it was drawn with: the count moves with the
   * owner's answers, the pattern does not, and the repository is not looked through again for it (that look is
   * for the moment a rule would answer and the moment the owner answers). Undefined when nothing is to be said
   * any more: learning was switched off, or the bot was set to read only. `drawnHeld`: why the card said it
   * asks when it was drawn. That stays true of this request, also once the owner is back at the window and
   * reads it, the folder is no longer in use, or the day has gone by.
   */
  gitProgressFromShown(botId: string, shown: readonly LearnedAtom[], place: LearnPlace, drawnHeld?: LearnProgress['held']): LearnProgress | undefined {
    const settings = this.deps.settings();
    if (!settings.approvals.learning.enabled || place.bot.learnsTrust === false || place.level === 'locked' || place.messaging) return undefined;
    if (shown.length === 0 || shown.some((atom) => atom.type !== 'git')) return undefined;
    return this.progress(botId, { atoms: [...shown], held: place.networkGated ? 'risky-combination' : drawnHeld === undefined || drawnHeld === 'risky-combination' ? null : drawnHeld }, place);
  }

  /** What the card of a request that asks should say about its pattern. */
  progress(botId: string, judged: Judged, place: LearnPlace): LearnProgress {
    const needed = this.needed();
    const open = this.deps.store.uncovered(botId, judged.atoms);
    const count = this.deps.store.count(botId, judged.atoms);
    const offered = open.length > 0 && count >= needed;
    const domains = offered ? this.domainsOf(open) : [];
    return {
      atoms: open.length > 0 ? open : judged.atoms,
      pattern: judged.atoms,
      count,
      needed,
      offered,
      ...(domains.length > 0 ? { domains } : {}),
      ...(place.level === 'full' && !judged.atoms.some(ownClickOnly) ? { automatic: true } : {}),
      // Covered, and asking all the same: the card says why.
      ...(open.length === 0 && judged.held !== null ? { held: judged.held } : {}),
    };
  }

  /** The domains "anyone at …" may be chosen for: those of the parts not covered yet, never a public mail provider. */
  domainsOf(atoms: readonly LearnedAtom[]): string[] {
    const domains = new Set<string>();
    for (const atom of atoms) if (atom.type === 'mail' && domainAtom(atom) !== null) domains.add(mailDomainOf(atom.to));
    return [...domains].sort();
  }

  rules(): LearnedRule[] {
    return this.deps.store.rules();
  }

  private async fromOutside(sha256: string): Promise<boolean> {
    if (this.deps.cameFromOutside !== undefined) return this.deps.cameFromOutside(sha256);
    const dir = this.deps.quarantineDir;
    // No way to look means not shown to be the bot's own.
    if (dir === undefined || !/^[0-9a-f]{64}$/.test(sha256)) return true;
    try {
      await access(join(dir, sha256));
      return true;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code !== 'ENOENT';
    }
  }
}
