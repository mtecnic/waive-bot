import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import type { BotDefinition } from '../../shared/bots';
import { WORKTREE_DIRNAME, WORKTREE_ID_PATTERN } from '../../shared/review';
import { isSecretName } from '../../shared/sandbox';
import type { SandboxPolicy } from '../../shared/sandbox';
import type { Settings } from '../../shared/settings';
import { findBot } from '../../shared/settings';
import { trifectaGate } from '../../shared/trifecta';
import { isInsidePath, pathApiFor, protectedPaths } from './protectedPaths';
import type { PolicyEnv } from './protectedPaths';
import { defaultBotFolder, homeBotFolder } from './defaultFolder';

/**
 * Command limits: 30 s unless asked otherwise, 120 s for a shell line, never
 * more than an hour; 2 MB of output and 512 KB of errors are kept, applied
 * while the command is still running.
 */
export const COMMAND_LIMITS: SandboxPolicy['limits'] = {
  defaultTimeoutMs: 30_000,
  shellTimeoutMs: 120_000,
  maxTimeoutMs: 3_600_000,
  maxStdoutBytes: 2 * 1024 * 1024,
  maxStderrBytes: 512 * 1024,
};

/**
 * Harmless variables a program needs to find its way around. Names only; a
 * name that looks like a credential is dropped by the runner even if it were
 * listed here. PATH and the like are added by the runner itself.
 */
// On Windows: where the system and its programs are, what kind of machine this is, and the account's and the
// computer's name (a process on Windows is told those two whatever it is started with). Left out on purpose:
// PSModulePath (it can name folders in the owner's Documents whose scripts PowerShell would load), and everything
// that says where the owner's own profile is, which the runner replaces with the bot's private folders.
const ENV_ALLOWLIST_WINDOWS: readonly string[] = [
  'SystemDrive',
  'windir',
  'OS',
  'PROCESSOR_ARCHITECTURE',
  'NUMBER_OF_PROCESSORS',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'ProgramW6432',
  'ProgramData',
  'CommonProgramFiles',
  'CommonProgramFiles(x86)',
  'CommonProgramW6432',
  'PUBLIC',
  'USERNAME',
  'COMPUTERNAME',
];
const ENV_ALLOWLIST_POSIX: readonly string[] = ['LC_CTYPE', 'LANGUAGE'];

/**
 * The containment rules for one bot, resolved from its definition and the
 * protected-path registry. Held and computed in the main process on every
 * request: the agent host receives the result and cannot widen it, and
 * nothing in it comes from the host, a model or a file in the workspace.
 *
 * Null (no policy, so tools refuse) when the bot is unknown or its workspace
 * cannot be used: not an absolute path, a whole drive, the home folder or a
 * folder that holds it, inside a protected location, or on a path that does
 * not resolve.
 *
 * Other bots are kept out (D4): their workspaces and memory folders are on
 * this bot's denied list.
 */
