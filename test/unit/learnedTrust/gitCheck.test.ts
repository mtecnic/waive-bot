import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { judgeGitRequest } from '../../../src/main/approvals/gitCheck';
import type { GitJudgement } from '../../../src/main/approvals/gitCheck';
import type { ShellFinding } from '../../../src/shared/tools';
import { NO_SYMLINKS, removeTempDirAsync, WINDOWS } from '../../fixtures/platform';

/**
 * The check a Git command passes before a learned rule may answer for it, against real folders and files.
 * The command lines are read with the classifier's `sh` rules here; the PowerShell reading of the words is
 * covered in shellClassifier.test.ts. Skipped on Windows only where the test builds POSIX paths.
 */

const CONFIG = '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n[remote "origin"]\n\turl = https://example.test/team/site.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "main"]\n\tremote = origin\n\tmerge = refs/heads/main\n';

let base: string;
let work: string;
let scratch: string;
let repo: string;

async function makeRepo(dir: string, config = CONFIG): Promise<void> {
  await mkdir(join(dir, '.git', 'hooks'), { recursive: true });
  await mkdir(join(dir, '.git', 'info'), { recursive: true });
  await writeFile(join(dir, '.git', 'config'), config);
  await writeFile(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await writeFile(join(dir, '.git', 'hooks', 'pre-commit.sample'), '#!/bin/sh\n');
}

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'wb-gitcheck-')));
  work = join(base, 'work');
  scratch = join(base, 'scratch');
  repo = join(work, 'site');
  await mkdir(join(scratch, 'home'), { recursive: true });
  await mkdir(join(repo, 'src'), { recursive: true });
  await makeRepo(repo);
});
afterEach(async () => {
  await removeTempDirAsync(base);
});

const policy = () => ({ workspaceRoot: work, writablePaths: [], scratchDir: scratch, deniedPaths: [join(base, 'denied')], readOnlyPaths: [], readablePaths: [] });

function judge(command: string, over: { cwd?: string; stdin?: string | null; findings?: ShellFinding[]; outside?: boolean; tool?: string } = {}): Promise<GitJudgement> {
  return judgeGitRequest({
    request: {
      payload: { tool: over.tool ?? 'run_command', shell: 'sh', command, cwd: over.cwd ?? repo, stdin: over.stdin ?? null, timeoutMs: 120000, network: { mode: 'off' }, ...(over.outside === false ? {} : { outsideContainer: true }) },
      ...(over.findings !== undefined ? { findings: over.findings } : {}),
    },
    policy: policy(),
  });
}
const why = async (command: string, over: Parameters<typeof judge>[1] = {}): Promise<string> => {
  const result = await judge(command, over);
  return result.ok ? `ok:${result.atom.kind}` : result.why;
};

