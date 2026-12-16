/**
 * What a Git command line is, for learned trust (shared/learnedTrust.ts), and whether the configuration of a
 * repository is one a Git command may run under without the owner being asked.
 *
 * Everything here is a pure function of its arguments: words that were already read by the command classifier,
 * and the text of configuration files that somebody else opened. Nothing here starts Git, reads a file or
 * decides anything by itself. The main process uses it, at the moment it decides (main/approvals/gitCheck.ts).
 *
 * The rule throughout: what cannot be read with certainty is never "fine". An option this file does not know,
 * a configuration line it cannot parse and a remote address it cannot take apart all end in "ask the owner".
 */

/** The three kinds of Git command a rule can be learned for. Everything else is asked about every time. */
export type GitKind = 'read' | 'local' | 'network';

export type GitVerdict =
  | {
      learnable: true;
      kind: GitKind;
      /** The subcommand, lower case: "status", "stash list", "push". */
      sub: string;
      /** Folders given with `-C`, in order, exactly as written. Whoever asks resolves them and checks where they lead. */
      dirs: string[];
      /** For the network kind: the remote as the command names it (a name or an address), or null for "the default one". */
      remote?: string | null;
      /** For the network kind: whether the command sends (push) and so uses the push address of the remote. */
      pushes?: boolean;
      /** For `clone`: the folder to clone into as written, or null when Git picks it from the address. */
      cloneInto?: string | null;
    }
  | { learnable: false; why: string };

const no = (why: string): GitVerdict => ({ learnable: false, why });

/**
 * Options that are refused for every subcommand: each one either names a program to run, takes configuration
 * for this one run, reads or writes a file anywhere on the computer, or walks into other repositories.
 */
const NEVER_OPTIONS: readonly string[] = [
  '--exec',
  '--exec-path',
  '--upload-pack',
  '--receive-pack',
  '--upload-archive',
  '--config',
  '--config-env',
  '--template',
  '--separate-git-dir',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--recurse-submodules',
  '--recursive',
  '--remote-submodules',
  '--output',
  '--output-directory',
  '--ext-diff',
  '--textconv',
  '--no-index',
  '--contents',
  '--reference',
  '--reference-if-able',
  '--bundle-uri',
  '--repo',
  '--open-files-in-pager',
  '--attr-source',
];

function isNeverOption(arg: string): boolean {
  if (!arg.startsWith('--')) return false;
  const name = arg.split('=', 1)[0] as string;
  return NEVER_OPTIONS.includes(name.toLowerCase());
}

/** Subcommands that only look. `branch`, `tag`, `remote` and `stash` are here only in their listing forms. */
const READ_SUBS: ReadonlySet<string> = new Set(['status', 'log', 'diff', 'show', 'rev-parse', 'ls-files', 'blame', 'describe']);
/** Subcommands that change the repository on this computer and reach nothing else. */
const LOCAL_SUBS: ReadonlySet<string> = new Set(['add', 'commit', 'checkout', 'switch', 'merge', 'rebase', 'reset', 'restore', 'mv', 'rm', 'clean', 'cherry-pick', 'revert']);

/**
 * Subcommands that are never learned, with the reason. Not the whole list of what is refused (anything this
 * file does not know is refused too); these are named so the reason on record says which rule it was.
 */
const NEVER_SUBS: Readonly<Record<string, string>> = {
  config: 'changes-configuration',
  submodule: 'submodule',
  'filter-branch': 'rewrites-history-with-a-program',
  'filter-repo': 'rewrites-history-with-a-program',
  gc: 'maintenance',
  maintenance: 'maintenance',
  daemon: 'daemon',
  credential: 'credential',
  'credential-store': 'credential',
  'credential-cache': 'credential',
  bisect: 'bisect',
  difftool: 'starts-a-program',
  mergetool: 'starts-a-program',
  archive: 'archive',
  bundle: 'bundle',
  worktree: 'worktree',
  'send-email': 'sends-mail',
  'update-ref': 'plumbing',
  'hash-object': 'plumbing',
  'update-index': 'plumbing',
  am: 'applies-mail',
  apply: 'applies-a-patch',
  init: 'creates-a-repository',
  help: 'starts-a-program',
  instaweb: 'starts-a-program',
  gui: 'starts-a-program',
  citool: 'starts-a-program',
  'for-each-repo': 'runs-commands',
  grep: 'may-start-a-pager',
  notes: 'not-covered',
  reflog: 'not-covered',
  prune: 'not-covered',
  fsck: 'not-covered',
  replace: 'not-covered',
  sparse: 'not-covered',
  'sparse-checkout': 'not-covered',
  lfs: 'another-program',
};

