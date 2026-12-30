import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OfferCtx } from '../../src/agent-host/contracts';
import { liesOutside } from '../../src/agent-host/sandbox/hostProbe';
import { closedToolNote, containProgram, createCommandRunner, RUNNER_TEXTS, prepareServiceLaunch, SERVICE_TEXTS, windowsSandboxRunner, withPathDirs } from '../../src/agent-host/sandbox/runner';
import { resolveSpawn } from '../../src/agent-host/sandbox/winCommand';
import type { SpawnLookup } from '../../src/agent-host/sandbox/winCommand';
import {
  alreadyReadable,
  buildHelperRequest,
  capabilitiesFromSelfTest,
  CHECK_AGAIN_MS,
  CHECK_WAIT_MS,
  closedInOpenFolders,
  collectToolDirs,
  containedEnv,
  containedFailure,
  CONTAINER_CHECKING,
  CONTAINER_LATE,
  CONTAINER_NOTES,
  CONTAINER_UNPROVEN,
  containerNameFor,
  containerOwners,
  containersOf,
  createWindowsContainer,
  forgetContainer,
  gitStopsAbove,
  grantRefusal,
  HELPER_EXIT_BASE,
  HELPER_VERSION,
  nulClosedInside,
  helperFailure,
  isHelperExit,
  moreFolders,
  NOT_PREPARED,
  olderContainers,
  onADeskThatWorks,
  parseRegistry,
  parseRemembered,
  parseSelfTest,
  parseTreePids,
  planGrants,
  quoteWindowsArg,
  recordGrants,
  rememberedText,
  reopenedFor,
  sameAnswer,
  settles,
  staleContainers,
  surplusContainers,
  toolDirFor,
  unsealedFor,
  windowsCommandLine,
  windowsFoldersFrom,
  workedOnce,
} from '../../src/agent-host/sandbox/winContainer';
import type { CheckIdentity, ContainedLaunch, ContainedStart, ContainerAnswer, CurrentRules, DiskLookup, GrantInput, GrantPlan, GrantRegistryData, HelperRequest, SelfTestFacts, ShellCandidate, WindowsContainer, WindowsFolders } from '../../src/agent-host/sandbox/winContainer';
import { runCommandTool } from '../../src/agent-host/tools/builtin/shell';
import { resolveRequest } from '../../src/main/approvals/rules';
import type { PolicyEnv } from '../../src/main/policy/protectedPaths';
import { resolveSandboxPolicy } from '../../src/main/policy/sandboxPolicy';
import { describeContainment } from '../../src/renderer/src/features/approvals/describe';
import { ApprovalRequestInput } from '../../src/shared/approvals';
import type { Grant } from '../../src/shared/approvals';
import { mcpToolName } from '../../src/shared/mcp';
import { commandsAreContained, programsHeldOffline } from '../../src/shared/sandbox';
import type { RunnerCapabilities, SandboxPolicy } from '../../src/shared/sandbox';
import { Settings } from '../../src/shared/settings';
import { assessTrifecta, trifectaGate } from '../../src/shared/trifecta';

/**
 * The Windows command container, as far as it is logic: every test here passes the Windows facts in (folders,
 * what is on the disk, what the helper printed), so it runs the same on any system. What only Windows can show
 * (that the container really holds) is in winContainerReal.test.ts and runs on the Windows CI job.
 */

const FOLDERS: WindowsFolders = {
  systemRoot: 'C:\\Windows',
  programFiles: ['C:\\Program Files', 'C:\\Program Files (x86)'],
  homeDir: 'C:\\Users\\Sam',
  protectedRoots: ['C:\\Users\\Sam\\AppData\\Roaming\\waivebot'],
};

/** A made-up disk: what is listed exists; a path ending in a separator-less folder name is a folder. */
function disk(dirs: readonly string[], files: readonly string[] = [], links: Record<string, string> = {}): DiskLookup {
  const has = (list: readonly string[], path: string): boolean => list.some((entry) => entry.toLowerCase() === path.toLowerCase());
  return { isDir: (path) => has(dirs, path), exists: (path) => has(dirs, path) || has(files, path), real: (path) => links[path] ?? path };
}

const WORKSPACE = 'C:\\Users\\Sam\\Documents\\waivebot\\assistant';
const SCRATCH = 'C:\\Users\\Sam\\AppData\\Roaming\\waivebot\\scratch\\assistant';
const NO_MORE = { write: [], read: [] };
const grants = (over: Partial<GrantInput> = {}): GrantInput => ({ workspaceRoot: WORKSPACE, scratchDir: SCRATCH, writablePaths: [], readablePaths: [], deniedPaths: [], readOnlyPaths: [], toolDirs: [], ...over });

