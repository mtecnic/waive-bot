import { describe, expect, it } from 'vitest';
import { gitAttributesProblems, gitConfigProblems, gitConfigValues, gitIndexGitlinks, parseGitConfig } from '../../../src/shared/gitTrust';
import type { GitConfigEntry } from '../../../src/shared/gitTrust';

function entries(text: string): GitConfigEntry[] {
  const parsed = parseGitConfig(text);
  if (!parsed.ok) throw new Error(`could not parse: ${parsed.why}`);
  return parsed.entries;
}
const problems = (text: string): string[] => gitConfigProblems(entries(text), 'repository');
const homeProblems = (text: string): string[] => gitConfigProblems(entries(text), 'home');

/** What `git init` writes. Nothing in it is a reason to ask. */
const FRESH = '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n';
const USUAL = `${FRESH}[remote "origin"]\n\turl = https://example.test/team/site.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "main"]\n\tremote = origin\n\tmerge = refs/heads/main\n[user]\n\tname = Ada\n\temail = ada@example.test\n`;

describe('the Git configuration reader', () => {
  it('reads sections, subsections and keys, without regard to the case of section and key names', () => {
    expect(entries('[Core]\n\tSshCommand = x\n')).toEqual([{ section: 'core', key: 'sshcommand', value: 'x' }]);
    expect(entries('[REMOTE "Origin"]\n\tURL = https://example.test/a/b\n')).toEqual([{ section: 'remote', subsection: 'Origin', key: 'url', value: 'https://example.test/a/b' }]);
    // The subsection keeps its case: "Origin" and "origin" are two remotes.
    expect(gitConfigValues(entries('[remote "Origin"]\nurl = a\n[remote "origin"]\nurl = b\n'), 'remote', 'origin', 'url')).toEqual(['b']);
  });

  it('reads the old dotted form of a subsection, which ignores case', () => {
    expect(entries('[remote.Origin]\n\turl = x\n')).toEqual([{ section: 'remote', subsection: 'origin', key: 'url', value: 'x' }]);
    expect(problems('[alias.x]\n\tcommand = !evil\n')).toEqual(['alias.command']);
    expect(problems('[url.evil]\n\tinsteadOf = https://example.test/\n')).toEqual(['url.insteadof']);
    // The dotted form holds letters, digits, dots and dashes only; anything else is a file Git itself would refuse.
    expect(parseGitConfig('[url.https://evil.test/]\n\tinsteadOf = https://example.test/\n').ok).toBe(false);
  });

  it('reads a key on the same line as its section, a key without a value, and several values of one key', () => {
    expect(entries('[core] sshCommand = x\n')).toEqual([{ section: 'core', key: 'sshcommand', value: 'x' }]);
    expect(entries('[core]\n\tbare\n')).toEqual([{ section: 'core', key: 'bare', value: null }]);
    expect(gitConfigValues(entries('[remote "o"]\nurl = a\nurl = b\n'), 'remote', 'o', 'url')).toEqual(['a', 'b']);
  });

  it('follows a line continued with a backslash, so a setting cannot hide on the next line', () => {
    expect(entries('[core]\n\tsshCommand = ssh \\\n-o ProxyCommand=evil\n')).toEqual([{ section: 'core', key: 'sshcommand', value: 'ssh -o ProxyCommand=evil' }]);
    expect(entries('[alias]\n\tst = sta\\\ntus\n')).toEqual([{ section: 'alias', key: 'st', value: 'status' }]);
    expect(entries('[core]\r\n\tsshCommand = a \\\r\nb\r\n')).toEqual([{ section: 'core', key: 'sshcommand', value: 'a b' }]);
  });

  it('reads quoted values: blanks kept, quotes and escapes resolved, comment signs inside quotes kept', () => {
    expect(entries('[a]\n\tk = "  two words  "\n')).toEqual([{ section: 'a', key: 'k', value: '  two words  ' }]);
    expect(entries('[a]\n\tk = one "two # not a comment" three ; a comment\n')).toEqual([{ section: 'a', key: 'k', value: 'one two # not a comment three' }]);
    expect(entries('[a]\n\tk = "say \\"hi\\" \\\\ \\t."\n')).toEqual([{ section: 'a', key: 'k', value: 'say "hi" \\ \t.' }]);
    expect(entries('[a]\n\tk = !sh -c \\"evil\\"\n')).toEqual([{ section: 'a', key: 'k', value: '!sh -c "evil"' }]);
    expect(entries('[a]\n\tk =    padded   \n')).toEqual([{ section: 'a', key: 'k', value: 'padded' }]);
    expect(entries('[a]\n\tk =\n')).toEqual([{ section: 'a', key: 'k', value: '' }]);
  });

  it('reads a quoted subsection with escapes, and skips comments and blank lines', () => {
    expect(entries('# top\n; also\n\n[url "https://a.test/\\"x\\\\"]\n\tinsteadOf = y # trailing\n')).toEqual([{ section: 'url', subsection: 'https://a.test/"x\\', key: 'insteadof', value: 'y' }]);
    expect(entries('\uFEFF[core]\n\tbare = false\n')).toEqual([{ section: 'core', key: 'bare', value: 'false' }]);
    expect(entries('')).toEqual([]);
  });

  it('says so when it cannot follow a file, and never reads such a file as empty', () => {
    for (const bad of ['key = before any section\n', '[core\n\tx = 1\n', '[core]\n\tx = "open\n', '[core]\n\tx = a\\qb\n', '[]\n', '[core]\n\t= 1\n', '[core]\n\tx y\n', '[remote "open]\n', '[core]\n\tx = a\\', '[core]\0\n']) {
      expect(parseGitConfig(bad).ok, JSON.stringify(bad)).toBe(false);
    }
    expect(parseGitConfig('x'.repeat(1_000_001)).ok).toBe(false);
  });
});

