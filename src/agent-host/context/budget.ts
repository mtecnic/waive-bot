import { UNKNOWN_WINDOW } from '../../shared/settings';
import type { ChatMessage, ToolDefinition } from '../../shared/events';
import { estimateMessageTokens, estimateTextTokens, estimateToolsTokens, scaleUp } from '../../providers/tokens';
import type { StoredMessage } from '../contracts';
import { STANDARD_PROFILE } from '../profile';
import type { LoopProfile } from '../profile';

export type WindowSource = 'measured' | 'stated' | 'catalog' | 'unknown';

export interface ContextBudgetInput {
  /** Context window in tokens. Undefined only with source 'unknown'. */
  window?: number;
  /** The model's own output ceiling, when known. */
  maxOutput?: number;
  /** Thinking is on: the reply reserve must hold the reasoning too. */
  thinking: boolean;
  /** A user- or routine-imposed cap on the prompt, below the window. */
  ceiling?: number;
  /** Where `window` came from. Only 'measured' is what the server really loaded. */
  windowSource: WindowSource;
}

export interface ContextMeasure {
  system: number;
  tools: number;
  messages: number;
  note: number;
  overhead: number;
  /** Sum of the parts. */
  used: number;
  /**
   * What the whole prompt may hold. The conversation's share is
   * min(ceiling, window - reply reserve - tool schemas); the schemas' own
   * cost is added back so that `used / budget` compares like with like.
   */
  budget: number;
}

/**
 * The arithmetic of one model call's context: how much the prompt costs, how
 * much room the reply keeps, and how full that makes the window. One object
 * per turn; `setAnchor` ties the estimate to a server count so later
 * estimates are scaled from a real figure.
 */
export interface ContextBudget {
  measure(rendered: ChatMessage[], tools: ToolDefinition[], note?: string): ContextMeasure;
  replyReserve(): number;
  /** The `max_tokens` value to send with this prompt. */
  maxTokensFor(m: ContextMeasure): number;
  /** 0..1 and beyond: used / budget. */
  pressure(m: ContextMeasure): number;
  /** True when sending this prompt would not leave the reply reserve. The host then refuses to send it. */
  wouldOverflow(m: ContextMeasure): boolean;
  /**
   * A server-reported prompt size for the request with this fingerprint: the
   * whole prompt as the server counted it (cached tokens are part of it, not
   * extra). It can raise the estimate for that request, never lower it.
   */
  setAnchor(promptTokens: number, fingerprint: string): void;
  /** A refusal stated the server's real window. */
  onStatedWindow(n: number): void;
  /**
   * Switches the reply settings (reserve, margins, template allowance) to
   * another profile's. The loop calls it once, before the first measurement,
   * when a turn runs on the local profile: the budget is built before the
   * profile is known, because choosing the profile needs the window.
   */
  useReply?(reply: LoopProfile['reply']): void;
  /**
   * The server's own count of the fixed start of every request (the system
   * prompt and the tool definitions as they are sent now), when it could be
   * counted. Those two parts are then that figure and not an estimate. A
   * part left out goes back to being estimated: the caller sets this again
   * whenever the system text or the tool list changes.
   */
  setMeasuredPrefix?(tokens: { system?: number; tools?: number }): void;
  /** True while no server count has anchored the estimate. */
  estimated: boolean;
  window: number | undefined;
  windowSource: WindowSource;
}

/**
 * The window assumed when nothing is known about the model (64,000; see
 * `UNKNOWN_WINDOW` in src/shared/settings.ts for why). It is never used
 * silently: a budget built on it reports `estimated` and source 'unknown',
 * so the page can say the figure is a guess. The earlier project used a
 * guess as if it were a fact.
 */
export { UNKNOWN_WINDOW };

/** Identifies one rendered message cheaply: role, ids and lengths, never content. Hashing megabytes per step is the cost this avoids. */
function fingerprintOf(message: ChatMessage): string {
  const content = message.content;
  let size = 0;
  if (typeof content === 'string') size = content.length;
  else for (const part of content) size += part.type === 'image' ? part.data.length + 1 : part.text.length;
  let calls = '';
  for (const call of message.toolCalls ?? []) calls += `,${call.id}:${JSON.stringify(call.args ?? {}).length}`;
  return `${message.role}:${message.toolCallId ?? ''}:${size}${calls}`;
}

