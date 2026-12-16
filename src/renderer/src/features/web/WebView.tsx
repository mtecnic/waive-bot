import { useEffect, useState } from 'react';
import type { BrowserStatus } from '../../../../shared/browser';
import type { SearchProviderConfig, SearchProviderKind, SearchTestResult } from '../../../../shared/search';
import type { Settings } from '../../../../shared/settings';
import { useAppStore } from '../../state/appStore';
import {
  addAllowedSite,
  addProvider,
  buildProvider,
  KEEP_SIGNINS_NOTE,
  KIND_LABELS,
  MAX_SEARCH_PROVIDERS,
  parseSite,
  providerWhere,
  removeAllowedSite,
  removeProvider,
  SEARCH_UNTESTED_NOTE,
  setKeepSignIns,
  setProviderEnabled,
} from './webModel';

/**
 * "Search and browsing" on the "Web and add-ons" page.
 *
 * Search: nothing is set up until the owner adds a service, and it says so.
 * A key typed here goes straight to the main process (`serviceSecrets`) and
 * is never shown again or kept in this page's state after saving.
 *
 * Browsing: the sites a bot's own browser may open without asking, whether
 * sign-ins are kept, and the windows that are open, each with Watch and
 * Close. A page title shown here came from a website: it is rendered as
 * text, like everything else.
 */

const SAVE_FAILED = 'The change could not be saved. Please try again.';

/**
 * A switch that shows the owner's click at once and falls back to what is
 * really stored if saving fails. Settings are saved by the main process, so
 * the stored value arrives a moment after the click.
 */
function useSwitch(stored: boolean): [boolean, (next: boolean) => void] {
  const [shown, setShown] = useState(stored);
  useEffect(() => setShown(stored), [stored]);
  return [shown, setShown];
}

function ProviderRow({ provider, settings, save, keysChanged }: { provider: SearchProviderConfig; settings: Settings; save(next: Settings): Promise<boolean>; keysChanged: number }) {
  const [hasKey, setHasKey] = useState<boolean | null>(null);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<SearchTestResult | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const needsKey = provider.kind !== 'searxng';
  const [inUse, setInUse] = useSwitch(provider.enabled);

  useEffect(() => {
    if (!needsKey) return;
    let live = true;
    void window.waivebot.serviceSecrets
      .has('search', provider.id)
      .then((has) => live && setHasKey(has))
      .catch(() => live && setHasKey(null));
    return () => {
      live = false;
    };
    // Asked again when a key was just stored: the entry is listed a moment before its key is in the safe, and the
    // answer from that moment ("no key saved") would otherwise stay on screen for a service that has one.
  }, [needsKey, provider.id, keysChanged]);

  const test = async (): Promise<void> => {
    setTesting(true);
    setResult(null);
    try {
      setResult(await window.waivebot.search.test(provider.id));
    } catch {
      setResult({ ok: false, message: 'The test could not be run. Please try again.' });
    } finally {
      setTesting(false);
    }
  };

  return (
    <li className="card" data-testid={`search-provider-${provider.id}`}>
      <div className="card-head">
        <strong>{provider.label}</strong>
        <span className="muted">searches are sent to {providerWhere(provider)}</span>
        {needsKey && hasKey === true && <span className="key-saved">key saved</span>}
        {needsKey && hasKey === false && <span className="muted">no key saved</span>}
        <span className="spacer" />
        <label className="row">
          <input
            type="checkbox"
            data-testid={`search-enabled-${provider.id}`}
            checked={inUse}
            onChange={(event) => {
              const next = event.target.checked;
              setInUse(next);
              void save(setProviderEnabled(settings, provider.id, next)).then((ok) => {
                if (!ok) setInUse(provider.enabled);
                setProblem(ok ? null : SAVE_FAILED);
              });
            }}
          />
          In use
        </label>
        <button type="button" data-testid={`search-test-${provider.id}`} disabled={testing} onClick={() => void test()}>
          {testing ? 'Trying…' : 'Try it'}
        </button>
        <button
          type="button"
          className="danger"
          data-testid={`search-remove-${provider.id}`}
          // Removing the entry also removes its key: the main process deletes the key of an entry that is gone.
          onClick={() => void save(removeProvider(settings, provider.id)).then((ok) => setProblem(ok ? null : SAVE_FAILED))}
        >
          Remove
        </button>
      </div>
      {result !== null && (
        <p className={result.ok ? 'key-saved' : 'muted'} role="status" data-testid={`search-test-result-${provider.id}`} data-ok={result.ok ? 'true' : 'false'}>
          {result.message}
        </p>
      )}
      {problem !== null && (
        <p className="muted" role="alert">
          {problem}
        </p>
      )}
    </li>
  );
}

