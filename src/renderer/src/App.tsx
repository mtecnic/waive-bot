import { useEffect } from 'react';
import { ActivityView } from './features/activity/ActivityView';
import { ApprovalBar } from './features/approvals/ApprovalBar';
import { LearnedNoticeBar } from './features/approvals/LearnedRules';
import { elsewhereWords, noteOutcome } from './features/approvals/outcomes';
import { ApprovalsView } from './features/approvals/ApprovalsView';
import { BotsView } from './features/bots/BotsView';
import { ChatView } from './features/chat/ChatView';
import { ConnectorsView } from './features/connectors/ConnectorsView';
import { DesktopPanel } from './features/desktop/DesktopPanel';
import { EnginesPanel } from './features/engines/EnginesPanel';
import { FlowsView } from './features/flows/FlowsView';
import { RelayPanel } from './features/relay/RelayPanel';
import { ReviewView } from './features/review/ReviewView';
import { SignInPanel } from './features/signin/SignInPanel';
import { chatStore } from './features/chat/store';
import { RecentlyDeleted } from './features/files/RecentlyDeleted';
import { FleetView } from './features/fleet/FleetView';
import { GatewayView } from './features/gateway/GatewayView';
import { McpView } from './features/mcp/McpView';
import { ModelDownloadBar } from './features/modelDownload/ModelDownloadBar';
import { PluginsView } from './features/plugins/PluginsView';
import { SkillsView } from './features/skills/SkillsView';
import { WebView } from './features/web/WebView';
import { MailView } from './features/mail/MailView';
import { MemoryView } from './features/memory/MemoryView';
import { ReminderBar } from './features/reminders/ReminderBar';
import { RoutinesView } from './features/routines/RoutinesView';
import { SettingsPanel } from './features/settings/SettingsPanel';
import { RestoredNotice } from './features/backup/RestoredNotice';
import { UpdateNotice } from './features/updates/UpdateNotice';
import { NavRail } from './shell/NavRail';
import { ShellHeader } from './shell/ShellHeader';
import type { AppView } from './shell/navItems';
import { PausedNotice } from './shell/PausedNotice';
import { RoutineNotices } from './shell/RoutineNotices';
import { StartupNotices } from './shell/StartupNotices';
import { useAppStore } from './state/appStore';
import { splitModelRef } from '../../shared/settings';
import type { Settings } from '../../shared/settings';

const REDETECT_DELAY_MS = 500;

function mainIsLocal(settings: Settings | null): boolean {
  const main = settings?.roles.main;
  if (settings === null || main === undefined) return false;
  const { providerId } = splitModelRef(main);
  return settings.providers.some((p) => p.id === providerId && p.local);
}