const BRANCH_LIST_FLAGS: ReadonlySet<string> = new Set(['-a', '--all', '-r', '--remotes', '-v', '-vv', '--verbose', '--list', '-l', '--show-current', '--no-color', '--color', '--no-column', '--column', '--merged', '--no-merged', '--no-abbrev', '-i', '--ignore-case']);
const BRANCH_LIST_VALUE_FLAGS: ReadonlySet<string> = new Set(['--contains', '--no-contains', '--sort', '--format', '--points-at', '--abbrev']);
const TAG_LIST_FLAGS: ReadonlySet<string> = new Set(['-l', '--list', '--no-color', '--color', '--no-column', '--column', '--merged', '--no-merged', '-i', '--ignore-case']);
const TAG_LIST_VALUE_FLAGS: ReadonlySet<string> = new Set(['--contains', '--no-contains', '--sort', '--format', '--points-at']);

/** Whether every argument is one of a closed set of listing options. Patterns (plain words) count only after `--list`. */
function onlyListing(args: readonly string[], flags: ReadonlySet<string>, valueFlags: ReadonlySet<string>, allowBareValueCount: boolean): boolean {
  let listing = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    const name = arg.split('=', 1)[0] as string;
    if (flags.has(arg)) {
      if (arg === '-l' || arg === '--list') listing = true;
      continue;
    }
    if (valueFlags.has(name)) {
      if (!arg.includes('=')) i += 1;
      continue;
    }
    if (allowBareValueCount && /^-n\d*$/.test(arg)) continue;
    if (arg.startsWith('-')) return false;
    // A plain word is a pattern when listing was asked for, and the name of something to create when it was not.
    if (!listing) return false;
  }
  return true;
}

/** Options of the network subcommands that take no value. Anything not here or in the value list is refused. */
const NETWORK_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  fetch: new Set(['-q', '--quiet', '-v', '--verbose', '--progress', '--no-progress', '-p', '--prune', '-P', '--prune-tags', '-t', '--tags', '-n', '--no-tags', '--unshallow', '--update-shallow', '-k', '--keep', '--dry-run', '-4', '--ipv4', '-6', '--ipv6', '--atomic', '--no-auto-gc', '--no-auto-maintenance', '--no-write-fetch-head', '--write-fetch-head', '--no-recurse-submodules', '--show-forced-updates', '--no-show-forced-updates', '-a', '--append']),
  pull: new Set([
    '-q', '--quiet', '-v', '--verbose', '--progress', '--no-progress', '-p', '--prune', '-t', '--tags', '--no-tags', '--unshallow', '--update-shallow', '-k', '--keep', '-4', '--ipv4', '-6', '--ipv6', '--no-recurse-submodules',
    '--ff', '--no-ff', '--ff-only', '--commit', '--no-commit', '--edit', '--no-edit', '-e', '--squash', '--no-squash', '--stat', '--no-stat', '-n', '--verify', '--no-verify', '--autostash', '--no-autostash', '--rebase', '--no-rebase', '-r', '--signoff', '--no-signoff', '--verify-signatures', '--no-verify-signatures', '--allow-unrelated-histories', '--log', '--no-log',
  ]),
  push: new Set(['-q', '--quiet', '-v', '--verbose', '--progress', '--no-progress', '-u', '--set-upstream', '--tags', '--follow-tags', '--no-follow-tags', '--dry-run', '-n', '--porcelain', '--atomic', '--no-atomic', '--verify', '--no-verify', '--thin', '--no-thin', '-4', '--ipv4', '-6', '--ipv6', '--no-recurse-submodules', '--no-signed', '--no-force-if-includes']),
  'ls-remote': new Set(['-q', '--quiet', '-h', '--heads', '--branches', '-t', '--tags', '--refs', '--get-url', '--symref', '--exit-code']),
  clone: new Set(['-q', '--quiet', '-v', '--verbose', '--progress', '--no-progress', '-n', '--no-checkout', '--bare', '--mirror', '--single-branch', '--no-single-branch', '--no-tags', '--tags', '--shallow-submodules', '--no-shallow-submodules', '--no-recurse-submodules', '--sparse', '-4', '--ipv4', '-6', '--ipv6', '--no-hardlinks', '--dissociate', '--reject-shallow', '--no-reject-shallow', '--also-filter-submodules']),
};
/** Options of the network subcommands that take one value, glued with `=` or as the next word. */
const NETWORK_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  fetch: new Set(['--depth', '--deepen', '--shallow-since', '--shallow-exclude', '-j', '--jobs', '--refmap', '--negotiation-tip', '--filter']),
  pull: new Set(['--depth', '--deepen', '--shallow-since', '--shallow-exclude', '-j', '--jobs', '--refmap', '--negotiation-tip', '--filter', '--log', '--cleanup']),
  push: new Set(['-j', '--jobs']),
  'ls-remote': new Set(['--sort']),
  clone: new Set(['-b', '--branch', '-o', '--origin', '--depth', '--shallow-since', '--shallow-exclude', '-j', '--jobs', '--filter']),
};

