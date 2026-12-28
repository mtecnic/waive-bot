import { shell } from 'electron';
import { withoutBotFolders } from '../agent-host/sandbox/hostProbe';

/**
 * Opens a web page in the owner's browser. Which addresses may be opened is the caller's matter; everything that
 * opens one goes through here.
 *
 * On Linux Electron starts `xdg-open`, which it finds on PATH, and that finds the browser there, all outside every
 * container. The owner's PATH may name a folder a bot can change, so those folders are off PATH for this one start.
 * Windows and macOS open a page without looking at PATH.
 */
export async function openWebPage(url: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  // eslint-disable-next-line no-restricted-syntax -- the one place that may
  if (platform !== 'linux') return shell.openExternal(url);
  // While the folders are not known nothing is left of it, and the system looks in its own places only.
  const { PATH: clean } = await withoutBotFolders({ PATH: process.env['PATH'] ?? '' }, platform);
  const own = process.env['PATH'];
  setPath(clean);
  try {
    // Not awaited here: Electron has started the program when this returns, and PATH is the owner's again at once.
    // eslint-disable-next-line no-restricted-syntax -- as above, with the folders of the bots off PATH
    return shell.openExternal(url);
  } finally {
    setPath(own);
  }
}

function setPath(value: string | undefined): void {
  if (value === undefined) delete process.env['PATH'];
  else process.env['PATH'] = value;
}