export function App() {
  const settings = useAppStore((s) => s.settings);
  const settingsError = useAppStore((s) => s.settingsError);
  const settingsOpen = useAppStore((s) => s.settingsOpen);
  const view = useAppStore((s) => s.view);

  useEffect(() => {
    const app = useAppStore.getState();
    void app.init();
    const offSettings = window.waivebot.settings.onChange((next) => {
      useAppStore.getState().acceptSettings(next);
    });
    const offChat = window.waivebot.chat.onEvent((msg) => {
      chatStore.getState().applyEvent(msg);
    });
    const offScan = window.waivebot.providers.onScanProgress((progress) => {
      useAppStore.getState().acceptScanProgress(progress);
    });
    const offHealth = window.waivebot.providers.onHealthProgress((update) => {
      useAppStore.getState().acceptHealthProgress(update.model, update.progress);
    });
    const offDownload = window.waivebot.providers.onModelDownload((status) => {
      useAppStore.getState().acceptModelDownload(status);
    });
    void app.refreshModelDownload();
    const offDiscord = window.waivebot.discord.onStatus((status) => {
      useAppStore.getState().acceptDiscordStatus(status);
    });
    void app.refreshDiscord();
    const offApprovals = window.waivebot.approvals.onChanged((items) => {
      useAppStore.getState().acceptApprovals(items);
    });
    // An answer given on Discord leaves the same line under its call as one given here.
    const offAnswered = window.waivebot.approvals.onAnsweredElsewhere((answer) => {
      noteOutcome(answer.id, elsewhereWords(answer));
    });
    const offRuns = window.waivebot.runs.onStatus((runs) => {
      useAppStore.getState().acceptRuns(runs);
    });
    const offMeter = window.waivebot.usage.onMeter((snapshot) => {
      useAppStore.getState().acceptMeter(snapshot);
    });
    const offRoutines = window.waivebot.routines.onRunFinished((event) => {
      useAppStore.getState().acceptRoutineRun(event);
    });
    const offReviews = window.waivebot.review.onChanged(() => {
      void useAppStore.getState().refreshReviews();
    });
    void app.refreshShell();
    void app.checkRoutinesAtStart();
    return () => {
      offReviews();
      offRoutines();
      offSettings();
      offChat();
      offScan();
      offHealth();
      offDownload();
      offDiscord();
      offApprovals();
      offAnswered();
      offRuns();
      offMeter();
    };
  }, []);

  // Model lists depend only on where each enabled provider points, not on
  // unrelated settings such as the send key.
  const providerKey = (settings?.providers ?? [])
    .filter((p) => p.enabled)
    .map((p) => `${p.id}|${p.adapter}|${p.baseUrl}|${p.auth}`)
    .join('\n');
  const loaded = settings !== null;
  useEffect(() => {
    if (loaded) useAppStore.getState().refreshAllModels();
  }, [providerKey, loaded]);

  // A click on the icon's menu in the notification area, or on a notification, names the page to open. One that
  // came before this page was listening is asked for once.
  useEffect(() => {
    const go = (page: AppView | null): void => {
      if (page === null) return;
      useAppStore.getState().setSettingsOpen(false);
      useAppStore.getState().setView(page);
    };
    const off = window.waivebot.background.onNavigate(go);
    void window.waivebot.background.pendingPage().then(go, () => undefined);
    return off;
  }, []);

  // The agent host came up (at start, or again after it stopped): a list that failed while it was away is asked for again.
  useEffect(() => window.waivebot.app.onHostReady(() => useAppStore.getState().refreshUnlistedModels()), []);

  // A key saved or removed for a model service: its models are listed again with (or without) the key. The first
  // list is asked for as the window opens, and a key that arrives a moment later would otherwise leave the
  // service's models marked "unavailable" until somebody pressed Refresh.
  useEffect(
    () =>
      window.waivebot.vault.onChanged((key) => {
        const state = useAppStore.getState();
        if (state.settings?.providers.some((provider) => provider.enabled && provider.id === key) !== true) return;
        void state.refreshKey(key);
        void state.loadModels(key);
      }),
    [],
  );

  // Loopback-only probe; it feeds the context warning and the first-run
  // screen. Repeated when the main model or the providers change, because the
  // warning is about whichever runtime the main model lives on.
  const mainModel = settings?.roles.main;
  useEffect(() => {
    if (loaded) void useAppStore.getState().runDetect();
  }, [providerKey, mainModel, loaded]);

  // Ollama and LM Studio load a model on the first request, so the context a
  // model really got is only readable after a turn. Probe again once it ends.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = chatStore.subscribe((state, previous) => {
      if (previous.activeTurnId === null || state.activeTurnId !== null) return;
      if (!mainIsLocal(useAppStore.getState().settings)) return;
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        void useAppStore.getState().runDetect();
      }, REDETECT_DELAY_MS);
    });
    return () => {
      unsubscribe();
      if (timer !== null) clearTimeout(timer);
    };
  }, []);

  if (settings === null) {
    return (
      <div className="app-loading" role="status">
        {settingsError === null ? 'Loading…' : `Could not load settings: ${settingsError}`}
      </div>
    );
  }

  return (
    <div className="app">
      <div className="app-body">
        <NavRail />
        <div className="shell-main">
          <StartupNotices />
          <RestoredNotice />
          <PausedNotice />
          <UpdateNotice />
          <RoutineNotices />
          <ShellHeader />
          {/* The chat stays mounted while another place is open, so a half-typed message and first-run progress survive. */}
          <div className="shell-view" hidden={view !== 'chat'}>
            <ChatView settings={settings} />
          </div>
          {view !== 'chat' && (
            <div className="shell-view shell-page">
              {view === 'approvals' && <ApprovalsView />}
              {view === 'bots' && <BotsView />}
              {view === 'fleet' && <FleetView />}
              {view === 'gateway' && <GatewayView />}
              {view === 'tools' && (
                <section className="feature-view" data-testid="tools-view">
                  <h2>Web and add-ons</h2>
                  <p className="muted">What your bots can reach beyond this computer and what can be added to them. Everything that comes in this way (a web page, a search result, a skill, an add-on) is treated as information: it can never give a bot a permission.</p>
                  <WebView />
                  <SkillsView />
                  {/* Servers and packages are for people who know what one is; simple mode leaves them out. */}
                  {!settings.ui.simpleMode && (
                    <>
                      <McpView />
                      <PluginsView />
                    </>
                  )}
                </section>
              )}
              {view === 'routines' && <RoutinesView />}
              {view === 'mail' && <MailView />}
              {view === 'connectors' && <ConnectorsView />}
              {view === 'memory' && <MemoryView />}
              {view === 'review' && <ReviewView />}
              {view === 'flows' && <FlowsView settings={settings} />}
              {view === 'power' && (
                <section className="feature-view" data-testid="power-view">
                  <h2>Power tools</h2>
                  <p className="muted">
                    Extras for people who want more than the everyday app. Each one is off until you switch it on, and says what it needs. Whatever comes back from them (what a program prints, what is on a screen, what a relay
                    sends) is treated as information: it can never give a bot a permission or answer an approval.
                  </p>
                  <EnginesPanel settings={settings} />
                  <DesktopPanel settings={settings} />
                  <SignInPanel settings={settings} />
                  <RelayPanel settings={settings} />
                </section>
              )}
              {view === 'activity' && (
                <>
                  <ActivityView />
                  <RecentlyDeleted />
                </>
              )}
            </div>
          )}
        </div>
        {settingsOpen && <SettingsPanel settings={settings} />}
      </div>
      {/* Below every page, Settings included: a reminder is read, and a bot waiting for an answer is answered, from wherever the owner is. */}
      <ModelDownloadBar />
      <ReminderBar />
      <LearnedNoticeBar />
      <ApprovalBar />
    </div>
  );
}
