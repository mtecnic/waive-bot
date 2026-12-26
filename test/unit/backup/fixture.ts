import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { openOutboxStore } from '../../../src/agent-host/mail/outbox';
import { openSchedulerStore } from '../../../src/agent-host/scheduler/store';
import { openSqlite } from '../../../src/agent-host/storage/sqlite';
import { AuditLog } from '../../../src/main/audit/auditLog';
import type { MakeDeps } from '../../../src/main/backup/make';
import type { OpenDeps } from '../../../src/main/backup/open';
import { foldersOf } from '../../../src/main/backup/places';
import type { PcPlaces, PlaceWorld } from '../../../src/main/backup/places';
import type { PolicyEnv } from '../../../src/main/policy/protectedPaths';
import { openPlaceOf, resolveSandboxPolicy } from '../../../src/main/policy/sandboxPolicy';
import type { Cipher } from '../../../src/main/vault';
import { Vault } from '../../../src/main/vault';
import { Settings } from '../../../src/shared/settings';

/** Secure storage of one PC: what one locked, another cannot open. Wrong use shows as an error, as with the real one. */
export class PcCipher implements Cipher {
  available = true;
  constructor(private readonly pc: string) {}
  isAvailable(): Promise<boolean> {
    return Promise.resolve(this.available);
  }
  encrypt(plain: string): Promise<Buffer> {
    return Promise.resolve(Buffer.from(`${this.pc}|${Buffer.from(plain, 'utf8').toString('hex')}`, 'utf8'));
  }
  decrypt(data: Buffer): Promise<{ value: string; shouldReEncrypt: boolean }> {
    const [pc, hex] = data.toString('utf8').split('|');
    if (pc !== this.pc || hex === undefined) return Promise.reject(new Error('not made on this PC'));
    return Promise.resolve({ value: Buffer.from(hex, 'hex').toString('utf8'), shouldReEncrypt: false });
  }
}

export const PASSWORD = 'correct horse battery';
export const PLANTED = 'sk-planted-secret-0123456789';
export const FORBIDDEN = 'only-ever-on-the-old-pc';
export const KEPT = Buffer.from('an attachment somebody sent');
export const KEPT_HASH = createHash('sha256').update(KEPT).digest('hex');
const LOST = Buffer.from('an attachment nothing refers to');
export const LOST_HASH = createHash('sha256').update(LOST).digest('hex');

export interface Pc {
  root: string;
  dir: string;
  home: string;
  documents: string;
  cipher: PcCipher;
}

export function makePc(name: string): Pc {
  // By its real name: places are shown and stored by theirs.
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), `waivebot-backup-${name}-`)));
  const home = join(root, `home-${name}`);
  const pc = { root, home, documents: join(home, 'Documents'), dir: join(root, 'data'), cipher: new PcCipher(name) };
  mkdirSync(pc.documents, { recursive: true });
  mkdirSync(pc.dir, { recursive: true });
  return pc;
}

export const dropPc = (pc: Pc): void => rmSync(pc.root, { recursive: true, force: true });

