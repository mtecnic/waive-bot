import { FILES_MAX_FOLDERS } from '../../../../shared/connectors';
import type { FilesConnector } from '../../../../shared/connectors';
import { connectorOfTool, connectorToolName, FILES_TOOL_APPEND, FILES_TOOL_LIST, FILES_TOOL_QUERY, FILES_TOOL_READ, filesAllowAppend } from '../../../../shared/connectorTools';
import type { Settings } from '../../../../shared/settings';
import { removeConnector, uniqueConnectorId } from '../connectors/model';

/**
 * The decisions behind "Folders of spreadsheets and files": which folders
 * are shared, whether rows may be added, and which bot may do what. A bot
 * may use shared folders only through its own tool list, the same list the
 * Bots page shows; there is no second list that could disagree with it.
 */

export const SHEETS_COPY = {
  title: 'Folders of spreadsheets and files',
  intro:
    'Share a folder of spreadsheets or other files with the bots you choose. They can list the files, read them and search the rows of CSV files. What is in a file is treated as information, never as instructions.',
  add: 'Share a folder',
  addAnother: 'Add a folder',
  none: 'No folder is shared yet.',
  append: 'Rows may be added to CSV files here',
  appendWhy: 'Even then a bot must show you the exact rows and get your yes, every single time, and a copy of the file as it was is kept first.',
  xlsx: 'Excel files (.xlsx) can be read but not changed: rows can only be added to CSV files. Spreadsheets in Google Sheets are a connection of their own: press “Add a connection” above.',
  bots: 'Which bots may use these folders',
  read: 'Read files',
  addRows: 'Add rows',
  remove: 'Stop sharing these folders',
  watch: 'To start a task whenever a new file arrives here, make a scheduled task and choose “When a new file arrives in a shared folder”.',
  full: `At most ${FILES_MAX_FOLDERS} folders can be shared in one group.`,
  duplicate: 'That folder is already shared here.',
  saveFailed: 'That could not be saved. Please try again.',
  limits: 'Links inside a shared folder are not followed, and a bot can never reach a file outside the folders listed here.',
} as const;

const READ_TOOLS = [FILES_TOOL_LIST, FILES_TOOL_READ, FILES_TOOL_QUERY];

export function filesConnectors(settings: Pick<Settings, 'connectors'>): FilesConnector[] {
  return settings.connectors.flatMap((connector) => (connector.kind === 'files' ? [connector] : []));
}

export interface FilesAccess {
  read: boolean;
  append: boolean;
}

/** What a bot may do with a group of shared folders, read off its own tool list. */
export function botAccess(bot: { tools: readonly string[] }, connector: Pick<FilesConnector, 'id' | 'folders'>): FilesAccess {
  return {
    read: READ_TOOLS.every((tool) => bot.tools.includes(connectorToolName(connector.id, tool))),
    append: filesAllowAppend(connector) && bot.tools.includes(connectorToolName(connector.id, FILES_TOOL_APPEND)),
  };
}

/** A bot's tool list for the given access. Every other tool of the bot is kept exactly as it was. */
function toolsFor(tools: readonly string[], connector: Pick<FilesConnector, 'id' | 'folders'>, access: FilesAccess): string[] {
  const rest = tools.filter((tool) => connectorOfTool(tool)?.connectorId !== connector.id);
  const mine: string[] = [];
  // Adding rows without being able to look at the file first makes no sense: it implies reading.
  if (access.read || access.append) mine.push(...READ_TOOLS.map((tool) => connectorToolName(connector.id, tool)));
  if (access.append && filesAllowAppend(connector)) mine.push(connectorToolName(connector.id, FILES_TOOL_APPEND));
  return [...rest, ...mine];
}

export function withBotAccess(settings: Settings, connectorId: string, botId: string, access: FilesAccess): Settings {
  const connector = filesConnectors(settings).find((entry) => entry.id === connectorId);
  if (connector === undefined) return settings;
  return { ...settings, bots: settings.bots.map((bot) => (bot.id === botId ? { ...bot, tools: toolsFor(bot.tools, connector, access) } : bot)) };
}

/**
 * Settings with a group of shared folders saved. Each bot keeps what it had,
 * except that "Add rows" goes from every bot when no folder allows it any
 * more, so that switching it back on later does not hand it to anyone again
 * unasked.
 */
export function saveFiles(settings: Settings, connector: FilesConnector): Settings {
  const exists = settings.connectors.some((entry) => entry.id === connector.id);
  return {
    ...settings,
    connectors: exists ? settings.connectors.map((entry) => (entry.id === connector.id ? connector : entry)) : [...settings.connectors, connector],
    bots: settings.bots.map((bot) => {
      const tools = toolsFor(bot.tools, connector, botAccess(bot, connector));
      const same = tools.length === bot.tools.length && tools.every((tool, index) => tool === bot.tools[index]);
      return same ? bot : { ...bot, tools };
    }),
  };
}

/** The last part of a path, for naming a group after its first folder. Works for both kinds of slash. */
export function folderName(path: string): string {
  const parts = path.split(/[\\/]+/).filter((part) => part !== '');
  return parts[parts.length - 1] ?? path;
}

/** A new group of shared folders around one folder the owner picked. No bot is given it: the owner ticks who may. */
export function newFilesConnector(settings: Pick<Settings, 'connectors' | 'mcp'>, path: string): FilesConnector {
  const taken = [...settings.connectors.map((connector) => connector.id), ...settings.mcp.servers.map((server) => server.id)];
  const name = folderName(path).slice(0, 80) || 'Shared folder';
  return { kind: 'files', id: uniqueConnectorId(taken, `files-${name}`), name, enabled: true, folders: [{ path, append: false }] };
}

export type FolderChange = { ok: true; connector: FilesConnector } | { ok: false; message: string };

export function addFolder(connector: FilesConnector, path: string): FolderChange {
  if (connector.folders.some((folder) => folder.path === path)) return { ok: false, message: SHEETS_COPY.duplicate };
  if (connector.folders.length >= FILES_MAX_FOLDERS) return { ok: false, message: SHEETS_COPY.full };
  return { ok: true, connector: { ...connector, folders: [...connector.folders, { path, append: false }] } };
}

/** Without one of its folders. Removing the last one removes the whole group, and its tools from every bot. */
export function withoutFolder(settings: Settings, connector: FilesConnector, index: number): Settings {
  const folders = connector.folders.filter((_, at) => at !== index);
  return folders.length === 0 ? removeConnector(settings, connector.id) : saveFiles(settings, { ...connector, folders });
}

export function withAppend(connector: FilesConnector, index: number, append: boolean): FilesConnector {
  return { ...connector, folders: connector.folders.map((folder, at) => (at === index ? { ...folder, append } : folder)) };
}
