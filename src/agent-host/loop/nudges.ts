import type { FinishReason } from '../../shared/events';
import type { TodoItem } from '../../shared/tools';
import type { LedgerStats } from '../contracts';
import type { LoopProfile } from '../profile';

export type NudgeKind = keyof LoopProfile['nudgeCaps'];

export interface NudgeInput {
  text: string;
  /** Tool calls in this reply. */
  calls: number;
  finish: FinishReason;
  todo?: TodoItem[];
  /** The todo list belongs to this turn (a list from an earlier task never drives nudges). */
  todoIsCurrent: boolean;
  stats: LedgerStats;
  /** Whether anything real happened since the last nudge. */
  progressed: boolean;
  toolsOffered: boolean;
  planFirst: boolean;
  /**
   * A file the task list declared as its output and that is NOT on disk now.
   * The loop looks at the folder; the reply's own account is never trusted.
   */
  deliverable?: string;
  /** Open steps of an approved plan, in order. */
  planOpen?: string[];
  /** A code file that was changed with no command run since. Set only when commands can be run. */
  unverifiedCode?: string;
  /** The model's server honours `tool_choice`; without it "must call a tool" cannot be asked for. */
  toolChoiceSupported?: boolean;
}

export interface Nudge {
  kind: NudgeKind;
  /** The app's note for the next call. */
  note: string;
  toolChoice?: 'required';
  /** The reply's text claimed work that was not done: take it back from the page. */
  retract?: boolean;
}

export interface Nudger {
  /** A nudge for a reply that ended without tool calls, or null to let the turn end. */
  afterReply(input: NudgeInput): Nudge | null;
  /** Real progress was made: counters that guard against nagging start over. */
  onProgress(): void;
  counts(): Record<NudgeKind, number>;
}

/**
 * The checks below read English. They only ever add a nudge (a second
 * chance); a reply in another language simply ends the turn as written, which
 * is the behaviour without nudges. Whether work was done is never decided
 * from text: that comes from the ledger's counts.
 */
const FILE_CLAIM_RE = new RegExp(
  String.raw`\b(?:created|saved|written|wrote|generated|exported|made|added|updated)\b` +
    String.raw`[^.!\n]{0,80}?\b[\w][\w\- ]{0,60}` +
    String.raw`\.(?:docx|xlsx|pptx|pdf|md|txt|csv|tsv|json|html?|py|js|ts|png|jpe?g|svg|gif|zip|rtf)\b` +
    String.raw`|\b(?:is|are) (?:now )?in (?:your|the) workspace\b`,
  'i',
);
/**
 * A reply that reports a connection or tool failure. The earlier project's wording, kept narrow on purpose: it is about a failure the model
 * invented ("the page failed to load") when every call worked. Ordinary
 * sentences such as "I was unable to compile it" or "could not save" also
 * describe a build that exited 1 or a write the user declined, which are
 * true, so they are not in it.
 */
