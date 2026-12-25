import { z } from 'zod';
import { LearningSettings } from './learnedTrust';
import { AttachmentSettings } from './attachments';
import { BotDefinition, DEFAULT_BOT_ID, defaultBot } from './bots';
import { BrowserSettings } from './browser';
import { BudgetLimits, ModelPrice } from './budgets';
import { ConnectorConfig } from './connectors';
import { GroupChat } from './fleet';
import { DelegationSettings } from './goals';
import { GatewayBehaviour, GatewayToolPolicy, SlackSettings, TelegramSettings } from './gateway';
import { BotId, ID_PATTERN, ModelRef } from './ids';
import { MCP_GROUP_PREFIX, McpSettings } from './mcp';
import { PluginSettings } from './plugins';
import { DesktopSettings } from './desktop';
import { EngineSettings } from './engines';
import { FlowDefinition } from './flows';
import { RelaySettings } from './relay';
import { MANAGED_PROVIDER_ID, ManagedRuntimeSettings } from './runtime';
import { SignInRouteId, SignInSettings } from './signin';
import { UpdateSettings } from './updates';
import { VoiceSettings } from './voice';
import { SearchSettings } from './search';
import { TraceSettings } from './traces';
import { BackgroundSettings } from './background';
import { WebhookSettings } from './webhooks';
import { MailSettings } from './mail';
import { pruneMailReferences } from './mailAccess';
import { OAuthSettings } from './oauth';
import { isLoopbackUrl, sameEndpoint } from './url';

export { ModelRef, ModelRole } from './ids';

/** Which wire protocol an endpoint speaks. */
export const AdapterKind = z.enum(['openai-chat', 'anthropic-messages', 'google-genai', 'ollama-chat', 'bedrock-converse', 'openai-responses']);
export type AdapterKind = z.infer<typeof AdapterKind>;

/**
 * 'aws-sigv4': the saved secret is an access key pair, and each request is signed rather than carrying the secret.
 * 'custom-header': the saved secret is sent as it is in a header the owner names (`authHeader` on the provider),
 * for a server or a company gateway that wants its key somewhere of its own ("api-key", "X-Token").
 */
export const AuthKind = z.enum(['none', 'bearer', 'x-api-key', 'x-goog-api-key', 'aws-sigv4', 'custom-header']);
export type AuthKind = z.infer<typeof AuthKind>;

/**
 * Headers a key may not be sent in: the ones that say where a request goes, how long it is or how the connection
 * is run. Naming one of them would not sign anything in; it would change the request.
 */
const RESERVED_HEADERS: ReadonlySet<string> = new Set([
  'host', 'content-length', 'content-type', 'content-encoding', 'transfer-encoding', 'connection', 'upgrade', 'te', 'trailer', 'keep-alive',
  'accept', 'accept-encoding', 'accept-language', 'user-agent', 'origin', 'referer', 'expect', 'cookie', 'via', 'date',
]);

/** A header name as HTTP writes one: letters, digits and hyphens, starting with a letter. */
export const AUTH_HEADER_PATTERN = /^[A-Za-z][A-Za-z0-9-]{0,63}$/;

/** Whether a name can be the header a provider's key is sent in. */
export function usableAuthHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return AUTH_HEADER_PATTERN.test(name) && !RESERVED_HEADERS.has(lower) && !lower.startsWith('proxy-') && !lower.startsWith('sec-');
}

/** The header a provider with `auth: 'custom-header'` sends its key in, or null when it names none that can be used. */
export function authHeaderOf(provider: { auth: AuthKind; authHeader?: string | undefined }): string | null {
  if (provider.auth !== 'custom-header') return null;
  const name = provider.authHeader ?? '';
  return usableAuthHeader(name) ? name : null;
}

