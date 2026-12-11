import { z } from 'zod';
import { BotId, OpaqueId } from './ids';

/**
 * Contract for external engines (requirement S9): the owner's own, unmodified
 * Claude Code, Codex CLI or GitHub Copilot CLI, started as a subprocess with
 * the owner's own login. waivebot does not contain what such a program does,
 * so every run asks first and, by default, runs only inside a review
 * worktree. Everything an engine prints is untrusted input.
 */
export const EngineId = z.enum(['claude-code', 'codex', 'copilot']);
export type EngineId = z.infer<typeof EngineId>;

export const EngineMode = z.enum(['headless', 'acp']);
export type EngineMode = z.infer<typeof EngineMode>;

/**
 * Options that switch off an engine's own permission checks or its own
 * sandbox, or that reach the same result by another route: a settings or
 * config file or override, a named profile, a list of tools that need no
 * asking, another permission asker, another working folder. They are refused
 * in `extraArgs` whatever the owner typed: an engine is started as its maker
 * ships it, never with its brakes removed. Compared on the option name,
 * before any `=value`, case-insensitively.
 */
export const FORBIDDEN_ENGINE_FLAGS: readonly string[] = [
  '--dangerously-skip-permissions',
  '--allow-dangerously-skip-permissions',
  '--dangerously-bypass-approvals-and-sandbox',
  '--permission-mode',
  '--permission-prompt-tool',
  '--yolo',
  '--full-auto',
  '--allow-all-tools',
  '--allow-all-paths',
  '--allow-all-urls',
  '--allow-all',
  '--allow-tool',
  '--allowedtools',
  '--allowed-tools',
  '--disallowedtools',
  '--disallowed-tools',
  '--tools',
  '--no-sandbox',
  '--sandbox',
  '--ask-for-approval',
  '--add-dir',
  '--cd',
  '--config',
  '--settings',
  '--setting-sources',
  '--mcp-config',
  '--additional-mcp-config',
  '--strict-mcp-config',
  '--profile',
  '--oss',
  '-a',
  '-s',
  '-c',
];

/**
 * Short options whose letter means approval, sandbox, config or folder in at
 * least one of the three programs (`-a`, `-s`, `-c`/`-C`), in any case.
 */
const FORBIDDEN_SHORT_LETTERS = 'asc';

/**
 * Whether an argument is one of the refused options.
 *
 * Long options: by name, with or without `=value`, plus anything that
 * announces itself as dangerous or as an allow-list.
 *
 * Short options: these programs accept a value attached to the letter
 * (`-sdanger-full-access` is `-s danger-full-access`) and letters run
 * together (`-vs...`), so a comparison of whole words is not enough. A
 * single-dash argument is let through only when it is one letter or digit
 * that is not on the list, or the model option with its value attached.
 */
export function isForbiddenEngineFlag(arg: string): boolean {
  const trimmed = arg.trim();
  const name = (trimmed.split('=')[0] ?? '').toLowerCase();
  if (name.startsWith('--')) {
    if (FORBIDDEN_ENGINE_FLAGS.includes(name)) return true;
    return name.startsWith('--dangerously') || name.startsWith('--allow') || name.includes('bypass') || name.includes('skip-permission');
  }
  if (!name.startsWith('-') || name === '-') return false;
  const letter = name[1] ?? '';
  if (FORBIDDEN_SHORT_LETTERS.includes(letter)) return true;
  if (letter === 'm') return false;
  // Anything longer than one letter could carry a refused letter or an attached value behind a harmless one.
  return trimmed.length !== 2;
}

/**
 * The stricter rule for what the owner's settings add. `-p` is how two of
 * the programs are told to answer once and exit, so this app passes it
 * itself; in the third it picks a named profile, which can carry any of the
 * refused settings. It is therefore never accepted from settings.
 */
export function isForbiddenEngineExtraArg(arg: string): boolean {
  return isForbiddenEngineFlag(arg) || arg.trim().toLowerCase() === '-p';
}

/** An absolute path on either kind of system. A bare name would be looked up on PATH, which the page must not steer. */
const AbsoluteProgramPath = z
  .string()
  .min(1)
  .max(4096)
  .refine((value) => /^(\/|[A-Za-z]:[\\/])/.test(value), 'Choose the program file itself.');

export const EngineEntry = z.object({
  enabled: z.boolean().default(false),
  /** The program the owner picked in the system's own dialog. Unset means "found on PATH", shown before use. */
  command: AbsoluteProgramPath.optional(),
  mode: EngineMode.default('headless'),
  extraArgs: z
    .array(z.string().min(1).max(512))
    .max(16)
    .default([])
    .refine((args) => !args.some(isForbiddenEngineExtraArg), 'An option that switches off the program\'s own safety checks cannot be used.'),
  timeoutMinutes: z.number().int().min(1).max(240).default(30),
  /**
   * The owner's choice to start this program as an ordinary one although this computer has a protective
   * container for programs. Off unless the owner says otherwise. Inside the container the program cannot read
   * its own sign-in in the owner's home folder, so a real coding program usually needs this switched on; the
   * app says so when a contained run fails and never starts the program outside the container by itself.
   */
  runUncontained: z.boolean().default(false),
});
export type EngineEntry = z.infer<typeof EngineEntry>;

export const EngineSettings = z.object({
  entries: z.partialRecord(EngineId, EngineEntry).default({}),
  /** An engine runs only for a bot whose changes go through review. The owner can switch this off, per the warning shown. */
  requireReview: z.boolean().default(true),
});
export type EngineSettings = z.infer<typeof EngineSettings>;

export interface EngineStatus {
  id: EngineId;
  found: boolean;
  path?: string;
  /** What the program printed for `--version`, cut short. Untrusted. */
  version?: string;
  enabled: boolean;
  modes: EngineMode[];
}

export const MAX_ENGINE_TASK_CHARS = 20_000;

export const EngineRunRequest = z.object({
  engine: EngineId,
  task: z.string().min(1).max(MAX_ENGINE_TASK_CHARS),
  /** The folder the engine is started in: a review worktree unless the owner switched `requireReview` off. */
  cwd: z.string().min(1).max(4096),
  botId: BotId,
  runId: OpaqueId,
});
export type EngineRunRequest = z.infer<typeof EngineRunRequest>;

export interface EngineRunResult {
  ok: boolean;
  exitCode: number | null;
  /** What the engine answered. Untrusted. */
  text: string;
  truncated: boolean;
  timedOut: boolean;
  cancelled: boolean;
  /** What the engine itself said the run cost, when it said so. Shown, never metered as fact. */
  costNote?: string;
}

/**
 * The exact payload an approval for one engine run is bound to: the program
 * file, every argument, the folder and the whole task. A yes for one of
 * these is not a yes for another.
 */
export interface EngineRunPayload {
  tool: 'engine';
  engine: EngineId;
  program: string;
  args: string[];
  folder: string;
  task: string;
}

export const ENGINE_LABELS: Readonly<Record<EngineId, string>> = {
  'claude-code': 'Claude Code',
  codex: 'Codex CLI',
  copilot: 'GitHub Copilot CLI',
};
