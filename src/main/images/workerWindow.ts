import { app, BrowserWindow, ipcMain, session } from 'electron';
import type { IpcMainEvent } from 'electron';
import { existsSync } from 'node:fs';
import { dirname, join, posix, win32 } from 'node:path';
import { isFileUrlFor, isFileUrlInside } from '../appPage';
import type { ImageWorkerWindow } from './imageService';

/** The two channels of the image worker. Its preload (src/preload/imageWorker.ts) repeats them. */
export const IMAGE_WORKER_JOB = 'image-worker:job';
export const IMAGE_WORKER_RESULT = 'image-worker:result';

/** A session of its own, in memory only: nothing the worker sees is shared with the app's window or kept on disk. */
export const IMAGE_WORKER_PARTITION = 'image-worker';

function devServerUrl(): string | undefined {
  // Same rule as the app's window: only an unpackaged build under electron-vite's dev server.
  if (app.isPackaged) return undefined;
  const url = process.env.ELECTRON_RENDERER_URL;
  return url === undefined || url === '' ? undefined : url;
}

/**
 * True for the worker page's own files and nothing else: its HTML and the
 * scripts built beside it. `rendererDir` is the built renderer folder as a
 * file path; `devOrigin` is set only under the dev server.
 *
 * Two address strings are not compared: Chromium and Node do not always
 * write the same file the same way (percent-encoding, a dot-folder, the case
 * of a Windows drive letter). Both sides are turned into file paths and the
 * paths are compared, as for the app's own page (see ../appPage.ts).
 */
export function isImageWorkerResource(url: string, rendererDir: string, devOrigin?: string, platform: NodeJS.Platform = process.platform): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (devOrigin !== undefined) {
    // The dev server sends scripts over http and hot-reload messages over a socket on the same host.
    return parsed.host === new URL(devOrigin).host && ['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol);
  }
  // Pictures are handed over as bytes and wrapped in a blob inside the page; that is not a request to anywhere.
  if (parsed.protocol === 'blob:') return true;
  if (parsed.protocol !== 'file:') return false;
  const paths = platform === 'win32' ? win32 : posix;
  return isFileUrlFor(url, paths.join(rendererDir, 'imageWorker.html'), platform) || isFileUrlInside(url, paths.join(rendererDir, 'assets'), platform);
}

const PRELOAD = join('preload', 'imageWorker.cjs');

/**
 * The folder the built app lives in (the one holding main/, preload/ and
 * renderer/). This file may be bundled into the main entry or into a chunk
 * one folder further down, so the folder is found by looking for the
 * worker's own preload rather than assumed from where this code landed.
 */
export function builtRoot(from: string = __dirname, exists: (path: string) => boolean = existsSync): string {
  let dir = dirname(from);
  for (let up = 0; up < 3; up += 1) {
    if (exists(join(dir, PRELOAD))) return dir;
    dir = dirname(dir);
  }
  return dirname(from);
}

let sessionReady = false;

function workerSession(): Electron.Session {
  const target = session.fromPartition(IMAGE_WORKER_PARTITION);
  if (sessionReady) return target;
  sessionReady = true;
  const root = join(builtRoot(), 'renderer');
  const dev = devServerUrl();
  target.setPermissionRequestHandler((_contents, _permission, callback) => {
    callback(false);
  });
  target.setPermissionCheckHandler(() => false);
  // No network at all. This replaces the app-wide filter for this session with a stricter one.
  target.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !isImageWorkerResource(details.url, root, dev) });
  });
  return target;
}

/**
 * Creates the hidden page that decodes pictures. Sandboxed, isolated, with
 * no Node, in a session that cancels every request but the page's own
 * files, and with a bridge of two functions. Resolves once the page has
 * loaded and can take a job.
 */
export async function createImageWorkerWindow(): Promise<ImageWorkerWindow> {
  workerSession();
  const win = new BrowserWindow({
    show: false,
    width: 320,
    height: 240,
    skipTaskbar: true,
    focusable: false,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      webviewTag: false,
      spellcheck: false,
      partition: IMAGE_WORKER_PARTITION,
      preload: join(builtRoot(), PRELOAD),
      // A hidden page's timers are slowed down otherwise, and a job would time out for no reason.
      backgroundThrottling: false,
    },
  });
  const contents = win.webContents;
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // The page has nowhere to go: any navigation after the first load is refused.
  contents.on('will-navigate', (event) => {
    event.preventDefault();
  });

  const listeners: ((payload: unknown) => void)[] = [];
  const onResult = (event: IpcMainEvent, payload: unknown): void => {
    // Only this window's own top frame may answer a job.
    if (event.sender !== contents || event.senderFrame?.parent !== null) return;
    for (const listener of listeners) listener(payload);
  };
  ipcMain.on(IMAGE_WORKER_RESULT, onResult);
  win.once('closed', () => {
    ipcMain.removeListener(IMAGE_WORKER_RESULT, onResult);
  });

  try {
    const dev = devServerUrl();
    if (dev !== undefined) await win.loadURL(`${dev.replace(/\/+$/, '')}/imageWorker.html`);
    else await win.loadFile(join(builtRoot(), 'renderer', 'imageWorker.html'));
  } catch (err) {
    if (!win.isDestroyed()) win.destroy();
    throw err;
  }

  return {
    send(payload) {
      if (!win.isDestroyed()) contents.send(IMAGE_WORKER_JOB, payload);
    },
    onResult(listener) {
      listeners.push(listener);
    },
    onGone(listener) {
      win.once('closed', listener);
      contents.once('render-process-gone', listener);
    },
    isDestroyed: () => win.isDestroyed(),
    destroy() {
      if (!win.isDestroyed()) win.destroy();
    },
  };
}
