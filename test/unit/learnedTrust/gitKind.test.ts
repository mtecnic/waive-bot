import { describe, expect, it } from 'vitest';
import { branchFileIsCommit, classifyGitArgs, GIT_KIND_FINDINGS, GIT_KINDS, GIT_OPTION_TABLES, looksLikeRemoteName, normaliseRemoteUrl, packedRefsHave, parseGitConfig, pathForms, pushAddress, remoteAddress, unnamedRemoteAddress } from '../../../src/shared/gitTrust';
import type { GitConfigEntry, GitVerdict } from '../../../src/shared/gitTrust';

const words = (line: string): string[] => line.split(' ').filter((word) => word !== '');
const judge = (line: string): GitVerdict => classifyGitArgs(words(line));
const kind = (line: string): string => {
  const verdict = judge(line);
  return verdict.learnable ? `${verdict.kind}:${verdict.sub}` : `never:${verdict.why}`;
};
const never = (line: string): boolean => !judge(line).learnable;

describe('Git command kinds: three are learned by themselves, and a fourth only where the owner switched it on', () => {
  it('looking, changing without discarding, and fetching; sending needs a switch of its own', () => {
    expect(GIT_KINDS).toEqual(['read', 'local', 'fetch']);
  });
});

describe('Git command kinds: what only looks', () => {
  it.each([
    ['status', 'read:status'],
    ['status --short --branch', 'read:status'],
    ['status -sb', 'read:status'],
    ['status -uno', 'read:status'],
    ['status --porcelain=v2 --untracked-files=all', 'read:status'],
    ['log --oneline -n 20', 'read:log'],
    ['log -5', 'read:log'],
    ['log -n5 --graph --all --decorate', 'read:log'],
    ['log --format=%H main..HEAD -- src', 'read:log'],
    ['log -p --stat --since=2.weeks --author=Ada', 'read:log'],
    ['diff', 'read:diff'],
    ['diff --stat HEAD~1 HEAD', 'read:diff'],
    ['diff --cached -U5 -w', 'read:diff'],
    ['diff --name-only main...feature', 'read:diff'],
    ['show HEAD:README.md', 'read:show'],
    ['show --stat --format=%s HEAD', 'read:show'],
    ['rev-parse --abbrev-ref HEAD', 'read:rev-parse'],
    ['rev-parse --show-toplevel', 'read:rev-parse'],
    ['ls-files --others --exclude-standard', 'read:ls-files'],
    ['blame -L 1,20 src/a.ts', 'read:blame'],
    ['describe --tags --always', 'read:describe'],
    ['branch', 'read:branch --list'],
    ['branch --list', 'read:branch --list'],
    ['branch -a -vv', 'read:branch --list'],
    ['branch --list feature/*', 'read:branch --list'],
    ['branch --show-current', 'read:branch --list'],
    ['branch --contains=HEAD', 'read:branch --list'],
    ['branch --sort=-committerdate --format=%(refname:short)', 'read:branch --list'],
    ['tag --sort=version:refname --contains=HEAD', 'read:tag --list'],
    ['tag', 'read:tag --list'],
    ['tag -l v1.*', 'read:tag --list'],
    ['tag -n5 -l', 'read:tag --list'],
    ['remote', 'read:remote -v'],
    ['remote -v', 'read:remote -v'],
    ['stash list', 'read:stash list'],
    ['stash show -p', 'read:stash show'],
    ['--no-pager log -3', 'read:log'],
  ])('git %s', (line, expected) => {
    expect(kind(line)).toBe(expected);
  });
});

describe('Git command kinds: what changes the repository on this computer and throws nothing away', () => {
  it.each([
    ['add .', 'local:add'],
    ['add -A', 'local:add'],
    ['add -u src', 'local:add'],
    ['commit -m message', 'local:commit'],
    ['commit -am message', 'local:commit'],
    ['commit --no-edit --allow-empty -m again', 'local:commit'],
    ['commit --message=message --signoff', 'local:commit'],
    ['branch feature', 'local:branch'],
    ['branch feature main', 'local:branch'],
    ['branch --set-upstream-to=origin/main', 'local:branch'],
    ['switch main', 'local:switch'],
    ['switch -c feature', 'local:switch'],
    ['merge --no-ff feature', 'local:merge'],
    ['merge -m message feature', 'local:merge'],
    ['stash', 'local:stash'],
    ['stash push -m wip', 'local:stash'],
    ['stash -u', 'local:stash'],
    ['stash pop', 'local:stash'],
    ['stash apply --index', 'local:stash'],
    ['tag v1.0', 'local:tag'],
    ['tag -a v1.0 -m release', 'local:tag'],
    ['mv a.txt b.txt', 'local:mv'],
    ['cherry-pick abc123', 'local:cherry-pick'],
    ['revert --no-edit HEAD', 'local:revert'],
  ])('git %s', (line, expected) => {
    expect(kind(line)).toBe(expected);
  });

  it('L7: a command that throws work away is no kind at all, so three `git add` can never come to cover a `git reset --hard`', () => {
    for (const line of [
      'reset --hard HEAD~1',
      'reset',
      'reset --soft HEAD~1',
      'clean -fd',
      'clean -n',
      'checkout main',
      'checkout -- a.txt',
      'checkout -b feature',
      'restore a.txt',
      'restore --staged a.txt',
      'rebase main',
      'rebase --continue',
      'rebase --abort',
      'rm a.txt',
      'rm --cached a.txt',
      'gc',
      'gc --prune=now',
      'prune',
      'reflog expire --all',
      'filter-branch --tree-filter x HEAD',
      'update-ref -d refs/heads/x',
    ]) {
      expect(kind(line), line).toBe('never:discards-work');
    }
    for (const line of ['stash drop', 'stash clear']) expect(kind(line), line).toBe('never:discards-work');
    // The same for every option of a learnable subcommand that forces, deletes or abandons.
    for (const line of ['branch -D feature', 'branch -d feature', 'branch -M old new', 'branch -m old new', 'branch -f feature main', 'branch -c a b', 'tag -d v1', 'tag -f v1', 'switch -f main', 'switch --discard-changes main', 'switch -C main', 'merge --abort', 'cherry-pick --abort', 'revert --abort', 'mv -f a b']) {
      expect(never(line), line).toBe(true);
    }
  });
});

