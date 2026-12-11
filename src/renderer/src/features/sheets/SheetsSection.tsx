import { useState } from 'react';
import type { FilesConnector } from '../../../../shared/connectors';
import { filesAllowAppend } from '../../../../shared/connectors';
import type { Settings } from '../../../../shared/settings';
import { useAppStore } from '../../state/appStore';
import { removeConnector } from '../connectors/model';
import { addFolder, botAccess, filesConnectors, newFilesConnector, saveFiles, SHEETS_COPY, withAppend, withBotAccess, withoutFolder } from './sheetsModel';
import './sheets.css';

export interface SheetsSectionProps {
  settings: Settings;
  /** Saves settings; false when the save failed. */
  saveSettings: (next: Settings) => Promise<boolean>;
}

/**
 * On the "Your data" page: folders of spreadsheets and files shared with
 * bots (C4). A folder is chosen in the system's own dialog; this page never
 * names one itself. Every change is saved as it is made.
 */
export function SheetsSection({ settings, saveSettings }: SheetsSectionProps) {
  const setView = useAppStore((s) => s.setView);
  const [problem, setProblem] = useState<string | null>(null);
  const shared = filesConnectors(settings);

  const save = async (next: Settings): Promise<void> => {
    setProblem(null);
    if (!(await saveSettings(next))) setProblem(SHEETS_COPY.saveFailed);
  };
  const pick = (): Promise<string | null> => window.waivebot.app.pickFolder('watched-folder').catch(() => null);

  const addGroup = async (): Promise<void> => {
    const path = await pick();
    if (path === null) return;
    await save(saveFiles(settings, newFilesConnector(settings, path)));
  };
  const addTo = async (connector: FilesConnector): Promise<void> => {
    const path = await pick();
    if (path === null) return;
    const changed = addFolder(connector, path);
    if (!changed.ok) return setProblem(changed.message);
    await save(saveFiles(settings, changed.connector));
  };

  return (
    <section className="sheets-section" data-testid="sheets-section" aria-labelledby="sheets-title">
      <h3 id="sheets-title">{SHEETS_COPY.title}</h3>
      <p className="muted">{SHEETS_COPY.intro}</p>
      <p className="muted" data-testid="files-xlsx-note">
        {SHEETS_COPY.xlsx}
      </p>
      {problem !== null && (
        <p className="connector-error" role="alert" data-testid="files-problem">
          {problem}
        </p>
      )}
      {shared.length === 0 && (
        <p className="muted" data-testid="files-none">
          {SHEETS_COPY.none}
        </p>
      )}
      {shared.map((connector) => (
        <div key={connector.id} className="sheets-group" data-testid="files-connector" data-connector-id={connector.id}>
          <div className="sheets-group-head">
            <input
              className="sheets-name"
              aria-label="Name of these shared folders"
              data-testid="files-connector-name"
              defaultValue={connector.name}
              maxLength={80}
              onBlur={(event) => {
                const name = event.target.value.trim();
                if (name !== '' && name !== connector.name) void save(saveFiles(settings, { ...connector, name }));
              }}
            />
            <label className="sheets-check">
              <input type="checkbox" data-testid="files-connector-enabled" checked={connector.enabled} onChange={(event) => void save(saveFiles(settings, { ...connector, enabled: event.target.checked }))} />
              Switched on
            </label>
          </div>
          <ol className="sheets-folders">
            {connector.folders.map((folder, index) => (
              <li key={folder.path} data-testid={`files-folder-${index + 1}`}>
                <span className="sheets-path">{folder.path}</span>
                <label className="sheets-check">
                  <input type="checkbox" data-testid={`files-allow-append-${index + 1}`} checked={folder.append} onChange={(event) => void save(saveFiles(settings, withAppend(connector, index, event.target.checked)))} />
                  {SHEETS_COPY.append}
                </label>
                <button type="button" className="ghost" data-testid={`files-folder-remove-${index + 1}`} onClick={() => void save(withoutFolder(settings, connector, index))}>
                  Stop sharing this folder
                </button>
              </li>
            ))}
          </ol>
          {filesAllowAppend(connector) && <p className="muted">{SHEETS_COPY.appendWhy}</p>}
          <div className="row">
            <button type="button" data-testid="files-folder-pick" onClick={() => void addTo(connector)}>
              {SHEETS_COPY.addAnother}
            </button>
            <button type="button" className="danger" data-testid="files-connector-remove" onClick={() => void save(removeConnector(settings, connector.id))}>
              {SHEETS_COPY.remove}
            </button>
          </div>
          <fieldset className="sheets-bots">
            <legend>{SHEETS_COPY.bots}</legend>
            <ul>
              {settings.bots.map((bot) => {
                const access = botAccess(bot, connector);
                return (
                  <li key={bot.id}>
                    <span className="sheets-bot">{bot.name}</span>
                    <label className="sheets-check">
                      <input type="checkbox" data-testid="files-bot-read" data-bot={bot.id} checked={access.read} onChange={(event) => void save(withBotAccess(settings, connector.id, bot.id, { read: event.target.checked, append: event.target.checked && access.append }))} />
                      {SHEETS_COPY.read}
                    </label>
                    {filesAllowAppend(connector) && (
                      <label className="sheets-check">
                        <input type="checkbox" data-testid="files-bot-append" data-bot={bot.id} checked={access.append} onChange={(event) => void save(withBotAccess(settings, connector.id, bot.id, { read: access.read || event.target.checked, append: event.target.checked }))} />
                        {SHEETS_COPY.addRows}
                      </label>
                    )}
                  </li>
                );
              })}
            </ul>
          </fieldset>
        </div>
      ))}
      <div className="row">
        <button type="button" data-testid="files-connector-add" onClick={() => void addGroup()}>
          {SHEETS_COPY.add}
        </button>
      </div>
      <p className="muted">{SHEETS_COPY.limits}</p>
      <p className="muted">
        {SHEETS_COPY.watch}{' '}
        <button type="button" className="ob-link" data-testid="files-open-routines" onClick={() => setView('routines')}>
          Open Scheduled tasks
        </button>
      </p>
    </section>
  );
}
