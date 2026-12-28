import { useEffect, useMemo, useState } from 'react';
import { BotCredentialRef, BotDefinition, DEFAULT_BOT_ID } from '../../../../shared/bots';
import type { BudgetLimits, BudgetLimitsPatch } from '../../../../shared/budgets';
import { DELEGATE_TASKS_TOOL, leadBotOf, markLead } from '../../../../shared/goals';
import type { NetworkPolicy, PermissionPreset } from '../../../../shared/sandbox';
import type { Settings } from '../../../../shared/settings';
import type { BotFolderInfo } from '../../../../shared/syncedFolders';
import type { Routine } from '../../../../shared/routines';
import { useAppStore } from '../../state/appStore';
import { chatStore } from '../chat/store';
import { LimitsEditor } from '../meters/LimitsEditor';
import {
  badSitesMessage,
  credentialNameFor,
  credentialSiteFor,
  LEAD_COPY,
  MEMORY_COPY,
  needsTrustConfirmation,
  newBotDraft,
  parseSites,
  savedBotId,
  PRESET_COPY,
  PRESET_ORDER,
  LEVEL_NOT_SAVED,
  levelUnchangedYet,
  syncedFolderNote,
  TOOL_COPY,
  toggleToolName,
  toolsListedFor,
  toolWarning,
  TRUST_CONFIRM_COPY,
  withoutBot,
  withTrustConfirmed,
} from './botCopy';
import type { ConfirmedLevel } from './botCopy';
import { WorkflowGallery } from '../workflows/WorkflowGallery';
import { PersonaHelper } from './PersonaHelper';
import { BotReviewToggle } from '../review/BotReviewToggle';
import { RiskyCombination } from '../safety/RiskyCombination';
import { BotSkills } from '../skills/BotSkills';
import './bots.css';

type OwnLimitKey = 'perTaskCostUsd' | 'perDayCostUsd' | 'perTaskTokens' | 'perDayTokens' | 'stepBudget';

const OWN_LIMITS: { key: OwnLimitKey; label: string }[] = [
  { key: 'perTaskCostUsd', label: 'Most to spend on one task (US dollars)' },
  { key: 'perDayCostUsd', label: 'Most this bot may spend in a day (US dollars)' },
  { key: 'perTaskTokens', label: 'Most tokens for one task' },
  { key: 'perDayTokens', label: 'Most tokens this bot may use in a day' },
  { key: 'stepBudget', label: 'Steps in one go' },
];

