import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { clampTimeout, createCommandRunner, linuxNamespaceRunner, LONG_COMMAND_CHARS, prepareServiceLaunch, restrictedProcessRunner, RUNNER_TEXTS, SERVICE_TEXTS, windowsSandboxRunner } from '../../src/agent-host/sandbox/runner';
import type { SandboxPolicy } from '../../src/shared/sandbox';
import { NO_SYMLINKS } from '../fixtures/platform';

const log = (): void => undefined;
const never = new AbortController().signal;
const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'wb-runner-')));
const linux = process.platform === 'linux';

afterAll(() => rmSync(base, { recursive: true, force: true }));

const LIMITS = { defaultTimeoutMs: 30_000, shellTimeoutMs: 120_000, maxTimeoutMs: 3_600_000, maxStdoutBytes: 2 * 1024 * 1024, maxStderrBytes: 512 * 1024 };

function policyIn(name: string, over: Partial<SandboxPolicy> = {}): SandboxPolicy {
  const dir = join(base, name);
  mkdirSync(join(dir, 'workspace', 'sub'), { recursive: true });
  mkdirSync(join(dir, 'outside'), { recursive: true });
  return {
    botId: 'assistant',
    workspaceRoot: join(dir, 'workspace'),
    readablePaths: [],
    writablePaths: [],
    deniedPaths: [],
    readOnlyPaths: [],
    scratchDir: join(dir, 'scratch'),
    stateDir: join(dir, 'state'),
    network: { mode: 'off' },
    envAllowlist: [],
    limits: LIMITS,
    preset: 'ask',
    ...over,
  };
}

describe('timeouts (P-212)', () => {
  it('defaults to 30 s for a program and 120 s for a shell command, and never passes the maximum of 3,600 s', () => {
    expect(clampTimeout({ shell: 'none' }, LIMITS)).toBe(30_000);
    expect(clampTimeout({ shell: 'sh' }, LIMITS)).toBe(120_000);
    expect(clampTimeout({ shell: 'powershell' }, LIMITS)).toBe(120_000);
    expect(clampTimeout({ shell: 'sh', timeoutMs: 5000 }, LIMITS)).toBe(5000);
    expect(clampTimeout({ shell: 'sh', timeoutMs: 99_999_999 }, LIMITS)).toBe(3_600_000);
    // A policy cannot raise the hard maximum either.
    expect(clampTimeout({ shell: 'sh', timeoutMs: 99_999_999 }, { ...LIMITS, maxTimeoutMs: 999_999_999 })).toBe(3_600_000);
    expect(clampTimeout({ shell: 'sh', timeoutMs: 99_999 }, { ...LIMITS, maxTimeoutMs: 10_000 })).toBe(10_000);
    for (const bad of [0, -5, Number.NaN]) expect(clampTimeout({ shell: 'sh', timeoutMs: bad }, LIMITS)).toBe(120_000);
  });
});

describe('the Windows sandbox runner without its helper program', () => {
  it('says the helper is missing, is not available, and runs nothing', async () => {
    const runner = windowsSandboxRunner(log, null);
    const capabilities = await runner.capabilities();
    expect(capabilities).toMatchObject({ kind: 'windows-sandbox', available: false, fsWriteConfined: false, fsReadDenied: false, networkOff: false, processTreeKill: false, verifiedHere: false });
    expect(capabilities.note).toContain('helper program is missing');
    const result = await runner.run({ shell: 'powershell', command: 'Get-Date' }, policyIn('win'), never);
    expect(result.exitCode).toBeNull();
    expect(result.stdout).toBe('');
  });
});

