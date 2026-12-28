import { createHash } from 'node:crypto';
import { MAX_CALL_ID_CHARS } from '../../shared/approvals';
import type { ApprovalDecision, ApprovalRequestInput, ApprovalToken } from '../../shared/approvals';
import type { AuditInput } from '../../shared/audit';
import { canonicalJson } from '../../shared/canonical';
import { HOME_SECURE_WAIT_WORDS } from '../../shared/homeAssistant';
import type { RunnerCapabilities } from '../../shared/sandbox';
import { ToolUiPayload } from '../../shared/tools';
import type { ToolResultStatus } from '../../shared/tools';
import type {
  AnyToolSpec,
  ApprovalDescriptor,
  ExecutedCall,
  HostServices,
  Log,
  OfferCtx,
  PendingCall,
  SpillStore,
  ToolExecutor,
  ToolOutput,
  ToolRegistry,
  ToolRunContext,
} from '../contracts';
import type { LoopProfile } from '../profile';
import { stoppedByAppClosing } from '../runs/runRegistry';
import { takenInBy } from '../runs/turnState';
import { coerceArgs } from './argShape';
import { botWritableRoots } from './builtin/gitRoute';
import { createFolderTurns } from './folderTurns';
import type { FolderTurns, FolderUser } from './folderTurns';
import type { ConcurrencyGate, RateLimiter } from './guardrails';
import { configuredFor } from './offer';
import { shouldSpill } from '../context/spillStore';
import { checkOutward, clipLines, contentCapChars, dataNote, hasStatusLine, scrubSecrets, statusLine, trimResult, truncateBytes } from './guardrails';
import type { RefusalKey } from './refusals';
import { HOME_NEEDS_OWNER_SUMMARY, RefusedBeforeAsking, refusalText, WAITING_WHEN_CLOSED } from './refusals';

export interface ToolExecutorOptions {
  registry: ToolRegistry;
  rateLimiter: RateLimiter;
  gate: ConcurrencyGate;
  /** Who is at work in which folders. One for the whole host: conversations and bots can share a folder. */
  folders?: FolderTurns;
  spill: SpillStore;
  profile: LoopProfile;
  log: Log;
  /** How long a Git command waits for the folder to itself, before the owner would be asked and once its turn has come; and how long any other call waits for such a command. Changed in tests. */
  folderWaits?: { asking: number; starting: number; writing: number };
  /** How long a tool is given to return after it was told to stop, before the executor stops waiting for it. */
  settleGraceMs?: number;
}

/**
 * A run context may say exactly which tools this turn was offered (a helper
 * given fewer tools than its bot's allowlist). When it does, a tool outside
 * that set is answered as unknown, like any other tool the model was not
 * given.
 */
export type OfferedToolsContext = ToolRunContext & { offeredTools?: ReadonlySet<string> | readonly string[] };

/** What stands in for the command runner's answer when it cannot be asked: nothing that depends on it is available. */
const NO_RUNNER: RunnerCapabilities = {
  kind: 'restricted-process',
  available: false,
  fsWriteConfined: false,
  fsReadDenied: false,
  networkOff: false,
  networkAllowlist: false,
  processTreeKill: false,
  verifiedHere: false,
  note: 'Commands cannot be run here.',
};

/** Reason codes of a policy denial that mean "the user could not be asked", not "the settings say no". */
const APPROVAL_UNAVAILABLE_CODES = new Set(['no-answer', 'malformed-decision', 'inbox-error', 'approval-unavailable', 'not-built']);

/** Reason codes of a policy denial that are not about the bot's settings: the model is told the real cause, and so is the owner. */
const DENIED_BECAUSE: ReadonlyMap<string, readonly [key: RefusalKey, summary: string]> = new Map([
  ['outside-container-unattended', ['gitNeedsRule', 'Not run: nobody was there to allow this Git command']],
  ['home-secure-unattended', ['homeNeedsOwner', HOME_NEEDS_OWNER_SUMMARY]],
  ['connection-removed', ['connectionChanged', 'Not done: the connection was removed']],
  ['connection-moved', ['connectionChanged', 'Not done: the address of the connection was changed']],
  ['connection-narrowed', ['connectionNarrowed', 'Not done: the connection no longer covers this']],
  ['calendar-removed', ['calendarRemoved', 'Not done: bots may no longer use that calendar']],
]);

/**
 * Which call a request belongs to, for the page to put the question beside it. Never part of what is approved.
 * An id too long to be a label is left out: the request is then asked without one, never refused for it.
 */
function callLabel(call: PendingCall): { callId: string } | Record<string, never> {
  return call.id !== '' && call.id.length <= MAX_CALL_ID_CHARS ? { callId: call.id } : {};
}

// `writing` is a little more than such a command may take (RULE_GIT_TIMEOUT_MS, builtin/shell.ts), and less than an approval lasts (5 minutes).
const FOLDER_WAITS = { asking: 3000, starting: 10_000, writing: 270_000 } as const;

/** Kinds of tools that change something elsewhere than in a folder of the bot's. `fleet` starts helpers, whose own calls count. */
const NOT_IN_FOLDERS: ReadonlySet<string> = new Set(['fleet', 'browser', 'mail', 'calendar']);
function writesInFolders(spec: AnyToolSpec): boolean {
  return spec.writesFiles === true || (spec.effect === 'write' && !NOT_IN_FOLDERS.has(spec.category));
}

/** The folders a call may write in, or null where the policy does not say: that counts as everywhere. */
function foldersOf(policy: ToolRunContext['policy']): string[] | null {
  const { workspaceRoot, writablePaths, scratchDir } = policy as Partial<ToolRunContext['policy']>;
  return workspaceRoot === undefined || writablePaths === undefined || scratchDir === undefined ? null : botWritableRoots({ workspaceRoot, writablePaths, scratchDir });
}

