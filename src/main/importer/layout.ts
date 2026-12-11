import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { IMPORT_NEVER, IMPORT_SECRET_ALLOWLIST } from '../../shared/importer';
import type { ImportItem, ImportItemKind, ImportSourceKind } from '../../shared/importer';

/**
 * Reading another assistant app's folder: what is in it, by kind.
 *
 * IMPORTANT, AND SAID IN THE APP TOO: the layouts below are taken from the
 * research notes' reading of Hermes's README and documentation (persona in
 * `SOUL.md`, memory in `MEMORY.md` and `USER.md`, workspace instructions in
 * `AGENTS.md`, skills as folders holding a `SKILL.md`, keys in a `.env`
 * file) and of what Hermes's own importer says it takes from OpenClaw. They
 * were never checked against a real Hermes home or a real OpenClaw folder.
 * So nothing here depends on one exact layout: the folder is walked and
 * each file is recognised by its name wherever it lies, and whatever is not
 * recognised is listed as left behind rather than guessed at.
 *
 * Everything in the folder is untrusted. This module only reads: it never
 * writes, never follows a link and never runs anything. A secret's value is
 * read in exactly one place, `readEnvValue`, at the moment the owner's
 * ticked import is carried out; the preview holds names only.
 */

export const IMPORT_MAX_DEPTH = 6;
export const IMPORT_MAX_ENTRIES = 4000;
/** A file larger than this is listed and never read. */
export const IMPORT_MAX_READ_BYTES = 1024 * 1024;
/** Left-behind files listed one by one; the rest are counted in one line. */
export const IMPORT_MAX_LEFT_BEHIND = 60;
const EXCERPT_CHARS = 400;
const MAX_SKILL_FILES = 200;

/** What main keeps about an item beyond what the page is shown. */
export interface HeldItem {
  item: ImportItem;
  /** Absolute path of the file or (for a skill) the folder. Absent for items that are only information. */
  abs?: string;
  /** SHA-256 of the file as previewed, so a file that changed before the import is not brought over unseen. */
  sha256?: string;
  /** For memory: where it goes in the bot's memory. */
  memoryPath?: string;
  /** For a secret: its name in the file. */
  secretName?: string;
}

export interface FolderScan {
  items: HeldItem[];
  /** The walk stopped at a cap: there is more in the folder than was looked at. */
  truncated: boolean;
}

interface Entry {
  rel: string;
  abs: string;
  size: number;
  depth: number;
}

