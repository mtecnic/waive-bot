import nodePath from 'node:path';
import type { TrifectaFacts } from '../../shared/trifecta';

export interface PolicyEnv {
  platform: NodeJS.Platform;
  homeDir: string;
  /** Base of default workspaces: <Documents>/waivebot/<botId>. */
  documentsDir: string;
  /** The app's own profile folder. Bots never read it, except their session's scratch folder. */
  userDataDir: string;
  tempDir: string;
  env: NodeJS.ProcessEnv;
  /**
   * How a path is looked up on disk with its links followed; throws as the file system does (`code` 'ENOENT' for
   * what is not there). Left out, the file system of this computer is asked when `platform` is its own, and
   * nothing is looked up otherwise. Null: nothing is looked up and every path is taken as written. Given by tests,
   * so that paths of a made-up computer are not looked for on the real one (a made-up network share above all).
   */
  realpath?: ((path: string) => string) | null;
  /**
   * What this computer was measured to do, for SEC5 (shared/trifecta.ts): whether a program started here with
   * its network off is really kept offline. Asked on every policy, because it is only known once the agent host
   * has tried its container. Left out, nothing was measured and the strict answer applies.
   */
  trifectaFacts?: () => TrifectaFacts;
}

/** Path functions for the platform the policy is for, which in a test is not always the one running. */
export function pathApiFor(platform: NodeJS.Platform): nodePath.PlatformPath {
  return platform === 'win32' ? nodePath.win32 : nodePath.posix;
}

/** Whether `child` is `parent` or lies under it. Windows names are compared without regard to case. */
export function isInsidePath(child: string, parent: string, platform: NodeJS.Platform): boolean {
  const api = pathApiFor(platform);
  let a = api.resolve(child);
  let b = api.resolve(parent);
  if (platform === 'win32') {
    a = a.toLowerCase();
    b = b.toLowerCase();
  }
  if (a === b) return true;
  return a.startsWith(b.endsWith(api.sep) ? b : b + api.sep);
}

/** Under the home folder on every system: key files and credential stores of common tools. */
const HOME_SECRETS: readonly string[] = [
  '.ssh',
  '.aws',
  '.azure',
  '.gnupg',
  '.kube',
  '.docker/config.json',
  '.netrc',
  '_netrc',
  '.npmrc',
  '.pypirc',
  '.pgpass',
  '.git-credentials',
  '.config/gh',
  '.config/gcloud',
];

/** Linux: keyrings, password stores and browser profiles (saved logins and cookies). */
const LINUX_SECRETS: readonly string[] = [
  '.local/share/keyrings',
  '.gnome2/keyrings',
  '.local/share/kwalletd',
  '.password-store',
  '.config/google-chrome',
  '.config/chromium',
  '.config/microsoft-edge',
  '.config/BraveSoftware',
  '.config/vivaldi',
  '.config/opera',
  '.mozilla',
  'snap/firefox',
  'snap/chromium',
  '.var/app/org.mozilla.firefox',
  '.var/app/com.google.Chrome',
];

const MAC_SECRETS: readonly string[] = [
  'Library/Keychains',
  'Library/Cookies',
  'Library/Safari',
  'Library/Application Support/Google/Chrome',
  'Library/Application Support/Chromium',
  'Library/Application Support/Microsoft Edge',
  'Library/Application Support/BraveSoftware',
  'Library/Application Support/Firefox',
  'Library/Application Support/Vivaldi',
  'Library/Application Support/com.operasoftware.Opera',
];

/** Windows, under AppData\Roaming: the credential stores and the keys that protect them, and browser profiles. */
const WINDOWS_ROAMING_SECRETS: readonly string[] = [
  'Microsoft/Credentials',
  'Microsoft/Protect',
  'Microsoft/Crypto',
  'Microsoft/Vault',
  'Microsoft/SystemCertificates',
  'Mozilla/Firefox/Profiles',
  'Opera Software',
  'gcloud',
  'GitHub CLI',
  // What was typed at a PowerShell prompt, passwords on a command line included.
  'Microsoft/Windows/PowerShell/PSReadLine',
];

/** Windows, under AppData\Local. */
const WINDOWS_LOCAL_SECRETS: readonly string[] = [
  'Microsoft/Credentials',
  'Microsoft/Vault',
  'Google/Chrome/User Data',
  'Chromium/User Data',
  'Microsoft/Edge/User Data',
  'BraveSoftware/Brave-Browser/User Data',
  'Vivaldi/User Data',
  'Mozilla/Firefox/Profiles',
];

