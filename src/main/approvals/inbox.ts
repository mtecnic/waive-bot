import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import type { ApprovalChoice, ApprovalDecision, ApprovalItem, ApprovalScope, Grant } from '../../shared/approvals';
import { ApprovalRequestInput, ApprovalToken, isDeferredKind } from '../../shared/approvals';
import type { AuditInput } from '../../shared/audit';
import { canonicalJson } from '../../shared/canonical';
import type { BotDefinition } from '../../shared/bots';
import type { PermissionPreset } from '../../shared/sandbox';
import { levelAtLeast, levelInForce } from '../../shared/sandbox';
import { OWNER_DM_WAIT_MS } from '../../shared/discordApprovals';
import { HOME_SECURE_WAIT_MS, homeSecureMayAsk } from '../../shared/homeAssistant';
import { isMessagingSession } from '../../shared/sessions';
import type { Settings } from '../../shared/settings';
import { stricterPreset } from '../../shared/goals';
import { findBot } from '../../shared/settings';
import { trifectaGate } from '../../shared/trifecta';
import type { TrifectaGate, TrifectaFacts } from '../../shared/trifecta';
import type { AuditLog } from '../audit/auditLog';
import { quarantineFile, readFileIfExists, writeFileAtomic } from '../settingsStore';
import { sheetTickFor } from '../sheetTicks';
import type { TickedRows } from '../sheetTicks';
import { payloadHash } from './hash';
import { SheetRowCount } from './sheetRowCount';
import type { LearnedAtom, LearnedNotice, LearnedRule, LearnProgress } from '../../shared/learnedTrust';
import { isPush, ownClickOnly, patternKey } from './learnedGate';
import type { Judged, LearnedGate, LearnPlace } from './learnedGate';
import type { ConnectionGone } from './rules';
import { connectionOfRuleKey, GATE_HELD_CLASSES, grantCovers, HOME_CLASSES, LEARNED_TRUST_REASONS, levelUnderGate, mustAlwaysAsk, resolveRequest, ruleFor, runsOutsideContainer } from './rules';

/**
 * The standing send rules (see sendRules.ts). Deterministic code in the main
 * process: it is handed the request exactly as the inbox received it and
 * answers from settings and its own counters. Nothing a model wrote takes
 * part beyond being the message that is judged.
 */
export interface SendRuleGate {
  evaluate(request: ApprovalRequestInput, now: Date): { allow: true; ruleId: string } | { allow: false; reason: string };
  /** A send was let through (by a rule or by the owner) and is about to happen: count it against the daily caps. */
  noteSend(request: ApprovalRequestInput): Promise<void>;
  /**
   * The same gate for a send that a learned rule covers (learned.ts): the same checks of the mailbox, the same
   * counts, the same "counts unreadable means no" and the mailbox's own daily ceiling, with `dailyCap` in the
   * place of a written rule's cap. Which recipients are covered is not decided here. `gateAccepted`: the owner
   * ticked "I accept this risk" for every bot the request is held to. `reserve: false` only asks, and holds
   * no place against the caps.
   */
  evaluateLearned?(request: ApprovalRequestInput, now: Date, options: { dailyCap: number; gateAccepted: boolean; reserve?: boolean }): { allow: true } | { allow: false; reason: string };
}

export interface ApprovalInboxDeps {
  /** approvals/ under the profile folder: inbox.json and grants.json live here. */
  dir: string;
  settings(): Settings;
  audit: Pick<AuditLog, 'append'>;
  /** Whether commands run inside an operating-system sandbox on this machine. */
  commandsContained(): boolean;
  /**
   * Whether that sandbox also keeps a command from reading protected places (`commandsFullyContained`). Only
   * then does a level let a command run by itself. Absent means the same answer as `commandsContained`.
   */
  commandsFullyContained?(): boolean;
  /**
   * Whether that sandbox keeps in a program nobody has looked at (`holdsAnyProgram`). Only then does "Full auto"
   * let a script or a delete by command run by itself. Absent means it does not.
   */
  programsHeld?(): boolean;
  /** What this computer was measured to do, for SEC5 (shared/trifecta.ts). Absent means nothing was measured: the strict answer. */
  trifectaFacts?(): TrifectaFacts;
  now(): Date;
  /** Test builds only: replaces the expiry from settings. */
  expiryMsOverride?: number;
  /** Called with everything still waiting whenever the inbox changes. */
  onChange(items: ApprovalItem[]): void;
  /** Consulted for a send that would otherwise be put to the owner. Absent means every send asks. */
  sendRules?: SendRuleGate;
  /**
   * The owner allowed a queued request of a kind the host carries out later
   * (DEFERRED_KINDS). Called after the single-use permission for its payload
   * is saved, so the host can ask again at once and be let through.
   */
  onQueuedApproved?(item: ApprovalItem): void;
  /** The owner dismissed such a request: the host can mark the draft or event as not going ahead. */
  onQueuedDenied?(item: ApprovalItem): void;
  /**
   * Learned trust (learnedGate.ts): the owner's answers for sending and for Git outside the container are
   * counted, and a rule made of them answers before a person is asked. Absent: nothing is counted and every
   * such request asks, as it did before learned trust existed.
   */
  learned?: LearnedGate;
  /** A learned rule was made without a button, at Full auto: the owner is told, once, with a way to take it back. */
  onLearned?(notice: LearnedNotice): void;
  /**
   * A request has just started waiting for a person: it is saved, recorded and listed, and its asker is told
   * the same. Not called for a request answered at once or queued for later. Whoever listens (the owner's
   * direct messages on Discord or Telegram, ownerApprovals.ts) is only told; it can answer through `decide` and no other way.
   */
  onWaiting?(item: ApprovalItem): void;
  /**
   * A request was left for later by a run with nobody present: it is saved, recorded and listed, and nothing
   * runs. Not called when the same request was already waiting. As with `onWaiting`, whoever listens is only told.
   */
  onQueued?(item: ApprovalItem): void;
  /**
   * Whether the owner is at the other end of this conversation on a messaging platform, so that a request from
   * it may be waited on. Asked only for a request that comes from such a conversation and says somebody is
   * there. The agent host says so for a turn that answers the owner's own direct messages; this is the main
   * process's own look at its settings (is answering from there switched on, for this bot, on that platform).
   * False, a fault, or nobody to ask: the request is left for later, as every request from a messaging platform
   * was before. Absent (tests of the inbox alone): the request is taken as it says.
   */
  ownerAtMessaging?(request: ApprovalRequestInput): boolean;
  /** A request left the inbox: how it ended and, for an answer, where it was given. Called after the list was told. */
  onSettled?(item: ApprovalItem, how: Settled): void;
}

/**
 * Where an answer was given. 'app': the app's own window, which is the only place that can count toward
 * learned trust or make a learned rule. 'discord' and 'telegram': a button in the owner's own direct messages
 * there, checked by the main process (ownerApprovals.ts) before it comes here.
 */
export type AnswerOrigin = 'app' | 'discord' | 'telegram';
const ANSWERED_FROM: Record<AnswerOrigin, string> = { app: '', discord: '; answered from Discord', telegram: '; answered from Telegram' };

/** How a request ended. `origin` is there for an answer a person gave, and for a request their answer for the task covered. */
export interface Settled {
  outcome: 'approved' | 'denied' | 'expired' | 'cancelled';
  origin?: AnswerOrigin;
  /** For a yes the owner gave to this very request: what it covers. Absent for a request another answer covered. */
  scope?: ApprovalScope;
}

/** The request a stored item was made from: the item without what this process added to it. */
function requestOf(item: ApprovalRequestInput & Partial<ApprovalItem>): ApprovalRequestInput {
  const { learn: _shown, id: _id, botName: _name, payloadText: _text, payloadHash: _hash, createdAt: _at, expiresAt: _until, state: _state, repositoryConcern: _concern, ...asked } = item;
  return asked;
}

const STORE_VERSION = 1;

/** The SEC5 gate for a bot. A fault while working it out is the strict answer, never the lax one. */
function readGate(settings: Settings, botId: string, facts: TrifectaFacts): TrifectaGate {
  try {
    return trifectaGate(settings, botId, facts);
  } catch {
    return { networkAsks: true, sendRulesOff: true, mcpReadAsks: true, gatewayWordsOnly: true };
  }
}
/**
 * The settings as the rule on risky combinations should read them for one request: with the asking bot at the
 * level this request really runs at, when a chat set it looser than the bot. What a level runs without asking
 * counts as a way out (shared/trifecta.ts), so the rule must be judged on the level in force, not on the one
 * that is stored. A stricter chat changes nothing here: the bot's other conversations still run at its own level.
 */