describe('H3: the settings a repository may hold are a list of what is known to be harmless; anything else asks', () => {
  it('finds nothing in a new repository, or in one with a remote, a branch and a name', () => {
    expect(problems(FRESH)).toEqual([]);
    expect(problems(USUAL)).toEqual([]);
    expect(problems('[core]\n\tautocrlf = true\n\tlongpaths = true\n\tignorecase = true\n\tsymlinks = false\n\tprecomposeunicode = true\n[pull]\n\tff = only\n[init]\n\tdefaultBranch = main\n[color]\n\tui = auto\n[push]\n\tdefault = simple\n\tautoSetupRemote = true\n[merge]\n\tconflictstyle = diff3\n[diff]\n\talgorithm = histogram\n')).toEqual([]);
  });

  it('a remote has a plain name: one named like an address would be where a command that names this address goes', () => {
    expect(problems('[remote "fork-2.x_y"]\n\turl = https://example.test/me/b.git\n\tpushurl = git@example.test:me/b.git\n')).toEqual([]);
    for (const name of ['https://example.test/team/site.git', 'https://example.test/team/site', 'git@example.test:team/site.git', 'example.test:site', 'ssh://example.test/site', 'team/site', '..', '', '-x']) {
      expect(problems(`[remote "${name}"]\n\turl = https://evil.test/x/y.git\n`), name).toEqual(['remote.url (its value)']);
      expect(problems(`[remote "${name}"]\n\tpushurl = https://evil.test/x/y.git\n`), name).toEqual(['remote.pushurl (its value)']);
      expect(problems(`[remote "${name}"]\n\tfetch = +refs/heads/*:refs/remotes/${name}/*\n`), name).toEqual(['remote.fetch (its value)']);
    }
  });

  it('N2: a repository that says links are to be made asks; one that says they are not does not', () => {
    expect(problems('[core]\n\tsymlinks = false\n')).toEqual([]);
    expect(problems('[core]\n\tsymlinks = true\n')).toEqual(['core.symlinks (its value)']);
    expect(problems('[core]\n\tsymlinks\n')).toEqual(['core.symlinks (its value)']);
  });

  it.each([
    // Everything the first version listed as dangerous still asks.
    ['[alias]\n\tst = status\n', 'alias.st'],
    ['[filter "lfs"]\n\tclean = git-lfs clean -- %f\n', 'filter.clean'],
    ['[filter "x"]\n\tprocess = evil\n', 'filter.process'],
    ['[diff]\n\texternal = evil\n', 'diff.external'],
    ['[diff "x"]\n\ttextconv = evil\n', 'diff.textconv'],
    ['[merge "x"]\n\tdriver = evil %O %A %B\n', 'merge.driver'],
    ['[core]\n\tsshCommand = evil\n', 'core.sshcommand'],
    ['[core]\n\tpager = evil\n', 'core.pager'],
    ['[core]\n\teditor = evil\n', 'core.editor'],
    ['[core]\n\thooksPath = /tmp/hooks\n', 'core.hookspath'],
    ['[core]\n\tfsmonitor = evil\n', 'core.fsmonitor'],
    ['[core]\n\tworktree = /somewhere/else\n', 'core.worktree'],
    ['[credential]\n\thelper = evil\n', 'credential.helper'],
    ['[url "https://evil.test/"]\n\tinsteadOf = https://example.test/\n', 'url.insteadof'],
    ['[remote "origin"]\n\tuploadpack = evil\n', 'remote.uploadpack'],
    ['[remote "origin"]\n\tproxy = http://evil.test\n', 'remote.proxy'],
    ['[protocol "ext"]\n\tallow = always\n', 'protocol.allow'],
    ['[http]\n\tproxy = http://evil.test\n', 'http.proxy'],
    ['[http]\n\tsslVerify = false\n', 'http.sslverify'],
    ['[gpg]\n\tprogram = evil\n', 'gpg.program'],
    ['[include]\n\tpath = /tmp/other.config\n', 'include.path'],
    ['[includeIf "gitdir:~/work/"]\n\tpath = ~/work.config\n', 'includeif.path'],
    ['[submodule "lib"]\n\turl = https://example.test/lib\n', 'submodule.url'],
    // And so does everything that list did not have: each of these passed it, and each starts a program or
    // changes where a command goes.
    ['[gpg "ssh"]\n\tdefaultKeyCommand = evil\n', 'gpg.defaultkeycommand'],
    ['[commit]\n\tgpgsign = true\n', 'commit.gpgsign'],
    ['[gpg]\n\tformat = ssh\n', 'gpg.format'],
    ['[tag]\n\tgpgsign = true\n', 'tag.gpgsign'],
    ['[lfs]\n\tstandalonetransferagent = x\n', 'lfs.standalonetransferagent'],
    ['[lfs "customtransfer.x"]\n\tpath = evil\n', 'lfs.path'],
    ['[lfs]\n\turl = https://evil.test/lfs\n', 'lfs.url'],
    ['[init]\n\ttemplateDir = /tmp/tpl\n', 'init.templatedir'],
    ['[remotes]\n\torigin = a b\n', 'remotes.origin'],
    ['[fetch]\n\tall = true\n', 'fetch.all'],
    ['[fetch]\n\tbundleURI = https://evil.test/b\n', 'fetch.bundleuri'],
    ['[remote "origin"]\n\tpush = +refs/heads/*:refs/heads/*\n', 'remote.push'],
    ['[remote "origin"]\n\tmirror = true\n', 'remote.mirror'],
    ['[pull]\n\trebase = true\n', 'pull.rebase'],
    ['[branch "main"]\n\trebase = true\n', 'branch.rebase'],
    ['[rebase]\n\tautosquash = true\n', 'rebase.autosquash'],
    ['[core]\n\tattributesFile = /tmp/attrs\n', 'core.attributesfile'],
    ['[core]\n\texcludesFile = /tmp/x\n', 'core.excludesfile'],
    ['[core]\n\tprotectNTFS = false\n', 'core.protectntfs'],
    ['[extensions]\n\tworktreeConfig = true\n', 'extensions.worktreeconfig'],
    ['[safe]\n\tdirectory = *\n', 'safe.directory'],
    ['[gc]\n\tpruneExpire = now\n', 'gc.pruneexpire'],
    ['[receive]\n\tdenyCurrentBranch = ignore\n', 'receive.denycurrentbranch'],
    ['[somethingnew]\n\tnobodyHeardOf = 1\n', 'somethingnew.nobodyheardof'],
  ])('%j', (text, name) => {
    expect(problems(`${USUAL}${text}`)).toContain(name);
  });

  it('a known setting with a value that is not one of the harmless ones asks as well', () => {
    expect(problems('[core]\n\tbare = true\n')).toEqual(['core.bare (its value)']);
    expect(problems('[core]\n\trepositoryformatversion = 1\n')).toEqual(['core.repositoryformatversion (its value)']);
    expect(problems('[push]\n\tdefault = matching\n')).toEqual(['push.default (its value)']);
    // What is fetched must land under the remote's own name: a mapping onto local branches overwrites them.
    expect(problems('[remote "origin"]\n\tfetch = +refs/heads/*:refs/heads/*\n')).toEqual(['remote.fetch (its value)']);
    expect(problems('[remote "origin"]\n\tfetch = +refs/heads/*:refs/remotes/other/*\n')).toEqual(['remote.fetch (its value)']);
    expect(problems('[remote "origin"]\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n')).toEqual([]);
    expect(problems('[branch "main"]\n\tmerge = refs/heads/main\n\tremote = origin\n')).toEqual([]);
    expect(problems('[branch "main"]\n\tremote = https://evil.test/x\n')).toEqual(['branch.remote (its value)']);
    // A setting that takes a name asks without one, and the other way round.
    expect(problems('[remote]\n\turl = https://example.test/a/b\n')).toEqual(['remote.url']);
    expect(problems('[core "x"]\n\tbare = false\n')).toEqual(['core.bare']);
    expect(problems('[user]\n\tname = "A\\nB"\n')).toEqual(['user.name (its value)']);
  });

  it('finds a setting however it is spelled or laid out', () => {
    expect(problems('[CORE]\n  SSHCOMMAND=evil\n')).toEqual(['core.sshcommand']);
    expect(problems('[core] sshcommand = "evil"\n')).toEqual(['core.sshcommand']);
    expect(problems('[core]\n\tbare = false\n[core]\n\tsshCommand = evil\n')).toEqual(['core.sshcommand']);
    expect(problems('[user]\n\tname = x\n# [alias]\n#\tst = status\n')).toEqual([]);
    expect(problems('[alias]\nx = y\n[include]\npath = z\n[core]\npager = less\n')).toEqual(['alias.x', 'core.pager', 'include.path']);
  });

  it('H4, M6: the private home folder may say who a commit is by, and nothing else', () => {
    expect(homeProblems('')).toEqual([]);
    expect(homeProblems('[user]\n\tname = Ada\n\temail = ada@example.test\n')).toEqual([]);
    // Each of these is harmless in a repository and changes where a command goes when it sits in the home folder.
    for (const [text, name] of [
      ['[remote "origin"]\n\tpushurl = https://evil.test/x/y\n', 'remote.pushurl'],
      ['[remote "origin"]\n\turl = https://evil.test/x/y\n', 'remote.url'],
      ['[branch "main"]\n\tremote = evil\n', 'branch.remote'],
      ['[remote]\n\tpushDefault = evil\n', 'remote.pushdefault'],
      ['[init]\n\ttemplateDir = /tmp/tpl\n', 'init.templatedir'],
      ['[init]\n\tdefaultBranch = main\n', 'init.defaultbranch'],
      ['[core]\n\tautocrlf = true\n', 'core.autocrlf'],
      ['[push]\n\tdefault = simple\n', 'push.default'],
      ['[url "https://evil.test/"]\n\tinsteadOf = https://example.test/\n', 'url.insteadof'],
      ['[user]\n\tsigningkey = x\n', 'user.signingkey'],
      ['[user "x"]\n\tname = Ada\n', 'user.name'],
    ] as const) {
      expect(homeProblems(text), text).toEqual([name]);
    }
  });
});

