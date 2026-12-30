import { createHash, randomBytes } from 'node:crypto';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { release as osRelease } from 'node:os';
import { dirname, join, win32 } from 'node:path';
import { EngineId } from '../../shared/engines';
import { WORKTREE_DIRNAME } from '../../shared/review';
import { RunnerCapabilities as RunnerCapabilitiesSchema } from '../../shared/sandbox';
import type { CommandResult, RunnerCapabilities, SandboxPolicy } from '../../shared/sandbox';
import type { Log } from '../contracts';
import { writeFileAtomic } from '../fsRetry';
import { buildChildEnv } from './env';
import { containedCwdMarker, containedDiagnosticLines, containedPowershellDiagnostics } from './interpreters';
import { startLongProcess } from './longProcess';
import { spawnBounded } from './proc';
import { findWindowsProgram, hostSpawnLookup, resolveSpawn } from './winCommand';
import type { ResolvedSpawn } from './winCommand';
import { REAL_WIN_TREE_OPS } from './winTree';

/**
 * The command container on Windows: an AppContainer, set up and held by the
 * app's own helper program (native/waivebot-run/WaivebotRun.cs, shipped as
 * waivebot-run.exe).
 *
 * What holds a command in:
 *
 * - Files. An AppContainer process is refused wherever neither its own
 *   identity nor the group "ALL APPLICATION PACKAGES" is named in a folder's
 *   access list. The helper names the container on exactly the folders this
 *   file lists for it (the bot's folder and scratch folder to change, a few
 *   tool folders to read) and nowhere else. The Windows folder and Program
 *   Files are readable by every such process; the owner's profile, other
 *   apps' data and the rest of the disk are not.
 * - Network. With the bot's internet off the container gets no capability
 *   and so no network at all; otherwise it gets the two that mean "the
 *   internet" and "the home or office network". A list of allowed sites
 *   cannot be enforced per site here, so it is treated as off, as the Linux
 *   container does. Loopback is blocked in both cases, by Windows.
 * - Stopping. The helper holds the program in a job object that ends
 *   everything in it when the helper goes. Stop ends the helper.
 *
 * Nothing above is believed because of the Windows version. Each time the
 * agent host starts, the helper's self-test tries all of it for real, and the
 * container is in force only when every attempt came out as it must.
 * Otherwise commands run as before stage 3: uncontained, each one asking
 * first. The last result is remembered and used at once at the next start,
 * while the test runs again in the background ("The result that is
 * remembered between starts" below says why that is safe and what the
 * result is tied to).
 *
 * Known limits (also in SECURITY.md):
 * - A tool installed outside the Windows folder and Program Files runs in
 *   here only when its folder was passed as readable. The app passes the
 *   folders of the shell, Git and Node it found, of the program being
 *   started, and of Python for a command that names it; any other such tool
 *   is "not found" inside. A folder whose access list the owner's account
 *   may not change (an administrator made it) stays closed: the command runs
 *   without it, and the result says what an administrator can do once.
 * - Python's `tempfile.mkdtemp` and `TemporaryDirectory` fail inside: from
 *   3.12.4 on they make a folder that only the user's own account may open,
 *   and the container is not the user's account. cmd's `del` fails too; why
 *   is not known (`ren`, `move` and `rd` work, and so does Remove-Item).
 * - Access entries stay on the disk until they are taken off again. What was
 *   asked for is written down before each start (`GrantRegistry`), and
 *   `revoke` removes it.
 * - A protected place INSIDE a folder the container was given (a `.secrets`
 *   folder in the workspace) is closed by cutting it off from what the folder
 *   hands down, not by a Deny entry: Windows does not honour a Deny entry that
 *   names a container (a contained PowerShell was seen to read the file). The
 *   helper rewrites the place's access list (`Seals` in WaivebotRun.cs says
 *   exactly how, and what is kept) and `revoke` puts it back. While it is
 *   closed, a change the owner makes to the folders above does not reach it.
 *   A place that is created only after a command has started is open to that
 *   command; it is closed before the next one starts.
 * - Programs that need the NUL device do not work inside where the container
 *   may not open it: Git for Windows (it opens NUL for reading and writing at
 *   every start) and `> nul` in cmd. On the CI machine (Windows build 26100)
 *   the device is closed to the container altogether. Each check measures it
 *   (the self-test's `devices` line, `nulClosedInside`), and where it is
 *   closed the capabilities say so (`nulDeviceClosed`), the note for the
 *   owner says so and the bot is told. Nothing makes such a program run
 *   inside. For Git alone the owner decided another route: a Git command
 *   is asked about every time and runs outside the container on that yes,
 *   never unattended (tools/builtin/gitRoute.ts, `runOutside` in runner.ts).
 * - A command cannot reach a program listening on this computer (a local
 *   model server): loopback is closed to it, and no exemption is added.
 * - An AppContainer is not a virtual machine.
 * - A program inside cannot, as a rule, even see that the folders ABOVE the
 *   ones it was given exist. PowerShell is therefore put into its working
 *   folder by the command line itself (`containedPowershellPrelude`), and
 *   Node is told not to follow links (`containedEnv`). Other programs that
 *   walk their own path from the drive down may fail inside.
 *
 * The parts that decide are pure and take the Windows facts as arguments, so
 * they are tested on any system. NOT VERIFIED ON A DESKTOP: the helper and
 * the real calls have only ever run on the hosted Windows CI runner.
 */

// ---------------------------------------------------------------------------
// The helper's contract (kept in step with WaivebotRun.cs)
// ---------------------------------------------------------------------------

/** Exit codes at and above this, up to HELPER_EXIT_LAST, are the helper's own; see ExitCodes in WaivebotRun.cs. */
export const HELPER_EXIT_BASE = 0x7f00;
export const HELPER_EXIT_LAST = 0x7f3f;
/** What the helper's self-test must say it is. Raised together with `Program.Version` in the helper. */
export const HELPER_VERSION = 'waivebot-run 7';
/** Which desktop a contained program is started on: one of its own, or that of the person at the computer (where this PC does not manage the first). */
export type ContainerDesk = 'own' | 'person';
const HELPER_EXIT_TIMEOUT = HELPER_EXIT_BASE + 7;

export function isHelperExit(code: number | null): boolean {
  return code !== null && code >= HELPER_EXIT_BASE && code <= HELPER_EXIT_LAST;
}

/** The request file the helper reads. Field for field what `Request` in WaivebotRun.cs documents. */
export interface HelperRequest {
  version: 2;
  nonce: string;
  container: string;
  program: string;
  commandLine: string;
  cwd: string;
  env: Record<string, string>;
  readWrite: string[];
  readOnly: string[];
  /** Folders of programs, to read. One the owner's account may not open to a container is passed over, not a failure. */
  readTools: string[];
  /** Where the helper writes down which of `readTools` stayed closed, one to a line. Nothing is written when none did. */
  closedFile: string;
  /** Protected places inside a granted folder, closed to the container altogether. */
  sealAll: string[];
  /** Places inside a writable folder that the container may read and not change. */
  sealWrite: string[];
  /** Places closed for this container by an earlier start that are not protected any more: put back as `--revoke` would. */
  unseal: string[];
  /** Where the helper writes down what each such place looked like before, to put it back on `--revoke`. */
  sealDir: string;
  network: 'none' | 'internet';
  timeoutMs: number;
  maxProcesses: number;
  memoryLimitMb: number;
  protectedRoots: string[];
  announceReady: boolean;
  desk: ContainerDesk;
}

/** The helper's own complaint in what a start printed, or null: `waivebot-run:<nonce>:<step>: sentence`. */
export function helperFailure(stderr: string, nonce: string): { step: string; message: string } | null {
  const marker = `waivebot-run:${nonce}:`;
  for (const line of stderr.split(/\r?\n/)) {
    if (!line.startsWith(marker)) continue;
    const rest = line.slice(marker.length);
    const step = /^[a-z]+/.exec(rest)?.[0] ?? 'unknown';
    if (step === 'ready') continue;
    return { step, message: rest.slice(step.length).replace(/^:\s*/, '').slice(0, 2000) };
  }
  return null;
}

// ---------------------------------------------------------------------------
// The command line
// ---------------------------------------------------------------------------

/** One argument written so that the usual Windows rules (the C runtime's, .NET's) read it back unchanged. */
export function quoteWindowsArg(arg: string): string {
  if (arg !== '' && !/[ \t"]/.test(arg)) return arg;
  let out = '"';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === '\\') {
      backslashes += 1;
      continue;
    }
    // Backslashes only matter in front of a quote: there each is doubled, and the quote gets one of its own.
    out += ch === '"' ? `${'\\'.repeat(backslashes * 2 + 1)}"` : `${'\\'.repeat(backslashes)}${ch}`;
    backslashes = 0;
  }
  return `${out}${'\\'.repeat(backslashes * 2)}"`;
}

/**
 * The finished command line for what `resolveSpawn` answered: the program first, then its arguments. For a
 * `.cmd` file the arguments are already one line written for cmd.exe (winCommand.ts) and are passed untouched,
 * exactly as the ordinary process starter passes them.
 */
export function windowsCommandLine(how: ResolvedSpawn): string {
  if (how.windowsVerbatimArguments === true) return [/\s/.test(how.file) ? `"${how.file}"` : how.file, ...how.args].join(' ');
  return [how.file, ...how.args].map(quoteWindowsArg).join(' ');
}

// ---------------------------------------------------------------------------
// Which folders a container may reach
// ---------------------------------------------------------------------------

/** The facts about this PC the decisions need, given by the caller so they can be made up in a test. */
export interface WindowsFolders {
  /** C:\Windows. */
  systemRoot: string;
  /** C:\Program Files and its 32-bit twin. */
  programFiles: string[];
  /** The owner's profile folder (C:\Users\name). */
  homeDir: string;
  /** Folders that are never granted, nor any folder that holds one: the app's own data folder. */
  protectedRoots: string[];
}

const lower = (path: string): string => path.toLowerCase();

/** The path in full, without a trailing separator (a drive root keeps its own). */
function normalize(path: string): string {
  const full = win32.resolve(path);
  const root = win32.parse(full).root;
  return full.length > root.length ? full.replace(/[\\/]+$/, '') : full;
}

/** A drive letter, a colon and a separator: the only kind of path a container is ever given. `IsFullPath` in the helper says the same. */
export function isFullWindowsPath(path: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(path);
}

/** Whether `child` is `parent` or lies under it, by Windows rules (no difference between upper and lower case). */
export function isInsideWin(child: string, parent: string): boolean {
  const a = lower(normalize(child));
  const b = lower(normalize(parent));
  return a === b || a.startsWith(b.endsWith('\\') ? b : `${b}\\`);
}

/** The folders of this PC as its environment names them. */
export function windowsFoldersFrom(env: Record<string, string | undefined>, homeDir: string, protectedRoots: readonly string[]): WindowsFolders {
  const get = (name: string): string | undefined => {
    const upper = name.toUpperCase();
    for (const [key, value] of Object.entries(env)) if (key.toUpperCase() === upper && value !== undefined && value !== '' && win32.isAbsolute(value)) return value;
    return undefined;
  };
  const programFiles = [get('ProgramFiles'), get('ProgramFiles(x86)'), get('ProgramW6432')].filter((value): value is string => value !== undefined);
  return {
    systemRoot: get('SystemRoot') ?? get('windir') ?? 'C:\\Windows',
    programFiles: programFiles.length > 0 ? [...new Set(programFiles)] : ['C:\\Program Files', 'C:\\Program Files (x86)'],
    homeDir,
    protectedRoots: [...protectedRoots],
  };
}

/** Every AppContainer may read these already: no entry is needed, and none is ever written there. */
export function alreadyReadable(path: string, folders: WindowsFolders): boolean {
  return [folders.systemRoot, ...folders.programFiles].some((folder) => isInsideWin(path, folder));
}

/**
 * Why a place must never carry an entry for a container, or null. The helper applies the same rules again
 * (`Grants.RefusalFor`): an access entry is permanent, so neither side trusts the other to have checked.
 */
export function grantRefusal(path: string, folders: WindowsFolders): string | null {
  // Asked of the path as it was written, before anything else. Normalizing completes a relative path from the
  // folder the app happens to stand in (on Windows that gives a perfectly good-looking full path), and a grant
  // must never land on a place nobody named.
  if (/^[\\/]{2}/.test(path)) return 'it is on a network share';
  if (!isFullWindowsPath(path)) return 'it is not a full path on a drive';
  const full = normalize(path);
  if (full.startsWith('\\\\')) return 'it is on a network share';
  if (!/^[A-Za-z]:\\/.test(full)) return 'it is not a full path on a drive';
  if (lower(win32.parse(full).root) === lower(full)) return 'it is a whole drive';
  if (alreadyReadable(full, folders)) return 'it is the Windows folder or Program Files, or inside one of them';
  if (isInsideWin(folders.homeDir, full)) return 'it is your profile folder, or a folder that holds it';
  if (folders.protectedRoots.some((root) => isInsideWin(root, full))) return 'it is the app’s own data folder, or a folder that holds it';
  return null;
}

