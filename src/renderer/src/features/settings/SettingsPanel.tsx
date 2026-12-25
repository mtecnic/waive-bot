import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { DetectedRuntime, HealthReport } from '../../../../shared/models';
import type { IdentifyResult, SelfCheckRow } from '../../../../shared/providersExtra';
import { AuthKind, MIN_AGENT_CONTEXT, ProviderConfig } from '../../../../shared/settings';
import type { Settings } from '../../../../shared/settings';
import { useAppStore } from '../../state/appStore';
import { errorText } from '../chat/errorMessages';
import {
  CUSTOM_PRESET_ID,
  PRESETS,
  findPreset,
  providerFromDetected,
  runtimeLabel,
  sameEndpoint,
} from '../../../../shared/presets';
import { botsWithOpenNetwork, egressDestinations, egressNotes } from '../../../../shared/egress';
import { ImporterPanel } from '../importer/ImporterPanel';
import { InsightsPanel } from '../insights/InsightsPanel';
import { VoiceSettings } from '../voice/VoiceSettings';
import { RuntimePanel } from '../runtime/RuntimePanel';
import { ModelDownloadSettings } from '../modelDownload/ModelDownloadSettings';
import { DiscordSettings } from './DiscordSettings';
import { copy, problemText } from '../onboarding/copy';
import { FallbackList, ModelRoles, SafetySettings, SelfCheck } from './AgentSettings';
import { BackgroundSettings } from '../background/BackgroundSettings';
import { BackupSettings } from '../backup/BackupSettings';
import { UpdateSettings } from '../updates/UpdateSettings';
import { takeSection } from './focus';
import { ExtraKeyControl, LearnedNotes } from './ProviderExtras';
import { draftFor, providerFromDraft } from './presets';
import type { ProviderDraft } from './presets';
import { contextPlain, contextText, draftFromIdentify, settingsCopy } from './settingsUi';
import './settings.css';

const VAULT_NOTICE =
  'This computer offers no secure storage for secrets, so API keys cannot be saved. waivebot never stores keys in plain text. Local runtimes that need no key still work.';

/** What a provider's preset says about never having been run against the real service, if it says so. */
function untestedNote(presetId: string | undefined): string | undefined {
  return presetId === undefined ? undefined : findPreset(presetId)?.untested;
}

function RuntimeCard({ runtime, settings }: { runtime: DetectedRuntime; settings: Settings }) {
  const saveSettings = useAppStore((s) => s.saveSettings);
  const simple = settings.ui.simpleMode;
  const added = settings.providers.some((p) => sameEndpoint(p.baseUrl, runtime.openaiBaseUrl));
  const loaded = runtime.models.filter((m) => m.loaded === true).length;
  return (
    <li className="card" data-testid="detected-runtime">
      <div className="card-head">
        <strong>{runtimeLabel(runtime.kind)}</strong>
        {!simple && <span className="muted">{runtime.kind}</span>}
        <span className="spacer" />
        <button
          type="button"
          data-testid="add-runtime"
          disabled={added}
          onClick={() => {
            const provider = providerFromDetected(
              runtime,
              settings.providers.map((p) => p.id),
            );
            void saveSettings({ ...settings, providers: [...settings.providers, provider] });
          }}
        >
          {added ? 'Added' : 'Add'}
        </button>
      </div>
      {!simple && <div className="muted mono">{runtime.rootUrl}</div>}
      <div>
        {runtime.models.length === 0
          ? 'No models found.'
          : `Models: ${runtime.models.map((m) => (m.loaded === true ? `${m.id} (loaded)` : m.id)).join(', ')}`}
      </div>
      <div hidden={simple}>
        Loaded context:{' '}
        {runtime.loadedContext === undefined
          ? loaded === 0 && runtime.contextSource !== 'unknown'
            ? 'no model loaded'
            : 'unknown'
          : `${runtime.loadedContext.toLocaleString()} tokens${runtime.loadedContext < MIN_AGENT_CONTEXT ? ` (below the ${MIN_AGENT_CONTEXT.toLocaleString()} agents need)` : ''}`}
      </div>
      {runtime.warnings.map((warning, i) => (
        <div key={i} className="banner banner-warn">
          {warning}
        </div>
      ))}
    </li>
  );
}

