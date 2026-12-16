import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createCommandRunner, linuxNamespaceRunner, RUNNER_TEXTS } from '../../src/agent-host/sandbox/runner';
import type { RunnerCapabilities, SandboxPolicy } from '../../src/shared/sandbox';

const log = (): void => undefined;
const runner = linuxNamespaceRunner(log);
let capabilities: RunnerCapabilities;
let base: string;

function policyIn(dir: string, over: Partial<SandboxPolicy> = {}): SandboxPolicy {
  const workspace = join(dir, 'workspace');
  const data = join(dir, 'appdata');
  const scratch = join(data, 'scratch', 's1');
  for (const path of [workspace, scratch, join(dir, 'outside'), join(data, 'vault')]) mkdirSync(path, { recursive: true });
  writeFileSync(join(data, 'vault', 'keys.json'), 'TOP-SECRET');
  writeFileSync(join(dir, 'outside', 'single.txt'), 'ONE-FILE-SECRET');
  return {
    botId: 'assistant',
    workspaceRoot: workspace,
    readablePaths: [],
    writablePaths: [],
    deniedPaths: [data, join(dir, 'outside', 'single.txt')],
    readOnlyPaths: [],
    scratchDir: scratch,
    stateDir: join(data, 'state'),
    network: { mode: 'off' },
    envAllowlist: [],
    limits: { defaultTimeoutMs: 30_000, shellTimeoutMs: 120_000, maxTimeoutMs: 3_600_000, maxStdoutBytes: 2 * 1024 * 1024, maxStderrBytes: 512 * 1024 },
    preset: 'ask',
    ...over,
  };
}

const never = new AbortController().signal;