function Credentials({ bot, saved, settings }: { bot: BotDefinition; saved: boolean; settings: Settings }) {
  const saveSettings = useAppStore((s) => s.saveSettings);
  const [name, setName] = useState('');
  const [origin, setOrigin] = useState('');
  const [value, setValue] = useState('');
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const stored = settings.bots.find((b) => b.id === bot.id)?.credentials ?? [];

  const writeList = (credentials: BotDefinition['credentials']): Promise<boolean> =>
    saveSettings({ ...settings, bots: settings.bots.map((b) => (b.id === bot.id ? { ...b, credentials } : b)) });

  const add = async (): Promise<void> => {
    // Each field is judged on its own, and the message names the one that is wrong.
    const key = credentialNameFor(name);
    if (key === '') {
      setNote({ ok: false, text: 'Give the login a name, for example “Shop login”.' });
      return;
    }
    const site = credentialSiteFor(origin);
    if (!site.ok) {
      setNote({ ok: false, text: site.error });
      return;
    }
    const ref = BotCredentialRef.safeParse({ name: key, origin: site.origin });
    if (!ref.success) {
      setNote({ ok: false, text: 'That site address cannot be used for a login. Write it like https://shop.example.com' });
      return;
    }
    if (value === '') {
      setNote({ ok: false, text: 'Enter the password or key to save.' });
      return;
    }
    setBusy(true);
    try {
      // The value goes straight to the app's protected store. It is not kept on this page and is never shown again.
      await window.waivebot.botSecrets.set(bot.id, ref.data.name, ref.data.origin, value);
      setValue('');
      const ok = await writeList([...stored.filter((c) => c.name !== ref.data.name), ref.data]);
      setNote(ok ? { ok: true, text: 'Saved. It cannot be shown again; to change it, save it again under the same name.' } : { ok: false, text: 'The login was stored but could not be added to this bot. Please try again.' });
      if (ok) {
        setName('');
        setOrigin('');
      }
    } catch {
      setValue('');
      setNote({ ok: false, text: 'The login could not be saved. Nothing was stored.' });
    } finally {
      setBusy(false);
    }
  };

  const remove = async (credentialName: string): Promise<void> => {
    setBusy(true);
    try {
      await window.waivebot.botSecrets.remove(bot.id, credentialName);
      await writeList(stored.filter((c) => c.name !== credentialName));
      setNote({ ok: true, text: 'Removed.' });
    } catch {
      setNote({ ok: false, text: 'The login could not be removed. Please try again.' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <fieldset className="bot-group">
      <legend>Saved logins</legend>
      <p className="muted">
        A password or key this bot may use on one site. It is kept in the app&apos;s protected store, is only ever sent to the site you name here, and is never shown to the
        bot, to other bots or on this page again.
      </p>
      {!saved && <p className="muted">Save this bot first, then add its logins.</p>}
      <ul className="bot-credentials">
        {stored.map((credential) => (
          <li key={credential.name} className="bot-credential-row" data-testid="bot-credential-row">
            <span className="mono">{credential.name}</span>
            <span className="muted">for {credential.origin}</span>
            <span className="bot-credential-saved">Saved</span>
            <button type="button" data-testid="bot-credential-remove" disabled={busy} onClick={() => void remove(credential.name)}>
              Remove
            </button>
          </li>
        ))}
      </ul>
      {saved && (
        <div className="bot-credential-add">
          <label className="bot-field">
            Name
            <input data-testid="bot-credential-name" value={name} maxLength={63} placeholder="for example: Supplier portal" autoComplete="off" onChange={(e) => setName(e.target.value)} />
            <span className="muted" data-testid="bot-credential-name-hint">
              {credentialNameFor(name) !== '' && credentialNameFor(name) !== name ? `Any short name. It will be saved as “${credentialNameFor(name)}”, which is the name the bot uses for it.` : 'Any short name you will recognise.'}
            </span>
          </label>
          <label className="bot-field">
            Site address
            <input data-testid="bot-credential-origin" value={origin} maxLength={2048} placeholder="https://shop.example.com" autoComplete="off" onChange={(e) => setOrigin(e.target.value)} />
            <span className="muted">The site this login is for. It is never sent anywhere else.</span>
          </label>
          <label className="bot-field">
            Password or key
            <input data-testid="bot-credential-value" type="password" value={value} autoComplete="new-password" onChange={(e) => setValue(e.target.value)} />
          </label>
          <button type="button" data-testid="bot-credential-add" disabled={busy} onClick={() => void add()}>
            Save login
          </button>
        </div>
      )}
      {note !== null && (
        <p className={note.ok ? 'bot-ok' : 'bot-error'} data-testid="bot-credential-note" role="status">
          {note.text}
        </p>
      )}
    </fieldset>
  );
}

/** Whether a scheduled task stops when this bot is deleted. A reminder it set does not: no bot is needed to show it. */
const needsBot = (routine: Routine, botId: string): boolean => routine.botId === botId && routine.remind === undefined;

/**
 * The bots: who they are, what each one is for and what it may do. A bot is
 * a description (a role, a model, a list of permissions), saved with the
 * app's settings. Everything typed here is shown as text only.
 */
/** What deleting a bot touches beside the bot itself, for the question that asks for a yes. */
function deleteEffects(tasks: Routine[] | null): string {
  const kept = ' Its conversations stay and can still be read.';
  if (tasks === null || tasks.length === 0) return kept;
  const on = tasks.filter((task) => task.enabled).length;
  const count = tasks.length === 1 ? 'It has 1 scheduled task' : `It has ${tasks.length} scheduled tasks`;
  const effect = on > 0 ? 'which will be switched off' : tasks.length === 1 ? 'which is switched off already' : 'which are switched off already';
  return ` ${count}, ${effect}.${kept}`;
}

export function BotsView() {
  const settings = useAppStore((s) => s.settings);
  const models = useAppStore((s) => s.models);
  const saveSettings = useAppStore((s) => s.saveSettings);
  const setView = useAppStore((s) => s.setView);
  const settingsError = useAppStore((s) => s.settingsError);

  const [selectedId, setSelectedId] = useState<string>(DEFAULT_BOT_ID);
  const [draft, setDraft] = useState<BotDefinition | null>(null);
  const [isNew, setIsNew] = useState(false);
  const [hostsText, setHostsText] = useState('');
  const [ownLimits, setOwnLimits] = useState<Record<OwnLimitKey, string>>({ perTaskCostUsd: '', perDayCostUsd: '', perTaskTokens: '', perDayTokens: '', stepBudget: '' });
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [personaOpen, setPersonaOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  /** The scheduled tasks of the bot about to be deleted; null while that is being looked up or could not be. */
  const [botTasks, setBotTasks] = useState<Routine[] | null>(null);
  /** "Trusted" or "Full auto" was picked for a bot that was never set to it: the question is on screen, nothing is changed yet. */
  const [levelAsked, setLevelAsked] = useState<ConfirmedLevel | null>(null);

  const load = (bot: BotDefinition, fresh: boolean): void => {
    setDraft({ ...bot, tools: [...bot.tools], delegateTo: [...bot.delegateTo] });
    setIsNew(fresh);
    setHostsText(bot.network.mode === 'allowlist' ? bot.network.hosts.join(', ') : '');
    setOwnLimits({
      perTaskCostUsd: bot.limits?.perTaskCostUsd === undefined ? '' : String(bot.limits.perTaskCostUsd),
      perDayCostUsd: bot.limits?.perDayCostUsd === undefined ? '' : String(bot.limits.perDayCostUsd),
      perTaskTokens: bot.limits?.perTaskTokens === undefined ? '' : String(bot.limits.perTaskTokens),
      perDayTokens: bot.limits?.perDayTokens === undefined ? '' : String(bot.limits.perDayTokens),
      stepBudget: bot.limits?.stepBudget === undefined ? '' : String(bot.limits.stepBudget),
    });
    setPersonaOpen(false);
    setConfirmDelete(false);
    setLevelAsked(null);
  };

  // The first time settings arrive, open the default bot.
  const ready = settings !== null;
  useEffect(() => {
    if (!ready || draft !== null) return;
    const first = useAppStore.getState().settings?.bots.find((bot) => bot.id === selectedId) ?? useAppStore.getState().settings?.bots[0];
    if (first !== undefined) {
      setSelectedId(first.id);
      load(first, false);
    }
    // Depends on `ready` only: later changes to settings must not throw away what is being edited.
  }, [ready]);

  const modelOptions = useMemo(() => {
    if (settings === null) return [];
    const options: { ref: string; label: string }[] = [];
    for (const provider of settings.providers) {
      if (!provider.enabled) continue;
      for (const model of models[provider.id]?.models ?? []) options.push({ ref: `${provider.id}/${model.id}`, label: `${provider.label}: ${model.id}` });
    }
    return options;
  }, [settings, models]);

  if (settings === null) {
    return (
      <section className="feature-view" data-testid="bots-view">
        <h2>Bots</h2>
        <p className="muted">Loading…</p>
      </section>
    );
  }

  const patch = (change: Partial<BotDefinition>): void => {
    setDraft((d) => (d === null ? d : { ...d, ...change }));
    setNote(null);
  };

  /**
   * Sets the bot's level in the form. Leaving "Full auto" takes the owner's "I accept this risk" with it: that
   * box exists at Full auto only, and a yes given there is not kept for a later return to it.
   */
  const applyLevel = (level: PermissionPreset, confirmed?: ConfirmedLevel): void => {
    setDraft((d) => {
      if (d === null) return d;
      const { acceptsGateRisk: accepted, ...rest } = d;
      return {
        ...rest,
        preset: level,
        ...(level === 'full' && accepted === true ? { acceptsGateRisk: true } : {}),
        ...(confirmed !== undefined ? { trustConfirmed: withTrustConfirmed(d.trustConfirmed, confirmed) } : {}),
      };
    });
    setLevelAsked(null);
    setNote(null);
  };

  /** The level picker. The two loosest levels are confirmed once per bot before the form takes them. */
  const chooseLevel = (level: PermissionPreset): void => {
    if (draft === null) return;
    if (needsTrustConfirmation(level, draft)) setLevelAsked(level);
    else applyLevel(level);
  };

  const select = (bot: BotDefinition): void => {
    setSelectedId(bot.id);
    load(bot, false);
    setNote(null);
  };

  const startNew = (): void => {
    const bot = newBotDraft('New bot', settings.bots.map((b) => b.id));
    setSelectedId(bot.id);
    load(bot, true);
    setNote(null);
  };

  const save = async (): Promise<void> => {
    if (draft === null) return;
    const limits: BudgetLimitsPatch = {};
    for (const { key } of OWN_LIMITS) {
      const text = ownLimits[key].trim();
      if (text !== '') limits[key] = Number(text);
    }
    const sites = parseSites(hostsText);
    if (draft.network.mode === 'allowlist' && sites.bad.length > 0) {
      // Nothing is saved while an entry cannot be a site: saving it would report "Saved." and block the site the owner meant.
      setNote({ ok: false, text: badSitesMessage(sites.bad) });
      return;
    }
    const network: NetworkPolicy = draft.network.mode === 'allowlist' ? { mode: 'allowlist', hosts: sites.hosts } : draft.network;
    // Logins are saved by their own form; the copy in settings is the truth for them.
    const credentials = settings.bots.find((b) => b.id === draft.id)?.credentials ?? [];
    const { limits: _old, lead: _lead, acceptsGateRisk: _risk, ...rest } = draft;
    const parsed = BotDefinition.safeParse({
      // Written only when it is set, so a bot that is not the lead is stored as it always was.
      ...(draft.lead === true && !draft.chatOnly ? { lead: true } : {}),
      // "I accept this risk" exists at Full auto only; at any other level it is not stored at all.
      ...(draft.acceptsGateRisk === true && draft.preset === 'full' ? { acceptsGateRisk: true } : {}),
      ...rest,
      // A new bot gets its id from the name it has now, not from the placeholder it was opened with.
      id: savedBotId(draft.id, draft.name, isNew, settings.bots.map((b) => b.id)),
      name: draft.name.trim(),
      network,
      credentials,
      delegateTo: draft.delegateTo.filter((id) => id !== draft.id && settings.bots.some((b) => b.id === id)),
      ...(Object.keys(limits).length > 0 ? { limits } : {}),
    });
    if (!parsed.success) {
      const field = String(parsed.error.issues[0]?.path[0] ?? '');
      setNote({
        ok: false,
        text:
          field === 'name'
            ? 'Give the bot a name.'
            : field === 'limits'
              ? "One of this bot's own limits is not a usable number. Use amounts of 0 or more, and at least 1,000 for tokens."
              : field === 'network'
                ? 'One of the site names is too long.'
                : 'Something in this form cannot be saved as it is. Check the fields and try again.',
      });
      return;
    }
    const exists = settings.bots.some((b) => b.id === parsed.data.id);
    const listed = exists ? settings.bots.map((b) => (b.id === parsed.data.id ? parsed.data : b)) : [...settings.bots, parsed.data];
    // Only one bot is the lead: marking this one unmarks whichever was before.
    const bots = parsed.data.lead === true ? markLead(listed, parsed.data.id, true) : listed;
    const ok = await saveSettings({ ...settings, bots });
    if (ok) {
      setSelectedId(parsed.data.id);
      load(parsed.data, false);
      setNote({ ok: true, text: 'Saved.' });
    } else {
      setNote({ ok: false, text: 'The bot could not be saved. Your changes are still here; please try again.' });
    }
  };

  const remove = async (): Promise<void> => {
    if (draft === null || draft.id === DEFAULT_BOT_ID) return;
    if (isNew) {
      const first = settings.bots[0];
      if (first !== undefined) select(first);
      return;
    }
    const deletedId = draft.id;
    // The app's protected store forgets a deleted bot's logins by itself once the bot is gone from settings.
    const ok = await saveSettings({ ...settings, bots: withoutBot(settings.bots, deletedId) });
    if (ok) {
      // Its scheduled tasks have nobody to run them. They are switched off, not deleted: the owner may want
      // to give them to another bot. Left on, each would fail at every run.
      let switchedOff = 0;
      try {
        const tasks = (await window.waivebot.routines.list()).filter((routine) => needsBot(routine, deletedId) && routine.enabled);
        for (const routine of tasks) {
          await window.waivebot.routines.save({ ...routine, enabled: false });
          switchedOff += 1;
        }
      } catch {
        // The Scheduled tasks page says which tasks have no bot.
      }
      const first = settings.bots.find((b) => b.id === DEFAULT_BOT_ID) ?? settings.bots[0];
      if (first !== undefined) select(first);
      setNote({
        ok: true,
        text: `The bot was deleted. Its folder and its memory were left as they are.${switchedOff > 0 ? ` ${switchedOff === 1 ? 'Its scheduled task was' : `Its ${switchedOff} scheduled tasks were`} switched off; you can give ${switchedOff === 1 ? 'it' : 'them'} to another bot under Scheduled tasks.` : ''}`,
      });
    } else {
      setNote({ ok: false, text: 'The bot could not be deleted. Please try again.' });
    }
  };

  const askDelete = (): void => {
    if (draft === null) return;
    setConfirmDelete(true);
    setBotTasks(null);
    const id = draft.id;
    window.waivebot.routines.list().then(
      (list) => setBotTasks(list.filter((routine) => needsBot(routine, id))),
      () => setBotTasks(null),
    );
  };

  const chatWith = (): void => {
    if (draft === null || isNew) return;
    // A new, empty conversation first: a conversation belongs to the bot that started it.
    chatStore.getState().newChat();
    chatStore.getState().setBot(draft.id);
    setView('chat');
  };

  // Where the bot works and whether a sync program holds that folder: asked again whenever the bot or its folder changes.
  const [folderInfo, setFolderInfo] = useState<BotFolderInfo | null>(null);
  const folderBotId = draft?.id;
  const folderChosen = draft?.workspaceRoot;
  useEffect(() => {
    setFolderInfo(null);
    if (folderBotId === undefined || folderBotId === '') return;
    let live = true;
    window.waivebot.app.botFolder({ botId: folderBotId, ...(folderChosen !== undefined ? { workspaceRoot: folderChosen } : {}) }).then(
      (info) => {
        if (live) setFolderInfo(info);
      },
      // A name that is still being typed, or an app that is still starting: nothing is said.
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [folderBotId, folderChosen]);

  const pickWorkspace = async (): Promise<void> => {
    try {
      const folder = await window.waivebot.app.pickFolder('workspace');
      if (folder === null) return;
      setDraft((d) => {
        if (d === null) return d;
        // Choosing one answers the question a restore left open.
        const { folderToChoose: _open, ...rest } = d;
        return { ...rest, workspaceRoot: folder };
      });
      setNote(null);
    } catch {
      setNote({ ok: false, text: 'The folder could not be chosen. Please try again.' });
    }
  };

  const toggleTool = (name: string, on: boolean): void => {
    if (draft === null) return;
    patch({ tools: toggleToolName(draft.tools, name, on) });
  };

  const toggleLead = (on: boolean): void => {
    if (draft === null) return;
    // The lead hands out tasks with a tool of its own; it is ticked and unticked together with this box.
    patch({ lead: on, tools: toggleToolName(draft.tools, DELEGATE_TASKS_TOOL, on) });
  };

  const toggleDelegate = (id: string, on: boolean): void => {
    if (draft === null) return;
    patch({ delegateTo: on ? [...draft.delegateTo.filter((d) => d !== id), id] : draft.delegateTo.filter((d) => d !== id) });
  };

  const others = settings.bots.filter((b) => b.id !== draft?.id);
  const currentLead = leadBotOf(settings.bots);
  // As the agent host reads it: search is offered once a search service is added and switched on.
  const searchReady = settings.search.providers.some((provider) => provider.enabled);
  const modelKnown = draft?.model === undefined || modelOptions.some((o) => o.ref === draft.model);

  return (
    <section className="feature-view bots-view" data-testid="bots-view">
      <h2>Bots</h2>
      <p className="muted">
        A bot is a helper with a job: what it is for, which model it uses, and what it is allowed to do. Start with one and add more when a job deserves its own helper.
      </p>

      {/* Ready-made helpers first: taking one adds a bot to the list below. */}
      <WorkflowGallery />

      <div className="bots-columns">
        <div className="bots-list-pane">
          <ul className="bots-list" aria-label="Your bots">
            {settings.bots.map((bot) => (
              <li key={bot.id}>
                <button
                  type="button"
                  className={bot.id === selectedId && !isNew ? 'bot-row bot-row-open' : 'bot-row'}
                  data-testid="bot-row"
                  data-bot-id={bot.id}
                  aria-current={bot.id === selectedId && !isNew ? 'true' : undefined}
                  onClick={() => select(bot)}
                >
                  <span className="bot-row-name">{bot.name}</span>
                  <span className="muted bot-row-hint">{bot.chatOnly ? 'Talks only' : PRESET_COPY[bot.preset].label}</span>
                </button>
              </li>
            ))}
          </ul>
          <button type="button" data-testid="bot-new" onClick={startNew}>
            Add a bot
          </button>
        </div>

        {draft !== null && (
          <form
            className="bot-editor"
            data-testid="bot-editor"
            data-bot-id={draft.id}
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <label className="bot-field">
              Name
              <input data-testid="bot-name" value={draft.name} maxLength={80} onChange={(e) => patch({ name: e.target.value })} />
            </label>

            <label className="bot-field">
              What this bot is for
              <textarea
                data-testid="bot-prompt"
                rows={5}
                maxLength={20_000}
                placeholder="Describe its job in your own words. For example: You keep our invoices in order. Leave empty for a general assistant."
                value={draft.prompt}
                onChange={(e) => patch({ prompt: e.target.value })}
              />
            </label>

            <label className="bot-field">
              Model
              <select
                data-testid="bot-model"
                value={draft.model ?? ''}
                onChange={(e) => {
                  const { model: _dropped, ...rest } = draft;
                  setDraft(e.target.value === '' ? rest : { ...rest, model: e.target.value });
                  setNote(null);
                }}
              >
                <option value="">The everyday model (chosen in Settings)</option>
                {!modelKnown && draft.model !== undefined && <option value={draft.model}>{draft.model} (not available right now)</option>}
                {modelOptions.map((option) => (
                  <option key={option.ref} value={option.ref}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>

            <fieldset className="bot-group">
              <legend>What it may do</legend>
              <label className="bot-check">
                <input type="checkbox" data-testid="bot-chat-only" checked={draft.chatOnly} onChange={(e) => patch({ chatOnly: e.target.checked })} />
                <span>
                  <strong>Chat only</strong>
                  <span className="muted"> It can talk but cannot touch files, run anything or go online, whatever is ticked below.</span>
                </span>
              </label>
              <div className="bot-tools">
                {toolsListedFor(settings.ui.simpleMode, draft.tools).map((name) => (
                  <label key={name} className="bot-check">
                    <input
                      type="checkbox"
                      data-testid={`bot-tool-${name}`}
                      disabled={draft.chatOnly}
                      checked={draft.tools.includes(name)}
                      onChange={(e) => toggleTool(name, e.target.checked)}
                    />
                    <span>
                      <strong>{TOOL_COPY[name].label}</strong>
                      <span className="muted"> {TOOL_COPY[name].hint}</span>
                      {toolWarning(name, draft, { searchReady }) !== undefined && (
                        <span className="bot-tool-warning" role="note" data-testid={`bot-tool-warning-${name}`}>
                          {toolWarning(name, draft, { searchReady })}
                        </span>
                      )}
                    </span>
                  </label>
                ))}
              </div>
            </fieldset>

            <div className="bot-field">
              <label className="bot-field">
                How much it does without asking
                <select
                  data-testid="bot-preset"
                  value={draft.preset}
                  onChange={(e) => {
                    const level = PRESET_ORDER.find((preset) => preset === e.target.value);
                    if (level !== undefined) chooseLevel(level);
                  }}
                >
                  {PRESET_ORDER.map((preset) => (
                    <option key={preset} value={preset}>
                      {PRESET_COPY[preset].label}
                    </option>
                  ))}
                </select>
              </label>
              <span className="muted" data-testid="bot-preset-hint">
                {PRESET_COPY[draft.preset].hint}
              </span>
              {/* Leaving the page without Save keeps the old level, and the chat then shows that one. */}
              {!isNew && draft.preset !== (settings.bots.find((bot) => bot.id === draft.id)?.preset ?? draft.preset) && (
                <strong className="bot-level-unsaved" data-testid="bot-level-unsaved">
                  {LEVEL_NOT_SAVED}
                </strong>
              )}
              {/* Learned trust, for this bot only. Absent in the file means on; the box is only stored when it is unticked. */}
              <label className="bot-check">
                <input
                  type="checkbox"
                  data-testid="bot-learns-trust"
                  checked={draft.learnsTrust !== false}
                  onChange={(e) => {
                    const { learnsTrust: _was, ...rest } = draft;
                    setDraft(e.target.checked ? rest : { ...rest, learnsTrust: false });
                  }}
                />
                <span>
                  Learn from my answers for what always asks
                  <span className="muted"> Sending mail, and on Windows a Git command, ask at every level. Ticked, a request you have allowed several times in a row offers to stop asking for exactly that. Unticked, this bot asks every time.</span>
                </span>
              </label>
              {levelAsked !== null && (
                // Asked once per bot and level. Nothing in the form has changed yet; "No" leaves it exactly as it was.
                <div className="bot-level-confirm" role="alertdialog" aria-label={`Confirm ${PRESET_COPY[levelAsked].label}`} data-testid="bot-level-confirm" data-level={levelAsked}>
                  <p data-testid="bot-level-question">{TRUST_CONFIRM_COPY[levelAsked].question(draft.name.trim() === '' ? 'this bot' : draft.name.trim())}</p>
                  <strong data-testid="bot-level-unchanged">{levelUnchangedYet(draft.preset)}</strong>
                  <div className="row">
                    <button type="button" className="primary" data-testid="bot-level-yes" onClick={() => applyLevel(levelAsked, levelAsked)}>
                      {TRUST_CONFIRM_COPY[levelAsked].yes}
                    </button>
                    <button type="button" data-testid="bot-level-no" onClick={() => setLevelAsked(null)}>
                      {TRUST_CONFIRM_COPY[levelAsked].no}
                    </button>
                  </div>
                </div>
              )}
            </div>

            <div className="bot-field">
              <span>Its folder</span>
              <div className="row">
                <span className="mono" data-testid="bot-workspace-path">
                  {draft.workspaceRoot ?? (draft.folderToChoose !== undefined ? 'No folder yet' : folderInfo?.path != null ? `A folder of its own (${folderInfo.path})` : `A folder of its own (waivebot/${draft.id})`)}
                </span>
                <button type="button" data-testid="bot-workspace" onClick={() => void pickWorkspace()}>
                  Choose a folder…
                </button>
                {(draft.workspaceRoot !== undefined || draft.folderToChoose !== undefined) && (
                  <button
                    type="button"
                    data-testid="bot-workspace-default"
                    onClick={() => {
                      const { workspaceRoot: _dropped, folderToChoose: _open, ...rest } = draft;
                      setDraft(rest);
                    }}
                  >
                    Use its own folder
                  </button>
                )}
              </div>
              {draft.workspaceRoot === undefined && draft.folderToChoose !== undefined && (
                <span role="note" data-testid="bot-folder-to-choose">
                  Choose a folder for this bot. On the PC the backup was made on it was {draft.folderToChoose}. Until then it cannot work with files or commands.
                </span>
              )}
              <span className="muted">The bot works with files in this folder only. Pick one made for it, not a folder that holds everything you own.</span>
              {folderInfo?.synced != null && draft.folderToChoose === undefined && (
                <span className="muted" role="note" data-testid="bot-folder-synced">
                  {syncedFolderNote(folderInfo.synced)}
                </span>
              )}
            </div>

            <label className="bot-field">
              Internet access
              <select
                data-testid="bot-network"
                value={draft.network.mode}
                onChange={(e) => {
                  const mode = e.target.value as NetworkPolicy['mode'];
                  patch({ network: mode === 'allowlist' ? { mode, hosts: parseSites(hostsText).hosts } : { mode } });
                }}
              >
                <option value="off">Off</option>
                <option value="allowlist">Only the sites I list</option>
                <option value="unrestricted">Any site</option>
              </select>
              {draft.network.mode === 'allowlist' && (
                <input
                  data-testid="bot-network-hosts"
                  aria-label="Sites it may open, separated by commas"
                  placeholder="example.com, supplier.example.org"
                  value={hostsText}
                  onChange={(e) => {
                    setHostsText(e.target.value);
                    setNote(null);
                  }}
                />
              )}
              <span className="muted">
                {draft.network.mode === 'off'
                  ? 'It cannot open web pages.'
                  : draft.network.mode === 'allowlist'
                    ? 'It may open pages on these sites only. Addresses inside your own network stay blocked.'
                    : 'It may open any public web page. Addresses inside your own network stay blocked.'}
              </span>
            </label>

            <label className="bot-field">
              Its memory
              <select data-testid="bot-memory-scope" value={draft.memoryScope} onChange={(e) => patch({ memoryScope: e.target.value as BotDefinition['memoryScope'] })}>
                {(Object.keys(MEMORY_COPY) as BotDefinition['memoryScope'][]).map((scope) => (
                  <option key={scope} value={scope}>
                    {MEMORY_COPY[scope]}
                  </option>
                ))}
              </select>
            </label>

            <fieldset className="bot-group" data-testid="bot-lead-group">
              <legend>Lead bot</legend>
              <label className="bot-check">
                <input type="checkbox" data-testid="bot-lead" checked={draft.lead === true} disabled={draft.chatOnly} onChange={(e) => toggleLead(e.target.checked)} />
                <span>{LEAD_COPY.label}</span>
              </label>
              <p className="muted" data-testid="bot-lead-hint">
                {draft.chatOnly ? LEAD_COPY.chatOnly : LEAD_COPY.hint}
              </p>
              {draft.lead !== true && currentLead !== undefined && currentLead.id !== draft.id && (
                <p className="muted" data-testid="bot-lead-other">
                  {LEAD_COPY.other(currentLead.name)}
                </p>
              )}
            </fieldset>

            <fieldset className="bot-group" data-testid="bot-delegate">
              <legend>Bots it may hand work to</legend>
              {others.length === 0 && <p className="muted">There are no other bots yet.</p>}
              {others.map((other) => (
                <label key={other.id} className="bot-check">
                  <input type="checkbox" data-testid={`bot-delegate-${other.id}`} checked={draft.delegateTo.includes(other.id)} onChange={(e) => toggleDelegate(other.id, e.target.checked)} />
                  <span>{other.name}</span>
                </label>
              ))}
              {draft.delegateTo.length > 0 && !draft.tools.includes('delegate') && !draft.tools.includes('hand_off') && (
                <p className="muted" data-testid="bot-delegate-hint">
                  Also tick &quot;{TOOL_COPY.delegate.label}&quot; or &quot;{TOOL_COPY.hand_off.label}&quot; above, or it will not be able to use them.
                </p>
              )}
            </fieldset>

            <BotReviewToggle bot={draft} simple={settings.ui.simpleMode} onChange={(review) => patch({ review })} />
            <RiskyCombination
              bot={draft}
              settings={{ ...settings, bots: isNew ? [...settings.bots, draft] : settings.bots.map((b) => (b.id === draft.id ? draft : b)) }}
              onChange={(allowRiskyCombination) => patch({ allowRiskyCombination })}
              onAcceptRisk={(accept) => {
                // Stored only while it is a yes: a bot that never had the box ticked is saved as it always was.
                const { acceptsGateRisk: _was, ...rest } = draft;
                setDraft(accept && draft.preset === 'full' ? { ...rest, acceptsGateRisk: true } : rest);
                setNote(null);
              }}
            />

            {/* A ticked skill is of no use to a bot that may not open skills, so the first tick also ticks "Use skills". */}
            <BotSkills
              botId={draft.id}
              enabled={draft.skills}
              onChange={(skills) => patch({ skills, ...(skills.length > 0 && !draft.tools.includes('use_skill') ? { tools: toggleToolName(draft.tools, 'use_skill', true) } : {}) })}
            />

            <Credentials bot={draft} saved={!isNew} settings={settings} />

            <fieldset className="bot-group" data-testid="bot-limits">
              <legend>Its own limits</legend>
              <p className="muted">Leave a field empty to use the limits for all bots. A bot&apos;s own limit can only be tighter than those, never looser.</p>
              <div className="bot-own-limits">
                {OWN_LIMITS.map((field) => (
                  <label key={field.key} className="bot-field">
                    {field.label}
                    <input
                      data-testid={`bot-limit-${field.key}`}
                      inputMode="decimal"
                      placeholder="same as all bots"
                      value={ownLimits[field.key]}
                      onChange={(e) => {
                        setOwnLimits((all) => ({ ...all, [field.key]: e.target.value }));
                        setNote(null);
                      }}
                    />
                  </label>
                ))}
              </div>
            </fieldset>

            <div className="row bot-actions">
              <button type="submit" className="primary" data-testid="bot-save">
                {isNew ? 'Create bot' : 'Save'}
              </button>
              <button type="button" data-testid="bot-chat" disabled={isNew} onClick={chatWith}>
                Chat with this bot
              </button>
              <button type="button" data-testid="bot-persona-start" disabled={isNew} onClick={() => setPersonaOpen(true)}>
                Persona helper…
              </button>
              <span className="spacer" />
              {draft.id !== DEFAULT_BOT_ID &&
                (confirmDelete ? (
                  <>
                    <span data-testid="bot-delete-question">
                      Delete &quot;{draft.name}&quot;?{deleteEffects(botTasks)}
                    </span>
                    <button type="button" className="danger" data-testid="bot-delete-confirm" onClick={() => void remove()}>
                      Yes, delete
                    </button>
                    <button type="button" data-testid="bot-delete-cancel" onClick={() => setConfirmDelete(false)}>
                      Keep
                    </button>
                  </>
                ) : (
                  <button type="button" className="danger" data-testid="bot-delete" onClick={() => (isNew ? void remove() : askDelete())}>
                    {isNew ? 'Discard' : 'Delete bot'}
                  </button>
                ))}
            </div>
            {note !== null && (
              <p className={note.ok ? 'bot-ok' : 'bot-error'} data-testid="bot-note" role="status">
                {note.text}
                {!note.ok && settingsError !== null ? ` (${settingsError})` : ''}
              </p>
            )}
            {personaOpen && !isNew && <PersonaHelper key={draft.id} bot={draft} onClose={() => setPersonaOpen(false)} />}
          </form>
        )}
      </div>

      <LimitsEditor
        limits={settings.limits}
        onChange={(next: BudgetLimits) => {
          void saveSettings({ ...settings, limits: next });
        }}
      />
    </section>
  );
}