describe.skipIf(!linux)('restricted process runner', () => {
  const runner = restrictedProcessRunner(log);

  it('is available because a shell really ran, and claims no containment at all', async () => {
    const capabilities = await runner.capabilities();
    expect(capabilities).toMatchObject({
      kind: 'restricted-process',
      available: true,
      fsWriteConfined: false,
      fsReadDenied: false,
      networkOff: false,
      networkAllowlist: false,
      processTreeKill: true,
    });
    expect(capabilities.note).toContain('every command asks you first');
    expect(capabilities.note).toContain('scheduled tasks cannot run commands');
  });

  it('runs in the workspace with the scrubbed environment and a private home', async () => {
    const policy = policyIn('env');
    process.env['WAIVEBOT_RUNNER_CANARY'] = 'canary-value';
    try {
      const result = await runner.run({ shell: 'sh', command: 'pwd; echo "home=$HOME"; env' }, policy, never);
      expect(result.exitCode).toBe(0);
      const lines = result.stdout.split('\n');
      expect(lines[0]).toBe(policy.workspaceRoot);
      expect(lines[1]).toBe(`home=${join(policy.scratchDir, 'home')}`);
      expect(result.stdout).not.toContain('canary-value');
      expect(existsSync(join(policy.scratchDir, 'tmp'))).toBe(true);
    } finally {
      delete process.env['WAIVEBOT_RUNNER_CANARY'];
    }
  });

  it.skipIf(NO_SYMLINKS)('accepts a working folder inside the workspace and refuses one outside it, also through a link', async () => {
    const policy = policyIn('cwd');
    const inside = await runner.run({ shell: 'sh', command: 'pwd', cwd: join(policy.workspaceRoot, 'sub') }, policy, never);
    expect(inside.stdout.trim()).toBe(join(policy.workspaceRoot, 'sub'));
    const outside = join(base, 'cwd', 'outside');
    expect(await runner.run({ shell: 'sh', command: 'echo ran', cwd: outside }, policy, never)).toMatchObject({ exitCode: null, stdout: '', stderr: RUNNER_TEXTS.cwdOutside });
    symlinkSync(outside, join(policy.workspaceRoot, 'link'));
    expect(await runner.run({ shell: 'sh', command: 'echo ran', cwd: join(policy.workspaceRoot, 'link') }, policy, never)).toMatchObject({ exitCode: null, stderr: RUNNER_TEXTS.cwdOutside });
    expect(await runner.run({ shell: 'sh', command: 'echo ran', cwd: join(policy.workspaceRoot, 'nope') }, policy, never)).toMatchObject({ exitCode: null, stderr: RUNNER_TEXTS.cwdMissing });
  });

  it('refuses a shell this computer does not have instead of guessing another', async () => {
    const result = await runner.run({ shell: 'powershell', command: 'Get-Date' }, policyIn('shell'), never);
    expect(result).toMatchObject({ exitCode: null, stderr: RUNNER_TEXTS.wrongShell });
  });

  it('a command longer than 30,000 characters goes on standard input, not on the command line (P-214)', async () => {
    const policy = policyIn('long');
    expect(LONG_COMMAND_CHARS).toBe(30_000);
    const padding = `: ${'x'.repeat(LONG_COMMAND_CHARS)}`;
    // ps shows the command line of the shell itself: the long text must not be on it.
    const command = `${padding}\ntr '\\0' ' ' < /proc/$$/cmdline | wc -c > size.txt\necho done`;
    const result = await runner.run({ shell: 'sh', command }, policy, never);
    expect(result.stdout.trim()).toBe('done');
    expect(Number(readFileSync(join(policy.workspaceRoot, 'size.txt'), 'utf8'))).toBeLessThan(200);
    // A short command stays on the command line, where its own standard input is free for data.
    const short = await runner.run({ shell: 'sh', command: 'cat', stdin: 'data in' }, policy, never);
    expect(short.stdout).toBe('data in');
    // Both at once cannot be carried.
    expect(await runner.run({ shell: 'sh', command, stdin: 'data' }, policy, never)).toMatchObject({ exitCode: null, stderr: RUNNER_TEXTS.tooLong });
  });

  it('applies the timeout and the output caps from the policy', async () => {
    const policy = policyIn('caps', { limits: { ...LIMITS, shellTimeoutMs: 400, maxStdoutBytes: 50 } });
    const slow = await runner.run({ shell: 'sh', command: 'sleep 30' }, policy, never);
    expect(slow).toMatchObject({ timedOut: true, exitCode: null });
    const noisy = await runner.run({ shell: 'sh', command: 'head -c 5000 /dev/zero | tr "\\0" "a"', timeoutMs: 10_000 }, { ...policy, limits: { ...LIMITS, maxStdoutBytes: 50 } }, never);
    expect(noisy.stdout).toHaveLength(50);
    expect(noisy.truncated).toBe(true);
  });
});

