import { createHash, randomBytes } from 'node:crypto';
import { copyFile, lstat, mkdir, readdir, readFile, realpath, rm, rmdir, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import type { BotDefinition } from '../../shared/bots';
import { MAX_REVIEW_DECISIONS, MAX_REVIEW_DIFF_CHARS, WORKTREE_DIRNAME, WORKTREE_ID_PATTERN } from '../../shared/review';
import type { ReviewApplyReport, ReviewAvailability, ReviewDecision, ReviewDetail, ReviewFile, ReviewSummary, WorkspaceMode } from '../../shared/review';
import type { RunKind } from '../../shared/runs';
import type { SandboxPolicy } from '../../shared/sandbox';
import type { Settings } from '../../shared/settings';
import type { Log } from '../contracts';
import type { GitRunner, HostProgramResult } from '../sandbox/hostProgram';
import type { RevisionStore } from '../workspace/revisions';
import { confineToFolder, firstReasonLine, isArtefactPath, pieceStats, splitPatch, worktreeIdFor } from './patchFile';
import { renameWithRetry, writeFileAtomic } from '../fsRetry';

/**
 * Review worktrees (requirement S3, ledger row P-380). A bot whose `review`
 * is 'worktree' writes into `<workspace>/.git/waivebot-worktrees/<id>`,
 * seeded from the folder as it is (uncommitted changes included); what it
 * changed lands in the owner's folder only file by file, when the owner
 * accepts it.
 *
 * Ported from the earlier project's worktree module, with its
 * lessons kept:
 *
 * - A copy that cannot be made is a refusal, never a quiet fall back to the
 *   real folder: that fall back is the one thing this exists to prevent.
 * - The copy is seeded from the folder as it stands, not from the last
 *   commit; a bot handed a clean checkout would edit files that no longer
 *   look like that. The seed is built in a temporary index, so what the
 *   owner has staged is left exactly as it was.
 * - Everything is measured from the seed tree to the copy's tree now, not
 *   with `git status`, which would call every change the owner already had
 *   the bot's.
 * - Landing is plain `git apply`: no `--index` (the owner's staged changes
 *   stay theirs) and no `--3way` (a change that no longer fits fails whole
 *   and leaves no conflict markers). The whole patch is tried first, then
 *   file by file, so one file that collides is reported by name and does
 *   not take the others down with it.
 * - One landing at a time per folder.
 *
 * What differs here: the owner decides per file, on a page; the patch is
 * kept and applied as bytes; a repository whose own settings would make git
 * start a program is refused; and the copy stays until the owner has
 * decided, so it is the owner's answer and not the end of the turn that
 * removes it.
 *
 * Everything in a diff is text a bot wrote. It is stored, shown and applied
 * as data; nothing in it is read as an instruction and nothing in it can
 * accept a file. Only `decide`, reached from the app's own window, can.
 */
export interface WorktreeServiceDeps {
  /** `<userData>/reviews`: one JSON file per review and an index. */
  dir: string;
  /** git, started with the hardening in sandbox/hostProgram.ts. Resolves null when git was not found on this computer. */
  git(): Promise<GitRunner | null>;
  settings(): Settings;
  /** A bot's rules as main resolved them; with `worktreeId`, moved onto that worktree. The host never builds a policy. */
  policy(botId: string, opts?: { worktreeId?: string }): Promise<SandboxPolicy | null>;
  /** The undo store of a workspace, so that accepted files can be taken back like any other change. */
  revisions(stateDir: string, workspaceRoot: string): RevisionStore;
  audit(entry: { botId?: string; action: string; status: string; resource?: string; detail?: string }): void;
  /** The list of waiting reviews changed. */
  onChanged(): void;
  /** Test builds only: the age after which an abandoned worktree is cleared away. */
  staleMs?: number;
  now(): Date;
  log: Log;
}

export interface WorktreeTurn {
  bot: BotDefinition;
  sessionId: string;
  taskId: string;
  runKind: RunKind;
  /** The owner's folder, as the bot's ordinary policy names it. */
  workspaceRoot: string;
  /** One line for the review's title: what the owner asked for. */
  title: string;
}

export interface WorktreeService {
  available(): Promise<ReviewAvailability>;
  /**
   * Where this turn's writes go. 'direct' for a bot that is not reviewed.
   * For a reviewed bot: the session's worktree, made or reused; or
   * 'refused' with the reason in plain words when none can be made.
   */
  modeFor(turn: WorktreeTurn): Promise<WorkspaceMode>;
  /** A turn ended: what it changed is read from the worktree and the review is brought up to date. Never rejects. */
  turnEnded(input: { sessionId: string; botId: string; taskId: string }): Promise<void>;
  /**
   * Something other than a turn changed files (the chat's own Undo): every waiting review whose
   * conversation is idle is read again from its copy, so that it never offers a change that is no longer
   * there. Never rejects.
   */
  recheck(): Promise<void>;
  /** The copy a conversation's bot is writing in, when it has one. For showing its files; never for writing. */
  copyFor(sessionId: string): Promise<{ botId: string; path: string } | null>;
  /** Waiting reviews, newest first. */
  list(): Promise<ReviewSummary[]>;
  read(id: string): Promise<ReviewDetail | null>;
  /** Applies the accepted files to the owner's folder (whole patch, then file by file) and reports what was skipped and why. */
  decide(id: string, decisions: ReviewDecision[]): Promise<ReviewApplyReport>;
  /** Removes the review and its worktree. The owner's folder is not touched. */
  discard(id: string): Promise<void>;
  /**
   * Whether a review copy could be made of this folder right now, with the reason in plain words when not.
   * For the switch on a bot's page, so that it is not turned on for a folder it can never work in.
   */
  folderStatus(workspaceRoot: string): Promise<{ ok: true } | { ok: false; reason: string }>;
  shutdown(): Promise<void>;
}


// ---------------------------------------------------------------------------
// Constants and copy
// ---------------------------------------------------------------------------

/** Folders of installed packages, linked into the copy from the real folder when git ignores them. Never part of a review. */
export const DEPENDENCY_DIRS: readonly string[] = ['node_modules', '.venv', 'venv'];

/** A copy older than this that holds no waiting review is what a stopped app left behind. */
export const WORKTREE_STALE_MS = 24 * 3600 * 1000;

/** Above this the patch is not kept: a review of that size is not something a person reads file by file. */
const MAX_PATCH_BYTES = 256 * 1024 * 1024;
/** All the diff text of one review that is kept for showing. Applying always uses the whole patch. */
const MAX_REVIEW_SHOWN_CHARS = 4_000_000;
const SEED_REF_PREFIX = 'refs/waivebot/reviews/';
const MAX_INDEX_ENTRIES = 5000;

/** Said in the conversation, so it ends with what the owner can do about it. */
const ONLY_READ = 'so its changes cannot be reviewed and it can only read for now. To let it write again, switch off "Review its changes first" for this bot on the Bots page, or turn its folder into a Git project.';
export const REVIEW_TEXTS = {
  noGit: 'Reviewing changes is not available on this computer because Git was not found. Everything else works without it.',
  refusedNoGit: `Git was not found on this computer, ${ONLY_READ}`,
  notARepo: `This bot's folder is not a Git project, ${ONLY_READ}`,
  notTheTop: `This bot's folder is inside a Git project but is not its top folder, ${ONLY_READ}`,
  linkedCopy: `This bot's folder is a linked copy of a Git project and not the project itself, ${ONLY_READ}`,
  noCommit: `This bot's Git project has no saved version (commit) yet, ${ONLY_READ}`,
  unsafeConfig: (keys: readonly string[]): string => `This bot's Git project has settings of its own that start other programs (${keys.slice(0, 3).join(', ')}), ${ONLY_READ}`,
  configUnreadable: `The settings of this bot's Git project could not be checked, ${ONLY_READ}`,
  earlierWaiting: 'This conversation still has changes waiting for your review that can no longer be added to. Accept or reject them under "Changes to review", then ask again; the bot can only read for now.',
  failed: 'A separate copy of this bot\'s folder could not be made, so it can only read this time. Nothing was changed.',
  gone: 'This review is no longer there.',
  notInReview: 'This file is not part of the review.',
  busy: 'The bot is still working in this conversation. Try again when it has finished.',
  folderChanged: 'This bot\'s folder is no longer the one these changes were made for, so nothing was written.',
  link: 'This is a link to another place or another project, which a review cannot bring over.',
  oddName: 'The name of this file could not be read exactly, so it cannot be brought over.',
  patchMismatch: 'The saved changes do not match the list of files, so nothing was written.',
  noUndo: 'The file could not be kept for undo, so it was left as it is.',
  unreadable: 'This change could not be read, so it cannot be brought over. You can reject it, or ask the bot to make the change again.',
  changedSince: 'This file changed after the review was shown, so nothing was written for it. Look at it again, then accept it.',
  noLongerThere: 'This change is no longer in the bot\'s copy (it was undone), so nothing was written.',
} as const;

/**
 * The same findings as the refusals above, for the switch on a bot's page:
 * what is wrong with the folder, without the "it can only read" that only
 * holds once the switch is on.
 */
/** Files larger than this are not read for the line-ending comparison; for them any difference counts as a change. */
const MAX_TEXT_SHA_BYTES = 16 * 1024 * 1024;

/**
 * A fingerprint of a file's content that is the same whichever line endings it is saved with: every CR LF
 * counts as LF. Used only to answer "is this still the file the owner looked at?" when the saved changes
 * themselves differ: on Windows an editor, a sync client or git may rewrite a file's line endings without
 * changing a word of it, and that must not turn an accepted change into "look at it again".
 */
export function lineEndingFreeSha(bytes: Uint8Array): string {
  const out = Buffer.allocUnsafe(bytes.length);
  let n = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i] as number;
    if (byte === 0x0d && bytes[i + 1] === 0x0a) continue;
    out[n] = byte;
    n += 1;
  }
  return createHash('sha256').update(out.subarray(0, n)).digest('hex');
}