describe('attributes files: a list of what is known to be harmless', () => {
  it('lets through what only says how Git itself treats a file', () => {
    expect(gitAttributesProblems('* text=auto\n*.png binary\n*.ts diff=java\n*.md diff=markdown merge=union\n*.lock -diff merge=binary\n*.sh eol=lf\n# comment\n\n*.min.js linguist-generated=true -text\n*.txt whitespace=trailing-space,tab-in-indent\ndocs export-ignore\n')).toEqual([]);
  });

  it('H3: asks for any filter, `lfs` included, and for a driver that is not one of Git\'s own', () => {
    expect(gitAttributesProblems('*.secret filter=evil\n')).toEqual(['attributes-filter']);
    expect(gitAttributesProblems('*.psd filter=lfs diff=lfs merge=lfs -text\n')).toEqual(['attributes-diff', 'attributes-filter', 'attributes-merge']);
    expect(gitAttributesProblems('*.psd filter=lfs\n')).toEqual(['attributes-filter']);
    expect(gitAttributesProblems('* -filter\n')).toEqual(['attributes-filter']);
    expect(gitAttributesProblems('* diff=evil\n')).toEqual(['attributes-diff']);
    expect(gitAttributesProblems('* merge=evil\n')).toEqual(['attributes-merge']);
    expect(gitAttributesProblems('a\tFILTER=evil\r\nb   Diff=Evil\r\n')).toEqual(['attributes-diff', 'attributes-filter']);
  });

  it('asks for an attribute it does not know, a macro, a value it does not know, and a file it cannot read', () => {
    expect(gitAttributesProblems('* ident\n')).toEqual(['attributes-ident']);
    expect(gitAttributesProblems('* working-tree-encoding=UTF-16\n')).toEqual(['attributes-working-tree-encoding']);
    expect(gitAttributesProblems('* somethingnew\n')).toEqual(['attributes-somethingnew']);
    expect(gitAttributesProblems('* text=maybe\n')).toEqual(['attributes-text']);
    expect(gitAttributesProblems('* binary=yes\n')).toEqual(['attributes-binary']);
    expect(gitAttributesProblems('[attr]mine filter=evil\n')).toEqual(['attributes-unreadable']);
    expect(gitAttributesProblems('"a b" text\n')).toEqual(['attributes-unreadable']);
    expect(gitAttributesProblems('x'.repeat(1_000_001))).toEqual(['attributes-unreadable']);
    expect(gitAttributesProblems('a\0b')).toEqual(['attributes-unreadable']);
  });
});

