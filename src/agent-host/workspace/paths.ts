import { lstat, realpath } from 'node:fs/promises';
import nodePath from 'node:path';
import type { SandboxPolicy } from '../../shared/sandbox';
import type { PathIntent, ResolvedPath, WorkspaceAccess } from '../contracts';
import { PERMANENT_NOTE, REFUSAL_PREFIX, refusalText } from '../tools/refusals';

/**
 * Turns model-supplied paths into real ones for one bot.
 *
 * Containment is decided by resolving the path and comparing the result with
 * the policy's folders. Nothing looks for patterns in the text: the earlier
 * projects refused `draft..md` and `Q;A.md` with "traversal" and "injection"
 * filters that protected nothing, because the same folder could still be left
 * through a symlink. Here `..` is folded first, then the deepest part of the
 * path that exists is resolved by the operating system (symlinks, junctions
 * and Windows short names included), and only that result is compared.
 *
 * Tools use the resolved path this returns for their I/O, so what was checked
 * is what is opened. What this cannot close is a race with another program
 * that swaps a folder for a link between the check and the use; that needs
 * containment by the operating system, which the command runner reports on.
 *
 * Not verified in this build's tests: Windows junctions, short (8.3) names
 * and drive-letter case. The comparison rules for them are exercised here
 * only through `isInsidePath` with the Windows path rules.
 */

type PathApi = typeof nodePath.posix;

export interface WorkspaceAccessOptions {
  /** Which path rules apply. Defaults to this machine's. */
  platform?: NodeJS.Platform;
}

/** Fixed texts for the two refusals that have no entry of their own in REFUSALS. */
export const READ_ONLY_REFUSAL =
  `${REFUSAL_PREFIX}That location can be read but not changed by this bot. ${PERMANENT_NOTE} ` +
  'Write inside the workspace folder instead. If the task really needs a change there, say so in your reply so the user can allow it in the bot settings.';
export const UNUSABLE_PATH_REFUSAL =
  `${REFUSAL_PREFIX}That is not a path this computer can open. ${PERMANENT_NOTE} ` +
  'Use a plain file or folder name inside the workspace folder instead; list_files shows what is there.';
export const RESERVED_NAME_REFUSAL =
  `${REFUSAL_PREFIX}That name cannot be used for a file or folder on Windows: CON, PRN, AUX, NUL, COM1 to COM9 and LPT1 to LPT9 are names of devices there, with or without an ending such as ".txt". ${PERMANENT_NOTE} ` +
  'Choose another name, for example with a word in front of it.';
export const UNCHECKABLE_PATH_REFUSAL =
  `${REFUSAL_PREFIX}That path could not be checked, so it was not used. ${PERMANENT_NOTE} ` +
  'Use another path inside the workspace folder instead.';

const fold = (text: string, platform: NodeJS.Platform): string => (platform === 'win32' ? text.toLowerCase() : text);

/**
 * True when `child` is `parent` or lies under it. Both must already be
 * resolved, absolute paths. One pass over the strings; case is ignored on
 * Windows, where `C:\Users\Sam` and `c:\users\sam` are one folder.
 */
export function isInsidePath(child: string, parent: string, platform: NodeJS.Platform = process.platform): boolean {
  const sep = platform === 'win32' ? '\\' : '/';
  const c = fold(child, platform);
  let p = fold(parent, platform);
  if (p === '') return false;
  // A root ("/" or "C:\") already ends in the separator.
  if (p.length > 1 && p.endsWith(sep) && !(platform === 'win32' && /^[a-z]:\\$/.test(p))) p = p.slice(0, -1);
  if (c === p) return true;
  return c.startsWith(p.endsWith(sep) ? p : p + sep);
}

/** Error codes that mean "nothing is there", as opposed to "could not look". */
const ABSENT = new Set(['ENOENT', 'ENOTDIR', 'ENAMETOOLONG']);

const codeOf = (err: unknown): string => (typeof err === 'object' && err !== null && 'code' in err ? String((err as { code: unknown }).code) : '');

type Canonical = { ok: true; path: string } | { ok: false; reason: 'unusable' | 'uncheckable' };

/**
 * The real location of an absolute path: the deepest part that exists is
 * resolved by the operating system and the rest, which names things that do
 * not exist yet, is appended as written.
 *
 * Linear in the length of the path. The existing part is found by bisection
 * over the components (existence can only stop once, going down), so a path
 * of 5,000 components costs about a dozen lookups and no repeated joining.
 * The earlier project resolved component by component, re-joining as it went,
 * and one long path held its event loop for 82 seconds.
 */
