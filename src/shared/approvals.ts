import { z } from 'zod';
import { DelegatedLabel } from './goals';
import type { LearnProgress } from './learnedTrust';
import { BotId, OpaqueId, SessionId } from './ids';
import { ActionClass, ShellFinding } from './tools';

import { PermissionPreset } from './sandbox';

export { PermissionPreset };

export const ApprovalScope = z.enum(['allow-once', 'allow-for-task', 'always-allow']);
export type ApprovalScope = z.infer<typeof ApprovalScope>;

export const ApprovalKind = z.enum([
  'tool-call',
  'command',
  'network-request',
  'delete',
  'plan',
  'mail-send',
  'mail-change',
  'calendar-event',
  'connector-call',
  'db-statement',
  'browser',
  'mcp-call',
  'engine-run',
  'desktop',
]);
export type ApprovalKind = z.infer<typeof ApprovalKind>;

/**
 * Kinds whose action is carried out later, by the host, once the owner has
 * answered a request that was queued while nobody was watching: the message
 * is already written and the event already described, so approving it in the
 * inbox is what sends it. Everything else waits for the bot to ask again.
 */
export const DEFERRED_KINDS = ['mail-send', 'calendar-event'] as const;
export type DeferredKind = (typeof DEFERRED_KINDS)[number];

export function isDeferredKind(kind: ApprovalKind): kind is DeferredKind {
  return (DEFERRED_KINDS as readonly string[]).includes(kind);
}

/** The longest tool-call id a request may carry as its label. A call with a longer id asks without one. */
export const MAX_CALL_ID_CHARS = 200;

/**
 * What the agent host sends when it wants to do something that may need a
 * person's yes. The host only asks: rules, grants and the decision live in
 * the main process. `payload` is the exact action; the approval is bound to
 * its hash, so anything executed later must present the same payload.
 */
export const ApprovalRequestInput = z.object({
  runId: OpaqueId,
  taskId: OpaqueId,
  botId: BotId,
  sessionId: SessionId.optional(),
  /**
   * The tool call this request belongs to, as the conversation names it. Set by the agent host, so the page can
   * put the question beside that call instead of on another page. A label and nothing more: it takes no part in
   * the decision, and it is not part of what an approval is bound to.
   */
  callId: z.string().min(1).max(MAX_CALL_ID_CHARS).optional(),
  kind: ApprovalKind,
  action: ActionClass,
  /** What a grant would cover, e.g. "run_command:git status" or "write_file". Never a blanket. */
  ruleKey: z.string().min(1).max(500),
  /** One plain-language line for the inbox. */
  summary: z.string().min(1).max(2000),
  /** JSON-serialisable. Shown complete, never cut. */
  payload: z.unknown(),
  findings: z.array(ShellFinding).max(16).optional(),
  /** Why the bot wants this, in its own words. Untrusted: shown as a quote, never used to decide. */
  reason: z.string().max(4000),
  /** True for scheduled and other runs with nobody watching: the answer is `queued` at once. */
  unattended: z.boolean(),
  /** False where "always" would be a blanket (deletes, opaque shell, protected paths). */
  alwaysAllowOffered: z.boolean(),
  /**
   * The permission mode the user chose for this chat, when it differs from
   * the bot's own. The main process applies it in place of the bot's preset,
   * except that a bot set to read only stays read only whatever a chat says.
   */
  chatPreset: PermissionPreset.optional(),
  facts: z
    .object({
      fileCount: z.number().int().min(0).optional(),
      totalBytes: z.number().min(0).optional(),
      isWorkspaceRoot: z.boolean().optional(),
      isTrash: z.boolean().optional(),
      trashFailed: z.boolean().optional(),
      /** A calendar event that invites other people: it sends mail in the owner's name. */
      hasAttendees: z.boolean().optional(),
      /** The action hands a bot the original of a file that came from outside (a mail attachment kept aside). */
      releasesOutsideFile: z.boolean().optional(),
      /**
       * A command that, once allowed, runs OUTSIDE the protective container although one is in force (Git on
       * Windows, which cannot start inside it). Asked about every single time: no standing answer exists for it,
       * and one asked for with nobody present is refused, never left waiting.
       */
      outsideContainer: z.boolean().optional(),
      /**
       * For such a command: nothing else of any bot's was at work in its folders when it asked, as the agent host's
       * tool executor keeps count of it (tools/folderTurns.ts). Read only by learned trust, and only to make a
       * request ask; left out, the request is treated as if something was.
       */
      folderQuiet: z.boolean().optional(),
      /**
       * Set by the command tool for a command in the protective container whose every warning sign comes from
       * running a Python or Node script or from deleting files at known places in the bot's own folder (never the
       * folder as a whole). `held`: the container also keeps such a script in, because the bot's commands have no
       * internet and no other folder is open to them to change; "Full auto" runs that without asking, where the
       * main process knows the container to be in force. `internet` and `folders`: it asks at every level, and
       * which of the two is the reason. Left out for every other command.
       */
      folderWork: z.enum(['held', 'internet', 'folders']).optional(),
      /**
       * Set by the main process, never by the asker: the request would have run without asking at this bot's
       * level, and is put to the owner only because the rule on risky combinations holds the bot back (SEC5).
       * The card says so. Whatever the asker sent here is dropped.
       */
      safetyGate: z.boolean().optional(),
      /**
       * Computed by the host from its own mail store, never from what a model said. `latestInboundFrom`: who
       * wrote the last message that came in on the thread being answered (null: nothing came in on it; left
       * out: not known). `attachmentsOwn`: every attached file lies in the bot's own folder and none of them is
       * a file that arrived from outside. Both are read only by learned trust, and only to make a request ask.
       */
      mail: z
        .object({ replyInThread: z.boolean(), autoSubmittedThread: z.boolean(), latestInboundFrom: z.string().max(320).nullable().optional(), attachmentsOwn: z.boolean().optional() })
        .optional(),
      /**
       * What the asking conversation has taken in so far that other people wrote (in this turn and in earlier ones), as the agent host's tool executor kept
       * count of it: `other` for a web page, a document, an add-on's answer and the like; `mailFrom` for the
       * senders of the mail it read. Read only by learned trust, and only to make a request ask; left out, the
       * request is treated as if the run had read such things.
       */
      untrusted: z.object({ other: z.boolean(), mailFrom: z.array(z.string().max(320)).max(200) }).optional(),
    })
    .optional(),
  /**
   * Set by the agent host when the asking run is work on a goal (shared/goals.ts): which goal and task, for
   * the inbox to show, and the bots above the asker whose rights it is held to. A standing answer lets the
   * request through only where it would for each of those bots as well.
   */
  delegated: DelegatedLabel.optional(),
});
export type ApprovalRequestInput = z.infer<typeof ApprovalRequestInput>;