function AddProvider({ settings, save, onDone }: { settings: Settings; save(next: Settings): Promise<boolean>; onDone(): void }) {
  const [kind, setKind] = useState<SearchProviderKind>('searxng');
  const [url, setUrl] = useState('');
  const [key, setKey] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (): Promise<void> => {
    const built = buildProvider({ kind, url, key }, settings.search.providers);
    if (!built.ok) return setProblem(built.message);
    setBusy(true);
    setProblem(null);
    try {
      // The entry first: a key can only be filed under an entry that exists, because it is tied to where that entry points.
      if (!(await save(addProvider(settings, built.provider)))) return setProblem(SAVE_FAILED);
      if (built.provider.kind !== 'searxng') {
        try {
          await window.waivebot.serviceSecrets.set('search', built.provider.id, key.trim());
        } catch {
          // Without its key the entry is of no use; it is taken out again so nothing half set up is left behind.
          const current = useAppStore.getState().settings;
          if (current !== null) await save(removeProvider(current, built.provider.id));
          return setProblem('The key could not be stored safely on this computer, so the service was not added.');
        }
      }
      // The key leaves this page's memory as soon as it is stored. It is never read back.
      setKey('');
      setUrl('');
      onDone();
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="add-provider"
      data-testid="search-add-form"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <label>
        Service
        <select data-testid="search-kind" value={kind} onChange={(event) => setKind(event.target.value as SearchProviderKind)}>
          {(Object.keys(KIND_LABELS) as SearchProviderKind[]).map((option) => (
            <option key={option} value={option}>
              {KIND_LABELS[option]}
            </option>
          ))}
        </select>
      </label>
      {kind === 'searxng' ? (
        <label>
          Address of your server
          <input type="text" data-testid="search-url" value={url} placeholder="https://search.example" spellCheck={false} autoComplete="off" onChange={(event) => setUrl(event.target.value)} />
          <span className="muted">No key is needed. The server has to allow the &quot;json&quot; format in its settings.</span>
        </label>
      ) : (
        <label>
          Key from the service
          <input type="password" data-testid="search-key" value={key} spellCheck={false} autoComplete="off" onChange={(event) => setKey(event.target.value)} />
          <span className="muted">The key is stored protected on this computer and is not shown again. A bot never sees it.</span>
        </label>
      )}
      {problem !== null && (
        <p className="muted" role="alert" data-testid="search-add-problem">
          {problem}
        </p>
      )}
      <div className="row">
        <button type="submit" data-testid="search-save" disabled={busy}>
          {busy ? 'Saving…' : 'Add this service'}
        </button>
        <button type="button" onClick={onDone}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function SearchSection({ settings, save }: { settings: Settings; save(next: Settings): Promise<boolean> }) {
  const [adding, setAdding] = useState(false);
  const [keysChanged, setKeysChanged] = useState(0);
  const providers = settings.search.providers;
  return (
    <div data-testid="search-section">
      <h4>Web search</h4>
      {providers.length === 0 ? (
        <p className="muted" data-testid="search-none">
          No search service is set up, so your bots cannot search the web and nothing is sent anywhere. Add one below if you want them to.
        </p>
      ) : (
        <ul className="card-list" data-testid="search-providers" style={{ listStyle: 'none', padding: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
          {providers.map((provider) => (
            <ProviderRow key={provider.id} provider={provider} settings={settings} save={save} keysChanged={keysChanged} />
          ))}
        </ul>
      )}
      {adding ? (
        <AddProvider
          settings={settings}
          save={save}
          onDone={() => {
            setAdding(false);
            setKeysChanged((n) => n + 1);
          }}
        />
      ) : (
        <button type="button" data-testid="search-provider-add" disabled={providers.length >= MAX_SEARCH_PROVIDERS} onClick={() => setAdding(true)}>
          Add a search service
        </button>
      )}
      <p className="muted" data-testid="search-untested-note">
        {SEARCH_UNTESTED_NOTE}
      </p>
    </div>
  );
}

function BrowserSection({ settings, save }: { settings: Settings; save(next: Settings): Promise<boolean> }) {
  const [site, setSite] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [windows, setWindows] = useState<BrowserStatus[]>([]);
  const [keep, setKeep] = useSwitch(settings.browser.keepSignIns);

  useEffect(() => {
    let live = true;
    void window.waivebot.browser
      .status()
      .then((status) => live && setWindows(status))
      .catch(() => undefined);
    const stop = window.waivebot.browser.onStatus((status) => live && setWindows(status));
    return () => {
      live = false;
      stop();
    };
  }, []);

  const add = async (): Promise<void> => {
    const parsed = parseSite(site);
    if (!parsed.ok) return setProblem(parsed.message);
    const next = addAllowedSite(settings, parsed.host);
    if (!next.ok) return setProblem(next.message);
    const ok = await save(next.settings);
    setProblem(ok ? null : SAVE_FAILED);
    if (ok) setSite('');
  };

  const nameOf = (botId: string): string => settings.bots.find((bot) => bot.id === botId)?.name ?? botId;
  const sites = settings.browser.allowedHosts;

  return (
    <div data-testid="browser-section">
      <h4>A browser for your bots</h4>
      <p className="muted">
        A bot that may use the internet can open web pages in a browser window of its own. That window is separate from your own browser and from this app: it does not know your sign-ins or your history. For any site that is not on the list below, you are asked
        first, unless the bot is set to Trusted or Full auto. Typing into a page asks at every level except Full auto.
      </p>

      <h5>Sites a bot may open without asking</h5>
      <div data-testid="browser-allowed-hosts">
        {sites.length === 0 ? (
          <p className="muted">No sites yet. Every site is asked about the first time.</p>
        ) : (
          <ul style={{ listStyle: 'none', padding: 0, margin: '4px 0' }}>
            {sites.map((host) => (
              <li key={host} className="row" data-testid={`browser-site-${host}`}>
                <span className="mono">{host}</span>
                <button type="button" data-testid={`browser-site-remove-${host}`} onClick={() => void save(removeAllowedSite(settings, host)).then((ok) => setProblem(ok ? null : SAVE_FAILED))}>
                  Remove
                </button>
              </li>
            ))}
          </ul>
        )}
        <form
          className="row"
          onSubmit={(event) => {
            event.preventDefault();
            void add();
          }}
        >
          <input type="text" data-testid="browser-site-input" value={site} placeholder="shop.example" spellCheck={false} autoComplete="off" aria-label="Website to allow" onChange={(event) => setSite(event.target.value)} />
          <button type="submit" data-testid="browser-site-add">
            Add site
          </button>
        </form>
        <p className="muted">Only exactly the name you add is allowed. &quot;www.shop.example&quot; and &quot;shop.example&quot; are two different sites.</p>
        {problem !== null && (
          <p className="muted" role="alert" data-testid="browser-site-problem">
            {problem}
          </p>
        )}
      </div>

      <label className="row">
        <input
          type="checkbox"
          data-testid="browser-keep-signins"
          checked={keep}
          onChange={(event) => {
            const next = event.target.checked;
            setKeep(next);
            void save(setKeepSignIns(settings, next)).then((ok) => {
              if (!ok) setKeep(settings.browser.keepSignIns);
              setProblem(ok ? null : SAVE_FAILED);
            });
          }}
        />
        Keep sign-ins
      </label>
      <p className="muted" data-testid="browser-keep-signins-note">
        {KEEP_SIGNINS_NOTE}
      </p>

      <h5>Open windows</h5>
      {windows.length === 0 ? (
        <p className="muted" data-testid="browser-no-windows">
          No bot has a browser window open right now.
        </p>
      ) : (
        <ul style={{ listStyle: 'none', padding: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
          {windows.map((entry) => (
            <li key={entry.botId} className="card" data-testid={`browser-status-${entry.botId}`}>
              <div className="card-head">
                <strong>{nameOf(entry.botId)}</strong>
                <span className="muted">{entry.title === '' ? 'A page' : entry.title}</span>
                <span className="mono">{entry.url}</span>
                <span className="spacer" />
                {entry.visible ? (
                  <button type="button" data-testid={`browser-hide-${entry.botId}`} onClick={() => void window.waivebot.browser.hide(entry.botId).catch(() => undefined)}>
                    Hide
                  </button>
                ) : (
                  <button type="button" data-testid={`browser-watch-${entry.botId}`} onClick={() => void window.waivebot.browser.show(entry.botId).catch(() => undefined)}>
                    Watch
                  </button>
                )}
                <button type="button" className="danger" data-testid={`browser-close-${entry.botId}`} onClick={() => void window.waivebot.browser.close(entry.botId).catch(() => undefined)}>
                  Close
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      <p className="muted">
        Watch puts a bot&apos;s window on your screen. You can use it yourself there, for example to sign in to a site; a bot never types a password. The browser was tried on Linux with test pages only in this version, not on Windows and not against real websites.
      </p>
    </div>
  );
}

export function WebView() {
  const settings = useAppStore((s) => s.settings);
  const saveSettings = useAppStore((s) => s.saveSettings);
  if (settings === null) {
    return (
      <section className="feature-view" data-testid="web-view">
        <h3>Search and browsing</h3>
        <p className="muted">Loading…</p>
      </section>
    );
  }
  return (
    <section className="feature-view" data-testid="web-view">
      <h3>Search and browsing</h3>
      <SearchSection settings={settings} save={saveSettings} />
      <BrowserSection settings={settings} save={saveSettings} />
    </section>
  );
}
