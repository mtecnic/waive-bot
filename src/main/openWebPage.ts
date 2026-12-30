// eslint-disable-next-line no-restricted-syntax -- the one place that may
import { shell } from 'electron';
import { withoutBotFolders } from '../agent-host/sandbox/hostProbe';

/** How long the look at the folders may take. One on a network drive that is gone may never answer. */
export const LOOK_MS = 3000;
/** A look took longer and is still waiting. Until it has ended nobody waits again: each holds one of the few threads that read files. */
let stuck = false;
/** The look of the page before this one. One at a time, so that pages open in the order they were asked for. */
let turn: Promise<unknown> = Promise.resolve();

/** The owner's PATH without the folders of the bots. While these are not known, or not in time, nothing is left of it, and the system looks in its own places only. */
async function cleanPath(platform: NodeJS.Platform): Promise<string | undefined> {
  if (stuck) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      stuck = true;
      resolve(undefined);
    }, LOOK_MS);
  });
  const look = withoutBotFolders({ PATH: process.env['PATH'] ?? '' }, platform)
    .then(
      (env) => env['PATH'],
      () => undefined,
    )
    .finally(() => {
      clearTimeout(timer);
      stuck = false;
    });
  return Promise.race([look, late]);
}

/**
 * Opens a web page in the owner's browser. Which addresses may be opened is the caller's matter; everything that
 * opens one goes through here.
 *
 * On Linux Electron starts `xdg-open`, which it finds on PATH, and that finds the browser there, all outside every
 * container. The owner's PATH may name a folder a bot can change, so those folders are off PATH for this one start.
 * Windows and macOS open a page without looking at PATH.
 */
export async function openWebPage(url: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  if (platform !== 'linux') return shell.openExternal(url);
  const look = turn.then(() => cleanPath(platform));
  turn = look;
  const clean = await look;
  const own = process.env['PATH'];
  setPath(clean);
  try {
    // Not awaited here: Electron has started the program when this returns, and PATH is the owner's again at once.
    return shell.openExternal(url);
  } finally {
    setPath(own);
  }
}

function setPath(value: string | undefined): void {
  if (value === undefined) delete process.env['PATH'];
  else process.env['PATH'] = value;
}