/** Per-endpoint quirks of OpenAI-compatible servers. Unset means the OpenAI default. */
export const CompatFlags = z.object({
  /** Field used to cap output tokens. */
  maxTokensField: z.enum(['max_tokens', 'max_completion_tokens']).optional(),
  /** Whether `stream_options: { include_usage: true }` is accepted. */
  supportsUsageInStreaming: z.boolean().optional(),
  /** Whether the `developer` role is accepted; otherwise system prompts use `system`. */
  supportsDeveloperRole: z.boolean().optional(),
  /** Whether `tool_choice` is accepted (Ollama's compatible API ignores it). */
  supportsToolChoice: z.boolean().optional(),
  /** Whether `parallel_tool_calls` may be sent. */
  parallelToolCalls: z.boolean().optional(),
  /** Delta field carrying reasoning text. Only sets which is tried first; both are always read. */
  reasoningField: z.enum(['reasoning_content', 'reasoning']).optional(),
  /** Whether thinking can be switched through `chat_template_kwargs` (vLLM, SGLang, llama.cpp). */
  supportsThinkingKwargs: z.boolean().optional(),
  /** Where a reasoning-effort value goes for this runtime; 'none' means it is not sent. */
  effortPlacement: z.enum(['top-level', 'template-kwargs', 'none']).optional(),
  /** Effort values the runtime accepts; a value outside the set is mapped down before sending. */
  effortValues: z.array(z.string().min(1).max(32)).max(8).optional(),
});
export type CompatFlags = z.infer<typeof CompatFlags>;

/**
 * What the app learned from a server's own refusals about one model: request
 * fields to stop sending and spellings to use. Learned once per field, kept
 * with the provider so the user can see and reset it.
 */
export const LearnedCompat = z.object({
  /** Request fields this model's server refused; they are left out from then on. */
  drop: z.array(z.string().min(1).max(64)).max(32),
  maxTokensField: z.enum(['max_tokens', 'max_completion_tokens']).optional(),
  /** Send `think` as a plain boolean (older Ollama). */
  thinkBoolean: z.boolean().optional(),
});
export type LearnedCompat = z.infer<typeof LearnedCompat>;

export const ProviderConfig = z.object({
  /** Stable id, lowercase letters, digits and hyphens. Also the vault key for the provider's secret. */
  id: z.string().regex(ID_PATTERN),
  label: z.string().min(1),
  adapter: AdapterKind,
  /** Base URL without a trailing slash, e.g. http://127.0.0.1:11434/v1 or https://api.anthropic.com */
  baseUrl: z.string().url(),
  auth: AuthKind,
  /** With `auth: 'custom-header'`: the header the key is sent in. Ignored for every other way of signing in. */
  authHeader: z.string().regex(AUTH_HEADER_PATTERN).optional(),
  /** True for runtimes on this machine; drives the context-length check and the offline guarantee. */
  local: z.boolean(),
  /** Preset this entry was created from, if any (e.g. "ollama", "lmstudio", "openai"). */
  preset: z.string().optional(),
  compat: CompatFlags.default({}),
  enabled: z.boolean().default(true),
  /**
   * Where the server runs, as the user thinks of it. Optional so entries saved
   * before it existed still parse; read it through providerLocation().
   */
  location: z.enum(['this-pc', 'network', 'online']).optional(),
  /**
   * Vault keys of further credentials for the same endpoint, tried in turn
   * when one is rate-limited or refused. Each is bound to this provider's
   * endpoint exactly like its own key.
   */
  extraKeyIds: z.array(z.string().regex(ID_PATTERN)).max(8).default([]),
  /** Overrides for this provider's stream timeouts; unset means the defaults for local or hosted servers. */
  timeouts: z
    .object({
      firstOutputMs: z.number().int().min(1_000).max(3_600_000).optional(),
      stallMs: z.number().int().min(1_000).max(3_600_000).optional(),
    })
    .optional(),
  /** Keyed by model id. Written by the main process when the agent host reports something learned. */
  learned: z.record(z.string().min(1).max(256), LearnedCompat).optional(),
  /**
   * True only for the entry main keeps for the runner the app manages itself.
   * Main writes it and removes it; the page shows it and cannot repoint it.
   */
  managed: z.boolean().optional(),
  /** The owner's own figure for a model's context window, by model id. It outranks what a listing or the server claims. */
  contextOverrides: z.record(z.string().min(1).max(256), z.number().int().min(1024).max(2_000_000)).optional(),
  /**
   * Set when this provider is used through a sign-in (shared/signin.ts) instead of a key. Such a provider
   * never reads a key from the vault: main supplies the sign-in's access token, as a broker handle only.
   */
  signIn: SignInRouteId.optional(),
});
export type ProviderConfig = z.infer<typeof ProviderConfig>;

