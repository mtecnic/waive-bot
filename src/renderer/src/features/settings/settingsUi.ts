import { MAIN_MODEL_WORDS, ROLE_LABELS } from '../../../../shared/ids';
import type { RepairCountRow, RoleReadiness } from '../../../../shared/insights';
import type { HealthReport, ModelInfo } from '../../../../shared/models';
import { CUSTOM_PRESET_ID, findPreset } from '../../../../shared/presets';
import type { IdentifyResult, SelfCheckRow } from '../../../../shared/providersExtra';
import type { ModelRef, ModelRole, ProviderConfig, Settings } from '../../../../shared/settings';
import { MIN_LOCAL_CONTEXT, splitModelRef } from '../../../../shared/settings';
import type { TraceSpan, TraceSummary } from '../../../../shared/traces';
import { canonicalBaseUrl } from '../../../../shared/url';
import { TOOL_WORDS, UNKNOWN_TOOL_WORDS } from '../chat/statusCopy';
import type { ProviderDraft } from './presets';

/**
 * The decisions behind the settings panel, kept apart from its markup so
 * they can be tested without a browser.
 */

export const ROLES: readonly ModelRole[] = ['main', 'planner', 'fast', 'vision'];

/** One plain sentence per role on what it is used for. */
const WHEN_UNSET = `Uses ${MAIN_MODEL_WORDS} when unset.`;
export const ROLE_COPY: Record<ModelRole, { label: string; use: string }> = {
  main: { label: ROLE_LABELS.main, use: 'Does the everyday work: answers you and carries out tasks.' },
  planner: { label: ROLE_LABELS.planner, use: `Writes the plan before a bigger task starts. ${WHEN_UNSET}` },
  fast: { label: ROLE_LABELS.fast, use: `Does quick background jobs such as summaries and titles. ${WHEN_UNSET}` },
  vision: { label: ROLE_LABELS.vision, use: `Reads pictures you attach. ${WHEN_UNSET}` },
};

export const USE_MAIN = `Use ${MAIN_MODEL_WORDS}`;

/** The model's own name without the id of the service it comes from. */
export function modelName(ref: ModelRef): string {
  return splitModelRef(ref).modelId;
}

export interface RoleLine {
  role: ModelRole;
  /** The model that will really be used, when there is one. */
  ref?: ModelRef;
  resolvedFrom: 'role' | 'main' | 'none';
  state: 'ready' | 'down' | 'unknown' | 'none';
  text: string;
}

/**
 * What is true about one role right now: which model it comes to and whether
 * that model answered the last time it was asked. The earlier terminal app
 * logged "provider down" 64 times to a file nobody opened; here the same
 * fact sits beside the picker.
 */