beforeAll(async () => {
  capabilities = await runner.capabilities();
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'wb-ns-')));
  if (!capabilities.available) {
    // Printed so a skipped run is never mistaken for a passing one.
    console.warn(`[linuxNamespaceRunner.test] SKIPPED: this machine does not allow unprivileged user namespaces (${capabilities.note})`);
  }
}, 60_000);

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('linux namespace runner (D1, P-219, X-01, X-14)', () => {
  it('reports what it measured, and never claims a per-site allowlist', () => {
    expect(capabilities.kind).toBe('linux-namespaces');
    expect(capabilities.networkAllowlist).toBe(false);
    if (capabilities.available) {
      expect(capabilities).toMatchObject({ fsWriteConfined: true, fsReadDenied: true, networkOff: true, processTreeKill: true, verifiedHere: true });
    } else {
      expect(capabilities).toMatchObject({ fsWriteConfined: false, fsReadDenied: false, networkOff: false, verifiedHere: false });
    }
  });

  it('a write inside the workspace succeeds and the scratch home is writable', async (ctx) => {
    if (!capabilities.available) return ctx.skip();
    const policy = policyIn(join(base, 'a'));
    const result = await runner.run({ shell: 'sh', command: 'echo hello > made.txt && echo note > "$HOME/note.txt" && echo t > "$TMPDIR/t.txt" && pwd' }, policy, never);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe(policy.workspaceRoot);
    expect(readFileSync(join(policy.workspaceRoot, 'made.txt'), 'utf8')).toBe('hello\n');
    expect(readFileSync(join(policy.scratchDir, 'home', 'note.txt'), 'utf8')).toBe('note\n');
  });

  it('a write outside the workspace fails', async (ctx) => {
    if (!capabilities.available) return ctx.skip();
    const dir = join(base, 'b');
    const policy = policyIn(dir);
    const target = join(dir, 'outside', 'escaped.txt');
    const result = await runner.run({ shell: 'sh', command: `echo x > '${target}'; echo "code=$?"; touch /etc/wb-escape 2>&1; echo "etc=$?"` }, policy, never);
    expect(result.stdout).toContain('code=2');
    expect(result.stdout).not.toContain('etc=0');
    expect(existsSync(target)).toBe(false);
    expect(existsSync('/etc/wb-escape')).toBe(false);
  });

  it('a program that looks read-only still cannot write through an argument: the container decides, not a list of safe commands (X-14)', async (ctx) => {
    if (!capabilities.available) return ctx.skip();
    const dir = join(base, 'c');
    const policy = policyIn(dir);
    writeFileSync(join(policy.workspaceRoot, 'in.txt'), 'b\na\n');
    const target = join(dir, 'outside', 'sorted.txt');
    const result = await runner.run({ shell: 'sh', command: `sort -o '${target}' in.txt` }, policy, never);
    expect(result.exitCode).not.toBe(0);
    expect(existsSync(target)).toBe(false);
  });

  it('another bot\u2019s scratch folder is hidden and cannot be written, even though both lie under one parent (D4)', async (ctx) => {
    if (!capabilities.available) return ctx.skip();
    const dir = join(base, 'two-bots');
    const policy = policyIn(dir);
    // Shaped as the main process builds it: <data>/scratch/<botId>, with the other bot's folder beside it.
    const other = join(dir, 'appdata', 'scratch', 'other-bot', 'session-1');
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, 'spill-1.txt'), 'OTHER-BOT-OUTPUT');
    const result = await runner.run(
      { shell: 'sh', command: `cat '${other}/spill-1.txt' 2>&1; echo planted > '${other}/spill-1.txt' 2>/dev/null; echo planted > '${other}/new.txt' 2>/dev/null; ls '${dir}/appdata/scratch'` },
      policy,
      never,
    );
    expect(result.stdout).not.toContain('OTHER-BOT-OUTPUT');
    expect(result.stdout.trim().split('\n').pop()).toBe('s1');
    expect(readFileSync(join(other, 'spill-1.txt'), 'utf8')).toBe('OTHER-BOT-OUTPUT');
    expect(existsSync(join(other, 'new.txt'))).toBe(false);
  });

  it('a denied folder shows nothing, a denied file reads as empty, and the scratch folder inside the denied folder still works', async (ctx) => {
    if (!capabilities.available) return ctx.skip();
    const dir = join(base, 'd');
    const policy = policyIn(dir);
    const data = join(dir, 'appdata');
    const result = await runner.run(
      { shell: 'sh', command: `ls -A '${data}'; echo "--"; cat '${data}/vault/keys.json' 2>&1; echo "--"; cat '${dir}/outside/single.txt'; echo "--"; ls '${data}/scratch'` },
      policy,
      never,
    );
    const [listing, secret, single, scratch] = result.stdout.split('--\n');
    expect(listing?.trim()).toBe('scratch');
    expect(secret).toContain('No such file');
    expect(result.stdout).not.toContain('TOP-SECRET');
    expect(single).toBe('');
    expect(result.stdout).not.toContain('ONE-FILE-SECRET');
    expect(scratch?.trim()).toBe('s1');
  });

  it('a connection fails, even to this machine', async (ctx) => {
    if (!capabilities.available) return ctx.skip();
    const server = createServer((socket) => {
      socket.on('error', () => undefined);
      socket.end('hi');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const policy = policyIn(join(base, 'e'));
      const script = `require('net').connect(${port},'127.0.0.1').on('connect',()=>{console.log('CONNECTED');process.exit(0)}).on('error',(e)=>{console.log('refused:'+e.code);process.exit(0)})`;
      const result = await runner.run({ shell: 'none', command: process.execPath, args: ['-e', script] }, { ...policy, envAllowlist: [] }, never);
      expect(result.stdout).toContain('refused:');
      expect(result.stdout).not.toContain('CONNECTED');
      // An allowlist cannot be enforced per host, so it is treated as off, never as on.
      const listed = await runner.run({ shell: 'none', command: process.execPath, args: ['-e', script] }, { ...policy, network: { mode: 'allowlist', hosts: ['127.0.0.1'] } }, never);
      expect(listed.stdout).toContain('refused:');
      // Only "unrestricted" keeps the host's network.
      const open = await runner.run({ shell: 'none', command: process.execPath, args: ['-e', script] }, { ...policy, network: { mode: 'unrestricted' } }, never);
      expect(open.stdout).toContain('CONNECTED');
    } finally {
      server.close();
    }
  });

  it('the command cannot undo the container: it has no power to remount, even in namespaces of its own', async (ctx) => {
    if (!capabilities.available) return ctx.skip();
    const dir = join(base, 'f');
    const policy = policyIn(dir);
    const target = join(dir, 'outside', 'after-remount.txt');
    const result = await runner.run(
      {
        shell: 'sh',
        command: `mount -o remount,bind,rw / 2>/dev/null; echo "remount=$?"; umount '${join(dir, 'appdata')}' 2>/dev/null; echo "umount=$?"; unshare --user --mount sh -c "mount -o remount,bind,rw / 2>/dev/null; echo x > '${target}'" 2>/dev/null; echo done`,
      },
      policy,
      never,
    );
    expect(result.stdout).toContain('done');
    expect(result.stdout).not.toContain('remount=0');
    expect(result.stdout).not.toContain('umount=0');
    expect(existsSync(target)).toBe(false);
  });

  it('a timeout kills the whole tree, including what the command put in the background', async (ctx) => {
    if (!capabilities.available) return ctx.skip();
    const policy = policyIn(join(base, 'g'));
    const marker = join(policy.workspaceRoot, 'late.txt');
    const started = Date.now();
    const result = await runner.run({ shell: 'sh', command: '(sleep 3; echo late > late.txt) & sleep 30', timeoutMs: 500 }, policy, never);
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBeNull();
    expect(Date.now() - started).toBeLessThan(8000);
    // A real wait, because the thing checked is that nothing is written: the background part writes three seconds
    // after its start, and this ends at least four seconds after it. Its process id is inside the container, so
    // there is nothing here to watch end instead.
    await new Promise((resolve) => setTimeout(resolve, 3500));
    expect(existsSync(marker)).toBe(false);
  }, 20_000);

  it('refuses rather than run uncontained when its container cannot be set up for a policy (X-01)', async (ctx) => {
    if (!capabilities.available) return ctx.skip();
    const dir = join(base, 'h');
    const policy = policyIn(dir);
    // The workspace itself is hidden: there is no safe layout, so nothing runs.
    const result = await runner.run({ shell: 'sh', command: 'echo ran > ran.txt' }, { ...policy, deniedPaths: [policy.workspaceRoot] }, never);
    expect(result.exitCode).toBeNull();
    expect(result.stderr).toBe(RUNNER_TEXTS.badPath);
    expect(existsSync(join(policy.workspaceRoot, 'ran.txt'))).toBe(false);
  });

  it.skipIf(process.platform !== 'linux')('finding an unshare program proves nothing: it is available only if a command really ran inside it (P-219), and otherwise nothing runs (X-01)', async () => {
    // An `unshare` that is installed and answers --version, but cannot make a namespace: what a machine with
    // user namespaces switched off looks like.
    const bin = join(base, 'fakebin');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'unshare'), '#!/bin/sh\n[ "$1" = "--version" ] && exit 0\necho "unshare: unshare failed: Operation not permitted" >&2\nexit 1\n');
    chmodSync(join(bin, 'unshare'), 0o755);
    const realPath = process.env['PATH'];
    process.env['PATH'] = `${bin}:/usr/bin:/bin`;
    try {
      const blocked = linuxNamespaceRunner(log);
      const blockedCapabilities = await blocked.capabilities();
      expect(blockedCapabilities).toMatchObject({ kind: 'linux-namespaces', available: false, fsWriteConfined: false, fsReadDenied: false, networkOff: false, verifiedHere: false });
      const policy = policyIn(join(base, 'blocked'));
      const result = await blocked.run({ shell: 'sh', command: 'echo ran > ran.txt' }, policy, never);
      expect(result).toMatchObject({ exitCode: null, stdout: '', stderr: RUNNER_TEXTS.notContained });
      expect(existsSync(join(policy.workspaceRoot, 'ran.txt'))).toBe(false);
      // The factory, asked for the best runner here, says honestly that it is the plain one.
      const chosen = await createCommandRunner({ platform: 'linux', log }).capabilities();
      expect(chosen).toMatchObject({ kind: 'restricted-process', available: true, fsWriteConfined: false, networkOff: false });
      expect(chosen.note).toContain('does not allow the protective container');
    } finally {
      process.env['PATH'] = realPath;
    }
  }, 30_000);

  it('when forced and unavailable it stays unavailable; the factory never swaps it for the plain runner behind the caller’s back (X-01)', async () => {
    const forced = createCommandRunner({ platform: 'linux', force: 'linux-namespaces', log });
    const forcedCapabilities = await forced.capabilities();
    expect(forcedCapabilities.kind).toBe('linux-namespaces');
    if (!forcedCapabilities.available) {
      const dir = join(base, 'i');
      const result = await forced.run({ shell: 'sh', command: 'echo ran > ran.txt' }, policyIn(dir), never);
      expect(result).toMatchObject({ exitCode: null, stderr: RUNNER_TEXTS.notContained });
    }
  }, 30_000);
});
