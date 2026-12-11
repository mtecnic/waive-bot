import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { fileUrlToPath, isFileUrlFor, isFileUrlInside, normalisePath } from '../../src/main/appPage';

vi.mock('electron', () => ({
  app: { isPackaged: true, on: () => undefined },
  BrowserWindow: class {},
  session: { defaultSession: {}, fromPartition: () => ({}) },
}));

/**
 * The same page, written the ways Chromium and Node may each write it. Every IPC call is refused unless the
 * frame's address passes isAppUrl, so each of these must pass, on the rules of the platform named.
 */
interface Install {
  name: string;
  /** The folder the page is in, as the app itself knows it (from __dirname). */
  dir: string;
  /** Addresses that all mean `<dir>\index.html`. */
  same: string[];
}

const WINDOWS_INSTALLS: Install[] = [
  {
    name: 'an ordinary install',
    dir: 'C:\\Program Files\\waivebot\\resources\\app.asar\\out\\renderer',
    same: [
      'file:///C:/Program%20Files/waivebot/resources/app.asar/out/renderer/index.html',
      'file:///c:/Program%20Files/waivebot/resources/app.asar/out/renderer/index.html',
      'file:///C:/program%20files/WAIVEBOT/resources/app.asar/out/renderer/INDEX.HTML',
      'file:///C:/Program Files/waivebot/resources/app.asar/out/renderer/index.html',
      'file:///C:/Program%20Files/waivebot/resources/app.asar/out/renderer/index.html#/chat',
      'file:///C:/Program%20Files/waivebot/resources/app.asar/out/renderer/index.html?x=1#y',
      'file:///C:/Program%20Files/waivebot/resources/app.asar/out/renderer/./assets/../index.html',
      'file:///C:\\Program%20Files\\waivebot\\resources\\app.asar\\out\\renderer\\index.html',
    ],
  },
  {
    name: 'a per-user install under a name with a space, a percent sign and a hash',
    dir: 'C:\\Users\\Owner 100% #1\\AppData\\Local\\Programs\\waivebot\\out\\renderer',
    same: [
      'file:///C:/Users/Owner%20100%25%20%231/AppData/Local/Programs/waivebot/out/renderer/index.html',
      'file:///c:/users/owner%20100%25%20%231/appdata/local/programs/waivebot/out/renderer/index.html',
    ],
  },
  {
    name: 'a name outside ASCII, encoded or not',
    dir: 'D:\\Benutzer\\Grüne Übung\\程序\\waivebot\\out\\renderer',
    same: [
      'file:///D:/Benutzer/Gr%C3%BCne%20%C3%9Cbung/%E7%A8%8B%E5%BA%8F/waivebot/out/renderer/index.html',
      'file:///D:/Benutzer/Grüne Übung/程序/waivebot/out/renderer/index.html',
      'file:///d:/benutzer/gr%c3%bcne%20%c3%bcbung/%e7%a8%8b%e5%ba%8f/waivebot/out/renderer/index.html',
      'file:///D:/BENUTZER/GRÜNE%20ÜBUNG/程序/waivebot/out/renderer/index.html',
    ],
  },
  {
    name: 'braces and other characters the two sides encode differently',
    dir: 'C:\\Apps\\{waivebot} [x64] (1) & co ^ ~ \'q\' ;=+,\\out\\renderer',
    same: [
      "file:///C:/Apps/%7Bwaivebot%7D%20%5Bx64%5D%20(1)%20&%20co%20%5E%20~%20'q'%20;=+,/out/renderer/index.html",
      "file:///C:/Apps/{waivebot}%20[x64]%20(1)%20%26%20co%20^%20~%20%27q%27%20%3B%3D%2B%2C/out/renderer/index.html",
      "file:///C:/Apps/{waivebot} [x64] (1) & co ^ ~ 'q' ;=+,/out/renderer/index.html",
    ],
  },
  {
    name: 'an install on a network share',
    dir: '\\\\FileServer\\Apps Share\\waivebot\\out\\renderer',
    same: [
      'file://fileserver/Apps%20Share/waivebot/out/renderer/index.html',
      'file://FILESERVER/apps%20share/waivebot/out/renderer/index.html',
      'file://FileServer/Apps Share/waivebot/out/renderer/index.html#x',
    ],
  },
];

