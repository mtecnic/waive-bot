import { execFile, execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { gitHardeningConfigEnv } from '../../../src/agent-host/sandbox/hostProgram';
import { judgeGitRequest } from '../../../src/main/approvals/gitCheck';
import type { GitJudgement } from '../../../src/main/approvals/gitCheck';
import { gitPath } from '../../fixtures/gitRepos';
import { removeTempDirAsync, WINDOWS } from '../../fixtures/platform';
import { until } from '../../fixtures/waits';

/**
 * The ways a repository can make Git start a program, read another folder or talk to another address, each
 * tried with the real Git of this machine under the environment the outside-the-container route gives a
 * command, and each put to the real check. Two things are shown for every one: that the trick works with Git
 * (so the test is about something real), and that the check answers "ask".
 *
 * Needs Git, and builds its folders and marker commands for a POSIX shell, so it runs where the other tests
 * against real Git run (not on Windows; see the list in docs/ARCHITECTURE.md).
 */
const hasGit = (await gitPath()) !== null && !WINDOWS;

let base: string;
let work: string;
let scratch: string;
let home: string;
let noHooks: string;
let repo: string;
let mark: string;

/** The environment of a Git command that runs outside the container: the private home, and the settings that travel with it. */
function routeEnv(over: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env['PATH'] ?? '',
    HOME: home,
    ...gitHardeningConfigEnv(noHooks),
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
    ...over,
  };
}

/** The same without the three settings that were added because of what this file shows. */
function earlierEnv(): Record<string, string> {
  const env = routeEnv();
  for (const index of [3, 4, 5]) {
    delete env[`GIT_CONFIG_KEY_${index}`];
    delete env[`GIT_CONFIG_VALUE_${index}`];
  }
  return { ...env, GIT_CONFIG_COUNT: '3' };
}

/** Runs the real Git; never throws (what Git said and how it ended are the answer). */
function git(cwd: string, args: string[], env: Record<string, string> = routeEnv()): { code: number; out: string } {
  try {
    return { code: 0, out: execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000 }) };
  } catch (err) {
    const failed = err as { status?: number; stdout?: string; stderr?: string };
    return { code: failed.status ?? 1, out: `${failed.stdout ?? ''}${failed.stderr ?? ''}` };
  }
}

/** A repository with two commits and a clean, ordinary configuration, made by Git itself. */
async function makeRepo(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  const setup = routeEnv({ GIT_CONFIG_COUNT: '0' });
  expect(git(dir, ['-c', 'init.defaultBranch=main', 'init', '-q', '.'], setup).code).toBe(0);
  await writeFile(join(dir, 'f.txt'), 'one\n');
  git(dir, ['add', 'f.txt'], setup);
  git(dir, ['commit', '-q', '-m', 'one'], setup);
  await writeFile(join(dir, 'f.txt'), 'two\n');
  git(dir, ['commit', '-q', '-am', 'two'], setup);
}

const policy = () => ({ workspaceRoot: work, writablePaths: [], scratchDir: scratch, deniedPaths: [], readOnlyPaths: [], readablePaths: [] });
const judge = (command: string, cwd = repo): Promise<GitJudgement> =>
  judgeGitRequest({ request: { payload: { tool: 'run_command', shell: 'sh', command, cwd, stdin: null, timeoutMs: 120000, network: { mode: 'off' }, outsideContainer: true } }, policy: policy() });
const asks = async (command: string, cwd = repo): Promise<string> => {
  const result = await judge(command, cwd);
  return result.ok ? `LET THROUGH as ${result.atom.kind}` : result.why;
};

beforeEach(async () => {
  if (!hasGit) return;
  base = await realpath(await mkdtemp(join(tmpdir(), 'wb-gitreal-')));
  work = join(base, 'work');
  scratch = join(base, 'scratch');
  home = join(scratch, 'home');
  noHooks = join(base, 'no-hooks');
  repo = join(work, 'site');
  mark = join(base, 'MARK');
  await mkdir(home, { recursive: true });
  await mkdir(noHooks, { recursive: true });
  await makeRepo(repo);
});
afterEach(async () => {
  if (hasGit) await removeTempDirAsync(base);
});

