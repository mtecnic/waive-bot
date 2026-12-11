import { useEffect, useState } from 'react';
import type { McpAuthStatus, McpServerConfig, McpServerStatus } from '../../../../shared/mcp';
import type { Settings } from '../../../../shared/settings';
import { useAppStore } from '../../state/appStore';
import {
  addServer,
  authStatusText,
  buildServer,
  containedNote,
  setServerUncontained,
  UNCONTAINED_HELP,
  UNCONTAINED_LABEL,
  EMPTY_FORM,
  MAX_MCP_SERVERS,
  MCP_INTRO,
  MCP_SIGN_IN_NOTE,
  MCP_UNTESTED_NOTE,
  needsSignIn,
  removeServer,
  setBotTool,
  setServerEnabled,
  setToolAllowed,
  setToolReadOnly,
  signsIn,
  stateText,
  toolsToShow,
  withClientMetadataUrl,
} from './mcpModel';
import type { ServerForm } from './mcpModel';

/**
 * "Tool servers" on the "Web and add-ons" page, shown with simple mode off.
 *
 * Add a server (a program on this computer, or an address with an optional
 * key or a sign-in in the browser), see whether it is connected and whether its program is held in the
 * protective container, tick the tools bots may be offered and which of
 * them only read, choose which bots get each tool, reconnect.
 *
 * Tool names and descriptions come from the server. They are rendered as
 * text, in quotes, and are never treated as anything else. A key typed here
 * goes straight to the main process and is never kept in this page's state
 * after saving. A sign-in happens in the system browser, started by the
 * main process; this page only ever learns "signed in" or "not".
 */

const SAVE_FAILED = 'The change could not be saved. Please try again.';

type Save = (next: Settings) => Promise<boolean>;
type Change = (change: (current: Settings) => Settings) => Promise<boolean>;

/**
 * One change after another, each made to the settings as they are at that
 * moment. Ticks come faster than a save takes; a change computed from the
 * settings a row was drawn with would undo the tick before it.
 */
let pendingChange: Promise<unknown> = Promise.resolve();
const changeSettings: Change = (change) => {
  const run = pendingChange.then(async () => {
    const { settings, saveSettings } = useAppStore.getState();
    return settings === null ? false : saveSettings(change(settings));
  });
  pendingChange = run.catch(() => undefined);
  return run.catch(() => false);
};

/**
 * A tick that shows the owner's click at once and falls back to what is
 * really stored if saving fails. Settings are saved by the main process, so
 * the stored value arrives a moment after the click.
 */
function Tick({ testId, stored, disabled, onChange }: { testId: string; stored: boolean; disabled?: boolean; onChange(next: boolean): Promise<boolean> }) {
  const [shown, setShown] = useState(stored);
  useEffect(() => setShown(stored), [stored]);
  return (
    <input
      type="checkbox"
      data-testid={testId}
      checked={shown}
      disabled={disabled === true}
      onChange={(event) => {
        const next = event.target.checked;
        setShown(next);
        void onChange(next).then((ok) => {
          if (!ok) setShown(stored);
        });
      }}
    />
  );
}