describe('the own-page check on Windows rules (run on every system)', () => {
  for (const install of WINDOWS_INSTALLS) {
    const index = `${install.dir}\\index.html`;

    it(`${install.name}: every spelling of the page is the page`, () => {
      for (const url of install.same) expect(isFileUrlFor(url, index, 'win32'), url).toBe(true);
      // And the folder may be known to the app in another case than the address uses.
      for (const url of install.same) expect(isFileUrlFor(url, index.toUpperCase(), 'win32'), url).toBe(true);
    });

    it(`${install.name}: nothing else is the page`, () => {
      const base = install.same[0]!.replace(/index\.html$/, '');
      for (const url of [
        `${base}imageWorker.html`,
        `${base}imageWorker.html#/index.html`,
        `${base}imageWorker.html?index.html`,
        `${base}index.html.bak`,
        `${base}index.htm`,
        `${base}assets/index.html`,
        `${base}../renderer2/index.html`,
        `${base}..%2Frenderer/index.html`,
        `${base}index.html%2F`,
        `${base}index.html%5C..%5Cx`,
        base,
        base.replace(/\/$/, ''),
        'https://example.com/index.html',
        'file:///index.html',
        'file:///etc/passwd',
        'data:text/html,index.html',
        'not a url',
        '',
      ]) {
        expect(isFileUrlFor(url, index, 'win32'), url).toBe(false);
      }
    });

    it(`${install.name}: files below the page's folder are the app's, and only those`, () => {
      const base = install.same[0]!.replace(/index\.html$/, '');
      for (const url of [`${base}index.html`, `${base}assets/index-abc123.js`, `${base}assets/fonts/a%20b.woff2`, `${base.replace('file:///C:', 'file:///c:').toLowerCase()}assets/x.css`, `${base}assets/./x.js?v=1`]) {
        expect(isFileUrlInside(url, install.dir, 'win32'), url).toBe(true);
      }
      for (const url of [
        base, // the folder itself
        `${base}../main/index.js`,
        `${base}assets/../../main/index.js`,
        `${base.replace(/\/$/, '')}-other/assets/x.js`,
        `${base.replace(/\/$/, '')}2/x.js`,
        `${base}assets%2F..%2F..%2Fmain%2Findex.js`,
        'file:///C:/Windows/System32/drivers/etc/hosts',
        'file:///Z:/elsewhere/out/renderer/assets/x.js',
        'file://otherserver/Apps%20Share/waivebot/out/renderer/assets/x.js',
        'https://example.com/assets/x.js',
        'not a url',
      ]) {
        expect(isFileUrlInside(url, install.dir, 'win32'), url).toBe(false);
      }
    });
  }

  it('the same folder name on another drive, or a sibling whose name starts the same, is outside', () => {
    const dir = 'C:\\app\\out\\renderer';
    expect(isFileUrlInside('file:///D:/app/out/renderer/assets/x.js', dir, 'win32')).toBe(false);
    expect(isFileUrlInside('file:///C:/app/out/renderer-evil/x.js', dir, 'win32')).toBe(false);
    expect(isFileUrlInside('file:///C:/app/out/rendererx.js', dir, 'win32')).toBe(false);
    expect(isFileUrlInside('file:///C:/app/out/renderer/..x/y.js', dir, 'win32')).toBe(true);
    expect(isFileUrlInside('file:///C:/APP/OUT/RENDERER/X.JS', `${dir}\\`, 'win32')).toBe(true);
  });

  it('reads an address back into one spelling of the path', () => {
    expect(fileUrlToPath('file:///C:/A%20b/%7Bx%7D/i.html?q#h', 'win32')).toBe('c:\\a b\\{x}\\i.html');
    expect(fileUrlToPath('file://Server/Share/a/', 'win32')).toBe('\\\\server\\share\\a');
    expect(fileUrlToPath('file:///C:/', 'win32')).toBe('c:\\');
    expect(fileUrlToPath('file:///no-drive/x', 'win32')).toBeNull();
    expect(fileUrlToPath('file:///C:/a%2Fb', 'win32')).toBeNull();
    expect(fileUrlToPath('http://c/x', 'win32')).toBeNull();
    expect(normalisePath('C:/A/./b/../C/', 'win32')).toBe('c:\\a\\c');
  });
});