/** Read, never change: these run code the next time the user logs in or opens a terminal. */
const POSIX_START_UP: readonly string[] = [
  '.bashrc',
  '.bash_profile',
  '.bash_login',
  '.bash_logout',
  '.profile',
  '.zshrc',
  '.zshenv',
  '.zprofile',
  '.zlogin',
  '.config/fish',
  '.config/autostart',
  '.config/systemd/user',
  '.config/powershell',
  '.gitconfig',
];

const MAC_START_UP: readonly string[] = ['Library/LaunchAgents'];

/**
 * Windows, under the home folder. The PowerShell folders hold its profile scripts and the modules it loads by
 * itself. The bash files are here because Git for Windows brings a bash that reads them from this folder.
 */
const WINDOWS_HOME_START_UP: readonly string[] = [
  '.gitconfig',
  'Documents/WindowsPowerShell',
  'Documents/PowerShell',
  '.config/powershell',
  '.bashrc',
  '.bash_profile',
  '.bash_login',
  '.bash_logout',
  '.profile',
  '.zshrc',
  '.zshenv',
  '.zprofile',
];
/** The same PowerShell folders under the Documents folder the system names, which is often not <home>\Documents (OneDrive moves it). */
const WINDOWS_DOCUMENTS_START_UP: readonly string[] = ['WindowsPowerShell', 'PowerShell'];
const WINDOWS_ROAMING_START_UP: readonly string[] = ['Microsoft/Windows/Start Menu/Programs/Startup'];

/**
 * The one registry of locations no bot may touch (`deny`: never read, never
 * written) or change (`readOnly`), whatever its workspace, extra folders,
 * preset or grants say. The file tools, the command classifier and the
 * command runner all take their list from here, through the sandbox policy,
 * so `read_file` on a key and `cat` of the same key get the same answer.
 * Nothing in settings and no approval lifts either tier: a secret a model has
 * read is in the transcript and in every later request.
 *
 * - deny: the app's own data folder (the scratch folder inside it is opened
 *   separately by the sandbox policy), key files and credential stores,
 *   the operating system's keyring and browser profiles.
 * - readOnly: shell profiles and start-up folders.
 *
 * Every entry is an absolute path for `env.platform`. The Windows and macOS
 * lists are written from documentation and were not checked on those
 * systems in this build.
 */
export function protectedPaths(env: PolicyEnv): { deny: string[]; readOnly: string[] } {
  const api = pathApiFor(env.platform);
  const home = env.homeDir;
  const under = (base: string, entries: readonly string[]): string[] => entries.map((entry) => api.resolve(base, ...entry.split('/')));

  const deny: string[] = [api.resolve(env.userDataDir), ...under(home, HOME_SECRETS)];
  const readOnly: string[] = [];

  if (env.platform === 'win32') {
    // Both the folders the environment names and the standard ones: an odd environment must not open a hole.
    const roaming = unique([api.resolve(home, 'AppData', 'Roaming'), ...absoluteEnv(env, 'APPDATA', api)], env.platform);
    const local = unique([api.resolve(home, 'AppData', 'Local'), ...absoluteEnv(env, 'LOCALAPPDATA', api)], env.platform);
    for (const base of roaming) {
      deny.push(...under(base, WINDOWS_ROAMING_SECRETS));
      readOnly.push(...under(base, WINDOWS_ROAMING_START_UP));
    }
    for (const base of local) deny.push(...under(base, WINDOWS_LOCAL_SECRETS));
    readOnly.push(...under(home, WINDOWS_HOME_START_UP));
    if (env.documentsDir !== '' && api.isAbsolute(env.documentsDir)) readOnly.push(...under(env.documentsDir, WINDOWS_DOCUMENTS_START_UP));
  } else {
    deny.push(...under(home, env.platform === 'darwin' ? MAC_SECRETS : LINUX_SECRETS));
    readOnly.push(...under(home, POSIX_START_UP));
    if (env.platform === 'darwin') readOnly.push(...under(home, MAC_START_UP));
  }
  return { deny: unique(deny, env.platform), readOnly: unique(readOnly, env.platform) };
}

function absoluteEnv(env: PolicyEnv, name: string, api: nodePath.PlatformPath): string[] {
  const value = env.env[name];
  return typeof value === 'string' && value !== '' && api.isAbsolute(value) ? [api.resolve(value)] : [];
}

function unique(paths: readonly string[], platform: NodeJS.Platform): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const path of paths) {
    const key = platform === 'win32' ? path.toLowerCase() : path;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(path);
  }
  return out;
}
