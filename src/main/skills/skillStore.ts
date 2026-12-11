import { createHash, randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, readFile, readlink, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, join, relative, resolve, sep } from 'node:path';
import { normaliseSkillText, parseSkillFile, SKILL_FILE } from '../../agent-host/skills/format';
import type { OkMessage } from '../../shared/ipc';
import type { Settings } from '../../shared/settings';
import {
  SKILL_BODY_MAX_CHARS,
  SkillName,
  type SkillContent,
  type SkillFinding,
  type SkillIndexEntry,
  type SkillInstallResult,
  type SkillProposal,
  type SkillReview,
  type SkillSource,
  type SkillState,
  type SkillSummary,
} from '../../shared/skills';
import type { AuditLog } from '../audit/auditLog';
import { readFileIfExists, writeFileAtomic } from '../settingsStore';
import { excerptOf, GUARD_MAX_FILE_BYTES, scanSkill } from './guard';
import { renameWithRetry } from '../fsRetry';

export interface SkillStoreDeps {
  /** `<userData>/skills`: installed/, quarantine/, manifest.json and proposals.json (each JSON file with a `version`). */
  dir: string;
  settings(): Settings;
  audit: Pick<AuditLog, 'append'>;
  now(): Date;
  log(message: string, err?: unknown): void;
  /** How often every skill is checked again while the app is open. A day unless a test says otherwise; 0 switches the timer off. */
  rescanEveryMs?: number;
}

export interface SkillStore {
  list(): Promise<SkillSummary[]>;
  /** What the agent host is told: only skills that are reviewed, unchanged since, and switched on for this bot. */
  forBot(botId: string): Promise<SkillIndexEntry[]>;
  /** The text of one of a bot's skills, or of one other file in it, after checking its files still match what was reviewed. */
  read(botId: string, name: string, file?: string): Promise<SkillContent | null>;
  /** Copies a folder in. It starts quarantined whatever the source says about itself. */
  installFromFolder(folder: string, source: SkillSource, provenance?: string): Promise<SkillInstallResult>;
  review(name: string): Promise<SkillReview | null>;
  /** Marks exactly the content `review` showed as looked at, pinned to its hash. Only ever called for a click in the app's window. */
  approve(name: string): Promise<OkMessage>;
  block(name: string): Promise<void>;
  remove(name: string): Promise<void>;
  /** Compares every installed skill with its pin; one whose files changed becomes 'changed' and is no longer offered. */
  rescan(): Promise<void>;
  /** A bot's suggestion. It waits; nothing is installed. */
  propose(botId: string, name: string, body: string): Promise<SkillInstallResult>;
  proposals(): Promise<SkillProposal[]>;
  /** Installs a suggestion as a quarantined skill. */
  applyProposal(id: string): Promise<SkillInstallResult>;
  rejectProposal(id: string): Promise<void>;
  onChanged(cb: () => void): () => void;
  /** Withdraws a skill: it is no longer offered and cannot be approved again; only removing it clears the mark. */
  revoke(name: string): Promise<void>;
  /** Sets or clears (null) the day after which a reviewed skill is no longer offered. False for an unknown skill or a date that cannot be read. */
  setExpiry(name: string, expiresAt: string | null): Promise<boolean>;
  /** Stops the daily check. */
  dispose(): void;
}

const MANIFEST_VERSION = 1;
const MANIFEST_FILE = 'manifest.json';
const PROPOSALS_FILE = 'proposals.json';
/** Names and content hashes withdrawn from outside the app (a list the owner or a later update drops in). Read at every check. */
const REVOKED_FILE = 'revoked.json';
const DAY_MS = 24 * 60 * 60 * 1000;

/** A tree past these is not copied at all. The review limits (200 files, 2 MiB) are findings; these only stop a mis-picked folder from being copied wholesale. */
const COPY_MAX_FILES = 2000;
const COPY_MAX_BYTES = 20 * 1024 * 1024;
const MAX_SKILLS = 500;
const MAX_PROPOSALS = 50;
const MAX_DIFF_LINES = 600;

const SKIPPED = new Set(['.git', 'node_modules', '__pycache__', '.DS_Store', 'Thumbs.db']);

type StoredState = 'quarantined' | 'reviewed' | 'blocked' | 'changed' | 'revoked';

interface Entry {
  name: string;
  /** Always equal to `name`. Kept in the file so that a hand-edited or damaged entry whose folder is not its name is seen and ignored. */
  path: string;
  description: string;
  source: SkillSource;
  provenance: string;
  /** What the skill says its version is. Untrusted text, shown only. */
  version: string;
  /** The content as last checked. */
  hash: string;
  /** The content the owner approved. Absent until then. */
  pinnedHash?: string;
  state: StoredState;
  where: 'quarantine' | 'installed';
  findings: SkillFinding[];
  hasScripts: boolean;
  installedAt: string;
  scannedAt: string;
  reviewedAt?: string;
  expiresAt?: string;
}