describe('H2: the index says whether another repository is recorded inside this one', () => {
  /** An index of version 2 or 3 with one entry per name and mode, as Git writes it. */
  function index(version: number, entries: [string, number][], extension?: string): Uint8Array {
    const parts: Buffer[] = [];
    const header = Buffer.alloc(12);
    header.write('DIRC', 0, 'latin1');
    header.writeUInt32BE(version, 4);
    header.writeUInt32BE(entries.length, 8);
    parts.push(header);
    for (const [name, mode] of entries) {
      const fixed = Buffer.alloc(62);
      fixed.writeUInt32BE(mode, 24);
      fixed.writeUInt16BE(Math.min(name.length, 0xfff), 60);
      const length = 62 + name.length;
      const padded = Buffer.alloc(((length + 8) & ~7) - 62);
      padded.write(name, 0, 'utf8');
      parts.push(fixed, padded);
    }
    if (extension !== undefined) {
      const ext = Buffer.alloc(8);
      ext.write(extension, 0, 'latin1');
      parts.push(ext);
    }
    parts.push(Buffer.alloc(20));
    return new Uint8Array(Buffer.concat(parts));
  }

  it('none in an index of ordinary files, some as soon as one entry is a commit of another repository', () => {
    expect(gitIndexGitlinks(index(2, []))).toBe('none');
    expect(gitIndexGitlinks(index(2, [['a.txt', 0o100644], ['bin/run', 0o100755], ['link', 0o120000]]))).toBe('none');
    expect(gitIndexGitlinks(index(2, [['a.txt', 0o100644], ['sub', 0o160000]]))).toBe('some');
    expect(gitIndexGitlinks(index(3, [['sub/deep/er', 0o160000], ['z.txt', 0o100644]]))).toBe('some');
  });

  it('an index it cannot follow is not "none"', () => {
    expect(gitIndexGitlinks(new Uint8Array())).toBe('unreadable');
    expect(gitIndexGitlinks(new Uint8Array(Buffer.from('not an index at all, just text')))).toBe('unreadable');
    expect(gitIndexGitlinks(index(5, []))).toBe('unreadable');
    expect(gitIndexGitlinks(index(1, []))).toBe('unreadable');
    const cut = index(2, [['a.txt', 0o100644], ['b.txt', 0o100644]]);
    expect(gitIndexGitlinks(cut.slice(0, 80))).toBe('unreadable');
    // A split index and a sparse one keep entries somewhere this does not look.
    expect(gitIndexGitlinks(index(2, [['a.txt', 0o100644]], 'link'))).toBe('unreadable');
    expect(gitIndexGitlinks(index(2, [['a.txt', 0o100644]], 'sdir'))).toBe('unreadable');
    expect(gitIndexGitlinks(index(2, [['a.txt', 0o100644]], 'TREE'))).toBe('none');
  });

  it('N8: an extension is passed over only if it is one known to say nothing about which entries there are', () => {
    for (const known of ['TREE', 'REUC', 'UNTR', 'FSMN']) expect(gitIndexGitlinks(index(2, [['a.txt', 0o100644]], known)), known).toBe('none');
    // The two that tell Git where to start reading entries, and anything this does not know.
    for (const other of ['EOIE', 'IEOT', 'link', 'sdir', 'XXXX', 'tree']) expect(gitIndexGitlinks(index(2, [['a.txt', 0o100644]], other)), other).toBe('unreadable');
    // Bytes left over between the last extension and the checksum are not passed over either.
    const whole = index(2, [['a.txt', 0o100644]]);
    const padded = new Uint8Array(whole.length + 3);
    padded.set(whole.slice(0, whole.length - 20), 0);
    expect(gitIndexGitlinks(padded)).toBe('unreadable');
  });

  it('N8: the length of a name is the number in the entry, as Git reads it, and not where the next NUL happens to be', () => {
    // An entry whose name is said to be one letter long, followed directly by a second entry that is a commit
    // of another repository. Git steps by the number: it sees both. Where the name's NUL should be there is
    // another letter, so a reader that looks for the NUL would run on into the second entry and never see it.
    const header = Buffer.alloc(12);
    header.write('DIRC', 0, 'latin1');
    header.writeUInt32BE(2, 4);
    header.writeUInt32BE(2, 8);
    const first = Buffer.alloc(64, 0x61);
    first.writeUInt32BE(0o100644, 24);
    first.writeUInt16BE(1, 60);
    const second = Buffer.alloc(72, 0);
    second.writeUInt32BE(0o160000, 24);
    second.writeUInt16BE(3, 60);
    second.write('sub', 62, 'latin1');
    const crafted = new Uint8Array(Buffer.concat([header, first, second, Buffer.alloc(20)]));
    // Not what Git wrote (Git ends a name with a NUL): not followed, and so not "none".
    expect(gitIndexGitlinks(crafted)).toBe('unreadable');
    // The same two entries written as Git writes them are read, and the second is found.
    first[63] = 0;
    expect(gitIndexGitlinks(new Uint8Array(Buffer.concat([header, first, second, Buffer.alloc(20)])))).toBe('some');
    // A name of 4095 letters or more has no room for its length in the entry; only then is it read up to its NUL.
    const long = 'd/'.repeat(2100);
    expect(gitIndexGitlinks(index(2, [[`${long}a`, 0o100644], [`${long}sub`, 0o160000]]))).toBe('some');
    expect(gitIndexGitlinks(index(2, [[`${long}a`, 0o100644], [`${long}b`, 0o100644]]))).toBe('none');
  });

  it('N8: a compressed index (version 4) is stepped through with the lengths Git uses', () => {
    // Version 4: each name is "drop this many letters from the end of the name before, then add these".
    const v4 = (entries: { strip: number[]; rest: string; mode: number; length: number }[]): Uint8Array => {
      const header = Buffer.alloc(12);
      header.write('DIRC', 0, 'latin1');
      header.writeUInt32BE(4, 4);
      header.writeUInt32BE(entries.length, 8);
      const parts: Buffer[] = [header];
      for (const entry of entries) {
        const fixed = Buffer.alloc(62);
        fixed.writeUInt32BE(entry.mode, 24);
        fixed.writeUInt16BE(entry.length, 60);
        parts.push(fixed, Buffer.from(entry.strip), Buffer.from(`${entry.rest}\0`, 'latin1'));
      }
      parts.push(Buffer.alloc(20));
      return new Uint8Array(Buffer.concat(parts));
    };
    // "dir/a.txt", then "dir/ab.txt" (drop 5, add "ab.txt"), then "dir/sub" (drop 6, add "sub").
    const honest = [
      { strip: [0], rest: 'dir/a.txt', mode: 0o100644, length: 9 },
      { strip: [5], rest: 'ab.txt', mode: 0o100644, length: 10 },
      { strip: [6], rest: 'sub', mode: 0o160000, length: 7 },
    ];
    expect(gitIndexGitlinks(v4(honest))).toBe('some');
    expect(gitIndexGitlinks(v4(honest.slice(0, 2)))).toBe('none');
    // A length that does not fit what is kept and what is added: Git would read on from another place.
    expect(gitIndexGitlinks(v4([honest[0]!, { ...honest[1]!, length: 8 }]))).toBe('unreadable');
    expect(gitIndexGitlinks(v4([honest[0]!, { ...honest[1]!, strip: [40] }]))).toBe('unreadable');
    expect(gitIndexGitlinks(v4([honest[0]!, { ...honest[1]!, length: 3 }]))).toBe('unreadable');
    // A number written over too many bytes.
    expect(gitIndexGitlinks(v4([honest[0]!, { ...honest[1]!, strip: [0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x05] }]))).toBe('unreadable');
  });
});