export function resolveSandboxPolicy(settings: Settings, botId: string, env: PolicyEnv): SandboxPolicy | null {
  const bot = findBot(settings, botId);
  if (bot === undefined) return null;
  const api = pathApiFor(env.platform);
  const registry = protectedPaths(env);

  const workspaceRoot = workspaceOf(bot, env);
  if (workspaceRoot === null || !usableFolder(workspaceRoot, env, registry, true)) return null;

  const deniedPaths = [...registry.deny];
  for (const other of settings.bots) {
    if (other.id === bot.id) continue;
    deniedPaths.push(api.resolve(env.userDataDir, 'memory', other.id));
    const theirs = workspaceOf(other, env);
    if (theirs === null) continue;
    // Two bots given the same folder, or one given a folder that holds the other's, is the user's choice;
    // denying it here would lock this bot out of its own workspace.
    if (isInsidePath(workspaceRoot, theirs, env.platform)) continue;
    deniedPaths.push(theirs);
  }

  const readablePaths: string[] = [];
  const writablePaths: string[] = [];
  for (const extra of bot.extraFolders) {
    const folder = resolveFolder(extra.path, env);
    // An extra folder that cannot be used is left out; the workspace still works.
    if (folder === null || !usableFolder(folder, env, registry, extra.write)) continue;
    (extra.write ? writablePaths : readablePaths).push(folder);
  }

  return {
    botId: bot.id,
    workspaceRoot,
    readablePaths,
    writablePaths,
    deniedPaths: dedupe(deniedPaths, env.platform),
    readOnlyPaths: registry.readOnly,
    // The one part of the app's own data a bot may read: its large results are parked here, and its commands
    // get their private home and temp folder here. One folder per bot: a shared one let any bot read what
    // another bot's tools had returned and what its commands had left behind. It lies inside the denied data
    // folder, so every other bot's scratch folder stays denied; the file tools and the runner open this one
    // by this field.
    scratchDir: api.resolve(env.userDataDir, 'scratch', bot.id),
    // Trash and earlier versions, outside the workspace so a bot cannot edit its own undo history.
    stateDir: api.resolve(env.userDataDir, 'workspaces', workspaceId(workspaceRoot, env.platform)),
    // SEC5: a bot that reads strangers' content, holds private data and has a way out, without the owner's explicit
    // yes for that combination, gets no network for commands, the browser and page watches, whatever its own
    // setting says. The tools that ask about one address at a time keep the bot's setting (`webNetwork`), and
    // the approvals inbox lets no standing answer stand in for the owner. A fault in the rule is the strict answer.
    ...(networkGated(settings, bot.id, env) ? { network: { mode: 'off' as const }, ...(bot.network.mode !== 'off' ? { webNetwork: bot.network } : {}) } : { network: bot.network }),
    envAllowlist: [...(env.platform === 'win32' ? ENV_ALLOWLIST_WINDOWS : ENV_ALLOWLIST_POSIX)],
    limits: { ...COMMAND_LIMITS },
    preset: bot.preset,
  };
}

/**
 * The places a bot may write to as its settings name them, without one look at the disk: a folder on a network drive
 * that does not answer would hold up the whole main process. For whoever only wants to keep away from these places and
 * looks up where they really are itself (`liesOutside`). A bot that was given no folder may be working in either of the
 * two default ones, since which of them it is depends on what is there.
 */
export function writablePlacesAsWritten(settings: Settings, botId: string, env: PolicyEnv): Pick<SandboxPolicy, 'workspaceRoot' | 'writablePaths' | 'scratchDir'> | null {
  const policy = resolveSandboxPolicy(settings, botId, { ...env, realpath: (path) => path });
  if (policy === null) return null;
  const given = findBot(settings, botId)?.workspaceRoot !== undefined;
  const inHome = given ? null : homeBotFolder(botId, env);
  return { workspaceRoot: policy.workspaceRoot, writablePaths: [...policy.writablePaths, ...(inHome !== null ? [inHome] : [])], scratchDir: policy.scratchDir };
}

function networkGated(settings: Settings, botId: string, env: PolicyEnv): boolean {
  try {
    return trifectaGate(settings, botId, env.trifectaFacts?.() ?? {}).networkAsks;
  } catch {
    return true;
  }
}

/**
 * A bot's rules moved onto a review worktree (requirement S3). The agent
 * host names a worktree by id only; this, in the main process, works out the
 * folder and checks it before anything is allowed to write there.
 *
 * - The new workspace is `<workspaceRoot>/.git/waivebot-worktrees/<id>`. The
 *   id is one path segment of lower-case letters, digits and hyphens: no
 *   dot, no slash, so it can never be `..` or reach into another folder.
 * - The folder must exist, be a directory, and still lie inside the bot's
 *   own folder once every link on the way is followed. A link planted under
 *   that name pointing elsewhere is refused.
 * - The owner's real folder, and every extra folder the bot could write to,
 *   become read-only for the turn: what the bot changes lands in the copy
 *   and nowhere else, and reaches the real folder only through a review.
 * - Undo data stays where it was (`stateDir`), outside both.
 *
 * Null (no policy, so tools refuse) when any of this does not hold.
 */
