import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { renderRequest, toStoredMessages } from '../../src/agent-host/context/requestRenderer';
import { createRetention, emptyMarks } from '../../src/agent-host/context/retention';
import { STANDARD_PROFILE } from '../../src/agent-host/profile';
import { InvalidSessionIdError, SESSION_PREFIX, TranscriptStore, isValidSessionId, sessionKindOf, sessionPlatformOf } from '../../src/agent-host/transcriptStore';
import type { TranscriptRecord } from '../../src/agent-host/transcriptStore';

let dir: string;
let store: TranscriptStore;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'waivebot-transcripts-'));
  store = new TranscriptStore(dir);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const user = (n: number): TranscriptRecord => ({
  kind: 'user',
  id: `u${n}`,
  turnId: `t${n}`,
  at: new Date(0).toISOString(),
  content: `message ${n}`,
});

describe('TranscriptStore', () => {
  it('reads an unknown session as empty', async () => {
    expect(await store.read('never-written')).toEqual([]);
  });

  it('appends records as JSON Lines and reads them back in order', async () => {
    const assistant: TranscriptRecord = {
      kind: 'assistant',
      id: 'a1',
      turnId: 't1',
      at: new Date(1).toISOString(),
      model: 'local/m',
      content: 'line one\nline two',
      finish: 'stop',
    };
    await store.append('s_1-A', user(1));
    await store.append('s_1-A', assistant);

    expect(await store.read('s_1-A')).toEqual([user(1), assistant]);
    const raw = await readFile(join(dir, 'sessions', 's_1-A.jsonl'), 'utf8');
    expect(raw.endsWith('\n')).toBe(true);
    // The newline inside the content is escaped, so one record stays one line.
    expect(raw.trimEnd().split('\n')).toHaveLength(2);
  });

  it('keeps the order of appends that were not awaited', async () => {
    const records = Array.from({ length: 25 }, (_, i) => user(i));
    await Promise.all(records.map((r) => store.append('burst', r)));
    expect(await store.read('burst')).toEqual(records);
  });

  it('keeps sessions in separate files', async () => {
    await store.append('a', user(1));
    await store.append('b', user(2));
    expect(await store.read('a')).toEqual([user(1)]);
    expect(await store.read('b')).toEqual([user(2)]);
  });

  it('skips a torn or foreign line instead of failing the whole read', async () => {
    await store.append('torn', user(1));
    await writeFile(join(dir, 'sessions', 'torn.jsonl'), '{"kind":"user","turnId":"t9","cont\n[1,2]\n', { flag: 'a' });
    await store.append('torn', user(2));
    expect(await store.read('torn')).toEqual([user(1), user(2)]);
  });

  it.each(['', '../evil', 'a/b', 'a\\b', '..', 'a.b', 'a b', 'x'.repeat(65), 'a\0b'])(
    'rejects the invalid session id %j',
    async (id) => {
      expect(isValidSessionId(id)).toBe(false);
      await expect(store.append(id, user(1))).rejects.toBeInstanceOf(InvalidSessionIdError);
      await expect(store.read(id)).rejects.toBeInstanceOf(InvalidSessionIdError);
    },
  );

  it('accepts ids at the length limit', async () => {
    const id = 'x'.repeat(64);
    expect(isValidSessionId(id)).toBe(true);
    await store.append(id, user(1));
    expect(await store.read(id)).toEqual([user(1)]);
  });

  it('starts a new line after a line torn by a crash, so the next record is not lost with it', async () => {
    await store.append('crash', user(1));
    // What a crash in the middle of an append leaves: half a record and no line break.
    await writeFile(join(dir, 'sessions', 'crash.jsonl'), '{"kind":"assistant","id":"a1","turnId":"t1","content":"half an ans', { flag: 'a' });
    const reopened = new TranscriptStore(dir);
    await reopened.append('crash', user(2));
    await reopened.append('crash', user(3));
    expect(await reopened.read('crash')).toEqual([user(1), user(2), user(3)]);
  });

  it('gives lines written before records had ids an id from their position', async () => {
    await store.append('legacy', user(1));
    await writeFile(join(dir, 'sessions', 'legacy.jsonl'), '{"kind":"user","turnId":"t0","content":"old"}\n', { flag: 'a' });
    const records = await store.read('legacy');
    expect(records[1]).toMatchObject({ kind: 'user', id: 'line-2', content: 'old' });
  });
});