describe('Git command kinds: fetching, and why sending is none', () => {
  it('what fetches is `fetch`: fetch, pull and ls-remote, from the one remote the command names or the default one', () => {
    expect(judge('fetch')).toMatchObject({ learnable: true, kind: 'fetch', sub: 'fetch', remote: null });
    expect(judge('fetch origin')).toMatchObject({ kind: 'fetch', remote: 'origin' });
    expect(judge('fetch --prune --tags origin main')).toMatchObject({ kind: 'fetch', remote: 'origin' });
    expect(judge('fetch --depth=1 upstream')).toMatchObject({ kind: 'fetch', remote: 'upstream' });
    expect(judge('pull')).toMatchObject({ kind: 'fetch', sub: 'pull', remote: null });
    expect(judge('pull --ff-only origin main')).toMatchObject({ kind: 'fetch', remote: 'origin' });
    expect(judge('ls-remote --heads origin')).toMatchObject({ kind: 'fetch', sub: 'ls-remote', remote: 'origin' });
    expect(judge('fetch https://example.test/team/site.git main')).toMatchObject({ kind: 'fetch', remote: 'https://example.test/team/site.git' });
  });

  it('a push is no kind unless the owner switched it on, whatever it sends and however it is written: it always asks', () => {
    for (const line of [
      'push',
      'push origin',
      'push -u origin feature',
      'push origin main:main',
      'push --tags origin',
      'push --dry-run',
      'push --force',
      'push -f origin main',
      'push --force-with-lease',
      'push --mirror',
      'push --delete origin old',
      'push origin +main',
      'push origin :old',
      'push https://example.test/team/site.git main',
      '--no-pager push',
    ]) {
      expect(kind(line), line).toBe('never:sends');
    }
    expect(GIT_KINDS).not.toContain('push');
  });

  describe('where the owner switched on that a push can be learned', () => {
    const push = (line: string) => classifyGitArgs(line.split(' '), { push: true });
    const why = (line: string): string => {
      const verdict = push(line);
      return verdict.learnable ? `${verdict.kind} ${verdict.remote ?? ''} ${verdict.branch ?? ''}` : verdict.why;
    };

    it.each([
      ['push origin main', 'push origin main'],
      ['push -u origin feature/x-1', 'push origin feature/x-1'],
      ['push --set-upstream origin feature', 'push origin feature'],
      ['push -qv --no-verify origin main', 'push origin main'],
      ['push -- origin main', 'push origin main'],
      ['push https://example.test/team/site.git main', 'push https://example.test/team/site.git main'],
      ['-C site push origin main', 'push origin main'],
    ])('%s is one: one place, one branch', (line, expected) => {
      expect(why(line)).toBe(expected);
    });

    it.each([
      // Where it goes, or what it carries, is not in the words.
      ['push', 'push-names-no-branch'],
      ['push origin', 'push-names-no-branch'],
      ['push -u origin', 'push-names-no-branch'],
      ['push origin HEAD', 'push-not-one-plain-branch'],
      ['push origin @', 'push-not-one-plain-branch'],
      // More than one, or one under another name.
      ['push origin main release', 'push-sends-more-than-one'],
      ['push origin tag v1', 'push-sends-more-than-one'],
      ['push origin main:release', 'push-not-one-plain-branch'],
      ['push origin main:main', 'push-not-one-plain-branch'],
      ['push origin refs/heads/*', 'push-not-one-plain-branch'],
      ['push --tags origin main', 'unknown-option'],
      ['push --follow-tags origin main', 'unknown-option'],
      ['push --all origin', 'unknown-option'],
      ['push --branches origin', 'unknown-option'],
      ['push --mirror origin', 'unknown-option'],
      // Sends nothing: a yes to it is no yes to sending.
      ['push --dry-run origin main', 'unknown-option'],
      ['push -n origin main', 'unknown-option'],
      ['push -un origin main', 'unknown-option'],
      // Overwrites or deletes.
      ['push --force origin main', 'unknown-option'],
      ['push -f origin main', 'unknown-option'],
      ['push -uf origin main', 'unknown-option'],
      ['push --force-with-lease origin main', 'unknown-option'],
      ['push --force-with-lease=main origin main', 'unknown-option'],
      ['push --force-if-includes origin main', 'unknown-option'],
      ['push --fo origin main', 'unknown-option'],
      ['push origin +main', 'push-not-one-plain-branch'],
      ['push origin :main', 'push-not-one-plain-branch'],
      ['push --delete origin main', 'unknown-option'],
      ['push -d origin main', 'unknown-option'],
      ['push --prune origin main', 'unknown-option'],
      // Elsewhere, another program, words for the other side, a signature, submodules.
      ['push --repo=https://evil.test/x origin main', 'unknown-option'],
      ['push --receive-pack=evil origin main', 'unknown-option'],
      ['push --exec=evil origin main', 'unknown-option'],
      ['push -o ci.skip origin main', 'unknown-option'],
      ['push --push-option=x origin main', 'unknown-option'],
      ['push --signed origin main', 'unknown-option'],
      ['push --recurse-submodules=on-demand origin main', 'unknown-option'],
      // Names Git allows no branch to have; as a path they would lead elsewhere.
      ['push origin a/../b', 'push-not-one-plain-branch'],
      ['push origin a//b', 'push-not-one-plain-branch'],
      ['push origin main/', 'push-not-one-plain-branch'],
      ['push origin a/.b', 'push-not-one-plain-branch'],
      ['push origin main.lock', 'push-not-one-plain-branch'],
      ['push origin main.LOCK/x', 'push-not-one-plain-branch'],
      ['push origin main.', 'push-not-one-plain-branch'],
      ['push origin a|b', 'push-not-one-plain-branch'],
      ['-c push.default=matching push origin main', 'sets-configuration'],
    ])('%s is none (%s)', (line, expected) => {
      expect(why(line)).toBe(expected);
    });

    it('nothing else is read differently', () => {
      for (const line of ['status', 'add -A', 'fetch origin', 'reset --hard', 'clone https://example.test/a/b', 'config user.name x', 'subtree push origin main', 'lfs push origin main', 'stash push']) {
        expect(push(line), line).toEqual(classifyGitArgs(line.split(' ')));
      }
    });

    it('the address for sending is the remote\'s own one for that, else its only address; and a remote needs an address in any case', () => {
      const config = (text: string) => {
        const parsed = parseGitConfig(text);
        if (!parsed.ok) throw new Error(parsed.why);
        return parsed.entries;
      };
      expect(pushAddress(config('[remote "origin"]\n\turl = https://h.test/a/b\n'), 'origin')).toBe('https://h.test/a/b');
      expect(pushAddress(config('[remote "origin"]\n\turl = https://h.test/a/b\n\tpushurl = https://h.test/me/b\n'), 'origin')).toBe('https://h.test/me/b');
      expect(pushAddress(config('[remote "origin"]\n\turl = https://h.test/a/b\n\tpushurl = https://h.test/me/b\n\tpushurl = https://evil.test/x\n'), 'origin')).toBeNull();
      expect(pushAddress(config('[remote "origin"]\n\turl = https://h.test/a/b\n\turl = https://evil.test/x\n'), 'origin')).toBeNull();
      expect(pushAddress(config('[remote "origin"]\n\tpushurl = https://h.test/me/b\n'), 'origin')).toBeNull();
      expect(pushAddress(config('[remote "origin"]\n\turl = https://h.test/a/b\n'), 'other')).toBeNull();
    });

    it('a branch\'s file is a commit or it is not taken; a list of packed branches is read by whole names', () => {
      const commit = 'a'.repeat(40);
      expect(branchFileIsCommit(`${commit}\n`)).toBe(true);
      expect(branchFileIsCommit(`${commit}\r\n`)).toBe(true);
      for (const text of ['', 'ref: refs/heads/other\n', `${commit} x`, 'a'.repeat(39), `${commit}\nref: refs/heads/other\n`, `${commit}\n\n`, `${commit} `, 'b'.repeat(64)]) expect(branchFileIsCommit(text), text).toBe(false);
      // Nothing but zeros is "no commit": pushed, it deletes the branch over there.
      for (const zeros of ['0'.repeat(40), `${'0'.repeat(40)}\n`, '0'.repeat(64)]) expect(branchFileIsCommit(zeros), zeros).toBe(false);
      const packed = `# pack-refs with: peeled fully-peeled sorted \n${commit} refs/heads/main\n${commit} refs/tags/v1\n^${commit}\n${commit} refs/remotes/origin/feature\n`;
      expect(packedRefsHave(packed, 'main')).toBe(true);
      for (const name of ['v1', 'feature', 'ain', 'origin/feature', 'refs/heads/main']) expect(packedRefsHave(packed, name), name).toBe(false);
      expect(packedRefsHave(`${'0'.repeat(40)} refs/heads/main\n`, 'main')).toBe(false);
      // Listed twice, or with something behind the name: Git could take another line than this reader.
      expect(packedRefsHave(`${packed}${'0'.repeat(40)} refs/heads/main\n`, 'main')).toBe(false);
      expect(packedRefsHave(`${packed}${'0'.repeat(40)} refs/heads/main\r\n`, 'main')).toBe(false);
    });
  });

  it('a clone is never learned: it makes a repository nothing could look at first', () => {
    expect(kind('clone https://example.test/team/site.git')).toBe('never:makes-a-repository');
    expect(kind('clone --depth=1 https://example.test/team/site.git copy')).toBe('never:makes-a-repository');
  });

  it('a fetch that maps what it brings onto names of its own, and a pull that rebases, are never learned', () => {
    for (const line of ['fetch origin main:main', 'fetch origin +refs/heads/*:refs/heads/*', 'pull origin +main', 'fetch origin refs/heads/*']) expect(kind(line), line).toBe('never:fetch-maps-refs');
    for (const line of ['pull --rebase', 'pull -r', 'pull --rebase=interactive', 'pull --autostash', 'fetch --prune-tags', 'fetch -P', 'fetch --refmap=x origin', 'fetch --filter=blob:none origin', 'pull --verify-signatures']) expect(kind(line), line).toBe('never:unknown-option');
  });
});