interface Positionals {
  ok: true;
  words: string[];
}

/** The plain words of a network subcommand, with every option checked against the closed lists above. */
function networkPositionals(sub: string, args: readonly string[]): Positionals | { ok: false; why: string } {
  const flags = NETWORK_FLAGS[sub];
  const valueFlags = NETWORK_VALUE_FLAGS[sub];
  if (flags === undefined || valueFlags === undefined) return { ok: false, why: 'unknown-subcommand' };
  const words: string[] = [];
  let literal = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (literal) {
      words.push(arg);
      continue;
    }
    if (arg === '--') {
      literal = true;
      continue;
    }
    if (!arg.startsWith('-') || arg === '-') {
      words.push(arg);
      continue;
    }
    if (flags.has(arg)) continue;
    const eq = arg.indexOf('=');
    const name = eq > 0 ? arg.slice(0, eq) : arg;
    if (valueFlags.has(name)) {
      if (eq < 0) {
        if (i + 1 >= args.length) return { ok: false, why: 'option-without-value' };
        i += 1;
      }
      continue;
    }
    return { ok: false, why: 'unknown-option' };
  }
  return { ok: true, words };
}

/** A remote written on the command line: a plain name (looked up in the configuration) or an address. */
function isRemoteName(word: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(word);
}

/**
 * What kind of Git command these words are. `args` are the words after `git`, exactly as the shell will hand
 * them over: the caller passes them only when every one of them is known as written (no variable, no nested
 * command, no pattern the shell expands).
 */
