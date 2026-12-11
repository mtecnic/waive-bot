import nodePath from 'node:path';
import { isOneDriveDocuments } from '../../shared/syncedFolders';

/**
 * Where a bot that was given no folder of its own works.
 *
 * The rule was `<Documents>\waivebot\<bot>`. On many Windows PCs Documents
 * is not `C:\Users\<name>\Documents` any more: OneDrive's set-up moves it to
 * `C:\Users\<name>\OneDrive\Documents`, and everything under it is copied to
 * the internet as it changes. A bot's folder there gets locked files and
 * "conflicted copy" files (see shared/syncedFolders.ts). So:
 *
 * - Documents is not inside OneDrive: `<Documents>\waivebot\<bot>`, as before.
 * - Documents is inside OneDrive: `<home>\waivebot\<bot>` for a bot that has
 *   no folder yet. A bot whose folder `<Documents>\waivebot\<bot>` already
 *   exists keeps it: its files are there, and moving them is the owner's
 *   decision, not the app's. The bot page says in one sentence that the
 *   folder is being synced.
 *
 * A folder the owner chose for a bot is never touched by any of this.
 */
export interface DefaultFolderEnv {
  platform: NodeJS.Platform;
  homeDir: string;
  /** The Documents folder as the system names it; '' when unknown. */
  documentsDir: string;
  env: Readonly<Record<string, string | undefined>>;
}

const api = (platform: NodeJS.Platform): nodePath.PlatformPath => (platform === 'win32' ? nodePath.win32 : nodePath.posix);

/** The default folder under Documents, or null when Documents is unknown. */
export function documentsBotFolder(botId: string, env: DefaultFolderEnv): string | null {
  return env.documentsDir === '' ? null : api(env.platform).join(env.documentsDir, 'waivebot', botId);
}

/** The default folder under the home folder, or null when the home folder is unknown. */
export function homeBotFolder(botId: string, env: DefaultFolderEnv): string | null {
  return env.homeDir === '' ? null : api(env.platform).join(env.homeDir, 'waivebot', botId);
}

/**
 * The folder of a bot that was given none. `exists` says whether a folder is already there; it is only asked
 * about the Documents one, and only when Documents is inside OneDrive. Null when neither base is known.
 */
export function defaultBotFolder(botId: string, env: DefaultFolderEnv, exists: (path: string) => boolean): string | null {
  const inDocuments = documentsBotFolder(botId, env);
  if (inDocuments === null) return null;
  if (!isOneDriveDocuments(env.documentsDir, env.env)) return inDocuments;
  // An earlier version made this bot's folder here: it stays where its files are.
  if (exists(inDocuments)) return inDocuments;
  return homeBotFolder(botId, env) ?? inDocuments;
}
