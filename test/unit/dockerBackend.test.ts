/**
 * The Docker backend (requirement S12, ledger row P-379). There is no
 * Docker on the machine these tests run on: the argument list is checked as
 * a table, and the runner is driven against test/fixtures/mockDocker.mjs,
 * which writes down what it was started with. Nothing here shows what a
 * real Docker does.
 */
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DOCKER_TEXTS, DOCKER_WORKSPACE, dockerCommandRunner, dockerContainerName, dockerEnv, dockerRunArgs, dockerWorkdir } from '../../src/agent-host/sandbox/dockerBackend';
import { createCommandRunner } from '../../src/agent-host/sandbox/runner';
import type { NetworkPolicy, SandboxPolicy } from '../../src/shared/sandbox';

const MOCK = resolve(__dirname, '../fixtures/mockDocker.mjs');
const IMAGE = 'node:22-slim';
const posixHost = process.platform !== 'win32';
const log = (): void => undefined;

function policyFor(root: string, over: Partial<SandboxPolicy> = {}): SandboxPolicy {
  return {
    botId: 'assistant',
    workspaceRoot: root,
    readablePaths: ['/home/owner/Documents/reference'],
    writablePaths: ['/home/owner/Documents/shared'],
    deniedPaths: ['/home/owner/.ssh'],
    readOnlyPaths: [],
    scratchDir: '/data/scratch/s1',
    stateDir: '/data/workspaces/w1',
    network: { mode: 'off' },
    envAllowlist: [],
    limits: { defaultTimeoutMs: 5000, shellTimeoutMs: 5000, maxTimeoutMs: 10_000, maxStdoutBytes: 100_000, maxStderrBytes: 100_000 },
    preset: 'ask',
    ...over,
  };
}

const pairs = (args: string[], flag: string): string[] => args.flatMap((arg, i) => (arg === flag ? [args[i + 1] ?? ''] : []));

describe('dockerRunArgs: the hardening, flag by flag (P-379)', () => {
  const base = { image: IMAGE, containerName: 'waivebot-ws-0123456789abcdef', workdir: '/workspace/src', env: { HOME: '/tmp' }, command: ['sh', '-c', 'npm test'] };
  const args = dockerRunArgs({ ...base, policy: policyFor('/home/owner/shop') });

  it.each([
    ['every capability dropped', '--cap-drop', 'ALL'],
    ['no new privileges', '--security-opt', 'no-new-privileges'],
    ['a memory limit', '--memory', '4096m'],
    ['a CPU limit', '--cpus', '2'],
    ['a limit on the number of processes', '--pids-limit', '512'],
    ['no network', '--network', 'none'],
    ['one container, named for the workspace', '--name', 'waivebot-ws-0123456789abcdef'],
    ['the image is never fetched unasked', '--pull', 'never'],
    ['the working folder inside the workspace', '-w', '/workspace/src'],
  ])('%s: %s %s', (_what, flag, value) => {
    expect(pairs(args, flag)).toEqual([value]);
  });

  it('mounts the workspace read-write and nothing else of the computer', () => {
    expect(pairs(args, '-v')).toEqual(['/home/owner/shop:/workspace']);
    // No other way in: no second mount, no --mount, no volumes from elsewhere, no host devices.
    for (const flag of ['--mount', '--volumes-from', '--device', '--privileged', '--pid', '--ipc', '--cap-add', '--add-host', '-p', '--publish', '--env-file', '--tmpfs']) expect(args, flag).not.toContain(flag);
    // The bot's other folders, its scratch folder and the app's data are not in the list at all.
    const joined = args.join('\n');
    for (const path of ['/home/owner/Documents/reference', '/home/owner/Documents/shared', '/data/scratch/s1', '/data/workspaces/w1', '/home/owner/.ssh']) expect(joined).not.toContain(path);
    expect(joined).not.toContain('docker.sock');
  });

  it('ends with the image and then the command, so nothing after the image can be read as a flag of docker', () => {
    const at = args.indexOf(IMAGE);
    expect(args.slice(at)).toEqual([IMAGE, 'sh', '-c', 'npm test']);
    expect(args[0]).toBe('run');
    expect(args).toContain('--rm');
    // Without something to read, standard input is not kept open.
    expect(args).not.toContain('-i');
    expect(args).not.toContain('--user');
  });

  it.each<[NetworkPolicy, string[]]>([
    [{ mode: 'off' }, ['none']],
    // Docker cannot hold a container to a list of addresses, so a list is no network at all.
    [{ mode: 'allowlist', hosts: ['api.example.com'] }, ['none']],
    [{ mode: 'unrestricted' }, []],
  ])('the network is off unless the rule allows everything: %j', (network, expected) => {
    expect(pairs(dockerRunArgs({ ...base, policy: policyFor('/home/owner/shop', { network }) }), '--network')).toEqual(expected);
  });

  it('passes the environment name by name, the user and standard input only when asked', () => {
    const more = dockerRunArgs({ ...base, policy: policyFor('/home/owner/shop'), env: { HOME: '/tmp', LANG: 'de_DE.UTF-8' }, user: '1000:1000', stdin: true });
    expect(pairs(more, '-e')).toEqual(['HOME=/tmp', 'LANG=de_DE.UTF-8']);
    expect(pairs(more, '--user')).toEqual(['1000:1000']);
    expect(more.indexOf('-i')).toBeLessThan(more.indexOf(IMAGE));
  });

  it('a command that looks like flags stays a command', () => {
    const odd = dockerRunArgs({ ...base, policy: policyFor('/home/owner/shop'), command: ['--privileged', '-v', '/:/host'] });
    expect(odd.slice(odd.indexOf(IMAGE) + 1)).toEqual(['--privileged', '-v', '/:/host']);
    expect(pairs(odd.slice(0, odd.indexOf(IMAGE)), '-v')).toEqual(['/home/owner/shop:/workspace']);
  });
});