export function classifyGitArgs(args: readonly string[]): GitVerdict {
  if (args.length > 200 || args.some((arg) => arg.length > 4096 || arg.includes('\0') || arg.includes('\n'))) return no('unreadable');
  // What comes before the subcommand. `-C` is carried along for the caller to check; `--no-pager` changes nothing
  // here (no pager is ever started). Every other option in this place steers Git itself and is refused.
  const dirs: string[] = [];
  let i = 0;
  for (; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (arg === '-C') {
      const dir = args[i + 1];
      if (dir === undefined || dir === '') return no('option-without-value');
      dirs.push(dir);
      i += 1;
      continue;
    }
    if (arg === '--no-pager') continue;
    if (arg === '-c' || arg.startsWith('--config-env')) return no('sets-configuration');
    if (arg.startsWith('-')) return no('option-before-the-subcommand');
    break;
  }
  const first = args[i];
  if (first === undefined) return no('no-subcommand');
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(first)) return no('unreadable-subcommand');
  const rest = args.slice(i + 1);
  if (rest.some(isNeverOption)) return no('option-never-allowed');
  if (Object.hasOwn(NEVER_SUBS, first)) return no(NEVER_SUBS[first] as string);

  const done = (kind: GitKind, sub: string): GitVerdict => ({ learnable: true, kind, sub, dirs });

  if (READ_SUBS.has(first)) return done('read', first);

  if (first === 'branch') {
    return onlyListing(rest, BRANCH_LIST_FLAGS, BRANCH_LIST_VALUE_FLAGS, false) ? done('read', 'branch --list') : done('local', 'branch');
  }
  if (first === 'tag') {
    return onlyListing(rest, TAG_LIST_FLAGS, TAG_LIST_VALUE_FLAGS, true) ? done('read', 'tag --list') : done('local', 'tag');
  }
  if (first === 'remote') {
    // Only the listing. Adding, renaming or re-pointing a remote changes where the network kind goes.
    return rest.every((arg) => arg === '-v' || arg === '--verbose') ? done('read', 'remote -v') : no('changes-configuration');
  }
  if (first === 'stash') {
    const second = rest[0];
    if (second === 'list') return done('read', 'stash list');
    if (second === undefined || second.startsWith('-') || ['push', 'save', 'pop', 'apply', 'drop', 'clear', 'show', 'branch', 'create', 'store'].includes(second)) return done('local', 'stash');
    return no('unknown-subcommand');
  }

  if (LOCAL_SUBS.has(first)) {
    if (first === 'rebase') {
      // A rebase can run a command after every commit, by option or from an edited to-do list.
      for (const arg of rest) {
        if (arg === '--interactive' || arg === '--edit-todo' || arg.startsWith('--strategy') || arg === '--rebase-merges=rebase-cousins') return no('rebase-runs-commands');
        if (/^-[A-Za-z]/.test(arg) && /[xis]/.test(arg.slice(1))) return no('rebase-runs-commands');
      }
    }
    if (first === 'merge' || first === 'cherry-pick' || first === 'revert') {
      // A merge strategy is a program named on the command line.
      for (let at = 0; at < rest.length; at += 1) {
        const arg = rest[at] as string;
        if (arg.startsWith('--strategy')) return no('names-a-strategy');
        if (first === 'merge' && /^-[A-Za-z]*s/.test(arg) && !arg.startsWith('--')) return no('names-a-strategy');
      }
    }
    return done('local', first);
  }

  if (first === 'fetch' || first === 'pull' || first === 'push' || first === 'ls-remote' || first === 'clone') {
    const parsed = networkPositionals(first, rest);
    if (!parsed.ok) return no(parsed.why);
    const words = parsed.words;
    if (first === 'clone') {
      const address = words[0];
      if (address === undefined || words.length > 2) return no('unreadable-clone');
      return { learnable: true, kind: 'network', sub: 'clone', dirs, remote: address, pushes: false, cloneInto: words[1] ?? null };
    }
    const remote = words[0] ?? null;
    if (first === 'push') {
      // What is sent is decided by the remaining words. One that deletes or overwrites on the other side is asked about.
      for (const spec of words.slice(1)) if (spec.startsWith('+') || spec.startsWith(':') || spec === '') return no('push-deletes-or-forces');
    }
    return { learnable: true, kind: 'network', sub: first, dirs, remote, pushes: first === 'push' };
  }
  return no('unknown-subcommand');
}

/** The labels of the command classifier a learned rule of each kind may live with. Any other label asks. */
export const GIT_KIND_FINDINGS: Readonly<Record<GitKind, readonly string[]>> = {
  read: [],
  local: ['destructive'],
  network: ['network', 'publishes'],
};

// ---------------------------------------------------------------------------
// Remote addresses
// ---------------------------------------------------------------------------

/** Whether a word on the command line is a plain remote name, to be looked up, and not an address. */
export function looksLikeRemoteName(word: string): boolean {
  return isRemoteName(word) && !word.includes(':') && !word.includes('/');
}

/**
 * A remote address reduced to "host/path", or null when it is not one a learned rule may go to. Only https and
 * ssh are taken: no plain http, no git://, no file or folder on this computer, no bundle, and no address that
 * names a helper program (`ext::…`, `anything::…`).
 */
export function normaliseRemoteUrl(raw: string): string | null {
  // Taken as written: an address with a blank or a line end in it is not the address it looks like.
  const url = raw;
  if (url === '' || url.length > 2048 || /[\s\0]/.test(url) || url.includes('::')) return null;
  const clean = (host: string, path: string): string | null => {
    const lowered = host.toLowerCase();
    if (!/^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:\d{1,5})?$/.test(lowered)) return null;
    let rest = path.replace(/^\/+/, '').replace(/\/+$/, '');
    if (rest.toLowerCase().endsWith('.git')) rest = rest.slice(0, -4);
    rest = rest.replace(/\/+$/, '');
    if (rest === '' || rest.split('/').some((piece) => piece === '' || piece === '.' || piece === '..')) return null;
    if (/[?#\\]/.test(rest)) return null;
    return `${lowered}/${rest}`;
  };
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(.*)$/.exec(url);
  if (scheme !== null) {
    const name = (scheme[1] as string).toLowerCase();
    if (name !== 'https' && name !== 'ssh') return null;
    const after = scheme[2] as string;
    const slash = after.indexOf('/');
    if (slash <= 0) return null;
    const authority = after.slice(0, slash);
    const host = authority.slice(authority.lastIndexOf('@') + 1);
    return clean(host, after.slice(slash));
  }
  // The short form of ssh: [user@]host:path. A single letter before the colon is a Windows drive, not a host.
  const short = /^(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9][A-Za-z0-9.-]+):(?!\/\/)(.+)$/.exec(url);
  if (short !== null && !url.startsWith('/') && !url.startsWith('.') && !/^[A-Za-z]:[\\/]/.test(url)) return clean(short[1] as string, short[2] as string);
  return null;
}

