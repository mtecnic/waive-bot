import { describe, expect, it } from 'vitest';
import { defaultBotFolder } from '../../src/main/policy/defaultFolder';
import type { DefaultFolderEnv } from '../../src/main/policy/defaultFolder';
import type { PolicyEnv } from '../../src/main/policy/protectedPaths';
import { defaultWorkspaceOf, resolveSandboxPolicy } from '../../src/main/policy/sandboxPolicy';
import { syncedFolderNote } from '../../src/renderer/src/features/bots/botCopy';
import { Settings } from '../../src/shared/settings';
import { isOneDriveDocuments, syncServiceOf } from '../../src/shared/syncedFolders';

describe('whether a folder is inside one a sync program copies to the internet', () => {
  it('recognises each program by the name it gives its folder, on Windows and macOS paths', () => {
    const cases: [string, string | null][] = [
      ['C:\\Users\\Sam\\OneDrive\\Documents\\waivebot\\assistant', 'OneDrive'],
      ['C:\\Users\\Sam\\OneDrive - Contoso Ltd\\Documents', 'OneDrive'],
      ['c:\\users\\ann\\onedrive\\notes', 'OneDrive'],
      ['/Users/sam/Library/CloudStorage/OneDrive-Personal/Documents', 'OneDrive'],
      ['/Users/sam/OneDrive/work', 'OneDrive'],
      ['C:\\Users\\Sam\\Dropbox\\bots', 'Dropbox'],
      ['C:\\Users\\Sam\\Dropbox (Contoso)\\bots', 'Dropbox'],
      ['/Users/sam/Library/CloudStorage/Dropbox-Contoso/bots', 'Dropbox'],
      ['/home/sam/Dropbox', 'Dropbox'],
      ['C:\\Users\\Sam\\Google Drive\\bots', 'Google Drive'],
      ['/Users/sam/Library/CloudStorage/GoogleDrive-owner@example.com/My Drive/bots', 'Google Drive'],
      ['C:\\Users\\Sam\\iCloudDrive\\bots', 'iCloud Drive'],
      ['/Users/sam/Library/Mobile Documents/com~apple~CloudDocs/bots', 'iCloud Drive'],
      // Not synced, also when a name only looks alike.
      ['C:\\Users\\Sam\\Documents\\waivebot\\assistant', null],
      ['C:\\Users\\Sam\\waivebot\\assistant', null],
      ['C:\\Users\\Sam\\OneDriveBackup\\x', null],
      ['C:\\Users\\Sam\\My OneDrive notes\\x', null],
      ['C:\\Users\\Sam\\Dropboxes\\x', null],
      ['/home/sam/projects/google-drive-client/src', null],
      ['/home/sam/icloud', null],
      ['', null],
    ];
    for (const [path, expected] of cases) expect(syncServiceOf(path), path).toBe(expected);
  });

  it('knows a OneDrive folder with a name of the owner\'s own from the variables Windows sets', () => {
    const path = 'D:\\Cloud\\Sam\\Documents\\waivebot\\assistant';
    expect(syncServiceOf(path)).toBeNull();
    for (const name of ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial', 'ONEDRIVE']) {
      expect(syncServiceOf(path, { [name]: 'D:\\Cloud\\Sam' }), name).toBe('OneDrive');
      expect(syncServiceOf(path, { [name]: 'd:/cloud/sam/' }), name).toBe('OneDrive');
    }
    // A folder that only starts with the same letters is another folder; an empty variable says nothing.
    expect(syncServiceOf('D:\\Cloud\\Samantha\\Documents', { OneDrive: 'D:\\Cloud\\Sam' })).toBeNull();
    expect(syncServiceOf(path, { OneDrive: '' })).toBeNull();
    expect(syncServiceOf(path, { OneDrive: undefined, SomethingElse: 'D:\\Cloud\\Sam' })).toBeNull();
  });

  it('says when Documents itself has been moved into OneDrive', () => {
    expect(isOneDriveDocuments('C:\\Users\\Sam\\OneDrive\\Documents')).toBe(true);
    expect(isOneDriveDocuments('C:\\Users\\Sam\\OneDrive - Contoso\\Dokumente')).toBe(true);
    expect(isOneDriveDocuments('E:\\Sync\\Docs', { OneDriveCommercial: 'E:\\Sync' })).toBe(true);
    expect(isOneDriveDocuments('C:\\Users\\Sam\\Documents')).toBe(false);
    expect(isOneDriveDocuments('C:\\Users\\Sam\\Documents', { OneDrive: 'C:\\Users\\Sam\\OneDrive' })).toBe(false);
    // Another program's folder is said on the bot page, but only OneDrive moves Documents by itself.
    expect(isOneDriveDocuments('C:\\Users\\Sam\\Dropbox\\Documents')).toBe(false);
  });

  it('has one sentence for the bot page that names the program and the risk, and forbids nothing', () => {
    const text = syncedFolderNote('OneDrive');
    expect(text).toBe('This folder is inside OneDrive, which copies every change to the internet as it happens: files can be locked for a moment and "conflicted copy" files can appear beside the bot\'s own, so a folder outside OneDrive is safer for a bot.');
    expect(text.match(/[.!?](\s|$)/g)).toHaveLength(1);
    expect(syncedFolderNote('Google Drive')).toContain('inside Google Drive');
  });
});