interface Measured {
  prints: string[];
  costs: number[];
  tools: number;
}

interface Anchor extends Measured {
  /** The server's count of the whole request: system prompt, messages, tool schemas and template. */
  tokens: number;
  label: string;
}

/**
 * One object answers every size question about a request, because each send
 * site answering for itself is how the earlier project logged 273 identical
 * overflows in 52 minutes, one token over: its threshold was computed
 * without the tool schemas (about 5,774 tokens) and so fired at 94 % instead
 * of 85 %. Everything a request carries is counted here: system prompt,
 * messages with their call arguments, tool schemas, the per-request note and
 * what the chat template adds.
 */
export function createContextBudget(input: ContextBudgetInput, replySettings: LoopProfile['reply'] = STANDARD_PROFILE.reply): ContextBudget {
  let reply = replySettings;
  /** The server's own tokenizer's counts for the system prompt and the tool definitions. */
  let measuredSystem: number | undefined;
  let measuredTools: number | undefined;
  const known = (n: number | undefined): n is number => n !== undefined && Number.isFinite(n) && n > 0;
  let window: number | undefined = known(input.window) ? Math.floor(input.window) : undefined;
  let windowSource: WindowSource = window === undefined ? 'unknown' : input.windowSource;
  const maxOutput = known(input.maxOutput) ? Math.floor(input.maxOutput) : undefined;
  const ceiling = known(input.ceiling) ? Math.floor(input.ceiling) : undefined;
  let last: Measured | undefined;
  let anchor: Anchor | undefined;

  const effectiveWindow = (): number => window ?? UNKNOWN_WINDOW;

  /**
   * A quarter of the window when the model thinks first (its reasoning comes
   * out of the reply), an eighth when it does not, between the profile's
   * floor and ceiling and never above what the model can emit. The floor
   * gives way on a small window: a floor larger than the window's share
   * once left an 8,192-token server no capacity at all, and every request
   * was trimmed to its last four messages.
   */
  const replyReserve = (): number => {
    const w = effectiveWindow();
    let reserve = Math.floor(w / (input.thinking ? 4 : 8));
    reserve = Math.min(Math.max(reserve, reply.reserveMin), reply.reserveMax);
    if (maxOutput !== undefined) reserve = Math.min(reserve, maxOutput);
    // At least half of any window stays for the conversation.
    return Math.max(1, Math.min(reserve, Math.floor(w / 2)));
  };

  /** The anchor still describes the start of this request: every counted message is unchanged, bar the last (the note is folded into it). */
  const anchoredCount = (prints: string[], costs: number[], tools: number): number | undefined => {
    if (anchor === undefined) return undefined;
    const covered = anchor.prints.length;
    if (tools !== anchor.tools || prints.length < covered || covered === 0) return undefined;
    for (let i = 0; i < covered - 1; i += 1) if (prints[i] !== anchor.prints[i]) return undefined;
    const lastIndex = covered - 1;
    let total = anchor.tokens;
    let from = covered;
    if (prints[lastIndex] !== anchor.prints[lastIndex]) {
      total -= anchor.costs[lastIndex] ?? 0;
      from = lastIndex;
    }
    for (let i = from; i < costs.length; i += 1) total += costs[i] ?? 0;
    return Math.max(0, total);
  };

  const budget: ContextBudget = {
    measure(rendered, tools, note) {
      const prints: string[] = [];
      const costs: number[] = [];
      let system = 0;
      let conversation = 0;
      for (const message of rendered) {
        const cost = estimateMessageTokens([message]);
        prints.push(fingerprintOf(message));
        costs.push(cost);
        if (message.role === 'system') system += cost;
        else conversation += cost;
      }
      // Unlike a usage report (which can leave out what the server had cached), a tokenizer's count of a text is
      // exact, so it replaces the estimate in both directions: the estimator overshot tool definitions by 42 %
      // in the earlier project, which is room a small window cannot give away.
      if (measuredSystem !== undefined && system > 0) system = measuredSystem;
      const toolTokens = tools.length === 0 ? 0 : (measuredTools ?? estimateToolsTokens(tools));
      const overhead = reply.templateOverhead;
      // The note is already inside the rendered messages; it is shown as its own part, not counted twice.
      const noteTokens = note === undefined || note === '' ? 0 : Math.min(conversation, estimateTextTokens(note));
      let messages = conversation - noteTokens;

      const counted = anchoredCount(prints, costs, toolTokens);
      if (counted === undefined) {
        // History was rewritten (a stub, a summary, a trim) or the tools changed: an anchor that no longer describes the request would under-count.
        anchor = undefined;
      } else {
        messages = Math.max(0, counted - system - toolTokens - overhead - noteTokens);
      }
      last = { prints, costs, tools: toolTokens };

      const reserve = replyReserve();
      const room = Math.max(0, effectiveWindow() - reserve - toolTokens);
      return {
        system,
        tools: toolTokens,
        messages,
        note: noteTokens,
        overhead,
        used: system + toolTokens + messages + noteTokens + overhead,
        budget: (ceiling === undefined ? room : Math.min(ceiling, room)) + toolTokens,
      };
    },

    replyReserve,

    maxTokensFor(m) {
      const w = effectiveWindow();
      const reserve = replyReserve();
      // The reserve is what is kept free; the request asks for what is actually free, which early in a conversation is far more.
      const margin = Math.ceil(w * (budget.estimated ? reply.marginEstimated : reply.marginMeasured)) + reply.templateOverhead;
      const room = Math.min(w - m.used - margin, maxOutput ?? reply.reserveMax);
      return Math.max(room, reserve);
    },

    pressure(m) {
      return m.budget > 0 ? m.used / m.budget : Number.POSITIVE_INFINITY;
    },

    wouldOverflow(m) {
      return m.used > m.budget;
    },

    setAnchor(promptTokens, fingerprint) {
      if (last === undefined || !Number.isFinite(promptTokens) || promptTokens <= 0) return;
      // Scaled up, never down. A server's count can leave out the part of the prompt it had cached (Ollama
      // does), and a count far below the estimate then made a nearly full window read as nearly empty: nothing
      // was stubbed or summarised, and the server dropped the oldest messages, the user's task first. So the
      // count only ever raises what the same request was estimated at.
      const estimate = last.costs.reduce((sum, cost) => sum + cost, 0) + last.tools + reply.templateOverhead;
      anchor = { ...last, tokens: scaleUp(estimate, Math.floor(promptTokens)), label: fingerprint };
    },

    useReply(next) {
      reply = next;
    },

    setMeasuredPrefix(tokens) {
      measuredSystem = known(tokens.system) ? Math.floor(tokens.system) : undefined;
      measuredTools = known(tokens.tools) ? Math.floor(tokens.tools) : undefined;
      // An anchor was priced with the old figures.
      anchor = undefined;
    },

    onStatedWindow(n) {
      if (!known(n)) return;
      window = Math.floor(n);
      windowSource = 'stated';
    },

    get estimated() {
      return anchor === undefined || window === undefined;
    },
    get window() {
      return window;
    },
    get windowSource() {
      return windowSource;
    },
  };
  return budget;
}