const PREVIEW_CHARS = 600;
const PREVIEW_LINES = 12;
const PREVIEW_LINE_CHARS = 200;

/**
 * What the page shows of a result: its first few lines as lines, so a file or
 * a command's output reads as it would on screen. The status line is left
 * out, because the one-line summary says the same thing in plain words.
 */
function previewOf(body: string): string {
  const end = body.indexOf('\n');
  const text = hasStatusLine(body) ? (end === -1 ? '' : body.slice(end + 1)) : body;
  return text
    .split('\n', PREVIEW_LINES + 1)
    .slice(0, PREVIEW_LINES)
    .map((line) => (line.length > PREVIEW_LINE_CHARS ? `${line.slice(0, PREVIEW_LINE_CHARS)}…` : line))
    .join('\n')
    .slice(0, PREVIEW_CHARS)
    .trimEnd();
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

function hashOf(value: unknown): string {
  try {
    return sha256(canonicalJson(value));
  } catch {
    // A value that cannot be written canonically cannot match any approval.
    return '';
  }
}

function errorMessage(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').slice(0, 300);
}

function oneLine(text: string, max: number): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, max);
}

type Bounded<T> = { kind: 'done'; value: T } | { kind: 'threw'; error: unknown } | { kind: 'timeout' } | { kind: 'stopped' };

/**
 * Runs `work` under the tool's own time limit and the run's stop signal. A
 * well-behaved tool returns when its signal fires; one that does not is no
 * longer waited for after a short grace, so a hung tool cannot hang the turn.
 */
type Described = { kind: 'described'; descriptor: ApprovalDescriptor | null } | { kind: 'refused'; output: ToolOutput };

/** The tool's own description of the action, with "refused before asking" told apart from "nothing to ask". */
async function describeAction(spec: AnyToolSpec, args: unknown, ctx: ToolRunContext): Promise<Described> {
  if (spec.approval === undefined) return { kind: 'described', descriptor: null };
  try {
    return { kind: 'described', descriptor: await spec.approval(args, ctx) };
  } catch (err) {
    if (err instanceof RefusedBeforeAsking) return { kind: 'refused', output: err.output };
    throw err;
  }
}

async function runBounded<T>(
  work: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  parent: AbortSignal,
  graceMs: number,
): Promise<{ outcome: Bounded<T>; timedOut: boolean }> {
  const controller = new AbortController();
  let timedOut = false;
  let giveUp: (() => void) | undefined;
  const gaveUp = new Promise<'gave-up'>((resolve) => {
    giveUp = () => resolve('gave-up');
  });
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  const stop = (): void => {
    controller.abort();
    if (graceTimer === undefined) graceTimer = setTimeout(() => giveUp?.(), graceMs);
  };
  const onParentAbort = (): void => stop();
  if (parent.aborted) stop();
  else parent.addEventListener('abort', onParentAbort, { once: true });
  const limit = setTimeout(() => {
    timedOut = true;
    stop();
  }, timeoutMs);
  try {
    const running: Promise<Bounded<T>> = work(controller.signal).then(
      (value): Bounded<T> => ({ kind: 'done', value }),
      (error: unknown): Bounded<T> => ({ kind: 'threw', error }),
    );
    const first = await Promise.race([running, gaveUp]);
    if (first === 'gave-up') return { outcome: timedOut ? { kind: 'timeout' } : { kind: 'stopped' }, timedOut };
    return { outcome: first, timedOut };
  } finally {
    clearTimeout(limit);
    if (graceTimer !== undefined) clearTimeout(graceTimer);
    parent.removeEventListener('abort', onParentAbort);
  }
}

interface Outcome {
  status: ToolResultStatus;
  ok: boolean;
  modelText: string;
  summary: string;
  modelSummary?: string;
  preview?: string;
  ui?: ExecutedCall['ui'];
  images?: ExecutedCall['images'];
  meta?: ExecutedCall['meta'];
}

interface AuditFacts {
  /** Which gate decided, as a fixed word. */
  gate: string;
  action?: string;
  resource?: string;
  payloadHash?: string;
  /** Short fixed facts (codes, counts). Never arguments, never output. */
  facts?: Record<string, string | number | boolean | undefined>;
}

/**
 * The one path every tool call takes, in a fixed order:
 *
 *   lookup, enabled and granted, input size, coerce, validate, outward
 *   content policy, approval, rate limit, folder turn, concurrency slot, run (under the
 *   tool's time limit and the run's stop signal), bound output, post-check,
 *   audit.
 *
 * Never rejects: whatever goes wrong around a tool becomes that call's
 * result, so one failing call cannot take its siblings in the same step down
 * with it. Every outcome, refusals and failures included, writes one audit
 * row holding identifiers and hashes, never arguments or output.
 *
 * The rate-limit window and the concurrency slot are taken only after the
 * approval is in: a request can wait for its answer for hours, and must hold
 * neither while it does. One kind of tool counts for the rate limit before
 * it: one that has to ask a service on the network in order to say what it
 * would do (`approvalReads`). Otherwise a bot could have a service asked
 * without end by asking for changes that are refused.
 */
/**
 * The result limits of the profile a run works on, by the context its calls
 * are made with. The executor is built once with the standard profile; a
 * turn on the local profile needs its smaller caps for its own calls only.
 * The loop states them here (it builds every call's context), because the
 * context type itself has no field for them.
 */
const limitsByContext = new WeakMap<object, LoopProfile['results']>();

export function useResultLimits(ctx: ToolRunContext, limits: LoopProfile['results']): void {
  limitsByContext.set(ctx, limits);
}

/** How many arguments of a call the executor put into the right shape before running it (a number sent as text, and the like). */
const reshapedByResult = new WeakMap<object, number>();

export function reshapedCount(result: ExecutedCall): number {
  return reshapedByResult.get(result) ?? 0;
}