describe('createCommandRunner', () => {
  it('on Windows without the helper selects the plain runner and says why the container is not used', async () => {
    const capabilities = await createCommandRunner({ platform: 'win32', log, windowsContainer: null }).capabilities();
    expect(capabilities.kind).toBe('restricted-process');
    expect(capabilities).toMatchObject({ fsWriteConfined: false, fsReadDenied: false, networkOff: false, verifiedHere: false });
    // No PowerShell on the machine this test runs on, so it is honestly unavailable here.
    if (process.platform !== 'win32') expect(capabilities.available).toBe(false);
    expect(capabilities.note).toContain('helper program is missing');
    expect(capabilities.fallbackReason).toContain('helper program is missing');
  });

  it.skipIf(!linux)('forced to the plain runner it reports that kind and no containment', async () => {
    const capabilities = await createCommandRunner({ platform: 'linux', force: 'restricted-process', log }).capabilities();
    expect(capabilities).toMatchObject({ kind: 'restricted-process', available: true, fsWriteConfined: false, networkOff: false });
  });

  it.skipIf(!linux)('on Linux picks the container when it really works, otherwise the plain runner, and keeps the choice', async () => {
    const runner = createCommandRunner({ platform: 'linux', log });
    const first = await runner.capabilities();
    const second = await runner.capabilities();
    expect(second).toBe(first);
    if (first.kind === 'linux-namespaces') {
      expect(first).toMatchObject({ available: true, fsWriteConfined: true, networkOff: true });
    } else {
      expect(first).toMatchObject({ kind: 'restricted-process', fsWriteConfined: false });
      expect(first.note).toContain('does not allow the protective container');
    }
    const policy = policyIn('factory');
    const result = await runner.run({ shell: 'sh', command: 'echo hi' }, policy, never);
    expect(result).toMatchObject({ exitCode: 0, stdout: 'hi\n' });
  }, 30_000);
});

describe('starting a long-lived add-on program (SEC1, SEC13, X-01)', () => {
  it('is a plain program with a built-up environment where there is no container, and says so', async () => {
    process.env['WB_TEST_SERVICE_TOKEN'] = 'must-not-pass';
    try {
      for (const platform of ['win32', 'darwin'] as const) {
        const policy = policyIn(`svc-${platform}`, { envAllowlist: ['PATH', 'WB_TEST_SERVICE_TOKEN'] });
        const prepared = await prepareServiceLaunch({ command: 'crm-mcp', args: ['--stdio'] }, policy, { platform, log });
        expect(prepared.ok).toBe(true);
        if (!prepared.ok) return;
        // NOT VERIFIED on Windows or macOS: only the shape of what would be started is checked here.
        expect(prepared.launch).toMatchObject({ file: 'crm-mcp', args: ['--stdio'], contained: false, cwd: realpathSync.native(policy.workspaceRoot) });
        expect(prepared.launch.markers).toBeUndefined();
        expect(prepared.launch.env['WB_TEST_SERVICE_TOKEN']).toBeUndefined();
        expect(prepared.launch.env['HOME']).toBe(join(realpathSync.native(policy.scratchDir), 'home'));
      }
    } finally {
      delete process.env['WB_TEST_SERVICE_TOKEN'];
    }
  });

  it('on Linux follows the command runner: inside the namespaces when they work here, with the network off unless the policy opens it', async () => {
    if (!linux) return;
    const available = (await linuxNamespaceRunner(log).capabilities()).available;
    const off = await prepareServiceLaunch({ command: 'crm-mcp', args: ['--stdio'] }, policyIn('svc-linux'), { platform: 'linux', log });
    const listed = await prepareServiceLaunch({ command: 'crm-mcp', args: [] }, policyIn('svc-linux-list', { network: { mode: 'allowlist', hosts: ['api.example.com'] } }), { platform: 'linux', log });
    const on = await prepareServiceLaunch({ command: 'crm-mcp', args: [] }, policyIn('svc-linux-net', { network: { mode: 'unrestricted' } }), { platform: 'linux', log });
    expect(off.ok && listed.ok && on.ok).toBe(true);
    if (!off.ok || !on.ok || !listed.ok) return;
    expect(off.launch.contained).toBe(available);
    if (!available) return;
    expect(off.launch.file).toMatch(/unshare$/);
    for (const flag of ['--user', '--mount', '--pid', '--kill-child', '--net']) expect(off.launch.args).toContain(flag);
    // A list of sites cannot be enforced for a program: it counts as off.
    expect(listed.launch.args).toContain('--net');
    expect(on.launch.args).not.toContain('--net');
    expect(off.launch.args.slice(-2)).toEqual(['crm-mcp', '--stdio']);
    expect(off.launch.markers?.ready).toMatch(/^wb-ready:[0-9a-f]{24}$/);
    expect(off.launch.markers?.ready).not.toBe(on.launch.markers?.ready);
    expect(off.launch.env['WB_RW']?.split('\n')).toContain(realpathSync.native(policyIn('svc-linux').workspaceRoot));
  });

  it('refuses when its working folder cannot be made', async () => {
    const policy = policyIn('svc-bad');
    // A file where a folder would have to be.
    const blocker = join(base, 'svc-bad', 'a-file');
    writeFileSync(blocker, 'x');
    const prepared = await prepareServiceLaunch({ command: 'x', args: [] }, { ...policy, workspaceRoot: join(blocker, 'place') }, { platform: 'darwin', log });
    expect(prepared).toEqual({ ok: false, message: SERVICE_TEXTS.noFolder });
  });
});
