import { describe, expect, it } from 'vitest';
import type { SessionSummary } from '../../src/shared/sessions';
import { READ_ONLY_KINDS, kindOfSessionId } from '../../src/renderer/src/features/chat/sessionKinds';
import { GROUP_GONE, UNTITLED, createLatest, sessionRows, timeAgo } from '../../src/renderer/src/features/sessions/model';
import { sessionKindOf } from '../../src/agent-host/transcriptStore';

const NOW = new Date(2026, 5, 15, 14, 0, 0);
const at = (minutesAgo: number): string => new Date(NOW.getTime() - minutesAgo * 60_000).toISOString();

const summary = (over: Partial<SessionSummary>): SessionSummary => ({
  id: 'a',
  title: 'Tidy the notes',
  botId: 'assistant',
  updatedAt: at(5),
  messageCount: 2,
  kind: 'chat',
  ...over,
});

describe('conversations list', () => {
  const bots = [
    { id: 'assistant', name: 'Assistant' },
    { id: 'books', name: 'Bookkeeper' },
  ];

  it('lists one row per stored conversation, newest first, with title, bot and time', () => {
    const rows = sessionRows(
      [summary({ id: 'old', updatedAt: at(120), botId: 'books' }), summary({ id: 'new', updatedAt: at(1) }), summary({ id: 'mid', updatedAt: at(30), title: '  ' })],
      bots,
      'mid',
      NOW,
    );
    expect(rows.map((r) => r.id)).toEqual(['new', 'mid', 'old']);
    expect(rows[0]).toEqual({ id: 'new', title: 'Tidy the notes', botName: 'Assistant', when: '1 min ago', mark: null, readOnly: false, current: false, paused: false });
    expect(rows[1]).toMatchObject({ title: UNTITLED, current: true, when: '30 min ago' });
    expect(rows[2]).toMatchObject({ botName: 'Bookkeeper', when: '2 h ago' });
  });

  it('marks conversations the user did not type and opens them for reading only', () => {
    const rows = sessionRows(
      [summary({ id: 'routine-1', kind: 'scheduled' }), summary({ id: 'sub-1', kind: 'subagent' }), summary({ id: 'discord-1', kind: 'gateway' }), summary({ id: 'c' })],
      bots,
      '',
      NOW,
    );
    expect(Object.fromEntries(rows.map((r) => [r.id, [r.mark, r.readOnly]]))).toEqual({
      'routine-1': ['Scheduled', true],
      'sub-1': ['Helper bot', true],
      'discord-1': ['Discord', true],
      c: [null, false],
    });
  });

  it('shows the id of a bot that has been removed, and that a task is paused', () => {
    const [row] = sessionRows([summary({ botId: 'gone', lastOutcome: 'paused' })], bots, '', NOW);
    expect(row).toMatchObject({ botName: 'gone', paused: true });
  });

  it('lists a group conversation under the group\'s name, never under one bot\'s', () => {
    const groups = [{ id: 'buying', name: 'Buying team' }];
    const rows = sessionRows([summary({ id: 'group-1', kind: 'group', groupId: 'buying', botId: 'assistant' }), summary({ id: 'group-2', kind: 'group', groupId: 'gone', botId: 'assistant', updatedAt: at(9) }), summary({ id: 'c', updatedAt: at(20) })], bots, '', NOW, groups);
    expect(rows.map((r) => [r.id, r.botName])).toEqual([
      ['group-1', 'Buying team'],
      ['group-2', GROUP_GONE],
      ['c', 'Assistant'],
    ]);
  });

  it('agrees with the host on which conversations are read-only, by the way they are named', () => {
    for (const id of ['discord-123', 'telegram-55', 'slack-C01', 'routine-abc', 'sub-xyz', 'task-9', 'group-abc', 'flow-r1-s2', 'b0a7c2', 'subway', 'routines', 'tasks', 'groups', 'slackers', 'flows']) {
      expect(kindOfSessionId(id), id).toBe(sessionKindOf(id));
    }
    // A step of a workflow is the app's own work too: read, never continued from the page.
    expect([...READ_ONLY_KINDS].sort()).toEqual(['background', 'gateway', 'scheduled', 'subagent', 'workflow']);
    expect(READ_ONLY_KINDS.has(kindOfSessionId('b0a7c2'))).toBe(false);
  });

  it('puts time in words', () => {
    expect(timeAgo(at(0), NOW)).toBe('just now');
    expect(timeAgo(at(59), NOW)).toBe('59 min ago');
    expect(timeAgo(at(60 * 5), NOW)).toBe('5 h ago');
    expect(timeAgo(at(60 * 20), NOW)).toBe('yesterday');
    expect(timeAgo(at(60 * 24 * 3), NOW)).toBe('3 days ago');
    expect(timeAgo(at(60 * 24 * 40), NOW)).not.toMatch(/ago|undefined|Invalid/);
    // A clock that is a little ahead must not produce "in -1 min".
    expect(timeAgo(at(-3), NOW)).toBe('just now');
    expect(timeAgo('not a date', NOW)).toBe('');
  });

  it('drops an answer that a newer question has overtaken', () => {
    const latest = createLatest();
    const first = latest.next();
    const second = latest.next();
    expect(latest.isLatest(first)).toBe(false);
    expect(latest.isLatest(second)).toBe(true);
  });
});