const idOf = (kind: ImportItemKind, rel: string): string => `${kind}-${createHash('sha256').update(rel, 'utf8').digest('hex').slice(0, 12)}`;
const sizeWords = (bytes: number): string => (bytes < 1024 ? `${bytes} bytes` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`);

const ENV_FILE = /^(\.env(\..+)?|.+\.env)$/i;
const ENV_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]{0,127})\s*=(.*)$/;
/** Files that hold another app's sign-in, by name. They are named in the preview and never opened. */
const SIGN_IN_FILE = /(^|[._-])(oauth|auth|credentials?|tokens?|session)([._-].*)?\.json$/i;
const ALLOWLIST_FILE = /(allow[-_]?list|approved[-_]?commands|exec[-_]?approvals)/i;
const CONFIG_FILE = /^(config|settings|gateway|openclaw|hermes)\.(ya?ml|json|toml)$/i;
const DAILY_NOTE = /^\d{4}-\d{2}-\d{2}\.md$/;
/** Channel names looked for in a settings file. Only the name is taken: no token, no id, no address. */
const CHANNELS: readonly [RegExp, string][] = [
  [/\btelegram\b/i, 'Telegram'],
  [/\bdiscord\b/i, 'Discord'],
  [/\bslack\b/i, 'Slack'],
  [/\bwhatsapp\b/i, 'WhatsApp'],
  [/\bsignal\b/i, 'Signal'],
  [/\bmatrix\b/i, 'Matrix'],
  [/\bimessage\b/i, 'iMessage'],
  [/\b(ms)?teams\b/i, 'Microsoft Teams'],
  [/\bemail\b/i, 'Email'],
  [/\bsms\b/i, 'SMS'],
];

/** Where an allowlisted secret would go here, in words, or null when this app has no use for it yet. */
export const SECRET_HOMES: Readonly<Record<string, { kind: 'telegram' } | { kind: 'provider'; preset: string; label: string } | null>> = {
  TELEGRAM_BOT_TOKEN: { kind: 'telegram' },
  OPENROUTER_API_KEY: { kind: 'provider', preset: 'openrouter', label: 'OpenRouter' },
  OPENAI_API_KEY: { kind: 'provider', preset: 'openai', label: 'OpenAI' },
  ANTHROPIC_API_KEY: { kind: 'provider', preset: 'anthropic', label: 'Anthropic' },
  ELEVENLABS_API_KEY: null,
};

/** The names a `.env`-style text assigns. Values are not kept, not returned and not looked at. */
export function envNames(text: string): string[] {
  const names: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trimStart().startsWith('#')) continue;
    const name = ENV_LINE.exec(line)?.[1];
    if (name !== undefined && !names.includes(name)) names.push(name);
  }
  return names;
}

/**
 * The value a `.env`-style file gives one name, or null. The one place a
 * secret's value is read. The caller hands it straight to the vault and
 * keeps no copy.
 */
export async function readEnvValue(file: string, name: string): Promise<string | null> {
  const info = await lstat(file).catch(() => null);
  if (info === null || !info.isFile() || info.size > IMPORT_MAX_READ_BYTES) return null;
  const text = await readFile(file, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    if (line.trimStart().startsWith('#')) continue;
    const match = ENV_LINE.exec(line);
    if (match === null || match[1] !== name) continue;
    let value = (match[2] ?? '').trim();
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.length >= 2 && value.endsWith(quote)) value = value.slice(1, -1);
    // Unquoted: a comment may follow after a space.
    else value = value.replace(/\s+#.*$/, '');
    return value === '' ? null : value;
  }
  return null;
}

async function readSmall(entry: Entry): Promise<{ text: string; sha256: string } | null> {
  if (entry.size > IMPORT_MAX_READ_BYTES) return null;
  try {
    const bytes = await readFile(entry.abs);
    return { text: bytes.toString('utf8'), sha256: createHash('sha256').update(bytes).digest('hex') };
  } catch {
    return null;
  }
}

/** The start of a text, for the owner to recognise it by. One paragraph of plain text, bounded. */
function excerpt(text: string): string {
  const flat = text.replace(/\r\n?/g, '\n').trim();
  return flat.length > EXCERPT_CHARS ? `${flat.slice(0, EXCERPT_CHARS).trimEnd()}…` : flat;
}

const lineCount = (text: string): number => (text === '' ? 0 : text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n').length);

/** The files of one skill folder, for hashing and copying: ordinary files only, no links, bounded. */
export async function skillFiles(folder: string): Promise<{ rel: string; abs: string; size: number }[] | null> {
  const out: { rel: string; abs: string; size: number }[] = [];
  const visit = async (dir: string, rel: string, depth: number): Promise<boolean> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const abs = join(dir, entry.name);
      const next = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (depth >= 4 || !(await visit(abs, next, depth + 1))) return false;
      } else if (entry.isFile()) {
        const info = await lstat(abs).catch(() => null);
        if (info === null) continue;
        if (out.length >= MAX_SKILL_FILES) return false;
        out.push({ rel: next, abs, size: info.size });
      }
    }
    return true;
  };
  return (await visit(folder, '', 0)) ? out : null;
}

/** One hash over a skill folder's file names and contents, so the same skill is recognised wherever it is found. */
export async function skillDigest(folder: string): Promise<{ sha256: string; bytes: number; files: number } | null> {
  const files = await skillFiles(folder);
  if (files === null) return null;
  const hash = createHash('sha256');
  let bytes = 0;
  for (const file of files) {
    if (file.size > IMPORT_MAX_READ_BYTES) return null;
    const content = await readFile(file.abs).catch(() => null);
    if (content === null) return null;
    hash.update(`${file.rel}\n${content.length}\n`, 'utf8').update(content);
    bytes += content.length;
  }
  return { sha256: hash.digest('hex'), bytes, files: files.length };
}

/**
 * Walks the folder and says what is in it, one item per thing. Nothing is
 * changed. Depth and count are capped, links are never followed, and a
 * file over 1 MB is listed without being read.
 */
export async function scanFolder(root: string, kind: ImportSourceKind): Promise<FolderScan> {
  const files: Entry[] = [];
  const skillDirs: Entry[] = [];
  let seen = 0;
  let truncated = false;

  const visit = async (dir: string, rel: string, depth: number): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    // A folder that holds a SKILL.md is one skill. Its files are not listed one by one.
    if (rel !== '' && entries.some((entry) => entry.isFile() && entry.name === 'SKILL.md')) {
      skillDirs.push({ rel, abs: dir, size: 0, depth });
      return;
    }
    for (const entry of entries) {
      if (seen >= IMPORT_MAX_ENTRIES) {
        truncated = true;
        return;
      }
      seen += 1;
      // A link is not followed and is not a file: where it leads is not part of this folder.
      if (entry.isSymbolicLink()) continue;
      const abs = join(dir, entry.name);
      const next = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (depth >= IMPORT_MAX_DEPTH) truncated = true;
        else await visit(abs, next, depth + 1);
      } else if (entry.isFile()) {
        const info = await lstat(abs).catch(() => null);
        if (info !== null) files.push({ rel: next, abs, size: info.size, depth });
      }
    }
  };
  await visit(root, '', 0);

  const source = kind === 'hermes' ? 'Hermes' : 'OpenClaw';
  const items: HeldItem[] = [];
  const taken = new Set<string>();
  const leftBehind = (entry: Entry, why: string): HeldItem => ({ item: { id: idOf('left-behind', entry.rel), kind: 'left-behind', name: entry.rel, detail: why, bytes: entry.size, importable: false, defaultOn: false } });

  /** The shallowest file of a name is the one that counts; a second one further down is left behind and said to be. */
  const shallowest = (name: string): Entry | undefined => files.filter((entry) => basename(entry.rel) === name).sort((a, b) => a.depth - b.depth || a.rel.localeCompare(b.rel))[0];

  const textItem = async (entry: Entry, itemKind: 'persona' | 'memory' | 'instructions', detail: string, extra: Partial<HeldItem> = {}): Promise<void> => {
    taken.add(entry.rel);
    const read = await readSmall(entry);
    if (read === null) {
      items.push({ item: { id: idOf(itemKind, entry.rel), kind: itemKind, name: entry.rel, detail, bytes: entry.size, importable: false, defaultOn: false, note: `Not read: this file is larger than ${sizeWords(IMPORT_MAX_READ_BYTES)} or could not be opened.` } });
      return;
    }
    const empty = read.text.trim() === '';
    items.push({
      item: {
        id: idOf(itemKind, entry.rel),
        kind: itemKind,
        name: entry.rel,
        detail: `${detail} ${lineCount(read.text)} ${lineCount(read.text) === 1 ? 'line' : 'lines'}.`,
        bytes: entry.size,
        importable: !empty,
        defaultOn: !empty,
        ...(empty ? { note: 'This file is empty.' } : { note: excerpt(read.text) }),
      },
      abs: entry.abs,
      sha256: read.sha256,
      ...extra,
    });
  };

  const persona = shallowest('SOUL.md');
  if (persona !== undefined) await textItem(persona, 'persona', `How the ${source} assistant was told to behave. It becomes the instructions of a new bot here.`);
  for (const [name, what] of [
    ['MEMORY.md', 'What the assistant had noted down.'],
    ['USER.md', 'What the assistant had noted about you.'],
  ] as const) {
    const entry = shallowest(name);
    if (entry !== undefined) await textItem(entry, 'memory', `${what} It goes into the new bot's own memory.`, { memoryPath: name });
  }
  for (const entry of files) {
    const parts = entry.rel.split('/');
    const name = parts[parts.length - 1] ?? '';
    if (parts.length >= 2 && parts[parts.length - 2] === 'memory' && DAILY_NOTE.test(name)) {
      await textItem(entry, 'memory', "A day's notes. It goes into the new bot's own memory as that day's log.", { memoryPath: `daily/${name}` });
    }
  }
  const instructions = shallowest('AGENTS.md');
  if (instructions !== undefined) await textItem(instructions, 'instructions', "Instructions for working in a folder. It is put in the new bot's own folder as AGENTS.md.");

  for (const dir of skillDirs) {
    const digest = await skillDigest(dir.abs);
    const name = basename(dir.rel);
    items.push(
      digest === null
        ? { item: { id: idOf('skill', dir.rel), kind: 'skill', name, detail: `A skill folder (${dir.rel}).`, bytes: 0, importable: false, defaultOn: false, note: 'Not read: it holds too many files, a file that is too large, or one that could not be opened.' } }
        : {
            item: {
              id: idOf('skill', dir.rel),
              kind: 'skill',
              name,
              detail: `A skill folder (${dir.rel}), ${digest.files} ${digest.files === 1 ? 'file' : 'files'}.`,
              bytes: digest.bytes,
              importable: true,
              defaultOn: true,
              note: 'It is brought over switched off. It has to be looked at and approved under Skills before any bot can use it, and nothing in it is run by the import.',
            },
            abs: dir.abs,
            sha256: digest.sha256,
          },
    );
  }

  const secretNames = new Set<string>();
  for (const entry of files) {
    const name = basename(entry.rel);
    if (taken.has(entry.rel)) continue;

    if (ENV_FILE.test(name)) {
      taken.add(entry.rel);
      const read = await readSmall(entry);
      if (read === null) {
        items.push(leftBehind(entry, 'A settings file that is too large to read. Nothing is taken from it.'));
        continue;
      }
      // Only the names are taken from the text here. The text itself is dropped when this block ends.
      for (const secret of envNames(read.text)) {
        if (secretNames.has(secret)) continue;
        secretNames.add(secret);
        const never = IMPORT_NEVER.some((pattern) => pattern.test(secret));
        const listed = IMPORT_SECRET_ALLOWLIST.includes(secret);
        const home = SECRET_HOMES[secret] ?? null;
        const importable = listed && !never && home !== null;
        items.push({
          item: {
            id: `secret-${secret.toLowerCase()}`,
            kind: 'secret',
            name: secret,
            detail: never
              ? `A sign-in for another company's own app, named in ${entry.rel}.`
              : importable
                ? `A key named in ${entry.rel}. Only its name is shown here.`
                : `A value named in ${entry.rel}. Only its name is shown here.`,
            bytes: 0,
            importable,
            defaultOn: false,
            note: never
              ? 'Never brought over. Sign-ins like this were issued to that app, for that app, and its maker does not allow other apps to use them.'
              : importable
                ? home?.kind === 'telegram'
                  ? 'If you tick it, it goes straight into the app’s safe as your Telegram bot’s token. You still switch Telegram on yourself under Messaging.'
                  : `If you tick it, it goes straight into the app’s safe as the key for ${home?.kind === 'provider' ? home.label : 'that service'}.`
                : listed
                  ? 'Not brought over: this app has nothing that uses this key yet.'
                  : 'Not brought over: only a short list of well-known keys can be, and this is not one of them.',
          },
          ...(importable ? { abs: entry.abs, secretName: secret } : {}),
        });
      }
      continue;
    }

    if (SIGN_IN_FILE.test(name)) {
      taken.add(entry.rel);
      items.push({ item: { id: idOf('secret', entry.rel), kind: 'secret', name: entry.rel, detail: 'A file that holds a sign-in for another app. It was not opened.', bytes: entry.size, importable: false, defaultOn: false, note: 'Never brought over. Sign-in files belong to the app they were made for.' } });
      continue;
    }

    if (ALLOWLIST_FILE.test(name)) {
      taken.add(entry.rel);
      const read = await readSmall(entry);
      const entriesIn = read === null ? null : allowlistEntries(read.text);
      items.push({
        item: {
          id: idOf('allowlist', entry.rel),
          kind: 'allowlist',
          name: entry.rel,
          detail: entriesIn === null ? 'A list of commands the other app ran without asking.' : `A list of ${entriesIn.count} ${entriesIn.count === 1 ? 'command' : 'commands'} the other app ran without asking.`,
          bytes: entry.size,
          importable: false,
          defaultOn: false,
          note: `Shown for your information only. Nothing on it is allowed here: this app asks by its own rules, and you decide what a bot may run under Approvals.${entriesIn !== null && entriesIn.shown.length > 0 ? ` It lists: ${entriesIn.shown.join(' · ')}${entriesIn.count > entriesIn.shown.length ? ' · …' : ''}` : ''}`,
        },
      });
      continue;
    }

    if (CONFIG_FILE.test(name)) {
      const read = await readSmall(entry);
      const channels = read === null ? [] : CHANNELS.filter(([pattern]) => pattern.test(read.text)).map(([, label]) => label);
      if (channels.length > 0) {
        taken.add(entry.rel);
        items.push({
          item: {
            id: idOf('messaging', entry.rel),
            kind: 'messaging',
            name: entry.rel,
            detail: `Messaging was set up for: ${channels.join(', ')}.`,
            bytes: entry.size,
            importable: false,
            defaultOn: false,
            note: 'Only the names of the channels are read, so you know what to connect again under Messaging. No token, address or chat is copied.',
          },
        });
        continue;
      }
    }
  }

  // Everything else stays where it is, and the owner is told what that is.
  const rest = files.filter((entry) => !taken.has(entry.rel));
  for (const entry of rest.slice(0, IMPORT_MAX_LEFT_BEHIND)) {
    items.push(leftBehind(entry, basename(entry.rel) === 'SOUL.md' || basename(entry.rel) === 'MEMORY.md' || basename(entry.rel) === 'USER.md' || basename(entry.rel) === 'AGENTS.md' ? 'A second file of this name, further down. Only the first one is offered.' : 'Not something this app brings over (a log, a cache, a database or a file it does not know).'));
  }
  if (rest.length > IMPORT_MAX_LEFT_BEHIND) {
    const more = rest.slice(IMPORT_MAX_LEFT_BEHIND);
    items.push({ item: { id: 'left-behind-more', kind: 'left-behind', name: `${more.length} more ${more.length === 1 ? 'file' : 'files'}`, detail: 'Not listed one by one. None of them is brought over.', bytes: more.reduce((sum, entry) => sum + entry.size, 0), importable: false, defaultOn: false } });
  }
  if (truncated) {
    items.push({ item: { id: 'left-behind-unseen', kind: 'left-behind', name: 'More files than were looked at', detail: 'This folder is very large or very deep, so not all of it was looked at. What was not looked at is not brought over.', bytes: 0, importable: false, defaultOn: false } });
  }
  return { items, truncated };
}

/** The entries of a command allowlist, as text to show: lines of a text file, or the strings of a JSON list. Bounded. */
function allowlistEntries(text: string): { count: number; shown: string[] } {
  let entries: string[] = [];
  try {
    const parsed: unknown = JSON.parse(text);
    const collect = (value: unknown, depth: number): void => {
      if (depth > 4 || entries.length > 500) return;
      if (typeof value === 'string') entries.push(value);
      else if (Array.isArray(value)) for (const inner of value) collect(inner, depth + 1);
      else if (value !== null && typeof value === 'object') for (const inner of Object.values(value)) collect(inner, depth + 1);
    };
    collect(parsed, 0);
  } catch {
    entries = text
      .split(/\r?\n/)
      .map((line) => line.replace(/^\s*[-*]\s*/, '').trim())
      .filter((line) => line !== '' && !line.startsWith('#'));
  }
  const clean = entries.map((entry) => entry.replace(/\s+/g, ' ').trim()).filter((entry) => entry !== '');
  return { count: clean.length, shown: clean.slice(0, 12).map((entry) => (entry.length > 60 ? `${entry.slice(0, 60)}…` : entry)) };
}