describe('TranscriptStore: sessions list and removal', () => {
  it('lists stored conversations newest first, titled by a title record or the first user text', async () => {
    await store.append('first', { kind: 'user', id: 'u1', turnId: 't1', at: '', content: `  What   is on the\nMarch invoice for Acme and when is it due, ${'and more '.repeat(20)}` });
    await store.append('first', { kind: 'assistant', id: 'a1', turnId: 't1', at: '', model: 'p/m', content: 'It is due on the 31st.', finish: 'stop' });
    await store.append('first', { kind: 'turn-end', id: 'e1', turnId: 't1', at: '', exit: 'completed', outcome: 'done' });
    await store.append('routine-7', { kind: 'user', id: 'u1', turnId: 't1', at: '', content: [{ type: 'text', text: 'Daily summary' }, { type: 'image', mediaType: 'image/png', data: 'AAAA' }] });
    await store.append('routine-7', { kind: 'title', id: 'x1', turnId: 't1', at: '', title: 'Morning report' });
    await store.append('routine-7', { kind: 'turn-end', id: 'e1', turnId: 't1', at: '', exit: 'budget_stop', outcome: 'paused' });
    await writeFile(join(dir, 'sessions', 'routine-7.state.json'), JSON.stringify({ version: 1, botId: 'bookkeeper' }));
    await writeFile(join(dir, 'sessions', 'empty.jsonl'), '');
    await writeFile(join(dir, 'sessions', 'not a session.jsonl'), '{}');
    await utimes(join(dir, 'sessions', 'first.jsonl'), new Date('2026-01-01T00:00:00Z'), new Date('2026-01-01T00:00:00Z'));
    await utimes(join(dir, 'sessions', 'routine-7.jsonl'), new Date('2026-02-01T00:00:00Z'), new Date('2026-02-01T00:00:00Z'));

    const list = await store.list();
    expect(list).toEqual([
      { id: 'routine-7', title: 'Morning report', botId: 'bookkeeper', updatedAt: '2026-02-01T00:00:00.000Z', messageCount: 1, kind: 'scheduled', lastOutcome: 'paused' },
      {
        id: 'first',
        title: 'What is on the March invoice for Acme and when is it due, a…',
        botId: 'assistant',
        updatedAt: '2026-01-01T00:00:00.000Z',
        messageCount: 2,
        kind: 'chat',
        lastOutcome: 'done',
      },
    ]);
    expect(list[1]?.title).toHaveLength(60);
    expect(await new TranscriptStore(join(dir, 'nowhere')).list()).toEqual([]);
  });

  it('tells the kind of run from the session id prefix', () => {
    expect([sessionKindOf('discord-1'), sessionKindOf('routine-1'), sessionKindOf('sub-1'), sessionKindOf('abc')]).toEqual(['gateway', 'scheduled', 'subagent', 'chat']);
  });

  it('removes the transcript, its marks and its state, and nothing else', async () => {
    await store.append('gone', user(1));
    await store.append('stays', user(2));
    await store.writeMarks('gone', '{"version":1}');
    await writeFile(join(dir, 'sessions', 'gone.state.json'), '{}');
    await store.remove('gone');
    await store.remove('never-existed');
    expect((await readdir(join(dir, 'sessions'))).sort()).toEqual(['stays.jsonl']);
    expect(await store.read('gone')).toEqual([]);
    expect(await store.readMarks('gone')).toBeNull();
    await expect(store.remove('../stays')).rejects.toBeInstanceOf(InvalidSessionIdError);
    // A conversation started again under the same id starts clean.
    await store.append('gone', user(3));
    expect(await store.read('gone')).toEqual([user(3)]);
  });
});