/**
 * Whether a file listed in a review is, at the moment of applying, no longer the one that was shown.
 * `before` is what the owner looked at, `now` what the copy holds. The saved change is compared first; when
 * it differs, the file still counts as the same if its content, line endings aside, is known for both and equal.
 */
export function changedSinceShown(before: { sha: string; textSha?: string | undefined }, now: { sha: string; textSha?: string | undefined } | undefined): boolean {
  if (now === undefined) return true;
  if (now.sha === before.sha) return false;
  return !(before.textSha !== undefined && now.textSha !== undefined && before.textSha === now.textSha);
}

export const REVIEW_FOLDER_REASONS = {
  noGit: 'Git was not found on this computer.',
  notARepo: 'This bot\'s folder is not set up for reviewing changes: it needs a version history made with Git (a "Git project").',
  notTheTop: 'This bot\'s folder is inside a Git project but is not its top folder. Reviews need the top folder.',
  linkedCopy: 'This bot\'s folder is a linked copy of a Git project and not the project itself, which reviews cannot use.',
  noCommit: 'This bot\'s Git project has no saved version (commit) yet. Reviews need at least one.',
  unsafeConfig: 'This bot\'s Git project has settings of its own that start other programs, so reviews are not used with it.',
  unknown: 'This bot\'s folder could not be checked.',
} as const;

function folderReason(refusal: string): string {
  if (refusal === REVIEW_TEXTS.notARepo) return REVIEW_FOLDER_REASONS.notARepo;
  if (refusal === REVIEW_TEXTS.notTheTop) return REVIEW_FOLDER_REASONS.notTheTop;
  if (refusal === REVIEW_TEXTS.linkedCopy) return REVIEW_FOLDER_REASONS.linkedCopy;
  if (refusal === REVIEW_TEXTS.noCommit) return REVIEW_FOLDER_REASONS.noCommit;
  if (refusal === REVIEW_TEXTS.configUnreadable) return REVIEW_FOLDER_REASONS.unknown;
  return REVIEW_FOLDER_REASONS.unsafeConfig;
}

// ---------------------------------------------------------------------------
// What is kept on disk
// ---------------------------------------------------------------------------

const StoredFile = z.object({
  path: z.string().min(1).max(4096),
  change: z.enum(['added', 'modified', 'deleted', 'renamed']),
  binary: z.boolean(),
  additions: z.number().int().min(0),
  deletions: z.number().int().min(0),
  diff: z.string(),
  diffTruncated: z.boolean(),
  state: z.enum(['pending', 'accepted', 'rejected', 'applied', 'skipped']),
  skipReason: z.string().max(500).optional(),
  /** Where this file's piece lies in the kept patch, in bytes. */
  offset: z.number().int().min(0),
  length: z.number().int().min(0),
  /** Hash of the piece, so that a later turn which did not touch the file keeps the owner's answer for it. */
  sha: z.string(),
  /** Hash of the file's content in the copy with line endings left out (text files that are still there, up to 16 MB): see lineEndingFreeSha. */
  textSha: z.string().optional(),
  /** A link or a nested project: listed so the owner knows, never applied. */
  unsupported: z.boolean().optional(),
  /** Accepted, but it no longer fitted the owner's file. The copy takes the owner's version of it before the bot works again. */
  collided: z.boolean().optional(),
});
type StoredFile = z.infer<typeof StoredFile>;

const StoredReview = z.object({
  v: z.literal(1),
  id: z.string().regex(WORKTREE_ID_PATTERN),
  botId: z.string().min(1),
  botName: z.string(),
  sessionId: z.string().min(1),
  title: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** The owner's folder, with every link followed. */
  folder: z.string().min(1),
  /** `<folder>/.git`. */
  gitDir: z.string().min(1),
  /** The copy. */
  path: z.string().min(1),
  /** The tree the bot was handed. */
  seed: z.string().regex(/^[0-9a-f]{40,64}$/),
  linked: z.array(z.string()),
  undoTaskId: z.string().optional(),
  files: z.array(StoredFile),
});
type StoredReview = z.infer<typeof StoredReview>;

const StoredIndex = z.object({ v: z.literal(1), landed: z.record(z.string(), z.number().int().min(0)) });

const done = (file: StoredFile): boolean => file.state === 'applied' || file.state === 'rejected';

function summaryOf(rec: StoredReview): ReviewSummary {
  return { id: rec.id, botId: rec.botId, botName: rec.botName, sessionId: rec.sessionId, title: rec.title, createdAt: rec.createdAt, updatedAt: rec.updatedAt, files: rec.files.length, pending: rec.files.filter((f) => !done(f)).length };
}