export function forWorktree(policy: SandboxPolicy, worktreeId: string, env: PolicyEnv): SandboxPolicy | null {
  if (!WORKTREE_ID_PATTERN.test(worktreeId)) return null;
  const api = pathApiFor(env.platform);
  const root = policy.workspaceRoot;
  const lexical = api.join(root, '.git', WORKTREE_DIRNAME, worktreeId);
  // Policies of another system (a Windows policy computed in a Linux test) cannot be looked up on this one.
  if (env.platform !== process.platform || env.realpath !== undefined) return null;
  let real: string;
  let realRoot: string;
  try {
    // Not followed: the name itself must be a folder, not a link to one.
    if (!lstatSync(lexical).isDirectory()) return null;
    real = realpathSync.native(lexical);
    realRoot = realpathSync.native(root);
  } catch {
    return null;
  }
  // With every link followed it is still exactly where it was named: nothing on the way (`.git` itself, the
  // holding folder) leads out of the bot's own folder.
  if (real !== api.join(realRoot, '.git', WORKTREE_DIRNAME, worktreeId)) return null;
  if (!isInsidePath(real, realRoot, env.platform) || real === realRoot) return null;
  return {
    ...policy,
    workspaceRoot: real,
    // The real folder and what used to be writable beside it can still be read, and no longer written: they are
    // listed as readable only. (Not as `readOnlyPaths`: that list overrides the workspace, and the copy lies
    // inside the real folder, so it would make the copy itself unwritable.)
    readablePaths: dedupe([...policy.readablePaths, root, ...policy.writablePaths], env.platform),
    writablePaths: [],
  };
}

/** The folder an add-on server run on this computer works in: `<userData>/mcp-work/<id>`. */
export function serviceWorkDir(env: PolicyEnv, id: string): string {
  return pathApiFor(env.platform).resolve(env.userDataDir, 'mcp-work', id);
}

/**
 * The containment rules for an add-on (MCP) server the agent host runs on
 * this computer. Resolved here, in the main process, from the server's own
 * entry in settings; the host receives the result and cannot widen it.
 *
 * - Its only writable place is its own working folder under the app's data
 *   (the caller creates it). It is given no bot's workspace and no folder of
 *   the owner's.
 * - Every protected location is denied, exactly as for a bot: key stores,
 *   browser profiles and the rest of the app's own data.
 * - It has a network only when the owner said so for this server.
 * - From the host's environment it gets the runner's base names plus the
 *   names the owner listed, and never one that looks like a credential.
 *
 * Null (so the server is not started) when there is no such server, it is
 * switched off, or it is not one that runs on this computer.
 */
export function resolveServicePolicy(settings: Settings, kind: 'mcp', id: string, env: PolicyEnv): SandboxPolicy | null {
  if (kind !== 'mcp') return null;
  const server = settings.mcp.servers.find((entry) => entry.id === id);
  if (server === undefined || !server.enabled || server.transport.kind !== 'stdio') return null;
  const api = pathApiFor(env.platform);
  const registry = protectedPaths(env);
  const workspaceRoot = serviceWorkDir(env, id);
  const { envAllowlist, network } = server.transport;
  return {
    // Not a bot: the name only labels the policy, and "mcp-" can never be a connector's prefix (see settings).
    botId: `mcp-${id}`,
    workspaceRoot,
    readablePaths: [],
    writablePaths: [],
    // The working folder lies inside the denied data folder; like a bot's scratch folder it is opened by name,
    // and everything around it stays denied.
    deniedPaths: dedupe([...registry.deny, ...settings.bots.flatMap((bot) => api.resolve(env.userDataDir, 'memory', bot.id))], env.platform),
    readOnlyPaths: registry.readOnly,
    scratchDir: api.resolve(workspaceRoot, '.scratch'),
    stateDir: api.resolve(workspaceRoot, '.state'),
    network: network === 'unrestricted' ? { mode: 'unrestricted' } : { mode: 'off' },
    envAllowlist: [...(env.platform === 'win32' ? ENV_ALLOWLIST_WINDOWS : ENV_ALLOWLIST_POSIX), ...envAllowlist].filter((name) => !isSecretName(name)),
    limits: { ...COMMAND_LIMITS },
    preset: 'ask',
  };
}

/**
 * The bot's own folder, else its default one: `<Documents>/waivebot/<botId>`, or `<home>/waivebot/<botId>` for a
 * new bot where Documents is kept inside OneDrive (see defaultFolder.ts). Null when it is not a usable absolute path,
 * and for a bot whose folder is still to be chosen after moving from another PC (src/main/backup/places.ts).
 */
