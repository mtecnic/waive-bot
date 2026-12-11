import { connectorToolName, FILES_TOOL_READ } from '../../../../shared/connectorTools';
import type { FolderWhen } from './schedule';

export interface FolderFieldsProps {
  folder: FolderWhen;
  onChange(next: FolderWhen): void;
  /** The connections of kind 'files' there are. */
  connectors: readonly { id: string; name: string; enabled: boolean; folders: number }[];
  botName: string;
  /** The tools of the bot this task belongs to. */
  botTools: readonly string[];
  onOpenData(): void;
}

export const FOLDER_FIELDS_COPY = {
  legend: 'Which new files start this task',
  none: 'No folders are shared yet. Add one under “Your data”, in “Folders of spreadsheets and files”, then come back to Scheduled tasks. What you have typed here is kept while you do that.',
  how: 'The app looks into the folders about twice a minute while it is open. A file counts as new once it has stopped changing, so one that is still being copied in is left alone. Files that were already there when you save this task do not start it.',
  safety: 'The bot is told the name of the file that arrived, as information. What is in a file is information too and can never approve anything.',
  cannotRead: (bot: string): string => `${bot} is not allowed to read files from these folders yet, so it would be told a file arrived and could not open it. Tick “Read files” for it under “Your data”.`,
} as const;

/** The fields of "When a new file arrives in a shared folder". */
export function FolderFields({ folder, onChange, connectors, botName, botTools, onOpenData }: FolderFieldsProps) {
  const usable = connectors.filter((connector) => connector.enabled);
  const chosen = usable.find((connector) => connector.id === folder.connectorId);
  return (
    <fieldset className="routine-mail" data-testid="routine-folder-fields">
      <legend>{FOLDER_FIELDS_COPY.legend}</legend>
      {usable.length === 0 ? (
        <div className="routines-banner warn" data-testid="routine-folder-none" role="status">
          <p>{FOLDER_FIELDS_COPY.none}</p>
          <button type="button" data-testid="routine-folder-open-data" onClick={onOpenData}>
            Open “Your data”
          </button>
        </div>
      ) : (
        <label>
          Shared folders
          <select data-testid="routine-folder-connector" value={folder.connectorId} onChange={(event) => onChange({ ...folder, connectorId: event.target.value })}>
            <option value="">Choose shared folders</option>
            {usable.map((connector) => (
              <option key={connector.id} value={connector.id}>
                {connector.name} ({connector.folders} {connector.folders === 1 ? 'folder' : 'folders'})
              </option>
            ))}
            {/* A saved task whose folders have gone still shows what it is set to, so the owner can see why it does not start. */}
            {folder.connectorId !== '' && chosen === undefined && <option value={folder.connectorId}>Folders that are no longer shared</option>}
          </select>
        </label>
      )}
      {chosen !== undefined && !botTools.includes(connectorToolName(chosen.id, FILES_TOOL_READ)) && (
        <p className="routines-banner warn" data-testid="routine-folder-cannot-read" role="status">
          {FOLDER_FIELDS_COPY.cannotRead(botName)}
        </p>
      )}
      <label>
        Only files ending in (leave empty for every file)
        <input data-testid="routine-folder-suffixes" value={folder.suffixes} maxLength={120} placeholder=".csv, .xlsx" spellCheck={false} onChange={(event) => onChange({ ...folder, suffixes: event.target.value })} />
      </label>
      <p className="muted">{FOLDER_FIELDS_COPY.how}</p>
      <p className="muted" data-testid="routine-folder-safety">
        {FOLDER_FIELDS_COPY.safety}
      </p>
    </fieldset>
  );
}
