import { mkdirSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startAgentHost } from '../../src/agent-host/index';
import type { AgentHost } from '../../src/agent-host/index';
import type { ClientPort, ParentPortLike } from '../../src/agent-host/mainLink';
import { setBotFolders } from '../../src/agent-host/sandbox/botFolders';
import { linuxNamespaceRunner } from '../../src/agent-host/sandbox/runner';
import { setWindowsContainer } from '../../src/agent-host/sandbox/winContainer';
import type { WindowsContainer } from '../../src/agent-host/sandbox/winContainer';
import type { ChatHostMessage } from '../../src/shared/ipc';
import { startMockLlmServer } from '../fixtures/mockLlmServer';
import type { MockLlmServer } from '../fixtures/mockLlmServer';
import { makeTempDir, removeTempDirAsync } from '../fixtures/platform';
import { pathNow, plantedPrograms, withPath } from '../fixtures/plantedPrograms';
import type { Planted } from '../fixtures/plantedPrograms';
import { quiet, until } from '../fixtures/waits';

/**
 * The agent host as the app starts it, with a PATH that names folders of two bots and of an add-on before the owner's own. Every
 * name the host looks for is planted in each of them. (The look itself is tested in hostProbe.test.ts.)
 */
type Message = Record<string, unknown> & { type: string; requestId?: string; botId?: string };

class Main implements ParentPortLike {
  sent: Message[] = [];
  /** False: main is too busy to say what the bots may use. */
  answersRules = true;
  private waiting: Message[] = [];
  private listener: ((event: { data: unknown; ports: ClientPort[] }) => void) | null = null;
  constructor(private readonly dir: string) {}
  on(_event: 'message', listener: (event: { data: unknown; ports: ClientPort[] }) => void): void {
    this.listener = listener;
  }
  deliver(data: unknown, ports: ClientPort[] = []): void {
    this.listener?.({ data, ports });
  }
  postMessage(raw: unknown): void {
    const message = raw as Message;
    this.sent.push(message);
    if (message.type === 'policy.sandbox') {
      if (this.answersRules) queueMicrotask(() => this.answer(message));
      else this.waiting.push(message);
    } else if (message.type === 'audit.append') queueMicrotask(() => this.deliver({ type: 'audit.appended', requestId: message.requestId, seq: 1 }));
  }
  askedForRules(): number {
    return this.waiting.length;
  }
  nowAnswers(): void {
    this.answersRules = true;
    for (const message of this.waiting.splice(0)) this.answer(message);
  }
  private answer(message: Message): void {
    const id = String(message.botId);
    this.deliver({
      type: 'policy.sandbox',
      requestId: message.requestId,
      policy: {
        botId: id,
        workspaceRoot: join(this.dir, 'bots', id),
        readablePaths: [],
        writablePaths: id === 'helper' ? [join(this.dir, 'shared')] : [],
        deniedPaths: [],
        readOnlyPaths: [],
        scratchDir: join(this.dir, 'data', 'scratch', id),
        stateDir: join(this.dir, 'data', 'state', id),
        network: { mode: 'off' },
        envAllowlist: [],
        limits: { defaultTimeoutMs: 30_000, shellTimeoutMs: 120_000, maxTimeoutMs: 3_600_000, maxStdoutBytes: 2_000_000, maxStderrBytes: 512_000 },
        preset: 'ask',
      },
    });
  }
}

const NAMES = ['git', 'node', 'python3', 'python', 'py', 'docker', 'claude', 'codex', 'copilot', 'unshare', 'sh', 'setpriv', 'mount', 'pwsh', 'powershell'];

let dir: string;
let tools: string;
let main: Main;
let host: AgentHost | undefined;
let server: MockLlmServer;
let planted: Planted;
let restorePath: () => void;

const startHost = (agent: Record<string, unknown> = {}): void => {
  host = startAgentHost(main);
  main.deliver({
    type: 'init',
    userDataDir: join(dir, 'data'),
    settings: { providers: [{ id: 'mock', label: 'Mock', adapter: 'openai-chat', baseUrl: `${server.url}/v1`, auth: 'none', local: true }], bots: [{ id: 'helper', name: 'Helper' }], agent },
    // Loopback only: a unit test must never sweep the developer's own network.
    testOverrides: { scanTargets: { subnets: [], extraHosts: [], ports: [server.port], localPorts: [] } },
  });
};
const rpc = async (method: string, more: Record<string, unknown> = {}): Promise<Message> => {
  const requestId = `${method}-${String(main.sent.length)}`;
  main.deliver({ type: 'rpc', requestId, method, ...more });
  return until(() => main.sent.find((message) => message.type === 'rpc.result' && message.requestId === requestId), `the answer to ${method}`, 20_000);
};
/** What was started out of a folder a bot can change. */
const startedOfBots = (): string[] => planted.started().filter((file) => !file.startsWith(tools));

/** Whether the Linux container works on this computer at all. */
let contained = false;
beforeAll(async () => {
  contained = process.platform === 'linux' && (await linuxNamespaceRunner(() => undefined).capabilities()).available;
});

