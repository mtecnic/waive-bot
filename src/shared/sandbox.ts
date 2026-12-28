import { z } from 'zod';
import { BotId } from './ids';

/**
 * How much a bot may do without asking, from least to most. The stored values are part of the settings file:
 * 'locked', 'ask' and 'auto' are the three an earlier build wrote, and 'trusted' and 'full' were added beside
 * them, so a file written before they existed reads as it always did. What each level lets through is one
 * table in the main process (main/approvals/rules.ts); nothing here decides anything.
 */
export const PermissionPreset = z.enum(['locked', 'ask', 'auto', 'trusted', 'full']);
export type PermissionPreset = z.infer<typeof PermissionPreset>;

/** The levels from strictest to loosest. The order is what "stricter" means everywhere. */
export const TRUST_ORDER: readonly PermissionPreset[] = ['locked', 'ask', 'auto', 'trusted', 'full'];

function trustRank(level: string): number {
  // A level this build does not know counts as the strictest.
  return Math.max(0, (TRUST_ORDER as readonly string[]).indexOf(level));
}

/** The stricter of two levels. An unknown one counts as the strictest. */
export function stricterLevel(a: PermissionPreset, b: PermissionPreset): PermissionPreset {
  return TRUST_ORDER[Math.min(trustRank(a), trustRank(b))] ?? 'locked';
}

/**
 * The level a turn and its requests are held to: the one chosen for the conversation, else the bot's own. A
 * read-only bot stays read only. With nobody present the stricter of the two holds: a looser level chosen in a
 * conversation is for the time the owner sits there and sees what happens, not for a turn the app starts there
 * later by itself. One function for the main process, which decides by it, and for the agent host, which tells
 * the model.
 */
export function levelInForce(bot: PermissionPreset, chosen: PermissionPreset | undefined, unattended: boolean): PermissionPreset {
  if (bot === 'locked') return 'locked';
  if (chosen === undefined) return bot;
  return unattended ? stricterLevel(bot, chosen) : chosen;
}

/** Whether `level` lets through at least what `floor` does. */
export function levelAtLeast(level: PermissionPreset, floor: PermissionPreset): boolean {
  return trustRank(level) >= trustRank(floor);
}

/**
 * The level a bot's own setting is read as: one of the five, and "ask for everything" for anything else (a value
 * typed by hand, or one written by a later build). A bot whose level cannot be read is asked about everything;
 * it is never a reason to set the whole settings file aside.
 */
export const BotTrustLevel = PermissionPreset.catch('ask');

/** What a command (or a bot's own fetches) may reach. Hosts are exact names, lower case, no wildcards. */
export const NetworkPolicy = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('off') }),
  z.object({ mode: z.literal('allowlist'), hosts: z.array(z.string().min(1).max(253)).max(200) }),
  z.object({ mode: z.literal('unrestricted') }),
]);
export type NetworkPolicy = z.infer<typeof NetworkPolicy>;

/**
 * Everything a command runner needs to contain one bot. Resolved in the main
 * process from settings and the protected-path registry; the agent host only
 * receives it and cannot widen it.
 */
export const SandboxPolicy = z.object({
  botId: BotId,
  /** Absolute, resolved. The only folder a bot writes to without asking. */
  workspaceRoot: z.string().min(1),
  readablePaths: z.array(z.string()),
  writablePaths: z.array(z.string()),
  /** Never readable or writable, whatever else matches (app data, key stores, browser profiles). */
  deniedPaths: z.array(z.string()),
  readOnlyPaths: z.array(z.string()),
  /** Per-session scratch space; the only part of the app's own data a bot may read. */
  scratchDir: z.string().min(1),
  /** Trash and revisions for this workspace. Outside the workspace so a bot cannot edit its own undo history. */
  stateDir: z.string().min(1),
  network: NetworkPolicy,
  /**
   * Set only while SEC5 holds the bot back: the bot's own network setting, for the web tools that put a
   * question to the owner for every address (`askedNetwork`). `network` is off for everything else then,
   * because a command cannot be asked about one address at a time. Main refuses every standing "always"
   * answer for such a request, so each address is asked about.
   */
  webNetwork: NetworkPolicy.optional(),
  /** Names of environment variables a child process may inherit; everything else is scrubbed. */
  envAllowlist: z.array(z.string()),
  limits: z.object({
    defaultTimeoutMs: z.number().int().positive(),
    shellTimeoutMs: z.number().int().positive(),
    maxTimeoutMs: z.number().int().positive(),
    maxStdoutBytes: z.number().int().positive(),
    maxStderrBytes: z.number().int().positive(),
  }),
  preset: PermissionPreset,
});
export type SandboxPolicy = z.infer<typeof SandboxPolicy>;