async function canonical(abs: string, api: PathApi): Promise<Canonical> {
  const root = api.parse(abs).root;
  if (root === '') return { ok: false, reason: 'unusable' };
  const rest = abs.slice(root.length);
  const parts = rest === '' ? [] : rest.split(api.sep);
  // ends[i] is where the first i components end in `abs`.
  const ends: number[] = [root.length];
  let at = root.length;
  for (let i = 0; i < parts.length; i += 1) {
    at += (parts[i] ?? '').length + (i > 0 ? 1 : 0);
    ends.push(at);
  }
  const prefix = (count: number): string => (count === 0 ? root : abs.slice(0, ends[count]));
  const state = async (count: number): Promise<'there' | 'absent' | 'unknown'> => {
    try {
      await lstat(prefix(count));
      return 'there';
    } catch (err) {
      return ABSENT.has(codeOf(err)) ? 'absent' : 'unknown';
    }
  };

  let low = 0;
  let high = parts.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if ((await state(mid)) === 'there') low = mid;
    else high = mid - 1;
  }
  // The bisection trusted every answer. If the next component turns out to be there after all (a lookup
  // failed for another reason), the tail could hide a link, so the path is refused rather than guessed at.
  if (low < parts.length && (await state(low + 1)) !== 'absent') return { ok: false, reason: 'uncheckable' };

  let real: string;
  try {
    real = await realpath(prefix(low));
  } catch {
    return { ok: false, reason: 'uncheckable' };
  }
  if (low === parts.length) return { ok: true, path: real };
  const tail = abs.slice((ends[low] ?? root.length) + (low === 0 ? 0 : 1));
  return { ok: true, path: real.endsWith(api.sep) ? real + tail : real + api.sep + tail };
}

/**
 * Names Windows opens as something other than what they say: a trailing dot
 * or space is dropped (`key.` is `key`), and a colon after the drive letter
 * names a data stream of the file before it. Such a name could reach a
 * protected file under a spelling the comparison would not recognise, so it
 * is refused on Windows. This is a rule about how Windows reads names, not a
 * filter for traversal. Not verified on Windows in this build.
 */
function windowsAlias(abs: string): boolean {
  const body = abs.replace(/^[A-Za-z]:/, '').replace(/^\\\\[?.]\\/, '');
  if (body.includes(':')) return true;
  return body.split('\\').some((part) => part !== '' && part !== '.' && part !== '..' && /[. ]$/.test(part));
}

/**
 * Names Windows keeps for devices, in any case and in any folder: `nul` is the place output goes to be thrown
 * away, `con` the console, `com1` a serial port. An ending does not help (`aux.txt` is still the device), nor
 * do spaces or dots before it. A file tool handed such a name would open the device: a read may wait for
 * ever and a write goes nowhere while reporting success. The digits include the three raised ones Windows
 * also accepts.
 */
const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3]|conin\$|conout\$)$/i;

/** Whether one name (a single part of a path, no separators) is a device name on Windows. */
export function isWindowsDeviceName(name: string): boolean {
  // What stands before the first dot decides, with the spaces Windows drops left out: `NUL .txt` is `NUL`.
  const stem = (name.split('.')[0] ?? '').replace(/ +$/, '');
  return WINDOWS_DEVICE_NAME.test(stem);
}

/** Whether any part of a Windows path below its drive or share is a device name. */
export function hasWindowsDeviceName(abs: string): boolean {
  const body = abs.replace(/^\\\\[?.]\\/, '').replace(/^[A-Za-z]:/, '');
  return body.split(/[\\/]/).some((part) => part !== '' && isWindowsDeviceName(part));
}

interface Roots {
  workspace: string;
  scratch: string | null;
  state: string | null;
  denied: string[];
  readOnly: string[];
  writable: string[];
  readable: string[];
}