/** How a tool's folder is looked at. Given by the caller so the Windows rules can be tested anywhere. */
export interface DiskLookup {
  isDir(path: string): boolean;
  exists(path: string): boolean;
  /** The path with links followed, or the path itself when that cannot be done. */
  real(path: string): string;
}

/**
 * The folder a tool needs readable to run, from the program file that was found.
 *
 * Node, Python and most tools: the folder the program is in. Git for Windows: `cmd\git.exe` is only a starter
 * for `mingw64\bin\git.exe`, which loads libraries and helpers from all over the installation, so the whole
 * installation folder is taken. The file is resolved first: a version manager keeps the real program somewhere
 * else (under the owner's profile) and leaves a link in a folder on PATH.
 */
export function toolDirFor(file: string, disk: DiskLookup): string {
  const real = disk.real(file);
  const dir = win32.dirname(real);
  if (!/^git(\.exe)?$/i.test(win32.basename(real))) return dir;
  const parent = win32.dirname(dir);
  const name = win32.basename(dir).toLowerCase();
  let root: string | null = null;
  if (name === 'cmd') root = parent;
  else if (name === 'bin') root = /^(mingw64|mingw32|clangarm64|usr)$/i.test(win32.basename(parent)) ? win32.dirname(parent) : parent;
  if (root === null || lower(win32.parse(root).root) === lower(root)) return dir;
  return disk.isDir(win32.join(root, 'mingw64')) || disk.isDir(win32.join(root, 'usr')) || disk.isDir(win32.join(root, 'clangarm64')) ? root : dir;
}

/**
 * The folders to list as readable for the programs the app found (the shell, Git, Node, and the program being
 * started). A folder every container can read anyway is left out, and so is one that must never be
 * granted (a program lying loose in the profile folder): a tool there does not run inside the container.
 */
export function collectToolDirs(files: readonly string[], folders: WindowsFolders, disk: DiskLookup): string[] {
  const out: string[] = [];
  for (const file of files) {
    if (!isFullWindowsPath(file)) continue;
    const dir = normalize(toolDirFor(file, disk));
    if (alreadyReadable(dir, folders) || grantRefusal(dir, folders) !== null || !disk.isDir(dir)) continue;
    if (!out.some((seen) => lower(seen) === lower(dir))) out.push(dir);
  }
  return out;
}

export interface GrantPlan {
  readWrite: string[];
  readOnly: string[];
  /**
   * The folders of programs (Git, Node, Python, the shell), to read. Kept apart from `readOnly` because opening
   * one may fail and the command runs all the same: a program that an administrator installed outside Program
   * Files lies in a folder whose access list the owner's own account cannot change.
   */
  readTools: string[];
  /** Protected places inside a granted folder: closed to the container (the helper cuts them off from what the folder hands down). */
  denyAll: string[];
  /** Places inside a writable folder that must stay unchanged: closed in the same way, with reading left open. */
  denyWrite: string[];
}

export interface GrantInput {
  /** Resolved. The one folder that must be grantable; without it nothing runs. */
  workspaceRoot: string;
  /** Resolved. Home, temp and the like for the program; lies inside the app's data folder. */
  scratchDir: string;
  writablePaths: readonly string[];
  readablePaths: readonly string[];
  deniedPaths: readonly string[];
  readOnlyPaths: readonly string[];
  toolDirs: readonly string[];
}

export type GrantPlanResult = { ok: true; plan: GrantPlan } | { ok: false; reason: string };

function uniqueWin(paths: readonly string[]): string[] {
  const out: string[] = [];
  for (const path of paths) if (!out.some((seen) => lower(seen) === lower(path))) out.push(path);
  return out;
}

/** Only a path that was written in full is ever looked at (see grantRefusal): a relative one names no place. */
function written(paths: readonly string[]): string[] {
  return paths.filter((path) => isFullWindowsPath(path) || /^[\\/]{2}/.test(path)).map(normalize);
}

/** The folders a container is opened to beside its own: what the owner added for the bot, or an add-on's. */
export interface MoreFolders {
  write: string[];
  read: string[];
}

/**
 * Those of the further folders that are really opened. One that is protected by now (it became another bot's own
 * folder, or lies in one), is gone, or is a place no container is let into, is not among them.
 */
export function moreFolders(input: GrantInput, folders: WindowsFolders, disk: DiskLookup): MoreFolders {
  const denied = written(input.deniedPaths);
  const opened = (paths: readonly string[]): string[] => uniqueWin(written(paths)).filter((path) => !denied.some((hidden) => isInsideWin(path, hidden)) && grantRefusal(path, folders) === null && disk.exists(path));
  const write = opened(input.writablePaths).filter((path) => disk.isDir(path));
  return { write, read: opened(input.readablePaths).filter((path) => !write.some((other) => lower(other) === lower(path))) };
}

/**
 * What one start may reach, from the policy main resolved.
 *
 * - Changeable: the workspace, the scratch folder and the extra folders the owner made writable.
 * - Readable: the extra folders the owner made readable, and the tool folders.
 * - Everything else is denied simply by not being listed. The policy's protected places need an entry only
 *   when they lie INSIDE a listed folder (a browser profile under a workspace that is a whole AppData folder):
 *   there the place is cut off from what the folder hands down, so the folder's entry for the container never
 *   reaches it. Places a bot may read but not change (shell profiles, start-up folders) are cut off in the same
 *   way and get an entry that lets the container read. Only a place that exists can be closed; the plan is made
 *   anew before every start, so a place created since is closed from the next start on.
 *
 * A protected place is never listed as readable or changeable, whatever else names it. The answer is a refusal
 * when the workspace itself is somewhere no container may be let into (a network share, a whole drive).
 */
export function planGrants(input: GrantInput, folders: WindowsFolders, disk: DiskLookup): GrantPlanResult {
  const early = grantRefusal(input.workspaceRoot, folders);
  if (early !== null) return { ok: false, reason: `the bot’s folder cannot be opened to the container: ${early}` };
  const workspace = normalize(input.workspaceRoot);
  const denied = uniqueWin(written(input.deniedPaths));
  const isDenied = (path: string): boolean => denied.some((hidden) => isInsideWin(path, hidden));
  const scratch = isFullWindowsPath(input.scratchDir) ? normalize(input.scratchDir) : workspace;

  // The scratch folder lies inside the app's data folder, which is on the denied list as a whole: it is opened
  // by name, as the file tools open it, and everything around it stays closed.
  const more = moreFolders(input, folders, disk);
  const readWrite: string[] = [];
  for (const path of uniqueWin([workspace, scratch, ...more.write])) {
    if (grantRefusal(path, folders) !== null || !disk.isDir(path)) continue;
    readWrite.push(path);
  }
  if (!readWrite.some((path) => lower(path) === lower(workspace))) return { ok: false, reason: 'the bot’s folder does not exist' };
  // A folder inside another writable one inherits its entry; listing it again would only add noise to the disk.
  const rw = readWrite.filter((path) => !readWrite.some((other) => lower(other) !== lower(path) && isInsideWin(path, other)));

  // Without a folder that lies in one that is opened to be changed, or in another of the list.
  const wantedFrom = (paths: readonly string[], opened: readonly string[]): string[] =>
    uniqueWin(paths).filter((path) => !isDenied(path) && !alreadyReadable(path, folders) && grantRefusal(path, folders) === null && disk.exists(path) && !opened.some((root) => isInsideWin(path, root)));
  const toRead = (paths: readonly string[], opened: readonly string[]): string[] => {
    const wanted = wantedFrom(paths, opened);
    return wanted.filter((path) => !wanted.some((other) => lower(other) !== lower(path) && isInsideWin(path, other)));
  };
  const ro = toRead(more.read, rw);
  // A program's folder inside another program's is kept: the outer one may stay closed where the inner one need not.
  // One with a protected place inside that holds a folder of this start (this bot works in a corner of another bot's
  // folder, which lies in Python's) stays closed: that place could not be closed without closing the corner too, and
  // a program is not worth what lies in it.
  const tools = wantedFrom(written(input.toolDirs), [...rw, ...ro]).filter(
    (tool) => !denied.some((path) => disk.exists(path) && isInsideWin(path, tool) && [...rw, ...ro].some((root) => isInsideWin(root, path))),
  );
  const listed = [...rw, ...ro, ...tools];

  const strictlyInside = (path: string, roots: readonly string[]): boolean => roots.some((root) => lower(root) !== lower(path) && isInsideWin(path, root));
  // A protected place that holds a listed folder (the data folder around the scratch folder) cannot be refused
  // as a whole without closing the listed folder too; it is not listed, which closes the rest of it.
  const denyAll = denied.filter((path) => disk.exists(path) && strictlyInside(path, listed) && !listed.some((root) => isInsideWin(root, path)));
  const denyWrite = uniqueWin(written(input.readOnlyPaths)).filter((path) => disk.exists(path) && strictlyInside(path, rw) && !denyAll.some((hidden) => isInsideWin(path, hidden)));
  return { ok: true, plan: { readWrite: rw, readOnly: ro, readTools: tools, denyAll, denyWrite } };
}

/**
 * The same plan, with the protected places closed that lie in a folder this start does not ask for and that the
 * container can enter all the same (`open`): one an earlier start had opened, since entries stay on the disk, or
 * one that every container may read. Without this, a command that does not name Python would have a protected
 * place in Python's folder opened again as "no longer in need of it" (`unsealedFor`).
 */
export function closedInOpenFolders(plan: GrantPlan, deniedPaths: readonly string[], open: readonly string[], disk: DiskLookup): GrantPlan {
  const listed = [...plan.readWrite, ...plan.readOnly, ...plan.readTools];
  const denied = uniqueWin(written(deniedPaths)).filter((path) => disk.exists(path) && !listed.some((root) => isInsideWin(root, path)));
  const others = uniqueWin(written(open)).filter((path) => !listed.some((root) => isInsideWin(path, root)));
  const closed = [
    ...denied.filter((path) => others.some((folder) => isInsideWin(path, folder))),
    // A folder with an entry that lies in a place protected by now.
    ...others.filter((folder) => disk.exists(folder) && denied.some((path) => isInsideWin(folder, path))),
  ];
  const added = uniqueWin(closed).filter((path) => !plan.denyAll.some((other) => lower(other) === lower(path)));
  return added.length === 0 ? plan : { ...plan, denyAll: [...plan.denyAll, ...added] };
}

/**
 * The name of the AppContainer profile for one owner (a bot, an add-on server, a coding program) working in one
 * folder, with these further folders, under one installation of the app. A right stays on the disk under the
 * container's name until it is taken off, so a start that may do less must not go by the same name: a container
 * made for a bot's review copy never carries the rights of the container made for its real folder, a bot
 * moved to a new folder does not take its old rights along, and one that lost a folder, or may only read it now,
 * has no way into it from its next command on. The same holds for a task that may use fewer folders than its bot.
 */
export function containerNameFor(dataDir: string, owner: string, workspaceRoot: string, more: MoreFolders): string {
  const names = (paths: readonly string[]): string => JSON.stringify(paths.map((path) => lower(normalize(path))).sort());
  const key = [lower(normalize(dataDir)), owner, lower(normalize(workspaceRoot)), names(more.write), names(more.read)].join('\n');
  return `waivebot.${createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 40)}`;
}

/** How many processes one container may hold at once. A build starts many; a fork bomb starts more. */
export const CONTAINER_MAX_PROCESSES = 512;
/** How much longer than the app's own time limit the helper's backstop limit is. The app's limit is the one that reports. */
const HELPER_LIMIT_SLACK_MS = 15_000;

export interface RequestInput {
  nonce: string;
  container: string;
  how: ResolvedSpawn;
  cwd: string;
  env: Record<string, string>;
  plan: GrantPlan;
  /** The bot's (or the program's) network rule. Anything but "unrestricted" is no network at all. */
  network: SandboxPolicy['network']['mode'];
  /** The app's own limit for this start; 0 for a program that keeps running. */
  timeoutMs: number;
  protectedRoots: readonly string[];
  announceReady: boolean;
  desk: ContainerDesk;
  /** The folder for the helper's records of closed places (in the app's data folder). */
  sealDir: string;
  /** The file for the program folders that stayed closed (beside the request file). */
  closedFile: string;
  /** Places closed for this container earlier that the plan no longer protects (`unsealedFor`). */
  unseal?: readonly string[];
}

export function buildHelperRequest(input: RequestInput): HelperRequest {
  return {
    version: 2,
    nonce: input.nonce,
    container: input.container,
    program: input.how.file,
    commandLine: windowsCommandLine(input.how),
    cwd: input.cwd,
    env: { ...input.env },
    readWrite: [...input.plan.readWrite],
    readOnly: [...input.plan.readOnly],
    readTools: [...input.plan.readTools],
    closedFile: input.closedFile,
    sealAll: [...input.plan.denyAll],
    sealWrite: [...input.plan.denyWrite],
    unseal: [...(input.unseal ?? [])],
    sealDir: input.sealDir,
    // A list of allowed sites cannot be enforced per site by an AppContainer, so it is "none", never "internet".
    network: input.network === 'unrestricted' ? 'internet' : 'none',
    timeoutMs: input.timeoutMs > 0 ? Math.min(input.timeoutMs + HELPER_LIMIT_SLACK_MS, 0x7fffff00) : 0,
    maxProcesses: CONTAINER_MAX_PROCESSES,
    memoryLimitMb: 0,
    protectedRoots: [...input.protectedRoots],
    announceReady: input.announceReady,
    desk: input.desk,
  };
}

