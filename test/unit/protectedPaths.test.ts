import nodePath from 'node:path';
import { describe, expect, it } from 'vitest';
import { isInsidePath, protectedPaths } from '../../src/main/policy/protectedPaths';
import type { PolicyEnv } from '../../src/main/policy/protectedPaths';

const linux: PolicyEnv = { platform: 'linux', homeDir: '/home/sam', documentsDir: '/home/sam/Documents', userDataDir: '/home/sam/.config/waivebot', tempDir: '/tmp', env: {} };
const mac: PolicyEnv = { platform: 'darwin', homeDir: '/Users/sam', documentsDir: '/Users/sam/Documents', userDataDir: '/Users/sam/Library/Application Support/waivebot', tempDir: '/tmp', env: {} };
const windows: PolicyEnv = {
  platform: 'win32',
  homeDir: 'C:\\Users\\Sam',
  documentsDir: 'C:\\Users\\Sam\\Documents',
  userDataDir: 'C:\\Users\\Sam\\AppData\\Roaming\\waivebot',
  tempDir: 'C:\\Users\\Sam\\AppData\\Local\\Temp',
  env: { APPDATA: 'D:\\Profiles\\Sam\\Roaming', LOCALAPPDATA: 'C:\\Users\\Sam\\AppData\\Local' },
};

const denies = (env: PolicyEnv, path: string): boolean => protectedPaths(env).deny.some((entry) => isInsidePath(path, entry, env.platform));
const readOnly = (env: PolicyEnv, path: string): boolean => protectedPaths(env).readOnly.some((entry) => isInsidePath(path, entry, env.platform));