function publicFile(file: StoredFile): ReviewFile {
  return {
    path: file.path,
    change: file.change,
    binary: file.binary,
    additions: file.additions,
    deletions: file.deletions,
    diff: file.diff,
    diffTruncated: file.diffTruncated,
    state: file.state,
    ...(file.skipReason !== undefined ? { skipReason: file.skipReason } : {}),
  };
}

// ---------------------------------------------------------------------------
// git helpers
// ---------------------------------------------------------------------------

const succeeded = (result: HostProgramResult): boolean => result.exitCode === 0 && !result.truncated && !result.timedOut && !result.cancelled;

/**
 * Settings in a repository's own configuration that would make git start a
 * program, by the list this feature was specified with. The runner's own
 * list (`unsafeConfig`) is asked as well; either one naming a key refuses.
 * Hooks and the file-system monitor are switched off on every call anyway;
 * a project that sets them is still refused, because somebody set it up to
 * run code and the app should not guess what else they did.
 */
const PROGRAM_KEYS: readonly RegExp[] = [/^filter\./, /^diff\..*\.(command|textconv)$/, /^merge\..*\.driver$/, /^core\.(fsmonitor|sshcommand|hookspath|editor)$/, /^alias\./];

export function programConfigKeys(names: readonly string[]): string[] {
  const out = new Set<string>();
  for (const raw of names) {
    const name = raw.trim().toLowerCase();
    if (name !== '' && PROGRAM_KEYS.some((pattern) => pattern.test(name))) out.add(name);
  }
  return [...out].sort();
}

/** The keys that refuse this repository; empty when it is fine; null when its settings could not be read (which refuses too). */
async function configProblems(git: GitRunner, cwd: string, env: Record<string, string>): Promise<string[] | null> {
  const listed = await git.run(['config', '--local', '--includes', '--list', '--name-only', '-z'], { cwd, env, timeoutMs: 15_000 });
  if (!succeeded(listed)) return null;
  const general = await git.unsafeConfig(cwd);
  if (general === null) return null;
  return [...new Set([...programConfigKeys(listed.stdout.split('\0')), ...general])].sort();
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

type Probe = { ok: true; folder: string; gitDir: string } | { ok: false; message: string };

interface RawEntry {
  oldMode: string;
  newMode: string;
  status: string;
  path: string;
}

/** `diff-tree --raw -z`: ":<old mode> <new mode> <old id> <new id> <status>" NUL "<path>" NUL, repeated. */
function parseRaw(stdout: string): RawEntry[] | null {
  const tokens = stdout.split('\0');
  if (tokens[tokens.length - 1] === '') tokens.pop();
  if (tokens.length % 2 !== 0) return null;
  const entries: RawEntry[] = [];
  for (let i = 0; i < tokens.length; i += 2) {
    const meta = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])\d*$/.exec(tokens[i] ?? '');
    const path = tokens[i + 1];
    if (meta === null || path === undefined || path === '') return null;
    entries.push({ oldMode: meta[1] ?? '', newMode: meta[2] ?? '', status: meta[3] ?? '', path });
  }
  return entries;
}

const LINK_MODES = new Set(['120000', '160000']);
/** git's words for a change that no longer fits the file it was made for. The page's `plainSkipReason` reads the same words. */
const COLLISION = /patch failed|patch does not apply|does not match index|while searching for|No such file or directory|does not exist in/i;

/**
 * Which bytes of the patch belong to which entry of the list. Normally one
 * piece each, in the same order. A change of kind (a file replaced by a
 * link, or the other way round; status `T`) is one entry in the list and
 * two pieces in the patch: the old thing deleted, then the new one created.
 * Null when the two cannot be matched up.
 */
export function groupPieces(entries: readonly { status: string }[], pieces: readonly { offset: number; length: number }[]): { offset: number; length: number }[] | null {
  const groups: { offset: number; length: number }[] = [];
  let cursor = 0;
  for (const entry of entries) {
    const first = pieces[cursor];
    if (first === undefined) return null;
    cursor++;
    let length = first.length;
    const second = pieces[cursor];
    if (entry.status === 'T' && second !== undefined && entries.length - groups.length - 1 < pieces.length - cursor) {
      length += second.length;
      cursor++;
    }
    groups.push({ offset: first.offset, length });
  }
  return cursor === pieces.length ? groups : null;
}

// ---------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------

/** lineEndingFreeSha of an ordinary file of bounded size; undefined for anything else, or when it cannot be read. */
async function textShaOf(file: string): Promise<string | undefined> {
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.size > MAX_TEXT_SHA_BYTES) return undefined;
    return lineEndingFreeSha(await readFile(file));
  } catch {
    return undefined;
  }
}

