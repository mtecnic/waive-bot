import { create } from 'zustand';
import type { ApprovalItem } from '../../../shared/approvals';
import type { MeterSnapshot } from '../../../shared/budgets';
import type { DiscordStatus } from '../../../shared/discord';
import { meaningEnded } from '../../../shared/meaning';
import type { MeaningEnded } from '../../../shared/meaning';
import type { DetectedRuntime, HealthProgress, HealthReport, ModelInfo, ScanProgress, SystemInfo } from '../../../shared/models';
import type { ModelDownloadStatus } from '../../../shared/modelOffers';
import type { ReviewSummary } from '../../../shared/review';
import { isLoopbackUrl } from '../../../shared/url';
import type { AppView } from '../shell/navItems';
import type { RunSummary } from '../../../shared/runs';
import type { ModelRef, Onboarding, Settings } from '../../../shared/settings';
import { errorText } from '../features/chat/errorMessages';
import { createModelListRetry } from './modelListRetry';
import { recordedAt, routineNotice } from '../features/routines/schedule';
import type { RoutineNotice } from '../features/routines/schedule';
import type { RoutineRun } from '../../../shared/routines';

export interface ModelListState {
  status: 'loading' | 'ready' | 'error';
  models: ModelInfo[];
  error?: string;
}

export interface DetectState {
  status: 'idle' | 'loading' | 'ready' | 'error';
  runtimes: DetectedRuntime[];
  error?: string;
}

/** A network scan the user started. `runtimes` keeps the last results while a new scan runs. */
export interface ScanState {
  status: 'idle' | 'scanning' | 'ready' | 'error';
  progress: ScanProgress | null;
  runtimes: DetectedRuntime[];
  error?: string;
}

export interface HealthState {
  status: 'checking' | 'ready' | 'error';
  /** Present when status is 'ready'; kept from the previous run while 'checking'. */
  report?: HealthReport;
  error?: string;
  /** While 'checking': where the check is, as the host last said. */
  progress?: HealthProgress;
}

export type SettingsFocus = 'runtimes' | 'add-provider' | 'model-download' | null;

/** The places that show a model download in full. While one of them is on screen, the line below every page is not needed. */
export type DownloadPlace = 'guide' | 'settings' | 'memory';

/** The app's main places, one per entry of the left rail. */
export type { AppView };
/** The tabs of the Mail page, named here so other pages can ask for one. */
export type MailTabName = 'mailboxes' | 'messages' | 'drafts' | 'access' | 'rules';

export interface AppState {
  settings: Settings | null;
  /** Why finding by meaning was switched off by a change of its service, until a model is chosen again or the page is loaded anew. */
  meaningEnded: MeaningEnded | null;
  /** Set when settings could not be loaded or saved. */
  settingsError: string | null;
  /** null until the vault has answered. */
  vaultAvailable: boolean | null;
  detect: DetectState;
  /** Keyed by provider id. */
  models: Record<string, ModelListState>;
  /**
   * Whether a usable key is stored, by provider id; absent until asked. Kept
   * here rather than in each row so that a key saved from one place (the Add
   * provider form) shows up in another (the provider's row).
   */
  keys: Record<string, boolean>;
  scan: ScanState;
  /** The model Ollama is downloading for the owner, or how the last download ended; as last pushed by the agent host. */
  modelDownload: ModelDownloadStatus;
  /** The download (`run`) whose end the owner has dealt with: nothing more is said about it. */
  modelDownloadSeen: string | null;
  /** Which places show the download in full right now. */
  downloadShown: Record<DownloadPlace, boolean>;
  /** Latest health check per model, keyed by ModelRef ("providerId/modelId"). */
  health: Record<string, HealthState>;
  /** null until asked for. */
  systemInfo: SystemInfo | null;
  /** null until the first answer from the agent host. */
  discord: DiscordStatus | null;
  settingsOpen: boolean;
  /** Section the settings panel should bring into view when it opens. */
  settingsFocus: SettingsFocus;
  /** Which place of the left rail is open. */
  view: AppView;
  /** The tab the Mail page should show when it next opens; the page clears it once it has. */
  mailTabWanted: MailTabName | null;
  /** Requests waiting for the user's answer, as last pushed by the main process. */
  approvals: ApprovalItem[];
  /** Work in flight, as last pushed by the agent host. */
  runs: RunSummary[];
  /** Latest token and cost figures; null until a run has spent something. */
  meter: MeterSnapshot | null;
  /** Things to tell the user once after start-up. */
  startupNotices: string[];
  /** Changes bots made in a separate copy of their folder that wait for a yes or no per file. */
  reviews: ReviewSummary[];
  /** Scheduled runs that ended (or were missed) and that the owner has not looked at yet. Newest last. */
  routineNotices: RoutineNotice[];
  /** How many of those there have been since the Scheduled tasks page was last open. */
  routinesUnseen: number;

