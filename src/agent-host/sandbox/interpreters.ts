import { constants as fsConstants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { posix, win32 } from 'node:path';
import type { CommandRequest } from '../../shared/sandbox';
import { spawnBounded } from './proc';

/** Looks for an executable; resolves to its absolute path or null. Injected so tests need no real PATH. */
export type Probe = (name: string) => Promise<string | null>;

export interface FoundShell {
  shell: Exclude<CommandRequest['shell'], 'none'>;
  /** Absolute path of the program. */
  file: string;
  /** Arguments that make it run one command string non-interactively. */
  argsFor(command: string): string[];
  /** Arguments that make it read the command from standard input, for commands too long for a command line. */
  stdinArgs: string[];
  /** Text to put before a command sent on standard input, when the shell needs any. */
  stdinPrefix?: string;
}

/** The flags every PowerShell start gets: no profile script (it is the user's code, not the bot's), and never a prompt. */
export const POWERSHELL_FLAGS: readonly string[] = ['-NoProfile', '-NonInteractive'];

/**
 * Put in front of every PowerShell command. Without it PowerShell writes redirected output in the PC's
 * legacy code page, and the app, which reads UTF-8, shows accented and non-Latin text as garbage.
 */
export const POWERSHELL_UTF8_PRELUDE = '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [Console]::OutputEncoding; ';

/**
 * PowerShell at this path, as the shell commands run in. `extraFlags` go before the command: the Windows
 * container adds `-ExecutionPolicy Bypass` there, because inside it the policy of the PC cannot be relied on to
 * be readable and a script the bot wrote in its own folder is the bot's own code either way.
 */
export function powershellAt(file: string, extraFlags: readonly string[] = []): FoundShell {
  const flags = [...POWERSHELL_FLAGS, ...extraFlags];
  return {
    shell: 'powershell',
    file,
    argsFor: (command) => [...flags, '-Command', POWERSHELL_UTF8_PRELUDE + command],
    stdinPrefix: POWERSHELL_UTF8_PRELUDE.trimEnd() + '\n',
    stdinArgs: [...flags, '-Command', '-'],
  };
}

/**
 * A text as a PowerShell single-quoted string. Inside one, only the quote itself means anything, and it is
 * written twice. PowerShell also takes the four typographic single quotes for one, so they are doubled too:
 * a folder called “Sam’s work” must not end the string early.
 */
export function psQuote(text: string): string {
  return `'${text.replace(/['‘’‚‛]/g, (quote) => quote + quote)}'`;
}

/** The exit code and the start of the line a contained PowerShell ends with when it could not get into its working folder. */
export const CONTAINED_CWD_EXIT = 97;
export const containedCwdMarker = (nonce: string): string => `wb-cwd-failed:${nonce}:`;
/** The start of the line Windows PowerShell 5.1 writes to standard error when its everyday commands could not be loaded inside the container. */
export const CONTAINED_SHELL_TROUBLE = 'wb-shell-trouble:';
/** The start of every line of `containedPowershellDiagnostics`. */
export const CONTAINED_DIAG_PREFIX = 'wb-diag ';
/** PowerShell: the exception in a `catch` block as one line, in full, inner exceptions included. */
const PS_EXCEPTION = "($_.Exception.ToString() -replace '\\s+', ' ')";

/** The five commands of PowerShell that follow a path from the drive down before they do anything (see `workDriveRepair`). */
export const WORK_DRIVE_COMMANDS: readonly string[] = ['Remove-Item', 'Move-Item', 'Rename-Item', 'Set-Location', 'Push-Location'];

/**
 * PowerShell, for a session that stands on the "Work" drive (point 2 of `containedPowershellPrelude`): makes five
 * everyday commands usable there. Part of the prelude, on one line.
 *
 * What was wrong, in both PowerShells: `Remove-Item notes.txt` answered "Access is denied", and so did Move-Item
 * and Rename-Item, with a path that is not written in full; `cd` did with one that is. Nothing was wrong with the
 * rights. These commands first work out how a path is spelled by looking up every folder on it from the drive down
 * (FileSystemProvider.NormalizeThePath), and the folders above the bot's own are closed to the container. The
 * three that change files do not do so for a path written in full, and the two that move to another folder do not
 * for one on the "Work" drive. So each gets its path in the form it can use, and is otherwise the command it was:
 * a function of the same name (PowerShell's own way of wrapping a command, `ProxyCommand`) that passes everything
 * on, with `rm`, `del`, `mv`, `ren` and `cd` leading to it as they do to the command.
 *
 * What is changed in a path, and nothing else:
 * - `Remove-Item`, `Move-Item`, `Rename-Item`: a path on the "Work" drive is written in full. Where wildcards
 *   count (`-Path`, and names that arrive through the pipeline), only those the command itself wrote are
 *   wildcards: what comes from the name of the bot's folder, or of the folder PowerShell stands in, is marked as
 *   plain characters. (Standing in a folder called "[id]", `Remove-Item page.tsx` would otherwise look in "i" and "d".)
 * - Left as it was written, and so refused as before: a path that names the folder PowerShell stands in or one
 *   above it, up to the bot's own, also by a wildcard. PowerShell deletes and moves none of these, but knows
 *   them only by the name of the drive.
 * - `Set-Location`, `Push-Location`: a full path of the bot's folder, or of one inside it, is written on "Work".
 *
 * This decides nothing about what a command may do: the container does, and what it refuses stays refused. If a
 * wrapper cannot be made (a PC that allows only a limited language), the command stays as it is and $wbNote says why.
 */
function workDriveRepair(root: string): string {
  const params = "foreach ($wbN in @('Path', 'LiteralPath')) { if ($PSBoundParameters.ContainsKey($wbN)) { $wbHad = $PSBoundParameters[$wbN]; $wbNew = @(foreach ($wbOne in $wbHad) { FIX }); if ($wbHad -is [array]) { $PSBoundParameters[$wbN] = [string[]]$wbNew } else { $PSBoundParameters[$wbN] = [string]$wbNew[0] } } }; ";
  const send = '$steppablePipeline.Process($_)';
  return [
    "if ($wbHow -eq 'drive') {",
    `$global:wbRoot = ${psQuote(root)};`,
    'function global:wbWhole($wbV, $wbGlob) { if ($wbV -isnot [string] -or $wbV -eq \'\') { return $wbV }; $wbP = $null; $wbD = $null;',
    'try { $wbW = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($wbV, [ref]$wbP, [ref]$wbD) } catch { return $wbV };',
    "if ($null -eq $wbD -or $wbD.Name -ne 'Work') { return $wbV };",
    // The path piece by piece: as names ($wbA), and as it is handed on ($wbT), where a piece of the folder PowerShell stands in is no wildcard.
    "$wbCut = [char[]]@('\\', '/'); $wbNone = [StringSplitOptions]::RemoveEmptyEntries; $wbHere = @(([string]$wbD.CurrentLocation).Split($wbCut, $wbNone));",
    "$wbA = [System.Collections.Generic.List[string]]::new(); $wbT = [System.Collections.Generic.List[string]]::new(); $wbRest = $wbV -replace '^Work:', '';",
    "if ($wbRest -notmatch '^[\\/]') { foreach ($wbS in $wbHere) { $wbA.Add($wbS); $wbT.Add([System.Management.Automation.WildcardPattern]::Escape($wbS)) } };",
    "foreach ($wbS in $wbRest.Split($wbCut, $wbNone)) { if ($wbS -eq '.') { continue }; if ($wbS -ne '..') { $wbA.Add($wbS); $wbT.Add($wbS); continue }; if ($wbA.Count -eq 0) { return $wbV }; $wbA.RemoveAt($wbA.Count - 1); $wbT.RemoveAt($wbT.Count - 1) };",
    // PowerShell has the last word on what a path means: where it reads it in another way, nothing is changed.
    "$wbAll = $wbRoot + '\\' + ($wbA -join '\\'); if ($wbA.Count -eq 0 -or $wbW.TrimEnd($wbCut) -ne $wbAll) { return $wbV };",
    "if ($wbA.Count -le $wbHere.Count) { $wbIn = $true; for ($wbK = 0; $wbK -lt $wbA.Count; $wbK++) { if ($wbGlob) { $wbIn = $wbIn -and [System.Management.Automation.WildcardPattern]::new($wbT[$wbK], 'IgnoreCase').IsMatch($wbHere[$wbK]) } else { $wbIn = $wbIn -and $wbA[$wbK] -eq $wbHere[$wbK] } }; if ($wbIn) { return $wbV } };",
    "if ($wbGlob) { return [System.Management.Automation.WildcardPattern]::Escape($wbRoot) + '\\' + ($wbT -join '\\') }; return $wbAll };",
    "function global:wbWork($wbV) { if ($wbV -is [string]) { $wbW = $wbV.Replace('/', '\\'); if (($wbW.TrimEnd('\\') + '\\').StartsWith($wbRoot + '\\', [StringComparison]::OrdinalIgnoreCase)) { return 'Work:\\' + $wbW.Substring($wbRoot.Length).TrimStart('\\') } }; return $wbV };",
    `foreach ($wbC in @(${WORK_DRIVE_COMMANDS.map(psQuote).join(', ')})) { try {`,
    "$wbText = [System.Management.Automation.ProxyCommand]::Create([System.Management.Automation.CommandMetadata]::new($ExecutionContext.InvokeCommand.GetCommand('Microsoft.PowerShell.Management\\' + $wbC, [System.Management.Automation.CommandTypes]::Cmdlet)));",
    "$wbOne = 'wbWhole $wbOne ($wbN -eq ''Path'')'; $wbAll = 'wbWhole $_ $true'; if ($wbC -like '*-Location') { $wbOne = 'wbWork $wbOne'; $wbAll = 'wbWork $_' };",
    `$wbI = $wbText.IndexOf('$scriptCmd ='); $wbJ = $wbText.IndexOf(${psQuote(send)}); if ($wbI -lt 0 -or $wbJ -lt $wbI) { throw 'PowerShell wrote the wrapper in a form that is not known' };`,
    `$wbText = $wbText.Remove($wbJ, ${String(send.length)}).Insert($wbJ, '$steppablePipeline.Process((' + $wbAll + '))').Insert($wbI, ${psQuote(params)}.Replace('FIX', $wbOne));`,
    "Set-Item -LiteralPath ('function:global:' + $wbC) -Value ([scriptblock]::Create($wbText)) } catch { $wbNote = $wbNote + ' | ' + $wbC + ': ' + [string]$_.Exception.Message } } };",
  ].join(' ');
}

/** The most the look through the module folders may cost one start of Windows PowerShell 5.1 (see point 1 of `containedPowershellPrelude`). */
export const MODULE_CHECK_BUDGET_MS = 1500;
export const MODULE_CHECK_MAX_FOLDERS = 3000;

/**
 * Put in front of every PowerShell command that runs inside the Windows container, before anything else. One
 * line, so that it can also travel on standard input. It does four things an ordinary start does not need:
 *
 * 1. The list of module folders ($env:PSModulePath, which each PowerShell works out for itself) is cut down to
 *    the folders the container can use, and PowerShell's own module folder ($PSHOME\Modules) is always on it.
 *    An entry that is not a full path, or is not there, or cannot be opened, is left out (the list always names
 *    a folder under the owner's Documents, which is closed to the container).
 *    Windows PowerShell 5.1 only: an entry other than PowerShell's own is also left out when one of the folders
 *    directly inside it cannot be listed. 5.1 finds a command it has not loaded yet by walking every folder on
 *    the list, module by module, and one folder that answers "access denied" ends the whole walk with nothing
 *    found, after all the modules before it were read (on the CI machine: 21 seconds, then "Get-ExecutionPolicy
 *    is not recognized", because of one folder of the machine's own under Program Files\WindowsPowerShell\Modules).
 *    That reading of 5.1 comes from the log of that run, not from having stepped through it. The price: modules
 *    installed in an entry that was left out are not found by name inside the container on such a PC.
 *    The check opens each folder directly inside the entry once and reads nothing. It has a budget
 *    (MODULE_CHECK_BUDGET_MS, MODULE_CHECK_MAX_FOLDERS); an entry that would take it over is left out too.
 *    What was left out, and why, is kept in $wbModNote for the diagnostics. PowerShell 7 walks the list without
 *    stopping at a closed folder and keeps every entry that is there.
 *
 * 2. PowerShell is moved into the working folder by name. The helper does start it there, but PowerShell then
 *    looks its start folder up in the folder ABOVE it, to learn how the name is spelled, and the container may
 *    not list that folder (it was given the bot's folder, not what holds it). PowerShell answers that by quietly
 *    staying at the root of the drive, where a file name without a folder would be written. So:
 *      - first the folder is asked for directly (this works wherever the folder above can be listed);
 *      - failing that, a drive named "Work" is made whose root IS the bot's folder, and the location is taken
 *        inside it: nothing above the bot's folder is looked at any more. Programs started from there still get
 *        the real folder as their working folder, and a file name without a folder lands in it. Five commands
 *        need help to work there (`workDriveRepair`);
 *      - failing that, on the drive PowerShell already stands on, the place is written into the drive's own
 *        record of where it is.
 *    Whatever way was taken, the result is checked against the folder that was asked for. If PowerShell is not
 *    there, the command is NOT run: the line `wb-cwd-failed:<nonce>:` goes to standard error with the reasons,
 *    and the exit code is CONTAINED_CWD_EXIT. A command never runs in a folder other than the one that was shown.
 *
 * 3. The two everyday modules, Microsoft.PowerShell.Management and Microsoft.PowerShell.Utility, are loaded by
 *    their full path, before anything needs them, in both editions. Nearly every command a bot writes lives in
 *    one of them (Set-Content, Get-ChildItem, Write-Output, Set-Location itself), and both PowerShells otherwise
 *    load them the first time one is used, by the look through the module folders described under 1. Loading by
 *    name of file does not need that look, and costs a session that works nothing it would not have spent anyway.
 *    Windows PowerShell 5.1: if even that fails, one line starting `wb-shell-trouble:` goes to standard error
 *    with the reason in full, and the command runs on to fail with PowerShell's own message. PowerShell 7: a
 *    failure is only noted ($wbNote); it was seen to find these two by itself inside the container.
 *    Commands of any other module (Get-ExecutionPolicy in Microsoft.PowerShell.Security, say) are found by the
 *    look through the module folders, which is why 1 matters.
 *
 * 4. On the "Work" drive, deleting, moving, renaming and `cd` are repaired (`workDriveRepair`).
 *
 * Progress displays are switched off as well: nobody watches them, and Windows PowerShell 5.1 would write
 * them into the command's error output.
 *
 * Only what is part of PowerShell itself is used before the modules are there (no command from a module:
 * Import-Module, Get-Module and Get-Command are part of PowerShell itself; the rest is .NET).
 * The variables it leaves behind ($wbHow, $wbAt, $wbWhy, $wbNote, $wbModNote, $wbSw and the $wbT ones: how it
 * got into its folder, why the ways tried before that one did not work, what went wrong, which module folders
 * were left out, and how many milliseconds each part took) are what the diagnostics print.
 * `cwd` and `workspaceRoot` are full, resolved, long paths, `cwd` the root or inside it.
 */
export function containedPowershellPrelude(cwd: string, workspaceRoot: string, nonce: string): string {
  const root = workspaceRoot.replace(/[\\/]+$/, '');
  const inside = cwd.length > root.length && cwd.toLowerCase().startsWith(`${root.toLowerCase()}\\`) ? cwd.slice(root.length + 1) : '';
  return [
    "$wbSw = [System.Diagnostics.Stopwatch]::StartNew(); $wbNote = ''; $wbModNote = '';",
    "$wbModWas = [string]$env:PSModulePath; $wbOwn = $PSHOME + '\\Modules'; $wbMod = @();",
    "foreach ($wbE in ($wbModWas -split ';')) { $wbBad = ''; $wbUse = $false;",
    "try { if ($wbE -and [System.IO.Path]::IsPathRooted($wbE) -and [System.IO.Directory]::Exists($wbE)) { $wbUse = $true;",
    // Windows PowerShell only, and never for its own modules: every folder directly inside is opened once.
    `if ($PSVersionTable.PSVersion.Major -lt 6 -and $wbE.TrimEnd('\\') -ne $wbOwn) { if ($wbSw.ElapsedMilliseconds -gt ${String(MODULE_CHECK_BUDGET_MS)}) { $wbBad = 'not looked through, the entries before it took too long' } else { $wbN = 0;`,
    `foreach ($wbC in [System.IO.Directory]::GetDirectories($wbE)) { $wbN = $wbN + 1; if ($wbN -gt ${String(MODULE_CHECK_MAX_FOLDERS)} -or $wbSw.ElapsedMilliseconds -gt ${String(MODULE_CHECK_BUDGET_MS)}) { $wbBad = 'looking through it took too long, stopped at folder ' + [string]$wbN; break };`,
    'foreach ($wbX in [System.IO.Directory]::EnumerateFileSystemEntries($wbC)) { break } } } } } }',
    'catch { $wbBad = [string]$_.Exception.Message };',
    "if ($wbBad -ne '') { $wbModNote = $wbModNote + ' | left out ' + $wbE + ': ' + $wbBad } elseif ($wbUse) { $wbMod += $wbE } };",
    // PowerShell's own modules are always on the list, whatever was left of it (an empty list would be worked out afresh, refused folders and all).
    "if ($wbMod -notcontains $wbOwn) { $wbMod += $wbOwn }; $env:PSModulePath = $wbMod -join ';'; $wbT0 = $wbSw.ElapsedMilliseconds;",
    // Windows PowerShell writes "Preparing modules for first use" into the error output of a program nobody watches.
    "$ProgressPreference = 'SilentlyContinue';",
    `foreach ($wbM in @('Microsoft.PowerShell.Management', 'Microsoft.PowerShell.Utility')) { if (-not (Get-Module -Name $wbM)) { try { Import-Module -Name ($PSHOME + '\\Modules\\' + $wbM + '\\' + $wbM + '.psd1') -ErrorAction Stop } catch { $wbNote = $wbNote + ' | import ' + $wbM + ': ' + ${PS_EXCEPTION} } } };`,
    '$wbT1 = $wbSw.ElapsedMilliseconds;',
    `$wbDir = ${psQuote(cwd)}; $wbHow = ''; $wbWhy = '';`,
    "try { Set-Location -LiteralPath $wbDir -ErrorAction Stop; $wbHow = 'direct' } catch { $wbWhy = [string]$_.Exception.Message };",
    `if ($wbHow -eq '') { try { $null = New-PSDrive -Name Work -PSProvider FileSystem -Root ${psQuote(root)} -ErrorAction Stop; Set-Location -LiteralPath ${psQuote(`Work:\\${inside}`)} -ErrorAction Stop; $wbHow = 'drive' } catch { $wbWhy = $wbWhy + ' | ' + [string]$_.Exception.Message } };`,
    "if ($wbHow -eq '') { try { $wbDrive = $ExecutionContext.SessionState.Drive.Current; if ($wbDrive.Name -eq $wbDir.Substring(0, 1)) { $wbDrive.CurrentLocation = $wbDir.Substring(3); $wbHow = 'record' } } catch { $wbWhy = $wbWhy + ' | ' + [string]$_.Exception.Message } };",
    "$wbAt = ''; try { $wbAt = [string]$ExecutionContext.SessionState.Path.CurrentLocation.ProviderPath } catch { $wbWhy = $wbWhy + ' | ' + [string]$_.Exception.Message };",
    '$wbT2 = $wbSw.ElapsedMilliseconds;',
    `if ($PSVersionTable.PSVersion.Major -lt 6) { if (-not (Get-Command -Name Set-Content -CommandType Cmdlet -ErrorAction SilentlyContinue)) { [Console]::Error.WriteLine('${CONTAINED_SHELL_TROUBLE} the everyday commands of Windows PowerShell could not be loaded inside the container. ' + $wbNote) } };`,
    `if ($wbHow -eq '' -or $wbAt.TrimEnd('\\') -ne $wbDir.TrimEnd('\\')) { [Console]::Error.WriteLine(${psQuote(containedCwdMarker(nonce))} + ' PowerShell could not start in its working folder (it is at ' + $wbAt + '): ' + $wbWhy); exit ${String(CONTAINED_CWD_EXIT)} };`,
    workDriveRepair(root),
    '',
  ].join(' ');
}

/**
 * Put between the prelude above and a command, by the container's own check and by the tests: everything that is
 * needed to understand, from a log alone, a PowerShell that does not work inside the container. Each line starts
 * with `wb-diag ` and goes to standard output. It uses only PowerShell itself and .NET, so it prints whatever
 * state the session is in:
 *
 * - the version and edition, the language mode (a PC locked down by AppLocker or WDAC gives "ConstrainedLanguage"),
 *   the setting for loading modules by themselves, how the shell got into its folder and where it and its process stand;
 * - milliseconds: from the start of the process to this line, and after each part of the prelude;
 * - the list of module folders, as it is and as it was found; the modules that are loaded; what the prelude noted
 *   (the full text of every exception of a failed Import-Module, inner ones included);
 * - the private temp folder and whether a file can be written there; the profile folders as the environment
 *   names them and as Windows itself answers (PowerShell 5.1 keeps what it learned about modules under the second);
 * - which of a few commands are known to the session without looking through the module folders;
 * - Windows PowerShell only: whether the files of the three everyday modules, and the libraries behind them, can
 *   be opened for reading, and whether the library of the first can be loaded by its full name.
 */
export function containedPowershellDiagnostics(): string {
  const say = (expression: string): string => `[Console]::Out.WriteLine('${CONTAINED_DIAG_PREFIX}' + ${expression});`;
  const modules = ['Management', 'Utility', 'Security'];
  const files = [
    ...modules.map((name) => `($PSHOME + '\\Modules\\Microsoft.PowerShell.${name}\\Microsoft.PowerShell.${name}.psd1')`),
    "($PSHOME + '\\Modules\\Microsoft.PowerShell.Utility\\Microsoft.PowerShell.Utility.psm1')",
    ...['Microsoft.PowerShell.Commands.Management', 'Microsoft.PowerShell.Commands.Utility', 'Microsoft.PowerShell.Security'].map((name) => `($wbGac + '${name}\\v4.0_3.0.0.0__31bf3856ad364e35\\${name}.dll')`),
  ];
  return [
    '$wbSince = -1; try { $wbSince = [int](([DateTime]::Now - [System.Diagnostics.Process]::GetCurrentProcess().StartTime).TotalMilliseconds) } catch { };',
    say("'ps=' + [string]$PSVersionTable.PSVersion + ' edition=' + [string]$PSVersionTable.PSEdition + ' language=' + [string]$ExecutionContext.SessionState.LanguageMode + ' autoload=' + [string]$PSModuleAutoLoadingPreference + ' how=' + $wbHow + ' at=' + $wbAt + ' process=' + [Environment]::CurrentDirectory"),
    say("'ms since-process-start=' + [string]$wbSince + ' prelude: modules-done=' + [string]$wbT0 + ' imports-done=' + [string]$wbT1 + ' folder-done=' + [string]$wbT2 + ' now=' + [string]$wbSw.ElapsedMilliseconds"),
    say("'modules=' + [string]$env:PSModulePath + ' modules-before=' + $wbModWas + ' modules-note=' + $wbModNote"),
    say("'loaded=' + ((Get-Module | ForEach-Object { $_.Name }) -join ',') + ' why-not-direct=' + $wbWhy + ' note=' + $wbNote"),
    `$wbTw = 'yes'; try { $wbTf = [System.IO.Path]::Combine([string]$env:TEMP, ('wb-diag-' + [Guid]::NewGuid().ToString('N') + '.tmp')); [System.IO.File]::WriteAllText($wbTf, 'x'); [System.IO.File]::Delete($wbTf) } catch { $wbTw = ${PS_EXCEPTION} };`,
    say("'temp=' + [string]$env:TEMP + ' temp-writable=' + $wbTw + ' userprofile=' + [string]$env:USERPROFILE + ' localappdata=' + [string]$env:LOCALAPPDATA + ' appdata=' + [string]$env:APPDATA"),
    say("'as-windows-answers localappdata=' + [Environment]::GetFolderPath('LocalApplicationData') + ' appdata=' + [Environment]::GetFolderPath('ApplicationData') + ' documents=' + [Environment]::GetFolderPath('MyDocuments') + ' module-cache-setting=' + [string]$env:PSModuleAnalysisCachePath"),
    `$wbKnown = ''; foreach ($wbC in @('Set-Content', 'Write-Output', 'Set-Location', 'Get-ExecutionPolicy')) { $wbR = 'no'; try { if ($ExecutionContext.InvokeCommand.GetCmdlet($wbC)) { $wbR = 'yes' } } catch { $wbR = ${PS_EXCEPTION} }; $wbKnown = $wbKnown + ' ' + $wbC + '=' + $wbR };`,
    say("'known-without-looking:' + $wbKnown"),
    'if ($PSVersionTable.PSVersion.Major -lt 6) {',
    "$wbGac = [string]$env:windir + '\\Microsoft.NET\\assembly\\GAC_MSIL\\';",
    `foreach ($wbF in @(${files.join(', ')})) { $wbR = 'yes'; try { $wbS = [System.IO.File]::OpenRead($wbF); $wbS.Close() } catch { $wbR = ${PS_EXCEPTION} }; [Console]::Out.WriteLine('${CONTAINED_DIAG_PREFIX}file ' + $wbF + ' readable=' + $wbR) };`,
    `$wbA = ''; try { $wbL = [System.Reflection.Assembly]::Load('Microsoft.PowerShell.Commands.Management, Version=3.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35'); $wbA = 'loaded from ' + [string]$wbL.Location } catch { $wbA = ${PS_EXCEPTION} };`,
    say("'assembly Microsoft.PowerShell.Commands.Management: ' + $wbA"),
    '};',
    '',
  ].join(' ');
}

/** The lines of `containedPowershellDiagnostics` in what a shell printed, whole, one after the other. */
export function containedDiagnosticLines(stdout: string): string[] {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith(CONTAINED_DIAG_PREFIX));
}

