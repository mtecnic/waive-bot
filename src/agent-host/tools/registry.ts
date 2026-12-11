/**
 * A TOOL DESCRIPTION IS BEHAVIOUR. What a description says decides which tool
 * a model picks and how it fills the arguments: in an earlier project 1,316
 * ranged file reads went through a shell command until the read tool's
 * description said how to read a range. Changing a description (or an
 * argument's description) is therefore a behaviour change: check it against a
 * scripted run or recorded call data before it ships, exactly as a code
 * change would be.
 */
import { canonicalJson } from '../../shared/canonical';
import type { ToolDefinition } from '../../shared/events';
import type { AnyToolSpec, OfferCtx, ToolRegistry } from '../contracts';
import { toToolParameters } from './schema';

/** How long an availability answer is reused without asking the tool again. */
export const AVAILABILITY_CACHE_MS = 30_000;
/**
 * How long a tool that was available stays offered after its check starts
 * failing. One failed probe of a service must not take a tool away in the
 * middle of a conversation: the model was just told it has the tool, and a
 * changing tool list also throws away the provider's prompt cache.
 */
export const AVAILABILITY_GRACE_MS = 60_000;

/** What a function name may look like to every provider this app talks to. */
const TOOL_NAME = /^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/;

export interface ToolRegistryOptions {
  /** Milliseconds; injectable so the cache can be tested without waiting. */
  now?: () => number;
}

interface Availability {
  value: boolean;
  checkedAt: number;
  lastTrueAt: number | null;
}

/**
 * Whether a spec can be run at all: it has a handler and finite, positive
 * limits. A tool with no bound on its time or its output is never offered,
 * because no tool is exempt from bounding.
 */
function isRunnable(spec: AnyToolSpec): boolean {
  const finite = (n: unknown): boolean => typeof n === 'number' && Number.isFinite(n) && n > 0;
  return typeof spec.run === 'function' && finite(spec.timeoutMs) && finite(spec.maxInputBytes) && finite(spec.maxOutputBytes);
}

/**
 * The part of an offer that is fixed for a bot and a run. Availability is
 * remembered per tool and per this key, so the grace window only ever smooths
 * over the parts that are probed (the command runner, the scheduler): a
 * change to the bot's definition is seen at once.
 */
function stableKey(ctx: OfferCtx): string {
  return canonicalJson({
    bot: ctx.bot,
    runKind: ctx.runKind,
    depth: ctx.depth,
    chatOnly: ctx.chatOnly,
    unattended: ctx.unattended,
    memory: ctx.configured.memory,
    mail: ctx.configured.mail,
    connectors: ctx.configured.connectors,
    // The owner's own choices (a search service added or removed, skills ticked, who work may be handed to):
    // seen at the next turn, never held over. The browser and add-on servers are probed, so the grace window is theirs.
    search: ctx.configured.search,
    skills: ctx.configured.skills,
    fleet: ctx.configured.fleet,
    // Which coding programs are switched on is the owner's choice too. So is desktop control: main answers for it
    // from the owner's switch and a driver that is either there or not, so a change is seen at the next turn.
    engines: ctx.configured.engines,
    desktop: ctx.configured.desktop,
    // Whether the run is work on a goal that may hand out tasks: fixed for the run, never probed.
    goalDelegate: ctx.goalDelegate === true,
  });
}

/**
 * A registry for one agent host. Tools are added by explicit `register`
 * calls at start-up; there is no global and nothing registers itself, so
 * what a bot can be offered is exactly what the host's start-up code names.
 */