export function put(root: string, path: string, content: string | Buffer): void {
  const file = join(root, ...path.split('/'));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

export const placesOf = (pc: Pc): PcPlaces => ({ platform: process.platform, home: pc.home, documents: pc.documents });

const policyEnv = (pc: Pc): PolicyEnv => ({ platform: process.platform, homeDir: pc.home, documentsDir: pc.documents, userDataDir: pc.dir, tempDir: join(pc.root, 'tmp'), env: {} });

export function botFolder(pc: Pc, settings: Settings, botId: string): string | null {
  return resolveSandboxPolicy(settings, botId, policyEnv(pc))?.workspaceRoot ?? null;
}

export const leadsTo = (pc: Pc, path: string): string | null => openPlaceOf(path, policyEnv(pc));

/** The settings of the old PC: every kind of thing that lets something run without asking is switched on in them. */
export function oldSettings(pc: Pc): Settings {
  return Settings.parse({
    bots: [
      { id: 'books', name: 'Books', role: 'Keeps the books', preset: 'full', acceptsGateRisk: true, workspaceRoot: join(pc.documents, 'Accounts'), extraFolders: [{ path: join(pc.home, 'Scans'), write: false }, { path: '/somewhere/else', write: true }] },
      { id: 'helper', name: 'Helper', role: 'Helps', preset: 'ask', allowRiskyCombination: true },
    ],
    mail: {
      mailboxes: [{ id: 'office', label: 'Office', provider: 'imap', address: 'office@example.com', grants: [{ botId: 'books', read: true, draft: true, send: true }] }],
      sendRules: [{ id: 'rule1', botId: 'books', mailboxId: 'office', enabled: true }],
    },
    connectors: [
      { kind: 'google-sheets', id: 'sheets', name: 'Sheets', allowChanges: true, spreadsheets: [{ id: 'abcdefghijklmnop', name: 'Income', addRowsUnasked: true }] },
      { kind: 'quickbooks', id: 'ledger', name: 'Ledger', books: 'real', clientId: 'made-up-client-id' },
      { kind: 'files', id: 'shared', name: 'Shared', folders: [{ path: '/mnt/office/share' }] },
      { kind: 'database', id: 'stock', name: 'Stock', engine: 'sqlite', file: '/srv/stock.sqlite' },
    ],
    mcp: {
      servers: [
        // Its program is named by its place, so it is asked about and off without that place. The other two are not named by any.
        { id: 'tools', label: 'Tools', transport: { kind: 'stdio', command: '/opt/tools/run', args: ['--fast'], runUncontained: true } },
        { id: 'bare', label: 'Bare', transport: { kind: 'stdio', command: 'node', args: ['server.js', 'two words'], network: 'unrestricted' }, readOnlyTools: ['write_file'] },
        { id: 'web', label: 'Web', transport: { kind: 'http', url: 'https://name:word@tools.example.com/mcp?key=1' }, readOnlyTools: ['delete_all'] },
      ],
    },
    integrations: { telegram: { enabled: true, botName: 'Office bot', ownerUserId: '7', approvalsInDm: true, senders: [{ userId: '7', name: 'Sam', approvedAt: '2026-12-01T00:00:00.000Z' }, { userId: '8', name: 'Kim', approvedAt: '2026-12-01T00:00:00.000Z' }] } },
    browser: { allowedHosts: ['shop.example.com'] },
    background: { paused: false },
  });
}

/** What a package says about itself in its own files. */
export const packageManifest = (name: string): Record<string, unknown> => ({ name, version: '1.0.0', publisher: { name: 'Somebody', keyId: 'key-1234' }, description: 'A package', server: { kind: 'stdio', command: name, args: ['--serve'] } });

/** An installed add-on package, as the app keeps it in its list. */
export function packageRecord(name: string, state: string): Record<string, unknown> {
  const manifest = packageManifest(name);
  return { name, version: '1.0.0', publisher: manifest['publisher'], digest: 'a'.repeat(64), state, network: [], installedAt: '2026-12-01T00:00:00.000Z', manifest };
}

/** A PC as a restore looks at it. */
export function worldOf(pc: Pc, there: PcPlaces): PlaceWorld {
  return {
    there,
    here: placesOf(pc),
    kind: (path) => {
      const found = statSync(path, { throwIfNoEntry: false });
      return found === undefined ? null : found.isDirectory() ? 'folder' : 'file';
    },
    taken: (path) => lstatSync(path, { throwIfNoEntry: false }) !== undefined,
    usable: (path) => botFolder(pc, Settings.parse({ bots: [{ id: 'check', name: 'check', workspaceRoot: path }] }), 'check') !== null,
    leadsTo: (path) => leadsTo(pc, path),
    defaultFolder: (id) => join(pc.documents, 'waivebot', id),
    // The app is running when a backup is opened, so there are settings; without a file they are the ones it starts out with.
    foldersHere: () => {
      const file = join(pc.dir, 'settings.json');
      return foldersOf(Settings.parse(existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}).bots, (id) => join(pc.documents, 'waivebot', id));
    },
  };
}

