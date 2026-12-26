import { useState } from 'react';
import type { ConnectorConfig, DatabaseConnector, HttpApiConnector } from '../../../../shared/connectors';
import type { Settings } from '../../../../shared/settings';
import { SHOP_PRESETS, shopPreset } from '../../../../shared/shopPresets';
import type { ShopPresetId } from '../../../../shared/shopPresets';
import { DatabaseConnectorEditor } from '../databases/DatabaseConnectorEditor';
import { DatabaseTools } from '../databases/DatabaseTools';
import { EmptyHint } from '../../shell/EmptyHint';
import { useAppStore } from '../../state/appStore';
import { BotGrants } from './BotGrants';
import { SheetsSection } from '../sheets/SheetsSection';
import { GOOGLE_SHEETS_CHOICE, GoogleSheetsEditor } from './GoogleSheetsEditor';
import { QUICKBOOKS_CHOICE, QuickBooksEditor } from './QuickBooksEditor';
import { HttpConnectorEditor } from './HttpConnectorEditor';
import { PresetConnectorEditor } from './PresetConnectorEditor';
import { botsUsing, removeConnector, saveConnector, uniqueConnectorId } from './model';
import './connectors.css';

type Open = { kind: 'none' } | { kind: 'choose' } | { kind: 'new-api' } | { kind: 'new-database' } | { kind: 'new-sheets' } | { kind: 'new-quickbooks' } | { kind: 'new-preset'; preset: ShopPresetId } | { kind: 'connector'; id: string; all?: boolean };

const ENGINE_WORDS: Record<DatabaseConnector['engine'], string> = { sqlite: 'SQLite file', postgresql: 'PostgreSQL', mysql: 'MySQL or MariaDB', mssql: 'SQL Server' };

function hintFor(connector: ConnectorConfig, bots: number): string {
  const what =
    connector.kind === 'database'
      ? `Database (${ENGINE_WORDS[connector.engine]})`
      : connector.kind === 'files'
        ? `Shared ${connector.folders.length === 1 ? 'folder' : 'folders'}`
        : connector.kind === 'google-sheets'
          ? `Google Sheets, ${connector.spreadsheets.length} ${connector.spreadsheets.length === 1 ? 'spreadsheet' : 'spreadsheets'}`
          : connector.kind === 'quickbooks'
            ? `QuickBooks, ${connector.books === 'test' ? 'the test company' : 'your real books'}`
            : `${connector.preset !== undefined ? shopPreset(connector.preset).name : 'Web service'}, ${connector.operations.length} ${connector.operations.length === 1 ? 'action' : 'actions'}`;
  const who = bots === 0 ? 'no bot uses it yet' : bots === 1 ? 'used by 1 bot' : `used by ${bots} bots`;
  return `${what}; ${connector.enabled ? who : 'switched off'}`;
}

export interface PageProps {
  settings: Settings;
  /** Saves settings; false when the save failed. */
  saveSettings: (next: Settings) => Promise<boolean>;
}

