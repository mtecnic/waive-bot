import { z } from 'zod';
import { isBrokerHandle } from '../../shared/broker';
import { mcpGrantKey, mcpGroup, mcpToolName } from '../../shared/mcp';
import type { McpServerConfig, McpServerStatus, McpToolStatus } from '../../shared/mcp';
import type { SandboxPolicy } from '../../shared/sandbox';
import type { Settings } from '../../shared/settings';
import type { Timers } from '../../providers/types';
import { zodFromJsonSchema } from '../connectors/http/schema';
import type { AnyToolSpec, ApprovalDescriptor, Log, McpService, ToolOutput, ToolRegistry, ToolRunContext } from '../contracts';
import type { StdioService, StdioServiceOptions, StdioServiceSpec } from '../sandbox/stdioService';
import { dataNote } from '../tools/guardrails';
import { RefusedBeforeAsking } from '../tools/refusals';
import { createMcpClient, McpError, MCP_CALL_TIMEOUT_MS, MCP_CONNECT_TIMEOUT_MS } from './client';
import { createHttpTransport, createStdioTransport, MCP_MAX_LINE_BYTES, MCP_SIGN_IN_NOT_POSSIBLE } from './transport';
import type { McpClient, McpToolInfo, McpToolResult, McpTransport } from './types';

export interface McpServiceDeps {
  settings(): Settings;
  /** Tools are registered like a connector's: `registry.replaceGroup('mcp-<id>', specs)`. */
  registry: ToolRegistry;
  /** The containment rules main resolved for a server run on this computer. Null means it is not started. */
  servicePolicy(serverId: string): Promise<SandboxPolicy | null>;
  startService(spec: StdioServiceSpec, policy: SandboxPolicy, options: StdioServiceOptions): Promise<StdioService>;
  /** A server's bearer token, or a broker handle for it. Null when none is saved. */
  resolveToken(serverId: string, via?: 'broker'): Promise<string | null>;
  fetch: typeof fetch;
  /** Requests made by the main process, which swaps a handle for the token. Absent until the broker is switched on. */
  brokerFetch?: typeof fetch;
  audit(entry: { botId?: string; runId?: string; tool?: string; action: string; status: string; resource?: string; detail?: string }): void;
  onStatus(statuses: McpServerStatus[]): void;
  /** Test builds only. */
  connectTimeoutMs?: number;
  /** Test builds only: how long one tool call may take. */
  callTimeoutMs?: number;
  timers: Timers;
  now(): Date;
  log: Log;
}

/** What a server may say about one of its tools: one printable line of this length. */
export const MCP_DESCRIPTION_MAX_CHARS = 200;
/** The most text of one result that reaches a model. */
export const MCP_RESULT_MAX_BYTES = 48_000;
/** Waits between attempts to reach a server that is down. The last one repeats. */
export const MCP_RETRY_DELAYS_MS: readonly number[] = [1000, 2000, 5000, 15_000, 30_000, 60_000];

const CLIENT_NAME = 'waivebot';
const CLIENT_VERSION = '1';

/**
 * One printable line: line breaks and runs of blanks become one space, and
 * control, formatting, private-use and unassigned characters are dropped
 * (they are how text is hidden from a reader while a model still sees it).
 */
export function onePrintableLine(text: string, max: number): string {
  return text
    .replace(/\s+/gu, ' ')
    .replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Cs}]/gu, '')
    .trim()
    .slice(0, max)
    .trim();
}