/** The names PowerShell is installed under, newest first. */
export const POWERSHELL_NAMES: readonly string[] = ['pwsh', 'powershell'];

/** The shell commands run in on this platform: PowerShell on Windows (pwsh, then Windows PowerShell), sh elsewhere. */
export async function findShell(platform: NodeJS.Platform, probe: Probe): Promise<FoundShell | null> {
  if (platform === 'win32') {
    // Native PowerShell semantics first. Git Bash is deliberately not looked
    // for: a bot told it is on Windows writes PowerShell.
    for (const name of POWERSHELL_NAMES) {
      const file = await probe(name);
      if (file !== null) return powershellAt(file);
    }
    return null;
  }
  const file = await probe('sh');
  if (file === null) return null;
  return { shell: 'sh', file, argsFor: (command) => ['-c', command], stdinArgs: ['-s'] };
}

/** The names each tool is installed under, in the order they are tried. */
const TOOL_CANDIDATES: Record<string, readonly string[]> = {
  node: ['node'],
  python: ['python3', 'python', 'py'],
  git: ['git'],
};

/** Which common tools exist (git, node, python…), so the prompt names only what is there. */
export async function detectTools(probe: Probe): Promise<Record<string, string>> {
  // The tools are looked for side by side (each start of a program costs time, most of all on Windows); the
  // names of one tool are still tried in order.
  const each = await Promise.all(
    Object.entries(TOOL_CANDIDATES).map(async ([tool, names]): Promise<[string, string] | null> => {
      for (const name of names) {
        const file = await probe(name);
        if (file !== null) return [tool, file];
      }
      return null;
    }),
  );
  const found: Record<string, string> = {};
  for (const entry of each) if (entry !== null) found[entry[0]] = entry[1];
  return found;
}

