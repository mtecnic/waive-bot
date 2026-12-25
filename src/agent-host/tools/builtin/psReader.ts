/**
 * Reads a PowerShell line that is made of forms this file knows, and gives null for every other.
 *
 * It is a small grammar and not a copy of PowerShell's. What is written down here is what models write every day:
 * commands with their words, pipelines, values and what is worked out from them, `if`, loops, functions, tables,
 * strings. Anything else is not "probably harmless" but unknown: a method that is not on the list, a type that is
 * not on the list, a quote in the middle of a word, a character that only looks like a blank or a dash. An unknown
 * line is asked about. So a form nobody thought of costs a question, where a reader that knows forms of hiding
 * something would let it pass. A form is added here only together with the comparison with PowerShell itself
 * (test/unit/powershellReading.test.ts), which carries every form of this grammar in every other one.
 *
 * Whatever is read comes out as a list of doings in the order they happen: which command with which words, which
 * name is given a value, which file is written. Labels and rules are the classifier's business.
 *
 * One pass from left to right. Nothing is looked for ahead except the `else` behind a block.
 */

export interface PsWord {
  /** The word without its quotes. Where a part is only known when the line runs, that part as written (`$x`). */
  text: string;
  /** Which stretches of `text` stood in quotes. */
  quotes: [number, number][];
  /** All of it is known here. */
  known: boolean;
  /** Known, and PowerShell does nothing further with it on its way to a program: no pattern, list or escape. */
  exact: boolean;
  /** A block of code in curly brackets. What is in it is on the list by itself. */
  block?: true;
  /** `-Path:value`: how long the name of the parameter is, with its sign. */
  parameter?: number;
}

interface Placed {
  from: number;
  to: number;
  /** Texts in quotes that stand somewhere in it and are no word of a command: what is given to a name, compared, put together. */
  texts: PsWord[];
  /** It calls `.Replace(…)` with something worked out, on what may be a file. That puts another file in its place. */
  replaces: boolean;
}

export type PsDoing = Placed &
  (
    | { kind: 'command'; name: PsWord; call: boolean; args: PsWord[]; writes: PsWord[]; pipeline: number; piped: boolean }
    /** A name is given a value. */
    | { kind: 'assign'; names: string[]; environment: boolean }
    /** Something is worked out or just stands there, and is printed. */
    | { kind: 'value'; literal: boolean; writes: PsWord[] }
    /** `if`, a loop, a function: what is in it is on the list before it. */
    | { kind: 'flow'; word: string }
  );

type Node = (
  | { kind: 'literal'; word: PsWord }
  | { kind: 'variable'; name: string; drive: string }
  /** `$x.a`, `$x[0]`: a place in what a variable holds. */
  | { kind: 'member'; name: string }
  | { kind: 'static'; type: string; name: string }
  | { kind: 'cast'; of: Node }
  | { kind: 'list'; of: Node[] }
  | { kind: 'other' }
) & {
  /** Certain to be a text, and not a file or anything else that has methods of the same names. */
  text?: true;
};

const OTHER: Node = { kind: 'other' };
const TEXT: Node = { kind: 'other', text: true };

class NotKnown extends Error {}

const words = (text: string): ReadonlySet<string> => new Set(text.split(' '));

/** Methods that give a new value and change nothing outside the script, whatever they are called on. The last few change a list or a text the script itself made. */
export const METHODS = words(
  'tostring trim trimstart trimend split replace tolower toupper tolowerinvariant toupperinvariant substring contains startswith endswith indexof lastindexof padleft padright compareto equals ' +
    'gethashcode gettype tochararray adddays addhours addminutes addseconds addmonths addyears tolocaltime touniversaltime toshortdatestring tolongdatestring toshorttimestring subtract containskey ' +
    'containsvalue ismatch match matches getenumerator toarray add addrange append appendline insert',
);
/** What gives back a text, whatever it is called on. */
const TEXT_METHODS = words('tostring trim trimstart trimend tolower toupper tolowerinvariant toupperinvariant substring padleft padright toshortdatestring tolongdatestring toshorttimestring');
/** Types that hold a value and do nothing by being made. */
export const VALUE_TYPES = words(
  'math string char int int32 int64 long double decimal single float bool boolean byte datetime datetimeoffset timespan guid regex version convert array hashtable ordered pscustomobject psobject object void switch short ushort int16 ' +
    'uint uint16 uint32 uint64 ulong sbyte bigint uri collections.arraylist collections.generic.list collections.generic.dictionary collections.generic.hashset text.stringbuilder management.automation.pscustomobject',
);
/** Types whose own functions only work something out. */
export const PLAIN_TYPES = words('math string char int int32 int64 long double decimal single float bool boolean byte datetime datetimeoffset timespan guid regex version convert uri io.path bitconverter');
/** Functions of other types that only look something up, or read a file like `Get-Content` does. */
export const PLAIN_FUNCTIONS = words('environment::getfolderpath environment::getenvironmentvariable io.file::exists io.file::readalltext io.file::readalllines io.directory::exists text.encoding::getencoding');
/** Places a type holds that may be given a value. */
const TYPE_PLACES = words('console::outputencoding console::inputencoding');
/** What steers PowerShell itself: how commands are found, and what they are given unasked. */
const STEERING = words(
  'executioncontext psdefaultparametervalues psnativecommandargumentpassing psnativecommanduseerroractionpreference psmoduleautoloadingpreference pscmdlet psscriptroot pscommandpath psboundparameters psitem myinvocation host home pwd args input this _',
);
/** Words a statement can begin with that are no commands. Those without a form of their own below are not known. */
const KEYWORDS = words(
  'assembly base begin break catch class clean command configuration continue data default define do dynamicparam else elseif end enum exit filter finally for foreach from function hidden if in inlinescript interface module namespace ' +
    'parallel param private process public return sequence static switch throw trap try until using var while workflow',
);