export interface CommandRequest {
  /** 'none' runs `command` as a program with `args`, with no shell in between. */
  shell: 'powershell' | 'cmd' | 'sh' | 'none';
  command: string;
  args?: string[];
  /** Absolute, already resolved inside the workspace by the caller. */
  cwd?: string;
  stdin?: string;
  timeoutMs?: number;
  /** It was allowed without a question because the container holds any program (`holdsAnyProgram`). A runner of which that is not true refuses it. */
  onlyHeld?: boolean;
}

/** What the app says about a run: to the bot, and to the owner on the card of the command. What only the owner should act on is not in the bot's part. */
export interface CommandNote {
  bot: string;
  owner: string;
  /** One command line the owner may run, shown so that it can be copied. */
  line?: string;
}

export interface CommandResult {
  /** null when the process was killed or never started. */
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** Output passed a cap and was cut. */
  truncated: boolean;
  timedOut: boolean;
  cancelled: boolean;
  durationMs: number;
  /** Something the app itself has to say about this run. Never anything the program printed. */
  note?: CommandNote;
}

export const RunnerKind = z.enum(['windows-sandbox', 'linux-namespaces', 'restricted-process', 'docker']);
export type RunnerKind = z.infer<typeof RunnerKind>;

/**
 * What the command runner in force can really do, reported as measured and
 * shown to the user as is. `verifiedHere` is true only when this build's
 * tests exercised the claim on this kind of machine.
 */
export const RunnerCapabilities = z.object({
  kind: RunnerKind,
  available: z.boolean(),
  fsWriteConfined: z.boolean(),
  fsReadDenied: z.boolean(),
  networkOff: z.boolean(),
  networkAllowlist: z.boolean(),
  processTreeKill: z.boolean(),
  verifiedHere: z.boolean(),
  /** Plain-language summary for the settings page. */
  note: z.string(),
  /**
   * Set when a container exists for this kind of computer but is not in force here: why, in a sentence the owner
   * can read. The runner in force is then the plain one, and every command asks.
   */
  fallbackReason: z.string().optional(),
  /**
   * True only in the answer to "how are commands contained here?" while the container's first check on this PC
   * is still running: nothing is claimed yet (every claim above is false), and whoever asked should ask again
   * in a moment. Never set on an answer a command is run on.
   */
  checking: z.boolean().optional(),
  /**
   * Windows container only, and only when it was measured on this PC at the last check: a program inside the
   * container cannot open the NUL device at all. Git for Windows opens it at every start and ends when it
   * cannot, and so does `> nul` in cmd. It decides one thing: a command that starts Git is then put to the
   * owner every single time and, on their yes, runs outside the container (never in unattended work). Every
   * other command stays inside. It is also said to the owner and to the bot.
   */
  nulDeviceClosed: z.boolean().optional(),
  /**
   * Windows, measured on this PC: a program in the container is on a desktop of its own, does not see the screen of
   * the person at the computer and does not get back to it. Left out where that was not shown.
   */
  screenClosed: z.boolean().optional(),
});
export type RunnerCapabilities = z.infer<typeof RunnerCapabilities>;

/**
 * Whether a program this app starts on this computer with its network switched off is really kept off the
 * network: the container exists here, its "no network" was measured here, and it is the runner in force. SEC5
 * counts an add-on program as a way out wherever this is false. Unknown (the host has not reported yet) is false.
 */
export function programsHeldOffline(capabilities: RunnerCapabilities | null | undefined): boolean {
  return capabilities !== null && capabilities !== undefined && capabilities.available && capabilities.networkOff && capabilities.verifiedHere;
}

/**
 * Whether commands are held inside an operating-system container that was measured on this computer.
 *
 * One kind of command is not, even where this is true: a Git command on Windows where the container may not
 * open the NUL device (`nulDeviceClosed`). It runs outside, but only on the owner's yes for that single
 * command, given while they are there; no rule, no remembered permission and no unattended run lets one
 * through. So this still says what it is used for: what a command may do WITHOUT the owner being asked.
 */
export function commandsAreContained(capabilities: RunnerCapabilities | null | undefined): boolean {
  return capabilities !== null && capabilities !== undefined && capabilities.available && capabilities.fsWriteConfined && capabilities.verifiedHere;
}

