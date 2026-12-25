import type { CustomServerInput } from './customServer';
import type { DetectedRuntime, HealthReport, ModelInfo } from '../../../../shared/models';
import { isEmbeddingModelId, providerFromDetected, rankModelIds, runtimeLabel, sameEndpoint } from '../../../../shared/presets';
import { providerLocation } from '../../../../shared/settings';
import { GOALS_BUILT, watchHostOf } from '../../../../shared/workflows';
import type { WorkflowId, WorkflowParams } from '../../../../shared/workflows';
import type {
  ModelRef,
  Onboarding,
  OnboardingGoal,
  OnboardingStatus,
  ProviderConfig,
  ProviderLocation,
  Settings,
} from '../../../../shared/settings';

// The first-run guide as a pure state machine: state + event -> next state and
// a list of effects for the caller to run. No React and no window access, so
// every branch can be tested without a browser.

/** Ids stored in settings.onboarding.completed. */
export const STEP_MODEL = 'model';
export const STEP_HEALTH = 'health';
export const STEP_GOAL = 'goal';
/** Not a checklist item: remembers that the first message was sent, so a restart lands on the goals. */
export const STEP_HELLO = 'hello';

/** Where "Get a free model for this PC" leads: a free app that runs models locally. On the external-link allowlist. */
export const MODEL_DOWNLOAD_URL = 'https://ollama.com/download';
/** How many models the "pick one" list shows before "Show all". */
export const SHORT_LIST = 5;

export const CHECKLIST_STEPS = [STEP_MODEL, STEP_HEALTH, STEP_GOAL] as const;

/** The goals that set up a ready-made helper. "Just chat" and Discord have their own paths. */
export const HELPER_GOALS = ['inbox', 'documents', 'monitor', 'data'] as const;
export type HelperGoal = (typeof HELPER_GOALS)[number];
export type GoalStepName = 'mailbox' | 'folder' | 'address' | 'look-for' | 'often' | 'connect' | 'helper' | 'try';

/**
 * What each goal asks for, in order, and nothing else. Every step can be
 * skipped. 'helper' takes the ready-made helper; 'try' runs it once.
 */
export const GOAL_STEPS: Readonly<Record<HelperGoal, readonly GoalStepName[]>> = {
  inbox: ['mailbox', 'helper', 'try'],
  documents: ['folder', 'helper', 'try'],
  monitor: ['address', 'look-for', 'often', 'helper'],
  data: ['connect', 'helper'],
};

export const GOAL_WORKFLOW: Readonly<Record<HelperGoal, WorkflowId>> = {
  inbox: 'inbox-triage',
  documents: 'paperwork',
  monitor: 'watcher',
  data: 'ask-data',
};

/** The id a finished goal step is saved under in settings.onboarding.completed. */
export function goalStepId(goal: HelperGoal, step: GoalStepName): string {
  return `goal-${goal}-${step}`;
}

/**
 * Steps whose answer can be found again in settings after a restart (the
 * mailbox that was connected, the data that was connected). The others hold
 * typed answers that live only in the guide, so they are saved as finished
 * only together with the helper that used them.
 */
const REMEMBERED_STEPS: ReadonlySet<GoalStepName> = new Set(['mailbox', 'connect']);

/** What the goal's steps have collected so far. */
export interface GoalData {
  mailboxId?: string;
  folder?: string;
  url?: string;
  lookFor?: string;
  every?: NonNullable<WorkflowParams['every']>;
  connectorId?: string;
  /** The helper's bot, once it was taken. */
  botId?: string;
}

function isHelperGoal(goal: OnboardingGoal | undefined): goal is HelperGoal {
  return goal !== undefined && (HELPER_GOALS as readonly string[]).includes(goal);
}

/**
 * A page address as people type it, made whole: "www.shop.example/compost"
 * gets "https://" in front. Null for anything that is not a web address.
 */