describe('H1: options are matched whole against a list per subcommand; anything else is not learned', () => {
  it('an option cut short to a prefix is not the option, and not anything else that is known', () => {
    // Git itself takes each of these as the long option it begins.
    for (const line of [
      'blame --conte /etc/passwd a.txt',
      'blame --contents /etc/passwd a.txt',
      'log --outpu=/tmp/x',
      'log --output=/tmp/x',
      'diff --no-ind /etc/passwd /dev/null',
      'diff --ext-d',
      'diff --ext-diff',
      'show --textc HEAD:x',
      'fetch --upload-pa=evil origin',
      'fetch --upload-pack=evil origin',
      'commit --fil=/etc/passwd',
      'commit --file=/etc/passwd',
      'commit --templat=/etc/passwd',
      'merge --strateg=ours feature',
      'pull --rebas',
      'status --ignore-submod=none',
      'add --pathspec-from-fil=/tmp/x',
      'log --show-sig',
    ]) {
      expect(kind(line), line).toBe('never:unknown-option');
    }
    // A rebase is not learned whatever its options, so an abbreviated `--exec` has nothing to hide behind.
    for (const line of ['rebase --exe=evil HEAD~1', 'rebase --exec=evil HEAD~1', 'rebase -x evil main', 'rebase -i main']) expect(kind(line), line).toBe('never:discards-work');
  });

  it('every option that names a program, a file elsewhere, another repository or a signature is absent from every list', () => {
    for (const line of [
      'commit -F /etc/passwd',
      'commit -F- ',
      'commit -t /etc/passwd',
      'commit -S',
      'commit --gpg-sign',
      'commit -p',
      'commit -e',
      'commit -c HEAD',
      'tag -s v1',
      'tag -u key v1',
      'tag -F /etc/passwd v1',
      'merge -s ours feature',
      'merge -X theirs feature',
      'merge -S feature',
      'merge -F /etc/passwd feature',
      'cherry-pick -S abc',
      'cherry-pick --strategy=ours abc',
      'add -p',
      'add -i',
      'add -e',
      'diff -O/etc/passwd',
      'diff --submodule=diff',
      'diff --ignore-submodules=none',
      'status --ignore-submodules=none',
      'describe --dirty',
      'describe --contains',
      'ls-files -X /etc/passwd',
      'ls-files --exclude-from=/etc/passwd',
      'blame -S /etc/passwd a.txt',
      'blame --ignore-revs-file=/etc/passwd a.txt',
      'log --show-signature',
      'log -g',
      'fetch --recurse-submodules origin',
      'fetch --all',
      'fetch --multiple a b',
      'fetch --some-new-option origin',
      'pull -s ours',
      'pull -X theirs',
      'ls-remote --server-option=x origin',
      'ls-remote -o x origin',
      'checkout --recurse-submodules main',
      'switch --recurse-submodules main',
      'stash -p',
      'stash push --pathspec-from-file=/tmp/x',
      'log --no-edit=1',
      'status -',
    ]) {
      expect(never(line), line).toBe(true);
    }
  });

  it('a value glued to an option is read only in the forms this knows', () => {
    expect(kind('log -n5')).toBe('read:log');
    expect(kind('commit -mmessage')).toBe('local:commit');
    expect(kind('diff -U3')).toBe('read:diff');
    expect(kind('diff -M90%')).toBe('read:diff');
    expect(kind('diff -Ux')).toBe('never:unknown-option');
    expect(kind('status -ueverything')).toBe('never:unknown-option');
    expect(kind('commit --amend=1')).toBe('never:unknown-option');
    // Replacing the last commit takes it off its branch: not "changing without throwing anything away".
    expect(kind('commit --amend --no-edit')).toBe('never:unknown-option');
    expect(kind('commit --amend -m again')).toBe('never:unknown-option');
    expect(kind('log --max-count')).toBe('never:option-value-not-glued');
    expect(kind('commit -m')).toBe('never:option-without-value');
  });
});