/**
 * Whether the container holds a command in every way a level relies on when it lets one run without asking:
 * what it can change AND what it can read. From "Auto inside its folder" up, a command with no warning sign
 * runs unasked, and the labeller cannot see a path a command puts together while it runs; the container is then
 * the only thing between such a command and the protected places of this computer. Both containers this app
 * has report all of their claims or none, so today this is the same answer as `commandsAreContained`; it is
 * asked separately so that a runner which one day confines writes only never lets a command through by level.
 */
export function commandsFullyContained(capabilities: RunnerCapabilities | null | undefined): boolean {
  return commandsAreContained(capabilities) && capabilities?.fsReadDenied === true;
}

/**
 * Whether the container keeps in a program nobody has looked at, a script above all: what it can change, what it
 * can read, the network, and what it could ask another program outside to do for it. "Full auto" runs a script
 * without asking only then. The Windows AppContainer closes everything that was not opened for it by name, other
 * programs' pipes and Windows' own services included, and was tried against these ways out. It does not close the
 * screen; a desktop of the program's own does, and where this PC did not show that it holds, it does not count
 * (`screenClosed`): a script would see what stands on the screen. The Linux container
 * leaves other files readable, and with them the sockets through which programs outside take orders (a desktop's
 * message bus, Docker), so it does not count here.
 */
export function holdsAnyProgram(capabilities: RunnerCapabilities | null | undefined): boolean {
  return commandsFullyContained(capabilities) && programsHeldOffline(capabilities) && capabilities?.kind === 'windows-sandbox' && capabilities.screenClosed === true;
}

/** What every child process may see of the host's environment, before a policy adds to it. */
export const BASE_ENV_NAMES: readonly string[] = ['PATH', 'SystemRoot', 'ComSpec', 'PATHEXT', 'LANG', 'LC_ALL', 'TERM', 'TZ'];

/**
 * Names Windows gives every new process whether or not they were handed to it: when one is missing from the
 * environment a program is started with, the process starter (libuv, inside Node and Electron) copies the
 * parent's value in. So a child on Windows always sees these, and an environment built here that leaves them
 * out is not the environment the child gets. The ones that say where "home" is are therefore set on purpose
 * (see windowsHomeVars); the rest name the machine and the account and hold no secret.
 */
export const WINDOWS_FORCED_ENV_NAMES: readonly string[] = ['HOMEDRIVE', 'HOMEPATH', 'LOGONSERVER', 'PATH', 'SYSTEMDRIVE', 'SYSTEMROOT', 'TEMP', 'USERDOMAIN', 'USERNAME', 'USERPROFILE', 'WINDIR'];

/**
 * HOMEDRIVE and HOMEPATH for a home folder given as a Windows path, so that the three ways a Windows program
 * asks for "home" (USERPROFILE, HOMEDRIVE + HOMEPATH, and HOME for tools that came from elsewhere) give the
 * same folder. Without them the two would be filled in from the app's own environment and name the owner's
 * real profile while USERPROFILE names the private one. Empty for a path that is not a Windows one.
 */
export function windowsHomeVars(home: string): Record<string, string> {
  const drive = /^([A-Za-z]:)([\\/].*)?$/.exec(home);
  if (drive !== null) return { HOMEDRIVE: drive[1] as string, HOMEPATH: (drive[2] ?? '\\').replace(/\//g, '\\') };
  // A folder on a network share: the share stands where the drive would.
  const share = /^([\\/]{2}[^\\/]+[\\/][^\\/]+)([\\/].*)?$/.exec(home);
  if (share !== null) return { HOMEDRIVE: (share[1] as string).replace(/\//g, '\\'), HOMEPATH: (share[2] ?? '\\').replace(/\//g, '\\') };
  return {};
}

/**
 * Names that look like credentials. Checked after the allowlist, so a name on
 * a policy's allowlist still does not pass: an allowlist is typed by a person
 * in a hurry, and "pass GITHUB_TOKEN through" is exactly the mistake this
 * stops. In the earlier project a keyring password and a
 * messaging token reached every command the model ran, while the transcript
 * looked clean because only the names were hidden from the model.
 */
const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|PRIVATE|SESSION_ID)/i;

export function isSecretName(name: string): boolean {
  return SECRET_NAME.test(name);
}

/**
 * The network rule for a tool whose every request is put to the owner as a
 * question about one address (web_fetch, web_search, research). For a bot
 * held back by SEC5 that is the bot's own setting, asked about each time;
 * otherwise it is the same rule commands run under.
 */
export function askedNetwork(policy: Pick<SandboxPolicy, 'network' | 'webNetwork'>): NetworkPolicy {
  return policy.webNetwork ?? policy.network;
}