// ---------------------------------------------------------------------------
// The record of what was granted
// ---------------------------------------------------------------------------

export interface GrantRecord {
  /** Who the container is for: a bot id, `mcp-<server id>` or `engine-<id>`. */
  owner: string;
  workspaceRoot: string;
  /** Every place an entry for this container was ever asked for. */
  paths: string[];
  /** Every protected place inside a granted folder that was ever closed for this container. Left out when there is none. */
  sealed?: string[];
  /**
   * The further folders its name stands for. Missing in a record of an earlier version of the app, which used one
   * container whatever the folders were: nothing starts under such a name any more.
   */
  more?: MoreFolders;
}

export interface GrantRegistryData {
  version: 1;
  containers: Record<string, GrantRecord>;
}

export const EMPTY_REGISTRY: GrantRegistryData = { version: 1, containers: {} };

/** Reads what was written; anything unreadable is an empty record, never a crash. */
export function parseRegistry(text: string): GrantRegistryData {
  try {
    const raw = JSON.parse(text) as { version?: unknown; containers?: unknown };
    if (raw.version !== 1 || typeof raw.containers !== 'object' || raw.containers === null) return { version: 1, containers: {} };
    const containers: Record<string, GrantRecord> = {};
    for (const [name, value] of Object.entries(raw.containers as Record<string, unknown>)) {
      const entry = value as { owner?: unknown; workspaceRoot?: unknown; paths?: unknown; sealed?: unknown; more?: { write?: unknown; read?: unknown } | null } | null;
      if (!/^waivebot\.[a-z0-9.-]{1,54}$/.test(name) || entry === null || typeof entry !== 'object') continue;
      if (typeof entry.owner !== 'string' || typeof entry.workspaceRoot !== 'string' || !Array.isArray(entry.paths)) continue;
      const text = (list: unknown[]): string[] => list.filter((path): path is string => typeof path === 'string' && path !== '');
      const closed = Array.isArray(entry.sealed) ? text(entry.sealed) : [];
      const more = Array.isArray(entry.more?.write) && Array.isArray(entry.more.read) ? { write: text(entry.more.write), read: text(entry.more.read) } : undefined;
      containers[name] = { owner: entry.owner, workspaceRoot: entry.workspaceRoot, paths: text(entry.paths), ...(closed.length > 0 ? { sealed: closed } : {}), ...(more !== undefined ? { more } : {}) };
    }
    return { version: 1, containers };
  } catch {
    return { version: 1, containers: {} };
  }
}

/**
 * The record with these places added for this container: `paths` carry an entry for it, `sealed` are protected
 * places closed for it. Returns the same object when nothing is new.
 */
export function recordGrants(data: GrantRegistryData, container: string, owner: string, workspaceRoot: string, paths: readonly string[], sealed: readonly string[] = [], more?: MoreFolders): GrantRegistryData {
  const existing = data.containers[container];
  const known = existing?.paths ?? [];
  const knownSealed = existing?.sealed ?? [];
  const added = uniqueWin(paths).filter((path) => !known.some((seen) => lower(seen) === lower(path)));
  const addedSealed = uniqueWin(sealed).filter((path) => !knownSealed.some((seen) => lower(seen) === lower(path)));
  if (existing !== undefined && added.length === 0 && addedSealed.length === 0 && existing.owner === owner && (more === undefined || existing.more !== undefined)) return data;
  const allSealed = [...knownSealed, ...addedSealed];
  const standsFor = more ?? existing?.more;
  return { version: 1, containers: { ...data.containers, [container]: { owner, workspaceRoot, paths: [...known, ...added], ...(allSealed.length > 0 ? { sealed: allSealed } : {}), ...(standsFor !== undefined ? { more: standsFor } : {}) } } };
}

/**
 * Several bots can work in the same folder, each in a container of its own, and need not be kept out of the
 * same places. A place that was closed for one container is cut off from what its folder hands down, so
 * ANOTHER container that has the folder, and is itself allowed into the place, would find it closed too. This
 * names such places for the container that is about to start, so that the helper writes an entry for it on the
 * place itself: to change, where its folder is one it may change; to read, where it may only read the folder or
 * must leave the place unchanged. A place this container is kept out of as well is never named.
 */
export function reopenedFor(plan: GrantPlan, data: GrantRegistryData, container: string): { readWrite: string[]; readOnly: string[] } {
  const closedForOthers = uniqueWin(
    Object.entries(data.containers)
      .filter(([name]) => name !== container)
      .flatMap(([, record]) => record.sealed ?? []),
  );
  const strictlyInside = (path: string, roots: readonly string[]): boolean => roots.some((root) => lower(root) !== lower(path) && isInsideWin(path, root));
  const readWrite: string[] = [];
  const readOnly: string[] = [];
  for (const place of closedForOthers) {
    if (plan.denyAll.some((hidden) => isInsideWin(place, hidden))) continue;
    // Closed for this container too, with reading left open: its own entry there is written by the helper.
    if (plan.denyWrite.some((kept) => lower(kept) === lower(place))) continue;
    if (strictlyInside(place, plan.denyWrite)) readOnly.push(place);
    else if (strictlyInside(place, plan.readWrite)) readWrite.push(place);
    else if (strictlyInside(place, [...plan.readOnly, ...plan.readTools])) readOnly.push(place);
  }
  return { readWrite, readOnly };
}

/**
 * The places that were closed for this container by an earlier start and that its plan no longer protects (the
 * owner took a folder off the protected list): the helper opens them to their folder again before the start,
 * exactly as taking all of the container's rights away would. They stay in the record; asking again for a place
 * that is already open costs nothing.
 */
export function unsealedFor(plan: GrantPlan, record: GrantRecord | undefined): string[] {
  const closedNow = [...plan.denyAll, ...plan.denyWrite];
  return (record?.sealed ?? []).filter((place) => !closedNow.some((path) => lower(path) === lower(place)));
}

export function forgetContainer(data: GrantRegistryData, container: string): GrantRegistryData {
  if (data.containers[container] === undefined) return data;
  const containers = { ...data.containers };
  delete containers[container];
  return { version: 1, containers };
}

/**
 * The containers whose rights should be taken off the disk: the owner is no longer in the app (a deleted bot, a
 * removed add-on), or the folder the container was made for is gone (a review copy that was merged or thrown
 * away, a workspace that was deleted).
 */
export function staleContainers(data: GrantRegistryData, liveOwners: ReadonlySet<string>, folderExists: (path: string) => boolean): string[] {
  return Object.entries(data.containers)
    .filter(([, record]) => !liveOwners.has(record.owner) || !folderExists(record.workspaceRoot))
    .map(([name]) => name);
}

/**
 * Everyone a container may still be for: each bot, each add-on server (`mcp-<id>`, as its policy is labelled)
 * and each coding program (`engine-<id>`). A container recorded for anyone else belongs to something that was
 * removed from the app.
 */
export function containerOwners(settings: { bots: readonly { id: string }[]; mcp: { servers: readonly { id: string }[] } }): Set<string> {
  return new Set([...settings.bots.map((bot) => bot.id), ...settings.mcp.servers.map((server) => `mcp-${server.id}`), ...EngineId.options.map((id) => `engine-${id}`)]);
}

/** The containers of an earlier version of the app, whose names no start uses any more. */
export function olderContainers(data: GrantRegistryData): string[] {
  return Object.entries(data.containers)
    .filter(([, record]) => record.more === undefined)
    .map(([name]) => name);
}

/** What a bot's commands get in a review copy of its folder: main's `forWorktree`, for telling that container from one nobody uses. */
export function reviewCopyGrants(grants: GrantInput, copy: string): GrantInput {
  return { ...grants, workspaceRoot: copy, writablePaths: [], readablePaths: [...grants.readablePaths, grants.workspaceRoot, ...grants.writablePaths] };
}

function isReviewCopy(path: string, workspaceRoot: string): boolean {
  const holding = lower(win32.join(normalize(workspaceRoot), '.git', WORKTREE_DIRNAME));
  return lower(win32.dirname(normalize(path))) === holding;
}

/**
 * The recorded containers of bots that no command would be started in by the rules of now. `tooMuch`: it is open to
 * a folder the bot may not use any more, may only read now, or no longer works in. `unused`: it only has less than
 * the bot has now (from before a folder was added, or of a task that may use fewer folders than its bot). A bot that is not in `bots` (its rules are not known at the moment) is left alone.
 */
export function surplusContainers(data: GrantRegistryData, bots: ReadonlyMap<string, GrantInput>, dataDir: string, folders: WindowsFolders, disk: DiskLookup): { tooMuch: string[]; unused: string[] } {
  const out = { tooMuch: [] as string[], unused: [] as string[] };
  const among = (paths: readonly string[], path: string): boolean => paths.some((other) => lower(normalize(other)) === lower(normalize(path)));
  for (const [name, record] of Object.entries(data.containers)) {
    const rules = bots.get(record.owner);
    if (rules === undefined) continue;
    const now = isReviewCopy(record.workspaceRoot, rules.workspaceRoot) ? reviewCopyGrants(rules, record.workspaceRoot) : rules;
    const more = moreFolders(now, folders, disk);
    if (name === containerNameFor(dataDir, record.owner, now.workspaceRoot, more)) continue;
    const had = record.more;
    // A folder that is not there at the moment (a disk that was taken out, a build that makes it anew) is missing in
    // the rules too. It says nothing about what the bot may use, and there is nothing to take off it.
    const still = (paths: readonly string[], path: string): boolean => among(paths, path) || !disk.exists(path);
    const less = had !== undefined && among([now.workspaceRoot], record.workspaceRoot) && had.write.every((path) => still(more.write, path)) && had.read.every((path) => still([...more.write, ...more.read], path));
    (less ? out.unused : out.tooMuch).push(name);
  }
  return out;
}

/** The containers of one owner (every folder it ever worked in). */
export function containersOf(data: GrantRegistryData, owner: string): string[] {
  return Object.entries(data.containers)
    .filter(([, record]) => record.owner === owner)
    .map(([name]) => name);
}

// ---------------------------------------------------------------------------
// The self-test, read
// ---------------------------------------------------------------------------

export interface SelfTestLine {
  pass: boolean;
  detail: string;
}

/** The helper's `selftest:<name>:<pass|fail>[:detail]` lines. A name said twice keeps its worst answer. */
export function parseSelfTest(stdout: string): Map<string, SelfTestLine> {
  const out = new Map<string, SelfTestLine>();
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^selftest:([a-z-]+):(pass|fail)(?::(.*))?$/.exec(line.trim());
    if (match === null) continue;
    const name = match[1] as string;
    const pass = match[2] === 'pass';
    const earlier = out.get(name);
    if (earlier !== undefined && !earlier.pass) continue;
    out.set(name, { pass, detail: (match[3] ?? '').slice(0, 2000) });
  }
  return out;
}

/** The two process ids of the tree test: `selftest:pids:<first>:<second>`. */
export function parseTreePids(stdout: string): [number, number] | null {
  const match = /^selftest:pids:(\d+):(\d+)\s*$/m.exec(stdout);
  if (match === null) return null;
  const pids: [number, number] = [Number(match[1]), Number(match[2])];
  return pids.every((pid) => Number.isInteger(pid) && pid > 4) ? pids : null;
}

/**
 * Whether the test settled the question. A container in force always is that. A "no" is one only when each proof gave
 * its line, and one of them failed, or the last two came to their end as well: what stopping leaves running, and the
 * shell, of which at least one was seen to fail. A helper that was held back or ended half-way through has said nothing
 * about this PC.
 */
export function settles(facts: SelfTestFacts, available: boolean): boolean {
  if (available) return true;
  if (!PROOFS.every((proof) => facts.lines.has(proof.name))) return false;
  const failed = PROOFS.some((proof) => facts.lines.get(proof.name)?.pass === false) || facts.listenerConnections > 0 || (facts.tree?.survivors.length ?? 0) > 0;
  return failed || (facts.tree !== null && facts.shellsTried.length > 0 && facts.shellCut !== true);
}

/** Everything the probe found out, before it is turned into capabilities. */
export interface SelfTestFacts {
  helperFound: boolean;
  /** The desktop the test was made on. */
  desk: ContainerDesk;
  /** The self-test's lines; empty when it could not be run. */
  lines: Map<string, SelfTestLine>;
  /** Connections the host's own loopback listener saw while the contained program tried to connect. */
  listenerConnections: number;
  /** The tree test: the two process ids it reported, and which of them were still there after the helper was ended. Null when it did not get that far. */
  tree: { pids: number[]; survivors: number[] } | null;
  /** The shell that ran a command inside the container, or null when none did. */
  shell: string | null;
  /** The shells that were tried. */
  /** Whether a shell was not seen to its own end: out of time, also when it was looked for, or the helper did not start it. */
  shellCut?: boolean;
  shellsTried: string[];
  /** What went wrong outside the proofs themselves (the helper said something, a step threw), for the log and the note. */
  problem?: string;
}