  init(): Promise<void>;
  saveSettings(next: Settings): Promise<boolean>;
  /** Applies settings pushed from the main process. */
  acceptSettings(next: Settings): void;
  runDetect(): Promise<void>;
  /** Forgets the servers found by earlier network looks. False when that failed. */
  forgetScan(): Promise<boolean>;
  loadModels(providerId: string): Promise<void>;
  refreshAllModels(): void;
  /** Lists again the enabled providers that have no models to show (a failed or empty list). For when the agent host comes up. */
  refreshUnlistedModels(): void;
  /** Asks the vault whether `providerId` has a key and records the answer. */
  refreshKey(providerId: string): Promise<void>;
  setSettingsOpen(open: boolean, focus?: SettingsFocus): void;
  /** Merges `patch` into settings.onboarding and saves. False when there are no settings yet or the save failed. */
  updateOnboarding(patch: Partial<Onboarding>): Promise<boolean>;
  /** Scans the local network. Only call from a user action. */
  runNetworkScan(): Promise<void>;
  /** Applies a progress update pushed from the agent host. */
  acceptScanProgress(progress: ScanProgress): void;
  /** Asks once how the model download stands: one may be running from before this page was loaded. */
  refreshModelDownload(): Promise<void>;
  /** Applies a status pushed from the agent host. A finished download is looked for on this PC, and its provider's list is read again. */
  acceptModelDownload(status: ModelDownloadStatus): void;
  /** The owner has seen how it ended, or has gone on from there. */
  dismissModelDownload(): void;
  setDownloadShown(place: DownloadPlace, shown: boolean): void;
  /** Where a running model check is. Ignored for a model that is not being checked. */
  acceptHealthProgress(model: ModelRef, progress: HealthProgress): void;
  /** Stops a model check that is still waiting. The check then ends with a report that says it was stopped. */
  cancelHealthCheck(model: ModelRef): Promise<void>;
  /** Runs the health check for `model` and records the result under health[model]. */
  runHealthCheck(model: ModelRef): Promise<HealthReport | null>;
  loadSystemInfo(): Promise<void>;
  refreshDiscord(): Promise<void>;
  /** Applies a status pushed from the agent host, or returned by a discord call. */
  acceptDiscordStatus(status: DiscordStatus): void;
  setView(view: AppView): void;
  /** Opens the Mail page on one of its tabs (for "Open Drafts" from elsewhere). */
  openMail(tab: MailTabName): void;
  acceptApprovals(items: ApprovalItem[]): void;
  acceptRuns(runs: RunSummary[]): void;
  acceptMeter(snapshot: MeterSnapshot): void;
  /** Asks once for what the shell shows: waiting approvals, running work and start-up notices. */
  refreshShell(): Promise<void>;
  /** Reads the list of waiting reviews again; called at start-up and whenever the host says it changed. */
  refreshReviews(): Promise<void>;
  dismissStartupNotices(): void;
  /** A scheduled run ended. Quiet check-ins with nothing to report never arrive here: the scheduler does not announce them. */
  acceptRoutineRun(event: { run: RoutineRun; routineName: string }): void;
  /** Once after start-up: runs that were missed or cut off while the app was closed. Their announcement was sent before any window listened. */
  checkRoutinesAtStart(): Promise<void>;
  dismissRoutineNotices(): void;
}

/** The banner lists the newest few; the page has them all. */
const MAX_ROUTINE_NOTICES = 3;
/** The agent host starts (and records missed runs) a little before the window finishes loading. */
const START_GRACE_MS = 120_000;