describe('the own-page check on the other systems', () => {
  const dir = '/opt/Waive Bot {1}/100% #2/Grüße/out/renderer';
  const index = `${dir}/index.html`;

  it('decodes the address and keeps the case of names', () => {
    for (const url of [
      'file:///opt/Waive%20Bot%20%7B1%7D/100%25%20%232/Gr%C3%BC%C3%9Fe/out/renderer/index.html',
      'file:///opt/Waive Bot {1}/100%25 %232/Grüße/out/renderer/index.html#/chat',
      'file:///opt/Waive%20Bot%20{1}/100%25%20%232/Gr%c3%bc%c3%9fe/out/renderer/x/../index.html?a=b',
    ]) {
      expect(isFileUrlFor(url, index, 'linux'), url).toBe(true);
      expect(isFileUrlFor(url, index, 'darwin'), url).toBe(true);
    }
    for (const url of [
      'file:///opt/waive%20bot%20%7B1%7D/100%25%20%232/Gr%C3%BC%C3%9Fe/out/renderer/index.html', // another case is another file here
      'file://otherhost/opt/Waive%20Bot%20%7B1%7D/100%25%20%232/Gr%C3%BC%C3%9Fe/out/renderer/index.html',
      'file:///opt/Waive%20Bot%20%7B1%7D/100%25%20%232/Gr%C3%BC%C3%9Fe/out/renderer/index.html%2F',
      'file:///opt/Waive%20Bot%20%7B1%7D/100%25%20%232/Gr%C3%BC%C3%9Fe/out/renderer/imageWorker.html',
    ]) {
      expect(isFileUrlFor(url, index, 'linux'), url).toBe(false);
    }
    expect(isFileUrlInside('file:///opt/Waive%20Bot%20%7B1%7D/100%25%20%232/Gr%C3%BC%C3%9Fe/out/renderer/assets/a.js', dir, 'linux')).toBe(true);
    expect(isFileUrlInside('file:///opt/Waive%20Bot%20%7B1%7D/100%25%20%232/Gr%C3%BC%C3%9Fe/out/renderer-2/a.js', dir, 'linux')).toBe(false);
    expect(isFileUrlInside('file:///opt/Waive%20Bot%20%7B1%7D/100%25%20%232/Gr%C3%BC%C3%9Fe/out/main/index.js', dir, 'linux')).toBe(false);
  });
});

describe('window.ts uses the path comparison for the real folder of this build', () => {
  it('accepts what Node writes for the page on this system, and odd spellings of it; refuses the rest', async () => {
    const { isAppResource, isAppUrl } = await import('../../src/main/window');
    // The same arithmetic window.ts does from its own folder.
    const rendererDir = join(__dirname, '../../src/renderer');
    const page = pathToFileURL(join(rendererDir, 'index.html')).href;
    expect(isAppUrl(page)).toBe(true);
    expect(isAppUrl(`${page}#/settings`)).toBe(true);
    expect(isAppUrl(page.replace('/src/renderer/', '/src/./renderer/x/../'))).toBe(true);
    expect(isAppUrl(page.replace('/renderer/', '/%72enderer/'))).toBe(true);
    expect(isAppUrl(page.replace('index.html', 'imageWorker.html'))).toBe(false);
    expect(isAppUrl('https://example.com/')).toBe(false);
    expect(isAppResource(page.replace('index.html', 'assets/app.js'))).toBe(true);
    expect(isAppResource(page.replace('/renderer/index.html', '/main/index.js'))).toBe(false);
    expect(isAppResource(page.replace('/renderer/index.html', '/renderer-other/x.js'))).toBe(false);
    expect(isAppResource('blob:file:///0b1c')).toBe(true);
    expect(isAppResource('https://example.com/x.js')).toBe(false);
  });
});