function settingsAtLevel(settings: Settings, bot: BotDefinition, level: PermissionPreset): Settings {
  if (level === bot.preset || !levelAtLeast(level, bot.preset)) return settings;
  return { ...settings, bots: settings.bots.map((entry) => (entry.id === bot.id ? { ...entry, preset: level } : entry)) };
}

/**
 * Whether the owner accepted the risk for this bot: the box "I accept this risk for this bot", which exists at
 * "Full auto" only. It counts while the bot itself is set to Full auto and the request runs at that level; set
 * to anything stricter, by the owner or by a chat, the box means nothing.
 */
function acceptsGateRisk(bot: BotDefinition, level: PermissionPreset): boolean {
  return level === 'full' && bot.preset === 'full' && bot.acceptsGateRisk === true;
}

/** How long a request from an unattended run stays in the inbox, and how long the "next time" permission it becomes lasts. */
export const QUEUED_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
/** How long "allow next time" lasts when it was given from Discord or Telegram for a request from a turn that answered people on a messaging platform. */
export const MESSAGING_NEXT_RUN_LIFETIME_MS = 60 * 60 * 1000;
/** A token is used at once by the action it was issued for; this only bounds a stuck caller. */
export const TOKEN_LIFETIME_MS = 5 * 60 * 1000;
/** "For this task" does not outlive a working day; a task still going after that asks again. */
const TASK_GRANT_LIFETIME_MS = 24 * 60 * 60 * 1000;
/** A runaway bot cannot bury the inbox or grow its file without bound. */
const MAX_OPEN_ITEMS = 500;
const MAX_GRANTS = 2000;
/** setTimeout cannot wait longer than this. */
const MAX_TIMER_MS = 2 ** 31 - 1;

const StoredItem = ApprovalRequestInput.extend({
  id: z.string().min(1).max(96),
  botName: z.string().max(80),
  payloadText: z.string(),
  payloadHash: z.string().regex(/^[0-9a-f]{64}$/),
  createdAt: z.string(),
  expiresAt: z.string().optional(),
  state: z.enum(['pending', 'queued']),
  // What this process found in the repository of a Git command when the request came in (a short code).
  repositoryConcern: z.string().max(120).optional(),
});
const InboxFile = z.object({ version: z.literal(STORE_VERSION), items: z.array(StoredItem) });

const StoredGrant = z.object({
  id: z.string().min(1).max(96),
  botId: z.string().min(1).max(64),
  ruleKey: z.string().min(1).max(500),
  scope: z.enum(['always-allow', 'next-run']),
  payloadHash: z.string().optional(),
  createdAt: z.string(),
  expiresAt: z.string().optional(),
});
const GrantsFile = z.object({ version: z.literal(STORE_VERSION), grants: z.array(StoredGrant) });

interface Waiter {
  requestRef: string;
  resolve(decision: ApprovalDecision): void;
}

interface IssuedToken {
  token: ApprovalToken;
  used: boolean;
  /** What the token was issued for, so a redeemed send can be counted. */
  request: ApprovalRequestInput;
  /** The owner's tick for a spreadsheet that gave this yes. It is looked at again when the token is used. */
  tick?: TickedRows;
  /** The Git pattern of the learned rule that gave this yes. The rule is asked once more when the token is used (`redeem`). */
  git?: Extract<LearnedAtom, { type: 'git' }>;
}

/**
 * The approvals inbox. It lives in the main process, outside the agent host:
 * the host can ask, and that is all it can do. A request is answered by a
 * rule, by a standing grant, or by the user through the app's own window;
 * text from a model, a file, a web page, an email or a chat message can never
 * create, change or answer one. An unattended run is answered `queued` at
 * once and the request waits for the user; it never blocks and nothing runs.
 *
 * What the inbox shows is composed here from the action itself: the payload
 * text and its hash are computed from `input.payload`, never taken from the
 * asker. An approval is bound to that hash and to one request id.
 *
 * Every decision, whoever made it, is written to the audit log before it is
 * returned, so a crash cannot leave an action that ran with no record of who
 * allowed it. If the record cannot be written, the answer is no.
 */
export class ApprovalInbox {
  private readonly items = new Map<string, ApprovalItem>();
  private readonly waiters = new Map<string, Waiter>();
  private readonly tokens = new Map<string, IssuedToken>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private grantList: Grant[] = [];
  /** One line of work at a time: two decisions, or a decision and an expiry, never interleave. */
  private queue: Promise<unknown> = Promise.resolve();

  /** Rows added by the owner's tick for a spreadsheet, per day. Made here, so that no inbox is without it. */
  private readonly sheetRows: SheetRowCount;

  constructor(private readonly deps: ApprovalInboxDeps) {
    this.sheetRows = new SheetRowCount(deps.dir);
  }

  /**
   * Reads what was waiting when the app last closed. A request that was
   * waiting on a person belonged to an agent host that is gone, so it is
   * cancelled; a request queued by an unattended run is still there (it was
   * raised at night, it is there in the morning, and nothing has run).
   */
  load(): Promise<void> {
    return this.enqueue(async () => {
      const storedItems = await readStore(this.inboxFile, InboxFile);
      const storedGrants = await readStore(this.grantsFile, GrantsFile);
      const now = this.deps.now().getTime();
      let dropped = false;
      this.items.clear();
      for (const stored of storedItems?.items ?? []) {
        const item = stored as ApprovalItem;
        // What is shown and what is hashed are recomputed, never trusted from the file.
        let hash: string;
        try {
          hash = payloadHash(item.payload);
        } catch {
          dropped = true;
          continue;
        }
        if (hash !== item.payloadHash || item.state === 'pending' || isPast(item.expiresAt, now)) {
          dropped = true;
          const status = item.state === 'pending' ? 'cancelled' : hash !== item.payloadHash ? 'discarded' : 'expired';
          await this.record(item, status, 'app-restart');
          continue;
        }
        this.items.set(item.id, { ...item, payloadText: payloadTextOf(item.payload) });
      }
      this.grantList = (storedGrants?.grants ?? []).filter((grant) => !isPast(grant.expiresAt, now)).map((grant) => ({ ...grant }));
      // What a card says about learned trust is never read from the file: it is worked out again from this process's own records.
      await this.refreshLearn(undefined, true);
      if (dropped) await this.saveItems();
      for (const item of this.items.values()) this.armExpiry(item);
      this.changed();
    });
  }