// Later requests for the same provider supersede earlier ones still in flight.
const keyRequestSeq = new Map<string, number>();
let detectSeq = 0;
/**
 * Servers remembered from an earlier network look, asked once per launch.
 * The agent host decides which of them may be contacted on the network this
 * PC is on; the page only keeps the answer so every detect can include it.
 */
let remembered: Promise<DetectedRuntime[]> | null = null;

function rememberedRuntimes(): Promise<DetectedRuntime[]> {
  remembered ??= window.waivebot.providers.revalidate().catch(() => []);
  return remembered;
}

/** For tests: the next detect asks the host again. */
export function resetRememberedRuntimes(): void {
  remembered = null;
}
let scanSeq = 0;

/** New settings, however they come. The main process may have taken the choice for "Find by meaning" away with them: the page keeps why. */
function withSettings(state: AppState, next: Settings): Pick<AppState, 'settings' | 'meaningEnded'> {
  if (next.roles.memory !== undefined) return { settings: next, meaningEnded: null };
  return { settings: next, meaningEnded: (state.settings === null ? null : meaningEnded(state.settings, next)) ?? state.meaningEnded };
}
const healthRequestSeq = new Map<string, number>();

export const useAppStore = create<AppState>()((set, get) => ({
  settings: null,
  meaningEnded: null,
  settingsError: null,
  vaultAvailable: null,
  detect: { status: 'idle', runtimes: [] },
  models: {},
  keys: {},
  scan: { status: 'idle', progress: null, runtimes: [] },
  modelDownload: { state: 'none' },
  modelDownloadSeen: null,
  downloadShown: { guide: false, settings: false, memory: false },
  health: {},
  systemInfo: null,
  discord: null,
  settingsOpen: false,
  settingsFocus: null,
  view: 'chat',
  mailTabWanted: null,
  approvals: [],
  runs: [],
  meter: null,
  startupNotices: [],
  reviews: [],
  routineNotices: [],
  routinesUnseen: 0,

  async init() {
    try {
      const settings = await window.waivebot.settings.get();
      set({ settings, settingsError: null });
    } catch (error) {
      set({ settingsError: errorText(error) });
    }
    try {
      set({ vaultAvailable: await window.waivebot.vault.available() });
    } catch {
      // Unknown is treated as unavailable so no key field invites input that would be refused.
      set({ vaultAvailable: false });
    }
  },

  async saveSettings(next) {
    try {
      // The copy this page holds goes along as the starting point, so that only what was changed here is saved.
      // That copy can be a moment behind the app's own (a mailbox it has just added, say); sent whole, it used
      // to take such a change away again.
      const base = get().settings;
      const saved = await (base === null ? window.waivebot.settings.set(next) : window.waivebot.settings.set(next, base));
      set((s) => ({ ...withSettings(s, saved), settingsError: null }));
      return true;
    } catch (error) {
      set({ settingsError: errorText(error) });
      return false;
    }
  },

  acceptSettings(next) {
    set((s) => withSettings(s, next));
  },

  async runDetect() {
    const seq = ++detectSeq;
    set((s) => ({ detect: { status: 'loading', runtimes: s.detect.runtimes } }));
    try {
      const [here, known] = await Promise.all([window.waivebot.providers.detect(), rememberedRuntimes()]);
      const seen = new Set(here.map((rt) => rt.rootUrl));
      const runtimes = [...here, ...known.filter((rt) => !seen.has(rt.rootUrl))];
      if (seq === detectSeq) set({ detect: { status: 'ready', runtimes } });
    } catch (error) {
      if (seq === detectSeq) set({ detect: { status: 'error', runtimes: [], error: errorText(error) } });
    }
  },

  async forgetScan() {
    try {
      await window.waivebot.providers.forgetScan();
    } catch {
      return false;
    }
    remembered = Promise.resolve([]);
    set((s) => ({ scan: { status: 'idle', progress: null, runtimes: [] }, detect: s.detect }));
    await get().runDetect();
    return true;
  },

  loadModels(providerId) {
    // A failed or empty answer is asked for again a few times by itself (see modelListRetry.ts).
    return modelLists.load(providerId);
  },

  refreshUnlistedModels() {
    const enabled = (get().settings?.providers ?? []).filter((p) => p.enabled);
    for (const provider of enabled) {
      const list = get().models[provider.id];
      // A list that is there is left alone; so is one being asked for right now, and one never asked for yet
      // (the window is still opening and asks for it itself).
      if (list === undefined || list.status === 'loading' || (list.status === 'ready' && list.models.length > 0)) continue;
      void get().loadModels(provider.id);
    }
  },

  refreshAllModels() {
    const enabled = (get().settings?.providers ?? []).filter((p) => p.enabled);
    const ids = new Set(enabled.map((p) => p.id));
    // Lists for removed or disabled providers would otherwise linger in the picker.
    for (const id of Object.keys(get().models)) if (!ids.has(id)) modelLists.cancel(id);
    set((s) => ({
      models: Object.fromEntries(Object.entries(s.models).filter(([id]) => ids.has(id))),
    }));
    for (const provider of enabled) void get().loadModels(provider.id);
  },

  async refreshKey(providerId) {
    const seq = (keyRequestSeq.get(providerId) ?? 0) + 1;
    keyRequestSeq.set(providerId, seq);
    let has = false;
    try {
      has = await window.waivebot.vault.hasSecret(providerId);
    } catch {
      // Unknown is shown as "no key": the field then invites entering one.
    }
    // An answer that was overtaken by a newer question is stale.
    if (keyRequestSeq.get(providerId) === seq) set((s) => ({ keys: { ...s.keys, [providerId]: has } }));
  },

  setSettingsOpen(open, focus = null) {
    set({ settingsOpen: open, settingsFocus: open ? focus : null });
  },

  async updateOnboarding(patch) {
    // Read at call time: a step may finish while an earlier save is still in flight.
    const current = get().settings;
    if (current === null) return false;
    return get().saveSettings({ ...current, onboarding: { ...current.onboarding, ...patch } });
  },

  async runNetworkScan() {
    const seq = ++scanSeq;
    set((s) => ({ scan: { status: 'scanning', progress: null, runtimes: s.scan.runtimes } }));
    try {
      const runtimes = await window.waivebot.providers.scanNetwork();
      // The host now remembers these instead of the earlier list.
      remembered = null;
      if (seq === scanSeq) set((s) => ({ scan: { status: 'ready', progress: s.scan.progress, runtimes } }));
    } catch (error) {
      if (seq === scanSeq) set({ scan: { status: 'error', progress: null, runtimes: [], error: errorText(error) } });
    }
  },

  acceptScanProgress(progress) {
    // Progress that arrives after the result (or with no scan running) is stale.
    set((s) => (s.scan.status === 'scanning' ? { scan: { ...s.scan, progress } } : s));
  },

  async refreshModelDownload() {
    const before = get().modelDownload;
    const status = await window.waivebot.providers.modelDownload().catch(() => null);
    // A status that was pushed meanwhile is newer than this answer.
    if (status !== null && get().modelDownload === before) get().acceptModelDownload(status);
  },

  acceptModelDownload(status) {
    set({ modelDownload: status });
    if (status.state !== 'done') return;
    void get().runDetect();
    for (const provider of get().settings?.providers ?? []) {
      if (provider.enabled && provider.local && isLoopbackUrl(provider.baseUrl)) void get().loadModels(provider.id);
    }
  },

  dismissModelDownload() {
    set((s) => (s.modelDownload.state === 'none' ? s : { modelDownloadSeen: s.modelDownload.run }));
  },

  setDownloadShown(place, shown) {
    set((s) => (s.downloadShown[place] === shown ? s : { downloadShown: { ...s.downloadShown, [place]: shown } }));
  },

  acceptHealthProgress(model, progress) {
    set((s) => {
      const current = s.health[model];
      return current?.status === 'checking' ? { health: { ...s.health, [model]: { ...current, progress } } } : s;
    });
  },

  async cancelHealthCheck(model) {
    await window.waivebot.providers.cancelHealthCheck(model).catch(() => undefined);
  },

  async runHealthCheck(model) {
    const seq = (healthRequestSeq.get(model) ?? 0) + 1;
    healthRequestSeq.set(model, seq);
    const isCurrent = (): boolean => healthRequestSeq.get(model) === seq;
    set((s) => {
      const previous = s.health[model]?.report;
      const next: HealthState = previous === undefined ? { status: 'checking' } : { status: 'checking', report: previous };
      return { health: { ...s.health, [model]: next } };
    });
    try {
      const report = await window.waivebot.providers.healthCheck(model);
      if (isCurrent()) set((s) => ({ health: { ...s.health, [model]: { status: 'ready', report } } }));
      return report;
    } catch (error) {
      if (isCurrent()) set((s) => ({ health: { ...s.health, [model]: { status: 'error', error: errorText(error) } } }));
      return null;
    }
  },

  async loadSystemInfo() {
    try {
      set({ systemInfo: await window.waivebot.app.systemInfo() });
    } catch {
      // Hardware advice is optional; without it the guide simply gives none.
    }
  },

  async refreshDiscord() {
    try {
      set({ discord: await window.waivebot.discord.status() });
    } catch {
      // The pushed status will fill this in once the agent host is up.
    }
  },

  acceptDiscordStatus(status) {
    set({ discord: status });
  },

  openMail(tab) {
    set({ view: 'mail', mailTabWanted: tab });
  },

  setView(view) {
    // Opening the page is looking at them: its history shows every run.
    set(view === 'routines' ? { view, routineNotices: [], routinesUnseen: 0 } : { view });
  },

  acceptApprovals(items) {
    set({ approvals: items });
  },

  acceptRuns(runs) {
    set({ runs });
  },

  acceptMeter(snapshot) {
    set({ meter: snapshot });
  },

  async refreshShell() {
    // Each is independent: one failing must not hide the others. Pushed updates fill in whatever is missed.
    await Promise.all([
      window.waivebot.approvals.list().then(
        (approvals) => set({ approvals }),
        () => undefined,
      ),
      window.waivebot.runs.list().then(
        (runs) => set({ runs }),
        () => undefined,
      ),
      window.waivebot.app.startupNotices().then(
        (startupNotices) => set({ startupNotices }),
        () => undefined,
      ),
      get().refreshReviews(),
    ]);
  },

  async refreshReviews() {
    try {
      set({ reviews: await window.waivebot.review.list() });
    } catch {
      // The pushed change notice asks again once the agent host is up.
    }
  },

  dismissStartupNotices() {
    set({ startupNotices: [] });
  },

  acceptRoutineRun({ run, routineName }) {
    // While the page is open the run shows up in its history; a banner above it would say the same thing twice.
    // A reminder that came due has a bar of its own.
    if (get().view === 'routines' || run.status === 'running' || run.reminder !== undefined) return;
    const current = get().routineNotices;
    if (current.some((notice) => notice.id === run.id)) return;
    set({ routineNotices: [...current, routineNotice(routineName, run)].slice(-MAX_ROUTINE_NOTICES), routinesUnseen: get().routinesUnseen + 1 });
  },

  async checkRoutinesAtStart() {
    try {
      const routines = await window.waivebot.routines.list();
      // Only what this start of the app recorded: an older missed run was shown when it happened.
      const since = performance.timeOrigin - START_GRACE_MS;
      for (const routine of routines) {
        // Of a reminder whose time passed while the app was closed, the newest is told late.
        if (routine.remind !== undefined) continue;
        const runs = await window.waivebot.routines.history(routine.id, 10);
        const newest = runs.find((run) => (run.status === 'missed' || run.status === 'stale') && recordedAt(run) >= since);
        if (newest !== undefined) get().acceptRoutineRun({ run: newest, routineName: routine.name });
      }
    } catch {
      // The Scheduled tasks page still shows them.
    }
  },

  dismissRoutineNotices() {
    set({ routineNotices: [] });
  },
}));

/** One asker for all model lists. A provider's earlier list stays on show while it is asked again. */
const modelLists = createModelListRetry<ModelInfo>({
  list: (providerId) => window.waivebot.providers.listModels(providerId),
  show: (providerId, outcome) =>
    useAppStore.setState((s) => {
      // Gone from the settings in the meantime: nothing is put back for it.
      if (outcome.status !== 'loading' && s.models[providerId] === undefined) return {};
      const next: ModelListState =
        outcome.status === 'loading'
          ? { status: 'loading', models: s.models[providerId]?.models ?? [] }
          : outcome.status === 'ready'
            ? { status: 'ready', models: outcome.models }
            : { status: 'error', models: [], error: errorText(outcome.error) };
      return { models: { ...s.models, [providerId]: next } };
    }),
  setTimer: (run, ms) => setTimeout(run, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
});
