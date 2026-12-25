import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LearnedTrust } from '../../../src/main/approvals/learned';
import type { AuditInput } from '../../../src/shared/audit';
import { LEARN_MIN_GAP_MS, LEARNED_PUSH_DAILY_CAP, LEARNED_RULE_IDLE_DAYS } from '../../../src/shared/learnedTrust';
import type { LearnedAtom } from '../../../src/shared/learnedTrust';
import { removeTempDirAsync, WINDOWS } from '../../fixtures/platform';

const DAY = 24 * 60 * 60 * 1000;
const mail = (to: string, over: Partial<Extract<LearnedAtom, { type: 'mail' }>> = {}): LearnedAtom => ({ type: 'mail', mailboxId: 'shop', to, reply: true, attachments: false, ...over });
const GIT: LearnedAtom = { type: 'git', repo: '/work/site', kind: 'read' };

let dir: string;
let now: number;
let audit: AuditInput[];
let changes: number;
let auditFails: boolean;

function open(): LearnedTrust {
  return new LearnedTrust({
    dir,
    now: () => new Date(now),
    audit: {
      append: (entry) => {
        if (auditFails) return Promise.reject(new Error('disk full'));
        audit.push(entry);
        return Promise.resolve({ ...entry, seq: audit.length, at: '', prevHash: '', hash: '' });
      },
    },
    onChange: () => void (changes += 1),
  });
}

/** Three answers in a row, far enough apart to count. */
async function allowTimes(store: LearnedTrust, botId: string, atoms: LearnedAtom[], times: number): Promise<number> {
  let count = 0;
  for (let i = 0; i < times; i += 1) {
    now += LEARN_MIN_GAP_MS + 1000;
    count = await store.noteAllowed(botId, atoms);
  }
  return count;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'wb-learned-'));
  now = Date.parse('2026-06-01T10:00:00.000Z');
  audit = [];
  changes = 0;
  auditFails = false;
});
afterEach(async () => {
  if (!WINDOWS) await chmod(dir, 0o700).catch(() => undefined);
  await removeTempDirAsync(dir);
});

describe('learned trust: counting the owner\'s answers', () => {
  it('counts answers in a row, per bot and per pattern', async () => {
    const store = open();
    await store.load();
    expect(store.count('assistant', [mail('a@x.test')])).toBe(0);
    expect(await allowTimes(store, 'assistant', [mail('a@x.test')], 2)).toBe(2);
    expect(store.count('assistant', [mail('a@x.test')])).toBe(2);
    // Another recipient, another kind of message, another mailbox, another bot: each its own count.
    expect(store.count('assistant', [mail('b@x.test')])).toBe(0);
    expect(store.count('assistant', [mail('a@x.test', { reply: false })])).toBe(0);
    expect(store.count('assistant', [mail('a@x.test', { attachments: true })])).toBe(0);
    expect(store.count('assistant', [mail('a@x.test', { mailboxId: 'office' })])).toBe(0);
    expect(store.count('clerk', [mail('a@x.test')])).toBe(0);
    expect(store.count('assistant', [GIT])).toBe(0);
  });

  it('a message to several people counts as its least-allowed recipient', async () => {
    const store = open();
    await store.load();
    await allowTimes(store, 'assistant', [mail('a@x.test')], 3);
    expect(store.count('assistant', [mail('a@x.test'), mail('b@x.test')])).toBe(0);
    await allowTimes(store, 'assistant', [mail('a@x.test'), mail('b@x.test')], 1);
    expect(store.count('assistant', [mail('a@x.test'), mail('b@x.test')])).toBe(1);
    expect(store.count('assistant', [mail('a@x.test')])).toBe(4);
  });

  it('answers that follow each other within a few seconds are one decision, not several', async () => {
    const store = open();
    await store.load();
    now += 60_000;
    expect(await store.noteAllowed('assistant', [GIT])).toBe(1);
    now += 1000;
    expect(await store.noteAllowed('assistant', [GIT])).toBe(1);
    now += LEARN_MIN_GAP_MS - 1001;
    expect(await store.noteAllowed('assistant', [GIT])).toBe(1);
    now += 2;
    expect(await store.noteAllowed('assistant', [GIT])).toBe(2);
    // A clock that was set back does not make an answer count sooner.
    now -= 60_000;
    expect(await store.noteAllowed('assistant', [GIT])).toBe(2);
  });

  it('a test build may shorten that gap, and nothing else about counting', async () => {
    const store = new LearnedTrust({ dir, now: () => new Date(now), audit: { append: (entry) => Promise.resolve({ ...entry, seq: 1, at: '', prevHash: '', hash: '' }) }, minGapMsOverride: 10 });
    await store.load();
    expect(await store.noteAllowed('assistant', [GIT])).toBe(1);
    now += 5;
    expect(await store.noteAllowed('assistant', [GIT])).toBe(1);
    now += 10;
    expect(await store.noteAllowed('assistant', [GIT])).toBe(2);
    expect(store.covering('assistant', [GIT])).toBeNull();
    await store.settled();
  });

  it('one "don\'t allow" starts the count again, for that pattern only', async () => {
    const store = open();
    await store.load();
    await allowTimes(store, 'assistant', [mail('a@x.test')], 2);
    await allowTimes(store, 'assistant', [mail('b@x.test')], 2);
    expect(await store.noteDenied('assistant', [mail('a@x.test')])).toEqual([]);
    expect(store.count('assistant', [mail('a@x.test')])).toBe(0);
    expect(store.count('assistant', [mail('b@x.test')])).toBe(2);
  });

  it('counts survive a restart', async () => {
    const first = open();
    await first.load();
    await allowTimes(first, 'assistant', [GIT], 2);
    await first.settled();
    const second = open();
    await second.load();
    expect(second.count('assistant', [GIT])).toBe(2);
  });
});