/**
 * Whether a command names Python, one of its usual companions, or a Python file. Decides whether the folder of
 * Python is opened to the container for it (runner.ts). A wrong yes costs a moment, and leaves the folder open
 * to later commands of that bot as a right one does; what must stay closed inside it is closed either way.
 */
export function namesPython(request: { command: string; args?: readonly string[] }): boolean {
  return /(?:^|[^\p{L}\p{N}_.-])(?:i?pythonw?|pyw?|pipx?|pytest|uvx?|poetry|jupyter)(?:\d+(?:\.\d+)*)?(?:\.exe)?(?![\p{L}\p{N}_-])|\.pyw?(?![\p{L}\p{N}_])/iu.test([request.command, ...(request.args ?? [])].join(' '));
}

/** Asked of a Python: where its own files are. Not the folder of a virtual environment, but of what that was made from. */
const PYTHON_HOME_ARGS: readonly string[] = ['-X', 'utf8', '-I', '-S', '-c', 'import sys; print(sys.base_prefix)'];

/** Runs a program outside any container, with a scrubbed environment, and says what it printed. */
export type Ask = (file: string, args: readonly string[]) => Promise<{ exitCode: number | null; stdout: string }>;

/** What finding Python needs of this computer. */
export interface PythonSearch {
  /** Only PATH and PATHEXT are read. */
  env: Record<string, string | undefined>;
  ask: Ask;
  isFile(path: string): Promise<boolean>;
  /** Remembers the answer for a key, when there is more than one search. Without it every question is asked. */
  once?: (key: string, ask: () => ReturnType<Ask>) => ReturnType<Ask>;
}

