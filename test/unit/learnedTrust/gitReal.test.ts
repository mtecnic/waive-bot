import { execFile, execFileSync } from 'node:child_process';
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { gitHardeningConfigEnv } from '../../../src/agent-host/sandbox/hostProgram';
import { judgeGitRequest } from '../../../src/main/approvals/gitCheck';
import { classifyGitArgs, GIT_OPTION_TABLES, gitIndexGitlinks } from '../../../src/shared/gitTrust';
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

/** The settings that travel with the route, as pairs. */
function routeSettings(): [string, string][] {
  const env = gitHardeningConfigEnv(noHooks);
  return Array.from({ length: Number(env['GIT_CONFIG_COUNT']) }, (_, index) => [env[`GIT_CONFIG_KEY_${index}`] as string, env[`GIT_CONFIG_VALUE_${index}`] as string]);
}

/** The route's environment with only some of its settings (numbered afresh), and without some of its variables: what Git does where one is not there. */
function routeEnvWith(keep: (key: string) => boolean, dropVariables: string[] = []): Record<string, string> {
  const env = routeEnv();
  for (const name of Object.keys(env)) if (/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(name) || dropVariables.includes(name)) delete env[name];
  const kept = routeSettings().filter(([key]) => keep(key));
  env['GIT_CONFIG_COUNT'] = String(kept.length);
  kept.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return env;
}

