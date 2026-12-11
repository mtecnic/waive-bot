import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

const electron = vi.hoisted(() => ({ isPackaged: true }));
vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return electron.isPackaged;
    },
    on: () => undefined,
  },
  BrowserWindow: class {},
  ipcMain: { on: () => undefined, removeListener: () => undefined },
  session: { defaultSession: {}, fromPartition: () => ({}) },
}));

import { builtRoot, IMAGE_WORKER_JOB, IMAGE_WORKER_PARTITION, IMAGE_WORKER_RESULT, isImageWorkerResource } from '../../../src/main/images/workerWindow';
import { isAppUrl, isTrustedFrame } from '../../../src/main/window';
import { IPC } from '../../../src/shared/ipc';

const SRC = join(__dirname, '../../../src');
// Where the built pages sit relative to the main bundle; the same arithmetic window.ts does.
const rendererDir = join(SRC, 'renderer');
const href = (name: string): string => pathToFileURL(join(rendererDir, name)).href;
const frame = (url: string, parent: unknown = null): never => ({ url, parent }) as never;

describe("the app's window does not trust the image worker (P-101)", () => {
  it("accepts the app's own page and refuses the worker's page for every app channel", () => {
    // The check the IPC broker makes before any handler runs.
    expect(isTrustedFrame(frame(href('index.html')))).toBe(true);
    expect(isTrustedFrame(frame(href('imageWorker.html')))).toBe(false);
    expect(isAppUrl(href('imageWorker.html'))).toBe(false);
    expect(isTrustedFrame(frame(`${href('imageWorker.html')}#/index.html`))).toBe(false);
    expect(isTrustedFrame(frame(`${href('imageWorker.html')}?index.html`))).toBe(false);
    expect(isTrustedFrame(frame(href('index.html'), {}))).toBe(false);
  });

  it("gives the worker two channels of its own, neither of them one of the app's", () => {
    const appChannels = new Set<string>(Object.values(IPC));
    expect(appChannels.has(IMAGE_WORKER_JOB)).toBe(false);
    expect(appChannels.has(IMAGE_WORKER_RESULT)).toBe(false);
    for (const channel of appChannels) expect(channel.startsWith('image-worker:')).toBe(false);
  });

  it("exposes exactly receive-job and send-result from the worker's bridge", () => {
    const source = readFileSync(join(SRC, 'preload/imageWorker.ts'), 'utf8');
    expect(source).toContain(`'${IMAGE_WORKER_JOB}'`);
    expect(source).toContain(`'${IMAGE_WORKER_RESULT}'`);
    expect(source.match(/exposeInMainWorld\(/g)).toHaveLength(1);
    // No way to call into main and wait for an answer, and no other channel.
    expect(source).not.toMatch(/ipcRenderer\.(invoke|sendSync|postMessage|sendToHost)/);
    expect(source.match(/ipcRenderer\.\w+\(/g)).toEqual(['ipcRenderer.on(', 'ipcRenderer.send(']);
    expect(source).not.toMatch(/from '\.\.\//);
    const methods = [...source.matchAll(/^ {2}(\w+)\(/gm)].map((match) => match[1]);
    expect(methods).toEqual(['onJob', 'sendResult']);
  });
});

describe("the worker's session cancels everything but the page's own files", () => {
  const root = pathToFileURL(rendererDir).href;

  it('allows the worker page, its scripts and blobs made inside it', () => {
    expect(isImageWorkerResource(`${root}/imageWorker.html`, rendererDir)).toBe(true);
    expect(isImageWorkerResource(`${root}/assets/imageWorker-abc123.js`, rendererDir)).toBe(true);
    expect(isImageWorkerResource('blob:file:///0b1c', rendererDir)).toBe(true);
    expect(isImageWorkerResource(`${root}/`.replace(/\/$/, '') + '/imageWorker.html?x=1', rendererDir)).toBe(true);
    expect(isImageWorkerResource(`${root}/imageWorker.html#part`, rendererDir)).toBe(true);
  });

  it('cancels the network, other files, and the app page itself', () => {
    for (const url of [
      'https://example.com/pixel.png',
      'http://127.0.0.1:11434/api/tags',
      'ws://127.0.0.1:9/socket',
      'data:text/html,<script>1</script>',
      'file:///etc/passwd',
      `${root}/index.html`,
      `${root}/assets`,
      `${root}/assets/`,
      `${root}/../main/index.js`,
      `${root}/assets/../../main/index.js`,
      `${root}/assets/..%2F..%2Fmain/index.js`,
      `${root}-other/assets/x.js`,
      `${root}/assets-other/x.js`,
      'not a url',
      '',
    ]) {
      expect(isImageWorkerResource(url, rendererDir), url).toBe(false);
    }
  });

  it('knows its own files when the app sits under a dot-folder or a folder with spaces and signs', () => {
    // Chromium and Node do not always write such a path the same way, so the paths are compared, not the strings.
    for (const dir of ['/home/me/.claude/trees/agent-1/out/renderer', '/opt/Waive Bot {1}/100% #2/Grüße/.hidden/out/renderer']) {
      // Written out by hand: on a Windows machine `pathToFileURL` would put that machine's drive in front of a Linux path.
      const base = `file://${dir.split('/').map(encodeURIComponent).join('/')}`;
      expect(isImageWorkerResource(`${base}/imageWorker.html`, dir, undefined, 'linux'), dir).toBe(true);
      expect(isImageWorkerResource(`${base}/assets/imageWorker-abc123.js`, dir, undefined, 'linux'), dir).toBe(true);
      expect(isImageWorkerResource(`${base}/index.html`, dir, undefined, 'linux'), dir).toBe(false);
      expect(isImageWorkerResource(`${base}/../main/index.js`, dir, undefined, 'linux'), dir).toBe(false);
    }
    const dotted = '/home/me/.claude/out/renderer';
    // The same file with a character percent-encoded that need not be, and with a dot-part in the middle.
    expect(isImageWorkerResource('file:///home/me/%2Eclaude/out/renderer/imageWorker.html', dotted, undefined, 'linux')).toBe(true);
    expect(isImageWorkerResource('file:///home/me/.claude/out/./renderer/assets/a.js', dotted, undefined, 'linux')).toBe(true);
    expect(isImageWorkerResource('file:///home/me/claude/out/renderer/imageWorker.html', dotted, undefined, 'linux')).toBe(false);
  });

  it('on Windows compares paths without regard to case or to how the drive letter is written', () => {
    const dir = 'C:\\Users\\Me\\.waive bot\\out\\renderer';
    expect(isImageWorkerResource('file:///C:/Users/Me/.waive%20bot/out/renderer/imageWorker.html', dir, undefined, 'win32')).toBe(true);
    expect(isImageWorkerResource('file:///c:/users/me/.waive%20bot/out/renderer/assets/x.js', dir, undefined, 'win32')).toBe(true);
    expect(isImageWorkerResource('file:///C:/Users/Me/.waive%20bot/out/renderer/index.html', dir, undefined, 'win32')).toBe(false);
    expect(isImageWorkerResource('file:///D:/Users/Me/.waive%20bot/out/renderer/imageWorker.html', dir, undefined, 'win32')).toBe(false);
    expect(isImageWorkerResource('file://server/share/out/renderer/imageWorker.html', dir, undefined, 'win32')).toBe(false);
  });

  it('under the dev server allows only that server', () => {
    const dev = 'http://localhost:5173';
    expect(isImageWorkerResource('http://localhost:5173/imageWorker.html', rendererDir, dev)).toBe(true);
    expect(isImageWorkerResource('ws://localhost:5173/', rendererDir, dev)).toBe(true);
    expect(isImageWorkerResource('http://localhost:5174/imageWorker.html', rendererDir, dev)).toBe(false);
    expect(isImageWorkerResource('https://example.com/', rendererDir, dev)).toBe(false);
    expect(isImageWorkerResource('file:///etc/passwd', rendererDir, dev)).toBe(false);
  });

  it('keeps the worker in a session of its own that is not written to disk', () => {
    expect(IMAGE_WORKER_PARTITION).toBe('image-worker');
    expect(IMAGE_WORKER_PARTITION.startsWith('persist:')).toBe(false);
  });

  it('finds the built app whether this code is in the main bundle or in a chunk below it', () => {
    const has = (path: string): boolean => path === join('/app/out', 'preload', 'imageWorker.cjs');
    expect(builtRoot('/app/out/main', has)).toBe('/app/out');
    expect(builtRoot('/app/out/main/chunks', has)).toBe('/app/out');
    // Nothing found: the same guess the app's own window makes.
    expect(builtRoot('/app/out/main', () => false)).toBe('/app/out');
  });

  it('creates the window hidden, sandboxed and isolated, with no Node', () => {
    const source = readFileSync(join(dirname(join(SRC, 'main/images/workerWindow.ts')), 'workerWindow.ts'), 'utf8');
    for (const setting of ['show: false', 'sandbox: true', 'contextIsolation: true', 'nodeIntegration: false', 'partition: IMAGE_WORKER_PARTITION']) {
      expect(source, setting).toContain(setting);
    }
    // Only the worker's own window may answer a job.
    expect(source).toContain('event.sender !== contents');
  });
});