export const ProviderLocation = z.enum(['this-pc', 'network', 'online']);
export type ProviderLocation = z.infer<typeof ProviderLocation>;

/** The stored location, or one derived from `local` and the address for entries that predate the field. */
export function providerLocation(p: Pick<ProviderConfig, 'location' | 'local' | 'baseUrl'>): ProviderLocation {
  if (p.location !== undefined) return p.location;
  if (!p.local) return 'online';
  return isLoopbackUrl(p.baseUrl) ? 'this-pc' : 'network';
}

export const ModelRoles = z.object({
  main: ModelRef.optional(),
  planner: ModelRef.optional(),
  fast: ModelRef.optional(),
  vision: ModelRef.optional(),
  /**
   * The model that finds memory by meaning (docs/ARCHITECTURE.md, section 28). Absent: off, the default. It is no
   * `ModelRole`, because those fall back to the everyday model and this one never may: a chat model cannot do its
   * work, and lines of memory would go to a service the owner did not choose for them. Added later and without a
   * version step: a file without it means exactly what it meant before.
   */
  memory: ModelRef.optional(),
});
export type ModelRoles = z.infer<typeof ModelRoles>;

export const UiSettings = z.object({
  sendKey: z.enum(['enter', 'ctrl-enter']).default('enter'),
  autoScroll: z.boolean().default(true),
  simpleMode: z.boolean().default(true),
});
export type UiSettings = z.infer<typeof UiSettings>;

export const OnboardingStatus = z.enum(['new', 'in-progress', 'done', 'skipped']);
export type OnboardingStatus = z.infer<typeof OnboardingStatus>;

export const OnboardingGoal = z.enum(['chat', 'discord', 'inbox', 'documents', 'monitor', 'data']);
export type OnboardingGoal = z.infer<typeof OnboardingGoal>;

/** First-run progress. Persisted so closing the app mid-setup loses nothing. */
export const Onboarding = z.object({
  status: OnboardingStatus.default('new'),
  goal: OnboardingGoal.optional(),
  /** Ids of finished steps; the ids belong to the onboarding feature. */
  completed: z.array(z.string().min(1).max(64)).max(64).default([]),
  checklistDismissed: z.boolean().default(false),
});
export type Onboarding = z.infer<typeof Onboarding>;

/** Discord ids are decimal snowflakes. */
export const DiscordId = z.string().regex(/^\d{5,25}$/);

/** The bot token is deliberately not here: it lives in the vault only. */
export const DiscordSettings = z.object({
  enabled: z.boolean().default(false),
  applicationId: DiscordId.optional(),
  botUserId: DiscordId.optional(),
  botName: z.string().max(100).optional(),
  /** Channels the bot may answer in. Empty means none. */
  allowedChannelIds: z.array(DiscordId).default([]),
  /** People whose direct messages are answered (approved pairings). */
  allowedUserIds: z.array(DiscordId).default([]),
  /**
   * Display names of approved people as they were when approved, so the owner
   * can tell who is who when removing someone. Names are chosen by their
   * owners: they are shown, never used to decide anything.
   */
  allowedUserNames: z.record(DiscordId, z.string().max(100)).default({}),
  respondToMentions: z.boolean().default(true),
  respondToDms: z.boolean().default(true),
  /** Model the bot answers with; roles.main when unset. */
  model: ModelRef.optional(),
  /**
   * The owner's explicit switch. While false every person and channel is
   * chat-only, whatever the policies below say: nobody on Discord is given a
   * tool by anything but this switch and a policy the owner set.
   */
  allowTools: z.boolean().default(false),
  /** The bot that answers on Discord. Unset means the default bot. */
  botId: BotId.optional(),
  /** What an approved person may make the bot do. No entry means chat only. */
  userPolicies: z.record(DiscordId, GatewayToolPolicy).default({}),
  /** What may be done from an allowed channel. No entry means chat only. */
  channelPolicies: z.record(DiscordId, GatewayToolPolicy).default({}),
  /** The approved person the owner marked as themselves ("This is me"). Decides who may be told about the owner. */
  ownerUserId: DiscordId.optional(),
  /**
   * "Send approval requests from all my bots to my Discord DMs": when any bot of the app needs the owner's
   * answer, the request is also sent to the owner's own direct messages with buttons, through this connection
   * (shared/discordApprovals.ts). Off unless the owner switches it on,
   * and it does nothing while nobody on the approved list is marked as the owner. Added later and without a
   * version step: a file without it reads as off, and a build that does not know it drops it, which is off too.
   */
  approvalsInDm: z.boolean().default(false),
  /** How the bot behaves on Discord: what it knows, when it answers, what it keeps. */
  behaviour: GatewayBehaviour.prefault({}),
});
export type DiscordSettings = z.infer<typeof DiscordSettings>;