describe('protectedPaths (P-225)', () => {
  it('denies the app\'s own data folder on every system', () => {
    for (const env of [linux, mac, windows]) {
      const api = env.platform === 'win32' ? nodePath.win32 : nodePath.posix;
      expect(protectedPaths(env).deny).toContain(env.userDataDir);
      for (const inside of ['vault.json', 'settings.json', 'audit/audit.jsonl', 'approvals/grants.json', 'sessions/chat-1.jsonl', 'memory/assistant/MEMORY.md']) {
        expect(denies(env, api.join(env.userDataDir, ...inside.split('/'))), `${env.platform} ${inside}`).toBe(true);
      }
    }
  });

  it('denies key files and credential stores under the home folder', () => {
    for (const name of ['.ssh/id_ed25519', '.ssh', '.aws/credentials', '.azure/accessTokens.json', '.gnupg/private-keys-v1.d/k', '.kube/config', '.docker/config.json', '.netrc', '.npmrc', '.git-credentials']) {
      expect(denies(linux, `/home/sam/${name}`), name).toBe(true);
      expect(denies(mac, `/Users/sam/${name}`), name).toBe(true);
      expect(denies(windows, `C:\\Users\\Sam\\${name.replace(/\//g, '\\')}`), name).toBe(true);
    }
    // Only the credential file inside .docker, not everything beside it.
    expect(denies(linux, '/home/sam/.docker/contexts/meta.json')).toBe(false);
  });

  it('denies the keyring and browser profiles on Linux and macOS', () => {
    for (const path of ['/home/sam/.local/share/keyrings/login.keyring', '/home/sam/.config/google-chrome/Default/Login Data', '/home/sam/.mozilla/firefox/abc.default/logins.json', '/home/sam/.config/chromium/Default/Cookies', '/home/sam/.password-store/bank.gpg']) {
      expect(denies(linux, path), path).toBe(true);
    }
    for (const path of ['/Users/sam/Library/Keychains/login.keychain-db', '/Users/sam/Library/Application Support/Google/Chrome/Default/Login Data', '/Users/sam/Library/Application Support/Firefox/Profiles/x/logins.json', '/Users/sam/Library/Cookies/Cookies.binarycookies']) {
      expect(denies(mac, path), path).toBe(true);
    }
  });

  it('denies the Credentials and Protect folders and browser profiles on Windows, under both the named and the standard AppData', () => {
    for (const path of [
      'C:\\Users\\Sam\\AppData\\Roaming\\Microsoft\\Credentials\\ABCD',
      'C:\\Users\\Sam\\AppData\\Roaming\\Microsoft\\Protect\\S-1-5-21\\key',
      'D:\\Profiles\\Sam\\Roaming\\Microsoft\\Credentials\\ABCD',
      'D:\\Profiles\\Sam\\Roaming\\Microsoft\\Protect\\S-1-5-21\\key',
      'C:\\Users\\Sam\\AppData\\Local\\Microsoft\\Credentials\\ABCD',
      'C:\\Users\\Sam\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Login Data',
      'C:\\Users\\Sam\\AppData\\Local\\Microsoft\\Edge\\User Data\\Default\\Cookies',
      'C:\\Users\\Sam\\AppData\\Roaming\\Mozilla\\Firefox\\Profiles\\x.default\\logins.json',
      // Windows does not tell these apart by case.
      'c:\\users\\sam\\appdata\\roaming\\microsoft\\credentials\\abcd',
      'C:\\USERS\\SAM\\.SSH\\id_rsa',
    ]) {
      expect(denies(windows, path), path).toBe(true);
    }
    expect(denies(windows, 'C:\\Users\\Sam\\Documents\\waivebot\\assistant\\notes.txt')).toBe(false);
  });

  it('ignores an AppData variable that is not an absolute path', () => {
    const odd = protectedPaths({ ...windows, env: { APPDATA: '..\\..\\elsewhere', LOCALAPPDATA: '' } });
    expect(odd.deny.every((entry) => nodePath.win32.isAbsolute(entry))).toBe(true);
    expect(odd.deny).toContain('C:\\Users\\Sam\\AppData\\Roaming\\Microsoft\\Credentials');
  });

  it('makes shell profiles and start-up folders read-only, not hidden', () => {
    for (const name of ['.bashrc', '.profile', '.zshrc', '.config/autostart/x.desktop', '.config/systemd/user/x.service', '.gitconfig']) {
      expect(readOnly(linux, `/home/sam/${name}`), name).toBe(true);
      expect(denies(linux, `/home/sam/${name}`), name).toBe(false);
    }
    expect(readOnly(mac, '/Users/sam/Library/LaunchAgents/x.plist')).toBe(true);
    expect(readOnly(windows, 'C:\\Users\\Sam\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\x.lnk')).toBe(true);
    expect(readOnly(windows, 'D:\\Profiles\\Sam\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\x.lnk')).toBe(true);
    expect(readOnly(windows, 'C:\\Users\\Sam\\Documents\\PowerShell\\Microsoft.PowerShell_profile.ps1')).toBe(true);
    expect(readOnly(linux, '/home/sam/Documents/notes.txt')).toBe(false);
  });

  it('returns absolute paths with no duplicates, and nothing outside the home and data folders', () => {
    for (const env of [linux, mac, windows]) {
      const api = env.platform === 'win32' ? nodePath.win32 : nodePath.posix;
      const { deny, readOnly: guarded } = protectedPaths(env);
      for (const entry of [...deny, ...guarded]) expect(api.isAbsolute(entry), entry).toBe(true);
      expect(new Set(deny).size).toBe(deny.length);
      expect(new Set(guarded).size).toBe(guarded.length);
      expect(deny).not.toContain(env.homeDir);
      expect(deny).not.toContain(api.parse(env.homeDir).root);
    }
  });

  it('isInsidePath is about whole path parts', () => {
    expect(isInsidePath('/home/sam/.ssh', '/home/sam/.ssh', 'linux')).toBe(true);
    expect(isInsidePath('/home/sam/.ssh/../.ssh/key', '/home/sam/.ssh', 'linux')).toBe(true);
    expect(isInsidePath('/home/sam/.sshx/key', '/home/sam/.ssh', 'linux')).toBe(false);
    expect(isInsidePath('/home/sam/.SSH/key', '/home/sam/.ssh', 'linux')).toBe(false);
    expect(isInsidePath('C:\\Users\\Sam\\x', 'C:\\', 'win32')).toBe(true);
    expect(isInsidePath('D:\\x', 'C:\\', 'win32')).toBe(false);
  });
});