export function roleLine(
  role: ModelRole,
  settings: Pick<Settings, 'roles'>,
  checks: readonly SelfCheckRow[],
  health: Record<string, { report?: HealthReport } | undefined>,
  /** What the app found out by itself, without anyone pressing a button (see `insights.readiness`). */
  live: readonly RoleReadiness[] = [],
): RoleLine {
  const own = settings.roles[role];
  const ref = own ?? settings.roles.main;
  if (ref === undefined) {
    return { role, resolvedFrom: 'none', state: 'none', text: role === 'main' ? 'No model chosen yet.' : 'No model yet: choose an everyday model first.' };
  }
  const resolvedFrom = own !== undefined ? 'role' : 'main';
  const name = modelName(ref);
  const lead = resolvedFrom === 'main' && role !== 'main' ? `Uses ${MAIN_MODEL_WORDS}, ${name}` : name;
  // A role without a model of its own is as ready as the main model is.
  const usable = (service: string): SelfCheckRow | undefined => checks.find((c) => c.service === service && c.state !== 'skip');
  const row = usable(`role:${role}`) ?? (resolvedFrom === 'main' ? usable('role:main') : undefined);
  const report = health[ref]?.report;
  // The app's own look, taken at start and after every change of provider or role, for the model this role uses now.
  const seen = live.find((entry) => entry.role === role && entry.model === ref);
  // "Its server does not answer right now" outranks an older test that passed: the point is that a role which is down is seen.
  if (seen?.state === 'unreachable') {
    return { role, ref, resolvedFrom, state: 'down', text: `${lead}: not answering right now. ${seen.detail ?? ''}`.trim() };
  }
  if (row !== undefined) {
    return row.state === 'pass'
      ? { role, ref, resolvedFrom, state: 'ready', text: `${lead}: answering.` }
      : { role, ref, resolvedFrom, state: 'down', text: `${lead}: not answering. ${row.fix ?? row.detail}`.trim() };
  }
  if (report !== undefined) {
    return report.reachable
      ? { role, ref, resolvedFrom, state: 'ready', text: `${lead}: answering.` }
      : { role, ref, resolvedFrom, state: 'down', text: `${lead}: not answering.` };
  }
  if (seen?.state === 'ready') return { role, ref, resolvedFrom, state: 'ready', text: `${lead}: its server is answering.` };
  if (seen?.state === 'checking') return { role, ref, resolvedFrom, state: 'unknown', text: `${lead}: checking…` };
  return { role, ref, resolvedFrom, state: 'unknown', text: `${lead}: not checked yet.` };
}

/** Settings with `role` pointing at `ref`, or back at the main model when `ref` is empty. The main role itself cannot be emptied here. */
export function withRole(settings: Settings, role: ModelRole, ref: ModelRef | ''): Settings {
  const roles = { ...settings.roles };
  if (ref === '') {
    if (role === 'main') return settings;
    delete roles[role];
  } else {
    roles[role] = ref;
  }
  return { ...settings, roles };
}

export const MAX_FALLBACKS = 8;

/** The backup list with `ref` added at the end; unchanged when it is already there or the list is full. */
export function addFallback(list: readonly ModelRef[], ref: ModelRef): ModelRef[] {
  if (ref === '' || list.includes(ref) || list.length >= MAX_FALLBACKS) return [...list];
  return [...list, ref];
}

export function removeFallback(list: readonly ModelRef[], index: number): ModelRef[] {
  return list.filter((_, i) => i !== index);
}

/** Moves one entry a place up (-1) or down (+1). Order matters: the list is tried from the top. */
export function moveFallback(list: readonly ModelRef[], index: number, by: -1 | 1): ModelRef[] {
  const to = index + by;
  const moved = list[index];
  const other = list[to];
  if (moved === undefined || other === undefined) return [...list];
  const next = [...list];
  next[index] = other;
  next[to] = moved;
  return next;
}

/**
 * The vault name for one more key of `provider`. Derived from the provider's
 * id so it stays inside the id alphabet, and different from every provider id
 * and every key name already in use: a clash would hand one provider's key
 * to another.
 */
export function nextExtraKeyId(provider: Pick<ProviderConfig, 'id'>, providers: readonly Pick<ProviderConfig, 'id' | 'extraKeyIds'>[]): string {
  const taken = new Set(providers.flatMap((p) => [p.id, ...p.extraKeyIds]));
  const base = provider.id.slice(0, 56);
  for (let n = 2; ; n += 1) {
    const id = `${base}-key${String(n)}`;
    if (!taken.has(id)) return id;
  }
}

function mapProvider(settings: Settings, providerId: string, fn: (p: ProviderConfig) => ProviderConfig): Settings {
  return { ...settings, providers: settings.providers.map((p) => (p.id === providerId ? fn(p) : p)) };
}

export function withExtraKey(settings: Settings, providerId: string, keyId: string): Settings {
  return mapProvider(settings, providerId, (p) => (p.extraKeyIds.includes(keyId) ? p : { ...p, extraKeyIds: [...p.extraKeyIds, keyId] }));
}