const FAILURE_CLAIM_RE = new RegExp(
  String.raw`net::ERR_\w+` +
    String.raw`|\bfailed to (?:load|fetch|resolve|connect)\b` +
    String.raw`|\bcould(?: not|n't) (?:load|reach|resolve|connect)\b` +
    String.raw`|\bDNS (?:error|isn'?t|is not|not resolving|lookup failed)\b` +
    String.raw`|\bunreachable\b` +
    String.raw`|\btool (?:call )?(?:failed|returned an error)\b`,
  'i',
);
/** A reply that hands the turn back instead of working. */
const STATUS_REPORT_RE =
  /\b(?:say|type|reply(?: with)?|press|click)\s+[*"'“‘]*continue\b|\*{0,2}Remaining:?\*{0,2}\s|\bnext turn\b|\bstopping here\b|\bwhen you(?:'re| are)? ready\b|\blet me know (?:if|when) (?:you(?:'d| would) like|i should)\b/i;
const ANNOUNCE_RE = /(?:^|[.!\n]\s*)((?:let me|i['’]ll|i will|i am going to|i['’]m going to|now i['’]ll|next,? i['’]ll|next,? i will)\b[^.?!\n]{3,160})[.:…]?\s*$/i;

/** A reply that ends by asking the user something is a complete turn: the bot is waiting, not stalling. */
export function endsWithQuestion(text: string): boolean {
  return /[?？؟]["'”’)\]*_\s]*$/.test(text.trimEnd());
}

/** The step a reply only announced ("Let me check the invoices"), or null. */
export function announcedAction(text: string): string | null {
  const match = ANNOUNCE_RE.exec(text.trim());
  return match?.[1] === undefined ? null : match[1].trim();
}

/** Internal counters. Two claim checks share the `claim` cap value but are counted apart: each may fire that often. */
type Counter = NudgeKind | 'falseFailure';

/**
 * A second chance for a reply that stopped short. Each kind has a cap per
 * turn, and after firing it stays quiet until the turn makes real progress,
 * so a model that ignores a nudge is not nagged in a loop. The caller gives
 * the step back to the budget for every nudge, and sends the note through
 * the per-request note, never as a stored message.
 */
export function createNudger(caps: LoopProfile['nudgeCaps']): Nudger {
  const fired: Record<Counter, number> = { todo: 0, plan: 0, announce: 0, act: 0, claim: 0, verify: 0, deliverable: 0, falseFailure: 0 };
  /** Kinds that fired since the last progress. */
  const waiting = new Set<Counter>();
  const capOf = (kind: Counter): number => (kind === 'falseFailure' ? caps.claim : caps[kind]);
  const armed = (kind: Counter): boolean => fired[kind] < capOf(kind) && !waiting.has(kind);
  const fire = (counter: Counter, nudge: Nudge): Nudge => {
    fired[counter] += 1;
    waiting.add(counter);
    return nudge;
  };

  return {
    afterReply(input) {
      if (input.progressed) waiting.clear();
      // Nothing to send the model back to when it has no tools, and a reply with calls is still working.
      if (!input.toolsOffered || input.calls > 0) return null;
      const text = input.text;

      // Claim checks compare the reply with what the ledger counted, never with earlier text.
      // A file a command produced is not in the ledger's file list (a command names none), so "no file was
      // written" is only a fact when no command ran either. The earlier project counted its code tool's files.
      if (armed('claim') && input.stats.filesWritten === 0 && input.stats.commandsRun === 0 && FILE_CLAIM_RE.test(text)) {
        return fire('claim', {
          kind: 'claim',
          retract: true,
          note:
            'Your last reply said a file was created or saved, but no file was written in this task: nothing was saved. ' +
            'Write the file now with the file tools, then confirm briefly. If you cannot, say plainly that it was not saved.',
        });
      }
      // "Nothing failed" must mean nothing: a command that exited non-zero is recorded as a result, and a call
      // that was refused or declined is recorded as not run, yet a reply that reports either is truthful.
      const nothingWentWrong = input.stats.toolFailures === 0 && input.stats.nonZeroExits === 0 && input.stats.notRun === 0;
      if (armed('falseFailure') && input.stats.toolCalls > 0 && nothingWentWrong && FAILURE_CLAIM_RE.test(text)) {
        return fire('falseFailure', {
          kind: 'claim',
          retract: true,
          note:
            'Your last reply reported a failure, but every tool call in this task succeeded. ' +
            'Read the tool results again and report what they actually returned.',
        });
      }

      if (armed('verify') && input.unverifiedCode !== undefined) {
        return fire('verify', {
          kind: 'verify',
          note: `You changed ${input.unverifiedCode} but have not run it. Run it now to check that it works, fix any error, then give your answer.`,
        });
      }

      if (armed('deliverable') && input.todoIsCurrent && input.deliverable !== undefined) {
        return fire('deliverable', {
          kind: 'deliverable',
          note: `The file you said this task would produce, ${input.deliverable}, does not exist in the workspace. Write it now, then finish.`,
        });
      }

      const planOpen = input.planOpen ?? [];
      const todoOpen = input.todoIsCurrent ? (input.todo ?? []).filter((item) => item.status !== 'done') : [];
      const open = planOpen.length > 0 || todoOpen.length > 0;
      // Asking the user is a legitimate way to stop with work open.
      if (endsWithQuestion(text)) return null;

      if (planOpen.length > 0 && armed('plan')) {
        return fire('plan', {
          kind: 'plan',
          note: `The approved plan is not finished. Continue with the next open step: ${planOpen[0] ?? ''}. If something stops you, ask the user a question.`,
        });
      }
      // A status report with the task's own work open and nothing changed yet: the next step must act.
      if (open && input.stats.filesWritten === 0 && input.stats.commandsRun === 0 && armed('act') && STATUS_REPORT_RE.test(text)) {
        const first = planOpen[0] ?? todoOpen[0]?.text ?? '';
        const nudge: Nudge = {
          kind: 'act',
          note: `That was a status report, not the work. Do the next open item now by calling a tool${first === '' ? '' : `: ${first}`}.`,
        };
        if (input.toolChoiceSupported === true) nudge.toolChoice = 'required';
        return fire('act', nudge);
      }
      if (todoOpen.length > 0 && input.stats.toolCalls > 0 && armed('todo')) {
        const list = todoOpen
          .slice(0, 5)
          .map((item) => `- ${item.text}`)
          .join('\n');
        return fire('todo', {
          kind: 'todo',
          note:
            `Items on your task list are still open:\n${list}\n` +
            'Keep working on them. If an item is finished, mark it done with manage_todos. If you need something from the user, ask a question.',
        });
      }
      const said = announcedAction(text);
      if (said !== null && armed('announce')) {
        return fire('announce', {
          kind: 'announce',
          note: `You said what you would do next ("${said.slice(0, 160)}") but did not do it. Do it now by calling the tool.`,
        });
      }
      return null;
    },
    onProgress() {
      waiting.clear();
    },
    counts() {
      return {
        todo: fired.todo,
        plan: fired.plan,
        announce: fired.announce,
        act: fired.act,
        claim: fired.claim + fired.falseFailure,
        verify: fired.verify,
        deliverable: fired.deliverable,
      };
    },
  };
}

/** A draft shorter than this is not an answer worth keeping. */
const DRAFT_MIN_CHARS = 80;
/** A final message shorter than this, after a longer draft, is treated as a sign-off ("Done."). */
const THIN_FINAL_CHARS = 200;

/** Whether a reply written mid-turn is substantial enough to keep as the turn's draft answer. */
export function isDraft(text: string): boolean {
  return text.trim().length >= DRAFT_MIN_CHARS;
}

/**
 * The turn's answer when the last message is only a sign-off. A model often
 * writes its real answer, is sent back to finish its task list, and then
 * ends with "Done." The earlier answer is what the user asked for, so it is
 * put in front. `finalized` tells the caller the answer was put together
 * this way.
 */
export function finalAnswer(finalText: string, draft: string | undefined): { text: string; finalized: boolean } {
  const final = finalText.trim();
  if (draft === undefined || final.length >= THIN_FINAL_CHARS || draft.trim().length <= final.length) {
    return { text: finalText, finalized: false };
  }
  if (draft.includes(final) && final !== '') return { text: draft.trim(), finalized: true };
  return { text: final === '' ? draft.trim() : `${draft.trim()}\n\n${final}`, finalized: true };
}

const CODE_FILE_RE = /\.(?:py|js|mjs|cjs|ts|tsx|jsx|sh|ps1|bat|cmd|rb|go|rs|java|cs|php|pl|lua|r|sql)$/i;

/** A file a command could run, as far as its name tells. */
export function isCodeFile(path: string): boolean {
  return CODE_FILE_RE.test(path);
}