export const Integrations = z.object({
  discord: DiscordSettings.prefault({}),
  telegram: TelegramSettings.prefault({}),
  slack: SlackSettings.prefault({}),
  /** The owner's own app registrations for mailbox sign-in. Client ids only. */
  oauth: OAuthSettings.prefault({}),
  /** Signing in to a model provider with a subscription. Off, with no address, until the owner sets it up. */
  signIn: SignInSettings.prefault({}),
});
export type Integrations = z.infer<typeof Integrations>;

export const SETTINGS_VERSION = 8;

export const FailoverSettings = z.object({
  /** Models tried in order when the chosen one cannot answer. Empty means no failover. */
  fallbacks: z.array(ModelRef).max(8).default([]),
});
export type FailoverSettings = z.infer<typeof FailoverSettings>;

export const ApprovalSettings = z.object({
  /** How long a request waits in the inbox before it lapses unanswered. Lapsing is not a denial. */
  expiryMinutes: z.number().int().min(5).max(10_080).default(720),
  /**
   * Learned trust (shared/learnedTrust.ts): whether the owner's answers for sending and for Git outside the
   * container are counted, and how many in a row it takes. Added later; a file without it reads as the defaults.
   */
  learning: LearningSettings.prefault({}),
});
export type ApprovalSettings = z.infer<typeof ApprovalSettings>;

export const SchedulerSettings = z.object({
  enabled: z.boolean().default(true),
});
export type SchedulerSettings = z.infer<typeof SchedulerSettings>;

export const AgentSettings = z.object({
  /** 'auto' leaves thinking to the model's own default. */
  thinking: z.enum(['off', 'auto', 'on']).default('auto'),
  /**
   * The trimmed way of working for small local models. 'auto' uses it when
   * the model runs on this computer or network and its usable window is
   * small; 'on' and 'off' are the owner's override.
   */
  localProfile: z.enum(['auto', 'on', 'off']).default('auto'),
  /** Where commands run. 'docker' needs Docker on this computer and an image the owner names; every command still asks. */
  executionBackend: z.enum(['local', 'docker']).default('local'),
  dockerImage: z
    .string()
    .min(1)
    .max(255)
    .regex(/^[a-z0-9][a-z0-9._/:@-]*$/)
    .optional(),
  /** Prepare the summary of a long conversation ahead of time, with the quick-job model, so the pause when it is needed is shorter. */
  presummary: z.boolean().default(false),
  /** Give a command that is known to take long more time, from how long it took before on this computer. */
  learnedTimeouts: z.boolean().default(true),
});
export type AgentSettings = z.infer<typeof AgentSettings>;

