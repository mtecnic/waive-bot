import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openOutboxStore } from '../../../src/agent-host/mail/outbox';
import { openSchedulerStore } from '../../../src/agent-host/scheduler/store';
import { openSqlite } from '../../../src/agent-host/storage/sqlite';
import { AuditLog } from '../../../src/main/audit/auditLog';
import { readContent } from '../../../src/main/backup/content';
import { BackupError, deriveKey, openChunks, readHeader } from '../../../src/main/backup/format';
import { makeBackup } from '../../../src/main/backup/make';
import { readNote } from '../../../src/main/backup/notes';
import { openBackup } from '../../../src/main/backup/open';
import type { OpenedBackup } from '../../../src/main/backup/open';
import { prepareRestore } from '../../../src/main/backup/prepare';
import { finishRestore } from '../../../src/main/backup/swap';
import { Vault } from '../../../src/main/vault';
import { Settings } from '../../../src/shared/settings';
import { botFolder, dropPc, fillPc, FORBIDDEN, KEPT_HASH, log, LOST_HASH, makeDeps, makePc, openDeps, PASSWORD, PLANTED, put, treeOf } from './fixture';
import type { Pc } from './fixture';

const NOW = new Date('2026-12-25T10:30:00Z');
const quiet = { signal: new AbortController().signal, progress: () => undefined };

let old: Pc;
let fresh: Pc;
let target: string;

beforeEach(async () => {
  old = makePc('old');
  fresh = makePc('new');
  target = join(old.root, 'moving.waivebackup');
  await fillPc(old, NOW);
});
afterEach(() => {
  dropPc(old);
  dropPc(fresh);
});

const make = (botFiles = false) => makeBackup(makeDeps(old, NOW), { target, password: PASSWORD, botFiles, ...quiet });
const openIt = (pc = fresh, password = PASSWORD, released: string[] = []): Promise<OpenedBackup> => openBackup(openDeps(pc, NOW, released), { source: target, password, ...quiet });
const prepare = (opened: OpenedBackup, accept: string[], pc = fresh) => prepareRestore({ dir: pc.dir, cipher: pc.cipher, now: () => NOW, log }, opened, accept);
const swap = (pc = fresh) => finishRestore({ dir: pc.dir, cipher: pc.cipher, now: () => NOW, ask: () => Promise.reject(new Error('not asked')), log });
const botOf = (settings: Settings, id: string) => settings.bots.find((bot) => bot.id === id);
const settingsOf = (pc: Pc): Settings => Settings.parse(JSON.parse(readFileSync(join(pc.dir, 'settings.json'), 'utf8')));

/** Names and bytes of everything in the file, opened with nothing but the format. */
async function inside(): Promise<{ names: string[]; all: Buffer; secrets: string[] }> {
  const file = await open(target, 'r');
  const { size } = await file.stat();
  const head = await readHeader(file, size);
  const key = await deriveKey(PASSWORD, head.header);
  const names: string[] = [];
  const secrets: string[] = [];
  const parts: Buffer[] = [];
  await readContent(openChunks(file, size, head, key), {
    manifest: (manifest) => {
      parts.push(Buffer.from(JSON.stringify(manifest)));
      return Promise.resolve();
    },
    file: (name) => {
      names.push(name);
      return Promise.resolve({
        write: (data) => {
          parts.push(Buffer.from(data));
          return Promise.resolve();
        },
        close: () => Promise.resolve(),
        abort: () => Promise.resolve(),
      });
    },
    secret: (body) => void secrets.push(body.toString('utf8')),
    end: () => undefined,
  });
  await file.close();
  return { names, all: Buffer.concat(parts), secrets };
}