export function withoutExtraKey(settings: Settings, providerId: string, keyId: string): Settings {
  return mapProvider(settings, providerId, (p) => ({ ...p, extraKeyIds: p.extraKeyIds.filter((id) => id !== keyId) }));
}

/**
 * What the app worked out about a provider's models from the provider's own
 * refusals, one line per model. Shown so the user can see it and take it back.
 */
export function learnedNotes(provider: Pick<ProviderConfig, 'learned'>): string[] {
  return Object.entries(provider.learned ?? {})
    .map(([modelId, learned]) => {
      const parts: string[] = [];
      if (learned.drop.length > 0) parts.push(`leaves out ${learned.drop.join(', ')}`);
      if (learned.maxTokensField !== undefined) parts.push(`sets the reply length as ${learned.maxTokensField}`);
      if (learned.thinkBoolean === true) parts.push('switches thinking with a plain on or off');
      return parts.length === 0 ? '' : `${modelId}: ${parts.join('; ')}`;
    })
    .filter((line) => line !== '');
}

/** Settings with everything learned about `providerId` forgotten; it is learned again if the provider refuses again. */
export function withoutLearned(settings: Settings, providerId: string): Settings {
  return mapProvider(settings, providerId, (p) => {
    const next = { ...p };
    delete next.learned;
    return next;
  });
}

/**
 * The Add provider form filled in from what the one-box search found, or
 * null when it found nothing to add. A server that answered was reached
 * without a key, so it is added without one; a named online service keeps
 * its preset, key field included.
 */
export function draftFromIdentify(result: IdentifyResult): ProviderDraft | null {
  if (!result.ok) return null;
  const preset = result.presetId === undefined ? undefined : findPreset(result.presetId);
  if (result.rootUrl === undefined) {
    if (preset === undefined) return null;
    return { presetId: preset.id, label: preset.label, baseUrl: preset.baseUrl, auth: preset.auth };
  }
  let baseUrl: string;
  try {
    baseUrl = canonicalBaseUrl(result.rootUrl);
    // Only something a request can be sent to is worth putting in the form.
    if (!/^https?:$/.test(new URL(baseUrl).protocol)) return null;
  } catch {
    return null;
  }
  return {
    presetId: preset?.id ?? CUSTOM_PRESET_ID,
    label: preset?.label ?? 'Model server',
    baseUrl,
    auth: 'none',
  };
}

/** "8,192" style size of what a model can keep in mind, or a plain word when the server does not say. */
export function contextText(contextLength: number | undefined): string {
  return contextLength === undefined ? 'size not stated' : `${contextLength.toLocaleString('en-US')} tokens`;
}

export const EXPIRY_CHOICES: readonly { minutes: number; label: string }[] = [
  { minutes: 60, label: '1 hour' },
  { minutes: 720, label: '12 hours' },
  { minutes: 1440, label: '1 day' },
  { minutes: 4320, label: '3 days' },
  { minutes: 10_080, label: '7 days' },
];

/** The choices for how long a request waits, with the saved value added when it is none of the usual ones. */
export function expiryChoices(current: number): { minutes: number; label: string }[] {
  if (EXPIRY_CHOICES.some((c) => c.minutes === current)) return [...EXPIRY_CHOICES];
  return [...EXPIRY_CHOICES, { minutes: current, label: `${String(current)} minutes` }].sort((a, b) => a.minutes - b.minutes);
}

