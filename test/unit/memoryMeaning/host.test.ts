import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startAgentHost } from '../../../src/agent-host/index';
import type { AgentHost } from '../../../src/agent-host/index';
import type { ParentPortLike } from '../../../src/agent-host/mainLink';
import { openSqlite } from '../../../src/agent-host/storage/sqlite';
import { HostControlRequest, HostEvent } from '../../../src/shared/ipc';
import { mockEmbeddings } from '../../fixtures/mockEmbeddings';
import type { MockEmbeddings } from '../../fixtures/mockEmbeddings';
import { WAIT } from '../../fixtures/waits';
import { removeTempDirAsync } from '../../fixtures/platform';

// The part that finds by meaning, where it sits in the agent host: started, told and stopped with it.

type Sent = Record<string, unknown> & { type: string };
const MODEL = 'ollama/nomic-embed-text:latest';

describe('finding by meaning in the agent host', () => {
  let dir: string;
  let service: MockEmbeddings;
  let host: AgentHost;
  let sent: Sent[];
  let deliver: (message: unknown) => void;
  let settings: (memory?: string) => Record<string, unknown>;

  const events = (name: string): Sent[] => sent.filter((m) => m.type === 'event' && m['event'] === name);
  const rpc = async (call: Record<string, unknown>): Promise<Sent> => {
    const requestId = `r-${sent.length}`;
    deliver({ type: 'rpc', requestId, ...call });
    return vi.waitFor(() => {
      const found = sent.find((m) => m.type === 'rpc.result' && m['requestId'] === requestId);
      if (found === undefined) throw new Error('no answer yet');
      return found;
    }, WAIT);
  };
  const start = (memory?: string): void => {
    sent = [];
    const parent: ParentPortLike = {
      on: (_event, listener) => (deliver = (data) => listener({ data, ports: [] })),
      postMessage: (message) => void sent.push(message as Sent),
    };
    host = startAgentHost(parent);
    deliver({ type: 'init', userDataDir: dir, settings: settings(memory), testOverrides: { memoryMeaning: { startMs: 0, changeMs: 0, retryMs: 50 } } });
  };
  const ready = (lines: number): Promise<void> => vi.waitFor(() => expect(events('memory.meaning').at(-1)?.['status']).toMatchObject({ model: MODEL, lines, ready: lines, trouble: null }), 10_000);

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'waivebot-meaning-host-'));
    service = mockEmbeddings();
    const { root } = await service.listen();
    settings = (memory) => ({
      providers: [{ id: 'ollama', label: 'Ollama', adapter: 'ollama-chat', baseUrl: root, auth: 'none', local: true }],
      roles: memory === undefined ? {} : { memory },
    });
    await mkdir(join(dir, 'memory', 'shared'), { recursive: true });
    await writeFile(join(dir, 'memory', 'shared', 'MEMORY.md'), '- Mrs. Keller was unhappy\n', 'utf8');
  });
  afterEach(async () => {
    await host.shutdown();
    await service.close();
    await removeTempDirAsync(dir);
  });

  it('starts with the app, hears of changed memory and settings, and tells the page', async () => {
    start(MODEL);
    await ready(1);
    // The figures under a chat are about the bot one talks to. What the app itself uses for the memory is not sent as such.
    expect(events('meter.update')).toEqual([]);
    expect(events('memory.meaning').every((event) => HostEvent.safeParse(event).success)).toBe(true);

    expect((await rpc({ method: 'memory.write', scope: 'shared', path: 'USER.md', content: '- Prefers mornings\n' }))['ok']).toBe(true);
    await ready(2);
    expect(service.texts()).toEqual(['Mrs. Keller was unhappy', 'Prefers mornings']);
    expect((await rpc({ method: 'memory.search', scope: 'shared', query: 'a complaint' }))['value']).toMatchObject([{ snippet: '- Mrs. Keller was unhappy' }]);
    expect((await rpc({ method: 'memory.meaningModels' }))['value']).toMatchObject({ models: [{ ref: MODEL, where: 'this-pc' }], ollamaHere: true });

    deliver({ type: 'settings.changed', settings: settings() });
    await vi.waitFor(() => expect(events('memory.meaning').at(-1)?.['status']).toMatchObject({ model: null }), WAIT);
    expect((await rpc({ method: 'memory.meaning' }))['value']).toMatchObject({ model: null });
    expect(existsSync(join(dir, 'memory', 'vectors.sqlite'))).toBe(false);
    expect((await rpc({ method: 'memory.search', scope: 'shared', query: 'a complaint' }))['value']).toEqual([]);
  });

  it('has main end the choice when Ollama passes the model on to the internet, unless the owner picked it from a list that said so', async () => {
    service.models = [{ id: 'nomic-embed-text:latest', remoteHost: 'https://gateway.example.net' }];
    start(MODEL);
    await vi.waitFor(() => expect(sent.filter((m) => m.type === 'meaning.passedOn')).toEqual([{ type: 'meaning.passedOn', model: MODEL }]), 10_000);
    expect(HostControlRequest.safeParse({ type: 'meaning.passedOn', model: MODEL }).success).toBe(true);
    expect(events('memory.meaning').at(-1)?.['status']).toMatchObject({ model: null, passedOnBy: 'Ollama' });
    expect(service.calls).toEqual([]);

    deliver({ type: 'settings.changed', settings: settings() });
    expect((await rpc({ method: 'memory.meaningModels' }))['value']).toMatchObject({ models: [{ ref: MODEL, where: 'online', host: 'gateway.example.net', passedOn: true }] });
    deliver({ type: 'settings.changed', settings: settings(MODEL) });
    await ready(1);
    expect(sent.filter((m) => m.type === 'meaning.passedOn')).toHaveLength(1);
  });

  it('takes what the owner deleted out of the index at once', async () => {
    start(MODEL);
    await ready(1);
    expect((await rpc({ method: 'memory.reset', scope: 'shared' }))['ok']).toBe(true);
    const db = openSqlite(join(dir, 'memory', 'vectors.sqlite'));
    expect(db.prepare('SELECT count(*) AS n FROM memory_vectors').get()).toEqual({ n: 0 });
    db.close();
  });

  it('ends its request when the app is closed, and closes its file', async () => {
    service.behave = () => ({ kind: 'hang' });
    start(MODEL);
    await vi.waitFor(() => expect(service.calls).toHaveLength(1), 10_000);
    await host.shutdown();
    await vi.waitFor(() => expect(service.cutOff).toBe(1), WAIT);
    // SQLite takes these two away when the last connection is closed.
    expect(existsSync(join(dir, 'memory', 'vectors.sqlite'))).toBe(true);
    expect(existsSync(join(dir, 'memory', 'vectors.sqlite-wal'))).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(service.calls).toHaveLength(1);
  });
});