export type ApprovalState = 'pending' | 'queued' | 'approved' | 'denied' | 'expired' | 'cancelled';

export interface ApprovalItem extends ApprovalRequestInput {
  id: string;
  botName: string;
  /** The complete payload as text, however long. The page scrolls it; nothing is cut. */
  payloadText: string;
  /** SHA-256 (hex) of the canonical JSON of `payload`. */
  payloadHash: string;
  /** ISO 8601. */
  createdAt: string;
  expiresAt?: string;
  state: ApprovalState;
  /**
   * Set by the main process for a request whose pattern it counts (shared/learnedTrust.ts). What the card shows
   * about it; no decision reads it.
   */
  learn?: LearnProgress;
  /**
   * Set by the main process for a Git command that would run outside the container, when its own look at the
   * repository found something there through which Git could start a program, read another folder or go to
   * another address (a short code; the card has the words). A warning for whoever answers; no decision reads it.
   */
  repositoryConcern?: string;
}

export const ApprovalToken = z.object({
  approvalId: z.string(),
  payloadHash: z.string(),
  scope: ApprovalScope,
  botId: BotId,
  taskId: z.string().optional(),
  grantedAt: z.string(),
  expiresAt: z.string().optional(),
});
export type ApprovalToken = z.infer<typeof ApprovalToken>;

/**
 * `repository`: a learned rule answered for a Git command, and this is the folder of the repository that was looked
 * at. The command is run so that it stays with that one.
 *
 * `queued` is what an unattended run gets immediately: the request waits in
 * the inbox and the action does not run. `expired` and `cancelled` are "not
 * executed, no answer", which is not a denial and not a failure.
 */
export const ApprovalDecision = z.discriminatedUnion('outcome', [
  /**
   * `ownWords`: the main process let a Git command outside the container through by a learned rule, right after
   * it had found that nothing in the repository can start another program, and what this command prints is Git's
   * own words. The agent host then does not count its output as something other people wrote, which it does for
   * every other command that ran out there (tools/executor.ts).
   */
  z.object({ outcome: z.literal('approved'), token: ApprovalToken, via: z.enum(['user', 'grant', 'rule']), repository: z.string().min(1).max(4096).optional(), ownWords: z.literal(true).optional() }),
  z.object({ outcome: z.literal('denied'), by: z.enum(['user', 'policy']), reasonCode: z.string() }),
  z.object({ outcome: z.literal('expired') }),
  z.object({ outcome: z.literal('cancelled') }),
  z.object({ outcome: z.literal('queued'), approvalId: z.string() }),
]);
export type ApprovalDecision = z.infer<typeof ApprovalDecision>;

/** The only thing the page can say about a request. It names no payload, so it cannot change what was asked. */
export const ApprovalChoice = z.object({
  decision: z.enum(['allow', 'deny']),
  scope: ApprovalScope.optional(),
  /**
   * "Allow and stop asking for this": with an allow, also make the learned rule the request offered. 'exact' is
   * for exactly the recipients (or the Git pattern) shown; 'domain' for anyone at the recipients' domains where
   * the request offered that. Still only a word: what the rule covers is worked out by the main process from
   * the request it stored, and it is made only if that request really offered it.
   */
  learn: z.enum(['exact', 'domain']).optional(),
});
export type ApprovalChoice = z.infer<typeof ApprovalChoice>;

/**
 * main -> page: a request was answered by the owner somewhere other than this window (a button in their own
 * direct messages on Discord or Telegram). The page could not know: it only ever saw the request leave the list. With this
 * it can say under the call what the answer was, as it does for an answer given in the window. A note for the
 * page and nothing else: it is sent after the main process has taken the answer, and nothing reads it to decide.
 */
export interface ApprovalAnsweredElsewhere {
  id: string;
  kind: ApprovalKind;
  /** Whether a run was waiting on the request, or it had been left for later: the same answer means another thing for each. */
  state: 'pending' | 'queued';
  /** The answer as the main process applied it. */
  choice: { decision: 'allow' | 'deny'; scope?: ApprovalScope };
  from: 'discord' | 'telegram';
}

export interface Grant {
  id: string;
  botId: string;
  ruleKey: string;
  /** 'next-run' is what approving a queued request from an unattended run creates. */
  scope: 'always-allow' | 'allow-for-task' | 'next-run';
  taskId?: string;
  payloadHash?: string;
  createdAt: string;
  expiresAt?: string;
}