/** Wording of the settings panel that simple mode shows; checked against the words the guide avoids. */
export const settingsCopy = {
  advanced: 'Show advanced',
  checkEverything: 'Check everything',
  checking: 'Checking…',
  checkIntro: 'Sends one short question to each thing waivebot relies on and shows what answered.',
  checkFailed: 'The check could not be run. Please try again.',
  checkState: { pass: 'Works', fail: 'Problem', skip: 'Not set up' },
  /** A role with no model of its own is not a fault and needs no setting up. */
  checkInherits: 'Uses the everyday model',
  findLabel: 'Find a model server or service',
  findHint: 'Type its name or where it is, for example "ollama" or the name of another computer.',
  findButton: 'Find',
  finding: 'Looking…',
  findNothing: 'Nothing answered there. Check that the model app is open, then try again.',
  findService: (name: string): string => `${name} is an online service. Paste your key below to add it.`,
  findServer: (name: string, count: number): string =>
    count === 1 ? `Found ${name} with 1 model.` : `Found ${name} with ${String(count)} models.`,
  testButton: 'Test',
  testing: 'Testing…',
  testPassed: (model: string): string => `${model} answered. It works.`,
  testFailed: (model: string): string => `${model} did not answer.`,
  backupTitle: 'Backup models',
  backupIntro: 'Used in this order when the first choice does not answer.',
  backupEmpty: 'No backups. When the chosen model does not answer, the task stops and tells you.',
  expiryLabel: 'A question the bot asks you waits for',
  expiryHint: 'After that it lapses unanswered and the bot does not go ahead.',
  learningTitle: 'Things that always ask',
  learningLabel: 'After I have allowed the same thing several times in a row, offer to stop asking for it',
  learningCountLabel: 'How many times in a row',
  learningHint:
    'Sending mail, and on Windows a Git command, ask every time whatever a bot is set to. With this on, the app counts your own answers: once you have allowed the same narrow thing this many times in a row (the same recipient, or the same kind of Git command in the same folder), the next request offers “Allow and stop asking for this”. One “Don’t allow” starts the count again. A bot at Full auto stops asking by itself at the last answer and tells you (never for sending with Git). What you stopped being asked about is listed on the Approvals page, where you can take it back. Switched off, nothing is counted and nothing that was learned is used.',
  gitLearningIntro:
    'Two things about Git on Windows stay off unless you switch them on. Both only ever use what you were asked about several times and allowed each time.',
  gitPushLabel: 'Sending with Git (push) can stop asking too',
  gitPushHint:
    'For one branch, to one address, from one folder, and only after your own click on “Allow and stop asking for this”, also at Full auto. A push that is written to overwrite or delete there asks every time. It asks again as soon as the bot has read something from outside in that conversation, and after 20 in a day. Switched off again, what was learned about sending is forgotten.',
  gitPushWarning:
    'Know two things before you switch this on. The app cannot say what is in a push: whatever the bot, or another bot with the same folder, puts in there can go to that address, and what others put into the repository counts as yours once it is fetched. And a bot that was tricked could overwrite or delete that one branch there, not only add to it, unless the server protects the branch (many Git services call this “branch protection”).',
  gitAloneLabel: 'Git goes on while I am away',
  gitAloneHint:
    'What you stopped being asked about then also runs in scheduled tasks and workflows, and while this window is closed or put away. In a task or workflow, a Git command you are still being asked about is refused, not kept waiting. A push never goes this way from a workflow, from work another bot handed over, or from a task a bot set up after reading something from outside. If Git needs you to sign in, that task has to wait for you.',
  commandsTitle: 'How commands are kept in check on this PC',
} as const;

/** The same fact without a number, for simple mode. `enough` is the least an agent needs. */
export function contextPlain(contextLength: number | undefined, enough: number): string {
  if (contextLength === undefined) return '';
  return contextLength >= enough ? 'can keep long jobs in mind' : 'short memory: fine for short chats';
}

// ---------------------------------------------------------------------------
// The local profile: which models can be given a role, and how they are doing
// ---------------------------------------------------------------------------

/**
 * True when a model on the owner's own computer is known to be loaded with
 * too little room for a bot that uses tools. Such a model is not offered for
 * a role. A size that is not known is not evidence of a small one, and a
 * size the owner typed outranks what the server lists.
 */
export function tooSmallForRole(provider: Pick<ProviderConfig, 'local' | 'contextOverrides'>, model: Pick<ModelInfo, 'id' | 'contextLength'>): boolean {
  if (!provider.local) return false;
  const window = provider.contextOverrides?.[model.id] ?? model.contextLength;
  return window !== undefined && window < MIN_LOCAL_CONTEXT;
}

