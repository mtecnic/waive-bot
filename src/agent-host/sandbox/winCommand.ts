import { statSync } from 'node:fs';
import { win32 } from 'node:path';

/**
 * Starting a program on Windows that is installed as a `.cmd` or `.bat`
 * file, or that is named without its extension (`npx`).
 *
 * Two things are true of Windows and not of the other systems:
 *
 * - The process starter only tries `.exe` (and `.com`) for a bare name. A
 *   program installed by npm is a `.cmd` file, so `npx` is "not found"
 *   although typing it in a terminal works. The name is therefore looked up
 *   here, through PATH and PATHEXT, before anything is started.
 * - A `.cmd` or `.bat` file is not a program: only `cmd.exe` can run it, and
 *   Node refuses to start one directly (EINVAL, since its 2024 security
 *   fix). It has to be started as `cmd.exe /c "<one command line>"`, and
 *   that one line is read by cmd, whose rules are not those of an ordinary
 *   program: `&`, `|`, `<`, `>`, `^` and `%NAME%` mean something to it.
 *
 * So the whole difficulty is writing that one line such that an argument can
 * never be read as anything but an argument. The rules used here are those
 * the Rust standard library adopted after the 2024 "BatBadBut" reports,
 * which differ from the caret escaping some Node libraries use:
 *
 * - An argument made only of letters, digits and `# $ * + - . / : ? @ \ _`
 *   is written as it is. Nothing in that set means anything to cmd.
 * - Every other argument is put between double quotes. Between quotes cmd
 *   takes `& | < > ^ ( )` and spaces as ordinary text, at every level: a
 *   batch file that hands its arguments on with `%*` has cmd read them a
 *   second time, and quoted text reads the same the second time, which
 *   caret escaping does not (it has to guess how many times it is read).
 * - A double quote inside an argument is written as two (`""`), with the
 *   backslashes before it doubled. For cmd that closes and opens the quoted
 *   stretch with nothing in between, so what follows is still quoted; for
 *   the program that finally receives it, it is one quote character. The
 *   usual `\"` is exactly what must not be written: cmd does not know it,
 *   takes the quote as the end of the quoted stretch, and reads the rest of
 *   the argument as commands.
 * - Backslashes at the end of a quoted argument are doubled, so the closing
 *   quote stays a closing quote.
 * - `%` is the one character quotes do not switch off. Each is written as
 *   `%%cd:~,%`: cmd leaves the first `%` alone and replaces `%cd:~,%` (the
 *   current folder, cut to nothing) with nothing, so one `%` is left and no
 *   `%NAME%` is ever formed from the argument's own text.
 * - `!NAME!` is only read when "delayed expansion" is on. cmd is started
 *   with `/v:OFF`, so it is off whatever the PC's own default is, and with
 *   `/e:ON`, which the `%cd:~,%` form needs.
 * - A line break or a NUL cannot be written into one command line at all:
 *   cmd stops reading there. Such an argument is refused with an error
 *   that says so. So is a command line longer than cmd reads (8,191
 *   characters, less the batch file's own line).
 *
 * - cmd.exe refuses a network share (`\\server\share\...`) as its current
 *   folder and silently works in the Windows folder instead. A batch file
 *   that is to be started in such a folder is therefore not started.
 *
 * What this cannot promise: what the batch file itself does with its
 * arguments. One that turns delayed expansion on, or hands its arguments to
 * `call`, reads them again by rules nobody outside it controls. The shims
 * npm writes do neither.
 *
 * NOT VERIFIED ON A DESKTOP. The line is checked here as text, and on the
 * Windows CI job by starting a real `.cmd` file and comparing the arguments
 * the program behind it received (test/unit/winCommand.test.ts).
 */

/** What is needed to find a program by name, given by the caller so the Windows rules can be tested anywhere. */
export interface SpawnLookup {
  /** The PATH the program will be started with. */
  path: string;
  /** PATHEXT; the system's usual list when left out. */
  pathExt?: string;
  /** The folder the program is started in; a relative path with a folder in it is read from here. */
  cwd?: string;
  /** The system's own ComSpec, if it names cmd.exe by a full path. */
  comSpec?: string;
  /** SystemRoot (C:\Windows), for finding cmd.exe when ComSpec does not say. */
  systemRoot?: string;
  isFile(path: string): boolean;
}

export interface ResolvedSpawn {
  file: string;
  args: string[];
  /** Set when `args` is already one finished command line that must be handed over untouched. */
  windowsVerbatimArguments?: true;
}