  /**
   * `requestRef` identifies the asking side's request, so it can withdraw it.
   *
   * `onWaiting` is called once, with the request's id, when the request has been put to a person and is
   * waiting for the answer. It is not called for a request answered at once: one a rule or a standing
   * permission allows, one that is refused, or one from an unattended run, which is queued. It tells the
   * asker what to show while it waits and nothing else; the decision is still what this method resolves to.
   */
  request(input: ApprovalRequestInput, requestRef: string, onWaiting?: (approvalId: string) => void): Promise<ApprovalDecision> {
    let wait: Promise<ApprovalDecision> | null = null;
    return this.enqueue(async (): Promise<ApprovalDecision> => {
      const parsed = ApprovalRequestInput.safeParse(input);
      if (!parsed.success) return denied('malformed-request');
      let asked = parsed.data;
      // A turn on a messaging platform is waited on in one case only: the owner's own direct messages, where
      // answering from there is switched on. Whatever else says somebody is there is left for later instead.
      if (!asked.unattended && isMessagingSession(asked.sessionId) && this.deps.ownerAtMessaging !== undefined) {
        let there = false;
        try {
          there = this.deps.ownerAtMessaging(asked);
        } catch (err) {
          logFault(err);
        }
        if (!there) asked = { ...asked, unattended: true };
      }
      const settings = this.deps.settings();
      const bot = findBot(settings, asked.botId);
      if (bot === undefined) return this.refuse(asked, '', 'unknown-bot');
      // Work on a goal: the asker is held to the rights of every bot above it as well (shared/goals.ts). A bot
      // of that chain that no longer exists cannot be asked about, so the request is refused, not waved through.
      const chainIds = [...new Set((asked.delegated?.chain ?? []).filter((id) => id !== asked.botId))];
      const above = chainIds.map((id) => findBot(settings, id));
      if (above.some((holder) => holder === undefined)) return this.refuse(asked, '', 'unknown-bot');
      const holders = above.filter((holder) => holder !== undefined);

      const now = this.deps.now();
      // A chat may run stricter or looser than its bot, as the user set it there; a read-only bot stays read only,
      // and with nobody present only a stricter one counts. For work on a goal, the strictest level of the asker
      // and every bot above it.
      const own = levelInForce(bot.preset, asked.chatPreset, asked.unattended);
      const level = holders.reduce((strictest, holder) => stricterPreset(strictest, holder.preset), own);
      // People on a messaging platform: a level gives such a turn nothing it did not have before (rules.ts).
      const messaging = isMessagingSession(asked.sessionId);

      // SEC5: for a bot that reads strangers' content, holds private data and has a way out, without the owner's
      // explicit yes for that combination, nothing that reaches outside runs unasked, whatever its level:
      // - a request to reach an address, and an add-on tool marked as only looking, ask every time. The marked
      //   tool is judged like any other add-on tool, no standing "always" answers for either, and none is offered;
      // - a light, music, a plug, a scene or the heating of the owner's home asks every time: an "always" they gave
      //   does not answer and none is offered. The words of a stranger the bot has just read should not work the
      //   house on a yes that was given for something else;
      // - everything else "Trusted" and "Full auto" would run that reaches outside is judged by the row of "Auto
      //   inside its folder" (levelUnderGate).
      // Decided here by code, on settings. The rule applies when it holds back the asker or any bot above it.
      // The one way round it is the owner's own "I accept this risk" at Full auto, and for work on a goal only
      // when every bot of the chain has it: one bot's yes is never another bot's.
      const strictClass = asked.action === 'mcp-read' || asked.action === 'network';
      // What this level would run without asking, of the classes that reach outside.
      const widened = GATE_HELD_CLASSES.has(asked.action) && ruleFor(level, asked.action, messaging) === 'allow';
      // A lock or a door is not among these: it asks every time as it is, whatever the rule says about the bot.
      const oneByOne = asked.action === 'home-control' || asked.action === 'home-switch';
      let gateHolds = false;
      let strictlyHeld = false;
      let alwaysHeld = false;
      if (strictClass || widened || oneByOne) {
        const facts = this.deps.trifectaFacts?.() ?? {};
        const gates = [readGate(settingsAtLevel(settings, bot, own), bot.id, facts), ...holders.map((holder) => readGate(settings, holder.id, facts))];
        const accepted = [bot, ...holders].every((entry) => acceptsGateRisk(entry, level));
        if (!accepted) {
          const mcpHeld = gates.some((entry) => entry.mcpReadAsks);
          const networkHeld = gates.some((entry) => entry.networkAsks);
          strictlyHeld = (asked.action === 'mcp-read' && mcpHeld) || (asked.action === 'network' && networkHeld);
          alwaysHeld = oneByOne && networkHeld;
          gateHolds = strictlyHeld || alwaysHeld || (widened && (asked.action === 'mcp-call' || asked.action === 'mcp-read' ? mcpHeld : networkHeld));
        }
      }
      const readRegated = strictlyHeld && asked.action === 'mcp-read';
      // Only the main process says a request is held by the rule; whatever the asker put there is dropped.
      const { safetyGate: _claimed, ...otherFacts } = asked.facts ?? {};
      const gateFacts = gateHolds ? { ...otherFacts, safetyGate: true } : otherFacts;
      const request: ApprovalRequestInput = {
        ...asked,
        ...(readRegated ? { action: 'mcp-call' as const } : {}),
        // What does not offer "always" is not answered by one given earlier either (`grantCovers`).
        // For a spreadsheet none is ever offered, whatever the asker says: the owner has a tick for that (sheetTicks.ts).
        ...(strictlyHeld || alwaysHeld || asked.action === 'sheet-write' ? { alwaysAllowOffered: false } : {}),
        ...(asked.facts !== undefined || gateHolds ? { facts: gateFacts } : {}),
      };

      let hash: string;
      let payloadText: string;
      try {
        hash = payloadHash(request.payload);
        payloadText = payloadTextOf(request.payload);
      } catch {
        // A payload with no canonical form cannot be bound to an approval.
        return this.refuse(request, '', 'unhashable-payload');
      }

      const preset = gateHolds ? levelUnderGate(level, request.action) : level;
      // An "always" the owner gave the asker lets work on a goal through only when the same "always" was given
      // to every bot above it: otherwise a lead could borrow a helper's standing yes for something it would
      // itself be asked about. A yes for this task or for this exact payload is the owner's answer to this work.
      const standing = (grant: Grant): boolean =>
        grant.scope !== 'always-allow' || holders.every((holder) => this.grantList.some((other) => other.scope === 'always-allow' && other.botId === holder.id && other.ruleKey === grant.ruleKey));
      const resolution = resolveRequest({
        preset,
        request,
        commandsContained: this.deps.commandsContained(),
        ...(this.deps.commandsFullyContained !== undefined ? { commandsFullyContained: this.deps.commandsContained() && this.deps.commandsFullyContained() } : {}),
        programsHeld: this.deps.programsHeld?.() === true,
        messaging,
        // A strictly held request can be let through only by a yes to this exact payload.
        // The same for the owner's home when other people on a messaging platform ask: "always" was said to the bot, not to them.
        // (Where the rule on risky combinations holds one of these, a yes for this very action in this task still counts.)
        grants: strictlyHeld || (messaging && asked.unattended && HOME_CLASSES.has(asked.action)) ? this.grantList.filter((grant) => grant.scope === 'next-run') : holders.length > 0 ? this.grantList.filter(standing) : this.grantList,
        nowMs: now.getTime(),
      });

      if (resolution.outcome === 'deny') return this.refuse(request, hash, resolution.reasonCode);

      if (resolution.outcome === 'allow') {
        const viaGrant = resolution.via === 'grant' ? resolution.grant : undefined;
        if (viaGrant?.scope === 'next-run') {
          // Single use: gone, and saved as gone, before the yes is given.
          this.grantList = this.grantList.filter((grant) => grant.id !== viaGrant.id);
          await this.saveGrants();
        }
        const scope: ApprovalScope = viaGrant === undefined || viaGrant.scope === 'next-run' ? 'allow-once' : viaGrant.scope;
        const approvalId = newId();
        const recorded = await this.recordStrict({
          ...auditBase(request, hash),
          status: viaGrant === undefined ? 'allowed-by-rule' : 'allowed-by-grant',
          detail: viaGrant === undefined ? `preset ${preset}${messaging ? ' (messaging)' : ''}; approval ${approvalId}` : `grant ${viaGrant.id} (${viaGrant.scope}); approval ${approvalId}`,
        });
        if (!recorded) return denied('audit-unavailable');
        return { outcome: 'approved', token: this.issueToken(approvalId, hash, scope, request, now), via: resolution.via };
      }

      // Rows for a spreadsheet the owner ticked for exactly that have one way past a person (main/sheetTicks.ts). It
      // is looked at after the level had its say, so a bot that may only read stays there. The rule on risky
      // combinations does not take it back: the owner said yes to this way out by itself, next to a warning, and
      // the tick counts as a way out for everything else that rule holds. Past the day's number of rows for that
      // spreadsheet (sheetRowCount.ts) the owner is asked like anybody without a tick.
      if (request.action === 'sheet-write') {
        const tick = this.tickCovering(request);
        const approvalId = newId();
        if (tick !== null && this.sheetRows.reserve(approvalId, tick.spreadsheetId, tick.rows, now, now.getTime() + TOKEN_LIFETIME_MS)) {
          const recorded = await this.recordStrict({
            ...auditBase(request, hash),
            status: 'allowed-by-sheet-tick',
            detail: `ticked by the owner for spreadsheet ${tick.spreadsheetId}; approval ${approvalId}${request.unattended ? '; nobody was present' : ''}`,
          });
          if (!recorded) {
            this.sheetRows.release(approvalId);
            return denied('audit-unavailable');
          }
          return { outcome: 'approved', token: this.issueToken(approvalId, hash, 'allow-once', request, now, tick), via: 'rule' };
        }
      }

      // A send that must be asked has one way past a person: a standing send rule the owner wrote, judged here by code.
      // This is also the one place where an answer learned from what the owner allowed before would be consulted,
      // for the reasons named in LEARNED_TRUST_REASONS (rules.ts): after the level and every grant have had their
      // say, before a person is asked, and never for a request the rule on risky combinations holds.
      if (request.action === 'send' && this.deps.sendRules !== undefined) {
        let verdict: ReturnType<SendRuleGate['evaluate']>;
        try {
          verdict = this.deps.sendRules.evaluate(request, now);
          // Work on a goal sends without asking only where a standing rule lets every bot above the asker send
          // this very message too. A helper's send rule is not the lead's.
          for (const holder of holders) {
            if (!verdict.allow) break;
            const theirs = this.deps.sendRules.evaluate({ ...request, botId: holder.id }, now);
            if (!theirs.allow) verdict = { allow: false, reason: 'not-allowed-for-lead' };
          }
        } catch (err) {
          // A fault while judging is "no rule matched": the owner is asked.
          logFault(err);
          verdict = { allow: false, reason: 'rule-error' };
        }
        if (verdict.allow) {
          const approvalId = newId();
          const recorded = await this.recordStrict({
            ...auditBase(request, hash),
            status: 'allowed-by-send-rule',
            detail: `send rule ${verdict.ruleId.slice(0, 64)}; approval ${approvalId}`,
          });
          if (!recorded) return denied('audit-unavailable');
          return { outcome: 'approved', token: this.issueToken(approvalId, hash, 'allow-once', request, now), via: 'rule' };
        }
      }

      // A command that would run outside the protective container is never left waiting for later: by the time
      // somebody answered, it would run with nobody watching. Nor does a learned rule answer for it, unless the
      // owner switched on that Git rules also answer while they are away (off unless they do); then it is refused
      // a few lines down where no rule covers it. The host refuses it before asking; this is the same rule held
      // here, where the decision is made.
      const outsideAlone = request.unattended && runsOutsideContainer(request);
      const learning = settings.approvals.learning;
      if (outsideAlone && !(learning.enabled && learning.gitAlone && !messaging)) return this.refuse(request, hash, 'outside-container-unattended');
      // Nor is a lock, a door or a script of the owner's home: a yes given hours later would open it hours later.
      // Here it is not enough that the asker says somebody is there. A goal says so for as long as it runs, and so
      // do its helpers, while the owner has long gone; so what counts is the kind of conversation (`homeSecureMayAsk`).
      if (request.action === 'home-secure' && !homeSecureMayAsk(request)) return this.refuse(request, hash, 'home-secure-unattended');

      // Learned trust: a send, or a Git command outside the container, that the owner has allowed the same way
      // several times in a row and then chose to stop being asked about (learned.ts). Consulted here and nowhere
      // else: after the level and every grant have had their say, only for the two reasons named in
      // LEARNED_TRUST_REASONS, and never for a request the rule on risky combinations holds. Everything it
      // decides on is this process's own: the request as stored here, settings, the repository's files as they
      // are on disk now, and the record of the owner's own answers.
      let learn: LearnProgress | undefined;
      /** Something about the repository of a Git command that the card should warn about, whoever answers. */
      let repositoryConcern: string | undefined;
      // The repository is looked at once, for the rule and for the card alike, and for the card also where no
      // rule could apply: what it finds can run a program for an owner who clicks Allow just the same.
      let inspected: Awaited<ReturnType<LearnedGate['inspectGit']>>;
      if (this.deps.learned !== undefined && resolution.mustAsk !== null) {
        try {
          inspected = await this.deps.learned.inspectGit(request);
          if (inspected !== undefined && !inspected.ok) repositoryConcern = inspected.repository === true ? inspected.why : inspected.concern;
        } catch (err) {
          logFault(err);
        }
      }
      if (this.deps.learned !== undefined && resolution.mustAsk !== null && LEARNED_TRUST_REASONS.includes(resolution.mustAsk) && !gateHolds) {
        const place = this.placeOf(bot, holders, own, level, messaging, settings);
        let judged: Judged | null = null;
        try {
          judged = await this.deps.learned.judge(request, place, now, inspected);
        } catch (err) {
          // A fault while judging is "no pattern": the owner is asked.
          logFault(err);
        }
        if (judged !== null) {
          const rules = this.deps.learned.store.covering(bot.id, judged.atoms);
          if (rules !== null && judged.held === null && (await this.deps.learned.admit(request, place, now, judged))) {
            const approvalId = newId();
            const recorded = await this.recordStrict({
              ...auditBase(request, hash),
              status: 'allowed-by-learned-rule',
              detail: `learned rule ${rules.map((rule) => rule.id).join(', ').slice(0, 400)}; approval ${approvalId}${request.unattended ? '; nobody was present' : ''}${runsOutsideContainer(request) ? '; runs outside the container' : ''}`,
            });
            if (!recorded) return denied('audit-unavailable');
            this.deps.learned.store.noteUsed(rules);
            const git = judged.atoms.find((atom) => atom.type === 'git');
            const token = this.issueToken(approvalId, hash, 'allow-once', request, now);
            const issued = this.tokens.get(approvalId);
            if (git !== undefined && issued !== undefined) issued.git = git;
            return { outcome: 'approved', token, via: 'rule', ...(git !== undefined ? { repository: git.repo } : {}), ...(judged.ownWords === true ? { ownWords: true as const } : {}) };
          }
          learn = this.deps.learned.progress(bot.id, judged, place);
        }
      }

      // Nobody is there and no rule answered: such a command is refused, never left waiting.
      if (outsideAlone) return this.refuse(request, hash, 'outside-container-unattended');

      // Only a person can answer from here.
      const open = [...this.items.values()];
      if (request.unattended) {
        // A routine that asks for the same thing every hour is one line in the inbox, not twenty.
        const same = open.find((item) => item.state === 'queued' && item.botId === request.botId && item.ruleKey === request.ruleKey && item.payloadHash === hash);
        if (same !== undefined) {
          await this.record(request, 'queued-again', `approval ${same.id}`, hash);
          return { outcome: 'queued', approvalId: same.id };
        }
      }
      if (open.length >= MAX_OPEN_ITEMS) return this.refuse(request, hash, 'inbox-full');

      // The owner's direct-message turn waits for a bounded time; then the turn goes on without an answer. A lock or
      // a door waits a few minutes and no longer, wherever it was asked: the owner may have left the chat since.
      const patience = Math.min(this.expiryMs(), messaging ? OWNER_DM_WAIT_MS : Infinity, request.action === 'home-secure' ? HOME_SECURE_WAIT_MS : Infinity);
      const lifetime = request.unattended ? QUEUED_LIFETIME_MS : patience;
      const item: ApprovalItem = {
        ...request,
        id: newId(),
        botName: bot.name,
        payloadText,
        payloadHash: hash,
        createdAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + lifetime).toISOString(),
        state: request.unattended ? 'queued' : 'pending',
        ...(learn !== undefined ? { learn } : {}),
        ...(repositoryConcern !== undefined ? { repositoryConcern: repositoryConcern.slice(0, 120) } : {}),
      };
      this.items.set(item.id, item);
      await this.saveItems();
      await this.record(item, item.state === 'queued' ? 'queued' : 'asked', `approval ${item.id}${resolution.mustAsk !== null ? `; ${resolution.mustAsk}` : ''}${gateHolds ? '; held by the rule on risky combinations' : ''}`);
      this.armExpiry(item);
      this.changed();

      // An unattended run never waits: the request stays for the user and the action does not run.
      if (item.state === 'queued') {
        try {
          this.deps.onQueued?.(item);
        } catch (err) {
          logFault(err);
        }
        return { outcome: 'queued', approvalId: item.id };
      }

      // Registered before this step of the queue ends, so no decision, cancel or expiry can arrive first.
      // The wait itself happens outside the queue: other requests and decisions go on meanwhile.
      wait = new Promise<ApprovalDecision>((resolve) => {
        this.waiters.set(item.id, { requestRef, resolve });
      });
      // Told only now: the request is saved, recorded and listed, so whoever shows "waiting" shows something
      // a person can really answer. A fault in the asker's own notice changes nothing about the request.
      try {
        onWaiting?.(item.id);
      } catch (err) {
        logFault(err);
      }
      try {
        this.deps.onWaiting?.(item);
      } catch (err) {
        logFault(err);
      }
      return { outcome: 'cancelled' };
    }).then((immediate) => wait ?? immediate);
  }

  /** The asker went away (turn stopped, host restarted). Resolves its request as cancelled. */
  cancel(requestRef: string): void {
    void this.enqueue(async () => {
      for (const [id, waiter] of [...this.waiters]) {
        if (waiter.requestRef === requestRef) await this.close(id, 'cancelled', 'asker-gone');
      }
    }).catch(logFault);
  }

  /** A run stopped: its open requests are cancelled and their actions do not run. Requests it queued for later stay. */
  cancelRun(runId: string): void {
    void this.enqueue(async () => {
      for (const item of [...this.items.values()]) {
        if (item.runId === runId && item.state === 'pending') await this.close(item.id, 'cancelled', 'run-stopped');
      }
    }).catch(logFault);
  }

  /** Everything still waiting, oldest first. */
  list(): ApprovalItem[] {
    return [...this.items.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /**
   * The user's answer. Called by the trusted IPC handler for an answer given in the app's own window, and by
   * the main process's own check of a button pressed in the owner's direct messages on Discord or Telegram
   * (ownerApprovals.ts), which says so with `origin`. Either way it names one request id; the payload is the
   * one stored when the request was made, so neither can change what is being approved. False when the request
   * is no longer waiting.
   *
   * An answer from there goes through every step an answer from the window does (the record first, the
   * grant, the single-use token; for a request left for later the permission for its next run, and for a
   * message or an event the word to the host that it may now be carried out). Three things differ, all on the
   * strict side: for a request left for later it is "allow this, as shown" or "dismiss" and never "always";
   * it carries no "and stop asking"; and a yes from there is not counted toward learned trust (see
   * `learnFrom`). The record says where the answer came from.
   */
  decide(id: string, choice: ApprovalChoice, origin: AnswerOrigin = 'app'): Promise<boolean> {
    return this.enqueue(async () => {
      const item = this.items.get(id);
      if (item === undefined || (item.state !== 'pending' && item.state !== 'queued')) return false;
      if (origin !== 'app') {
        // "Allow and stop asking for this" is never offered there; a word to that effect is dropped, not honoured.
        if (choice.learn !== undefined) choice = { decision: choice.decision, ...(choice.scope !== undefined ? { scope: choice.scope } : {}) };
        // A request left for later is allowed from there as exactly what was shown, never as a kind of thing from now on.
        if (item.state === 'queued' && choice.decision === 'allow') choice = { decision: 'allow', scope: 'allow-once' };
      }
      const from = ANSWERED_FROM[origin];
      const now = this.deps.now();
      if (isPast(item.expiresAt, now.getTime())) {
        await this.close(id, 'expired', 'no-answer');
        return false;
      }

      if (choice.decision === 'deny') {
        const wasQueued = item.state === 'queued';
        await this.record(item, wasQueued ? 'dismissed' : 'denied-by-user', `approval ${item.id}${from}`);
        // One no is enough to unlearn: the count for this pattern starts again and a rule that covers it is gone.
        // That holds for a no given on Discord or Telegram too: unlearning is the safe direction.
        await this.learnFrom(item, choice, now, origin);
        await this.settle(item, { outcome: 'denied', by: 'user', reasonCode: 'user-denied' }, origin);
        if (wasQueued && isDeferredKind(item.kind)) this.tellDeferred('denied', item);
        return true;
      }

      // A message or an event that is waiting is allowed as exactly what was shown, never as a kind of thing from now on.
      if (item.state === 'queued' && choice.scope === 'always-allow' && item.alwaysAllowOffered && mustAlwaysAsk(item) === null && !isDeferredKind(item.kind)) {
        // Nothing runs now either, but the yes is for this kind of action from now on, not for these exact
        // bytes. "Allow next time" is bound to the content the owner saw; a scheduled task that writes a new
        // summary every day never asks for the same content twice, so that answer alone could never let it
        // save anything. This is the same standing permission a chat offers, with the same limits: only
        // where the request offered it, and never for an action that must always be asked.
        const grant: Grant = { id: newId(), botId: item.botId, ruleKey: item.ruleKey, scope: 'always-allow', createdAt: now.toISOString() };
        if (!(await this.recordStrict({ ...auditBase(item, item.payloadHash), kind: 'grant', status: 'allowed-always', detail: `approval ${item.id}; grant ${grant.id}` }))) return false;
        this.addGrant(grant);
        await this.saveGrants();
        await this.settle(item, null);
        return true;
      }

      if (item.state === 'queued') {
        // Nothing runs now. The next time this bot asks for exactly this, it is let through once.
        const grant: Grant = {
          id: newId(),
          botId: item.botId,
          ruleKey: item.ruleKey,
          scope: 'next-run',
          payloadHash: item.payloadHash,
          createdAt: now.toISOString(),
          // A request that a turn answering people on a messaging platform left behind, allowed from Discord or Telegram:
          // the permission is for the action, not for the person who asked, so whoever gets the bot to ask for
          // exactly this next uses it. It is kept for an hour, not for a week.
          expiresAt: new Date(now.getTime() + (origin !== 'app' && isMessagingSession(item.sessionId) ? MESSAGING_NEXT_RUN_LIFETIME_MS : QUEUED_LIFETIME_MS)).toISOString(),
        };
        if (!(await this.recordStrict({ ...auditBase(item, item.payloadHash), kind: 'grant', status: 'allowed-next-run', detail: `approval ${item.id}; grant ${grant.id}${from}` }))) return false;
        this.addGrant(grant);
        await this.saveGrants();
        // The owner read the whole request and said yes to it: that counts for its pattern like any other yes
        // (in the window; a yes from Discord or Telegram is not counted, see `learnFrom`).
        await this.learnFrom(item, choice, now, origin);
        await this.settle(item, null, origin);
        // Only now, with the permission saved: the host asks again for this exact payload and is let through once.
        if (isDeferredKind(item.kind)) this.tellDeferred('approved', item);
        return true;
      }

      // "Always" exists only where the request offered it, and "for this task" never covers an action that must always be asked.
      const alwaysAsked = mustAlwaysAsk(item) !== null;
      let scope: ApprovalScope = choice.scope ?? 'allow-once';
      if (scope === 'always-allow' && (!item.alwaysAllowOffered || alwaysAsked)) scope = 'allow-once';
      if (scope === 'allow-for-task' && alwaysAsked) scope = 'allow-once';

      let grant: Grant | undefined;
      if (scope === 'always-allow') {
        grant = { id: newId(), botId: item.botId, ruleKey: item.ruleKey, scope: 'always-allow', createdAt: now.toISOString() };
      } else if (scope === 'allow-for-task') {
        grant = {
          id: newId(),
          botId: item.botId,
          ruleKey: item.ruleKey,
          scope: 'allow-for-task',
          taskId: item.taskId,
          // Where "always" was not offered the key alone would be too wide, so the grant is for this exact action again.
          ...(item.alwaysAllowOffered ? {} : { payloadHash: item.payloadHash }),
          createdAt: now.toISOString(),
          expiresAt: new Date(now.getTime() + TASK_GRANT_LIFETIME_MS).toISOString(),
        };
      }

      const status = scope === 'always-allow' ? 'allowed-always' : scope === 'allow-for-task' ? 'allowed-for-task' : 'allowed-once';
      const detail = `approval ${item.id}${grant !== undefined ? `; grant ${grant.id}` : ''}${runsOutsideContainer(item) ? '; runs outside the container on the owner\u2019s approval' : ''}${from}`;
      if (!(await this.recordStrict({ ...auditBase(item, item.payloadHash), status, detail }))) {
        // No record, no action. The request is closed as refused; the user can ask the bot again.
        await this.settle(item, denied('audit-unavailable'));
        return false;
      }
      if (grant !== undefined) {
        this.addGrant(grant);
        if (grant.scope === 'always-allow') await this.saveGrants();
      }
      // Counted before the asker hears the yes, so the very next request of this pattern is judged on it.
      await this.learnFrom(item, choice, now, origin);
      await this.settle(item, { outcome: 'approved', token: this.issueToken(item.id, item.payloadHash, scope, item, now), via: 'user' }, origin);

      if (grant?.scope === 'allow-for-task') {
        // The same run's other open requests of the same kind, and only those.
        for (const other of [...this.items.values()]) {
          if (other.state !== 'pending' || other.runId !== item.runId || !grantCovers(grant, other, now.getTime())) continue;
          if (mustAlwaysAsk(other) !== null) continue;
          if (!(await this.recordStrict({ ...auditBase(other, other.payloadHash), status: 'allowed-by-grant', detail: `grant ${grant.id} (allow-for-task); approval ${other.id}` }))) continue;
          await this.settle(other, { outcome: 'approved', token: this.issueToken(other.id, other.payloadHash, 'allow-for-task', other, now), via: 'grant' }, origin);
        }
      }
      return true;
    });
  }

  /** Standing permissions, oldest first: "always", "for this task" (until the app closes) and "next time". */
  grants(): Grant[] {
    const now = this.deps.now().getTime();
    return this.grantList.filter((grant) => !isPast(grant.expiresAt, now)).map((grant) => ({ ...grant }));
  }

  revokeGrant(id: string): Promise<void> {
    return this.enqueue(async () => {
      const grant = this.grantList.find((entry) => entry.id === id);
      if (grant === undefined) return;
      this.grantList = this.grantList.filter((entry) => entry.id !== id);
      await this.saveGrants();
      await this.deps.audit
        .append({ kind: 'grant', botId: grant.botId, status: 'revoked', resource: grant.ruleKey, detail: `grant ${grant.id} (${grant.scope})`, ...(grant.payloadHash !== undefined ? { payloadHash: grant.payloadHash } : {}) })
        .catch(logFault);
    });
  }

  /**
   * A connection is gone, or its address is another one now. What the owner allowed for it was meant for what
   * stood behind it then: an id is used again as soon as it is free, so without this an "always" given to the
   * old connection would answer for whatever is set up next under the same name. Every permission for it goes,
   * whatever its scope, and a request that still waits is closed: nothing runs, and its asker is told why.
   * With `only`, just those whose key it says yes to: one spreadsheet of a connection that keeps the others.
   */
  forgetConnection(connectionId: string, why: ConnectionGone, only: (ruleKey: string, scope?: ApprovalScope | 'next-run') => boolean = () => true): Promise<void> {
    return this.forgetWhere((ruleKey, scope) => connectionOfRuleKey(ruleKey) === connectionId && only(ruleKey, scope), why);
  }

  /** The same for a calendar the owner no longer lets bots use: the next one they choose starts with nothing allowed. */
  forgetCalendars(gone: (ruleKey: string) => boolean): Promise<void> {
    return this.forgetWhere(gone, 'calendar-removed');
  }

  private forgetWhere(meant: (ruleKey: string, scope?: ApprovalScope | 'next-run') => boolean, why: ConnectionGone | 'calendar-removed'): Promise<void> {
    return this.enqueue(async () => {
      const gone = this.grantList.filter((grant) => meant(grant.ruleKey, grant.scope));
      if (gone.length > 0) {
        this.grantList = this.grantList.filter((grant) => !gone.includes(grant));
        await this.saveGrants();
        for (const grant of gone) {
          await this.deps.audit
            .append({ kind: 'grant', botId: grant.botId, status: 'revoked', resource: grant.ruleKey, detail: `grant ${grant.id} (${grant.scope}); ${why}`, ...(grant.payloadHash !== undefined ? { payloadHash: grant.payloadHash } : {}) })
            .catch(logFault);
        }
      }
      for (const item of [...this.items.values()]) {
        if (!meant(item.ruleKey)) continue;
        await this.record(item, 'cancelled', `approval ${item.id}; ${why}`);
        await this.settle(item, denied(why));
      }
    });
  }

  /**
   * `verify`, for an action that is about to start. A learned rule's yes to a Git command was given on what the
   * repository held at that moment, and a command can wait for its turn behind others. So everything the rule was
   * asked is asked once more now: the repository as it is on disk, the bot's level, the rule on risky combinations,
   * the window, and whether the rule is still there. The agent host hands the token in once the command has its folder to
   * itself (tools/folderTurns.ts), so from this look on nothing of a bot's writes there until the command has ended.
   * If the rule would not give the yes now, it is used up, and the bot can ask again.
   */
  async redeem(token: ApprovalToken, payload: unknown): Promise<boolean> {
    const parsed = ApprovalToken.safeParse(token);
    const issued = parsed.success ? this.tokens.get(parsed.data.approvalId) : undefined;
    if (issued?.git === undefined || issued.used) return this.verify(token, payload);
    const { git, request } = issued;
    let holds = false;
    try {
      const found = await this.judgeItem(request, this.deps.now(), undefined, true);
      holds = found !== null && found.judged.held === null && patternKey(found.judged.atoms) === patternKey([git]) && this.deps.learned?.store.covering(request.botId, [git]) != null;
    } catch (err) {
      logFault(err);
    }
    if (holds) return this.use(token, payload);
    issued.used = true;
    await this.record(request, 'learned-rule-lapsed', `approval ${issued.token.approvalId}; the repository, the rule, the bot's settings or the window was no longer as it was when the command's turn came`);
    return false;
  }

  /**
   * True only for an unexpired token this inbox issued, presented with the
   * exact payload it was issued for, and only the first time: a token is
   * single-use. One changed byte in the payload is another hash and is refused.
   * A yes that the owner's tick for a spreadsheet gave holds only while the tick
   * still gives it: it is judged once more here, on the settings of this moment.
   */
  verify(token: ApprovalToken, payload: unknown): boolean {
    // A learned rule's yes to a Git command holds only on a new look, which `redeem` takes.
    if (this.tokens.get(token?.approvalId)?.git !== undefined) return false;
    return this.use(token, payload);
  }

  private use(token: ApprovalToken, payload: unknown): boolean {
    const parsed = ApprovalToken.safeParse(token);
    if (!parsed.success) return false;
    const issued = this.tokens.get(parsed.data.approvalId);
    if (issued === undefined || issued.used) return false;
    // The token must be the one issued, field for field: a copy with a wider scope or a later expiry is not it.
    if (canonicalJson(issued.token) !== canonicalJson(parsed.data)) return false;
    if (isPast(issued.token.expiresAt, this.deps.now().getTime())) {
      this.tokens.delete(issued.token.approvalId);
      return false;
    }
    let hash: string;
    try {
      hash = payloadHash(payload);
    } catch {
      return false;
    }
    if (hash !== issued.token.payloadHash) return false;
    issued.used = true;
    if (issued.tick !== undefined) {
      const tick = this.tickCovering(issued.request);
      if (tick === null) {
        this.sheetRows.release(issued.token.approvalId);
        return false;
      }
      // Counted now, when the rows are about to be written; the count is what today's next request is judged on.
      void this.sheetRows.note(issued.token.approvalId, tick.spreadsheetId, tick.rows, this.deps.now()).catch(logFault);
    }
    // Every message that is about to leave is counted, whoever allowed it; the count is what tomorrow's rule is judged on.
    if (issued.request.kind === 'mail-send' && this.deps.sendRules !== undefined) {
      try {
        void this.deps.sendRules.noteSend(issued.request).catch(logFault);
      } catch (err) {
        logFault(err);
      }
    }
    return true;
  }

  /**
   * The owner's tick that covers this request as the settings are at this moment, or null. Everything that is
   * needed for it is looked up here and nothing is handed in, because it is asked twice: when the request comes in,
   * and when the yes it was given is about to be used. A tick that was taken away in between, a bot that lost the
   * tool, was set to "Read only" or deleted, answering from Discord switched off: each ends that yes.
   *
   * It is never an answer to other people: a turn on a messaging platform counts only where this process agrees
   * that it is the owner's own direct messages, and a request that names no conversation at all is not taken for
   * the owner's. A fault while judging is "not ticked".
   */
  private tickCovering(request: ApprovalRequestInput): TickedRows | null {
    try {
      if (request.sessionId === undefined) return null;
      const messaging = isMessagingSession(request.sessionId);
      if (messaging && (request.unattended || this.deps.ownerAtMessaging?.(request) !== true)) return null;
      const settings = this.deps.settings();
      const askers = [...new Set([request.botId, ...(request.delegated?.chain ?? [])])].map((id) => findBot(settings, id));
      if (!askers.every((bot) => bot !== undefined)) return null;
      const [bot, ...holders] = askers;
      if (bot === undefined) return null;
      const level = holders.reduce((strictest, holder) => stricterPreset(strictest, holder.preset), levelInForce(bot.preset, request.chatPreset, request.unattended));
      if (ruleFor(level, 'sheet-write', messaging) === 'deny') return null;
      return sheetTickFor(request, settings, askers);
    } catch (err) {
      logFault(err);
      return null;
    }
  }

  /**
   * Where a request stands for learned trust: the level it really runs at and what the rule on risky
   * combinations says about the asker and every bot above it.
   */
  private placeOf(bot: BotDefinition, holders: readonly BotDefinition[], own: PermissionPreset, level: PermissionPreset, messaging: boolean, settings: Settings): LearnPlace {
    const facts = this.deps.trifectaFacts?.() ?? {};
    const gates = [readGate(settingsAtLevel(settings, bot, own), bot.id, facts), ...holders.map((holder) => readGate(settings, holder.id, facts))];
    const gateAccepted = [bot, ...holders].every((entry) => acceptsGateRisk(entry, level));
    return { bot, level, messaging, gateAccepted, sendGated: !gateAccepted && gates.some((gate) => gate.sendRulesOff), networkGated: !gateAccepted && gates.some((gate) => gate.networkAsks) };
  }

  /**
   * The owner answered a request. If it belongs to a pattern that is counted, the answer is: a no unlearns; a
   * yes is one more in a row; "Allow and stop asking for this" makes the rule, when the request really offered
   * it; and at Full auto the rule is made by itself at the last yes, and the owner is told.
   *
   * This is the only way a count or a rule comes about, and only an answer given in the app's own window can
   * add to a count or make a rule. `decide` is reached from two places: that window, and the main process's
   * check of a button pressed in the owner's direct messages on Discord or Telegram. `origin` says which, and it is set by
   * the caller in this process, never by anything a page, the agent host or a message sent. A yes from there
   * is not counted and makes no rule, at any level: there the owner sees a short form of the request, not all
   * of it, and the account that pressed is known only by the agent host's word. A no from there unlearns
   * exactly where a no in the window does (below: not for a request from a turn on a messaging platform, and
   * not for one the rule on risky combinations holds), because that is the safe direction.
   *
   * Everything used here is worked out again from the stored request: nothing the page was shown, and nothing
   * the asker said about learning, is read. A fault in here never changes the answer.
   */
  private async learnFrom(item: ApprovalItem, choice: ApprovalChoice, now: Date, origin: AnswerOrigin = 'app'): Promise<void> {
    const gate = this.deps.learned;
    if (gate === undefined) return;
    if (origin !== 'app' && choice.decision !== 'deny') return;
    try {
      // For a Git command the repository is looked at once more now, at the answer, and only once.
      const asked = requestOf(item);
      const inspected = await gate.inspectGit(asked);
      const found = await this.judgeItem(item, now, inspected);
      // What the card showed when the owner answered. An answer is for that, and for nothing else.
      const shown = item.learn?.pattern;

      if (choice.decision === 'deny') {
        // One no unlearns, whatever state things are in at this moment: the pattern as it is now, the pattern
        // the card showed, and, where there is no pattern to go by (the repository's settings are not ones a
        // rule may run under just now, learning is switched off, a file is not the bot's own), everything of
        // this bot the request could have matched. That last, wider step is taken only for a request learned
        // trust is about in the first place: not one the rule on risky combinations holds, not one from a turn
        // on a messaging platform (a push in the owner's own conversation there excepted), and not a Git command of
        // a kind that is never learned (`couldHaveMatched`).
        if (found !== null) await gate.store.noteDenied(item.botId, found.judged.atoms);
        if (shown !== undefined && (found === null || patternKey(shown) !== patternKey(found.judged.atoms))) await gate.store.noteDenied(item.botId, shown);
        // A no to one push is a no to sending from that repository: whatever branch, address or form it had. Where the
        // app cannot say which repository it was about, it is a no to sending from any. It holds for every bot that
        // works in that folder.
        if ((found === null || isPush(inspected)) && this.learnable(item)) {
          const matches = await gate.couldHaveMatched(asked, inspected, this.inOwnersConversation(asked));
          if (matches !== null) await gate.store.forget(item.botId, matches, await gate.pushesOfOtherBots(asked, inspected));
        }
      } else if (found !== null && shown !== undefined && patternKey(shown) === patternKey(found.judged.atoms)) {
        // A yes counts only when the request still has the very pattern the card showed. Something changed in
        // between (a remote pointed elsewhere after the card was drawn): the yes stands for this one request,
        // and nothing is counted and no rule is made from it.
        const { judged, place } = found;
        const botId = place.bot.id;
        const needed = gate.needed();
        let made: LearnedRule[] = [];
        // Offered means: enough answers in a row before this one. A request that did not offer it gets a plain yes.
        const open = gate.store.uncovered(botId, judged.atoms);
        if (choice.learn !== undefined && open.length > 0 && gate.store.count(botId, judged.atoms) >= needed) {
          made = await gate.store.create(botId, judged.atoms, 'offered', choice.learn === 'domain' ? gate.domainsOf(open) : []);
        }
        if (made.length === 0) {
          const count = await gate.store.noteAllowed(botId, judged.atoms);
          if (count >= needed && place.level === 'full' && !judged.atoms.some(ownClickOnly)) {
            made = await gate.store.create(botId, judged.atoms, 'full-auto');
            if (made.length > 0) {
              try {
                this.deps.onLearned?.({ rules: made, botName: place.bot.name });
              } catch (err) {
                logFault(err);
              }
            }
          }
        }
      }
      // Other requests of the same pattern that are still waiting say where the count stands now.
      await this.refreshLearn(item.id);
    } catch (err) {
      logFault(err);
    }
  }

  /** Whether a request comes from the owner's own conversation with the bot on a messaging platform, as this process sees it. */
  private inOwnersConversation(request: ApprovalRequestInput): boolean {
    try {
      return request.sessionId !== undefined && isMessagingSession(request.sessionId) && !request.unattended && this.deps.ownerAtMessaging?.(request) === true;
    } catch (err) {
      logFault(err);
      return false;
    }
  }

  /** Whether a request is one of the two kinds learned trust is about at all (the same check as when it came in). */
  private learnable(item: ApprovalRequestInput): boolean {
    const reason = mustAlwaysAsk(item);
    return reason !== null && LEARNED_TRUST_REASONS.includes(reason) && item.facts?.safetyGate !== true;
  }

  /** The pattern of a stored request and where it stands, worked out from the request itself; null when it has none. */
  private async judgeItem(item: ApprovalRequestInput, now: Date, inspected?: Awaited<ReturnType<LearnedGate['inspectGit']>>, admitted = false): Promise<{ judged: Judged; place: LearnPlace } | null> {
    const gate = this.deps.learned;
    if (gate === undefined) return null;
    const place = this.placeOfItem(item);
    if (place === null) return null;
    const judged = await gate.judge(requestOf(item), place, now, inspected, admitted);
    return judged === null ? null : { judged, place };
  }

  /** Where a stored request stands now (its bot, the level in force, what the rule on risky combinations says); null when learned trust is not about it. */
  private placeOfItem(item: ApprovalRequestInput): LearnPlace | null {
    // Only what must always be asked is learned.
    if (!this.learnable(item)) return null;
    const settings = this.deps.settings();
    const bot = findBot(settings, item.botId);
    if (bot === undefined) return null;
    const above = [...new Set((item.delegated?.chain ?? []).filter((id) => id !== item.botId))].map((id) => findBot(settings, id));
    if (above.some((holder) => holder === undefined)) return null;
    const holders = above.filter((holder) => holder !== undefined);
    const own = levelInForce(bot.preset, item.chatPreset, item.unattended);
    const level = holders.reduce((strictest, holder) => stricterPreset(strictest, holder.preset), own);
    return this.placeOf(bot, holders, own, level, isMessagingSession(item.sessionId), settings);
  }

  /**
   * Brings what each waiting card says about learned trust up to date: the count moves with the owner's
   * answers. The pattern a card shows does not move. If a request no longer has the pattern its card was
   * drawn with, the card stops saying anything about learning, and an answer to it counts for nothing.
   * `except`: a request that is being closed. `fromScratch`: after a start of the app, when no card has been
   * drawn yet and each is worked out anew.
   *
   * A Git command's repository is not looked through again here. That look can be long, and this runs for
   * every waiting card after every answer. Its card keeps the pattern it was drawn with and only the numbers
   * move; the repository is looked at when the request comes in and again when the owner answers it. After a
   * start of the app such a card says nothing about learning, and an answer to it is not counted.
   */
  private async refreshLearn(except?: string, fromScratch = false): Promise<void> {
    const gate = this.deps.learned;
    if (gate === undefined) return;
    const now = this.deps.now();
    for (const item of [...this.items.values()]) {
      if (item.id === except) continue;
      if (item.learn === undefined && !fromScratch) continue;
      let next: LearnProgress | undefined;
      try {
        if (runsOutsideContainer(item)) {
          const place = item.learn === undefined ? null : this.placeOfItem(item);
          if (place !== null && item.learn !== undefined) next = gate.gitProgressFromShown(place.bot.id, item.learn.pattern, place, item.learn.held);
        } else {
          const found = await this.judgeItem(item, now);
          if (found !== null && (item.learn === undefined || patternKey(item.learn.pattern) === patternKey(found.judged.atoms))) next = gate.progress(found.place.bot.id, found.judged, found.place);
        }
      } catch (err) {
        logFault(err);
      }
      if (JSON.stringify(next) === JSON.stringify(item.learn)) continue;
      const { learn: _old, ...rest } = item;
      this.items.set(item.id, next === undefined ? rest : { ...rest, learn: next });
    }
  }

  private tellDeferred(outcome: 'approved' | 'denied', item: ApprovalItem): void {
    try {
      if (outcome === 'approved') this.deps.onQueuedApproved?.(item);
      else this.deps.onQueuedDenied?.(item);
    } catch (err) {
      logFault(err);
    }
  }

  private get inboxFile(): string {
    return join(this.deps.dir, 'inbox.json');
  }

  private get grantsFile(): string {
    return join(this.deps.dir, 'grants.json');
  }

  private expiryMs(): number {
    const ms = this.deps.expiryMsOverride ?? this.deps.settings().approvals.expiryMinutes * 60_000;
    return Math.max(1, ms);
  }

  private issueToken(approvalId: string, hash: string, scope: ApprovalScope, request: ApprovalRequestInput, now: Date, tick?: TickedRows): ApprovalToken {
    const token: ApprovalToken = {
      approvalId,
      payloadHash: hash,
      scope,
      botId: request.botId,
      taskId: request.taskId,
      grantedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + TOKEN_LIFETIME_MS).toISOString(),
    };
    // Old tokens are dropped as new ones are issued, so the map stays small.
    for (const [id, issued] of this.tokens) if (isPast(issued.token.expiresAt, now.getTime())) this.tokens.delete(id);
    this.tokens.set(approvalId, { token, used: false, request, ...(tick !== undefined ? { tick } : {}) });
    return token;
  }

  private addGrant(grant: Grant): void {
    // One grant per bot, key, scope and task or payload: allowing the same thing twice does not stack.
    this.grantList = this.grantList.filter(
      (entry) => !(entry.botId === grant.botId && entry.ruleKey === grant.ruleKey && entry.scope === grant.scope && entry.taskId === grant.taskId && entry.payloadHash === grant.payloadHash),
    );
    this.grantList.push(grant);
    if (this.grantList.length > MAX_GRANTS) this.grantList = this.grantList.slice(this.grantList.length - MAX_GRANTS);
  }

  /** Policy said no. Recorded, then returned. */
  private async refuse(request: ApprovalRequestInput, hash: string, reasonCode: string): Promise<ApprovalDecision> {
    await this.record(request, 'denied-by-policy', reasonCode, hash);
    return denied(reasonCode);
  }

  /** Ends a waiting request with no answer: the action does not run, and this is neither a yes nor a no. */
  private async close(id: string, outcome: 'expired' | 'cancelled', why: string): Promise<void> {
    const item = this.items.get(id);
    if (item === undefined) return;
    await this.record(item, outcome, `approval ${item.id}; ${why}`);
    await this.settle(item, { outcome });
  }

  /**
   * Removes the item, saves, tells the page, and only then answers the asker. `origin`: where the owner's
   * answer was given, when the request ended by one.
   */
  private async settle(item: ApprovalItem, decision: ApprovalDecision | null, origin?: AnswerOrigin): Promise<void> {
    this.items.delete(item.id);
    const waiter = this.waiters.get(item.id);
    this.waiters.delete(item.id);
    const timer = this.timers.get(item.id);
    if (timer !== undefined) clearTimeout(timer);
    this.timers.delete(item.id);
    await this.saveItems().catch(logFault);
    this.changed();
    // A request left for later that the owner allowed has no decision to hand on: for whoever listens it is an allow all the same.
    const outcome: Settled['outcome'] = decision === null || decision.outcome === 'approved' ? 'approved' : decision.outcome === 'denied' ? 'denied' : decision.outcome === 'expired' ? 'expired' : 'cancelled';
    const answered = decision === null || (decision.outcome === 'approved' && decision.via !== 'rule') || (decision.outcome === 'denied' && decision.by === 'user');
    try {
      const scope = decision !== null && decision.outcome === 'approved' && decision.via === 'user' ? decision.token.scope : undefined;
      this.deps.onSettled?.(item, { outcome, ...(answered ? { origin: origin ?? 'app' } : {}), ...(scope !== undefined ? { scope } : {}) });
    } catch (err) {
      logFault(err);
    }
    if (decision !== null) waiter?.resolve(decision);
  }

  /**
   * The wait is measured by the timer, not by re-reading the clock: once the
   * time given has passed, the request is closed.
   */
  private armExpiry(item: ApprovalItem, remainingMs?: number): void {
    if (item.expiresAt === undefined) return;
    const remaining = Math.max(0, remainingMs ?? Date.parse(item.expiresAt) - this.deps.now().getTime());
    const step = Math.min(remaining, MAX_TIMER_MS);
    const timer = setTimeout(() => {
      this.timers.delete(item.id);
      if (!this.items.has(item.id)) return;
      // A wait longer than one timer can hold is taken in steps.
      if (remaining > step) this.armExpiry(item, remaining - step);
      else void this.enqueue(() => this.close(item.id, 'expired', 'no-answer')).catch(logFault);
    }, step);
    // A waiting approval must not keep the app from closing.
    timer.unref();
    this.timers.set(item.id, timer);
  }

  private changed(): void {
    try {
      this.deps.onChange(this.list());
    } catch (err) {
      logFault(err);
    }
  }

  /** Best effort: used where the outcome is "not run", which is safe to return even without a record. */
  private async record(request: ApprovalRequestInput, status: string, detail: string, hash?: string): Promise<void> {
    const known = hash ?? (request as Partial<ApprovalItem>).payloadHash ?? '';
    await this.deps.audit.append({ ...auditBase(request, known), status, detail }).catch(logFault);
  }

  /** For an allow: the record must exist before the yes is returned. False means it does not. */
  private async recordStrict(entry: AuditInput): Promise<boolean> {
    try {
      await this.deps.audit.append(entry);
      return true;
    } catch (err) {
      logFault(err);
      return false;
    }
  }

  private saveItems(): Promise<void> {
    return writeFileAtomic(this.inboxFile, `${JSON.stringify({ version: STORE_VERSION, items: this.list() })}\n`);
  }

  private saveGrants(): Promise<void> {
    // "For this task" is not written down: after a restart the bot asks again.
    const lasting = this.grantList.filter((grant) => grant.scope !== 'allow-for-task');
    return writeFileAtomic(this.grantsFile, `${JSON.stringify({ version: STORE_VERSION, grants: lasting }, null, 2)}\n`);
  }

  /**
   * Resolves when nothing is being decided or saved: every step asked for so far has run, including steps that
   * were added while this waited. Never rejects. A request still waiting for a person does not hold it up.
   * For closing down, and for tests that remove the folder afterwards.
   */
  async settled(): Promise<void> {
    for (;;) {
      const seen = this.queue;
      await seen;
      await this.sheetRows.saved();
      if (seen === this.queue) return;
    }
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }
}