// ---------------------------------------------------------------------------
// Configuration files
// ---------------------------------------------------------------------------

export interface GitConfigEntry {
  /** Lower case. */
  section: string;
  /** As written (case matters), or undefined. */
  subsection?: string;
  /** Lower case. */
  key: string;
  /** The value after quotes and escapes; null for a key written without `=` (a boolean "true"). */
  value: string | null;
}

export type GitConfigParse = { ok: true; entries: GitConfigEntry[] } | { ok: false; why: string };

const MAX_CONFIG_CHARS = 1_000_000;

/**
 * Reads a Git configuration file the way Git does, as far as a check needs: sections and subsections, keys
 * without regard to case, quoted values, escapes, comments, and lines continued with a backslash. A file this
 * cannot follow is reported as unreadable; it is never read as "nothing in it".
 */
export function parseGitConfig(text: string): GitConfigParse {
  if (text.length > MAX_CONFIG_CHARS) return { ok: false, why: 'too-long' };
  if (text.includes('\0')) return { ok: false, why: 'not-text' };
  const entries: GitConfigEntry[] = [];
  const src = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).replace(/\r\n/g, '\n');
  let at = 0;
  let section: string | null = null;
  let subsection: string | undefined;
  const bad = (why: string): GitConfigParse => ({ ok: false, why });

  const skipSpace = (): void => {
    while (at < src.length && (src[at] === ' ' || src[at] === '\t')) at += 1;
  };
  const skipToLineEnd = (): void => {
    while (at < src.length && src[at] !== '\n') at += 1;
  };

  while (at < src.length) {
    const ch = src[at] as string;
    if (ch === '\n' || ch === ' ' || ch === '\t' || ch === '\r') {
      at += 1;
      continue;
    }
    if (ch === '#' || ch === ';') {
      skipToLineEnd();
      continue;
    }
    if (ch === '[') {
      at += 1;
      let name = '';
      while (at < src.length && /[A-Za-z0-9.-]/.test(src[at] as string)) {
        name += src[at];
        at += 1;
      }
      if (name === '') return bad('section-name');
      let sub: string | undefined;
      skipSpace();
      if (src[at] === '"') {
        at += 1;
        sub = '';
        for (;;) {
          if (at >= src.length || src[at] === '\n') return bad('subsection');
          const c = src[at] as string;
          if (c === '\\') {
            const next = src[at + 1];
            if (next === undefined || next === '\n') return bad('subsection');
            sub += next;
            at += 2;
            continue;
          }
          if (c === '"') {
            at += 1;
            break;
          }
          sub += c;
          at += 1;
        }
        skipSpace();
      }
      if (src[at] !== ']') return bad('section-end');
      at += 1;
      // The old form `[section.subsection]`: the part after the first dot is a subsection, without regard to case.
      const dot = name.indexOf('.');
      if (sub === undefined && dot > 0) {
        section = name.slice(0, dot).toLowerCase();
        subsection = name.slice(dot + 1).toLowerCase();
      } else {
        section = name.toLowerCase();
        subsection = sub;
      }
      continue;
    }
    // A key.
    if (section === null) return bad('key-before-section');
    if (!/[A-Za-z]/.test(ch)) return bad('key-name');
    let key = '';
    while (at < src.length && /[A-Za-z0-9-]/.test(src[at] as string)) {
      key += src[at];
      at += 1;
    }
    skipSpace();
    const entry = (value: string | null): void => {
      entries.push({ section: section as string, ...(subsection !== undefined ? { subsection } : {}), key: key.toLowerCase(), value });
    };
    if (at >= src.length || src[at] === '\n' || src[at] === '#' || src[at] === ';') {
      entry(null);
      skipToLineEnd();
      continue;
    }
    if (src[at] !== '=') return bad('key-without-equals');
    at += 1;
    skipSpace();
    let value = '';
    let quoted = false;
    /** How much of `value` must be kept when trailing blanks are cut: everything that was inside quotes. */
    let keep = 0;
    for (;;) {
      if (at >= src.length) {
        if (quoted) return bad('open-quote');
        break;
      }
      const c = src[at] as string;
      if (c === '\n') {
        if (quoted) return bad('open-quote');
        break;
      }
      if (c === '\\') {
        const next = src[at + 1];
        if (next === undefined) return bad('dangling-backslash');
        if (next === '\n') {
          at += 2;
          continue;
        }
        const mapped = next === 'n' ? '\n' : next === 't' ? '\t' : next === 'b' ? '\b' : next === '"' || next === '\\' ? next : null;
        if (mapped === null) return bad('escape');
        value += mapped;
        keep = value.length;
        at += 2;
        continue;
      }
      if (c === '"') {
        quoted = !quoted;
        keep = value.length;
        at += 1;
        continue;
      }
      if (!quoted && (c === '#' || c === ';')) {
        skipToLineEnd();
        break;
      }
      value += c;
      if (quoted) keep = value.length;
      at += 1;
    }
    entry(value.slice(0, keep) + value.slice(keep).replace(/[ \t\r]+$/, ''));
  }
  return { ok: true, entries };
}