describe('where a bot without a folder of its own works', () => {
  const win = (over: Partial<DefaultFolderEnv> = {}): DefaultFolderEnv => ({ platform: 'win32', homeDir: 'C:\\Users\\Sam', documentsDir: 'C:\\Users\\Sam\\Documents', env: {}, ...over });
  const nothingThere = (): boolean => false;

  it('under Documents, as before, when Documents is an ordinary folder', () => {
    expect(defaultBotFolder('assistant', win(), nothingThere)).toBe('C:\\Users\\Sam\\Documents\\waivebot\\assistant');
    expect(defaultBotFolder('assistant', win({ env: { OneDrive: 'C:\\Users\\Sam\\OneDrive' } }), nothingThere)).toBe('C:\\Users\\Sam\\Documents\\waivebot\\assistant');
    expect(defaultBotFolder('assistant', { platform: 'linux', homeDir: '/home/ann', documentsDir: '/home/sam/Documents', env: {} }, nothingThere)).toBe('/home/sam/Documents/waivebot/assistant');
  });

  it('under the home folder for a new bot when Documents has been moved into OneDrive', () => {
    const asked: string[] = [];
    const exists = (path: string): boolean => {
      asked.push(path);
      return false;
    };
    expect(defaultBotFolder('writer', win({ documentsDir: 'C:\\Users\\Sam\\OneDrive\\Documents' }), exists)).toBe('C:\\Users\\Sam\\waivebot\\writer');
    expect(asked).toEqual(['C:\\Users\\Sam\\OneDrive\\Documents\\waivebot\\writer']);
    expect(defaultBotFolder('writer', win({ documentsDir: 'D:\\Cloud\\Docs', env: { OneDriveConsumer: 'D:\\Cloud' } }), nothingThere)).toBe('C:\\Users\\Sam\\waivebot\\writer');
    expect(defaultBotFolder('writer', win({ documentsDir: 'C:\\Users\\Sam\\OneDrive - Contoso\\Documents' }), nothingThere)).toBe('C:\\Users\\Sam\\waivebot\\writer');
  });

  it('a bot whose folder under Documents already exists keeps it, also inside OneDrive', () => {
    const made = new Set(['C:\\Users\\Sam\\OneDrive\\Documents\\waivebot\\assistant']);
    const env = win({ documentsDir: 'C:\\Users\\Sam\\OneDrive\\Documents' });
    expect(defaultBotFolder('assistant', env, (path) => made.has(path))).toBe('C:\\Users\\Sam\\OneDrive\\Documents\\waivebot\\assistant');
    // Another bot on the same PC, made after the change, goes to the home folder.
    expect(defaultBotFolder('writer', env, (path) => made.has(path))).toBe('C:\\Users\\Sam\\waivebot\\writer');
  });

  it('answers null without a Documents folder, and stays under Documents when the home folder is unknown', () => {
    expect(defaultBotFolder('assistant', win({ documentsDir: '' }), nothingThere)).toBeNull();
    expect(defaultBotFolder('assistant', win({ homeDir: '', documentsDir: 'C:\\Users\\Sam\\OneDrive\\Documents' }), nothingThere)).toBe('C:\\Users\\Sam\\OneDrive\\Documents\\waivebot\\assistant');
  });

  it('is what the sandbox policy uses: the bot\'s folder, its scratch and state folders follow it', () => {
    const there = new Set<string>(['C:\\Users\\Sam\\OneDrive\\Documents\\waivebot\\assistant']);
    const env: PolicyEnv = {
      platform: 'win32',
      homeDir: 'C:\\Users\\Sam',
      documentsDir: 'C:\\Users\\Sam\\OneDrive\\Documents',
      userDataDir: 'C:\\Users\\Sam\\AppData\\Roaming\\waivebot',
      tempDir: 'C:\\Users\\Sam\\AppData\\Local\\Temp',
      env: { OneDrive: 'C:\\Users\\Sam\\OneDrive' },
      // A made-up disk: only what is in `there` exists.
      realpath: (path) => {
        if (there.has(path)) return path;
        throw Object.assign(new Error('not there'), { code: 'ENOENT' });
      },
    };
    for (const folder of ['C:\\', 'C:\\Users', 'C:\\Users\\Sam', 'C:\\Users\\Sam\\OneDrive', 'C:\\Users\\Sam\\OneDrive\\Documents', 'C:\\Users\\Sam\\OneDrive\\Documents\\waivebot']) there.add(folder);
    expect(defaultWorkspaceOf('assistant', env)).toBe('C:\\Users\\Sam\\OneDrive\\Documents\\waivebot\\assistant');
    expect(defaultWorkspaceOf('writer', env)).toBe('C:\\Users\\Sam\\waivebot\\writer');
    const settings = Settings.parse({ bots: [{ id: 'assistant', name: 'Assistant' }, { id: 'writer', name: 'Writer' }, { id: 'chosen', name: 'Chosen', workspaceRoot: 'C:\\Users\\Sam\\OneDrive\\Documents\\projects\\x' }] });
    expect(resolveSandboxPolicy(settings, 'assistant', env)?.workspaceRoot).toBe('C:\\Users\\Sam\\OneDrive\\Documents\\waivebot\\assistant');
    expect(resolveSandboxPolicy(settings, 'writer', env)?.workspaceRoot).toBe('C:\\Users\\Sam\\waivebot\\writer');
    // A folder the owner chose is the owner's choice, wherever it is.
    expect(resolveSandboxPolicy(settings, 'chosen', env)?.workspaceRoot).toBe('C:\\Users\\Sam\\OneDrive\\Documents\\projects\\x');
    // With Documents where it always was, nothing changes for anyone.
    const plain: PolicyEnv = { ...env, documentsDir: 'C:\\Users\\Sam\\Documents' };
    expect(resolveSandboxPolicy(settings, 'writer', plain)?.workspaceRoot).toBe('C:\\Users\\Sam\\Documents\\waivebot\\writer');
  });
});