describe('learned trust: rules', () => {
  it('a rule is made from the counted answers, recorded first, listed with how it came about, and covers exactly its pattern', async () => {
    const store = open();
    await store.load();
    await allowTimes(store, 'assistant', [mail('a@x.test')], 3);
    const made = await store.create('assistant', [mail('a@x.test')], 'offered');
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({ botId: 'assistant', atom: mail('a@x.test'), how: 'offered', uses: 0 });
    expect(made[0]?.answers).toHaveLength(3);
    expect(audit.filter((entry) => entry.status === 'learned-rule-made')).toEqual([{ kind: 'grant', botId: 'assistant', status: 'learned-rule-made', resource: 'learned:mail:reply:plain:address:shop', detail: `learned rule ${made[0]?.id}; from 3 answers in a row` }]);
    expect(changes).toBe(1);
    expect(store.rules()).toEqual(made);
    expect(store.covering('assistant', [mail('a@x.test')])).toEqual(made);
    expect(store.covering('assistant', [mail('b@x.test')])).toBeNull();
    expect(store.covering('clerk', [mail('a@x.test')])).toBeNull();
    expect(store.covering('assistant', [mail('a@x.test', { reply: false })])).toBeNull();
    expect(store.covering('assistant', [mail('a@x.test', { attachments: true })])).toBeNull();
    expect(store.covering('assistant', [])).toBeNull();
    // The count has done its work.
    expect(store.count('assistant', [mail('a@x.test')])).toBe(0);
    expect(store.uncovered('assistant', [mail('a@x.test'), mail('b@x.test')])).toEqual([mail('b@x.test')]);
  });

  it('a message to several recipients is covered only when every one of them is', async () => {
    const store = open();
    await store.load();
    await store.create('assistant', [mail('a@x.test')], 'offered');
    expect(store.covering('assistant', [mail('a@x.test'), mail('b@x.test')])).toBeNull();
    await store.create('assistant', [mail('a@x.test'), mail('b@x.test')], 'offered');
    expect(store.covering('assistant', [mail('a@x.test'), mail('b@x.test')])).toHaveLength(2);
    // Nothing was made twice for the part that was covered already.
    expect(store.rules()).toHaveLength(2);
  });

  it('"anyone at the domain" is made only for the domains named, and never for a public mail provider', async () => {
    const store = open();
    await store.load();
    const made = await store.create('assistant', [mail('a@supplier.test'), mail('b@supplier.test'), mail('c@gmail.com'), mail('d@other.test')], 'offered', ['supplier.test', 'gmail.com']);
    expect(made.map((rule) => (rule.atom.type === 'mail' ? rule.atom.to : '')).sort()).toEqual(['@supplier.test', 'c@gmail.com', 'd@other.test']);
    expect(store.covering('assistant', [mail('zed@supplier.test')])).toHaveLength(1);
    expect(store.covering('assistant', [mail('zed@gmail.com')])).toBeNull();
    expect(store.covering('assistant', [mail('zed@other.test')])).toBeNull();
    expect(store.knowsAddress('assistant', 'shop', 'ZED@supplier.test')).toBe(true);
    expect(store.knowsAddress('assistant', 'shop', 'c@gmail.com')).toBe(true);
    expect(store.knowsAddress('assistant', 'shop', 'zed@gmail.com')).toBe(false);
    expect(store.knowsAddress('assistant', 'office', 'zed@supplier.test')).toBe(false);
    expect(store.knowsAddress('clerk', 'shop', 'zed@supplier.test')).toBe(false);
  });

  it('one "don\'t allow" removes every rule that covers the request, the wide one as well, and it is recorded', async () => {
    const store = open();
    await store.load();
    await store.create('assistant', [mail('a@supplier.test')], 'offered', ['supplier.test']);
    await store.create('assistant', [mail('b@other.test')], 'offered');
    const removed = await store.noteDenied('assistant', [mail('zed@supplier.test')]);
    expect(removed.map((rule) => (rule.atom.type === 'mail' ? rule.atom.to : ''))).toEqual(['@supplier.test']);
    expect(store.covering('assistant', [mail('a@supplier.test')])).toBeNull();
    expect(store.covering('assistant', [mail('b@other.test')])).toHaveLength(1);
    expect(audit.some((entry) => entry.status === 'learned-rule-removed' && (entry.detail ?? '').includes('did not allow'))).toBe(true);
  });

  it('a rule is used, counted and dated; one not used for sixty days ends by itself', async () => {
    const store = open();
    await store.load();
    const [rule] = await store.create('assistant', [GIT], 'full-auto');
    expect(audit.some((entry) => entry.status === 'learned-rule-made-automatically')).toBe(true);
    now += 59 * DAY;
    expect(store.covering('assistant', [GIT])).toHaveLength(1);
    store.noteUsed(store.covering('assistant', [GIT]) ?? []);
    expect(store.rules()[0]).toMatchObject({ uses: 1, lastUsedAt: new Date(now).toISOString() });
    // Sixty days from its last use, not from when it was made.
    now += LEARNED_RULE_IDLE_DAYS * DAY;
    expect(store.covering('assistant', [GIT])).toHaveLength(1);
    now += 1000;
    expect(store.covering('assistant', [GIT])).toBeNull();
    expect(store.rules()).toEqual([]);
    await store.expire();
    expect(audit.some((entry) => entry.status === 'learned-rule-expired' && (entry.detail ?? '').includes(rule?.id ?? 'none'))).toBe(true);
    await store.settled();
    const again = open();
    await again.load();
    expect(again.rules()).toEqual([]);
  });

  it('the owner takes a rule back, and it is gone for good and on record', async () => {
    const store = open();
    await store.load();
    const [rule] = await store.create('assistant', [GIT], 'offered');
    expect(await store.revoke(rule?.id ?? '')).toBe(true);
    expect(await store.revoke(rule?.id ?? '')).toBe(false);
    expect(await store.revoke('lr-unknown')).toBe(false);
    expect(store.covering('assistant', [GIT])).toBeNull();
    expect(audit.filter((entry) => entry.status === 'learned-rule-taken-back')).toHaveLength(1);
    await store.settled();
    const again = open();
    await again.load();
    expect(again.rules()).toEqual([]);
  });

  describe('pushes by rule', () => {
    const PUSH: LearnedAtom = { type: 'git', repo: '/work/site', kind: 'push', remote: 'https://example.test/team/site', branch: 'main' };

    it('are counted per bot for 24 hours, over a restart, and no more than the daily number is let through', async () => {
      let store = open();
      await store.load();
      for (let i = 0; i < LEARNED_PUSH_DAILY_CAP - 1; i += 1) expect(await store.takePush('assistant')).toBe(true);
      store = open();
      await store.load();
      expect(store.pushesLately('assistant')).toBe(LEARNED_PUSH_DAILY_CAP - 1);
      // Asked for at the same moment: one of them gets the last place.
      expect((await Promise.all([store.takePush('assistant'), store.takePush('assistant'), store.takePush('assistant')])).filter(Boolean)).toHaveLength(1);
      expect(await store.takePush('clerk')).toBe(true);
      // The clock set back does not free a place; the day going by does.
      now -= 2 * DAY;
      expect(await store.takePush('assistant')).toBe(false);
      now += 3 * DAY + 1000;
      expect(store.pushesLately('assistant')).toBe(0);
      expect(await store.takePush('assistant')).toBe(true);
    });

    it('one that cannot be written down is not let through', async () => {
      const store = open();
      await store.load();
      expect(await store.takePush('assistant')).toBe(true);
      await store.settled();
      // A file where the folder was: nothing can be written there, on any system and for any account.
      await rm(dir, { recursive: true });
      await writeFile(dir, '');
      expect(await store.takePush('assistant')).toBe(false);
    });

    it('a list of them that cannot be read leaves no rule in force; a file from before there was one reads as none', async () => {
      let store = open();
      await store.load();
      await allowTimes(store, 'assistant', [GIT], 3);
      await store.create('assistant', [GIT], 'offered');
      expect(await store.takePush('assistant')).toBe(true);
      await store.settled();
      const file = join(dir, 'learned.json');
      const kept = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
      const { pushes, ...before } = kept;
      expect(pushes).toEqual([{ botId: 'assistant', at: new Date(now).toISOString() }]);
      await writeFile(file, JSON.stringify(before));
      store = open();
      await store.load();
      expect(store.rules()).toHaveLength(1);
      expect(store.pushesLately('assistant')).toBe(0);
      await writeFile(file, JSON.stringify({ ...before, pushes: 'none' }));
      store = open();
      await store.load();
      expect(store.rules()).toEqual([]);
    });

    it('switched off, rules and counts for sending go, each with a line in the activity log, and nothing else does', async () => {
      const store = open();
      await store.load();
      for (const atom of [PUSH, GIT]) {
        await allowTimes(store, 'assistant', [atom], 3);
        await store.create('assistant', [atom], 'offered');
      }
      await allowTimes(store, 'clerk', [PUSH], 2);
      const around = { botIds: new Set(['assistant', 'clerk']), workspaces: new Map([['assistant', '/work'], ['clerk', '/work']]), mailboxes: new Map<string, string>() };
      await store.reconcile({ ...around, gitPush: true });
      expect(store.rules()).toHaveLength(2);
      expect(store.count('clerk', [PUSH])).toBe(2);
      audit = [];
      await store.reconcile({ ...around, gitPush: false });
      expect(store.rules()).toMatchObject([{ atom: GIT }]);
      expect(store.count('clerk', [PUSH])).toBe(0);
      expect(audit.filter((entry) => entry.status === 'learned-rule-removed')).toHaveLength(1);
    });
  });

  it('a removed bot, another folder for a bot, a removed mailbox and a mailbox with another address each end what stood on them', async () => {
    const store = open();
    await store.load();
    const around = (over: { bots?: string[]; folder?: string; mailboxes?: [string, string][] } = {}) => ({
      botIds: new Set(over.bots ?? ['assistant', 'clerk']),
      workspaces: new Map([['assistant', over.folder ?? '/work'], ['clerk', '/clerk']]),
      mailboxes: new Map(over.mailboxes ?? [['shop', 'owner@shop.test'], ['office', 'office@shop.test']]),
    });
    await store.reconcile(around());
    await store.create('assistant', [GIT], 'offered');
    await store.create('assistant', [mail('a@x.test')], 'offered');
    await store.create('assistant', [mail('a@x.test', { mailboxId: 'office' })], 'offered');
    await store.create('clerk', [mail('a@x.test')], 'offered');
    await allowTimes(store, 'clerk', [{ type: 'git', repo: '/clerk/r', kind: 'read' }], 2);
    await store.reconcile(around());
    expect(store.rules()).toHaveLength(4);

    // The bot's folder is another one: its Git rule goes, its mail rules stay.
    await store.reconcile(around({ folder: '/elsewhere' }));
    expect(store.rules().map((rule) => `${rule.botId}:${rule.atom.type}`).sort()).toEqual(['assistant:mail', 'assistant:mail', 'clerk:mail']);
    // A mailbox got another address: every rule for it goes, whoever's.
    await store.reconcile(around({ folder: '/elsewhere', mailboxes: [['shop', 'new@shop.test'], ['office', 'office@shop.test']] }));
    expect(store.rules().map((rule) => (rule.atom.type === 'mail' ? rule.atom.mailboxId : ''))).toEqual(['office']);
    // A mailbox is gone.
    await store.reconcile(around({ folder: '/elsewhere', mailboxes: [['shop', 'new@shop.test']] }));
    expect(store.rules()).toEqual([]);
    // A bot is gone: its counts go too.
    await store.reconcile(around({ bots: ['assistant'], folder: '/elsewhere', mailboxes: [['shop', 'new@shop.test']] }));
    expect(store.count('clerk', [{ type: 'git', repo: '/clerk/r', kind: 'read' }])).toBe(0);
    const reasons = audit.filter((entry) => entry.status === 'learned-rule-removed').map((entry) => (entry.detail ?? '').split('; ')[1]);
    expect(reasons.sort()).toEqual(['the bot’s folder was changed', 'the mailbox was changed', 'the mailbox was changed', 'the mailbox was removed']);
  });

  it('taking a mailbox away from a bot ends what that bot had learned for it, and nobody else\'s', async () => {
    const store = open();
    await store.load();
    const around = (maySend: string[]) => ({ botIds: new Set(['assistant', 'clerk']), workspaces: new Map<string, string>(), mailboxes: new Map([['shop', 'owner@shop.test']]), maySend: new Set(maySend) });
    await store.create('assistant', [mail('a@x.test')], 'offered');
    await store.create('clerk', [mail('a@x.test')], 'offered');
    await allowTimes(store, 'assistant', [mail('b@x.test')], 2);
    await store.reconcile(around(['assistant|shop', 'clerk|shop']));
    expect(store.rules()).toHaveLength(2);
    await store.reconcile(around(['clerk|shop']));
    expect(store.rules().map((rule) => rule.botId)).toEqual(['clerk']);
    expect(store.count('assistant', [mail('b@x.test')])).toBe(0);
    expect(audit.some((entry) => entry.status === 'learned-rule-removed' && (entry.detail ?? '').includes('may no longer send from the mailbox'))).toBe(true);
    // Given back, the bot starts from nothing.
    await store.reconcile(around(['assistant|shop', 'clerk|shop']));
    expect(store.covering('assistant', [mail('a@x.test')])).toBeNull();
  });

  it('a change made while the app was closed is noticed at the next start', async () => {
    const first = open();
    await first.load();
    await first.reconcile({ botIds: new Set(['assistant']), workspaces: new Map([['assistant', '/work']]), mailboxes: new Map([['shop', 'owner@shop.test']]) });
    await first.create('assistant', [GIT], 'offered');
    await first.reconcile({ botIds: new Set(['assistant']), workspaces: new Map([['assistant', '/work']]), mailboxes: new Map([['shop', 'owner@shop.test']]) });
    await first.settled();
    const second = open();
    await second.load();
    expect(second.rules()).toHaveLength(1);
    await second.reconcile({ botIds: new Set(['assistant']), workspaces: new Map([['assistant', '/moved']]), mailboxes: new Map([['shop', 'owner@shop.test']]) });
    expect(second.rules()).toEqual([]);
  });
});