/** Built-in names a `.gitattributes` line may give to `diff=`: they only choose how a hunk header is found. */
const BUILTIN_DIFF_DRIVERS: ReadonlySet<string> = new Set([
  'ada', 'bash', 'bibtex', 'cpp', 'csharp', 'css', 'dts', 'elixir', 'fortran', 'fountain', 'golang', 'html', 'java', 'kotlin', 'markdown', 'matlab', 'objc', 'pascal', 'perl', 'php', 'python', 'ruby', 'rust', 'scheme', 'tex',
]);
const BUILTIN_MERGE_DRIVERS: ReadonlySet<string> = new Set(['text', 'binary', 'union']);

/**
 * Why a configuration is not one a Git command may run under unasked: one short code per kind of setting found,
 * each a setting through which Git starts another program, goes somewhere else than the address shown, or reads
 * its settings from yet another file. An empty list means none of them is present.
 */
export function unsafeGitConfig(entries: readonly GitConfigEntry[]): string[] {
  const found = new Set<string>();
  for (const { section, subsection, key, value } of entries) {
    const sub = subsection !== undefined;
    if (section === 'alias') found.add('alias');
    else if (section === 'include' || section === 'includeif') found.add('include');
    else if (section === 'filter') found.add('filter');
    else if (section === 'credential') found.add('credential');
    else if (section === 'sendemail') found.add('sendemail');
    else if (section === 'submodule') found.add(key === 'update' && (value ?? '').trimStart().startsWith('!') ? 'submodule-command' : 'submodule');
    else if (section === 'pager') found.add('pager');
    else if (section === 'difftool' || section === 'mergetool') found.add('tool');
    else if (section === 'trailer' && (key === 'command' || key === 'cmd')) found.add('trailer-command');
    else if (section === 'diff') {
      if (!sub && key === 'external') found.add('diff-external');
      if (sub && (key === 'command' || key === 'textconv')) found.add('diff-driver');
    } else if (section === 'merge') {
      if (sub && key === 'driver') found.add('merge-driver');
    } else if (section === 'core') {
      if (['sshcommand', 'pager', 'editor', 'hookspath', 'fsmonitor', 'gitproxy', 'askpass', 'worktree', 'attributesfile', 'alternaterefscommand'].includes(key)) found.add(`core.${key}`);
    } else if (section === 'sequence') {
      if (key === 'editor') found.add('sequence.editor');
    } else if (section === 'interactive') {
      if (key === 'difffilter') found.add('interactive.difffilter');
    } else if (section === 'url') {
      if (key === 'insteadof' || key === 'pushinsteadof') found.add('url-rewrite');
    } else if (section === 'remote') {
      if (['receivepack', 'uploadpack', 'proxy', 'vcs', 'promisor', 'partialclonefilter'].includes(key)) found.add(`remote.${key}`);
    } else if (section === 'protocol') {
      if (key === 'allow') found.add('protocol.allow');
    } else if (section === 'http' || section === 'https') {
      if (key.endsWith('proxy') || ['sslcainfo', 'sslcapath', 'cookiefile', 'extraheader', 'sslverify', 'sslcert', 'sslkey', 'proxyauthmethod', 'curloptresolve'].includes(key)) found.add('http-setting');
    } else if (section === 'gpg') {
      if (key === 'program') found.add('gpg.program');
    } else if (section === 'uploadpack') {
      if (key === 'packobjectshook') found.add('uploadpack.packobjectshook');
    } else if (section === 'extensions') {
      if (key === 'partialclone') found.add('partial-clone');
    } else if (section === 'fetch' || section === 'push') {
      if (key === 'recursesubmodules') found.add('submodule');
    }
  }
  return [...found].sort();
}