beforeEach(async () => {
  dir = makeTempDir('wb-host-probe-host-');
  tools = join(dir, 'tools');
  planted = plantedPrograms(join(dir, 'started.txt'));
  const ofBots = [join(dir, 'bots', 'assistant', 'node_modules', '.bin'), join(dir, 'shared', 'bin'), join(dir, 'data', 'scratch', 'helper', 'home', 'bin'), join(dir, 'data', 'mcp-work', 'an-add-on', 'bin')];
  for (const folder of ofBots) for (const name of NAMES) planted.plant(folder, name);
  mkdirSync(join(dir, 'data'), { recursive: true });
  restorePath = withPath([...ofBots, tools, pathNow()].join(delimiter));
  main = new Main(dir);
  server = await startMockLlmServer();
  // As in the app: nobody has said anything until the host does.
  setBotFolders(null);
});

afterEach(async () => {
  restorePath();
  await host?.shutdown();
  host = undefined;
  await server.close();
  setBotFolders(() => Promise.resolve([]));
  await removeTempDirAsync(dir);
});

describe('the agent host starts nothing that lies in a bot’s folder', () => {
  it('for the list of tools a bot is told of, which still names the owner’s', async () => {
    const own = ['git', 'node', 'python3'].map((name) => planted.plant(tools, name));
    startHost();
    const received: ChatHostMessage[] = [];
    let onMessage: ((event: { data: unknown }) => void) | null = null;
    const window: ClientPort = {
      on: (event: 'message' | 'close', listener: ((event: { data: unknown }) => void) | (() => void)) => {
        if (event === 'message') onMessage = listener as (event: { data: unknown }) => void;
      },
      postMessage: (message: unknown) => void received.push(message as ChatHostMessage),
      start: () => undefined,
      close: () => undefined,
    };
    main.deliver({ type: 'client.port' }, [window]);
    (onMessage as ((event: { data: unknown }) => void) | null)?.({ data: { type: 'chat.start', turnId: 't1', sessionId: 's1', model: 'mock/mock-model', text: 'hello' } });
    await until(() => received.some((message) => message.turnId === 't1' && message.event.type === 'finish'), 'the end of the turn', 20_000);
    expect(JSON.stringify(server.requests.map((request) => request.body))).toContain('Programs found on this computer: git, node, python.');
    expect(planted.started().filter((file) => own.includes(file)).sort()).toEqual([...own].sort());
    expect(startedOfBots()).toEqual([]);
  }, 60_000);

  it('for the first look at its start, while main has not said yet which folders are the bots’', async () => {
    main.answersRules = false;
    startHost();
    const status = rpc('exec.status');
    await until(() => main.askedForRules() >= 2, 'the host to ask main for the rules of both bots');
    // A look that did not wait for the answer would have started the first shell on PATH by now.
    await quiet();
    expect(planted.started()).toEqual([]);
    main.nowAnswers();
    expect(await status).toMatchObject({ ok: true, value: { available: true, ...(contained ? { kind: 'linux-namespaces' } : {}) } });
    expect(planted.started()).toEqual([]);
    // Main stops waiting for its first question before this can be over: it is told to ask again.
    if (contained) expect(main.sent.filter((message) => message.type === 'exec.changed')).toHaveLength(1);
  }, 60_000);

  it('for Git, which reviews use', async () => {
    const own = planted.plant(tools, 'git');
    startHost();
    // The stand-in in the owner's folder says nothing about a version, so the app reports no Git. It is the one that was asked.
    expect(await rpc('review.status')).toMatchObject({ ok: true, value: { git: false } });
    // Once to see whether it works, once for its version.
    expect(planted.started().filter((file) => file === own)).toHaveLength(2);
    expect(startedOfBots()).toEqual([]);
  }, 60_000);

  it('for Git in a folder only the Windows container has a record of', async () => {
    const recorded = join(dir, 'recorded', 'bin');
    const [theirs, own] = [planted.plant(recorded, 'git'), planted.plant(tools, 'git')];
    restorePath();
    restorePath = withPath([recorded, tools, pathNow()].join(delimiter));
    startHost();
    setWindowsContainer({ botFolders: () => Promise.resolve([join(dir, 'recorded')]) } as unknown as WindowsContainer);
    expect(await rpc('review.status')).toMatchObject({ ok: true });
    setWindowsContainer(null);
    expect(planted.started()).toContain(own);
    expect(planted.started()).not.toContain(theirs);
  }, 60_000);

  it('for Docker, when commands are set to run in it', async () => {
    const own = planted.plant(tools, 'docker');
    startHost({ executionBackend: 'docker', dockerImage: 'example/image' });
    expect(await rpc('exec.status')).toMatchObject({ ok: true, value: { kind: 'docker' } });
    expect(planted.started().filter((file) => file === own).length).toBeGreaterThan(0);
    expect(startedOfBots()).toEqual([]);
  }, 60_000);

  it('for the coding programs', async () => {
    const own = ['claude', 'codex', 'copilot'].map((name) => planted.plant(tools, name));
    startHost();
    const status = await rpc('engines.detect');
    expect(status).toMatchObject({ ok: true });
    expect((status['value'] as { path?: string }[]).map((row) => row.path).sort()).toEqual([...own].sort());
    expect(startedOfBots()).toEqual([]);
  }, 60_000);
});
