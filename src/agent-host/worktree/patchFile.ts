import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { WORKTREE_ID_PATTERN } from '../../shared/review';

/**
 * The parts of worktree review that need no git: naming a review copy,
 * cutting git's patch into one piece per file, counting lines for the page,
 * leaving build artefacts out, and keeping every path inside the owner's
 * folder.
 *
 * A patch is handled as bytes, never as text. A file in an old Windows code
 * page is not valid UTF-8; read as text and written back it would land in
 * the owner's folder with its accented letters replaced. Text is made from
 * a piece only to show it.
 */

/**
 * The name of a conversation's review copy. A session id that already fits
 * is used as it is, so the folder can be recognised; any other gets its
 * unfitting characters replaced and a short hash, so that two ids that
 * differ only in case or punctuation never share a copy.
 */
export function worktreeIdFor(sessionId: string): string {
  if (WORKTREE_ID_PATTERN.test(sessionId)) return sessionId;
  const hash = createHash('sha256').update(sessionId).digest('hex').slice(0, 12);
  const readable = sessionId.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 32);
  return `${readable}-${hash}`.replace(/^-+/, '') || hash;
}

export interface PatchPiece {
  /** Where the piece starts in the patch, in bytes. */
  offset: number;
  length: number;
}

const HEADER = Buffer.from('diff --git ');
const HEADER_AFTER_NEWLINE = Buffer.from('\ndiff --git ');

/**
 * One piece per file. Every entry of a git patch starts with a line
 * `diff --git …`, binary entries included, and no content line can: content
 * lines start with a space, `+`, `-` or `\`, and the lines of a binary
 * entry hold no space at all.
 */
export function splitPatch(patch: Buffer): PatchPiece[] {
  const starts: number[] = [];
  if (patch.subarray(0, HEADER.length).equals(HEADER)) starts.push(0);
  let from = 0;
  for (;;) {
    const at = patch.indexOf(HEADER_AFTER_NEWLINE, from);
    if (at === -1) break;
    starts.push(at + 1);
    from = at + 1;
  }
  return starts.map((offset, i) => ({ offset, length: (starts[i + 1] ?? patch.length) - offset }));
}

export interface PieceStats {
  binary: boolean;
  additions: number;
  deletions: number;
}

/** Added and removed lines of one file's piece, for the page. A binary entry has neither. */
export function pieceStats(text: string): PieceStats {
  let additions = 0;
  let deletions = 0;
  let inHunk = false;
  let binary = false;
  for (const line of text.split('\n')) {
    if (line.startsWith('@@')) {
      inHunk = true;
      continue;
    }
    if (!inHunk) {
      if (line === 'GIT binary patch' || line.startsWith('Binary files ')) binary = true;
      continue;
    }
    if (line.startsWith('+')) additions++;
    else if (line.startsWith('-')) deletions++;
  }
  return binary ? { binary: true, additions: 0, deletions: 0 } : { binary: false, additions, deletions };
}

/** Folder names that hold what a program generated or installed, at any depth. */
const ARTEFACT_DIRS = new Set(['__pycache__', '.mypy_cache', '.pytest_cache', '.ruff_cache', 'node_modules', '.venv', 'venv']);
const ARTEFACT_FILES = new Set(['.DS_Store', 'Thumbs.db']);

/**
 * Whether a changed path is something a program left behind while it ran,
 * not work anybody asked for. A bot that checks its work by running it
 * leaves compiled files; in a folder with a normal ignore list git never
 * sees them, and in one without they would sit in every review and collide
 * with the owner's own copies. The earlier project lost a good one-line
 * edit to exactly that.
 *
 * Deliberately narrower than that project's list: `dist` and `build` are
 * left to the folder's own ignore list, because a bot asked to produce
 * something may be asked to put it there.
 */
export function isArtefactPath(path: string): boolean {
  const segments = path.split('/');
  const name = segments[segments.length - 1] ?? '';
  if (ARTEFACT_FILES.has(name) || /\.py[co]$/.test(name)) return true;
  return segments.slice(0, -1).some((segment) => ARTEFACT_DIRS.has(segment) || segment.endsWith('.egg-info'));
}

/** The first line of what git said, without its "error: " lead: the reason, not the essay. */
export function firstReasonLine(stderr: string): string {
  const line = stderr.split('\n').map((l) => l.trim()).find((l) => l !== '') ?? '';
  const reason = line.replace(/^(error|fatal|warning):\s*/i, '').slice(0, 200);
  return reason === '' ? 'did not apply' : reason;
}

export type Confined = { ok: true; abs: string } | { ok: false; reason: string };

const OUTSIDE = 'This path leads outside the folder, so nothing was written.';

/**
 * Where a path from a review lands in the owner's folder, or a refusal
 * (do-not-copy entry X-39: a path taken from a record or a patch is never
 * trusted to stay inside the folder it belongs to).
 *
 * Two checks. By its spelling: relative, no `..`, nothing inside `.git`.
 * And on disk: the nearest part of it that already exists must, with every
 * link followed, still lie inside the folder, so that a folder name which
 * is really a link to somewhere else is not written through.
 */
export async function confineToFolder(root: string, rel: string): Promise<Confined> {
  if (rel === '' || rel.includes('\0') || isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || rel.startsWith('/') || rel.startsWith('\\')) return { ok: false, reason: OUTSIDE };
  const segments = rel.split(/[\\/]/);
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return { ok: false, reason: OUTSIDE };
  // Git's own data is never a review's to change. Compared without case and without the trailing dots and
  // spaces Windows drops, which are the spellings that reach the same folder there.
  if (segments.some((segment) => segment.toLowerCase().replace(/[. ]+$/, '') === '.git' || /^git~\d+$/i.test(segment))) return { ok: false, reason: 'This path is inside Git\'s own data, so nothing was written.' };
  const abs = resolve(root, ...segments);
  const inside = (candidate: string, base: string): boolean => {
    const back = relative(base, candidate);
    return back !== '' && !back.startsWith(`..${sep}`) && back !== '..' && !isAbsolute(back);
  };
  if (!inside(abs, root)) return { ok: false, reason: OUTSIDE };
  let realRoot: string;
  try {
    realRoot = await realpath(root);
  } catch {
    return { ok: false, reason: 'The folder could not be found.' };
  }
  // Walk down from the folder; stop at the first part that is not there yet.
  let current = root;
  for (const [i, segment] of segments.entries()) {
    current = join(current, segment);
    let isLink: boolean;
    try {
      isLink = (await lstat(current)).isSymbolicLink();
    } catch {
      break;
    }
    const last = i === segments.length - 1;
    // A link in the middle of the path is somewhere else's folder under this name. As the last part it is a
    // file the patch would replace, which git refuses by itself; it is refused here first.
    if (isLink) return { ok: false, reason: last ? 'This is a link to another place, so nothing was written.' : OUTSIDE };
    let real: string;
    try {
      real = await realpath(current);
    } catch {
      return { ok: false, reason: OUTSIDE };
    }
    if (!inside(real, realRoot)) return { ok: false, reason: OUTSIDE };
  }
  return { ok: true, abs };
}