/**
 * Windows: the installation folder of every Python a command can reach by name. There can be two: what `python`
 * starts and what the launcher `py` starts need not be the same, and `py.exe` lies in the Windows folder and says
 * nothing about where that Python is. So each is asked. An answer counts only when Python's own library is in that
 * folder (`Lib\os.py`): the folder is opened to the container for reading, and a loose `python.exe` in a folder
 * full of other things (a download, say) must not open that one. After an answer that does not count, the next
 * program of that name on PATH is asked.
 *
 * `trusted` says whether a place is one no bot can change. A program is asked OUTSIDE the container, as the owner's
 * own account, and the owner's PATH may well name a folder that a bot works in (a project with an environment of
 * its own). So nothing is started before its place was looked at, not even to see whether it starts. `py` is asked
 * for its list, which starts no Python, and the one it names is then asked itself. The folder that is answered must
 * be such a place too. (What a program in a good place starts in turn is not looked at.)
 */
export async function findPythonHomes(search: PythonSearch & { trusted: (path: string) => Promise<boolean> }): Promise<string[]> {
  const { ask, isFile, trusted } = search;
  const once = search.once ?? ((_key, askNow) => askNow());
  const homeOf = async (file: string, key = file): Promise<string | null> => {
    const { exitCode, stdout } = await once(key, () => ask(file, PYTHON_HOME_ARGS));
    const home = stdout.trim();
    if (exitCode !== 0 || !/^[A-Za-z]:[\\/][^\r\n]+$/.test(home)) return null;
    const full = win32.resolve(home).replace(/\\+$/, '');
    return (await isFile(win32.join(full, 'Lib', 'os.py'))) && (await trusted(full)) ? full : null;
  };
  const throughLauncher = async (py: string): Promise<string | null> => {
    // Asked anew in every search: what is installed, and which one is meant, changes while the app runs.
    const { exitCode, stdout } = await ask(py, ['-0p']);
    const { files, sure } = launcherStarts(exitCode === 0 ? stdout : '');
    const [first] = files;
    if (first === undefined || !(await Promise.all(files.map(trusted))).every(Boolean)) return null;
    return sure ? homeOf(first) : homeOf(py, [py, stdout].join('\n'));
  };
  const answers = new Map<string, string | null>();
  // The look along PATH is the ordinary one; a program counts as working when its answer does.
  const run = async (file: string): Promise<{ exitCode: number }> => {
    const home = await (/[\\/]py\.[a-z]+$/i.test(file) ? throughLauncher(file) : homeOf(file));
    answers.set(file, home);
    return { exitCode: home === null ? 1 : 0 };
  };
  const probe = createProbe({ platform: 'win32', env: search.env, isFile, trusted, run });
  const homes: string[] = [];
  for (const file of await Promise.all((TOOL_CANDIDATES['python'] ?? []).map(probe))) {
    const home = file === null ? null : (answers.get(file) ?? null);
    if (home !== null && !homes.some((seen) => seen.toLowerCase() === home.toLowerCase())) homes.push(home);
  }
  return homes;
}