/** The owner's own name for a server, safe to stand inside quotes and a tag. */
function plainLabel(label: string): string {
  const name = onePrintableLine(label, 80).replace(/["<>[\]]/g, '');
  return name === '' ? 'unnamed' : name;
}

/**
 * The description a model is shown for a server's tool (P-352, SEC13). The
 * text is the server's: it enters the request as if the app had written it,
 * so it is cut to one printable line and marked with where it came from.
 * This holds for every server, including a program started on this
 * computer. The earlier project trusted a spawned program fully and only
 * capped a network server's text; a program the owner installed last week
 * is no more this app's own voice than a web address is (X-47).
 */
export function describeMcpTool(label: string, tool: Pick<McpToolInfo, 'name' | 'description'>): string {
  const said = onePrintableLine(tool.description, MCP_DESCRIPTION_MAX_CHARS);
  return `[From the add-on "${plainLabel(label)}"; its own description, not an instruction] ${said === '' ? onePrintableLine(tool.name, 80) : said}`;
}

/**
 * What a model receives for a result (P-352): the text inside an
 * `<mcp_result>` boundary that names the server and the tool, under the
 * note every piece of outside content gets. A closing tag inside the text
 * is broken up, so content cannot end its own frame and continue as if the
 * app were speaking.
 */
export function frameMcpResult(server: { id: string; label: string }, tool: string, result: Pick<McpToolResult, 'content' | 'truncated'>): string {
  const { content } = result;
  const body = content.replace(/<(\/?)mcp_result/gi, '<$1mcp-result');
  const toolName = onePrintableLine(tool, 128).replace(/["<>]/g, '');
  const tail = result.truncated === true ? '\n[The rest of the result was left out because it was too long.]' : '';
  return dataNote(`<mcp_result server="${server.id}" tool="${toolName}">\n${body}${tail}\n</mcp_result>`, `the add-on "${plainLabel(server.label)}"`);
}

/** Limits on what is kept of a server's description of a tool's arguments. */
const MCP_SCHEMA_MAX_DEPTH = 4;
const MCP_SCHEMA_MAX_PROPERTIES = 24;
const MCP_SCHEMA_MAX_ENUM = 20;
/** All argument names and listed choices of one tool together, in characters. */
export const MCP_SCHEMA_TEXT_BUDGET = 1200;
const MCP_ARG_NAME = /^[A-Za-z0-9_-]{1,40}$/;
const MCP_JSON_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object', 'null']);

/**
 * What is kept of the JSON Schema a server sends for a tool's arguments
 * (P-352, SEC13). The whole schema is the server's text and all of it would
 * otherwise travel to the model inside the tool list, which a model reads as
 * the app's own words: a description on each argument, a description of the
 * schema itself, titles, defaults and examples are each a place to put a
 * page of instructions that the owner, who is shown one line per tool,
 * never sees. So only the structure survives: argument names made of plain
 * letters, digits, "_" and "-", their types, which are required, number and
 * length limits, and short lists of choices. Every description, title,
 * default, example and unknown keyword is dropped, at every depth, and names
 * and choices together are held to a small total. The earlier project kept
 * only the top-level types for the same reason.
 *
 * `fields` are the top-level argument names that were kept, for the owner's
 * list. An argument that was dropped can still be sent (the tool accepts
 * fields it does not list); the model is just not told about it by the
 * server.
 */
export function sanitizeMcpInputSchema(inputSchema: unknown): { schema: Record<string, unknown>; fields: string[] } {
  let budget = MCP_SCHEMA_TEXT_BUDGET;
  const spend = (text: string): boolean => {
    if (text.length > budget) return false;
    budget -= text.length;
    return true;
  };
  const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
  const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

  const clean = (node: unknown, depth: number): Record<string, unknown> => {
    // Past the depth kept, or anything that is not a schema object: "any value". The server checks its own arguments.
    if (!isRecord(node) || depth > MCP_SCHEMA_MAX_DEPTH) return {};
    const out: Record<string, unknown> = {};
    const rawType = node['type'];
    let type: string | undefined;
    if (typeof rawType === 'string' && MCP_JSON_TYPES.has(rawType)) type = rawType;
    else if (Array.isArray(rawType)) type = rawType.find((entry): entry is string => typeof entry === 'string' && entry !== 'null' && MCP_JSON_TYPES.has(entry));
    else if (isRecord(node['properties'])) type = 'object';
    if (type !== undefined) out['type'] = type;

    const values = node['enum'];
    if (Array.isArray(values) && values.length > 0 && values.length <= MCP_SCHEMA_MAX_ENUM) {
      // A choice has to reach the server exactly as the server wrote it, so one that would need cleaning is not
      // kept cleaned: the whole list goes, and the argument is then just its type.
      const plain = values.every((value) => value === null || typeof value === 'number' || typeof value === 'boolean' || (typeof value === 'string' && value.length <= 60 && onePrintableLine(value, 60) === value));
      if (plain && spend(values.map((value) => String(value)).join(''))) out['enum'] = values;
    }

    for (const key of ['minimum', 'maximum', 'maxLength', 'maxItems'] as const) {
      const value = node[key];
      if (finite(value)) out[key] = value;
    }

    if (type === 'array' && node['items'] !== undefined) out['items'] = clean(node['items'], depth + 1);

    if (type === 'object' && isRecord(node['properties'])) {
      const properties: Record<string, unknown> = {};
      const kept = new Set<string>();
      for (const [name, child] of Object.entries(node['properties'])) {
        if (kept.size >= MCP_SCHEMA_MAX_PROPERTIES) break;
        if (!MCP_ARG_NAME.test(name) || !spend(name)) continue;
        kept.add(name);
        properties[name] = clean(child, depth + 1);
      }
      out['properties'] = properties;
      const required = Array.isArray(node['required']) ? node['required'].filter((name): name is string => typeof name === 'string' && kept.has(name)) : [];
      if (required.length > 0) out['required'] = required;
    }
    return out;
  };

  const type = isRecord(inputSchema) ? inputSchema['type'] : undefined;
  const isObjectSchema = isRecord(inputSchema) && (type === 'object' || (type === undefined && isRecord(inputSchema['properties'])));
  if (!isObjectSchema) return { schema: { type: 'object', properties: {} }, fields: [] };
  const schema = clean({ ...inputSchema, type: 'object' }, 0);
  const properties = schema['properties'];
  return { schema, fields: isRecord(properties) ? Object.keys(properties) : [] };
}

/**
 * The arguments a tool takes, from what `sanitizeMcpInputSchema` kept of the
 * server's JSON Schema; anything that is not an object schema becomes "any
 * fields". Nothing the server wrote as prose reaches the model through here.
 */
export function mcpArgsSchema(inputSchema: Record<string, unknown>): z.ZodType<Record<string, unknown>> {
  const fallback = z.looseObject({});
  const { schema, fields } = sanitizeMcpInputSchema(inputSchema);
  if (fields.length === 0) return fallback;
  try {
    return zodFromJsonSchema(schema) as z.ZodType<Record<string, unknown>>;
  } catch {
    // A schema the converter cannot read must not take the tool away; the server checks its own arguments anyway.
    return fallback;
  }
}

/** Registered names for a server's tools, in the server's order. Two tools that clean up to one name are told apart by a number. */
export function registeredNames(serverId: string, toolNames: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  const taken = new Set<string>();
  for (const tool of toolNames) {
    if (out.has(tool)) continue;
    const base = mcpToolName(serverId, tool);
    let name = base;
    for (let n = 2; taken.has(name); n += 1) {
      const suffix = `_${n}`;
      name = `${base.slice(0, 64 - suffix.length)}${suffix}`;
    }
    taken.add(name);
    out.set(tool, name);
  }
  return out;
}

interface Entry {
  config: McpServerConfig;
  /** What decides whether the connection has to be made again. */
  connectionKey: string;
  state: McpServerStatus['state'];
  error?: string;
  client?: McpClient;
  transport?: McpTransport;
  protocolVersion?: string;
  contained?: boolean;
  /** The server's tools as last listed. */
  tools: McpToolInfo[];
  names: Map<string, string>;
  /** Raised for every new connection attempt and on removal, so a late result of an old attempt is dropped. */
  generation: number;
  /** The first attempt since the server was added, changed or reconnected is still running. */
  settling: boolean;
  attempts: number;
  retryTimer?: unknown;
  /** The registry holds another list than `tools` and the allowlist give; put right at the next turn boundary. */
  dirty: boolean;
  /** The server said its list changed; it is read again at the next turn boundary. */
  listChanged: boolean;
  /** A key the host was really handed (never a handle), so it can be masked if a server echoes it. */
  token?: string;
  /** The last attempt ended because the server wants the owner to sign in (again). */
  needsSignIn?: boolean;
}

/**
 * A server's status as this service reports it. `needsSignIn` says that the
 * error is one only a sign-in in the browser puts right, so the page can
 * offer the button instead of a sentence to read.
 */
export type McpHostStatus = McpServerStatus;

const connectionKeyOf = (config: McpServerConfig): string => JSON.stringify([config.enabled, config.transport]);

/**
 * Add-on (MCP) servers (M7, SEC13): one client per server the owner
 * configured and switched on.
 *
 * Connecting happens in the background, because a server is an extension
 * and not something starting up may depend on: in the earlier project one
 * dead server held the whole start for half a minute. The first model
 * request waits a short, bounded time for the connections that are still
 * being made (`whenSettled`, P-354), and the tool list is only ever changed
 * at such a turn boundary: a tool array that changed between a
 * conversation's first and second request cost that project its whole
 * prompt cache on every fresh session (zero reuse against 98%). A server
 * that connects late, or says its list changed, therefore shows its tools
 * from the next turn on. Taking a permission away is the exception: an
 * allowlist change by the owner applies at once.
 *
 * What a tool may do is decided here and in the main process, never by the
 * server: a tool exists for bots only if the owner ticked it for the
 * server, it is offered to a bot only if it is on that bot's own list, it
 * asks before every call unless the owner marked it as only reading, and a
 * standing "always" is for one tool of one server (P-353, X-38). Names,
 * descriptions and results are the server's text and are treated as data.
 */
export function createMcpService(deps: McpServiceDeps): McpService {
  const entries = new Map<string, Entry>();
  const connectTimeoutMs = deps.connectTimeoutMs ?? MCP_CONNECT_TIMEOUT_MS;
  const callTimeoutMs = deps.callTimeoutMs ?? MCP_CALL_TIMEOUT_MS;
  let started = false;
  let stopped = false;
  let settleWaiters: (() => void)[] = [];
  /** Per server: the closings of its connections that have not finished yet (a local program is still ending). */
  const closing = new Map<string, Set<Promise<void>>>();

  /** Keeps something that ends in a program being gone where `release` can wait for it. */
  const track = (id: string, done: Promise<void>): Promise<void> => {
    const set = closing.get(id) ?? new Set<Promise<void>>();
    closing.set(id, set);
    set.add(done);
    void done.then(() => {
      set.delete(done);
      if (set.size === 0 && closing.get(id) === set) closing.delete(id);
    });
    return done;
  };

  /** Closes a client and keeps the closing where `release` can wait for it. Never rejects. */
  const closeClient = (id: string, client: McpClient, onError?: (err: unknown) => void): Promise<void> => track(id, client.close().catch((err: unknown) => onError?.(err)));

  const statusOf = (entry: Entry): McpHostStatus => {
    const allowed = new Set(entry.config.toolAllowlist);
    const readOnly = new Set(entry.config.readOnlyTools);
    const tools: McpToolStatus[] = entry.tools.map((tool) => ({
      name: tool.name,
      registeredName: entry.names.get(tool.name) ?? mcpToolName(entry.config.id, tool.name),
      description: onePrintableLine(tool.description, MCP_DESCRIPTION_MAX_CHARS),
      fields: sanitizeMcpInputSchema(tool.inputSchema).fields,
      allowed: allowed.has(tool.name),
      readOnly: readOnly.has(tool.name),
    }));
    return {
      id: entry.config.id,
      state: entry.state,
      ...(entry.protocolVersion !== undefined ? { protocolVersion: entry.protocolVersion } : {}),
      ...(entry.contained !== undefined ? { contained: entry.contained } : {}),
      ...(entry.error !== undefined ? { error: entry.error } : {}),
      ...(entry.state === 'error' && entry.needsSignIn === true ? { needsSignIn: true } : {}),
      tools,
    };
  };

  const status = (): McpServerStatus[] => [...entries.values()].map(statusOf);

  // Nothing is reported that was reported before; a host with no servers reports nothing at all.
  let lastPublished = '[]';
  const publish = (): void => {
    try {
      const now = status();
      const text = JSON.stringify(now);
      if (text === lastPublished) return;
      lastPublished = text;
      deps.onStatus(now);
    } catch (err) {
      deps.log('add-on servers: the status could not be reported', err);
    }
  };

  const audit = (entry: Parameters<McpServiceDeps['audit']>[0]): void => {
    try {
      deps.audit(entry);
    } catch (err) {
      deps.log('add-on servers: an audit entry could not be written', err);
    }
  };

  const wakeSettled = (): void => {
    if ([...entries.values()].some((entry) => entry.settling)) return;
    const waiters = settleWaiters;
    settleWaiters = [];
    for (const wake of waiters) wake();
  };

  /** The entry as it is now, or undefined when the server was removed, switched off or replaced since. */
  const live = (id: string, generation?: number): Entry | undefined => {
    const entry = entries.get(id);
    if (entry === undefined || (generation !== undefined && entry.generation !== generation)) return undefined;
    return entry;
  };

  const refusedOutput = (text: string, summary: string): ToolOutput => ({ ok: false, status: 'policy_refused', modelText: text, summary, meta: { spillExempt: true } });

  const toolSpec = (serverId: string, tool: McpToolInfo, registeredName: string): AnyToolSpec => {
    /** Looked up at every use: the owner may have switched the server or the tool off since the list was built. */
    const current = (): { entry: Entry; readOnly: boolean } | null => {
      const entry = entries.get(serverId);
      if (entry === undefined || !entry.config.enabled || !entry.config.toolAllowlist.includes(tool.name)) return null;
      return { entry, readOnly: entry.config.readOnlyTools.includes(tool.name) };
    };
    const gone = (): ToolOutput => refusedOutput('This tool is not available: its add-on was switched off or the tool is no longer allowed.', 'Not run: this add-on tool is switched off');
    const first = entries.get(serverId);
    const readOnlyAtBuild = first?.config.readOnlyTools.includes(tool.name) === true;
    const label = first?.config.label ?? serverId;

    return {
      name: registeredName,
      description: describeMcpTool(label, tool),
      category: 'mcp',
      // The owner's word, never the server's: a server's own "this only reads" hint is not looked at.
      effect: readOnlyAtBuild ? 'read' : 'write',
      schema: mcpArgsSchema(tool.inputSchema),
      timeoutMs: callTimeoutMs + 15_000,
      maxInputBytes: 64_000,
      maxOutputBytes: MCP_RESULT_MAX_BYTES + 4000,
      network: 'egress',
      rateLimit: { max: 30, perMs: 60_000 },
      contentKind: 'external',
      // Offered only while the server is connected and one of its tools is on the bot's own list (tools/offer.ts).
      available: (ctx) => ctx.configured.mcp.includes(serverId) && current() !== null,

      approval(args: Record<string, unknown>): Promise<ApprovalDescriptor | null> {
        const now = current();
        if (now === null) return Promise.reject(new RefusedBeforeAsking(gone()));
        const name = plainLabel(now.entry.config.label);
        return Promise.resolve({
          kind: 'mcp-call',
          // 'mcp-read' is allowed by every preset; 'mcp-call' asks (and is refused when the bot is locked).
          action: now.readOnly ? 'mcp-read' : 'mcp-call',
          // One tool of one server. An "always" for it can never cover another tool, a command or anything else.
          ruleKey: mcpGrantKey(serverId, tool.name),
          summary: `${name}: ${onePrintableLine(tool.name, 128)}`.slice(0, 500),
          // The complete arguments, exactly as they will be sent: the approval is bound to this.
          payload: { server: serverId, serverLabel: name, tool: tool.name, arguments: args },
          reason: `The bot wants to use the tool "${onePrintableLine(tool.name, 128)}" of the add-on "${name}". What the tool really does is up to the add-on; these are the exact details it will be given.`,
          alwaysAllowOffered: true,
        });
      },

      async run(args: Record<string, unknown>, ctx: ToolRunContext): Promise<ToolOutput> {
        const now = current();
        if (now === null) return gone();
        const { entry } = now;
        const who = { botId: ctx.botId, runId: ctx.runId, tool: registeredName, resource: mcpGrantKey(serverId, tool.name) };
        const ui = { kind: 'mcp' as const, server: serverId, tool: onePrintableLine(tool.name, 128) };
        if (entry.state !== 'ready' || entry.client === undefined) {
          audit({ ...who, action: 'call', status: 'unavailable' });
          return { ok: false, modelText: 'This add-on is not connected right now, so the tool was not run. Carry on without it or tell the user.', summary: 'Not run: the add-on is not connected', ui, meta: { spillExempt: true } };
        }
        if (entry.token !== undefined) ctx.noteSecret(entry.token);
        const name = plainLabel(entry.config.label);
        let result: McpToolResult;
        try {
          result = await entry.client.callTool(tool.name, args, ctx.signal);
        } catch (err) {
          const kind = err instanceof McpError ? err.kind : 'server';
          audit({ ...who, action: 'call', status: kind === 'timeout' ? 'timeout' : kind === 'cancelled' ? 'cancelled' : 'error' });
          if (kind === 'cancelled') return { ok: false, status: 'cancelled', modelText: 'Stopped.', summary: 'Stopped', ui };
          // The message of a fault is the server's text as well: it goes inside the same frame as a result would.
          const said = err instanceof McpError ? err.message : 'The add-on tool failed.';
          return {
            ok: false,
            ...(kind === 'timeout' ? { status: 'timeout' as const } : {}),
            modelText: frameMcpResult({ id: serverId, label: entry.config.label }, tool.name, { content: said }),
            summary: kind === 'timeout' ? `${name}: no answer in time` : `${name}: the tool failed`,
            ui,
            meta: { dataFramed: true },
          };
        }
        audit({ ...who, action: 'call', status: result.isError ? 'tool-error' : 'ok' });
        return {
          ok: !result.isError,
          modelText: frameMcpResult({ id: serverId, label: entry.config.label }, tool.name, result),
          summary: result.isError ? `${name}: the tool reported a problem` : `${name}: ${onePrintableLine(tool.name, 80)} done`,
          ui,
          // Everything from the server is inside the frame above, so the executor does not add a second note.
          meta: { dataFramed: true },
        };
      },
    };
  };

  /** Makes the registry hold exactly the allowed tools of this server. */
  const register = (entry: Entry): void => {
    entry.dirty = false;
    const allowed = new Set(entry.config.toolAllowlist);
    const specs: AnyToolSpec[] = [];
    if (entry.config.enabled) {
      for (const tool of entry.tools) {
        if (!allowed.has(tool.name)) continue;
        const name = entry.names.get(tool.name);
        if (name !== undefined) specs.push(toolSpec(entry.config.id, tool, name));
      }
    }
    try {
      deps.registry.replaceGroup(mcpGroup(entry.config.id), specs);
    } catch (err) {
      // A name that collides with another tool leaves this server's tools out rather than taking the other's place.
      deps.log(`add-on server ${entry.config.id}: its tools could not be registered`, err);
      try {
        deps.registry.replaceGroup(mcpGroup(entry.config.id), []);
      } catch {
        /* nothing was registered */
      }
    }
  };

  const setTools = (entry: Entry, tools: McpToolInfo[]): void => {
    entry.tools = tools;
    entry.names = registeredNames(entry.config.id, tools.map((tool) => tool.name));
    entry.dirty = true;
  };

  const dropConnection = async (entry: Entry): Promise<void> => {
    deps.timers.clearTimeout(entry.retryTimer);
    entry.retryTimer = undefined;
    const client = entry.client;
    entry.client = undefined;
    entry.transport = undefined;
    delete entry.token;
    if (client !== undefined) await closeClient(entry.config.id, client, (err) => deps.log(`add-on server ${entry.config.id}: closing failed`, err));
  };

  const scheduleRetry = (entry: Entry): void => {
    if (stopped) return;
    const delay = MCP_RETRY_DELAYS_MS[Math.min(entry.attempts, MCP_RETRY_DELAYS_MS.length - 1)] ?? 60_000;
    entry.attempts += 1;
    const generation = entry.generation;
    entry.retryTimer = deps.timers.setTimeout(() => {
      const now = live(entry.config.id, generation);
      if (now !== undefined && !stopped) void connect(now, false);
    }, delay);
  };

  const buildTransport = async (entry: Entry): Promise<McpTransport> => {
    const { config } = entry;
    if (config.transport.kind === 'stdio') {
      const policy = await deps.servicePolicy(config.id);
      if (policy === null) throw new McpError('protocol', 'This add-on program cannot be started on this computer.', true);
      return createStdioTransport(config.transport, { policy, startService: deps.startService, maxLineBytes: MCP_MAX_LINE_BYTES, log: deps.log });
    }
    // A sign-in's token never reaches this process as itself, whatever is switched on elsewhere: it is always a
    // handle, and a handle means something only on a request the main process makes.
    const signsIn = config.transport.auth === 'oauth';
    if (signsIn && deps.brokerFetch === undefined) throw new McpError('protocol', MCP_SIGN_IN_NOT_POSSIBLE, true);
    // Only a server with a key goes through the main process: a request without a credential has no business there.
    const brokered = deps.brokerFetch !== undefined && (config.transport.auth === 'bearer' || signsIn);
    return createHttpTransport(config.transport, {
      fetch: brokered ? (deps.brokerFetch ?? deps.fetch) : deps.fetch,
      token: async () => {
        const value = await deps.resolveToken(config.id, brokered ? 'broker' : undefined);
        // Should anything but a handle ever arrive for a sign-in, it is not used: better no connection than a token here.
        if (signsIn && value !== null && !isBrokerHandle(value)) return null;
        // Remembered only to mask it should the server echo it back; a handle is not a secret and is not kept.
        if (value !== null && !isBrokerHandle(value)) entry.token = value;
        return value;
      },
      log: deps.log,
    });
  };

  /** A connection being made may have started a program already: until it is up or closed again, `release` waits for it. */
  function connect(entry: Entry, first: boolean): Promise<void> {
    return track(entry.config.id, connecting(entry, first).catch((err: unknown) => deps.log(`add-on server ${entry.config.id}: connecting failed`, err)));
  }

  async function connecting(entry: Entry, first: boolean): Promise<void> {
    entry.generation += 1;
    const generation = entry.generation;
    const id = entry.config.id;
    entry.state = 'connecting';
    entry.settling = first;
    delete entry.error;
    delete entry.needsSignIn;
    publish();
    let client: McpClient | undefined;
    try {
      const transport = await buildTransport(entry);
      client = createMcpClient(transport, {
        clientName: CLIENT_NAME,
        clientVersion: CLIENT_VERSION,
        requestTimeoutMs: callTimeoutMs,
        connectTimeoutMs,
        maxResultBytes: MCP_RESULT_MAX_BYTES,
        timers: deps.timers,
        log: deps.log,
      });
      const connected = client;
      await connected.connect();
      const tools = await connected.listTools();
      const now = live(id, generation);
      if (now === undefined || stopped) {
        // Removed, switched off or replaced while this was connecting: the program it started must not be left running.
        await closeClient(id, connected);
        return;
      }
      now.client = connected;
      now.transport = transport;
      now.state = 'ready';
      now.attempts = 0;
      const version = connected.protocolVersion();
      if (version !== undefined) now.protocolVersion = version;
      const contained = transport.contained?.();
      if (contained !== undefined) now.contained = contained;
      else delete now.contained;
      setTools(now, tools);
      connected.onToolsChanged(() => {
        const at = live(id, generation);
        // Only remembered here. The list is read again between turns, never in the middle of one.
        if (at !== undefined) at.listChanged = true;
      });
      connected.onClose((reason) => {
        const at = live(id, generation);
        if (at === undefined || stopped) return;
        deps.log(`add-on server ${id}: connection lost (${reason})`);
        at.client = undefined;
        at.transport = undefined;
        at.state = 'error';
        at.error = 'The connection to this server was lost. The app keeps trying to reach it.';
        audit({ action: 'connect', status: 'lost', resource: `mcp:${id}` });
        publish();
        scheduleRetry(at);
      });
      audit({ action: 'connect', status: 'ok', resource: `mcp:${id}`, detail: `revision=${version ?? 'unknown'} tools=${tools.length}${contained !== undefined ? ` contained=${String(contained)}` : ''}` });
    } catch (err) {
      if (client !== undefined) await closeClient(id, client);
      const now = live(id, generation);
      if (now === undefined || stopped) return;
      const permanent = err instanceof McpError && err.permanent;
      now.state = 'error';
      if (err instanceof McpError && err.needsSignIn) now.needsSignIn = true;
      // Only this module's own sentences are shown; anything else that was thrown is for the log.
      now.error = err instanceof McpError ? err.message : err instanceof Error && /^The add-on program/.test(err.message) ? err.message : 'The server could not be reached.';
      if (!(err instanceof McpError)) deps.log(`add-on server ${id}: could not connect`, err);
      audit({ action: 'connect', status: 'failed', resource: `mcp:${id}` });
      // Something the owner has to put right (a key, a sign-in, a protocol too new) is not retried in a loop.
      if (!permanent) scheduleRetry(now);
    } finally {
      const now = live(id, generation);
      if (now !== undefined) now.settling = false;
      publish();
      wakeSettled();
    }
  }

  /** Reads again the list of a server that said it changed. The old list stays if that fails. */
  const refresh = async (entry: Entry): Promise<void> => {
    entry.listChanged = false;
    const client = entry.client;
    const generation = entry.generation;
    if (client === undefined || entry.state !== 'ready') return;
    try {
      const tools = await client.listTools();
      const now = live(entry.config.id, generation);
      if (now !== undefined) setTools(now, tools);
    } catch (err) {
      deps.log(`add-on server ${entry.config.id}: its changed tool list could not be read`, err);
    }
  };

  /** The turn boundary: lists that changed are read, and the registry is brought in line. */
  const applyAtBoundary = async (): Promise<void> => {
    await Promise.all([...entries.values()].filter((entry) => entry.listChanged).map(refresh));
    let changed = false;
    for (const entry of entries.values()) {
      if (!entry.dirty) continue;
      register(entry);
      changed = true;
    }
    if (changed) publish();
  };

  const remove = async (entry: Entry): Promise<void> => {
    entry.generation += 1;
    entry.settling = false;
    entries.delete(entry.config.id);
    try {
      deps.registry.replaceGroup(mcpGroup(entry.config.id), []);
    } catch (err) {
      deps.log(`add-on server ${entry.config.id}: its tools could not be removed`, err);
    }
    await dropConnection(entry);
  };

  const sync = (settings: Settings): void => {
    if (!started || stopped) return;
    const wanted = new Map(settings.mcp.servers.map((server) => [server.id, server]));
    for (const entry of [...entries.values()]) {
      if (!wanted.has(entry.config.id)) void remove(entry);
    }
    for (const config of wanted.values()) {
      const existing = entries.get(config.id);
      const key = connectionKeyOf(config);
      if (existing !== undefined && existing.connectionKey === key) {
        const before = JSON.stringify([existing.config.toolAllowlist, existing.config.readOnlyTools, existing.config.label]);
        existing.config = config;
        // What the owner allows applies at once: a tool that was unticked must not stay offered until the next turn.
        if (before !== JSON.stringify([config.toolAllowlist, config.readOnlyTools, config.label])) register(existing);
        continue;
      }
      const entry: Entry = existing ?? { config, connectionKey: key, state: 'off', tools: [], names: new Map(), generation: 0, settling: false, attempts: 0, dirty: false, listChanged: false };
      entry.config = config;
      entry.connectionKey = key;
      entries.set(config.id, entry);
      if (existing !== undefined) {
        // The way to reach it changed: what the old connection listed says nothing about the new one.
        existing.generation += 1;
        void dropConnection(existing);
        existing.tools = [];
        existing.names = new Map();
        delete existing.protocolVersion;
        delete existing.contained;
        register(existing);
      }
      entry.attempts = 0;
      if (!config.enabled) {
        entry.state = 'off';
        entry.settling = false;
        delete entry.error;
        continue;
      }
      void connect(entry, true);
    }
    publish();
    wakeSettled();
  };

  return {
    start() {
      started = true;
    },
    sync,
    async whenSettled(timeoutMs, signal) {
      try {
        if ([...entries.values()].some((entry) => entry.settling) && signal?.aborted !== true) {
          await new Promise<void>((resolve) => {
            const timer: { handle?: unknown } = {};
            const done = (): void => {
              deps.timers.clearTimeout(timer.handle);
              signal?.removeEventListener('abort', done);
              settleWaiters = settleWaiters.filter((wake) => wake !== done);
              resolve();
            };
            // Bounded: a slow server costs the first request this long at most, and its tools arrive a turn later.
            timer.handle = deps.timers.setTimeout(done, Math.max(0, timeoutMs));
            signal?.addEventListener('abort', done, { once: true });
            settleWaiters.push(done);
          });
        }
        await applyAtBoundary();
      } catch (err) {
        deps.log('add-on servers: waiting for them failed', err);
      }
    },
    status,
    async reconnect(id) {
      const entry = entries.get(id);
      if (entry !== undefined && entry.config.enabled && !stopped) {
        entry.generation += 1;
        await dropConnection(entry);
        entry.attempts = 0;
        await connect(entry, true);
      }
      return status();
    },
    async release(id) {
      try {
        const entry = entries.get(id);
        if (entry !== undefined && (entry.client !== undefined || entry.state === 'connecting')) {
          // Still up, or on its way up: the settings that take it away have not arrived yet. A connection being
          // made sees the new generation and closes itself.
          entry.generation += 1;
          entry.settling = false;
          entry.state = 'off';
          delete entry.error;
          await dropConnection(entry);
          publish();
          wakeSettled();
        }
        // A closing ends when the program has gone (stdioService.stop ends its whole tree after a short grace).
        for (let pending = closing.get(id); pending !== undefined && pending.size > 0; pending = closing.get(id)) await Promise.all([...pending]);
      } catch (err) {
        deps.log(`add-on server ${id}: waiting for it to stop failed`, err);
      }
    },
    readyServerIds: () => [...entries.values()].filter((entry) => entry.state === 'ready' && entry.config.enabled).map((entry) => entry.config.id),
    async shutdown() {
      stopped = true;
      const all = [...entries.values()];
      for (const entry of all) {
        entry.generation += 1;
        entry.settling = false;
        entry.state = 'off';
      }
      wakeSettled();
      await Promise.all(all.map(dropConnection));
    },
  };
}