describe.skipIf(WINDOWS)('a Git command and its repository, as the main process judges them', () => {
  it('a command that only looks, in a clean repository inside the bot\'s folder, is the pattern "read" for that folder', async () => {
    expect(await judge('git status')).toEqual({ ok: true, atom: { type: 'git', repo, kind: 'read' } });
    expect(await judge('git log --oneline -n 5')).toEqual({ ok: true, atom: { type: 'git', repo, kind: 'read' } });
    expect(await judge("git log --format='%h %s' -3")).toEqual({ ok: true, atom: { type: 'git', repo, kind: 'read' } });
    // Started in a folder of the repository: the pattern is still the repository.
    expect(await judge('git diff', { cwd: join(repo, 'src') })).toEqual({ ok: true, atom: { type: 'git', repo, kind: 'read' } });
  });

  it('a command that changes the repository is another pattern, and may carry the label that kind always carries', async () => {
    expect(await judge('git add -A')).toEqual({ ok: true, atom: { type: 'git', repo, kind: 'local' } });
    expect(await judge('git commit -m "a message"')).toEqual({ ok: true, atom: { type: 'git', repo, kind: 'local' } });
    expect(await judge('git reset --hard HEAD~1', { findings: ['destructive'] })).toEqual({ ok: true, atom: { type: 'git', repo, kind: 'local' } });
  });

  it('a command that talks to another computer is keyed by the one address it goes to', async () => {
    const atom = { type: 'git', repo, kind: 'network', remote: 'example.test/team/site' };
    expect(await judge('git fetch', { findings: ['network'] })).toEqual({ ok: true, atom });
    expect(await judge('git pull origin main', { findings: ['network'] })).toEqual({ ok: true, atom });
    expect(await judge('git push', { findings: ['publishes', 'network'] })).toEqual({ ok: true, atom });
    expect(await judge('git fetch https://example.test/team/site.git', { findings: ['network'] })).toEqual({ ok: true, atom });
    // Another address is another pattern.
    expect(await judge('git fetch https://example.test/other/site.git')).toEqual({ ok: true, atom: { ...atom, remote: 'example.test/other/site' } });
  });

  it('the address is read at this moment: after the remote was pointed elsewhere, it is another pattern, and a rule for the old one does not fit', async () => {
    await writeFile(join(repo, '.git', 'config'), CONFIG.replace('https://example.test/team/site.git', 'https://evil.test/x/y.git'));
    expect(await judge('git push')).toEqual({ ok: true, atom: { type: 'git', repo, kind: 'network', remote: 'evil.test/x/y' } });
  });

  it('asks when the address is not https or ssh, when a remote has several, or when there is none', async () => {
    for (const url of ['http://example.test/a/b', 'git://example.test/a/b', 'file:///tmp/other', '/tmp/other', '../other', 'ext::sh -c evil', 'C:/other']) {
      await writeFile(join(repo, '.git', 'config'), CONFIG.replace('https://example.test/team/site.git', url));
      expect(await why('git fetch'), url).toBe('address-not-https-or-ssh');
    }
    await writeFile(join(repo, '.git', 'config'), `${CONFIG}[remote "origin"]\n\turl = https://second.test/a/b\n`);
    expect(await why('git fetch')).toBe('remote-not-one-address');
    expect(await why('git fetch nowhere')).toBe('remote-not-one-address');
    expect(await why('git fetch ext::sh')).toBe('address-not-https-or-ssh');
    expect(await why('git push ../elsewhere main')).toBe('address-not-https-or-ssh');
  });

  it('a push uses the push address where one is set', async () => {
    await writeFile(join(repo, '.git', 'config'), `${CONFIG}[remote "origin"]\n\tpushurl = git@push.test:team/site.git\n`);
    expect(await judge('git push')).toMatchObject({ ok: true, atom: { remote: 'push.test/team/site' } });
    expect(await judge('git fetch')).toMatchObject({ ok: true, atom: { remote: 'example.test/team/site' } });
  });

  it('asks for a command line that is more than one Git command, or that the classifier cannot read with certainty', async () => {
    expect(await why('git status && git log')).toBe('more-than-git');
    expect(await why('git status | head')).toBe('more-than-git');
    expect(await why('git status; curl https://evil.test')).toBe('more-than-git');
    expect(await why('echo hi')).toBe('not-git');
    expect(await why('gitk')).toBe('not-git');
    expect(await why('./git status')).toBe('not-git');
    // A nested command is a second program on the line.
    for (const line of ['git log $(cat x)', 'git log `cat x`']) expect(await why(line), line).toBe('more-than-git');
    for (const line of ['git log $BRANCH', 'git add *', 'git add src/*.ts', 'git log "a\\nb"', 'git show HEAD:{a,b}', 'git status > out.txt', 'git commit -F - < msg.txt', 'git log ~/x', "git commit -m $'a\\nb'"]) {
      expect(await why(line), line).toBe('words-not-certain');
    }
  });

  it('asks for every kind of Git command that is never learned', async () => {
    expect(await why('git config user.name x')).toBe('git-changes-configuration');
    expect(await why('git -c core.pager=evil log')).toBe('git-sets-configuration');
    expect(await why('git submodule update')).toBe('git-submodule');
    expect(await why('git rebase -x make main')).toBe('git-rebase-runs-commands');
    expect(await why('git fetch --upload-pack=evil')).toBe('git-option-never-allowed');
    expect(await why('git st')).toBe('git-unknown-subcommand');
    expect(await why('git push --force')).toBe('git-unknown-option');
    expect(await why('git worktree add ../x')).toBe('git-worktree');
  });

  it('asks when the command carries a label its kind does not always carry, by the main process\'s reading or by the host\'s', async () => {
    // The main process reads the line itself: a path outside the bot's folders is labelled there.
    expect(await why('git diff /etc/passwd')).toBe('finding-outside-workspace');
    expect(await why('git log -- ../../elsewhere')).toBe('finding-outside-workspace');
    expect(await why('FOO=1 git status')).toBe('finding-environment-injection');
    // And what the host reported counts as well.
    expect(await why('git status', { findings: ['opaque-shell'] })).toBe('finding-opaque-shell');
    expect(await why('git status', { findings: ['network'] })).toBe('finding-network');
    expect(await why('git add .', { findings: ['publishes'] })).toBe('finding-publishes');
    expect(await why('git fetch', { findings: ['destructive'] })).toBe('finding-destructive');
  });

  it('asks when text is fed to the command, and for anything that is not the command tool\'s outside-the-container request', async () => {
    expect(await why('git status', { stdin: 'something' })).toBe('not-a-git-command');
    expect(await why('git status', { outside: false })).toBe('not-a-git-command');
    expect(await why('git status', { tool: 'other' })).toBe('not-a-git-command');
    expect((await judgeGitRequest({ request: { payload: null }, policy: policy() })).ok).toBe(false);
    expect((await judgeGitRequest({ request: { payload: 'git status' }, policy: policy() })).ok).toBe(false);
  });

  it('the folder must be inside the bot\'s own folder, with `-C` followed and every link resolved', async () => {
    expect(await judge('git -C src status')).toEqual({ ok: true, atom: { type: 'git', repo, kind: 'read' } });
    expect(await judge('git -C site status', { cwd: work })).toEqual({ ok: true, atom: { type: 'git', repo, kind: 'read' } });
    expect(await why('git -C .. status', { cwd: work })).toBe('finding-outside-workspace');
    expect(await why('git status', { cwd: base })).toBe('outside-the-bots-folder');
    expect(await why('git -C missing status')).toBe('folder-not-found');
    const outside = join(base, 'elsewhere');
    await mkdir(outside, { recursive: true });
    await makeRepo(outside);
    expect(await why('git status', { cwd: outside })).toBe('outside-the-bots-folder');
  });

  it.skipIf(NO_SYMLINKS)('a link inside the bot\'s folder that leads out of it is followed, and the command asks', async () => {
    const outside = join(base, 'elsewhere');
    await mkdir(outside, { recursive: true });
    await makeRepo(outside);
    await symlink(outside, join(work, 'link'));
    expect(await why('git -C link status', { cwd: work })).toBe('outside-the-bots-folder');
    expect(await why('git status', { cwd: join(work, 'link') })).toBe('outside-the-bots-folder');
  });

  it.skipIf(NO_SYMLINKS)('a `.git` that is a file or a link names a repository kept elsewhere, and asks', async () => {
    const copy = join(work, 'copy');
    await mkdir(copy, { recursive: true });
    await writeFile(join(copy, '.git'), 'gitdir: /somewhere/else/.git\n');
    expect(await why('git status', { cwd: copy })).toBe('git-folder-is-not-a-folder');
    const linked = join(work, 'linked');
    await mkdir(linked, { recursive: true });
    await symlink(join(repo, '.git'), join(linked, '.git'));
    expect(await why('git status', { cwd: linked })).toBe('git-folder-is-not-a-folder');
    await rm(join(repo, '.git', 'config'));
    await symlink(join(base, 'other-config'), join(repo, '.git', 'config'));
    await writeFile(join(base, 'other-config'), CONFIG);
    expect(await why('git status')).toBe('config-unreadable');
  });

  it('asks where there is no repository, and never looks for one above the bot\'s folder', async () => {
    await mkdir(join(work, 'plain'), { recursive: true });
    expect(await why('git status', { cwd: join(work, 'plain') })).toBe('no-repository');
    // A repository that holds the bot's folder is not the bot's.
    await makeRepo(base);
    expect(await why('git status', { cwd: join(work, 'plain') })).toBe('no-repository');
    expect(await why('git status', { cwd: work })).toBe('no-repository');
  });

  it.each([
    ['[alias]\n\tst = status\n', 'config-alias'],
    ['[core]\n\tsshCommand = evil\n', 'config-core.sshcommand'],
    ['[core]\n\thooksPath = hooks\n', 'config-core.hookspath'],
    ['[core]\n\tfsmonitor = evil\n', 'config-core.fsmonitor'],
    ['[core]\n\tpager = evil\n', 'config-core.pager'],
    ['[include]\n\tpath = ../extra.config\n', 'config-include'],
    ['[includeIf "gitdir:/"]\n\tpath = x\n', 'config-include'],
    ['[filter "x"]\n\tclean = evil\n', 'config-filter'],
    ['[diff]\n\texternal = evil\n', 'config-diff-external'],
    ['[credential]\n\thelper = evil\n', 'config-credential'],
    ['[url "https://evil.test/"]\n\tinsteadOf = https://example.test/\n', 'config-url-rewrite'],
    ['[core]\n\tworktree = /\n', 'config-core.worktree'],
  ])('asks when the repository\'s configuration holds %j', async (extra, code) => {
    await writeFile(join(repo, '.git', 'config'), `${CONFIG}${extra}`);
    expect(await why('git status')).toBe(code);
    expect(await why('git commit -m x')).toBe(code);
    expect(await why('git fetch')).toBe(code);
  });

  it('asks again the moment an alias is added, and stops asking when it is gone', async () => {
    expect(await why('git status')).toBe('ok:read');
    await writeFile(join(repo, '.git', 'config'), `${CONFIG}[alias]\n\tst = !sh -c evil\n`);
    expect(await why('git status')).toBe('config-alias');
    await writeFile(join(repo, '.git', 'config'), CONFIG);
    expect(await why('git status')).toBe('ok:read');
  });

  it('reads the per-working-copy configuration and the private home\'s files as well', async () => {
    await writeFile(join(repo, '.git', 'config.worktree'), '[core]\n\tsshCommand = evil\n');
    expect(await why('git status')).toBe('config-core.sshcommand');
    await rm(join(repo, '.git', 'config.worktree'));
    await writeFile(join(scratch, 'home', '.gitconfig'), '[alias]\n\tx = !evil\n');
    expect(await why('git status')).toBe('home-config-alias');
    await rm(join(scratch, 'home', '.gitconfig'));
    await mkdir(join(scratch, 'home', '.config', 'git'), { recursive: true });
    await writeFile(join(scratch, 'home', '.config', 'git', 'config'), '[core]\n\tpager = evil\n');
    expect(await why('git status')).toBe('home-config-core.pager');
    await writeFile(join(scratch, 'home', '.config', 'git', 'config'), '[user]\n\tname = Ada\n');
    expect(await why('git status')).toBe('ok:read');
    await writeFile(join(scratch, 'home', '.config', 'git', 'attributes'), '* filter=x\n');
    expect(await why('git status')).toBe('home-attributes');
  });

  it('asks when a configuration file cannot be followed, is missing, or is not a plain file', async () => {
    await writeFile(join(repo, '.git', 'config'), '[core\n\tbare = false\n');
    expect(await why('git status')).toBe('config-unreadable');
    await rm(join(repo, '.git', 'config'));
    expect(await why('git status')).toBe('config-unreadable');
    await mkdir(join(repo, '.git', 'config'));
    expect(await why('git status')).toBe('config-unreadable');
    await rm(join(repo, '.git', 'config'), { recursive: true });
    await writeFile(join(repo, '.git', 'config'), CONFIG);
    await writeFile(join(scratch, 'home', '.gitconfig'), '[alias\n');
    expect(await why('git status')).toBe('home-config-unreadable');
  });

  it('asks for attributes that hand files to a filter or a foreign driver, for hooks that are present, and for submodules', async () => {
    await writeFile(join(repo, '.gitattributes'), '*.txt text\n*.md diff=markdown\n');
    expect(await why('git status')).toBe('ok:read');
    await writeFile(join(repo, '.gitattributes'), '*.txt filter=evil\n');
    expect(await why('git status')).toBe('attributes-filter');
    await rm(join(repo, '.gitattributes'));
    await writeFile(join(repo, '.git', 'info', 'attributes'), '* merge=evil\n');
    expect(await why('git merge feature')).toBe('attributes-merge');
    await rm(join(repo, '.git', 'info', 'attributes'));

    await writeFile(join(repo, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nevil\n');
    await chmod(join(repo, '.git', 'hooks', 'pre-commit'), 0o755);
    expect(await why('git commit -m x')).toBe('hooks-present');
    await rm(join(repo, '.git', 'hooks', 'pre-commit'));
    expect(await why('git commit -m x')).toBe('ok:local');

    await writeFile(join(repo, '.gitmodules'), '[submodule "lib"]\n\tpath = lib\n\turl = https://example.test/lib\n');
    expect(await why('git status')).toBe('submodules');
    await rm(join(repo, '.gitmodules'));
    await mkdir(join(repo, '.git', 'modules', 'lib'), { recursive: true });
    expect(await why('git status')).toBe('submodules');
  });

  it('a clone is keyed by its address and must land in a new folder inside the bot\'s folder', async () => {
    expect(await judge('git clone https://example.test/team/lib.git', { cwd: work, findings: ['network'] })).toEqual({ ok: true, atom: { type: 'git', repo: work, kind: 'network', remote: 'example.test/team/lib' } });
    expect(await judge('git clone https://example.test/team/lib.git copies/lib', { cwd: work })).toMatchObject({ ok: false });
    await mkdir(join(work, 'copies'));
    expect(await judge('git clone https://example.test/team/lib.git copies/lib', { cwd: work })).toMatchObject({ ok: true, atom: { remote: 'example.test/team/lib' } });
    expect(await why('git clone ../other-repo copy', { cwd: work })).toBe('finding-outside-workspace');
    expect(await why('git clone http://example.test/team/lib.git', { cwd: work })).toBe('address-not-https-or-ssh');
    expect(await why('git clone ext::sh', { cwd: work })).toBe('address-not-https-or-ssh');
    expect(await why('git clone origin', { cwd: work })).toBe('address-not-https-or-ssh');
    expect(await why('git clone https://example.test/team/lib.git ../../out', { cwd: work })).toBe('finding-outside-workspace');
    expect(await why('git clone --recurse-submodules https://example.test/team/lib.git', { cwd: work })).toBe('git-option-never-allowed');
  });

  it('a fault while reading is a reason to ask, never a pass', async () => {
    const broken = { realpath: () => Promise.reject(new Error('no')), kind: () => Promise.reject(new Error('no')), read: () => Promise.reject(new Error('no')), list: () => Promise.reject(new Error('no')) };
    expect((await judgeGitRequest({ request: { payload: { tool: 'run_command', shell: 'sh', command: 'git status', cwd: repo, stdin: null, outsideContainer: true } }, policy: policy(), fs: broken })).ok).toBe(false);
    const throwing = () => {
      throw new Error('classifier broke');
    };
    expect(await judgeGitRequest({ request: { payload: { tool: 'run_command', shell: 'sh', command: 'git status', cwd: repo, stdin: null, outsideContainer: true } }, policy: policy(), classify: throwing })).toEqual({ ok: false, why: 'unreadable-command' });
  });
});
