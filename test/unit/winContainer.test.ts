import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { OfferCtx } from '../../src/agent-host/contracts';
import { containProgram, createCommandRunner, prepareServiceLaunch, SERVICE_TEXTS, windowsSandboxRunner } from '../../src/agent-host/sandbox/runner';
import { resolveSpawn } from '../../src/agent-host/sandbox/winCommand';
import type { SpawnLookup } from '../../src/agent-host/sandbox/winCommand';
import {
  alreadyReadable,
  buildHelperRequest,
  capabilitiesFromSelfTest,
  collectToolDirs,
  containedEnv,
  containedFailure,
  CONTAINER_CHECKING,
  CONTAINER_NOTES,
  containerNameFor,
  containerOwners,
  containersOf,
  containersWith,
  createWindowsContainer,
  forgetContainer,
  grantRefusal,
  HELPER_EXIT_BASE,
  HELPER_VERSION,
  nulClosedInside,
  helperFailure,
  isHelperExit,
  lostFolders,
  moreFolders,
  olderContainers,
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
  staleContainers,
  toolDirFor,
  unsealedFor,
  windowsCommandLine,
  windowsFoldersFrom,
} from '../../src/agent-host/sandbox/winContainer';
import type { CheckIdentity, ContainedLaunch, ContainedStart, ContainerAnswer, DiskLookup, GrantInput, GrantPlan, GrantRegistryData, SelfTestFacts, WindowsContainer, WindowsFolders } from '../../src/agent-host/sandbox/winContainer';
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
    expect(planned).toEqual({ ok: true, plan: { readWrite: [WORKSPACE, SCRATCH, 'D:\\Extra'], readOnly: [], denyAll: [], denyWrite: [] } });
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
    expect(planned).toEqual({ ok: true, plan: { readWrite: [WORKSPACE, SCRATCH, 'D:\\Shared\\Out'], readOnly: ['D:\\Shared\\In', tools], denyAll: [], denyWrite: [] } });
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
    expect(planned).toEqual({ ok: true, plan: { readWrite: [WORKSPACE, SCRATCH], readOnly: [], denyAll: [`${WORKSPACE}\\.secrets`], denyWrite: [`${WORKSPACE}\\profile`] } });
  });

  it('leaves out what does not exist, and a folder that lies inside another listed one', () => {
    const planned = planGrants(grants({ writablePaths: [`${WORKSPACE}\\profile`, 'D:\\Gone'], readablePaths: [`${WORKSPACE}\\.secrets`, 'D:\\Gone'] }), FOLDERS, everything);
    expect(planned).toEqual({ ok: true, plan: { readWrite: [WORKSPACE, SCRATCH], readOnly: [], denyAll: [], denyWrite: [] } });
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
  const plan = { readWrite: [WORKSPACE, SCRATCH], readOnly: [], denyAll: [], denyWrite: [] };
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
    sealDir: 'C:\\Data\\win-container\\seals',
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
      sealAll: [],
      sealWrite: [],
      unseal: [],
      sealDir: 'C:\\Data\\win-container\\seals',
      network: 'none',
      protectedRoots: FOLDERS.protectedRoots,
      announceReady: false,
    });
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
    const closing = { readWrite: [WORKSPACE, SCRATCH], readOnly: [], denyAll: [`${WORKSPACE}\\.secrets`], denyWrite: [`${WORKSPACE}\\profile`] };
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
    const name = (writablePaths: string[], readablePaths: string[]): string => containerNameFor('C:\\Data', 'assistant', WORKSPACE, moreFolders({ writablePaths, readablePaths }));
    const [shop, books] = ['D:\\Shop', 'D:\\Books'];
    const all = [name([], []), name([shop], []), name([], [shop]), name([books], []), name([shop, books], []), name([shop], [books]), name([books], [shop]), name([], [shop, books]), name(['D:\\Shop","D:\\Books'], [])];
    expect(new Set(all).size).toBe(all.length);
    // The order, the letter case, a separator at the end and a folder named twice make no difference.
    expect(name(['d:\\books\\', 'D:\\SHOP', shop], [shop])).toBe(name([shop, books], []));
    expect(moreFolders({ writablePaths: [shop], readablePaths: ['d:\\shop', books] })).toEqual({ write: [shop], read: [books] });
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