describe('TranscriptStore: marks live beside the transcript (P-063, P-250)', () => {
  it('writes marks atomically to sessions/<id>.marks.json and reads them back', async () => {
    expect(await store.readMarks('s1')).toBeNull();
    await store.writeMarks('s1', '{"version":1,"marks":{"stubbed":{},"argsClipped":{}}}');
    await store.writeMarks('s1', '{"version":1,"marks":{"stubbed":{"r1":{"reason":"pressure","chars":9}},"argsClipped":{}}}');
    expect(await store.readMarks('s1')).toContain('"r1"');
    // Written beside the file and moved into place: no temporary file is left behind.
    expect(await readdir(join(dir, 'sessions'))).toEqual(['s1.marks.json']);
    await expect(store.writeMarks('../x', '{}')).rejects.toBeInstanceOf(InvalidSessionIdError);
  });

  it('never rewrites stored content: eviction changes the marks file and the request, not one byte of the transcript', async () => {
    const big = 'INVOICE LINE '.repeat(600);
    const records: TranscriptRecord[] = [{ kind: 'user', id: 'u1', turnId: 't1', at: '', content: 'Read the invoices' }];
    for (let n = 1; n <= 6; n += 1) {
      records.push({ kind: 'assistant', id: `a${n}`, turnId: 't1', at: '', model: 'p/m', content: '', toolCalls: [{ id: `c${n}`, name: 'read_file', args: { path: `inv${n}.md` } }], finish: 'tool-calls' });
      records.push({ kind: 'tool', id: `r${n}`, turnId: 't1', at: '', callId: `c${n}`, name: 'read_file', ok: true, status: 'ok', modelText: big, summary: `Read inv${n}.md`, durable: { path: `inv${n}.md` } });
    }
    for (const record of records) await store.append('s1', record);
    const file = join(dir, 'sessions', 's1.jsonl');
    const before = await readFile(file, 'utf8');

    const view = toStoredMessages(await store.read('s1'));
    const retention = createRetention(STANDARD_PROFILE.retention);
    const size = (marks = emptyMarks()): number => JSON.stringify(renderRequest({ system: '', history: view, marks, strictAlternation: false })).length;
    const applied = retention.apply(view, (marks) => size(marks) / (size() / 0.95), 6);
    expect(applied.changed).toBe(true);
    await store.writeMarks('s1', retention.serialize());

    expect(await readFile(file, 'utf8')).toBe(before);
    // A full-text search over the stored content still finds every line; no stub is in it.
    expect(before.split('INVOICE LINE').length - 1).toBe(6 * 600);
    expect(before).not.toContain('no longer shown');
    expect(size(applied.marks)).toBeLessThan(size());

    // After a restart the same marks give the same request.
    const reloaded = createRetention(STANDARD_PROFILE.retention);
    reloaded.load((await store.readMarks('s1')) ?? '');
    expect(reloaded.apply(view, () => 0, 7).marks).toEqual(applied.marks);
  });
});