export function normaliseAddress(typed: string): string | null {
  const text = typed.trim();
  if (text === '' || /\s/.test(text)) return null;
  const whole = /^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`;
  const host = watchHostOf(whole);
  // A bare word is not an address: a site has a dot in its name.
  return host === null || !host.includes('.') ? null : whole;
}

/** What the helper cannot be taken without, or null when everything it needs is there. */
export function missingForHelper(goal: HelperGoal, data: GoalData): 'mailbox' | 'folder' | 'address' | 'connect' | null {
  switch (goal) {
    case 'inbox':
      return data.mailboxId === undefined ? 'mailbox' : null;
    case 'documents':
      return data.folder === undefined || data.folder.trim() === '' ? 'folder' : null;
    case 'monitor':
      return data.url === undefined || watchHostOf(data.url) === null ? 'address' : null;
    case 'data':
      return data.connectorId === undefined ? 'connect' : null;
  }
}

/** The settings a goal's helper is made from. `timezone` is the computer's own; the machine cannot know it. */
export function helperParams(goal: HelperGoal, data: GoalData, timezone: string): WorkflowParams {
  switch (goal) {
    case 'inbox':
      return { ...(data.mailboxId !== undefined ? { mailboxId: data.mailboxId } : {}), timezone };
    case 'documents':
      return { ...(data.folder !== undefined ? { folder: data.folder } : {}), ...(data.mailboxId !== undefined ? { mailboxId: data.mailboxId } : {}) };
    case 'monitor':
      return {
        ...(data.url !== undefined ? { url: data.url } : {}),
        ...(data.lookFor !== undefined && data.lookFor.trim() !== '' ? { lookFor: data.lookFor } : {}),
        every: data.every ?? 'hour',
        timezone,
      };
    case 'data':
      return data.connectorId !== undefined ? { connectorId: data.connectorId } : {};
  }
}
export type ChecklistStepId = (typeof CHECKLIST_STEPS)[number];

/** One model the user could pick, wherever it was found. */
export interface Candidate {
  /** Unique within one list. */
  key: string;
  modelId: string;
  location: ProviderLocation;
  /** Runtime or provider name, e.g. "Ollama" or "OpenAI". Empty for a server of no known kind: its protocol is not a name. */
  sourceLabel: string;
  /** One of the provider's recommended models; these lead the list. */
  recommended?: boolean;
  /** Set when the model belongs to a provider that is already saved. */
  providerId?: string;
  /** Set when choosing the model means adding this runtime as a provider first. */
  runtime?: DetectedRuntime;
  loaded: boolean;
  contextLength?: number;
  latencyMs?: number;
}

export type KeyFailure = 'rejected' | 'unreachable' | 'no-models' | 'not-saved' | 'no-vault';

export type GuideState =
  /** `wanted`: the model Ollama has just downloaded for the owner. It is taken as soon as the look finds it. */
  | { step: 'detecting'; wanted?: string }
  | {
      step: 'found';
      candidates: Candidate[];
      /** False: one recommended answer. True: a list to pick from. */
      showAll: boolean;
      /** With showAll: the whole list rather than the short one. */
      showEvery?: boolean;
      error?: 'could-not-save';
    }
  /** `ollamaHere`, here and in the two steps after it: Ollama runs on this PC and has no model, so it can be asked to download one. */
  | { step: 'nothing-found'; emptyRuntimes: string[]; ollamaHere?: true; current?: ModelRef; downloadOpened?: boolean }
  | { step: 'scanning'; ollamaHere?: true }
  | { step: 'scan-none'; failed: boolean; ollamaHere?: true; downloadOpened?: boolean }
  | { step: 'online-pick' }
  | { step: 'online-key'; presetId: string; phase: 'enter' | 'testing' | 'failed'; reason?: KeyFailure }
  /** A server the app has no entry of its own for: its address, how it is signed in to, and a key when it wants one. */
  | { step: 'custom-server'; phase: 'enter' | 'testing' | 'failed'; reason?: KeyFailure }
  | { step: 'connecting'; candidate: Candidate; candidates: Candidate[] }
  | {
      step: 'health';
      model: ModelRef;
      phase: 'running' | 'failed';
      report?: HealthReport;
      candidates: Candidate[];
    }
  | { step: 'handoff'; model?: ModelRef; report?: HealthReport; candidates: Candidate[] }
  /** The first message is on its way to the model; the next question waits for the reply. */
  | { step: 'answering' }
  | { step: 'goals' }
  | { step: 'discord' }
  /**
   * One of the helper goals, at one of its steps. 'finish' is the closing
   * word after the last step. `phase` is set while something runs: the helper
   * is being saved, or its first try is being answered.
   */
  | {
      step: 'goal';
      goal: HelperGoal;
      at: GoalStepName | 'finish';
      data: GoalData;
      phase?: 'taking' | 'trying';
      /** The helper's try ran to its end. */
      tried?: boolean;
      /** Why the last attempt did not work, as a sentence for the screen. */
      error?: string;
    }
  | { step: 'done' }
  | { step: 'skipped' };

export type GuideEvent =
  | { type: 'detected'; runtimes: readonly DetectedRuntime[] }
  | { type: 'detect-failed' }
  | { type: 'show-all' }
  | { type: 'show-every' }
  | { type: 'get-model' }
  /** Ollama has finished downloading a model the owner asked for; `tag` is its name there. */
  | { type: 'model-downloaded'; tag: string }
  | { type: 'choose'; key: string }
  | { type: 'keep-current' }
  | { type: 'scan-network' }
  | { type: 'scan-finished'; runtimes: readonly DetectedRuntime[] }
  | { type: 'scan-failed' }
  | { type: 'online' }
  | { type: 'pick-provider'; presetId: string }
  | { type: 'pick-custom' }
  /** The form was checked by the page before this is sent; the key in it goes to the vault and is not kept in the state. */
  | { type: 'submit-custom'; server: CustomServerInput }
  | { type: 'open-key-page'; url: string }
  | { type: 'submit-key'; key: string }
  | { type: 'key-ok'; providerId: string; providerLabel: string; models: readonly ModelInfo[]; location?: ProviderLocation }
  | { type: 'key-failed'; reason: KeyFailure }
  | { type: 'model-ready'; model: ModelRef }
  | { type: 'model-failed' }
  | { type: 'health-result'; model: ModelRef; report: HealthReport | null }
  | { type: 'retry-health' }
  | { type: 'pick-another' }
  | { type: 'continue' }
  | { type: 'say-hello' }
  /** The user sent a first message of their own instead of tapping "Say hello". */
  | { type: 'first-message' }
  /** The first reply ended, whether it finished, failed or was stopped. */
  | { type: 'reply-finished' }
  | { type: 'pick-goal'; goal: OnboardingGoal }
  | { type: 'back-to-goals' }
  /** A goal step was answered. `data` is what it asked for. */
  | { type: 'goal-answer'; data: GoalData }
  /** "Skip this step": on to the next one with nothing added. */
  | { type: 'goal-skip-step' }
  /** One step back; from a goal's first step, back to the goals. */
  | { type: 'goal-back' }
  | { type: 'take-helper'; timezone: string }
  | { type: 'helper-ready'; botId: string }
  | { type: 'helper-failed'; message: string }
  | { type: 'try-helper' }
  /** Nothing could be sent for the try (no model after all). */
  | { type: 'try-failed' }
  | { type: 'goal-finish' }
  /** The one-tap fix changed how the model is loaded, or made a copy of it: check again, the copy when there is one. */
  | { type: 'context-fixed'; model?: ModelRef }
  | { type: 'discord-done' }
  | { type: 'restart' }
  | { type: 'skip' };

export type GuideEffect =
  /** Probe this PC, then send 'detected' or 'detect-failed'. `again`: a probe that is under way may have started too early to count. */
  | { type: 'detect'; again?: true }
  /** Scan the local network, then send 'scan-finished' or 'scan-failed'. */
  | { type: 'scan' }
  /**
   * Save the choice: add the candidate's runtime as a provider when it is not
   * one yet, make the model the main model, mark the 'model' step complete and
   * the 'health' step not, then send 'model-ready' or 'model-failed'.
   */
  | { type: 'use-model'; candidate: Candidate }
  /** Run the health check, then send 'health-result'. */
  | { type: 'health-check'; model: ModelRef }
  | { type: 'open-link'; url: string }
  /** Add the preset's provider if needed, store the key, list models, then send 'key-ok' or 'key-failed'. */
  | { type: 'test-key'; presetId: string; key: string }
  /** Add a provider for the server, store its key when it has one, list models, then send 'key-ok' or 'key-failed'. */
  | { type: 'test-custom'; server: CustomServerInput }
  /** Merge into settings.onboarding; `complete` ids are added to the completed list; `clearGoal` removes the saved goal. */
  | { type: 'save-onboarding'; status?: OnboardingStatus; goal?: OnboardingGoal; clearGoal?: boolean; complete?: string[] }
  /** Send the starter message as the user, on their tap. */
  | { type: 'send-hello' }
  /**
   * Make the goal's helper: apply the workflow to the current settings, save
   * them and the routine it comes with, then send 'helper-ready' or
   * 'helper-failed'.
   */
  | { type: 'take-helper'; goal: HelperGoal; workflow: WorkflowId; params: WorkflowParams }
  /** Start a new conversation with the helper and send its first job as the user, on their tap. 'try-failed' when nothing went out. */
  | { type: 'try-helper'; goal: HelperGoal; botId: string };

/** What the machine needs to know about saved settings. */
export interface GuideContext {
  providers: readonly ProviderConfig[];
  main?: ModelRef;
  /** The goals that may be picked. Unset: the ones marked as built (GOALS_BUILT). */
  builtGoals?: readonly OnboardingGoal[];
  /** Ids of connected mailboxes, oldest first. Lets a restart find the one a goal connected. */
  mailboxIds?: readonly string[];
  /** Ids of connected data sources, oldest first. */
  connectorIds?: readonly string[];
  botIds?: readonly string[];
}

function isBuilt(goal: OnboardingGoal, ctx: GuideContext): boolean {
  return (ctx.builtGoals ?? GOALS_BUILT).includes(goal);
}

/** The id the helper of a goal gets unless the owner renamed it; the same one applyWorkflow uses. */
const HELPER_BOT_ID: Readonly<Record<HelperGoal, string>> = { inbox: 'inbox', documents: 'paperwork', monitor: 'watcher', data: 'data' };

function stepAfter(goal: HelperGoal, at: GoalStepName): GoalStepName | 'finish' {
  const steps = GOAL_STEPS[goal];
  return steps[steps.indexOf(at) + 1] ?? 'finish';
}

/** Where a goal that was begun earlier picks up, from what was saved and what settings now hold. */
function resumeGoal(goal: HelperGoal, onboarding: Onboarding, ctx: GuideContext): GuideState {
  const completed = new Set(onboarding.completed);
  const steps = GOAL_STEPS[goal];
  const first = steps[0] ?? 'helper';
  const data: GoalData = {};
  const mailboxId = ctx.mailboxIds?.at(-1);
  const connectorId = ctx.connectorIds?.at(-1);
  if (goal === 'inbox' && mailboxId !== undefined) data.mailboxId = mailboxId;
  if (goal === 'data' && connectorId !== undefined) data.connectorId = connectorId;
  if (completed.has(goalStepId(goal, 'helper')) && ctx.botIds?.includes(HELPER_BOT_ID[goal]) === true) {
    data.botId = HELPER_BOT_ID[goal];
    const next = stepAfter(goal, 'helper');
    return { step: 'goal', goal, at: next === 'try' && completed.has(goalStepId(goal, 'try')) ? 'finish' : next, data };
  }
  // A remembered first step counts only while what it connected is still there.
  if (REMEMBERED_STEPS.has(first) && completed.has(goalStepId(goal, first)) && missingForHelper(goal, data) === null) {
    return { step: 'goal', goal, at: stepAfter(goal, first), data };
  }
  return { step: 'goal', goal, at: first, data };
}

export interface Transition {
  state: GuideState;
  effects: GuideEffect[];
}

const LOCATION_RANK: Record<ProviderLocation, number> = { 'this-pc': 0, network: 1, online: 2 };

/**
 * Best first: this PC before the network, a model that is already loaded
 * before one that would have to load, then the larger context, then the
 * quicker server. The sort is stable, so ties keep the order they were found in.
 */
export function rankCandidates(candidates: readonly Candidate[]): Candidate[] {
  return [...candidates].sort(
    (a, b) =>
      LOCATION_RANK[a.location] - LOCATION_RANK[b.location] ||
      Number(b.loaded) - Number(a.loaded) ||
      (b.contextLength ?? 0) - (a.contextLength ?? 0) ||
      (a.latencyMs ?? Number.POSITIVE_INFINITY) - (b.latencyMs ?? Number.POSITIVE_INFINITY),
  );
}

/** Every model on the given runtimes, ranked. A runtime already saved as a provider is reused, not added twice. */
export function candidatesFromRuntimes(
  runtimes: readonly DetectedRuntime[],
  providers: readonly ProviderConfig[],
): Candidate[] {
  const out: Candidate[] = [];
  for (const rt of runtimes) {
    const existing = providers.find((p) => sameEndpoint(p.baseUrl, rt.openaiBaseUrl));
    for (const model of rt.models) {
      // Such a model turns text into numbers and answers nobody ("Find by meaning" on the Memory page has one downloaded).
      if (isEmbeddingModelId(model.id)) continue;
      const loaded = model.loaded === true;
      // A loaded model really has the runtime's loaded context, whatever the model could support.
      const context = loaded ? (rt.loadedContext ?? model.contextLength) : model.contextLength;
      out.push({
        key: `${rt.openaiBaseUrl}|${model.id}`,
        modelId: model.id,
        location: rt.location,
        sourceLabel: existing?.label ?? (rt.kind === 'openai-compatible' ? '' : runtimeLabel(rt.kind)),
        ...(existing !== undefined ? { providerId: existing.id } : { runtime: rt }),
        loaded,
        ...(context !== undefined ? { contextLength: context } : {}),
        ...(rt.latencyMs !== undefined ? { latencyMs: rt.latencyMs } : {}),
      });
    }
  }
  return rankCandidates(out);
}

/**
 * Models of a saved provider. With a preset, its recommended models come
 * first and models that cannot chat are left out, so the first entry is a
 * sound default; without one the provider's own order is kept.
 */
export function candidatesFromProvider(
  provider: { id: string; label: string; location: ProviderLocation },
  models: readonly ModelInfo[],
  presetId?: string,
): Candidate[] {
  const ranked =
    presetId === undefined
      ? { ids: models.map((m) => m.id), recommended: 0 }
      : rankModelIds(
          presetId,
          models.map((m) => m.id),
        );
  const out: Candidate[] = [];
  ranked.ids.forEach((id, i) => {
    const model = models.find((m) => m.id === id);
    if (model === undefined) return;
    out.push({
      key: `${provider.id}/${model.id}`,
      modelId: model.id,
      location: provider.location,
      sourceLabel: provider.label,
      providerId: provider.id,
      loaded: model.loaded === true,
      ...(i < ranked.recommended ? { recommended: true } : {}),
      ...(model.contextLength !== undefined ? { contextLength: model.contextLength } : {}),
    });
  });
  return out;
}

/**
 * The candidates the "pick one" list opens with: the recommended ones when
 * there are any, otherwise the first few. Never a wall of every model a
 * provider offers; "Show all" is one tap away.
 */
export function shortList(candidates: readonly Candidate[]): Candidate[] {
  const recommended = candidates.filter((c) => c.recommended === true);
  return (recommended.length > 0 ? recommended : candidates).slice(0, SHORT_LIST);
}

/** The main model, when it points at a provider that still exists and is switched on. */
export function usableMain(ctx: GuideContext): ModelRef | undefined {
  if (ctx.main === undefined) return undefined;
  const providerId = ctx.main.slice(0, ctx.main.indexOf('/'));
  return ctx.providers.some((p) => p.id === providerId && p.enabled) ? ctx.main : undefined;
}

/**
 * How a finished health check reads. 'warnings' is a pass with things worth
 * knowing (the report says nothing blocks normal use); 'failed' is anything
 * the report does not call ok, including a check that never came back.
 */
export function healthOutcome(report: HealthReport | null): 'passed' | 'warnings' | 'failed' {
  if (report === null || !report.ok) return 'failed';
  return report.problems.length === 0 ? 'passed' : 'warnings';
}

export interface ChecklistItem {
  id: ChecklistStepId;
  done: boolean;
}

export function checklist(onboarding: Onboarding, ctx: GuideContext): ChecklistItem[] {
  const completed = new Set(onboarding.completed);
  return CHECKLIST_STEPS.map((id) => ({
    id,
    // A model connected by hand in Settings counts, even if the guide never saw it.
    done: completed.has(id) || (id === STEP_MODEL && usableMain(ctx) !== undefined),
  }));
}

export function stepsLeft(onboarding: Onboarding, ctx: GuideContext): number {
  if (onboarding.status === 'done') return 0;
  return checklist(onboarding, ctx).filter((item) => !item.done).length;
}

/**
 * Whether the header reminder shows: only after setup was put aside. While
 * the guide itself is on screen the reminder would be a button that goes
 * nowhere.
 */
export function pillVisible(onboarding: Onboarding, ctx: GuideContext): boolean {
  if (onboarding.checklistDismissed) return false;
  if (onboarding.status !== 'skipped') return false;
  return stepsLeft(onboarding, ctx) > 0;
}

const DETECT: Transition = { state: { step: 'detecting' }, effects: [{ type: 'detect' }] };

/** Where the guide opens, from what was saved: the first unfinished step, with the work that step needs. */
export function resume(onboarding: Onboarding, ctx: GuideContext): Transition {
  if (onboarding.status === 'done') return { state: { step: 'done' }, effects: [] };
  if (onboarding.status === 'skipped') return { state: { step: 'skipped' }, effects: [] };
  const completed = new Set(onboarding.completed);
  const main = usableMain(ctx);
  // 'new' is a first run or a replay: both start from the top, even with a
  // model in place. Otherwise a model connected by hand in Settings counts.
  if (onboarding.status === 'new' || main === undefined) return DETECT;
  if (!completed.has(STEP_HEALTH)) {
    return {
      state: { step: 'health', model: main, phase: 'running', candidates: [] },
      effects: [{ type: 'health-check', model: main }],
    };
  }
  if (completed.has(STEP_GOAL)) {
    // Everything was ticked but the status never caught up; finish quietly.
    return { state: { step: 'done' }, effects: [{ type: 'save-onboarding', status: 'done' }] };
  }
  if (onboarding.goal === 'discord') return { state: { step: 'discord' }, effects: [] };
  // A helper goal picks up at its first unfinished step; one that is no longer offered falls back to the goals.
  if (isHelperGoal(onboarding.goal) && isBuilt(onboarding.goal, ctx)) return { state: resumeGoal(onboarding.goal, onboarding, ctx), effects: [] };
  if (completed.has(STEP_HELLO)) return { state: { step: 'goals' }, effects: [] };
  return { state: { step: 'handoff', model: main, candidates: [] }, effects: [] };
}

function stay(state: GuideState): Transition {
  return { state, effects: [] };
}

function afterSearch(runtimes: readonly DetectedRuntime[], ctx: GuideContext, whenEmpty: GuideState): GuideState {
  const candidates = candidatesFromRuntimes(runtimes, ctx.providers);
  return candidates.length > 0 ? { step: 'found', candidates, showAll: false } : whenEmpty;
}

/** Whether an Ollama on this PC is among them that has no model at all. One on the network is somebody else's to fill. */
function emptyOllamaHere(runtimes: readonly DetectedRuntime[]): { ollamaHere?: true } {
  return runtimes.some((rt) => rt.kind === 'ollama' && rt.location === 'this-pc' && rt.models.length === 0) ? { ollamaHere: true } : {};
}

/** What the look at this PC found about Ollama, carried through the look on the network. */
function keptOllama(state: GuideState): { ollamaHere?: true } {
  return 'ollamaHere' in state && state.ollamaHere === true ? { ollamaHere: true } : {};
}

/** Steps where the user is still deciding where the model comes from. */
function isChoosing(state: GuideState): boolean {
  switch (state.step) {
    case 'found':
    case 'nothing-found':
    case 'scan-none':
    case 'online-pick':
      return true;
    case 'online-key':
      return state.phase !== 'testing';
    default:
      return false;
  }
}

function connect(candidate: Candidate, candidates: Candidate[]): Transition {
  return { state: { step: 'connecting', candidate, candidates }, effects: [{ type: 'use-model', candidate }] };
}

export function transition(state: GuideState, event: GuideEvent, ctx: GuideContext): Transition {
  // Leaving is possible from every step, including while something is running.
  if (event.type === 'skip') {
    if (state.step === 'done' || state.step === 'skipped') return stay(state);
    return { state: { step: 'skipped' }, effects: [{ type: 'save-onboarding', status: 'skipped' }] };
  }

  switch (event.type) {
    case 'detected': {
      if (state.step !== 'detecting') return stay(state);
      const current = usableMain(ctx);
      if (state.wanted !== undefined) {
        // The owner asked for this one by name a moment ago: there is nothing left to choose.
        const candidates = candidatesFromRuntimes(event.runtimes, ctx.providers);
        const got = candidates.find((c) => c.modelId === state.wanted && c.location === 'this-pc');
        if (got !== undefined) return connect(got, candidates);
      }
      return stay(
        afterSearch(event.runtimes, ctx, {
          step: 'nothing-found',
          emptyRuntimes: [
            ...new Set(
              event.runtimes
                .filter((rt) => rt.models.length === 0)
                .map((rt) => (rt.kind === 'openai-compatible' ? '' : runtimeLabel(rt.kind))),
            ),
          ],
          ...emptyOllamaHere(event.runtimes),
          ...(current !== undefined ? { current } : {}),
        }),
      );
    }
    case 'detect-failed': {
      if (state.step !== 'detecting') return stay(state);
      const current = usableMain(ctx);
      return stay({ step: 'nothing-found', emptyRuntimes: [], ...(current !== undefined ? { current } : {}) });
    }
    case 'show-all':
      return state.step === 'found' ? stay({ ...state, showAll: true }) : stay(state);
    case 'show-every':
      return state.step === 'found' ? stay({ ...state, showAll: true, showEvery: true }) : stay(state);
    case 'get-model':
      // For someone with no model anywhere: the download page opens, and "Look again" finds what they install.
      if (state.step !== 'nothing-found' && state.step !== 'scan-none') return stay(state);
      return { state: { ...state, downloadOpened: true }, effects: [{ type: 'open-link', url: MODEL_DOWNLOAD_URL }] };
    case 'model-downloaded':
      // Only where the guide still waits for a model. Someone who has gone on with another one is not pulled back.
      if (state.step !== 'nothing-found' && state.step !== 'scan-none') return stay(state);
      return { state: { step: 'detecting', wanted: event.tag }, effects: [{ type: 'detect', again: true }] };
    case 'choose': {
      if (state.step !== 'found') return stay(state);
      const candidate = state.candidates.find((c) => c.key === event.key);
      return candidate === undefined ? stay(state) : connect(candidate, state.candidates);
    }
    case 'keep-current': {
      if (state.step !== 'nothing-found' || state.current === undefined) return stay(state);
      return {
        state: { step: 'health', model: state.current, phase: 'running', candidates: [] },
        effects: [
          { type: 'save-onboarding', status: 'in-progress', complete: [STEP_MODEL] },
          { type: 'health-check', model: state.current },
        ],
      };
    }
    case 'scan-network':
      // Only ever from a tap: the network is not touched until the user asks.
      return isChoosing(state) ? { state: { step: 'scanning', ...keptOllama(state) }, effects: [{ type: 'scan' }] } : stay(state);
    case 'scan-finished':
      if (state.step !== 'scanning') return stay(state);
      return stay(afterSearch(event.runtimes, ctx, { step: 'scan-none', failed: false, ...keptOllama(state), ...emptyOllamaHere(event.runtimes) }));
    case 'scan-failed':
      return state.step === 'scanning' ? stay({ step: 'scan-none', failed: true, ...keptOllama(state) }) : stay(state);
    case 'online':
      return isChoosing(state) ? stay({ step: 'online-pick' }) : stay(state);
    case 'pick-provider':
      return state.step === 'online-pick' || (state.step === 'online-key' && state.phase !== 'testing')
        ? stay({ step: 'online-key', presetId: event.presetId, phase: 'enter' })
        : stay(state);
    case 'pick-custom':
      return state.step === 'online-pick' || (state.step === 'custom-server' && state.phase !== 'testing') ? stay({ step: 'custom-server', phase: 'enter' }) : stay(state);
    case 'submit-custom':
      if (state.step !== 'custom-server' || state.phase === 'testing') return stay(state);
      return { state: { step: 'custom-server', phase: 'testing' }, effects: [{ type: 'test-custom', server: event.server }] };
    case 'open-key-page':
      return state.step === 'online-key' ? { state, effects: [{ type: 'open-link', url: event.url }] } : stay(state);
    case 'submit-key': {
      if (state.step !== 'online-key' || state.phase === 'testing') return stay(state);
      const key = event.key.trim();
      if (key === '') return stay(state);
      return {
        state: { step: 'online-key', presetId: state.presetId, phase: 'testing' },
        effects: [{ type: 'test-key', presetId: state.presetId, key }],
      };
    }
    case 'key-failed':
      if (state.step === 'custom-server' && state.phase === 'testing') return stay({ step: 'custom-server', phase: 'failed', reason: event.reason });
      return state.step === 'online-key' && state.phase === 'testing'
        ? stay({ step: 'online-key', presetId: state.presetId, phase: 'failed', reason: event.reason })
        : stay(state);
    case 'key-ok': {
      if (state.step === 'custom-server' && state.phase === 'testing') {
        // No list of recommended models for a server of the owner's own: the first it lists, and "Use a different model" for the rest.
        const listed = candidatesFromProvider({ id: event.providerId, label: event.providerLabel, location: event.location ?? 'online' }, event.models);
        const head = listed[0];
        return head === undefined ? stay({ step: 'custom-server', phase: 'failed', reason: 'no-models' }) : connect(head, listed);
      }
      if (state.step !== 'online-key' || state.phase !== 'testing') return stay(state);
      const candidates = candidatesFromProvider(
        { id: event.providerId, label: event.providerLabel, location: 'online' },
        event.models,
        state.presetId,
      );
      const first = candidates[0];
      if (first === undefined) {
        return stay({ step: 'online-key', presetId: state.presetId, phase: 'failed', reason: 'no-models' });
      }
      // The provider's recommended chat model when it is listed, else its first
      // chat model; "Use a different model" shows the rest.
      return connect(first, candidates);
    }
    case 'model-ready':
      if (state.step !== 'connecting') return stay(state);
      return {
        state: { step: 'health', model: event.model, phase: 'running', candidates: state.candidates },
        effects: [{ type: 'health-check', model: event.model }],
      };
    case 'model-failed':
      return state.step === 'connecting'
        ? stay({ step: 'found', candidates: state.candidates, showAll: true, error: 'could-not-save' })
        : stay(state);
    case 'health-result': {
      // A result for a model the user has since moved away from is stale.
      if (state.step !== 'health' || state.phase !== 'running' || state.model !== event.model) return stay(state);
      const outcome = healthOutcome(event.report);
      const report = event.report ?? undefined;
      // A pass with warnings hands off too: the warnings stay on screen, and
      // stopping for a tap here would cost the first reply a click.
      if (outcome !== 'failed') {
        return {
          state: {
            step: 'handoff',
            model: state.model,
            candidates: state.candidates,
            ...(report !== undefined ? { report } : {}),
          },
          effects: [{ type: 'save-onboarding', status: 'in-progress', complete: [STEP_HEALTH] }],
        };
      }
      return stay({ ...state, phase: 'failed', ...(report !== undefined ? { report } : {}) });
    }
    case 'retry-health':
      if (state.step !== 'health' || state.phase === 'running') return stay(state);
      return {
        state: { step: 'health', model: state.model, phase: 'running', candidates: state.candidates },
        effects: [{ type: 'health-check', model: state.model }],
      };
    case 'continue':
      // "Use it anyway" for a model that answered but did not pass. One that
      // never answered has nothing to hand over to.
      if (state.step !== 'health' || state.phase !== 'failed' || state.report?.reachable !== true) return stay(state);
      return {
        state: {
          step: 'handoff',
          model: state.model,
          candidates: state.candidates,
          ...(state.report !== undefined ? { report: state.report } : {}),
        },
        effects: [{ type: 'save-onboarding', status: 'in-progress', complete: [STEP_HEALTH] }],
      };
    case 'pick-another':
      if (state.step !== 'health' && state.step !== 'handoff') return stay(state);
      if (state.step === 'health' && state.phase === 'running') return stay(state);
      return state.candidates.length > 0 ? stay({ step: 'found', candidates: state.candidates, showAll: true }) : DETECT;
    case 'say-hello':
      if (state.step !== 'handoff') return stay(state);
      // The next question waits for the reply: the first answer comes before any more setup.
      return {
        state: { step: 'answering' },
        effects: [{ type: 'send-hello' }, { type: 'save-onboarding', complete: [STEP_HELLO] }],
      };
    case 'first-message':
      // Typing a first message counts exactly as much as tapping "Say hello".
      if (state.step !== 'handoff') return stay(state);
      return { state: { step: 'answering' }, effects: [{ type: 'save-onboarding', complete: [STEP_HELLO] }] };
    case 'reply-finished':
      // The helper's first job has been answered: the goal closes with what happened.
      if (state.step === 'goal' && state.at === 'try' && state.phase === 'trying') {
        return {
          state: { step: 'goal', goal: state.goal, at: 'finish', data: state.data, tried: true },
          effects: [{ type: 'save-onboarding', complete: [goalStepId(state.goal, 'try')] }],
        };
      }
      return state.step === 'answering' ? stay({ step: 'goals' }) : stay(state);
    case 'pick-goal':
      // The goals can be chosen straight from the handoff too: saying hello is offered, not required.
      if (state.step !== 'goals' && state.step !== 'handoff' && state.step !== 'answering') return stay(state);
      if (event.goal === 'chat') {
        return {
          state: { step: 'done' },
          effects: [{ type: 'save-onboarding', status: 'done', goal: 'chat', complete: [STEP_GOAL] }],
        };
      }
      if (event.goal === 'discord') {
        return {
          state: { step: 'discord' },
          effects: [{ type: 'save-onboarding', status: 'in-progress', goal: 'discord' }],
        };
      }
      // A goal whose parts are not built and tested is not offered, and a stray event for one does nothing.
      if (!isHelperGoal(event.goal) || !isBuilt(event.goal, ctx)) return stay(state);
      return {
        state: { step: 'goal', goal: event.goal, at: GOAL_STEPS[event.goal][0] ?? 'helper', data: {} },
        effects: [{ type: 'save-onboarding', status: 'in-progress', goal: event.goal }],
      };
    case 'goal-answer': {
      if (state.step !== 'goal' || state.phase !== undefined || state.at === 'helper' || state.at === 'try' || state.at === 'finish') return stay(state);
      const data = { ...state.data, ...event.data };
      return {
        state: { step: 'goal', goal: state.goal, at: stepAfter(state.goal, state.at), data },
        effects: REMEMBERED_STEPS.has(state.at) ? [{ type: 'save-onboarding', complete: [goalStepId(state.goal, state.at)] }] : [],
      };
    }
    case 'goal-skip-step': {
      // Every step can be skipped, but not out from under something that is running.
      if (state.step !== 'goal' || state.phase !== undefined || state.at === 'finish') return stay(state);
      // With no helper there is nothing to try: skipping it goes straight to the closing word.
      const next = state.at === 'helper' ? 'finish' : stepAfter(state.goal, state.at);
      return stay({ step: 'goal', goal: state.goal, at: next, data: state.data });
    }
    case 'goal-back': {
      if (state.step !== 'goal' || state.phase !== undefined) return stay(state);
      const steps: readonly (GoalStepName | 'finish')[] = [...GOAL_STEPS[state.goal], 'finish'];
      const index = steps.indexOf(state.at);
      const previous = index > 0 ? steps[index - 1] : undefined;
      if (previous === undefined) {
        // The saved goal goes too, or the next launch would reopen these steps.
        return { state: { step: 'goals' }, effects: [{ type: 'save-onboarding', clearGoal: true }] };
      }
      return stay({ step: 'goal', goal: state.goal, at: previous, data: state.data });
    }
    case 'take-helper': {
      if (state.step !== 'goal' || state.at !== 'helper' || state.phase !== undefined) return stay(state);
      // Nothing is saved for a helper that lacks what it works on; the screen says what is missing.
      if (missingForHelper(state.goal, state.data) !== null) return stay(state);
      return {
        state: { step: 'goal', goal: state.goal, at: 'helper', data: state.data, phase: 'taking' },
        effects: [{ type: 'take-helper', goal: state.goal, workflow: GOAL_WORKFLOW[state.goal], params: helperParams(state.goal, state.data, event.timezone) }],
      };
    }
    case 'helper-ready': {
      if (state.step !== 'goal' || state.at !== 'helper' || state.phase !== 'taking') return stay(state);
      const steps = GOAL_STEPS[state.goal];
      return {
        state: { step: 'goal', goal: state.goal, at: stepAfter(state.goal, 'helper'), data: { ...state.data, botId: event.botId } },
        // The typed answers were used now, so their steps are finished too.
        effects: [{ type: 'save-onboarding', complete: steps.filter((step) => step !== 'try').map((step) => goalStepId(state.goal, step)) }],
      };
    }
    case 'helper-failed':
      if (state.step !== 'goal' || state.at !== 'helper' || state.phase !== 'taking') return stay(state);
      return stay({ step: 'goal', goal: state.goal, at: 'helper', data: state.data, error: event.message });
    case 'try-helper': {
      if (state.step !== 'goal' || state.at !== 'try' || state.phase !== undefined || state.data.botId === undefined) return stay(state);
      return {
        state: { step: 'goal', goal: state.goal, at: 'try', data: state.data, phase: 'trying' },
        effects: [{ type: 'try-helper', goal: state.goal, botId: state.data.botId }],
      };
    }
    case 'try-failed':
      if (state.step !== 'goal' || state.at !== 'try' || state.phase !== 'trying') return stay(state);
      return stay({ step: 'goal', goal: state.goal, at: 'try', data: state.data, error: 'not-sent' });
    case 'goal-finish':
      if (state.step !== 'goal' || state.at !== 'finish') return stay(state);
      return {
        state: { step: 'done' },
        effects: [{ type: 'save-onboarding', status: 'done', goal: state.goal, complete: [STEP_GOAL] }],
      };
    case 'context-fixed': {
      // Only where the check's result is on screen and nothing is running.
      if (state.step !== 'handoff' && !(state.step === 'health' && state.phase === 'failed')) return stay(state);
      const model = event.model ?? state.model;
      if (model === undefined) return stay(state);
      return {
        state: { step: 'health', model, phase: 'running', candidates: state.candidates },
        effects: [{ type: 'health-check', model }],
      };
    }
    case 'back-to-goals':
      if (state.step !== 'discord') return stay(state);
      // The saved goal goes too, or the next launch would reopen the Discord steps.
      return { state: { step: 'goals' }, effects: [{ type: 'save-onboarding', clearGoal: true }] };
    case 'discord-done':
      if (state.step !== 'discord') return stay(state);
      return {
        state: { step: 'done' },
        effects: [{ type: 'save-onboarding', status: 'done', goal: 'discord', complete: [STEP_GOAL] }],
      };
    case 'restart':
      return isChoosing(state) ? DETECT : stay(state);
  }
}

/**
 * Settings with `candidate` as the everyday model. The runtime it was found on becomes a provider when it is not
 * one yet, and a provider that was switched off is switched on: it would leave the chosen model unusable. Null
 * when no provider can be made for it.
 */
export function withCandidate(settings: Settings, candidate: Candidate): { settings: Settings; model: ModelRef } | null {
  let providers = settings.providers;
  let id = candidate.providerId;
  if (id === undefined && candidate.runtime !== undefined) {
    const rt = candidate.runtime;
    id = providers.find((p) => sameEndpoint(p.baseUrl, rt.openaiBaseUrl))?.id;
    if (id === undefined) {
      try {
        const added = providerFromDetected(
          rt,
          providers.map((p) => p.id),
          { plain: settings.ui.simpleMode, existingLabels: providers.map((p) => p.label) },
        );
        providers = [...providers, added];
        id = added.id;
      } catch {
        return null;
      }
    }
  }
  if (id === undefined) return null;
  const model = `${id}/${candidate.modelId}`;
  return { settings: { ...settings, providers: providers.map((p) => (p.id === id && !p.enabled ? { ...p, enabled: true } : p)), roles: { ...settings.roles, main: model } }, model };
}

/** Settings with every job that used `from` now using `to`. Bots that named the model keep it: that was the owner's own choice. */
export function withModelSwitched(settings: Settings, from: ModelRef, to: ModelRef): Settings {
  const roles = { ...settings.roles };
  for (const role of ['main', 'planner', 'fast', 'vision'] as const) if (roles[role] === from) roles[role] = to;
  return { ...settings, roles };
}

/** The settings-side view of a provider, for candidatesFromProvider. */
export function providerSummary(p: ProviderConfig): { id: string; label: string; location: ProviderLocation } {
  return { id: p.id, label: p.label, location: providerLocation(p) };
}