export const TOO_SMALL_NOTE = (count: number): string =>
  count === 1
    ? '1 model is not listed because it is loaded with too little room for a bot that uses tools. Load it with a larger context length to use it.'
    : `${String(count)} models are not listed because they are loaded with too little room for a bot that uses tools. Load them with a larger context length to use them.`;

export const LOCAL_PROFILE_CHOICES: readonly { value: Settings['agent']['localProfile']; label: string }[] = [
  { value: 'auto', label: 'Decide for me (recommended)' },
  { value: 'on', label: 'Always work the careful way' },
  { value: 'off', label: 'Never' },
];

export const insightsCopy = {
  title: 'How your models are doing',
  readinessTitle: 'Can each model be reached right now?',
  readinessIntro: 'Checked when waivebot starts and whenever you change a model or a service. No message is sent for this.',
  readinessEmpty: 'Not checked yet.',
  repairsTitle: "How this PC's models are doing",
  repairsIntro:
    'Smaller models sometimes write their requests to use a tool in a slightly broken form. waivebot mends what is safe to mend and counts it here, so you can see which model needs the least help.',
  repairsEmpty: 'Nothing counted yet. This fills in as your bots use tools.',
  profileLabel: 'Careful way of working for small models',
  profileHint:
    'For models on your own computer that can only keep a little in mind: one tool at a time, a shorter list of tools and shorter tool results. It makes small models finish more tasks; large models do not need it.',
  tracesTitle: 'Recent tasks, step by step',
  tracesIntro: (days: number, sending: boolean): string =>
    `A record of what each task did (which model was asked, which tools ran, how long each took) is kept on this computer for ${String(days)} ${days === 1 ? 'day' : 'days'}. It holds names, counts and times only: never what you typed, what a model wrote or what a tool returned. ${sending ? 'It is also sent to the address you chose.' : 'Nothing is sent anywhere.'}`,
  tracesOff: 'No record of what each task did is being kept.',
  tracesEmpty: 'No finished tasks yet.',
  keepLabel: 'Keep a record of what each task did',
  untested: 'Sending these records to another program has only been tried against a stand-in on this computer, not against a real collector.',
} as const;

/** One readiness row in plain words. */
export function readinessText(row: RoleReadiness): string {
  const label = ROLE_COPY[row.role].label;
  if (row.state === 'not-set' || row.model === undefined) return `${label}: ${row.role === 'main' ? 'no model chosen yet.' : `uses ${MAIN_MODEL_WORDS}.`}`;
  const name = modelName(row.model);
  if (row.state === 'checking') return `${label}: ${name}, checking…`;
  if (row.state === 'ready') return `${label}: ${name}, its server is answering.`;
  return `${label}: ${name}, not answering. ${row.detail ?? ''}`.trim();
}

/** How much mending a model needed, as a sentence. Whole numbers of calls; no percentages below ten calls, which would mean nothing. */
export function repairVerdict(row: RepairCountRow): string {
  const mended = row.promotions + row.jsonRepairs + row.shapeRepairs;
  if (row.calls === 0) return 'No tool use counted yet.';
  if (mended === 0) return 'Needed no help.';
  if (row.calls < 10) return `Needed help with ${String(mended)} of ${String(row.calls)}.`;
  const share = Math.min(100, Math.round((mended / row.calls) * 100));
  return share === 0 ? 'Needed help very rarely.' : `Needed help with about ${String(share)} in every 100.`;
}

/** A length of time in words a person would use. */
export function durationWords(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return 'under a second';
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${String(seconds)} ${seconds === 1 ? 'second' : 'seconds'}`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${String(minutes)} ${minutes === 1 ? 'minute' : 'minutes'}`;
  const hours = Math.round(minutes / 6) / 10;
  return `${String(hours)} hours`;
}