function LocalRuntimes({ settings }: { settings: Settings }) {
  const detect = useAppStore((s) => s.detect);
  const runDetect = useAppStore((s) => s.runDetect);
  const forgetScan = useAppStore((s) => s.forgetScan);
  const [forgot, setForgot] = useState<'done' | 'failed' | null>(null);
  return (
    <section aria-labelledby="settings-runtimes">
      <h3 id="settings-runtimes">Local runtimes</h3>
      <p className="muted">
        Looks for model servers running on this computer. Servers you found on your network before are listed too, but
        only while this computer is on that same network; they are asked again each time the app starts. A model on
        your network is reached without encryption: what you write and what it answers cross your network as plain
        text.
      </p>
      <button
        type="button"
        data-testid="detect-button"
        disabled={detect.status === 'loading'}
        onClick={() => {
          void runDetect();
        }}
      >
        {detect.status === 'loading' ? 'Detecting…' : 'Detect'}
      </button>{' '}
      <button
        type="button"
        className="ghost"
        data-testid="forget-scan"
        onClick={() => {
          void forgetScan().then((ok) => {
            setForgot(ok ? 'done' : 'failed');
          });
        }}
      >
        Forget servers found on my network
      </button>
      {forgot !== null && (
        <p className="muted" role="status" data-testid="forget-scan-result">
          {forgot === 'done'
            ? 'Forgotten. Models you already added in Settings stay as they are.'
            : 'That did not work. Please try again.'}
        </p>
      )}
      {detect.status === 'error' && (
        <div className="inline-error" role="alert">
          Detection failed: {detect.error ?? 'unknown error'}
        </div>
      )}
      {detect.status === 'ready' && detect.runtimes.length === 0 && (
        <p className="muted" data-testid="detect-empty">
          No local runtime answered. Start Ollama, LM Studio or llama-server and detect again.
        </p>
      )}
      <ul className="card-list">
        {detect.runtimes.map((runtime) => (
          <RuntimeCard key={runtime.rootUrl} runtime={runtime} settings={settings} />
        ))}
      </ul>
    </section>
  );
}

/**
 * Write-only key entry. The page can ask whether a key exists but there is no
 * way to read one back, so the field is always empty after saving.
 */
function KeyControl({ providerId }: { providerId: string }) {
  const vaultAvailable = useAppStore((s) => s.vaultAvailable);
  const loadModels = useAppStore((s) => s.loadModels);
  const refreshKey = useAppStore((s) => s.refreshKey);
  // null while the vault has not answered yet.
  const saved = useAppStore((s) => s.keys[providerId] ?? null);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void refreshKey(providerId);
  }, [providerId, refreshKey]);

  const run = async (action: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await action();
      await refreshKey(providerId);
      // The model list usually failed for want of a key; try again with it.
      void loadModels(providerId);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  if (vaultAvailable === false) return <div className="muted">API key: secure storage unavailable.</div>;

  return (
    <form
      className="row key-row"
      onSubmit={(e) => {
        e.preventDefault();
        if (value === '') return;
        void run(async () => {
          await window.waivebot.vault.setSecret(providerId, value);
          setValue('');
        });
      }}
    >
      <span className={saved === true ? 'key-status key-saved' : 'key-status'} data-testid="key-status">
        {saved === null ? 'Checking key…' : saved ? 'Key saved' : 'No key saved'}
      </span>
      <input
        type="password"
        autoComplete="off"
        spellCheck={false}
        aria-label="API key"
        placeholder={saved === true ? 'Replace key' : 'API key'}
        value={value}
        onChange={(e) => {
          setValue(e.target.value);
        }}
      />
      <button type="submit" disabled={busy || value === ''}>
        Save key
      </button>
      {saved === true && (
        <button
          type="button"
          className="ghost"
          disabled={busy}
          onClick={() => {
            void run(() => window.waivebot.vault.deleteSecret(providerId));
          }}
        >
          Remove key
        </button>
      )}
      {error !== null && (
        <span className="inline-error" role="alert">
          {error}
        </span>
      )}
    </form>
  );
}