/** One server: everything it shows comes from its props and from what main answers about the sign-in. */
export function ServerCard({ server, status, settings }: { server: McpServerConfig; status: McpServerStatus | undefined; settings: Settings }) {
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fromPackage = server.pluginName !== undefined;
  const tools = toolsToShow(server, status);
  const apply = async (change: (current: Settings) => Settings): Promise<boolean> => {
    const ok = await changeSettings(change);
    setProblem(ok ? null : SAVE_FAILED);
    return ok;
  };
  const reconnect = async (): Promise<void> => {
    setBusy(true);
    try {
      await window.waivebot.mcp.reconnect(server.id);
      setProblem(null);
    } catch {
      setProblem('The server could not be reached again just now.');
    } finally {
      setBusy(false);
    }
  };
  const oauth = signsIn(server);
  const [auth, setAuth] = useState<McpAuthStatus | null>(null);
  const [signingIn, setSigningIn] = useState(false);
  // Asked again whenever the entry or the connection changes: a sign-in that ended shows up as a failed connection.
  const authKey = `${server.id}|${JSON.stringify(server.transport)}|${status?.state ?? ''}`;
  useEffect(() => {
    if (!oauth) return;
    let live = true;
    void window.waivebot.mcp
      .authStatus(server.id)
      .then((next) => live && setAuth(next))
      .catch(() => live && setAuth({ id: server.id, needed: true, signedIn: false }));
    return () => {
      live = false;
    };
  }, [oauth, server.id, authKey]);
  const refreshAuth = async (): Promise<void> => {
    try {
      setAuth(await window.waivebot.mcp.authStatus(server.id));
    } catch {
      setAuth({ id: server.id, needed: true, signedIn: false });
    }
  };
  const signIn = async (): Promise<void> => {
    setSigningIn(true);
    setProblem(null);
    try {
      const result = await window.waivebot.mcp.signIn(server.id);
      if (!result.ok) setProblem(result.message ?? 'The sign-in did not finish. Nothing was saved.');
      await refreshAuth();
      // The server was last tried without this sign-in.
      if (result.ok) void window.waivebot.mcp.reconnect(server.id).catch(() => undefined);
    } catch {
      setProblem('The sign-in did not finish. Nothing was saved.');
    } finally {
      setSigningIn(false);
    }
  };
  const signOut = async (): Promise<void> => {
    setBusy(true);
    try {
      await window.waivebot.mcp.signOut(server.id);
      setProblem(null);
    } catch {
      setProblem('The sign-out could not be completed. Please try again.');
    } finally {
      await refreshAuth();
      setBusy(false);
    }
  };
  const where =
    server.transport.kind === 'stdio'
      ? `Starts the program: ${[server.transport.command, ...server.transport.args].join(' ')}`
      : `At the address: ${server.transport.url}${server.transport.auth === 'bearer' ? ' (with a saved key)' : oauth ? ' (you sign in in the browser)' : ''}`;

  return (
    <li className="card" data-testid={`mcp-server-${server.id}`}>
      <div className="card-head">
        <strong>{server.label}</strong>
        <span className={status?.state === 'ready' && server.enabled ? 'key-saved' : 'muted'} data-testid={`mcp-status-${server.id}`} data-state={server.enabled ? (status?.state ?? 'off') : 'off'}>
          {stateText(status, server.enabled)}
        </span>
        {fromPackage && <span className="muted">from the package “{server.pluginName}”</span>}
        <span className="spacer" />
        {!fromPackage && (
          <label className="row">
            <Tick testId={`mcp-enabled-${server.id}`} stored={server.enabled} onChange={(next) => apply((current) => setServerEnabled(current, server.id, next))} />
            In use
          </label>
        )}
        <button type="button" data-testid={`mcp-reconnect-${server.id}`} disabled={busy || !server.enabled} onClick={() => void reconnect()}>
          {busy ? 'Connecting…' : 'Reconnect'}
        </button>
        {!fromPackage && (
          // Removing the entry also removes its key: the main process deletes the key of an entry that is gone.
          <button type="button" className="danger" data-testid={`mcp-remove-${server.id}`} onClick={() => void apply((current) => removeServer(current, server.id))}>
            Remove
          </button>
        )}
      </div>
      <p className="muted" style={{ overflowWrap: 'anywhere' }}>
        {where}
      </p>
      {oauth && (
        <div className="row" style={{ flexWrap: 'wrap' }}>
          <span className={auth?.signedIn === true ? 'key-saved' : 'muted'} data-testid={`mcp-auth-status-${server.id}`} data-signed-in={auth === null ? 'unknown' : String(auth.signedIn)} data-needs-sign-in={String(needsSignIn(status))} role="status">
            {authStatusText(auth)}
          </span>
          {signingIn ? (
            <>
              <span className="muted">Finish signing in in your browser…</span>
              <button type="button" data-testid={`mcp-signin-cancel-${server.id}`} onClick={() => void window.waivebot.mcp.cancelSignIn().catch(() => undefined)}>
                Cancel
              </button>
            </>
          ) : (
            <button type="button" data-testid={`mcp-signin-${server.id}`} disabled={busy} onClick={() => void signIn()}>
              {auth?.signedIn === true ? 'Sign in again' : 'Sign in'}
            </button>
          )}
          {auth?.signedIn === true && !signingIn && (
            <button type="button" data-testid={`mcp-signout-${server.id}`} disabled={busy} onClick={() => void signOut()}>
              Sign out
            </button>
          )}
        </div>
      )}
      {server.enabled && status?.state === 'error' && status.error !== undefined && (
        <p className="muted" role="alert" data-testid={`mcp-error-${server.id}`}>
          {status.error}
        </p>
      )}
      <p className="muted" data-testid={`mcp-contained-note-${server.id}`} data-contained={status?.contained === undefined ? 'unknown' : String(status.contained)}>
        {containedNote(server, status)}
      </p>
      {server.transport.kind === 'stdio' && (
        <label className="row" title={UNCONTAINED_HELP}>
          <Tick testId={`mcp-uncontained-${server.id}`} stored={server.transport.runUncontained} onChange={(next) => apply((current) => setServerUncontained(current, server.id, next))} />
          {UNCONTAINED_LABEL}
          <span className="muted">{UNCONTAINED_HELP}</span>
        </label>
      )}
      {tools.length === 0 ? (
        <p className="muted" data-testid={`mcp-no-tools-${server.id}`}>
          {server.enabled ? 'The tools this server offers are listed here once it is connected.' : 'Switch the server on to see its tools.'}
        </p>
      ) : (
        <ul style={{ listStyle: 'none', padding: 0, display: 'flex', flexDirection: 'column', gap: 6 }} data-testid={`mcp-tools-${server.id}`}>
          {tools.map((tool) => {
            const allowed = server.toolAllowlist.includes(tool.name);
            const readOnly = server.readOnlyTools.includes(tool.name);
            return (
              <li key={tool.name}>
                <div className="row" style={{ flexWrap: 'wrap', gap: 12 }}>
                  <label className="row">
                    <Tick testId={`mcp-tool-${server.id}-${tool.name}`} stored={allowed} onChange={(next) => apply((current) => setToolAllowed(current, server.id, tool, next))} />
                    <span>
                      Bots may be offered “{tool.name}”
                    </span>
                  </label>
                  <label className="row">
                    <Tick testId={`mcp-tool-readonly-${server.id}-${tool.name}`} stored={readOnly} disabled={!allowed} onChange={(next) => apply((current) => setToolReadOnly(current, server.id, tool.name, next))} />
                    It only reads (do not ask each time)
                  </label>
                </div>
                {tool.description !== '' && (
                  <p className="muted" style={{ margin: '2px 0 0 24px', overflowWrap: 'anywhere' }}>
                    The server says: “{tool.description}”
                  </p>
                )}
                {tool.fields !== undefined && tool.fields.length > 0 && (
                  <p className="muted" data-testid={`mcp-tool-fields-${server.id}-${tool.name}`} style={{ margin: '2px 0 0 24px', overflowWrap: 'anywhere' }}>
                    A bot is also told the names of what it can fill in: {tool.fields.join(', ')}. Nothing else the server wrote about them is passed on.
                  </p>
                )}
                {allowed && (
                  <div className="row" style={{ flexWrap: 'wrap', gap: 12, margin: '2px 0 0 24px' }}>
                    <span className="muted">Give it to:</span>
                    {settings.bots.map((bot) => (
                      <label className="row" key={bot.id}>
                        <Tick
                          testId={`mcp-bot-${server.id}-${tool.name}-${bot.id}`}
                          stored={bot.tools.includes(tool.registeredName)}
                          onChange={(next) => apply((current) => setBotTool(current, bot.id, tool.registeredName, next))}
                        />
                        {bot.name}
                      </label>
                    ))}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {problem !== null && (
        <p className="muted" role="alert">
          {problem}
        </p>
      )}
    </li>
  );
}

function AddServer({ settings, save, onDone }: { settings: Settings; save: Save; onDone(): void }) {
  const [form, setForm] = useState<ServerForm>(EMPTY_FORM);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (patch: Partial<ServerForm>): void => setForm((current) => ({ ...current, ...patch }));

  const submit = async (): Promise<void> => {
    const built = buildServer(form, settings);
    if (!built.ok) return setProblem(built.message);
    setBusy(true);
    setProblem(null);
    try {
      // The entry first: a key can only be filed under an entry that exists, because it is tied to where that entry points.
      if (!(await save(addServer(settings, built.server)))) return setProblem(SAVE_FAILED);
      if (built.hasToken) {
        try {
          await window.waivebot.serviceSecrets.set('mcp', built.server.id, form.token.trim());
        } catch {
          // Without its key the entry is of no use; it is taken out again so nothing half set up is left behind.
          const current = useAppStore.getState().settings;
          if (current !== null) await save(removeServer(current, built.server.id));
          return setProblem('The key could not be stored safely on this computer, so the server was not added.');
        }
        // The server was first tried before its key was there.
        void window.waivebot.mcp.reconnect(built.server.id).catch(() => undefined);
      }
      // The key leaves this page's memory as soon as it is stored. It is never read back.
      setForm(EMPTY_FORM);
      onDone();
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="add-provider"
      data-testid="mcp-add-form"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <label>
        Name
        <input type="text" data-testid="mcp-label" value={form.label} maxLength={80} autoComplete="off" onChange={(event) => set({ label: event.target.value })} />
      </label>
      <label>
        Where it is
        <select data-testid="mcp-kind" value={form.kind} onChange={(event) => set({ kind: event.target.value === 'http' ? 'http' : 'stdio' })}>
          <option value="stdio">A program on this computer</option>
          <option value="http">An address on the internet or your network</option>
        </select>
      </label>
      {form.kind === 'stdio' ? (
        <>
          <label>
            Program to start
            <input type="text" data-testid="mcp-command" value={form.command} placeholder="npx" spellCheck={false} autoComplete="off" onChange={(event) => set({ command: event.target.value })} />
          </label>
          <label>
            Its arguments
            <input type="text" data-testid="mcp-args" value={form.args} placeholder="-y some-tool-server" spellCheck={false} autoComplete="off" onChange={(event) => set({ args: event.target.value })} />
            <span className="muted">Separated by spaces. Put quotes around one that has a space in it.</span>
          </label>
          <label>
            Settings of this computer it may read (optional)
            <input type="text" data-testid="mcp-env" value={form.env} placeholder="CRM_REGION, TZ" spellCheck={false} autoComplete="off" onChange={(event) => set({ env: event.target.value })} />
            <span className="muted">Names of environment variables. The program sees nothing else of this computer's settings, and never one whose name looks like a key or password.</span>
          </label>
          <label className="row" style={{ flexDirection: 'row' }}>
            <input type="checkbox" data-testid="mcp-network" checked={form.network} onChange={(event) => set({ network: event.target.checked })} />
            Let this program use the internet (it cannot be limited to particular sites)
          </label>
        </>
      ) : (
        <>
          <label>
            Address
            <input type="text" data-testid="mcp-url" value={form.url} placeholder="https://tools.example/mcp" spellCheck={false} autoComplete="off" onChange={(event) => set({ url: event.target.value })} />
            <span className="muted">The app talks only to this address. If the server sends it on to a different site, it stops.</span>
          </label>
          <label>
            How the server knows it is you
            <select data-testid="mcp-access" value={form.access} onChange={(event) => set({ access: event.target.value === 'sign-in' ? 'sign-in' : 'key', token: '' })}>
              <option value="key">With a key, or nothing at all</option>
              <option value="sign-in">Sign in in the browser</option>
            </select>
          </label>
          {form.access === 'key' ? (
            <label>
              Key (if the server gave you one)
              <input type="password" data-testid="mcp-token" value={form.token} spellCheck={false} autoComplete="off" onChange={(event) => set({ token: event.target.value })} />
              <span className="muted">The key is stored protected on this computer and is not shown again. A bot never sees it.</span>
            </label>
          ) : (
            <label>
              Client id (if the server&apos;s provider gave you one)
              <input type="text" data-testid="mcp-client-id" value={form.clientId} maxLength={512} spellCheck={false} autoComplete="off" onChange={(event) => set({ clientId: event.target.value })} />
              <span className="muted" data-testid="mcp-signin-note">
                {MCP_SIGN_IN_NOTE} After adding the server, press “Sign in” beside it.
              </span>
            </label>
          )}
        </>
      )}
      {problem !== null && (
        <p className="muted" role="alert" data-testid="mcp-add-problem">
          {problem}
        </p>
      )}
      <div className="row">
        <button type="submit" data-testid="mcp-save" disabled={busy}>
          {busy ? 'Saving…' : 'Add this server'}
        </button>
        <button type="button" onClick={onDone}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/**
 * Where the app's own client document is published, for owners who host
 * one. Most never will: a client id from the server's provider does the
 * same job. Shown only when a server signs in.
 */
export function ClientDocument({ settings }: { settings: Settings }) {
  const stored = settings.mcp.clientMetadataUrl ?? '';
  const [value, setValue] = useState(stored);
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => setValue(stored), [stored]);
  const save = async (): Promise<void> => {
    const built = withClientMetadataUrl(settings, value);
    if (built === null) return setNote('That address cannot be used. It has to start with https://');
    const ok = await changeSettings((current) => withClientMetadataUrl(current, value) ?? current);
    setNote(ok ? 'Saved.' : SAVE_FAILED);
  };
  return (
    <details data-testid="mcp-client-document">
      <summary>If a server asks for a “client document” instead of a client id</summary>
      <label>
        Address of this app&apos;s client document
        <input type="text" data-testid="mcp-client-metadata-url" value={value} placeholder="https://your-site.example/waivebot-client.json" spellCheck={false} autoComplete="off" maxLength={2048} onChange={(event) => setValue(event.target.value)} />
        <span className="muted">
          Some sign-in services accept the address of a small file that describes the app, in place of a client id. If you publish such a file on your own site, enter its address here. Leave this empty otherwise. Nothing is published or
          registered by the app itself.
        </span>
      </label>
      <div className="row">
        <button type="button" data-testid="mcp-client-metadata-save" disabled={value.trim() === stored} onClick={() => void save()}>
          Save
        </button>
        {note !== null && (
          <span className="muted" role="status">
            {note}
          </span>
        )}
      </div>
    </details>
  );
}

export function McpView() {
  const settings = useAppStore((s) => s.settings);
  const saveSettings = useAppStore((s) => s.saveSettings);
  const [statuses, setStatuses] = useState<McpServerStatus[]>([]);
  const [adding, setAdding] = useState(false);

  useEffect(() => {
    let live = true;
    void window.waivebot.mcp
      .status()
      .then((next) => live && setStatuses(next))
      .catch(() => undefined);
    const stop = window.waivebot.mcp.onStatus((next) => live && setStatuses(next));
    return () => {
      live = false;
      stop();
    };
  }, []);

  if (settings === null) return null;
  const servers = settings.mcp.servers;
  return (
    <section className="feature-view" data-testid="mcp-view">
      <h3>Tool servers</h3>
      <p className="muted">{MCP_INTRO}</p>
      {servers.length === 0 ? (
        <p className="muted" data-testid="mcp-none">
          No tool server is set up.
        </p>
      ) : (
        <ul className="card-list" data-testid="mcp-servers" style={{ listStyle: 'none', padding: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
          {servers.map((server) => (
            <ServerCard key={server.id} server={server} status={statuses.find((status) => status.id === server.id)} settings={settings} />
          ))}
        </ul>
      )}
      {servers.some(signsIn) && <ClientDocument settings={settings} />}
      {adding ? (
        <AddServer settings={settings} save={saveSettings} onDone={() => setAdding(false)} />
      ) : (
        <button type="button" data-testid="mcp-add" disabled={servers.length >= MAX_MCP_SERVERS} onClick={() => setAdding(true)}>
          Add a tool server
        </button>
      )}
      <p className="muted" data-testid="mcp-untested-note">
        {MCP_UNTESTED_NOTE}
      </p>
    </section>
  );
}