interface StoredProposal {
  id: string;
  name: string;
  botId: string;
  createdAt: string;
  body: string;
}

class Refusal extends Error {}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown, max: number): string => (typeof value === 'string' ? value.slice(0, max) : '');
const byName = <T extends { name: string }>(a: T, b: T): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/** SHA-256 over every file of a folder: path and bytes, length-prefixed, in path order. A link counts as where it points. */
export async function contentHash(folder: string): Promise<string> {
  const hash = createHash('sha256');
  hash.update('waivebot-skill-v1\n');
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const abs = join(dir, entry.name);
      const rel = Buffer.from(relative(folder, abs).split(sep).join('/'), 'utf8');
      if (entry.isDirectory()) {
        await walk(abs);
        continue;
      }
      const bytes = entry.isSymbolicLink() ? Buffer.from(`link:${await readlink(abs)}`, 'utf8') : await readFile(abs);
      hash.update(`${rel.length}:`);
      hash.update(rel);
      hash.update(`${bytes.length}:`);
      hash.update(bytes);
    }
  };
  await walk(folder);
  return hash.digest('hex');
}

const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'when', 'use', 'used', 'using', 'you', 'your', 'are', 'how', 'into', 'any', 'all', 'can', 'will', 'has', 'have', 'not', 'skill']);

/** Words reduced to a short stem, so "simplify" and "simplification" count as the same word. */
function stems(value: string): Set<string> {
  const out = new Set<string>();
  for (const word of value.toLowerCase().split(/[^a-z0-9]+/)) {
    if (word.length < 3 || STOP_WORDS.has(word)) continue;
    out.add(word.slice(0, 5));
  }
  return out;
}

function shared(a: Set<string>, b: Set<string>): { count: number; share: number } {
  let count = 0;
  for (const item of a) if (b.has(item)) count += 1;
  const union = a.size + b.size - count;
  return { count, share: union === 0 ? 0 : count / union };
}

/**
 * Which already installed skills a new one overlaps with, by name or by what
 * it says it is for. A rough word comparison, meant to make the owner look,
 * not to decide. It runs against every skill that is installed, including
 * ones still waiting for review: the project this follows checked each
 * imported batch only against what had shipped before, so two skills for the
 * same job arrived together and both passed.
 */
export function overlapsWith(candidate: { name: string; description: string }, others: readonly { name: string; description: string }[]): { name: string; kind: 'name' | 'description' }[] {
  const out: { name: string; kind: 'name' | 'description' }[] = [];
  const nameStems = stems(candidate.name);
  const descStems = stems(candidate.description);
  for (const other of others) {
    if (other.name === candidate.name) continue;
    const names = shared(nameStems, stems(other.name));
    if (names.count >= 1 && names.share >= 0.5) {
      out.push({ name: other.name, kind: 'name' });
      continue;
    }
    const descriptions = shared(descStems, stems(other.description));
    if (descriptions.count >= 4 && descriptions.share >= 0.5) out.push({ name: other.name, kind: 'description' });
  }
  return out;
}

/** A plain line comparison for the review of a suggestion: unchanged lines with two spaces, removed with "- ", added with "+ ". */
export function lineDiff(before: string, after: string): string {
  const a = normaliseSkillText(before).split('\n');
  const b = normaliseSkillText(after).split('\n');
  // Suggestions are capped at 60,000 characters, so the table stays small; very long files are compared by their first lines only.
  const n = Math.min(a.length, 1500);
  const m = Math.min(b.length, 1500);
  const table: Uint16Array[] = [];
  for (let i = 0; i <= n; i += 1) table.push(new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      const row = table[i];
      const below = table[i + 1];
      if (row === undefined || below === undefined) continue;
      row[j] = a[i] === b[j] ? (below[j + 1] ?? 0) + 1 : Math.max(below[j] ?? 0, row[j + 1] ?? 0);
    }
  }
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push(`  ${a[i] ?? ''}`);
      i += 1;
      j += 1;
    } else if ((table[i + 1]?.[j] ?? 0) >= (table[i]?.[j + 1] ?? 0)) {
      out.push(`- ${a[i] ?? ''}`);
      i += 1;
    } else {
      out.push(`+ ${b[j] ?? ''}`);
      j += 1;
    }
  }
  for (; i < n; i += 1) out.push(`- ${a[i] ?? ''}`);
  for (; j < m; j += 1) out.push(`+ ${b[j] ?? ''}`);
  if (out.every((line) => line.startsWith('  '))) return '';
  return out.length > MAX_DIFF_LINES ? `${out.slice(0, MAX_DIFF_LINES).join('\n')}\n  [more lines not shown]` : out.join('\n');
}