/**
 * Why an attributes file (`.gitattributes`, `.git/info/attributes`) stands in the way: it hands files to a
 * filter, or to a diff or merge driver that is not one of Git's own. A driver only does something when the
 * configuration defines it, and every such definition is caught by `unsafeGitConfig`; this is the second look.
 * `lfs` is let through as a filter name: its definition lives in Git's own installed settings, never in the
 * repository's, and one in the repository's is caught above.
 */
export function unsafeGitAttributes(text: string): string[] {
  const found = new Set<string>();
  if (text.length > MAX_CONFIG_CHARS || text.includes('\0')) return ['attributes-unreadable'];
  for (const raw of text.replace(/\r\n/g, '\n').split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    for (const word of line.split(/\s+/).slice(1)) {
      const eq = word.indexOf('=');
      if (eq <= 0) continue;
      const name = word.slice(0, eq).toLowerCase();
      const value = word.slice(eq + 1);
      if (name === 'filter' && value.toLowerCase() !== 'lfs') found.add('attributes-filter');
      if (name === 'diff' && !BUILTIN_DIFF_DRIVERS.has(value.toLowerCase())) found.add('attributes-diff');
      if (name === 'merge' && !BUILTIN_MERGE_DRIVERS.has(value.toLowerCase())) found.add('attributes-merge');
    }
  }
  return [...found].sort();
}

/** Every value of one key, in file order. `subsection` undefined means "the key directly under the section". */
export function gitConfigValues(entries: readonly GitConfigEntry[], section: string, subsection: string | undefined, key: string): string[] {
  return entries.filter((entry) => entry.section === section && entry.subsection === subsection && entry.key === key).map((entry) => entry.value ?? '');
}

/**
 * The remote a network command goes to when it names none: for a push the branch's own push remote, then the
 * repository's default push remote, then the branch's remote; for everything else the branch's remote; and
 * `origin` when nothing is set. `branch` is the checked-out branch, or null on a detached head.
 */
export function defaultRemoteName(entries: readonly GitConfigEntry[], branch: string | null, pushes: boolean): string {
  const last = (values: string[]): string | undefined => values[values.length - 1];
  if (pushes) {
    const own = branch !== null ? last(gitConfigValues(entries, 'branch', branch, 'pushremote')) : undefined;
    if (own !== undefined && own !== '') return own;
    const general = last(gitConfigValues(entries, 'remote', undefined, 'pushdefault'));
    if (general !== undefined && general !== '') return general;
  }
  const tracked = branch !== null ? last(gitConfigValues(entries, 'branch', branch, 'remote')) : undefined;
  return tracked !== undefined && tracked !== '' ? tracked : 'origin';
}

/**
 * The one address a named remote stands for, or null when there is none or more than one (Git would then talk
 * to several places, and a rule is for one).
 */
export function remoteAddress(entries: readonly GitConfigEntry[], name: string, pushes: boolean): string | null {
  const urls = gitConfigValues(entries, 'remote', name, 'url');
  const pushUrls = gitConfigValues(entries, 'remote', name, 'pushurl');
  if (pushes && pushUrls.length > 0) return pushUrls.length === 1 ? (pushUrls[0] as string) : null;
  return urls.length === 1 ? (urls[0] as string) : null;
}

/** The branch a HEAD file names, or null for a detached head or a file that says anything else. */
export function branchOfHead(head: string): string | null {
  const match = /^ref: refs\/heads\/([^\s]+)\s*$/.exec(head);
  return match === null ? null : (match[1] as string);
}
