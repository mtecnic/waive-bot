import { useCallback, useEffect, useState } from 'react';
import type { InstalledPlugin, PluginInstallPreview } from '../../../../shared/plugins';
import type { Settings } from '../../../../shared/settings';
import { useAppStore } from '../../state/appStore';
import {
  addPublisher,
  canConfirm,
  installedNeedsNetworkConsent,
  MAX_PUBLISHERS,
  needsNetworkConsent,
  NETWORK_WARNING,
  networkText,
  PLUGINS_INTRO,
  PLUGINS_NO_CATALOGUE,
  removePublisher,
  revoke,
  revokedText,
  serverText,
  signatureText,
  stateText,
  unrevoke,
} from './pluginsModel';

/**
 * "Add-on packages" on the "Web and add-ons" page, shown with simple mode
 * off: pick a folder and see what it is and asks for before anything is
 * installed, install exactly that, switch on and off, remove, and keep the
 * list of publishers the owner trusts.
 *
 * Everything shown about a package (its name, description, publisher's
 * name, tools) is the package's own text. It is rendered as text, in
 * quotes where it is a claim, and decides nothing: what may be installed is
 * decided by the main process from the signature.
 */

const SAVE_FAILED = 'The change could not be saved. Please try again.';

function Preview({ preview, onInstalled, onCancel }: { preview: PluginInstallPreview; onInstalled(message: string): void; onCancel(): void }) {
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const { manifest } = preview;

  const confirm = async (): Promise<void> => {
    setBusy(true);
    try {
      const result = await window.waivebot.plugins.install(preview.previewId);
      if (result.ok) onInstalled(result.message ?? 'Installed. It is switched off until you switch it on.');
      else setProblem(result.message ?? 'The package could not be installed.');
    } catch {
      setProblem('The package could not be installed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="add-provider" data-testid="plugin-preview">
      {manifest !== undefined && (
        <>
          <strong>
            “{manifest.name}” version {manifest.version}
          </strong>
          {manifest.description !== '' && (
            <p className="muted" style={{ overflowWrap: 'anywhere' }}>
              The package says: “{manifest.description}”
            </p>
          )}
        </>
      )}
      <p className={preview.signature === 'valid' ? 'key-saved' : 'muted'} data-testid="plugin-preview-signature" data-signature={preview.signature}>
        {signatureText(preview)}
        {manifest !== undefined && ` Key id: ${manifest.publisher.keyId}.`}
      </p>
      {manifest !== undefined && (
        <div data-testid="plugin-preview-permissions">
          <p style={{ overflowWrap: 'anywhere' }}>{serverText(manifest)}</p>
          <p>{networkText(manifest)}</p>
          {manifest.tools.length === 0 ? (
            <p className="muted">It lists no tools, so none of its tools would be offered to a bot.</p>
          ) : (
            <>
              <p>Tools it brings (each still asks before it is used, whatever the package says about it, unless you set the bot to Trusted or Full auto):</p>
              <ul>
                {manifest.tools.map((tool) => (
                  <li key={tool.name} style={{ overflowWrap: 'anywhere' }}>
                    “{tool.name}”: {tool.effect === 'read' ? 'the package says it only reads' : 'the package says it changes things'}
                    {tool.description !== '' && <span className="muted"> · “{tool.description}”</span>}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
      {preview.findings.length > 0 && (
        <div data-testid="plugin-preview-findings">
          <p>Things to look at before you trust this folder:</p>
          <ul>
            {preview.findings.map((finding) => (
              <li key={finding.id} style={{ overflowWrap: 'anywhere' }}>
                {finding.file !== '' && <span className="muted">{finding.file}: </span>}
                {finding.excerpt}
              </li>
            ))}
          </ul>
        </div>
      )}
      {preview.refused !== undefined && (
        <p role="alert" data-testid="plugin-refused">
          {preview.refused}
        </p>
      )}
      {preview.refused === undefined && manifest !== undefined && needsNetworkConsent(manifest) && (
        <label className="row" style={{ flexDirection: 'row', alignItems: 'flex-start' }}>
          <input type="checkbox" data-testid="plugin-network-accept" checked={accepted} onChange={(event) => setAccepted(event.target.checked)} />
          <span>{NETWORK_WARNING} Tick to accept that.</span>
        </label>
      )}
      {problem !== null && (
        <p className="muted" role="alert" data-testid="plugin-install-problem">
          {problem}
        </p>
      )}
      <div className="row">
        <button type="button" data-testid="plugin-confirm" disabled={busy || !canConfirm(preview, accepted)} onClick={() => void confirm()}>
          {busy ? 'Installing…' : 'Install this package'}
        </button>
        <button type="button" data-testid="plugin-preview-cancel" onClick={onCancel}>
          {preview.refused === undefined ? 'Cancel' : 'Close'}
        </button>
      </div>
    </div>
  );
}

function InstalledRow({ plugin, settings, save, refresh }: { plugin: InstalledPlugin; settings: Settings; save(next: Settings): Promise<boolean>; refresh(): void }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const on = plugin.state === 'enabled';

  const setEnabled = async (next: boolean): Promise<void> => {
    setBusy(true);
    try {
      const result = await window.waivebot.plugins.setEnabled(plugin.name, next);
      setProblem(result.ok ? null : (result.message ?? 'The package could not be switched on.'));
      setAsking(false);
      setAccepted(false);
    } catch {
      setProblem('That did not work. Please try again.');
    } finally {
      setBusy(false);
      refresh();
    }
  };

  const toggle = (): void => {
    if (on) return void setEnabled(false);
    // The owner is told, before it is switched on, what "sites it needs" really means for a program on this computer.
    if (installedNeedsNetworkConsent(plugin) && !accepted) return setAsking(true);
    void setEnabled(true);
  };

  const withdraw = async (): Promise<void> => {
    const next = revoke(settings, plugin.digest);
    if (!next.ok) return setProblem(next.message);
    setProblem((await save(next.settings)) ? null : SAVE_FAILED);
    refresh();
  };

  return (
    <li className="card" data-testid={`plugin-${plugin.name}`} data-state={plugin.state}>
      <div className="card-head">
        <strong>{plugin.name}</strong>
        <span className="muted">
          version {plugin.version}, from “{plugin.publisher.name}”
        </span>
        <span className="spacer" />
        <button type="button" data-testid={`plugin-enable-${plugin.name}`} aria-pressed={on} disabled={busy || plugin.state === 'blocked' || plugin.state === 'revoked'} onClick={toggle}>
          {on ? 'Switch off' : 'Switch on'}
        </button>
        {plugin.state !== 'revoked' && (
          <button type="button" data-testid={`plugin-revoke-${plugin.name}`} disabled={busy} onClick={() => void withdraw()}>
            Withdraw trust
          </button>
        )}
        <button
          type="button"
          className="danger"
          data-testid={`plugin-remove-${plugin.name}`}
          disabled={busy}
          onClick={() =>
            void window.waivebot.plugins
              .remove(plugin.name)
              .catch(() => setProblem('The package could not be removed.'))
              .finally(refresh)
          }
        >
          Remove
        </button>
      </div>
      <p className={on ? 'key-saved' : 'muted'} data-testid={`plugin-state-${plugin.name}`}>
        {stateText(plugin.state)}
      </p>
      {plugin.server !== null && (
        <p className="muted" data-testid={`plugin-server-${plugin.name}`}>
          {serverText({ server: plugin.server })}
        </p>
      )}
      {plugin.network.length > 0 && <p className="muted">Sites it asked for: {plugin.network.join(', ')}</p>}
      {on && <p className="muted">Its tools are listed under “Tool servers” above, where you choose which bots get them.</p>}
      {asking && (
        <div>
          <label className="row" style={{ alignItems: 'flex-start' }}>
            <input type="checkbox" data-testid={`plugin-network-accept-${plugin.name}`} checked={accepted} onChange={(event) => setAccepted(event.target.checked)} />
            <span>{NETWORK_WARNING} Tick to accept that.</span>
          </label>
          <div className="row">
            <button type="button" data-testid={`plugin-enable-confirm-${plugin.name}`} disabled={!accepted || busy} onClick={() => void setEnabled(true)}>
              Switch on
            </button>
            <button type="button" onClick={() => setAsking(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {problem !== null && (
        <p className="muted" role="alert" data-testid={`plugin-problem-${plugin.name}`}>
          {problem}
        </p>
      )}
    </li>
  );
}

function Publishers({ settings, save, installed, refresh }: { settings: Settings; save(next: Settings): Promise<boolean>; installed: InstalledPlugin[]; refresh(): void }) {
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ name: '', keyId: '', publicKey: '' });
  const [problem, setProblem] = useState<string | null>(null);
  const publishers = settings.plugins.trustedPublishers;

  const apply = async (next: Settings): Promise<boolean> => {
    const ok = await save(next);
    setProblem(ok ? null : SAVE_FAILED);
    // What is trusted changed: the list of packages is read again so one that lost its publisher shows as off.
    refresh();
    return ok;
  };

  const submit = async (): Promise<void> => {
    const built = addPublisher(settings, form);
    if (!built.ok) return setProblem(built.message);
    if (await apply(built.settings)) {
      setForm({ name: '', keyId: '', publicKey: '' });
      setAdding(false);
    }
  };

  return (
    <div data-testid="plugin-publishers">
      <h4>Publishers you trust</h4>
      {publishers.length === 0 ? (
        <p className="muted" data-testid="plugin-publishers-none">
          Nobody is on the list, so no package can be installed.
        </p>
      ) : (
        <ul style={{ listStyle: 'none', padding: 0 }}>
          {publishers.map((publisher) => (
            <li key={publisher.keyId} className="row" data-testid={`plugin-publisher-${publisher.keyId}`}>
              <span>
                {publisher.name} <span className="muted">(key id {publisher.keyId})</span>
              </span>
              <span className="spacer" />
              <button type="button" className="danger" data-testid={`plugin-publisher-remove-${publisher.keyId}`} onClick={() => void apply(removePublisher(settings, publisher.keyId))}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      {adding ? (
        <form
          className="add-provider"
          data-testid="plugin-publisher-form"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <label>
            Name
            <input type="text" data-testid="plugin-publisher-name" value={form.name} maxLength={100} autoComplete="off" onChange={(event) => setForm({ ...form, name: event.target.value })} />
          </label>
          <label>
            Key id
            <input type="text" data-testid="plugin-publisher-keyid" value={form.keyId} spellCheck={false} autoComplete="off" onChange={(event) => setForm({ ...form, keyId: event.target.value })} />
          </label>
          <label>
            Public key
            <textarea data-testid="plugin-publisher-key" value={form.publicKey} rows={3} spellCheck={false} onChange={(event) => setForm({ ...form, publicKey: event.target.value })} />
            <span className="muted">Get it from the publisher directly, not from the package: a package cannot vouch for itself. A public key is not a secret.</span>
          </label>
          <div className="row">
            <button type="submit" data-testid="plugin-publisher-save">
              Trust this publisher
            </button>
            <button type="button" onClick={() => setAdding(false)}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <button type="button" data-testid="plugin-publisher-add" disabled={publishers.length >= MAX_PUBLISHERS} onClick={() => setAdding(true)}>
          Add a publisher
        </button>
      )}
      {settings.plugins.revoked.length > 0 && (
        <>
          <h4>Trust you withdrew</h4>
          <ul style={{ listStyle: 'none', padding: 0 }} data-testid="plugin-revoked">
            {settings.plugins.revoked.map((value) => (
              <li key={value} className="row">
                <span>{revokedText(value, settings, installed)}</span>
                <span className="spacer" />
                <button type="button" data-testid={`plugin-unrevoke-${value}`} onClick={() => void apply(unrevoke(settings, value))}>
                  Trust again
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      {problem !== null && (
        <p className="muted" role="alert" data-testid="plugin-publisher-problem">
          {problem}
        </p>
      )}
    </div>
  );
}

export function PluginsView() {
  const settings = useAppStore((s) => s.settings);
  const saveSettings = useAppStore((s) => s.saveSettings);
  const [installed, setInstalled] = useState<InstalledPlugin[]>([]);
  const [preview, setPreview] = useState<PluginInstallPreview | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);

  const refresh = useCallback((): void => {
    void window.waivebot.plugins
      .list()
      .then(setInstalled)
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    refresh();
    return window.waivebot.plugins.onChanged(refresh);
  }, [refresh]);

  if (settings === null) return null;

  const pick = async (): Promise<void> => {
    setPicking(true);
    setNote(null);
    try {
      // The folder is chosen in the system's own dialog, opened by the main process; this page never names a path.
      const next = await window.waivebot.plugins.pickAndPreview();
      if (next !== null) setPreview(next);
    } catch {
      setNote('The folder could not be looked at.');
    } finally {
      setPicking(false);
    }
  };

  return (
    <section className="feature-view" data-testid="plugins-view">
      <h3>Add-on packages</h3>
      <p className="muted">{PLUGINS_INTRO}</p>
      <p className="muted" data-testid="plugins-no-catalogue">
        {PLUGINS_NO_CATALOGUE}
      </p>
      {installed.length === 0 ? (
        <p className="muted" data-testid="plugins-none">
          No package is installed.
        </p>
      ) : (
        <ul className="card-list" data-testid="plugins-installed" style={{ listStyle: 'none', padding: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
          {installed.map((plugin) => (
            <InstalledRow key={plugin.name} plugin={plugin} settings={settings} save={saveSettings} refresh={refresh} />
          ))}
        </ul>
      )}
      {preview !== null ? (
        <Preview
          key={preview.previewId}
          preview={preview}
          onCancel={() => setPreview(null)}
          onInstalled={(message) => {
            setPreview(null);
            setNote(message);
            refresh();
          }}
        />
      ) : (
        <button type="button" data-testid="plugin-install" disabled={picking} onClick={() => void pick()}>
          {picking ? 'Looking…' : 'Install a package from a folder'}
        </button>
      )}
      {note !== null && (
        <p className="muted" role="status" data-testid="plugin-note">
          {note}
        </p>
      )}
      <Publishers settings={settings} save={saveSettings} installed={installed} refresh={refresh} />
    </section>
  );
}