const SettingsObject = z
  .object({
    version: z.literal(SETTINGS_VERSION).default(SETTINGS_VERSION),
    providers: z.array(ProviderConfig).default([]),
    roles: ModelRoles.default({}),
    ui: UiSettings.default({ sendKey: 'enter', autoScroll: true, simpleMode: true }),
    onboarding: Onboarding.prefault({}),
    integrations: Integrations.prefault({}),
    /** The roster. Always contains the default bot (see migrateSettings). */
    bots: z.array(BotDefinition).max(64).default(() => [defaultBot()]),
    limits: BudgetLimits.prefault({}),
    /** Prices the user typed, by model. No entry means the cost of that model is unknown. */
    prices: z.record(ModelRef, ModelPrice).default({}),
    failover: FailoverSettings.prefault({}),
    approvals: ApprovalSettings.prefault({}),
    scheduler: SchedulerSettings.prefault({}),
    agent: AgentSettings.prefault({}),
    /** Mailboxes, who may use them, and the standing send rules. No password or token is ever here. */
    mail: MailSettings.prefault({}),
    /** The owner's own APIs and databases. Credentials live in the vault, per connector and per bot. */
    connectors: z.array(ConnectorConfig).max(64).default([]),
    attachments: AttachmentSettings.prefault({}),
    /** The model runner the app starts and stops itself. */
    runtime: ManagedRuntimeSettings.prefault({}),
    /** Web search providers. None by default: search is offered only once the owner adds one. */
    search: SearchSettings.prefault({}),
    browser: BrowserSettings.prefault({}),
    mcp: McpSettings.prefault({}),
    plugins: PluginSettings.prefault({}),
    /** Group chats of two to six bots. */
    groups: z.array(GroupChat).max(32).default([]),
    traces: TraceSettings.prefault({}),
    webhooks: WebhookSettings.prefault({}),
    // ----- Phase 3. Everything below starts off or empty. -----
    /** The owner's own coding programs, run as subprocesses. */
    engines: EngineSettings.prefault({}),
    desktop: DesktopSettings.prefault({}),
    voice: VoiceSettings.prefault({}),
    /** The optional hosted relay. No relay exists yet; nothing is contacted. */
    relay: RelaySettings.prefault({}),
    /** Scripted workflows over the bots. */
    flows: z.array(FlowDefinition).max(64).default([]),
    /**
     * The owner's limits for goals a lead bot works on. Optional and without a version step: a file written
     * before goals existed has no such section and is read unchanged. Read it through `delegationOf`.
     */
    delegation: DelegationSettings.optional(),
    /** Running without a window: the notification-area icon, notifications, starting with the computer. */
    background: BackgroundSettings.prefault({}),
    /** Whether the app asks for a newer version of itself. Off until the owner switches it on. */
    updates: UpdateSettings.prefault({}),
  })
  .refine((s) => new Set(s.bots.map((b) => b.id)).size === s.bots.length, {
    message: 'Two bots cannot share an id.',
    path: ['bots'],
  })
  .refine((s) => new Set(s.connectors.map((c) => c.id)).size === s.connectors.length, {
    message: 'Two connectors cannot share an id.',
    path: ['connectors'],
  })
  .refine((s) => new Set(s.mail.mailboxes.map((m) => m.id)).size === s.mail.mailboxes.length, {
    message: 'Two mailboxes cannot share an id.',
    path: ['mail', 'mailboxes'],
  })
  .refine((s) => toolGroupsDistinct(s.connectors.map((c) => c.id), s.mcp.servers.map((m) => m.id)), {
    // A tool's name says which connector or server it belongs to; two owners of one name would make that a guess.
    message: 'A connector and an add-on server cannot share an id, and a connector id cannot start with "mcp-".',
    path: ['mcp', 'servers'],
  })
  .refine((s) => s.providers.every(managedEntryValid), {
    // The entry for the app's own model runner is main's to write. Whatever else writes settings (the page can)
    // may not use its id for another server, nor point it anywhere but this computer.
    message: 'The built-in model runner can only be reached on this computer.',
    path: ['providers'],
  })
  .refine((s) => new Set(s.search.providers.map((p) => p.id)).size === s.search.providers.length, {
    message: 'Two search providers cannot share an id.',
    path: ['search', 'providers'],
  })
  .refine((s) => new Set(s.groups.map((g) => g.id)).size === s.groups.length, {
    message: 'Two groups cannot share an id.',
    path: ['groups'],
  })
  .refine((s) => new Set(s.flows.map((f) => f.id)).size === s.flows.length, {
    message: 'Two workflows cannot share an id.',
    path: ['flows'],
  })
  .refine((s) => s.providers.every((p) => signInEntryValid(p, s.integrations.signIn)), {
    // The page can write settings: it may not mark a provider as signed in and point it somewhere else.
    message: 'A provider that uses a sign-in can only point at the address that sign-in is for.',
    path: ['providers'],
  });