function ProviderList({ settings }: { settings: Settings }) {
  const saveSettings = useAppStore((s) => s.saveSettings);
  const refreshKey = useAppStore((s) => s.refreshKey);
  const models = useAppStore((s) => s.models);

  const remove = (id: string): void => {
    const roles = Object.fromEntries(
      Object.entries(settings.roles).filter(([, ref]) => ref === undefined || !ref.startsWith(`${id}/`)),
    );
    void saveSettings({ ...settings, providers: settings.providers.filter((p) => p.id !== id), roles }).then((ok) => {
      // A later provider may reuse this id; it must not inherit the old key.
      if (!ok) return;
      void window.waivebot.vault
        .deleteSecret(id)
        .catch(() => undefined)
        .then(() => refreshKey(id));
    });
  };

  if (settings.providers.length === 0) return <p className="muted">No providers yet.</p>;
  return (
    <ul className="card-list">
      {settings.providers.map((provider) => {
        const list = models[provider.id];
        return (
          <li key={provider.id} className="card" data-testid="provider-row" data-provider-id={provider.id}>
            <div className="card-head">
              <strong>{provider.label}</strong>
              <span className="muted">{provider.local ? 'local' : 'hosted'}</span>
              <span className="spacer" />
              <label className="row">
                <input
                  type="checkbox"
                  checked={provider.enabled}
                  onChange={(e) => {
                    const enabled = e.target.checked;
                    void saveSettings({
                      ...settings,
                      providers: settings.providers.map((p) => (p.id === provider.id ? { ...p, enabled } : p)),
                    });
                  }}
                />
                Enabled
              </label>
              <button
                type="button"
                className="ghost"
                onClick={() => {
                  remove(provider.id);
                }}
              >
                Remove
              </button>
            </div>
            {!settings.ui.simpleMode && <div className="muted mono">{provider.baseUrl}</div>}
            {provider.managed === true && (
              <div className="muted" data-testid="provider-managed">
                The app keeps this entry itself for its built-in model runner and removes it when the runner stops.
              </div>
            )}
            {untestedNote(provider.preset) !== undefined && (
              <div className="muted" data-testid="provider-untested">
                {untestedNote(provider.preset)}
              </div>
            )}
            {!settings.ui.simpleMode && provider.contextOverrides !== undefined && Object.keys(provider.contextOverrides).length > 0 && (
              <div className="muted" data-testid="provider-context-overrides">
                Context length set by hand: {Object.entries(provider.contextOverrides).map(([model, tokens]) => `${model} ${tokens.toLocaleString('en-US')}`).join(', ')}
              </div>
            )}
            {provider.enabled && list?.status === 'error' && (
              <div className="inline-error">Could not list models: {list.error ?? 'unknown error'}</div>
            )}
            {provider.enabled && list?.status === 'ready' && (
              <div className="muted">
                {list.models.length} model{list.models.length === 1 ? '' : 's'} available
              </div>
            )}
            {provider.signIn !== undefined && (
              // Used through a sign-in: there is no key to enter, change or rotate, so none of the key controls are shown.
              <div className="muted" data-testid="provider-signed-in">
                This provider is used through your sign-in, not a key. Sign in or out under Power tools.
              </div>
            )}
            {provider.auth !== 'none' && provider.signIn === undefined && <KeyControl providerId={provider.id} />}
            {provider.auth !== 'none' && provider.signIn === undefined && <ExtraKeyControl provider={provider} settings={settings} />}
            {!settings.ui.simpleMode && <LearnedNotes provider={provider} settings={settings} />}
          </li>
        );
      })}
    </ul>
  );
}

