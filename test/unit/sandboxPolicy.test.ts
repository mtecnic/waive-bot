import { mkdir, mkdtemp, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSpillStore } from '../../src/agent-host/context/spillStore';
import { STANDARD_PROFILE } from '../../src/agent-host/profile';
import { createWorkspaceAccess, isInsidePath } from '../../src/agent-host/workspace/paths';
import type { PolicyEnv } from '../../src/main/policy/protectedPaths';
import { COMMAND_LIMITS, resolveSandboxPolicy, writablePlacesAsWritten } from '../../src/main/policy/sandboxPolicy';
import { defaultBot } from '../../src/shared/bots';
import type { BotDefinition } from '../../src/shared/bots';
import { SandboxPolicy } from '../../src/shared/sandbox';
import { Settings } from '../../src/shared/settings';
import { NO_SYMLINKS, removeTempDirAsync, WINDOWS } from '../fixtures/platform';

const bot = (over: Partial<BotDefinition>): BotDefinition => ({ ...defaultBot(), ...over });
const settingsWith = (...bots: BotDefinition[]): Settings => Settings.parse({ bots });

describe('resolveSandboxPolicy (this machine)', () => {
  let base: string;
  let env: PolicyEnv;
  /** A folder whose contents run when the owner next signs in: read, never written. Each system has its own. */
  const startUpFolder = (): string => (WINDOWS ? join(env.homeDir, 'AppData', 'Roaming', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup') : join(env.homeDir, '.config', 'systemd', 'user'));

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), 'waivebot-policy-')));
    env = { platform: process.platform, homeDir: join(base, 'home'), documentsDir: join(base, 'home', 'Documents'), userDataDir: join(base, 'home', '.config', 'waivebot'), tempDir: join(base, 'tmp'), env: {} };
    await mkdir(join(env.homeDir, '.ssh'), { recursive: true });
    await mkdir(env.userDataDir, { recursive: true });
  });
  afterEach(async () => {
    await removeTempDirAsync(base);
  });

  it('gives the default bot a workspace under Documents that need not exist yet', () => {
    const policy = resolveSandboxPolicy(Settings.parse({}), 'assistant', env);
    expect(policy).not.toBeNull();
    expect(SandboxPolicy.safeParse(policy).success).toBe(true);
    expect(policy).toMatchObject({
      botId: 'assistant',
      workspaceRoot: join(env.documentsDir, 'waivebot', 'assistant'),
      readablePaths: [],
      writablePaths: [],
      scratchDir: join(env.userDataDir, 'scratch', 'assistant'),
      network: { mode: 'off' },
      preset: 'ask',
    });
    expect(policy?.deniedPaths).toContain(env.userDataDir);
    expect(policy?.deniedPaths).toContain(join(env.homeDir, '.ssh'));
    // bash reads this on every system: on Windows the bash that comes with Git does.
    expect(policy?.readOnlyPaths).toContain(join(env.homeDir, '.bashrc'));
    expect(policy?.readOnlyPaths).toContain(startUpFolder());
  });

  it('uses the limits table: 30 s, 120 s for a shell, an hour at most; 2 MB and 512 KB of output (P-212)', () => {
    const policy = resolveSandboxPolicy(Settings.parse({}), 'assistant', env);
    expect(policy?.limits).toEqual({ defaultTimeoutMs: 30_000, shellTimeoutMs: 120_000, maxTimeoutMs: 3_600_000, maxStdoutBytes: 2 * 1024 * 1024, maxStderrBytes: 512 * 1024 });
    expect(policy?.limits).toEqual(COMMAND_LIMITS);
    expect(policy?.limits).not.toBe(COMMAND_LIMITS);
  });

  it('keeps the undo history outside the workspace, in a folder that is always the same for the same workspace', () => {
    const one = resolveSandboxPolicy(Settings.parse({}), 'assistant', env);
    const two = resolveSandboxPolicy(Settings.parse({}), 'assistant', env);
    expect(one?.stateDir).toBe(two?.stateDir);
    expect(one?.stateDir.startsWith(join(env.userDataDir, 'workspaces'))).toBe(true);
    expect(one?.stateDir.startsWith(one?.workspaceRoot ?? '')).toBe(false);
    const other = resolveSandboxPolicy(settingsWith(bot({ workspaceRoot: join(base, 'work') })), 'assistant', env);
    expect(other?.stateDir).not.toBe(one?.stateDir);
  });

  it('has no policy for a bot that does not exist', () => {
    expect(resolveSandboxPolicy(Settings.parse({}), 'ghost', env)).toBeNull();
  });

  it('refuses a workspace that is the file system root, the home folder, or a folder that holds the home folder', () => {
    for (const workspaceRoot of ['/', env.homeDir, base, join(env.homeDir, '..')]) {
      expect(resolveSandboxPolicy(settingsWith(bot({ workspaceRoot })), 'assistant', env), workspaceRoot).toBeNull();
    }
    expect(resolveSandboxPolicy(settingsWith(bot({ workspaceRoot: join(env.homeDir, 'Projects') })), 'assistant', env)).not.toBeNull();
  });

  it('refuses a workspace inside a protected place', () => {
    for (const workspaceRoot of [env.userDataDir, join(env.userDataDir, 'scratch'), join(env.userDataDir, 'sessions'), join(env.homeDir, '.ssh'), join(env.homeDir, '.ssh', 'keys'), join(env.homeDir, '.aws', 'x'), startUpFolder(), join(startUpFolder(), 'deeper')]) {
      expect(resolveSandboxPolicy(settingsWith(bot({ workspaceRoot })), 'assistant', env), workspaceRoot).toBeNull();
    }
  });

  it.skipIf(NO_SYMLINKS)('refuses a workspace that is not an absolute path or does not resolve', async () => {
    expect(resolveSandboxPolicy(settingsWith(bot({ workspaceRoot: 'relative/folder' })), 'assistant', env)).toBeNull();
    expect(resolveSandboxPolicy(settingsWith(bot({ workspaceRoot: '../up' })), 'assistant', env)).toBeNull();
    // A link that leads round in a circle.
    await symlink(join(base, 'loop-b'), join(base, 'loop-a'));
    await symlink(join(base, 'loop-a'), join(base, 'loop-b'));
    expect(resolveSandboxPolicy(settingsWith(bot({ workspaceRoot: join(base, 'loop-a', 'work') })), 'assistant', env)).toBeNull();
  });

  it.skipIf(NO_SYMLINKS)('judges a link by where it leads', async () => {
    await symlink(join(env.homeDir, '.ssh'), join(base, 'innocent'));
    expect(resolveSandboxPolicy(settingsWith(bot({ workspaceRoot: join(base, 'innocent') })), 'assistant', env)).toBeNull();
    expect(resolveSandboxPolicy(settingsWith(bot({ workspaceRoot: join(base, 'innocent', 'sub') })), 'assistant', env)).toBeNull();
    await mkdir(join(base, 'real-work'));
    await symlink(join(base, 'real-work'), join(base, 'shortcut'));
    expect(resolveSandboxPolicy(settingsWith(bot({ workspaceRoot: join(base, 'shortcut') })), 'assistant', env)?.workspaceRoot).toBe(join(base, 'real-work'));
  });

  it.skipIf(NO_SYMLINKS)('judges a workspace correctly when the home folder is itself reached through a link', async () => {
    await symlink(env.homeDir, join(base, 'home-link'));
    const linked: PolicyEnv = { ...env, homeDir: join(base, 'home-link'), userDataDir: join(base, 'home-link', '.config', 'waivebot') };
    expect(resolveSandboxPolicy(settingsWith(bot({ workspaceRoot: join(base, 'home-link', '.ssh') })), 'assistant', linked)).toBeNull();
    expect(resolveSandboxPolicy(settingsWith(bot({ workspaceRoot: join(base, 'home', '.ssh') })), 'assistant', linked)).toBeNull();
    expect(resolveSandboxPolicy(settingsWith(bot({ workspaceRoot: join(base, 'home') })), 'assistant', linked)).toBeNull();
  });

  it('sorts extra folders into read-only and writable, and leaves out the ones that cannot be used', () => {
    const policy = resolveSandboxPolicy(
      settingsWith(
        bot({
          workspaceRoot: join(base, 'work'),
          extraFolders: [
            { path: join(base, 'shared', 'reports'), write: false },
            { path: join(base, 'shared', 'outbox'), write: true },
            { path: join(env.homeDir, '.ssh'), write: false },
            { path: env.homeDir, write: false },
            { path: '/', write: true },
            { path: 'not/absolute', write: false },
            { path: env.userDataDir, write: true },
            { path: startUpFolder(), write: true },
          ],
        }),
      ),
      'assistant',
      env,
    );
    expect(policy?.readablePaths).toEqual([join(base, 'shared', 'reports')]);
    expect(policy?.writablePaths).toEqual([join(base, 'shared', 'outbox')]);
  });

  it('keeps bots out of each other\'s workspaces and memory (D4)', () => {
    const settings = settingsWith(bot({}), bot({ id: 'bookkeeper', name: 'Bookkeeper', workspaceRoot: join(base, 'books') }), bot({ id: 'writer', name: 'Writer' }));
    const assistant = resolveSandboxPolicy(settings, 'assistant', env);
    const bookkeeper = resolveSandboxPolicy(settings, 'bookkeeper', env);
    expect(assistant?.deniedPaths).toContain(join(base, 'books'));
    expect(assistant?.deniedPaths).toContain(join(env.documentsDir, 'waivebot', 'writer'));
    expect(assistant?.deniedPaths).toContain(join(env.userDataDir, 'memory', 'bookkeeper'));
    expect(assistant?.deniedPaths).toContain(join(env.userDataDir, 'memory', 'writer'));
    expect(assistant?.deniedPaths).not.toContain(assistant?.workspaceRoot);
    expect(assistant?.deniedPaths).not.toContain(join(env.userDataDir, 'memory', 'assistant'));
    expect(bookkeeper?.deniedPaths).toContain(join(env.documentsDir, 'waivebot', 'assistant'));
    expect(bookkeeper?.deniedPaths).not.toContain(join(base, 'books'));
    expect(bookkeeper?.workspaceRoot).toBe(join(base, 'books'));
    expect(bookkeeper?.stateDir).not.toBe(assistant?.stateDir);
  });

  it('gives each bot its own scratch folder: neither can open the other\'s saved output, private home or the shared parent (D4, M11)', async () => {
    const settings = settingsWith(bot({}), bot({ id: 'research', name: 'Research', network: { mode: 'unrestricted' } }));
    const a = resolveSandboxPolicy(settings, 'assistant', env);
    const b = resolveSandboxPolicy(settings, 'research', env);
    if (a === null || b === null) throw new Error('expected two policies');
    expect(a.scratchDir).toBe(join(env.userDataDir, 'scratch', 'assistant'));
    expect(b.scratchDir).toBe(join(env.userDataDir, 'scratch', 'research'));

    // What the real spill store and the command runner leave behind for bot A.
    const spill = createSpillStore(join(env.userDataDir, 'scratch'), STANDARD_PROFILE.results);
    const ref = await spill.spill({ botId: 'assistant', sessionId: 'session-of-a' }, 'read_file', 'the private ledger');
    await mkdir(join(a.scratchDir, 'home'), { recursive: true });
    await writeFile(join(a.scratchDir, 'home', '.netrc'), 'login');

    const forA = createWorkspaceAccess(a);
    const forB = createWorkspaceAccess(b);
    expect((await forA.resolve(ref.path, 'read')).ok).toBe(true);
    for (const path of [ref.path, join(a.scratchDir, 'home', '.netrc'), a.scratchDir, join(env.userDataDir, 'scratch')]) {
      for (const intent of ['read', 'list', 'write', 'delete'] as const) expect((await forB.resolve(path, intent)).ok, `${intent} ${path}`).toBe(false);
    }
    // The shared parent is not open to its own bot either: only the bot's own folder is.
    expect((await forA.resolve(join(env.userDataDir, 'scratch'), 'list')).ok).toBe(false);
    // The container mounts only what the policy names as scratch; the other bot's folder lies in the hidden data folder.
    expect(b.deniedPaths).toContain(env.userDataDir);
    expect(isInsidePath(a.scratchDir, b.scratchDir)).toBe(false);
    expect(isInsidePath(b.scratchDir, a.scratchDir)).toBe(false);
  });

  it('does not lock a bot out of its own folder when two bots were given the same one', () => {
    const settings = settingsWith(bot({ workspaceRoot: join(base, 'shared') }), bot({ id: 'second', name: 'Second', workspaceRoot: join(base, 'shared') }), bot({ id: 'inner', name: 'Inner', workspaceRoot: join(base, 'shared', 'inner') }));
    expect(resolveSandboxPolicy(settings, 'assistant', env)?.deniedPaths).not.toContain(join(base, 'shared'));
    // The folder inside is another bot's, and stays closed to the outer one.
    expect(resolveSandboxPolicy(settings, 'assistant', env)?.deniedPaths).toContain(join(base, 'shared', 'inner'));
    expect(resolveSandboxPolicy(settings, 'inner', env)?.deniedPaths).not.toContain(join(base, 'shared'));
  });

  it('takes the network rule and the preset from the bot, and is computed afresh each time', () => {
    // The default bot reads files and remembers; with a way out it holds all three parts of SEC5, so the owner's override is set here.
    const before = resolveSandboxPolicy(settingsWith(bot({ network: { mode: 'allowlist', hosts: ['example.com'] }, preset: 'auto', allowRiskyCombination: true })), 'assistant', env);
    expect(before).toMatchObject({ network: { mode: 'allowlist', hosts: ['example.com'] }, preset: 'auto' });
    const after = resolveSandboxPolicy(settingsWith(bot({ preset: 'locked' })), 'assistant', env);
    expect(after).toMatchObject({ network: { mode: 'off' }, preset: 'locked' });
  });

  it('passes no variable that names a credential', () => {
    const policy = resolveSandboxPolicy(Settings.parse({}), 'assistant', { ...env, env: { OPENAI_API_KEY: 'x', GITHUB_TOKEN: 'y' } });
    for (const name of policy?.envAllowlist ?? []) expect(name).not.toMatch(/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH/i);
  });
});