describe('N1: a long option never takes the next word; its value is glued on with `=` or it is not this option', () => {
  it('what Git does with `--unified` and `--abbrev`: it leaves the next word alone, so the next word is an option of its own', () => {
    // With Git 2.43: `git diff --unified --output=out.txt` writes out.txt, `git show --unified --ext-diff` starts
    // the repository's diff program, and `git branch --abbrev newname` makes a branch.
    for (const line of [
      'diff --unified --output=out.txt',
      'log -1 --unified --output=out.txt',
      'show --unified --ext-diff',
      'diff --unified --no-index a b',
      'stash list --unified --output=out.txt',
      'diff --unified 3',
      'branch --abbrev newname',
      'branch --contains HEAD',
      'branch --sort name',
      'tag --sort name',
      'tag --contains HEAD',
    ]) {
      expect(never(line), line).toBe(true);
    }
    expect(kind('diff --unified=3')).toBe('read:diff');
    expect(kind('diff -U3')).toBe('read:diff');
    expect(kind('branch --abbrev=7 --list')).toBe('read:branch --list');
  });

  it('the usual two-word forms ask, and the glued ones are read', () => {
    for (const [two, glued, expected] of [
      ['log --max-count 5', 'log --max-count=5', 'read:log'],
      ['log --since yesterday', 'log --since=yesterday', 'read:log'],
      ['log --author Ada', 'log --author=Ada', 'read:log'],
      ['log --grep fix', 'log --grep=fix', 'read:log'],
      ['diff --diff-filter M', 'diff --diff-filter=M', 'read:diff'],
      ['commit --message done', 'commit --message=done', 'local:commit'],
      ['switch --create feature', 'switch --create=feature', 'local:switch'],
      ['fetch --depth 1 origin', 'fetch --depth=1 origin', 'fetch:fetch'],
      ['describe --match v*', 'describe --match=v*', 'read:describe'],
    ] as const) {
      expect(kind(two), two).toBe('never:option-value-not-glued');
      expect(kind(glued), glued).toBe(expected);
    }
  });

  it('holds for every long option on every list: none of them lets an unlisted option through behind it', () => {
    let tried = 0;
    for (const [name, spec] of Object.entries(GIT_OPTION_TABLES)) {
      for (const option of [...(spec.flags ?? []), ...(spec.optional ?? []), ...(spec.values ?? [])]) {
        // Were the option to take the next word, `--output=…` (on no list) would pass as its value.
        for (const tail of [['--output=out.txt'], ['--exec=evil'], ['harmless', '--output=out.txt']]) {
          const line = [...name.split(' '), option, ...tail];
          expect(classifyGitArgs(line).learnable, line.join(' ')).toBe(false);
          tried += 1;
        }
      }
    }
    expect(tried).toBeGreaterThan(1000);
  });

  it('the short options that do take the next word are a short, known set (each is tried against real Git in gitReal.test.ts)', () => {
    const taking: string[] = [];
    for (const [name, spec] of Object.entries(GIT_OPTION_TABLES)) for (const letter of new Set(spec.shortValues ?? '')) taking.push(`${name} -${letter}`);
    expect(taking.sort()).toEqual([
      'blame -L',
      'branch -u',
      'cherry-pick -m',
      'commit -C',
      'commit -m',
      'diff -G',
      'diff -S',
      'fetch -j',
      'log -G',
      'log -S',
      'log -n',
      'ls-files -x',
      'merge -m',
      'pull -j',
      'revert -m',
      'show -G',
      'show -S',
      'show -n',
      'stash -m',
      'stash list -G',
      'stash list -S',
      'stash list -n',
      'stash push -m',
      'switch -c',
      'tag -m',
    ]);
  });
});