/**
 * What the launcher starts when it is asked for no Python in particular, from the list it prints (`py -0p`, for
 * example " -V:3.13 *        C:\Python313\python.exe"). `sure`: it marked one, and that is the only file here. The
 * launcher of Python 3.10 and older marks none in this list; then any of them may be it. Nothing is said when the
 * file it means cannot be read from the list (it lies on a share, say): another row must not stand in for it.
 */
export function launcherStarts(listing: string): { files: string[]; sure: boolean } {
  const rows = listing.split(/\r?\n/).filter((line) => /^\s*-/.test(line));
  const marked = rows.filter((row) => row.includes('*'));
  const files = (marked.length > 0 ? marked : rows).map((row) => /[\s"]([A-Za-z]:\\[^"]*?\.exe)"?\s*\*?\s*$/i.exec(row)?.[1]);
  const read = files.filter((file) => file !== undefined);
  if (read.length < files.length || marked.length > 1) return { files: [], sure: false };
  return { files: read, sure: marked.length === 1 };
}

/** How long something that did not work, or that may have changed, is believed before it is looked at again. */
export const LOOK_AGAIN_MS = 5 * 60_000;

/**
 * Asks once for each key. A good answer holds as long as the app runs, any other for a few minutes: one slow first
 * start must not mean "no Python" until the app is started again, and a broken one must not cost every command a wait.
 */