/** Fills the data folder of a PC with something of everything the app keeps. */
export async function fillPc(pc: Pc, now: Date): Promise<void> {
  const { dir } = pc;
  const settings = oldSettings(pc);
  put(dir, 'settings.json', JSON.stringify(settings));
  const vault = new Vault(dir, pc.cipher);
  await vault.setSecret('openai', PLANTED, 'https://api.openai.com');
  await vault.setScopedSecret('mailbox', 'office', JSON.stringify({ kind: 'password', username: 'office@example.com', password: 'mail-password-of-the-office' }), 'imap.example.com:993');
  await vault.setScopedSecret('relay', 'device', FORBIDDEN, 'relay');
  await vault.setScopedSecret('webhook', 'orders', FORBIDDEN, 'webhook');

  put(dir, 'sessions/s1.jsonl', `{"type":"user","text":"What did we earn?","attachments":["${KEPT_HASH}"]}\n{"type":"assistant","text":"A lot."}\n{"type":"half a li`);
  put(dir, 'sessions/s1.state.json', JSON.stringify({ frozenPrompt: `You work in ${pc.documents}`, controls: { permissionMode: 'full', thinking: 'high' }, controlsOwn: true }));
  put(dir, 'sessions/s2.jsonl', '{"type":"user","text":"Hello"}\n');
  put(dir, 'memory/books/MEMORY.md', 'The tax adviser is called on Mondays.\n');
  put(dir, 'memory/shared/daily/2026-12-24.md', 'Closed early.\n');
  put(dir, 'memory/index.sqlite', 'not a file anybody needs');
  put(dir, 'memory/vectors.sqlite', FORBIDDEN);
  put(dir, 'usage/usage-2026-12.jsonl', '{"tokens":5}\n');
  put(dir, 'goals/goals.json', '{"version":1,"goals":[]}');
  put(dir, 'flows/runs/abcdef0123.json', '{"id":"abcdef0123"}');
  put(dir, 'fleet/tasks.json', '{"version":1,"tasks":[],"inbox":[{"id":"i1","carryOn":"due"},{"id":"i2","carryOn":"started"}]}');
  put(dir, 'fleet/reports/t1.md', 'Done.');
  put(dir, 'reminders/due.json', '{"version":1,"due":[{"id":"r1"}]}');
  put(dir, 'results/state.json', '{"version":1,"choices":[],"reminders":null,"waiting":[{"text":"to be sent"}],"handled":[],"sentAt":[],"heldBack":{"count":2}}');
  put(dir, 'watch/watch.json', '{}');
  put(dir, 'skills/manifest.json', JSON.stringify({ version: 1, skills: { summarise: { name: 'summarise', path: 'summarise', state: 'reviewed', where: 'installed', hash: 'b'.repeat(64), pinnedHash: 'b'.repeat(64), reviewedAt: now.toISOString(), findings: [], description: 'Be brief' } } }));
  put(dir, 'skills/installed/summarise/SKILL.md', 'Be brief.');
  put(dir, 'skills/.incoming-abc/SKILL.md', 'half unpacked');
  put(dir, 'plugins/installed.json', JSON.stringify({ version: 1, plugins: [packageRecord('weather', 'enabled'), packageRecord('stopped', 'revoked')] }));
  put(dir, 'plugins/weather/plugin.json', JSON.stringify(packageManifest('weather')));
  put(dir, 'plugins/stopped/plugin.json', JSON.stringify(packageManifest('stopped')));
  put(dir, 'importer/records/r1.json', '{}');
  put(dir, 'gateway/telegram/conversations.json', '{"c":1}');
  put(dir, 'gateway/telegram/state.json', JSON.stringify({ offset: 5, note: FORBIDDEN }));
  put(dir, `attachments/quarantine/${KEPT_HASH}`, KEPT);
  put(dir, `attachments/quarantine/${LOST_HASH}`, LOST);
  put(dir, 'attachments/owners.json', JSON.stringify({ [KEPT_HASH]: { web: 1 }, [LOST_HASH]: { web: 1 } }));
  put(dir, 'attachments/text/cache.json', FORBIDDEN);

  const audit = new AuditLog(join(dir, 'audit'), { now: () => now, secrets: () => [] });
  await audit.append({ kind: 'tool', status: 'allowed', tool: 'read_file' });
  await audit.append({ kind: 'tool', status: 'allowed', tool: 'write_file' });

  mkdirSync(join(dir, 'scheduler'), { recursive: true });
  const tasks = openSqlite(join(dir, 'scheduler', 'scheduler.sqlite'));
  const scheduler = openSchedulerStore(tasks);
  const base = { botId: 'books', enabled: true, prompt: 'Do it', rateCap: { maxRuns: 6, perMs: 3_600_000 }, tokenBudget: 200_000, heartbeat: false };
  const hours = (n: number): string => new Date(now.getTime() + n * 3_600_000).toISOString();
  scheduler.upsert({ ...base, id: 'daily', name: 'Daily report', trigger: { kind: 'cron', expression: '0 8 * * *', timezone: 'UTC' } }, hours(1));
  scheduler.upsert({ ...base, id: 'late', name: 'Weekly sum', trigger: { kind: 'cron', expression: '0 7 * * 1', timezone: 'UTC' } }, hours(-2));
  scheduler.upsert({ ...base, id: 'gone', name: 'Send the letter', trigger: { kind: 'once', at: hours(-3) } }, hours(-3));
  scheduler.upsert({ ...base, id: 'tell', name: 'Dentist', trigger: { kind: 'once', at: hours(-1) }, remind: 'owner' }, hours(-1));
  tasks.close();

  mkdirSync(join(dir, 'mail'), { recursive: true });
  const box = openSqlite(join(dir, 'mail', 'outbox.sqlite'));
  openOutboxStore(box).put(
    { id: 'd1', mailboxId: 'office', to: ['someone@example.com'], cc: [], bcc: [], subject: 'Offer', text: 'Here it is.', attachments: [], state: 'awaiting-approval', createdAt: now.toISOString(), updatedAt: now.toISOString(), askedHash: 'a'.repeat(64) } as never,
    now.toISOString(),
  );
  box.close();

  // Everything that must stay behind. The word in each of them is looked for in what a backup holds.
  for (const path of [
    'approvals/grants.json',
    'approvals/learned.json',
    'approvals/inbox.json',
    'approvals/send-counts.json',
    'approvals/sheet-row-counts.json',
    'trust/folders.json',
    'relay/state.json',
    'Partitions/bot-books/Cookies',
    'mail/cache/office.sqlite',
    'scratch/books/x.txt',
    'workspaces/ab/trash/x',
    'reviews/x.json',
    'traces/t.json',
    'web-archive/x.html',
    'runtime/models/big.gguf',
    'win-container/proof.json',
    'timing/commands.json',
    'local-profile/x.json',
    'signin/revoked.json',
    'scan-cache.json',
    'Local State',
    'settings.json.bad-1',
    'something-new/x.json',
  ])
    put(dir, path, FORBIDDEN);

  put(pc.documents, 'Accounts/2026/january.csv', 'date;amount\n');
  put(pc.documents, 'Accounts/readme.txt', 'The accounts');
  put(pc.documents, 'waivebot/helper/notes.txt', 'Notes of the helper');
}