function AddProviderForm({ settings, focus }: { settings: Settings; focus: boolean }) {
  const saveSettings = useAppStore((s) => s.saveSettings);
  const vaultAvailable = useAppStore((s) => s.vaultAvailable);
  const loadModels = useAppStore((s) => s.loadModels);
  const refreshKey = useAppStore((s) => s.refreshKey);
  const [draft, setDraft] = useState<ProviderDraft>(() => draftFor('ollama'));
  const [key, setKey] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const runHealthCheck = useAppStore((s) => s.runHealthCheck);
  const simple = settings.ui.simpleMode;
  // The one box: whatever was typed (a name, an address, a web address) is
  // handed to the host, which works out what it is and contacts only that.
  const [query, setQuery] = useState('');
  const [finding, setFinding] = useState(false);
  const [found, setFound] = useState<IdentifyResult | null>(null);
  const [tests, setTests] = useState<Record<string, 'testing' | 'failed' | HealthReport>>({});

  const find = async (): Promise<void> => {
    const input = query.trim();
    if (input === '' || finding) return;
    setFinding(true);
    setError(null);
    setTests({});
    try {
      const result = await window.waivebot.providers.identify(input);
      setFound(result);
      const next = draftFromIdentify(result);
      if (next !== null) setDraft(next);
    } catch {
      setFound({ ok: false, input });
    } finally {
      setFinding(false);
    }
  };

  /** Sends a short real question to one of the found models. The server is added first if it is not yet: a check needs a saved provider. */
  const test = async (modelId: string): Promise<void> => {
    setError(null);
    const candidate = ProviderConfig.safeParse(providerFromDraft(draft, settings.providers));
    if (!candidate.success) {
      setError('These provider details are not valid.');
      return;
    }
    setTests((t) => ({ ...t, [modelId]: 'testing' }));
    const current = useAppStore.getState().settings ?? settings;
    let provider = current.providers.find((p) => sameEndpoint(p.baseUrl, candidate.data.baseUrl));
    if (provider === undefined) {
      provider = candidate.data;
      if (!(await saveSettings({ ...current, providers: [...current.providers, provider] }))) {
        setTests((t) => ({ ...t, [modelId]: 'failed' }));
        setError('Could not save the provider.');
        return;
      }
    }
    const report = await runHealthCheck(`${provider.id}/${modelId}`);
    setTests((t) => ({ ...t, [modelId]: report ?? 'failed' }));
  };

  useEffect(() => {
    if (!focus) return;
    formRef.current?.scrollIntoView({ block: 'start' });
    formRef.current?.querySelector('select')?.focus();
  }, [focus]);

  const isCustom = draft.presetId === CUSTOM_PRESET_ID;
  const needsKey = draft.auth !== 'none';

  const submit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    setError(null);
    const parsed = ProviderConfig.safeParse(providerFromDraft(draft, settings.providers));
    if (!parsed.success) {
      const field = parsed.error.issues[0]?.path[0];
      setError(
        field === 'baseUrl'
          ? 'Enter a full URL, for example http://127.0.0.1:8000/v1'
          : field === 'label'
            ? 'Enter a name for this provider.'
            : field === 'authHeader'
              ? 'Enter the name of the header the key is sent in, for example api-key.'
            : 'These provider details are not valid.',
      );
      return;
    }
    const provider = parsed.data;
    setBusy(true);
    try {
      const ok = await saveSettings({ ...settings, providers: [...settings.providers, provider] });
      if (!ok) {
        setError('Could not save the provider.');
        return;
      }
      if (needsKey && key !== '' && vaultAvailable !== false) {
        try {
          await window.waivebot.vault.setSecret(provider.id, key);
          void loadModels(provider.id);
        } catch (e2) {
          void refreshKey(provider.id);
          setError(`The provider was added but the key could not be saved: ${errorText(e2)}`);
          return;
        }
      }
      // The new row is already on screen and asked about its key before the
      // key was stored; ask again now that it is.
      void refreshKey(provider.id);
      setKey('');
      setDraft(draftFor(draft.presetId));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      ref={formRef}
      className="add-provider"
      data-testid="add-provider-form"
      onSubmit={(e) => {
        void submit(e);
      }}
    >
      <h4>Add provider</h4>
      <label>
        {settingsCopy.findLabel}
        <span className="settings-find-row">
          <input
            data-testid="provider-find"
            spellCheck={false}
            autoComplete="off"
            value={query}
            placeholder={simple ? 'ollama' : 'ollama, 192.168.1.20:8000 or https://…'}
            onChange={(e) => {
              setQuery(e.target.value);
            }}
            onKeyDown={(e) => {
              // Enter here looks, it does not add: the form's own button adds.
              if (e.key !== 'Enter') return;
              e.preventDefault();
              void find();
            }}
          />
          <button type="button" data-testid="provider-find-button" disabled={finding || query.trim() === ''} onClick={() => void find()}>
            {finding ? settingsCopy.finding : settingsCopy.findButton}
          </button>
        </span>
      </label>
      <p className="muted">{settingsCopy.findHint}</p>
      {found !== null && (
        <div className="settings-found" role="status" data-testid="provider-found" data-found={found.ok}>
          {!found.ok ? (
            <>
              <div>{found.error ?? settingsCopy.findNothing}</div>
              {found.fix !== undefined && <div className="muted">{found.fix}</div>}
            </>
          ) : found.rootUrl === undefined ? (
            <div>{settingsCopy.findService(draft.label)}</div>
          ) : (
            <>
              <div>{settingsCopy.findServer(found.kind === undefined ? draft.label : runtimeLabel(found.kind), found.models?.length ?? 0)}</div>
              {!simple && <div className="muted mono">{found.rootUrl}</div>}
              <ul>
                {(found.models ?? []).slice(0, 12).map((model) => {
                  const result = tests[model.id];
                  return (
                    <li key={model.id} data-testid="provider-found-model" data-model={model.id}>
                      <strong>{model.id}</strong>
                      <span className="muted" data-testid="provider-found-context">
                        {simple ? contextPlain(model.contextLength, MIN_AGENT_CONTEXT) : contextText(model.contextLength)}
                      </span>
                      <button type="button" data-testid="provider-test" disabled={result === 'testing'} onClick={() => void test(model.id)}>
                        {result === 'testing' ? settingsCopy.testing : settingsCopy.testButton}
                      </button>
                      {result !== undefined && result !== 'testing' && (
                        <span
                          data-testid="provider-test-result"
                          data-ok={result !== 'failed' && result.reachable}
                          className={result !== 'failed' && result.reachable ? 'settings-check-pass' : 'settings-check-fail'}
                        >
                          {result !== 'failed' && result.reachable ? settingsCopy.testPassed(model.id) : settingsCopy.testFailed(model.id)}
                          {result !== 'failed' && result.problems[0] !== undefined && ` ${problemText(result.problems[0])}`}
                        </span>
                      )}
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </div>
      )}
      <label>
        Type
        <select
          data-testid="provider-preset"
          value={draft.presetId}
          onChange={(e) => {
            setDraft(draftFor(e.target.value));
            setError(null);
          }}
        >
          {/* The do-it-yourself entry needs an address and a sign-in method, which simple mode leaves out. */}
          {PRESETS.filter((p) => !settings.ui.simpleMode || (p.id !== CUSTOM_PRESET_ID && p.advanced !== true)).map((p) => (
            <option key={p.id} value={p.id}>
              {p.label}
            </option>
          ))}
        </select>
      </label>
      <label>
        Name
        <input
          data-testid="provider-label"
          value={draft.label}
          onChange={(e) => {
            setDraft({ ...draft, label: e.target.value });
          }}
        />
      </label>
      <label>
        Base URL
        <input
          data-testid="provider-url"
          type="url"
          spellCheck={false}
          placeholder="http://127.0.0.1:8000/v1"
          value={draft.baseUrl}
          onChange={(e) => {
            setDraft({ ...draft, baseUrl: e.target.value });
          }}
        />
      </label>
      {isCustom && (
        <label>
          Authentication
          <select
            data-testid="provider-auth"
            value={draft.auth}
            onChange={(e) => {
              const auth = AuthKind.safeParse(e.target.value);
              if (auth.success) setDraft({ ...draft, auth: auth.data });
            }}
          >
            <option value="none">None</option>
            <option value="bearer">Bearer token</option>
            <option value="x-api-key">x-api-key header</option>
            <option value="custom-header">A header I name</option>
          </select>
        </label>
      )}
      {isCustom && draft.auth === 'custom-header' && (
        <label>
          Name of the header the key is sent in
          <input data-testid="provider-auth-header" value={draft.authHeader ?? ''} maxLength={64} spellCheck={false} autoComplete="off" placeholder="api-key" onChange={(e) => setDraft({ ...draft, authHeader: e.target.value })} />
        </label>
      )}
      {needsKey && (
        <label>
          API key
          <input
            data-testid="provider-key"
            type="password"
            autoComplete="off"
            spellCheck={false}
            disabled={vaultAvailable === false}
            placeholder={vaultAvailable === false ? 'Secure storage unavailable' : 'Stored encrypted; never shown again'}
            value={key}
            onChange={(e) => {
              setKey(e.target.value);
            }}
          />
        </label>
      )}
      {error !== null && (
        <div className="inline-error" role="alert">
          {error}
        </div>
      )}
      <button type="submit" className="primary" data-testid="add-provider-button" disabled={busy}>
        Add provider
      </button>
    </form>
  );
}

function ChatSettings({ settings }: { settings: Settings }) {
  const saveSettings = useAppStore((s) => s.saveSettings);
  const setUi = (ui: Partial<Settings['ui']>): void => {
    void saveSettings({ ...settings, ui: { ...settings.ui, ...ui } });
  };
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen);
  const replayGuide = (): void => {
    // 'new' with nothing ticked sends the guide back to its first step; the
    // goal is left out on purpose so it is asked again. Providers and keys are untouched.
    void saveSettings({
      ...settings,
      onboarding: { status: 'new', completed: [], checklistDismissed: false },
    }).then((ok) => {
      if (ok) setSettingsOpen(false);
    });
  };
  return (
    <section aria-labelledby="settings-chat">
      <h3 id="settings-chat">Chat</h3>
      <label className="row">
        <input
          type="checkbox"
          data-testid="simple-mode"
          checked={settings.ui.simpleMode}
          onChange={(e) => {
            setUi({ simpleMode: e.target.checked });
          }}
        />
        {copy.simpleMode}
      </label>
      <p className="muted">{copy.simpleModeHint}</p>
      <fieldset>
        <legend>Send messages with</legend>
        <label className="row">
          <input
            type="radio"
            name="send-key"
            data-testid="send-key-enter"
            checked={settings.ui.sendKey === 'enter'}
            onChange={() => {
              setUi({ sendKey: 'enter' });
            }}
          />
          Enter
        </label>
        <label className="row">
          <input
            type="radio"
            name="send-key"
            data-testid="send-key-ctrl-enter"
            checked={settings.ui.sendKey === 'ctrl-enter'}
            onChange={() => {
              setUi({ sendKey: 'ctrl-enter' });
            }}
          />
          Ctrl+Enter
        </label>
        <p className="muted">Shift+Enter always starts a new line.</p>
      </fieldset>
      <label className="row">
        <input
          type="checkbox"
          data-testid="auto-scroll"
          checked={settings.ui.autoScroll}
          onChange={(e) => {
            setUi({ autoScroll: e.target.checked });
          }}
        />
        Follow the reply as it streams
      </label>
      <div className="row ob-replay">
        <button type="button" data-testid="replay-guide" onClick={replayGuide}>
          {copy.replay}
        </button>
        <span className="muted">{copy.replayHint}</span>
      </div>
    </section>
  );
}

/**
 * "Where waivebot connects" (requirement D11): every place the app may
 * contact with the settings as they are, and why. Read from the settings by
 * one shared function, so the list cannot leave out something the app does.
 */
function EgressList({ settings }: { settings: Settings }) {
  const destinations = egressDestinations(settings);
  const outside = destinations.filter((destination) => !destination.local);
  const open = botsWithOpenNetwork(settings);
  return (
    <section aria-labelledby="settings-egress" data-testid="settings-egress">
      <h3 id="settings-egress">Where waivebot connects</h3>
      <p className="muted">
        The app contacts only what you set up. This list is worked out from your settings: these are all the places it may reach, and why. There is no account, no licence check and no usage reporting.
      </p>
      {destinations.length === 0 ? (
        <p className="muted" data-testid="egress-empty">
          Nothing is set up, so the app contacts nothing.
        </p>
      ) : (
        <ul className="egress-list" data-testid="egress-list">
          {destinations.map((destination) => (
            <li key={destination.host} data-testid={`egress-${destination.host}`}>
              <span className="mono">{destination.host}</span>
              {destination.local && <span className="muted"> (this computer)</span>}
              <span className="muted">: {destination.why}</span>
            </li>
          ))}
        </ul>
      )}
      {destinations.length > 0 && outside.length === 0 && (
        <p className="muted" data-testid="egress-local-only">
          Everything on this list is on this computer: nothing leaves it.
        </p>
      )}
      {open.length > 0 && (
        <p className="muted" data-testid="egress-open-bots">
          {open.join(', ')} {open.length === 1 ? 'is' : 'are'} allowed to open any website, so the sites {open.length === 1 ? 'it visits' : 'they visit'} cannot be listed here. Each one is recorded under Activity.
        </p>
      )}
      {/* What the list cannot name: said in a sentence, in the place where a host would have stood. */}
      {egressNotes(settings).map((note) => (
        <p key={note} className="muted" data-testid="egress-note">
          {note}
        </p>
      ))}
    </section>
  );
}

export function SettingsPanel({ settings }: { settings: Settings }) {
  const setSettingsOpen = useAppStore((s) => s.setSettingsOpen);
  const focus = useAppStore((s) => s.settingsFocus);
  const vaultAvailable = useAppStore((s) => s.vaultAvailable);
  const settingsError = useAppStore((s) => s.settingsError);
  // Kept here so the readiness lines beside the role pickers and the table show the same check.
  const [checks, setChecks] = useState<SelfCheckRow[]>([]);
  // Asked for from elsewhere in the page ("Change limits"); taken once.
  const [section] = useState(() => takeSection());
  const simple = settings.ui.simpleMode;
  const advancedParts = (
    <>
      <ModelRoles settings={settings} checks={checks} />
      <FallbackList settings={settings} />
    </>
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setSettingsOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [setSettingsOpen]);

  return (
    <aside className="settings-panel" data-testid="settings-panel" role="dialog" aria-label="Settings">
      <header className="settings-header">
        <h2>Settings</h2>
        <span className="spacer" />
        <button
          type="button"
          data-testid="close-settings"
          onClick={() => {
            setSettingsOpen(false);
          }}
        >
          Close
        </button>
      </header>
      <div className="settings-body">
        {settingsError !== null && (
          <div className="banner banner-error" role="alert">
            {settingsError}
          </div>
        )}
        {/* In simple mode the two things most people come here for are first: the switch for simple mode itself
            (it used to be the very last control, below a dozen screens of settings) and the check that everything works. */}
        {simple && <ChatSettings settings={settings} />}
        {simple && <SelfCheck rows={checks} onRows={setChecks} />}
        <LocalRuntimes settings={settings} />
        <section aria-labelledby="settings-providers">
          <h3 id="settings-providers">Providers</h3>
          {vaultAvailable === false && (
            <div className="banner banner-warn" role="alert" data-testid="vault-unavailable">
              {VAULT_NOTICE}
            </div>
          )}
          <ProviderList settings={settings} />
          <ModelDownloadSettings settings={settings} focus={focus === 'model-download'} />
          <AddProviderForm settings={settings} focus={focus === 'add-provider'} />
        </section>
        <section aria-labelledby="settings-discord" data-testid="settings-discord">
          <h3 id="settings-discord">Discord</h3>
          <DiscordSettings />
        </section>
        {!simple && <SelfCheck rows={checks} onRows={setChecks} />}
        {simple ? (
          // Simple mode keeps the model roles one tap away: most people never need them.
          <details className="settings-advanced" data-testid="show-advanced" open={section === 'roles'}>
            <summary>{settingsCopy.advanced}</summary>
            {advancedParts}
          </details>
        ) : (
          advancedParts
        )}
        <SafetySettings settings={settings} focus={section === 'limits'} />
        {/* Kept in simple mode: whether the app goes on working when its window is closed is not a power feature. */}
        <BackgroundSettings settings={settings} />
        <RuntimePanel settings={settings} />
        {/* Off until switched on here; it is the one extra of this kind that simple mode keeps, because talking is not a power feature. */}
        <VoiceSettings settings={settings} />
        <InsightsPanel settings={settings} />
        <ImporterPanel />
        <BackupSettings />
        <UpdateSettings settings={settings} />
        <EgressList settings={settings} />
        {!simple && <ChatSettings settings={settings} />}
      </div>
    </aside>
  );
}
