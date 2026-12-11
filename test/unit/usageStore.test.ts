import { mkdtemp, readdir, readFile, rm, stat, writeFile, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createUsageStore, dayOfEvent, localDay } from '../../src/agent-host/budgets/usageStore';
import type { UsageEvent } from '../../src/shared/budgets';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'waivebot-usage-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Local noon of a local calendar day, so the test holds in any time zone. */
const at = (y: number, m: number, d: number, h = 12): string => new Date(y, m - 1, d, h).toISOString();

function event(over: Partial<UsageEvent> = {}): UsageEvent {
  return {
    at: at(2026, 12, 4),
    runId: 'run-1',
    taskId: 'task-1',
    botId: 'assistant',
    sessionId: 's1',
    role: 'main',
    provider: 'hosted',
    model: 'big',
    input: 1000,
    output: 200,
    durationMs: 1500,
    outcome: 'stop',
    ...over,
  };
}

describe('usage store (P-271)', () => {
  it('appends one line per call to a file per local month and reads them back oldest first', async () => {
    const store = createUsageStore(join(dir, 'usage'));
    await store.append(event({ at: at(2026, 11, 30), taskId: 'a' }));
    await store.append(event({ at: at(2026, 12, 4, 9), taskId: 'c', cachedInput: 400, reasoning: 50, costUsd: 0.25 }));
    await store.append(event({ at: at(2026, 12, 1), taskId: 'b' }));
    await store.flush();

    expect((await readdir(join(dir, 'usage'))).sort()).toEqual(['usage-2026-11.jsonl', 'usage-2026-12.jsonl']);
    const december = (await readFile(join(dir, 'usage', 'usage-2026-12.jsonl'), 'utf8')).trim().split('\n');
    expect(december).toHaveLength(2);
    // Every field of the event is on the line: who answered, in which role, what it used, how long, how it ended.
    expect(JSON.parse(december[0]!)).toEqual(event({ at: at(2026, 12, 4, 9), taskId: 'c', cachedInput: 400, reasoning: 50, costUsd: 0.25 }));

    const all = await store.readSince('2026-11-01');
    expect(all.map((e) => e.taskId)).toEqual(['a', 'b', 'c']);
    expect((await store.readSince('2026-12-01')).map((e) => e.taskId)).toEqual(['b', 'c']);
    expect((await store.readSince('2026-12-02')).map((e) => e.taskId)).toEqual(['c']);
  });

  it('keeps an unreported figure absent rather than writing a zero (P-274)', async () => {
    const store = createUsageStore(dir);
    await store.append(event());
    const [line] = (await readFile(join(dir, 'usage-2026-12.jsonl'), 'utf8')).trim().split('\n');
    const stored = JSON.parse(line!) as Record<string, unknown>;
    expect('cachedInput' in stored).toBe(false);
    expect('costUsd' in stored).toBe(false);
    const [back] = await store.readSince('2026-12-01');
    expect(back!.cachedInput).toBeUndefined();
    expect(back!.costUsd).toBeUndefined();
  });

  it('writes only the fields of a usage event, so nothing else a caller holds can reach the file', async () => {
    const store = createUsageStore(dir);
    await store.append({ ...event(), apiKey: 'sk-should-never-be-stored', prompt: 'hello' } as unknown as UsageEvent);
    const text = await readFile(join(dir, 'usage-2026-12.jsonl'), 'utf8');
    expect(text).not.toContain('sk-should-never-be-stored');
    expect(text).not.toContain('prompt');
  });

  it('skips a torn or foreign line and still reads the lines around it', async () => {
    const store = createUsageStore(dir);
    await store.append(event({ taskId: 'before' }));
    await store.flush();
    await appendFile(join(dir, 'usage-2026-12.jsonl'), '{"at":"2026-12-04T10:00:00.000Z","taskId":"torn","inp\n{"not":"a usage event"}\n\n');
    await store.append(event({ taskId: 'after' }));
    expect((await store.readSince('2026-12-01')).map((e) => e.taskId)).toEqual(['before', 'after']);
  });

  it('reads nothing from a folder that does not exist yet, and ignores other files in it', async () => {
    expect(await createUsageStore(join(dir, 'missing')).readSince('2026-01-01')).toEqual([]);
    await writeFile(join(dir, 'notes.txt'), 'not usage');
    await writeFile(join(dir, 'usage-2026-13x.jsonl'), JSON.stringify(event()));
    expect(await createUsageStore(dir).readSince('2026-01-01')).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('creates the file readable by the owner only', async () => {
    const store = createUsageStore(join(dir, 'usage'));
    await store.append(event());
    expect((await stat(join(dir, 'usage', 'usage-2026-12.jsonl'))).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, 'usage'))).mode & 0o777).toBe(0o700);
  });

  it('names days by the local calendar', () => {
    expect(localDay(new Date(2026, 0, 5, 23, 59))).toBe('2026-01-05');
    expect(localDay(new Date(2026, 0, 6, 0, 0))).toBe('2026-01-06');
    expect(dayOfEvent(new Date(2026, 11, 31, 23, 30).toISOString())).toBe('2026-12-31');
    expect(dayOfEvent('not a time')).toBeNull();
  });
});