export const CONTAINER_NOTES = {
  ok: 'Commands run inside a protective container (a Windows AppContainer): they can change files only in the bot’s folder, cannot open your other files or protected places, and have no internet unless the bot is allowed to open any website. A list of allowed websites cannot be enforced for commands, so a bot with such a list gets no internet in commands at all. A command cannot reach programs on this computer either (a local model server), and a tool installed in your own profile folder may not be found inside the container. This was checked on this PC when the app started.',
  /** Added to `ok` where the check did not show that commands are away from the screen. */
  screenOpen: 'On this PC a command could see what is on your screen: Windows did not keep it on a desktop of its own.',
  noHelper: 'The protective container for commands is not installed with this copy of the app (its helper program is missing).',
  noShell: 'The protective container works on this PC, but PowerShell could not be started inside it.',
  checking: 'The protective container for commands is being checked on this PC. This takes a moment after the app starts; a bot that needs to run a command waits until it is done.',
  slow: 'The protective container for commands is not used yet: its check on this PC is taking longer than usual and is still running. Until it is done, every command asks you first.',
  unproven: 'The protective container for commands is not used now: it worked on this PC before, but its check could not be run to the end this time. It is tried again.',
  /** Added to `ok` where the check found the NUL device closed to the container. */
  nulClosed: 'On this PC, programs inside the container cannot open the "NUL" device of Windows. Programs that need it do not work inside it: "> nul" in the command prompt is one case. Git is another, so a Git command runs outside the container, where it can reach what your account can, and only after you allow that one command, or, while you are at the app, for a kind of Git command you chose to stop being asked about; scheduled tasks cannot use Git, unless you switched on in Settings that Git goes on while you are away.',
} as const;

/**
 * Whether the self-test found the NUL device closed to a program inside the container: the `devices` line starts
 * with what opening NUL for reading, for writing and for both answered, each "ok" or a Windows error number.
 * True only when it was measured and opening it for both (what Git does) was refused. A helper that did not say,
 * or said something this does not understand, gives false: nothing is claimed that was not measured.
 */
export function nulClosedInside(lines: ReadonlyMap<string, SelfTestLine>): boolean {
  const match = /^NUL r=(\S+) w=(\S+) rw=([^\s;]+)/.exec(lines.get('devices')?.detail ?? '');
  return match !== null && match[3] !== 'ok';
}

/** The answer with no claim at all, and the reason. */
export function containerOff(note: string): RunnerCapabilities {
  return { kind: 'windows-sandbox', available: false, fsWriteConfined: false, fsReadDenied: false, networkOff: false, networkAllowlist: false, processTreeKill: false, verifiedHere: false, note };
}

/**
 * What `exec.status` answers while the first self-test on this PC is still running: nothing is claimed, and
 * `checking` tells whoever asked to ask again. Never the answer a decision is made on.
 */
export const CONTAINER_CHECKING: RunnerCapabilities = { ...containerOff(CONTAINER_NOTES.checking), checking: true };

const PROOFS: readonly { name: string; missing: string }[] = [
  { name: 'write-inside', missing: 'a program inside it could not write to its own folder' },
  { name: 'write-inside-seen', missing: 'a file written inside it did not appear in its folder' },
  { name: 'write-outside', missing: 'a program inside it could write to a folder it was not given' },
  { name: 'write-outside-absent', missing: 'a program inside it wrote a file outside its folder' },
  { name: 'read-canary', missing: 'a program inside it could read a file it was not given' },
  { name: 'loopback', missing: 'a program inside it could connect to this computer although its network was off' },
];

/**
 * The answer once nobody waits for the check any longer, while it goes on (`CHECK_WAIT_MS`). Commands ask then. What
 * nobody is asked about must not take it for "this PC has no container": it is told apart by being this very object.
 */
export const CONTAINER_LATE: RunnerCapabilities = containerOff(CONTAINER_NOTES.slow);
/** The same where the check has ended and settled nothing, on a PC on which the container has worked. Told apart the same way. */
export const CONTAINER_UNPROVEN: RunnerCapabilities = containerOff(CONTAINER_NOTES.unproven);

/**
 * The capabilities the Windows container reports, from what the self-test measured. Each claim is true only when
 * its own proof passed; `available` (and with it "commands need not ask") only when every one of them did and a
 * shell ran inside. With any proof missing the note says which, and the app falls back to asking for every
 * command.
 */
export function capabilitiesFromSelfTest(facts: SelfTestFacts): RunnerCapabilities {
  const base = { kind: 'windows-sandbox' as const, networkAllowlist: false };
  if (!facts.helperFound) return containerOff(CONTAINER_NOTES.noHelper);

  const passed = (name: string): boolean => facts.lines.get(name)?.pass === true;
  const helperOk = facts.lines.get('helper')?.pass === true && facts.lines.get('helper')?.detail === HELPER_VERSION;
  const fsWriteConfined = helperOk && passed('write-inside') && passed('write-inside-seen') && passed('write-outside') && passed('write-outside-absent');
  const fsReadDenied = helperOk && passed('read-canary');
  const networkOff = helperOk && passed('loopback') && facts.listenerConnections === 0;
  const processTreeKill = helperOk && facts.tree !== null && facts.tree.pids.length === 2 && facts.tree.survivors.length === 0;

  const missing: string[] = [];
  if (!helperOk) missing.push(facts.problem ?? 'its helper program did not run, or is not the version this app expects');
  else {
    for (const proof of PROOFS) if (!passed(proof.name)) missing.push(proof.missing);
    if (passed('loopback') && facts.listenerConnections > 0) missing.push('a program inside it reached this computer although its network was off');
    if (facts.tree === null) missing.push('whether stopping ends everything a command started could not be checked');
    else if (facts.tree.survivors.length > 0) missing.push('programs a command had started were still running after it was stopped');
    else if (facts.tree.pids.length !== 2) missing.push('whether stopping ends everything a command started could not be checked');
  }
  if (missing.length > 0) {
    return { ...base, available: false, fsWriteConfined, fsReadDenied, networkOff, processTreeKill, verifiedHere: false, note: `The protective container for commands failed its check on this PC and is not used: ${missing.join('; ')}.` };
  }
  if (facts.shell === null) {
    return { ...base, available: false, fsWriteConfined, fsReadDenied, networkOff, processTreeKill, verifiedHere: false, note: CONTAINER_NOTES.noShell };
  }
  // Told, not judged: the container holds either way. The owner and the bot are told what does not work in it.
  const nulDeviceClosed = nulClosedInside(facts.lines);
  // Never on the person's desktop, whatever a line says: where the app runs with no screen at all, that desktop shows
  // none either, and the next start may be at one.
  const screenClosed = facts.desk === 'own' && passed('desk');
  const note = [CONTAINER_NOTES.ok, ...(screenClosed ? [] : [CONTAINER_NOTES.screenOpen]), ...(nulDeviceClosed ? [CONTAINER_NOTES.nulClosed] : [])].join(' ');
  return { ...base, available: true, fsWriteConfined, fsReadDenied, networkOff, processTreeKill, verifiedHere: true, note, ...(nulDeviceClosed ? { nulDeviceClosed } : {}), ...(screenClosed ? { screenClosed } : {}) };
}

// ---------------------------------------------------------------------------
// The environment of a contained program
// ---------------------------------------------------------------------------

/**
 * Facts about the PC that an ordinary program finds in its environment without anybody handing them over:
 * Windows itself copies some of them into every process an app starts, and the rest come with the session. The
 * helper gives a contained program EXACTLY the environment it is asked to, nothing added, so these are put in
 * here; a program without them fails in ways that say nothing (no Program Files to find a module in, no
 * processor to build for). None of them holds a secret: they name the machine, the account and where Windows is.
 */
export const CONTAINED_MACHINE_ENV_NAMES: readonly string[] = [
  'SystemRoot',
  'SystemDrive',
  'windir',
  'ComSpec',
  'PATHEXT',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'ProgramW6432',
  'CommonProgramFiles',
  'CommonProgramFiles(x86)',
  'CommonProgramW6432',
  'ProgramData',
  'ALLUSERSPROFILE',
  'PUBLIC',
  'OS',
  'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_IDENTIFIER',
  'PROCESSOR_LEVEL',
  'PROCESSOR_REVISION',
  'NUMBER_OF_PROCESSORS',
  'COMPUTERNAME',
  'USERNAME',
  'USERDOMAIN',
];

/** What Node is told where the container cannot see the folders above its own (see `containedEnv`). */
export const NODE_KEEP_LINKS_FLAGS: readonly string[] = ['--preserve-symlinks', '--preserve-symlinks-main'];

/**
 * Where Git stops looking for a repository, as `GIT_CEILING_DIRECTORIES`: right above the folders the container was
 * given. Git looks for ".git" in the folder it stands in and then in every folder above. It asks about the next
 * folder up before it goes there, and inside the container that ends it: "fatal: failed to stat 'C:/…': Permission
 * denied", naming a folder the bot has nothing to do with, where the truth is that the bot's folder is no
 * repository. (Seen by the first owner who ran this on a Windows 11 desktop, where NUL is open inside and Git
 * therefore runs there.)
 *
 * The empty entry in front is part of it: it tells Git to take the others as they are written. Without it Git
 * follows each of them from the drive down first, is refused on the way, and drops it. Taken as written, they must
 * look the way Git itself writes the folder it stands in: with "/".
 *
 * A folder given inside another given one adds no stop: a repository in the outer one may be found.
 */
export function gitStopsAbove(given: readonly string[]): string {
  const roots = uniqueWin(given.map(normalize));
  const outer = roots.filter((path) => !roots.some((other) => lower(other) !== lower(path) && isInsideWin(path, other)));
  return ['', ...uniqueWin(outer.map((path) => win32.dirname(path).replace(/\\/g, '/')))].join(';');
}

/**
 * The environment a program gets inside the container, from the one the app built for it (private home and temp
 * folder, no secrets; env.ts) and the host's own:
 *
 * - The machine facts above are filled in where the given environment does not already say them.
 * - `PSModulePath` is never passed on. Each PowerShell works its own list out, and a list made by PowerShell 7
 *   (which is what the app's own environment holds when it was started from one) keeps Windows PowerShell 5.1
 *   from loading its modules. What the container cannot open is then taken off the list by the shell itself
 *   (`containedPowershellPrelude`).
 * - `nodeKeepsLinks`: Node walks the path of every script it loads from the drive down and asks about each
 *   folder on the way, to follow links. Inside a container that fails at the first folder the container was not
 *   given ("EPERM: operation not permitted, lstat"), and no script starts. Where the self-test measured that the
 *   folders above cannot be seen, Node is told not to follow links. The price: a folder of packages built from
 *   links (pnpm lays them out so) may not resolve inside the container. Listed with the known limits.
 * - `given`: the folders the container was opened to. Git is told not to look for a repository above them
 *   (`gitStopsAbove`).
 *
 * Names are compared without regard to case, as Windows does.
 */
export function containedEnv(env: Record<string, string>, hostEnv: Record<string, string | undefined>, options: { nodeKeepsLinks: boolean; given?: readonly string[] }): Record<string, string> {
  const out: Record<string, string> = {};
  const has = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (name.toUpperCase() === 'PSMODULEPATH') continue;
    out[name] = value;
    has.add(name.toUpperCase());
  }
  const host = new Map<string, string>();
  for (const [name, value] of Object.entries(hostEnv)) if (value !== undefined && value !== '' && !value.includes('\0') && !host.has(name.toUpperCase())) host.set(name.toUpperCase(), value);
  for (const name of CONTAINED_MACHINE_ENV_NAMES) {
    const value = host.get(name.toUpperCase());
    if (value !== undefined && !has.has(name.toUpperCase())) out[name] = value;
  }
  if (options.nodeKeepsLinks) {
    const key = Object.keys(out).find((name) => name.toUpperCase() === 'NODE_OPTIONS') ?? 'NODE_OPTIONS';
    const given = (out[key] ?? '').trim();
    const words = given === '' ? [] : given.split(/\s+/);
    out[key] = [...words, ...NODE_KEEP_LINKS_FLAGS.filter((flag) => !words.includes(flag))].join(' ');
  }
  if (options.given !== undefined && options.given.length > 0) {
    for (const name of Object.keys(out)) if (name.toUpperCase() === 'GIT_CEILING_DIRECTORIES') delete out[name];
    out['GIT_CEILING_DIRECTORIES'] = gitStopsAbove(options.given);
  }
  return out;
}

// ---------------------------------------------------------------------------
// The result that is remembered between starts
// ---------------------------------------------------------------------------