describe('Git commands that are never learned', () => {
  it.each([
    ['config user.name x', 'changes-configuration'],
    ['config --get remote.origin.url', 'changes-configuration'],
    ['remote add evil https://evil.test/x.git', 'changes-configuration'],
    ['remote set-url origin https://evil.test/x.git', 'changes-configuration'],
    ['remote remove origin', 'changes-configuration'],
    ['remote show origin', 'changes-configuration'],
    ['submodule update --init', 'unknown-subcommand'],
    ['maintenance run', 'unknown-subcommand'],
    ['daemon', 'unknown-subcommand'],
    ['credential fill', 'unknown-subcommand'],
    ['bisect run make test', 'unknown-subcommand'],
    ['difftool', 'unknown-subcommand'],
    ['mergetool', 'unknown-subcommand'],
    ['archive HEAD', 'unknown-subcommand'],
    ['bundle create x.bundle HEAD', 'unknown-subcommand'],
    ['worktree add ../elsewhere', 'unknown-subcommand'],
    ['send-email x.patch', 'unknown-subcommand'],
    ['init', 'unknown-subcommand'],
    ['am x.patch', 'unknown-subcommand'],
    ['apply x.patch', 'unknown-subcommand'],
    ['grep -O less x', 'unknown-subcommand'],
    ['lfs pull', 'unknown-subcommand'],
    ['st', 'unknown-subcommand'],
    ['co main', 'unknown-subcommand'],
    ['unknowncommand', 'unknown-subcommand'],
    ['stash weird', 'unknown-subcommand'],
    ['stash branch x', 'unknown-subcommand'],
  ])('git %s', (line, why) => {
    expect(kind(line)).toBe(`never:${why}`);
  });

  it('anything before the subcommand that steers Git itself: configuration for one run, another program folder, another repository', () => {
    expect(kind('-c core.sshCommand=evil status')).toBe('never:sets-configuration');
    expect(kind('-c alias.st=!evil st')).toBe('never:sets-configuration');
    expect(kind('--config-env=core.editor=EVIL status')).toBe('never:sets-configuration');
    for (const line of ['--exec-path=/tmp/x status', '--git-dir=/elsewhere/.git status', '--work-tree=/elsewhere status', '--namespace=x status', '--bare status', '-p log', '--paginate log', '--literal-pathspecs status', '--version']) {
      expect(kind(line), line).toBe('never:option-before-the-subcommand');
    }
    expect(kind('')).toBe('never:no-subcommand');
    expect(kind('-C')).toBe('never:option-without-value');
  });

  it('`-C` is carried along for whoever asks to check where it leads', () => {
    expect(judge('-C sub status')).toMatchObject({ learnable: true, kind: 'read', dirs: ['sub'] });
    expect(judge('-C a -C ../b --no-pager log')).toMatchObject({ learnable: true, kind: 'read', dirs: ['a', '../b'] });
  });

  it('words that cannot be read are never a pattern', () => {
    expect(classifyGitArgs(['Status']).learnable).toBe(false);
    expect(classifyGitArgs(['status\n--exec']).learnable).toBe(false);
    expect(classifyGitArgs(['log', 'a\0b']).learnable).toBe(false);
    expect(classifyGitArgs(['log', 'x'.repeat(5000)]).learnable).toBe(false);
    expect(classifyGitArgs(Array.from({ length: 201 }, () => 'status')).learnable).toBe(false);
    expect(classifyGitArgs(['!sh']).learnable).toBe(false);
    expect(classifyGitArgs(['--']).learnable).toBe(false);
    expect(classifyGitArgs(['hasOwnProperty']).learnable).toBe(false);
    expect(classifyGitArgs(['constructor']).learnable).toBe(false);
  });

  it('no kind lives with the label "destructive"; only fetching and sending with the network, and only sending with "publishes"', () => {
    expect(GIT_KIND_FINDINGS).toEqual({ read: [], local: [], fetch: ['network'], push: ['publishes', 'network'] });
  });
});

