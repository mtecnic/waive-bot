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
    /** `if`, a loop, a function: what is in it is on the list before it. `defines`: the name of the function. */
    | { kind: 'flow'; word: string; defines?: string }
  );

type Node = (
  | { kind: 'literal'; word: PsWord }
  | { kind: 'variable'; name: string; drive: string }
  /** `$x.a`, `$x[0]`: a place in what a variable holds, and how many steps in. `index`: the last step is in square brackets. */
  | { kind: 'member'; name: string; steps: number; index: boolean }
  | { kind: 'static'; type: string; name: string }
  | { kind: 'cast'; of: Node }
  | { kind: 'list'; of: Node[] }
  | { kind: 'other' }
) & {
  /** Certain to be a text, and not a file or anything else that has methods of the same names. */
  text?: true;
  /** Made by this line: a table, a list, or rows read from a file. */
  made?: Made;
};
/** `rows` are what `Import-Csv` and `ConvertFrom-Json` give: fresh ones, with nothing in them but texts, numbers and more of the same. */
type Made = 'table' | 'list' | 'rows';
/** Where the rows that go through a pipe or a loop come from: straight from one of these commands, from a variable of this name, or from anywhere (null). */
type Rows = { from: string } | true | null;
/** What a pipeline gives: rows, or a new thing of a type that holds values (`New-Object System.Collections.ArrayList`). */
type Gives = Rows | 'new';
/** What a variable is given somewhere in the line. */
type Given = Made | { row: Rows } | null;

const OTHER: Node = { kind: 'other' };
const TEXT: Node = { kind: 'other', text: true };
const LIST: Node = { kind: 'other', made: 'list' };
const ROWS: Node = { kind: 'other', made: 'rows' };

class NotKnown extends Error {}

const words = (text: string): ReadonlySet<string> => new Set(text.split(' '));

/** Commands that give fresh rows, and those that hand on the ones they get. */
const GIVES_ROWS = words('import-csv ipcsv convertfrom-csv convertfrom-json');
const PASSES_ROWS = words('where-object where ? sort-object sort');