/** An argument, or a program path, that cannot be written into a cmd.exe command line. The message is for a person. */
export class CmdLineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CmdLineError';
  }
}

export const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';

const isBatchFile = (file: string): boolean => /\.(cmd|bat)$/i.test(file);

/** Characters that mean nothing to cmd, quoted or not. Anything else makes the argument a quoted one. */
const PLAIN_ARG = /^[A-Za-z0-9#$*+\-./:?@\\_]+$/;

/** What stands for one `%` in a cmd command line: see the note at the top. */
const PERCENT = '%%cd:~,%';

const UNWRITABLE = /[\r\n\0]/;

/**
 * One argument as it is written into a cmd.exe command line. Throws CmdLineError for an argument that holds a
 * line break or a NUL. Exported for the table test.
 */
export function quoteCmdArg(arg: string): string {
  if (UNWRITABLE.test(arg)) throw new CmdLineError('An argument with a line break in it cannot be passed to a program that is installed as a .cmd or .bat file. Put it on one line.');
  // A backslash at the end is only safe inside quotes that double it: a batch file that writes "%1" would otherwise have its closing quote escaped.
  if (arg !== '' && PLAIN_ARG.test(arg) && !arg.endsWith('\\')) return arg;
  let out = '"';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === '\\') {
      backslashes += 1;
      out += ch;
      continue;
    }
    if (ch === '"') {
      // n backslashes and a quote become 2n backslashes and two quotes.
      out += '\\'.repeat(backslashes) + '""';
    } else if (ch === '%') {
      out += PERCENT;
    } else {
      out += ch;
    }
    backslashes = 0;
  }
  return `${out}${'\\'.repeat(backslashes)}"`;
}

/** The path of a batch file as it is written into the command line: always quoted. */
function quoteCmdProgram(file: string): string {
  // A Windows file name can hold neither; a path that does is not one, and must not be handed to cmd.
  if (UNWRITABLE.test(file) || file.includes('"')) throw new CmdLineError('The program was not started: its path cannot be written into a command line.');
  return `"${file.replaceAll('%', PERCENT)}"`;
}

/**
 * The one command line for `cmd.exe /s /c`: the whole of it between an extra pair of quotes, which `/s` makes
 * cmd take off again without looking at what is between them.
 */
export function cmdCommandLine(file: string, args: readonly string[]): string {
  const line = `"${[quoteCmdProgram(file), ...args.map(quoteCmdArg)].join(' ')}"`;
  if (line.length > MAX_CMD_LINE_CHARS) {
    throw new CmdLineError(`The program was not started: it is installed as a .cmd or .bat file, and Windows passes such a program at most about ${String(MAX_CMD_LINE_CHARS)} characters of arguments. Make the text shorter.`);
  }
  return line;
}

/** cmd.exe reads at most 8,191 characters of command line; the rest of the room is left for the batch file's own line. */
export const MAX_CMD_LINE_CHARS = 7000;

/** The switches cmd.exe is started with, before the command line. */
export const CMD_SWITCHES: readonly string[] = ['/d', '/e:ON', '/v:OFF', '/s', '/c'];

/** cmd.exe by its full path: ComSpec when it names cmd.exe, else the one under SystemRoot. Never a bare name. */
export function cmdExePath(lookup: Pick<SpawnLookup, 'comSpec' | 'systemRoot'>): string {
  const comSpec = lookup.comSpec;
  if (comSpec !== undefined && win32.isAbsolute(comSpec) && win32.basename(comSpec).toLowerCase() === 'cmd.exe') return comSpec;
  const root = lookup.systemRoot !== undefined && win32.isAbsolute(lookup.systemRoot) ? lookup.systemRoot : 'C:\\Windows';
  return win32.join(root, 'System32', 'cmd.exe');
}

function extensions(lookup: SpawnLookup): string[] {
  const list = (lookup.pathExt ?? DEFAULT_PATHEXT).split(';').filter((ext) => /^\.[^\\/.:]+$/.test(ext));
  return list.length > 0 ? list : DEFAULT_PATHEXT.split(';');
}

/** The file itself when its name already ends in one of the extensions, else the first `file + extension` that exists. */
function withExtension(file: string, lookup: SpawnLookup): string | null {
  const exts = extensions(lookup);
  const lower = file.toLowerCase();
  if (exts.some((ext) => lower.endsWith(ext.toLowerCase()))) return lookup.isFile(file) ? file : null;
  for (const ext of exts) {
    // PATHEXT is written in capitals; the name shown to the owner reads better as files are usually named.
    const candidate = `${file}${ext.toLowerCase()}`;
    if (lookup.isFile(candidate)) return candidate;
  }
  return null;
}