const ALL_PASS = `selftest:helper:pass:${HELPER_VERSION}\nselftest:write-inside:pass\nselftest:write-outside:pass:UnauthorizedAccessException\nselftest:read-canary:pass:UnauthorizedAccessException\nselftest:loopback:pass:socket error 10013\nselftest:child-exit:pass\nselftest:write-inside-seen:pass\nselftest:write-outside-absent:pass\n`;
const facts = (over: Partial<SelfTestFacts> = {}, stdout = ALL_PASS): SelfTestFacts => ({ helperFound: true, lines: parseSelfTest(stdout), listenerConnections: 0, tree: { pids: [4120, 5332], survivors: [] }, shell: 'pwsh', shellsTried: ['pwsh'], ...over });
const without = (name: string, replacement = ''): string => ALL_PASS.replace(new RegExp(`selftest:${name}:pass[^\\n]*\\n`), replacement);

describe('capabilities from the self-test', () => {
  it('every proof passed and a shell ran inside: the container is in force, and each claim is its own proof', () => {
    expect(capabilitiesFromSelfTest(facts())).toEqual({ kind: 'windows-sandbox', available: true, fsWriteConfined: true, fsReadDenied: true, networkOff: true, networkAllowlist: false, processTreeKill: true, verifiedHere: true, note: CONTAINER_NOTES.ok });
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
    expect(sameAnswer({ capabilities: answer, shell, aboveVisible: false }, { capabilities: capabilitiesFromSelfTest(facts()), shell, aboveVisible: false })).toBe(false);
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
  const planOf = (over: Partial<GrantPlan> = {}): GrantPlan => ({ readWrite: [WORKSPACE, SCRATCH], readOnly: [], denyAll: [], denyWrite: [], ...over });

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

  it('knows what the owner took away from a bot, and which containers can still do it', () => {
    const bot = (id: string, ...folders: [string, boolean][]) => ({ id, extraFolders: folders.map(([path, write]) => ({ path, write })) });
    const [shop, books] = ['D:\\Shop', 'D:\\Books'];
    expect(lostFolders([bot('a', [shop, true], [books, false])], [bot('a', ['d:\\shop\\', true], [books, true])])).toEqual([]);
    expect(lostFolders([bot('a', [shop, true])], [bot('a', [shop, false])])).toEqual([{ owner: 'a', path: shop, lost: 'write' }]);
    expect(lostFolders([bot('a', [shop, true], [books, false]), bot('b', [shop, true])], [bot('a'), bot('b', [shop, true])])).toEqual([
      { owner: 'a', path: shop, lost: 'all' },
      { owner: 'a', path: books, lost: 'all' },
    ]);
    // A bot that is gone is not looked at here: all of its containers go (`staleContainers`).
    expect(lostFolders([bot('a', [shop, true])], [])).toEqual([]);

    const more = (write: string[], read: string[] = []) => ({ write, read });
    let data = recordGrants(start, 'waivebot.write', 'a', WORKSPACE, [WORKSPACE, shop], [], more([shop]));
    data = recordGrants(data, 'waivebot.read', 'a', WORKSPACE, [WORKSPACE, shop], [], more([], [shop]));
    data = recordGrants(data, 'waivebot.none', 'a', WORKSPACE, [WORKSPACE], [], more([]));
    data = recordGrants(data, 'waivebot.other', 'b', WORKSPACE, [WORKSPACE, shop], [], more([shop]));
    data = recordGrants(data, 'waivebot.older', 'a', WORKSPACE, [WORKSPACE, shop]);
    const same = (path: string): string => path;
    expect(containersWith(data, [{ owner: 'a', path: 'd:\\shop\\', lost: 'all' }], same).sort()).toEqual(['waivebot.read', 'waivebot.write']);
    expect(containersWith(data, [{ owner: 'a', path: shop, lost: 'write' }], same)).toEqual(['waivebot.write']);
    // The settings may name a link; the container was opened to the folder it leads to.
    expect(containersWith(data, [{ owner: 'a', path: 'D:\\link', lost: 'write' }], (path) => (path === 'D:\\link' ? shop : path))).toEqual(['waivebot.write']);
    expect(containersWith(data, [], same)).toEqual([]);
    // From before a container's name stood for its folders.
    expect(olderContainers(data)).toEqual(['waivebot.older']);
    expect(parseRegistry(JSON.stringify(data))).toEqual(data);
    // A start by that name again keeps what the name stands for, and an old record that is used again gets it.
    expect(recordGrants(data, 'waivebot.write', 'a', WORKSPACE, [SCRATCH]).containers['waivebot.write']?.more).toEqual(more([shop]));
    expect(olderContainers(recordGrants(data, 'waivebot.older', 'a', WORKSPACE, [WORKSPACE], [], more([])))).toEqual([]);
  });

  it('reads back what it wrote, and treats anything else as an empty record', () => {
    const data = recordGrants(start, A, 'assistant', WORKSPACE, [WORKSPACE]);
    expect(parseRegistry(JSON.stringify(data))).toEqual(data);
    for (const bad of ['', 'not json', '{"version":2,"containers":{}}', '[]', '{"version":1,"containers":{"other.name":{"owner":"x","workspaceRoot":"y","paths":[]},"waivebot.ok":{"owner":1}}}']) {
      expect(parseRegistry(bad)).toEqual({ version: 1, containers: {} });
    }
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
    peek: () => Promise.resolve(capabilities),
    checked: () => Promise.resolve(capabilities),
    shell: () => Promise.resolve(capabilities.available ? { name: 'pwsh', file: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe' } : null),
    onChange: () => () => undefined,
    prepare(start) {
      starts.push(start);
      return Promise.resolve(launch !== undefined ? launch(start) : { ok: false, reason: 'not in this test' });
    },
    revokeOwner: () => Promise.resolve(),
    takeBack: () => Promise.resolve(),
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
    const prepared = await prepareServiceLaunch({ command: 'node', args: [script, '--flag', join(base, 'service', 'workspace')] }, policy, { platform: 'win32', log, windowsContainer: container });
    expect(prepared).toMatchObject({ ok: true, launch: { file: 'C:\\app\\waivebot-run.exe', args: ['C:\\data\\req.json'], contained: true, markers: { ready: 'waivebot-run:ab12cd34ef56:ready', failed: 'waivebot-run:ab12cd34ef56:' }, failureText: SERVICE_TEXTS.containerFailed } });
    expect(container.starts).toHaveLength(1);
    const start = container.starts[0] as ContainedStart;
    expect(start).toMatchObject({ owner: 'mcp-files', file: 'node', network: 'unrestricted', timeoutMs: 0, announceReady: true });
    expect(start.grants.workspaceRoot).toBe(join(base, 'service', 'workspace'));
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
});

describe('the check that is remembered between starts', () => {
  const IDENTITY: CheckIdentity = { helper: 'ab'.repeat(32), helperVersion: HELPER_VERSION, windows: '10.0.26100', arch: 'x64', appVersion: '0.1.0' };
  const SHELL = { name: 'pwsh', file: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', size: 290_000, modifiedMs: 1_760_000_000_000 };
  const OK: ContainerAnswer = { capabilities: capabilitiesFromSelfTest(facts()), shell: SHELL, aboveVisible: false };
  const FAILED: ContainerAnswer = { capabilities: capabilitiesFromSelfTest(facts({ shell: null, shellsTried: ['pwsh', 'powershell'] })), shell: null, aboveVisible: false };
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
    ];
    for (const entry of bad) expect(parseRemembered(typeof entry === 'string' ? entry : JSON.stringify(entry), IDENTITY, there), JSON.stringify(entry).slice(0, 120)).toBeNull();
  });

  it('two results are the same only when every claim, the note, the shell and what Node is told agree', () => {
    expect(sameAnswer(OK, { ...OK, capabilities: { ...OK.capabilities }, shell: { ...SHELL, file: SHELL.file.toUpperCase(), size: 1 } })).toBe(true);
    expect(sameAnswer(OK, FAILED)).toBe(false);
    expect(sameAnswer(OK, { ...OK, shell: { ...SHELL, name: 'powershell', file: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' } })).toBe(false);
    expect(sameAnswer(OK, { ...OK, aboveVisible: true })).toBe(false);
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
  // The stand-in is a shell script, which Windows cannot start; there the real helper is asked (winContainerReal.test.ts).
  it.runIf(process.platform !== 'win32')('takes back exactly the containers that can still do what the owner took away, and at a start those of an earlier version', async () => {
    const rig = containerIn('take-back');
    const asked = join(rig.dir, 'asked.txt');
    writeFileSync(rig.helperPath, `#!/bin/sh\n[ "$1" = "--revoke" ] && cat "$2" >> '${asked}' && echo >> '${asked}'\nexit 0\n`, { mode: 0o755 });
    chmodSync(rig.helperPath, 0o755);
    const [folder, shop] = [join(rig.dir, 'work'), join(rig.dir, 'shop')];
    mkdirSync(folder);
    mkdirSync(shop);
    let data: GrantRegistryData = { version: 1, containers: {} };
    const add = (name: string, owner: string, more?: { write: string[]; read: string[] }): void => {
      data = recordGrants(data, name, owner, folder, [folder, ...(more?.write ?? []), ...(more?.read ?? [])], [], more);
    };
    add('waivebot.write', 'a', { write: [shop], read: [] });
    add('waivebot.read', 'a', { write: [], read: [shop] });
    add('waivebot.none', 'a', { write: [], read: [] });
    add('waivebot.other', 'b', { write: [shop], read: [] });
    add('waivebot.older', 'b');
    const registry = join(rig.dir, 'data', 'win-container', 'grants.json');
    mkdirSync(join(rig.dir, 'data', 'win-container'), { recursive: true });
    writeFileSync(registry, JSON.stringify(data));
    const left = (): string[] => Object.keys(parseRegistry(readFileSync(registry, 'utf8')).containers).sort();
    const container = rig.make();
    await container.takeBack([]);
    expect(existsSync(asked)).toBe(false);
    await container.takeBack([{ owner: 'a', path: shop, lost: 'write' }]);
    expect(left(), rig.logged.join('\n')).toEqual(['waivebot.none', 'waivebot.older', 'waivebot.other', 'waivebot.read']);
    expect(JSON.parse(readFileSync(asked, 'utf8'))).toMatchObject({ container: 'waivebot.write', paths: [folder, shop], deleteProfile: true });
    await container.takeBack([{ owner: 'a', path: shop, lost: 'all' }]);
    expect(left()).toEqual(['waivebot.none', 'waivebot.older', 'waivebot.other']);
    await container.reconcile(new Set(['a', 'b']));
    expect(left()).toEqual(['waivebot.none', 'waivebot.other']);
  });

  /** A remembered "in force" for the helper file of `rig`, as an earlier start would have written it. */
  const rememberOk = async (rig: ReturnType<typeof containerIn>): Promise<ContainerAnswer> => {
    const { createHash } = await import('node:crypto');
    const shellFile = rig.helperPath;
    const info = statSync(shellFile);
    const answer: ContainerAnswer = { capabilities: OK.capabilities, shell: { name: 'pwsh', file: shellFile, size: info.size, modifiedMs: Math.round(info.mtimeMs) }, aboveVisible: false };
    const identity: CheckIdentity = { helper: createHash('sha256').update(readFileSync(rig.helperPath)).digest('hex'), helperVersion: HELPER_VERSION, windows: '10.0.26100', arch: process.arch, appVersion: '0.1.0' };
    mkdirSync(join(rig.dir, 'shared'), { recursive: true });
    writeFileSync(rig.rememberedFile, rememberedText(identity, answer, '2026-12-07T08:00:00.000Z'));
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

describe('a runner whose container changes its answer', { timeout: 90_000 }, () => {
  /** A container whose answer the test sets, and which tells its listeners as the real one does. */
  function changing(first: RunnerCapabilities): WindowsContainer & { set(next: RunnerCapabilities): void; starts: ContainedStart[] } {
    let now = first;
    const listeners = new Set<(capabilities: RunnerCapabilities) => void>();
    const fake = fakeContainer(first);
    return {
      ...fake,
      probe: () => Promise.resolve(now),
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