/** The same for what these hold: `$_.Price = 5` changes a row, `$Host.UI…` the window. */
const STEERING_INSIDE = words('psdefaultparametervalues host myinvocation psboundparameters home pwd');

/** Behind a word, a text or a bracket: what ends it. */
const END = /(?=[\s;|)}]|$)/y;
const NUMBER = /(?:0x[\da-f]{1,16}(?=[\s;|)}\],]|$)|(?:\d{1,30}(?:\.\d{1,30})?|\.\d{1,30})(?:e[+-]?\d{1,3})?[ld]?(?:[kmgtp]b)?(?=[\s;|)}\],]|\.\.|[-+*/%][\d$(]|$))/iy;
const VARIABLE = /\$(?:(env|global|script|local|private|using):)?([\p{L}_][\p{L}\p{N}_]*|\?)/iuy;
const BRACED = /\$\{(?:(env):)?([\p{L}_][\p{L}\p{N}_]*(?:\(x86\))?)\}/iuy;
const WORD_OPERATOR = /-(?:[ic]?(?:eq|ne|gt|ge|lt|le|like|notlike|match|notmatch|contains|notcontains|in|notin|replace|split)|join|and|or|xor|band|bor|bxor|shl|shr|f)(?=[\s('"$@[\d])/iy;
const TYPE_OPERATOR = /-(is|isnot|as)(?=[\s[])/iy;
const SIGN = /\.\.|\+(?![+=])|-(?![-=])|[*/%](?!=)|,/y;
const ASSIGN = /[-+*/%]?=(?!=)/y;
const TYPE = /\[([a-z][\w.]*)((?:\[(?:[a-z][\w.]*(?:, ?[a-z][\w.]*)*)?\])?)\]/iy;
/** Behind a type that only stands there: `$x.GetType() -eq [string]`. In front of `-split` or `-join`, which take one value too, a thing of that type would be made of what these give. */
const TYPE_ALONE = /[ \t]*(?:[;|)},\]]|-(?:eq|ne|and|or|xor)[ \t]|\r?\n|$)/iy;
const NAME = /[a-z_][\w.+-]*(?=[\s;|)}{]|$)|7za?(?=\s)|[%?](?=[\s{])|(?:[a-z]:|\.{1,2}|~|\\\\[\w.-]+)?[\\/][\w.\\/~+-]*[\w](?=[\s;|)}]|$)|[a-z_][\w.-]*[\\/][\w.\\/~+-]*[\w](?=[\s;|)}]|$)/iy;
const BARE = /[\p{L}\p{N}_.=+/\\^~%*?][\p{L}\p{N}_.:=+/\\^~@%*?![\]-]*/uy;
const BARE_ON = /[\p{L}\p{N}_.:=+/\\^~@%*?![\]-]+/uy;
/** A word a program is given exactly as it stands. The same shapes as in the second reading (main/approvals/gitCheck.ts). */
const PLAIN_WORD = /^(?:[a-z0-9_.:=+/\\^%][a-z0-9_.:=+/\\^~@%-]*|--(?:[a-z][a-z0-9_.:=+/\\^~@%-]*)?|-[a-z0-9][a-z0-9_=+/\\^~@%-]*)$/i;

const MAX_DEPTH = 40;

/** What the line does, or null when it holds a form that is not known. `home` is what the home folder is called. */
export function readPowershell(line: string, home: string): PsDoing[] | null {
  // Each of these ends a line for PowerShell in some places and not in others.
  if (/\r(?!\n)|[\0\u0085\u2028\u2029]/.test(line)) return null;
  try {
    return new Reader(line, home).all();
  } catch (err) {
    if (err instanceof NotKnown) return null;
    throw err;
  }
}

class Reader {
  private at = 0;
  private depth = 0;
  private pipelines = 0;
  /** Texts read so far that nothing has been told of. */
  private readonly loose: { at: number; word: PsWord }[] = [];
  private replacing = 0;
  private readonly doings: PsDoing[] = [];

  constructor(
    private readonly text: string,
    private readonly home: string,
  ) {}

  all(): PsDoing[] {
    this.statements('');
    return this.doings;
  }

  // ---------------------------------------------------------------- the smallest steps

  private no(): never {
    throw new NotKnown();
  }

  /** What stands here by this pattern, taken; or null, and nothing is taken. */
  private take(pattern: RegExp): RegExpExecArray | null {
    pattern.lastIndex = this.at;
    const found = pattern.exec(this.text);
    if (found !== null) this.at += found[0].length;
    return found;
  }

  private here(pattern: RegExp): boolean {
    pattern.lastIndex = this.at;
    return pattern.test(this.text);
  }

  private is(text: string): boolean {
    return this.text.startsWith(text, this.at);
  }

