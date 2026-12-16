import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createTurnStateStore, emptyTurnState, interruptedWork, TurnState } from '../../src/agent-host/runs/turnState';
import { WAIT } from '../fixtures/waits';

const dir = (): Promise<string> => mkdtemp(join(tmpdir(), 'waivebot-state-'));
const AT = '2026-12-04T10:00:00.000Z';

describe('P-078 turn state is persisted and validated on load', () => {
  it('writes every change without the caller waiting, and reads it back in a new store', async () => {
    const folder = await dir();
    const store = createTurnStateStore(folder);
    const handle = await store.handle('chat-1');
    handle.update((state) => {
      state.todo = { turnId: 't1', items: [{ id: 'a', text: 'Draft', status: 'pending' }], deliverable: 'out.md' };
      state.notes = 'client is Acme';
      state.plan = { turnId: 't1', steps: [{ n: 1, text: 'One', status: 'pending' }], state: 'approved' };
      state.controls = { permissionMode: 'locked', thinking: 'off' };
      state.last = { turnId: 't0', exit: 'stalled', outcome: 'paused', open: { done: 0, total: 1 }, at: AT };
      state.checkpoint = { turnId: 't1', runId: 'r1', step: 3, round: 1, startedAt: AT };
    });
    await store.flush();
    const reread = await createTurnStateStore(folder).load('chat-1');
    expect(reread).toEqual(handle.get());
    expect(reread.controls).toEqual({ permissionMode: 'locked', thinking: 'off' });
  });

  it('lands many quick changes in order, and flush waits for all of them', async () => {
    const folder = await dir();
    const store = createTurnStateStore(folder);
    const handle = await store.handle('chat-1');
    for (let i = 1; i <= 50; i += 1) {
      handle.update((state) => {
        state.checkpoint = { turnId: 't1', runId: 'r1', step: i, round: 1, startedAt: AT };
      });
    }
    await store.flush();
    const onDisk = TurnState.parse(JSON.parse(await readFile(join(folder, 'chat-1.state.json'), 'utf8')));
    expect(onDisk.checkpoint?.step).toBe(50);
    // No half-written temp file is left behind.
    expect((await readdir(folder)).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('is on disk soon after a change even when nobody flushes (the host can be killed at any time)', async () => {
    const folder = await dir();
    const handle = await createTurnStateStore(folder).handle('chat-1');
    handle.admit({ id: 'call-1', kind: 'tool-call', turnId: 't1', name: 'write_file', effect: 'write', at: AT });
    await expect.poll(async () => readFile(join(folder, 'chat-1.state.json'), 'utf8').catch(() => ''), WAIT).toContain('call-1');
  });

  it('sets a file that fails validation aside and starts empty', async () => {
    const folder = await dir();
    await writeFile(join(folder, 'bad.state.json'), JSON.stringify({ version: 1, inbox: [{ id: '', kind: 'nonsense' }] }));
    await writeFile(join(folder, 'torn.state.json'), '{"version": 1, "notes": "half');
    const store = createTurnStateStore(folder);
    expect(await store.load('bad')).toEqual(emptyTurnState());
    expect(await store.load('torn')).toEqual(emptyTurnState());
    expect((await readdir(folder)).sort()).toEqual(['bad.state.json.invalid', 'torn.state.json.invalid']);
  });

  it('refuses a session id that could leave the folder', async () => {
    const store = createTurnStateStore(await dir());
    await expect(store.handle('../escape')).rejects.toThrow(/Invalid session id/);
    await expect(store.load('a/b')).rejects.toThrow(/Invalid session id/);
  });

  it('gives every caller the same live handle for a conversation', async () => {
    const store = createTurnStateStore(await dir());
    const [a, b] = await Promise.all([store.handle('chat-1'), store.handle('chat-1')]);
    a.update((state) => {
      state.notes = 'shared';
    });
    expect(b.get().notes).toBe('shared');
    expect((await store.load('chat-1')).notes).toBe('shared');
  });
});

describe('P-080 the durable inbox', () => {
  it('admits a row as pending and settles it once', async () => {
    const store = createTurnStateStore(await dir());
    const handle = await store.handle('chat-1');
    handle.admit({ id: 'prompt:t1', kind: 'prompt', turnId: 't1', at: AT });
    handle.admit({ id: 'c1', kind: 'tool-call', turnId: 't1', name: 'write_file', effect: 'write', at: AT });
    expect(handle.get().inbox.map((row) => row.state)).toEqual(['pending', 'pending']);
    handle.settle('c1', 'done');
    handle.settle('c1', 'failed');
    handle.settle('missing', 'done');
    expect(handle.get().inbox.find((row) => row.id === 'c1')?.state).toBe('done');
    // Admitting an id again replaces the row instead of leaving a second one pending for ever.
    handle.admit({ id: 'c1', kind: 'tool-call', turnId: 't1', name: 'write_file', at: AT });
    expect(handle.get().inbox.filter((row) => row.id === 'c1')).toHaveLength(1);
  });

  it('drops old settled rows before it would outgrow its limit, never a pending one', async () => {
    const handle = await createTurnStateStore(await dir()).handle('chat-1');
    handle.admit({ id: 'still-open', kind: 'tool-call', turnId: 't0', at: AT });
    for (let i = 0; i < 600; i += 1) {
      handle.admit({ id: `c${i}`, kind: 'tool-call', turnId: 't1', at: AT });
      handle.settle(`c${i}`, 'done');
    }
    const inbox = handle.get().inbox;
    expect(inbox.length).toBeLessThanOrEqual(200);
    expect(inbox.some((row) => row.id === 'still-open' && row.state === 'pending')).toBe(true);
    expect(() => TurnState.parse(handle.get())).not.toThrow();
  });
});

describe('P-079 a turn that died is reported, never replayed', () => {
  it('finds nothing after a turn that ended properly', () => {
    const state = emptyTurnState();
    state.inbox.push({ id: 'c1', kind: 'tool-call', turnId: 't1', name: 'write_file', at: AT, state: 'done' });
    expect(interruptedWork(state, 't2')).toBeNull();
  });

  it('names the calls that had started and says they were not run again', () => {
    const state = emptyTurnState();
    state.checkpoint = { turnId: 't1', runId: 'r1', step: 4, round: 1, startedAt: AT };
    state.inbox.push(
      { id: 'prompt:t1', kind: 'prompt', turnId: 't1', at: AT, state: 'pending' },
      { id: 'c1', kind: 'tool-call', turnId: 't1', name: 'write_file', effect: 'write', summary: 'report.md', at: AT, state: 'pending' },
      { id: 'c0', kind: 'tool-call', turnId: 't1', name: 'read_file', at: AT, state: 'done' },
    );
    const found = interruptedWork(state, 't2');
    expect(found?.rows.map((row) => row.id)).toEqual(['prompt:t1', 'c1']);
    expect(found?.note).toMatch(/^Interrupted:/);
    expect(found?.note).toContain('write_file: report.md');
    expect(found?.note).toMatch(/NOT run again/);
    expect(found?.note).not.toContain('read_file');
    expect(found?.notice).toMatch(/interrupted/);
  });

  it('reports a dead turn that had no call in flight, and ignores the current turn’s own checkpoint', () => {
    const state = emptyTurnState();
    state.checkpoint = { turnId: 't1', runId: 'r1', step: 1, round: 1, startedAt: AT };
    expect(interruptedWork(state, 't2')?.note).toMatch(/No action was in progress/);
    expect(interruptedWork(state, 't1')).toBeNull();
  });
});