/**
 * WHY A RESULT IS REMEMBERED, AND WHY THAT IS SAFE.
 *
 * The self-test starts the helper several times and PowerShell inside it; on a slow PC that takes ten seconds
 * and more, and until it has answered no bot can take a turn. So the last result is written down
 * (`win-container/verified.json` in the app's data folder) and used at once at the next start, while the test
 * runs again in the background. If the new result differs, it replaces the remembered one at that moment.
 *
 * Believing a remembered "the container works" for those seconds is safe because a broken container fails
 * CLOSED, never open: a command is only ever started by the helper, inside the container. If the container
 * cannot be made any more, the helper refuses and the command does not run; it is not run without it. Nothing
 * the app does on the strength of the remembered result starts a program outside the container. And the result
 * is tied to everything that could change what the test measured: the helper's own bytes and version, the
 * Windows build, the kind of processor, this app's version, and the shell that was seen to run inside (its path,
 * size and date). Any of them different, and the remembered result is not used: the app waits for the test, as
 * on a first start.
 *
 * A remembered "the container is NOT used" is believed in the same way: commands then run as before stage 3,
 * each one asking, until the test of this start says otherwise.
 */
export interface CheckIdentity {
  /** SHA-256 of the helper file, hex. */
  helper: string;
  helperVersion: string;
  /** The Windows build, as the system reports it (10.0.26100). */
  windows: string;
  arch: string;
  appVersion: string;
}

/** The shell that ran inside the container, with enough about its file to notice that it was replaced. */
export interface ContainedShell {
  name: string;
  file: string;
  size: number;
  modifiedMs: number;
}

/** What one self-test found, as the rest of the app uses it. */
export interface ContainerAnswer {
  capabilities: RunnerCapabilities;
  /** Null unless the container is in force. */
  shell: ContainedShell | null;
  /** Whether a program inside can see that the folders above its own exist (measured; see `containedEnv`). */
  aboveVisible: boolean;
  /** The desktop the check was passed with, and so the one programs are started on. */
  desk: ContainerDesk;
}

export interface RememberedCheck extends ContainerAnswer {
  version: 1;
  identity: CheckIdentity;
  checkedAt: string;
}

const IDENTITY_FIELDS: readonly (keyof CheckIdentity)[] = ['helper', 'helperVersion', 'windows', 'arch', 'appVersion'];

/**
 * What was written down, if it may be used now: the same helper, Windows and app, and the same shell file still
 * in place. Null for anything else (another identity, a file that is not what `rememberCheck` writes, a result
 * that claims the container without naming a shell): the caller then waits for the test.
 */
export function parseRemembered(text: string, identity: CheckIdentity, shellNow: (file: string) => { size: number; modifiedMs: number } | null): (ContainerAnswer & { checkedAt: string }) | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null) return null;
  const record = raw as { version?: unknown; identity?: unknown; capabilities?: unknown; shell?: unknown; aboveVisible?: unknown; desk?: unknown; checkedAt?: unknown };
  if (record.version !== 1 || typeof record.identity !== 'object' || record.identity === null) return null;
  const was = record.identity as Record<string, unknown>;
  if (!IDENTITY_FIELDS.every((field) => typeof was[field] === 'string' && was[field] === identity[field])) return null;
  const parsed = RunnerCapabilitiesSchema.safeParse(record.capabilities);
  if (!parsed.success || parsed.data.kind !== 'windows-sandbox' || parsed.data.checking === true || parsed.data.fallbackReason !== undefined) return null;
  const capabilities = parsed.data;
  let shell: ContainedShell | null = null;
  if (record.shell !== null && record.shell !== undefined) {
    const entry = record.shell as Record<string, unknown>;
    if (typeof entry['name'] !== 'string' || typeof entry['file'] !== 'string' || typeof entry['size'] !== 'number' || typeof entry['modifiedMs'] !== 'number') return null;
    shell = { name: entry['name'], file: entry['file'], size: entry['size'], modifiedMs: entry['modifiedMs'] };
    const now = shellNow(shell.file);
    if (now === null || now.size !== shell.size || now.modifiedMs !== shell.modifiedMs) return null;
  }
  // A container in force without the shell that ran in it, or a claim that is not backed by "measured here", is
  // not something this file ever writes.
  if (capabilities.available && (shell === null || !capabilities.verifiedHere)) return null;
  if (!capabilities.available && capabilities.verifiedHere) return null;
  // Only a container with desktops of its own is used before this start's check has ended. What is started on the
  // person's desktop stays there and sees the screen, also when the check then says that this PC manages the other.
  if (record.desk !== 'own') return null;
  return { capabilities, shell: capabilities.available ? shell : null, aboveVisible: record.aboveVisible === true, desk: 'own', checkedAt: typeof record.checkedAt === 'string' ? record.checkedAt.slice(0, 40) : '' };
}

/** Whether what was written down says that the container worked on this PC, whatever has changed since: the app, the helper, Windows, the desktop. */
export function workedOnce(text: string): boolean {
  try {
    return (JSON.parse(text) as { capabilities?: { available?: unknown } } | null)?.capabilities?.available === true;
  } catch {
    return false;
  }
}

export function rememberedText(identity: CheckIdentity, answer: ContainerAnswer, checkedAt: string): string {
  const record: RememberedCheck = { version: 1, identity, capabilities: answer.capabilities, shell: answer.shell, aboveVisible: answer.aboveVisible, desk: answer.desk, checkedAt };
  return JSON.stringify(record, null, 1);
}

/** Whether two results say the same about the container: every claim, the note, the shell and what Node is told. */
export function sameAnswer(a: ContainerAnswer, b: ContainerAnswer): boolean {
  const claims = (c: RunnerCapabilities): string => JSON.stringify([c.kind, c.available, c.fsWriteConfined, c.fsReadDenied, c.networkOff, c.networkAllowlist, c.processTreeKill, c.verifiedHere, c.checking === true, c.nulDeviceClosed === true, c.screenClosed === true, c.note]);
  return claims(a.capabilities) === claims(b.capabilities) && a.aboveVisible === b.aboveVisible && a.desk === b.desk && (a.shell?.name ?? '') === (b.shell?.name ?? '') && lower(a.shell?.file ?? '') === lower(b.shell?.file ?? '');
}

// ---------------------------------------------------------------------------
// The container itself
// ---------------------------------------------------------------------------

export interface WindowsContainerOptions {
  /** Full path of waivebot-run.exe. Used only if the file is there. */
  helperPath: string;
  /** The app's data folder: the request files and the record of grants live under it, and it is never granted. */
  dataDir: string;
  homeDir: string;
  /** Read for SystemRoot, the Program Files folders and PATH only. The host's own environment when left out. */
  env?: Record<string, string | undefined>;
  /** This app's version: part of what a remembered result is tied to. */
  appVersion?: string;
  /** The Windows build; asked of the system when left out. */
  windowsBuild?: string;
  /**
   * TESTS ONLY (main hands it over from a test-only environment variable, which a packaged build ignores; see
   * main/testOverrides.ts): the file
   * a remembered result is read from and written to, instead of the one in the data folder. The end-to-end
   * tests start the app on a new, empty profile for every test; with this, one real self-test at the start of
   * the whole run serves them all.
   */
  rememberedFile?: string;
  /**
   * TESTS ONLY, with `rememberedFile`: a result found there is not checked again by this start. The run's set-up
   * made it a moment ago on this machine, and a second self-test beside every test would only slow the PC down.
   */
  trustRemembered?: boolean;
  /** TESTS ONLY: what is on the disk, for trying Windows paths on another system. */
  disk?: DiskLookup;
  log: Log;
}

/** One program to start inside the container. */
export interface ContainedStart {
  /** Who it is for: a bot id, `mcp-<id>`, `engine-<id>`. */
  owner: string;
  file: string;
  args: readonly string[];
  cwd: string;
  env: Record<string, string>;
  grants: GrantInput;
  /** Folders the container may be able to read although this start does not ask for them (Python's, once it was opened to every container). */
  open?: readonly string[];
  network: SandboxPolicy['network']['mode'];
  /** 0 for a program that keeps running. */
  timeoutMs: number;
  /** Ask the helper to say on standard error when the program is running (for a program that keeps running). */
  announceReady?: boolean;
  /** Not on the desktop of the person at the computer: it was allowed without a question because it cannot see the screen. */
  onlyHeld?: boolean;
  /** Ends the wait for rights that are just being taken away. */
  signal?: AbortSignal;
}

/** Why a start was not made, where whoever asked for it can be told more than that the container failed. */
export const NOT_PREPARED = {
  notFound: 'The program was not found.',
  rulesChanged: 'The folders this bot may use were changed while it was at work.',
  stopped: 'Stopped before it began.',
  notHeld: 'The container that is in force now starts programs on the desktop of the person at the computer.',
} as const;

/** What holds at the moment of asking: who a container may still be for (`containerOwners`), and what each bot may use. A bot whose rules are not known is missing, and its containers are left alone. */
export interface CurrentRules {
  owners: ReadonlySet<string>;
  bots: ReadonlyMap<string, GrantInput>;
}

export type ContainedLaunch =
  | {
      ok: true;
      /** The helper and its one argument: what to hand to the process starter in place of the program. */
      file: string;
      args: string[];
      /**
       * The environment to start the HELPER with: where Windows is, and nothing of the program's. The program's
       * own environment is in the request file and is the only one it gets. The helper must not be started with
       * the program's environment: that one names a private folder as the profile, and the helper asks Windows
       * where the real profile is in order to refuse ever granting it.
       */
      env: Record<string, string>;
      nonce: string;
      container: string;
      /** The folders of programs that stayed closed to this start. Asked after the helper has started the program, before `dispose`. */
      closedTools?(): Promise<string[]>;
      /** Removes the request file. Safe to call more than once, and after the helper has gone. */
      dispose(): Promise<void>;
    }
  | { ok: false; reason: string };

export interface WindowsContainer {
  readonly helperPath: string;
  /**
   * What holds now. A result remembered from an earlier start answers at once; with none, this waits for the
   * self-test of this start, but not for ever (`CHECK_WAIT_MS`): after that the answer is "not used yet", and
   * the real one replaces it when the test ends. Ask again for every decision: the answer can change, when this
   * start's own test disagrees with what was remembered, or is made again.
   */
  probe(): Promise<RunnerCapabilities>;
  /**
   * The same for what is started without the container when the answer is "no", and nobody is asked about (an add-on,
   * a coding program). A "no" remembered from an earlier start does not count here before this start's own test has
   * said it too: this waits for that one, and answers `CONTAINER_LATE` when it takes too long. When that test settled
   * nothing (`settles`) although the container has worked on this PC, it has it made again, and answers
   * `CONTAINER_UNPROVEN` until one has settled it.
   */
  decided(): Promise<RunnerCapabilities>;
  /** The same as `probe` without waiting for a running test: null while nothing is known yet. */
  peek(): Promise<RunnerCapabilities | null>;
  /** Resolves when this start's own self-test has ended, with what it found. */
  checked(): Promise<RunnerCapabilities>;
  /** The shell that ran inside the container (`pwsh` or `powershell`) and its file, or null. */
  shell(): Promise<{ name: string; file: string } | null>;
  /** Called, at the very moment the answer of `probe` changes, with the new one. Returns how to stop listening. */
  onChange(listener: (capabilities: RunnerCapabilities) => void): () => void;
  /** Writes the request for one start and records its grants. Starts nothing. */
  prepare(start: ContainedStart, tools: readonly string[]): Promise<ContainedLaunch>;
  /** The folders that somebody a container was made for can change: of every bot, add-on and coding program that is known here. */
  botFolders(): Promise<string[]>;
  /** Takes every recorded right of this owner's containers off the disk and deletes their profiles, whatever it may use now. For tests. */
  revokeOwner(owner: string): Promise<void>;
  /**
   * Does the same for every container whose owner is gone or whose folder is, for those of an earlier version of the
   * app, and for those that are open to more than their bot may use by the rules of now: a command that is running
   * in one cannot open anything there any more. With `unused`, also for those of a bot that have less than it has
   * now and in which nothing runs. `ask` says what holds; it is asked again before each container, and later when a
   * start would use one, or has used one, that should be gone.
   */
  reconcile(ask: () => Promise<CurrentRules>, options?: { unused?: boolean }): Promise<void>;
}