describe('resolveSandboxPolicy (Windows path forms; computed here, not checked on Windows)', () => {
  const env: PolicyEnv = {
    platform: 'win32',
    homeDir: 'C:\\Users\\Sam',
    documentsDir: 'C:\\Users\\Sam\\Documents',
    userDataDir: 'C:\\Users\\Sam\\AppData\\Roaming\\waivebot',
    tempDir: 'C:\\Users\\Sam\\AppData\\Local\\Temp',
    env: {},
    // A made-up computer: none of its paths is looked for on the one running the test (on Windows that would
    // be this computer's own C: drive, and a wait for a server called "server").
    realpath: null,
  };

  it('builds the default policy with Windows paths', () => {
    const policy = resolveSandboxPolicy(Settings.parse({}), 'assistant', env);
    expect(policy).toMatchObject({ workspaceRoot: 'C:\\Users\\Sam\\Documents\\waivebot\\assistant', scratchDir: 'C:\\Users\\Sam\\AppData\\Roaming\\waivebot\\scratch\\assistant' });
    expect(policy?.stateDir.startsWith('C:\\Users\\Sam\\AppData\\Roaming\\waivebot\\workspaces\\')).toBe(true);
    expect(policy?.deniedPaths).toContain('C:\\Users\\Sam\\AppData\\Roaming\\Microsoft\\Credentials');
    expect(policy?.envAllowlist).toContain('SystemDrive');
  });

  it('refuses a drive, the home folder, the Users folder, and protected folders in any letter case', () => {
    for (const workspaceRoot of ['C:\\', 'D:\\', 'C:\\Users\\Sam', 'c:\\users\\sam', 'C:\\Users', 'C:\\Users\\Sam\\.ssh', 'C:\\USERS\\SAM\\APPDATA\\ROAMING\\WAIVEBOT\\sessions', 'C:\\Users\\Sam\\AppData\\Local\\Google\\Chrome\\User Data\\Default', 'Documents\\work', '\\\\server\\share']) {
      expect(resolveSandboxPolicy(settingsWith(bot({ workspaceRoot })), 'assistant', env), workspaceRoot).toBeNull();
    }
    expect(resolveSandboxPolicy(settingsWith(bot({ workspaceRoot: 'D:\\Work\\Shop' })), 'assistant', env)?.workspaceRoot).toBe('D:\\Work\\Shop');
    expect(resolveSandboxPolicy(settingsWith(bot({ workspaceRoot: '\\\\server\\share\\shop' })), 'assistant', env)?.workspaceRoot).toBe('\\\\server\\share\\shop');
  });

  it('a folder on a network share is a workspace when it resolves, in any letter case, and is refused when the share cannot be reached', () => {
    const missing = (path: string): never => {
      throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
    };
    // The share answers and the folder is there (the system gives names back in its own spelling).
    const reachable: PolicyEnv = { ...env, realpath: (path) => (/^\\\\server\\share(\\|$)/i.test(path) ? `\\\\server\\share${path.slice('\\\\server\\share'.length)}` : missing(path)) };
    expect(resolveSandboxPolicy(settingsWith(bot({ workspaceRoot: '\\\\SERVER\\Share\\shop' })), 'assistant', reachable)?.workspaceRoot).toBe('\\\\server\\share\\shop');
    // The share itself is a whole drive's worth: refused like C:\.
    expect(resolveSandboxPolicy(settingsWith(bot({ workspaceRoot: '\\\\server\\share' })), 'assistant', reachable)).toBeNull();
    expect(resolveSandboxPolicy(settingsWith(bot({ workspaceRoot: '\\\\server\\share\\' })), 'assistant', reachable)).toBeNull();
    // A folder that does not exist yet on a share that answers: the share is resolved and the rest is appended.
    const shareOnly: PolicyEnv = { ...env, realpath: (path) => (/^\\\\server\\share\\?$/i.test(path) ? '\\\\server\\share\\' : missing(path)) };
    expect(resolveSandboxPolicy(settingsWith(bot({ workspaceRoot: '\\\\server\\share\\new\\shop' })), 'assistant', shareOnly)?.workspaceRoot).toBe('\\\\server\\share\\new\\shop');
    // Nothing answers: nothing on the path resolves, so there is no policy and the tools refuse.
    expect(resolveSandboxPolicy(settingsWith(bot({ workspaceRoot: '\\\\gone\\share\\shop' })), 'assistant', { ...env, realpath: missing })).toBeNull();
    // An extra folder on a share is kept, and a protected place reached through the home folder's share is not.
    const homeOnShare: PolicyEnv = { ...env, homeDir: '\\\\server\\homes\\Sam', documentsDir: '\\\\server\\homes\\Sam\\Documents' };
    expect(resolveSandboxPolicy(settingsWith(bot({ workspaceRoot: '\\\\SERVER\\HOMES\\sam\\.ssh\\keys' })), 'assistant', homeOnShare)).toBeNull();
    expect(resolveSandboxPolicy(settingsWith(bot({ workspaceRoot: '\\\\server\\homes' })), 'assistant', homeOnShare)).toBeNull();
    expect(resolveSandboxPolicy(settingsWith(bot({ workspaceRoot: '\\\\server\\homes\\Sam\\Work' })), 'assistant', homeOnShare)?.workspaceRoot).toBe('\\\\server\\homes\\Sam\\Work');
  });

  it('protects what runs at sign-in on Windows: the Startup folder, PowerShell profiles (also under a moved Documents folder) and the files Git\'s bash reads', () => {
    const moved: PolicyEnv = { ...env, documentsDir: 'D:\\OneDrive\\Documents' };
    const policy = resolveSandboxPolicy(Settings.parse({}), 'assistant', moved);
    for (const path of [
      'C:\\Users\\Sam\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup',
      'C:\\Users\\Sam\\Documents\\PowerShell',
      'C:\\Users\\Sam\\Documents\\WindowsPowerShell',
      'D:\\OneDrive\\Documents\\PowerShell',
      'D:\\OneDrive\\Documents\\WindowsPowerShell',
      'C:\\Users\\Sam\\.bashrc',
      'C:\\Users\\Sam\\.gitconfig',
    ]) {
      expect(policy?.readOnlyPaths, path).toContain(path);
    }
    expect(policy?.deniedPaths).toContain('C:\\Users\\Sam\\AppData\\Roaming\\Microsoft\\Windows\\PowerShell\\PSReadLine');
    // A workspace or a writable extra folder there is refused; reading one is not.
    expect(resolveSandboxPolicy(settingsWith(bot({ workspaceRoot: 'c:\\users\\sam\\appdata\\roaming\\microsoft\\windows\\start menu\\programs\\startup\\x' })), 'assistant', env)).toBeNull();
    const extra = resolveSandboxPolicy(settingsWith(bot({ workspaceRoot: 'D:\\Work', extraFolders: [{ path: 'D:\\OneDrive\\Documents\\PowerShell', write: true }, { path: 'D:\\OneDrive\\Documents\\Letters', write: true }] })), 'assistant', moved);
    expect(extra?.writablePaths).toEqual(['D:\\OneDrive\\Documents\\Letters']);
    // What a command is told about this computer: where things are and whose it is, nothing that names the owner's profile.
    expect(policy?.envAllowlist).toEqual(expect.arrayContaining(['SystemDrive', 'windir', 'ProgramFiles', 'ProgramW6432', 'CommonProgramFiles', 'PUBLIC', 'USERNAME', 'COMPUTERNAME', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS', 'OS']));
    for (const name of ['USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PSModulePath', 'OneDrive']) expect(policy?.envAllowlist, name).not.toContain(name);
  });

  it('names the places a bot may write to without a look at the disk, for a list that must not wait for a network drive', () => {
    const waits: PolicyEnv = {
      ...env,
      realpath: (path) => {
        throw new Error(`looked up: ${path}`);
      },
    };
    const own = bot({ workspaceRoot: '\\\\gone\\share\\shop', extraFolders: [{ path: 'D:\\More', write: true }, { path: 'D:\\Read', write: false }] });
    expect(writablePlacesAsWritten(settingsWith(own), 'assistant', waits)).toEqual({ workspaceRoot: '\\\\gone\\share\\shop', writablePaths: ['D:\\More'], scratchDir: resolveSandboxPolicy(Settings.parse({}), 'assistant', env)?.scratchDir });
    expect(writablePlacesAsWritten(settingsWith(own), 'nobody', waits)).toBeNull();
    // A bot that was given no folder: which of the two it has depends on the disk, so it is both.
    const moved: PolicyEnv = { ...waits, documentsDir: 'C:\\Users\\Sam\\OneDrive\\Documents' };
    const places = writablePlacesAsWritten(Settings.parse({}), 'assistant', moved);
    expect([places?.workspaceRoot, ...(places?.writablePaths ?? [])]).toEqual(['C:\\Users\\Sam\\OneDrive\\Documents\\waivebot\\assistant', 'C:\\Users\\Sam\\waivebot\\assistant']);
  });

  it('gives the same undo folder to the same workspace whatever the letter case', () => {
    const a = resolveSandboxPolicy(settingsWith(bot({ workspaceRoot: 'D:\\Work\\Shop' })), 'assistant', env);
    const b = resolveSandboxPolicy(settingsWith(bot({ workspaceRoot: 'd:\\work\\shop' })), 'assistant', env);
    expect(a?.stateDir).toBe(b?.stateDir);
  });
});