export function remembering<T>(good: (answer: T) => boolean, now: () => number): (key: string, ask: () => Promise<T>) => Promise<T> {
  const kept = new Map<string, { answer: Promise<T>; until: number }>();
  return (key, ask) => {
    for (const [old, { until }] of kept) if (until <= now()) kept.delete(old);
    const known = kept.get(key);
    if (known !== undefined) return known.answer;
    const entry = { answer: ask(), until: Infinity };
    kept.set(key, entry);
    const again = (): void => {
      entry.until = now() + LOOK_AGAIN_MS;
    };
    entry.answer.then((answer) => {
      if (!good(answer)) again();
    }, again);
    return entry.answer;
  };
}

/**
 * `findPythonHomes` for command after command. `changeable`: the folders a bot can change, as they are now;
 * `outside` says whether a place lies in none of them. What was found is looked at with every command, since a
 * place can become a bot's in between; looking along PATH is done again every few minutes.
 */
export function createPythonFinder(search: PythonSearch & { outside: (path: string, dirs: readonly string[]) => Promise<boolean>; now?: () => number }): (changeable: readonly string[]) => Promise<string[]> {
  const now = search.now ?? Date.now;
  const answers = remembering<Awaited<ReturnType<Ask>>>((answer) => answer.exitCode === 0, now);
  const lookups = remembering<string[]>(() => false, now);
  return async (changeable) => {
    const trusted = (path: string): Promise<boolean> => search.outside(path, changeable);
    const key = [search.env['PATH'] ?? search.env['Path'] ?? '', ...changeable.map((dir) => dir.toLowerCase()).sort()].join('\n');
    const homes = await lookups(key, () => findPythonHomes({ ...search, once: answers, trusted }));
    const still = await Promise.all(homes.map(trusted));
    return homes.filter((_, at) => still[at] === true);
  };
}