describe('TranscriptStore: a conversation survives a reload', () => {
  it('sends a parts message byte-identical after store, reload and request build (P-031)', async () => {
    const parts: TranscriptRecord = {
      kind: 'user',
      id: 'u1',
      turnId: 't1',
      at: '2026-01-01T00:00:00.000Z',
      content: [
        { type: 'text', text: 'What does this receipt say?\n"Quoted" and \u00e9\u4e2d' },
        { type: 'image', mediaType: 'image/jpeg', data: 'QUJDRA==' },
      ],
    };
    const live = renderRequest({ system: 'S', history: toStoredMessages([parts]), marks: emptyMarks(), strictAlternation: true });
    await store.append('s1', parts);
    await store.append('s1', { kind: 'assistant', id: 'a1', turnId: 't1', at: '', model: 'p/m', content: 'It says 12.50.', finish: 'stop' });

    const reloaded = await new TranscriptStore(dir).read('s1');
    const rebuilt = renderRequest({ system: 'S', history: toStoredMessages(reloaded), marks: emptyMarks(), strictAlternation: true });
    expect(JSON.stringify(rebuilt[1])).toBe(JSON.stringify(live[1]));
    // Parts stay parts: not wrapped a second time, not flattened to text.
    expect(rebuilt[1]?.content).toEqual(parts.content);
    // And again after a second round through the store.
    const twice = renderRequest({ system: 'S', history: toStoredMessages(await new TranscriptStore(dir).read('s1')), marks: emptyMarks(), strictAlternation: true });
    expect(JSON.stringify(twice)).toBe(JSON.stringify(rebuilt));
  });

  it('rebuilds the same model-side history after a reload, tool calls and results included', async () => {
    const records: TranscriptRecord[] = [
      { kind: 'user', id: 'u1', turnId: 't1', at: '', content: 'Total the invoices' },
      { kind: 'assistant', id: 'a1', turnId: 't1', at: '', model: 'p/m', content: 'Reading.', toolCalls: [{ id: 'c1', name: 'read_file', args: { path: 'a.md' } }], finish: 'tool-calls' },
      { kind: 'tool', id: 'r1', turnId: 't1', at: '', callId: 'c1', name: 'read_file', ok: true, status: 'ok', modelText: 'Total: 40', summary: 'Read a.md' },
      { kind: 'assistant', id: 'a2', turnId: 't1', at: '', model: 'p/m', content: 'The total is 40.', finish: 'stop' },
      { kind: 'turn-end', id: 'e1', turnId: 't1', at: '', exit: 'completed', outcome: 'done' },
    ];
    for (const record of records) await store.append('s1', record);
    const reloaded = await new TranscriptStore(dir).read('s1');
    expect(reloaded).toEqual(records);
    const wire = (list: TranscriptRecord[]): string => JSON.stringify(renderRequest({ system: 'S', history: toStoredMessages(list), marks: emptyMarks(), strictAlternation: true }));
    expect(wire(reloaded)).toBe(wire(records));
    expect(JSON.parse(wire(reloaded))).toHaveLength(5);
  });
});