describe('what a backup holds', () => {
  it('everything the owner would miss, and nothing that lets something run without asking', async () => {
    const made = await make(true);
    expect(made).toMatchObject({ name: 'moving.waivebackup', bytes: statSync(target).size, conversations: 2, secrets: 2, botFiles: { files: 3 }, leftOut: { count: 0 }, secretsLeftOut: [] });
    const { names, all, secrets } = await inside();
    expect(names.sort()).toEqual(
      [
        'bots/1/2026/january.csv',
        'bots/1/readme.txt',
        'bots/2/notes.txt',
        'data/attachments/owners.json',
        `data/attachments/quarantine/${KEPT_HASH}`,
        'data/audit-earlier/20261225-103000/audit.head.json',
        'data/audit-earlier/20261225-103000/audit.jsonl',
        'data/fleet/reports/t1.md',
        'data/fleet/tasks.json',
        'data/flows/runs/abcdef0123.json',
        'data/gateway/telegram/conversations.json',
        'data/goals/goals.json',
        'data/importer/records/r1.json',
        'data/mail/outbox.sqlite',
        'data/memory/books/MEMORY.md',
        'data/memory/shared/daily/2026-12-24.md',
        'data/plugins/installed.json',
        'data/plugins/stopped/plugin.json',
        'data/plugins/weather/plugin.json',
        'data/reminders/due.json',
        'data/results/state.json',
        'data/scheduler/scheduler.sqlite',
        'data/sessions/s1.jsonl',
        'data/sessions/s1.state.json',
        'data/sessions/s2.jsonl',
        'data/settings.json',
        'data/skills/installed/summarise/SKILL.md',
        'data/skills/manifest.json',
        'data/usage/usage-2026-12.jsonl',
        'data/watch/watch.json',
      ].map((name) => name.replace('20261225-103000', stampHere())),
    );
    // The word that stands in every file that must stay behind, and in the pairing's secret.
    expect(all.includes(FORBIDDEN)).toBe(false);
    expect(secrets.join('\n')).not.toContain(FORBIDDEN);
    expect(all.includes(LOST_HASH)).toBe(false);
    // Secrets are in their own entries and in no file; and nothing of any of it can be read in the locked file.
    expect(secrets.map((text) => (JSON.parse(text) as { key: string }).key).sort()).toEqual(['mailbox:office', 'openai']);
    expect(all.includes(PLANTED)).toBe(false);
    const raw = readFileSync(target);
    for (const word of [PLANTED, 'mail-password-of-the-office', 'settings.json', 'What did we earn', 'office@example.com', PASSWORD]) expect(raw.includes(word)).toBe(false);
  });

  it('settings and conversations without a standing yes', async () => {
    await make();
    const { all } = await inside();
    const text = all.toString('latin1');
    expect(text).not.toContain('addRowsUnasked');
    expect(text).not.toContain('acceptsGateRisk');
    expect(text).not.toContain('"allowRiskyCombination": true');
    expect(text).not.toContain('"runUncontained": true');
    expect(text).not.toContain('"permissionMode":"full"');
    expect(text).not.toContain('frozenPrompt');
    // The half line at the end of a transcript stays out.
    expect(text).not.toContain('half a li');
  });

  it('leaves no unfinished file when it is cancelled, and nothing of its own in the data folder', async () => {
    const before = treeOf(old.dir);
    const control = new AbortController();
    await expect(makeBackup(makeDeps(old, NOW), { target, password: PASSWORD, botFiles: true, signal: control.signal, progress: (done) => (done > 0 ? control.abort() : undefined) })).rejects.toThrow();
    expect(existsSync(target)).toBe(false);
    expect(readdirSync(old.root).filter((name) => name.includes('waivebackup'))).toEqual([]);
    expect(treeOf(old.dir)).toEqual(before);
  });

  it('reads a file again that changes meanwhile, and leaves out one that never holds still', async () => {
    const small = join(old.documents, 'Accounts', 'busy.log');
    const large = join(old.documents, 'Accounts', 'busy.bin');
    writeFileSync(small, 'x');
    writeFileSync(large, Buffer.alloc(9 * 1024 * 1024, 1));
    let writing = true;
    const write = (): void => {
      if (!writing) return;
      appendFileSync(small, 'x');
      appendFileSync(large, 'x');
      setImmediate(write);
    };
    write();
    const made = await make(true);
    writing = false;
    // The small one may be caught between two writes. The large one takes longer to read than they are apart.
    expect(made.leftOut.names).toContain('busy.bin');
    // What was given up on is passed over when the backup is opened, and everything else is there.
    const opened = await openIt();
    expect(opened.contents.botFiles?.files).toBe(made.botFiles?.files);
    expect(existsSync(join(opened.folder, 'bots', '1', 'busy.bin'))).toBe(false);
    expect(readFileSync(join(opened.folder, 'bots', '1', 'readme.txt'), 'utf8')).toBe('The accounts');
    const again = await make(true);
    expect(again.leftOut.count).toBe(0);
  });

  it('never follows a link, and says what it left out', async () => {
    writeFileSync(join(old.root, 'outside.txt'), 'outside');
    symlinkSync(join(old.root, 'outside.txt'), join(old.documents, 'Accounts', 'link.txt'));
    symlinkSync(old.dir, join(old.documents, 'Accounts', 'data'));
    if (process.platform !== 'win32') writeFileSync(join(old.documents, 'Accounts', 'a:b.txt'), 'a name Windows does not know');
    const made = await make(true);
    expect(made.leftOut.names.sort()).toEqual(process.platform === 'win32' ? ['data', 'link.txt'] : ['a:b.txt', 'data', 'link.txt']);
    expect((await inside()).all.includes('outside')).toBe(false);
  });
});