export function createToolRegistry(options: ToolRegistryOptions = {}): ToolRegistry {
  const now = options.now ?? ((): number => Date.now());
  const specs = new Map<string, AnyToolSpec>();
  /** Which group (a connector id) each dynamically registered tool belongs to. Built-in tools are in none. */
  const groups = new Map<string, string>();
  const availability = new Map<string, Availability>();

  const isAvailable = (spec: AnyToolSpec, ctx: OfferCtx, key: string): boolean => {
    if (spec.available === undefined) return true;
    const at = now();
    const cacheKey = `${spec.name}\u0000${key}`;
    const known = availability.get(cacheKey);
    if (known !== undefined && at - known.checkedAt < AVAILABILITY_CACHE_MS) return known.value;
    let fresh: boolean;
    try {
      fresh = spec.available(ctx) === true;
    } catch {
      // A check that throws is a check that failed.
      fresh = false;
    }
    let lastTrueAt = fresh ? at : (known?.lastTrueAt ?? null);
    const inGrace = !fresh && lastTrueAt !== null && at - lastTrueAt < AVAILABILITY_GRACE_MS;
    if (!fresh && !inGrace) lastTrueAt = null;
    availability.set(cacheKey, { value: fresh || inGrace, checkedAt: at, lastTrueAt });
    if (availability.size > 2000) {
      // Bots and runs come and go; entries older than the grace window decide nothing any more.
      for (const [name, entry] of availability) if (at - entry.checkedAt > AVAILABILITY_GRACE_MS) availability.delete(name);
    }
    return fresh || inGrace;
  };

  const offered = (ctx: OfferCtx): AnyToolSpec[] => {
    // A chat-only run or bot gets nothing, whatever its allowlist says.
    if (ctx.chatOnly || ctx.bot.chatOnly) return [];
    const allowed = new Set(ctx.bot.tools);
    const key = stableKey(ctx);
    const out: AnyToolSpec[] = [];
    // Registration order, so the list a model sees does not shuffle between steps.
    for (const spec of specs.values()) {
      if (!allowed.has(spec.name)) continue;
      if (!isRunnable(spec)) continue;
      if (!isAvailable(spec, ctx, key)) continue;
      out.push(spec);
    }
    return out;
  };

  const forget = (name: string): void => {
    specs.delete(name);
    groups.delete(name);
    // What was learned about a tool's availability does not carry over to whatever takes its name next.
    const prefix = `${name}\u0000`;
    for (const key of availability.keys()) if (key.startsWith(prefix)) availability.delete(key);
  };

  return {
    register(spec) {
      if (!TOOL_NAME.test(spec.name)) throw new Error(`tool name is not usable as a function name: ${String(spec.name).slice(0, 80)}`);
      // Two tools under one name would make "which code runs" depend on start-up order.
      if (specs.has(spec.name)) throw new Error(`tool registered twice: ${spec.name}`);
      specs.set(spec.name, spec);
    },
    unregister(name) {
      forget(name);
    },
    replaceGroup(group, next) {
      // Checked whole before anything changes: a bad list leaves the group as it was.
      const seen = new Set<string>();
      for (const spec of next) {
        if (!TOOL_NAME.test(spec.name)) throw new Error(`tool name is not usable as a function name: ${String(spec.name).slice(0, 80)}`);
        if (seen.has(spec.name)) throw new Error(`tool registered twice: ${spec.name}`);
        seen.add(spec.name);
        // A group may replace its own tools, never take the name of a built-in or of another group's tool.
        if (specs.has(spec.name) && groups.get(spec.name) !== group) throw new Error(`tool registered twice: ${spec.name}`);
      }
      for (const [name, owner] of [...groups]) if (owner === group) forget(name);
      for (const spec of next) {
        specs.set(spec.name, spec);
        groups.set(spec.name, group);
      }
    },
    get: (name) => specs.get(name),
    names: () => [...specs.keys()],
    offered,
    definitions(ctx): ToolDefinition[] {
      // Built only from offered specs: a definition is never sent for a tool nothing would execute.
      return offered(ctx).map((spec) => ({
        name: spec.name,
        description: spec.description,
        parameters: toToolParameters(spec.schema),
      }));
    },
  };
}

// ---------------------------------------------------------------------------
// A short tool list for small windows
// ---------------------------------------------------------------------------

/**
 * The tools a bot can do least without, in the order they are kept when the
 * list must be short: reading and changing files, running a command,
 * fetching a page and keeping a task list. Everything else follows in the
 * order of the bot's own allowlist. The order is fixed data, so the same bot
 * is offered the same list in the same order on every turn; a list that
 * shuffles throws away the server's cache of the request's start.
 */
export const CORE_TOOL_ORDER: readonly string[] = ['read_file', 'list_files', 'search_files', 'write_file', 'edit_file', 'delete_file', 'run_command', 'web_fetch', 'manage_todos'];

/** Offered tools in keeping order: the core ones first, then the rest as the bot's allowlist names them. */
export function prioritiseTools(specs: readonly AnyToolSpec[], botTools: readonly string[]): AnyToolSpec[] {
  const rank = (name: string): number => {
    const core = CORE_TOOL_ORDER.indexOf(name);
    if (core !== -1) return core;
    const listed = botTools.indexOf(name);
    return CORE_TOOL_ORDER.length + (listed === -1 ? botTools.length : listed);
  };
  // Ties (names the allowlist does not hold) keep the order they came in.
  return specs.map((spec, at) => ({ spec, at, rank: rank(spec.name) })).sort((a, b) => a.rank - b.rank || a.at - b.at).map((entry) => entry.spec);
}

/** At most `maxOffered` tools, in keeping order. `left` names what did not make it, best first. */
export function capOffered(specs: readonly AnyToolSpec[], options: { maxOffered: number | null; botTools: readonly string[] }): { kept: AnyToolSpec[]; left: string[] } {
  if (options.maxOffered === null) return { kept: [...specs], left: [] };
  const ordered = prioritiseTools(specs, options.botTools);
  const max = Math.max(0, Math.floor(options.maxOffered));
  return { kept: ordered.slice(0, max), left: ordered.slice(max).map((spec) => spec.name) };
}

/** The definitions sent to the model. `short` uses a tool's short description where it has one. */
export function definitionsOf(specs: readonly AnyToolSpec[], options: { short: boolean }): ToolDefinition[] {
  return specs.map((spec) => ({
    name: spec.name,
    description: options.short && spec.shortDescription !== undefined && spec.shortDescription.trim() !== '' ? spec.shortDescription : spec.description,
    parameters: toToolParameters(spec.schema),
  }));
}

/**
 * Drops tools from the end of the keeping order until `cost(kept)` is within
 * `allowed`, never dropping a core tool: a bot that can no longer read a
 * file is not a smaller bot, it is a broken one. When the core tools alone
 * are too much, that is for the caller to see (and to answer in words only).
 */
export function fitToolsToShare(specs: readonly AnyToolSpec[], cost: (kept: readonly AnyToolSpec[]) => number, allowed: number): { kept: AnyToolSpec[]; left: string[] } {
  const kept = [...specs];
  const left: string[] = [];
  while (kept.length > 0 && cost(kept) > allowed) {
    const last = kept[kept.length - 1];
    if (last === undefined || CORE_TOOL_ORDER.includes(last.name)) break;
    kept.pop();
    left.unshift(last.name);
  }
  return { kept, left };
}
