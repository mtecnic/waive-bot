import { describe, expect, it } from 'vitest';
import { BASE_ENV_NAMES, buildChildEnv, isSecretName } from '../../src/agent-host/sandbox/env';
import { WINDOWS_FORCED_ENV_NAMES, windowsHomeVars } from '../../src/shared/sandbox';
import { spawnBounded } from '../../src/agent-host/sandbox/proc';
import type { SandboxPolicy } from '../../src/shared/sandbox';

const policy = (envAllowlist: string[] = []): SandboxPolicy => ({
  botId: 'assistant',
  workspaceRoot: '/ws',
  readablePaths: [],
  writablePaths: [],
  deniedPaths: [],
  readOnlyPaths: [],
  scratchDir: '/scratch',
  stateDir: '/state',
  network: { mode: 'off' },
  envAllowlist,
  limits: { defaultTimeoutMs: 30_000, shellTimeoutMs: 120_000, maxTimeoutMs: 3_600_000, maxStdoutBytes: 1, maxStderrBytes: 1 },
  preset: 'ask',
});
const dirs = { home: '/scratch/home', temp: '/scratch/tmp' };

describe('buildChildEnv (P-218)', () => {
  const host = {
    PATH: '/usr/bin:/bin',
    LANG: 'en_GB.UTF-8',
    TZ: 'Europe/Berlin',
    HOME: '/home/owner',
    USERPROFILE: 'C:\\Users\\owner',
    TEMP: '/host/tmp',
    WAIVEBOT_CANARY: 'canary-value',
    OPENAI_API_KEY: 'sk-live',
    GITHUB_TOKEN: 'ghp_x',
    DB_PASSWORD: 'hunter2',
    CLIENT_SECRET: 's',
    NPM_CONFIG_REGISTRY: 'https://registry.example',
    EDITOR: 'vim',
  };

  it('passes the base names and nothing else of the host', () => {
    const env = buildChildEnv(policy(), host, dirs);
    expect(env['PATH']).toBe('/usr/bin:/bin');
    expect(env['LANG']).toBe('en_GB.UTF-8');
    expect(env['TZ']).toBe('Europe/Berlin');
    expect(env['WAIVEBOT_CANARY']).toBeUndefined();
    expect(env['EDITOR']).toBeUndefined();
    expect(Object.values(env)).not.toContain('canary-value');
    expect(BASE_ENV_NAMES).toEqual(['PATH', 'SystemRoot', 'ComSpec', 'PATHEXT', 'LANG', 'LC_ALL', 'TERM', 'TZ']);
  });

  it('adds the names on the policy allowlist', () => {
    const env = buildChildEnv(policy(['NPM_CONFIG_REGISTRY', 'EDITOR']), host, dirs);
    expect(env['NPM_CONFIG_REGISTRY']).toBe('https://registry.example');
    expect(env['EDITOR']).toBe('vim');
  });

  it('never passes a name that looks like a credential, even when the allowlist names it', () => {
    const env = buildChildEnv(policy(['OPENAI_API_KEY', 'GITHUB_TOKEN', 'DB_PASSWORD', 'CLIENT_SECRET']), host, dirs);
    for (const name of ['OPENAI_API_KEY', 'GITHUB_TOKEN', 'DB_PASSWORD', 'CLIENT_SECRET']) expect(env[name]).toBeUndefined();
    for (const value of ['sk-live', 'ghp_x', 'hunter2']) expect(Object.values(env)).not.toContain(value);
    for (const name of Object.keys(env)) expect(/KEY|TOKEN|SECRET|PASSWORD/i.test(name), name).toBe(false);
    expect(isSecretName('my_api_key')).toBe(true);
    expect(isSecretName('Token')).toBe(true);
    expect(isSecretName('PATH')).toBe(false);
  });

  it('points HOME, USERPROFILE, TEMP and TMP into the scratch folder, never at the host\u2019s', () => {
    const env = buildChildEnv(policy(['HOME', 'USERPROFILE', 'TEMP']), host, dirs);
    expect(env['HOME']).toBe('/scratch/home');
    expect(env['USERPROFILE']).toBe('/scratch/home');
    expect(env['TEMP']).toBe('/scratch/tmp');
    expect(env['TMP']).toBe('/scratch/tmp');
    expect(env['TMPDIR']).toBe('/scratch/tmp');
    expect(JSON.stringify(env)).not.toContain('owner');
  });

  it('on Windows every way of asking for home gives the private folder: HOMEDRIVE and HOMEPATH agree with USERPROFILE', () => {
    // Windows hands a new process HOMEDRIVE and HOMEPATH from the app's own environment when they are left
    // out, so leaving them out would point a command at the owner's real profile.
    const host = { Path: 'C:\\Windows', HOMEDRIVE: 'C:', HOMEPATH: '\\Users\\owner', USERPROFILE: 'C:\\Users\\owner', USERNAME: 'owner', LOGONSERVER: '\\\\PC' };
    const home = 'D:\\Data\\waivebot\\scratch\\assistant\\home';
    const env = buildChildEnv(policy(['USERNAME', 'HOMEDRIVE', 'HOMEPATH']), host, { home, temp: 'D:\\Data\\waivebot\\scratch\\assistant\\tmp' });
    expect(env['USERPROFILE']).toBe(home);
    expect(env['HOME']).toBe(home);
    expect(`${env['HOMEDRIVE'] ?? ''}${env['HOMEPATH'] ?? ''}`).toBe(home);
    expect(env['HOMEDRIVE']).toBe('D:');
    expect(env['APPDATA']).toBe(`${home}${process.platform === 'win32' ? '\\' : '/'}AppData${process.platform === 'win32' ? '\\' : '/'}Roaming`);
    expect(env['USERNAME']).toBe('owner');
    expect(JSON.stringify(env)).not.toContain('Users\\\\owner');
    // The two are among the names Windows fills in by itself; that list is what makes setting them necessary.
    expect(WINDOWS_FORCED_ENV_NAMES).toEqual(expect.arrayContaining(['HOMEDRIVE', 'HOMEPATH', 'USERPROFILE']));
  });

  it('splits a Windows home folder into drive and path, a share standing in for the drive, and leaves other paths alone', () => {
    expect(windowsHomeVars('C:\\Users\\Sam')).toEqual({ HOMEDRIVE: 'C:', HOMEPATH: '\\Users\\Sam' });
    expect(windowsHomeVars('c:/Users/Sam')).toEqual({ HOMEDRIVE: 'c:', HOMEPATH: '\\Users\\Sam' });
    expect(windowsHomeVars('D:\\')).toEqual({ HOMEDRIVE: 'D:', HOMEPATH: '\\' });
    expect(windowsHomeVars('D:')).toEqual({ HOMEDRIVE: 'D:', HOMEPATH: '\\' });
    expect(windowsHomeVars('\\\\server\\homes\\Sam')).toEqual({ HOMEDRIVE: '\\\\server\\homes', HOMEPATH: '\\Sam' });
    expect(windowsHomeVars('\\\\server\\homes')).toEqual({ HOMEDRIVE: '\\\\server\\homes', HOMEPATH: '\\' });
    expect(windowsHomeVars('/home/sam')).toEqual({});
    expect(windowsHomeVars('relative\\folder')).toEqual({});
    // On other systems nothing is added to what a command sees.
    expect(Object.keys(buildChildEnv(policy(), {}, dirs))).not.toContain('HOMEDRIVE');
  });

  it('matches Windows names without regard to case', () => {
    const env = buildChildEnv(policy(), { Path: 'C:\\Windows', SYSTEMROOT: 'C:\\Windows', comspec: 'C:\\Windows\\cmd.exe' }, dirs);
    expect(env['Path']).toBe('C:\\Windows');
    expect(env['SYSTEMROOT']).toBe('C:\\Windows');
    expect(env['comspec']).toBe('C:\\Windows\\cmd.exe');
  });

  it.skipIf(process.platform === 'win32')('a real child started with it sees no canary from the host environment', async () => {
    const hostEnv = { ...process.env, WAIVEBOT_CANARY: 'canary-value', FAKE_API_TOKEN: 'tok' };
    const env = buildChildEnv(policy(['FAKE_API_TOKEN']), hostEnv, { home: '/tmp', temp: '/tmp' });
    const result = await spawnBounded(
      { file: '/bin/sh', args: ['-c', 'env'], cwd: '/', env, timeoutMs: 10_000, maxStdoutBytes: 100_000, maxStderrBytes: 1000 },
      new AbortController().signal,
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('HOME=/tmp');
    expect(result.stdout).not.toContain('canary-value');
    expect(result.stdout).not.toContain('WAIVEBOT_CANARY');
    expect(result.stdout).not.toContain('FAKE_API_TOKEN');
  });
});