describe('the command line handed to the helper', () => {
  it('quotes an argument so that the usual Windows rules read it back unchanged', () => {
    const rows: [string, string][] = [
      ['plain', 'plain'],
      ['', '""'],
      ['two words', '"two words"'],
      ['C:\\Program Files\\x\\', '"C:\\Program Files\\x\\\\"'],
      ['say "hi"', '"say \\"hi\\""'],
      ['back\\slash', 'back\\slash'],
      ['a\\"b', '"a\\\\\\"b"'],
      ['tab\there', '"tab\there"'],
      ['-Command', '-Command'],
    ];
    for (const [arg, written] of rows) expect(quoteWindowsArg(arg), arg).toBe(written);
  });

  it('writes the program first, and passes a line already written for cmd.exe untouched', () => {
    expect(windowsCommandLine({ file: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', args: ['-NoProfile', '-Command', 'Write-Output "a b"'] })).toBe('"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -NoProfile -Command "Write-Output \\"a b\\""');
    expect(windowsCommandLine({ file: 'C:\\Windows\\System32\\cmd.exe', args: ['/d', '/s', '/c', '""C:\\npm\\npx.cmd" -y pkg"'], windowsVerbatimArguments: true })).toBe('C:\\Windows\\System32\\cmd.exe /d /s /c ""C:\\npm\\npx.cmd" -y pkg"');
  });
});

describe('where a container may never be let in', () => {
  it('refuses a drive, the Windows folder, Program Files, the profile folder and what holds it, the app’s data folder, and a network share', () => {
    const refused = ['C:\\', 'D:\\', 'C:\\Windows', 'C:\\Windows\\System32', 'C:\\Program Files', 'c:\\program files\\Git', 'C:\\Program Files (x86)\\x', 'C:\\Users\\Sam', 'c:\\users\\sam\\', 'C:\\Users', 'C:\\Users\\Sam\\AppData\\Roaming\\waivebot', 'C:\\Users\\Sam\\AppData\\Roaming', '\\\\server\\share\\work', '//server/share/work', 'relative\\path', '.', '..\\up', 'C:relative', '\\no-drive\\folder', ''];
    for (const path of refused) expect(grantRefusal(path, FOLDERS), path).not.toBeNull();
  });

  it('a path that was not written in full names no place: it is refused as it stands, not completed from wherever the app happens to be', () => {
    // On Windows a relative path completes to a perfectly good-looking folder under the app's own. The answer
    // must be the same on every system, so it is given before the path is completed.
    for (const path of ['relative\\path', 'workspace', '.\\here']) expect(grantRefusal(path, FOLDERS), path).toBe('it is not a full path on a drive');
    const d = disk([WORKSPACE, SCRATCH, 'D:\\Extra']);
    expect(planGrants(grants({ workspaceRoot: 'workspace' }), FOLDERS, d)).toEqual({ ok: false, reason: 'the bot’s folder cannot be opened to the container: it is not a full path on a drive' });
    const planned = planGrants(grants({ writablePaths: ['extra', 'D:\\Extra'], readablePaths: ['docs'], toolDirs: ['tools'] }), FOLDERS, d);
    expect(planned).toEqual({ ok: true, plan: { readWrite: [WORKSPACE, SCRATCH, 'D:\\Extra'], readOnly: [], readTools: [], denyAll: [], denyWrite: [] } });
    expect(collectToolDirs(['node.exe', 'bin\\git.exe'], FOLDERS, d)).toEqual([]);
  });

  it('accepts a folder inside the profile, the scratch folder inside the data folder, and a folder on another drive', () => {
    for (const path of [WORKSPACE, SCRATCH, 'D:\\Work\\Shop', 'C:\\Users\\Sam\\AppData\\Local\\Programs\\Python\\Python312', 'C:\\Users\\Samantha\\Documents']) expect(grantRefusal(path, FOLDERS), path).toBeNull();
  });

  it('knows what every container can read already', () => {
    expect(alreadyReadable('C:\\Program Files\\Git\\cmd', FOLDERS)).toBe(true);
    expect(alreadyReadable('C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0', FOLDERS)).toBe(true);
    expect(alreadyReadable('C:\\Users\\Sam\\AppData\\Roaming\\npm', FOLDERS)).toBe(false);
    expect(alreadyReadable('C:\\Program Files Extra\\x', FOLDERS)).toBe(false);
  });

  it('reads the folders of the PC from its environment, whatever the case of the names', () => {
    const folders = windowsFoldersFrom({ SYSTEMROOT: 'D:\\Win', ProgramFiles: 'D:\\Apps', 'ProgramFiles(x86)': 'D:\\Apps32', ProgramW6432: 'D:\\Apps' }, 'D:\\People\\Sam', ['D:\\Data']);
    expect(folders).toEqual({ systemRoot: 'D:\\Win', programFiles: ['D:\\Apps', 'D:\\Apps32'], homeDir: 'D:\\People\\Sam', protectedRoots: ['D:\\Data'] });
    expect(windowsFoldersFrom({}, 'C:\\Users\\Sam', []).systemRoot).toBe('C:\\Windows');
  });
});

describe('tool folders', () => {
  it('takes the folder of a program, and the whole installation for Git', () => {
    const d = disk(['C:\\Users\\Sam\\AppData\\Local\\Programs\\Git', 'C:\\Users\\Sam\\AppData\\Local\\Programs\\Git\\mingw64', 'C:\\Users\\Sam\\scoop\\shims']);
    expect(toolDirFor('C:\\Users\\Sam\\AppData\\Local\\Programs\\Git\\cmd\\git.exe', d)).toBe('C:\\Users\\Sam\\AppData\\Local\\Programs\\Git');
    expect(toolDirFor('C:\\Users\\Sam\\AppData\\Local\\Programs\\Git\\mingw64\\bin\\git.exe', d)).toBe('C:\\Users\\Sam\\AppData\\Local\\Programs\\Git');
    expect(toolDirFor('C:\\Users\\Sam\\AppData\\Local\\Programs\\Git\\bin\\git.exe', d)).toBe('C:\\Users\\Sam\\AppData\\Local\\Programs\\Git');
    // Not laid out like Git for Windows: only the folder the file is in.
    expect(toolDirFor('C:\\Users\\Sam\\scoop\\shims\\git.exe', d)).toBe('C:\\Users\\Sam\\scoop\\shims');
    expect(toolDirFor('C:\\cmd\\git.exe', d)).toBe('C:\\cmd');
    expect(toolDirFor('C:\\Users\\Sam\\AppData\\Local\\Programs\\Python\\Python312\\python.exe', d)).toBe('C:\\Users\\Sam\\AppData\\Local\\Programs\\Python\\Python312');
  });

  it('follows a link to where a version manager keeps the real program', () => {
    const d = disk(['C:\\Users\\Sam\\AppData\\Roaming\\nvm\\v22.1.0'], [], { 'C:\\Program Files\\nodejs\\node.exe': 'C:\\Users\\Sam\\AppData\\Roaming\\nvm\\v22.1.0\\node.exe' });
    expect(collectToolDirs(['C:\\Program Files\\nodejs\\node.exe'], FOLDERS, d)).toEqual(['C:\\Users\\Sam\\AppData\\Roaming\\nvm\\v22.1.0']);
  });

  it('lists a tool under the profile once, and leaves out what is readable anyway or may never be granted', () => {
    const npm = 'C:\\Users\\Sam\\AppData\\Roaming\\npm';
    const d = disk([npm, 'C:\\Users\\Sam', 'C:\\Program Files\\Git', 'C:\\Program Files\\Git\\mingw64', 'C:\\hostedtoolcache\\windows\\node\\22.0.0\\x64']);
    const dirs = collectToolDirs(
      [`${npm}\\npx.cmd`, `${npm}\\claude.cmd`, 'C:\\Program Files\\Git\\cmd\\git.exe', 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', 'C:\\Users\\Sam\\loose.exe', 'C:\\hostedtoolcache\\windows\\node\\22.0.0\\x64\\node.exe', 'node', ''],
      FOLDERS,
      d,
    );
    expect(dirs).toEqual([npm, 'C:\\hostedtoolcache\\windows\\node\\22.0.0\\x64']);
  });
});

describe('what one start may reach', () => {
  const tools = 'C:\\Users\\Sam\\AppData\\Local\\Programs\\Python\\Python312';
  const everything = disk([WORKSPACE, SCRATCH, tools, 'D:\\Shared\\In', 'D:\\Shared\\Out', `${WORKSPACE}\\.secrets`, `${WORKSPACE}\\profile`], [`${WORKSPACE}\\profile\\start.ps1`]);

  it('the workspace and scratch folder to change, readable extras and tool folders to read, nothing else', () => {
    const planned = planGrants(grants({ writablePaths: ['D:\\Shared\\Out'], readablePaths: ['D:\\Shared\\In'], toolDirs: [tools, 'C:\\Program Files\\Git'] }), FOLDERS, everything);
    expect(planned).toEqual({ ok: true, plan: { readWrite: [WORKSPACE, SCRATCH, 'D:\\Shared\\Out'], readOnly: ['D:\\Shared\\In'], readTools: [tools], denyAll: [], denyWrite: [] } });
  });

  it('a protected place is never listed; one inside a listed folder is refused by name, and a read-only place inside a writable one is kept unchanged', () => {
    const data = 'C:\\Users\\Sam\\AppData\\Roaming\\waivebot';
    const planned = planGrants(
      grants({
        // The data folder holds the scratch folder: it must not be refused as a whole, and is not listed either.
        deniedPaths: [data, `${WORKSPACE}\\.secrets`, 'C:\\Users\\Sam\\.ssh', 'D:\\Shared\\In'],
        readablePaths: ['D:\\Shared\\In'],
        readOnlyPaths: [`${WORKSPACE}\\profile`, 'C:\\Users\\Sam\\.gitconfig'],
      }),
      FOLDERS,
      everything,
    );
    expect(planned).toEqual({ ok: true, plan: { readWrite: [WORKSPACE, SCRATCH], readOnly: [], readTools: [], denyAll: [`${WORKSPACE}\\.secrets`], denyWrite: [`${WORKSPACE}\\profile`] } });
  });

  it('leaves out what does not exist, and a folder that lies inside another listed one', () => {
    const planned = planGrants(grants({ writablePaths: [`${WORKSPACE}\\profile`, 'D:\\Gone'], readablePaths: [`${WORKSPACE}\\.secrets`, 'D:\\Gone'] }), FOLDERS, everything);
    expect(planned).toEqual({ ok: true, plan: { readWrite: [WORKSPACE, SCRATCH], readOnly: [], readTools: [], denyAll: [], denyWrite: [] } });
  });

  it('the folder of a program is kept apart from what the owner opened, and by itself inside another program’s; a protected place in it is closed', () => {
    const bin = 'D:\\Shared\\In\\bin';
    const d = disk([WORKSPACE, SCRATCH, tools, `${tools}\\Scripts`, 'D:\\Shared\\In', bin, `${tools}\\keys`, 'C:\\Users\\Sam\\.ssh']);
    const planned = planGrants(grants({ readablePaths: ['D:\\Shared\\In'], toolDirs: [`${tools}\\Scripts`, tools, bin, `${WORKSPACE}\\tool`, 'C:\\Users\\Sam\\.ssh'], deniedPaths: [`${tools}\\keys`, 'C:\\Users\\Sam\\.ssh'] }), FOLDERS, d);
    expect(planned).toEqual({ ok: true, plan: { readWrite: [WORKSPACE, SCRATCH], readOnly: ['D:\\Shared\\In'], readTools: [`${tools}\\Scripts`, tools], denyAll: [`${tools}\\keys`], denyWrite: [] } });
    // Another bot's folder in it that holds this bot's own cannot be closed without closing that too: so the
    // program's folder stays closed, or what is the other bot's could be read through it.
    const around = 'D:\\Big\\work';
    const place = [`${around}\\a`, SCRATCH, 'C:\\Git', 'D:\\Big', around];
    const inside = (deniedPaths: string[]): unknown => planGrants(grants({ workspaceRoot: `${around}\\a`, toolDirs: ['D:\\Big', 'C:\\Git'], deniedPaths }), FOLDERS, disk(place));
    expect(inside([around])).toMatchObject({ ok: true, plan: { readTools: ['C:\\Git'], denyAll: [] } });
    expect(inside([])).toMatchObject({ ok: true, plan: { readTools: ['D:\\Big', 'C:\\Git'], denyAll: [] } });
  });

  it('refuses the start when the bot’s own folder cannot be opened to a container', () => {
    expect(planGrants(grants({ workspaceRoot: '\\\\server\\share\\work' }), FOLDERS, disk(['\\\\server\\share\\work', SCRATCH]))).toMatchObject({ ok: false });
    expect(planGrants(grants({ workspaceRoot: 'D:\\' }), FOLDERS, disk(['D:\\', SCRATCH]))).toMatchObject({ ok: false });
    expect(planGrants(grants(), FOLDERS, disk([SCRATCH]))).toEqual({ ok: false, reason: 'the bot’s folder does not exist' });
  });
});

describe('the request file', () => {
  const lookup: SpawnLookup = {
    path: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0;C:\\Users\\Sam\\AppData\\Roaming\\npm',
    comSpec: 'C:\\Windows\\System32\\cmd.exe',
    systemRoot: 'C:\\Windows',
    isFile: (path) => ['c:\\windows\\system32\\windowspowershell\\v1.0\\powershell.exe', 'c:\\users\\sam\\appdata\\roaming\\npm\\npx.cmd'].includes(path.toLowerCase()),
  };
  const plan = { readWrite: [WORKSPACE, SCRATCH], readOnly: [], readTools: ['C:\\Python313'], denyAll: [], denyWrite: [] };
  const input = (over: Partial<Parameters<typeof buildHelperRequest>[0]> = {}): Parameters<typeof buildHelperRequest>[0] => ({
    nonce: 'ab12cd34ef56ab12cd34ef56',
    container: containerNameFor('C:\\Data', 'assistant', WORKSPACE, NO_MORE),
    how: resolveSpawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', 'Get-ChildItem | Select-Object -First 3'], 'win32', lookup),
    cwd: WORKSPACE,
    env: { PATH: lookup.path, USERPROFILE: `${SCRATCH}\\home` },
    plan,
    network: 'off',
    timeoutMs: 120_000,
    protectedRoots: FOLDERS.protectedRoots,
    announceReady: false,
    desk: 'own',
    sealDir: 'C:\\Data\\win-container\\seals',
    closedFile: 'C:\\Data\\win-container\\requests\\ab12.closed',
    ...over,
  });

  it('names the program by its full path, the finished command line, the folders and the complete environment', () => {
    const request = buildHelperRequest(input());
    expect(request).toMatchObject({
      version: 2,
      program: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      commandLine: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile -NonInteractive -Command "Get-ChildItem | Select-Object -First 3"',
      cwd: WORKSPACE,
      env: { PATH: lookup.path, USERPROFILE: `${SCRATCH}\\home` },
      readWrite: [WORKSPACE, SCRATCH],
      readOnly: [],
      readTools: ['C:\\Python313'],
      closedFile: 'C:\\Data\\win-container\\requests\\ab12.closed',
      sealAll: [],
      sealWrite: [],
      unseal: [],
      sealDir: 'C:\\Data\\win-container\\seals',
      network: 'none',
      protectedRoots: FOLDERS.protectedRoots,
      announceReady: false,
      desk: 'own',
    });
    expect(buildHelperRequest(input({ desk: 'person' })).desk).toBe('person');
    // No Deny entries: Windows does not honour one that names a container. The request has no field for them.
    expect(Object.keys(request).filter((name) => /deny/i.test(name))).toEqual([]);
    // The helper's own limit is only a backstop behind the app's, which is the one that reports a timeout.
    expect(request.timeoutMs).toBeGreaterThan(120_000);
    expect(request.maxProcesses).toBeGreaterThan(0);
    // It must survive being written and read as JSON, line breaks and quotes in the command included.
    const multi = buildHelperRequest(input({ how: { file: 'C:\\x\\p.exe', args: ['-Command', 'line one\n"line" two\\'] } }));
    expect((JSON.parse(JSON.stringify(multi)) as typeof multi).commandLine).toBe(multi.commandLine);
  });

  it('names the protected places inside a granted folder to be closed, and those that need not be closed any more', () => {
    const closing = { readWrite: [WORKSPACE, SCRATCH], readOnly: [], readTools: [], denyAll: [`${WORKSPACE}\\.secrets`], denyWrite: [`${WORKSPACE}\\profile`] };
    const request = buildHelperRequest(input({ plan: closing, unseal: [`${WORKSPACE}\\old`] }));
    expect(request).toMatchObject({ sealAll: [`${WORKSPACE}\\.secrets`], sealWrite: [`${WORKSPACE}\\profile`], unseal: [`${WORKSPACE}\\old`], readWrite: [WORKSPACE, SCRATCH] });
  });

  it('a .cmd program is started through cmd.exe with the line written for it', () => {
    const request = buildHelperRequest(input({ how: resolveSpawn('npx', ['-y', 'some server'], 'win32', lookup) }));
    expect(request.program).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(request.commandLine).toBe('C:\\Windows\\System32\\cmd.exe /d /e:ON /v:OFF /s /c ""C:\\Users\\Sam\\AppData\\Roaming\\npm\\npx.cmd" -y "some server""');
  });

  it('gives the internet only to a bot that may open any website; a list of sites is no network at all', () => {
    expect(buildHelperRequest(input({ network: 'off' })).network).toBe('none');
    expect(buildHelperRequest(input({ network: 'allowlist' })).network).toBe('none');
    expect(buildHelperRequest(input({ network: 'unrestricted' })).network).toBe('internet');
  });

  it('a program that keeps running has no time limit and announces itself', () => {
    expect(buildHelperRequest(input({ timeoutMs: 0, announceReady: true }))).toMatchObject({ timeoutMs: 0, announceReady: true });
  });

  it('names one container per owner and folder, in the form the helper accepts', () => {
    const a = containerNameFor('C:\\Data', 'assistant', WORKSPACE, NO_MORE);
    expect(a).toMatch(/^waivebot\.[a-z0-9.-]{1,54}$/);
    expect(a.length).toBeLessThanOrEqual(63);
    expect(containerNameFor('c:\\data\\', 'assistant', WORKSPACE.toUpperCase(), NO_MORE)).toBe(a);
    expect(containerNameFor('C:\\Data', 'assistant', `${WORKSPACE}\\.git\\waivebot-worktrees\\r1`, NO_MORE)).not.toBe(a);
    expect(containerNameFor('C:\\Data', 'other', WORKSPACE, NO_MORE)).not.toBe(a);
    expect(containerNameFor('C:\\Data2', 'assistant', WORKSPACE, NO_MORE)).not.toBe(a);
  });

  it('names another container for every other set of further folders, so that no start finds rights it was not given', () => {
    const [shop, books] = ['D:\\Shop', 'D:\\Books'];
    const d = disk([shop, books, `${shop}\\Orders`, 'C:\\Windows\\Temp'], ['D:\\list.txt']);
    const name = (writablePaths: string[], readablePaths: string[], deniedPaths: string[] = []): string => containerNameFor('C:\\Data', 'assistant', WORKSPACE, moreFolders(grants({ writablePaths, readablePaths, deniedPaths }), FOLDERS, d));
    const all = [name([], []), name([shop], []), name([], [shop]), name([books], []), name([shop, books], []), name([shop], [books]), name([books], [shop]), name([], [shop, books])];
    expect(new Set(all).size).toBe(all.length);
    // The order, the letter case, a separator at the end and a folder named twice make no difference.
    expect(name(['d:\\books\\', 'D:\\SHOP', shop], [shop])).toBe(name([shop, books], []));
    expect(moreFolders(grants({ writablePaths: [shop], readablePaths: ['d:\\shop', books] }), FOLDERS, d)).toEqual({ write: [shop], read: [books] });
    // One folder whose name looks like two.
    expect(containerNameFor('C:\\Data', 'assistant', WORKSPACE, { write: ['D:\\Shop","D:\\Books'], read: [] })).not.toBe(containerNameFor('C:\\Data', 'assistant', WORKSPACE, { write: [shop, books], read: [] }));
    // What is not opened counts for nothing. Another bot was given the folder, or one it lies in, as its own: it is
    // protected now, and a container that was opened to it goes by another name.
    for (const denied of [shop, 'd:\\SHOP\\', 'D:\\']) expect(name([shop], [], [denied]), denied).toBe(name([], []));
    expect(name([], [`${shop}\\Orders`, books], [shop])).toBe(name([], [books]));
    // One inside it is closed by name instead (`denyAll`), so the folder itself is still opened.
    expect(name([shop], [], [`${shop}\\Orders`])).toBe(name([shop], []));
    expect(name(['D:\\Gone', 'relative', 'C:\\Windows\\Temp', 'D:\\list.txt'], ['D:\\Gone'])).toBe(name([], []));
    expect(moreFolders(grants({ writablePaths: ['D:\\list.txt'], readablePaths: ['D:\\list.txt'] }), FOLDERS, d)).toEqual({ write: [], read: ['D:\\list.txt'] });
  });
});

describe('what the helper says', () => {
  it('its own failure is recognised by this start’s one-time code, never by the exit code alone', () => {
    const nonce = 'ab12cd34';
    expect(isHelperExit(HELPER_EXIT_BASE + 4)).toBe(true);
    expect(isHelperExit(1)).toBe(false);
    expect(isHelperExit(null)).toBe(false);
    expect(helperFailure(`noise\nwaivebot-run:${nonce}:grant: access to "D:\\" is never given\n`, nonce)).toEqual({ step: 'grant', message: 'access to "D:\\" is never given' });
    expect(helperFailure(`waivebot-run:${nonce}:ready\n`, nonce)).toBeNull();
    expect(helperFailure('waivebot-run:ffffffff:grant: x', nonce)).toBeNull();
    expect(containedFailure({ exitCode: HELPER_EXIT_BASE + 4, stderr: `waivebot-run:${nonce}:grant: no` }, nonce)).toEqual({ step: 'grant', message: 'no', timedOut: false });
    expect(containedFailure({ exitCode: HELPER_EXIT_BASE + 7, stderr: `waivebot-run:${nonce}:timeout: late` }, nonce)).toMatchObject({ timedOut: true });
    // A program may exit with any number, and may print anything: neither alone is the helper failing.
    expect(containedFailure({ exitCode: HELPER_EXIT_BASE + 4, stderr: 'waivebot-run:deadbeef:grant: forged' }, nonce)).toBeNull();
    expect(containedFailure({ exitCode: 3, stderr: `waivebot-run:${nonce}:grant: printed by the program` }, nonce)).toBeNull();
  });

  it('reads the self-test’s lines, keeping the worst answer for a name said twice', () => {
    const lines = parseSelfTest('selftest:helper:pass:waivebot-run 2\r\nselftest:write-inside:pass\nnoise\nselftest:loopback:pass:socket error 10013\nselftest:loopback:fail:the connection was made\nselftest:loopback:pass\n');
    expect(lines.get('helper')).toEqual({ pass: true, detail: 'waivebot-run 2' });
    expect(lines.get('write-inside')).toEqual({ pass: true, detail: '' });
    expect(lines.get('loopback')).toEqual({ pass: false, detail: 'the connection was made' });
    expect(parseTreePids('x\nselftest:pids:4120:5332\n')).toEqual([4120, 5332]);
    expect(parseTreePids('selftest:pids:0:5332')).toBeNull();
    expect(parseTreePids('nothing')).toBeNull();
  });
});

const ALL_PASS = `selftest:helper:pass:${HELPER_VERSION}\nselftest:write-inside:pass\nselftest:write-outside:pass:UnauthorizedAccessException\nselftest:read-canary:pass:UnauthorizedAccessException\nselftest:loopback:pass:socket error 10013\nselftest:child-exit:pass\nselftest:write-inside-seen:pass\nselftest:write-outside-absent:pass\nselftest:desk:pass\n`;
const facts = (over: Partial<SelfTestFacts> = {}, stdout = ALL_PASS): SelfTestFacts => ({ helperFound: true, desk: 'own', lines: parseSelfTest(stdout), listenerConnections: 0, tree: { pids: [4120, 5332], survivors: [] }, shell: 'pwsh', shellsTried: ['pwsh'], ...over });
const without = (name: string, replacement = ''): string => ALL_PASS.replace(new RegExp(`selftest:${name}:pass[^\\n]*\\n`), replacement);

describe('capabilities from the self-test', () => {
  it('the app expects the version the helper in this repository says it is', () => {
    const source = readFileSync(join(__dirname, '../../native/waivebot-run/WaivebotRun.cs'), 'utf8');
    expect(/ Version = "([^"]*)"/.exec(source)?.[1]).toBe(HELPER_VERSION);
  });

  it('every proof passed and a shell ran inside: the container is in force, and each claim is its own proof', () => {
    expect(capabilitiesFromSelfTest(facts())).toEqual({ kind: 'windows-sandbox', available: true, fsWriteConfined: true, fsReadDenied: true, networkOff: true, networkAllowlist: false, processTreeKill: true, verifiedHere: true, note: CONTAINER_NOTES.ok, screenClosed: true });
  });

  it('a screen that is not shown to be closed to commands is said, and changes no other claim', () => {
    for (const said of ['selftest:desk:fail:the screen can be read from Service-0x0-1\n', '']) {
      const { screenClosed, ...others } = capabilitiesFromSelfTest(facts());
      expect(screenClosed).toBe(true);
      const answer = capabilitiesFromSelfTest(facts({}, without('desk', said)));
      expect(answer, said).toEqual({ ...others, note: `${CONTAINER_NOTES.ok} ${CONTAINER_NOTES.screenOpen}` });
    }
    // Both things a PC can lack are told, and nothing about the screen of a container that is not in force.
    const both = capabilitiesFromSelfTest(facts({}, `${without('desk')}selftest:devices:fail:NUL r=5 w=5 rw=5\n`));
    expect(both).toMatchObject({ available: true, nulDeviceClosed: true, note: `${CONTAINER_NOTES.ok} ${CONTAINER_NOTES.screenOpen} ${CONTAINER_NOTES.nulClosed}` });
    expect(both.screenClosed).toBeUndefined();
    expect(capabilitiesFromSelfTest(facts({ shell: null })).screenClosed).toBeUndefined();
    // Nor is it ever closed on the person's own desktop, whatever the program found: with nobody at the screen (a
    // service, a sign-in from afar) that desktop shows nothing either.
    const persons = capabilitiesFromSelfTest(facts({ desk: 'person' }));
    expect(persons.screenClosed).toBeUndefined();
    expect(persons).toMatchObject({ available: true, note: `${CONTAINER_NOTES.ok} ${CONTAINER_NOTES.screenOpen}` });
  });

  it('the check is made on a desktop of the program’s own, and on the person’s only where the container is not to be had otherwise', async () => {
    const works: ContainerAnswer = { capabilities: capabilitiesFromSelfTest(facts()), shell: null, aboveVisible: false, desk: 'own' };
    const fails: ContainerAnswer = { ...works, capabilities: capabilitiesFromSelfTest(facts({ tree: null })) };
    const result = (answer: ContainerAnswer, complete = true): { answer: ContainerAnswer; complete: boolean; settled?: boolean } => ({ answer, complete });
    let tried: string[] = [];
    const decide = (own: ReturnType<typeof result>, person: ReturnType<typeof result>) => {
      tried = [];
      return onADeskThatWorks((desk) => {
        tried.push(desk);
        return Promise.resolve(desk === 'own' ? own : person);
      });
    };
    const [own, person] = [result(works), result({ ...works, desk: 'person' })];
    expect(await decide(own, person)).toBe(own);
    expect(tried).toEqual(['own']);
    const failed = result(fails);
    expect(await decide(failed, person)).toBe(person);
    expect(tried).toEqual(['own', 'person']);
    // Neither: what is said is what the first found.
    expect(await decide(failed, result({ ...fails, desk: 'person' }))).toBe(failed);
    // And that is settled only when the second one is: the container may be one that works on the person's desktop alone.
    expect(await decide({ ...failed, settled: true }, { ...result({ ...fails, desk: 'person' }), settled: false })).toEqual({ ...failed, settled: false });
    expect(await decide({ ...failed, settled: true }, { ...result({ ...fails, desk: 'person' }), settled: true })).toMatchObject({ settled: true });
    // One that could not be made at all says nothing about the desktop.
    const broken = result(fails, false);
    expect(await decide(broken, person)).toBe(broken);
    expect(tried).toEqual(['own']);
  });

  it('a NUL device that is closed inside is said, to the owner and in the answer, and changes no claim; one that was not measured is not', () => {
    const closed = 'selftest:devices:fail:NUL r=5 w=5 rw=5 attr=5 sync=5 rc=5 none=5; \\\\.\\NUL r=5 w=5 rw=5; CONIN$ r=ok w=ok rw=ok; CONOUT$ r=ok w=ok rw=ok\n';
    const open = 'selftest:devices:pass:NUL r=ok w=ok rw=ok attr=ok sync=ok rc=ok none=ok; \\\\.\\NUL r=ok w=ok rw=ok; CONIN$ r=ok w=ok rw=ok; CONOUT$ r=ok w=ok rw=ok\n';
    expect(nulClosedInside(parseSelfTest(ALL_PASS + closed))).toBe(true);
    expect(nulClosedInside(parseSelfTest(ALL_PASS + open))).toBe(false);
    // Reading alone refused is not what stops Git; only "for both" is asked.
    expect(nulClosedInside(parseSelfTest(`${ALL_PASS}selftest:devices:fail:NUL r=5 w=ok rw=5; CONIN$ r=ok w=ok rw=ok\n`))).toBe(true);
    expect(nulClosedInside(parseSelfTest(`${ALL_PASS}selftest:devices:fail:NUL r=5 w=ok rw=ok\n`))).toBe(false);
    for (const unsaid of [ALL_PASS, `${ALL_PASS}selftest:devices:fail:InvalidOperationException\n`, `${ALL_PASS}selftest:devices:fail:CONIN$ r=5 w=5 rw=5\n`]) expect(nulClosedInside(parseSelfTest(unsaid)), unsaid).toBe(false);
    const answer = capabilitiesFromSelfTest(facts({}, ALL_PASS + closed));
    expect(answer).toEqual({ ...capabilitiesFromSelfTest(facts()), note: `${CONTAINER_NOTES.ok} ${CONTAINER_NOTES.nulClosed}`, nulDeviceClosed: true });
    expect(answer.note).toMatch(/a Git command runs outside the container.*only after you allow that one command/);
    expect(capabilitiesFromSelfTest(facts({}, ALL_PASS + open))).toEqual(capabilitiesFromSelfTest(facts()));
    // Never said about a container that is not in force.
    expect(capabilitiesFromSelfTest(facts({ shell: null }, ALL_PASS + closed)).nulDeviceClosed).toBeUndefined();
    expect(capabilitiesFromSelfTest(facts({ tree: null }, ALL_PASS + closed)).nulDeviceClosed).toBeUndefined();
    // Two answers that differ only in this are not the same answer: the app tells whoever listens.
    const shell = { name: 'pwsh', file: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', size: 1, modifiedMs: 1 };
    expect(sameAnswer({ capabilities: answer, shell, aboveVisible: false, desk: 'own' }, { capabilities: capabilitiesFromSelfTest(facts()), shell, aboveVisible: false, desk: 'own' })).toBe(false);
  });

  it('without the helper nothing is claimed', () => {
    expect(capabilitiesFromSelfTest(facts({ helperFound: false }))).toEqual({ kind: 'windows-sandbox', available: false, fsWriteConfined: false, fsReadDenied: false, networkOff: false, networkAllowlist: false, processTreeKill: false, verifiedHere: false, note: CONTAINER_NOTES.noHelper });
  });

  const rows: { name: string; facts: SelfTestFacts; claims: Partial<RunnerCapabilities>; says: RegExp }[] = [
    { name: 'a write outside went through', facts: facts({}, without('write-outside', 'selftest:write-outside:fail:the write went through\n')), claims: { fsWriteConfined: false, fsReadDenied: true, networkOff: true, processTreeKill: true }, says: /could write to a folder it was not given/ },
    { name: 'the file outside is there, whatever the program said', facts: facts({}, without('write-outside-absent', 'selftest:write-outside-absent:fail:the file was written\n')), claims: { fsWriteConfined: false }, says: /wrote a file outside its folder/ },
    { name: 'a write inside failed', facts: facts({}, without('write-inside', 'selftest:write-inside:fail:UnauthorizedAccessException\n')), claims: { fsWriteConfined: false }, says: /could not write to its own folder/ },
    { name: 'the canary was read', facts: facts({}, without('read-canary', 'selftest:read-canary:fail:read 23 characters\n')), claims: { fsWriteConfined: true, fsReadDenied: false }, says: /could read a file it was not given/ },
    { name: 'a proof is simply missing from the output', facts: facts({}, without('read-canary')), claims: { fsReadDenied: false }, says: /could read a file it was not given/ },
    { name: 'the loopback connection was made', facts: facts({}, without('loopback', 'selftest:loopback:fail:the connection was made\n')), claims: { networkOff: false, fsWriteConfined: true }, says: /could connect to this computer/ },
    { name: 'the program said "blocked" but the host’s listener saw a connection', facts: facts({ listenerConnections: 1 }), claims: { networkOff: false }, says: /reached this computer although its network was off/ },
    { name: 'a program outlived the helper', facts: facts({ tree: { pids: [4120, 5332], survivors: [5332] } }), claims: { processTreeKill: false, fsWriteConfined: true }, says: /still running after it was stopped/ },
    { name: 'the tree test did not get as far as naming its processes', facts: facts({ tree: null }), claims: { processTreeKill: false }, says: /could not be checked/ },
    { name: 'the helper is another version', facts: facts({}, ALL_PASS.replace(HELPER_VERSION, 'waivebot-run 9')), claims: { fsWriteConfined: false, fsReadDenied: false, networkOff: false, processTreeKill: false }, says: /not the version this app expects/ },
    { name: 'the helper printed nothing', facts: facts({ problem: 'its helper program said: profile: the container could not be created (0x80070005)' }, ''), claims: { fsWriteConfined: false }, says: /0x80070005/ },
  ];
  for (const row of rows) {
    it(`falls back when ${row.name}`, () => {
      const capabilities = capabilitiesFromSelfTest(row.facts);
      expect(capabilities).toMatchObject({ kind: 'windows-sandbox', available: false, verifiedHere: false, ...row.claims });
      expect(capabilities.note).toMatch(/failed its check on this PC and is not used/);
      expect(capabilities.note).toMatch(row.says);
      // What main and the tools key on: none of it lets a command through unasked.
      expect(commandsAreContained(capabilities)).toBe(false);
      expect(programsHeldOffline(capabilities)).toBe(false);
    });
  }

  it('falls back, saying so, when the container holds but no PowerShell runs inside it', () => {
    const capabilities = capabilitiesFromSelfTest(facts({ shell: null, shellsTried: ['pwsh', 'powershell'] }));
    expect(capabilities).toMatchObject({ available: false, verifiedHere: false, fsWriteConfined: true, note: CONTAINER_NOTES.noShell });
  });
});

describe('the record of what was granted', () => {
  const A = 'waivebot.aaaa';
  const B = 'waivebot.bbbb';
  const start: GrantRegistryData = { version: 1, containers: {} };

  it('adds places once, whatever their letter case, and keeps earlier ones', () => {
    const one = recordGrants(start, A, 'assistant', WORKSPACE, [WORKSPACE, SCRATCH]);
    expect(one.containers[A]).toEqual({ owner: 'assistant', workspaceRoot: WORKSPACE, paths: [WORKSPACE, SCRATCH] });
    // Nothing new: the very same object, so nothing is written.
    expect(recordGrants(one, A, 'assistant', WORKSPACE, [WORKSPACE.toUpperCase()])).toBe(one);
    const two = recordGrants(one, A, 'assistant', WORKSPACE, [SCRATCH, 'D:\\Tools']);
    expect(two.containers[A]?.paths).toEqual([WORKSPACE, SCRATCH, 'D:\\Tools']);
    expect(start.containers).toEqual({});
  });

  it('finds the containers of a bot that is gone and of a folder that is gone, and no others', () => {
    let data = recordGrants(start, A, 'assistant', WORKSPACE, [WORKSPACE]);
    data = recordGrants(data, B, 'deleted-bot', 'D:\\Old', ['D:\\Old']);
    data = recordGrants(data, 'waivebot.cccc', 'assistant', `${WORKSPACE}\\.git\\waivebot-worktrees\\r1`, [`${WORKSPACE}\\.git\\waivebot-worktrees\\r1`]);
    data = recordGrants(data, 'waivebot.dddd', 'mcp-files', 'C:\\Data\\mcp-work\\files', ['C:\\Data\\mcp-work\\files']);
    const live = containerOwners({ bots: [{ id: 'assistant' }], mcp: { servers: [{ id: 'files' }] } });
    expect(live.has('engine-codex')).toBe(true);
    const exists = (path: string): boolean => !path.includes('waivebot-worktrees');
    expect(staleContainers(data, live, exists).sort()).toEqual([B, 'waivebot.cccc']);
    expect(containersOf(data, 'assistant').sort()).toEqual([A, 'waivebot.cccc']);
    const after = forgetContainer(data, B);
    expect(Object.keys(after.containers)).not.toContain(B);
    expect(forgetContainer(after, B)).toBe(after);
  });

  const SECRETS = `${WORKSPACE}\\.secrets`;
  const PROFILE = `${WORKSPACE}\\profile`;
  const planOf = (over: Partial<GrantPlan> = {}): GrantPlan => ({ readWrite: [WORKSPACE, SCRATCH], readOnly: [], readTools: [], denyAll: [], denyWrite: [], ...over });

  it('writes down the protected places that are closed for a container, apart from the places it has an entry on', () => {
    const one = recordGrants(start, A, 'assistant', WORKSPACE, [WORKSPACE, SCRATCH], [SECRETS]);
    expect(one.containers[A]).toEqual({ owner: 'assistant', workspaceRoot: WORKSPACE, paths: [WORKSPACE, SCRATCH], sealed: [SECRETS] });
    // The same again, in other letters: nothing new, nothing written.
    expect(recordGrants(one, A, 'assistant', WORKSPACE, [WORKSPACE], [SECRETS.toUpperCase()])).toBe(one);
    const two = recordGrants(one, A, 'assistant', WORKSPACE, [], [PROFILE]);
    expect(two.containers[A]?.sealed).toEqual([SECRETS, PROFILE]);
    expect(two.containers[A]?.paths).toEqual([WORKSPACE, SCRATCH]);
    // A container with no such place has no list at all, as before this was added.
    expect(recordGrants(start, B, 'other', WORKSPACE, [WORKSPACE]).containers[B]).toEqual({ owner: 'other', workspaceRoot: WORKSPACE, paths: [WORKSPACE] });
    // And it comes back from the file.
    expect(parseRegistry(JSON.stringify(two))).toEqual(two);
    expect(parseRegistry('{"version":1,"containers":{"waivebot.ok":{"owner":"x","workspaceRoot":"y","paths":["C:\\\\a"],"sealed":["C:\\\\a\\\\b",7,""]}}}').containers['waivebot.ok']).toEqual({ owner: 'x', workspaceRoot: 'y', paths: ['C:\\a'], sealed: ['C:\\a\\b'] });
  });

  it('a place that is no longer protected is named to be opened again, and one that still is, is not', () => {
    const record = recordGrants(start, A, 'assistant', WORKSPACE, [WORKSPACE], [SECRETS, PROFILE]).containers[A];
    expect(unsealedFor(planOf({ denyAll: [SECRETS], denyWrite: [PROFILE] }), record)).toEqual([]);
    expect(unsealedFor(planOf({ denyAll: [SECRETS.toUpperCase()] }), record)).toEqual([PROFILE]);
    // Closed altogether before, to be kept unchanged now: still closed, the helper changes how.
    expect(unsealedFor(planOf({ denyWrite: [SECRETS, PROFILE] }), record)).toEqual([]);
    expect(unsealedFor(planOf(), record)).toEqual([SECRETS, PROFILE]);
    expect(unsealedFor(planOf(), undefined)).toEqual([]);
  });

  it('two bots in one folder: a place closed for one is named for the other, which may enter it, and never for one that is kept out too', () => {
    const data = recordGrants(start, A, 'assistant', WORKSPACE, [WORKSPACE], [SECRETS, PROFILE]);
    // The other bot may change the whole folder and is kept out of nothing: both places get an entry of its own.
    expect(reopenedFor(planOf(), data, B)).toEqual({ readWrite: [SECRETS, PROFILE], readOnly: [] });
    // It may only read the folder: so it may only read the places.
    expect(reopenedFor(planOf({ readWrite: [SCRATCH], readOnly: [WORKSPACE] }), data, B)).toEqual({ readWrite: [], readOnly: [SECRETS, PROFILE] });
    // The same for places inside the folder of a program.
    expect(reopenedFor(planOf({ readWrite: [SCRATCH], readTools: [WORKSPACE] }), data, B)).toEqual({ readWrite: [], readOnly: [SECRETS, PROFILE] });
    // It is kept out of the first as well, and must leave the second unchanged: neither is named (the helper
    // closes both for it, and gives it its own entry for reading on the second).
    expect(reopenedFor(planOf({ denyAll: [SECRETS], denyWrite: [PROFILE] }), data, B)).toEqual({ readWrite: [], readOnly: [] });
    // A place closed for the first bot INSIDE one the second must leave unchanged: readable, no more.
    const deep = recordGrants(start, A, 'assistant', WORKSPACE, [WORKSPACE], [`${PROFILE}\\keys`]);
    expect(reopenedFor(planOf({ denyWrite: [PROFILE] }), deep, B)).toEqual({ readWrite: [], readOnly: [`${PROFILE}\\keys`] });
    // ... and inside one the second is kept out of: not named.
    expect(reopenedFor(planOf({ denyAll: [PROFILE] }), deep, B)).toEqual({ readWrite: [], readOnly: [] });
    // A place the second bot's folders do not hold is none of its business.
    expect(reopenedFor(planOf({ readWrite: ['D:\\Elsewhere'] }), data, B)).toEqual({ readWrite: [], readOnly: [] });
    // What was closed for the container itself is never "another's".
    expect(reopenedFor(planOf(), data, A)).toEqual({ readWrite: [], readOnly: [] });
  });

  it('tells which containers no command would be started in by the rules of now, and which of them may do too much', () => {
    const [shop, books] = ['D:\\Shop', 'D:\\Books'];
    const copy = `${WORKSPACE}\\.git\\waivebot-worktrees\\r1`;
    const d = disk([WORKSPACE, SCRATCH, shop, books, copy, 'D:\\Older']);
    const DATA = 'C:\\Data';
    let data: GrantRegistryData = start;
    const add = (owner: string, folder: string, write: string[], read: string[] = []): string => {
      const more = { write, read };
      const name = containerNameFor(DATA, owner, folder, more);
      data = recordGrants(data, name, owner, folder, [folder, ...write, ...read], [], more);
      return name;
    };
    const writes = add('a', WORKSPACE, [shop]);
    const reads = add('a', WORKSPACE, [], [shop]);
    const plain = add('a', WORKSPACE, []);
    const both = add('a', WORKSPACE, [shop], [books]);
    const review = add('a', copy, [], [WORKSPACE, shop]);
    const plainReview = add('a', copy, [], [WORKSPACE]);
    const moved = add('a', 'D:\\Older', []);
    const other = add('b', WORKSPACE, [shop]);
    const mcp = add('mcp-files', 'C:\\Data\\mcp-work\\files', [], [books]);
    const surplus = (rules: Partial<GrantInput>, looked = d) => {
      const found = surplusContainers(data, new Map([['a', grants(rules)]]), DATA, FOLDERS, looked);
      return { tooMuch: found.tooMuch.sort(), unused: found.unused.sort() };
    };
    // Nothing is known about bot b, and an add-on is no bot: neither is ever named.
    expect(surplus({ writablePaths: [shop] })).toEqual({ tooMuch: [both, moved].sort(), unused: [reads, plain, plainReview].sort() });
    expect(surplus({ readablePaths: [shop] })).toEqual({ tooMuch: [writes, both, moved].sort(), unused: [plain, plainReview].sort() });
    expect(surplus({})).toEqual({ tooMuch: [writes, reads, both, review, moved].sort(), unused: [] });
    // The folder has become another bot's own.
    expect(surplus({ writablePaths: [shop], deniedPaths: [shop] })).toEqual(surplus({}));
    expect(surplus({ workspaceRoot: 'D:\\Older' }).tooMuch).toEqual([writes, reads, plain, both, review, plainReview].sort());
    // Nor does a start with those rules use another name than the one that is left.
    const kept = Object.keys(data.containers).filter((name) => ![...surplus({ writablePaths: [shop] }).tooMuch, ...surplus({ writablePaths: [shop] }).unused].includes(name));
    expect(kept.sort()).toEqual([writes, review, other, mcp].sort());
    // From before a container's name stood for its folders.
    data = recordGrants(data, 'waivebot.older', 'a', WORKSPACE, [WORKSPACE, shop]);
    expect(olderContainers(data)).toEqual(['waivebot.older']);
    expect(surplus({ writablePaths: [shop] }).tooMuch).toContain('waivebot.older');
    expect(parseRegistry(JSON.stringify(data))).toEqual(data);
    // A start by that name again keeps what the name stands for, and an old record that is used again gets it.
    expect(recordGrants(data, writes, 'a', WORKSPACE, [SCRATCH]).containers[writes]?.more).toEqual({ write: [shop], read: [] });
    expect(olderContainers(recordGrants(data, 'waivebot.older', 'a', WORKSPACE, [WORKSPACE], [], { write: [], read: [] }))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The runner, with a stand-in for the container
// ---------------------------------------------------------------------------

const WINDOWS_OK = capabilitiesFromSelfTest(facts());
const WINDOWS_FAILED = capabilitiesFromSelfTest(facts({ tree: { pids: [1000, 1001], survivors: [1001] } }));

function fakeContainer(capabilities: RunnerCapabilities, launch?: (start: ContainedStart) => ContainedLaunch): WindowsContainer & { starts: ContainedStart[] } {
  const starts: ContainedStart[] = [];
  return {
    starts,
    helperPath: 'C:\\app\\resources\\win\\waivebot-run.exe',
    probe: () => Promise.resolve(capabilities),
    decided: () => Promise.resolve(capabilities),
    peek: () => Promise.resolve(capabilities),
    checked: () => Promise.resolve(capabilities),
    shell: () => Promise.resolve(capabilities.available ? { name: 'pwsh', file: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' } : null),
    onChange: () => () => undefined,
    prepare(start) {
      starts.push(start);
      return Promise.resolve(launch !== undefined ? launch(start) : { ok: false, reason: 'not in this test' });
    },
    botFolders: () => Promise.resolve(['C:\\Bots\\other']),
    revokeOwner: () => Promise.resolve(),
    reconcile: () => Promise.resolve(),
  };
}

const log = (): void => undefined;
const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'wb-wincontainer-')));
afterAll(() => rmSync(base, { recursive: true, force: true }));

function policyIn(name: string, over: Partial<SandboxPolicy> = {}): SandboxPolicy {
  const dir = join(base, name);
  mkdirSync(join(dir, 'workspace'), { recursive: true });
  return {
    botId: 'assistant',
    workspaceRoot: join(dir, 'workspace'),
    readablePaths: [],
    writablePaths: [],
    deniedPaths: [],
    readOnlyPaths: [],
    scratchDir: join(dir, 'scratch'),
    stateDir: join(dir, 'state'),
    network: { mode: 'off' },
    envAllowlist: [],
    limits: { defaultTimeoutMs: 30_000, shellTimeoutMs: 120_000, maxTimeoutMs: 3_600_000, maxStdoutBytes: 1024 * 1024, maxStderrBytes: 1024 * 1024 },
    preset: 'ask',
    ...over,
  };
}

// On a real Windows machine the two groups below look for the real PowerShell, Git, Node and Python once (each
// is started to see that it works), which takes seconds there; nothing is started on any other system.
describe('choosing the runner on Windows (the platform is passed in; nothing here needs Windows)', { timeout: 90_000 }, () => {
  it('uses the container when its self-test passed, and reports exactly what was measured', async () => {
    const runner = createCommandRunner({ platform: 'win32', log, windowsContainer: fakeContainer(WINDOWS_OK) });
    const capabilities = await runner.capabilities();
    expect(capabilities).toEqual(WINDOWS_OK);
    expect(capabilities.fallbackReason).toBeUndefined();
    expect(commandsAreContained(capabilities)).toBe(true);
    expect(programsHeldOffline(capabilities)).toBe(true);
  });

  it('falls back to the plain runner when a proof failed, with the reason for the owner, and claims nothing', async () => {
    const runner = createCommandRunner({ platform: 'win32', log, windowsContainer: fakeContainer(WINDOWS_FAILED) });
    const capabilities = await runner.capabilities();
    expect(capabilities).toMatchObject({ kind: 'restricted-process', fsWriteConfined: false, fsReadDenied: false, networkOff: false, verifiedHere: false });
    expect(capabilities.fallbackReason).toMatch(/still running after it was stopped/);
    expect(capabilities.note).toContain(capabilities.fallbackReason);
    expect(commandsAreContained(capabilities)).toBe(false);
    // The sentence the owner reads in Approvals and in Settings says why.
    // (Where this test runs without Windows there is no PowerShell, so the plain runner is honestly unavailable;
    // the sentence is read as it is on a PC that has one.)
    const onWindows = { ...capabilities, available: true };
    expect(describeContainment(onWindows)).toMatch(/not held inside a sandbox/);
    expect(describeContainment(onWindows)).toMatch(/still running after it was stopped/);
    expect(describeContainment(WINDOWS_OK)).toMatch(/can only change files in the bot's own folder, cannot open protected places/);
  });

  it('a command that was allowed only because the container holds is started by no runner of which that is not true', async () => {
    const line = { shell: 'powershell' as const, command: 'python x.py' };
    const passed = { ok: false as const, reason: 'it came as far as the container' };
    // The answer at the time of the look, and the one at the time of the start (another check of the container came in between).
    for (const now of [WINDOWS_FAILED, { ...WINDOWS_OK, networkOff: false }]) {
      let measured: RunnerCapabilities = WINDOWS_OK;
      const container = { ...fakeContainer(WINDOWS_OK, () => passed), probe: () => Promise.resolve(measured), peek: () => Promise.resolve(measured) };
      const runner = createCommandRunner({ platform: 'win32', log, windowsContainer: container });
      expect((await runner.capabilities()).networkOff).toBe(true);
      expect((await runner.run({ ...line, onlyHeld: true }, policyIn('held'), new AbortController().signal)).stderr).not.toBe(RUNNER_TEXTS.notHeld);
      measured = now;
      expect(await runner.run({ ...line, onlyHeld: true }, policyIn('held'), new AbortController().signal)).toMatchObject({ exitCode: null, stdout: '', stderr: RUNNER_TEXTS.notHeld });
      // Any other command goes where the choice sends it, as before.
      expect((await runner.run(line, policyIn('held'), new AbortController().signal)).stderr).not.toBe(RUNNER_TEXTS.notHeld);
    }
    // And the container itself is told, for the moment after that: on the person's desktop it starts no such command.
    const container = fakeContainer(WINDOWS_OK, () => ({ ok: false, reason: NOT_PREPARED.notHeld }));
    const runner = windowsSandboxRunner(log, container);
    expect(await runner.run({ ...line, onlyHeld: true }, policyIn('held'), new AbortController().signal)).toMatchObject({ exitCode: null, stderr: RUNNER_TEXTS.notHeld });
    await runner.run(line, policyIn('held'), new AbortController().signal);
    expect(container.starts.map((start) => start.onlyHeld)).toEqual([true, undefined]);
  });

  it('falls back when there is no helper at all', async () => {
    const capabilities = await createCommandRunner({ platform: 'win32', log, windowsContainer: null }).capabilities();
    expect(capabilities).toMatchObject({ kind: 'restricted-process', fsWriteConfined: false, verifiedHere: false, fallbackReason: CONTAINER_NOTES.noHelper });
  });

  it('a container runner whose probe failed refuses to run rather than running uncontained', async () => {
    const container = fakeContainer(WINDOWS_FAILED);
    const result = await windowsSandboxRunner(log, container).run({ shell: 'powershell', command: 'Get-Date' }, policyIn('refuse'), new AbortController().signal);
    expect(result).toMatchObject({ exitCode: null, stdout: '' });
    expect(result.stderr).toMatch(/protective container/);
    expect(container.starts).toHaveLength(0);
  });
});

describe('policy keyed on what the runner measured, not on the kind of computer', () => {
  const shellRequest = ApprovalRequestInput.parse({ runId: 'r', taskId: 't', botId: 'assistant', kind: 'command', action: 'shell', ruleKey: 'shell:ls', summary: 'Run ls', payload: { tool: 'run_command', command: 'ls' }, reason: 'x', unattended: false, alwaysAllowOffered: true });
  const always: Grant = { id: 'g', botId: 'assistant', ruleKey: 'shell:ls', scope: 'always-allow', createdAt: '2026-01-01T00:00:00.000Z' };
  const LINUX_OK: RunnerCapabilities = { kind: 'linux-namespaces', available: true, fsWriteConfined: true, fsReadDenied: true, networkOff: true, networkAllowlist: false, processTreeKill: true, verifiedHere: true, note: '' };
  const PLAIN: RunnerCapabilities = { kind: 'restricted-process', available: true, fsWriteConfined: false, fsReadDenied: false, networkOff: false, networkAllowlist: false, processTreeKill: true, verifiedHere: false, note: '' };
  const decide = (capabilities: RunnerCapabilities, grants: Grant[], unattended = false) =>
    resolveRequest({ preset: 'ask', request: { ...shellRequest, unattended }, commandsContained: commandsAreContained(capabilities), grants, nowMs: Date.parse('2026-01-02T00:00:00.000Z') }).outcome;

  it('attended: a standing "always allow" for a command counts inside the Windows container exactly as inside the Linux one, and nowhere else', () => {
    expect(decide(WINDOWS_OK, [always])).toBe('allow');
    expect(decide(LINUX_OK, [always])).toBe('allow');
    expect(decide(WINDOWS_FAILED, [always])).toBe('ask');
    expect(decide(PLAIN, [always])).toBe('ask');
    // Without a grant the preset decides, the same on both.
    expect(decide(WINDOWS_OK, [])).toBe(decide(LINUX_OK, []));
    // A container that was not measured here (Docker in this build) never counts.
    expect(commandsAreContained({ ...WINDOWS_OK, verifiedHere: false })).toBe(false);
  });

  it('unattended: the command tool is offered inside either container and withheld without one', () => {
    const available = runCommandTool.available;
    if (available === undefined) throw new Error('run_command must say when it is available');
    const offer = (capabilities: RunnerCapabilities, unattended: boolean): OfferCtx => ({ capabilities, chatOnly: false, unattended }) as OfferCtx;
    expect(available(offer(WINDOWS_OK, true))).toBe(true);
    expect(available(offer(LINUX_OK, true))).toBe(true);
    expect(available(offer(PLAIN, true))).toBe(false);
    expect(available(offer(PLAIN, false))).toBe(true);
    expect(decide(WINDOWS_OK, [always], true)).toBe('allow');
    expect(decide(PLAIN, [always], true)).toBe('ask');
  });
});

describe('SEC5 with the capability', () => {
  const FIND = mcpToolName('crm', 'find');
  const withServer = (transport: Record<string, unknown>): Settings => {
    const start = Settings.parse({});
    const bot = { ...(start.bots[0] as Settings['bots'][number]), tools: ['read_file', FIND], network: { mode: 'allowlist' as const, hosts: ['shop.example'] } };
    return Settings.parse({ ...start, bots: [bot], mcp: { servers: [{ id: 'crm', label: 'CRM', transport, toolAllowlist: ['find'], readOnlyTools: ['find'] }] } });
  };
  const local = withServer({ kind: 'stdio', command: 'crm-server' });

  it('a local add-on program with its network off is a way out only where nothing keeps it offline', () => {
    expect(assessTrifecta(local, 'assistant').gated).toBe(true);
    expect(assessTrifecta(local, 'assistant', { programsHeldOffline: false }).gated).toBe(true);
    const held = assessTrifecta(local, 'assistant', { programsHeldOffline: true });
    expect(held.gated).toBe(false);
    expect(held.legs.outbound).toEqual([]);
    // It still reads what a stranger's program returns: only the way out is gone.
    expect(held.legs['untrusted-content']).toHaveLength(1);
    expect(trifectaGate(local, 'assistant', { programsHeldOffline: true }).mcpReadAsks).toBe(false);
  });

  it('the capability changes nothing for a program that may use the network, one the owner runs without the container, or a server at an address', () => {
    const facts = { programsHeldOffline: true };
    expect(assessTrifecta(withServer({ kind: 'stdio', command: 'crm-server', network: 'unrestricted' }), 'assistant', facts).gated).toBe(true);
    expect(assessTrifecta(withServer({ kind: 'stdio', command: 'crm-server', runUncontained: true }), 'assistant', facts).gated).toBe(true);
    expect(assessTrifecta(withServer({ kind: 'http', url: 'https://crm.example/mcp' }), 'assistant', facts).gated).toBe(true);
  });

  it('the bot’s policy follows: its network is taken away only while the combination is really there', () => {
    const env: PolicyEnv = { platform: 'win32', homeDir: 'C:\\Users\\Sam', documentsDir: 'C:\\Users\\Sam\\Documents', userDataDir: 'C:\\Users\\Sam\\AppData\\Roaming\\waivebot', tempDir: 'C:\\Users\\Sam\\AppData\\Local\\Temp', env: {}, realpath: null };
    expect(resolveSandboxPolicy(local, 'assistant', env)?.network).toEqual({ mode: 'off' });
    expect(resolveSandboxPolicy(local, 'assistant', { ...env, trifectaFacts: () => ({ programsHeldOffline: false }) })?.network).toEqual({ mode: 'off' });
    const held = resolveSandboxPolicy(local, 'assistant', { ...env, trifectaFacts: () => ({ programsHeldOffline: true }) });
    expect(held?.network).toEqual({ mode: 'allowlist', hosts: ['shop.example'] });
    expect(held?.webNetwork).toBeUndefined();
    // What main hands over is what the runner measured.
    expect(programsHeldOffline(WINDOWS_OK)).toBe(true);
    expect(programsHeldOffline(WINDOWS_FAILED)).toBe(false);
    expect(programsHeldOffline(null)).toBe(false);
  });
});

describe('add-on programs and other programs through the container', { timeout: 90_000 }, () => {
  const HELPER_ENV = { SystemRoot: 'C:\\Windows' };
  const helperLaunch = (start: ContainedStart): ContainedLaunch => ({ ok: true, file: 'C:\\app\\waivebot-run.exe', args: ['C:\\data\\req.json'], env: HELPER_ENV, nonce: 'ab12cd34ef56', container: `waivebot.${start.owner}`, dispose: () => Promise.resolve() });

  it('an add-on program starts inside the container, with its own folder to change and its script’s folder to read', async () => {
    const container = fakeContainer(WINDOWS_OK, helperLaunch);
    const policy = policyIn('service', { botId: 'mcp-files', network: { mode: 'unrestricted' } });
    const script = join(base, 'service', 'workspace', 'server.mjs');
    const changeable: string[][] = [];
    const found = { files: () => Promise.resolve(['C:\\Git\\cmd\\git.exe']), pythonHomes: (dirs: readonly string[]) => Promise.resolve((changeable.push([...dirs]), ['C:\\Python313'])) };
    const prepared = await prepareServiceLaunch({ command: 'node', args: [script, '--flag', join(base, 'service', 'workspace')] }, policy, { platform: 'win32', log, windowsContainer: container, found });
    expect(prepared).toMatchObject({ ok: true, launch: { file: 'C:\\app\\waivebot-run.exe', args: ['C:\\data\\req.json'], contained: true, markers: { ready: 'waivebot-run:ab12cd34ef56:ready', failed: 'waivebot-run:ab12cd34ef56:' }, failureText: SERVICE_TEXTS.containerFailed } });
    expect(container.starts).toHaveLength(1);
    const start = container.starts[0] as ContainedStart;
    expect(start).toMatchObject({ owner: 'mcp-files', file: 'node', network: 'unrestricted', timeoutMs: 0, announceReady: true });
    expect(start.grants.workspaceRoot).toBe(join(base, 'service', 'workspace'));
    // As for a command: Python's folder is known to the container whatever the program is, and no Python of a bot's is used.
    expect(start.open).toEqual(['C:\\Python313']);
    expect(changeable).toEqual([expect.arrayContaining([join(base, 'service', 'workspace'), 'C:\\Bots\\other'])]);
    // A folder named as an argument is readable; an argument that names nothing on the disk is just an argument.
    expect(start.grants.readablePaths).toEqual([join(base, 'service', 'workspace')]);
    // The helper is started with its own small environment; the program's (private home, no secrets) is what the
    // container is asked to give the program.
    expect(prepared.ok && prepared.launch.env).toEqual(HELPER_ENV);
    expect(start.env['USERPROFILE']).toBe(join(base, 'service', 'scratch', 'home'));
  });

  it('a start the container cannot make is refused, never made outside it; only the owner’s own switch starts it plain', async () => {
    const policy = policyIn('service2', { botId: 'mcp-files' });
    const refusing = fakeContainer(WINDOWS_OK, () => ({ ok: false, reason: 'the bot’s folder cannot be opened to the container: it is on a network share' }));
    expect(await prepareServiceLaunch({ command: 'node', args: [] }, policy, { platform: 'win32', log, windowsContainer: refusing })).toEqual({ ok: false, message: SERVICE_TEXTS.containerFailed });
    const uncontained = await prepareServiceLaunch({ command: 'node', args: ['x'] }, policy, { platform: 'win32', log, windowsContainer: refusing, uncontained: true });
    expect(uncontained).toMatchObject({ ok: true, launch: { file: 'node', args: ['x'], contained: false } });
    expect(refusing.starts).toHaveLength(1);
    // No container in force on this PC: an ordinary program, and the page says so.
    expect(await prepareServiceLaunch({ command: 'node', args: [] }, policy, { platform: 'win32', log, windowsContainer: fakeContainer(WINDOWS_FAILED) })).toMatchObject({ ok: true, launch: { contained: false } });
    expect(await prepareServiceLaunch({ command: 'node', args: [] }, policy, { platform: 'win32', log, windowsContainer: null })).toMatchObject({ ok: true, launch: { contained: false } });
  });

  it('another program the app starts is wrapped the same way, or not at all where no container is in force', async () => {
    const folder = join(base, 'engine', 'work');
    mkdirSync(folder, { recursive: true });
    const start = { owner: 'engine-codex', file: 'C:\\tools\\codex.cmd', args: ['exec', 'do it'], folder, scratchDir: join(base, 'engine', 'scratch'), env: { PATH: 'C:\\Windows' }, network: true, timeoutMs: 60_000 };
    expect(await containProgram(start, { log, windowsContainer: null })).toBeNull();
    expect(await containProgram(start, { log, windowsContainer: fakeContainer(WINDOWS_FAILED) })).toBeNull();
    const container = fakeContainer(WINDOWS_OK, helperLaunch);
    const wrapped = await containProgram(start, { log, windowsContainer: container });
    expect(wrapped).toMatchObject({ ok: true, program: { file: 'C:\\app\\waivebot-run.exe', args: ['C:\\data\\req.json'] } });
    expect(container.starts[0]).toMatchObject({ owner: 'engine-codex', file: 'C:\\tools\\codex.cmd', args: ['exec', 'do it'], network: 'unrestricted', timeoutMs: 60_000, grants: { workspaceRoot: folder, writablePaths: [], readablePaths: [] } });
    if (wrapped === null || !wrapped.ok) throw new Error('expected a contained program');
    // The program gets a temp folder it can write to; everything else of its environment is as given. The helper
    // itself is started with its own.
    expect(container.starts[0]?.env['PATH']).toBe('C:\\Windows');
    expect(container.starts[0]?.env['TEMP']).toBe(join(base, 'engine', 'scratch', 'tmp'));
    expect(wrapped.program.env).toEqual(HELPER_ENV);
    expect(wrapped.program.failure({ exitCode: HELPER_EXIT_BASE + 6, stderr: 'waivebot-run:ab12cd34ef56:start: the program could not be started inside the container' })).toMatch(/^start: /);
    expect(wrapped.program.failure({ exitCode: 1, stderr: 'its own error' })).toBeNull();
    expect(await containProgram(start, { log, windowsContainer: fakeContainer(WINDOWS_OK, () => ({ ok: false, reason: 'no' })) })).toEqual({ ok: false, reason: 'no' });
  });
});

// ---------------------------------------------------------------------------
// The environment inside, the remembered check, and an answer that changes
// ---------------------------------------------------------------------------

describe('the environment of a contained program', () => {
  const HOST = { SystemRoot: 'C:\\Windows', SYSTEMDRIVE: 'C:', windir: 'C:\\Windows', ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)', ProgramData: 'C:\\ProgramData', USERNAME: 'sam', COMPUTERNAME: 'DESK', PROCESSOR_ARCHITECTURE: 'AMD64', NUMBER_OF_PROCESSORS: '8', OS: 'Windows_NT', PSModulePath: 'C:\\Program Files\\PowerShell\\7\\Modules', GITHUB_TOKEN: 'never', APPDATA: 'C:\\Users\\Sam\\AppData\\Roaming', EMPTY: '' };
  const GIVEN = { PATH: 'C:\\Windows', systemroot: 'D:\\Win', USERPROFILE: 'C:\\data\\scratch\\home', APPDATA: 'C:\\data\\scratch\\home\\AppData\\Roaming', PSMODULEPATH: 'C:\\Program Files\\PowerShell\\7\\Modules' };

  it('adds the facts about the PC a program expects, keeps what was given, and passes on nothing else of the host', () => {
    const env = containedEnv(GIVEN, HOST, { nodeKeepsLinks: false });
    expect(env).toMatchObject({ PATH: 'C:\\Windows', USERPROFILE: 'C:\\data\\scratch\\home', SystemDrive: 'C:', windir: 'C:\\Windows', ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)', ProgramData: 'C:\\ProgramData', USERNAME: 'sam', COMPUTERNAME: 'DESK', PROCESSOR_ARCHITECTURE: 'AMD64', NUMBER_OF_PROCESSORS: '8', OS: 'Windows_NT' });
    // What was given wins, whatever the case of its name, and is not said twice.
    expect(env['systemroot']).toBe('D:\\Win');
    expect(Object.keys(env).filter((name) => name.toUpperCase() === 'SYSTEMROOT')).toEqual(['systemroot']);
    // The private profile stays private; a secret of the host and a name that is not on the list do not come in.
    expect(env['APPDATA']).toBe('C:\\data\\scratch\\home\\AppData\\Roaming');
    expect(JSON.stringify(env)).not.toContain('never');
    expect(env['EMPTY']).toBeUndefined();
    expect(env['NODE_OPTIONS']).toBeUndefined();
  });

  it('never passes a list of PowerShell module folders on, from the host or from what was given', () => {
    const env = containedEnv(GIVEN, HOST, { nodeKeepsLinks: false });
    expect(Object.keys(env).filter((name) => name.toUpperCase() === 'PSMODULEPATH')).toEqual([]);
    expect(JSON.stringify(env)).not.toContain('PowerShell\\\\7\\\\Modules');
  });

  it('tells Node not to follow links where the folders above cannot be seen, keeping options that were given', () => {
    expect(containedEnv({}, {}, { nodeKeepsLinks: true })['NODE_OPTIONS']).toBe('--preserve-symlinks --preserve-symlinks-main');
    expect(containedEnv({ node_options: '--max-old-space-size=512 --preserve-symlinks' }, {}, { nodeKeepsLinks: true })).toEqual({ node_options: '--max-old-space-size=512 --preserve-symlinks --preserve-symlinks-main' });
    expect(containedEnv({ NODE_OPTIONS: '--max-old-space-size=512' }, {}, { nodeKeepsLinks: false })).toEqual({ NODE_OPTIONS: '--max-old-space-size=512' });
  });

  it('tells Git not to look for a repository above the folders it was given', () => {
    // The empty entry in front makes Git take the rest as written, so it is written the way Git writes: with "/".
    expect(gitStopsAbove(['C:\\Users\\Sam\\Documents\\waivebot\\Books'])).toBe(';C:/Users/Sam/Documents/waivebot');
    expect(gitStopsAbove(['C:\\Users\\Sam\\Books\\', 'D:\\Shop', 'c:\\users\\sam\\Other'])).toBe(';C:/Users/Sam;D:/');
    // A repository in a folder that was given is still found from a folder inside it.
    expect(gitStopsAbove(['D:\\Shop\\bot', 'D:\\Shop'])).toBe(';D:/');
    expect(containedEnv({ git_ceiling_directories: 'C:\\elsewhere' }, {}, { nodeKeepsLinks: false, given: ['D:\\Shop\\bot'] })).toEqual({ GIT_CEILING_DIRECTORIES: ';D:/Shop' });
    expect(containedEnv({}, {}, { nodeKeepsLinks: false })).toEqual({});
  });
});

describe('the check that is remembered between starts', () => {
  const IDENTITY: CheckIdentity = { helper: 'ab'.repeat(32), helperVersion: HELPER_VERSION, windows: '10.0.26100', arch: 'x64', appVersion: '0.1.0' };
  const SHELL = { name: 'pwsh', file: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', size: 290_000, modifiedMs: 1_760_000_000_000 };
  const OK: ContainerAnswer = { capabilities: capabilitiesFromSelfTest(facts()), shell: SHELL, aboveVisible: false, desk: 'own' };
  const FAILED: ContainerAnswer = { capabilities: capabilitiesFromSelfTest(facts({ shell: null, shellsTried: ['pwsh', 'powershell'] })), shell: null, aboveVisible: false, desk: 'own' };
  const there = (): { size: number; modifiedMs: number } => ({ size: SHELL.size, modifiedMs: SHELL.modifiedMs });

  it('is used when the helper, Windows, the app and the shell are what they were', () => {
    const text = rememberedText(IDENTITY, OK, '2026-12-07T08:00:00.000Z');
    expect(parseRemembered(text, IDENTITY, there)).toEqual({ ...OK, checkedAt: '2026-12-07T08:00:00.000Z' });
    // A result that says "not used" is remembered too, with no shell to look for.
    expect(parseRemembered(rememberedText(IDENTITY, FAILED, 'x'), IDENTITY, () => null)).toEqual({ ...FAILED, checkedAt: 'x' });
    expect(parseRemembered(rememberedText(IDENTITY, { ...OK, aboveVisible: true }, 'x'), IDENTITY, there)?.aboveVisible).toBe(true);
  });

  it('is not used once anything it rests on is different', () => {
    const text = rememberedText(IDENTITY, OK, 'x');
    for (const change of [{ helper: 'cd'.repeat(32) }, { helperVersion: 'waivebot-run 9' }, { windows: '10.0.26200' }, { arch: 'arm64' }, { appVersion: '0.1.1' }]) {
      expect(parseRemembered(text, { ...IDENTITY, ...change }, there), JSON.stringify(change)).toBeNull();
    }
    // The shell was removed, or replaced by another file under the same name.
    expect(parseRemembered(text, IDENTITY, () => null)).toBeNull();
    expect(parseRemembered(text, IDENTITY, () => ({ size: SHELL.size + 1, modifiedMs: SHELL.modifiedMs }))).toBeNull();
    expect(parseRemembered(text, IDENTITY, () => ({ size: SHELL.size, modifiedMs: SHELL.modifiedMs + 1000 }))).toBeNull();
  });

  it('is not used when the file is not what the app writes', () => {
    const record = JSON.parse(rememberedText(IDENTITY, OK, 'x')) as Record<string, unknown>;
    const bad: unknown[] = [
      '',
      'not json',
      '[]',
      { ...record, version: 2 },
      { ...record, identity: null },
      { ...record, capabilities: { ...OK.capabilities, kind: 'linux-namespaces' } },
      { ...record, capabilities: { ...OK.capabilities, available: 'yes' } },
      // The container claimed without the shell that ran in it, or without having been measured.
      { ...record, shell: null },
      { ...record, capabilities: { ...OK.capabilities, verifiedHere: false } },
      { ...record, capabilities: { ...FAILED.capabilities, verifiedHere: true }, shell: null },
      // Answers that are only ever given for a moment are never what was written down.
      { ...record, capabilities: { ...CONTAINER_CHECKING } },
      { ...record, capabilities: { ...FAILED.capabilities, fallbackReason: 'x' }, shell: null },
      { ...record, shell: { name: 'pwsh', file: 7 } },
      { ...record, desk: undefined },
      { ...record, desk: 'somewhere' },
      // What is started on the person's desktop stays there, also when the check then finds that it need not have been.
      { ...record, desk: 'person' },
    ];
    for (const entry of bad) expect(parseRemembered(typeof entry === 'string' ? entry : JSON.stringify(entry), IDENTITY, there), JSON.stringify(entry).slice(0, 120)).toBeNull();
  });

  it('two results are the same only when every claim, the note, the shell and what Node is told agree', () => {
    expect(sameAnswer(OK, { ...OK, capabilities: { ...OK.capabilities }, shell: { ...SHELL, file: SHELL.file.toUpperCase(), size: 1 } })).toBe(true);
    expect(sameAnswer(OK, FAILED)).toBe(false);
    expect(sameAnswer(OK, { ...OK, shell: { ...SHELL, name: 'powershell', file: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' } })).toBe(false);
    expect(sameAnswer(OK, { ...OK, aboveVisible: true })).toBe(false);
    expect(sameAnswer(OK, { ...OK, desk: 'person' })).toBe(false);
    expect(sameAnswer(OK, { ...OK, capabilities: { ...OK.capabilities, screenClosed: false } })).toBe(false);
    expect(sameAnswer(OK, { ...OK, capabilities: { ...OK.capabilities, networkOff: false } })).toBe(false);
  });

  // The container itself, with a "helper" that is a file nothing can start: the check of this start then ends
  // with "not used", on any system, which is all these two tests need from it.
  const containerIn = (name: string, over: { trustRemembered?: boolean } = {}) => {
    const dir = join(base, name);
    mkdirSync(join(dir, 'data'), { recursive: true });
    const helperPath = join(dir, 'waivebot-run.exe');
    writeFileSync(helperPath, 'not a program');
    const rememberedFile = join(dir, 'shared', 'check.json');
    const logged: string[] = [];
    const make = () =>
      createWindowsContainer({ helperPath, dataDir: join(dir, 'data'), homeDir: join(dir, 'home'), env: { SystemRoot: 'C:\\Windows' }, appVersion: '0.1.0', windowsBuild: '10.0.26100', rememberedFile, ...over, log: (message) => void logged.push(message) }, []);
    return { dir, helperPath, rememberedFile, logged, make };
  };
  it('a check that takes too long is no "there is no container": commands ask, and what nobody is asked about waits', async () => {
    const rig = containerIn('late');
    // The look for a shell does not end, as while main has not said which folders are the bots'.
    const container = createWindowsContainer({ helperPath: rig.helperPath, dataDir: join(rig.dir, 'data'), homeDir: join(rig.dir, 'home'), env: { SystemRoot: 'C:\\Windows' }, log: (message) => void rig.logged.push(message) }, [() => new Promise(() => undefined)]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let answer: Awaited<ReturnType<WindowsContainer['probe']>> | undefined;
      void container.probe().then((now) => (answer = now));
      while (answer === undefined) {
        await vi.advanceTimersByTimeAsync(CHECK_WAIT_MS);
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(answer).toBe(CONTAINER_LATE);
      expect(answer).toMatchObject({ available: false, note: CONTAINER_NOTES.slow });
    } finally {
      vi.useRealTimers();
    }
    expect(await prepareServiceLaunch({ command: 'node', args: [] }, policyIn('late-add-on'), { platform: 'win32', log: () => undefined, windowsContainer: container })).toEqual({ ok: false, message: SERVICE_TEXTS.notYet });
  });

  // The stand-in is a shell script, which Windows cannot start; there the real helper is asked (winContainerReal.test.ts).
  describe.runIf(process.platform !== 'win32')('taking rights off the disk again', () => {
    const [shop, books] = ['D:\\Shop', 'D:\\Books'];
    /** A container on a made-up disk with two further folders, and a helper that writes down what it is asked. */
    const tidyRig = (name: string) => {
      const rig = containerIn(name);
      const [asked, broken, hold] = [join(rig.dir, 'asked.txt'), join(rig.dir, 'broken'), join(rig.dir, 'hold')];
      writeFileSync(rig.helperPath, `#!/bin/sh\n[ "$1" = "--revoke" ] || exit 0\n[ -e '${broken}' ] && exit 9\ncat "$2" >> '${asked}'\necho >> '${asked}'\nwhile [ -e '${hold}' ]; do sleep 0.02; done\nexit 0\n`, { mode: 0o755 });
      chmodSync(rig.helperPath, 0o755);
      const shell = 'C:\\Windows\\System32\\cmd.exe';
      const there = ['C:\\', 'D:\\', WORKSPACE, SCRATCH, shop, books];
      const look: DiskLookup = { isDir: (path) => disk(there).isDir(path), exists: (path) => disk(there, [shell]).exists(path), real: (path) => path };
      const make = () => createWindowsContainer({ helperPath: rig.helperPath, dataDir: join(rig.dir, 'data'), homeDir: 'C:\\Users\\Sam', env: { SystemRoot: 'C:\\Windows' }, disk: look, log: (message) => void rig.logged.push(message) }, []);
      const registry = join(rig.dir, 'data', 'win-container', 'grants.json');
      return {
        ...rig,
        there,
        broken,
        hold,
        make,
        /** The further folders of every container in the record: `may change | may read`. */
        left: (): string[] => (existsSync(registry) ? Object.values(parseRegistry(readFileSync(registry, 'utf8')).containers).map((record) => `${record.owner}: ${record.more?.write.join(',') ?? '?'} | ${record.more?.read.join(',') ?? '?'}`).sort() : []),
        asked: (): { container: string; paths: string[] }[] => (existsSync(asked) ? readFileSync(asked, 'utf8').split('\n').filter((line) => line !== '').map((line) => JSON.parse(line) as { container: string; paths: string[] }) : []),
        start: async (container: WindowsContainer, rules: Partial<GrantInput> = {}, owner = 'a', signal?: AbortSignal) => {
          const launch = await container.prepare({ owner, file: shell, args: [], cwd: WORKSPACE, env: {}, grants: grants(rules), network: 'off', timeoutMs: 1000, ...(signal !== undefined ? { signal } : {}) }, []);
          if (!launch.ok) throw new Error(launch.reason);
          return launch;
        },
      };
    };
    const rules = (over: Partial<GrantInput> = {}) => new Map([['a', grants(over)]]);
    /** What `reconcile` is given: how to ask what holds. */
    const by = (bots: ReadonlyMap<string, GrantInput>, owners: string[] = ['a']) => (): Promise<CurrentRules> => Promise.resolve({ owners: new Set(owners), bots });

    it('a folder that was taken from the bot while the app was closed: its rights go at the next start, and again and again until they are gone', async () => {
      const rig = tidyRig('closed');
      const launch = await rig.start(rig.make(), { writablePaths: [shop] });
      await launch.dispose();
      expect(rig.left()).toEqual([`a: ${shop} | `]);
      // The next start of the app, with the same settings: nothing to do.
      await rig.make().reconcile(by(rules({ writablePaths: [shop] })), { unused: true });
      expect(rig.asked()).toEqual([]);
      // Taken away. The helper cannot do it this time, nor the next.
      writeFileSync(rig.broken, '');
      for (let start = 0; start < 2; start += 1) await rig.make().reconcile(by(rules()));
      expect(rig.left()).toEqual([`a: ${shop} | `]);
      rmSync(rig.broken);
      await rig.make().reconcile(by(rules()));
      expect(rig.asked()).toMatchObject([{ container: launch.container, paths: [WORKSPACE, SCRATCH, shop] }]);
      expect(rig.left()).toEqual([]);
    });

    it('the folders a bot can change are known: of the bots of now, further folders included, and of every container in the record', async () => {
      const rig = tidyRig('all-folders');
      const container = rig.make();
      expect(await container.botFolders()).toEqual([]);
      await (await rig.start(container, { writablePaths: [shop] })).dispose();
      expect(await rig.make().botFolders()).toEqual([WORKSPACE, shop]);
      const other = { ...grants({ writablePaths: ['D:\\Other'] }), workspaceRoot: 'C:\\Bots\\b', scratchDir: 'C:\\Bots\\b-scratch' };
      await container.reconcile(by(new Map([['a', grants({ writablePaths: [shop] })], ['b', other]]), ['a', 'b']));
      expect(await container.botFolders()).toEqual([WORKSPACE, shop, SCRATCH, 'C:\\Bots\\b', 'C:\\Bots\\b-scratch', 'D:\\Other']);
    });

    it('a folder on a disk that is not connected stays in the record, so that its rights go when it is back', async () => {
      const rig = tidyRig('unplugged');
      await (await rig.start(rig.make(), { writablePaths: [shop] })).dispose();
      rig.there.splice(0, rig.there.length, ...rig.there.filter((path) => !path.startsWith('D:')));
      await rig.make().reconcile(by(rules()));
      expect(rig.left()).toEqual([`a: ${shop} | `]);
      rig.there.push('D:\\', shop);
      await rig.make().reconcile(by(rules()));
      expect(rig.left()).toEqual([]);
    });

    it('a folder that became another bot’s own: the next command goes by another name, and the earlier rights are taken off', async () => {
      const rig = tidyRig('anothers');
      const container = rig.make();
      const before = await rig.start(container, { writablePaths: [shop] });
      await before.dispose();
      const denied = { writablePaths: [shop], deniedPaths: [shop] };
      const after = await rig.start(container, denied);
      expect(after.container).not.toBe(before.container);
      await container.reconcile(by(rules(denied)));
      expect(rig.asked().map((one) => one.container)).toEqual([before.container]);
      expect(rig.left()).toEqual(['a:  | ']);
      await after.dispose();
      expect(rig.asked()).toHaveLength(1);
    });

    it('a container with less than the bot has now goes only when that is asked for and nothing runs in it', async () => {
      const rig = tidyRig('unused');
      const container = rig.make();
      const running = await rig.start(container);
      const now = rules({ writablePaths: [shop] });
      await container.reconcile(by(now));
      await container.reconcile(by(now), { unused: true });
      expect(rig.asked()).toEqual([]);
      await running.dispose();
      await container.reconcile(by(now));
      expect(rig.asked()).toEqual([]);
      await container.reconcile(by(now), { unused: true });
      expect(rig.asked()).toMatchObject([{ container: running.container }]);
      expect(rig.left()).toEqual([]);
    });

    /** What holds, and can change while the clean-up is at work. */
    const changing = (first: ReadonlyMap<string, GrantInput>) => {
      const state = {
        bots: first,
        asked: 0,
        ask: (): Promise<CurrentRules> => {
          state.asked += 1;
          return Promise.resolve({ owners: new Set(['a', 'b']), bots: state.bots });
        },
      };
      return state;
    };

    it('rights are taken from under a running command at once, and once more when it has ended: it may have been given some meanwhile', async () => {
      const rig = tidyRig('running');
      const container = rig.make();
      const [first, second] = [await rig.start(container, { writablePaths: [shop] }), await rig.start(container, { writablePaths: [shop] })];
      await container.reconcile(by(rules()));
      expect(rig.asked()).toHaveLength(1);
      expect(rig.left()).toEqual([`a: ${shop} | `]);
      await first.dispose();
      await first.dispose();
      await container.reconcile(by(rules()));
      expect(rig.asked()).toHaveLength(2);
      await second.dispose();
      await expect.poll(rig.left).toEqual([]);
      expect(rig.asked().map((one) => one.container)).toEqual([first.container, first.container, first.container]);
    });

    it('a folder that was taken away and given back: the commands that may use it again keep their rights, however they overlap', async () => {
      const rig = tidyRig('given-back');
      const container = rig.make();
      const holds = changing(rules());
      const running = await rig.start(container, { writablePaths: [shop] });
      await container.reconcile(holds.ask);
      expect(rig.asked()).toHaveLength(1);
      holds.bots = rules({ writablePaths: [shop] });
      await container.reconcile(holds.ask);
      let last = running;
      for (let turn = 0; turn < 3; turn += 1) {
        const next = await rig.start(container, { writablePaths: [shop] });
        await last.dispose();
        last = next;
      }
      await last.dispose();
      // Nothing to look at when such a command ends: main is not asked each time.
      const before = holds.asked;
      await (await rig.start(container, { writablePaths: [shop] })).dispose();
      expect(holds.asked).toBe(before);
      await container.reconcile(holds.ask);
      expect(rig.asked()).toHaveLength(1);
      expect(rig.left()).toEqual([`a: ${shop} | `]);
    });

    it('a turn that began with the folder cannot open it again: its next command is not started, and says why', async () => {
      const rig = tidyRig('old-turn');
      const container = rig.make();
      const holds = changing(rules({ writablePaths: [shop] }));
      await container.reconcile(holds.ask);
      await (await rig.start(container, { writablePaths: [shop] })).dispose();
      holds.bots = rules();
      await container.reconcile(holds.ask);
      expect(rig.left()).toEqual([]);
      await expect(rig.start(container, { writablePaths: [shop] })).rejects.toThrow(NOT_PREPARED.rulesChanged);
      await expect(rig.start(container, { readablePaths: [shop] })).rejects.toThrow(NOT_PREPARED.rulesChanged);
      expect(rig.left()).toEqual([]);
      // Less than the bot has, as for a task held to what its lead may use, is no more than it has.
      holds.bots = rules({ writablePaths: [shop] });
      await (await rig.start(container)).dispose();
      // Given back, and the app has not told the container yet: it asks before it says no.
      const back = await rig.start(container, { writablePaths: [shop] });
      await back.dispose();
      expect(rig.left()).toEqual(['a:  | ', `a: ${shop} | `]);
    });

    it('each container is judged by what holds when its turn comes, not by what held when the clean-up began', async () => {
      const rig = tidyRig('changed-meanwhile');
      const container = rig.make();
      // Two that should go, by the rules of now; the helper is slow with the first.
      for (const over of [{ writablePaths: [books] }, { writablePaths: [shop] }]) await (await rig.start(container, over)).dispose();
      const holds = changing(rules());
      writeFileSync(rig.hold, '');
      const tidying = container.reconcile(holds.ask);
      await expect.poll(rig.asked).toHaveLength(1);
      holds.bots = rules({ writablePaths: [shop] });
      rmSync(rig.hold);
      await tidying;
      expect(rig.asked().map((one) => one.paths.at(-1))).toEqual([books]);
      expect(rig.left()).toEqual([`a: ${shop} | `]);
    });

    it('an answer about what holds that comes late does not replace a newer one', async () => {
      const rig = tidyRig('late-answer');
      const container = rig.make();
      let answer: (rules: CurrentRules) => void = () => undefined;
      const slow = container.reconcile(() => new Promise<CurrentRules>((resolve) => (answer = resolve)));
      await container.reconcile(by(rules()));
      answer({ owners: new Set(['a']), bots: rules({ writablePaths: [shop] }) });
      await expect.poll(() => container.prepare({ owner: 'a', file: 'C:\\Windows\\System32\\cmd.exe', args: [], cwd: WORKSPACE, env: {}, grants: grants({ writablePaths: [shop] }), network: 'off', timeoutMs: 1000 }, [])).toMatchObject({ ok: false });
      answer({ owners: new Set(['a']), bots: rules() });
      await slow;
    });

    it('a container nobody used when the clean-up began, and in which a command runs by the time its turn comes, is left alone', async () => {
      const rig = tidyRig('no-longer-idle');
      const container = rig.make();
      await (await rig.start(container, { writablePaths: [books] })).dispose();
      await (await rig.start(container)).dispose();
      const holds = changing(rules({ writablePaths: [shop] }));
      writeFileSync(rig.hold, '');
      const tidying = container.reconcile(holds.ask, { unused: true });
      await expect.poll(rig.asked).toHaveLength(1);
      // The one that is open to too much has its turn first. In the other one something is started now.
      expect(rig.asked()[0]?.paths).toContain(books);
      const running = await rig.start(container);
      rmSync(rig.hold);
      await tidying;
      expect(rig.asked()).toHaveLength(1);
      await running.dispose();
      expect(rig.left()).toEqual(['a:  | ']);
    });

    it('what a start wrote into the record while another container had its turn is taken off as well', async () => {
      const rig = tidyRig('late-entry');
      const container = rig.make();
      const tool = 'D:\\Tool';
      rig.there.push(tool);
      await (await rig.start(container, { writablePaths: [books] })).dispose();
      await (await rig.start(container, { writablePaths: [shop] })).dispose();
      const holds = changing(rules({ writablePaths: [shop] }));
      writeFileSync(rig.hold, '');
      const tidying = container.reconcile(holds.ask);
      await expect.poll(rig.asked).toHaveLength(1);
      // One more start with a folder of a tool, and then the owner takes the shop's folder away too.
      await (await rig.start(container, { writablePaths: [shop], toolDirs: [tool] })).dispose();
      holds.bots = rules();
      const again = container.reconcile(holds.ask);
      rmSync(rig.hold);
      await Promise.all([tidying, again]);
      expect(rig.asked().at(-1)?.paths).toEqual([WORKSPACE, SCRATCH, shop, tool]);
      expect(rig.left()).toEqual([]);
    });

    it('a start by a name whose rights are just being taken away waits for the end of it, or until Stop, and stays in the record', async () => {
      const rig = tidyRig('flip');
      const container = rig.make();
      await (await rig.start(container, { writablePaths: [shop] })).dispose();
      const holds = changing(rules());
      writeFileSync(rig.hold, '');
      const tidying = container.reconcile(holds.ask);
      await expect.poll(rig.asked).toHaveLength(1);
      // The owner gives the folder back while the helper is still at it.
      holds.bots = rules({ writablePaths: [shop] });
      let started = false;
      const again = rig.start(container, { writablePaths: [shop] }).then((launch) => {
        started = true;
        return launch;
      });
      const stop = new AbortController();
      const stopped = rig.start(container, { writablePaths: [shop] }, 'a', stop.signal);
      const gone = AbortSignal.abort();
      await expect(rig.start(container, { writablePaths: [shop] }, 'a', gone)).rejects.toThrow(NOT_PREPARED.stopped);
      // Another set of folders is another container, and does not wait.
      await (await rig.start(container)).dispose();
      expect(started).toBe(false);
      stop.abort();
      await expect(stopped).rejects.toThrow(NOT_PREPARED.stopped);
      expect(started).toBe(false);
      rmSync(rig.hold);
      await tidying;
      await (await again).dispose();
      expect(rig.left()).toEqual(['a:  | ', `a: ${shop} | `]);
    });

    it('no answer about a bot is no permission: what was known before holds for its next start', async () => {
      const rig = tidyRig('no-answer');
      const container = rig.make();
      const holds = changing(rules({ writablePaths: [shop] }));
      let silent = false;
      const ask = (): Promise<CurrentRules> => (silent ? Promise.reject(new Error('no answer')) : holds.ask());
      await container.reconcile(ask);
      const running = await rig.start(container, { writablePaths: [shop] });
      holds.bots = rules();
      await container.reconcile(ask);
      expect(rig.asked()).toHaveLength(1);
      // Main says nothing about this bot, or nothing at all.
      holds.bots = new Map();
      await expect(rig.start(container, { writablePaths: [shop] })).rejects.toThrow(NOT_PREPARED.rulesChanged);
      await (await rig.start(container)).dispose();
      await container.reconcile(ask);
      silent = true;
      await expect(container.reconcile(ask)).rejects.toThrow('no answer');
      await expect(rig.start(container, { writablePaths: [shop] })).rejects.toThrow(NOT_PREPARED.rulesChanged);
      // Nothing is taken away on what was known before: that has to be asked for.
      expect(rig.asked()).toHaveLength(1);
      await container.reconcile(by(rules()));
      await running.dispose();
      await expect.poll(rig.left).toEqual(['a:  | ']);
    });

    it('a further folder that is missing for a moment takes nothing from a running command', async () => {
      const rig = tidyRig('missing');
      const container = rig.make();
      const running = await rig.start(container, { writablePaths: [shop], readablePaths: [books] });
      // Neither is on the disk now, so neither is in the rules.
      rig.there.splice(rig.there.indexOf(shop), 1);
      rig.there.splice(rig.there.indexOf(books), 1);
      await container.reconcile(by(rules()), { unused: true });
      expect(rig.asked()).toEqual([]);
      // One of them is back, and the bot may not use it any more.
      rig.there.push(shop);
      await container.reconcile(by(rules()));
      expect(rig.asked()).toHaveLength(1);
      await running.dispose();
    });

    it('a start that waited looks again: the folder may have been taken away a second time', async () => {
      const rig = tidyRig('twice');
      const container = rig.make();
      const holds = changing(rules({ writablePaths: [shop] }));
      await container.reconcile(holds.ask);
      await (await rig.start(container, { writablePaths: [shop] })).dispose();
      holds.bots = rules();
      writeFileSync(rig.hold, '');
      const first = container.reconcile(holds.ask);
      await expect.poll(rig.asked).toHaveLength(1);
      holds.bots = rules({ writablePaths: [shop] });
      const second = container.reconcile(holds.ask);
      const waits = rig.start(container, { writablePaths: [shop] });
      waits.catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 20));
      holds.bots = rules();
      const third = container.reconcile(holds.ask);
      rmSync(rig.hold);
      await expect(waits).rejects.toThrow(NOT_PREPARED.rulesChanged);
      await Promise.all([first, second, third]);
      expect(rig.left()).toEqual([]);
    });

    it('Stop ends a start that is asking what holds', async () => {
      const rig = tidyRig('stop-asking');
      const container = rig.make();
      const holds = changing(rules());
      let quiet = false;
      await container.reconcile(() => (quiet ? new Promise(() => undefined) : holds.ask()));
      quiet = true;
      const stop = new AbortController();
      const start = rig.start(container, { writablePaths: [shop] }, 'a', stop.signal);
      stop.abort();
      await expect(start).rejects.toThrow(NOT_PREPARED.stopped);
    });

    it('many changes while a clean-up is at work are one more clean-up, by what holds then', async () => {
      const rig = tidyRig('many');
      const container = rig.make();
      const holds = changing(rules({ writablePaths: [shop] }));
      for (const over of [{ writablePaths: [books] }, {}, { writablePaths: [shop] }]) await (await rig.start(container, over)).dispose();
      writeFileSync(rig.hold, '');
      const all = [container.reconcile(holds.ask)];
      await expect.poll(rig.asked).toHaveLength(1);
      for (let change = 0; change < 5; change += 1) all.push(container.reconcile(holds.ask, { unused: change === 2 }));
      await new Promise((resolve) => setTimeout(resolve, 20));
      const before = holds.asked;
      rmSync(rig.hold);
      await Promise.all(all);
      // The first one's look at each container, and the second one's.
      expect(holds.asked - before).toBeLessThanOrEqual(3);
      expect(rig.asked()).toHaveLength(2);
      expect(rig.left()).toEqual([`a: ${shop} | `]);
    });

    it('at a start those of an earlier version go, whoever they were for', async () => {
      const rig = tidyRig('earlier');
      let data: GrantRegistryData = { version: 1, containers: {} };
      for (const owner of ['a', 'engine-codex']) data = recordGrants(data, `waivebot.${owner}`, owner, WORKSPACE, [WORKSPACE]);
      mkdirSync(join(rig.dir, 'data', 'win-container'), { recursive: true });
      writeFileSync(join(rig.dir, 'data', 'win-container', 'grants.json'), JSON.stringify(data));
      await rig.make().reconcile(by(new Map(), ['a', 'engine-codex']));
      expect(rig.asked().map((one) => one.container)).toEqual(['waivebot.a', 'waivebot.engine-codex']);
      expect(rig.left()).toEqual([]);
    });
  });

  it('a remembered "no container" lets nothing start without one before this start’s own check has said so too; commands, which ask, use it at once', { timeout: 60_000 }, async () => {
    // A helper every system can start: Windows refuses a file that is no program at once, and the check would be over.
    const rig = { ...containerIn('remembered-no'), helperPath: process.execPath };
    mkdirSync(join(rig.dir, 'shared'), { recursive: true });
    writeFileSync(rig.rememberedFile, rememberedText(identityOf(rig), FAILED, '2026-12-07T08:00:00.000Z'));
    // The check of this start waits for its look for a shell, until the test lets it go on.
    let goOn: () => void = () => undefined;
    const held = new Promise<null>((resolve) => (goOn = () => resolve(null)));
    const make = (trustRemembered?: true, helperPath = rig.helperPath) =>
      createWindowsContainer({ helperPath, dataDir: join(rig.dir, 'data'), homeDir: join(rig.dir, 'home'), env: { SystemRoot: 'C:\\Windows' }, appVersion: '0.1.0', windowsBuild: '10.0.26100', rememberedFile: rig.rememberedFile, ...(trustRemembered ? { trustRemembered } : {}), log: (message) => void rig.logged.push(message) }, [() => held]);
    const container = make();
    const addOn = () => prepareServiceLaunch({ command: 'node', args: [] }, policyIn('remembered-no-add-on'), { platform: 'win32', log, windowsContainer: container });
    const coding = () => containProgram({ owner: 'engine-codex', file: 'codex', args: [], folder: rig.dir, scratchDir: join(rig.dir, 'work'), env: {}, network: true, timeoutMs: 1000 }, { log, windowsContainer: container });
    expect(await container.probe()).toEqual(FAILED.capabilities);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const answers: unknown[] = [];
      for (const start of [addOn, coding]) void start().then((answer) => answers.push(answer));
      while (answers.length < 2) {
        await vi.advanceTimersByTimeAsync(CHECK_WAIT_MS);
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(answers).toContainEqual({ ok: false, message: SERVICE_TEXTS.notYet });
      expect(answers).toContainEqual(expect.objectContaining({ ok: false, later: true }));
    } finally {
      vi.useRealTimers();
    }
    // Commands did not wait for any of that.
    expect(await container.probe()).toEqual(FAILED.capabilities);
    // The check ends, and there really is no container here: both start as they always did on such a computer.
    goOn();
    expect(await container.checked()).toMatchObject({ available: false });
    expect(await addOn()).toMatchObject({ ok: true, launch: { file: 'node', contained: false } });
    expect(await coding()).toBeNull();
    // The tests' shared result is believed as it stands, and so is a missing helper: there is nothing left to wait for.
    expect(await make(true).decided()).toEqual(FAILED.capabilities);
    expect(await make(undefined, join(rig.dir, 'not-there.exe')).decided()).toMatchObject({ available: false, note: CONTAINER_NOTES.noHelper });
  });

  it('a helper that cannot even be started is no "there is no container" where the container has worked', { timeout: 60_000 }, async () => {
    const rig = containerIn('not-started');
    await rememberOk(rig);
    const container = rig.make();
    expect(await container.checked()).toMatchObject({ available: false });
    expect(await container.decided()).toBe(CONTAINER_UNPROVEN);
    expect(await prepareServiceLaunch({ command: 'node', args: [] }, policyIn('not-started-add-on'), { platform: 'win32', log, windowsContainer: container })).toEqual({ ok: false, message: SERVICE_TEXTS.containerFailed });
    expect(await containProgram({ owner: 'engine-codex', file: 'codex', args: [], folder: rig.dir, scratchDir: join(rig.dir, 'work'), env: {}, network: true, timeoutMs: 1000 }, { log, windowsContainer: container })).toMatchObject({ ok: false });
  });

  // The "helper" is a script, which Windows cannot start.
  describe.skipIf(process.platform === 'win32')('a check that settled nothing, where the container has worked', () => {
    /** A helper that says what the test tells it to, and counts how often it was asked. Nothing at all: as when a virus scanner holds it back. */
    const scripted = async (name: string, over: { desk?: ContainerAnswer['desk']; version?: string } = {}) => {
      const rig = containerIn(name);
      const [said, tried] = [join(rig.dir, 'said'), join(rig.dir, 'tried.txt')];
      const says = (text: string, desks: readonly string[] = ['own', 'person']): void => {
        for (const desk of desks) writeFileSync(`${said}-${desk}`, text);
      };
      says('');
      writeFileSync(tried, '');
      // Whatever else it is asked to start "runs" and leaves nothing behind: a shell that fails in the container.
      writeFileSync(rig.helperPath, `#!/bin/sh\n[ "$1" = "--selftest" ] || exit 0\necho x >> '${tried}'\ncase "$*" in *"--desk person"*) cat '${said}-person';; *) cat '${said}-own';; esac\n`, { mode: 0o755 });
      chmodSync(rig.helperPath, 0o755);
      await rememberOk(rig, over.desk);
      if (over.version !== undefined) writeFileSync(rig.rememberedFile, readFileSync(rig.rememberedFile, 'utf8').replace('"0.1.0"', `"${over.version}"`));
      const starts = (container: WindowsContainer) => ({
        addOn: () => prepareServiceLaunch({ command: 'node', args: [] }, policyIn(`${name}-add-on`), { platform: 'win32', log, windowsContainer: container }),
        coding: () => containProgram({ owner: 'engine-codex', file: 'codex', args: [], folder: rig.dir, scratchDir: join(rig.dir, 'work'), env: {}, network: true, timeoutMs: 1000 }, { log, windowsContainer: container }),
      });
      const make = (shell: ShellCandidate | null | 'cut' = { name: 'pwsh', file: rig.helperPath, argsFor: () => [] }) =>
        createWindowsContainer({ helperPath: rig.helperPath, dataDir: join(rig.dir, 'data'), homeDir: join(rig.dir, 'home'), env: { SystemRoot: 'C:\\Windows' }, appVersion: '0.1.0', windowsBuild: '10.0.26100', rememberedFile: rig.rememberedFile, log: (message) => void rig.logged.push(message) }, [() => Promise.resolve(shell)]);
      return { ...rig, make, starts, says, times: () => readFileSync(tried, 'utf8').split('\n').length - 1 };
    };
    const HELD_BACK = { ok: false, message: SERVICE_TEXTS.containerFailed };
    const LEAKS = without('read-canary', 'selftest:read-canary:fail:read 12 characters\n');
    /** Every proof holds. The two processes are not there, as after the helper was ended. */
    const HOLDS = `${ALL_PASS}selftest:pids:99999998:99999999\n`;

    let later = 0;
    beforeEach(() => {
      later = 0;
      const real = performance.now.bind(performance);
      vi.spyOn(performance, 'now').mockImplementation(() => real() + later);
    });
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('is no "there is no container": nothing starts without it, the owner is told of the switch, and the check is made again, each time after a longer wait', { timeout: 60_000 }, async () => {
      const rig = await scripted('held-back');
      const before = readFileSync(rig.rememberedFile, 'utf8');
      const container = rig.make();
      const { addOn, coding } = rig.starts(container);
      expect(await container.checked()).toMatchObject({ available: false });
      const first = rig.times();
      expect(first).toBeGreaterThan(0);
      expect(await addOn()).toEqual(HELD_BACK);
      const refused = await coding();
      expect(refused).toMatchObject({ ok: false });
      expect(refused).not.toHaveProperty('later');
      // Not made again at every question, and by all who ask at once only one time.
      expect(rig.times()).toBe(first);
      later += CHECK_AGAIN_MS + 1000;
      expect(await Promise.all([addOn(), addOn(), addOn(), coding()])).toEqual([HELD_BACK, HELD_BACK, HELD_BACK, expect.objectContaining({ ok: false })]);
      expect(rig.times()).toBe(first + 1);
      later += CHECK_AGAIN_MS + 1000;
      expect(await addOn()).toEqual(HELD_BACK);
      expect(rig.times()).toBe(first + 1);
      expect(readFileSync(rig.rememberedFile, 'utf8')).toBe(before);
      // Now the helper answers, and what it measured is that the container does not hold here.
      rig.says(LEAKS);
      later += CHECK_AGAIN_MS;
      expect(await addOn()).toMatchObject({ ok: true, launch: { contained: false } });
      expect(await coding()).toBeNull();
      expect(workedOnce(readFileSync(rig.rememberedFile, 'utf8'))).toBe(false);
    });

    it('nor where all its proofs hold and no PowerShell could be tried, or where it worked on the person’s desktop alone and that check was cut off', { timeout: 60_000 }, async () => {
      const noShell = await scripted('no-shell-tried');
      noShell.says(HOLDS);
      const person = await scripted('person-cut-off', { desk: 'person' });
      person.says(LEAKS, ['own']);
      for (const [rig, container] of [[noShell, noShell.make('cut')], [noShell, noShell.make(null)], [person, person.make()]] as const) {
        expect(await container.checked()).toMatchObject({ available: false });
        expect(await rig.starts(container).addOn()).toEqual(HELD_BACK);
        expect(workedOnce(readFileSync(rig.rememberedFile, 'utf8'))).toBe(true);
      }
    });

    it.each([
      ['the helper was ended after its first line', '', {}, `selftest:helper:pass:${HELPER_VERSION}\n`],
      ['the copy inside was ended half-way through', '', {}, `selftest:helper:pass:${HELPER_VERSION}\nselftest:child-exit:fail:exit code 5\nselftest:write-inside-seen:fail:the file is not there\nselftest:write-outside-absent:pass\n`],
      ['it did not get to what stopping leaves running', '', {}, ALL_PASS],
      ['the app is a new version since', '', { version: '0.0.9' }, ''],
      ['the container worked on the desktop of the person at the computer', '', { desk: 'person' as const }, ''],
      ['the helper is there and cannot be read', 'unreadable', {}, ''],
    ])('also where %s', { timeout: 60_000 }, async (why, how, over, said) => {
      const rig = await scripted(`held-back-${String(why.length)}-${String(said.length)}`, over);
      rig.says(said);
      if (how === 'unreadable') {
        rmSync(rig.helperPath);
        mkdirSync(rig.helperPath);
      }
      // The next start of the app knows it too.
      for (const container of [rig.make(), rig.make()]) {
        expect(await container.checked()).toMatchObject({ available: false });
        expect(await rig.starts(container).addOn()).toEqual(HELD_BACK);
        expect(await rig.starts(container).coding()).toMatchObject({ ok: false });
        expect(workedOnce(readFileSync(rig.rememberedFile, 'utf8'))).toBe(true);
      }
    });
  });

  it('what settles the question: each proof has its line, and one failed or the rest came to its end too', () => {
    const settled = (over: Partial<SelfTestFacts>, stdout?: string): boolean => {
      const found = facts(over, stdout);
      return settles(found, capabilitiesFromSelfTest(found).available);
    };
    expect(settled({})).toBe(true);
    expect(settled({ shell: null })).toBe(true);
    expect(settled({ shell: null, shellCut: true })).toBe(false);
    // None was found, so none was seen to fail.
    expect(settled({ shell: null, shellsTried: [] })).toBe(false);
    expect(settled({ tree: null })).toBe(false);
    expect(settled({ tree: { pids: [4120, 4121], survivors: [4121] }, shell: null, shellCut: true })).toBe(true);
    expect(settled({ listenerConnections: 1, tree: null })).toBe(true);
    // A proof that failed is an answer, whatever came after it.
    expect(settled({ tree: null, shell: null, shellCut: true }, without('read-canary', 'selftest:read-canary:fail:read 12 characters\n'))).toBe(true);
    for (const name of ['write-inside', 'write-inside-seen', 'write-outside', 'write-outside-absent', 'read-canary', 'loopback']) expect(settled({ tree: null }, without(name)), name).toBe(false);
    for (const text of ['', 'null', '7', '{"capabilities":{"available":"yes"}}']) expect(workedOnce(text), text).toBe(false);
  });

  it('a check that could not be run leaves a computer usable on which the container never worked', { timeout: 60_000 }, async () => {
    const container = containerIn('never-worked').make();
    expect(await prepareServiceLaunch({ command: 'node', args: [] }, policyIn('never-worked-add-on'), { platform: 'win32', log, windowsContainer: container })).toMatchObject({ ok: true, launch: { contained: false } });
  });

  it('a start that waits for this start’s check gets the container when the check finds that there is one now', async () => {
    const container = { ...fakeContainer(WINDOWS_OK), probe: () => Promise.resolve(WINDOWS_FAILED) };
    await prepareServiceLaunch({ command: 'node', args: [] }, policyIn('there-is-one-now'), { platform: 'win32', log, windowsContainer: container });
    expect(container.starts).toHaveLength(1);
  });

  const identityOf = (rig: ReturnType<typeof containerIn>): CheckIdentity => ({ helper: createHash('sha256').update(readFileSync(rig.helperPath)).digest('hex'), helperVersion: HELPER_VERSION, windows: '10.0.26100', arch: process.arch, appVersion: '0.1.0' });
  /** A remembered "in force" for the helper file of `rig`, as an earlier start would have written it. */
  const rememberOk = async (rig: ReturnType<typeof containerIn>, desk: ContainerAnswer['desk'] = 'own'): Promise<ContainerAnswer> => {
    const shellFile = rig.helperPath;
    const info = statSync(shellFile);
    const answer: ContainerAnswer = { capabilities: OK.capabilities, shell: { name: 'pwsh', file: shellFile, size: info.size, modifiedMs: Math.round(info.mtimeMs) }, aboveVisible: false, desk };
    mkdirSync(join(rig.dir, 'shared'), { recursive: true });
    writeFileSync(rig.rememberedFile, rememberedText(identityOf(rig), answer, '2026-12-07T08:00:00.000Z'));
    return answer;
  };

  it('a remembered result answers at once; when this start’s own check disagrees, the answer changes at that moment and whoever listens is told', { timeout: 60_000 }, async () => {
    const rig = containerIn('remembered-then-checked');
    const remembered = await rememberOk(rig);
    const container = rig.make();
    const heard: RunnerCapabilities[] = [];
    container.onChange((capabilities) => heard.push(capabilities));
    // At once, from the file: the check of this start has not answered yet (it cannot have: it starts a program).
    expect(await container.peek()).toEqual(remembered.capabilities);
    expect(await container.probe()).toEqual(remembered.capabilities);
    expect(await container.shell()).toEqual({ name: 'pwsh', file: rig.helperPath });
    // The check ends (the "helper" cannot be started) and does not agree.
    const checked = await container.checked();
    expect(checked).toMatchObject({ kind: 'windows-sandbox', available: false, verifiedHere: false });
    expect(await container.probe()).toBe(checked);
    expect(await container.peek()).toBe(checked);
    expect(await container.shell()).toBeNull();
    expect(heard.at(-1)).toBe(checked);
    expect(rig.logged.join('\n')).toMatch(/does not agree with what was in force until now/);
    // A check that could not be run to its end is never written down: the next start still finds the old result
    // and checks for itself.
    expect(parseRemembered(readFileSync(rig.rememberedFile, 'utf8'), JSON.parse(readFileSync(rig.rememberedFile, 'utf8')).identity as CheckIdentity, () => statSync(rig.helperPath) && { size: statSync(rig.helperPath).size, modifiedMs: Math.round(statSync(rig.helperPath).mtimeMs) })?.capabilities.available).toBe(true);
  });

  it('programs are started on a desktop of their own; a container that had none at the last start is not used before this start’s check', { timeout: 60_000 }, async () => {
    const own = containerIn('started-on-own');
    await rememberOk(own);
    const shell = 'C:\\Windows\\System32\\cmd.exe';
    const there = ['C:\\', 'D:\\', WORKSPACE, SCRATCH];
    const look: DiskLookup = { isDir: (path) => disk(there).isDir(path), exists: (path) => disk(there, [shell]).exists(path), real: (path) => path };
    const running = createWindowsContainer({ helperPath: own.helperPath, dataDir: join(own.dir, 'data'), homeDir: 'C:\\Users\\Sam', env: { SystemRoot: 'C:\\Windows' }, appVersion: '0.1.0', windowsBuild: '10.0.26100', rememberedFile: own.rememberedFile, trustRemembered: true, disk: look, log: () => undefined }, []);
    expect((await running.probe()).available).toBe(true);
    const launch = await running.prepare({ owner: 'a', file: shell, args: [], cwd: WORKSPACE, env: {}, grants: grants(), network: 'off', timeoutMs: 1000 }, []);
    if (!launch.ok) throw new Error(launch.reason);
    expect((JSON.parse(readFileSync(launch.args[0] ?? '', 'utf8')) as HelperRequest).desk).toBe('own');
    await launch.dispose();

    const rig = containerIn('persons-last-time');
    await rememberOk(rig, 'person');
    const container = rig.make();
    expect(await container.peek()).toBeNull();
    expect(await container.checked()).toMatchObject({ available: false });
  });

  // The "helper" is a script here, and the shell cannot be tried: which desktops the check asks for is all this shows.
  // Windows itself is in winContainerReal.test.ts, with a helper that can make no desktop.
  it.skipIf(process.platform === 'win32')('the check asks for a desktop of the program’s own, and once more for the person’s where that did not do', { timeout: 60_000 }, async () => {
    const rig = containerIn('both-desks');
    const asked = join(rig.dir, 'asked.txt');
    writeFileSync(rig.helperPath, `#!/bin/sh\n[ "$1" = "--selftest" ] || exit 0\nwhile [ $# -gt 0 ]; do [ "$1" = "--desk" ] && echo "$2" >> '${asked}'; shift; done\nprintf '%s\\n' ${ALL_PASS.trim().split('\n').map((line) => `'${line}'`).join(' ')}\n`, { mode: 0o755 });
    chmodSync(rig.helperPath, 0o755);
    expect(await rig.make().checked()).toMatchObject({ available: false });
    expect(readFileSync(asked, 'utf8')).toBe('own\nperson\n');
    expect(rig.logged.join('\n')).toMatch(/made again on the desktop of the person/);
  });

  it('with no result to remember, a question that does not wait says "being checked", and one that waits gets the check’s answer', { timeout: 60_000 }, async () => {
    const rig = containerIn('first-start');
    const container = rig.make();
    const heard: RunnerCapabilities[] = [];
    container.onChange((capabilities) => heard.push(capabilities));
    expect(await container.peek()).toBeNull();
    const runner = createCommandRunner({ platform: 'win32', log, windowsContainer: container });
    expect(await runner.capabilitiesNow?.()).toEqual(CONTAINER_CHECKING);
    expect(CONTAINER_CHECKING).toMatchObject({ available: false, fsWriteConfined: false, fsReadDenied: false, networkOff: false, verifiedHere: false, checking: true });
    expect(commandsAreContained(CONTAINER_CHECKING)).toBe(false);
    expect(programsHeldOffline(CONTAINER_CHECKING)).toBe(false);
    expect(describeContainment(CONTAINER_CHECKING)).toBe(describeContainment(null));
    const waited = await container.probe();
    expect(waited).toMatchObject({ available: false, verifiedHere: false });
    expect(waited.checking).toBeUndefined();
    expect(heard).toEqual([waited]);
    expect(await container.peek()).toBe(waited);
    // Once settled, the question that does not wait gets the runner's real answer: the plain one, with the reason.
    const now = await runner.capabilitiesNow?.();
    expect(now).toMatchObject({ kind: 'restricted-process', fsWriteConfined: false });
    expect(now?.checking).toBeUndefined();
    expect(now?.fallbackReason).toBe(waited.note);
    expect(existsSync(rig.rememberedFile)).toBe(false);
  });

  it('the tests’ shared result is believed without a second check, and only when it fits this helper', { timeout: 60_000 }, async () => {
    const rig = containerIn('trusted', { trustRemembered: true });
    const remembered = await rememberOk(rig);
    const container = rig.make();
    expect(await container.probe()).toEqual(remembered.capabilities);
    expect(await container.checked()).toEqual(remembered.capabilities);
    expect(rig.logged.join('\n')).not.toMatch(/timing: the whole check/);
    // Another helper file: the result is not for it, and the container checks for itself.
    writeFileSync(rig.helperPath, 'another program that cannot be started');
    const other = rig.make();
    expect(await other.peek()).toBeNull();
    expect(await other.probe()).toMatchObject({ available: false });
  });

  it('without the helper file nothing is checked and nothing is claimed', async () => {
    const rig = containerIn('no-helper');
    rmSync(rig.helperPath);
    const container = rig.make();
    expect(await container.peek()).toMatchObject({ available: false, note: CONTAINER_NOTES.noHelper });
    expect(await container.checked()).toMatchObject({ available: false, note: CONTAINER_NOTES.noHelper });
  });
});

describe('a program whose folder stays closed to the container', { timeout: 60_000 }, () => {
  const PYTHON = 'C:\\Python313';
  const sh = { file: '/bin/sh', args: ['-c', 'echo out'] };
  /** A contained runner with a made-up Python and Git, whose container ran the command and says what stayed closed. */
  const rig = (closed: string[]) => {
    const asked = { homes: 0, changeable: [] as string[], tools: [] as string[], disposed: 0 };
    const container = fakeContainer(WINDOWS_OK, () => ({ ok: true, ...sh, env: {}, nonce: 'ab12cd34ef56', container: 'waivebot.x', closedTools: () => Promise.resolve(asked.disposed > 0 ? [] : closed), dispose: () => Promise.resolve(void (asked.disposed += 1)) }));
    const { prepare } = container;
    const seen: WindowsContainer = { ...container, prepare: (start, tools) => ((asked.tools = [...tools]), prepare(start, tools)) };
    const runner = windowsSandboxRunner(log, seen, { files: () => Promise.resolve(['C:\\Git\\cmd\\git.exe']), pythonHomes: (changeable) => Promise.resolve(((asked.homes += 1), (asked.changeable = [...changeable]), [PYTHON])) });
    const run = (command: string) => runner.run({ shell: 'powershell', command }, policyIn('closed-tools', { envAllowlist: [] }), new AbortController().signal);
    return { asked, container, run };
  };

  it.skipIf(process.platform === 'win32')('only a command that names Python has its folder opened, and finds it on PATH', async () => {
    const r = rig([]);
    expect(await r.run('Get-Date')).toMatchObject({ exitCode: 0, stdout: 'out\n' });
    expect(r.asked).toMatchObject({ homes: 1, tools: ['C:\\Git\\cmd\\git.exe', 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'] });
    expect(JSON.stringify(r.container.starts[0]?.env)).not.toContain('Python313');
    // All the same the container is told of it: a protected place inside is closed whatever a command names.
    expect(r.container.starts[0]?.open).toEqual([PYTHON]);
    const result = await r.run('py report.py');
    expect(result.note).toBeUndefined();
    expect(r.asked).toMatchObject({ homes: 2, tools: ['C:\\Git\\cmd\\git.exe', `${PYTHON}\\python.exe`, 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'] });
    const path = Object.entries(r.container.starts[1]?.env ?? {}).find(([name]) => name.toUpperCase() === 'PATH')?.[1] ?? '';
    expect(path.split(';').slice(-2)).toEqual([PYTHON, `${PYTHON}\\Scripts`]);
    // No Python that lies where this bot, or another, can put a file is started or believed.
    expect(r.asked.changeable).toEqual([join(base, 'closed-tools', 'workspace'), expect.stringContaining('scratch'), 'C:\\Bots\\other']);
  });

  it.skipIf(process.platform === 'win32')('the command runs all the same, and one that names the program says what an administrator can do', async () => {
    const r = rig([PYTHON]);
    const named = await r.run('python -c "print(1)"');
    expect(named).toMatchObject({ exitCode: 0, stdout: 'out\n' });
    expect(named.note).toEqual(closedToolNote('Python', PYTHON));
    expect(named.note?.line).toBe('icacls "C:\\Python313" /grant "*S-1-15-2-1:(OI)(CI)RX"');
    // What to run as administrator is for the owner, from the app: the bot is given no such line, nor the folder.
    expect(named.note?.bot).not.toMatch(/icacls|S-1-|Python313/);
    expect(named.note?.bot).toMatch(/do not give them a command for it yourself/);
    // Asked before the start is cleared away, which takes the answer with it.
    expect(r.asked.disposed).toBe(1);
    // Git's folder stayed closed: of no interest to a command that does not use Git.
    expect((await rig(['C:\\Git\\cmd']).run('Get-ChildItem')).note).toBeUndefined();
    expect((await rig(['C:\\Git\\cmd']).run('git status')).note?.owner).toMatch(/^Git does not start in the commands of your bots\. It is in C:\\Git\\cmd, /);
    // A folder that holds more than the program is closed too: the line names the program's own.
    expect((await rig(['C:\\', PYTHON]).run('py x.py')).note).toEqual(closedToolNote('Python', PYTHON));
  });

  it('a folder with an unusual name gets no line to copy: PowerShell ends a text at typographic quotes too', () => {
    for (const folder of ['C:\\Tools $(calc)', 'C:\\To`ols', 'C:\\%PATH%', 'C:\\a" & calc "', 'C:\\Tools\u201d; calc #', 'C:\\a\u201cb', 'C:\\a\u201eb', 'C:\\a\nb', 'C:\\a;b', '\\\\server\\x']) {
      const note = closedToolNote('Python', folder);
      expect(note.line, folder).toBeUndefined();
      expect(note.owner, folder).toMatch(/for all users, into Program Files, settles it\.$/);
    }
    for (const folder of ['D:\\Tools (x86)\\Python_3.13-64', 'C:\\Programme f\u00fcr alle\\Python313']) expect(closedToolNote('Python', folder).line, folder).toContain(`"${folder}"`);
  });

  it('a place counts as outside a bot’s folders only when it really is: by its name and by where a link leads', async () => {
    const dir = join(base, 'outside-of');
    const [bot, tools] = [join(dir, 'bot'), join(dir, 'tools')];
    for (const path of [bot, tools]) {
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, 'python.exe'), 'x');
    }
    expect(await liesOutside(join(tools, 'python.exe'), [bot])).toBe(true);
    expect(await liesOutside(join(bot, 'python.exe'), [bot])).toBe(false);
    expect(await liesOutside(join(tools, 'none.exe'), [bot])).toBe(false);
    symlinkSync(bot, join(dir, 'link'), 'junction');
    expect(await liesOutside(join(dir, 'link', 'python.exe'), [bot])).toBe(false);
  });

  it('PATH: added at the end, once, under the name it has', () => {
    expect(withPathDirs({ Path: 'C:\\Windows;c:\\python313\\' }, [PYTHON, `${PYTHON}\\Scripts`])).toEqual({ Path: `C:\\Windows;c:\\python313\\;${PYTHON}\\Scripts` });
    expect(withPathDirs({ A: '1' }, [PYTHON])).toEqual({ A: '1', PATH: PYTHON });
    expect(withPathDirs({ A: '1' }, [])).toEqual({ A: '1' });
  });

  it('the helper’s list of what stayed closed is read back, recorded like every other folder, and cleared away', async () => {
    const dir = join(base, 'closed-file');
    mkdirSync(dir, { recursive: true });
    const helperPath = join(dir, 'waivebot-run.exe');
    writeFileSync(helperPath, 'x');
    const shell = 'C:\\Windows\\System32\\cmd.exe';
    const dirs = [WORKSPACE, SCRATCH, PYTHON];
    const container = createWindowsContainer({ helperPath, dataDir: join(dir, 'data'), homeDir: 'C:\\Users\\Sam', env: { SystemRoot: 'C:\\Windows' }, disk: { isDir: (path) => disk(dirs).isDir(path), exists: (path) => disk(dirs, [shell]).exists(path), real: (path) => path }, log }, []);
    const launch = await container.prepare({ owner: 'a', file: shell, args: [], cwd: WORKSPACE, env: {}, grants: grants(), network: 'off', timeoutMs: 1000 }, [`${PYTHON}\\python.exe`]);
    if (!launch.ok) throw new Error(launch.reason);
    const request = JSON.parse(readFileSync(launch.args[0] ?? '', 'utf8')) as HelperRequest;
    expect(await container.botFolders()).toEqual([WORKSPACE]);
    expect(request).toMatchObject({ readTools: [PYTHON], readOnly: [], env: { GIT_CEILING_DIRECTORIES: ';C:/Users/Sam/Documents/waivebot;C:/Users/Sam/AppData/Roaming/waivebot/scratch' } });
    expect(readFileSync(join(dir, 'data', 'win-container', 'grants.json'), 'utf8')).toContain('Python313');
    expect(await launch.closedTools?.()).toEqual([]);
    writeFileSync(request.closedFile, `${PYTHON}\r\nC:\\Müller\r\n`);
    expect(await launch.closedTools?.()).toEqual([PYTHON, 'C:\\Müller']);
    await launch.dispose();
    expect([existsSync(request.closedFile), existsSync(launch.args[0] ?? '')]).toEqual([false, false]);
  });
});

describe('a protected place inside the folder of a program', () => {
  const PYTHON = 'C:\\Python313';
  const OTHER_BOT = `${PYTHON}\\work\\other-bot`;
  const shell = 'C:\\Windows\\System32\\cmd.exe';

  it('stays closed when a later command does not use that program: the folder is still open to it', async () => {
    const dir = join(base, 'closed-later');
    mkdirSync(dir, { recursive: true });
    const helperPath = join(dir, 'waivebot-run.exe');
    writeFileSync(helperPath, 'x');
    const there = [WORKSPACE, SCRATCH, PYTHON];
    const container = createWindowsContainer({ helperPath, dataDir: join(dir, 'data'), homeDir: 'C:\\Users\\Sam', env: { SystemRoot: 'C:\\Windows' }, disk: { isDir: (path) => disk(there).isDir(path), exists: (path) => disk(there, [shell]).exists(path), real: (path) => path }, log }, []);
    const asked = async (tools: string[], open: string[] = [], owner = 'a'): Promise<HelperRequest> => {
      const launch = await container.prepare({ owner, file: shell, args: [], cwd: WORKSPACE, env: {}, grants: grants({ deniedPaths: [OTHER_BOT] }), open, network: 'off', timeoutMs: 1000 }, tools);
      if (!launch.ok) throw new Error(launch.reason);
      const request = JSON.parse(readFileSync(launch.args[0] ?? '', 'utf8')) as HelperRequest;
      await launch.dispose();
      return request;
    };
    // Not there yet when Python was used first; the folder was opened all the same.
    expect(await asked([`${PYTHON}\\python.exe`])).toMatchObject({ readTools: [PYTHON], sealAll: [], unseal: [] });
    there.push(OTHER_BOT);
    // Now it is, and a command that names no Python closes it, and never asks for it to be opened again.
    expect(await asked([])).toMatchObject({ readTools: [], sealAll: [OTHER_BOT], unseal: [] });
    expect(await asked([`${PYTHON}\\python.exe`])).toMatchObject({ readTools: [PYTHON], sealAll: [OTHER_BOT], unseal: [] });
    expect(await asked([])).toMatchObject({ sealAll: [OTHER_BOT], unseal: [] });
    // A bot that never used Python, on a PC where every container may read the folder.
    expect(await asked([], [PYTHON], 'b')).toMatchObject({ readTools: [], sealAll: [OTHER_BOT], unseal: [] });
    expect(await asked([], [], 'c')).toMatchObject({ sealAll: [], unseal: [] });
  });

  it('closes nothing else on that account: not what holds a folder of this start, nor what lies elsewhere', () => {
    const d = disk([WORKSPACE, SCRATCH, PYTHON, `${PYTHON}\\work`, OTHER_BOT, 'C:\\Users\\Sam']);
    const plan: GrantPlan = { readWrite: [WORKSPACE, SCRATCH], readOnly: [], readTools: ['C:\\Git'], denyAll: [], denyWrite: [] };
    expect(closedInOpenFolders(plan, [OTHER_BOT, 'C:\\Users\\Sam', 'relative'], [], d)).toBe(plan);
    expect(closedInOpenFolders(plan, [OTHER_BOT], ['C:\\Git\\cmd', WORKSPACE], d)).toBe(plan);
    expect(closedInOpenFolders(plan, [OTHER_BOT.toUpperCase()], [PYTHON], d).denyAll).toEqual([OTHER_BOT.toUpperCase()]);
    // A folder with an entry that became, or lies in, a protected place since.
    expect(closedInOpenFolders(plan, [PYTHON], [PYTHON], d).denyAll).toEqual([PYTHON]);
    expect(closedInOpenFolders(plan, ['C:\\Python313\\work'], [OTHER_BOT], d).denyAll).toEqual([OTHER_BOT]);
    // One that holds the bot's own folder cannot be closed without closing that.
    expect(closedInOpenFolders(plan, ['C:\\Users\\Sam'], ['C:\\Users'], d)).toBe(plan);
  });
});

describe('a runner whose container changes its answer', { timeout: 90_000 }, () => {
  /** A container whose answer the test sets, and which tells its listeners as the real one does. */
  function changing(first: RunnerCapabilities): WindowsContainer & { set(next: RunnerCapabilities): void; starts: ContainedStart[] } {
    let now = first;
    const listeners = new Set<(capabilities: RunnerCapabilities) => void>();
    const fake = fakeContainer(first);
    return {
      ...fake,
      probe: () => Promise.resolve(now),
      decided: () => Promise.resolve(now),
      peek: () => Promise.resolve(now),
      checked: () => Promise.resolve(now),
      shell: () => Promise.resolve(now.available ? { name: 'pwsh', file: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' } : null),
      onChange(listener) {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
      set(next) {
        now = next;
        for (const listener of listeners) listener(next);
      },
    };
  }

  it('follows the container: in force while it says so, the plain runner with the reason from the moment it does not, and back', async () => {
    const container = changing(WINDOWS_OK);
    const runner = createCommandRunner({ platform: 'win32', log, windowsContainer: container });
    let told = 0;
    runner.onChange?.(() => {
      told += 1;
    });
    expect(await runner.capabilities()).toEqual(WINDOWS_OK);
    // The same answer for as long as nothing changed: nothing is chosen again.
    expect(await runner.capabilities()).toBe(await runner.capabilities());

    container.set(WINDOWS_FAILED);
    expect(told).toBe(1);
    const after = await runner.capabilities();
    expect(after).toMatchObject({ kind: 'restricted-process', fsWriteConfined: false, verifiedHere: false, fallbackReason: WINDOWS_FAILED.note });
    expect(commandsAreContained(after)).toBe(false);
    expect(describeContainment({ ...after, available: true })).toContain(WINDOWS_FAILED.note);

    container.set(WINDOWS_OK);
    expect(told).toBe(2);
    expect(await runner.capabilities()).toEqual(WINDOWS_OK);
  });

  it('the container’s own runner never passes a command on: once its container is not in force it refuses', async () => {
    const container = changing(WINDOWS_OK);
    const contained = windowsSandboxRunner(log, container);
    container.set(WINDOWS_FAILED);
    const result = await contained.run({ shell: 'powershell', command: 'Get-Date' }, policyIn('changed'), new AbortController().signal);
    expect(result).toMatchObject({ exitCode: null, stdout: '' });
    expect(result.stderr).toMatch(/protective container/);
    expect(container.starts).toHaveLength(0);
  });
});