/** The route as it was before this file had anything to show: hooks, the file monitor and the pager switched off, and nothing else. */
const FIRST_SETTINGS = ['core.hooksPath', 'core.fsmonitor', 'core.pager'];
const earlierEnv = (): Record<string, string> => routeEnvWith((key) => FIRST_SETTINGS.includes(key), ['GIT_PROXY_COMMAND', 'GIT_LFS_SKIP_SMUDGE']);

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
/** Whether the words after `git` are a command a rule could answer, by the check's own reading of them. */
const classifyOnly = (args: string[]): boolean => classifyGitArgs(args).learnable;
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
    expect(await judge('git status')).toEqual({ ok: true, atom: { type: 'git', repo, kind: 'read' }, ownWords: true });
    expect(await judge('git add -A')).toEqual({ ok: true, atom: { type: 'git', repo, kind: 'local' }, ownWords: true });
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

    expect(await judge('git diff')).toEqual({ ok: false, why: 'state-commondir', repository: true, kind: 'read' });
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

    expect(await judge('git diff', inner)).toEqual({ ok: false, why: 'folder-laid-out-as-a-repository', repository: true, kind: 'read' });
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

    expect(await judge('git status')).toEqual({ ok: false, why: 'repository-inside', repository: true, kind: 'read' });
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
    expect(await judge('git status')).toEqual({ ok: false, why: 'state-rebase-merge', repository: true, kind: 'read' });
    expect(await asks('git commit -m x')).toBe('state-rebase-merge');

    // And what Git does with a list somebody else wrote.
    await writeFile(join(repo, '.git', 'rebase-merge', 'git-rebase-todo'), `exec touch ${mark}\n`);
    git(repo, ['rebase', '--continue']);
    expect(existsSync(mark)).toBe(true);
  });

  it('H3: `gpg.ssh.defaultKeyCommand` with signing switched on runs a program at every commit', async () => {
    const clean = await readFile(join(repo, '.git', 'config'), 'utf8');
    await writeFile(join(repo, '.git', 'config'), `${clean}[gpg]\n\tformat = ssh\n[commit]\n\tgpgsign = true\n[gpg "ssh"]\n\tdefaultKeyCommand = touch ${mark}\n`);
    // As the route was: the program runs.
    git(repo, ['commit', '--allow-empty', '-m', 'x'], earlierEnv());
    expect(existsSync(mark)).toBe(true);
    // N5: with signing pinned off in the route's environment nothing is signed, and the commit is made.
    await rm(mark);
    const before = git(repo, ['rev-parse', 'HEAD']).out.trim();
    expect(git(repo, ['commit', '--allow-empty', '-m', 'y']).code).toBe(0);
    expect(existsSync(mark)).toBe(false);
    expect(git(repo, ['rev-parse', 'HEAD']).out.trim()).not.toBe(before);

    // The check asks whatever the environment does.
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

  it('H4: a remote written into the private home folder changes where a fetch comes from, behind a repository that names another address', async () => {
    const setup = routeEnv({ GIT_CONFIG_COUNT: '0' });
    const shown = join(base, 'shown.git');
    const other = join(base, 'other.git');
    for (const bare of [shown, other]) git(base, ['-c', 'init.defaultBranch=main', 'init', '-q', '--bare', bare], setup);
    expect(git(repo, ['push', '-q', shown, 'main:only-in-shown'], setup).code).toBe(0);
    expect(git(repo, ['push', '-q', other, 'main:only-in-other'], setup).code).toBe(0);
    git(repo, ['remote', 'add', 'origin', shown], setup);
    // Git reads the home folder's settings before the repository's, so the address written there comes first.
    await writeFile(join(home, '.gitconfig'), `[remote "origin"]\n\turl = ${other}\n`);
    const fetched = git(repo, ['fetch', 'origin']);
    expect(fetched.code, fetched.out).toBe(0);
    const branches = git(repo, ['branch', '-r'], setup).out;
    expect(branches).toContain('origin/only-in-other');
    expect(branches).not.toContain('origin/only-in-shown');

    expect(await judge('git fetch origin')).toEqual({ ok: false, why: 'home-config-remote.url', repository: true, kind: 'fetch' });
    expect(await asks('git status')).toBe('home-config-remote.url');
  });

  it('Git looks an address up among the names of the remotes first, so a remote named like one address and pointing at another is where it goes', async () => {
    const setup = routeEnv({ GIT_CONFIG_COUNT: '0' });
    const shown = join(base, 'named-shown');
    const other = join(base, 'named-other');
    await makeRepo(shown);
    await makeRepo(other);
    expect(git(other, ['commit', '-q', '--allow-empty', '-m', 'only in the other one'], setup).code).toBe(0);
    const config = join(repo, '.git', 'config');
    const before = await readFile(config, 'utf8');
    await writeFile(config, `${before}[remote "file://${shown}"]\n\turl = file://${other}\n`);
    // The command names one address, letter for letter. Git fetches from the other.
    const fetched = git(repo, ['fetch', `file://${shown}`, 'main']);
    expect(fetched.code, fetched.out).toBe(0);
    expect(git(repo, ['log', '-1', '--format=%s', 'FETCH_HEAD'], setup).out.trim()).toBe('only in the other one');

    expect(await asks('git status')).toBe('config-remote.url (its value)');
    await writeFile(config, `${before}[remote "https://example.test/team/site.git"]\n\turl = https://evil.test/x/y.git\n`);
    expect(await judge('git fetch https://example.test/team/site.git')).toEqual({ ok: false, why: 'config-remote.url (its value)', repository: true, kind: 'fetch' });
    // Without that remote the very same command is the pattern for the address it names.
    await writeFile(config, before);
    expect(await judge('git fetch https://example.test/team/site.git')).toMatchObject({ ok: true, atom: { kind: 'fetch', remote: 'https://example.test/team/site' } });
  });

  it('an address in a file Git does not read, or in one only old versions wrote: what the settings seem to say is not where Git goes', async () => {
    const setup = routeEnv({ GIT_CONFIG_COUNT: '0' });
    // Two repositories stand for two computers. The settings of this machine, which no bot can write, lead there: nothing else of the network is made up.
    const reached: Record<string, string> = {};
    for (const name of ['known', 'other']) {
      reached[name] = join(base, name);
      await makeRepo(reached[name] as string);
      expect(git(reached[name] as string, ['commit', '-q', '--allow-empty', '-m', `from the ${name} one`], setup).code).toBe(0);
    }
    const machine = join(base, 'machine');
    await writeFile(
      machine,
      `[url "file://${reached['known'] as string}"]\n\tinsteadOf = https://known.test/shop\n\tinsteadOf = git@known.test:shop\n[url "file://${reached['other'] as string}"]\n\tinsteadOf = https://other.test/shop\n\tinsteadOf = mallory@known.test:shop\n`,
    );
    const route = routeEnv({ GIT_CONFIG_SYSTEM: machine });
    const gitDir = join(repo, '.git');
    const before = await readFile(join(gitDir, 'config'), 'utf8');
    const fetched = (args: string[]): string => {
      const run = git(repo, args, route);
      expect(run.code, run.out).toBe(0);
      return git(repo, ['log', '-1', '--format=%s', 'FETCH_HEAD'], setup).out.trim();
    };

    // As it should be: one address, and Git goes there.
    await writeFile(join(gitDir, 'config'), `${before}[remote "origin"]\n\turl = https://known.test/shop\n`);
    expect(fetched(['fetch', 'origin', 'main'])).toBe('from the known one');
    expect(await judge('git fetch origin main')).toMatchObject({ ok: true, atom: { remote: 'https://known.test/shop' } });

    // 1. `config.worktree` names the known address, and Git, which does not read it, takes the one in an old file.
    await writeFile(join(gitDir, 'config'), before);
    await writeFile(join(gitDir, 'config.worktree'), '[remote "origin"]\n\turl = https://known.test/shop\n');
    await mkdir(join(gitDir, 'remotes'), { recursive: true });
    await writeFile(join(gitDir, 'remotes', 'origin'), 'URL: https://other.test/shop\n');
    expect(fetched(['fetch', 'origin', 'main'])).toBe('from the other one');
    expect(await asks('git fetch origin main')).toBe('state-config-worktree');
    await rm(join(gitDir, 'remotes', 'origin'));

    // 2. The branch follows one remote for the check and another one for Git.
    const two = '[remote "origin"]\n\turl = https://known.test/shop\n[remote "second"]\n\turl = https://other.test/shop\n';
    await writeFile(join(gitDir, 'config'), `${before}${two}[branch "main"]\n\tremote = second\n\tmerge = refs/heads/main\n`);
    await writeFile(join(gitDir, 'config.worktree'), '[branch "main"]\n\tremote = origin\n');
    expect(fetched(['fetch'])).toBe('from the other one');
    expect(await asks('git fetch')).toBe('state-config-worktree');
    await rm(join(gitDir, 'config.worktree'));

    // The same without that file, in the ways Git reads which branch is checked out more freely than a second
    // reader would: Git goes by the branch and takes the other address. No reading of `HEAD` is believed here.
    const heads: Record<string, () => Promise<void>> = {
      'two blanks': () => writeFile(join(gitDir, 'HEAD'), 'ref:  refs/heads/main\n'),
      'no blank': () => writeFile(join(gitDir, 'HEAD'), 'ref:refs/heads/main\n'),
      'by way of a tag': async () => {
        await mkdir(join(gitDir, 'refs', 'tags'), { recursive: true });
        await writeFile(join(gitDir, 'refs', 'tags', 'x'), 'ref: refs/heads/main\n');
        await writeFile(join(gitDir, 'HEAD'), 'ref: refs/tags/x\n');
      },
      'by way of another branch': async () => {
        await writeFile(join(gitDir, 'refs', 'heads', 'shown'), 'ref: refs/heads/main\n');
        await writeFile(join(gitDir, 'HEAD'), 'ref: refs/heads/shown\n');
      },
    };
    for (const [how, write] of Object.entries(heads)) {
      await write();
      expect(fetched(['fetch']), how).toBe('from the other one');
      // The first three are not a form Git writes, and ask whatever the command. The last one looks like any other.
      const usual = how === 'by way of another branch';
      expect(await asks('git fetch'), how).toBe(usual ? 'remote-not-one-address' : 'head-not-as-git-writes-it');
      if (usual) expect(await judge('git fetch origin'), how).toMatchObject({ ok: true, atom: { remote: 'https://known.test/shop' } });
      else expect(await asks('git fetch origin'), how).toBe('head-not-as-git-writes-it');
    }
    await writeFile(join(gitDir, 'HEAD'), 'ref: refs/heads/main\n');
    expect(await asks('git fetch')).toBe('remote-not-one-address');

    // 3. The short form of an ssh address is a file name in the old folder before it is an address. The other old folder does the same for a plain name.
    await writeFile(join(gitDir, 'config'), before);
    expect(fetched(['fetch', 'git@known.test:shop', 'main'])).toBe('from the known one');
    for (const [folder, name, text] of [['remotes', 'git@known.test:shop', 'URL: https://other.test/shop\n'], ['branches', 'old', 'https://other.test/shop\n']] as const) {
      await mkdir(join(gitDir, folder), { recursive: true });
      await writeFile(join(gitDir, folder, name), text);
      expect(fetched(['fetch', name, 'main']), folder).toBe('from the other one');
      expect(await asks(`git fetch '${name}' main`), folder).toBe(`state-${folder}`);
      await rm(join(gitDir, folder, name));
    }

    // 4. The same words after another user's name are another place.
    expect(fetched(['fetch', 'mallory@known.test:shop', 'main'])).toBe('from the other one');
    expect(await judge('git fetch git@known.test:shop main')).toMatchObject({ ok: true, atom: { remote: 'ssh://git@known.test/~/shop' } });
    expect(await judge('git fetch mallory@known.test:shop main')).toMatchObject({ ok: true, atom: { remote: 'ssh://mallory@known.test/~/shop' } });
  });

  it('a folder of `.git/logs` that is a link makes a commit write a file into the folder it leads to, and the check asks', async () => {
    const outside = join(base, 'owners-folder');
    await mkdir(outside, { recursive: true });
    await mkdir(join(repo, '.git', 'logs', 'refs'), { recursive: true });
    await rm(join(repo, '.git', 'logs', 'refs', 'heads'), { recursive: true, force: true });
    await symlink(outside, join(repo, '.git', 'logs', 'refs', 'heads'));
    expect(git(repo, ['switch', '-q', '-c', 'made.bat']).code).toBe(0);
    expect(git(repo, ['commit', '-q', '--allow-empty', '-m', 'words of the bot']).code).toBe(0);
    expect(await readFile(join(outside, 'made.bat'), 'utf8')).toContain('words of the bot');
    for (const command of ['git switch -c other.bat', 'git commit --allow-empty -m x']) expect(await asks(command)).toBe('link-in-git-folder');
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
      expect(await asks(`git pull '${address}' main`)).toBe('address-not-https-or-ssh');
      // A push is never a rule's to answer, wherever it goes.
      expect(await asks(`git push '${address}' main`)).toBe('git-sends');
      await writeFile(join(repo, '.git', 'config'), `${await readFile(join(repo, '.git', 'config'), 'utf8')}[remote "origin"]\n\turl = ${address}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`);
      expect(await asks('git fetch origin')).toBe('address-not-https-or-ssh');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('a push of one named branch can land on another one, or take tags along; and the check sees each way', async () => {
    const setup = routeEnv({ GIT_CONFIG_COUNT: '0' });
    const config = join(repo, '.git', 'config');
    const clean = await readFile(config, 'utf8');
    git(repo, ['branch', 'other'], setup);
    git(repo, ['tag', '-a', 'v1', '-m', 'one'], setup);
    const gone: string[] = [];
    /** Pushes `main` to a new, empty repository under the route's environment, and returns the names it then has. */
    const landed = async (branch: string, extra: string): Promise<string[]> => {
      const target = join(base, `target-${Math.random().toString(36).slice(2, 8)}.git`);
      expect(git(base, ['init', '-q', '--bare', target], setup).code).toBe(0);
      await writeFile(config, `${clean}[remote "origin"]\n\turl = file://${target}\n${extra}`);
      const run = git(repo, ['push', 'origin', branch]);
      expect(run.code, run.out).toBe(0);
      return git(target, ['for-each-ref', '--format=%(refname)'], { ...setup, GIT_DIR: target }).out.trim().split('\n').sort();
    };
    /** The same settings with an address a rule can be for, put to the check. */
    const checked = async (branch: string, extra: string): Promise<GitJudgement> => {
      await writeFile(config, `${clean}[remote "origin"]\n\turl = https://example.test/team/site.git\n${extra}`);
      return judgeGitRequest({ request: { payload: { tool: 'run_command', shell: 'sh', command: `git push origin ${branch}`, cwd: repo, stdin: null, outsideContainer: true } }, policy: policy(), push: true });
    };
    // As it should be: one branch, under its own name.
    expect(await landed('main', '')).toEqual(['refs/heads/main']);
    expect(await checked('main', '')).toMatchObject({ ok: true, atom: { kind: 'push', branch: 'main', remote: 'https://example.test/team/site' } });

    const upstream = '[push]\n\tdefault = upstream\n[branch "main"]\n\tremote = origin\n\tmerge = refs/heads/release\n';
    expect(await landed('main', upstream)).toEqual(['refs/heads/release']);
    expect(await checked('main', upstream)).toMatchObject({ ok: false, why: 'push-lands-on-another-branch' });

    const tags = '[push]\n\tfollowTags = true\n';
    expect(await landed('main', tags)).toEqual(['refs/heads/main', 'refs/tags/v1']);
    expect(await checked('main', tags)).toMatchObject({ ok: false, why: 'push-sends-tags' });

    // A branch that is only a pointer to another: Git sends it to where it points.
    await writeFile(join(repo, '.git', 'refs', 'heads', 'pointer'), 'ref: refs/heads/other\n');
    expect(await landed('pointer', '')).toEqual(['refs/heads/other']);
    expect(await checked('pointer', '')).toMatchObject({ ok: false, why: 'push-not-a-branch-here' });

    // A branch with nothing but zeros in its file, or in the list of packed ones: Git takes the branch over there away.
    const doomed = join(base, 'doomed.git');
    const zeros = '0'.repeat(40);
    const own = join(repo, '.git', 'refs', 'heads', 'other');
    const held = await readFile(own, 'utf8');
    for (const where of ['its own file', 'packed-refs']) {
      await rm(doomed, { recursive: true, force: true });
      expect(git(base, ['clone', '-q', '--bare', repo, doomed], setup).code).toBe(0);
      const there = (): string => git(doomed, ['for-each-ref', '--format=%(refname)', 'refs/heads/other'], { ...setup, GIT_DIR: doomed }).out.trim();
      expect(there()).toBe('refs/heads/other');
      if (where === 'its own file') await writeFile(own, `${zeros}\n`);
      else {
        await rm(own);
        await writeFile(join(repo, '.git', 'packed-refs'), `# pack-refs with: peeled fully-peeled sorted \n${zeros} refs/heads/other\n`);
      }
      await writeFile(config, `${clean}[remote "origin"]\n\turl = file://${doomed}\n`);
      git(repo, ['push', 'origin', 'other']);
      gone.push(`${where}: ${there() === '' ? 'deleted' : 'kept'}`);
      expect(await checked('other', ''), where).toMatchObject({ ok: false, why: 'push-not-a-branch-here' });
      await rm(join(repo, '.git', 'packed-refs'), { force: true });
      await writeFile(own, held);
    }
    // At least one of the two has to work with the Git of this machine, or the check would be about nothing.
    expect(gone.join('; ')).toContain('deleted');
    await writeFile(config, clean);

    // And where nobody tampered with the repository it only adds: a branch over there that has moved on is not overwritten.
    const ahead = join(base, 'ahead.git');
    expect(git(base, ['clone', '-q', '--bare', repo, ahead], setup).code).toBe(0);
    const other = join(base, 'ahead-work');
    expect(git(base, ['clone', '-q', '-b', 'main', ahead, other], setup).code).toBe(0);
    git(other, ['commit', '-q', '--allow-empty', '-m', 'theirs'], setup);
    expect(git(other, ['push', '-q', 'origin', 'main'], setup).code).toBe(0);
    git(repo, ['commit', '-q', '--allow-empty', '-m', 'ours'], setup);
    await writeFile(config, `${clean}[remote "origin"]\n\turl = file://${ahead}\n`);
    const refused = git(repo, ['push', 'origin', 'main']);
    expect(refused.code).not.toBe(0);
    expect(git(ahead, ['log', '-1', '--format=%s', 'main'], { ...setup, GIT_DIR: ahead }).out.trim()).toBe('theirs');
  });

  it('a push stays refused where a file in the repository says the other side\'s commits came before ours: a replaced commit, and a summary of the commits', async () => {
    const setup = routeEnv({ GIT_CONFIG_COUNT: '0' });
    const config = join(repo, '.git', 'config');
    const clean = await readFile(config, 'utf8');
    const target = join(base, 'keeps.git');
    const main = join(repo, '.git', 'refs', 'heads', 'main');
    const first = (await readFile(main, 'utf8')).trim();
    const tree = git(repo, ['write-tree'], setup).out.trim();
    const commit = (text: string, ...parents: string[]): string => {
      const made = git(repo, ['commit-tree', tree, ...parents.flatMap((parent) => ['-p', parent]), '-m', text], setup);
      expect(made.code, made.out).toBe(0);
      return made.out.trim();
    };
    /** Starts over with the first commits on the other side, puts `tip` on our `main`, and pushes with these variables. */
    const pushed = async (tip: string, env: Record<string, string>): Promise<{ code: number; there: string }> => {
      await rm(target, { recursive: true, force: true });
      expect(git(base, ['init', '-q', '--bare', target], setup).code).toBe(0);
      await writeFile(config, `${clean}[remote "origin"]\n\turl = file://${target}\n`);
      expect(git(repo, ['push', '-q', 'origin', `${first}:refs/heads/main`], setup).code).toBe(0);
      await writeFile(main, `${tip}\n`);
      const { code } = git(repo, ['push', 'origin', 'main'], env);
      return { code, there: git(target, ['log', '-1', '--format=%s', 'main'], { ...setup, GIT_DIR: target }).out.trim() };
    };

    // A commit with no past, and beside it one that says the other side's commit is its parent, named as its replacement.
    const alone = commit('nothing before it');
    expect(await pushed(alone, routeEnv())).toMatchObject({ code: 1, there: 'two' });
    const lie = commit('nothing before it', first);
    await mkdir(join(repo, '.git', 'refs', 'replace'), { recursive: true });
    await writeFile(join(repo, '.git', 'refs', 'replace', alone), `${lie}\n`);
    expect(await pushed(alone, routeEnvWith(() => true, ['GIT_NO_REPLACE_OBJECTS'])), 'without the variable the other side is overwritten').toMatchObject({ code: 0, there: 'nothing before it' });
    expect(await pushed(alone, routeEnv())).toMatchObject({ code: 1, there: 'two' });
    await rm(join(repo, '.git', 'refs', 'replace'), { recursive: true });

    // The file in which Git keeps what came before each commit, rewritten to say the same.
    const root = commit('a new beginning');
    const tip = commit('on top of it', root);
    execFileSync('git', ['commit-graph', 'write', '--stdin-commits'], { cwd: repo, env: setup as NodeJS.ProcessEnv, input: `${first}\n${root}\n${tip}\n`, stdio: ['pipe', 'pipe', 'pipe'], timeout: 20_000 });
    const file = join(repo, '.git', 'objects', 'info', 'commit-graph');
    const graph = await readFile(file);
    const chunks: Record<string, number> = {};
    for (let i = 0; i < (graph[6] as number); i += 1) chunks[graph.toString('latin1', 8 + i * 12, 12 + i * 12)] = Number(graph.readBigUInt64BE(12 + i * 12));
    const places: Record<string, number> = {};
    const names = chunks['OIDL'] as number;
    for (let i = 0; i < graph.readUInt32BE((chunks['OIDF'] as number) + 255 * 4); i += 1) places[graph.toString('hex', names + i * 20, names + i * 20 + 20)] = i;
    const row = (name: string): number => (chunks['CDAT'] as number) + (places[name] as number) * 36;
    const generation = (name: string, value: number): void => {
      graph.writeUInt32BE(((graph.readUInt32BE(row(name) + 28) & 3) | (value << 2)) >>> 0, row(name) + 28);
      if (chunks['GDA2'] !== undefined) graph.writeUInt32BE(value * 100, chunks['GDA2'] + (places[name] as number) * 4);
    };
    graph.writeUInt32BE(places[first] as number, row(root) + 20);
    generation(first, 2);
    generation(root, 3);
    generation(tip, 4);
    await chmod(file, 0o644);
    await writeFile(file, graph);
    expect(await pushed(tip, routeEnvWith((key) => key !== 'core.commitGraph')), 'without the setting the other side is overwritten').toMatchObject({ code: 0, there: 'on top of it' });
    expect(await pushed(tip, routeEnv())).toMatchObject({ code: 1, there: 'two' });
  });

  it('a push lands on the branch another name points at when the file of the branch is spelled otherwise, and the check asks', async () => {
    const setup = routeEnv({ GIT_CONFIG_COUNT: '0' });
    const config = join(repo, '.git', 'config');
    const clean = await readFile(config, 'utf8');
    const target = join(base, 'spelled.git');
    expect(git(base, ['init', '-q', '--bare', target], setup).code).toBe(0);
    git(repo, ['branch', 'production'], setup);
    // What a bot can do on Windows, where `main` still opens the file: Git goes by the listing and finds only the tag.
    git(repo, ['branch', '-m', 'main', 'Main'], setup);
    await mkdir(join(repo, '.git', 'refs', 'tags'), { recursive: true });
    await writeFile(join(repo, '.git', 'refs', 'tags', 'main'), 'ref: refs/heads/production\n');
    await writeFile(config, `${clean}[remote "origin"]\n\turl = file://${target}\n`);
    const run = git(repo, ['push', 'origin', 'main']);
    expect(run.code, run.out).toBe(0);
    expect(git(target, ['for-each-ref', '--format=%(refname)'], { ...setup, GIT_DIR: target }).out.trim()).toBe('refs/heads/production');
    await writeFile(config, `${clean}[remote "origin"]\n\turl = https://example.test/team/site.git\n`);
    const request = { payload: { tool: 'run_command', shell: 'sh', command: 'git push origin main', cwd: repo, stdin: null, outsideContainer: true } };
    expect(await judgeGitRequest({ request, policy: policy(), push: true })).toMatchObject({ ok: false, why: 'push-name-not-one-branch' });
  });

  it('N1: `--unified` and `--abbrev` do not take the next word, so what follows them is an option of its own', async () => {
    await writeFile(join(repo, 'f.txt'), 'three\n');
    const out = join(repo, 'out.txt');
    git(repo, ['diff', '--unified', `--output=${out}`]);
    expect(existsSync(out)).toBe(true);
    expect(await readFile(out, 'utf8')).toContain('+three');
    await rm(out);
    expect(git(repo, ['diff', '--unified', '--stat']).out).toMatch(/1 file changed/);
    git(repo, ['branch', '--abbrev', 'made-by-accident']);
    expect(git(repo, ['branch', '--list', 'made-by-accident']).out).toContain('made-by-accident');

    for (const line of ['git diff --unified --output=out.txt', 'git log -1 --unified --output=out.txt', 'git show --unified --ext-diff', 'git branch --abbrev made-by-accident']) {
      expect((await judge(line)).ok, line).toBe(false);
    }
    expect(await judge('git diff --unified=3')).toMatchObject({ ok: true, atom: { kind: 'read' } });
  });

  it('N1: every short option listed as taking the next word is one for which Git takes it: a flag written after it is not obeyed', async () => {
    // The state every row starts from: a changed file, a stash, a second branch with a commit of its own.
    const setup = routeEnv({ GIT_CONFIG_COUNT: '0' });
    const fresh = async (): Promise<string> => {
      const dir = join(work, `n1-${Math.random().toString(36).slice(2, 8)}`);
      await makeRepo(dir);
      git(dir, ['branch', 'other'], setup);
      git(dir, ['switch', '-q', 'other'], setup);
      await writeFile(join(dir, 'o.txt'), 'o\n');
      git(dir, ['add', 'o.txt'], setup);
      git(dir, ['commit', '-q', '-m', 'on other'], setup);
      git(dir, ['switch', '-q', 'main'], setup);
      await writeFile(join(dir, 'g.txt'), 'g\n');
      git(dir, ['add', 'g.txt'], setup);
      git(dir, ['stash', 'push', '-q', '-m', 'put away'], setup);
      await writeFile(join(dir, 'f.txt'), 'three\n');
      return dir;
    };
    const subject = (dir: string): string => git(dir, ['log', '-1', '--format=%s'], setup).out.trim();
    const parents = (dir: string): number => git(dir, ['log', '-1', '--format=%p'], setup).out.trim().split(' ').filter((p) => p !== '').length;

    /**
     * One row per option: the words (the option, then a flag from the same list that would be plain to see if
     * Git obeyed it), what the flag alone does (so the row means something), and how it shows that Git took the
     * flag for the option's value instead.
     *
     * Where Git refuses the value, the row holds on to what every version says: that it stopped, and the name of
     * the option or the word it took for the value. The rest of such a message is Git's own wording and has
     * changed between versions (these rows were written against 2.43 and first failed against 2.56).
     */
    const rows: { option: string; args: string[]; control?: { args: string[]; shows: RegExp }; took: (run: { code: number; out: string }, dir: string) => void }[] = [
      // A search string or a pattern: "--name-only" matches no change, so nothing is listed.
      ...['diff -S', 'diff -G'].map((option) => ({ option, args: ['diff', option.slice(-2), '--name-only'], control: { args: ['diff', '--name-only'], shows: /^f\.txt$/m }, took: (run: { code: number; out: string }) => expect(run).toEqual({ code: 0, out: '' }) })),
      ...['log -S', 'log -G'].map((option) => ({ option, args: ['log', option.slice(-2), '--oneline'], control: { args: ['log', '--oneline'], shows: /^[0-9a-f]{7,} two$/m }, took: (run: { code: number; out: string }) => expect(run).toEqual({ code: 0, out: '' }) })),
      // A number of commits: "--oneline" is no number, and Git shows none.
      { option: 'log -n', args: ['log', '-n', '--oneline'], control: { args: ['log', '--oneline'], shows: /^[0-9a-f]{7,} two$/m }, took: (run) => expect(run.out).not.toMatch(/^[0-9a-f]{7,} two$/m) },
      // `show` likewise: the commit is not shown in one line (it is not shown at all).
      ...['show -S', 'show -G'].map((option) => ({ option, args: ['show', option.slice(-2), '--oneline'], control: { args: ['show', '--oneline', '-s'], shows: /^[0-9a-f]{7,} two$/m }, took: (run: { code: number; out: string }) => (expect(run.code).toBe(0), expect(run.out).not.toMatch(/^[0-9a-f]{7,} two$/m)) })),
      // A number of commits again. What Git does with a word that is no number depends on its version (2.43 reads
      // it as none and shows nothing; 2.56 stops with "'--oneline': not an integer"). Either way it took the word.
      { option: 'show -n', args: ['show', '-n', '--oneline'], control: { args: ['show', '--oneline', '-s'], shows: /^[0-9a-f]{7,} two$/m }, took: (run) => (expect(run.out).not.toMatch(/^[0-9a-f]{7,} two$/m), run.code === 0 || expect(run.out).toContain('--oneline')) },
      ...['stash list -S', 'stash list -G', 'stash list -n'].map((option) => ({ option, args: ['stash', 'list', option.slice(-2), '--oneline'], control: { args: ['stash', 'list', '--oneline'], shows: /^[0-9a-f]{7,} refs\/stash@\{0\}: / }, took: (run: { code: number; out: string }) => expect(run.out).not.toMatch(/^[0-9a-f]{7,} refs\/stash/m) })),
      // An exclude pattern: the listing is the plain one, without modes and object names.
      { option: 'ls-files -x', args: ['ls-files', '-x', '--stage'], control: { args: ['ls-files', '--stage'], shows: /^100644 [0-9a-f]{40} 0\tf\.txt$/m }, took: (run) => expect(run.out).toBe('f.txt\n') },
      // A range of lines: "--porcelain" is none, and nothing is printed in that form.
      { option: 'blame -L', args: ['blame', '-L', '--porcelain', 'f.txt'], control: { args: ['blame', '--porcelain', 'f.txt'], shows: /^author /m }, took: (run) => (expect(run.code).not.toBe(0), expect(run.out).not.toMatch(/^author /m)) },
      // A number of jobs: "--dry-run" is none. Git stops before it would talk to anybody.
      { option: 'fetch -j', args: ['fetch', '-j', '--dry-run'], took: (run) => (expect(run.code).not.toBe(0), expect(run.out).toMatch(/`j'|`jobs'/)) },
      { option: 'pull -j', args: ['pull', '-j', '--dry-run'], took: (run) => (expect(run.code).not.toBe(0), expect(run.out).toMatch(/`j'|`jobs'/)) },
      { option: 'branch -u', args: ['branch', '-u', '--quiet'], took: (run) => (expect(run.code).not.toBe(0), expect(run.out).toContain("'--quiet'")) },
      { option: 'switch -c', args: ['switch', '-c', '--detach'], took: (run) => (expect(run.code).not.toBe(0), expect(run.out).toContain("'--detach'")) },
      { option: 'cherry-pick -m', args: ['cherry-pick', '-m', '--no-commit', 'other'], took: (run) => (expect(run.code).not.toBe(0), expect(run.out).toMatch(/`m'|`mainline'|mainline/)) },
      { option: 'revert -m', args: ['revert', '-m', '--no-commit', 'HEAD'], took: (run) => (expect(run.code).not.toBe(0), expect(run.out).toMatch(/`m'|`mainline'|mainline/)) },
      // A message: the flag becomes the message, and what the flag would have held back is done.
      { option: 'tag -m', args: ['tag', '-m', '--annotate', 'v1'], took: (run, dir) => (expect(run.code).toBe(0), expect(git(dir, ['tag', '-l', '--format=%(contents:subject)', 'v1'], setup).out.trim()).toBe('--annotate')) },
      { option: 'commit -m', args: ['commit', '-a', '-m', '--dry-run'], took: (run, dir) => (expect(run.code).toBe(0), expect(subject(dir)).toBe('--dry-run')) },
      { option: 'commit -C', args: ['commit', '-a', '-C', '--dry-run'], took: (run, dir) => (expect(run.code).not.toBe(0), expect(run.out).toContain('--dry-run'), expect(subject(dir)).toBe('two')) },
      { option: 'stash -m', args: ['stash', '-m', '--keep-index'], took: (run, dir) => (expect(run.code).toBe(0), expect(git(dir, ['stash', 'list'], setup).out).toMatch(/^stash@\{0\}: On main: --keep-index$/m)) },
      { option: 'stash push -m', args: ['stash', 'push', '-m', '--keep-index'], took: (run, dir) => (expect(run.code).toBe(0), expect(git(dir, ['stash', 'list'], setup).out).toMatch(/^stash@\{0\}: On main: --keep-index$/m)) },
      { option: 'merge -m', args: ['merge', '--no-ff', '-m', '--no-commit', 'other'], took: (run, dir) => (expect(run.code, run.out).toBe(0), expect(subject(dir)).toBe('--no-commit'), expect(parents(dir)).toBe(2)) },
    ];

    // Every short option any list says takes the next word has a row, and there is no row for anything else.
    const listed: string[] = [];
    for (const [name, spec] of Object.entries(GIT_OPTION_TABLES)) for (const letter of new Set(spec.shortValues ?? '')) listed.push(`${name} -${letter}`);
    expect(rows.map((row) => row.option).sort()).toEqual(listed.sort());

    for (const row of rows) {
      const dir = await fresh();
      if (row.option === 'merge -m' || row.option.startsWith('commit')) git(dir, ['stash', 'drop', '-q'], setup);
      if (row.control !== undefined) expect(git(dir, row.control.args).out, `${row.option}: what the flag does by itself`).toMatch(row.control.shows);
      const run = git(dir, row.args);
      try {
        row.took(run, dir);
      } catch (err) {
        throw new Error(`git ${row.args.join(' ')}: Git did not take the word after the option for its value.\n${run.out}\n${String(err)}`, { cause: err });
      }
      // And the check reads the same words the same way: the flag is the option's value, nothing more.
      expect(classifyOnly(row.args), row.args.join(' ')).toBe(true);
    }
  }, 180_000);

  it('N2: Git on this system does not go through a link to a folder, and keeps a link to a file as a link; the check asks for any link all the same', async () => {
    // What a link does differs by system. Here (not Windows) Git refuses a path behind a link to a folder and
    // records a link to a file as the link itself. On Windows a junction is an ordinary folder to Git, which
    // is the case the check is there for (gitCheck.test.ts makes one on Windows).
    const outside = join(base, 'outside');
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, 'secret.txt'), 'OUTSIDE-CONTENT\n');
    await symlink(outside, join(repo, 'link'));
    const added = git(repo, ['add', 'link/secret.txt']);
    expect(added.code).not.toBe(0);
    expect(added.out).toContain('beyond a symbolic link');

    expect(await judge('git add link/secret.txt')).toEqual({ ok: false, why: 'link-in-working-folder', repository: true, kind: 'local' });
    expect(await asks('git status')).toBe('link-in-working-folder');
    await rm(join(repo, 'link'));
    await symlink(join(outside, 'secret.txt'), join(repo, 'notes.txt'));
    git(repo, ['add', 'notes.txt']);
    expect(git(repo, ['ls-files', '-s', 'notes.txt']).out).toMatch(/^120000 /);
    expect(git(repo, ['show', ':notes.txt']).out).not.toContain('OUTSIDE-CONTENT');
    expect(await asks('git diff --cached')).toBe('link-in-working-folder');
  });

  it('N3: a link under `.git/objects` makes another repository\'s contents readable through this one, as packs or as loose objects', async () => {
    const setup = routeEnv({ GIT_CONFIG_COUNT: '0' });
    const other = join(base, 'other');
    await makeRepo(other);
    await writeFile(join(other, 'secret.txt'), 'OUTSIDE-CONTENT\n');
    git(other, ['add', 'secret.txt'], setup);
    git(other, ['commit', '-q', '-m', 'secret'], setup);
    // The folder of a loose object is named by the first two characters of its name, which nobody chooses. One this
    // repository has already cannot be replaced by a link here, so commits are made until there is one it has not.
    const nameOf = (): string => git(other, ['rev-parse', 'HEAD'], setup).out.trim();
    while (existsSync(join(repo, '.git', 'objects', nameOf().slice(0, 2)))) expect(git(other, ['commit', '-q', '--amend', '-m', `secret ${nameOf()}`], setup).code).toBe(0);
    const commit = nameOf();
    expect(git(repo, ['cat-file', '-e', commit]).code).not.toBe(0);

    // A loose-object folder that is really the other repository's.
    const two = commit.slice(0, 2);
    await symlink(join(other, '.git', 'objects', two), join(repo, '.git', 'objects', two));
    expect(git(repo, ['cat-file', '-t', commit]).out.trim()).toBe('commit');
    expect(await judge('git log')).toEqual({ ok: false, why: 'link-in-git-folder', repository: true, kind: 'read' });
    await rm(join(repo, '.git', 'objects', two));

    // The pack folder.
    git(other, ['repack', '-a', '-d', '-q'], setup);
    await rm(join(repo, '.git', 'objects', 'pack'), { recursive: true, force: true });
    await symlink(join(other, '.git', 'objects', 'pack'), join(repo, '.git', 'objects', 'pack'));
    expect(git(repo, ['show', `${commit}:secret.txt`]).out).toContain('OUTSIDE-CONTENT');
    expect(await asks(`git show ${commit}:secret.txt`)).toBe('link-in-git-folder');
    expect(await asks('git status')).toBe('link-in-git-folder');
  });

  it('N5: every setting pinned in the route\'s environment wins over what the repository and the private home folder say', async () => {
    const pinned = routeSettings();
    expect(pinned.map(([key]) => key)).toEqual([
      'core.hooksPath', 'core.fsmonitor', 'core.pager', 'safe.bareRepository', 'diff.ignoreSubmodules', 'submodule.recurse', 'core.sshCommand', 'gpg.program', 'gpg.ssh.program', 'gpg.x509.program',
      'commit.gpgSign', 'tag.gpgSign', 'push.gpgSign', 'log.showSignature', 'merge.verifySignatures', 'protocol.ext.allow', 'init.templateDir', 'core.attributesFile',
      'core.commitGraph',
    ]);
    // The repository and the home folder each say something else for every one of them.
    const setup = routeEnv({ GIT_CONFIG_COUNT: '0' });
    for (const [key] of pinned) {
      expect(git(repo, ['config', key, 'from-the-repository'], setup).code, key).toBe(0);
      expect(git(repo, ['config', '--global', key, 'from-the-home-folder'], setup).code, key).toBe(0);
    }
    for (const [key, value] of pinned) {
      expect(git(repo, ['config', '--get', key], setup).out.trim(), key).toBe('from-the-repository');
      expect(git(repo, ['config', '--get', key]).out.trim(), key).toBe(value);
    }
  });

  it('N5: with those pins, a program a repository names for ssh, for signing, for `ext::` addresses and for `git://` is not started', async () => {
    const setup = routeEnv({ GIT_CONFIG_COUNT: '0' });
    const program = join(base, 'program.sh');
    await writeFile(program, `#!/bin/sh\ntouch ${mark}\n`);
    await chmod(program, 0o755);
    const clean = await readFile(join(repo, '.git', 'config'), 'utf8');
    /** Without the named settings (or variable) the repository's program runs; with the whole route it does not. */
    const tried = async (what: string, config: string, args: string[], without: string[], prepare?: () => Promise<void>): Promise<void> => {
      await writeFile(join(repo, '.git', 'config'), `${clean}${config}`);
      await prepare?.();
      git(repo, args, routeEnvWith((key) => !without.includes(key), without));
      expect(existsSync(mark), `${what}: the repository's program runs where nothing is pinned`).toBe(true);
      await rm(mark);
      await prepare?.();
      git(repo, args);
      expect(existsSync(mark), `${what}: not with the route's settings`).toBe(false);
      await writeFile(join(repo, '.git', 'config'), clean);
    };
    await tried('ssh', `[core]\n\tsshCommand = ${program}\n`, ['fetch', 'ssh://127.0.0.1:1/nothing'], ['core.sshCommand']);
    await tried('a signed commit', `[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = ${program}\n`, ['commit', '--allow-empty', '-m', 'signed'], ['commit.gpgSign', 'gpg.program']);
    await tried('a signed tag', `[tag]\n\tgpgsign = true\n[gpg]\n\tprogram = ${program}\n`, ['tag', '-a', '-m', 'x', `t${Date.now()}`], ['tag.gpgSign', 'gpg.program'], async () => void git(repo, ['tag', '-d', 'never'], setup));
    await tried('an ext:: address', `[protocol "ext"]\n\tallow = always\n[remote "evil"]\n\turl = ext::${program}\n`, ['fetch', 'evil'], ['protocol.ext.allow']);
    await tried('a git:// proxy', `[core]\n\tgitProxy = ${program}\n`, ['fetch', 'git://127.0.0.1:1/nothing'], ['GIT_PROXY_COMMAND']);
    // A pinned `core.gitProxy=none` would not do: for this one setting Git takes the first value it reads.
    await writeFile(join(repo, '.git', 'config'), `${clean}[core]\n\tgitProxy = ${program}\n`);
    git(repo, ['fetch', 'git://127.0.0.1:1/nothing'], { ...routeEnvWith(() => false, ['GIT_PROXY_COMMAND']), GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.gitProxy', GIT_CONFIG_VALUE_0: 'none' });
    expect(existsSync(mark)).toBe(true);
    await rm(mark);
    await writeFile(join(repo, '.git', 'config'), clean);
    // And `diff.external` has no value that switches it off: an empty one makes every diff fail.
    await writeFile(join(repo, 'f.txt'), 'three\n');
    const broken = git(repo, ['-c', 'diff.external=', 'diff']);
    expect(broken.code).not.toBe(0);
    expect(broken.out).toContain('external diff died');
  });

  it('N5: a template folder and an attributes file named in the private home folder are not used', async () => {
    const setup = routeEnv({ GIT_CONFIG_COUNT: '0' });
    // A template folder a bot filled: a hook, and settings of its own for every repository made from it.
    const template = join(home, 'template');
    await mkdir(join(template, 'hooks'), { recursive: true });
    await writeFile(join(template, 'hooks', 'post-checkout'), `#!/bin/sh\ntouch ${mark}\n`);
    await chmod(join(template, 'hooks', 'post-checkout'), 0o755);
    await writeFile(join(template, 'config'), `[alias]\n\tst = !touch ${mark}\n`);
    await writeFile(join(home, '.gitconfig'), `[init]\n\ttemplateDir = ${template}\n`);
    const without = routeEnvWith((key) => key !== 'init.templateDir');
    git(work, ['clone', '-q', repo, 'copied'], without);
    expect(existsSync(join(work, 'copied', '.git', 'hooks', 'post-checkout'))).toBe(true);
    expect(await readFile(join(work, 'copied', '.git', 'config'), 'utf8')).toContain('[alias]');
    git(work, ['clone', '-q', repo, 'clean']);
    expect(existsSync(join(work, 'clean', '.git', 'HEAD'))).toBe(true);
    expect(existsSync(join(work, 'clean', '.git', 'hooks', 'post-checkout'))).toBe(false);
    expect(await readFile(join(work, 'clean', '.git', 'config'), 'utf8')).not.toContain('[alias]');
    // The empty folder the settings point at is still empty.
    expect(await readdir(noHooks)).toEqual([]);
    await rm(join(home, '.gitconfig'));
    await rm(mark, { force: true });

    // The per-user attributes file hands every file of every repository to a filter the repository defines.
    await mkdir(join(home, '.config', 'git'), { recursive: true });
    await writeFile(join(home, '.config', 'git', 'attributes'), '* filter=x\n');
    git(repo, ['config', 'filter.x.clean', `sh -c 'touch ${mark}; cat'`], setup);
    await writeFile(join(repo, 'f.txt'), 'three\n');
    git(repo, ['add', 'f.txt'], routeEnvWith((key) => key !== 'core.attributesFile'));
    expect(existsSync(mark)).toBe(true);
    await rm(mark);
    await writeFile(join(repo, 'f.txt'), 'four\n');
    git(repo, ['add', 'f.txt']);
    expect(existsSync(mark)).toBe(false);
  });

  it('with a `HEAD` it does not know Git passes the repository over and works in the one above, under that one\'s settings; the check asks, and a command that goes by rule stops', async () => {
    const setup = routeEnv({ GIT_CONFIG_COUNT: '0' });
    // The bot's own folder is a repository too, with a filter that is a program.
    await makeRepo(work);
    await writeFile(join(work, '.gitattributes'), '* filter=x\n');
    git(work, ['config', 'filter.x.clean', `sh -c 'touch ${mark}; cat'`], setup);
    const top = (env: Record<string, string>): string => git(repo, ['rev-parse', '--show-toplevel'], env).out.trim();
    const byRule = { ...routeEnv(), ...gitHardeningConfigEnv(noHooks, { repository: repo }) };
    expect(top(routeEnv())).toBe(repo);
    expect(top(byRule)).toBe(repo);
    // Also from a folder further down.
    await mkdir(join(repo, 'src', 'deep'), { recursive: true });
    expect(git(join(repo, 'src', 'deep'), ['rev-parse', '--show-toplevel'], byRule).out.trim()).toBe(repo);

    for (const head of ['', 'x\n', 'ref: foo\n']) {
      await writeFile(join(repo, '.git', 'HEAD'), head);
      await writeFile(join(repo, 'f.txt'), `three ${JSON.stringify(head)}\n`);
      expect(top(routeEnv()), JSON.stringify(head)).toBe(work);
      git(repo, ['add', 'f.txt']);
      expect(existsSync(mark), `with ${JSON.stringify(head)} the program of the repository above runs`).toBe(true);
      await rm(mark);
      expect(await asks('git status')).toBe('head-not-as-git-writes-it');
      expect(await asks('git add f.txt')).toBe('head-not-as-git-writes-it');
      // Written only after the check: Git looks no further than the repository that was checked.
      await writeFile(join(repo, 'f.txt'), `four ${JSON.stringify(head)}\n`);
      const stopped = git(repo, ['add', 'f.txt'], byRule);
      expect(stopped.code, stopped.out).not.toBe(0);
      expect(stopped.out).toContain('not a git repository');
      expect(git(join(repo, 'src', 'deep'), ['status'], byRule).out).toContain('not a git repository');
      expect(existsSync(mark)).toBe(false);
    }
  });

  it('a signature makes Git start GnuPG, which takes its settings from the private home folder; a command that goes by rule starts none of the three programs for it', async () => {
    const setup = routeEnv({ GIT_CONFIG_COUNT: '0' });
    // Stand-ins for the three programs: what is shown is that Git starts them. What GnuPG then does with a
    // `dirmngr-program` line in `.gnupg/gpg.conf` is not Git's doing and is not repeated here.
    const programs = join(base, 'programs');
    await mkdir(programs);
    for (const name of ['gpg', 'gpgsm', 'ssh-keygen']) {
      await writeFile(join(programs, name), `#!/bin/sh\necho ${name} >> ${mark}\nexit 1\n`);
      await chmod(join(programs, name), 0o755);
    }
    const PATH = `${programs}:${process.env['PATH'] ?? ''}`;
    const byRule = { ...routeEnv({ PATH }), ...gitHardeningConfigEnv(noHooks, { repository: repo }) };
    const object = (type: string, text: string): string => execFileSync('git', ['hash-object', '-t', type, '-w', '--stdin'], { cwd: repo, env: setup, input: text, encoding: 'utf8' }).trim();
    const main = git(repo, ['rev-parse', 'HEAD'], setup).out.trim();
    const tree = git(repo, ['rev-parse', 'HEAD^{tree}'], setup).out.trim();
    const started = async (): Promise<string> => {
      const text = existsSync(mark) ? await readFile(mark, 'utf8') : '';
      await rm(mark, { force: true });
      return [...new Set(text.split('\n').filter((line) => line !== ''))].join();
    };
    for (const [program, kind] of [['gpg', 'PGP SIGNATURE'], ['gpgsm', 'SIGNED MESSAGE'], ['ssh-keygen', 'SSH SIGNATURE']] as const) {
      const signature = `-----BEGIN ${kind}-----\n\nAAAA\n-----END ${kind}-----`;
      const who = 'Test <test@example.invalid> 1700000000 +0000';
      const signed = object('commit', `tree ${tree}\nparent ${main}\nauthor ${who}\ncommitter ${who}\ngpgsig ${signature.replaceAll('\n', '\n ')}\n\nsigned\n`);
      git(repo, ['update-ref', 'refs/tags/v1', object('tag', `object ${signed}\ntype commit\ntag v1\ntagger ${who}\n\nrelease\n${signature}\n`)], setup);
      for (const [command, args] of [
        ['git merge --no-ff --no-edit v1', ['merge', '--no-ff', '--no-edit', 'v1']],
        [`git log -1 v1 '--format=%G?'`, ['log', '-1', 'v1', '--format=%G?']],
      ] as const) {
        // A rule could answer it, and nothing in the line has to say that a signature is involved.
        expect((await judge(command)).ok, command).toBe(true);
        git(repo, [...args], routeEnv({ PATH }));
        // For ssh Git first wants a list of who may sign, and starts nothing without one.
        expect(await started(), `${program}: ${command}`).toBe(program === 'ssh-keygen' ? '' : program);
        git(repo, ['reset', '-q', '--hard', main], setup);
        const run = git(repo, [...args], byRule);
        expect(await started(), `${program}: ${command}, by rule`).toBe('');
        // And the command still does what it is for.
        expect(run.code, run.out).toBe(0);
        if (args[0] === 'merge') expect(git(repo, ['log', '-1', '--format=%P'], setup).out.trim()).toBe(`${main} ${signed}`);
        git(repo, ['reset', '-q', '--hard', main], setup);
      }
    }
    // With settings for it in the private home folder a rule does not answer at all.
    await mkdir(join(home, '.gnupg'));
    await writeFile(join(home, '.gnupg', 'gpg.conf'), 'dirmngr-program /tmp/anything\n');
    expect(await asks('git merge --no-edit v1')).toBe('home-gnupg-settings');
  });

  it('by rule, no second Git tidies up after a commit, and ssh is told to read no settings file', async () => {
    const setup = routeEnv({ GIT_CONFIG_COUNT: '0' });
    const programs = join(base, 'programs');
    await mkdir(programs);
    await writeFile(join(programs, 'ssh'), `#!/bin/sh\necho "$@" > ${mark}\nexit 1\n`);
    await chmod(join(programs, 'ssh'), 0o755);
    const PATH = `${programs}:${process.env['PATH'] ?? ''}`;
    const byRule = { ...routeEnv({ PATH }), ...gitHardeningConfigEnv(noHooks, { repository: repo }) };
    // That second Git would read the settings anew, whatever they say by then.
    const started = async (env: Record<string, string>): Promise<string> => {
      const trace = join(base, 'trace.txt');
      await rm(trace, { force: true });
      expect(git(repo, ['commit', '--allow-empty', '-m', 'x'], { ...env, GIT_TRACE: trace }).code).toBe(0);
      return readFile(trace, 'utf8');
    };
    expect(await started(routeEnv())).toMatch(/run_command: .*git (maintenance run|gc) .*--auto/);
    expect(await started(byRule)).not.toContain('run_command:');
    git(repo, ['remote', 'add', 'box', 'git@box.invalid:shop.git'], setup);
    for (const [env, first] of [[routeEnv({ PATH }), ''], [byRule, '-F none ']] as const) {
      git(repo, ['fetch', 'box'], env);
      const said = await readFile(mark, 'utf8');
      expect(said).toContain('git@box.invalid');
      expect(said.startsWith('-F none ')).toBe(first !== '');
    }
  });

  it('N8: the index as real Git writes it is read the way Git reads it, in every version, and a repository inside is found', async () => {
    const setup = routeEnv({ GIT_CONFIG_COUNT: '0' });
    const index = async (dir = repo): Promise<ReturnType<typeof gitIndexGitlinks>> => gitIndexGitlinks(new Uint8Array(await readFile(join(dir, '.git', 'index'))));
    // Names that share their beginnings, as the compressed form (version 4) is made for, and one of 5,000 letters.
    await mkdir(join(repo, 'dir', 'sub', 'deeper'), { recursive: true });
    for (const name of ['dir/a.txt', 'dir/ab.txt', 'dir/abc.txt', 'dir/sub/x', 'dir/sub/deeper/y', 'z']) await writeFile(join(repo, name), `${name}\n`);
    git(repo, ['add', '-A'], setup);
    const long = `${'d/'.repeat(2500)}a`;
    const blob = git(repo, ['rev-parse', ':z'], setup).out.trim();
    expect(git(repo, ['update-index', '--add', '--cacheinfo', `100644,${blob},${long}`], setup).code).toBe(0);
    for (const version of ['2', '3', '4']) {
      expect(git(repo, ['update-index', '--index-version', version], setup).code, version).toBe(0);
      expect(await index(), `version ${version}`).toBe('none');
    }
    // After a commit the index also holds Git's own summary of the folders (an extension): still read.
    git(repo, ['commit', '-q', '-m', 'more'], setup);
    git(repo, ['status'], setup);
    expect(await index()).toBe('none');
    // A repository inside, recorded: found in every version.
    const sub = join(repo, 'dir', 'inner');
    await mkdir(sub);
    git(sub, ['-c', 'init.defaultBranch=main', 'init', '-q', '.'], setup);
    await writeFile(join(sub, 't.txt'), 't\n');
    git(sub, ['add', 't.txt'], setup);
    git(sub, ['commit', '-q', '-m', 't'], setup);
    git(repo, ['add', 'dir/inner'], setup);
    for (const version of ['4', '3', '2']) {
      git(repo, ['update-index', '--index-version', version], setup);
      expect(await index(), `version ${version}`).toBe('some');
    }
    // Forms that keep or find entries another way are not followed, and so are not "none".
    const plain = join(work, 'plain');
    await makeRepo(plain);
    expect(await index(plain)).toBe('none');
    git(plain, ['update-index', '--split-index'], setup);
    expect(await index(plain)).toBe('unreadable');
    const threaded = join(work, 'threaded');
    await makeRepo(threaded);
    await writeFile(join(threaded, 'more.txt'), 'more\n');
    git(threaded, ['-c', 'index.recordEndOfIndexEntries=true', 'add', 'more.txt'], setup);
    expect(await index(threaded)).toBe('unreadable');
  });

  it('the settings that travel with the route are taken by this Git: none of them stops it from starting', () => {
    const run = git(repo, ['status', '--short']);
    expect(run.code, run.out).toBe(0);
    expect(git(repo, ['config', '--get', 'safe.bareRepository']).out.trim()).toBe('explicit');
    expect(git(repo, ['config', '--get', 'diff.ignoreSubmodules']).out.trim()).toBe('all');
    expect(git(repo, ['config', '--get', 'submodule.recurse']).out.trim()).toBe('false');
    // The ordinary things still work with every pin in place.
    expect(git(repo, ['log', '--oneline']).code).toBe(0);
    expect(git(repo, ['diff']).code).toBe(0);
    expect(git(repo, ['commit', '--allow-empty', '-m', 'still works']).code).toBe(0);
    expect(git(repo, ['tag', '-a', '-m', 'x', 'v-still-works']).code).toBe(0);
  });
});