describe('the Docker backend: names, folders and environment', () => {
  it('one name per workspace: the same folder the same name, another folder another', () => {
    expect(dockerContainerName('/home/owner/shop')).toBe(dockerContainerName('/home/owner/shop'));
    expect(dockerContainerName('/home/owner/shop')).not.toBe(dockerContainerName('/home/owner/shop2'));
    expect(dockerContainerName('/home/owner/shop; rm -rf /')).toMatch(/^waivebot-ws-[0-9a-f]{16}$/);
  });

  it('maps a folder inside the workspace into the container and refuses one outside', () => {
    expect(dockerWorkdir('/home/owner/shop', undefined, 'linux')).toBe(DOCKER_WORKSPACE);
    expect(dockerWorkdir('/home/owner/shop', '/home/owner/shop', 'linux')).toBe('/workspace');
    expect(dockerWorkdir('/home/owner/shop', '/home/owner/shop/src/app', 'linux')).toBe('/workspace/src/app');
    expect(dockerWorkdir('/home/owner/shop', '/home/owner', 'linux')).toBeNull();
    expect(dockerWorkdir('/home/owner/shop', '/home/owner/shop2', 'linux')).toBeNull();
    expect(dockerWorkdir('/home/owner/shop', '/home/owner/shop/../.ssh', 'linux')).toBeNull();
    expect(dockerWorkdir('C:\\Users\\Owner\\shop', 'C:\\Users\\Owner\\shop\\src\\app', 'win32')).toBe('/workspace/src/app');
    expect(dockerWorkdir('C:\\Users\\Owner\\shop', 'D:\\other', 'win32')).toBeNull();
  });

  it('gives the command none of the host\'s environment except names the owner listed, and never a credential', () => {
    const host = { PATH: '/usr/bin', HOME: '/home/owner', SHOP_REGION: 'eu', API_TOKEN: 'secret', OPENAI_API_KEY: 'sk-secret' };
    const env = dockerEnv(policyFor('/w', { envAllowlist: ['SHOP_REGION', 'API_TOKEN', 'OPENAI_API_KEY', 'NOT_SET'] }), host);
    expect(env).toMatchObject({ SHOP_REGION: 'eu', HOME: '/tmp', TERM: 'dumb' });
    expect(env).not.toHaveProperty('PATH');
    expect(env).not.toHaveProperty('API_TOKEN');
    expect(env).not.toHaveProperty('OPENAI_API_KEY');
    expect(Object.values(env).join(' ')).not.toContain('secret');
  });
});

