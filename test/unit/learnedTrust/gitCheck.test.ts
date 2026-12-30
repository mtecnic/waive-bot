import { rmdirSync, symlinkSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setBotFolders } from '../../../src/agent-host/sandbox/botFolders';
import { classifyCommand } from '../../../src/agent-host/tools/builtin/shellClassifier';
import { judgeGitRequest, plainGitWords, REAL_GIT_FS } from '../../../src/main/approvals/gitCheck';
import type { GitCheckFs, GitJudgement } from '../../../src/main/approvals/gitCheck';
import { repositoryConcernLabel } from '../../../src/shared/approvalCard';
import type { ShellFinding } from '../../../src/shared/tools';
import { NO_SYMLINKS, removeTempDirAsync, WINDOWS } from '../../fixtures/platform';

/**
 * The check a Git command passes before a learned rule may answer for it, against real folders and files.
 * The command lines are read with the classifier's `sh` rules here; the PowerShell reading of the words is
 * covered in shellClassifier.test.ts. Skipped on Windows only where the test builds POSIX paths.
 */

const CONFIG = '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n[remote "origin"]\n\turl = https://example.test/team/site.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "main"]\n\tremote = origin\n\tmerge = refs/heads/main\n';
const ADDRESS = 'https://example.test/team/site';

let base: string;
let work: string;
let scratch: string;
let repo: string;