export function createWorkspaceAccess(policy: SandboxPolicy, options: WorkspaceAccessOptions = {}): WorkspaceAccess {
  const platform = options.platform ?? process.platform;
  const api: PathApi = platform === 'win32' ? nodePath.win32 : nodePath.posix;
  const inside = (child: string, parent: string): boolean => isInsidePath(child, parent, platform);

  /** A folder named by the policy, resolved the same way as a request so the two can be compared. */
  const rootOf = async (folder: string): Promise<string | null> => {
    if (folder === '' || !api.isAbsolute(folder)) return null;
    const found = await canonical(api.resolve(folder), api);
    // A policy folder that cannot be resolved is still honoured as written: for a denied folder that fails closed.
    return found.ok ? found.path : api.resolve(folder);
  };
  const rootsOf = async (folders: readonly string[]): Promise<string[]> => {
    const out: string[] = [];
    for (const folder of folders) {
      const root = await rootOf(folder);
      if (root !== null) out.push(root);
    }
    return out;
  };

  let rootsPromise: Promise<Roots> | undefined;
  const roots = (): Promise<Roots> => {
    rootsPromise ??= (async () => ({
      workspace: (await rootOf(policy.workspaceRoot)) ?? api.resolve(policy.workspaceRoot),
      scratch: await rootOf(policy.scratchDir),
      state: await rootOf(policy.stateDir),
      denied: await rootsOf(policy.deniedPaths),
      readOnly: await rootsOf(policy.readOnlyPaths),
      writable: await rootsOf(policy.writablePaths),
      readable: await rootsOf(policy.readablePaths),
    }))();
    return rootsPromise;
  };

  const relativeTo = (workspace: string, abs: string): string => {
    if (!inside(abs, workspace)) return abs;
    const rel = abs.length === workspace.length ? '' : abs.slice(workspace.endsWith(api.sep) ? workspace.length : workspace.length + 1);
    return api.sep === '/' ? rel : rel.split(api.sep).join('/');
  };

  let workspaceShown = api.resolve(policy.workspaceRoot);

  return {
    root: policy.workspaceRoot,

    async resolve(input: string, intent: PathIntent): Promise<ResolvedPath> {
      if (typeof input !== 'string' || input.includes('\0')) return { ok: false, refusal: UNUSABLE_PATH_REFUSAL };
      const r = await roots();
      workspaceShown = r.workspace;
      const asked = input.trim() === '' ? '.' : input;
      // `..` is folded here, in one pass. What is left names one place, and that place is what gets checked.
      const lexical = api.resolve(r.workspace, asked);
      if (platform === 'win32' && windowsAlias(lexical)) return { ok: false, refusal: UNUSABLE_PATH_REFUSAL };
      // Only what the request itself names: the folders above the workspace are the owner's and exist already.
      if (platform === 'win32' && hasWindowsDeviceName(api.relative(r.workspace, lexical))) return { ok: false, refusal: RESERVED_NAME_REFUSAL };

      let found: Canonical;
      if (intent === 'delete') {
        // A delete acts on the name itself: deleting a link removes the link, so its last part is not followed.
        const parent = await canonical(api.dirname(lexical), api);
        const name = api.basename(lexical);
        if (!parent.ok || name === '') found = parent;
        else found = { ok: true, path: parent.path.endsWith(api.sep) ? parent.path + name : parent.path + api.sep + name };
      } else {
        found = await canonical(lexical, api);
      }
      if (!found.ok) return { ok: false, refusal: found.reason === 'unusable' ? UNUSABLE_PATH_REFUSAL : UNCHECKABLE_PATH_REFUSAL };
      const abs = found.path;
      const writes = intent === 'write' || intent === 'delete';
      const ok = (): ResolvedPath => ({ ok: true, abs, rel: relativeTo(r.workspace, abs), insideWorkspace: inside(abs, r.workspace) });

      // The undo history is never the bot's to read or change.
      if (r.state !== null && inside(abs, r.state)) return { ok: false, refusal: refusalText('protectedPath') };
      // Scratch holds spill files: the one part of the app's own data a bot may read, and never write.
      if (r.scratch !== null && inside(abs, r.scratch)) return writes ? { ok: false, refusal: READ_ONLY_REFUSAL } : ok();
      // Denied folders win over everything else, for reading and writing, whatever the mode.
      if (r.denied.some((folder) => inside(abs, folder))) return { ok: false, refusal: refusalText('protectedPath') };
      // Removing a folder that holds a protected one would remove the protected one with it.
      if (intent === 'delete' && r.denied.some((folder) => inside(folder, abs))) return { ok: false, refusal: refusalText('protectedPath') };
      if (writes && r.readOnly.some((folder) => inside(abs, folder))) return { ok: false, refusal: READ_ONLY_REFUSAL };

      if (inside(abs, r.workspace)) return ok();
      if (r.writable.some((folder) => inside(abs, folder))) return ok();
      if (r.readable.some((folder) => inside(abs, folder))) return writes ? { ok: false, refusal: READ_ONLY_REFUSAL } : ok();
      return { ok: false, refusal: refusalText('outsideWorkspace') };
    },

    relative(abs: string): string {
      return relativeTo(workspaceShown, abs);
    },
  };
}
