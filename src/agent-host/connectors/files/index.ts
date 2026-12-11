/**
 * The files connector (C4): folders of spreadsheets and other files the
 * owner shares with bots, and the watcher that starts a routine when a new
 * file arrives. See tools.ts, paths.ts, csv.ts and watcher.ts.
 */
import { createFilesHandler } from './tools';

export const filesHandler = createFilesHandler();
export { createFilesHandler } from './tools';
export { createFolderWatcher } from './watcher';
export type { FolderWatcher, FolderWatcherDeps } from './watcher';