/** The one provider entry for the managed runner is marked as such, needs no key and stays on loopback; no other entry may carry the mark. */
export function managedEntryValid(p: Pick<ProviderConfig, 'id' | 'managed' | 'baseUrl' | 'auth' | 'local'>): boolean {
  const isManaged = p.managed === true;
  if ((p.id === MANAGED_PROVIDER_ID) !== isManaged) return false;
  return !isManaged || (p.local && p.auth === 'none' && /^http:\/\//i.test(p.baseUrl) && isLoopbackUrl(p.baseUrl));
}

/**
 * A provider used through a sign-in points at that sign-in's own API address
 * and nowhere else, speaks the protocol the sign-in was set up for, sends
 * the token as a bearer token and has no keys of its own. The token of a
 * sign-in is released (as a handle) for this provider's address, so the
 * address must be the one the owner entered for the sign-in itself.
 */
export function signInEntryValid(p: Pick<ProviderConfig, 'signIn' | 'baseUrl' | 'auth' | 'adapter' | 'extraKeyIds' | 'managed'>, signIn: z.infer<typeof SignInSettings>): boolean {
  if (p.signIn === undefined) return true;
  const route = signIn[p.signIn];
  if (route.apiBaseUrl === undefined || p.managed === true || p.auth !== 'bearer' || p.extraKeyIds.length > 0 || p.adapter !== route.adapter) return false;
  return sameEndpoint(p.baseUrl, route.apiBaseUrl);
}

/**
 * Whether every connector and every MCP server owns its own tool-name
 * prefix: no two servers share an id, no server shares one with a connector,
 * and no connector is called `mcp-<a server's id>` (or anything else in the
 * servers' own namespace).
 */
export function toolGroupsDistinct(connectorIds: readonly string[], serverIds: readonly string[]): boolean {
  if (new Set(serverIds).size !== serverIds.length) return false;
  const connectors = new Set(connectorIds);
  if (connectorIds.some((id) => id.startsWith(MCP_GROUP_PREFIX))) return false;
  return serverIds.every((id) => !connectors.has(id));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Brings a stored settings object of any earlier version up to the current
 * one. Runs before the schema, on every parse, so it must be idempotent.
 * Anything it does not understand is passed through for the schema to judge.
 *
 * - Before first-run setup existed there was no `onboarding` field. Someone
 *   who already has a provider and a main model is an existing user and must
 *   not be sent through first run, so their state starts as 'done'.
 * - Version 1 had no bots, limits, prices, failover, approvals, scheduler or
 *   agent sections. They take their defaults; the version becomes 2.
 * - Version 2 had no mail, connectors or attachments sections and no sign-in
 *   settings. They take their defaults; the version becomes 3.
 * - Version 3 had no managed runner, search, browser, add-on servers,
 *   plugins, groups, traces or webhooks, no Telegram or Slack, and Discord
 *   had no tool policies. They take their defaults (everything off, every
 *   sender chat-only); the version becomes 4. Nothing an earlier version
 *   stored is reinterpreted.
 * - Version 4 had no engines, desktop, voice, relay or workflows sections, no
 *   sign-in routes, and bots had no review mode or risky-combination
 *   override. They take their defaults (everything off or empty); the
 *   version becomes 5. Nothing an earlier version stored is reinterpreted.
 * - Version 5 had no behaviour settings for the messaging platforms and no
 *   marked owner there. They take their defaults, which are what the bot did
 *   before (it is told nothing from this computer, answers when spoken to,
 *   keeps one conversation per place and forgets it when the app closes);
 *   the version becomes 6. Nothing an earlier version stored is
 *   reinterpreted.
 * - Version 6 had no trusted certificate on a database connection, and a
 *   MySQL, MariaDB or SQL Server connection could be stored but not used.
 *   Nothing is trusted that was not before, and such a connection is kept
 *   exactly as it was stored (it starts working); the version becomes 7.
 * - Version 7 had no provider whose key travels in a header the owner names
 *   (`auth: 'custom-header'` with `authHeader`). No provider is changed: each
 *   keeps the way of signing in it had; the version becomes 8. A build that
 *   only knows version 7 would not understand such a provider, which is why
 *   the number moved.
 * - The default bot can be edited but never removed: when it is missing it is
 *   put back, so every profile always has a bot to chat with.
 * - A mailbox grant or a send rule that names a bot or a mailbox which no
 *   longer exists is dropped here. A stale reference is housekeeping, not a
 *   reason to set the whole file aside.
 *
 * A version newer than this build knows is left alone and fails the schema:
 * the file is then moved aside, never rewritten by an older build.
 */
export function migrateSettings(raw: unknown): unknown {
  if (!isPlainObject(raw)) return raw;
  let out = raw;
  const patch = (change: Record<string, unknown>): void => {
    out = { ...out, ...change };
  };

  if (out.onboarding === undefined) {
    const roles = out.roles;
    const hasMain = isPlainObject(roles) && typeof roles.main === 'string';
    const hasProviders = Array.isArray(out.providers) && out.providers.length > 0;
    if (hasMain && hasProviders) patch({ onboarding: { status: 'done' } });
  }

  if (out.version === 1 || out.version === 2 || out.version === 3 || out.version === 4 || out.version === 5 || out.version === 6 || out.version === 7) patch({ version: SETTINGS_VERSION });

  const bots = out.bots;
  if (bots === undefined) {
    // Left unset on purpose: the schema default supplies the default bot.
  } else if (Array.isArray(bots) && !bots.some((b) => isPlainObject(b) && b.id === DEFAULT_BOT_ID)) {
    patch({ bots: [defaultBot(), ...(bots as unknown[])] });
  }

  const mail = pruneStaleMail(out.mail, out.bots);
  if (mail !== out.mail) patch({ mail });
  return out;
}

/**
 * The mail section without grants and rules that point at nothing. Works on
 * the raw file: only entries whose shape is plain enough to judge are
 * touched, and everything else is left for the schema.
 */
function pruneStaleMail(mail: unknown, bots: unknown): unknown {
  if (!isPlainObject(mail) || !Array.isArray(mail.mailboxes)) return mail;
  const idsOf = (list: unknown): Set<string> =>
    new Set(Array.isArray(list) ? list.flatMap((entry) => (isPlainObject(entry) && typeof entry.id === 'string' ? [entry.id] : [])) : []);
  // No bots array yet means the default roster, which holds exactly the default bot.
  const botIds = bots === undefined ? new Set([DEFAULT_BOT_ID]) : idsOf(bots);
  const shaped = {
    ...mail,
    mailboxes: mail.mailboxes.map((mailbox: unknown) => (isPlainObject(mailbox) && !Array.isArray(mailbox.grants) ? { ...mailbox, grants: [] } : mailbox)),
    sendRules: Array.isArray(mail.sendRules) ? mail.sendRules : [],
  };
  const judgeable =
    shaped.mailboxes.every((m: unknown) => isPlainObject(m) && typeof m.id === 'string' && (m.grants as unknown[]).every((g) => isPlainObject(g) && typeof g.botId === 'string')) &&
    shaped.sendRules.every((r: unknown) => isPlainObject(r) && typeof r.botId === 'string' && typeof r.mailboxId === 'string');
  if (!judgeable) return mail;
  const pruned = pruneMailReferences(shaped as unknown as MailSettings, botIds);
  // Unchanged means the original object, so parsing twice gives the same value and nothing is rewritten for no reason.
  return pruned === (shaped as unknown) ? mail : pruned;
}

export const Settings = z.preprocess(migrateSettings, SettingsObject);
export type Settings = z.infer<typeof SettingsObject>;

/** The bot with this id, or undefined. */
export function findBot(settings: Settings, id: string): BotDefinition | undefined {
  return settings.bots.find((b) => b.id === id);
}

/**
 * "Send approval requests from all my bots to my Discord DMs" is given for one account: the approved person marked as the owner at the moment
 * the switch was turned on. This is what a save may leave of it. The switch stays on only while that mark is
 * the same account as before the save and that account is on the approved list; a save that moves the mark,
 * takes it away, removes its person, or turns the switch on together with a new mark leaves it off. So nobody
 * comes to be sent the owner's requests by a change of the mark alone, whatever wrote the settings. The switch for
 * Telegram is a switch of its own and is kept, or not, by the same rule.
 *
 * Applied by the main process to every save (main/settingsStore.ts). The page clears the switch in the same
 * cases, so that what it shows is what is saved; this is the rule itself.
 */
export function keepApprovalsInDm(previous: Settings, next: Settings): Settings {
  const { discord, telegram } = next.integrations;
  const same = (owner: string | undefined, before: string | undefined, approved: readonly string[]): boolean => owner !== undefined && owner === before && approved.includes(owner);
  const endDiscord = discord.approvalsInDm && !same(discord.ownerUserId, previous.integrations.discord.ownerUserId, discord.allowedUserIds);
  const endTelegram = telegram.approvalsInDm && !same(telegram.ownerUserId, previous.integrations.telegram.ownerUserId, telegram.senders.map((sender) => sender.userId));
  if (!endDiscord && !endTelegram) return next;
  return {
    ...next,
    integrations: { ...next.integrations, ...(endDiscord ? { discord: { ...discord, approvalsInDm: false } } : {}), ...(endTelegram ? { telegram: { ...telegram, approvalsInDm: false } } : {}) },
  };
}

/** The Discord bot's model: its own choice, else the main model. */
export function discordModel(settings: Settings): ModelRef | undefined {
  return settings.integrations.discord.model ?? settings.roles.main;
}

export function splitModelRef(ref: ModelRef): { providerId: string; modelId: string } {
  const i = ref.indexOf('/');
  return { providerId: ref.slice(0, i), modelId: ref.slice(i + 1) };
}

/** Agents need this much loaded context on the standard profile (requirement M4). */
export const MIN_AGENT_CONTEXT = 64_000;
/** The least the local profile can work in (requirement D5). Below it a model is told apart as too small for tools. */
export const MIN_LOCAL_CONTEXT = 16_384;

/**
 * The context window assumed for a model whose window nothing states: 64,000 tokens, the least an agent needs
 * on the standard profile (`MIN_AGENT_CONTEXT`). It used to be 8,192, the default of one local runtime, which
 * made every server that merely does not report its window (most OpenAI-compatible ones) lose the start of a
 * long task for no reason. A window the server reports, a window a refusal states and a size the owner typed
 * all outrank it. It is still a guess and is still shown as one; a server whose real window is smaller says so
 * in its first refusal, and that statement is then used. Written once, here, because both the host (which
 * budgets with it) and the page (which tells the owner the figure is a guess) use it, and two copies of one
 * number drift apart (X-24).
 */
export const UNKNOWN_WINDOW = 64_000;

/** The Telegram bot's model: its own choice, else the main model. */
export function telegramModel(settings: Settings): ModelRef | undefined {
  return settings.integrations.telegram.model ?? settings.roles.main;
}

/** The Slack bot's model: its own choice, else the main model. */
export function slackModel(settings: Settings): ModelRef | undefined {
  return settings.integrations.slack.model ?? settings.roles.main;
}

/** Whether a model choice names the built-in model runner. */
export function isManagedRunnerModel(ref: string | undefined): boolean {
  return ref !== undefined && ref.startsWith(`${MANAGED_PROVIDER_ID}/`);
}

/**
 * Whether anything the owner set up answers with the built-in model
 * runner's model: the everyday, planning, quick or picture model, a bot's
 * own model, or the model of a messaging bot. When it does, the runner has
 * to be running for the app to work at all, so it is started with the app
 * whether or not "start it when waivebot starts" is ticked.
 */
export function usesManagedRunner(settings: Settings): boolean {
  const chosen: (string | undefined)[] = [
    settings.roles.main,
    settings.roles.planner,
    settings.roles.fast,
    settings.roles.vision,
    ...settings.bots.map((bot) => bot.model),
    settings.integrations.discord.model,
    settings.integrations.telegram.model,
    settings.integrations.slack.model,
  ];
  return chosen.some(isManagedRunnerModel);
}