/**
 * Last resort when a summary cannot be made: the newest `keep` messages,
 * never splitting a tool call from its result. Returns what stays and the id
 * of the newest message dropped. The caller persists the drop as a trim
 * record: a trim that was not persisted re-dropped the same rows on every
 * step while the model was never told anything had gone.
 */
export function trimOldest(
  history: StoredMessage[],
  keep: number,
): { kept: StoredMessage[]; droppedThroughId?: string; dropped: number } {
  let cut = Math.max(0, history.length - Math.max(0, keep));
  // A result at the head of what stays would have lost its call: keep the call's whole step instead.
  while (cut > 0 && history[cut]?.role === 'tool') cut -= 1;
  const through = history[cut - 1];
  if (cut === 0 || through === undefined) return { kept: [...history], dropped: 0 };
  return { kept: history.slice(cut), droppedThroughId: through.id, dropped: cut };
}

/** The stored line that stands where trimmed messages were. Plain words: the user reads it on the page, and the model is given the same line. */
export function trimNotice(dropped: number): string {
  return dropped === 1
    ? '1 earlier message was left out because the conversation no longer fits what the model can read at once. Its content is no longer available.'
    : `${dropped} earlier messages were left out because the conversation no longer fits what the model can read at once. Their content is no longer available.`;
}