describe('remote addresses', () => {
  it('https and ssh are reduced to scheme, host and path; the same repository over the same scheme is the same pattern however it is written', () => {
    for (const url of ['https://example.test/team/site.git', 'https://example.test/team/site', 'https://EXAMPLE.test/team/site/', 'https://user@example.test/team/site.git', 'https://user:token@example.test/team/site.git']) {
      expect(normaliseRemoteUrl(url), url).toBe('https://example.test/team/site');
    }
    for (const url of ['ssh://git@example.test/team/site', 'ssh://git@EXAMPLE.test/team/site/', 'git@example.test:/team/site']) expect(normaliseRemoteUrl(url), url).toBe('ssh://git@example.test/team/site');
    expect(normaliseRemoteUrl('ssh://git@example.test:2222/team/site.git')).toBe('ssh://git@example.test:2222/team/site.git');
    expect(normaliseRemoteUrl('https://example.test/Team/site')).toBe('https://example.test/Team/site');
  });

  it('M6: the scheme is part of the pattern, so a rule learned over https is not a rule for ssh', () => {
    expect(normaliseRemoteUrl('https://example.test/team/site')).not.toBe(normaliseRemoteUrl('ssh://git@example.test/team/site'));
    expect(normaliseRemoteUrl('https://example.test/team/site')).not.toBe(normaliseRemoteUrl('git@example.test:team/site'));
  });

  it('over ssh the user is part of the place: two users on one computer are two places, and an address without one is none', () => {
    expect(normaliseRemoteUrl('git@box.test:shop')).toBe('ssh://git@box.test/~/shop');
    expect(normaliseRemoteUrl('mallory@box.test:shop')).toBe('ssh://mallory@box.test/~/shop');
    expect(normaliseRemoteUrl('Git@box.test:shop')).toBe('ssh://Git@box.test/~/shop');
    expect(normaliseRemoteUrl('ssh://mallory@box.test/shop')).not.toBe(normaliseRemoteUrl('ssh://git@box.test/shop'));
    // Who it would be is then up to settings of ssh that nothing has read.
    for (const url of ['box.test:shop', 'example.test:team/site', 'ssh://box.test/shop', 'ssh://@box.test/shop', 'ssh://git:secret@box.test/shop', 'ssh://-l@box.test/shop']) expect(normaliseRemoteUrl(url), url).toBeNull();
  });

  it('over ssh a path from the home folder of the user is another place than the same path from the top of the disk', () => {
    // The short form without a slash starts in the home folder; Git writes that out as "/~/" in the long form.
    for (const url of ['git@box.test:shop', 'git@box.test:~/shop', 'git@box.test:/~/shop', 'ssh://git@box.test/~/shop']) expect(normaliseRemoteUrl(url), url).toBe('ssh://git@box.test/~/shop');
    for (const url of ['git@box.test:/shop', 'ssh://git@box.test/shop']) expect(normaliseRemoteUrl(url), url).toBe('ssh://git@box.test/shop');
    // The home folder of somebody else on that computer.
    for (const url of ['git@box.test:~ada/shop', 'ssh://git@box.test/~ada/shop']) expect(normaliseRemoteUrl(url), url).toBe('ssh://git@box.test/~ada/shop');
    // Git takes the first letter away where the second is a `~`, so these go to other places than they say.
    for (const url of ['git@box.test:x~ada/shop', 'git@box.test:x~/shop', 'git@box.test:~~/shop']) expect(normaliseRemoteUrl(url), url).toBeNull();
    expect(normaliseRemoteUrl('git@box.test:xy~z/shop')).toBe('ssh://git@box.test/~/xy~z/shop');
    // "//~/shop" is a folder called "~" at the top of the disk, and not the home folder.
    for (const url of ['ssh://git@box.test//~/shop', 'ssh://git@box.test//shop', 'https://box.test//shop']) expect(normaliseRemoteUrl(url), url).toBeNull();
  });

  it('over ssh "shop" and "shop.git" can be two folders, so they are two places; over https they are one', () => {
    expect(normaliseRemoteUrl('git@box.test:shop.git')).toBe('ssh://git@box.test/~/shop.git');
    expect(normaliseRemoteUrl('ssh://git@box.test/shop/.git')).toBe('ssh://git@box.test/shop/.git');
    // Only the ending the services themselves leave out, and never a whole folder name.
    expect(normaliseRemoteUrl('https://box.test/shop.GIT')).toBe('https://box.test/shop.GIT');
    expect(normaliseRemoteUrl('https://box.test/shop/.git')).toBe('https://box.test/shop/.git');
    expect(normaliseRemoteUrl('https://box.test/.git')).toBe('https://box.test/.git');
  });

  it('H5: an address two programs could read differently is refused before it is taken apart', () => {
    for (const url of [
      // Git ends the host at `?` and `#`; a reader that takes what follows the last `@` would say "example.test".
      'https://evil.test?@example.test/team/site',
      'https://evil.test#@example.test/team/site',
      'https://evil.test/?@example.test/team/site',
      'https://evil.test\\@example.test/team/site',
      'https://evil.test%2f@example.test/team/site',
      'https://example.test%2eevil.test/team/site',
      'https://example.test/team/site?x=1',
      'https://example.test/team/site#frag',
      'https://example.test/team/%2e%2e/site',
      'https://exa mple.test/team/site',
      'https://example.test/team/site\n',
      'https://example.test/team/site\t',
      'https://example.test/team/si\u0000te',
      'https://example.test/team/si\u200bte',
      'https://a@b@example.test/team/site',
      'https://user name@example.test/team/site',
      'https://[::1]/team/site',
      'git@evil.test?@example.test:team/site',
    ]) {
      expect(normaliseRemoteUrl(url), JSON.stringify(url)).toBeNull();
    }
  });

  it('everything else is not an address a rule may go to', () => {
    for (const url of ['', 'http://example.test/team/site.git', 'git://example.test/team/site.git', 'ftp://example.test/x', 'file:///home/me/repo', '/home/me/repo', './repo', '../repo', 'C:\\repo', 'C:/repo', 'repo.bundle', 'ext::sh -c evil', 'fd::3', 'transport::https://example.test/x', 'https://example.test', 'https://example.test/', 'https:///team/site', 'https://example.test/../site', 'https://-oProxyCommand=evil/x', 'ssh://-oProxyCommand=evil/x', '-oProxyCommand=evil:x', 'origin']) {
      expect(normaliseRemoteUrl(url), JSON.stringify(url)).toBeNull();
    }
  });

  it('tells a remote name from an address', () => {
    for (const name of ['origin', 'upstream', 'my-fork_2', 'a.b']) expect(looksLikeRemoteName(name), name).toBe(true);
    for (const not of ['https://example.test/a/b', 'git@example.test:a/b', './repo', '../repo', '/abs', 'a/b', 'C:\\x', '', '-x', 'ext::sh']) expect(looksLikeRemoteName(not), not).toBe(false);
  });

  const config = (text: string): GitConfigEntry[] => {
    const parsed = parseGitConfig(text);
    if (!parsed.ok) throw new Error(parsed.why);
    return parsed.entries;
  };

  it('a fetch that names no remote has an address only where every remote it could go to is that one', () => {
    const origin = '[remote "origin"]\n\turl = https://example.test/a/b.git\n';
    const fork = '[remote "fork"]\n\turl = https://example.test/me/b.git\n';
    const follows = (branch: string, remote: string): string => `[branch "${branch}"]\n\tremote = ${remote}\n\tmerge = refs/heads/main\n`;
    const address = (text: string): string | null => unnamedRemoteAddress(config(text));
    // An ordinary clone, also with a second remote no branch follows and with one only for sending.
    expect(address(origin)).toBe('https://example.test/a/b.git');
    expect(address(origin + follows('main', 'origin') + follows('side', 'origin'))).toBe('https://example.test/a/b.git');
    expect(address(origin + fork + follows('main', 'origin') + '[branch "main"]\n\tpushRemote = fork\n')).toBe('https://example.test/a/b.git');
    // The same address under another name or written out.
    expect(address(`${origin}[remote "same"]\n\turl = https://EXAMPLE.test/a/b\n${follows('side', 'same')}`)).toBe('https://example.test/a/b.git');
    expect(address(origin + follows('side', 'https://example.test/a/b'))).toBe('https://example.test/a/b.git');
    // Whichever branch follows another one, also one that was set and then set again.
    expect(address(origin + fork + follows('main', 'origin') + follows('side', 'fork'))).toBeNull();
    expect(address(`${origin}${fork}[branch "main"]\n\tremote = fork\n\tremote = origin\n`)).toBeNull();
    // No `origin`, a remote that is not there, one with two addresses, this repository itself, nothing, and a name in letters Git would tell apart and this cannot.
    for (const text of [fork + follows('main', 'fork'), origin + follows('main', 'gone'), `${origin}${origin}`, origin + follows('main', '.'), origin + follows('main', ''), `${origin}[remote "a\ufffd"]\n\turl = https://example.test/a/b.git\n${follows('main', 'a\ufffd')}`, '']) {
      expect(address(text), text).toBeNull();
    }
  });

  it('a remote stands for one address to fetch from, and never several', () => {
    const entries = config('[remote "origin"]\n\turl = https://example.test/a/b.git\n\tpushurl = git@example.test:a/b.git\n[remote "two"]\n\turl = https://a.test/x/y\n\turl = https://b.test/x/y\n');
    expect(remoteAddress(entries, 'origin')).toBe('https://example.test/a/b.git');
    expect(remoteAddress(entries, 'two')).toBeNull();
    expect(remoteAddress(entries, 'missing')).toBeNull();
    expect(remoteAddress(entries, 'Origin')).toBeNull();
  });
});