/**
 * Skills on disk and the record of what the owner reviewed, held here in
 * the main process so the agent host can ask what a bot may use and can
 * never mark anything reviewed.
 *
 * The life of a skill: it is copied into `quarantine/<name>/` and checked;
 * the owner reads it (files, findings, the text) and approves; only then is
 * it moved to `installed/<name>/` and pinned to the hash of exactly what
 * they read. The pin is compared with the files at every read, so one
 * changed byte takes the skill away from every bot until it is reviewed
 * again. A bot is given a skill only when it is reviewed, pinned, unchanged,
 * not expired, not withdrawn, and named in that bot's own list.
 *
 * Every folder this store writes to or deletes is derived from a name that
 * passed `SkillName`, never from a path found in a file. The installer this
 * follows keeps that rule because a lockfile's path once aimed a recursive
 * delete outside the skills folder.
 */
export function createSkillStore(deps: SkillStoreDeps): SkillStore {
  const root = resolve(deps.dir);
  const listeners = new Set<() => void>();
  /** The hash `review` last showed for a skill. Approval pins that hash and nothing else. */
  const shown = new Map<string, string>();
  let entries: Map<string, Entry> | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  let timer: ReturnType<typeof setInterval> | null = null;

  /** One thing at a time: every call reads and may rewrite the same two files. */
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };

  const emit = (): void => {
    for (const cb of listeners) {
      try {
        cb();
      } catch (err) {
        deps.log('skills: a listener failed', err);
      }
    }
  };

  const audit = (action: string, status: string, resource: string, detail?: string, botId?: string): void => {
    void deps.audit
      .append({ kind: 'skill', action, status, resource, ...(detail !== undefined ? { detail } : {}), ...(botId !== undefined ? { botId } : {}) })
      .catch((err: unknown) => deps.log('skills: the activity record could not be written', err));
  };

  /**
   * The folder of a skill, from its name only. Refuses any name that is not
   * a plain skill name, and checks the result is a direct child of the
   * skills folder: two independent checks, because this path is deleted.
   */
  const folderOf = (where: Entry['where'], name: string): string => {
    if (!SkillName.safeParse(name).success) throw new Refusal('That is not a name a skill can have.');
    const base = join(root, where);
    const target = resolve(base, name);
    if (relative(base, target) !== name || basename(target) !== name) throw new Refusal('That is not a name a skill can have.');
    return target;
  };

  const exists = async (path: string): Promise<boolean> => {
    try {
      await lstat(path);
      return true;
    } catch {
      return false;
    }
  };

  /** Removes a skill's folders. Only ever paths made by `folderOf`. */
  const removeFolders = async (name: string): Promise<void> => {
    for (const where of ['quarantine', 'installed'] as const) {
      const target = folderOf(where, name);
      await rm(target, { recursive: true, force: true });
    }
  };

  const parseEntry = (key: string, raw: unknown): Entry | null => {
    if (!isRecord(raw)) return null;
    // The entry's folder must be its name: a path that is anything else is how a manifest would point a delete elsewhere.
    if (raw['name'] !== key || raw['path'] !== key || !SkillName.safeParse(key).success) return null;
    const hash = text(raw['hash'], 64);
    if (!/^[0-9a-f]{64}$/.test(hash)) return null;
    const state = raw['state'];
    const where = raw['where'];
    const source = raw['source'];
    const pinned = text(raw['pinnedHash'], 64);
    const findings = Array.isArray(raw['findings'])
      ? raw['findings'].flatMap((item): SkillFinding[] =>
          isRecord(item) && typeof item['id'] === 'string' && typeof item['rule'] === 'string' && (item['severity'] === 'high' || item['severity'] === 'medium' || item['severity'] === 'low')
            ? [{ id: item['id'].slice(0, 96), rule: item['rule'].slice(0, 64), severity: item['severity'], file: text(item['file'], 300), excerpt: excerptOf(text(item['excerpt'], 400)) }]
            : [],
        )
      : [];
    const pinnedOk = /^[0-9a-f]{64}$/.test(pinned);
    // An entry that says "reviewed" without a pin, or outside installed/, was not written by this code: it starts over as unreviewed.
    const stored: StoredState = state === 'reviewed' || state === 'blocked' || state === 'changed' || state === 'revoked' ? state : 'quarantined';
    const place: Entry['where'] = where === 'installed' ? 'installed' : 'quarantine';
    const safeState: StoredState = stored === 'reviewed' && (!pinnedOk || place !== 'installed') ? 'quarantined' : stored;
    return {
      name: key,
      path: key,
      description: text(raw['description'], 2000),
      source: source === 'workspace' || source === 'imported' || source === 'proposal' || source === 'plugin' ? source : 'file',
      provenance: text(raw['provenance'], 500),
      version: text(raw['version'], 64),
      hash,
      ...(pinnedOk ? { pinnedHash: pinned } : {}),
      state: safeState,
      where: place,
      findings,
      hasScripts: raw['hasScripts'] === true,
      installedAt: text(raw['installedAt'], 64),
      scannedAt: text(raw['scannedAt'], 64),
      ...(typeof raw['reviewedAt'] === 'string' ? { reviewedAt: raw['reviewedAt'].slice(0, 64) } : {}),
      ...(typeof raw['expiresAt'] === 'string' && !Number.isNaN(Date.parse(raw['expiresAt'])) ? { expiresAt: raw['expiresAt'].slice(0, 64) } : {}),
    };
  };

  const load = async (): Promise<Map<string, Entry>> => {
    if (entries !== null) return entries;
    const loaded = new Map<string, Entry>();
    const raw = await readFileIfExists(join(root, MANIFEST_FILE));
    if (raw !== null) {
      try {
        const parsed: unknown = JSON.parse(raw);
        const skills = isRecord(parsed) && isRecord(parsed['skills']) ? parsed['skills'] : {};
        for (const [key, value] of Object.entries(skills)) {
          const entry = parseEntry(key, value);
          if (entry === null) deps.log('skills: an entry of the list of skills was ignored because its folder is not its name or it is damaged');
          else loaded.set(key, entry);
        }
      } catch (err) {
        // An unreadable list means no skills, which is the safe reading; the folders stay where they are.
        deps.log('skills: the list of skills could not be read', err);
      }
    }
    entries = loaded;
    return loaded;
  };

  const save = async (): Promise<void> => {
    const all = await load();
    const skills: Record<string, Entry> = {};
    for (const name of [...all.keys()].sort()) {
      const entry = all.get(name);
      if (entry !== undefined) skills[name] = entry;
    }
    await writeFileAtomic(join(root, MANIFEST_FILE), `${JSON.stringify({ version: MANIFEST_VERSION, skills }, null, 2)}\n`);
  };

  const loadProposals = async (): Promise<StoredProposal[]> => {
    const raw = await readFileIfExists(join(root, PROPOSALS_FILE));
    if (raw === null) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      const list = isRecord(parsed) && Array.isArray(parsed['proposals']) ? parsed['proposals'] : [];
      return list.flatMap((item): StoredProposal[] =>
        isRecord(item) && typeof item['id'] === 'string' && /^[a-zA-Z0-9_.:-]{1,96}$/.test(item['id']) && typeof item['name'] === 'string' && SkillName.safeParse(item['name']).success && typeof item['body'] === 'string'
          ? [{ id: item['id'], name: item['name'], botId: text(item['botId'], 64), createdAt: text(item['createdAt'], 64), body: item['body'].slice(0, SKILL_BODY_MAX_CHARS) }]
          : [],
      );
    } catch (err) {
      deps.log('skills: the suggestions could not be read', err);
      return [];
    }
  };

  const saveProposals = (list: readonly StoredProposal[]): Promise<void> => writeFileAtomic(join(root, PROPOSALS_FILE), `${JSON.stringify({ version: MANIFEST_VERSION, proposals: list }, null, 2)}\n`);

  const loadRevoked = async (): Promise<{ names: Set<string>; hashes: Set<string> }> => {
    const out = { names: new Set<string>(), hashes: new Set<string>() };
    const raw = await readFileIfExists(join(root, REVOKED_FILE));
    if (raw === null) return out;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed)) return out;
      for (const name of Array.isArray(parsed['names']) ? parsed['names'] : []) if (typeof name === 'string') out.names.add(name);
      for (const hash of Array.isArray(parsed['hashes']) ? parsed['hashes'] : []) if (typeof hash === 'string') out.hashes.add(hash.toLowerCase());
    } catch (err) {
      deps.log('skills: the list of withdrawn skills could not be read', err);
    }
    return out;
  };

  const expired = (entry: Entry): boolean => entry.expiresAt !== undefined && Date.parse(entry.expiresAt) <= deps.now().getTime();

  const publicState = (entry: Entry): SkillState => (entry.state === 'reviewed' && expired(entry) ? 'expired' : entry.state);

  const usable = (entry: Entry): boolean => entry.state === 'reviewed' && entry.where === 'installed' && entry.pinnedHash !== undefined && entry.pinnedHash === entry.hash && !expired(entry);

  const summary = (entry: Entry): SkillSummary => ({
    name: entry.name,
    description: entry.description,
    source: entry.source,
    state: publicState(entry),
    hash: entry.hash,
    hasScripts: entry.hasScripts,
    findings: entry.findings,
    installedAt: entry.installedAt,
    ...(entry.reviewedAt !== undefined ? { reviewedAt: entry.reviewedAt } : {}),
    ...(entry.expiresAt !== undefined ? { expiresAt: entry.expiresAt } : {}),
    provenance: entry.version === '' ? entry.provenance : `${entry.provenance} (version ${entry.version})`.trim(),
  });

  /**
   * Compares a skill's files with what was last checked and with its pin.
   * Called before every use of an entry, so the pin is tested at each read
   * and not on a timer. Returns true when the entry changed and must be
   * saved.
   */
  const verify = async (entry: Entry): Promise<boolean> => {
    let current: string;
    try {
      current = await contentHash(folderOf(entry.where, entry.name));
    } catch {
      // The folder is gone or unreadable: whatever was approved is not what is there.
      current = '0'.repeat(64);
    }
    if (current === entry.hash) return false;
    entry.hash = current;
    entry.scannedAt = deps.now().toISOString();
    try {
      const scan = await scanSkill(folderOf(entry.where, entry.name));
      entry.findings = scan.findings;
      entry.hasScripts = scan.hasScripts;
    } catch (err) {
      deps.log('skills: a changed skill could not be checked', err);
    }
    if (entry.state === 'reviewed' && entry.pinnedHash !== current) {
      entry.state = 'changed';
      shown.delete(entry.name);
      audit('changed', 'blocked', entry.name, 'The files no longer match what was reviewed.');
    }
    return true;
  };

  /** Verifies every entry; saves and tells listeners when anything moved. */
  const verifyAll = async (): Promise<Map<string, Entry>> => {
    const all = await load();
    let dirty = false;
    for (const entry of all.values()) if (await verify(entry)) dirty = true;
    if (dirty) {
      await save();
      emit();
    }
    return all;
  };

  const copyTree = async (source: string, dest: string): Promise<void> => {
    let files = 0;
    let bytes = 0;
    const walk = async (from: string, to: string): Promise<void> => {
      await mkdir(to, { recursive: true });
      const list = await readdir(from, { withFileTypes: true });
      for (const item of list) {
        if (SKIPPED.has(item.name)) continue;
        const src = join(from, item.name);
        const info = await lstat(src);
        // A link is never copied: it is how a folder would bring in, or later point at, something outside itself.
        if (info.isSymbolicLink()) throw new Refusal('This folder holds a link to another file or folder. Links are not copied; replace it with the file itself and try again.');
        if (info.isDirectory()) {
          await walk(src, join(to, item.name));
          continue;
        }
        if (!info.isFile()) continue;
        files += 1;
        bytes += info.size;
        if (files > COPY_MAX_FILES || bytes > COPY_MAX_BYTES) throw new Refusal('This folder is far larger than a skill. Pick the folder of one skill (the one that holds SKILL.md).');
        const target = join(to, item.name);
        await writeFile(target, await readFile(src), { mode: 0o600 });
        // The mark that a file is a program is kept, so the check can report it. Nothing runs a file because of it.
        if (process.platform !== 'win32' && (info.mode & 0o111) !== 0) await chmod(target, 0o700);
      }
    };
    await walk(source, dest);
  };

  const install = async (folder: string, source: SkillSource, provenance: string | undefined): Promise<SkillInstallResult> => {
    let info;
    try {
      info = await lstat(folder);
    } catch {
      return { ok: false, message: 'That folder could not be opened.', findings: [] };
    }
    if (info.isSymbolicLink()) return { ok: false, message: 'That is a link to a folder. Pick the folder itself.', findings: [] };
    const single = info.isFile() && folder.toLowerCase().endsWith('.md');
    if (!single && !info.isDirectory()) return { ok: false, message: 'Pick the folder of a skill: the one that holds a file called SKILL.md.', findings: [] };
    const skillFile = single ? folder : join(folder, SKILL_FILE);
    let head: string;
    try {
      const fileInfo = await lstat(skillFile);
      if (!fileInfo.isFile()) throw new Error('not a file');
      if (fileInfo.size > GUARD_MAX_FILE_BYTES) return { ok: false, message: 'The skill\'s file is larger than a skill has reason to be.', findings: [] };
      head = await readFile(skillFile, 'utf8');
    } catch {
      return { ok: false, message: 'This folder is not a skill: it has no file called SKILL.md.', findings: [] };
    }
    const parsed = parseSkillFile(head);
    // The name comes from the file and is checked there; it is the only thing the destination is made from.
    if (!parsed.ok) return { ok: false, message: `This is not a skill that can be added. ${parsed.message}`, findings: [] };
    const { name, description, extra } = parsed.skill;

    const all = await load();
    if (!all.has(name) && all.size >= MAX_SKILLS) return { ok: false, message: 'There are too many skills already. Remove one you no longer need first.', findings: [] };

    const quarantine = join(root, 'quarantine');
    await mkdir(quarantine, { recursive: true });
    const dest = folderOf('quarantine', name);
    const stage = join(quarantine, `.incoming-${randomBytes(8).toString('hex')}`);
    try {
      if (single) {
        await mkdir(stage, { recursive: true });
        await writeFile(join(stage, SKILL_FILE), await readFile(folder), { mode: 0o600 });
      } else {
        await copyTree(folder, stage);
      }
    } catch (err) {
      await rm(stage, { recursive: true, force: true });
      if (err instanceof Refusal) {
        audit('install', 'refused', name, err.message);
        return { ok: false, name, message: err.message, findings: [] };
      }
      deps.log('skills: a folder could not be copied', err);
      return { ok: false, name, message: 'The folder could not be copied.', findings: [] };
    }
    // What is already held under this name is looked at before anything of it is touched (P-344, P-350).
    const held = all.get(name);
    if (held !== undefined) {
      const tidy = (provenance ?? '').replace(/\s+/g, ' ').trim().slice(0, 500);
      let same: boolean;
      try {
        same = (await contentHash(stage)) === (await contentHash(folderOf(held.where, name)));
      } catch {
        same = false;
      }
      if (same) {
        // The very same files, offered again (a folder trusted a second time, a setup imported twice). Nothing
        // changed, so nothing is asked again and the copy the owner reviewed stays exactly where it is.
        await rm(stage, { recursive: true, force: true });
        return { ok: true, name, message: held.state === 'reviewed' ? 'This skill is already here, unchanged since you reviewed it.' : 'This skill is already here, unchanged.', findings: held.findings };
      }
      // A skill that arrives by itself (with a trusted folder, an imported setup or an add-on package) never
      // pushes aside one the owner reviewed that came from somewhere else: a project that happens to ship a
      // skill of the same name would otherwise delete the owner's own. Only a newer copy from the same place
      // takes its place and asks to be reviewed again; anything else waits for the owner to remove the old one.
      const arrivesByItself = source === 'workspace' || source === 'imported' || source === 'plugin';
      const sameOrigin = held.source === source && held.provenance === tidy;
      if (arrivesByItself && held.state === 'reviewed' && !sameOrigin) {
        await rm(stage, { recursive: true, force: true });
        audit('install', 'kept', name, `source: ${source}; a reviewed skill of this name was kept`);
        return {
          ok: false,
          name,
          message: `A skill called "${name}" that you already reviewed is in use, and this one is different. It was not added, so the one you reviewed stays as it is. To use the new one instead, remove the old one first.`,
          findings: [],
        };
      }
    }
    // The old copy goes only once the new one is whole.
    await removeFolders(name);
    await renameWithRetry(stage, dest);

    const scan = await scanSkill(dest);
    const findings = [...scan.findings];
    const sourceFolder = basename(resolve(folder));
    if (!single && sourceFolder !== name) {
      findings.push({ id: 'structure-name-mismatch-1', rule: 'structure-name-mismatch', severity: 'low', file: SKILL_FILE, excerpt: excerptOf(sourceFolder) });
    }
    const others = [...all.values()].filter((entry) => entry.name !== name);
    const overlaps = overlapsWith({ name, description }, others);
    overlaps.slice(0, 10).forEach((overlap, index) => {
      // The excerpt is the other skill's name, which already passed the name check.
      findings.push({ id: `overlap-${overlap.kind}-${index + 1}`, rule: `overlap-${overlap.kind}`, severity: 'low', file: '', excerpt: overlap.name.slice(0, 48) });
    });

    const replaced = all.get(name);
    const now = deps.now().toISOString();
    const expires = extra['expires'] !== undefined && !Number.isNaN(Date.parse(extra['expires'])) ? new Date(Date.parse(extra['expires'])).toISOString() : undefined;
    const entry: Entry = {
      name,
      path: name,
      description: description.slice(0, 2000),
      source,
      provenance: (provenance ?? '').replace(/\s+/g, ' ').trim().slice(0, 500),
      version: (extra['version'] ?? '').replace(/[^A-Za-z0-9._+-]/g, '').slice(0, 64),
      hash: await contentHash(dest),
      state: 'quarantined',
      where: 'quarantine',
      findings,
      hasScripts: scan.hasScripts,
      installedAt: now,
      scannedAt: now,
      // A skill may shorten its own life; it cannot lengthen anything.
      ...(expires !== undefined ? { expiresAt: expires } : {}),
    };
    all.set(name, entry);
    shown.delete(name);
    await save();
    audit('install', 'quarantined', name, `source: ${source}; findings: ${findings.map((finding) => finding.id).join(', ').slice(0, 1500) || 'none'}`);
    emit();
    const notes = ['It is kept apart until you have looked at it and approved it.'];
    if (replaced !== undefined) notes.push('It replaces the skill of the same name, which bots can no longer use until you approve this one.');
    if (overlaps.length > 0) notes.push(`It looks similar to ${overlaps.slice(0, 3).map((overlap) => `"${overlap.name}"`).join(', ')}. Two skills for the same job make a bot less sure which to use.`);
    return { ok: true, name, message: notes.join(' '), findings };
  };

  const readSkillFile = async (entry: Entry): Promise<string> => {
    try {
      return (await readFile(join(folderOf(entry.where, entry.name), SKILL_FILE), 'utf8')).slice(0, SKILL_BODY_MAX_CHARS);
    } catch {
      return '';
    }
  };

  const store: SkillStore = {
    list: () => serial(async () => [...(await verifyAll()).values()].sort(byName).map(summary)),

    forBot: (botId) =>
      serial(async () => {
        const bot = deps.settings().bots.find((item) => item.id === botId);
        if (bot === undefined || bot.skills.length === 0) return [];
        const all = await verifyAll();
        const out: SkillIndexEntry[] = [];
        for (const name of new Set(bot.skills)) {
          const entry = all.get(name);
          if (entry !== undefined && usable(entry)) out.push({ name: entry.name, description: entry.description, hash: entry.hash, hasScripts: entry.hasScripts });
        }
        return out.sort(byName);
      }),

    read: (botId, name, file) =>
      serial(async () => {
        if (!SkillName.safeParse(name).success) return null;
        const bot = deps.settings().bots.find((item) => item.id === botId);
        if (bot === undefined || !bot.skills.includes(name)) return null;
        const all = await load();
        const entry = all.get(name);
        if (entry === undefined) return null;
        // The pin is tested against the files now, for this read.
        if (await verify(entry)) {
          await save();
          emit();
        }
        if (!usable(entry)) return null;
        const folder = folderOf('installed', name);
        const wanted = file === undefined ? SKILL_FILE : file.replace(/\\/g, '/');
        if (wanted.length > 300 || wanted.startsWith('/') || /^[A-Za-z]:/.test(wanted) || wanted.split('/').some((part) => part === '' || part === '.' || part === '..')) return null;
        const target = resolve(folder, ...wanted.split('/'));
        try {
          const rel = relative(await realpath(folder), await realpath(target));
          if (rel === '' || rel.startsWith('..') || rel.startsWith(sep) || /^[A-Za-z]:/.test(rel)) return null;
          const info = await lstat(target);
          if (!info.isFile() || info.size > GUARD_MAX_FILE_BYTES) return null;
          const bytes = await readFile(target);
          if (bytes.subarray(0, 4096).includes(0)) return null;
          const scan = await scanSkill(folder);
          return { name, hash: entry.hash, text: bytes.toString('utf8'), files: scan.files, hasScripts: entry.hasScripts };
        } catch {
          return null;
        }
      }),

    installFromFolder: (folder, source, provenance) => serial(() => install(folder, source, provenance)),

    review: (name) =>
      serial(async () => {
        if (!SkillName.safeParse(name).success) return null;
        const all = await load();
        const entry = all.get(name);
        if (entry === undefined) return null;
        if (await verify(entry)) {
          await save();
          emit();
        }
        const files = await scanSkill(folderOf(entry.where, name)).then(
          (scan) => scan.files,
          () => [],
        );
        shown.set(name, entry.hash);
        return { summary: summary(entry), files, body: await readSkillFile(entry) };
      }),

    approve: (name) =>
      serial(async (): Promise<OkMessage> => {
        if (!SkillName.safeParse(name).success) return { ok: false, message: 'There is no such skill.' };
        const all = await load();
        const entry = all.get(name);
        if (entry === undefined) return { ok: false, message: 'There is no such skill.' };
        if (entry.state === 'revoked') return { ok: false, message: 'This skill was withdrawn and cannot be approved. Remove it.' };
        const dirty = await verify(entry);
        const seen = shown.get(name);
        if (seen === undefined || seen !== entry.hash) {
          if (dirty) {
            await save();
            emit();
          }
          // Approval is for exactly what the review screen showed, so a file that changed in between is not approved unseen.
          return { ok: false, message: seen === undefined ? 'Open the skill and read it before approving it.' : 'The skill changed after you opened it. Read it again before approving it.' };
        }
        if (entry.where === 'quarantine') {
          const from = folderOf('quarantine', name);
          const to = folderOf('installed', name);
          await mkdir(join(root, 'installed'), { recursive: true });
          await rm(to, { recursive: true, force: true });
          await renameWithRetry(from, to);
          entry.where = 'installed';
          // The move must not have changed anything; if it did, nothing is pinned.
          const moved = await contentHash(to);
          if (moved !== seen) {
            entry.hash = moved;
            entry.state = 'quarantined';
            shown.delete(name);
            await save();
            emit();
            return { ok: false, message: 'The skill changed while it was being approved. Read it again.' };
          }
        }
        entry.pinnedHash = seen;
        entry.state = 'reviewed';
        entry.reviewedAt = deps.now().toISOString();
        shown.delete(name);
        await save();
        audit('approve', 'reviewed', name, `pinned ${seen.slice(0, 16)}`);
        emit();
        return { ok: true };
      }),

    block: (name) =>
      serial(async () => {
        const entry = (await load()).get(name);
        if (entry === undefined || entry.state === 'revoked') return;
        entry.state = 'blocked';
        shown.delete(name);
        await save();
        audit('block', 'blocked', name);
        emit();
      }),

    remove: (name) =>
      serial(async () => {
        // A name that is not a skill's name names no folder of ours: nothing is deleted for it, whatever it looks like.
        if (!SkillName.safeParse(name).success) return;
        const all = await load();
        await removeFolders(name);
        shown.delete(name);
        if (all.delete(name)) {
          await save();
          audit('remove', 'ok', name);
          emit();
        }
      }),

    rescan: () =>
      serial(async () => {
        const all = await load();
        const revoked = await loadRevoked();
        let dirty = false;
        for (const entry of all.values()) {
          if (await verify(entry)) dirty = true;
          if (entry.state !== 'revoked' && (revoked.names.has(entry.name) || revoked.hashes.has(entry.hash) || (entry.pinnedHash !== undefined && revoked.hashes.has(entry.pinnedHash)))) {
            entry.state = 'revoked';
            dirty = true;
            audit('revoke', 'revoked', entry.name, 'Named on the list of withdrawn skills.');
          }
        }
        if (dirty) {
          await save();
          emit();
        }
        const every = deps.rescanEveryMs ?? DAY_MS;
        if (timer === null && every > 0) {
          timer = setInterval(() => void store.rescan().catch((err: unknown) => deps.log('skills could not be checked', err)), every);
          // The check must never be what keeps the app running.
          timer.unref?.();
        }
      }),

    propose: (botId, name, body) =>
      serial(async (): Promise<SkillInstallResult> => {
        if (!SkillName.safeParse(name).success) return { ok: false, message: 'The name may only hold lower-case letters, digits and hyphens.', findings: [] };
        if (typeof body !== 'string' || body.trim() === '' || body.length > SKILL_BODY_MAX_CHARS) return { ok: false, message: 'The text of the skill is empty or too long.', findings: [] };
        const parsed = parseSkillFile(body);
        if (!parsed.ok) return { ok: false, message: `The suggestion is not a skill. ${parsed.message}`, findings: [] };
        if (parsed.skill.name !== name) return { ok: false, message: 'The name in the text is not the name of the suggestion.', findings: [] };
        const list = (await loadProposals()).filter((item) => !(item.botId === botId && item.name === name));
        // The oldest go first when a bot keeps suggesting; the owner's queue stays readable.
        while (list.length >= MAX_PROPOSALS) list.shift();
        const id = `p${randomBytes(9).toString('hex')}`;
        list.push({ id, name, botId: botId.slice(0, 64), createdAt: deps.now().toISOString(), body });
        await saveProposals(list);
        audit('propose', 'waiting', name, undefined, botId.slice(0, 64));
        emit();
        // No findings are returned: the bot is not given a way to learn what the check looks for.
        return { ok: true, name, message: 'The suggestion is waiting for the owner. Nothing was added.', findings: [] };
      }),

    proposals: () =>
      serial(async () => {
        const all = await load();
        const out: SkillProposal[] = [];
        for (const item of await loadProposals()) {
          const existing = all.get(item.name);
          const diff = existing === undefined ? '' : lineDiff(await readSkillFile(existing), item.body);
          out.push({ id: item.id, name: item.name, botId: item.botId, createdAt: item.createdAt, diff, body: item.body });
        }
        return out;
      }),

    applyProposal: (id) =>
      serial(async (): Promise<SkillInstallResult> => {
        const list = await loadProposals();
        const proposal = list.find((item) => item.id === id);
        if (proposal === undefined) return { ok: false, message: 'That suggestion is no longer there.', findings: [] };
        const all = await load();
        const existing = all.get(proposal.name);
        const stageRoot = join(root, `.applying-${randomBytes(8).toString('hex')}`);
        const stage = join(stageRoot, proposal.name);
        try {
          // A suggestion replaces the text of a skill, not its other files: those are carried over as they are.
          if (existing !== undefined && (await exists(folderOf(existing.where, existing.name)))) await copyTree(folderOf(existing.where, existing.name), stage);
          else await mkdir(stage, { recursive: true });
          await writeFile(join(stage, SKILL_FILE), proposal.body, { mode: 0o600 });
          // The same path as a skill from anywhere else: copied, checked, and kept apart until the owner approves it.
          const result = await install(stage, 'proposal', `Suggested by the bot "${proposal.botId}"`);
          if (result.ok) await saveProposals(list.filter((item) => item.id !== id));
          return result;
        } catch (err) {
          deps.log('skills: a suggestion could not be applied', err);
          return { ok: false, message: 'The suggestion could not be applied.', findings: [] };
        } finally {
          await rm(stageRoot, { recursive: true, force: true });
        }
      }),

    rejectProposal: (id) =>
      serial(async () => {
        const list = await loadProposals();
        const kept = list.filter((item) => item.id !== id);
        if (kept.length === list.length) return;
        await saveProposals(kept);
        audit('reject-proposal', 'ok', list.find((item) => item.id === id)?.name ?? '');
        emit();
      }),

    onChanged: (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },

    revoke: (name) =>
      serial(async () => {
        const entry = (await load()).get(name);
        if (entry === undefined || entry.state === 'revoked') return;
        entry.state = 'revoked';
        shown.delete(name);
        await save();
        audit('revoke', 'revoked', name);
        emit();
      }),

    setExpiry: (name, expiresAt) =>
      serial(async () => {
        const entry = (await load()).get(name);
        if (entry === undefined) return false;
        if (expiresAt === null) delete entry.expiresAt;
        else {
          const at = Date.parse(expiresAt);
          if (Number.isNaN(at)) return false;
          entry.expiresAt = new Date(at).toISOString();
        }
        await save();
        audit('expiry', 'ok', name, entry.expiresAt ?? 'none');
        emit();
        return true;
      }),

    dispose: () => {
      if (timer !== null) clearInterval(timer);
      timer = null;
    },
  };
  return store;
}