describe('learned trust: the file', () => {
  it('lives beside the standing permissions, is written whole each time, and leaves no half-written copy behind', async () => {
    const store = open();
    await store.load();
    await store.create('assistant', [GIT], 'offered');
    await store.settled();
    expect((await readdir(dir)).sort()).toEqual(['learned.json']);
    const stored = JSON.parse(await readFile(join(dir, 'learned.json'), 'utf8')) as { version: number; rules: unknown[] };
    expect(stored.version).toBe(2);
    expect(stored.rules).toHaveLength(1);
  });

  it('an empty store writes no file at all', async () => {
    const store = open();
    await store.load();
    await store.reconcile({ botIds: new Set(['assistant']), workspaces: new Map([['assistant', '/work']]), mailboxes: new Map() });
    await store.settled();
    expect(await readdir(dir)).toEqual([]);
  });

  it.each([
    ['not JSON', '{ this is not json'],
    ['another shape', JSON.stringify({ version: 2, rules: 'all of them', streaks: [] })],
    ['a newer version', JSON.stringify({ version: 3, rules: [], streaks: [] })],
    ['empty', ''],
  ])('a file that cannot be read (%s) is kept aside and no rule is taken from it', async (_name, content) => {
    await writeFile(join(dir, 'learned.json'), content);
    const store = open();
    await store.load();
    expect(store.rules()).toEqual([]);
    expect(store.covering('assistant', [GIT])).toBeNull();
    expect(store.count('assistant', [GIT])).toBe(0);
    expect((await readdir(dir)).sort()).toEqual(['learned.json.bad-1']);
    expect(await readFile(join(dir, 'learned.json.bad-1'), 'utf8')).toBe(content);
    expect(audit.map((entry) => entry.status)).toEqual(['learned-rules-unreadable']);
    // The store works again from empty.
    await store.create('assistant', [GIT], 'offered');
    await store.settled();
    expect((await readdir(dir)).sort()).toEqual(['learned.json', 'learned.json.bad-1']);
  });

  // One entry this version would not make is dropped by itself; the rest of the file stands.
  it.each([
    ['the Git kind "push": sending is never learned', { type: 'git', repo: '/work/site', kind: 'push', remote: 'https://example.test/team/site' }],
    ['a kind of thing this version does not know', { type: 'everything' }],
    ['the Git kind "network", which covered fetching and sending alike', { type: 'git', repo: '/work/site', kind: 'network', remote: 'example.test/team/site' }],
    ['an address without how it is reached', { type: 'git', repo: '/work/site', kind: 'fetch', remote: 'example.test/team/site' }],
    ['an ssh address without its user', { type: 'git', repo: '/work/site', kind: 'fetch', remote: 'ssh://example.test/team/site' }],
    ['a fetch rule for no address', { type: 'git', repo: '/work/site', kind: 'fetch' }],
    ['a rule for looking that names an address', { type: 'git', repo: '/work/site', kind: 'read', remote: 'https://example.test/team/site' }],
    ['a mail address that is not plain printable characters', { type: 'mail', mailboxId: 'shop', to: 'd\u0430na@supplier.test', reply: true, attachments: false }],
  ])('a stored rule or count that is %s is dropped by itself, said in the activity log, and the others stay', async (_name, atom) => {
    const at = new Date(now - DAY).toISOString();
    const entry = (id: string, of: unknown, how = 'offered'): unknown => ({ id, botId: 'assistant', atom: of, createdAt: at, how, answers: [at], uses: 0 });
    await writeFile(join(dir, 'learned.json'), JSON.stringify({
      version: 2,
      rules: [entry('lr-1', atom), entry('lr-2', GIT), entry('lr-3', GIT, 'by-the-bot')],
      streaks: [{ botId: 'assistant', atom, answers: [at, at] }, { botId: 'assistant', atom: mail('dana@supplier.test'), answers: [at] }],
    }));
    const store = open();
    await store.load();
    await store.settled();
    expect(store.rules().map((rule) => rule.id)).toEqual(['lr-2']);
    expect(store.covering('assistant', [GIT])?.map((rule) => rule.id)).toEqual(['lr-2']);
    expect(store.count('assistant', [mail('dana@supplier.test')])).toBe(1);
    // Nothing was put aside: the file is the same file, without what was dropped.
    expect((await readdir(dir)).sort()).toEqual(['learned.json']);
    const stored = JSON.parse(await readFile(join(dir, 'learned.json'), 'utf8')) as { rules: { id: string }[]; streaks: unknown[] };
    expect(stored.rules.map((rule) => rule.id)).toEqual(['lr-2']);
    expect(stored.streaks).toHaveLength(1);
    expect(audit.map((line) => line.status)).toEqual(['learned-rule-removed']);
    expect(audit[0]?.detail).toContain('3 learned rules or counts of a kind this version does not have');
  });

  it('an ssh address with its user, and an https address, are rules this version makes: both stay', async () => {
    const at = new Date(now - DAY).toISOString();
    const rule = (id: string, remote: string): unknown => ({ id, botId: 'assistant', atom: { type: 'git', repo: '/work/site', kind: 'fetch', remote }, createdAt: at, how: 'offered', answers: [at], uses: 0 });
    await writeFile(join(dir, 'learned.json'), JSON.stringify({ version: 2, rules: [rule('lr-1', 'ssh://git@example.test/~/site'), rule('lr-2', 'https://example.test/team/site')], streaks: [] }));
    const store = open();
    await store.load();
    await store.settled();
    expect(store.rules().map((entry) => entry.id)).toEqual(['lr-1', 'lr-2']);
    expect(audit).toEqual([]);
  });

  it('N9: a file from before the Git kinds were settled loses every Git rule and Git count, once; what was learned for mail stays', async () => {
    const at = new Date(now - DAY).toISOString();
    const rule = (id: string, atom: unknown): unknown => ({ id, botId: 'assistant', atom, createdAt: at, how: 'offered', answers: [at, at, at], uses: 2 });
    await writeFile(join(dir, 'learned.json'), JSON.stringify({
      version: 1,
      rules: [
        // Each of these is a rule this version could make as well. They go all the same: they were learned under other checks.
        rule('lr-1', { type: 'git', repo: '/work/site', kind: 'read' }),
        rule('lr-2', { type: 'git', repo: '/work/site', kind: 'local' }),
        rule('lr-3', { type: 'git', repo: '/work/site', kind: 'fetch', remote: 'https://example.test/team/site' }),
        rule('lr-4', { type: 'git', repo: '/work/site', kind: 'push', remote: 'https://example.test/team/site' }),
        rule('lr-5', mail('dana@supplier.test')),
      ],
      streaks: [{ botId: 'assistant', atom: { type: 'git', repo: '/work/other', kind: 'read' }, answers: [at, at] }, { botId: 'assistant', atom: mail('bo@other.test'), answers: [at] }],
      seen: { workspaces: { assistant: '/work' }, mailboxes: { shop: 'owner@shop.test' } },
    }));
    const store = open();
    await store.load();
    await store.settled();
    expect(store.rules().map((entry) => entry.id)).toEqual(['lr-5']);
    expect(store.covering('assistant', [GIT])).toBeNull();
    expect(store.count('assistant', [{ type: 'git', repo: '/work/other', kind: 'read' }])).toBe(0);
    expect(store.count('assistant', [mail('bo@other.test')])).toBe(1);
    expect(audit.map((line) => line.status)).toEqual(['learned-rule-removed']);
    expect(audit[0]?.detail).toContain('5 learned rules or counts');
    // The file is now of this version, so it happens once: a Git rule learned from here on is kept.
    const stored = JSON.parse(await readFile(join(dir, 'learned.json'), 'utf8')) as { version: number; rules: { id: string }[]; streaks: unknown[] };
    expect(stored).toMatchObject({ version: 2, rules: [{ id: 'lr-5' }] });
    expect(stored.streaks).toHaveLength(1);
    await store.create('assistant', [GIT], 'offered');
    await store.settled();
    audit.length = 0;
    const again = open();
    await again.load();
    expect(again.rules().map((entry) => entry.atom.type).sort()).toEqual(['git', 'mail']);
    expect(audit).toEqual([]);
  });

  it('N9: a file of the earlier version with nothing about Git in it is taken as it is, and written as this version', async () => {
    const at = new Date(now - DAY).toISOString();
    await writeFile(join(dir, 'learned.json'), JSON.stringify({ version: 1, rules: [{ id: 'lr-1', botId: 'assistant', atom: mail('dana@supplier.test'), createdAt: at, how: 'offered', answers: [at], uses: 0 }], streaks: [] }));
    const store = open();
    await store.load();
    await store.settled();
    expect(store.rules().map((entry) => entry.id)).toEqual(['lr-1']);
    expect(audit).toEqual([]);
    expect((JSON.parse(await readFile(join(dir, 'learned.json'), 'utf8')) as { version: number }).version).toBe(2);
  });

  it('L3: forgetting takes away every rule and count of one bot that matches, and nobody else\'s', async () => {
    const store = open();
    await store.load();
    await store.create('assistant', [mail('dana@supplier.test')], 'offered');
    await store.create('assistant', [mail('@supplier.test', { reply: false, attachments: true })], 'offered');
    await store.create('assistant', [mail('bo@other.test')], 'offered');
    await store.create('helper', [mail('dana@supplier.test')], 'offered');
    await allowTimes(store, 'assistant', [mail('dana@supplier.test', { reply: false })], 2);
    audit.length = 0;
    const gone = await store.forget('assistant', (atom) => atom.type === 'mail' && (atom.to === 'dana@supplier.test' || atom.to === '@supplier.test'));
    expect(gone.map((rule) => rule.atom)).toEqual([mail('dana@supplier.test'), mail('@supplier.test', { reply: false, attachments: true })]);
    expect(store.covering('assistant', [mail('dana@supplier.test')])).toBeNull();
    expect(store.count('assistant', [mail('dana@supplier.test', { reply: false })])).toBe(0);
    expect(store.covering('assistant', [mail('bo@other.test')])).not.toBeNull();
    expect(store.covering('helper', [mail('dana@supplier.test')])).not.toBeNull();
    expect(audit.map((line) => line.status)).toEqual(['learned-rule-removed', 'learned-rule-removed']);
    // Nothing matching: nothing written, nothing said.
    audit.length = 0;
    expect(await store.forget('assistant', () => false)).toEqual([]);
    expect(audit).toEqual([]);
    // And it holds after a restart.
    await store.settled();
    const again = open();
    await again.load();
    expect(again.covering('assistant', [mail('dana@supplier.test')])).toBeNull();
    expect(again.covering('assistant', [mail('bo@other.test')])).not.toBeNull();
  });

  it('a rule whose time cannot be read counts as long unused', async () => {
    await writeFile(join(dir, 'learned.json'), JSON.stringify({ version: 2, streaks: [], rules: [{ id: 'lr-1', botId: 'assistant', atom: GIT, createdAt: 'never', how: 'offered', answers: [], uses: 0 }] }));
    const store = open();
    await store.load();
    expect(store.covering('assistant', [GIT])).toBeNull();
    expect(store.rules()).toEqual([]);
  });

  it('a rule that cannot be recorded in the activity log is not made', async () => {
    const store = open();
    await store.load();
    auditFails = true;
    expect(await store.create('assistant', [GIT], 'offered')).toEqual([]);
    expect(store.covering('assistant', [GIT])).toBeNull();
    await store.settled();
    expect(await readdir(dir)).toEqual([]);
  });

  it.skipIf(WINDOWS || process.getuid?.() === 0)('a rule that cannot be written down is not in force', async () => {
    const store = open();
    await store.load();
    await chmod(dir, 0o500);
    expect(await store.create('assistant', [GIT], 'offered')).toEqual([]);
    expect(store.covering('assistant', [GIT])).toBeNull();
    expect(store.rules()).toEqual([]);
  });

  it('a rule that cannot be written down is not in force (the folder is a file)', async () => {
    await rm(dir, { recursive: true, force: true });
    await writeFile(dir, 'not a folder');
    const store = open();
    await store.load();
    expect(await store.create('assistant', [GIT], 'offered')).toEqual([]);
    expect(store.covering('assistant', [GIT])).toBeNull();
    await rm(dir, { force: true });
    await mkdir(dir, { recursive: true });
  });
});
