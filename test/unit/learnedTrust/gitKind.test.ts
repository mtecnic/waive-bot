import { describe, expect, it } from 'vitest';
import { branchOfHead, classifyGitArgs, defaultRemoteName, GIT_KIND_FINDINGS, GIT_KINDS, looksLikeRemoteName, normaliseRemoteUrl, parseGitConfig, pathForms, remoteAddress } from '../../../src/shared/gitTrust';
import type { GitConfigEntry, GitVerdict } from '../../../src/shared/gitTrust';

const words = (line: string): string[] => line.split(' ').filter((word) => word !== '');
const judge = (line: string): GitVerdict => classifyGitArgs(words(line));
const kind = (line: string): string => {
  const verdict = judge(line);
  return verdict.learnable ? `${verdict.kind}:${verdict.sub}` : `never:${verdict.why}`;
};
const never = (line: string): boolean => !judge(line).learnable;

describe('Git command kinds: there are four, each learned by itself', () => {
  it('looking, changing without discarding, fetching and sending', () => {
    expect(GIT_KINDS).toEqual(['read', 'local', 'fetch', 'push']);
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
    ['branch --contains HEAD', 'read:branch --list'],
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

describe('Git command kinds: fetching and sending are two kinds', () => {
  it('L7: what fetches is `fetch`, what sends is `push`, and neither is the other', () => {
    expect(judge('fetch')).toMatchObject({ learnable: true, kind: 'fetch', sub: 'fetch', remote: null });
    expect(judge('fetch origin')).toMatchObject({ kind: 'fetch', remote: 'origin' });
    expect(judge('fetch --prune --tags origin main')).toMatchObject({ kind: 'fetch', remote: 'origin' });
    expect(judge('fetch --depth 1 origin')).toMatchObject({ kind: 'fetch', remote: 'origin' });
    expect(judge('fetch --depth=1 upstream')).toMatchObject({ kind: 'fetch', remote: 'upstream' });
    expect(judge('pull')).toMatchObject({ kind: 'fetch', sub: 'pull', remote: null });
    expect(judge('pull --ff-only origin main')).toMatchObject({ kind: 'fetch', remote: 'origin' });
    expect(judge('ls-remote --heads origin')).toMatchObject({ kind: 'fetch', sub: 'ls-remote', remote: 'origin' });
    expect(judge('fetch https://example.test/team/site.git main')).toMatchObject({ kind: 'fetch', remote: 'https://example.test/team/site.git' });
    expect(judge('push')).toMatchObject({ kind: 'push', sub: 'push', remote: null });
    expect(judge('push -u origin feature')).toMatchObject({ kind: 'push', remote: 'origin' });
    expect(judge('push origin main:main')).toMatchObject({ kind: 'push', remote: 'origin' });
    expect(judge('push --tags origin')).toMatchObject({ kind: 'push', remote: 'origin' });
  });

  it('a clone is never learned: it makes a repository nothing could look at first', () => {
    expect(kind('clone https://example.test/team/site.git')).toBe('never:makes-a-repository');
    expect(kind('clone --depth 1 https://example.test/team/site.git copy')).toBe('never:makes-a-repository');
  });

  it('a push that deletes, forces, mirrors or sends by pattern is never learned', () => {
    for (const line of ['push --force', 'push -f origin main', 'push --force-with-lease', 'push --mirror', 'push --delete origin old', 'push -d origin old', 'push --prune origin', 'push --all origin']) expect(kind(line), line).toBe('never:unknown-option');
    for (const line of ['push origin +main', 'push origin :old', 'push origin main +other', 'push origin refs/heads/*:refs/heads/*', 'push origin a:b:c', 'push origin main:']) expect(kind(line), line).toBe('never:push-deletes-or-forces');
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
      'push --receive-pac=evil origin',
      'push --exe=evil origin',
      'push --forc origin main',
      'push --mirro',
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
      'push --signed',
      'push -o ci.skip',
      'push --repo=https://evil.test/x',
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
    expect(kind('log --max-count')).toBe('never:option-without-value');
    expect(kind('commit -m')).toBe('never:option-without-value');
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

  it('no kind lives with the label "destructive", and only fetching and sending with the network', () => {
    expect(GIT_KIND_FINDINGS).toEqual({ read: [], local: [], fetch: ['network'], push: ['network', 'publishes'] });
  });
});

describe('remote addresses', () => {
  it('https and ssh are reduced to scheme, host and path; the same repository over the same scheme is the same pattern however it is written', () => {
    for (const url of ['https://example.test/team/site.git', 'https://example.test/team/site', 'https://EXAMPLE.test/team/site/', 'https://user@example.test/team/site.git', 'https://user:token@example.test/team/site.git']) {
      expect(normaliseRemoteUrl(url), url).toBe('https://example.test/team/site');
    }
    for (const url of ['ssh://git@example.test/team/site.git', 'git@example.test:team/site.git', 'example.test:team/site']) expect(normaliseRemoteUrl(url), url).toBe('ssh://example.test/team/site');
    expect(normaliseRemoteUrl('ssh://git@example.test:2222/team/site.git')).toBe('ssh://example.test:2222/team/site');
    expect(normaliseRemoteUrl('https://example.test/Team/site')).toBe('https://example.test/Team/site');
  });

  it('M6: the scheme is part of the pattern, so a rule learned over https is not a rule for ssh', () => {
    expect(normaliseRemoteUrl('https://example.test/team/site')).not.toBe(normaliseRemoteUrl('ssh://git@example.test/team/site'));
    expect(normaliseRemoteUrl('https://example.test/team/site')).not.toBe(normaliseRemoteUrl('git@example.test:team/site'));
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

  it('finds the remote a command goes to when it names none', () => {
    const entries = config('[remote "origin"]\n\turl = https://example.test/a/b.git\n[remote "fork"]\n\turl = https://example.test/me/b.git\n[branch "main"]\n\tremote = origin\n\tpushRemote = fork\n[branch "side"]\n\tremote = fork\n');
    expect(defaultRemoteName(entries, 'main', false)).toBe('origin');
    expect(defaultRemoteName(entries, 'main', true)).toBe('fork');
    expect(defaultRemoteName(entries, 'side', false)).toBe('fork');
    expect(defaultRemoteName(entries, 'unknown', false)).toBe('origin');
    expect(defaultRemoteName(entries, null, true)).toBe('origin');
    expect(defaultRemoteName(config('[remote]\n\tpushDefault = fork\n[branch "main"]\n\tremote = origin\n'), 'main', true)).toBe('fork');
    expect(defaultRemoteName(config('[remote]\n\tpushDefault = fork\n[branch "main"]\n\tremote = origin\n'), 'main', false)).toBe('origin');
  });

  it('a remote stands for one address: a push address where one is set, and never several', () => {
    const entries = config('[remote "origin"]\n\turl = https://example.test/a/b.git\n\tpushurl = git@example.test:a/b.git\n[remote "two"]\n\turl = https://a.test/x/y\n\turl = https://b.test/x/y\n[remote "pushes"]\n\turl = https://a.test/x/y\n\tpushurl = https://a.test/x/y\n\tpushurl = https://c.test/x/y\n');
    expect(remoteAddress(entries, 'origin', false)).toBe('https://example.test/a/b.git');
    expect(remoteAddress(entries, 'origin', true)).toBe('git@example.test:a/b.git');
    expect(remoteAddress(entries, 'two', false)).toBeNull();
    expect(remoteAddress(entries, 'pushes', false)).toBe('https://a.test/x/y');
    expect(remoteAddress(entries, 'pushes', true)).toBeNull();
    expect(remoteAddress(entries, 'missing', false)).toBeNull();
    expect(remoteAddress(entries, 'Origin', false)).toBeNull();
  });

  it('reads the checked-out branch from HEAD', () => {
    expect(branchOfHead('ref: refs/heads/main\n')).toBe('main');
    expect(branchOfHead('ref: refs/heads/feature/x\n')).toBe('feature/x');
    expect(branchOfHead('3f244dd0a1b2c3d4e5f60718293a4b5c6d7e8f90\n')).toBeNull();
    expect(branchOfHead('ref: refs/tags/v1\n')).toBeNull();
    expect(branchOfHead('')).toBeNull();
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