/**
 * The file a program name or path stands for on Windows, or null when none was found.
 *
 * A bare name is looked for in each folder of PATH (full paths only; never the current folder, which cmd
 * itself would try first), with each extension of PATHEXT in turn, as a terminal does. A name without an
 * extension is never taken as it is: beside `npx.cmd` npm also installs a file called just `npx`, which is a
 * script for another shell.
 */
export function findWindowsProgram(file: string, lookup: SpawnLookup): string | null {
  if (file === '' || file.includes('\0')) return null;
  if (/[\\/]/.test(file) || /^[A-Za-z]:/.test(file)) {
    const full = win32.isAbsolute(file) ? file : lookup.cwd !== undefined && win32.isAbsolute(lookup.cwd) ? win32.resolve(lookup.cwd, file) : null;
    if (full === null) return null;
    // With one of the extensions when that file exists (a path ending in `npm/npx` means `npx.cmd`, not the shell
    // script beside it); otherwise a path that names an existing file is that file, whatever it ends in.
    return withExtension(full, lookup) ?? (lookup.isFile(full) ? full : null);
  }
  for (const dir of lookup.path.split(win32.delimiter)) {
    if (dir === '' || !win32.isAbsolute(dir)) continue;
    const found = withExtension(win32.join(dir, file), lookup);
    if (found !== null) return found;
  }
  return null;
}

/**
 * How to start `file` with `args` on this platform.
 *
 * Anywhere but Windows, and for an ordinary program on Windows: the file
 * (found through PATH and PATHEXT when it was a bare name) and the
 * arguments as given. For a `.cmd` or `.bat` file: cmd.exe by its full
 * path and one finished command line, to be handed over untouched
 * (`windowsVerbatimArguments`). A program that is not found is returned as
 * given, so the start fails in the ordinary way and says so.
 *
 * Throws CmdLineError when a batch file would be given an argument that
 * cannot be written into a command line.
 */
export function resolveSpawn(file: string, args: readonly string[], platform: NodeJS.Platform, lookup: SpawnLookup): ResolvedSpawn {
  if (platform !== 'win32') return { file, args: [...args] };
  const found = findWindowsProgram(file, lookup) ?? file;
  if (!isBatchFile(found)) return { file: found, args: [...args] };
  // cmd.exe cannot have a network share as its current folder: it says so and carries on in the Windows folder,
  // so the program would work somewhere other than where it was meant to. Nothing is started instead.
  if (lookup.cwd !== undefined && (/^[\\/]{2}(?![?.][\\/])/.test(lookup.cwd) || /^[\\/]{2}\?[\\/]UNC[\\/]/i.test(lookup.cwd))) {
    throw new CmdLineError('The program was not started: it is installed as a .cmd or .bat file, and Windows cannot start such a program in a folder on a network share. Use a folder on a drive of this PC.');
  }
  return { file: cmdExePath(lookup), args: [...CMD_SWITCHES, cmdCommandLine(found, args)], windowsVerbatimArguments: true };
}

/** A variable of a Windows environment, whose names are not case-sensitive (Path, PATH). */
function envValue(env: Record<string, string | undefined>, name: string): string | undefined {
  const direct = env[name];
  if (direct !== undefined) return direct;
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) if (value !== undefined && key.toUpperCase() === upper) return value;
  return undefined;
}

function isFileOnDisk(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * The lookup for a real start: PATH and PATHEXT are the ones the program itself will be given (as the process
 * starter reads them), falling back to the host's; cmd.exe is always found from the host's own environment,
 * never from what a caller built for the child.
 */
export function hostSpawnLookup(childEnv: Record<string, string | undefined>, cwd?: string): SpawnLookup {
  const pathExt = envValue(childEnv, 'PATHEXT') ?? envValue(process.env, 'PATHEXT');
  const comSpec = envValue(process.env, 'ComSpec');
  const systemRoot = envValue(process.env, 'SystemRoot');
  return {
    path: envValue(childEnv, 'PATH') ?? envValue(process.env, 'PATH') ?? '',
    ...(pathExt !== undefined ? { pathExt } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(comSpec !== undefined ? { comSpec } : {}),
    ...(systemRoot !== undefined ? { systemRoot } : {}),
    isFile: isFileOnDisk,
  };
}