/** The complete action as text: canonical (keys sorted), indented, never cut. */
export function payloadTextOf(payload: unknown): string {
  return JSON.stringify(JSON.parse(canonicalJson(payload)) as unknown, null, 2);
}

function denied(reasonCode: string): ApprovalDecision {
  return { outcome: 'denied', by: 'policy', reasonCode };
}

function auditBase(request: ApprovalRequestInput, hash: string): AuditInput {
  return {
    kind: 'approval',
    botId: request.botId,
    runId: request.runId,
    ...(request.sessionId !== undefined ? { sessionId: request.sessionId } : {}),
    action: request.action,
    status: 'unknown',
    // The rule key names the kind of action (a tool, a program, a host). The payload itself is never logged, only its hash.
    resource: request.ruleKey,
    ...(hash !== '' ? { payloadHash: hash } : {}),
  };
}

function isPast(iso: string | undefined, nowMs: number): boolean {
  if (iso === undefined) return false;
  const at = Date.parse(iso);
  // A time that cannot be read is treated as passed: unknown never means "still valid".
  return !Number.isFinite(at) || at <= nowMs;
}

function newId(): string {
  return `ap-${randomUUID()}`;
}

/**
 * A missing file is an empty store. A file that cannot be used (not JSON,
 * another shape, a newer version) is set aside and the store starts empty,
 * which fails closed: no request and no permission is invented from it.
 */
async function readStore<T>(file: string, schema: z.ZodType<T>): Promise<T | null> {
  const raw = await readFileIfExists(file);
  if (raw === null) return null;
  try {
    const parsed = schema.safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
  } catch {
    /* not JSON */
  }
  await quarantineFile(file).catch(() => undefined);
  return null;
}

/** Only the error's name: a message could echo a payload. */
function logFault(err: unknown): void {
  console.error('[approvals]', err instanceof Error ? err.name : typeof err);
}