describe.runIf(posixHost)('the Docker backend against the stand-in program (never a real Docker)', () => {
  let dir: string;
  let root: string;
  let docker: string;
  let logFile: string;

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'waivebot-docker-')));
    root = join(dir, 'shop');
    await mkdir(join(root, 'src'), { recursive: true });
    logFile = join(dir, 'docker.log');
    // The stand-in is started by its full path, like the real program would be.
    docker = join(dir, 'docker');
    await writeFile(docker, `#!/bin/sh\nexec "${process.execPath}" "${MOCK}" "$@"\n`);
    await chmod(docker, 0o755);
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const runner = (mode = 'ok', extraEnv: Record<string, string> = {}) =>
    dockerCommandRunner({ dockerPath: docker, image: IMAGE, platform: process.platform, baseEnv: { PATH: process.env.PATH, MOCK_DOCKER_LOG: logFile, MOCK_DOCKER_MODE: mode, MOCK_DOCKER_IMAGE: IMAGE, ...extraEnv }, log });
  const calls = async (): Promise<{ argv: string[]; env: string[] }[]> => (await readFile(logFile, 'utf8')).split('\n').filter((l) => l !== '').map((l) => JSON.parse(l) as { argv: string[]; env: string[] });
  const never = new AbortController().signal;

  it('says it is there when the program answers, and never that it was verified', async () => {
    const caps = await runner().capabilities();
    expect(caps).toMatchObject({ kind: 'docker', available: true, verifiedHere: false, networkAllowlist: false, note: DOCKER_TEXTS.untested });
    expect(caps.note).toContain('never been run against a real Docker');
    // Through the host's own runner factory as well, whatever the backend says of itself.
    const viaFactory = createCommandRunner({ platform: process.platform, backend: { kind: 'docker', dockerPath: docker, image: IMAGE }, log });
    expect(await viaFactory.capabilities()).toMatchObject({ kind: 'docker', verifiedHere: false });
  });

  it('is not available, and runs nothing, when Docker does not answer or is not there', async () => {
    const down = runner('down');
    expect(await down.capabilities()).toMatchObject({ available: false, verifiedHere: false, note: DOCKER_TEXTS.notAnswering });
    const result = await down.run({ shell: 'sh', command: 'echo hi', cwd: root }, policyFor(root), never);
    expect(result).toMatchObject({ exitCode: null, stdout: '' });
    expect((await calls()).every((c) => c.argv[0] === 'version')).toBe(true);
    const missing = dockerCommandRunner({ dockerPath: join(dir, 'no-such-docker'), image: IMAGE, platform: process.platform, baseEnv: {}, log });
    expect(await missing.capabilities()).toMatchObject({ available: false, verifiedHere: false });
    expect(await missing.run({ shell: 'sh', command: 'echo hi' }, policyFor(root), never)).toMatchObject({ exitCode: null });
  });

  it('starts docker with the hardened argument list for the bot\'s folder, and hands back what the command printed', async () => {
    const seen: string[] = [];
    const result = await runner().run({ shell: 'sh', command: 'npm test && echo "done; $(id)"', cwd: join(root, 'src') }, policyFor(root), never, (chunk) => seen.push(chunk.text));
    expect(result).toMatchObject({ exitCode: 0, timedOut: false, cancelled: false });
    expect(result.stdout).toBe('MOCK RAN ["sh","-c","npm test && echo \\"done; $(id)\\""]\n');
    expect(seen.join('')).toBe(result.stdout);
    const run = (await calls()).find((c) => c.argv[0] === 'run');
    if (run === undefined) throw new Error('docker run was not started');
    const user = typeof process.getuid === 'function' && process.platform === 'linux' ? { user: `${process.getuid()}:${process.getgid?.() ?? 0}` } : {};
    expect(run.argv).toEqual(dockerRunArgs({ image: IMAGE, containerName: dockerContainerName(root), policy: policyFor(root), workdir: '/workspace/src', env: dockerEnv(policyFor(root), {}), command: ['sh', '-c', 'npm test && echo "done; $(id)"'], ...user }));
    expect(pairs(run.argv, '-v')).toEqual([`${root}:/workspace`]);
    expect(pairs(run.argv, '--network')).toEqual(['none']);
    expect(pairs(run.argv, '--cap-drop')).toEqual(['ALL']);
  });

  it('runs a program without a shell as exactly that program and its arguments, and passes standard input on', async () => {
    const result = await runner().run({ shell: 'none', command: 'python3', args: ['-c', 'print(1)', '--network=host'], stdin: 'fed to the command' }, policyFor(root), never);
    expect(result.stdout).toBe('MOCK RAN ["python3","-c","print(1)","--network=host"]\nfed to the command');
    const run = (await calls()).find((c) => c.argv[0] === 'run');
    expect(run?.argv).toContain('-i');
    expect(run?.argv.slice(run.argv.indexOf(IMAGE) + 1)).toEqual(['python3', '-c', 'print(1)', '--network=host']);
  });

  it('gives the docker program no credential from the host, and the container none of the host\'s environment', async () => {
    await runner('ok', { SHOP_API_TOKEN: 'secret-value' }).run({ shell: 'sh', command: 'env' }, policyFor(root, { envAllowlist: ['SHOP_API_TOKEN'] }), never);
    const run = (await calls()).find((c) => c.argv[0] === 'run');
    expect(run?.env).not.toContain('SHOP_API_TOKEN');
    expect(run?.argv.join('\n')).not.toContain('secret-value');
    expect(pairs(run?.argv ?? [], '-e').map((e) => e.split('=')[0])).toEqual(['HOME', 'TMPDIR', 'TERM', 'PAGER', 'GIT_PAGER', 'GIT_TERMINAL_PROMPT', 'PYTHONUNBUFFERED', 'PIP_DISABLE_PIP_VERSION_CHECK']);
  });

  it('refuses a folder outside the workspace, a Windows shell and a folder name docker would misread, before docker is started', async () => {
    const r = runner();
    expect(await r.run({ shell: 'sh', command: 'ls', cwd: dir }, policyFor(root), never)).toMatchObject({ exitCode: null, stderr: DOCKER_TEXTS.outsideFolder });
    expect(await r.run({ shell: 'powershell', command: 'Get-ChildItem' }, policyFor(root), never)).toMatchObject({ exitCode: null, stderr: DOCKER_TEXTS.windowsShell });
    expect(await r.run({ shell: 'cmd', command: 'dir' }, policyFor(root), never)).toMatchObject({ exitCode: null, stderr: DOCKER_TEXTS.windowsShell });
    // A colon in the folder's name would let it say "mount this other folder too".
    expect(await r.run({ shell: 'sh', command: 'ls' }, policyFor(`${root}:/etc`), never)).toMatchObject({ exitCode: null, stderr: DOCKER_TEXTS.badFolder });
    await expect(readFile(logFile, 'utf8')).rejects.toThrow();
  });

  it('reports the command\'s own exit code and error output', async () => {
    const result = await runner('exit7').run({ shell: 'sh', command: 'false' }, policyFor(root), never);
    expect(result).toMatchObject({ exitCode: 7, stderr: 'the command failed\n', timedOut: false });
  });

  it('a command that runs out of time is stopped, and its container is removed by name', async () => {
    const result = await runner('hang').run({ shell: 'sh', command: 'sleep 999', timeoutMs: 300 }, policyFor(root), never);
    expect(result).toMatchObject({ exitCode: null, timedOut: true });
    const all = await calls();
    expect(all.at(-1)?.argv).toEqual(['rm', '-f', dockerContainerName(root)]);
  });

  it('a cancelled command is stopped the same way', async () => {
    const stop = new AbortController();
    const pending = runner('hang').run({ shell: 'sh', command: 'sleep 999' }, policyFor(root), stop.signal);
    setTimeout(() => stop.abort(), 200);
    expect(await pending).toMatchObject({ exitCode: null, cancelled: true });
    expect((await calls()).at(-1)?.argv).toEqual(['rm', '-f', dockerContainerName(root)]);
  });

  it('clears away a container of the same name that an earlier run left behind, then runs once more', async () => {
    const result = await runner('conflict').run({ shell: 'sh', command: 'echo again' }, policyFor(root), never);
    expect(result.exitCode).toBe(0);
    expect((await calls()).map((c) => c.argv[0])).toEqual(['version', 'run', 'rm', 'run']);
  });

  it('commands of one workspace wait for each other: never two containers for one folder', async () => {
    const r = runner();
    const results = await Promise.all([1, 2, 3].map((n) => r.run({ shell: 'sh', command: `echo ${n}` }, policyFor(root), never)));
    expect(results.map((x) => x.exitCode)).toEqual([0, 0, 0]);
    const runs = (await calls()).filter((c) => c.argv[0] === 'run');
    // In the order they were asked for, each under the one name.
    expect(runs.map((c) => c.argv.at(-1))).toEqual(['echo 1', 'echo 2', 'echo 3']);
    expect(new Set(runs.map((c) => pairs(c.argv, '--name')[0])).size).toBe(1);
  });
});