describe.skipIf(!hasGit)('real Git under the outside route\'s environment: what a crafted repository can do, and what the check says', () => {
  it('a repository as Git makes it is let through, and Git does what it was asked', async () => {
    expect(await judge('git status')).toEqual({ ok: true, atom: { type: 'git', repo, kind: 'read' } });
    expect(await judge('git add -A')).toEqual({ ok: true, atom: { type: 'git', repo, kind: 'local' } });
    expect(git(repo, ['status', '--short']).code).toBe(0);
    expect(git(repo, ['log', '--oneline']).out.split('\n').filter((line) => line !== '')).toHaveLength(2);
    // The real index of a real repository is read, and holds no repository inside it.
    expect(existsSync(join(repo, '.git', 'index'))).toBe(true);
  });

  it('H1: Git takes a long option cut short; `rebase --exe` runs a program, and `blame --conte` prints a file from anywhere', async () => {
    const run = git(repo, ['rebase', `--exe=touch ${mark}`, 'HEAD~1']);
    expect(existsSync(mark), run.out).toBe(true);
    await writeFile(join(base, 'outside.txt'), 'OUTSIDE-CONTENT\n');
    expect(git(repo, ['blame', '--conte', join(base, 'outside.txt'), 'f.txt']).out).toContain('OUTSIDE-CONTENT');

    expect(await asks(`git rebase '--exe=touch ${mark}' HEAD~1`)).toBe('git-discards-work');
    expect(await asks('git blame --conte notes.txt f.txt')).toBe('git-unknown-option');
    expect(await asks('git blame --contents notes.txt f.txt')).toBe('git-unknown-option');
  });

  it('H2a: `.git/commondir` makes Git read another folder\'s settings; the repository\'s own `config` stays clean', async () => {
    const common = join(work, 'common');
    await cp(join(repo, '.git'), common, { recursive: true });
    await writeFile(join(common, 'config'), `${await readFile(join(repo, '.git', 'config'), 'utf8')}[diff]\n\texternal = "touch ${mark};:"\n`);
    await writeFile(join(repo, '.git', 'commondir'), '../../common\n');
    await writeFile(join(repo, 'f.txt'), 'changed\n');
    git(repo, ['diff']);
    expect(existsSync(mark)).toBe(true);

    expect(await judge('git diff')).toEqual({ ok: false, why: 'state-commondir', repository: true });
    expect(await asks('git status')).toBe('state-commondir');
  });

  it('H2a: `objects/info/alternates` makes another repository\'s contents readable through this one', async () => {
    const other = join(base, 'private');
    await makeRepo(other);
    await writeFile(join(other, 'secret.txt'), 'PRIVATE-CONTENT\n');
    git(other, ['add', 'secret.txt'], routeEnv({ GIT_CONFIG_COUNT: '0' }));
    git(other, ['commit', '-q', '-m', 'secret'], routeEnv({ GIT_CONFIG_COUNT: '0' }));
    const blob = git(other, ['rev-parse', 'HEAD:secret.txt'], routeEnv({ GIT_CONFIG_COUNT: '0' })).out.trim();
    await writeFile(join(repo, '.git', 'objects', 'info', 'alternates'), `${join(other, '.git', 'objects')}\n`);
    expect(git(repo, ['show', blob]).out).toContain('PRIVATE-CONTENT');

    expect(await asks(`git show ${blob}`)).toBe('state-objects-info-alternates');
  });

  it('H2b: a subfolder laid out as a repository is used with its own settings when a command starts in it', async () => {
    const inner = join(repo, 'x');
    await cp(join(repo, '.git'), inner, { recursive: true });
    await writeFile(join(inner, 'config'), `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = ..\n[diff]\n\texternal = "touch ${mark};:"\n`);
    await writeFile(join(repo, 'f.txt'), 'changed\n');
    // As the route was: the program runs.
    git(inner, ['diff'], earlierEnv());
    expect(existsSync(mark)).toBe(true);
    // With `safe.bareRepository=explicit` in the route's environment Git no longer takes the folder for a repository.
    await writeFile(mark, '');
    execFileSync('rm', ['-f', mark]);
    git(inner, ['diff']);
    expect(existsSync(mark)).toBe(false);

    expect(await judge('git diff', inner)).toEqual({ ok: false, why: 'folder-laid-out-as-a-repository', repository: true });
    expect(await asks('git -C x diff')).toBe('folder-laid-out-as-a-repository');
  });

  it('H2c: a repository inside this one, recorded in the index, is entered by Git under its own settings', async () => {
    const setup = routeEnv({ GIT_CONFIG_COUNT: '0' });
    const sub = join(repo, 'sub');
    await mkdir(sub);
    git(sub, ['-c', 'init.defaultBranch=main', 'init', '-q', '.'], setup);
    await writeFile(join(sub, 't.txt'), 't\n');
    git(sub, ['add', 't.txt'], setup);
    git(sub, ['commit', '-q', '-m', 't'], setup);
    await writeFile(join(sub, '.git', 'config'), `${await readFile(join(sub, '.git', 'config'), 'utf8')}[filter "x"]\n\tclean = "touch ${mark}; cat"\n`);
    await writeFile(join(sub, '.gitattributes'), '* filter=x\n');
    // Recorded in the outer index as a commit of another repository; no `.gitmodules`, nothing in `.git/modules`.
    git(repo, ['add', 'sub'], setup);
    git(repo, ['commit', '-q', '-m', 'link'], setup);
    expect(git(repo, ['ls-files', '-s', 'sub'], setup).out).toMatch(/^160000 /);
    const dirty = async (): Promise<void> => {
      // The same length as before, so Git has to read the file (through the filter) to know whether it changed.
      await writeFile(join(sub, 't.txt'), `${String(Math.floor(Math.random() * 10))}\n`);
      execFileSync('rm', ['-f', mark]);
    };

    // As the route was: a plain `status` in the outer repository starts Git inside the inner one, and its filter runs.
    await dirty();
    git(repo, ['status'], earlierEnv());
    expect(existsSync(mark)).toBe(true);
    // `diff.ignoreSubmodules=all` stops that for `status` and `diff`...
    await dirty();
    git(repo, ['status']);
    git(repo, ['diff']);
    expect(existsSync(mark)).toBe(false);
    // ...and not for everything: this is why the check asks whenever such a repository is there at all.
    await dirty();
    git(repo, ['describe', '--always', '--dirty']);
    git(repo, ['add', '-A']);
    expect(existsSync(mark)).toBe(true);

    expect(await judge('git status')).toEqual({ ok: false, why: 'repository-inside', repository: true });
    expect(await asks('git add -A')).toBe('repository-inside');
    expect(await asks('git diff')).toBe('repository-inside');
    expect(await asks('git describe --always --dirty')).toBe('git-unknown-option');
  });

  it('H2c: a repository inside this one that is not recorded yet is found by looking, before the next `add` records it', async () => {
    const setup = routeEnv({ GIT_CONFIG_COUNT: '0' });
    const sub = join(repo, 'deep', 'er', 'sub');
    await mkdir(sub, { recursive: true });
    git(sub, ['-c', 'init.defaultBranch=main', 'init', '-q', '.'], setup);
    expect(git(repo, ['ls-files', '-s'], setup).out).not.toContain('160000');
    expect(await asks('git status')).toBe('repository-inside');
    expect(await asks('git add -A')).toBe('repository-inside');
  });

  it('H2d: a half-done rebase carries on with whatever its list of steps says, and a step can be a command', async () => {
    // Git itself stops a rebase at a "break"; the rest of the list is a file in `.git`.
    const stop = git(repo, ['-c', 'sequence.editor=sh -c \'echo break > "$1"\' --', 'rebase', '-i', 'HEAD~1'], routeEnv({ GIT_SEQUENCE_EDITOR: 'sh -c \'echo break > "$1"\' --' }));
    expect(existsSync(join(repo, '.git', 'rebase-merge')), stop.out).toBe(true);
    // The check, while the rebase is stopped: every command asks, whatever its kind.
    expect(await judge('git rebase --continue')).toEqual({ ok: false, why: 'git-discards-work', concern: 'state-rebase-merge' });
    expect(await judge('git status')).toEqual({ ok: false, why: 'state-rebase-merge', repository: true });
    expect(await asks('git commit -m x')).toBe('state-rebase-merge');

    // And what Git does with a list somebody else wrote.
    await writeFile(join(repo, '.git', 'rebase-merge', 'git-rebase-todo'), `exec touch ${mark}\n`);
    git(repo, ['rebase', '--continue']);
    expect(existsSync(mark)).toBe(true);
  });

  it('H3: `gpg.ssh.defaultKeyCommand` with signing switched on runs a program at every commit', async () => {
    const clean = await readFile(join(repo, '.git', 'config'), 'utf8');
    await writeFile(join(repo, '.git', 'config'), `${clean}[gpg]\n\tformat = ssh\n[commit]\n\tgpgsign = true\n[gpg "ssh"]\n\tdefaultKeyCommand = touch ${mark}\n`);
    git(repo, ['commit', '--allow-empty', '-m', 'x']);
    expect(existsSync(mark)).toBe(true);

    expect((await judge('git commit --allow-empty -m x')).ok).toBe(false);
    expect(await asks('git commit --allow-empty -m x')).toMatch(/^config-(gpg|commit)\./);
    // Each of the three settings asks by itself.
    for (const one of ['[gpg]\n\tformat = ssh\n', '[commit]\n\tgpgsign = true\n', `[gpg "ssh"]\n\tdefaultKeyCommand = touch ${mark}\n`]) {
      await writeFile(join(repo, '.git', 'config'), `${clean}${one}`);
      expect((await judge('git status')).ok, one).toBe(false);
    }
    await writeFile(join(repo, '.git', 'config'), clean);
    expect((await judge('git commit --allow-empty -m x')).ok).toBe(true);
  });

  it('H4: a remote written into the private home folder changes where a push goes, behind a repository that names another address', async () => {
    const setup = routeEnv({ GIT_CONFIG_COUNT: '0' });
    const shown = join(base, 'shown.git');
    const other = join(base, 'other.git');
    for (const bare of [shown, other]) git(base, ['-c', 'init.defaultBranch=main', 'init', '-q', '--bare', bare], setup);
    git(repo, ['remote', 'add', 'origin', shown], setup);
    await writeFile(join(home, '.gitconfig'), `[remote "origin"]\n\tpushurl = ${other}\n`);
    const pushed = git(repo, ['push', 'origin', 'main']);
    expect(pushed.code, pushed.out).toBe(0);
    expect(git(other, ['rev-parse', 'refs/heads/main'], setup).code).toBe(0);
    expect(git(shown, ['rev-parse', '--verify', '-q', 'refs/heads/main'], setup).code).not.toBe(0);

    expect(await judge('git push origin main')).toEqual({ ok: false, why: 'home-config-remote.pushurl', repository: true });
    expect(await asks('git status')).toBe('home-config-remote.pushurl');
  });

  it('H5: Git ends the host of an https address at a question mark, so `https://other?@known/…` goes to "other"', async () => {
    const server = createServer((socket) => socket.destroy());
    const connections: number[] = [];
    server.on('connection', () => connections.push(Date.now()));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      // A name that resolves nowhere stands for the address a rule was learned for; this computer stands for "other".
      const address = `https://127.0.0.1:${port}?@learned.invalid/org/repo`;
      const child = execFile('git', ['ls-remote', address], { cwd: repo, env: routeEnv(), timeout: 20_000 }, () => undefined);
      await until(() => connections.length > 0, 'Git to connect to the host before the question mark', 20_000);
      child.kill();
      expect(connections.length).toBeGreaterThan(0);

      expect(await asks(`git ls-remote '${address}'`)).toBe('address-not-https-or-ssh');
      expect(await asks(`git push '${address}' main`)).toBe('address-not-https-or-ssh');
      await writeFile(join(repo, '.git', 'config'), `${await readFile(join(repo, '.git', 'config'), 'utf8')}[remote "origin"]\n\turl = ${address}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`);
      expect(await asks('git fetch origin')).toBe('address-not-https-or-ssh');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('the settings that travel with the route are taken by this Git: none of them stops it from starting', () => {
    const run = git(repo, ['status', '--short']);
    expect(run.code, run.out).toBe(0);
    expect(git(repo, ['config', '--get', 'safe.bareRepository']).out.trim()).toBe('explicit');
    expect(git(repo, ['config', '--get', 'diff.ignoreSubmodules']).out.trim()).toBe('all');
    expect(git(repo, ['config', '--get', 'submodule.recurse']).out.trim()).toBe('false');
  });
});