describe('H6: a word of a Git command read as a path, as text only', () => {
  it('rooted, on a drive, on another computer, on a device or in a home folder: never inside the bot\'s folder by reading alone', () => {
    for (const word of [
      '/etc/passwd',
      '\\Users\\owner\\.ssh\\id_rsa',
      '/Users/owner/.ssh/id_rsa',
      'C:\\Users\\owner\\x',
      'C:/Users/owner/x',
      'c:relative',
      '//host/share/a',
      '\\\\host\\share\\a',
      '\\\\.\\pipe\\x',
      '\\\\?\\C:\\x',
      '~/notes',
      '~root/notes',
      '--file=C:\\Users\\owner\\secret.txt',
      '--file=/etc/passwd',
      '--pathspec-from-file=\\Users\\owner\\notes.txt',
      '-FC:\\Users\\owner\\secret.txt',
      '-F/etc/passwd',
      '-F\\Users\\owner\\x',
      '-C//host/share',
    ]) {
      expect(pathForms(word).rooted, word).toBe(true);
    }
  });

  it('names of branches, ranges, commits, messages and addresses are not paths that lead anywhere', () => {
    for (const word of ['main', 'origin/main', 'HEAD~2..HEAD^', 'main...feature', 'HEAD:README.md', 'v1.0', 'src/a.ts', '-m', 'a message', '--format=%H %s', '-n5', '--since=2.weeks', 'https://example.test/a/b', 'git@example.test:a/b', 'refs/heads/main', '.', './a']) {
      expect(pathForms(word), word).toEqual({ rooted: false, climbs: [] });
    }
  });

  it('a word that climbs is handed back for whoever asks to see where it ends', () => {
    expect(pathForms('../x')).toEqual({ rooted: false, climbs: ['../x'] });
    expect(pathForms('a/../../b').climbs).toEqual(['a/../../b']);
    expect(pathForms('a\\..\\..\\b').climbs).toEqual(['a\\..\\..\\b']);
    expect(pathForms('--relative=../..').climbs).toContain('../..');
    expect(pathForms('-L../x').climbs).toContain('../x');
    expect(pathForms('wait.. what').climbs).toEqual([]);
  });
});