describe('TranscriptStore: kinds of conversation, groups and side chats (phase 2)', () => {
  it('tells every kind of conversation by the start of its id, and a messaging one by its platform', () => {
    expect(SESSION_PREFIX).toEqual({ discord: 'discord-', telegram: 'telegram-', slack: 'slack-', routine: 'routine-', subagent: 'sub-', background: 'task-', group: 'group-', workflow: 'flow-' });
    const kinds = Object.fromEntries(['discord-1', 'telegram-55', 'slack-C01', 'routine-a', 'sub-x', 'task-9', 'group-abc', 'flow-r1-s2', 'b0a7c2', 'tasks', 'groups', 'telegrams', 'flows'].map((id) => [id, sessionKindOf(id)]));
    expect(kinds).toEqual({ 'discord-1': 'gateway', 'telegram-55': 'gateway', 'slack-C01': 'gateway', 'routine-a': 'scheduled', 'sub-x': 'subagent', 'task-9': 'background', 'group-abc': 'group', 'flow-r1-s2': 'workflow', b0a7c2: 'chat', tasks: 'chat', groups: 'chat', telegrams: 'chat', flows: 'chat' });
    expect(['discord-1', 'telegram-55', 'slack-C01', 'group-abc', 'chat'].map((id) => sessionPlatformOf(id))).toEqual(['discord', 'telegram', 'slack', undefined, undefined]);
  });

  it('records where a conversation belongs once, lists it, and a later message cannot move it', async () => {
    await store.append('group-1', user(1));
    await store.append('side-1', user(2));
    await store.append('telegram-55', user(3));
    await store.append('plain', user(4));
    await store.writeMetaOnce('group-1', { groupId: 'team' });
    await store.writeMetaOnce('group-1', { groupId: 'other-team' });
    await store.writeMetaOnce('side-1', { parent: { sessionId: 'task-9', taskId: 'task:9' } });
    await store.writeMetaOnce('side-1', { parent: { sessionId: 'another' } });
    // Nothing to record is not a record.
    await store.writeMetaOnce('plain', {});
    expect(await store.readMeta('group-1')).toEqual({ groupId: 'team' });
    expect(await store.readMeta('side-1')).toEqual({ parent: { sessionId: 'task-9', taskId: 'task:9' } });
    expect(await store.readMeta('plain')).toEqual({});
    expect(await store.readMeta('never-seen')).toEqual({});

    const listed = Object.fromEntries((await store.list()).map((summary) => [summary.id, summary]));
    expect(listed['group-1']).toMatchObject({ kind: 'group', groupId: 'team' });
    expect(listed['side-1']).toMatchObject({ kind: 'chat', parent: { sessionId: 'task-9', taskId: 'task:9' } });
    expect(listed['telegram-55']).toMatchObject({ kind: 'gateway', platform: 'telegram' });
    expect(listed.plain).not.toHaveProperty('groupId');
    expect(listed.plain).not.toHaveProperty('parent');
    expect(listed.plain).not.toHaveProperty('platform');
    expect((await readdir(join(dir, 'sessions'))).filter((name) => name.endsWith('.meta.json')).sort()).toEqual(['group-1.meta.json', 'side-1.meta.json']);

    // Removing a conversation removes what was recorded about it.
    await store.remove('group-1');
    expect(await store.readMeta('group-1')).toEqual({});
    expect(await readdir(join(dir, 'sessions'))).not.toContain('group-1.meta.json');
  });

  it('reads a damaged, foreign or over-long record of where a conversation belongs as none, and a group id only on a group conversation', async () => {
    await store.append('chatty', user(1));
    const meta = (name: string, text: string): Promise<void> => writeFile(join(dir, 'sessions', `${name}.meta.json`), text);
    await meta('chatty', '{not json');
    expect(await store.readMeta('chatty')).toEqual({});
    await meta('chatty', JSON.stringify({ version: 99, groupId: 'team' }));
    expect(await store.readMeta('chatty')).toEqual({});
    await meta('chatty', JSON.stringify({ version: 1, groupId: '../escape', parent: { sessionId: '../../vault' } }));
    expect(await store.readMeta('chatty')).toEqual({});
    await meta('chatty', JSON.stringify({ version: 1, groupId: 'team', filler: 'x'.repeat(5000) }));
    expect(await store.readMeta('chatty')).toEqual({});
    // A group id written next to an ordinary chat does not make it a group conversation.
    await meta('chatty', JSON.stringify({ version: 1, groupId: 'team' }));
    expect((await store.list()).find((summary) => summary.id === 'chatty')).not.toHaveProperty('groupId');
    await expect(store.writeMetaOnce('../escape', { groupId: 'team' })).rejects.toBeInstanceOf(InvalidSessionIdError);
  });

  it('shows who said what in a stored group conversation', async () => {
    const said = (id: string, botId: string, name: string, content: string): TranscriptRecord => ({ kind: 'assistant', id, turnId: 't1', at: '', model: 'local/m', content, finish: 'stop', speaker: { botId, name } });
    const records: TranscriptRecord[] = [user(1), said('a1', 'sales', 'Sales', 'Up 4 %.'), said('a2', 'books', 'Books', 'Costs are flat.'), { kind: 'assistant', id: 'a3', turnId: 't2', at: '', model: 'local/m', content: 'No speaker.', finish: 'stop' }];
    const items = store.toSessionView('group-1', records).items.flatMap((item) => (item.type === 'assistant' ? [[item.text, item.speaker]] : []));
    expect(items).toEqual([['Up 4 %.', { botId: 'sales', name: 'Sales' }], ['Costs are flat.', { botId: 'books', name: 'Books' }], ['No speaker.', undefined]]);
  });
});