function workspaceOf(bot: BotDefinition, env: PolicyEnv): string | null {
  if (bot.workspaceRoot !== undefined) return resolveFolder(bot.workspaceRoot, env);
  // Its folder was on another PC and the owner has not chosen one here yet: no folder, so no policy.
  if (bot.folderToChoose !== undefined) return null;
  const folder = defaultWorkspaceOf(bot.id, env);
  return folder === null ? null : resolveFolder(folder, env);
}

/** The folder of a bot that was given none, as written (links not followed). Null when no base folder is known. */
export function defaultWorkspaceOf(botId: string, env: PolicyEnv): string | null {
  const lookUp = realpathOf(env);
  const exists = (path: string): boolean => {
    // Paths of another system (a Windows policy computed in a Linux test) cannot be looked up: nothing is there.
    if (lookUp === null) return false;
    try {
      lookUp(path);
      return true;
    } catch {
      return false;
    }
  };
  return defaultBotFolder(botId, env, exists);
}

/**
 * The folder with links followed, so a link that points into a protected
 * place is judged by where it leads. The folder itself may not exist yet (a
 * default workspace is created on first use): the nearest existing parent is
 * resolved and the rest is appended. Null when nothing on the path resolves.
 */
function resolveFolder(input: string, env: PolicyEnv): string | null {
  const api = pathApiFor(env.platform);
  if (input.includes('\0') || !api.isAbsolute(input)) return null;
  const lexical = api.resolve(input);
  // Paths of another system (a Windows policy computed in a Linux test) cannot be looked up here.
  const lookUp = realpathOf(env);
  if (lookUp === null) return lexical;
  const tail: string[] = [];
  let current = lexical;
  for (;;) {
    try {
      const real = lookUp(current);
      return tail.length === 0 ? real : api.join(real, ...tail);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // Only "not there yet" is walked past. A loop of links, a file where a folder should be or no permission is a refusal.
      if (code !== 'ENOENT') return null;
    }
    const parent = api.dirname(current);
    if (parent === current) return null;
    tail.unshift(api.basename(current));
    current = parent;
  }
}

/** Where a file or a folder really is, with links followed. Null when it lies in a protected place, or that cannot be told. */
export function openPlaceOf(path: string, env: PolicyEnv): string | null {
  const real = resolveFolder(path, env);
  return real === null || inPlaces(real, protectedPaths(env).deny, env) ? null : real;
}

/** Whether `path`, its links followed, lies in one of these places, written either way. */
function inPlaces(path: string, places: readonly string[], env: PolicyEnv): boolean {
  return places.some((place) => bothForms(place, env).some((form) => isInsidePath(path, form, env.platform)));
}

function usableFolder(folder: string, env: PolicyEnv, registry: { deny: string[]; readOnly: string[] }, writes: boolean): boolean {
  const api = pathApiFor(env.platform);
  // A whole drive, or the file system root.
  if (api.parse(folder).root === folder) return false;
  // The home folder itself, or anything that holds it (C:\Users, /home): far more than one bot's work.
  if (bothForms(env.homeDir, env).some((home) => isInsidePath(home, folder, env.platform))) return false;
  return !inPlaces(folder, registry.deny, env) && !(writes && inPlaces(folder, registry.readOnly, env));
}

/**
 * A registry entry as written and as the file system resolves it. The folder
 * being judged has had its links followed, so the entry must be compared the
 * same way: with a home folder that is itself a link, the written form alone
 * would never match.
 */
function bothForms(path: string, env: PolicyEnv): string[] {
  const lookUp = realpathOf(env);
  if (lookUp === null) return [path];
  try {
    const real = lookUp(path);
    return real === path ? [path] : [path, real];
  } catch {
    return [path];
  }
}

/** How this policy's paths are looked up on disk, or null when they are not (see PolicyEnv.realpath). */
function realpathOf(env: PolicyEnv): ((path: string) => string) | null {
  if (env.realpath !== undefined) return env.realpath;
  return env.platform === process.platform ? realpathSync.native : null;
}

/** Names the folder that holds a workspace's trash and earlier versions. The same workspace always gets the same one. */
function workspaceId(root: string, platform: NodeJS.Platform): string {
  const key = platform === 'win32' ? root.toLowerCase() : root;
  return createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 16);
}

function dedupe(paths: readonly string[], platform: NodeJS.Platform): string[] {
  const seen = new Set<string>();
  return paths.filter((path) => {
    const key = platform === 'win32' ? path.toLowerCase() : path;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