export function createWorktreeService(deps: WorktreeServiceDeps): WorktreeService {
  const { log } = deps;
  const staleMs = deps.staleMs ?? WORKTREE_STALE_MS;
  const records = new Map<string, StoredReview>();
  /** Conversations with a turn running in their copy right now. */
  const active = new Set<string>();
  /** Folders already swept by this process. */
  const swept = new Set<string>();
  const chains = new Map<string, Promise<unknown>>();
  let loaded: Promise<void> | null = null;
  let knownGit: { version: string } | null = null;

  /** One at a time per key. Used per conversation, and per folder for landings. */
  const withLock = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const before = chains.get(key) ?? Promise.resolve();
    const run = before.then(fn, fn);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    chains.set(key, settled);
    void settled.then(() => {
      if (chains.get(key) === settled) chains.delete(key);
    });
    return run;
  };

  const recordFile = (id: string): string => join(deps.dir, `${id}.json`);
  const patchFile = (id: string): string => join(deps.dir, `${id}.patch`);
  const tempFile = (id: string, kind: string): string => join(deps.dir, `${id}.${randomBytes(6).toString('hex')}.${kind}`);
  const indexFile = join(deps.dir, 'index.json');

  const writeJson = async (file: string, value: unknown): Promise<void> => {
    await mkdir(deps.dir, { recursive: true, mode: 0o700 });
    await writeFileAtomic(file, JSON.stringify(value), { mode: 0o600 });
  };

  const load = (): Promise<void> =>
    (loaded ??= (async () => {
      let names: string[];
      try {
        names = await readdir(deps.dir);
      } catch {
        return;
      }
      for (const name of names) {
        // Whatever a call that was cut short left behind.
        if (/\.(index|tmp|apply|piece|newpatch)$/.test(name) || name.endsWith('.index.lock')) {
          await rm(join(deps.dir, name), { force: true }).catch(() => undefined);
          continue;
        }
        if (!name.endsWith('.json') || name === 'index.json') continue;
        try {
          const parsed = StoredReview.safeParse(JSON.parse(await readFile(join(deps.dir, name), 'utf8')));
          if (parsed.success && `${parsed.data.id}.json` === name) records.set(parsed.data.id, parsed.data);
          else log(`a saved review could not be read and is left out: ${name}`);
        } catch (err) {
          log(`a saved review could not be read and is left out: ${name}`, err);
        }
      }
    })());

  const save = async (rec: StoredReview): Promise<void> => {
    records.set(rec.id, rec);
    await writeJson(recordFile(rec.id), rec);
  };

  const forget = async (id: string): Promise<void> => {
    records.delete(id);
    await rm(recordFile(id), { force: true }).catch(() => undefined);
    await rm(patchFile(id), { force: true }).catch(() => undefined);
  };

  const changed = (): void => {
    try {
      deps.onChanged();
    } catch (err) {
      log('the review list change could not be announced', err);
    }
  };

  const audit = (entry: Parameters<WorktreeServiceDeps['audit']>[0]): void => {
    try {
      deps.audit(entry);
    } catch (err) {
      log('a review could not be noted in the activity log', err);
    }
  };

  const getGit = async (): Promise<GitRunner | null> => {
    try {
      return await deps.git();
    } catch (err) {
      log('git could not be looked up', err);
      return null;
    }
  };

  const rootEnv = (place: { folder: string; gitDir: string }): Record<string, string> => ({ GIT_DIR: place.gitDir, GIT_WORK_TREE: place.folder });

  /** Whether a review copy can be made of this folder, and where its git data is. Starts nothing but `rev-parse` and `config`. */
  const probe = async (git: GitRunner, workspaceRoot: string): Promise<Probe> => {
    let folder: string;
    try {
      folder = await realpath(workspaceRoot);
    } catch {
      return { ok: false, message: REVIEW_TEXTS.notARepo };
    }
    const top = await git.run(['rev-parse', '--show-toplevel'], { cwd: folder, timeoutMs: 15_000 });
    if (!succeeded(top) || top.stdout.trim() === '') return { ok: false, message: REVIEW_TEXTS.notARepo };
    let topReal: string;
    try {
      topReal = await realpath(top.stdout.replace(/\r?\n$/, ''));
    } catch {
      return { ok: false, message: REVIEW_TEXTS.notARepo };
    }
    if (topReal !== folder) return { ok: false, message: REVIEW_TEXTS.notTheTop };
    // A `.git` that is a file means this folder is itself a linked copy (or a submodule): its git data lives
    // somewhere else, where the copy for a review could not be kept inside the bot's own folder.
    const gitDir = join(folder, '.git');
    if (!(await isDirectory(gitDir))) return { ok: false, message: REVIEW_TEXTS.linkedCopy };
    const named = await git.run(['rev-parse', '--absolute-git-dir'], { cwd: folder, timeoutMs: 15_000 });
    const namedReal = succeeded(named) ? await realpath(named.stdout.replace(/\r?\n$/, '')).catch(() => '') : '';
    if (namedReal !== gitDir) return { ok: false, message: REVIEW_TEXTS.linkedCopy };
    const head = await git.run(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { cwd: folder, timeoutMs: 15_000 });
    if (!succeeded(head)) return { ok: false, message: REVIEW_TEXTS.noCommit };
    const problems = await configProblems(git, folder, {});
    if (problems === null) return { ok: false, message: REVIEW_TEXTS.configUnreadable };
    if (problems.length > 0) return { ok: false, message: REVIEW_TEXTS.unsafeConfig(problems) };
    return { ok: true, folder, gitDir };
  };

  /**
   * The tree of a folder as it stands: tracked, changed, new and deleted
   * files alike, built in an index of our own so the folder's real index
   * (and whatever the owner has staged in it) is never touched.
   *
   * `gitDir` is always the project's own, named outright. For the copy
   * that matters: its `.git` file is something the bot could rewrite to
   * point at git data of its own making, so it is never consulted.
   */
  const treeOf = async (git: GitRunner, place: { gitDir: string; workTree: string }, base: string, id: string): Promise<string | null> => {
    await mkdir(deps.dir, { recursive: true, mode: 0o700 });
    const index = tempFile(id, 'index');
    const env = { GIT_DIR: place.gitDir, GIT_WORK_TREE: place.workTree, GIT_INDEX_FILE: index };
    try {
      if (!succeeded(await git.run(['read-tree', base], { cwd: place.workTree, env }))) return null;
      if (!succeeded(await git.run(['add', '-A', '--', '.'], { cwd: place.workTree, env }))) return null;
      const written = await git.run(['write-tree'], { cwd: place.workTree, env });
      const tree = written.stdout.trim();
      return succeeded(written) && /^[0-9a-f]{40,64}$/.test(tree) ? tree : null;
    } finally {
      await rm(index, { force: true }).catch(() => undefined);
      await rm(`${index}.lock`, { force: true }).catch(() => undefined);
    }
  };

  /**
   * Deletes a copy. Never throws: it is called while a turn is ending and
   * while cleaning up after a failure, where a second error would hide the
   * first. When git cannot remove it the entry is pruned, which is what
   * makes the name usable again.
   */
  const removeCopy = async (git: GitRunner | null, place: { id: string; folder: string; gitDir: string; path: string; linked: readonly string[] }): Promise<void> => {
    try {
      // The links to the owner's installed packages go first and by hand, so that no way of deleting a folder
      // ever gets the chance to follow one into the real thing.
      for (const name of new Set([...place.linked, ...DEPENDENCY_DIRS])) {
        const target = join(place.path, name);
        try {
          if ((await lstat(target)).isSymbolicLink()) await unlink(target).catch(() => rmdir(target));
        } catch {
          // Not there.
        }
      }
      // Only ever our own folder under the project's git data.
      const ours = place.path === join(place.gitDir, WORKTREE_DIRNAME, place.id) && WORKTREE_ID_PATTERN.test(place.id);
      if (git !== null && (await isDirectory(place.gitDir))) {
        const env = rootEnv(place);
        const removed = await git.run(['worktree', 'remove', '--force', place.path], { cwd: place.folder, env });
        if (!succeeded(removed)) {
          if (ours) await rm(place.path, { recursive: true, force: true }).catch(() => undefined);
          await git.run(['worktree', 'prune'], { cwd: place.folder, env });
        }
        await git.run(['update-ref', '-d', `${SEED_REF_PREFIX}${place.id}`], { cwd: place.folder, env });
      } else if (ours) {
        await rm(place.path, { recursive: true, force: true }).catch(() => undefined);
      }
    } catch (err) {
      log(`the review copy ${place.id} could not be removed`, err);
    }
  };

  /** Clears away copies a stopped app left behind. Once per folder per run of the app; never throws. */
  const sweep = async (git: GitRunner, place: { folder: string; gitDir: string }): Promise<void> => {
    if (swept.has(place.folder)) return;
    swept.add(place.folder);
    const base = join(place.gitDir, WORKTREE_DIRNAME);
    let names: string[];
    try {
      names = await readdir(base);
    } catch {
      return;
    }
    const now = deps.now().getTime();
    let count = 0;
    for (const name of names) {
      try {
        if (!WORKTREE_ID_PATTERN.test(name) || active.has(name)) continue;
        const rec = records.get(name);
        // A review that waits for the owner is not a leftover, however long it waits.
        if (rec !== undefined && rec.files.length > 0) continue;
        const path = join(base, name);
        const info = await lstat(path);
        if (!info.isDirectory()) continue;
        const touched = rec !== undefined ? Date.parse(rec.updatedAt) : info.mtimeMs;
        if (Number.isFinite(touched) && now - touched < staleMs) continue;
        await removeCopy(git, { id: name, folder: place.folder, gitDir: place.gitDir, path, linked: rec?.linked ?? [] });
        if (rec !== undefined) await forget(name);
        count++;
      } catch (err) {
        log(`an old review copy could not be looked at: ${name}`, err);
      }
    }
    if (count > 0) {
      await git.run(['worktree', 'prune'], { cwd: place.folder, env: rootEnv(place) });
      log(`cleared away ${count} old review ${count === 1 ? 'copy' : 'copies'}`);
    }
  };

  /** Links the owner's installed packages into the copy, when git ignores them. A bot that runs the tests needs them; copying them would take gigabytes. */
  const linkDependencies = async (git: GitRunner, place: { folder: string; gitDir: string }, path: string): Promise<string[]> => {
    const linked: string[] = [];
    for (const name of DEPENDENCY_DIRS) {
      const source = join(place.folder, name);
      const target = join(path, name);
      try {
        if (!(await stat(source)).isDirectory() || (await exists(target))) continue;
      } catch {
        continue;
      }
      // Tracked or simply not ignored: the seed already carries it, and it is then part of the review like any file.
      const ignored = await git.run(['check-ignore', '-q', '--', name], { cwd: place.folder, env: rootEnv(place), timeoutMs: 15_000 });
      if (ignored.exitCode !== 0) continue;
      try {
        await symlink(source, target, process.platform === 'win32' ? 'junction' : 'dir');
        linked.push(name);
      } catch (err) {
        log(`${name} could not be linked into the review copy`, err);
      }
    }
    return linked;
  };

  const refused = (message: string): WorkspaceMode => ({ mode: 'refused', message });

  const create = async (git: GitRunner, turn: WorktreeTurn, id: string, place: { folder: string; gitDir: string }): Promise<WorkspaceMode> => {
    await sweep(git, place);
    const base = join(place.gitDir, WORKTREE_DIRNAME);
    const path = join(base, id);
    const copy = { id, folder: place.folder, gitDir: place.gitDir, path, linked: [] as string[] };
    const env = rootEnv(place);
    // A name left over from an earlier copy would make the new one fail.
    if (await exists(path)) await removeCopy(git, copy);
    if (await exists(path)) return refused(REVIEW_TEXTS.failed);

    const seed = await treeOf(git, { gitDir: place.gitDir, workTree: place.folder }, 'HEAD', id);
    if (seed === null) return refused(REVIEW_TEXTS.failed);
    await mkdir(base, { recursive: true });
    // Detached, so it can never collide with a branch the owner has checked out; empty, because what goes in
    // it is the seed and not the last commit.
    const added = await git.run(['worktree', 'add', '--detach', '--no-checkout', path, 'HEAD'], { cwd: place.folder, env });
    if (!succeeded(added)) {
      log(`a review copy could not be made: ${firstReasonLine(added.stderr)}`);
      await removeCopy(git, copy);
      return refused(REVIEW_TEXTS.failed);
    }
    // -u writes the files; --reset also leaves out what the owner has deleted, so the copy is exact. Run in
    // the copy itself: its `.git` file was written by git a moment ago and no bot has been near it yet.
    const filled = await git.run(['read-tree', '-u', '--reset', seed], { cwd: path });
    // Kept under a name of its own so that tidying the project (`git gc`) cannot throw the seed away while a review waits.
    const kept = succeeded(filled) ? await git.run(['update-ref', `${SEED_REF_PREFIX}${id}`, seed], { cwd: place.folder, env }) : filled;
    if (!succeeded(filled) || !succeeded(kept)) {
      log(`a review copy could not be filled: ${firstReasonLine(filled.stderr || kept.stderr)}`);
      await removeCopy(git, copy);
      return refused(REVIEW_TEXTS.failed);
    }
    copy.linked = await linkDependencies(git, place, path);
    // The main process decides whether this copy is the bot's to write in. Without its yes there is no copy.
    const moved = await deps.policy(turn.bot.id, { worktreeId: id }).catch(() => null);
    if (moved === null || moved.workspaceRoot !== path) {
      await removeCopy(git, copy);
      return refused(REVIEW_TEXTS.failed);
    }
    const at = deps.now().toISOString();
    await save({ v: 1, id, botId: turn.bot.id, botName: turn.bot.name, sessionId: turn.sessionId, title: turn.title.slice(0, 200), createdAt: at, updatedAt: at, folder: place.folder, gitDir: place.gitDir, path, seed, linked: copy.linked, files: [] });
    active.add(id);
    audit({ botId: turn.bot.id, action: 'review.copy-made', status: 'ok', resource: id });
    return { mode: 'worktree', worktreeId: id };
  };

  /**
   * Before the bot works again in a copy whose review is still open: every
   * file that has already landed, and every file that was accepted but no
   * longer fitted, is taken afresh from the owner's folder, in the seed and
   * in the copy alike.
   *
   * The earlier project made a new copy from the folder for every piece of
   * work, so its changes were always measured from what the folder held.
   * Here the copy lives until the owner has answered for every file, and
   * without this step a file that landed once could never land again: its
   * next change would still be measured from the first seed and would not
   * fit the folder any more. A file that collided is reset for the same
   * reason; the bot's version of it stays readable in the review until the
   * turn that follows ends.
   *
   * Never throws. When a step fails the copy is left exactly as it was.
   */
  const reseed = async (git: GitRunner, rec: StoredReview): Promise<void> => {
    const paths = rec.files.filter((f) => f.unsupported !== true && (f.state === 'applied' || (f.state === 'skipped' && f.collided === true))).map((f) => f.path);
    if (paths.length === 0) return;
    const index = tempFile(rec.id, 'index');
    try {
      const present: { path: string; from: string; to: string }[] = [];
      const absent: { path: string; to: string }[] = [];
      for (const path of paths) {
        const from = await confineToFolder(rec.folder, path);
        const to = await confineToFolder(rec.path, path);
        // A path that is a link on either side, or leaves its folder, is left alone: the review lists it as it is.
        if (!from.ok || !to.ok) continue;
        let info: Awaited<ReturnType<typeof lstat>> | null;
        try {
          info = await lstat(from.abs);
        } catch {
          info = null;
        }
        if (info === null) absent.push({ path, to: to.abs });
        else if (info.isFile()) present.push({ path, from: from.abs, to: to.abs });
      }
      if (present.length + absent.length === 0) return;
      // Names are taken letter for letter: a file called `*.txt` is that file and not a pattern.
      const env = { GIT_DIR: rec.gitDir, GIT_WORK_TREE: rec.folder, GIT_INDEX_FILE: index, GIT_LITERAL_PATHSPECS: '1' };
      if (!succeeded(await git.run(['read-tree', rec.seed], { cwd: rec.folder, env }))) return;
      if (present.length > 0 && !succeeded(await git.run(['add', '-f', '--', ...present.map((entry) => entry.path)], { cwd: rec.folder, env }))) return;
      if (absent.length > 0 && !succeeded(await git.run(['rm', '--cached', '-q', '--ignore-unmatch', '--', ...absent.map((entry) => entry.path)], { cwd: rec.folder, env }))) return;
      const written = await git.run(['write-tree'], { cwd: rec.folder, env });
      const seed = written.stdout.trim();
      if (!succeeded(written) || !/^[0-9a-f]{40,64}$/.test(seed)) return;
      if (!succeeded(await git.run(['update-ref', `${SEED_REF_PREFIX}${rec.id}`, seed], { cwd: rec.folder, env: rootEnv(rec) }))) return;
      // The record first: from here on the changes are measured from the new seed, whatever happens to the files below.
      await save({ ...rec, seed });
      for (const entry of present) {
        await mkdir(dirname(entry.to), { recursive: true });
        await copyFile(entry.from, entry.to);
      }
      for (const entry of absent) await rm(entry.to, { force: true });
      const count = present.length + absent.length;
      audit({ botId: rec.botId, action: 'review.copy-updated', status: 'ok', resource: rec.id, detail: `${count} ${count === 1 ? 'file' : 'files'} taken afresh from the folder` });
    } catch (err) {
      log(`the review copy ${rec.id} could not be brought up to date with the folder`, err);
    } finally {
      await rm(index, { force: true }).catch(() => undefined);
      await rm(`${index}.lock`, { force: true }).catch(() => undefined);
    }
  };

  const ensure = async (turn: WorktreeTurn, id: string): Promise<WorkspaceMode> => {
    const git = await getGit();
    if (git === null) return refused(REVIEW_TEXTS.refusedNoGit);
    await load();
    const place = await probe(git, turn.workspaceRoot);
    if (!place.ok) return refused(place.message);
    const existing = records.get(id);
    if (existing !== undefined) {
      const usable = existing.folder === place.folder && existing.botId === turn.bot.id && (await isDirectory(existing.path));
      if (usable) {
        await reseed(git, existing);
        active.add(id);
        return { mode: 'worktree', worktreeId: id };
      }
      // Changes the owner has not decided on are never thrown away to make room.
      if (existing.files.some((f) => !done(f))) return refused(REVIEW_TEXTS.earlierWaiting);
      await removeCopy(git, existing);
      await forget(id);
    }
    return create(git, turn, id, place);
  };

  /** Reads what the copy holds now against its seed and brings the review up to date. */
  const refresh = async (git: GitRunner, rec: StoredReview): Promise<void> => {
    if (!(await isDirectory(rec.path))) return;
    const env = rootEnv(rec);
    // Asked again every time: the copy's files are about to be read by git, and the settings that decide
    // what git does with them may have changed since the copy was made.
    const problems = await configProblems(git, rec.folder, env);
    if (problems === null || problems.length > 0) {
      audit({ botId: rec.botId, action: 'review.read', status: 'refused', resource: rec.id, detail: 'The project\'s own Git settings would start other programs.' });
      return;
    }
    const current = await treeOf(git, { gitDir: rec.gitDir, workTree: rec.path }, rec.seed, rec.id);
    if (current === null) {
      audit({ botId: rec.botId, action: 'review.read', status: 'failed', resource: rec.id });
      return;
    }
    const nothing = async (): Promise<void> => {
      // Nothing to review: the copy goes, and the next turn starts from the folder as it is then.
      const had = rec.files.length > 0;
      await removeCopy(git, rec);
      await forget(rec.id);
      if (had) changed();
    };
    if (current === rec.seed) return nothing();

    const diffArgs = ['--no-renames', '--no-ext-diff', '--no-textconv', rec.seed, current];
    const raw = await git.run(['diff-tree', '-r', '--raw', '-z', ...diffArgs], { cwd: rec.folder, env, maxStdoutBytes: 16 * 1024 * 1024 });
    const entries = succeeded(raw) ? parseRaw(raw.stdout) : null;
    const fresh = tempFile(rec.id, 'newpatch');
    try {
      // Written by git straight to a file: the bytes of the owner's files never pass through text on the way.
      // --binary because without it a binary file becomes one line that `git apply` refuses the whole patch for.
      const patched = await git.run(['diff-tree', '-r', '-p', '--binary', '--full-index', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', `--output=${fresh}`, ...diffArgs], { cwd: rec.folder, env });
      const size = succeeded(patched) ? (await stat(fresh)).size : -1;
      if (entries === null || size < 0 || size > MAX_PATCH_BYTES) {
        log(`the changes of review ${rec.id} could not be read`);
        audit({ botId: rec.botId, action: 'review.read', status: 'failed', resource: rec.id });
        return;
      }
      const patch = await readFile(fresh);
      // One group of bytes per changed file, in the same order. When that cannot be established the review
      // is still saved, with every file marked as unreadable: a review that silently does not appear would
      // leave the bot's work unseen in a copy that is cleared away later.
      let groups = groupPieces(entries, splitPatch(patch));
      const plainName = (path: string): boolean => /^[A-Za-z0-9._/ @+,=()[\]{}~-]+$/.test(path);
      if (groups !== null) {
        const found = groups;
        // A name git had to spell with escapes cannot be compared letter for letter; the count still holds for it.
        const wrongAt = entries.find((entry, i) => {
          const group = found[i];
          return group === undefined || (plainName(entry.path) && !patch.subarray(group.offset, group.offset + group.length).toString('utf8', 0, entry.path.length * 2 + 32).startsWith(`diff --git a/${entry.path} b/${entry.path}\n`));
        });
        if (wrongAt !== undefined) {
          log(`the changes of review ${rec.id} do not match their list at ${wrongAt.path}`);
          groups = null;
        }
      } else log(`the changes of review ${rec.id} do not match their list (${splitPatch(patch).length} pieces against ${entries.length} entries)`);
      if (groups === null) audit({ botId: rec.botId, action: 'review.read', status: 'failed', resource: rec.id, detail: 'The changes are listed but could not be read.' });
      const before = new Map(rec.files.map((f) => [f.path, f]));
      const files: StoredFile[] = [];
      let shownLeft = MAX_REVIEW_SHOWN_CHARS;
      let leftOut = 0;
      for (const [i, entry] of entries.entries()) {
        const path = entry.path;
        if (isArtefactPath(path) || rec.linked.some((name) => path === name || path.startsWith(`${name}/`))) continue;
        if (files.length >= MAX_REVIEW_DECISIONS) {
          leftOut++;
          continue;
        }
        const earlier = before.get(path);
        const change = entry.status === 'A' ? 'added' : entry.status === 'D' ? 'deleted' : 'modified';
        const piece = groups?.[i];
        if (piece === undefined) {
          files.push({ path, change, binary: false, additions: 0, deletions: 0, diff: '', diffTruncated: false, state: earlier?.state === 'rejected' && earlier.sha === 'unread' ? 'rejected' : 'skipped', skipReason: REVIEW_TEXTS.unreadable, offset: 0, length: 0, sha: 'unread', unsupported: true });
          continue;
        }
        const bytes = patch.subarray(piece.offset, piece.offset + piece.length);
        const sha = createHash('sha256').update(bytes).digest('hex');
        const text = bytes.toString('utf8');
        const stats = pieceStats(text);
        const odd = path.includes('\uFFFD');
        // A change of kind always has a link on one side, so it is listed and never applied, like any other link.
        const unsupported = LINK_MODES.has(entry.oldMode) || LINK_MODES.has(entry.newMode) || entry.status === 'T' || odd;
        const room = Math.min(MAX_REVIEW_DIFF_CHARS, shownLeft);
        const shown = stats.binary || unsupported ? '' : text.slice(0, room);
        shownLeft -= shown.length;
        const file: StoredFile = {
          path,
          change,
          binary: stats.binary,
          additions: stats.additions,
          deletions: stats.deletions,
          diff: shown,
          diffTruncated: !stats.binary && !unsupported && shown.length < text.length,
          state: 'pending',
          offset: piece.offset,
          length: piece.length,
          sha,
        };
        if (!stats.binary && !unsupported && change !== 'deleted') {
          const textSha = await textShaOf(join(rec.path, path));
          if (textSha !== undefined) file.textSha = textSha;
        }
        if (unsupported) {
          file.unsupported = true;
          file.state = earlier?.state === 'rejected' && earlier.sha === sha ? 'rejected' : 'skipped';
          file.skipReason = odd ? REVIEW_TEXTS.oddName : REVIEW_TEXTS.link;
        } else if (earlier !== undefined && earlier.sha === sha) {
          // The bot did not touch this file again: the owner's answer for it stands.
          file.state = earlier.state;
          if (earlier.skipReason !== undefined) file.skipReason = earlier.skipReason;
          if (earlier.collided === true) file.collided = true;
        }
        files.push(file);
      }
      if (files.length === 0) return nothing();
      await renameWithRetry(fresh, patchFile(rec.id));
      const first = rec.files.length === 0;
      await save({ ...rec, files, updatedAt: deps.now().toISOString() });
      audit({ botId: rec.botId, action: first ? 'review.waiting' : 'review.updated', status: 'ok', resource: rec.id, detail: `${files.length} ${files.length === 1 ? 'file' : 'files'}${leftOut > 0 ? `; ${leftOut} more were left out because a review holds at most ${MAX_REVIEW_DECISIONS}` : ''}` });
      changed();
    } finally {
      await rm(fresh, { force: true }).catch(() => undefined);
    }
  };

  /** The undo name of a review's landings. The first review of a conversation is `review:<id>`; a later one gets a number, so that undoing it does not also take back the earlier one. */
  const undoNameFor = async (id: string): Promise<string> => {
    let landed: Record<string, number> = {};
    try {
      const parsed = StoredIndex.safeParse(JSON.parse(await readFile(indexFile, 'utf8')));
      if (parsed.success) landed = parsed.data.landed;
    } catch {
      // No index yet.
    }
    const earlier = landed[id] ?? 0;
    const entries = Object.entries({ ...landed, [id]: earlier + 1 });
    await writeJson(indexFile, { v: 1, landed: Object.fromEntries(entries.slice(-MAX_INDEX_ENTRIES)) }).catch((err: unknown) => log('the review index could not be saved', err));
    return earlier === 0 ? `review:${id}` : `review:${id}.${earlier + 1}`;
  };

  const land = async (rec: StoredReview, decisions: ReviewDecision[]): Promise<ReviewApplyReport> => {
    const report: ReviewApplyReport = { applied: [], skipped: [], rejected: [] };
    const byPath = new Map(rec.files.map((f) => [f.path, f]));
    // One answer per file; the last one given counts.
    const answers = new Map<string, boolean>();
    for (const decision of decisions.slice(0, MAX_REVIEW_DECISIONS)) answers.set(decision.path, decision.accept);

    const wanted: StoredFile[] = [];
    const skip = (file: StoredFile, reason: string): void => {
      file.state = 'skipped';
      file.skipReason = reason;
      report.skipped.push({ path: file.path, reason });
    };
    for (const [path, accept] of answers) {
      const file = byPath.get(path);
      if (file === undefined) {
        if (accept) report.skipped.push({ path, reason: REVIEW_TEXTS.notInReview });
        continue;
      }
      // What has landed has landed; taking it back is Undo's job, not a second answer's.
      if (file.state === 'applied') continue;
      if (!accept) {
        file.state = 'rejected';
        delete file.skipReason;
        delete file.collided;
        report.rejected.push(path);
      } else if (file.unsupported === true) skip(file, file.skipReason ?? REVIEW_TEXTS.link);
      else {
        file.state = 'accepted';
        delete file.skipReason;
        delete file.collided;
        wanted.push(file);
      }
    }

    const finish = async (git: GitRunner | null): Promise<ReviewApplyReport> => {
      const open = rec.files.some((f) => !done(f));
      if (open) await save({ ...rec, updatedAt: deps.now().toISOString() });
      else {
        // Every file has its answer: the copy has done its work. A later turn in this conversation gets a fresh one.
        await removeCopy(git, rec);
        await forget(rec.id);
      }
      audit({ botId: rec.botId, action: 'review.decided', status: report.skipped.length > 0 ? 'partial' : 'ok', resource: rec.id, detail: `${report.applied.length} applied, ${report.skipped.length} skipped, ${report.rejected.length} rejected` });
      changed();
      return report;
    };
    const skipAll = (reason: string): void => {
      for (const file of wanted) skip(file, reason);
    };

    const git = await getGit();
    if (wanted.length === 0) return finish(git);
    if (git === null) {
      skipAll(REVIEW_TEXTS.noGit);
      return finish(git);
    }
    // The bot's folder as the main process sees it today. A review made for another folder lands nowhere.
    const policy = await deps.policy(rec.botId).catch(() => null);
    const folderNow = policy === null ? '' : await realpath(policy.workspaceRoot).catch(() => '');
    if (policy === null || folderNow !== rec.folder) {
      skipAll(REVIEW_TEXTS.folderChanged);
      return finish(git);
    }
    const env = rootEnv(rec);
    const problems = await configProblems(git, rec.folder, env);
    if (problems === null || problems.length > 0) {
      skipAll(problems === null ? REVIEW_TEXTS.configUnreadable : REVIEW_TEXTS.unsafeConfig(problems));
      return finish(git);
    }
    let patch: Buffer;
    try {
      patch = await readFile(patchFile(rec.id));
    } catch {
      skipAll(REVIEW_TEXTS.patchMismatch);
      return finish(git);
    }

    // Each file: its piece must be the one that was shown, its path must stay inside the folder, and what is
    // there now is kept for undo before anything is written.
    const undoName = rec.undoTaskId ?? (await undoNameFor(rec.id));
    rec.undoTaskId = undoName;
    const revisions = deps.revisions(policy.stateDir, rec.folder);
    const ready: { file: StoredFile; bytes: Buffer }[] = [];
    for (const file of wanted) {
      const bytes = patch.subarray(file.offset, file.offset + file.length);
      if (bytes.length !== file.length || createHash('sha256').update(bytes).digest('hex') !== file.sha) {
        skip(file, REVIEW_TEXTS.patchMismatch);
        continue;
      }
      const confined = await confineToFolder(rec.folder, file.path);
      if (!confined.ok) {
        skip(file, confined.reason);
        continue;
      }
      try {
        await revisions.checkpoint(confined.abs, undoName);
      } catch (err) {
        log(`a file could not be kept for undo before a review landed: ${file.path}`, err);
        skip(file, REVIEW_TEXTS.noUndo);
        continue;
      }
      ready.push({ file, bytes });
    }

    const applyFile = async (bytes: Buffer, check: boolean): Promise<HostProgramResult> => {
      const tmp = tempFile(rec.id, check ? 'piece' : 'apply');
      try {
        await writeFile(tmp, bytes, { mode: 0o600 });
        // Plain apply: not --index, so what the owner has staged stays as it is; not --3way, so a change
        // that no longer fits fails whole instead of leaving conflict markers in a file.
        return await git.run(check ? ['apply', '--numstat', '-z', tmp] : ['apply', '--whitespace=nowarn', tmp], { cwd: rec.folder, env });
      } finally {
        await rm(tmp, { force: true }).catch(() => undefined);
      }
    };

    if (ready.length > 0) {
      const whole = Buffer.concat(ready.map((r) => r.bytes));
      // Git's own reading of which files this patch writes. It must be exactly the files that were accepted.
      const listed = await applyFile(whole, true);
      const names = succeeded(listed) ? listed.stdout.split('\0').filter((row) => row !== '').map((row) => row.split('\t').slice(2).join('\t')) : null;
      const expected = ready.map((r) => r.file.path);
      if (names === null || names.length !== expected.length || names.some((name, i) => name !== expected[i])) {
        for (const { file } of ready) skip(file, REVIEW_TEXTS.patchMismatch);
      } else if (succeeded(await applyFile(whole, false))) {
        for (const { file } of ready) {
          file.state = 'applied';
          report.applied.push(file.path);
        }
      } else {
        // Git applies a patch all or nothing. File by file, the ones that fit land and each one that does
        // not is named with git's reason.
        for (const { file, bytes } of ready) {
          const one = await applyFile(bytes, false);
          if (succeeded(one)) {
            file.state = 'applied';
            report.applied.push(file.path);
          } else {
            const reason = firstReasonLine(one.stderr);
            skip(file, reason);
            // The owner's file moved on (or went away) under the change. A file of the owner's that is merely
            // in the way of a new one is different: once it is moved aside, the same change fits.
            if (COLLISION.test(reason)) file.collided = true;
          }
        }
      }
    }
    if (report.applied.length > 0) report.undoTaskId = undoName;
    return finish(git);
  };

  const sessionKey = (id: string): string => `review:${id}`;

  return {
    async available() {
      if (knownGit !== null) return { git: true, version: knownGit.version };
      const git = await getGit();
      const version = git === null ? null : await git.version().catch(() => null);
      if (version === null) return { git: false, reason: REVIEW_TEXTS.noGit };
      knownGit = { version };
      return { git: true, version };
    },

    async modeFor(turn) {
      if (turn.bot.review !== 'worktree') return { mode: 'direct' };
      const id = worktreeIdFor(turn.sessionId);
      return withLock(sessionKey(id), async () => {
        try {
          const mode = await ensure(turn, id);
          if (mode.mode === 'refused') audit({ botId: turn.bot.id, action: 'review.copy-made', status: 'refused', detail: mode.message });
          return mode;
        } catch (err) {
          // Whatever went wrong, the answer is never the real folder.
          log('a review copy could not be made', err);
          return refused(REVIEW_TEXTS.failed);
        }
      });
    },

    async turnEnded(input) {
      const id = worktreeIdFor(input.sessionId);
      try {
        await withLock(sessionKey(id), async () => {
          active.delete(id);
          await load();
          const rec = records.get(id);
          if (rec === undefined || rec.sessionId !== input.sessionId) return;
          const git = await getGit();
          if (git !== null) await refresh(git, rec);
        });
      } catch (err) {
        log('the changes of a turn could not be read for review', err);
      }
    },

    async recheck() {
      try {
        await load();
        const git = await getGit();
        if (git === null) return;
        for (const id of [...records.keys()]) {
          await withLock(sessionKey(id), async () => {
            const rec = records.get(id);
            // A conversation with a turn running is read when that turn ends.
            if (rec === undefined || active.has(id)) return;
            await refresh(git, rec);
          }).catch((err: unknown) => log(`review ${id} could not be read again`, err));
        }
      } catch (err) {
        log('the waiting reviews could not be read again', err);
      }
    },

    async copyFor(sessionId) {
      await load();
      const rec = records.get(worktreeIdFor(sessionId));
      if (rec === undefined || rec.sessionId !== sessionId || !(await isDirectory(rec.path))) return null;
      return { botId: rec.botId, path: rec.path };
    },

    async list() {
      await load();
      return [...records.values()]
        .filter((rec) => rec.files.length > 0)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .map(summaryOf);
    },

    async read(id) {
      await load();
      const rec = records.get(id);
      if (rec === undefined || rec.files.length === 0) return null;
      return { ...summaryOf(rec), fileList: rec.files.map(publicFile), folder: rec.folder };
    },

    async decide(id, decisions) {
      await load();
      const gone = (reason: string): ReviewApplyReport => ({ applied: [], skipped: decisions.filter((d) => d.accept).map((d) => ({ path: d.path, reason })), rejected: [] });
      const known = records.get(id);
      if (known === undefined) return gone(REVIEW_TEXTS.gone);
      // Two reviews that land in one folder at the same moment would each see the other half done.
      return withLock(`folder:${known.folder}`, () =>
        withLock(sessionKey(id), async () => {
          const shown = records.get(id);
          if (shown === undefined) return gone(REVIEW_TEXTS.gone);
          if (active.has(id)) return gone(REVIEW_TEXTS.busy);
          // What lands is what the copy holds now, not what it held when the list was made: the chat's own
          // Undo, or a program the bot left running, can have changed the copy since. A file that is no
          // longer the one the owner looked at is not written.
          const before = new Map(shown.files.map((f) => [f.path, { sha: f.sha, textSha: f.textSha }]));
          const reader = await getGit();
          if (reader !== null) await refresh(reader, shown).catch((err: unknown) => log(`review ${id} could not be read again before applying`, err));
          const rec = records.get(id);
          if (rec === undefined) return gone(REVIEW_TEXTS.noLongerThere);
          const nowSha = new Map(rec.files.map((f) => [f.path, { sha: f.sha, textSha: f.textSha }]));
          // The same words with other line endings are still what the owner looked at (see lineEndingFreeSha).
          const movedPaths = new Set(
            decisions
              .filter((d) => {
                const was = before.get(d.path);
                return d.accept && was !== undefined && changedSinceShown(was, nowSha.get(d.path));
              })
              .map((d) => d.path),
          );
          try {
            const report = await land(
              rec,
              decisions.filter((d) => !movedPaths.has(d.path)),
            );
            for (const path of movedPaths) report.skipped.push({ path, reason: nowSha.has(path) ? REVIEW_TEXTS.changedSince : REVIEW_TEXTS.noLongerThere });
            return report;
          } catch (err) {
            log(`review ${id} could not be applied`, err);
            // What landed before the failure is on record in the files' states; nothing is claimed here.
            await save(rec).catch(() => undefined);
            changed();
            return gone('Something went wrong while applying. Open the review again to see what landed.');
          }
        }),
      );
    },

    async discard(id) {
      await load();
      await withLock(sessionKey(id), async () => {
        const rec = records.get(id);
        if (rec === undefined) return;
        await removeCopy(await getGit(), rec);
        await forget(id);
        active.delete(id);
        audit({ botId: rec.botId, action: 'review.discarded', status: 'ok', resource: id });
        changed();
      });
    },

    async folderStatus(workspaceRoot) {
      try {
        const git = await getGit();
        if (git === null) return { ok: false, reason: REVIEW_FOLDER_REASONS.noGit };
        const place = await probe(git, workspaceRoot);
        return place.ok ? { ok: true } : { ok: false, reason: folderReason(place.message) };
      } catch (err) {
        log('a folder could not be checked for reviews', err);
        return { ok: false, reason: REVIEW_FOLDER_REASONS.unknown };
      }
    },

    async shutdown() {
      // Records are written as they change; what is left is to let a landing in progress finish.
      await Promise.allSettled([...chains.values()]);
    },
  };
}