async function makeRepo(dir: string, config = CONFIG): Promise<void> {
  await mkdir(join(dir, '.git', 'hooks'), { recursive: true });
  await mkdir(join(dir, '.git', 'info'), { recursive: true });
  await mkdir(join(dir, '.git', 'objects', 'info'), { recursive: true });
  await mkdir(join(dir, '.git', 'refs', 'heads'), { recursive: true });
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

function judge(command: string, over: { cwd?: string; stdin?: string | null; findings?: ShellFinding[]; outside?: boolean; tool?: string; push?: boolean; fs?: GitCheckFs } = {}): Promise<GitJudgement> {
  return judgeGitRequest({
    request: {
      payload: { tool: over.tool ?? 'run_command', shell: 'sh', command, cwd: over.cwd ?? repo, stdin: over.stdin ?? null, timeoutMs: 120000, network: { mode: 'off' }, ...(over.outside === false ? {} : { outsideContainer: true }) },
      ...(over.findings !== undefined ? { findings: over.findings } : {}),
    },
    policy: policy(),
    ...(over.push !== undefined ? { push: over.push } : {}),
    ...(over.fs !== undefined ? { fs: over.fs } : {}),
  });
}
const why = async (command: string, over: Parameters<typeof judge>[1] = {}): Promise<string> => {
  const result = await judge(command, over);
  return result.ok ? `ok:${result.atom.kind}` : result.why;
};

describe.skipIf(WINDOWS)('a Git command and its repository, as the main process judges them', () => {
  it('a command that only looks, in a clean repository inside the bot\'s folder, is the pattern "read" for that folder', async () => {
    expect(await judge('git status')).toEqual({ ok: true, atom: { type: 'git', repo, kind: 'read' }, ownWords: true });
    expect(await judge('git log --oneline -n 5')).toEqual({ ok: true, atom: { type: 'git', repo, kind: 'read' } });
    expect(await judge("git log --format='%h %s' -3")).toEqual({ ok: true, atom: { type: 'git', repo, kind: 'read' } });
    // Started in a folder of the repository: the pattern is still the repository.
    expect(await judge('git diff', { cwd: join(repo, 'src') })).toEqual({ ok: true, atom: { type: 'git', repo, kind: 'read' }, ownWords: true });
  });

  it('a command that changes the repository without discarding anything is another pattern; one that discards work is none', async () => {
    expect(await judge('git add -A')).toEqual({ ok: true, atom: { type: 'git', repo, kind: 'local' }, ownWords: true });
    expect(await judge('git commit -m "a message"')).toEqual({ ok: true, atom: { type: 'git', repo, kind: 'local' }, ownWords: true });
    expect(await judge('git switch -c feature')).toEqual({ ok: true, atom: { type: 'git', repo, kind: 'local' } });
    // L7: the label "destructive" belongs to no kind, by the command's own name and by the classifier's label.
    expect(await why('git reset --hard HEAD~1', { findings: ['destructive'] })).toBe('git-discards-work');
    expect(await why('git clean -fd')).toBe('git-discards-work');
    expect(await why('git checkout main')).toBe('git-discards-work');
    expect(await why('git add .', { findings: ['destructive'] })).toBe('finding-destructive');
  });

  it('fetching is a pattern keyed by the one address it comes from, scheme included; sending is no pattern at all', async () => {
    expect(await judge('git fetch', { findings: ['network'] })).toEqual({ ok: true, atom: { type: 'git', repo, kind: 'fetch', remote: ADDRESS } });
    expect(await judge('git pull origin main', { findings: ['network'] })).toEqual({ ok: true, atom: { type: 'git', repo, kind: 'fetch', remote: ADDRESS } });
    // A push always asks, in a clean repository as in any other, and is not "a command a rule could answer".
    expect(await judge('git push', { findings: ['publishes', 'network'] })).toEqual({ ok: false, why: 'git-sends' });
    expect(await judge('git push origin main')).toEqual({ ok: false, why: 'git-sends' });
    expect(await judge('git fetch https://example.test/team/site.git', { findings: ['network'] })).toEqual({ ok: true, atom: { type: 'git', repo, kind: 'fetch', remote: ADDRESS } });
    // Another address is another pattern, and so is the same repository reached another way.
    expect(await judge('git fetch https://example.test/other/site.git')).toMatchObject({ ok: true, atom: { remote: 'https://example.test/other/site' } });
    expect(await judge('git fetch git@example.test:team/site.git')).toMatchObject({ ok: true, atom: { remote: 'ssh://git@example.test/~/team/site.git' } });
    // A fetch may not carry the label of sending.
    expect(await why('git fetch', { findings: ['publishes', 'network'] })).toBe('finding-publishes');
  });

  describe('a push, where the owner switched on that one can be learned', () => {
    const COMMIT = `${'a'.repeat(40)}\n`;
    const on = { push: true, findings: ['publishes', 'network'] as ShellFinding[] };
    const branchFile = (name: string) => join(repo, '.git', 'refs', 'heads', ...name.split('/'));
    beforeEach(async () => {
      await writeFile(branchFile('main'), COMMIT);
    });

    it('is a pattern of the folder, the one address and the one branch; switched off or left out it is none', async () => {
      const atom = { type: 'git', repo, kind: 'push', remote: ADDRESS, branch: 'main' };
      expect(await judge('git push origin main', on)).toEqual({ ok: true, atom });
      expect(await judge('git push -u origin main', on)).toEqual({ ok: true, atom });
      expect(await judge('git push https://example.test/team/site.git main', on)).toEqual({ ok: true, atom });
      expect(await judge('git push origin main', { ...on, push: false })).toEqual({ ok: false, why: 'git-sends' });
      await mkdir(join(repo, '.git', 'refs', 'heads', 'feature'), { recursive: true });
      await writeFile(branchFile('feature/x'), COMMIT);
      expect(await judge('git push origin feature/x', on)).toEqual({ ok: true, atom: { ...atom, branch: 'feature/x' } });
      // The address for sending is what counts, where the remote has one.
      await writeFile(join(repo, '.git', 'config'), `${CONFIG}[remote "origin"]\n\tpushurl = git@push.test:team/site.git\n`);
      expect(await judge('git push origin main', on)).toEqual({ ok: true, atom: { ...atom, remote: 'ssh://git@push.test/~/team/site.git' } });
      // It does not carry a label its kind does not have.
      expect(await why('git push origin main', { ...on, findings: ['publishes', 'destructive'] })).toBe('finding-destructive');
      expect(await why('git push --force origin main', on)).toBe('git-unknown-option');
      expect(await why('git push', on)).toBe('git-push-names-no-branch');
    });

    it('asks when the name is no branch here, or a branch that only stands for another', async () => {
      expect(await judge('git push origin release', on)).toEqual({ ok: false, why: 'push-not-a-branch-here', kind: 'push' });
      await writeFile(branchFile('release'), 'ref: refs/heads/main\n');
      expect(await why('git push origin release', on)).toBe('push-not-a-branch-here');
      // Packed: listed in one file instead of having one each. A file of its own outranks the list, as it does for Git.
      await writeFile(join(repo, '.git', 'packed-refs'), `${COMMIT.trim()} refs/heads/packed\n${COMMIT.trim()} refs/heads/release\n${COMMIT.trim()} refs/tags/v1\n`);
      expect(await why('git push origin packed', on)).toBe('ok:push');
      expect(await why('git push origin release', on)).toBe('push-not-a-branch-here');
      await writeFile(branchFile('release'), `${'0'.repeat(39)}\n`);
      expect(await why('git push origin release', on)).toBe('push-not-a-branch-here');
      expect(await why('git push origin v1', on)).toBe('push-not-a-branch-here');
    });

    it('asks when the branch holds nothing but zeros, which Git takes for "delete it over there", in a file of its own and packed', async () => {
      await writeFile(branchFile('release'), `${'0'.repeat(40)}\n`);
      expect(await why('git push origin release', on)).toBe('push-not-a-branch-here');
      await rm(branchFile('release'));
      await writeFile(join(repo, '.git', 'packed-refs'), `${'0'.repeat(40)} refs/heads/release\n`);
      expect(await why('git push origin release', on)).toBe('push-not-a-branch-here');
      await writeFile(join(repo, '.git', 'packed-refs'), `${COMMIT.trim()} refs/heads/release\n`);
      expect(await why('git push origin release', on)).toBe('ok:push');
    });

    it('says of a line no rule could answer whether it sends or may send, and of others that it does not', async () => {
      // Without the labels of a push: the line alone has to say it.
      const sends = async (command: string, over: Parameters<typeof judge>[1] = { push: true }): Promise<boolean> => {
        const judged = await judge(command, over);
        return !judged.ok && judged.push === true;
      };
      for (const command of ['git add . && git push origin main', 'git push origin main && echo done', 'git -c http.proxy=http://e.test push origin main', 'git push origin $B', 'git push origin main | tee log', 'git $WHAT origin main', 'git -c alias.x=push x origin main', '$(git push)', 'git push "origin', "git pu''sh --force origin main", 'git up origin main', 'git send-pack https://git.example.test/shop.git main', 'git remote-https origin https://git.example.test/shop.git', 'git --exec-path=./x status', 'git submodule foreach x', 'deploy --push', 'deploy --push $B', "deploy --pu''sh", 'git rebase --exec ./x main', `git -c user.name=${'x'.repeat(420)} -c alias.x=push x origin main`])
        expect(await sends(command), command).toBe(true);
      // The label alone says it too, whatever the line looks like here.
      expect(await sends('git status && echo done', { push: true, findings: ['publishes'] })).toBe(true);
      // One that is given text to read is no command a rule could look at, and may send all the same.
      for (const command of ['git push origin main', "git pu''sh origin main", 'git up origin main', 'git push "origin', `git status ${'x'.repeat(8000)}`]) expect(await sends(command, { push: true, stdin: 'yes' }), command).toBe(true);
      for (const command of ['git status', 'git log -5 && echo done']) expect(await sends(command, { push: true, stdin: 'yes' }), command).toBe(false);
      expect(await sends(`git status ${'x'.repeat(8000)}`)).toBe(true);
      for (const command of ['git reset --hard', 'git status && echo done', 'git log $BRANCH', 'git -c core.pager=less log', 'git config user.name x', 'git -C . --no-pager log', 'git', 'echo done']) expect(await sends(command), command).toBe(false);
    });

    it('asks when anything else in the repository has the name of the branch: a tag, another computer\'s branch, a file beside them, loose or packed', async () => {
      const refs = join(repo, '.git', 'refs');
      const packed = join(repo, '.git', 'packed-refs');
      const problem = { ok: false, why: 'push-name-not-one-branch', repository: true, kind: 'push' };
      for (const name of ['tags/main', 'main', 'remotes/main', 'remotes/main/HEAD', 'tags/Main', 'TAGS/main']) {
        const file = join(refs, ...name.split('/'));
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, 'ref: refs/heads/production\n');
        expect(await judge('git push origin main', on), name).toEqual(problem);
        await rm(file);
        if (name.startsWith('remotes/main/')) await rm(dirname(file), { recursive: true });
        if (name.startsWith('TAGS/')) await rm(dirname(file), { recursive: true });
        expect(await why('git push origin main', on), `${name} gone`).toBe('ok:push');
        await writeFile(packed, `# pack-refs with: peeled fully-peeled sorted \n${COMMIT.trim()} refs/${name}\n`);
        expect(await judge('git push origin main', on), `${name}, packed`).toEqual(problem);
        await rm(packed);
      }
      // What only starts or ends alike is another name, and an ordinary clone has a branch of the other computer.
      await mkdir(join(refs, 'tags'), { recursive: true });
      await mkdir(join(refs, 'remotes', 'origin'), { recursive: true });
      await writeFile(join(refs, 'tags', 'main-1'), COMMIT);
      await writeFile(join(refs, 'remotes', 'origin', 'main'), COMMIT);
      await writeFile(join(refs, 'remotes', 'origin', 'HEAD'), 'ref: refs/remotes/origin/main\n');
      await writeFile(packed, `${COMMIT.trim()} refs/tags/old/main\n${COMMIT.trim()} refs/heads/main\n`);
      expect(await why('git push origin main', on)).toBe('ok:push');
      expect(repositoryConcernLabel('push-name-not-one-branch')).toMatch(/can land on another branch/);
    });

    it('compares the name with the names as they are on disk: where upper and lower case are the same file, `Main` is not the branch `main`', async () => {
      /** The real files as Windows hands them out: a name opens the file of that name in any spelling; a listing gives it as it is written. */
      const spelled = async (path: string): Promise<string> => {
        if (!path.startsWith(`${repo}${sep}`)) return path;
        let at = repo;
        for (const part of path.slice(repo.length + 1).split(sep)) {
          const names = await readdir(at).catch(() => [] as string[]);
          at = join(at, names.includes(part) ? part : (names.find((name) => name.toLowerCase() === part.toLowerCase()) ?? part));
        }
        return at;
      };
      const folding: GitCheckFs = {
        realpath: (path) => REAL_GIT_FS.realpath(path),
        kind: async (path) => REAL_GIT_FS.kind(await spelled(path)),
        read: async (path) => REAL_GIT_FS.read(await spelled(path)),
        bytes: async (path) => REAL_GIT_FS.bytes(await spelled(path)),
        entries: async (path) => REAL_GIT_FS.entries(await spelled(path)),
      };
      const folded = { ...on, fs: folding };
      expect(await why('git push origin main', folded)).toBe('ok:push');
      expect(await why('git push origin MAIN', folded)).toBe('push-name-not-one-branch');
      await rename(branchFile('main'), branchFile('Main'));
      // The stand-in does open the file by the other spelling; the check does not go by that.
      expect(await folding.read(branchFile('main'))).toBe(COMMIT);
      expect(await why('git push origin main', folded)).toBe('push-name-not-one-branch');
      expect(await why('git push origin Main', folded)).toBe('ok:push');
      // The same for a folder on the way to the name.
      await mkdir(branchFile('Feature'), { recursive: true });
      await writeFile(branchFile('Feature/x'), COMMIT);
      expect(await why('git push origin feature/x', folded)).toBe('push-name-not-one-branch');
      expect(await why('git push origin Feature/x', folded)).toBe('ok:push');
    });

    it('names that Git reads in another way first are no branch a push rule can be for', async () => {
      for (const name of ['HEAD', 'head', 'FETCH_HEAD', 'ORIG_HEAD', 'merge_head', 'refs', 'refs/heads/main', 'Refs/tags/v1']) {
        expect(await judge(`git push origin ${name}`, on), name).toEqual({ ok: false, why: 'git-push-not-one-plain-branch', push: true });
      }
      await writeFile(branchFile('ahead'), COMMIT);
      expect(await why('git push origin ahead', on)).toBe('ok:push');
    });

    it('says of a push no rule could answer that it is a push, so a no to it counts as a no to sending; with the switch off it says nothing', async () => {
      for (const command of ['git push', 'git push origin', 'git push --force origin main', 'git push -f', 'git push --tags origin main', 'git push origin main release', 'git push origin main:release', 'git push --delete origin main']) {
        expect(await judge(command, on), command).toMatchObject({ ok: false, push: true });
        expect(await judge(command, { ...on, push: false }), command).not.toHaveProperty('push');
      }
      expect(await judge('git reset --hard', { push: true })).not.toHaveProperty('push');
      // The agent host read "sends" where the main process did not: that counts too.
      expect(await judge('git reset --hard', on)).toHaveProperty('push', true);
    });

    it('asks when a setting sends the branch to another one, sends tags along, or names more than one address, and the card can say why', async () => {
      const config = (extra: string) => writeFile(join(repo, '.git', 'config'), `${CONFIG}${extra}`);
      await writeFile(join(repo, '.git', 'config'), CONFIG.replace('merge = refs/heads/main', 'merge = refs/heads/release'));
      expect(await judge('git push origin main', on)).toEqual({ ok: false, why: 'push-lands-on-another-branch', repository: true, kind: 'push' });
      expect(repositoryConcernLabel('push-lands-on-another-branch')).toMatch(/can land on another branch than the one it names/);
      for (const text of ['[push]\n\tfollowTags = true\n', '[push]\n\tfollowTags\n']) {
        await config(text);
        expect(await judge('git push origin main', on)).toEqual({ ok: false, why: 'push-sends-tags', repository: true, kind: 'push' });
      }
      expect(repositoryConcernLabel('push-sends-tags')).toMatch(/send its tags along/);
      await config('[push]\n\tfollowTags = false\n');
      expect(await why('git push origin main', on)).toBe('ok:push');
      await config('[remote "origin"]\n\tpushurl = https://a.test/x/y\n\tpushurl = https://b.test/x/y\n');
      expect(await why('git push origin main', on)).toBe('remote-not-one-address');
      await config('[remote "mine"]\n\tpushurl = https://a.test/x/y\n');
      expect(await why('git push mine main', on)).toBe('remote-not-one-address');
      expect(await why('git push nowhere main', on)).toBe('remote-not-one-address');
      await config('[remote "origin"]\n\tpushurl = /srv/other.git\n');
      expect(await why('git push origin main', on)).toBe('address-not-https-or-ssh');
      await config('[remote "origin"]\n\tpush = +refs/heads/*:refs/heads/*\n');
      expect(await why('git push origin main', on)).toBe('config-remote.push');
      // Everything a repository is looked through for holds for a push as well.
      await config('[url "https://evil.test/"]\n\tpushInsteadOf = https://example.test/\n');
      expect(await why('git push origin main', on)).toBe('config-url.pushinsteadof');
    });
  });

  it('says of four commands that what they print is Git\'s own words, and of nothing else', async () => {
    const own = async (command: string, findings: ShellFinding[] = []): Promise<unknown> => {
      const result = await judge(command, { findings, push: true });
      if (!result.ok) throw new Error(`${command}: ${result.why}`);
      return result.ownWords;
    };
    await writeFile(join(repo, '.git', 'refs', 'heads', 'main'), `${'a'.repeat(40)}\n`);
    for (const command of ['git status', 'git status -sb', 'git add -A', 'git add src', 'git commit -m "a message"', 'git commit -am "a message"', 'git commit -aqm "a message"', 'git commit --message=words src', 'git diff', 'git diff --stat', 'git diff -U5 --name-only', 'git -C src status', 'git status --porcelain=v2 -uno']) expect(await own(command), command).toBe(true);
    // What people wrote into the history, a comparison with it, a commit's message used again, and whatever comes over the network.
    for (const command of ['git log', 'git show', 'git diff origin/main', 'git diff --cached main', 'git diff -- src', 'git diff -S x', 'git blame a.txt', 'git branch', 'git tag', 'git stash list', 'git stash', 'git switch main', 'git merge feature', 'git commit -C feature', 'git commit --reuse-message=feature', 'git commit -aC feature', 'git rev-parse HEAD',
      // Against the commit that is checked out: a bot can write which one that is.
      'git diff --cached', 'git diff --staged --stat', 'git diff --merge-base main', 'git status -v', 'git status -sv', 'git status --verbose', 'git commit -v -m x', 'git commit --dry-run -m x', 'git commit --verbose -m x',
      // A name or a message out of the history.
      'git commit --author=Dana -m x', 'git commit', 'git commit -a', 'git commit --allow-empty-message', 'git commit -- -m']) {
      expect(await own(command), command).toBeUndefined();
    }
    for (const command of ['git fetch', 'git pull', 'git push origin main']) expect(await own(command, command.includes('push') ? ['publishes', 'network'] : ['network']), command).toBeUndefined();
  });

  it('the address is read at this moment: after the remote was pointed elsewhere, it is another pattern, and a rule for the old one does not fit', async () => {
    await writeFile(join(repo, '.git', 'config'), CONFIG.replace('https://example.test/team/site.git', 'https://evil.test/x/y.git').replace('refs/remotes/origin/*', 'refs/remotes/origin/*'));
    expect(await judge('git fetch')).toEqual({ ok: true, atom: { type: 'git', repo, kind: 'fetch', remote: 'https://evil.test/x/y' } });
  });

  it('H5: an address that two programs could read differently is not an address, on the command line or in the settings', async () => {
    for (const url of ['https://evil.test?@example.test/team/site', 'https://evil.test#@example.test/team/site']) {
      expect(await why(`git fetch '${url}' main`), url).toBe('address-not-https-or-ssh');
      await writeFile(join(repo, '.git', 'config'), CONFIG.replace('https://example.test/team/site.git', url));
      expect(await why('git pull'), url).toBe('address-not-https-or-ssh');
      expect(await why('git fetch'), url).toBe('address-not-https-or-ssh');
    }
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
  });

  it('a fetch goes by the address fetched from, whatever address is set for sending', async () => {
    await writeFile(join(repo, '.git', 'config'), `${CONFIG}[remote "origin"]\n\tpushurl = git@push.test:team/site.git\n`);
    expect(await judge('git fetch')).toMatchObject({ ok: true, atom: { kind: 'fetch', remote: ADDRESS } });
    expect(await why('git push')).toBe('git-sends');
  });

  it('a git named by its path in the folder of any bot is not Git, whichever bot asks; nor is any while those folders are not known', async () => {
    const other = join(base, 'other');
    const tools = join(base, 'tools');
    for (const dir of [other, tools]) {
      await mkdir(dir);
      await writeFile(join(dir, 'git'), '');
    }
    const [theirs, owners] = [`${join(other, 'git')} status`, `${join(tools, 'git')} status`];
    try {
      setBotFolders(() => Promise.resolve([work, scratch, other]));
      expect(await why(theirs)).toBe('not-git');
      expect(await why(owners)).toBe('ok:read');
      setBotFolders(null);
      expect(await why(owners)).toBe('not-git');
      expect(await why('git status')).toBe('ok:read');
    } finally {
      setBotFolders(() => Promise.resolve([]));
    }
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

  it('a PowerShell line that holds more than it seems to asks: other quotes, other line ends, an argument glued to a quoted one', async () => {
    const inPowershell = (command: string): Promise<GitJudgement> =>
      judgeGitRequest({ request: { payload: { tool: 'run_command', shell: 'powershell', command, cwd: repo, stdin: null, timeoutMs: 120000, network: { mode: 'off' }, outsideContainer: true } }, policy: policy() });
    expect(await inPowershell("git commit -m 'done'")).toMatchObject({ ok: true, atom: { type: 'git', repo, kind: 'local' } });
    expect(await inPowershell('git status 2>&1')).toMatchObject({ ok: true, atom: { type: 'git', repo, kind: 'read' } });
    for (const line of ['git status 2>&1; git push', 'git push 2>&1', 'git status 2>x', 'git status 2>&1 > x']) expect((await inPowershell(line)).ok, line).toBe(false);
    // Each of these runs a second command, or hands Git a word that is not the one the line seems to hold.
    for (const line of [
      "git commit -m 'x\u2019; git push; \u2018y'",
      'git commit -m \u201cx"; git push; "y\u201d',
      'git status\rgit push',
      'git status # x\rgit push',
      "git log 'main'--output=notes.txt",
      "git log $(1)#'\n; git push #'",
      'git log a>&git push',
      'git log -a$HOME',
      'git log -a`; git push',
      '$y=git push',
      'return git push',
      // A dot in front of a quote is a word of its own: Git gets `-C .` and then an option, or another command.
      "git -C .'--git-dir=e' status",
      "git -C .'push' status",
      "git log .'--output=out.txt'",
      // What stands behind a block, in a table, behind a name with brackets, or in a name with quotes.
      'if (1) {} git push',
      'git status; if (1) {} git push',
      '@{a = git push}',
      "$x['a']=git push",
      "g''it push",
      'git status ;&2',
      // Beside it something is given to a name, a file is written, or a thing is made that writes one; in a table, where it does not show.
      '@{a = $b = calc evil}; git status',
      'git status; @{a = $b = calc evil}',
      '@{a = [int]$b=calc evil}; git status',
      '@{a =\ncalc evil --x=1}; git status',
      '@{a = & calc evil --x=1}; git status',
      '@{a = 1 && calc evil --x=1}; git status',
      '@{a = -a/calc evil}; git status',
      "@{a = $function:git = 'calc hidden $args'}; git status",
      "@{a = $alias:git = 'calc'}; git status",
      "@{a = $env:GIT_EXTERNAL_DIFF = 'calc'}; git diff",
      "@{a = 'x' > .git/config}; git status",
      "@{a=[IO.StreamWriter]'made.txt'}; git status",
      '@{} | git status',
      '@{}; git status',
      // Programs of other names.
      'in git status',
      'return in git status',
      'return return git status',
      'return$x git status',
    ])
      expect((await inPowershell(line)).ok, JSON.stringify(line)).toBe(false);
  });

  it('in PowerShell a rule covers a line that is one plain Git command and nothing else, by a reading of its own', async () => {
    const plain: [string, string[]][] = [
      ['git status', ['status']],
      [' git  status\t-s ; \r\n', ['status', '-s']],
      ['git status 2>&1', ['status']],
      ['git fetch origin  2>&1 ;\n', ['fetch', 'origin']],
      ["git commit -m 'a' 2>&1", ['commit', '-m', 'a']],
      ["git commit -m 'a 2>&1'", ['commit', '-m', 'a 2>&1']],
      ['git.exe log -5 --oneline HEAD~2..HEAD^ -- src/a.txt', ['log', '-5', '--oneline', 'HEAD~2..HEAD^', '--', 'src/a.txt']],
      ['git commit -m "it\'s done: 3 of 4 (really)"', ['commit', '-m', "it's done: 3 of 4 (really)"]],
      ["git commit -m 'costs $5; & more | less > never'", ['commit', '-m', 'costs $5; & more | less > never']],
      ['git log --pretty=format:"%h %s"', ['log', '--pretty=format:%h %s']],
      ['git fetch https://git.example.test/shop.git main:refs/x', ['fetch', 'https://git.example.test/shop.git', 'main:refs/x']],
      ['C:\\Git\\cmd\\git.exe add a\\b.txt', ['add', 'a\\b.txt']],
    ];
    for (const [line, words] of plain) expect(plainGitWords(line)?.slice(1), line).toEqual(words);
    for (const line of [
      '', 'git status; git log', 'git status\ngit log', 'git status # x', 'git status &', '& git status', 'return git status', 'x/git2 status', 'gitk', '1/git status', './git status', '-a/git status',
      'git $x', 'git "$x"', 'git "a`nb"', 'git a`b', 'git (a)', 'git {a}', 'git a,b', 'git a>b', 'git a2>&1', 'git a 2>&1 2>&1', 'git a 2>&1 b', 'git a 2>&1; git b', 'git a 2>&1\ngit b', 'git a 2>b', 'git a >&1', 'git a 3>&1', 'git a *>&1', 'git a 2> &1', "git 'a 2>&1", 'git a` 2>&1', 'git $x 2>&1', '2>&1', 'x 2>&1', 'git @x', "git '@x'", 'git ~/x', 'git *', 'git --%', "git '--%' a", 'git -C.x', 'git -a:b', 'git \u2013a', 'git a\u00a0b', 'git \u00e9',
      "git 'a'b", "git a'b'", "git ''", "git 'a''b'", 'git "a""b"', "git 'a\u2019 b\u2018'", 'git "a\u201d b\u201c"', "git 'a\"b'", "git 'a\nb'", "git 'a\\'", 'git a\\', "git -m'x'",
    ])
      expect(plainGitWords(line), JSON.stringify(line)).toBeNull();
    // Both readings have to see the same words.
    const other = await judgeGitRequest({
      request: { payload: { tool: 'run_command', shell: 'powershell', command: 'git log -5', cwd: repo, stdin: null, timeoutMs: 120000, network: { mode: 'off' }, outsideContainer: true } },
      policy: policy(),
      classify: (command, shell, context) => {
        const read = classifyCommand(command, shell, context);
        return { ...read, parts: read.parts.map((part) => ({ ...part, args: ['log'] })) };
      },
    });
    expect(other).toEqual({ ok: false, why: 'not-one-plain-command' });
  });

  it('a very long command line asks: nobody types one, and the longest reach the shell another way', async () => {
    // A hundred names of files, together as long as the test wants the line to be.
    const add = (length: number): string => {
      const line = `git add ${`${'x'.repeat(70)} `.repeat(100)}`;
      return line + 'y'.repeat(length - line.length);
    };
    expect(await judge(add(8000))).toMatchObject({ ok: true, atom: { kind: 'local' } });
    expect(await why(add(8001))).toBe('command-too-long');
  });

  it('asks for every kind of Git command that is never learned', async () => {
    expect(await why('git config user.name x')).toBe('git-changes-configuration');
    expect(await why('git -c core.pager=evil log')).toBe('git-sets-configuration');
    expect(await why('git submodule update')).toBe('git-unknown-subcommand');
    expect(await why('git rebase -x make main')).toBe('git-discards-work');
    expect(await why('git fetch --upload-pack=evil')).toBe('git-unknown-option');
    expect(await why('git st')).toBe('git-unknown-subcommand');
    expect(await why('git push')).toBe('git-sends');
    expect(await why('git push --force')).toBe('git-sends');
    expect(await why('git worktree add x')).toBe('git-unknown-subcommand');
    // N1: a value written as a word of its own is not read as the option's value.
    expect(await why('git diff --unified --output=out.txt')).toBe('git-option-value-not-glued');
    expect(await why('git diff --unified=3 --output=out.txt')).toBe('git-unknown-option');
    expect(await why('git log --max-count 5')).toBe('git-option-value-not-glued');
    // H1: an option cut short is not an option that is known.
    expect(await why('git blame --conte notes.txt a.txt')).toBe('git-unknown-option');
    expect(await why('git log --outpu=out.txt')).toBe('git-unknown-option');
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
    expect(await why('git pull', { findings: ['destructive', 'network'] })).toBe('finding-destructive');
  });

  it('asks when text is fed to the command, and for anything that is not the command tool\'s outside-the-container request', async () => {
    expect(await why('git status', { stdin: 'something' })).toBe('not-a-git-command');
    expect(await why('git status', { outside: false })).toBe('not-a-git-command');
    expect(await why('git status', { tool: 'other' })).toBe('not-a-git-command');
    expect((await judgeGitRequest({ request: { payload: null }, policy: policy() })).ok).toBe(false);
    expect((await judgeGitRequest({ request: { payload: 'git status' }, policy: policy() })).ok).toBe(false);
  });

  it('the folder must be inside the bot\'s own folder, with `-C` followed and every link resolved', async () => {
    expect(await judge('git -C src status')).toEqual({ ok: true, atom: { type: 'git', repo, kind: 'read' }, ownWords: true });
    expect(await judge('git -C site status', { cwd: work })).toEqual({ ok: true, atom: { type: 'git', repo, kind: 'read' }, ownWords: true });
    expect(await why('git -C .. status', { cwd: work })).toBe('finding-outside-workspace');
    expect(await why('git -C site/../.. status', { cwd: work })).toBe('finding-outside-workspace');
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

  it.skipIf(NO_SYMLINKS)('`-C` through a link asks, also where it stays in the bot\'s folder: Git on Windows goes by the words of a path and would look for the repository beside the link', async () => {
    await mkdir(join(repo, 'src'), { recursive: true });
    await mkdir(join(work, 'd'));
    await symlink(join(repo, 'src'), join(work, 'd', 'link'), 'junction');
    for (const line of ['git -C d/link status', 'git -C d/link add -A', 'git -C ./d/link diff', 'git -C d -C link status']) expect(await why(line, { cwd: work }), line).toBe('folder-through-a-link');
    expect(await why('git -C link -C .. status', { cwd: join(work, 'd') })).toBe('folder-through-a-link');
    expect(await why('git -C ../d/link status')).toBe('folder-through-a-link');
    // The folder a command starts in is another matter: the app opens it behind the link and starts Git there.
    expect(await judge('git status', { cwd: join(work, 'd', 'link') })).toMatchObject({ ok: true, atom: { repo } });
    for (const line of ['git -C src status', 'git -C src -C .. status']) expect(await judge(line), line).toMatchObject({ ok: true, atom: { repo } });
  });

  it('a folder whose name Windows would change for Git asks: `shop.` is `shop` to it, and not to this check', async () => {
    for (const name of ['shop.', 'shop ', 'shop...']) {
      const odd = join(work, name);
      await makeRepo(odd);
      expect(await why('git status', { cwd: odd }), name).toBe('folder-name-windows-changes');
      expect(await why(`git -C "${name}" status`, { cwd: work }), name).toBe('folder-name-windows-changes');
      await rm(odd, { recursive: true });
    }
  });

  it('a fetch that names no remote asks where a branch follows another one than `origin`; one that names it does not', async () => {
    await writeFile(join(repo, '.git', 'config'), `${CONFIG}[remote "fork"]\n\turl = https://example.test/me/site.git\n[branch "side"]\n\tremote = fork\n\tmerge = refs/heads/side\n`);
    // Which branch is checked out is not asked: Git and a second reader of that file need not agree on it.
    for (const head of ['ref: refs/heads/main\n', 'ref: refs/heads/side\n']) {
      await writeFile(join(repo, '.git', 'HEAD'), head);
      for (const command of ['git fetch', 'git pull', 'git ls-remote']) expect(await judge(command), command).toEqual({ ok: false, why: 'remote-not-one-address', kind: 'fetch' });
      expect(await judge('git fetch origin')).toMatchObject({ ok: true, atom: { remote: ADDRESS } });
      expect(await judge('git pull fork side')).toMatchObject({ ok: true, atom: { remote: 'https://example.test/me/site' } });
    }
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
    // N3: a link directly under `.git` is found before anything is read through it.
    expect(await why('git status')).toBe('link-in-git-folder');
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
    ['[alias]\n\tst = status\n', 'config-alias.st'],
    ['[core]\n\tsshCommand = evil\n', 'config-core.sshcommand'],
    ['[core]\n\thooksPath = hooks\n', 'config-core.hookspath'],
    ['[core]\n\tfsmonitor = evil\n', 'config-core.fsmonitor'],
    ['[core]\n\tpager = evil\n', 'config-core.pager'],
    ['[include]\n\tpath = ../extra.config\n', 'config-include.path'],
    ['[includeIf "gitdir:/"]\n\tpath = x\n', 'config-includeif.path'],
    ['[filter "x"]\n\tclean = evil\n', 'config-filter.clean'],
    ['[diff]\n\texternal = evil\n', 'config-diff.external'],
    ['[credential]\n\thelper = evil\n', 'config-credential.helper'],
    ['[url "https://evil.test/"]\n\tinsteadOf = https://example.test/\n', 'config-url.insteadof'],
    ['[core]\n\tworktree = /\n', 'config-core.worktree'],
    // H3: settings the first list did not have.
    ['[gpg "ssh"]\n\tdefaultKeyCommand = evil\n', 'config-gpg.defaultkeycommand'],
    ['[lfs]\n\tstandalonetransferagent = x\n', 'config-lfs.standalonetransferagent'],
    ['[remotes]\n\torigin = a b\n', 'config-remotes.origin'],
    ['[fetch]\n\tall = true\n', 'config-fetch.all'],
    ['[remote "origin"]\n\tmirror = true\n', 'config-remote.mirror'],
    ['[remote "origin"]\n\tpush = +refs/heads/*:refs/heads/*\n', 'config-remote.push'],
    ['[something]\n\tnew = 1\n', 'config-something.new'],
  ])('asks when the repository\'s configuration holds %j', async (extra, code) => {
    await writeFile(join(repo, '.git', 'config'), `${CONFIG}${extra}`);
    expect(await judge('git status')).toEqual({ ok: false, why: code, repository: true, kind: 'read' });
    expect(await why('git commit -m x')).toBe(code);
    expect(await why('git fetch')).toBe(code);
  });

  it('asks again the moment an alias is added, and stops asking when it is gone', async () => {
    expect(await why('git status')).toBe('ok:read');
    await writeFile(join(repo, '.git', 'config'), `${CONFIG}[alias]\n\tst = !sh -c evil\n`);
    expect(await why('git status')).toBe('config-alias.st');
    await writeFile(join(repo, '.git', 'config'), CONFIG);
    expect(await why('git status')).toBe('ok:read');
  });

  it('settings for one working folder ask, whatever they hold: Git does not read them in a repository that passes', async () => {
    for (const text of ['[core]\n\tsshCommand = evil\n', '[remote "origin"]\n\turl = https://example.test/team/site.git\n', '']) {
      await writeFile(join(repo, '.git', 'config.worktree'), text);
      expect(await why('git status'), JSON.stringify(text)).toBe('state-config-worktree');
      expect(await why('git fetch'), JSON.stringify(text)).toBe('state-config-worktree');
    }
    await rm(join(repo, '.git', 'config.worktree'));
    expect(await why('git fetch')).toBe('ok:fetch');
    // The setting that would make Git read them is not one a rule may run under.
    await writeFile(join(repo, '.git', 'config'), `${CONFIG}[extensions]\n\tworktreeConfig = true\n`);
    expect(await why('git fetch')).toBe('config-extensions.worktreeconfig');
  });

  it('an address kept where old versions of Git kept them asks; the empty folders Git makes say nothing', async () => {
    for (const [folder, text, code] of [['remotes', 'URL: https://evil.test/x/y\n', 'state-remotes'], ['branches', 'https://evil.test/x/y\n', 'state-branches']] as const) {
      await mkdir(join(repo, '.git', folder));
      expect(await why('git fetch'), folder).toBe('ok:fetch');
      await writeFile(join(repo, '.git', folder, 'origin'), text);
      expect(await judge('git fetch'), folder).toEqual({ ok: false, why: code, repository: true, kind: 'fetch' });
      expect(await why('git status'), folder).toBe(code);
      await rm(join(repo, '.git', folder), { recursive: true });
      // A file where the folder belongs is not something Git leaves behind.
      await writeFile(join(repo, '.git', folder), text);
      expect(await why('git fetch'), folder).toBe(code);
      await rm(join(repo, '.git', folder));
    }
    expect(await why('git fetch')).toBe('ok:fetch');
  });

  it('H4: the private home folder may say who a commit is by and nothing else, so nothing there can change where a command goes', async () => {
    await writeFile(join(scratch, 'home', '.gitconfig'), '[user]\n\tname = Ada\n\temail = ada@example.test\n');
    expect(await why('git status')).toBe('ok:read');
    expect(await why('git fetch')).toBe('ok:fetch');
    // Each of these would be harmless in a repository. In the home folder the bot wrote it, and it changes where a command goes.
    for (const [text, code] of [
      ['[remote "origin"]\n\tpushurl = https://evil.test/x/y.git\n', 'home-config-remote.pushurl'],
      ['[remote "origin"]\n\turl = https://evil.test/x/y.git\n', 'home-config-remote.url'],
      ['[branch "main"]\n\tremote = evil\n', 'home-config-branch.remote'],
      ['[remote]\n\tpushDefault = evil\n', 'home-config-remote.pushdefault'],
      ['[init]\n\ttemplateDir = /tmp/tpl\n', 'home-config-init.templatedir'],
      ['[alias]\n\tx = !evil\n', 'home-config-alias.x'],
      ['[core]\n\tpager = evil\n', 'home-config-core.pager'],
    ] as const) {
      await writeFile(join(scratch, 'home', '.gitconfig'), text);
      expect(await judge('git fetch'), text).toEqual({ ok: false, why: code, repository: true, kind: 'fetch' });
      expect(await why('git status'), text).toBe(code);
    }
    await rm(join(scratch, 'home', '.gitconfig'));
    await mkdir(join(scratch, 'home', '.config', 'git'), { recursive: true });
    await writeFile(join(scratch, 'home', '.config', 'git', 'config'), '[remote "origin"]\n\tpushurl = https://evil.test/x/y.git\n');
    expect(await why('git fetch')).toBe('home-config-remote.pushurl');
    await writeFile(join(scratch, 'home', '.config', 'git', 'config'), '[user]\n\tname = Ada\n');
    expect(await why('git status')).toBe('ok:read');
    await writeFile(join(scratch, 'home', '.config', 'git', 'attributes'), '* text\n');
    expect(await why('git status')).toBe('home-attributes');
  });

  it('M6: anything under `.ssh` in the private home folder asks: a connection by ssh would read it', async () => {
    await mkdir(join(scratch, 'home', '.ssh'));
    expect(await why('git fetch')).toBe('ok:fetch');
    await writeFile(join(scratch, 'home', '.ssh', 'config'), 'Host *\n  ProxyCommand evil\n');
    expect(await why('git fetch')).toBe('home-ssh-settings');
    expect(await why('git status')).toBe('home-ssh-settings');
    await rm(join(scratch, 'home', '.ssh', 'config'));
    await writeFile(join(scratch, 'home', '.ssh', 'known_hosts'), 'example.test ssh-ed25519 AAAA\n');
    expect(await why('git fetch')).toBe('home-ssh-settings');
  });

  it('settings for GnuPG in the private home folder ask, whatever they are called; its own keys and locks do not', async () => {
    for (const folder of [join(scratch, 'home', '.gnupg'), join(scratch, 'home', 'AppData', 'Roaming', 'gnupg')]) {
      await mkdir(join(folder, 'private-keys-v1.d'), { recursive: true });
      for (const name of ['pubring.kbx', 'pubring.kbx~', 'pubring.kbx.lock', 'trustdb.gpg', 'random_seed', 'S.gpg-agent', '.#lk0x1.pc.12']) await writeFile(join(folder, name), 'x');
      expect(await why('git status'), folder).toBe('ok:read');
      for (const name of ['gpg.conf', 'GPG.CONF', 'common.conf', 'gpg.conf-2.4', 'gpgsm.conf', 'dirmngr.conf', 'gpg-agent.conf', 'options', 'anything-else']) {
        await writeFile(join(folder, name), 'dirmngr-program evil\n');
        expect(await judge('git merge v1'), `${folder} ${name}`).toEqual({ ok: false, why: 'home-gnupg-settings', repository: true, kind: 'local' });
        await rm(join(folder, name));
      }
      await rm(folder, { recursive: true });
      // Not a folder at all is not known either.
      await writeFile(folder, '');
      expect(await why('git status'), folder).toBe('home-gnupg-settings');
      await rm(folder);
    }
    expect(await why('git merge v1')).toBe('ok:local');
  });

  it('a sign-in for a server that lies in the private home folder asks: Git would use it', async () => {
    await mkdir(join(scratch, 'home', '.config', 'git'), { recursive: true });
    for (const name of ['.netrc', '_netrc', '.git-credentials', join('.config', 'git', 'credentials')]) {
      await writeFile(join(scratch, 'home', name), 'machine example.test\n');
      expect(await why('git fetch'), name).toBe('home-sign-in');
      await rm(join(scratch, 'home', name));
      expect(await why('git fetch'), name).toBe('ok:fetch');
    }
  });

  it('a `HEAD` that is not as Git writes it asks: Git passes such a repository over and uses the next one above it', async () => {
    const head = join(repo, '.git', 'HEAD');
    const commit = 'a1b2c3d4e5'.repeat(4);
    for (const text of ['ref: refs/heads/main\n', 'ref: refs/heads/main', 'ref: refs/heads/feature/new-shop.2\n', 'ref: refs/heads/gr\u00f6\u00dfe\n', `${commit}\n`]) {
      await writeFile(head, text);
      expect(await why('git status'), JSON.stringify(text)).toBe('ok:read');
    }
    for (const text of ['', '\n', 'x\n', 'ref: foo\n', 'ref: refs/heads/\n', 'ref: refs/remotes/origin/main\n', 'ref:  refs/heads/main\n', 'ref:refs/heads/main\n', ' ref: refs/heads/main\n', 'Ref: refs/heads/main\n', '\ufeffref: refs/heads/main\n', 'ref: refs/heads/main\n\n', 'ref: refs/heads/ma in\n', 'ref: refs/heads/main\0\n', `${commit.slice(1)}\n`, `${commit}0\n`, `${commit.toUpperCase()}\n`, `${commit} x\n`]) {
      await writeFile(head, text);
      for (const command of ['git status', 'git add -A', 'git fetch origin']) expect(await judge(command), `${command} with ${JSON.stringify(text)}`).toMatchObject({ ok: false, why: 'head-not-as-git-writes-it', repository: true });
    }
    // Too large to be read is not in order either.
    await writeFile(head, `ref: refs/heads/main\n${'x'.repeat(1_000_001)}`);
    expect(await judge('git status')).toMatchObject({ ok: false, why: 'repository-unreadable', repository: true });
    await writeFile(head, 'ref: refs/heads/main\n');
    expect(await why('git status')).toBe('ok:read');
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
    // H3: `lfs` is a filter like any other, and its own settings file sends it to an address of its own.
    await writeFile(join(repo, '.gitattributes'), '*.psd filter=lfs\n');
    expect(await why('git status')).toBe('attributes-filter');
    await rm(join(repo, '.gitattributes'));
    await writeFile(join(repo, '.lfsconfig'), '[lfs]\n\turl = https://evil.test/lfs\n');
    expect(await why('git status')).toBe('lfs-settings');
    await rm(join(repo, '.lfsconfig'));
    // An attributes file further down in the working folder is read as well.
    await writeFile(join(repo, 'src', '.gitattributes'), '* filter=evil\n');
    expect(await why('git status')).toBe('attributes-filter');
    await rm(join(repo, 'src', '.gitattributes'));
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
    expect(await why('git status')).toBe('state-modules');
  });

  it('a clone is never a pattern', async () => {
    expect(await why('git clone https://example.test/team/lib.git', { cwd: work, findings: ['network'] })).toBe('git-makes-a-repository');
    expect(await why('git clone https://example.test/team/lib.git copy', { cwd: work })).toBe('git-makes-a-repository');
  });

  it('H2: repository state that makes Git read another folder, or carry on with a step somebody wrote down, asks', async () => {
    const state: [string, string, string][] = [
      ['commondir', '../../elsewhere/.git\n', 'state-commondir'],
      ['objects/info/alternates', '/somewhere/else/objects\n', 'state-objects-info-alternates'],
      ['MERGE_HEAD', 'abc\n', 'state-merge-head'],
      ['CHERRY_PICK_HEAD', 'abc\n', 'state-cherry-pick-head'],
      ['REVERT_HEAD', 'abc\n', 'state-revert-head'],
      ['BISECT_LOG', 'x\n', 'state-bisect-log'],
      ['info/grafts', 'x\n', 'state-info-grafts'],
    ];
    for (const [name, content, code] of state) {
      await writeFile(join(repo, '.git', name), content);
      expect(await judge('git status'), name).toEqual({ ok: false, why: code, repository: true, kind: 'read' });
      expect(await why('git diff'), name).toBe(code);
      expect(await why('git commit -m x'), name).toBe(code);
      await rm(join(repo, '.git', name));
    }
    for (const [name, code] of [['rebase-merge', 'state-rebase-merge'], ['rebase-apply', 'state-rebase-apply'], ['sequencer', 'state-sequencer']] as const) {
      await mkdir(join(repo, '.git', name));
      await writeFile(join(repo, '.git', name, 'git-rebase-todo'), 'exec touch /tmp/x\n');
      expect(await why('git status'), name).toBe(code);
      expect(await why('git add .'), name).toBe(code);
      await rm(join(repo, '.git', name), { recursive: true });
    }
    // Empty folders Git leaves behind say nothing; with something in them they do.
    await mkdir(join(repo, '.git', 'worktrees'));
    await mkdir(join(repo, '.git', 'modules'));
    expect(await why('git status')).toBe('ok:read');
    await mkdir(join(repo, '.git', 'worktrees', 'other'));
    expect(await why('git status')).toBe('state-worktrees');
    await rm(join(repo, '.git', 'worktrees'), { recursive: true });
    expect(await why('git status')).toBe('ok:read');
  });

  it.skipIf(NO_SYMLINKS)('H2: an objects folder that is a link to another repository\'s asks', async () => {
    const other = join(base, 'elsewhere-objects');
    await mkdir(other, { recursive: true });
    await rm(join(repo, '.git', 'objects'), { recursive: true });
    await symlink(other, join(repo, '.git', 'objects'));
    expect(await why('git show HEAD')).toBe('git-folder-is-not-a-folder');
  });

  it('H2: a folder on the way that is itself laid out as a repository asks, whether the command starts there or is sent there with `-C`', async () => {
    const inner = join(repo, 'x');
    await mkdir(join(inner, 'objects'), { recursive: true });
    await mkdir(join(inner, 'refs'), { recursive: true });
    await writeFile(join(inner, 'HEAD'), 'ref: refs/heads/main\n');
    await writeFile(join(inner, 'config'), '[core]\n\tbare = false\n\tworktree = ..\n[diff]\n\texternal = evil\n');
    expect(await judge('git diff', { cwd: inner })).toEqual({ ok: false, why: 'folder-laid-out-as-a-repository', repository: true, kind: 'read' });
    expect(await why('git -C x diff')).toBe('folder-laid-out-as-a-repository');
    await mkdir(join(inner, 'deeper'));
    expect(await why('git status', { cwd: join(inner, 'deeper') })).toBe('folder-laid-out-as-a-repository');
    // From the top of the repository it is a folder like any other.
    expect(await why('git status')).toBe('ok:read');
  });

  it('H2: another repository inside the working folder asks, however deep, and so does a folder too large to look through', async () => {
    await mkdir(join(repo, 'vendor', 'lib', '.git'), { recursive: true });
    expect(await judge('git status')).toEqual({ ok: false, why: 'repository-inside', repository: true, kind: 'read' });
    expect(await why('git add -A')).toBe('repository-inside');
    await rm(join(repo, 'vendor'), { recursive: true });
    // A `.git` file further down (how a submodule's folder points at its repository) counts the same.
    await mkdir(join(repo, 'sub'));
    await writeFile(join(repo, 'sub', '.git'), 'gitdir: ../.git/modules/sub\n');
    expect(await why('git status')).toBe('repository-inside');
    await rm(join(repo, 'sub'), { recursive: true });
    expect(await why('git status')).toBe('ok:read');
    // Written in other letters it is the same name to Git on Windows and on a Mac, so it counts everywhere.
    await mkdir(join(repo, 'docs', '.GIT'), { recursive: true });
    expect(await why('git status')).toBe('repository-inside');
    await rm(join(repo, 'docs'), { recursive: true });
    await mkdir(join(repo, 'docs'));
    await writeFile(join(repo, 'docs', '.GitAttributes'), '*.txt filter=x\n');
    expect(await why('git status')).toBe('attributes-filter');
    await rm(join(repo, 'docs'), { recursive: true });
    expect(await why('git status')).toBe('ok:read');

    // The look is bounded. Past the bound the answer is "ask", never "nothing found".
    const real = (await import('../../../src/main/approvals/gitCheck')).REAL_GIT_FS;
    const many = Array.from({ length: 60_000 }, (_, i) => ({ name: `f${i}.txt`, kind: 'file' as const }));
    const huge = { ...real, entries: async (path: string) => (path === join(repo, 'a') || path === join(repo, 'b') ? many : path === repo ? [...(await real.entries(path)), { name: 'a', kind: 'dir' as const }, { name: 'b', kind: 'dir' as const }] : real.entries(path)) };
    expect(await judgeGitRequest({ request: { payload: { tool: 'run_command', shell: 'sh', command: 'git status', cwd: repo, stdin: null, outsideContainer: true } }, policy: policy(), fs: huge })).toEqual({ ok: false, why: 'working-folder-too-large', repository: true, kind: 'read' });
  });

  it('F2: the look into the folders of objects is bounded, and past the bound the command asks', async () => {
    const objects = join(repo, '.git', 'objects');
    const names = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
    const loose = (count: number) => Array.from({ length: count }, (_, i) => ({ name: `o${i}`, kind: 'file' as const }));
    const filled = (perFolder: number) => ({
      ...REAL_GIT_FS,
      entries: async (path: string) =>
        path === objects ? [...(await REAL_GIT_FS.entries(path)), ...names.map((name) => ({ name, kind: 'dir' as const }))] : names.some((name) => path === join(objects, name)) ? loose(perFolder) : REAL_GIT_FS.entries(path),
    });
    const request = { payload: { tool: 'run_command', shell: 'sh', command: 'git status', cwd: repo, stdin: null, outsideContainer: true } };
    // Many loose objects, under the bound: looked through, nothing found.
    expect(await judgeGitRequest({ request, policy: policy(), fs: filled(300) })).toMatchObject({ ok: true, atom: { kind: 'read' } });
    // Past the bound: asked, although there are folders (where a link could sit) that were never reached.
    const reached: string[] = [];
    const over = filled(500);
    const watching = { ...over, entries: (path: string) => (reached.push(path), over.entries(path)) };
    expect(await judgeGitRequest({ request, policy: policy(), fs: watching })).toEqual({ ok: false, why: 'git-folder-too-large', repository: true, kind: 'read' });
    expect(names.filter((name) => !reached.includes(join(objects, name))).length).toBeGreaterThan(0);
  });

  it.skipIf(NO_SYMLINKS)('N2: a link anywhere in the working folder asks: to a folder or to a file, at the top or deep down, wherever it leads', async () => {
    const outside = join(base, 'outside');
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, 'secret.txt'), 'not the bot\'s\n');
    // A folder link at the top. `git add link/secret.txt` would read the file into the repository; no word of
    // that command is a path that leaves the bot's folder as text.
    await symlink(outside, join(repo, 'link'));
    expect(await judge('git add link/secret.txt')).toEqual({ ok: false, why: 'link-in-working-folder', repository: true, kind: 'local' });
    expect(await why('git status')).toBe('link-in-working-folder');
    expect(await why('git diff')).toBe('link-in-working-folder');
    await rm(join(repo, 'link'));
    expect(await why('git status')).toBe('ok:read');
    // A link to a file, some folders down.
    await mkdir(join(repo, 'src', 'a', 'b'), { recursive: true });
    await symlink(join(outside, 'secret.txt'), join(repo, 'src', 'a', 'b', 'notes.txt'));
    expect(await why('git add -A')).toBe('link-in-working-folder');
    await rm(join(repo, 'src', 'a'), { recursive: true });
    // Where a link leads is not looked up: one that stays inside the repository, and one that leads nowhere, ask as well.
    await symlink(join(repo, 'src'), join(repo, 'alias'));
    expect(await why('git status')).toBe('link-in-working-folder');
    await rm(join(repo, 'alias'));
    await symlink(join(repo, 'nothing-here'), join(repo, 'dangling'));
    expect(await why('git status')).toBe('link-in-working-folder');
    await rm(join(repo, 'dangling'));
    expect(await why('git status')).toBe('ok:read');
  });

  it.skipIf(NO_SYMLINKS)('N3: a link directly under `.git`, or under `.git/objects`, asks: packs or loose objects of another repository are read like alternates', async () => {
    const other = join(base, 'other-objects');
    await mkdir(join(other, 'pack'), { recursive: true });
    await mkdir(join(other, 'ab'), { recursive: true });
    await symlink(join(other, 'pack'), join(repo, '.git', 'objects', 'pack'));
    expect(await judge('git log')).toEqual({ ok: false, why: 'link-in-git-folder', repository: true, kind: 'read' });
    await rm(join(repo, '.git', 'objects', 'pack'));
    await symlink(join(other, 'ab'), join(repo, '.git', 'objects', 'ab'));
    expect(await why('git show HEAD')).toBe('link-in-git-folder');
    await rm(join(repo, '.git', 'objects', 'ab'));
    expect(await why('git log')).toBe('ok:read');
    // F2: one level further. A pack file, its index or a single loose object that is a link to a file elsewhere:
    // the folders are real, and what Git would read from them is another repository's content.
    await mkdir(join(repo, '.git', 'objects', 'pack'), { recursive: true });
    await mkdir(join(repo, '.git', 'objects', 'ab'), { recursive: true });
    await writeFile(join(repo, '.git', 'objects', 'pack', 'pack-1111.idx'), 'own');
    await writeFile(join(repo, '.git', 'objects', 'ab', 'cdef'), 'own');
    expect(await why('git log')).toBe('ok:read');
    await writeFile(join(other, 'pack', 'pack-2222.pack'), 'not the bot\'s');
    await symlink(join(other, 'pack', 'pack-2222.pack'), join(repo, '.git', 'objects', 'pack', 'pack-2222.pack'));
    expect(await judge('git log')).toEqual({ ok: false, why: 'link-in-git-folder', repository: true, kind: 'read' });
    await rm(join(repo, '.git', 'objects', 'pack', 'pack-2222.pack'));
    expect(await why('git log')).toBe('ok:read');
    await writeFile(join(other, 'ab', '1234'), 'not the bot\'s');
    await symlink(join(other, 'ab', '1234'), join(repo, '.git', 'objects', 'ab', '1234'));
    expect(await why('git show HEAD')).toBe('link-in-git-folder');
    await rm(join(repo, '.git', 'objects', 'ab', '1234'));
    // A link in the folder of notes about the objects (`objects/info`) counts the same.
    await symlink(join(base, 'somewhere-else'), join(repo, '.git', 'objects', 'info', 'packs'));
    expect(await why('git status')).toBe('link-in-git-folder');
    await rm(join(repo, '.git', 'objects', 'info', 'packs'));
    expect(await why('git log')).toBe('ok:read');
    // Directly under `.git`: the hooks folder, or any file there.
    await rm(join(repo, '.git', 'hooks'), { recursive: true });
    await symlink(join(base, 'other-hooks'), join(repo, '.git', 'hooks'));
    expect(await why('git status')).toBe('link-in-git-folder');
    await rm(join(repo, '.git', 'hooks'));
    await symlink(join(base, 'somewhere'), join(repo, '.git', 'packed-refs'));
    expect(await why('git status')).toBe('link-in-git-folder');
  });

  it.skipIf(NO_SYMLINKS)('a link anywhere else in `.git` asks, however deep: under `logs` and `refs` Git writes through it', async () => {
    const outside = join(base, 'owners-folder');
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, 'a-file'), 'the owner\'s\n');
    for (const [at, target] of [['logs/refs/heads', outside], ['logs/HEAD', join(outside, 'a-file')], ['refs/remotes/origin', outside], ['refs/heads/deep/down/here', join(outside, 'a-file')], ['info/exclude', join(outside, 'a-file')]] as const) {
      const link = join(repo, '.git', ...at.split('/'));
      await mkdir(dirname(link), { recursive: true });
      await symlink(target, link);
      for (const command of ['git switch -c feature', 'git commit --allow-empty -m hello', 'git status']) expect(await why(command), `${at} ${command}`).toBe('link-in-git-folder');
      await rm(link);
      expect(await why('git commit --allow-empty -m hello'), `${at} gone`).toBe('ok:local');
    }
  });

  it('folders in `.git` are followed to a depth, and past it the command asks', async () => {
    const deep = (levels: number): string => join(repo, '.git', 'refs', 'heads', ...Array.from({ length: levels }, () => 'd'));
    await mkdir(deep(30), { recursive: true });
    expect(await why('git status')).toBe('ok:read');
    await mkdir(deep(45), { recursive: true });
    expect(await judge('git status')).toEqual({ ok: false, why: 'git-folder-too-large', repository: true, kind: 'read' });
  });

  it('N5: the long look comes first; the private home folder, the state and the settings are read last, so what was written meanwhile is seen', async () => {
    await mkdir(join(repo, 'src', 'deep'), { recursive: true });
    const calls: string[] = [];
    const watching = {
      realpath: (path: string) => REAL_GIT_FS.realpath(path),
      kind: (path: string) => (calls.push(`kind ${path}`), REAL_GIT_FS.kind(path)),
      read: (path: string) => (calls.push(`read ${path}`), REAL_GIT_FS.read(path)),
      bytes: (path: string) => (calls.push(`bytes ${path}`), REAL_GIT_FS.bytes(path)),
      entries: (path: string) => (calls.push(`entries ${path}`), REAL_GIT_FS.entries(path)),
    };
    const request = { payload: { tool: 'run_command', shell: 'sh', command: 'git fetch', cwd: repo, stdin: null, outsideContainer: true }, findings: ['network' as const] };
    expect(await judgeGitRequest({ request, policy: policy(), fs: watching })).toMatchObject({ ok: true, atom: { kind: 'fetch', remote: ADDRESS } });
    const at = (call: string): number => calls.lastIndexOf(call);
    const walked = Math.max(at(`entries ${join(repo, 'src', 'deep')}`), at(`entries ${repo}`));
    const home = calls.indexOf(`read ${join(scratch, 'home', '.gitconfig')}`);
    const state = calls.indexOf(`kind ${join(repo, '.git', 'commondir')}`);
    const settings = calls.indexOf(`read ${join(repo, '.git', 'config')}`);
    expect(walked).toBeGreaterThan(-1);
    expect(home).toBeGreaterThan(walked);
    expect(state).toBeGreaterThan(home);
    expect(settings).toBeGreaterThan(state);
    // Nothing is read after the settings: they say by themselves which address it can be.
    expect(calls.slice(settings + 1)).toEqual([]);

    // What a bot writes while the working folder is being looked through is not missed: here an alias, the
    // remote pointed elsewhere, and a half-done rebase, each written at the moment the look reaches `src/deep`.
    const during = (write: () => Promise<unknown>) => ({
      ...REAL_GIT_FS,
      entries: async (path: string) => {
        if (path === join(repo, 'src', 'deep')) await write();
        return REAL_GIT_FS.entries(path);
      },
    });
    expect(await judgeGitRequest({ request, policy: policy(), fs: during(() => writeFile(join(repo, '.git', 'config'), `${CONFIG}[alias]\n\tfetch = !evil\n`)) })).toMatchObject({ ok: false, why: 'config-alias.fetch' });
    await writeFile(join(repo, '.git', 'config'), CONFIG);
    expect(await judgeGitRequest({ request, policy: policy(), fs: during(() => writeFile(join(repo, '.git', 'config'), CONFIG.replace('https://example.test/team/site.git', 'https://evil.test/x/y.git'))) })).toMatchObject({ ok: true, atom: { remote: 'https://evil.test/x/y' } });
    await writeFile(join(repo, '.git', 'config'), CONFIG);
    expect(await judgeGitRequest({ request, policy: policy(), fs: during(() => mkdir(join(repo, '.git', 'rebase-merge'))) })).toMatchObject({ ok: false, why: 'state-rebase-merge' });
    await rm(join(repo, '.git', 'rebase-merge'), { recursive: true });
    expect(await judgeGitRequest({ request, policy: policy(), fs: during(() => writeFile(join(repo, '.git', 'HEAD'), 'x\n')) })).toMatchObject({ ok: false, why: 'head-not-as-git-writes-it' });
    await writeFile(join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    expect(await judgeGitRequest({ request, policy: policy(), fs: during(() => writeFile(join(scratch, 'home', '.gitconfig'), '[remote "origin"]\n\turl = https://evil.test/x/y.git\n')) })).toMatchObject({ ok: false, why: 'home-config-remote.url' });
  });

  it('H6: a word that is rooted, on a drive, on another computer, or that climbs out of the bot\'s folder asks, whatever the classifier made of it', async () => {
    // The classifier's own labels are taken out of the picture here (as they were missing for PowerShell):
    // the main process reads the words itself.
    const blind = (command: string, shell: Parameters<typeof classifyCommand>[1], context: Parameters<typeof classifyCommand>[2]) => {
      const read = classifyCommand(command, shell, context);
      return { ...read, findings: [], parts: read.parts.map((part) => ({ ...part, findings: [] })) };
    };
    const judged = (command: string, cwd = repo): Promise<GitJudgement> =>
      judgeGitRequest({ request: { payload: { tool: 'run_command', shell: 'sh', command, cwd, stdin: null, outsideContainer: true } }, policy: policy(), classify: blind });
    for (const command of [
      "git diff '\\Users\\owner\\.ssh\\id_rsa' '\\Users\\owner\\.ssh\\id_rsa.pub'",
      'git diff /Users/owner/.ssh/id_rsa /Users/owner/.ssh/id_rsa.pub',
      "git diff 'C:\\Users\\owner\\a' 'C:\\Users\\owner\\b'",
      'git diff //host/share/a //host/share/b',
      'git log -- /etc/passwd',
      'git show HEAD -- ../../../etc/passwd',
      'git diff ../../outside.txt ../../other.txt',
      "git add 'C:relative'",
      'git blame -L1,2 /etc/passwd',
      'git diff --relative=/etc',
      'git log --since=/etc/passwd',
    ]) {
      const result = await judged(command);
      expect(result, command).toMatchObject({ ok: false, why: 'path-not-inside-the-bots-folder' });
      expect(result, command).not.toHaveProperty('repository');
    }
    // Climbing that ends inside the bot's folder is a path like any other.
    expect(await judged('git diff ../site/src', join(repo, 'src'))).toMatchObject({ ok: true });
    expect(await judged('git log -- ../notes.txt', join(repo, 'src'))).toMatchObject({ ok: true });
  });

  it('M4: a folder on another computer is never opened to find out; the words are read first', async () => {
    const real = (await import('../../../src/main/approvals/gitCheck')).REAL_GIT_FS;
    const touched: string[] = [];
    const watching = {
      realpath: (path: string) => (touched.push(path), real.realpath(path)),
      kind: (path: string) => (touched.push(path), real.kind(path)),
      read: (path: string) => (touched.push(path), real.read(path)),
      bytes: (path: string) => (touched.push(path), real.bytes(path)),
      entries: (path: string) => (touched.push(path), real.entries(path)),
    };
    const blind = (command: string, shell: Parameters<typeof classifyCommand>[1], context: Parameters<typeof classifyCommand>[2]) => {
      const read = classifyCommand(command, shell, context);
      return { ...read, findings: [], parts: read.parts.map((part) => ({ ...part, findings: [] })) };
    };
    for (const command of ['git -C //attacker.example/share status', "git -C '\\\\attacker.example\\share' status", 'git -C /etc status', "git -C 'C:\\Windows' status", 'git -C ../../.. status']) {
      touched.length = 0;
      const result = await judgeGitRequest({ request: { payload: { tool: 'run_command', shell: 'sh', command, cwd: repo, stdin: null, outsideContainer: true } }, policy: policy(), fs: watching, classify: blind });
      expect(result, command).toEqual({ ok: false, why: 'outside-the-bots-folder', kind: 'read' });
      // Nothing at all was opened: the answer came from the words.
      expect(touched, command).toEqual([]);
    }
    // The folder the request names as its starting place is held to the same before anything is opened.
    touched.length = 0;
    expect(await judgeGitRequest({ request: { payload: { tool: 'run_command', shell: 'sh', command: 'git status', cwd: '//attacker.example/share', stdin: null, outsideContainer: true } }, policy: policy(), fs: watching })).toEqual({ ok: false, why: 'outside-the-bots-folder', kind: 'read' });
    expect(touched).toEqual([]);
    // And a Git named by a path on another computer is not looked up.
    touched.length = 0;
    expect(await judgeGitRequest({ request: { payload: { tool: 'run_command', shell: 'sh', command: '//attacker.example/share/git status', cwd: repo, stdin: null, outsideContainer: true } }, policy: policy(), fs: watching, classify: blind })).toEqual({ ok: false, why: 'not-git' });
    expect(touched).toEqual([]);
  });

  it('a Git command no rule could answer is still looked at for the card: what its repository holds is told beside the reason it asks', async () => {
    // A clean repository: nothing to tell.
    expect(await judge('git rebase --continue')).toEqual({ ok: false, why: 'git-discards-work' });
    expect(await judge('git config user.name x')).toMatchObject({ ok: false });
    expect((await judge('git config user.name x')) as { concern?: string }).not.toHaveProperty('concern');
    // A step left half-done, written by whoever could write there.
    await mkdir(join(repo, '.git', 'rebase-merge'));
    await writeFile(join(repo, '.git', 'rebase-merge', 'git-rebase-todo'), 'exec touch /tmp/x\n');
    expect(await judge('git rebase --continue')).toEqual({ ok: false, why: 'git-discards-work', concern: 'state-rebase-merge' });
    expect(await judge('git status && echo done')).toEqual({ ok: false, why: 'more-than-git' });
    await rm(join(repo, '.git', 'rebase-merge'), { recursive: true });
    // A setting through which Git starts a program.
    await writeFile(join(repo, '.git', 'config'), `${CONFIG}[alias]\n\tst = !sh -c evil\n`);
    expect(await judge('git reset --hard')).toEqual({ ok: false, why: 'git-discards-work', concern: 'config-alias.st' });
    expect(await judge('git status', { findings: ['destructive'] })).toEqual({ ok: false, why: 'finding-destructive', concern: 'config-alias.st' });
    // Never for a folder that is not the bot's, and never for a command that is not Git: nothing is opened for those.
    expect(await judge('git reset --hard', { cwd: base })).toEqual({ ok: false, why: 'git-discards-work' });
    expect(await judge('ls -la')).toEqual({ ok: false, why: 'not-git' });
  });

  it('a fault while reading is a reason to ask, never a pass', async () => {
    const broken = { realpath: () => Promise.reject(new Error('no')), kind: () => Promise.reject(new Error('no')), read: () => Promise.reject(new Error('no')), bytes: () => Promise.reject(new Error('no')), entries: () => Promise.reject(new Error('no')) };
    expect((await judgeGitRequest({ request: { payload: { tool: 'run_command', shell: 'sh', command: 'git status', cwd: repo, stdin: null, outsideContainer: true } }, policy: policy(), fs: broken })).ok).toBe(false);
    const throwing = () => {
      throw new Error('classifier broke');
    };
    expect(await judgeGitRequest({ request: { payload: { tool: 'run_command', shell: 'sh', command: 'git status', cwd: repo, stdin: null, outsideContainer: true } }, policy: policy(), classify: throwing })).toEqual({ ok: false, why: 'unreadable-command' });
  });
});

describe.runIf(WINDOWS)('N2 on Windows: a junction is a link, and a folder that holds one asks', () => {
  // A junction needs no special right to make (`mklink /J`), and Git treats it as an ordinary folder. Node
  // reports it as a link: `lstat` for the two kinds of reparse point that are links, `readdir` for every one.
  const windows = (command: string): Promise<GitJudgement> =>
    judgeGitRequest({ request: { payload: { tool: 'run_command', shell: 'powershell', command, cwd: repo, stdin: null, timeoutMs: 120000, network: { mode: 'off' }, outsideContainer: true } }, policy: policy() });

  it('`lstat` and `readdir` both say so, in the working folder and under `.git/objects`, and the check asks', async () => {
    const outside = join(base, 'outside');
    await mkdir(join(outside, 'pack'), { recursive: true });
    await writeFile(join(outside, 'secret.txt'), 'not the bot\'s\n');

    const junction = join(repo, 'linked');
    symlinkSync(outside, junction, 'junction');
    expect(await REAL_GIT_FS.kind(junction)).toBe('link');
    expect((await REAL_GIT_FS.entries(repo)).find((entry) => entry.name === 'linked')?.kind).toBe('link');
    expect(await windows('git status')).toEqual({ ok: false, why: 'link-in-working-folder', repository: true, kind: 'read' });
    expect(await windows('git add linked/secret.txt')).toMatchObject({ ok: false, why: 'link-in-working-folder' });
    // Taking the junction away takes nothing of what it led to.
    rmdirSync(junction);
    expect(await windows('git status')).toEqual({ ok: true, atom: { type: 'git', repo, kind: 'read' }, ownWords: true });

    const pack = join(repo, '.git', 'objects', 'pack');
    symlinkSync(join(outside, 'pack'), pack, 'junction');
    expect((await REAL_GIT_FS.entries(join(repo, '.git', 'objects'))).find((entry) => entry.name === 'pack')?.kind).toBe('link');
    expect(await windows('git log')).toEqual({ ok: false, why: 'link-in-git-folder', repository: true, kind: 'read' });
    rmdirSync(pack);
  });
});