/** Which bots may use a database, and deleting it. The database's own form and tools come from the databases feature. */
function DatabasePage({ settings, saveSettings, connector, onClose }: PageProps & { connector: DatabaseConnector; onClose: () => void }) {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const allowed = new Set(botsUsing(settings, connector));

  const store = async (next: DatabaseConnector, bots: readonly string[]): Promise<void> => {
    // The id is the first half of every tool name and of where sign-in details are kept: an edit never changes it.
    const ok = await saveSettings(saveConnector(settings, { ...next, id: connector.id }, bots));
    setProblem(ok ? null : 'The change could not be saved. Please try again.');
  };

  return (
    <div className="connector-editor" data-testid="connector-editor" data-connector-id={connector.id}>
      <h3>{connector.name}</h3>
      <DatabaseConnectorEditor connector={connector} onSave={(next) => void store(next, [...allowed])} onCancel={onClose} />
      <DatabaseTools connector={connector} onTrustCertificate={(sha256) => void store({ ...connector, tlsPinnedCertSha256: sha256 }, [...allowed])} />
      <BotGrants
        bots={settings.bots}
        allowed={allowed}
        onToggle={(botId, on) => {
          const next = new Set(allowed);
          if (on) next.add(botId);
          else next.delete(botId);
          void store(connector, [...next]);
        }}
      />
      {problem !== null && (
        <p className="connector-error" role="alert">
          {problem}
        </p>
      )}
      <div className="row connector-actions">
        <button type="button" onClick={onClose}>
          Close
        </button>
        <span className="spacer" />
        {confirmDelete ? (
          <>
            <span className="muted">Delete this connection and its stored sign-in details? The database itself is not touched.</span>
            <button
              type="button"
              className="danger"
              data-testid="connector-delete-confirm"
              onClick={() => {
                void saveSettings(removeConnector(settings, connector.id)).then((ok) => (ok ? onClose() : setProblem('The connection could not be deleted. Please try again.')));
              }}
            >
              Yes, delete it
            </button>
            <button type="button" onClick={() => setConfirmDelete(false)}>
              Keep it
            </button>
          </>
        ) : (
          <button type="button" className="danger" data-testid="connector-delete" onClick={() => setConfirmDelete(true)}>
            Delete
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * The "Your data" page: the owner's own web services and databases,
 * connected so that chosen bots can look things up in them and, with a yes
 * each time, change things.
 */
export function ConnectorsView() {
  const settings = useAppStore((s) => s.settings);
  const saveSettings = useAppStore((s) => s.saveSettings);
  if (settings === null) {
    return (
      <section className="feature-view connectors-view" data-testid="connectors-view">
        <h2>Your data</h2>
        <p className="muted">Loading…</p>
      </section>
    );
  }
  return <ConnectorsPage settings={settings} saveSettings={saveSettings} />;
}

/** The page itself, given the settings it shows and the way to save them. */
export function ConnectorsPage({ settings, saveSettings }: PageProps) {
  const [open, setOpen] = useState<Open>({ kind: 'none' });
  // Changes when the owner opens another connection, so a form never carries one connection's typing into the next.
  const [formKey, setFormKey] = useState(0);
  const [problem, setProblem] = useState<string | null>(null);

  const show = (next: Open): void => {
    setOpen(next);
    setFormKey((key) => key + 1);
    setProblem(null);
  };
  const current = open.kind === 'connector' ? settings.connectors.find((connector) => connector.id === open.id) : undefined;
  // Shared folders have a section of their own below; this list is the services and databases.
  const listed = settings.connectors.filter((connector) => connector.kind !== 'files');

  const addDatabase = async (database: DatabaseConnector): Promise<void> => {
    const id = uniqueConnectorId(settings.connectors.map((connector) => connector.id), database.id !== '' ? database.id : database.name);
    const ok = await saveSettings(saveConnector(settings, { ...database, id }, []));
    if (ok) show({ kind: 'connector', id });
    else setProblem('The database connection could not be saved. Please try again.');
  };

  const addButton = (
    <button type="button" data-testid="connector-add" onClick={() => show({ kind: 'choose' })}>
      Add a connection
    </button>
  );

  return (
    <section className="feature-view connectors-view" data-testid="connectors-view">
      <h2>Your data</h2>
      <p className="muted">
        Connect the systems your business already uses, such as a shop, a booking tool or a database, so that the bots you choose can look things up in them. A bot can only change something there after you have seen exactly what it wants to send and said yes, every time, unless you set that bot to Full auto on the Bots page. A smart home has rules of its own, shown when you connect it: lights can run by themselves, a lock or a door always asks.
      </p>

      <div className="connectors-columns">
        <div className="connectors-list-pane">
          {listed.length === 0 && (
            <EmptyHint icon="connectors" action={addButton}>
              <p className="muted" data-testid="connectors-empty">
                Nothing is connected yet.
              </p>
            </EmptyHint>
          )}
          <ul className="connectors-list" aria-label="Your connections">
            {listed.map((connector) => (
              <li key={connector.id}>
                <button
                  type="button"
                  className={open.kind === 'connector' && open.id === connector.id ? 'connector-row connector-row-open' : 'connector-row'}
                  data-testid="connector-row"
                  data-connector-id={connector.id}
                  aria-current={open.kind === 'connector' && open.id === connector.id ? 'true' : undefined}
                  onClick={() => show({ kind: 'connector', id: connector.id })}
                >
                  <span className="connector-row-name">{connector.name}</span>
                  <span className="muted connector-row-hint">{hintFor(connector, botsUsing(settings, connector).length)}</span>
                </button>
              </li>
            ))}
          </ul>
          {listed.length > 0 && addButton}
        </div>

        <div className="connectors-detail">
          {open.kind === 'none' && listed.length > 0 && <p className="muted">Choose a connection on the left, or add one.</p>}
          {open.kind === 'choose' && (
            <div className="connector-editor" data-testid="connector-choose">
              <h3>What do you want to connect?</h3>
              {SHOP_PRESETS.map((preset) => (
                <button key={preset.id} type="button" className="connector-choice" data-testid={`connector-add-${preset.id}`} onClick={() => show({ kind: 'new-preset', preset: preset.id })}>
                  <strong>{preset.name}</strong>
                  <span className="muted">{preset.about}</span>
                </button>
              ))}
              <button type="button" className="connector-choice" data-testid="connector-add-google-sheets" onClick={() => show({ kind: 'new-sheets' })}>
                <strong>{GOOGLE_SHEETS_CHOICE.name}</strong>
                <span className="muted">{GOOGLE_SHEETS_CHOICE.about}</span>
              </button>
              <button type="button" className="connector-choice" data-testid="connector-add-quickbooks" onClick={() => show({ kind: 'new-quickbooks' })}>
                <strong>{QUICKBOOKS_CHOICE.name}</strong>
                <span className="muted">{QUICKBOOKS_CHOICE.about}</span>
              </button>
              <button type="button" className="connector-choice" data-testid="connector-add-api" onClick={() => show({ kind: 'new-api' })}>
                <strong>Another web service (API)</strong>
                <span className="muted">An online tool or a program on your network that other software can talk to: a shop, a booking system, an accounting package.</span>
              </button>
              <button type="button" className="connector-choice" data-testid="connector-add-database" onClick={() => show({ kind: 'new-database' })}>
                <strong>A database</strong>
                <span className="muted">Tables of your own data. Bots can read from it; changing it is off unless you allow it, and then asks you each time.</span>
              </button>
              <div className="row">
                <button type="button" onClick={() => show({ kind: 'none' })}>
                  Cancel
                </button>
              </div>
            </div>
          )}
          {open.kind === 'new-api' && <HttpConnectorEditor key={formKey} settings={settings} saveSettings={saveSettings} onSaved={(id) => setOpen({ kind: 'connector', id })} onClose={() => show({ kind: 'none' })} />}
          {open.kind === 'new-database' && (
            <div className="connector-editor" data-testid="connector-editor">
              <h3>A database</h3>
              <DatabaseConnectorEditor key={formKey} onSave={(database) => void addDatabase(database)} onCancel={() => show({ kind: 'none' })} />
            </div>
          )}
          {(open.kind === 'new-preset' || (current?.kind === 'http-api' && current.preset !== undefined && open.kind === 'connector' && open.all !== true)) && (
            <PresetConnectorEditor
              key={formKey}
              preset={shopPreset(open.kind === 'new-preset' ? open.preset : ((current as HttpApiConnector).preset as ShopPresetId))}
              settings={settings}
              saveSettings={saveSettings}
              {...(current?.kind === 'http-api' ? { saved: current } : {})}
              onSaved={(id) => setOpen({ kind: 'connector', id })}
              onAllSettings={() => {
                if (current !== undefined) show({ kind: 'connector', id: current.id, all: true });
              }}
              onClose={() => show({ kind: 'none' })}
            />
          )}
          {current?.kind === 'http-api' && (current.preset === undefined || (open.kind === 'connector' && open.all === true)) && <HttpConnectorEditor key={formKey} settings={settings} saveSettings={saveSettings} saved={current} onSaved={() => undefined} onClose={() => show({ kind: 'none' })} />}
          {(open.kind === 'new-sheets' || current?.kind === 'google-sheets') && (
            <GoogleSheetsEditor
              key={formKey}
              settings={settings}
              saveSettings={saveSettings}
              {...(current?.kind === 'google-sheets' ? { saved: current } : {})}
              onSaved={(id) => setOpen({ kind: 'connector', id })}
              onClose={() => show({ kind: 'none' })}
            />
          )}
          {(open.kind === 'new-quickbooks' || current?.kind === 'quickbooks') && (
            <QuickBooksEditor
              key={formKey}
              settings={settings}
              saveSettings={saveSettings}
              {...(current?.kind === 'quickbooks' ? { saved: current } : {})}
              onSaved={(id) => setOpen({ kind: 'connector', id })}
              onClose={() => show({ kind: 'none' })}
            />
          )}
          {current?.kind === 'database' && <DatabasePage key={formKey} settings={settings} saveSettings={saveSettings} connector={current} onClose={() => show({ kind: 'none' })} />}
          {problem !== null && (
            <p className="connector-error" role="alert">
              {problem}
            </p>
          )}
        </div>
      </div>
      <SheetsSection settings={settings} saveSettings={saveSettings} />
    </section>
  );
}