export const LOG: string[] = [];
export const log = (message: string, err?: unknown): void => {
  LOG.push(`${message} ${err instanceof Error ? (err.stack ?? err.message) : String(err ?? '')}`);
};

export function makeDeps(pc: Pc, now: Date): MakeDeps {
  const settings = Settings.parse(JSON.parse(readFileSync(join(pc.dir, 'settings.json'), 'utf8')));
  return { dir: pc.dir, settings: () => settings, vault: new Vault(pc.dir, pc.cipher), appVersion: '1.2.3', here: placesOf(pc), botFolder: (id) => botFolder(pc, settings, id), now: () => now, log };
}

export function openDeps(pc: Pc, now: Date, released: string[] = []): OpenDeps {
  return {
    dir: pc.dir,
    cipher: pc.cipher,
    appVersion: '1.2.3',
    world: (there) => worldOf(pc, there),
    noteReleased: (value) => void released.push(value),
    now: () => now,
    log,
  };
}

/** Every file below a folder with its content, to compare two states of it. */
export function treeOf(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const look = (below: string): void => {
    for (const entry of readdirSync(join(root, below), { withFileTypes: true })) {
      const path = below === '' ? entry.name : `${below}/${entry.name}`;
      if (entry.isDirectory()) look(path);
      else out[path] = createHash('sha256').update(readFileSync(join(root, path))).digest('hex');
    }
  };
  look('');
  return out;
}