/**
 * System32\bash.exe is the launcher of the Windows Subsystem for Linux: it
 * would run a command inside a Linux machine with different files and tools,
 * not on this computer.
 */
export function isWslLauncher(file: string): boolean {
  return /[\\/]System32[\\/]bash(\.exe)?$/i.test(file);
}

/** Files under WindowsApps are "get it from the Store" placeholders or Store apps, not the program itself. */
export function isStorePlaceholder(file: string): boolean {
  return /[\\/]WindowsApps[\\/]/i.test(file);
}

/** The exit code of the Microsoft Store `python` placeholder ("Python was not found"), and of cmd for a missing program. */
export const NOT_REALLY_THERE_EXIT = 9009;

/** How long a run that did not come to its end stands for the next ones. */
export const RUN_AGAIN_MS = 60_000;
let cutShort = 0;

/** How often a look passed over a file because its run did not come to an end. "There is none" after this has gone up says nothing about the computer. */
export function timesCutShort(): number {
  return cutShort;
}

export interface ProbeOptions {
  platform: NodeJS.Platform;
  /** Only PATH and PATHEXT are read. */
  env: Record<string, string | undefined>;
  /** Runs a candidate with harmless arguments and reports how it ended. Injected so the Windows rules can be tested anywhere. */
  run?: (file: string, args: string[]) => Promise<{ exitCode: number | null }>;
  isFile?: (file: string) => Promise<boolean>;
  /**
   * Asked before a candidate is started, and again before an answer from earlier is given once more. One it says no
   * to is passed over for the next on PATH.
   */
  trusted?: (file: string) => Promise<boolean>;
  /** Made of the environment a candidate would get: the one it gets. Not used with a `run` of one's own. */
  startEnv?: (env: Record<string, string>) => Promise<Record<string, string>>;
}

/** What to run to find out whether a program really works. It must do nothing and end at once. */
function noopArgs(name: string): string[] {
  const base = name.toLowerCase().replace(/\.exe$/, '');
  if (base === 'sh' || base === 'bash') return ['-c', 'exit 0'];
  if (base === 'pwsh' || base === 'powershell') return [...POWERSHELL_FLAGS, '-Command', 'exit 0'];
  if (base === 'cmd') return ['/d', '/c', 'exit 0'];
  return ['--version'];
}

/**
 * What a program gets that is only asked something about itself. The newer `py` of Python (its "install manager")
 * may install a Python when it is started and finds none; being asked must not do that.
 */
function scrubbedEnv(env: Record<string, string | undefined>): Record<string, string> {
  const scrubbed: Record<string, string> = { PYTHON_MANAGER_AUTOMATIC_INSTALL: 'false' };
  for (const name of ['PATH', 'Path', 'SystemRoot', 'PATHEXT', 'ComSpec']) {
    const value = env[name];
    if (value !== undefined) scrubbed[name] = value;
  }
  return scrubbed;
}