  private want(text: string): void {
    if (!this.is(text)) this.no();
    this.at += text.length;
  }

  /** What stands in something: one level further in. */
  private inside<T>(read: () => T): T {
    this.depth += 1;
    if (this.depth > MAX_DEPTH) this.no();
    const out = read();
    this.depth -= 1;
    return out;
  }

  /** Blanks, a line that goes on behind a backtick, and comments. With `lines`, line ends too. True when there was something. */
  private blanks(lines = false): boolean {
    const from = this.at;
    for (;;) {
      const free = this.at === 0 || /\s/.test(this.text[this.at - 1] as string);
      if (this.take(/[ \t]+/y) !== null) continue;
      if (lines && this.take(/(?:\r?\n)+/y) !== null) continue;
      if (free && this.take(/`\r?\n/y) !== null) continue;
      // A comment only where a word could begin, and with nothing glued to its end.
      if (free && this.is('<#')) {
        const end = this.text.indexOf('#>', this.at + 2);
        if (end < 0) this.no();
        this.at = end + 2;
        if (!this.here(/\s|$/y)) this.no();
        continue;
      }
      if (free && this.take(/#[^\r\n]*/y) !== null) continue;
      return this.at > from;
    }
  }

  // ---------------------------------------------------------------- statements

  /** Statements up to the sign that closes them, which is left for the caller. */
  private statements(close: '' | ')' | '}'): void {
    const over = (): boolean => (close === '' ? this.at === this.text.length : this.is(close));
    for (;;) {
      while (this.blanks(true) || this.take(/;/y) !== null);
      if (over()) return;
      this.statement();
      this.blanks();
      if (over()) return;
      if (!this.here(/;|\r?\n/y)) this.no();
    }
  }

  private statement(): void {
    const from = this.at;
    const word = this.keyword();
    if (word === null) {
      this.assignmentOrChain(false);
      return;
    }
    this.at += word.length;
    if (/^(?:return|throw|exit|break|continue)$/.test(word)) {
      this.leaving(word);
      return;
    }
    switch (word) {
      case 'if':
        this.condition();
        this.block();
        while (this.follows(/elseif(?![\w-])/iy)) {
          this.condition();
          this.block();
        }
        if (this.follows(/else(?![\w-])/iy)) this.block();
        break;
      case 'while':
        this.condition();
        this.block();
        break;
      case 'do':
        this.block();
        if (!this.follows(/(?:while|until)(?![\w-])/iy)) this.no();
        this.condition();
        break;
      case 'foreach': {
        this.blanks();
        this.want('(');
        this.blanks(true);
        const item = this.take(VARIABLE);
        if (item === null || item[1] !== undefined || STEERING.has((item[2] as string).toLowerCase()) || !this.blanks() || this.take(/in(?=[\s($'"@])/iy) === null) this.no();
        this.blanks(true);
        this.inside(() => this.pipeline(true));
        this.blanks(true);
        this.want(')');
        this.block();
        break;
      }
      case 'for':
        this.blanks();
        this.want('(');
        this.inside(() => {
          for (const end of [';', ';', ')']) {
            this.blanks(true);
            if (!this.is(end)) this.assignmentOrChain(true);
            this.blanks(true);
            this.want(end);
          }
        });
        this.block();
        break;
      case 'switch':
        while (this.blanks() && this.take(/-(?:regex|wildcard|exact|casesensitive)(?=[\s(])/iy) !== null);
        this.condition();
        this.blanks(true);
        this.want('{');
        this.inside(() => {
          for (;;) {
            while (this.blanks(true) || this.take(/;/y) !== null);
            if (this.is('}')) break;
            if (this.is('{')) this.block();
            else if (this.here(/['"]/y)) this.string();
            else if (this.take(/[\w.*?-]+(?=[\s{])/y) === null) this.no();
            this.block();
          }
        });
        this.want('}');
        break;
      case 'try': {
        this.block();
        let handled = false;
        while (this.follows(/catch(?![\w-])/iy)) {
          this.blanks();
          while (this.take(TYPE) !== null) {
            this.blanks();
            if (this.take(/,/y) !== null) this.blanks();
          }
          this.block();
          handled = true;
        }
        if (this.follows(/finally(?![\w-])/iy)) this.block();
        else if (!handled) this.no();
        break;
      }
      case 'function':
        if (!this.blanks() || this.take(/[a-z][\w-]*(?=[\s({])/iy) === null) this.no();
        this.blanks();
        if (this.is('(')) this.parameters();
        this.block();
        break;
      default:
        this.no();
    }
    this.tell({ kind: 'flow', word }, from);
  }

  /** The word that begins a statement here, in small letters, or null when it is a command or a value. */
  private keyword(): string | null {
    const word = /[a-z]+(?![\w.:\\/+-])/iy;
    word.lastIndex = this.at;
    const found = word.exec(this.text)?.[0].toLowerCase();
    return found !== undefined && KEYWORDS.has(found) ? found : null;
  }

  /** Whether this word comes next, also on a line further down. Taken if so; otherwise nothing is. */
  private follows(word: RegExp): boolean {
    const back = this.at;
    this.blanks(true);
    if (this.take(word) !== null) return true;
    this.at = back;
    return false;
  }

  /** `return`, `throw`, `exit` with what they give back, or `break` and `continue`, which take nothing. */
  private leaving(word: string): void {
    const from = this.at - word.length;
    const apart = this.blanks();
    if (this.here(/[;)}]|\r?\n|$/y)) {
      this.tell({ kind: 'flow', word }, from);
      return;
    }
    if (!apart || word === 'break' || word === 'continue') this.no();
    this.pipeline(false);
  }

  /** `( … )` behind `if`, `while` and the like. */
  private condition(): void {
    this.blanks();
    this.bracket();
  }

  /** `( … )` around one pipeline, or a value being given. The value when it is one known text. */
  private bracket(): Node {
    this.want('(');
    return this.inside(() => {
      this.blanks(true);
      const node = this.assignmentOrChain(true);
      this.blanks(true);
      this.want(')');
      return node.kind === 'literal' ? node : node.text === true ? TEXT : OTHER;
    });
  }

  /** `{ … }`, also on the next line. */
  private block(): void {
    this.blanks(true);
    this.want('{');
    this.inside(() => {
      this.blanks(true);
      while (this.take(/\[CmdletBinding\(\)\]/iy) !== null) this.blanks(true);
      if (this.take(/param(?=[\s(])/iy) !== null) {
        this.blanks(true);
        this.parameters();
        this.blanks();
        if (!this.here(/[;}]|\r?\n/y)) {
          // `{ param($x) $x + 1 }`: the first statement may stand on the same line.
          this.statement();
          this.blanks();
          if (!this.here(/[;}]|\r?\n/y)) this.no();
        }
      }
      this.statements('}');
    });
    this.want('}');
  }

  /** `( [string]$Path = '.', [int]$Top )` */
  private parameters(): void {
    this.want('(');
    this.inside(() => {
      this.blanks(true);
      if (this.is(')')) return;
      for (;;) {
        while (this.take(/\[Parameter\((?:[a-z]+(?: ?= ?(?:\$true|\$false|\d+))?(?:, ?)?)*\)\]/iy) !== null) this.blanks(true);
        const type = this.take(TYPE);
        if (type !== null) {
          if (!valueType(type)) this.no();
          this.blanks(true);
        }
        const name = this.take(VARIABLE);
        if (name === null || name[1] !== undefined || STEERING.has((name[2] as string).toLowerCase())) this.no();
        this.blanks(true);
        if (this.take(/=(?!=)/y) !== null) {
          this.blanks(true);
          this.value();
          this.blanks(true);
        }
        if (this.take(/,/y) === null) return;
        this.blanks(true);
      }
    });
    this.want(')');
  }

  /** `$x = …`, or pipelines one after the other. With `quiet`, a value that only stands there is not told. The value where it is just one. */
  private assignmentOrChain(quiet: boolean): Node {
    const from = this.at;
    if (!this.beginsValue()) {
      this.pipeline(quiet);
      this.chained(quiet);
      return OTHER;
    }
    const node = this.expression();
    this.blanks();
    if (this.here(ASSIGN)) {
      const target = this.target(node);
      this.take(ASSIGN);
      this.blanks(true);
      const word = this.keyword();
      if (word === null) this.inside(() => this.assignmentOrChain(true));
      else if (/^(?:if|switch|foreach|for|while|do|try)$/.test(word)) this.inside(() => this.statement());
      else this.no();
      this.tell({ kind: 'assign', ...target }, from, target.environment);
      return OTHER;
    }
    const more = this.behindValue(node, from, quiet);
    const chained = this.chained(quiet);
    return more || chained ? OTHER : node;
  }

  /** `&& …` and `|| …`. True when there was one. */
  private chained(quiet: boolean): boolean {
    let some = false;
    for (;;) {
      this.blanks();
      if (this.take(/&&|\|\|/y) === null) return some;
      some = true;
      this.blanks(true);
      // `a || throw 'x'`: a word like that is the name of a program there.
      if (this.keyword() !== null) this.no();
      this.pipeline(quiet);
    }
  }

  /** What may be given a value. */
  private target(node: Node): { names: string[]; environment: boolean } {
    const all = node.kind === 'list' ? node.of : [node];
    let environment = false;
    const names = all.map((one) => {
      const inner = one.kind === 'cast' ? one.of : one;
      if (inner.kind === 'static' && TYPE_PLACES.has(`${inner.type}::${inner.name}`)) return `[${inner.type}]::${inner.name}`;
      if (inner.kind === 'member' && all.length === 1 && one === inner && !STEERING_INSIDE.has(inner.name)) return `$${inner.name}`;
      if (inner.kind !== 'variable' || inner.drive === 'using' || inner.name === '?' || (inner.drive !== 'env' && STEERING.has(inner.name))) this.no();
      if (inner.drive === 'env') environment = true;
      return inner.drive === 'env' ? `$env:${inner.name}` : `$${inner.name}`;
    });
    return { names, environment };
  }

  // ---------------------------------------------------------------- pipelines

  private pipeline(quiet: boolean): void {
    if (this.beginsValue()) {
      const from = this.at;
      this.behindValue(this.expression(), from, quiet);
      return;
    }
    this.pipelines += 1;
    const id = this.pipelines;
    this.command(id, false);
    this.piped(id);
  }

  /** What may follow a value: a file it is written to, and commands behind a `|`. True when there was something. */
  private behindValue(node: Node, from: number, quiet: boolean): boolean {
    const writes: PsWord[] = [];
    for (;;) {
      this.blanks();
      // With a blank before it: a number is a value here, and `2>` behind one without a blank is not the same.
      if (!/\s/.test(this.text[this.at - 1] as string) || !this.here(/[1-6*]?>/y)) break;
      this.redirection(writes);
    }
    if (!quiet || writes.length > 0) this.tell({ kind: 'value', literal: node.kind === 'literal', writes }, from, writes.length > 0);
    this.pipelines += 1;
    return this.piped(this.pipelines) || writes.length > 0;
  }

  private piped(id: number): boolean {
    let some = false;
    for (;;) {
      this.blanks();
      if (!this.is('|') || this.is('||')) return some;
      some = true;
      this.at += 1;
      this.blanks(true);
      if (this.beginsValue()) this.no();
      this.command(id, true);
    }
  }

  private redirection(writes: PsWord[]): void {
    if (this.take(/[2-6*]>&1(?=[\s;|)}]|$)/y) !== null) return;
    if (this.take(/[1-6*]?>>?(?![>&])/y) === null) this.no();
    this.blanks();
    writes.push(this.item());
    if (!this.here(END)) this.no();
  }

  private command(pipeline: number, piped: boolean): void {
    const from = this.at;
    const call = this.take(/&(?!&)/y) !== null;
    if (call) this.blanks();
    if (call && this.is('{')) {
      this.block();
      this.blanks();
      if (!this.here(/[;|)}]|\r?\n|$/y)) this.no();
      this.tell({ kind: 'flow', word: 'block' }, from, true);
      return;
    }
    let name: PsWord;
    if (call && this.here(/['"]/y)) {
      name = this.stringWord();
      if (!name.known || !name.exact || name.text === '' || !this.here(END)) this.no();
    } else {
      const bare = this.take(NAME)?.[0];
      // Behind a `|` a `foreach` is another name for `ForEach-Object`. At the beginning of a statement it never gets here.
      if (bare === undefined || (KEYWORDS.has(bare.toLowerCase()) && !(piped && bare.toLowerCase() === 'foreach'))) this.no();
      name = plain(bare);
    }
    const args: PsWord[] = [];
    const writes: PsWord[] = [];
    for (;;) {
      const apart = this.blanks();
      if (this.here(/[;|)}]|\r?\n|&&|$/y)) break;
      // `%{ … }`
      if (!apart && !this.is('{')) this.no();
      if (this.here(/[1-6*]?>/y)) this.redirection(writes);
      else args.push(this.argument());
    }
    this.tell({ kind: 'command', name, call, args, writes, pipeline, piped }, from, true);
  }

  // ---------------------------------------------------------------- the words of a command

  private argument(): PsWord {
    // `@name`: the words are in a table or a list.
    const splat = this.take(/@[a-z_]\w*(?=[\s;|)}]|$)/iy)?.[0];
    if (splat !== undefined) return { text: splat, quotes: [], known: false, exact: false };
    const word = this.is('-') ? this.parameter() : this.list();
    if (!this.here(END)) this.no();
    return word;
  }

  /** A word that begins with a `-`. */
  private parameter(): PsWord {
    // `-Path:value`. PowerShell takes the two for one word, or for two, by what the command is.
    const named = this.take(/-[a-z_?][\w?]*:(?=[^\s;|)}])/iy)?.[0];
    if (named !== undefined) {
      const value = this.list();
      const by = named.length;
      return { text: named + value.text, quotes: value.quotes.map(([from, to]) => [from + by, to + by]), known: value.known, exact: false, parameter: by - 1 };
    }
    const number = this.take(/-\d+(?:\.\d+)?(?=[\s;|)}]|$)/y)?.[0];
    if (number !== undefined) return { ...plain(number), exact: true };
    const bare = this.take(/--?(?:[a-z][a-z0-9_=+/\\^~@%-]*)?|--[a-z][a-z0-9_.:=+/\\^~@%-]*/iy)?.[0];
    if (bare === undefined) this.no();
    // The rest of a long option may hold dots and colons, and its value may stand in quotes or be worked out.
    const more = bare.startsWith('--') && bare.length > 2 ? (this.take(/[a-z0-9_.:=+/\\^~@%-]+/iy)?.[0] ?? '') : '';
    const whole = bare + more;
    if (whole === '--%') this.no();
    return whole.startsWith('--') && whole.includes('=') && !this.here(END) ? this.glued(whole) : plain(whole);
  }

  /** `a, b, 'c'`: one word for a command of PowerShell's, whatever is in it. */
  private list(): PsWord {
    let word = this.item();
    for (;;) {
      const back = this.at;
      this.blanks();
      if (this.take(/,/y) === null) {
        this.at = back;
        return word;
      }
      this.blanks(true);
      const next = this.item();
      const by = word.text.length + 1;
      word = { text: `${word.text},${next.text}`, quotes: [...word.quotes, ...next.quotes.map(([from, to]): [number, number] => [from + by, to + by])], known: word.known && next.known, exact: false };
    }
  }

  private item(): PsWord {
    if (this.is('{')) {
      this.block();
      return { text: '{ }', quotes: [], known: false, exact: false, block: true };
    }
    if (this.is('$') && !this.is('$(')) {
      const back = this.at;
      const told = this.doings.length;
      const node = this.variable();
      if (this.here(/[\s;|)},]|$/y)) {
        const [text, known] = this.told(node);
        return { text, quotes: [], known, exact: false };
      }
      this.behind(node);
      if (this.here(/[\s;|)},]|$/y)) return { text: this.text.slice(back, this.at), quotes: [], known: false, exact: false };
      // `$x\a.txt`, `$x-$y`: a word with something in it that is worked out.
      this.at = back;
      this.doings.length = told;
      return this.glued('');
    }
    if (this.here(/@?['"]/y)) {
      const word = this.stringWord();
      return this.here(/[\s;|)},]|$/y) ? word : this.no();
    }
    if (this.here(/[($@]/y)) {
      const node = this.behind(this.primary());
      if (node.kind === 'literal') return { ...node.word, exact: false };
      return { text: '( )', quotes: [], known: false, exact: false };
    }
    const bare = this.take(BARE)?.[0];
    if (bare === undefined || this.here(/[({]/y)) this.no();
    return this.here(/[\s;|)},]|$/y) ? plain(bare) : this.glued(bare);
  }

  /** What stands behind `before` in the same word: a value in quotes behind a `=`, or variables with plain letters between them. */
  private glued(before: string): PsWord {
    if (/[=:]$/.test(before) && this.here(/['"]/y)) {
      const value = this.stringWord();
      const by = before.length;
      return { text: before + value.text, quotes: [[by, by + value.text.length]], known: value.known, exact: value.exact && /^--[a-z][a-z-]*=(?:[a-z]+:)?$/i.test(before) };
    }
    // A dot alone is a word of its own there.
    if (before === '.') this.no();
    let text = before;
    let known = true;
    for (;;) {
      if (this.is('$(')) {
        this.primary();
        text += '$( )';
        known = false;
      } else if (this.is('$')) {
        const [name, sure] = this.told(this.variable());
        text += name;
        known &&= sure;
        // In front of a word, a variable takes `.name` and `[0]` for itself, and other signs begin a new word.
        if (this.is(':') || (text === name && !this.here(/[\\/]|-[\w$]/y))) this.no();
      } else {
        const bare = this.take(BARE_ON)?.[0];
        if (bare === undefined) break;
        text += bare;
      }
    }
    if (!this.here(/[\s;|)},]|$/y)) this.no();
    return { text, quotes: [], known, exact: false };
  }

  /** What a variable is in a text: the home folder, which is known, or its own name. */
  private told(node: Node): [string, boolean] {
    if (node.kind !== 'variable') this.no();
    const name = node.drive === 'env' ? `env:${node.name}` : node.name;
    return name === 'home' || name === 'env:userprofile' || name === 'env:home' ? [this.home, true] : [`$${name}`, false];
  }

  // ---------------------------------------------------------------- values

  /** Whether what stands here is a value, and not the name of a command. */
  private beginsValue(): boolean {
    return this.here(/[$'"([{!,]|@[({'"]|\+\+\$|--\$|[-+][\d$(]|-(?:not|bnot|join|[ic]?split)(?=[\s(])/iy) || this.here(NUMBER);
  }

  private expression(): Node {
    let node = this.operand();
    // The list being made here. One that stands in brackets is a single thing in it.
    let list: (Node & { kind: 'list' }) | null = null;
    for (;;) {
      const back = this.at;
      this.blanks();
      const typed = this.take(TYPE_OPERATOR)?.[1];
      if (typed !== undefined) {
        this.blanks(true);
        const type = this.take(TYPE);
        // Asking for a type makes nothing. `-as` does.
        if (type === null || (typed.toLowerCase() === 'as' && !valueType(type)) || !this.here(TYPE_ALONE)) this.no();
        node = OTHER;
        continue;
      }
      const operator = this.take(WORD_OPERATOR)?.[0];
      if (operator !== undefined) {
        this.blanks(true);
        this.operand();
        node = /^-(?:join|f)$/i.test(operator) ? TEXT : OTHER;
        continue;
      }
      if (this.here(ASSIGN)) {
        this.at = back;
        return node;
      }
      const sign = this.take(SIGN)?.[0];
      if (sign === undefined) {
        this.at = back;
        return node;
      }
      this.blanks(true);
      const next = this.operand();
      if (sign !== ',') node = OTHER;
      else if (node === list) list.of.push(next);
      else node = list = { kind: 'list', of: [node, next] };
    }
  }

  /** One value in a parameter: `$x = 'a'`. The comma behind it belongs to the list of parameters. */
  private value(): void {
    this.operand();
  }

  private operand(): Node {
    if (this.take(/!|-(?:not|bnot|join|[ic]?split)(?=[\s($'"@[])/iy) !== null) {
      this.blanks();
      // `!1/x` is the name of a program.
      if (this.here(/[\d.]/y)) this.no();
      this.inside(() => this.operand());
      return OTHER;
    }
    if (this.take(/\+\+|--/y) !== null) {
      const node = this.variable();
      if (node.kind !== 'variable' || node.drive !== '') this.no();
      return OTHER;
    }
    if (this.take(/[-+](?=[\d$(])|,/y) !== null) {
      this.blanks();
      this.inside(() => this.operand());
      return OTHER;
    }
    const type = this.take(TYPE);
    if (type !== null) {
      const name = typeName(type);
      if (this.take(/::/y) !== null) {
        const member = this.take(/[a-z_]\w*/iy)?.[0].toLowerCase();
        if (member === undefined) this.no();
        if (!this.is('(')) return this.behind({ kind: 'static', type: name, name: member });
        // One of these writes a file, and the other is how a command is hidden.
        const works = member === 'new' ? valueType(type) : PLAIN_TYPES.has(name) && type[2] === '' && member !== 'gettempfilename' && member !== 'frombase64string';
        if (!works && !PLAIN_FUNCTIONS.has(`${name}::${member}`)) this.no();
        this.handed();
        return this.behind(OTHER);
      }
      if (this.here(TYPE_ALONE)) return OTHER;
      if (!valueType(type)) this.no();
      this.blanks();
      return { kind: 'cast', of: this.inside(() => this.operand()), ...(name === 'string' && type[2] === '' ? { text: true as const } : {}) };
    }
    return this.behind(this.primary());
  }

  private primary(): Node {
    if (this.is('$(') || this.is('@(')) {
      this.at += 2;
      this.inside(() => this.statements(')'));
      this.want(')');
      return OTHER;
    }
    if (this.is('$')) return this.variable();
    if (this.here(/@?['"]/y)) return { kind: 'literal', word: this.string() };
    if (this.is('@{')) return this.table();
    if (this.is('(')) return this.bracket();
    if (this.is('{')) {
      this.block();
      return OTHER;
    }
    const number = this.take(NUMBER)?.[0];
    if (number === undefined) this.no();
    return { kind: 'literal', word: { text: number, quotes: [], known: true, exact: false } };
  }

  /** What may stand right behind a value: a member of it, a place in it, a call of a method on the list. */
  private behind(before: Node): Node {
    let node = before;
    for (;;) {
      if (this.is('..')) return node;
      const root = node.kind === 'variable' && node.drive !== 'env' ? node.name : node.kind === 'member' ? node.name : null;
      if (this.is('.')) {
        const name = this.take(/\.([a-z_]\w*)/iy)?.[1]?.toLowerCase();
        if (name !== undefined && this.is('(')) {
          if (name === 'where' || name === 'foreach') this.handedBlock();
          else if (METHODS.has(name)) {
            const known = this.handed();
            if (name === 'replace' && node.kind !== 'literal' && node.text !== true && !known) this.replacing += 1;
          } else this.no();
          node = TEXT_METHODS.has(name) || (name === 'replace' && (node.kind === 'literal' || node.text === true)) ? TEXT : OTHER;
          continue;
        }
        // `$row.$column`
        if (name === undefined && (this.take(/\.\$[a-z_]\w*/iy) === null || this.is('(') || this.is(':'))) this.no();
        node = root === null ? OTHER : { kind: 'member', name: root };
        continue;
      }
      if (this.is('[')) {
        this.at += 1;
        this.inside(() => {
          this.blanks(true);
          this.expression();
          this.blanks(true);
        });
        this.want(']');
        node = root === null ? OTHER : { kind: 'member', name: root };
        continue;
      }
      if (node.kind === 'variable' && node.drive === '' && this.take(/(?:\+\+|--)(?=[\s;|)}]|$)/y) !== null) return OTHER;
      if (this.is('(') || this.is(':')) this.no();
      return node;
    }
  }

  /** `( … )` behind the name of a method: values only. True when all of them are fixed texts or numbers. */
  private handed(): boolean {
    this.want('(');
    const known = this.inside(() => {
      this.blanks(true);
      if (this.is(')')) return true;
      const node = this.expression();
      this.blanks(true);
      return (node.kind === 'list' ? node.of : [node]).every((one) => one.kind === 'literal' && one.word.known);
    });
    this.want(')');
    return known;
  }

  /** `.Where({ … })`: with anything but a block it can call a method by its name. */
  private handedBlock(): void {
    this.want('(');
    this.blanks(true);
    this.block();
    this.blanks(true);
    this.want(')');
  }

  private variable(): Node {
    const found = this.take(VARIABLE) ?? this.take(BRACED);
    if (found === null) this.no();
    const [name, drive] = [(found[2] as string).toLowerCase(), (found[1] ?? '').toLowerCase()];
    if (name === 'executioncontext' || name === 'pscmdlet' || name === 'psdefaultparametervalues') this.no();
    return { kind: 'variable', name, drive: drive === 'env' || drive === 'using' ? drive : '' };
  }

  private table(): Node {
    this.want('@{');
    this.inside(() => {
      for (;;) {
        while (this.blanks(true) || this.take(/;/y) !== null);
        if (this.is('}')) return;
        if (this.here(/['"]/y)) {
          if (!this.string().known) this.no();
        } else if (this.take(/[\p{L}_][\p{L}\p{N}_-]*|\d+/uy) === null) this.no();
        this.blanks();
        if (this.take(/=(?!=)/y) === null) this.no();
        this.blanks(true);
        if (this.keyword() !== null) this.no();
        this.pipeline(true);
        this.blanks();
        if (!this.here(/[;}]|\r?\n/y)) this.no();
      }
    });
    this.want('}');
    return OTHER;
  }

  // ---------------------------------------------------------------- texts

  /** A text in quotes, or one over several lines (`@' … '@`). */
  private string(): PsWord {
    const at = this.at;
    const word = this.quoted();
    this.loose.push({ at, word });
    return word;
  }

  /** The same where it is a word of a command, or a part of one. */
  private stringWord(): PsWord {
    const word = this.string();
    this.loose.pop();
    return word;
  }

  private quoted(): PsWord {
    if (this.is('@')) return this.longString();
    if (this.is("'")) {
      this.at += 1;
      let text = '';
      for (;;) {
        // Curly quotes end such a text too.
        text += (this.take(/[^'\u2018-\u201b]*/y) as RegExpExecArray)[0];
        this.want("'");
        if (!this.is("'")) break;
        this.at += 1;
        text += "'";
      }
      return { text, quotes: [[0, text.length]], known: true, exact: true };
    }
    this.want('"');
    const word = this.worked(/[^"$`\u201c-\u201e]+/y, () => {
      if (!this.is('"')) return null;
      this.at += 1;
      if (!this.is('"')) return true;
      this.at += 1;
      return false;
    });
    return { ...word, quotes: [[0, word.text.length]] };
  }

  /** The inside of a text in which variables count. `ends` looks at a sign the pattern does not take: true at the end, false for one that stands for itself, null for one it does not know. */
  private worked(letters: RegExp, ends: () => boolean | null): PsWord {
    let text = '';
    let known = true;
    let exact = true;
    for (;;) {
      const found = this.take(letters);
      if (found !== null) {
        text += found[0];
        continue;
      }
      if (this.is('$(')) {
        this.primary();
        text += '$( )';
        known = false;
        exact = false;
        continue;
      }
      if (this.here(VARIABLE) || this.here(BRACED)) {
        const [name, sure] = this.told(this.variable());
        // `$x:y` is something else, and `$x:` an error.
        if (this.is(':')) this.no();
        text += name;
        known &&= sure;
        exact = false;
        continue;
      }
      const digits = this.take(/\$\d+/y)?.[0];
      if (digits !== undefined) {
        // `"costs $5"`: to PowerShell a variable called 5.
        text += digits;
        known = false;
        exact = false;
        continue;
      }
      if (this.take(/\$(?=[\s"'.,;)!%&/\\-])/y) !== null) {
        text += '$';
        exact = false;
        continue;
      }
      const escaped = this.take(/`([^\r\n])/uy)?.[1];
      if (escaped !== undefined) {
        // `u{41}` in a newer PowerShell.
        if (escaped === 'u' && this.is('{')) this.no();
        text += ({ n: '\n', r: '\r', t: '\t', 0: '\0', a: '\u0007', b: '\b', f: '\f', v: '\v', e: '\u001b' } as Record<string, string>)[escaped] ?? escaped;
        exact = false;
        continue;
      }
      const end = ends();
      if (end === null) this.no();
      if (end) return { text, quotes: [], known, exact };
      text += '"';
      exact = false;
    }
  }

  private longString(): PsWord {
    const quote = this.take(/@(['"])[ \t]*(?=\r?\n)/y)?.[1];
    if (quote === undefined) this.no();
    if (quote === "'") {
      const from = this.at;
      const end = /\r?\n(['\u2018-\u201b])@/g;
      end.lastIndex = from;
      const found = end.exec(this.text);
      if (found === null || found[1] !== "'") this.no();
      this.at = found.index + found[0].length;
      const text = this.text.slice(from, found.index).replace(/^\r?\n/, '');
      return { text, quotes: [[0, text.length]], known: true, exact: false };
    }
    const word = this.worked(/[^\r\n$`]+|\r?\n(?!["\u201c-\u201e]@)/y, () => (this.take(/\r?\n"@/y) !== null ? true : null));
    const text = word.text.replace(/^\r?\n/, '');
    return { text, quotes: [[0, text.length]], known: word.known, exact: false };
  }

  // ----------------------------------------------------------------

  private tell(what: { kind: 'command'; name: PsWord; call: boolean; args: PsWord[]; writes: PsWord[]; pipeline: number; piped: boolean } | { kind: 'assign'; names: string[]; environment: boolean } | { kind: 'value'; literal: boolean; writes: PsWord[] } | { kind: 'flow'; word: string }, from: number, always = false): void {
    // Inside something else only what acts is told: a command, a file that is written, the environment.
    if (!always && this.depth > 0) return;
    // Those of a command inside have been taken by it.
    const texts = this.loose.filter((text) => text.at >= from);
    this.loose.splice(this.loose.length - texts.length);
    this.doings.push({ ...what, from, to: this.at, texts: texts.map((text) => text.word), replaces: this.replacing > 0 });
    this.replacing = 0;
  }
}

/** A type's name as it is written in the lists above. */
function typeName(found: RegExpExecArray): string {
  return (found[1] as string).toLowerCase().replace(/^system\./, '');
}

/** Whether making a thing of this type does nothing else. `List[string]`: the type, and what it is a list of. */
function valueType(found: RegExpExecArray): boolean {
  const inner = (found[2] as string).slice(1, -1);
  return VALUE_TYPES.has(typeName(found)) && (inner === '' || inner.split(',').every((name) => VALUE_TYPES.has(name.trim().toLowerCase().replace(/^system\./, ''))));
}

function plain(text: string): PsWord {
  return { text, quotes: [], known: true, exact: PLAIN_WORD.test(text) };
}