/** One step of a task in plain words, from names, counts and times only. Simple mode leaves the token counts out. */
export function spanLine(span: TraceSpan, simple: boolean): string {
  const took = durationWords(span.endUnixMs - span.startUnixMs);
  const attr = (key: string): string | number | boolean | undefined => span.attributes[key];
  if (span.kind === 'model-call') {
    const model = String(attr('gen_ai.response.model') ?? 'a model');
    const tokens = simple ? '' : `, ${Number(attr('gen_ai.usage.input_tokens') ?? 0).toLocaleString('en-US')} tokens read, ${Number(attr('gen_ai.usage.output_tokens') ?? 0).toLocaleString('en-US')} written`;
    return `Asked ${model}: ${span.status === 'error' ? 'it failed' : 'it answered'} (${took}${tokens})`;
  }
  if (span.kind === 'tool-call') {
    // What the bot did, in the same words the chat uses for it; never the tool's internal name.
    const words = TOOL_WORDS[String(attr('gen_ai.tool.name') ?? '')] ?? UNKNOWN_TOOL_WORDS;
    return `${span.status === 'ok' ? words.done : span.status === 'error' ? words.failed : `Was going to ${words.want}, but it did not run`} (${took})`;
  }
  if (span.kind === 'run') {
    const who = String(attr('waivebot.bot.name') ?? 'A bot');
    const helper = attr('waivebot.run.kind') === 'subagent';
    return `${who} ${helper ? 'helped with a part of it' : 'worked on it'}: ${span.status === 'error' ? 'it failed' : 'finished'} (${took})`;
  }
  return `The whole task (${took})`;
}

/** The one-line head of a task in the list. */
export function traceHead(trace: TraceSummary, simple: boolean): string {
  const when = new Date(trace.startedAt);
  const at = Number.isNaN(when.getTime()) ? '' : when.toLocaleString();
  const tokens = simple ? '' : `, ${(trace.tokens.input + trace.tokens.output).toLocaleString('en-US')} tokens`;
  // A task that cost nothing (a model on this computer, or no price entered) says nothing about money.
  const cost = simple || trace.cost === undefined || trace.cost <= 0 ? '' : `, about $${trace.cost.toFixed(trace.cost < 1 ? 3 : 2)}`;
  return `${trace.title}${at !== '' ? `, ${at}` : ''} (${durationWords(trace.durationMs)}${tokens}${cost})`;
}

/** Spans in reading order: each run followed by what happened inside it, earliest first, with how deep it sits. */
export function spanTree(spans: readonly TraceSpan[]): { span: TraceSpan; depth: number }[] {
  const ids = new Set(spans.map((span) => span.spanId));
  const children = new Map<string, TraceSpan[]>();
  const roots: TraceSpan[] = [];
  for (const span of spans) {
    if (span.parentSpanId === undefined || !ids.has(span.parentSpanId)) roots.push(span);
    else children.set(span.parentSpanId, [...(children.get(span.parentSpanId) ?? []), span]);
  }
  const byStart = (a: TraceSpan, b: TraceSpan): number => a.startUnixMs - b.startUnixMs || a.endUnixMs - b.endUnixMs;
  const out: { span: TraceSpan; depth: number }[] = [];
  const seen = new Set<string>();
  const walk = (span: TraceSpan, depth: number): void => {
    // A file from elsewhere could hold a loop; every span is listed once.
    if (seen.has(span.spanId) || depth > 16) return;
    seen.add(span.spanId);
    out.push({ span, depth });
    for (const child of [...(children.get(span.spanId) ?? [])].sort(byStart)) walk(child, depth + 1);
  };
  for (const root of roots.sort(byStart)) walk(root, 0);
  return out;
}

/** The numbers offered for "how many times in a row": the usual few, and whatever is stored if it is another one. */
export function learningCountChoices(current: number): number[] {
  return [...new Set([2, 3, 4, 5, 7, 10, current])].sort((a, b) => a - b);
}