/** A result's notes without the one that is for the executor alone. */
function withoutOutside(meta: NonNullable<ToolOutput['meta']>): NonNullable<ToolOutput['meta']> {
  if (meta.outside === undefined) return meta;
  const { outside: _counted, ...rest } = meta;
  return rest;
}

export function createToolExecutor(options: ToolExecutorOptions): ToolExecutor {
  const { registry, rateLimiter, gate, spill, profile, log } = options;
  const folders = options.folders ?? createFolderTurns();
  const folderWaits = options.folderWaits ?? FOLDER_WAITS;
  const graceMs = options.settleGraceMs ?? 2000;
  /** Secret values each run was handed, so they are replaced in everything this executor returns for that run. */
  const secretsByRun = new WeakMap<ToolRunContext, string[]>();
  /** Results that are the owner's own file content, read or diffed: never passed through the secret scrub (P-172). */
  const verbatim = new WeakSet<object>();
  /**
   * What a conversation has taken in so far that other people wrote: anything from a tool whose results come
   * from outside, what a helper bot reported, and what a command printed that could have fetched it. Kept by
   * the code that runs the tools, in the conversation's own saved state (`TurnState.takenIn`), and sent along
   * with a request to send something (`facts.untrusted`), where the main process reads it for learned trust.
   *
   * It is kept with the conversation and not with one turn, so a later turn, a resumed task and a start of the
   * app after a restart still know. It only ever grows, and it can only make a request ask. Nothing a model
   * writes is an input. Where there is no record, the answer is "it has": not known is never "nothing read".
   */
  const MAX_SENDERS_REMEMBERED = 200;
  const noteTakenIn = (spec: AnyToolSpec, output: ToolOutput, ctx: ToolRunContext, how: { framedRefusal?: boolean; ownWords?: boolean } = {}): void => {
    // The main process said of this one command that what it prints is nothing anybody else wrote (ApprovalDecision).
    if (how.ownWords === true && spec.contentKind === 'command') return;
    const what = output.meta?.outside;
    // A command that may use the network can print whatever it fetched, and so can one that ran outside the
    // container, whatever the bot's network setting says. (A policy that does not say is not "off".)
    const onlineCommand = spec.contentKind === 'command' && (ctx.policy as Partial<ToolRunContext['policy']>).network?.mode !== 'off';
    const fromOutside = how.framedRefusal === true || spec.contentKind === 'external' || spec.category === 'fleet' || spec.category === 'fleet-task' || onlineCommand || what === 'content';
    if (!fromOutside || what === 'none') return;
    try {
      ctx.turnState.update((state) => {
        const seen = { other: state.takenIn?.other ?? true, mailFrom: new Set(state.takenIn?.mailFrom ?? []) };
        if (what === undefined || what === 'content' || spec.contentKind !== 'external') {
          seen.other = true;
        } else {
          for (const address of what.mailFrom) {
            const sender = typeof address === 'string' ? address.trim().toLowerCase() : '';
            // A sender that cannot be kept (not an address, or one too many) counts as content of unknown origin.
            if (sender === '' || sender.length > 320 || (seen.mailFrom.size >= MAX_SENDERS_REMEMBERED && !seen.mailFrom.has(sender))) seen.other = true;
            else seen.mailFrom.add(sender);
          }
        }
        state.takenIn = { other: seen.other, mailFrom: [...seen.mailFrom].sort() };
      });
    } catch (err) {
      // A record that could not be written is a record that is not there, which reads as "it has".
      log('what a tool brought in could not be noted', err);
      try {
        ctx.turnState.update((state) => {
          delete state.takenIn;
        });
      } catch {
        /* nothing more to do: `takenInBy` answers "it has" for a state it cannot read */
      }
    }
  };
  const secretsFor = (ctx: ToolRunContext): string[] => {
    let list = secretsByRun.get(ctx);
    if (list === undefined) {
      list = [];
      secretsByRun.set(ctx, list);
    }
    return list;
  };

  const refused = (key: RefusalKey, status: ToolResultStatus, summary: string, extra = ''): Outcome => ({
    status,
    ok: false,
    modelText: extra === '' ? refusalText(key) : `${refusalText(key)}\n${extra}`,
    summary,
  });

  const isOffered = async (spec: AnyToolSpec, ctx: OfferedToolsContext): Promise<boolean> => {
    if (ctx.bot.chatOnly || !ctx.bot.tools.includes(spec.name)) return false;
    const narrowed = ctx.offeredTools;
    if (narrowed !== undefined && !(Array.isArray(narrowed) ? narrowed.includes(spec.name) : (narrowed as ReadonlySet<string>).has(spec.name))) return false;
    let capabilities: RunnerCapabilities;
    try {
      capabilities = await ctx.services.runner.capabilities();
    } catch {
      capabilities = NO_RUNNER;
    }
    const offer: OfferCtx = {
      bot: ctx.bot,
      runKind: ctx.runKind,
      depth: ctx.depth,
      chatOnly: false,
      unattended: ctx.unattended,
      capabilities,
      ...(ctx.goal?.mayDelegate === true ? { goalDelegate: true } : {}),
      configured: configuredFor(ctx.bot, ctx.services),
    };
    // Asked of the registry, so the answer is the one the model's tool list was built from.
    return registry.offered(offer).some((offeredSpec) => offeredSpec.name === spec.name);
  };

  const windowTokens = (ctx: ToolRunContext): number | undefined => {
    try {
      return ctx.services.meter.snapshot({ taskId: ctx.taskId, botId: ctx.botId }).context?.window;
    } catch {
      return undefined;
    }
  };

  /** Bounds what a tool returned and turns it into what the model, the page and the transcript get. */
  const shape = async (spec: AnyToolSpec, output: ToolOutput, ctx: ToolRunContext, notes: string[], ran = true, ownWords = false): Promise<Outcome> => {
    const ok = output.ok === true;
    // Counted before anything is cut or framed: what the conversation took in is a fact about the call, not about
    // its text. A call that failed counts as well when the tool ran: the error an outside service sent back
    // is its words, and they reach the model. A tool that refused before anybody was asked has not run, but it may
    // have looked first (`approvalReads`) and say what it found: which tabs or columns there are, by names other
    // people chose. It says so itself, by framing them as data; a refusal in the app's own fixed words does not count.
    const framedRefusal = !ran && output.meta?.dataFramed === true;
    if (ok || ran || framedRefusal) noteTakenIn(spec, output, ctx, { framedRefusal, ownWords });
    let status: ToolResultStatus = output.status ?? (ok ? 'ok' : 'error');
    // A tool cannot report success and failure at once; `ok` is what is logged, shown and counted.
    if (ok && status !== 'ok') status = 'ok';
    if (!ok && status === 'ok') status = 'error';
    const summary = oneLine(output.summary, 300) || (ok ? `${spec.name} finished` : `${spec.name} failed`);
    // The page's line may repeat a name out of what was read. In front of the model's text it would stand outside the data frame, as if the app said it.
    const modelSummary = output.modelSummary === undefined ? undefined : oneLine(output.modelSummary, 300) || (ok ? 'done' : 'not done');
    const limits = limitsByContext.get(ctx) ?? profile.results;
    const exempt = output.meta?.spillExempt === true;
    const durable = output.meta?.durable;

    // 1. The hard cap, before anything else looks at the text.
    const capped = truncateBytes(output.modelText, Math.min(spec.maxOutputBytes, limits.hardCapBytes));
    let body = capped.text;
    const isContent = spec.contentKind === 'own-file' || spec.contentKind === 'external';

    // Exact values the host was handed are replaced here, before the text is saved anywhere (P-177): the spill
    // file is read back in later turns, when this run's list of values is gone. The owner's own files are the
    // exception (P-172): a read or a diff must reach the model exactly as it is on disk.
    if (spec.contentKind !== 'own-file') body = scrubSecrets(body, secretsFor(ctx));

    // 2. Spill: a long result goes to a file and the model gets a preview. Never for content that can be read
    //    again from where it lives (a spill file included), or that is itself a preview: one rule, shouldSpill.
    //    A result that is not content is trimmed to head and tail far below the spill threshold; it is saved
    //    whole first whenever that trim will cut it, so the marker always names a file with the middle (P-205).
    let fullAt: string | undefined = durable?.path;
    let spilled = false;
    const question = { text: body, ...(durable !== undefined ? { durable: true, readPath: durable.path } : {}), ...(exempt ? { spillExempt: true } : {}) };
    const asPreview = shouldSpill(question, spill, limits);
    const beforeTrim = !asPreview && !isContent && shouldSpill(question, spill, { spillAtChars: limits.trimAtChars });
    if (asPreview || beforeTrim) {
      try {
        const ref = await spill.spill({ botId: ctx.botId, sessionId: ctx.sessionId }, spec.name, body);
        if (asPreview) {
          body = spill.preview(body, ref);
          spilled = true;
        }
        fullAt = ref.path;
      } catch (err) {
        log(`spill failed for ${spec.name}`, err);
      }
    }

    // 3. Trim. Reads and fetched pages may be longer than other results, up to a share of the window.
    if (!exempt) {
      if (isContent || spilled) {
        const cap = contentCapChars(limits, windowTokens(ctx));
        const half = Math.floor(cap * 0.45);
        body = trimResult(body, { trimAtChars: cap, head: half, tail: half, ...(fullAt !== undefined ? { fullAt } : {}) });
      } else {
        body = trimResult(body, { trimAtChars: limits.trimAtChars, head: limits.head, tail: limits.tail, ...(fullAt !== undefined ? { fullAt } : {}) });
      }
    }

    // 4. No single line may be unbounded either.
    body = clipLines(body, limits.lineClip);
    if (capped.truncated) body += `\n[The output was cut: it was larger than this tool may return.]`;

    // Post-check: content from outside is framed as data. Nothing is removed from it and nothing is blocked.
    if (spec.contentKind === 'external' && ok && output.meta?.dataFramed !== true) {
      const source = output.ui?.kind === 'web' ? output.ui.url : spec.name;
      body = dataNote(body, source);
    }
    for (const note of notes) body += `\n[Note: ${note}.]`;

    const preview = previewOf(body);
    const modelText = hasStatusLine(body) ? body : `${statusLine(ok, modelSummary ?? summary)}\n${body}`;

    // The page's payload is checked like any other input and travels beside the model's text, never inside it.
    const ui = output.ui === undefined ? undefined : ToolUiPayload.safeParse(output.ui);
    // A picture is named by a path or by a hash, never both and never neither; anything else is dropped.
    const images = Array.isArray(output.images)
      ? output.images.filter((image) => (typeof image.path === 'string') !== (typeof image.sha256 === 'string' && /^[0-9a-f]{64}$/.test(image.sha256)))
      : undefined;
    const shaped = {
      status,
      ok,
      modelText,
      summary,
      ...(modelSummary !== undefined ? { modelSummary } : {}),
      ...(preview !== '' ? { preview } : {}),
      ...(ui?.success === true ? { ui: ui.data } : {}),
      ...(images !== undefined && images.length > 0 ? { images } : {}),
      ...(output.meta !== undefined ? { meta: withoutOutside(output.meta) } : {}),
    };
    if (ok && spec.contentKind === 'own-file') verbatim.add(shaped);
    return shaped;
  };

  /**
   * What a tool is handed in place of the run's approvals service while it runs. It is the same service; the
   * only additions are for the conversation. Every question the tool puts by itself (a page to open, a step in
   * another app, a coding program's own question) is labelled with the call it belongs to, and the call is
   * shown as waiting for exactly as long as a person is being asked: from the moment the main process says the
   * request waits for one, until it is answered. Who may answer, and what the answer is bound to, is untouched.
   */
  const approvalsDuring = (call: PendingCall, ctx: ToolRunContext): HostServices['approvals'] => {
    const base = ctx.services.approvals;
    let asking = 0;
    return {
      request: async (input, signal, onWaiting) => {
        let waited = false;
        try {
          return await base.request(input.callId === undefined ? { ...input, ...callLabel(call) } : input, signal, (approvalId) => {
            // Told again under a new id when the owner chose another level meanwhile: still one question.
            if (!waited) asking += 1;
            waited = true;
            ctx.emit({ type: 'tool-run', callId: call.id, name: call.name, phase: 'waiting-approval', approvalId });
            onWaiting?.(approvalId);
          });
        } finally {
          if (waited) {
            asking -= 1;
            // Several questions of one call can wait at once (pages read side by side): the call runs on when the
            // last is answered. Said after a stop as well, so the run never goes on counting this call as waiting.
            if (asking === 0) ctx.emit({ type: 'tool-run', callId: call.id, name: call.name, phase: 'running' });
          }
        }
      },
      redeem: (token, payload) => base.redeem(token, payload),
      cancelRun: (runId) => base.cancelRun(runId),
    };
  };

  const decide = async (call: PendingCall, ctx: ToolRunContext, facts: AuditFacts): Promise<Outcome> => {
    const secrets = secretsFor(ctx);
    if (ctx.signal.aborted) {
      facts.gate = 'stopped';
      return refused('cancelled', 'cancelled', 'Stopped');
    }

    // 1. Lookup. An unknown name is answered, never run, and is not a failure of anything.
    const spec = registry.get(call.name);
    if (spec === undefined) {
      facts.gate = 'lookup';
      return refused('unknownTool', 'unknown_tool', 'Not run: no such tool');
    }

    // 2. Enabled and granted. A tool this bot was not given looks exactly like one that does not exist.
    if (!(await isOffered(spec, ctx))) {
      facts.gate = 'grant';
      // A tool the bot does have, held back for this turn because its changes cannot be reviewed: the owner's
      // card says that, and not that there is no such tool. The model is told the same as for any tool it was
      // not offered.
      const heldBack = ctx.writesRefused === true && spec.effect === 'write' && !ctx.bot.chatOnly && ctx.bot.tools.includes(spec.name);
      return refused('unknownTool', 'unknown_tool', heldBack ? 'Not run: this bot can only read right now' : 'Not run: no such tool');
    }
    facts.action = spec.effect;

    // 3. Input size, then shape, then validation. Nothing has run yet.
    if (call.truncated === true && spec.effect === 'write') {
      facts.gate = 'cut-off';
      return refused('truncatedCall', 'truncated', 'Not run: the call arrived incomplete');
    }
    if (Buffer.byteLength(call.argsText, 'utf8') > spec.maxInputBytes) {
      facts.gate = 'input-size';
      return refused('inputTooLarge', 'invalid_args', 'Not run: the arguments were too large');
    }
    if (call.argsError !== undefined) {
      facts.gate = 'parse';
      return refused('invalidArgs', 'invalid_args', 'Not run: the arguments could not be read', `- the arguments were not valid JSON: ${oneLine(call.argsError, 300)}`);
    }
    const coerced = coerceArgs(spec.schema, call.args);
    if (!coerced.ok) {
      facts.gate = 'validate';
      return refused('invalidArgs', 'invalid_args', 'Not run: the arguments were not valid', coerced.error);
    }
    const args: unknown = coerced.args;
    facts.payloadHash = hashOf(args);
    if (coerced.coerced.length > 0) facts.facts = { ...facts.facts, reshaped: coerced.coerced.length };

    // 4. No policy means refusal. A run that reaches this point without one is denied, whatever the tool.
    const policy = ctx.policy as ToolRunContext['policy'] | null | undefined;
    if (policy === null || policy === undefined) {
      facts.gate = 'no-policy';
      return refused('noPolicy', 'policy_refused', 'Not run: this run has no permission settings');
    }

    const user: FolderUser = { botId: ctx.botId, folders: foldersOf(policy) };

    // 5. Outward content policy: only what leaves the machine is looked at.
    const outward = checkOutward(spec, args, secrets);
    if (!outward.ok) {
      facts.gate = 'outward';
      return refused('secretInRequest', 'policy_refused', 'Not run: the request contained a saved secret');
    }

    // 6. Approval. The tool describes the action; only the executor talks to the approvals service.
    if (spec.effect === 'write' && spec.approval === undefined) {
      facts.gate = 'no-approval-rule';
      return refused('noApprovalRule', 'policy_refused', 'Not run: this tool has no approval rule');
    }
    // Taken only when a call is about to run: one that waits for an answer has used nothing. The exception is a tool
    // that has to look something up on the network to say what it would do: it counts before that, once for the
    // whole call, so that asking again and again is slowed down like anything else.
    const overLimit = (): Outcome | null => {
      if (spec.rateLimit === undefined) return null;
      const taken = rateLimiter.take(`${ctx.botId}\u0000${spec.name}`, spec.rateLimit);
      if (taken.ok) return null;
      facts.gate = 'rate-limit';
      const seconds = Math.max(1, Math.ceil(taken.retryAfterMs / 1000));
      facts.facts = { ...facts.facts, retryAfterS: seconds };
      return refused('rateLimited', 'rate_limited', 'Paused: called too often', `It can be used again in about ${seconds} second${seconds === 1 ? '' : 's'}.`);
    };
    const countsBeforeAsking = spec.approvalReads === true && spec.approval !== undefined;
    if (countsBeforeAsking) {
      const paused = overLimit();
      if (paused !== null) return paused;
    }
    let approvedVia: string | undefined;
    let ownWords = false;
    let allowed: ToolRunContext['allowed'];
    let redeem: { token: ApprovalToken; payload: unknown } | undefined;
    if (spec.approval !== undefined) {
      const described = await describeAction(spec, args, ctx);
      if (described.kind === 'refused') {
        // Refused before there was anything to ask about. The tool is not run: it would look at the world
        // again, and a refusal at this step must never become an action nobody was asked about.
        facts.gate = 'pre-approval';
        const early = described.output;
        if (early === null || typeof early !== 'object' || typeof early.modelText !== 'string' || typeof early.summary !== 'string') {
          return refused('internalError', 'error', `${spec.name} failed unexpectedly`);
        }
        // The tool did nothing, and most refusals here are its own fixed words. One that repeats what it found
        // while it looked is framed as data, and `shape` counts that as taken in from outside.
        return shape(spec, { ...early, ok: false }, ctx, [], false);
      }
      const descriptor = described.descriptor;
      if (descriptor === null && spec.effect === 'write') {
        // "Nothing to ask" is not something a tool that changes things may say.
        facts.gate = 'no-approval-rule';
        return refused('noApprovalRule', 'policy_refused', 'Not run: this tool has no approval rule');
      }
      if (descriptor !== null) {
        const askedHash = hashOf(descriptor.payload);
        facts.action = descriptor.action;
        facts.resource = scrubSecrets(descriptor.ruleKey, secrets).slice(0, 2048);
        facts.payloadHash = askedHash;
        // A command that would run outside the container goes by a rule only when nothing else is at work in its
        // folders. A call that is just ending is waited for; anything longer, and the owner is asked. The tool says
        // `false` itself where no rule could answer, and then nobody waits.
        let folderQuiet = false;
        if (descriptor.facts?.outsideContainer === true && descriptor.facts.folderQuiet !== false) {
          try {
            const free = await folders.alone(user, folderWaits.asking, ctx.signal);
            free?.();
            folderQuiet = free !== null;
          } catch {
            facts.gate = 'stopped';
            return refused('cancelled', 'cancelled', 'Stopped');
          }
        }
        const summary = oneLine(descriptor.summary, 2000) || spec.name;
        const shownSummary = scrubSecrets(summary, secrets);
        const input: ApprovalRequestInput = {
          runId: ctx.runId,
          taskId: ctx.taskId,
          botId: ctx.botId,
          sessionId: ctx.sessionId,
          ...callLabel(call),
          kind: descriptor.kind,
          action: descriptor.action,
          ruleKey: descriptor.ruleKey.slice(0, 500),
          summary,
          payload: descriptor.payload,
          ...(descriptor.findings !== undefined ? { findings: descriptor.findings.slice(0, 16) } : {}),
          reason: descriptor.reason.slice(0, 4000),
          unattended: ctx.unattended,
          alwaysAllowOffered: descriptor.alwaysAllowOffered,
          // For something that is sent, and for a command that leaves the container (a push sends too), the main
          // process is also told what this conversation has taken in from outside so far.
          ...(descriptor.action === 'send'
            ? { facts: { ...descriptor.facts, untrusted: takenInBy(ctx) } }
            : descriptor.facts?.outsideContainer === true
              ? { facts: { ...descriptor.facts, untrusted: takenInBy(ctx), folderQuiet } }
              : descriptor.facts !== undefined
                ? { facts: descriptor.facts }
                : {}),
          // The loop puts the chat's own permission mode here when the user changed it for this chat.
          ...(policy.preset !== ctx.bot.preset ? { chatPreset: policy.preset } : {}),
        };
        // The call is shown as waiting for the owner only once the main process says a person is being asked,
        // and under the id the request waits with. Most requests never get there: a rule or a standing
        // permission answers them at once, and a call that was never waiting must never have looked like it.
        const decision: ApprovalDecision = await ctx.services.approvals.request(input, ctx.signal, (approvalId) => {
          ctx.emit({ type: 'tool-run', callId: call.id, name: call.name, phase: 'waiting-approval', approvalId, summary: shownSummary });
        });
        facts.gate = 'approval';
        // Anything but a yes: the call will not run. The conversation is told now, with the reason, because the
        // result itself is only sent with the results of the step's other calls, and one of those may go on
        // waiting for the owner for a long time. Without this the card would go on saying it waits, or runs.
        const notRun = (outcome: Outcome): Outcome => {
          ctx.emit({ type: 'tool-run', callId: call.id, name: call.name, phase: 'not-run', summary: scrubSecrets(outcome.summary, secrets) });
          return outcome;
        };
        switch (decision.outcome) {
          case 'denied': {
            facts.facts = { ...facts.facts, by: decision.by, reason: oneLine(decision.reasonCode, 64) };
            // What the owner read on the card never reaches the model; these lines do (P-182).
            const detail = (descriptor.refusalDetail ?? '').slice(0, 2000);
            if (decision.by === 'user') return notRun(refused('approvalDenied', 'denied', 'Not done: you said no', detail));
            // One status, several causes: the model is told the real one.
            if (APPROVAL_UNAVAILABLE_CODES.has(decision.reasonCode)) return notRun(refused('approvalUnavailable', 'policy_refused', 'Not done: the approval could not be asked for'));
            const because = DENIED_BECAUSE.get(decision.reasonCode);
            if (because !== undefined) return notRun(refused(because[0], 'policy_refused', because[1], detail));
            return notRun(refused('policyRefused', 'policy_refused', 'Not done: the settings for this bot do not allow it', detail));
          }
          case 'expired':
            // A lock or a door waits a few minutes only, whatever the owner set: said, so that the bot does not tell them otherwise.
            return notRun(refused('approvalNoAnswer', 'skipped', 'Skipped: nobody answered', descriptor.action === 'home-secure' ? `A request for a lock, a door, an alarm or a script waits ${HOME_SECURE_WAIT_WORDS}.` : ''));
          case 'cancelled':
            // The request was withdrawn while it waited. Which of the two it was is kept with the result, so
            // the conversation still says so after a restart.
            return notRun(refused('cancelled', 'cancelled', stoppedByAppClosing(ctx.signal) ? WAITING_WHEN_CLOSED : 'Stopped'));
          case 'queued':
            facts.facts = { ...facts.facts, approvalId: oneLine(decision.approvalId, 96) };
            return notRun(refused('approvalQueued', 'skipped', 'Waiting in the approvals list; not done'));
          case 'approved': {
            // The approval is for one exact payload. The action is described again now, at the moment it is
            // about to run, and its hash must be the one that was approved: one changed byte refuses it.
            const againStep = await describeAction(spec, args, ctx);
            const again = againStep.kind === 'described' ? againStep.descriptor : null;
            const nowHash = again === null ? '' : hashOf(again.payload);
            const token = decision.token;
            const expired = token.expiresAt !== undefined && Date.parse(token.expiresAt) <= ctx.services.now().getTime();
            if (askedHash === '' || nowHash !== askedHash || token.payloadHash !== askedHash || token.botId !== ctx.botId || expired) {
              facts.gate = 'approval-mismatch';
              return notRun(refused('approvalMismatch', 'policy_refused', 'Not done: the action changed after it was approved'));
            }
            approvedVia = decision.via;
            ownWords = decision.ownWords === true;
            allowed = { via: decision.via, ...(decision.repository !== undefined ? { repository: decision.repository } : {}) };
            redeem = { token, payload: again?.payload };
            facts.facts = { ...facts.facts, via: decision.via, scope: token.scope };
            ctx.emit({ type: 'tool-run', callId: call.id, name: call.name, phase: 'running', summary: shownSummary });
            break;
          }
        }
        if (approvedVia === undefined) {
          // An outcome this build does not know is not a yes.
          return notRun(refused('approvalUnavailable', 'policy_refused', 'Not done: the approval could not be asked for'));
        }
        if (ctx.signal.aborted) return refused('cancelled', 'cancelled', 'Stopped');
      }
    }

    // 7. Rate limit, taken only now: a call waiting for an answer has used nothing (but see `approvalReads`).
    if (!countsBeforeAsking) {
      const paused = overLimit();
      if (paused !== null) return paused;
    }

    // 8. Its turn. First the folders: a call that can write in them starts only while no command has them for itself.
    //    A Git command that a learned rule answered is the one that gets them for itself: nobody sees it, it runs
    //    outside the container, and what the main process finds in the repository when the approval goes back to it
    //    (step 9) has to stay as it is until the command has ended. Taken before the slot, so that a call waiting
    //    for a folder takes no slot from bots that work elsewhere.
    let leave: (() => void) | undefined;
    try {
      if (allowed?.via === 'rule' && allowed.repository !== undefined) {
        // The repository by its name too: the main process found it by the settings as they are now, the run may have begun under others.
        const held = await folders.alone({ ...user, folders: user.folders === null ? null : [...user.folders, allowed.repository] }, folderWaits.starting, ctx.signal);
        if (held === null) {
          facts.gate = 'folder-busy';
          return refused('folderBusy', 'policy_refused', 'Not run: something else is at work in this folder');
        }
        leave = held;
      } else if (writesInFolders(spec)) {
        const at = await folders.writing(user, folderWaits.writing, ctx.signal);
        if (at === null) {
          facts.gate = 'folder-held';
          return refused('folderHeld', 'policy_refused', 'Not done: a Git command has had this folder for too long');
        }
        leave = at;
      }
    } catch {
      facts.gate = 'stopped';
      return refused('cancelled', 'cancelled', 'Stopped');
    }
    //    Then the concurrency slot: queued, never refused. A tool that starts a helper takes none itself, because the
    //    helper's own calls need slots and a parent holding one while it waits for them could wedge the host.
    let release: (() => void) | undefined;
    if (spec.category !== 'fleet') {
      try {
        release = await gate.acquire(ctx.signal);
      } catch {
        leave?.();
        facts.gate = 'stopped';
        return refused('cancelled', 'cancelled', 'Stopped');
      }
    }

    // 9. Run. First the approval goes back to the process that gave it, with the payload about to be acted
    //    on: main accepts each approval once and only for that payload, so a decision that was reused or an
    //    action that differs from what was approved stops here, whatever this process believes.
    if (redeem !== undefined) {
      // A fault while asking is a no.
      const accepted = await ctx.services.approvals.redeem(redeem.token, redeem.payload).then(
        (answer) => answer === true,
        () => false,
      );
      if (!accepted) {
        leave?.();
        release?.();
        facts.gate = 'approval-mismatch';
        return refused('approvalMismatch', 'policy_refused', 'Not done: the approval could not be used');
      }
      if (ctx.signal.aborted) {
        leave?.();
        release?.();
        facts.gate = 'stopped';
        return refused('cancelled', 'cancelled', 'Stopped');
      }
    }
    const started = Date.now();
    let bounded: Awaited<ReturnType<typeof runBounded<ToolOutput>>>;
    try {
      bounded = await runBounded<ToolOutput>(
        (signal) => {
          const work = (async () =>
            spec.run(args, {
              ...ctx,
              allowed,
              services: { ...ctx.services, approvals: approvalsDuring(call, ctx) },
              signal,
              noteSecret: (value: string) => {
                if (value.length >= 4 && !secrets.includes(value)) secrets.push(value);
                ctx.noteSecret(value);
              },
            }))();
          // The folders are free when the tool has really ended, also where it is no longer waited for.
          if (leave !== undefined) void work.then(leave, leave);
          return work;
        },
        spec.timeoutMs,
        ctx.signal,
        graceMs,
      );
    } finally {
      release?.();
    }
    facts.gate = 'run';
    facts.facts = { ...facts.facts, ms: Date.now() - started };
    const { outcome, timedOut } = bounded;

    // Whether this was a stop is read from the run's own signal, never guessed from how the promise ended.
    const stoppedByUser = ctx.signal.aborted;
    if (outcome.kind === 'stopped' || (stoppedByUser && (outcome.kind === 'threw' || (outcome.kind === 'done' && outcome.value.ok !== true)))) {
      facts.gate = 'stopped';
      return refused('cancelled', 'cancelled', 'Stopped');
    }
    if (outcome.kind === 'timeout' || (timedOut && (outcome.kind === 'threw' || (outcome.kind === 'done' && outcome.value.ok !== true)))) {
      facts.gate = 'timeout';
      // What the tool managed to report before it was stopped is still worth having.
      const partial = outcome.kind === 'done' && typeof outcome.value.modelText === 'string' ? outcome.value : undefined;
      const base = refused('timeout', 'timeout', `Stopped: ${spec.name} took too long`);
      if (partial === undefined) return base;
      const { modelSummary: _early, ...shaped } = await shape(spec, { ...partial, ok: false, status: 'timeout' }, ctx, []);
      return { ...shaped, status: 'timeout', ok: false, summary: base.summary, modelText: `${base.modelText}\n${shaped.modelText}` };
    }
    if (outcome.kind === 'threw') {
      // A failure of the tool: logged, shown and counted.
      log(`tool ${spec.name} threw`, outcome.error);
      facts.facts = { ...facts.facts, threw: true };
      // What it reported goes to the model, and for a tool that talks to the outside those can be the outside's words.
      noteTakenIn(spec, { ok: false, modelText: '', summary: '' }, ctx);
      return refused('internalError', 'error', `${spec.name} failed unexpectedly`, `- what it reported: ${errorMessage(outcome.error)}`);
    }

    // 10 and 11. Bound the output and post-check it.
    const output = outcome.value as ToolOutput | null | undefined;
    if (output === null || typeof output !== 'object' || typeof output.modelText !== 'string' || typeof output.summary !== 'string') {
      log(`tool ${spec.name} returned no usable result`);
      facts.facts = { ...facts.facts, malformed: true };
      return refused('internalError', 'error', `${spec.name} failed unexpectedly`);
    }
    if (output.ok !== true) log(`tool ${spec.name} reported a failure: ${oneLine(scrubSecrets(output.summary, secrets), 200)}`);
    const lowered = coerced.coerced.filter((note) => note.includes('was lowered to'));
    const shaped = await shape(spec, output, ctx, lowered, true, ownWords);
    facts.facts = { ...facts.facts, bytes: Buffer.byteLength(shaped.modelText, 'utf8') };
    return shaped;
  };

  return {
    async execute(call, ctx): Promise<ExecutedCall> {
      const startedAt = Date.now();
      const facts: AuditFacts = { gate: 'start' };
      let outcome: Outcome;
      try {
        outcome = await decide(call, ctx, facts);
      } catch (err) {
        // Anything that throws around a tool (its approval description, a service) is that call's error result.
        log(`tool call ${call.name.slice(0, 64)} failed around the tool`, err);
        facts.facts = { ...facts.facts, threw: true, at: facts.gate };
        facts.gate = 'internal';
        outcome = ctx.signal.aborted
          ? refused('cancelled', 'cancelled', 'Stopped')
          : refused('internalError', 'error', 'The tool failed unexpectedly', `- what it reported: ${errorMessage(err)}`);
        // The same as for a tool that threw: what was reported reaches the model.
        const around = registry.get(call.name);
        if (around !== undefined && !ctx.signal.aborted) noteTakenIn(around, { ok: false, modelText: '', summary: '' }, ctx);
      }

      // Exact values the host was handed are replaced before anything is stored or shown.
      const secrets = secretsFor(ctx);
      // The owner's own files reach the model verbatim (P-172): a value a connector noted earlier in the turn
      // must not turn a correct read or diff into '[redacted]', which the model then "repairs".
      const ownFile = verbatim.has(outcome);
      const result: ExecutedCall = {
        call,
        status: outcome.status,
        ok: outcome.ok,
        modelText: ownFile ? outcome.modelText : scrubSecrets(outcome.modelText, secrets),
        summary: scrubSecrets(outcome.summary, secrets),
        ...(outcome.modelSummary !== undefined ? { modelSummary: scrubSecrets(outcome.modelSummary, secrets) } : {}),
        ...(outcome.preview !== undefined ? { preview: ownFile ? outcome.preview : scrubSecrets(outcome.preview, secrets) } : {}),
        ...(outcome.ui !== undefined ? { ui: outcome.ui } : {}),
        ...(outcome.images !== undefined ? { images: outcome.images } : {}),
        ...(outcome.meta !== undefined ? { meta: outcome.meta } : {}),
        durationMs: Date.now() - startedAt,
      };
      const reshaped = facts.facts?.reshaped;
      if (typeof reshaped === 'number' && reshaped > 0) reshapedByResult.set(result, reshaped);

      // 12. Audit: one row for every outcome. Identifiers and hashes only; a failed write never fails the call.
      const detail = [`gate=${facts.gate}`, ...Object.entries(facts.facts ?? {}).flatMap(([key, value]) => (value === undefined ? [] : [`${key}=${String(value)}`]))].join(' ');
      const entry: AuditInput = {
        kind: 'tool',
        botId: ctx.botId.slice(0, 64),
        runId: ctx.runId.slice(0, 96),
        sessionId: ctx.sessionId.slice(0, 64),
        tool: call.name.slice(0, 64),
        ...(facts.action !== undefined ? { action: facts.action.slice(0, 64) } : {}),
        status: result.status,
        ...(facts.resource !== undefined ? { resource: facts.resource } : {}),
        detail: scrubSecrets(detail, secrets).slice(0, 4000),
        ...(facts.payloadHash !== undefined && facts.payloadHash !== '' ? { payloadHash: facts.payloadHash } : {}),
      };
      try {
        await ctx.services.audit.append(entry);
      } catch (err) {
        log('audit write failed', err);
      }
      return result;
    },
  };
}