/**
 * Where a program stands while it is tried: in its own folder, never in a bot's, where a file could be found in
 * place of one of its own. cmd.exe cannot stand on a network share (winCommand.ts), so for one there it is Windows' own.
 */
function standsIn(file: string, platform: NodeJS.Platform, env: Record<string, string | undefined>): string {
  const own = (platform === 'win32' ? win32 : posix).dirname(file);
  return platform === 'win32' && /^[\\/]{2}/.test(own) ? (env['SystemRoot'] ?? env['windir'] ?? 'C:\\Windows') : own;
}

/** `Ask` over this computer. */
export function hostAsk(env: Record<string, string | undefined>, startEnv: NonNullable<ProbeOptions['startEnv']> = (own) => Promise.resolve(own)): Ask {
  return async (file, args) => {
    const result = await spawnBounded({ file, args: [...args], cwd: standsIn(file, process.platform, env), env: await startEnv(scrubbedEnv(env)), timeoutMs: 15_000, maxStdoutBytes: 8192, maxStderrBytes: 4096 }, new AbortController().signal);
    return { exitCode: result.exitCode, stdout: result.stdout };
  };
}

async function isExecutableFile(file: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    if (!(await stat(file)).isFile()) return false;
    if (platform !== 'win32') await access(file, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * A probe that believes a program exists only after running it. Finding a
 * file proves little: on Windows `python` is often a placeholder that prints
 * "Python was not found" and exits 9009, and `bash` is often the WSL
 * launcher. Each candidate on PATH is run with arguments that do nothing, and
 * the first that ends with exit code 0 wins.
 *
 * Each file is run once, and an answer holds as long as the probe does, but
 * only while its place is still `trusted`: a place can become a bot's in
 * between. "Nothing found" is looked up again when a file was passed over.
 * A file that did not come to an end when it was run (a slow start, a
 * scanner) is run once more, but not within `RUN_AGAIN_MS`.
 */
export function createProbe(options: ProbeOptions): Probe {
  const { platform, env } = options;
  // The path rules of the platform being probed, not of the machine this runs on, so the Windows rules are testable anywhere.
  const paths = platform === 'win32' ? win32 : posix;
  const pathValue = env['PATH'] ?? env['Path'] ?? '';
  const dirs = pathValue.split(paths.delimiter).filter((dir) => dir !== '' && paths.isAbsolute(dir));
  const extensions =
    platform === 'win32' ? (env['PATHEXT'] ?? '.COM;.EXE;.BAT;.CMD').split(';').filter((ext) => ext !== '') : [''];
  const isFile = options.isFile ?? ((file: string) => isExecutableFile(file, platform));
  const run =
    options.run ??
    (async (file: string, args: string[]) => {
      const result = await spawnBounded(
        { file, args, cwd: standsIn(file, platform, env), env: options.startEnv === undefined ? scrubbedEnv(env) : await options.startEnv(scrubbedEnv(env)), timeoutMs: 15_000, maxStdoutBytes: 4096, maxStderrBytes: 4096 },
        new AbortController().signal,
      );
      return { exitCode: result.exitCode };
    });
  interface Look {
    file: string | null;
    /** A file was left out because of where it lies, or because its run did not come to an end: another look may end otherwise. */
    passedOver: boolean;
  }
  const looks = new Map<string, Promise<Look>>();
  const runs = new Map<string, { ended: Promise<{ exitCode: number | null }>; until?: number }>();
  const trusted = async (file: string): Promise<boolean> => options.trusted === undefined || (await options.trusted(file));

  const look = async (name: string): Promise<Look> => {
    let passedOver = false;
    // A name is a bare program name. Anything with a path in it is not looked up: the caller decides what runs.
    if (name === '' || /[\\/]/.test(name)) return { file: null, passedOver };
    for (const dir of dirs) {
      for (const ext of extensions) {
        const candidate = paths.join(dir, name.toLowerCase().endsWith(ext.toLowerCase()) ? name : `${name}${ext}`);
        if (isWslLauncher(candidate) || isStorePlaceholder(candidate)) continue;
        if (!(await isFile(candidate))) continue;
        if (!(await trusted(candidate))) {
          passedOver = true;
          continue;
        }
        let ran = runs.get(candidate);
        if (ran === undefined || (ran.until !== undefined && performance.now() >= ran.until)) {
          ran = { ended: run(candidate, noopArgs(name)) };
          runs.set(candidate, ran);
        }
        const { exitCode } = await ran.ended;
        if (exitCode === 0) return { file: candidate, passedOver };
        if (exitCode === null) {
          ran.until ??= performance.now() + RUN_AGAIN_MS;
          passedOver = true;
          cutShort += 1;
        }
        // 9009 and every other failure: the file is there, the program is not.
      }
    }
    return { file: null, passedOver };
  };

  return async (name) => {
    // Another look passes over what this one no longer trusts, so the second is the last but for a place that
    // changes hands while it is looked at.
    for (let left = 5; left > 0; left -= 1) {
      let pending = looks.get(name);
      const joined = pending !== undefined;
      if (pending === undefined) {
        pending = look(name);
        looks.set(name, pending);
      }
      const { file, passedOver } = await pending;
      if (file !== null ? await trusted(file) : !passedOver) return file;
      if (looks.get(name) === pending) looks.delete(name);
      // Another caller's look may have passed a file over for a reason that was gone before this caller came.
      if (file === null && !joined) return null;
    }
    return null;
  };
}
