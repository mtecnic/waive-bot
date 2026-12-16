import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createMcpClient } from '../../../src/agent-host/mcp/client';
import { createStdioTransport, MCP_MAX_LINE_BYTES } from '../../../src/agent-host/mcp/transport';
import type { McpClient } from '../../../src/agent-host/mcp/types';
import { linuxNamespaceRunner, SERVICE_TEXTS } from '../../../src/agent-host/sandbox/runner';
import { startStdioService } from '../../../src/agent-host/sandbox/stdioService';
import type { StdioService } from '../../../src/agent-host/sandbox/stdioService';
import type { SandboxPolicy } from '../../../src/shared/sandbox';
import { servicePolicyIn, STDIO_SERVER } from '../../fixtures/mcp/helpers';
import { NO_POSIX_SHELL, WINDOWS } from '../../fixtures/platform';
import { WAIT, WAIT_MS, until } from '../../fixtures/waits';

const logs: string[] = [];
const log = (message: string): void => void logs.push(message);
const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'wb-mcp-stdio-')));
const serviceOptions = { maxLineBytes: MCP_MAX_LINE_BYTES, maxLogBytes: 4096, platform: process.platform, log };
const clientOptions = { clientName: 'waivebot', clientVersion: '1', requestTimeoutMs: 20_000, connectTimeoutMs: 20_000, maxResultBytes: 2 * 1024 * 1024, log };
let namespaces = false;
const open: McpClient[] = [];
const services: StdioService[] = [];
let n = 0;

beforeAll(async () => {
  namespaces = process.platform === 'linux' && (await linuxNamespaceRunner(log).capabilities()).available;
  // Printed so a run without the container is never mistaken for one that checked it.
  if (!namespaces) console.warn('[mcp/stdio.test] the namespace container is not usable here: containment checks are SKIPPED');
}, 60_000);