/** Methods that give a new value and change nothing outside the script, whatever they are called on. The last few change a list or a text the script itself made. */
export const METHODS = words(
  'tostring trim trimstart trimend split replace tolower toupper tolowerinvariant toupperinvariant substring contains startswith endswith indexof lastindexof padleft padright compareto equals ' +
    'gethashcode gettype tochararray adddays addhours addminutes addseconds addmonths addyears tolocaltime touniversaltime toshortdatestring tolongdatestring toshorttimestring subtract containskey ' +
    'containsvalue ismatch match matches getenumerator toarray add addrange append appendline insert',
);
/** Those that change what they are called on. */
const FILLS = words('add addrange append appendline insert');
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
/** Variables that hold a folder of Windows or of the owner's. */
const WINDOWS_FOLDERS = words('userprofile home appdata localappdata programdata allusersprofile programfiles programfiles(x86) programw6432 commonprogramfiles systemroot windir systemdrive homedrive homepath public temp tmp onedrive onedriveconsumer onedrivecommercial');
const OWN_FOLDERS = words('home pshome profile');
/** Places a type holds that may be given a value. */
const TYPE_PLACES = words('console::outputencoding console::inputencoding');
/** What steers PowerShell itself: how commands are found, and what they are given unasked. */
export const STEERING = words(
  'executioncontext psdefaultparametervalues psnativecommandargumentpassing psnativecommanduseerroractionpreference psmoduleautoloadingpreference pscmdlet psscriptroot pscommandpath psboundparameters psitem myinvocation host home pwd args input this _',
);
/** Variables PowerShell has by itself. Giving some of them a value fails, and what they hold stays. */
const BUILT_IN = words(
  'confirmpreference debugpreference enabledexperimentalfeatures error erroractionpreference errorview event eventargs eventsubscriber false foreach formatenumerationlimit informationpreference iscoreclr islinux ismacos iswindows lastexitcode ' +
    'matches maximumhistorycount nestedpromptlevel null outputencoding pid profile progresspreference psculture psedition psemailserver pshome pssessionapplicationname pssessionconfigurationname pssessionoption psstyle psuiculture ' +
    'psversiontable sender shellid sourceargs sourceeventargs stacktrace switch true verbosepreference warningpreference whatifpreference',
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
/** A `?` belongs to the name: `"$HOME?\\x"` is not in the home folder. */
const VARIABLE = /\$(?:(env|global|script|local|private|using):)?([\p{L}_][\p{L}\p{N}_?]*|\?)/iuy;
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
/**
 * `--%`, which tells PowerShell to hand a program everything behind it split anew and with `%NAMES%` filled in. It
 * goes by the value and not by how it is written: `'--%'` does it, and so does a variable, a table or a list that
 * holds it. So a text that is this word, or has it between blanks (`.Split(' ')`), makes a line unknown wherever it stands.
 */
const STOPS_READING = /(?:^|\s)--%(?:\s|$)/;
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
  /** For every variable, what it is given anywhere in the line. */
  private readonly given = new Map<string, Given[]>();
  /** Every property that is given a value: of which variable, how far in, and whether the value is written down. */
  private readonly placed: { name: string; row: Rows; steps: number; index: boolean; plain: boolean }[] = [];
  /** What `$_` is here, as far as it is a row. */
  private row: Rows = null;
  /** What was asked at the end: once for each name, however often it stands in the line. */
  private readonly answers = new Map<string, boolean>();
  private mentioned: ReadonlySet<string> | null = null;

  constructor(
    private readonly text: string,
    private readonly home: string,
  ) {}

  all(): PsDoing[] {
    this.statements('');
    // Letters that are an `s`, an `i` or a `k` to PowerShell where a name is concerned.
    if (this.placed.length > 0 && (/[\u017f\u0130\u0131\u212a]/.test(this.text) || !this.placed.every((one) => this.ownThing(one)))) this.no();
    return this.doings;
  }

  /**
   * Whether a property that is given a value belongs to something this line made. On anything else it can reach what
   * PowerShell itself works with (`$command.Module.SessionState…`, `$drive.CurrentLocation`), or change a file.
   *
   * Asked at the end, because a loop comes back to where a variable was given something else further down.
   */
  private ownThing(one: { name: string; row: Rows; steps: number }): boolean {
    // Only for `$_` does it matter which rows go through here. A variable has what it is given somewhere in the line.
    const row = one.name !== '_' ? '' : one.row === null || one.row === true ? String(one.row) : `of ${one.row.from}`;
    return this.once(`own ${one.name} ${one.steps === 1 ? 'one' : 'more'} ${row}`, () => {
      if (one.name === '_') return one.steps === 1 && this.rows(one.row) && !this.namedInACommand('_') && !this.namedInACommand('psitem');
      if (STEERING.has(one.name) || BUILT_IN.has(one.name)) return false;
      if (one.steps === 1) return this.every(one.name, (given) => typeof given === 'string' || (given !== null && this.rows(given.row)));
      return this.pure(one.name) && this.once('plain', () => this.placed.every((put) => put.plain) && !this.doings.some((doing) => doing.kind === 'command' && doing.name.text.toLowerCase() === 'add-member'));
    });
  }

  private once(question: string, answer: () => boolean): boolean {
    const known = this.answers.get(question);
    if (known !== undefined) return known;
    const now = answer();
    this.answers.set(question, now);
    return now;
  }

  /** Whether this holds for everything a variable is given in the line, and no command may give it something else. */
  private every(name: string, right: (given: Given) => boolean): boolean {
    const all = this.given.get(name) ?? [];
    return all.length > 0 && all.every(right) && !this.namedInACommand(name);
  }

  private pure(name: string): boolean {
    return this.once(`pure ${name}`, () => this.every(name, (given) => given === 'rows'));
  }

  private rows(from: Rows): boolean {
    if (from === null || !(from === true || this.pure(from.from))) return false;
    // A list stays what it is as long as nothing is put at a place in it. A table is no list, whatever is put in it.
    return this.once('places', () => this.placed.every((put) => !put.index || this.once(`table ${put.name}`, () => this.every(put.name, (given) => given === 'table'))));
  }

  /** `-OutVariable x`, `Set-Variable x`: a command that may give this variable something. */
  private namedInACommand(name: string): boolean {
    this.mentioned ??= new Set(this.doings.flatMap((doing) => (doing.kind === 'command' ? doing.args.flatMap((word) => word.text.toLowerCase().split(/[,:+]/)) : [])));
    return this.mentioned.has(name);
  }

  private gives(name: string, what: Given): void {
    const all = this.given.get(name);
    if (all === undefined) this.given.set(name, [what]);
    else all.push(what);
  }

  /** Reads something in which `$_` is this. */
  private withRow<T>(row: Rows, read: () => T): T {
    const before = this.row;
    this.row = row;
    const out = read();
    this.row = before;
    return out;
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
        const rows = this.inside(() => this.pipeline(true));
        this.gives((item[2] as string).toLowerCase(), { row: rows === 'new' ? null : rows });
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
        this.inside(() =>
          this.withRow(null, () => {
            for (;;) {
              while (this.blanks(true) || this.take(/;/y) !== null);
              if (this.is('}')) break;
              if (this.is('{')) this.block();
              else if (this.here(/['"]/y)) this.string();
              else if (this.take(/[\w.*?-]+(?=[\s{])/y) === null) this.no();
              this.block();
            }
          }),
        );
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
          this.withRow(null, () => this.block());
          handled = true;
        }
        if (this.follows(/finally(?![\w-])/iy)) this.block();
        else if (!handled) this.no();
        break;
      }
      case 'function': {
        const defines = this.blanks() ? this.take(/[a-z][\w-]*(?=[\s({])/iy)?.[0].toLowerCase() : undefined;
        if (defines === undefined) this.no();
        this.blanks();
        this.withRow(null, () => {
          if (this.is('(')) this.parameters();
          this.block();
        });
        this.tell({ kind: 'flow', word, defines }, from, true);
        return;
      }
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
      return node.kind === 'literal' ? node : node.text === true ? TEXT : { kind: 'other', ...(node.made !== undefined ? { made: node.made } : {}) };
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
        while (this.take(/\[Parameter\((?:[a-z]+(?: ?= ?(?:\$true|\$false|\d+))?(?:, ?[a-z]+(?: ?= ?(?:\$true|\$false|\d+))?)*)?\)\]/iy) !== null) this.blanks(true);
        const type = this.take(TYPE);
        if (type !== null) {
          if (!valueType(type)) this.no();
          this.blanks(true);
        }
        const name = this.take(VARIABLE);
        if (name === null || name[1] !== undefined || STEERING.has((name[2] as string).toLowerCase())) this.no();
        this.gives((name[2] as string).toLowerCase(), null);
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
      const gives = this.pipeline(quiet);
      if (this.chained(quiet)) return OTHER;
      return gives === 'new' ? { kind: 'other', made: 'table' } : gives === true ? ROWS : OTHER;
    }
    const node = this.expression();
    this.blanks();
    if (this.here(ASSIGN)) {
      const target = this.target(node);
      const adds = (this.take(ASSIGN) as RegExpExecArray)[0] !== '=';
      this.blanks(true);
      const word = this.keyword();
      let value = OTHER;
      if (word === null) value = this.inside(() => this.assignmentOrChain(true));
      else if (/^(?:if|switch|foreach|for|while|do|try)$/.test(word)) this.inside(() => this.statement());
      else this.no();
      this.gave(node, value, adds);
      this.tell({ kind: 'assign', ...target }, from, target.environment);
      return OTHER;
    }
    const through = this.behindValue(node, from, quiet);
    const chained = this.chained(quiet);
    return chained || (through !== undefined && through !== true) ? OTHER : through === undefined ? node : ROWS;
  }

  /** Keeps what a variable, or a place in one, is given. */
  private gave(node: Node, value: Node, adds: boolean): void {
    if (node.kind === 'member') {
      const plain = value.kind === 'literal' || value.text === true;
      this.placed.push({ name: node.name === 'psitem' ? '_' : node.name, row: this.row, steps: node.steps, index: node.index, plain });
      return;
    }
    const inner = node.kind === 'cast' ? node.of : node;
    if (inner.kind === 'variable') {
      // `$x += …` on a variable that was nothing before gives it the thing itself.
      if (inner.drive !== 'env') this.gives(inner.name, value.kind === 'literal' || value.text === true ? 'table' : adds && value.made !== 'table' ? null : (value.made ?? null));
    } else if (node.kind === 'list') for (const one of node.of) this.gave(one.kind === 'cast' ? one.of : one, OTHER, false);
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

  private pipeline(quiet: boolean): Gives {
    if (this.beginsValue()) {
      const from = this.at;
      const node = this.expression();
      const through = this.behindValue(node, from, quiet);
      return through === undefined ? rowsOf(node) : through;
    }
    this.pipelines += 1;
    const id = this.pipelines;
    const gives = this.command(id, false, null);
    const through = this.piped(id, gives === 'new' ? null : gives);
    return through === undefined ? gives : through;
  }

  /** What may follow a value: a file it is written to, and commands behind a `|`. What comes out of these, and undefined when nothing followed. */
  private behindValue(node: Node, from: number, quiet: boolean): Rows | undefined {
    const writes: PsWord[] = [];
    for (;;) {
      this.blanks();
      // With a blank before it: a number is a value here, and `2>` behind one without a blank is not the same.
      if (!/\s/.test(this.text[this.at - 1] as string) || !this.here(/[1-6*]?>/y)) break;
      this.redirection(writes);
    }
    if (!quiet || writes.length > 0) this.tell({ kind: 'value', literal: node.kind === 'literal', writes }, from, writes.length > 0);
    this.pipelines += 1;
    const through = this.piped(this.pipelines, writes.length > 0 ? null : rowsOf(node));
    return through === undefined && writes.length > 0 ? null : through;
  }

  private piped(id: number, into: Rows): Rows | undefined {
    let rows = into;
    let some = false;
    for (;;) {
      this.blanks();
      if (!this.is('|') || this.is('||')) return some ? rows : undefined;
      some = true;
      this.at += 1;
      this.blanks(true);
      if (this.beginsValue()) this.no();
      const gives = this.command(id, true, rows);
      rows = gives === 'new' ? null : gives;
    }
  }

  private redirection(writes: PsWord[]): void {
    if (this.take(/[2-6*]>&1(?=[\s;|)}]|$)/y) !== null) return;
    if (this.take(/[1-6*]?>>?(?![>&])/y) === null) this.no();
    this.blanks();
    writes.push(this.item());
    if (!this.here(END)) this.no();
  }

  /** One command. `into`: the rows that come to it through the pipe. */
  private command(pipeline: number, piped: boolean, into: Rows): Gives {
    const from = this.at;
    const call = this.take(/&(?!&)/y) !== null;
    if (call) this.blanks();
    if (call && this.is('{')) {
      this.withRow(piped ? null : this.row, () => this.block());
      this.blanks();
      if (!this.here(/[;|)}]|\r?\n|$/y)) this.no();
      this.tell({ kind: 'flow', word: 'block' }, from, true);
      return null;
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
    let ended = false;
    const loops = /^(?:foreach-object|foreach|%|where-object|where|\?)$/i.test(name.text);
    const placed = this.placed.length;
    for (;;) {
      const apart = this.blanks();
      if (this.here(/[;|)}]|\r?\n|&&|$/y)) break;
      // `%{ … }`
      if (!apart && !this.is('{')) this.no();
      if (this.here(/[1-6*]?>/y)) this.redirection(writes);
      else {
        const first = args.length === 0 || (args.length === 1 && /^-(?:process|filterscript)$/i.test((args[0] as PsWord).text));
        const word = this.withRow(loops && first ? into : null, () => this.argument());
        // Behind a `--` no word is a parameter any more, and `-a:b` is two of them.
        if (word.parameter !== undefined && ended) this.no();
        ended ||= word.text === '--' && word.quotes.length === 0;
        args.push(word);
      }
    }
    // Of two blocks the first runs before any row has come: `$_` is that of the command around it.
    if (loops && args.filter((word) => word.block === true).length > 1 && this.placed.slice(placed).some((one) => one.name === '_')) this.no();
    this.tell({ kind: 'command', name, call, args, writes, pipeline, piped }, from, true);
    if (writes.length > 0) return null;
    if (GIVES_ROWS.has(name.text.toLowerCase())) return true;
    if (name.text.toLowerCase() === 'new-object' && args.length === 1 && (args[0] as PsWord).known) {
      const type = /^\[([a-z][\w.]*)((?:\[[\w., ]*\])?)\]$/i.exec(`[${(args[0] as PsWord).text}]`);
      return type !== null && valueType(type) ? 'new' : null;
    }
    return PASSES_ROWS.has(name.text.toLowerCase()) ? into : null;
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
    const first = this.item();
    let { text, known } = first;
    let quotes: [number, number][] | null = null;
    for (;;) {
      const back = this.at;
      this.blanks();
      if (this.take(/,/y) === null) {
        this.at = back;
        return quotes === null ? first : { text, quotes, known, exact: false };
      }
      this.blanks(true);
      const next = this.item();
      const by = text.length + 1;
      quotes ??= [...first.quotes];
      for (const [from, to] of next.quotes) quotes.push([from + by, to + by]);
      text += `,${next.text}`;
      known &&= next.known;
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
        this.within();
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
        // Two of these write a file, and the third is how a command is hidden.
        const works = member === 'new' ? valueType(type) : PLAIN_TYPES.has(name) && type[2] === '' && !/^(?:gettempfilename|frombase64string|compiletoassembly)$/.test(member);
        if (!works && !PLAIN_FUNCTIONS.has(`${name}::${member}`)) this.no();
        const at = this.at;
        this.handed();
        // The owner's desktop, documents and so on.
        if (member === 'getfolderpath') this.loose.push({ at, word: { text: '~\\', quotes: [], known: true, exact: false } });
        return this.behind(member === 'new' ? { kind: 'other', made: 'table' } : OTHER);
      }
      if (this.here(TYPE_ALONE)) return OTHER;
      if (!valueType(type)) this.no();
      this.blanks();
      const of = this.inside(() => this.operand());
      // `[pscustomobject]$x` is the same thing as `$x`. A table, or a value that is written down, becomes a new one.
      const made = of.made === 'table' && /^(?:pscustomobject|ordered|hashtable|psobject|object)$/.test(name);
      return { kind: 'cast', of, ...(name === 'string' && type[2] === '' ? { text: true as const } : {}), ...(made ? { made: 'table' as const } : {}) };
    }
    return this.behind(this.primary());
  }

  private primary(): Node {
    if (this.is('$(') || this.is('@(')) {
      const list = this.is('@(');
      this.at += 2;
      this.inside(() => this.statements(')'));
      this.want(')');
      return list ? LIST : OTHER;
    }
    if (this.is('$')) {
      const at = this.at;
      const node = this.variable();
      // `$p = $env:APPDATA`: the same as the place written down.
      if (node.kind === 'variable' && (node.drive === 'env' ? WINDOWS_FOLDERS : OWN_FOLDERS).has(node.name) && !this.here(/\s*=(?!=)/y)) {
        const [text, known] = this.told(node);
        this.loose.push({ at, word: { text: `${text}\\`, quotes: [], known, exact: false } });
      }
      return node;
    }
    if (this.here(/@?['"]/y)) return { kind: 'literal', word: this.string() };
    if (this.is('@{')) return this.table();
    if (this.is('(')) return this.bracket();
    if (this.is('{')) {
      this.withRow(null, () => this.block());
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
      const root = node.kind === 'variable' && node.drive !== 'env' ? { name: node.name, steps: 1 } : node.kind === 'member' ? { name: node.name, steps: node.steps + 1 } : null;
      if (this.is('.')) {
        const name = this.take(/\.([a-z_]\w*)/iy)?.[1]?.toLowerCase();
        if (name !== undefined && this.is('(')) {
          if (name === 'where' || name === 'foreach') this.handedBlock();
          else if (METHODS.has(name)) {
            const text = node.kind === 'literal' || node.text === true;
            const [known, place] = this.handed();
            // On a file it puts another file in its place.
            if (name === 'replace' && !text && (!known || place)) this.replacing += 1;
            // Changes what it is called on: a list or a table this line made, or something PowerShell works with.
            if (FILLS.has(name) && !text) {
              if (node.kind !== 'member' && (node.kind !== 'variable' || node.drive !== '')) this.no();
              this.placed.push({ name: node.name === 'psitem' ? '_' : node.name, row: this.row, steps: node.kind === 'member' ? node.steps + 1 : 1, index: true, plain: known });
            }
          } else this.no();
          node = TEXT_METHODS.has(name) || (name === 'replace' && (node.kind === 'literal' || node.text === true)) ? TEXT : OTHER;
          continue;
        }
        // `$row.$column`
        if (name === undefined && (this.take(/\.\$[a-z_]\w*/iy) === null || this.is('(') || this.is(':'))) this.no();
        node = root === null ? OTHER : { kind: 'member', ...root, index: false };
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
        node = root === null ? OTHER : { kind: 'member', ...root, index: true };
        continue;
      }
      if (node.kind === 'variable' && node.drive === '' && this.take(/(?:\+\+|--)(?=[\s;|)}]|$)/y) !== null) return OTHER;
      if (this.is('(') || this.is(':')) this.no();
      return node;
    }
  }

  /** `( … )` behind the name of a method: values only. Whether all of them are fixed texts or numbers, and whether the first is a place that begins at a root or climbs out of its folder. */
  private handed(): [boolean, boolean] {
    this.want('(');
    const found = this.inside((): [boolean, boolean] => {
      this.blanks(true);
      if (this.is(')')) return [true, false];
      const node = this.expression();
      this.blanks(true);
      const all = node.kind === 'list' ? node.of : [node];
      const first = all[0];
      return [all.every((one) => one.kind === 'literal' && one.word.known), first?.kind === 'literal' && /^[\\/]+[^\\/]|(?:^|[\\/])\.\.[\\/]/.test(first.word.text)];
    });
    this.want(')');
    return found;
  }

  /** `.Where({ … })`: with anything but a block it can call a method by its name. */
  private handedBlock(): void {
    this.want('(');
    this.blanks(true);
    this.withRow(null, () => this.block());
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
    return { kind: 'other', made: 'table' };
  }

  // ---------------------------------------------------------------- texts

  /** A text in quotes, or one over several lines (`@' … '@`). */
  private string(): PsWord {
    const at = this.at;
    const word = this.quoted();
    // With something worked out in it (`"$x--%"`), that may be nothing at all.
    if (word.known ? STOPS_READING.test(word.text) : word.text.includes('--%')) this.no();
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

  /**
   * `$( … )` in a text on one line, or in the middle of a word. A doubled quote counts as one there before what is in
   * the brackets is read at all, so `"$(git log "a"";calc;""b")"` runs calc.
   */
  private within(): void {
    const from = this.at;
    this.primary();
    if (/["\u201c-\u201e]{2}|`["\u201c-\u201e]/.test(this.text.slice(from, this.at))) this.no();
  }

  /** The inside of a text in which variables count. `ends` looks at a sign the pattern does not take: true at the end, false for one that stands for itself, null for one it does not know. */
  private worked(letters: RegExp, ends: () => boolean | null, long = false): PsWord {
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
        if (long) this.primary();
        else this.within();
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
    const word = this.worked(/[^\r\n$`]+|\r?\n(?!["\u201c-\u201e]@)/y, () => (this.take(/\r?\n"@/y) !== null ? true : null), true);
    const text = word.text.replace(/^\r?\n/, '');
    return { text, quotes: [[0, text.length]], known: word.known, exact: false };
  }

  // ----------------------------------------------------------------

  private tell(
    what:
      | { kind: 'command'; name: PsWord; call: boolean; args: PsWord[]; writes: PsWord[]; pipeline: number; piped: boolean }
      | { kind: 'assign'; names: string[]; environment: boolean }
      | { kind: 'value'; literal: boolean; writes: PsWord[] }
      | { kind: 'flow'; word: string; defines?: string },
    from: number,
    always = false,
  ): void {
    // Inside something else only what acts is told: a command, a file that is written, the environment.
    if (!always && this.depth > 0) return;
    // Those of a command inside have been taken by it.
    const texts = this.loose.filter((text) => text.at >= from);
    this.loose.splice(this.loose.length - texts.length);
    this.doings.push({ ...what, from, to: this.at, texts: texts.map((text) => text.word), replaces: this.replacing > 0 });
    this.replacing = 0;
  }
}

/** The rows a value stands for when it is sent through a pipe or a loop. */
function rowsOf(node: Node): Rows {
  if (node.made === 'rows') return true;
  return node.kind === 'variable' && node.drive === '' ? { from: node.name } : null;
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