/** The stamp in names is in local time. */
function stampHere(): string {
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${NOW.getFullYear()}${two(NOW.getMonth() + 1)}${two(NOW.getDate())}-${two(NOW.getHours())}${two(NOW.getMinutes())}${two(NOW.getSeconds())}`;
}

describe('restoring on another PC', () => {
  it('shows what is inside before anything changes, and puts it in place at the next start', async () => {
    await make(true);
    put(fresh.dir, 'settings.json', JSON.stringify(Settings.parse({ user: undefined })));
    put(fresh.dir, 'approvals/grants.json', '{"mine":true}');
    put(fresh.dir, 'runtime/models/mine.gguf', 'mine');
    put(fresh.dir, 'audit/audit.jsonl', 'mine\n');
    // Two of the places are on this PC too, one of them with something in it.
    put(fresh.documents, 'Accounts/mine.txt', 'mine');
    mkdirSync(join(fresh.home, 'Scans'));
    const before = treeOf(fresh.dir);

    const released: string[] = [];
    const opened = await openIt(fresh, PASSWORD, released);
    const { contents } = opened;
    expect(contents).toMatchObject({ madeAt: NOW.toISOString(), appVersion: '1.2.3', conversations: 2, mailboxes: 1, secrets: 2, secretsKept: true });
    expect(contents.bots).toEqual([
      { name: 'Assistant', level: 'ask', acts: false },
      { name: 'Books', level: 'auto', acts: true, was: 'full' },
      { name: 'Helper', level: 'ask', acts: false },
    ]);
    // The files go into new folders below the one bots have by default, wherever the bot worked before.
    const books = join(fresh.documents, 'waivebot', 'books');
    const helper = join(fresh.documents, 'waivebot', 'helper');
    expect(contents.botFiles).toMatchObject({
      files: 3,
      folders: [
        { bots: ['Books'], was: join(old.documents, 'Accounts'), files: 2, into: books },
        { bots: ['Helper'], was: join(old.documents, 'waivebot', 'helper'), files: 1, into: helper },
      ],
    });
    expect(contents.tasks).toEqual({ total: 3, reminders: 1, on: [{ name: 'Daily report', starts: 'time' }, { name: 'Weekly sum', starts: 'time' }] });
    expect(contents.addresses).toEqual([
      { what: 'connection', name: 'Sheets', address: 'https://sheets.googleapis.com', known: true },
      { what: 'connection', name: 'Ledger', address: 'https://quickbooks.api.intuit.com', known: true },
    ]);
    expect(released).toEqual(expect.arrayContaining([PLANTED, 'mail-password-of-the-office']));
    expect(contents.places.more).toBe(0);
    expect(contents.places.rows.map(({ what, was, here }) => ({ what, was, here }))).toEqual([
      { what: 'bot-folder', was: join(old.documents, 'Accounts'), here: join(fresh.documents, 'Accounts') },
      { what: 'extra-folder', was: join(old.home, 'Scans'), here: join(fresh.home, 'Scans') },
      { what: 'extra-folder', was: '/somewhere/else', here: undefined },
      { what: 'watched-folder', was: '/mnt/office/share', here: undefined },
      { what: 'database', was: '/srv/stock.sqlite', here: undefined },
      { what: 'program', was: '/opt/tools/run', here: undefined },
    ]);
    expect(contents.again.map((item) => item.what).sort()).toEqual(['browser', 'chat', 'devices', 'drafts', 'levels', 'mail-rules', 'missed', 'permissions', 'risk', 'servers', 'sheet-ticks', 'sites', 'skills', 'trusted-folders', 'uncontained']);
    expect(contents.again.find((item) => item.what === 'levels')?.names).toEqual(['Books: Full auto']);
    expect(contents.again.find((item) => item.what === 'skills')?.names).toEqual(['summarise']);
    expect(contents.again.find((item) => item.what === 'servers')?.names).toEqual(['Tools', 'Bare', 'Web']);
    // What could start or connect is shown with what it starts, and who could write to a bot with who that is.
    expect(contents.starts).toEqual({
      rows: [
        { what: 'server', name: 'Tools', line: '/opt/tools/run --fast' },
        { what: 'server', name: 'Bare', line: 'node server.js "two words"' },
        { what: 'server', name: 'Web', line: 'https://tools.example.com/mcp' },
        { what: 'package', name: 'weather', line: 'weather --serve' },
        { what: 'package', name: 'stopped', line: 'stopped --serve' },
      ],
      more: 0,
    });
    expect(contents.chats).toEqual([{ platform: 'telegram', bot: 'Office bot', owner: { id: '7', name: 'Sam' }, others: 1, places: 0 }]);
    expect(contents.again.find((item) => item.what === 'missed')?.names?.sort()).toEqual(['Send the letter', 'Weekly sum']);
    // Nothing of what this PC has was touched, and no secret was unpacked in the open.
    const during = treeOf(fresh.dir);
    for (const [path, digest] of Object.entries(before)) expect(during[path]).toBe(digest);
    for (const path of Object.keys(during)) expect(readFileSync(join(fresh.dir, path)).includes(PLANTED)).toBe(false);

    await prepare(opened, contents.places.rows.flatMap((place) => (place.here !== undefined ? [place.id] : [])));
    expect(settingsOf(fresh).bots).toEqual(Settings.parse({}).bots);
    expect(await swap()).toBe('done');

    const settings = settingsOf(fresh);
    expect(settings.background.paused).toBe(true);
    expect(settings.bots.map((bot) => [bot.id, bot.preset, bot.workspaceRoot, bot.extraFolders.map((folder) => folder.path)])).toEqual([
      // Nothing in its folder there, so there is nothing to put anywhere: its own default folder, as before.
      ['assistant', 'ask', undefined, []],
      ['books', 'auto', join(fresh.documents, 'Accounts'), [join(fresh.home, 'Scans')]],
      ['helper', 'ask', helper, []],
    ]);
    expect(settings.mail.sendRules.map((rule) => rule.enabled)).toEqual([false]);
    expect(settings.connectors.map((entry) => [entry.id, entry.enabled])).toEqual([['sheets', true], ['ledger', true], ['shared', false], ['stock', false]]);
    // Off, whatever their program is called: the last two have no place that could be missing here.
    expect(settings.mcp.servers.map((server) => [server.id, server.enabled, server.readOnlyTools, server.transport.kind === 'stdio' ? server.transport.network : 'an address'])).toEqual([
      ['tools', false, [], 'off'],
      ['bare', false, [], 'off'],
      ['web', false, [], 'an address'],
    ]);
    const packages = JSON.parse(readFileSync(join(fresh.dir, 'plugins/installed.json'), 'utf8')) as { plugins: { name: string; state: string }[] };
    expect(packages.plugins.map((entry) => [entry.name, entry.state])).toEqual([['weather', 'installed'], ['stopped', 'revoked']]);
    expect(settings.integrations.telegram).toMatchObject({ enabled: false, approvalsInDm: false, ownerUserId: '7' });
    // Ticked or not, nothing was put into a folder that was there.
    expect(readdirSync(join(fresh.documents, 'Accounts'))).toEqual(['mine.txt']);
    expect(readdirSync(join(fresh.home, 'Scans'))).toEqual([]);
    expect(readFileSync(join(books, '2026', 'january.csv'), 'utf8')).toBe('date;amount\n');
    expect(readFileSync(join(helper, 'notes.txt'), 'utf8')).toBe('Notes of the helper');
    const skills = JSON.parse(readFileSync(join(fresh.dir, 'skills/manifest.json'), 'utf8')) as { skills: Record<string, Record<string, unknown>> };
    expect(skills.skills['summarise']).toMatchObject({ state: 'quarantined' });
    expect(skills.skills['summarise']).not.toHaveProperty('pinnedHash');

    // The secrets open with this PC's own secure storage, for the destination they were bound to.
    const vault = new Vault(fresh.dir, fresh.cipher);
    expect(await vault.getSecret('openai', 'https://api.openai.com')).toBe(PLANTED);
    expect(await vault.getSecret('openai', 'https://elsewhere.example')).toBeNull();
    expect(await vault.scopedSecretKeys('relay')).toEqual([]);
    expect(await vault.scopedSecretKeys('webhook')).toEqual([]);

    expect(existsSync(join(fresh.dir, 'approvals'))).toBe(false);
    expect(existsSync(join(fresh.dir, 'restore'))).toBe(false);
    expect(existsSync(join(fresh.dir, 'restore.json'))).toBe(false);
    expect(readFileSync(join(fresh.dir, 'runtime/models/mine.gguf'), 'utf8')).toBe('mine');
    expect(readFileSync(join(fresh.dir, 'audit/audit.jsonl'), 'utf8')).toBe('mine\n');
    const note = await readNote(fresh.dir);
    expect(note).toMatchObject({ outcome: 'done', madeAt: NOW.toISOString(), seen: false, logged: false });
    expect(readFileSync(join(fresh.dir, note?.before ?? '', 'approvals/grants.json'), 'utf8')).toBe('{"mine":true}');
    // The other PC's log is whole, as a record of its own.
    expect(await new AuditLog(join(fresh.dir, 'audit-earlier', stampHere()), { now: () => NOW, secrets: () => [] }).verify()).toEqual({ ok: true });
  });

  it('does nothing a second time that the other PC may have done', async () => {
    await make();
    const opened = await openIt();
    const at = join(opened.folder, 'new');
    expect(readdirSync(join(at, 'scheduler'))).toEqual(['scheduler.sqlite']);
    expect(readdirSync(join(at, 'mail'))).toEqual(['outbox.sqlite']);
    const tasks = openSqlite(join(at, 'scheduler', 'scheduler.sqlite'));
    const list = Object.fromEntries(openSchedulerStore(tasks).list().map(({ routine, nextRunAt }) => [routine.id, { enabled: routine.enabled, next: nextRunAt }]));
    expect(list['daily']).toEqual({ enabled: true, next: '2026-12-25T11:30:00.000Z' });
    expect(list['late']).toEqual({ enabled: true, next: '2026-12-28T07:00:00.000Z' });
    expect(list['gone']).toEqual({ enabled: false, next: null });
    // A reminder is told late rather than never.
    expect(list['tell']).toEqual({ enabled: true, next: '2026-12-25T09:30:00.000Z' });
    expect(openSchedulerStore(tasks).history('late', 5).map((run) => run.status)).toEqual(['missed']);
    tasks.close();
    const box = openSqlite(join(at, 'mail', 'outbox.sqlite'));
    const draft = openOutboxStore(box).get('d1');
    expect(draft?.state).toBe('draft');
    expect(draft?.askedHash).toBeUndefined();
    expect(draft?.note).toContain('Check there');
    box.close();
    const inbox = JSON.parse(readFileSync(join(at, 'fleet/tasks.json'), 'utf8')) as { inbox: { carryOn: string }[] };
    expect(inbox.inbox.map((item) => item.carryOn)).toEqual(['held', 'started']);
    // One that was in the bar there is not in the bar here before Resume.
    expect(JSON.parse(readFileSync(join(at, 'reminders/due.json'), 'utf8'))).toEqual({ version: 1, due: [], held: [{ id: 'r1' }] });
    expect(JSON.parse(readFileSync(join(at, 'results/state.json'), 'utf8'))).toMatchObject({ waiting: [], heldBack: null });
    expect(JSON.parse(readFileSync(join(at, 'sessions/s1.state.json'), 'utf8'))).toEqual({ controls: { permissionMode: 'ask', thinking: 'high' }, controlsOwn: true });
  });

  it('gives a bot a new folder of its own when the owner ticked none, and never the one the backup names', async () => {
    await make();
    put(fresh.documents, 'Accounts/mine.txt', 'mine');
    // Something of this PC is where the bot would work by default.
    put(fresh.documents, 'waivebot/books/mine.txt', 'mine');
    const opened = await openIt();
    expect(opened.contents.places.rows[0]).toMatchObject({ what: 'bot-folder', here: join(fresh.documents, 'Accounts') });
    const { again } = await prepare(opened, []);
    const own = join(fresh.documents, 'waivebot', 'books (from the backup of 2026-12-25)');
    expect(again.find((item) => item.what === 'own-folder')?.names).toEqual([`Books: ${own} (was ${join(old.documents, 'Accounts')})`]);
    expect(await swap()).toBe('done');
    const settings = settingsOf(fresh);
    expect(botOf(settings, 'books')).toMatchObject({ workspaceRoot: own, extraFolders: [] });
    expect(readdirSync(own)).toEqual([]);
    expect(botFolder(fresh, settings, 'books')).toBe(own);
    // One with nothing of its own on this PC simply has the folder every bot has.
    expect(botOf(settings, 'helper')?.workspaceRoot).toBeUndefined();
  });

  it('puts files only into new folders, whatever place the backup names and whatever was ticked', async () => {
    await make(true);
    put(fresh.documents, 'Accounts/mine.txt', 'mine');
    put(fresh.documents, 'waivebot/books/mine.txt', 'mine');
    const before = treeOf(fresh.home);
    const opened = await openIt();
    const all = opened.contents.places.rows.map((place) => place.id);
    const { again } = await prepare(opened, all);
    const own = join(fresh.documents, 'waivebot', 'books (from the backup of 2026-12-25)');
    expect(opened.contents.botFiles?.folders.map((line) => line.into)).toEqual([own, join(fresh.documents, 'waivebot', 'helper')]);
    expect(again.find((item) => item.what === 'bot-files')?.names).toContain(`Books: ${own} (was ${join(old.documents, 'Accounts')})`);
    const after = treeOf(fresh.home);
    for (const [path, digest] of Object.entries(before)) expect(after[path]).toBe(digest);
    expect(Object.keys(after).filter((path) => !(path in before)).sort()).toEqual(
      ['Documents/waivebot/books (from the backup of 2026-12-25)/2026/january.csv', 'Documents/waivebot/books (from the backup of 2026-12-25)/readme.txt', 'Documents/waivebot/helper/notes.txt'].sort(),
    );
    await swap();
    // Ticked: it works in the folder of this PC, and its files are beside.
    expect(botOf(settingsOf(fresh), 'books')?.workspaceRoot).toBe(join(fresh.documents, 'Accounts'));
  });

  it('takes back what it made when the restore cannot be prepared', async () => {
    await make(true);
    const opened = await openIt();
    put(fresh.documents, 'waivebot/books/mine.txt', 'made meanwhile');
    const before = treeOf(fresh.home);
    // The last thing that is written fails.
    mkdirSync(join(fresh.dir, 'restore.json', 'x'), { recursive: true });
    await expect(prepare(opened, [])).rejects.toThrow();
    expect(treeOf(fresh.home)).toEqual(before);
    expect(readdirSync(join(fresh.documents, 'waivebot'))).toEqual(['books']);
    expect(readFileSync(join(opened.folder, 'bots', '1', 'readme.txt'), 'utf8')).toBe('The accounts');
  });

  it('works without secure storage, without the secrets', async () => {
    await make();
    fresh.cipher.available = false;
    const opened = await openIt();
    expect(opened.contents).toMatchObject({ secrets: 0, secretsKept: false });
    expect(opened.contents.again.map((item) => item.what)).toContain('no-secrets');
    expect(existsSync(join(opened.folder, 'new', 'vault.json'))).toBe(false);
    for (const path of Object.keys(treeOf(fresh.dir))) expect(readFileSync(join(fresh.dir, path)).includes(PLANTED)).toBe(false);
  });

  it('names what could not be read out of the old secure storage, by the owner\'s own names', async () => {
    const file = join(old.dir, 'vault.json');
    const entries = JSON.parse(readFileSync(file, 'utf8')) as Record<string, { data: string }>;
    entries['mailbox:office'] = { ...entries['mailbox:office'], data: Buffer.from('other|00').toString('base64') };
    writeFileSync(file, JSON.stringify(entries));
    const made = await make();
    expect(made.secretsLeftOut).toEqual(['office@example.com']);
    expect((await openIt()).contents.again.find((item) => item.what === 'secrets')?.names).toEqual(['office@example.com']);
  });
});

describe('a file that is not right', () => {
  const codeOf = async (work: Promise<unknown>): Promise<string> => {
    try {
      await work;
      return 'worked';
    } catch (err) {
      return err instanceof BackupError ? err.code : String(err);
    }
  };

  it('is refused, and nothing of it stays', async () => {
    await make();
    expect(await codeOf(openIt(fresh, 'not the password'))).toBe('password');
    const good = readFileSync(target);
    writeFileSync(target, good.subarray(0, good.length - 1));
    expect(await codeOf(openIt())).toMatch(/^(password|damaged)$/);
    writeFileSync(target, 'just a text file, longer than a header would be');
    expect(await codeOf(openIt())).toBe('not-a-backup');
    expect(existsSync(join(fresh.dir, 'restore')) ? readdirSync(join(fresh.dir, 'restore')) : []).toEqual([]);
  });

  it('is refused when it comes from a newer version', async () => {
    await makeBackup({ ...makeDeps(old, NOW), appVersion: '1.3.0' }, { target, password: PASSWORD, botFiles: false, ...quiet });
    expect(await codeOf(openIt())).toBe('newer-app');
  });

  it('stops when it is cancelled, and cleans up', async () => {
    await make();
    const control = new AbortController();
    const opening = openBackup(openDeps(fresh, NOW), { source: target, password: PASSWORD, signal: control.signal, progress: () => control.abort() });
    await expect(opening).rejects.toThrow();
    expect(readdirSync(join(fresh.dir, 'restore'))).toEqual([]);
  });
});