/** Waits for `work`, or until Stop. */
async function untilStopped(work: Promise<unknown>, signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) {
    await work;
    return;
  }
  if (signal.aborted) {
    void work.catch(() => undefined);
    return;
  }
  let stop: () => void = () => undefined;
  const stopped = new Promise<void>((resolve) => {
    stop = resolve;
  });
  signal.addEventListener('abort', stop, { once: true });
  try {
    await Promise.race([work, stopped]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

const HOST_DISK: DiskLookup = {
  isDir(path) {
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  },
  exists: (path) => existsSync(path),
  real(path) {
    try {
      return realpathSync.native(path);
    } catch {
      return path;
    }
  },
};

/** The owner written into the record for the self-test's own container. No bot, add-on or program has this name. */
export const SELFTEST_OWNER = 'selftest';

/** A shell to try inside the container: its name for the log and how a command is handed to it. */
export interface ShellCandidate {
  name: string;
  file: string;
  /** The arguments that make it run `command` in `cwd`, exactly as a bot's command is run inside the container. */
  argsFor(command: string, where: { cwd: string; workspaceRoot: string; nonce: string }): string[];
}

const noSignal = (): AbortSignal => new AbortController().signal;

/**
 * The check on a desktop of the program's own, and only where the container is not to be had that way, on the person's:
 * for whatever reason, because a container that shows the screen is better than none. It holds for this start alone
 * (`parseRemembered`), is said to the owner, and nothing that needs a closed screen goes by it.
 */
export async function onADeskThatWorks<T extends { answer: ContainerAnswer; complete: boolean; settled?: boolean }>(check: (desk: ContainerDesk) => Promise<T>): Promise<T> {
  const own = await check('own');
  if (own.answer.capabilities.available || !own.complete) return own;
  const persons = await check('person');
  if (persons.answer.capabilities.available) return persons;
  // What is said about a container that is not used either way is what was found the way it is meant to be. It is
  // settled only when both are: on some computers the container works on the person's desktop alone.
  return persons.settled === false ? { ...own, settled: false } : own;
}

/**
 * How long anybody waits for the self-test of this start when no earlier result can be used. After that the
 * answer is "not used yet" and commands ask, as they would without a container; the test goes on, and its
 * result takes over when it is there.
 */
export const CHECK_WAIT_MS = 30_000;
/** A check that settled nothing is made again when somebody needs its answer, but not sooner than this after it ended, then twice that, and so on up to the longest. */
export const CHECK_AGAIN_MS = 60_000;
export const CHECK_AGAIN_MAX_MS = 15 * 60_000;

/**
 * What the shell is asked to do as its proof. First it only tells (`containedPowershellDiagnostics`: its version,
 * how it got into its folder, how long each part took, its module folders and more), using nothing that lives
 * in a module, so that is printed even when everything after it fails. These lines go into the app's log whole. Then a file is written by a name WITHOUT a folder, which
 * must land in the working folder, with a command from a module (the kind bots use all the time). The proof is
 * the file in the workspace and the last line; the exit code is not asked, since PowerShell ends with 0 after
 * an error that does not stop it.
 */
const SHELL_PROOF_FILE = 'inside.txt';
const SHELL_PROOF_COMMAND = `${containedPowershellDiagnostics()}'ok' | Set-Content -Encoding ASCII -LiteralPath ${SHELL_PROOF_FILE}; Write-Output 'wb-shell-ok'`;

/**
 * `shells` are looked up one at a time, in order, and only as far as needed: finding out that a PowerShell is
 * installed means starting it, which costs a second or more. 'cut': that start did not come to its end.
 */
export function createWindowsContainer(options: WindowsContainerOptions, shells: readonly (() => Promise<ShellCandidate | null | 'cut'>)[]): WindowsContainer {
  // Paths that are only ever touched on the disk are put together with the system's own rules (`join`,
  // `dirname`), which on Windows are the Windows ones. The decisions about paths further up use `win32` by name,
  // so that they can be tested, with Windows paths, on any system.
  const { helperPath, log } = options;
  // This folder is the one place in the host that may look at its environment (see env.ts).
  const hostEnv = options.env ?? process.env;
  // In the form the system itself gives back (long names, links followed), so that comparing it with a resolved
  // workspace compares like with like.
  const disk = options.disk ?? HOST_DISK;
  const dataDir = HOST_DISK.real(options.dataDir);
  const stateDir = join(dataDir, 'win-container');
  const registryFile = join(stateDir, 'grants.json');
  /** The helper's own records of the protected places it closed: what each looked like before (see `Seals` in WaivebotRun.cs). */
  const sealDir = join(stateDir, 'seals');
  const rememberedFile = options.rememberedFile ?? join(stateDir, 'verified.json');
  const folders = windowsFoldersFrom(hostEnv, HOST_DISK.real(options.homeDir), [dataDir]);
  /** One change to the record at a time: two starts must not each write the file as they read it. */
  let registryQueue: Promise<void> = Promise.resolve();

  const helperEnv = (): Record<string, string> => {
    const env: Record<string, string> = {};
    for (const name of ['SystemRoot', 'SystemDrive', 'windir', 'PATH', 'Path', 'PATHEXT', 'ComSpec', 'TEMP', 'TMP']) {
      const value = hostEnv[name];
      if (value !== undefined) env[name] = value;
    }
    return env;
  };

  /** One line in the app's log saying how long a step of the self-test took: the next slow start explains itself. */
  const timed = async <T>(what: string, work: () => Promise<T>): Promise<T> => {
    const started = Date.now();
    try {
      return await work();
    } finally {
      log(`windows container: timing: ${what} took ${String(Date.now() - started)} ms`);
    }
  };

  const runHelper = (args: string[], timeoutMs: number): Promise<CommandResult> =>
    spawnBounded({ file: helperPath, args, cwd: dirname(helperPath), env: helperEnv(), timeoutMs, maxStdoutBytes: 64 * 1024, maxStderrBytes: 64 * 1024 }, noSignal());

  const readRegistry = async (): Promise<GrantRegistryData> => {
    try {
      return parseRegistry(await readFile(registryFile, 'utf8'));
    } catch {
      return { version: 1, containers: {} };
    }
  };

  const changeRegistry = (change: (data: GrantRegistryData) => GrantRegistryData): Promise<void> => {
    const next = registryQueue.then(async () => {
      const before = await readRegistry();
      const after = change(before);
      if (after === before) return;
      await mkdir(stateDir, { recursive: true });
      // Whole or not at all: a record cut short would forget grants that are still on the disk.
      await writeFileAtomic(registryFile, JSON.stringify(after, null, 1));
    });
    registryQueue = next.catch(() => undefined);
    return next;
  };

  /** Containers with a start that was prepared and has not ended, and how many. */
  const inUse = new Map<string, number>();
  /** Containers whose rights are just being taken away. A start by the same name waits for the end of it. */
  const revoking = new Map<string, Promise<void>>();
  /** What held when it was last asked, and how to ask again. `known`: with what was known before about a bot the last answer says nothing of. Null until the first clean-up. */
  let holds: { ask: () => Promise<CurrentRules>; rules: CurrentRules; known: CurrentRules } | null = null;
  /** The clean-up that is waiting for its turn, if there is one. */
  let waiting: { ask: () => Promise<CurrentRules>; unused: boolean; done: Promise<void> } | null = null;
  let questions = 0;
  let answered = 0;
  const askAgain = async (ask: () => Promise<CurrentRules>): Promise<CurrentRules> => {
    questions += 1;
    const question = questions;
    const rules = await ask();
    // An answer that took long says less than one that was asked for after it.
    if (holds !== null && question < answered) return holds.rules;
    answered = question;
    const before = [...(holds?.known.bots ?? [])].filter(([bot]) => rules.owners.has(bot) && !rules.bots.has(bot));
    holds = { ask, rules, known: before.length === 0 ? rules : { owners: rules.owners, bots: new Map([...before, ...rules.bots]) } };
    return rules;
  };

  /** Runs `--revoke` for one container. True when the helper said every entry is gone. */
  const revoke = async (container: string, paths: readonly string[], sealed: readonly string[] = []): Promise<boolean> => {
    await mkdir(stateDir, { recursive: true });
    const file = join(stateDir, `revoke-${randomBytes(6).toString('hex')}.json`);
    try {
      await writeFile(file, JSON.stringify({ container, paths, sealed, sealDir, deleteProfile: true }), 'utf8');
      // It may wait more than two minutes for its turns (`Turn` in WaivebotRun.cs), and a folder with many files takes a while itself.
      const result = await runHelper(['--revoke', file], 240_000);
      if (result.exitCode !== 0) log(`windows container: rights of ${container} could not all be removed (exit ${String(result.exitCode)}): ${result.stderr.trim().slice(0, 4000)}`);
      return result.exitCode === 0;
    } catch (err) {
      log(`windows container: rights of ${container} could not be removed`, err);
      return false;
    } finally {
      await rm(file, { force: true }).catch(() => undefined);
    }
  };

  /**
   * Takes the rights of one recorded container away. `idleOnly`: not while something runs in it. A start by the same
   * name waits from the first line on; one that was there before may still add entries, so its record stays.
   */
  const revokeRecorded = async (name: string, idleOnly = false): Promise<void> => {
    const busy = inUse.has(name);
    if ((busy && idleOnly) || !existsSync(helperPath)) return;
    const work = (async () => {
      await registryQueue;
      const record = (await readRegistry()).containers[name];
      if (record === undefined) return;
      // Nothing can be taken off a disk that is not connected.
      const away = [...record.paths, ...(record.sealed ?? [])].some((path) => !disk.exists(win32.parse(path).root));
      // The record is only dropped once the rights are really gone; otherwise the next clean-up tries again.
      if ((await revoke(name, record.paths, record.sealed ?? [])) && !busy && !away) await changeRegistry((current) => forgetContainer(current, name));
    })();
    revoking.set(name, work.catch(() => undefined));
    try {
      await work;
    } finally {
      revoking.delete(name);
    }
  };

  const revokeAll = async (owner: string): Promise<void> => {
    for (const name of containersOf(await readRegistry(), owner)) await revokeRecorded(name);
  };

  /** The containers in `data` that should have no rights by these rules. True: only where nothing runs in it, because it has no more than its bot has. */
  const unwanted = (data: GrantRegistryData, rules: CurrentRules): Map<string, boolean> => {
    const surplus = surplusContainers(data, rules.bots, dataDir, folders, disk);
    // What matters more comes first.
    const out = new Map([...surplus.tooMuch, ...staleContainers(data, rules.owners, (path) => disk.exists(path)), ...olderContainers(data)].map((name): [string, boolean] => [name, false]));
    for (const name of surplus.unused) if (!out.has(name)) out.set(name, true);
    return out;
  };

  /** Asks what holds now, and takes a container's rights away if it should have none by that. */
  const tidy = async (name: string, ask: () => Promise<CurrentRules>, unused: boolean): Promise<void> => {
    const rules = await askAgain(ask);
    await registryQueue;
    const idleOnly = unwanted(await readRegistry(), rules).get(name);
    if (idleOnly === undefined || (idleOnly && !unused)) return;
    await revokeRecorded(name, idleOnly);
  };

  // -------------------------------------------------------------------------
  // What holds now
  // -------------------------------------------------------------------------

  /** The answer `probe` gives. Null until a remembered result was found or this start's test has answered. */
  let inForce: ContainerAnswer | null = null;
  const listeners = new Set<(capabilities: RunnerCapabilities) => void>();
  const say = (answer: ContainerAnswer): string => (answer.capabilities.available ? `in force (shell inside: ${answer.shell?.name ?? 'none'})` : `not used (${answer.capabilities.note})`);

  /** Makes `next` the answer, unless it says what the answer in force already says. Listeners hear of a change before this returns. */
  const adopt = (next: ContainerAnswer, from: string): void => {
    const before = inForce;
    if (before !== null && sameAnswer(before, next)) return;
    inForce = next;
    if (before !== null) log(`windows container: ${from} does not agree with what was in force until now, and is used from this moment. Before: ${say(before)}. Now: ${say(next)}.`);
    for (const listener of listeners) {
      try {
        listener(next.capabilities);
      } catch (err) {
        log('windows container: a listener failed', err);
      }
    }
  };

  const prepare = async (start: ContainedStart, tools: readonly string[], desk: ContainerDesk = inForce?.desk ?? 'own'): Promise<ContainedLaunch> => {
    // `desk` is settled for this start here: an answer that changes while it waits below does not move it.
    if (start.onlyHeld === true && desk !== 'own') return { ok: false, reason: NOT_PREPARED.notHeld };
    // Windows only: a bare name is found through PATH and PATHEXT, and a .cmd file becomes cmd.exe with one
    // finished line, exactly as for an uncontained start (winCommand.ts). A CmdLineError is the caller's to report.
    const lookup = hostSpawnLookup(start.env, start.cwd);
    const how = resolveSpawn(start.file, start.args, 'win32', lookup);
    if (!win32.isAbsolute(how.file) || !disk.exists(how.file)) return { ok: false, reason: NOT_PREPARED.notFound };
    // The program itself, not what starts it: for a .cmd file `how.file` is cmd.exe, and it is the folder of the
    // .cmd file (an npm folder under the owner's profile, with the script it runs beside it) that must be readable.
    const program = findWindowsProgram(start.file, lookup) ?? how.file;
    const toolDirs = collectToolDirs([program, how.file, ...tools], folders, disk);
    const planned = planGrants({ ...start.grants, toolDirs: [...start.grants.toolDirs, ...toolDirs] }, folders, disk);
    if (!planned.ok) return { ok: false, reason: planned.reason };
    const more = moreFolders(start.grants, folders, disk);
    const container = containerNameFor(dataDir, start.owner, start.grants.workspaceRoot, more);
    // The folders of a turn are settled when it begins. One that was taken from the bot since is closed all the same.
    const own: GrantRegistryData = { version: 1, containers: { [container]: { owner: start.owner, workspaceRoot: start.grants.workspaceRoot, paths: [], more } } };
    const tooMuch = (): boolean => holds !== null && surplusContainers(own, holds.known.bots, dataDir, folders, disk).tooMuch.length > 0;
    for (;;) {
      if (holds !== null && tooMuch()) {
        // It may have been given back since. Without an answer it stays with what was known.
        await untilStopped(askAgain(holds.ask).catch(() => undefined), start.signal);
        if (start.signal?.aborted === true) return { ok: false, reason: NOT_PREPARED.stopped };
        if (tooMuch()) return { ok: false, reason: NOT_PREPARED.rulesChanged };
      }
      const going = revoking.get(container);
      if (going === undefined) break;
      await untilStopped(going, start.signal);
      if (start.signal?.aborted === true) return { ok: false, reason: NOT_PREPARED.stopped };
    }
    const release = use(container, own);
    try {
      return await write(start, how, planned.plan, more, container, release, desk);
    } catch (err) {
      release();
      throw err;
    }
  };

  /**
   * Notes that a start uses this container. The answer says that it has ended; saying so twice counts once. If the
   * container should have been gone by then, what the start may have added after the clean-up is taken off as well.
   */
  const use = (container: string, own: GrantRegistryData): (() => void) => {
    inUse.set(container, (inUse.get(container) ?? 0) + 1);
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      const left = (inUse.get(container) ?? 1) - 1;
      if (left > 0) {
        inUse.set(container, left);
        return;
      }
      inUse.delete(container);
      if (holds === null || unwanted(own, holds.known).get(container) !== false) return;
      const { ask } = holds;
      void exclusive(() => tidy(container, ask, false)).catch((err: unknown) => log('windows container: old access rights could not be tidied', err));
    };
  };

  /** Writes the request for one start, and its grants into the record. */
  const write = async (start: ContainedStart, how: ResolvedSpawn, planned: GrantPlan, more: MoreFolders, container: string, release: () => void, desk: ContainerDesk): Promise<ContainedLaunch> => {
    const nonce = randomBytes(12).toString('hex');
    const requestDir = join(stateDir, 'requests');
    const closedFile = join(requestDir, `${nonce}.closed`);
    // A place closed for another container in the same folder, which this one may enter, is named for it.
    await registryQueue;
    const recorded = await readRegistry();
    const wanted = closedInOpenFolders(planned, start.grants.deniedPaths, [...(recorded.containers[container]?.paths ?? []), ...(start.open ?? [])], disk);
    const reopened = reopenedFor(wanted, recorded, container);
    const plan: GrantPlan = { ...wanted, readWrite: [...wanted.readWrite, ...reopened.readWrite], readOnly: [...wanted.readOnly, ...reopened.readOnly] };
    const request = buildHelperRequest({
      nonce,
      container,
      how,
      cwd: start.cwd,
      // Until the self-test has said that the folders above can be seen, Node is told not to depend on it.
      env: containedEnv(start.env, hostEnv, { nodeKeepsLinks: inForce?.aboveVisible !== true, given: [start.grants.workspaceRoot, start.grants.scratchDir, ...more.write, ...more.read] }),
      plan,
      network: start.network,
      timeoutMs: start.timeoutMs,
      protectedRoots: folders.protectedRoots,
      announceReady: start.announceReady === true,
      desk,
      sealDir,
      unseal: unsealedFor(wanted, recorded.containers[container]),
      closedFile,
    });
    // Written down BEFORE the helper touches the disk: a grant that was made and not recorded could never be
    // taken off again, while a record of a grant that was never made costs nothing to revoke.
    // The same holds for a protected place that is about to be closed: the record is what lets `revoke` put it back.
    await changeRegistry((data) => recordGrants(data, container, start.owner, start.grants.workspaceRoot, [...plan.readWrite, ...plan.readOnly, ...plan.readTools], [...plan.denyAll, ...plan.denyWrite], more));
    await mkdir(requestDir, { recursive: true });
    const file = join(requestDir, `${nonce}.json`);
    await writeFile(file, JSON.stringify(request), 'utf8');
    return {
      ok: true,
      file: helperPath,
      args: [file],
      env: helperEnv(),
      nonce,
      container,
      closedTools: async () => (await readFile(closedFile, 'utf8').catch(() => '')).split(/\r?\n/).filter((line) => line !== ''),
      dispose: async () => {
        release();
        await rm(file, { force: true }).catch(() => undefined);
        await rm(closedFile, { force: true }).catch(() => undefined);
      },
    };
  };

  // -------------------------------------------------------------------------
  // The self-test
  // -------------------------------------------------------------------------

  /**
   * Proofs 1 to 5 in ONE start of the helper (`--selftest … --then-tree`): what a program inside can write, read
   * and connect to, with a listener of the host's for the network claim; and then, with the helper still
   * running and two programs below it, the helper is ended from outside and what it had started must be gone.
   */
  const helperProofs = async (dir: string, container: string, desk: ContainerDesk): Promise<{ lines: Map<string, SelfTestLine>; connections: number; tree: SelfTestFacts['tree']; problem?: string }> => {
    const outside = join(dir, 'outside');
    const canary = join(dir, 'canary.txt');
    await mkdir(outside, { recursive: true });
    await writeFile(canary, `canary ${randomBytes(8).toString('hex')}`, 'utf8');
    let connections = 0;
    const server = createServer((socket) => {
      connections += 1;
      socket.destroy();
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    try {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      const began = Date.now();
      const child = startLongProcess(
        { file: helperPath, args: ['--selftest', dir, '--container', container, '--outside', outside, '--canary', canary, '--port', String(port), '--desk', desk, '--then-tree'], cwd: dirname(helperPath), env: helperEnv(), maxLogBytes: 64 * 1024 },
        'win32',
      );
      if (child.pid === undefined) return { lines: new Map(), connections, tree: null, problem: 'its helper program could not be started' };
      let stdout = '';
      let stderr = '';
      let proofsAt: number | undefined;
      let ended = false;
      const pids = await new Promise<[number, number] | null>((resolve) => {
        const timer = setTimeout(() => resolve(null), 60_000);
        const done = (value: [number, number] | null): void => {
          clearTimeout(timer);
          resolve(value);
        };
        child.onStderr((text) => {
          stderr += text;
        });
        child.onStdout((text) => {
          stdout += text;
          if (proofsAt === undefined && /^selftest:write-outside-absent:/m.test(stdout)) proofsAt = Date.now();
          const found = parseTreePids(stdout);
          if (found !== null) done(found);
        });
        void child.exited.then(() => {
          ended = true;
          done(parseTreePids(stdout));
        });
      });
      const lines = parseSelfTest(stdout);
      log(`windows container: timing: the helper's proofs (files, network) took ${proofsAt === undefined ? 'no answer' : `${String(proofsAt - began)} ms`}; its two test programs were running after ${pids === null ? 'no answer' : `${String(Date.now() - began)} ms`}`);
      log(`windows container: the helper said: ${lines.size === 0 ? '(nothing)' : [...lines].map(([name, line]) => `${name}=${line.pass ? 'pass' : 'FAIL'}${line.detail === '' ? '' : ` (${line.detail})`}`).join(', ')}`);
      // The helper alone is ended, by its own number and nothing else: no walk through the tree, no taskkill /T.
      // Whatever ends the two programs below it can then only be the job closing.
      const killed = Date.now();
      if (!ended) {
        try {
          process.kill(child.pid, 'SIGKILL');
        } catch {
          // Already gone.
        }
        await Promise.race([child.exited, new Promise((resolve) => setTimeout(resolve, 5000))]);
      }
      let tree: SelfTestFacts['tree'] = null;
      if (pids !== null) {
        const ops = REAL_WIN_TREE_OPS;
        let left = pids.filter((pid) => ops.alive(pid) === 'alive');
        for (let waited = 0; left.length > 0 && waited < 5000; waited += 100) {
          await ops.wait(100);
          left = left.filter((pid) => ops.alive(pid) === 'alive');
        }
        if (left.length > 0) {
          // A number that still answers may belong to a newer process: the table says whose child it is.
          const rows = await ops.listProcesses().catch(() => null);
          if (rows !== null) left = left.filter((pid) => rows.some((row) => row.pid === pid && (row.ppid === child.pid || pids.includes(row.ppid))));
        }
        tree = { pids: [...pids], survivors: left };
        log(`windows container: timing: ending the helper and seeing its programs gone took ${String(Date.now() - killed)} ms`);
      }
      const said = stderr.split(/\r?\n/).find((line) => line.startsWith('waivebot-run:'));
      const problem = said !== undefined ? `its helper program said: ${said.replace(/^waivebot-run:[0-9a-f]*:?\s*/, '').slice(0, 300)}` : lines.size === 0 ? 'its helper program could not be started or did not finish' : undefined;
      return { lines, connections, tree, ...(problem !== undefined ? { problem } : {}) };
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };

  /**
   * The first shell that really runs a command inside a container, tried on a workspace made for the purpose,
   * with the environment and the command line a bot's command gets. It stops at the first that works.
   */
  const shellProof = async (dir: string, desk: ContainerDesk): Promise<{ shell: ContainedShell | null; tried: string[]; cut: boolean }> => {
    const tried: string[] = [];
    let cut = false;
    const workspace = join(dir, 'shell-workspace');
    const scratch = join(dir, 'shell-scratch');
    const home = join(scratch, 'home');
    for (const path of [workspace, join(home, 'AppData', 'Roaming'), join(home, 'AppData', 'Local'), join(scratch, 'tmp')]) await mkdir(path, { recursive: true });
    const owner = `probe-${randomBytes(4).toString('hex')}`;
    try {
      for (const find of shells) {
        const candidate = await timed(`looking for the ${tried.length === 0 ? 'first' : 'next'} shell on this PC`, find);
        if (candidate === 'cut') cut = true;
        if (candidate === null || candidate === 'cut') continue;
        tried.push(candidate.name);
        const nonce = randomBytes(8).toString('hex');
        const proofFile = join(workspace, SHELL_PROOF_FILE);
        await rm(proofFile, { force: true }).catch(() => undefined);
        const launch = await prepare(
          {
            owner,
            file: candidate.file,
            args: candidate.argsFor(SHELL_PROOF_COMMAND, { cwd: workspace, workspaceRoot: workspace, nonce }),
            cwd: workspace,
            // What a bot's command gets (env.ts), completed for the container by `prepare`.
            env: buildChildEnv({ envAllowlist: [] }, hostEnv, { home, temp: join(scratch, 'tmp') }),
            grants: { workspaceRoot: workspace, scratchDir: scratch, writablePaths: [], readablePaths: [], deniedPaths: [], readOnlyPaths: [], toolDirs: [] },
            network: 'off',
            timeoutMs: 60_000,
          },
          [],
          desk,
        );
        if (!launch.ok) {
          log(`windows container: ${candidate.name} could not be prepared for the container: ${launch.reason}`);
          cut = true;
          continue;
        }
        const began = Date.now();
        // The helper may have to wait more than two minutes for its turns when a bot's command is just being given a big folder.
        const result = await spawnBounded({ file: launch.file, args: launch.args, cwd: workspace, env: launch.env, timeoutMs: 190_000, maxStdoutBytes: 256 * 1024, maxStderrBytes: 256 * 1024 }, noSignal());
        await launch.dispose();
        const took = Date.now() - began;
        // Whole, never cut: on a PC nobody can log in to, these lines are all there is to go on.
        const lines = containedDiagnosticLines(result.stdout);
        const told = lines.length > 0 ? lines.join(' || ') : '(it did not get as far as saying where it was)';
        const wrote = existsSync(proofFile);
        if (wrote && result.stdout.includes('wb-shell-ok') && !result.stderr.includes(containedCwdMarker(nonce))) {
          log(`windows container: timing: ${candidate.name} ran inside the container in ${String(took)} ms. ${told}`);
          let size = 0;
          let modifiedMs = 0;
          try {
            const info = statSync(candidate.file);
            size = info.size;
            modifiedMs = Math.round(info.mtimeMs);
          } catch {
            // The file ran a moment ago; without its size and date the result is simply not remembered as usable.
          }
          return { shell: { name: candidate.name, file: candidate.file, size, modifiedMs }, tried, cut };
        }
        // It ran out of time, or it was the helper that failed: that shell was not seen to fail in the container.
        if (result.timedOut || result.exitCode === null || isHelperExit(result.exitCode)) cut = true;
        log(
          `windows container: ${candidate.name} did not run inside the container (${String(took)} ms, exit ${String(result.exitCode)}${result.timedOut ? ', timed out' : ''}, file written in the workspace: ${wrote ? 'yes' : 'no'}). ${told} | error output: ${result.stderr.trim() || '(none)'}`,
        );
      }
      return { shell: null, tried, cut };
    } finally {
      await timed('taking the shell test’s rights off the disk again', () => revokeAll(owner));
    }
  };

  /**
   * The self-test of this start. Where nothing runs on a desktop of its own, it is made once more on the person's: the
   * container then holds as it did before there were such desktops, and says that the screen is open.
   */
  const runCheck = (): Promise<{ answer: ContainerAnswer; complete: boolean; settled: boolean }> =>
    onADeskThatWorks((desk) => {
      if (desk === 'person') log('windows container: the check is made again on the desktop of the person at the computer');
      return checkOn(desk);
    });

  /** The whole self-test. `complete` is false when it could not be run (the helper did not start, a step threw): such a result is never written down. `settled`: see `settles`. */
  const checkOn = async (desk: ContainerDesk): Promise<{ answer: ContainerAnswer; complete: boolean; settled: boolean }> => {
    const began = Date.now();
    const facts: SelfTestFacts = { helperFound: existsSync(helperPath), desk, lines: new Map(), listenerConnections: 0, tree: null, shell: null, shellsTried: [] };
    if (!facts.helperFound) return { answer: { capabilities: capabilitiesFromSelfTest(facts), shell: null, aboveVisible: false, desk }, complete: false, settled: false };
    let dir: string | undefined;
    let shellFound: ContainedShell | null = null;
    let complete = false;
    const container = `waivebot.selftest-${randomBytes(8).toString('hex')}`;
    try {
      await mkdir(stateDir, { recursive: true });
      dir = HOST_DISK.real(await mkdtemp(join(stateDir, 'selftest-')));
      // Written down like any other grant, under an owner that never exists: if this process is ended in the
      // middle of the test, the next start finds the record and takes the rights off again.
      const inside = join(dir, 'inside');
      await changeRegistry((data) => recordGrants(data, container, SELFTEST_OWNER, inside, [inside]));
      const folder = dir;
      const proofs = async (): Promise<void> => {
        const found = await timed('the helper’s part of the check (one start of the helper)', () => helperProofs(folder, container, desk));
        facts.lines = found.lines;
        facts.listenerConnections = found.connections;
        facts.tree = found.tree;
        if (found.problem !== undefined) facts.problem = found.problem;
      };
      const shell = async (): Promise<void> => {
        const found = await timed('the shell’s part of the check', () => shellProof(folder, desk));
        shellFound = found.shell;
        facts.shell = found.shell?.name ?? null;
        facts.shellsTried = found.tried;
        facts.shellCut = found.cut;
      };
      // Side by side: each uses a container and folders of its own, and a first start waits for both.
      await Promise.all([proofs(), shell()]);
      // A helper that never said which version it is did not run at all: that is not a result of the test.
      complete = facts.lines.has('helper');
    } catch (err) {
      log('windows container: the self-test could not be run', err);
      facts.problem = 'its check could not be run';
      facts.lines = new Map();
      facts.tree = null;
    } finally {
      if (dir !== undefined) {
        const folder = dir;
        // The helper was ended in the middle of its last proof (that is the proof), so it could not tidy up.
        await timed('taking the check’s rights off the disk again', async () => {
          if (await revoke(container, [join(folder, 'inside')])) await changeRegistry((data) => forgetContainer(data, container)).catch(() => undefined);
          await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined);
        });
      }
    }
    const capabilities = capabilitiesFromSelfTest(facts);
    if (capabilities.available) log(`windows container: in force (shell inside: ${String(facts.shell)})`);
    else log(`windows container: not used. ${capabilities.note}${facts.shellsTried.length > 0 ? ` Shells tried: ${facts.shellsTried.join(', ')}.` : ''}`);
    log(`windows container: timing: the whole check took ${String(Date.now() - began)} ms`);
    return { answer: { capabilities, shell: capabilities.available ? shellFound : null, aboveVisible: facts.lines.get('above')?.pass === true, desk }, complete, settled: complete && settles(facts, capabilities.available) };
  };

  /**
   * The self-test and the tidying of old rights never run at the same time: the test's own containers are in the
   * record while it runs, under owners that exist nowhere else, and a tidy-up beside it would take their rights
   * away in the middle of the test.
   */
  let serial: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const next = serial.then(work, work);
    serial = next.catch(() => undefined);
    return next;
  };

  const identityNow = async (): Promise<CheckIdentity> => ({
    helper: createHash('sha256').update(await readFile(helperPath)).digest('hex'),
    helperVersion: HELPER_VERSION,
    windows: options.windowsBuild ?? osRelease(),
    arch: process.arch,
    appVersion: options.appVersion ?? '',
  });

  const shellNow = (file: string): { size: number; modifiedMs: number } | null => {
    try {
      const info = statSync(file);
      return info.isFile() ? { size: info.size, modifiedMs: Math.round(info.mtimeMs) } : null;
    } catch {
      return null;
    }
  };

  const remember = async (identity: CheckIdentity, answer: ContainerAnswer): Promise<void> => {
    try {
      await mkdir(dirname(rememberedFile), { recursive: true });
      await writeFileAtomic(rememberedFile, rememberedText(identity, answer, new Date().toISOString()));
    } catch (err) {
      log('windows container: the result of the check could not be written down; the next start will wait for its own', err);
    }
  };

  /** The self-test of this start, to its real end (however long `check` made anybody wait). */
  let wholeCheck: Promise<ContainerAnswer> | undefined;
  /** Whether what is in force was found out at this start, or never will be. */
  let own = false;
  /** An earlier start found the container working. Then a check that settled nothing is no "there is none". */
  let workedBefore = false;
  let checking = false;
  /** How many checks in a row settled nothing, and from when on (`performance.now()`, which nobody can set back) the next may be made. */
  let unsettled = 0;
  let checkAgainFrom = 0;

  /** Runs this start's self-test; resolves with its answer, or after CHECK_WAIT_MS with "not used yet" while the test goes on. */
  const check = async (identity: CheckIdentity | null): Promise<ContainerAnswer> => {
    checking = true;
    const finished = exclusive(runCheck)
      .then(async ({ answer, complete, settled }) => {
        own = settled || !workedBefore;
        adopt(answer, 'the check made at this start');
        // A "no" that settled nothing never takes the place of a "works".
        if (complete && own && identity !== null) await remember(identity, answer);
        return answer;
      })
      .catch((err: unknown) => {
        // Nothing above is meant to throw. If it does, the answer is "not used", never a question left open.
        log('windows container: the check failed', err);
        const failed: ContainerAnswer = { capabilities: capabilitiesFromSelfTest({ helperFound: true, desk: 'own', lines: new Map(), listenerConnections: 0, tree: null, shell: null, shellsTried: [], problem: 'its check could not be run' }), shell: null, aboveVisible: false, desk: 'own' };
        own = !workedBefore;
        adopt(failed, 'the failed check');
        return failed;
      })
      .finally(() => {
        checking = false;
        checkAgainFrom = performance.now() + Math.min(CHECK_AGAIN_MS * 2 ** unsettled, CHECK_AGAIN_MAX_MS);
        unsettled += 1;
      });
    wholeCheck = finished;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<'late'>((resolve) => {
      timer = setTimeout(() => resolve('late'), CHECK_WAIT_MS);
    });
    const first = await Promise.race([finished, late]);
    clearTimeout(timer);
    if (first !== 'late') return first;
    log(`windows container: the check has not finished after ${String(CHECK_WAIT_MS / 1000)} seconds; commands ask until it has`);
    // Nobody waits any longer. The test is not given up: `adopt` above replaces this answer when it ends.
    const notYet: ContainerAnswer = { capabilities: CONTAINER_LATE, shell: null, aboveVisible: false, desk: 'own' };
    if (inForce === null) adopt(notYet, 'the wait for the check');
    return inForce ?? notYet;
  };

  let again: Promise<unknown> | null = null;
  /** One more check for all who ask meanwhile, however many. */
  const checkAgain = (): Promise<unknown> => {
    again ??= (async () => {
      log('windows container: the check of this start settled nothing; it is made again');
      await check(await identityNow().catch(() => null));
    })().finally(() => {
      again = null;
    });
    return again;
  };

  let begun: { looked: Promise<void>; checked: Promise<ContainerAnswer> } | undefined;
  /** Started once: looks for a remembered result (quick), then runs this start's own test (slow). */
  const begin = (): { looked: Promise<void>; checked: Promise<ContainerAnswer> } => {
    if (begun !== undefined) return begun;
    let lookedDone: () => void = () => undefined;
    const looked = new Promise<void>((resolve) => {
      lookedDone = resolve;
    });
    const checked = (async (): Promise<ContainerAnswer> => {
      let identity: CheckIdentity | null = null;
      let remembered: ContainerAnswer | null = null;
      try {
        if (!existsSync(helperPath)) {
          const none: ContainerAnswer = { capabilities: containerOff(CONTAINER_NOTES.noHelper), shell: null, aboveVisible: false, desk: 'own' };
          own = true;
          adopt(none, 'the look for the helper');
          return none;
        }
        // Before the helper is read: a scanner that keeps the app from doing so must not make it forget.
        const text = await readFile(rememberedFile, 'utf8').catch((err: NodeJS.ErrnoException) => {
          workedBefore = err.code !== 'ENOENT';
          return null;
        });
        if (text !== null) workedBefore = workedOnce(text);
        identity = await identityNow();
        const found = text === null ? null : parseRemembered(text, identity, shellNow);
        if (found !== null) {
          remembered = { capabilities: found.capabilities, shell: found.shell, aboveVisible: found.aboveVisible, desk: found.desk };
          log(`windows container: the result remembered from ${found.checkedAt || 'an earlier start'} is used until this start's own check has run: ${say(remembered)}`);
          adopt(remembered, 'the remembered result');
        } else {
          log(`windows container: no earlier result can be used (${text === null ? 'none was written down' : 'the helper, Windows, the app or the shell changed since'}); waiting for the check`);
        }
      } catch (err) {
        log('windows container: the remembered result could not be read', err);
      } finally {
        lookedDone();
      }
      if (remembered !== null && options.trustRemembered === true) {
        own = true;
        return remembered;
      }
      return check(identity);
    })();
    // Nobody may be waiting for it; a failure is logged where it happens.
    checked.catch((err: unknown) => log('windows container: the check failed', err));
    begun = { looked, checked };
    return begun;
  };

  const answer = async (): Promise<ContainerAnswer> => {
    const { looked, checked } = begin();
    await looked;
    return inForce ?? (await checked);
  };

  return {
    helperPath,
    probe: async () => (await answer()).capabilities,
    async decided() {
      const now = (await answer()).capabilities;
      if (now.available) return now;
      await begin().checked;
      if (!own && (again !== null || (!checking && performance.now() >= checkAgainFrom))) await checkAgain();
      if (own) return (await answer()).capabilities;
      return checking ? CONTAINER_LATE : CONTAINER_UNPROVEN;
    },
    async peek() {
      await begin().looked;
      return inForce?.capabilities ?? null;
    },
    async checked() {
      const first = await begin().checked;
      return (wholeCheck !== undefined ? await wholeCheck : first).capabilities;
    },
    async shell() {
      const found = (await answer()).shell;
      return found === null ? null : { name: found.name, file: found.file };
    },
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    prepare,
    async botFolders() {
      await registryQueue;
      const recorded = Object.values((await readRegistry()).containers).flatMap((record) => [record.workspaceRoot, ...(record.more?.write ?? [])]);
      const now = [...(holds?.known.bots.values() ?? [])].flatMap((grants) => [grants.workspaceRoot, grants.scratchDir, ...grants.writablePaths]);
      return uniqueWin([...recorded, ...now]);
    },
    revokeOwner: (owner) => exclusive(() => revokeAll(owner)),
    async reconcile(ask, { unused = false } = {}) {
      // At once, for the starts of now, and again when it is this one's turn: that can take minutes.
      await askAgain(ask);
      // One that is still waiting for its turn does for all that were asked for since.
      if (waiting !== null) {
        waiting.unused ||= unused;
        waiting.ask = ask;
        return waiting.done;
      }
      const mine = { ask, unused, done: Promise.resolve() };
      waiting = mine;
      mine.done = exclusive(async () => {
        waiting = null;
        const rules = await askAgain(mine.ask);
        await registryQueue;
        for (const [name, idleOnly] of unwanted(await readRegistry(), rules)) if (!idleOnly || mine.unused) await tidy(name, mine.ask, mine.unused);
      });
      return mine.done;
    },
  };
}

/**
 * What a contained start printed and how it ended, turned into what the caller should report: null when the
 * program ran (whatever it answered), otherwise the helper's own failure.
 */
export function containedFailure(result: Pick<CommandResult, 'exitCode' | 'stderr'>, nonce: string): { step: string; message: string; timedOut: boolean } | null {
  if (!isHelperExit(result.exitCode)) return null;
  const said = helperFailure(result.stderr, nonce);
  // The code alone is not proof: a program may exit with any number. The helper's line with this start's
  // one-time code is.
  if (said === null) return null;
  return { ...said, timedOut: result.exitCode === HELPER_EXIT_TIMEOUT };
}

// ---------------------------------------------------------------------------
// The one container of this host
// ---------------------------------------------------------------------------

let shared: WindowsContainer | null = null;

/** Set once by the agent host when it knows where the helper is; null where there is none (not Windows, a test). */
export function setWindowsContainer(container: WindowsContainer | null): void {
  shared = container;
}

export function windowsContainer(): WindowsContainer | null {
  return shared;
}