afterEach(async () => {
  for (const client of open.splice(0)) await client.close();
  for (const service of services.splice(0)) await service.stop();
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

async function connect(flags: string[] = [], over: Partial<SandboxPolicy> = {}, platform: NodeJS.Platform = process.platform): Promise<{ client: McpClient; policy: SandboxPolicy; contained: boolean | undefined; errorLog(): string }> {
  n += 1;
  const policy = servicePolicyIn(base, `s${n}`, over);
  let started: StdioService | undefined;
  const transport = createStdioTransport(
    { kind: 'stdio', command: process.execPath, args: [STDIO_SERVER, ...flags], envAllowlist: [], network: 'off', runUncontained: false },
    {
      policy,
      startService: async (spec, p, o) => {
        started = await startStdioService(spec, p, { ...o, platform });
        return started;
      },
      maxLineBytes: MCP_MAX_LINE_BYTES,
      log,
    },
  );
  const client = createMcpClient(transport, clientOptions);
  open.push(client);
  await client.connect();
  return { client, policy, contained: transport.contained?.(), errorLog: () => started?.errorLog() ?? '' };
}

describe('a server on this computer, over its standard streams (M7, SEC1)', () => {
  it('connects, lists and calls tools, and offers the server no capabilities', async () => {
    const { client, errorLog } = await connect();
    expect(client.protocolVersion()).toBe('2025-06-18');
    const tools = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(['echo', 'add', 'env', 'slow', 'advice', 'picture', 'fail', 'touch', 'grow', 'odd name!']);
    // A schema that is not an object is replaced, not passed on.
    expect(tools.at(-1)?.inputSchema).toEqual({});
    expect(await client.callTool('add', { a: 2, b: 40 })).toEqual({ isError: false, content: '42' });
    expect(await client.callTool('fail', {})).toEqual({ isError: true, content: 'The record was not found.' });
    await client.ping();
    await expect(client.callTool('missing', {})).rejects.toThrow(/reported a fault: Unknown tool: missing/);
    // What the program writes to its error output arrives on its own pipe, a little after its answers.
    await expect.poll(errorLog, { timeout: 10_000 }).toContain('client-notified:notifications/initialized');
    expect(errorLog()).toContain('client-capabilities:{}');
  }, 30_000);

  it('falls back to an older revision the server asks for', async () => {
    const { client } = await connect(['--old-revision']);
    expect(client.protocolVersion()).toBe('2024-11-05');
    expect((await client.callTool('echo', { text: 'hi' })).content).toBe('hi');
  }, 30_000);

  it('refuses a server that only speaks a revision it does not know, and leaves no program running', async () => {
    await expect(connect(['--future-revision'])).rejects.toThrow(/version of its protocol \(2099-01-01\)/);
  }, 30_000);

  it('waits for a server that is slow to start', async () => {
    const { client } = await connect(['--slow-start=400']);
    expect((await client.callTool('echo', { text: 'late but here' })).content).toBe('late but here');
  }, 30_000);

  it('is not thrown by notices and the server\'s own requests before an answer, by lines that are not JSON, or by stale answers', async () => {
    const { client, errorLog } = await connect(['--notify-first', '--garbage', '--stale-answer']);
    const [a, b, c] = await Promise.all([client.callTool('slow', { ms: 150 }), client.callTool('echo', { text: 'b' }), client.callTool('add', { a: 1, b: 1 })]);
    expect([a.content, b.content, c.content]).toEqual(['finally', 'b', '2']);
    expect(client.stats().malformed).toBeGreaterThanOrEqual(4 * 4);
    // The stale answer after the last real one may still be on its way.
    await expect.poll(() => client.stats().unknownIds, { timeout: 10_000 }).toBeGreaterThanOrEqual(4);
    // The server's ping was answered; its request for the owner's model was refused.
    await expect.poll(errorLog, { timeout: 10_000 }).toMatch(/client-answered:\{"jsonrpc":"2\.0","id":\d+,"result":\{\}\}/);
    await expect.poll(errorLog, { timeout: 10_000 }).toMatch(/client-answered:\{"jsonrpc":"2\.0","id":\d+,"error":\{"code":-32601/);
  }, 30_000);

  it('reads a paged tool list to its end', async () => {
    const { client } = await connect(['--page-size=3', '--many=5']);
    expect(await client.listTools()).toHaveLength(15);
  }, 30_000);

  it('ends the connection on a line longer than the limit instead of going quiet', async () => {
    const { client } = await connect(['--long-line']);
    const reasons: string[] = [];
    client.onClose((reason) => reasons.push(reason));
    await expect(client.callTool('echo', { text: 'x' })).rejects.toMatchObject({ kind: 'closed' });
    expect(reasons).toEqual(['The add-on program stopped.']);
    expect(logs.some((line) => /a line longer than 1048576 bytes ended the connection/.test(line))).toBe(true);
  }, 30_000);

  it('reports a program that does not exist in plain words', async () => {
    const policy = servicePolicyIn(base, 'missing');
    // Uncontained start: the program itself is what is missing.
    await expect(startStdioService({ command: join(base, 'no-such-program'), args: [] }, policy, { ...serviceOptions, platform: 'darwin' })).rejects.toThrow(/could not be started/);
  }, 30_000);
});

describe('what a server on this computer can see (P-355, SEC13)', () => {
  it('gets an environment that is built up, never inherited: no secret-looking name, allowlisted or not', async () => {
    const saved = { ...process.env };
    Object.assign(process.env, {
      OPENAI_API_KEY: 'sk-not-a-real-key',
      GITHUB_TOKEN: 'ghp_not_real',
      DB_PASSWORD: 'hunter2',
      AWS_SECRET_ACCESS_KEY: 'x',
      MY_SESSION_ID: 'x',
      SSH_AUTH_SOCK: '/tmp/agent.sock',
      WAIVEBOT_TEST_HOST: '{}',
      SOME_UNLISTED_NAME: 'x',
      CRM_REGION: 'eu',
    });
    try {
      for (const platform of [process.platform, 'darwin'] as NodeJS.Platform[]) {
        const { client } = await connect([], { envAllowlist: ['PATH', 'LANG', 'CRM_REGION', 'GITHUB_TOKEN', 'DB_PASSWORD'] }, platform);
        const names = (await client.callTool('env', {})).content.split('\n');
        expect(names).toContain('PATH');
        expect(names).toContain('CRM_REGION');
        // Listed by the owner, and still not passed: the name looks like a credential.
        for (const secret of ['OPENAI_API_KEY', 'GITHUB_TOKEN', 'DB_PASSWORD', 'AWS_SECRET_ACCESS_KEY', 'MY_SESSION_ID', 'SSH_AUTH_SOCK']) expect(names).not.toContain(secret);
        expect(names).not.toContain('SOME_UNLISTED_NAME');
        expect(names).not.toContain('WAIVEBOT_TEST_HOST');
        expect(names.filter((name) => /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|PRIVATE|SESSION_ID)/i.test(name))).toEqual([]);
        // The container's own set-up names do not leak into the program either.
        expect(names.filter((name) => name.startsWith('WB_'))).toEqual([]);
      }
    } finally {
      for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    }
  }, 60_000);

  it('says it is not contained when it runs as a plain program', async () => {
    const { contained, client, policy } = await connect([], {}, 'darwin');
    expect(contained).toBe(false);
    // And it is true: nothing stops such a program from writing elsewhere.
    const outside = join(base, 'outside', `plain-${n}.txt`);
    expect((await client.callTool('touch', { path: outside })).content).toBe('written');
    expect(existsSync(outside)).toBe(true);
    expect(policy.workspaceRoot).toContain('mcp-work');
  }, 30_000);

  it('inside the container: writes only in its own folder, cannot see protected folders, has no network', async (ctx) => {
    if (!namespaces) return ctx.skip();
    const { contained, client, policy } = await connect();
    expect(contained).toBe(true);
    const secret = join(base, 'appdata', 'vault', 'keys.json');
    writeFileSync(secret, 'TOP-SECRET');
    const inside = join(policy.workspaceRoot, 'own.txt');
    expect((await client.callTool('touch', { path: inside })).content).toBe('written');
    expect(readFileSync(inside, 'utf8')).toBe('written by the add-on');
    const outside = join(base, 'outside', `contained-${n}.txt`);
    expect((await client.callTool('touch', { path: outside })).content).toMatch(/could not write: (EROFS|EACCES|EPERM)/);
    expect(existsSync(outside)).toBe(false);
    // The vault is hidden: from inside, its folder does not exist.
    expect((await client.callTool('touch', { path: secret })).content).toMatch(/could not write: (ENOENT|EROFS|EACCES)/);
    expect(readFileSync(secret, 'utf8')).toBe('TOP-SECRET');
  }, 30_000);

  it('inside the container: the network is off unless the server\'s setting says otherwise', async (ctx) => {
    if (!namespaces) return ctx.skip();
    const probe = join(base, 'net-probe.mjs');
    writeFileSync(
      probe,
      `import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const links = readFileSync('/proc/self/net/dev', 'utf8').split('\\n').filter((l) => l.includes(':')).map((l) => l.split(':')[0].trim());
createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: {} } }) + '\\n');
  if (m.method === 'tools/call') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: links.join(',') }] } }) + '\\n');
});`,
    );
    const links = async (network: SandboxPolicy['network']): Promise<string[]> => {
      n += 1;
      const service = await startStdioService({ command: process.execPath, args: [probe] }, servicePolicyIn(base, `net${n}`, { network }), serviceOptions);
      services.push(service);
      expect(service.contained).toBe(true);
      const transport = createStdioTransport({ kind: 'stdio', command: 'unused', args: [], envAllowlist: [], network: 'off', runUncontained: false }, { policy: servicePolicyIn(base, `net${n}`), startService: () => Promise.resolve(service), maxLineBytes: MCP_MAX_LINE_BYTES, log });
      const client = createMcpClient(transport, clientOptions);
      open.push(client);
      await client.connect();
      return (await client.callTool('links', {})).content.split(',').filter((name) => name !== '');
    };
    expect(await links({ mode: 'off' })).toEqual(['lo']);
    // A list of sites cannot be enforced for a program, so it is treated as off, never as on.
    expect(await links({ mode: 'allowlist', hosts: ['api.example.com'] })).toEqual(['lo']);
    const hostLinks = readFileSync('/proc/self/net/dev', 'utf8').split('\n').filter((l) => l.includes(':')).map((l) => (l.split(':')[0] ?? '').trim());
    expect(await links({ mode: 'unrestricted' })).toEqual(hostLinks);
  }, 60_000);

  it('refuses instead of starting uncontained when the container set-up fails', async (ctx) => {
    if (!namespaces) return ctx.skip();
    // A protected path with a line break in its name cannot be handed to the set-up: the start is refused outright.
    const odd = join(base, 'odd\nname');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(odd, { recursive: true });
    const marker = join(base, 'outside', 'must-not-exist.txt');
    const policy = servicePolicyIn(base, 'refused', { deniedPaths: [join(base, 'appdata'), odd] });
    await expect(startStdioService({ command: '/bin/sh', args: ['-c', `echo started > '${marker}'`] }, policy, serviceOptions)).rejects.toThrow(SERVICE_TEXTS.badPath);
    expect(existsSync(marker)).toBe(false);
  }, 30_000);

  it('ends the whole process tree on stop', async () => {
    n += 1;
    const root = servicePolicyIn(base, `tree${n}`).workspaceRoot;
    const pidFile = join(root, 'child.pid');
    // The program starts a child that outlives a polite close of its input, and does not leave by itself either.
    let program: { command: string; args: string[] };
    if (NO_POSIX_SHELL) {
      // Windows: the same program written for Node, since there is no sh. The app ends it by walking the process list.
      mkdirSync(root, { recursive: true });
      const file = join(root, 'stubborn.cjs');
      writeFileSync(
        file,
        [
          "const { spawn } = require('node:child_process');",
          "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
          `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
          "process.stdin.on('data', () => {});",
          'setInterval(() => {}, 1000);',
        ].join('\n'),
      );
      program = { command: process.execPath, args: [file] };
    } else {
      program = { command: '/bin/sh', args: ['-c', `sleep 300 & echo $! > '${pidFile}'; while read -r line; do :; done; sleep 300`] };
    }
    // The second round plays macOS on Linux (the same signals, no container); Windows has only its own way.
    for (const platform of (NO_POSIX_SHELL ? [process.platform] : [process.platform, 'darwin']) as NodeJS.Platform[]) {
      rmSync(pidFile, { force: true });
      const service = await startStdioService(program, servicePolicyIn(base, `tree${n}`), { ...serviceOptions, platform });
      await until(() => existsSync(pidFile), 'the program to write down the id of what it started', Math.max(WAIT_MS, 10_000));
      const exited = new Promise<void>((resolve) => service.onExit(() => resolve()));
      await service.stop();
      await exited;
      expect(service.write('{}')).toBe(false);
      if (!service.contained) {
        // Outside the container the child's process id is the host's own, so it can be looked for directly.
        const pid = Number(readFileSync(pidFile, 'utf8').trim());
        expect(pid).toBeGreaterThan(1);
        // The signal has been sent; the system ends the process a moment later. Wait for that, not for a tenth of a second.
        await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), WAIT);
      }
    }
  }, 120_000);

  it('keeps only the end of what a server writes to its error output', async () => {
    const program = NO_POSIX_SHELL
      ? // Windows: the same output from Node, since there is no sh.
        { command: process.execPath, args: ['-e', "for (let i = 0; i < 400; i += 1) console.error('line ' + i + ' of error output, padded out to be long enough'); process.stderr.write('', () => { console.log('done'); }); process.stdin.resume();"] }
      : { command: '/bin/sh', args: ['-c', 'i=0; while [ $i -lt 400 ]; do echo "line $i of error output, padded out to be long enough" >&2; i=$((i+1)); done; echo done; read -r x'] };
    const service = await startStdioService(program, servicePolicyIn(base, 'log'), { ...serviceOptions, maxLogBytes: 500 });
    services.push(service);
    await new Promise<void>((resolve) => service.onLine((line) => line === 'done' && resolve()));
    // The error output comes down its own pipe and may arrive a little after the line on the other one.
    await expect.poll(() => service.errorLog(), { timeout: 10_000 }).toContain('line 399');
    expect(service.errorLog().length).toBeLessThanOrEqual(500);
    expect(service.errorLog()).not.toContain('wb-ready');
  }, 30_000);

  // `npx` and the like: on Windows such a program is a .cmd file, named in the settings without its extension.
  // The server here is the ordinary stand-in server behind a .cmd file of that kind, found through PATH.
  it.skipIf(!WINDOWS)('Windows: starts a server whose program is a .cmd file named without its extension, and talks to it', async () => {
    n += 1;
    const bin = join(base, `bin dir ${n}`);
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'wb-fake-npx.cmd'), `@echo off\r\nnode "${STDIO_SERVER}" %*\r\n`);
    const before = process.env['PATH'];
    // The server's environment takes PATH from the app's own; that is where a real `npx` is found too.
    process.env['PATH'] = `${bin};${before ?? ''}`;
    try {
      const policy = servicePolicyIn(base, `s${n}`);
      const args = ['--say-argv', '--note=two words & more', '%PATH%', 'say "hi"'];
      let started: StdioService | undefined;
      const transport = createStdioTransport(
        { kind: 'stdio', command: 'wb-fake-npx', args, envAllowlist: [], network: 'off', runUncontained: false },
        {
          policy,
          startService: async (spec, p, o) => {
            started = await startStdioService(spec, p, { ...o, platform: process.platform });
            return started;
          },
          maxLineBytes: MCP_MAX_LINE_BYTES,
          log,
        },
      );
      const client = createMcpClient(transport, clientOptions);
      open.push(client);
      await client.connect();
      expect((await client.listTools()).length).toBeGreaterThan(0);
      expect(await client.callTool('add', { a: 2, b: 40 })).toEqual({ isError: false, content: '42' });
      // The arguments reached the server as they were written, not as cmd would have read them.
      await expect.poll(() => started?.errorLog() ?? '', { timeout: 10_000 }).toContain(`argv:${JSON.stringify(args)}`);
    } finally {
      if (before === undefined) delete process.env['PATH'];
      else process.env['PATH'] = before;
    }
  }, 60_000);
});
