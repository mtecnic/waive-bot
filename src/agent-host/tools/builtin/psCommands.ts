/**
 * What PowerShell's own commands do with what they are given, for a line that was read to the end (psReader.ts).
 *
 * The same way round as the reader: what is written down here is known, and everything else asks. A command of the
 * shape `Verb-Noun` that stands in none of these lists and in no rule of the classifier's asks. So does a parameter a
 * command that writes is not known to have, or one that is shortened so far that it could be two.
 *
 * The parameters are PowerShell's own, and test/unit/powershellReading.test.ts holds them against it.
 */

import { STEERING } from './psReader';

/** A word of a command, as far as it matters here. */
export interface GivenWord {
  text: string;
  quoted: boolean;
  /** Not all of it is known here. */
  dynamic: boolean;
  block?: boolean;
  /** `-Path:value`: how long the name of the parameter is, with its sign. */
  parameter?: number;
}

const names = (text: string): ReadonlySet<string> => new Set(text.split(/\s+/));

/**
 * Commands that only read, work something out, print or wait, whatever they are given. `Import-PowerShellDataFile` is
 * none of them: what it reads can hold blocks of code, and `Measure-Command` and the like would run these.
 */
export const PLAIN_CMDLETS = names(
  'clear-history clear-host compare-object convert-path convertfrom-csv convertfrom-json convertfrom-markdown convertfrom-securestring convertfrom-stringdata convertto-csv convertto-html convertto-json convertto-securestring ' +
    'convertto-xml format-custom format-hex format-list format-table format-wide get-acl get-alias get-appxpackage get-bitlockervolume get-childitem get-cimclass get-ciminstance get-computerinfo get-content get-counter get-culture ' +
    'get-date get-disk get-dnsclientcache get-dnsclientserveraddress get-error get-event get-eventlog get-executionpolicy get-filehash get-history get-host get-hotfix get-installedmodule get-item get-itemproperty get-itempropertyvalue ' +
    'get-job get-localgroup get-localgroupmember get-localuser get-location get-member get-mpcomputerstatus get-mppreference get-netadapter get-netconnectionprofile get-netfirewallprofile get-netfirewallrule get-netipaddress ' +
    'get-netipconfiguration get-netroute get-nettcpconnection get-netudpendpoint get-package get-partition get-physicaldisk get-pnpdevice get-printer get-process get-psdrive get-psprovider get-random get-scheduledtask ' +
    'get-scheduledtaskinfo get-service get-smbshare get-timezone get-tracesource get-typedata get-uiculture get-unique get-uptime get-verb get-volume get-windowsoptionalfeature get-winevent get-wmiobject group-object import-clixml ' +
    'import-csv join-path join-string measure-command measure-object new-guid new-timespan out-default out-host out-null out-string pop-location read-host resolve-path select-object select-string select-xml ' +
    'set-strictmode sort-object split-path start-sleep test-json test-path wait-process where-object write-debug write-error write-host write-information write-output write-progress write-verbose write-warning',
);

/** Commands that look up another command by its name. A file named there would be read, and its module started, by some of them. */
const LOOKS_UP = names('get-command get-help get-module');
const LOOKED_UP = /^[\w*?-]+(?:\.exe)?$/i;

/** The first words PowerShell gives its own commands. A program called `docker-compose` is none of them. */
const VERBS = names(
  'add approve assert backup block build checkpoint clear close compare complete compress confirm connect convert convertfrom convertto copy debug deny deploy disable disconnect dismount edit enable enter exit expand export find flush ' +
    'foreach format get grant group hide import initialize install invoke join limit lock measure merge mount move new open optimize out ping pop protect publish push read receive redo register remove rename repair request reset resize ' +
    'resolve restart restore resume revoke save search select send set show skip sort split start step stop submit suspend switch sync tee test trace unblock undo uninstall unlock unprotect unpublish unregister update use wait watch where write',
);
/** Whether a name has the shape PowerShell gives its own commands. */
export function isCmdletName(name: string): boolean {
  const verb = /^([a-z]+)-[a-z][a-z0-9]*$/.exec(name)?.[1];
  return verb !== undefined && VERBS.has(verb);
}

/** Every parameter that names a variable something is put into, on whatever command, also shortened. */
export const NAMES_A_VARIABLE = /^-(?:ov|ev|wv|iv|pv|rhv|p|pi|pip\w*|outv\w*|errorv\w*|warningv\w*|informationv\w*|sessionv\w*|statuscodev\w*|responseheadersv\w*)$/i;
const ANOTHER_COMPUTER = /^-(?:computern\w*|cn|cims\w*|connectionu\w*|session)$/i;

/** Whether these are names of variables that are written down and mean nothing to PowerShell itself. `PSDefaultParameterValues` says which places its commands are given unasked. */
export function plainVariableNames(text: string): boolean {
  return text.split(',').every((name) => /^\+?[a-z_]\w*$/i.test(name) && !/^\+?ps/i.test(name) && !STEERING.has(name.replace(/^\+/, '').toLowerCase()));
}

type Use = 'writes' | 'reads' | 'data' | 'switch' | 'variable' | 'name' | 'kind' | 'sends' | 'method' | 'member' | 'asks';
interface Parameter {
  name: string;
  use: Use;
  /** Which of the words without a name it takes. */
  at?: number;
}
interface Writer {
  parameters: Parameter[];
  /** By every name, short names included. */
  byName: ReadonlyMap<string, Parameter>;
}

const USES: Readonly<Record<string, Use>> = { '*': 'writes', '<': 'reads', '!': 'switch', '=': 'variable', '+': 'name', '%': 'kind', '>': 'sends', '#': 'method', '&': 'member', '?': 'asks' };

/**
 * `path*0(literalpath)`: a place that is written, the first word without a name. Behind the name stands what it is:
 * `*` a place that is written or changed, `<` a place that is read, `!` a switch, `=` the name of a variable, `+` a name in
 * the place that is written, `%` what kind of thing is made, `>` something that leaves the computer, `#` how a page is
 * asked for, `&` what kind of member an object gets, `?` it asks, nothing: only what is written.
 */
function writer(text: string): Writer {
  const parameters: Parameter[] = [];
  const byName = new Map<string, Parameter>();
  for (const entry of `${text} ${COMMON}`.split(' ')) {
    const [, name, sign, at, others] = /^(\w+?)([*<!=+%>#&?]?)(\d?)(?:\(([\w,]+)\))?$/.exec(entry) as RegExpExecArray;
    const parameter: Parameter = { name: name as string, use: USES[sign as string] ?? 'data', ...(at !== '' ? { at: Number(at) } : {}) };
    parameters.push(parameter);
    for (const one of [name as string, ...(others?.split(',') ?? [])]) byName.set(one, parameter);
  }
  return { parameters, byName };
}
const COMMON =
  'verbose!(vb) debug!(db) erroraction(ea) warningaction(wa) informationaction(infa) progressaction(proga) errorvariable=(ev) warningvariable=(wv) informationvariable=(iv) outvariable=(ov) outbuffer(ob) pipelinevariable=(pv) ' +
  'whatif!(wi) confirm!(cf) usetransaction!(usetx)';
const WEB =
  'uri0 httpversion websession sessionvariable=(sv) allowunencryptedauthentication! authentication credential usedefaultcredentials! ' +
  'certificatethumbprint certificate skipcertificatecheck! sslprotocol token useragent disablekeepalive! connectiontimeoutseconds(timeoutsec) operationtimeoutseconds headers skipheadervalidation! allowinsecureredirect! maximumredirection maximumretrycount ' +
  'preserveauthorizationonredirect! retryintervalsec method# custommethod>(cm) preservehttpmethodonredirect! unixsocket noproxy! proxy proxycredential proxyusedefaultcredentials! body> form> contenttype transferencoding infile> outfile* passthru! resume! skiphttperrorcheck! usebasicparsing!';
const PLACE = 'path*0 literalpath*(pspath,lp) filter include exclude force! credential';

/** Commands that write, change or go to a place, send something, or give an object another member, with every parameter they have. */
export const WRITERS: Readonly<Record<string, Writer>> = {
  'remove-item': writer(`${PLACE} recurse! stream`),
  'clear-content': writer(`${PLACE} stream`),
  'clear-item': writer(PLACE),
  'move-item': writer(`${PLACE} destination*1 passthru!`),
  'copy-item': writer('path<0 literalpath<(pspath,lp) filter include exclude force! credential destination*1 container! recurse! passthru! fromsession? tosession?'),
  'rename-item': writer('path*0 literalpath*(pspath,lp) newname1 force! passthru! credential'),
  'new-item': writer('path*0 name+ itemtype%(type) value(target) force! credential'),
  'set-content': writer(`${PLACE} value1 passthru! nonewline! encoding asbytestream! stream`),
  'add-content': writer(`${PLACE} value1 passthru! nonewline! encoding asbytestream! stream`),
  'set-item': writer(`${PLACE} value1 passthru! type options`),
  'out-file': writer('filepath*0(path) literalpath*(pspath,lp) encoding1 append! force! noclobber!(nooverwrite) width nonewline! inputobject'),
  'tee-object': writer('inputobject filepath*0(path) literalpath*(pspath,lp) append! encoding variable='),
  'export-csv': writer('inputobject path*0 literalpath*(pspath,lp) force! noclobber!(nooverwrite) encoding append! delimiter1 useculture! includetypeinformation!(iti) notypeinformation!(nti) quotefields(qf) usequotes(uq) noheader!'),
  'export-clixml': writer('depth path*0 literalpath*(pspath,lp) inputobject force! noclobber!(nooverwrite) encoding'),
  'set-location': writer('path*0 literalpath*(pspath,lp) passthru! stackname'),
  'push-location': writer('path*0 literalpath*(pspath,lp) passthru! stackname'),
  'invoke-webrequest': writer(WEB),
  'invoke-restmethod': writer(`${WEB} followrellink!(fl) maximumfollowrellink(ml) responseheadersvariable=(rhv) statuscodevariable=`),
  'start-bitstransfer': writer(
    'source0 destination*1 asynchronous! authentication credential customheaders customheaderswriteonly! description displayname dynamic! httpmethod> maxdownloadtime notifycmdline? notifyflags priority proxyauthentication proxybypass proxycredential ' +
      'proxylist proxyusage retryinterval retrytimeout securityflags suspended! transferpolicy transfertype# usestoredcredential ' +
      // `-ACLFlags` gives the file the owner and the rights it has at the other end.
      'aclflags? certstorelocation certstorename certhash',
  ),
  'expand-archive': writer('path<0 literalpath<(pspath) destinationpath*1 force! passthru!'),
  'compress-archive': writer('path<0 literalpath<(pspath) destinationpath*1 compressionlevel update! force! passthru!'),
  // Only a value under a name. A block as a method called `Trim` or `ToString` could give back anything, where the reader counts on a text.
  // The first word without a name is always taken for the kind here, also where it is one for PowerShell only at times.
  'add-member': writer('inputobject membertype&0(type) name1 value2 secondvalue3 typename? force! passthru! notepropertyname0 notepropertyvalue1 notepropertymembers0'),
};
/** Whether this is one of PowerShell's own commands that stand here. */
export function isKnownCmdlet(name: string): boolean {
  return PLAIN_CMDLETS.has(name) || LOOKS_UP.has(name) || Object.hasOwn(WRITERS, name);
}

/** The parameter a name stands for: its whole name, a short name it has, or the beginning of just one. */
function parameterOf(of: Writer, given: string): Parameter | null {
  const name = given.toLowerCase();
  const exact = of.byName.get(name);
  if (exact !== undefined) return exact;
  const possible = new Set([...of.byName].filter(([full]) => full.startsWith(name)).map(([, parameter]) => parameter));
  return possible.size === 1 ? ([...possible][0] as Parameter) : null;
}

const valueIn = (word: GivenWord): GivenWord => ({ text: word.text.slice((word.parameter as number) + 1), quoted: word.quoted, dynamic: word.dynamic });

/** Which word is given to which parameter, or null when that cannot be said. */
function bound(of: Writer, args: readonly GivenWord[]): Map<Parameter, GivenWord | null> | null {
  const given = new Map<Parameter, GivenWord | null>();
  const loose: GivenWord[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i] as GivenWord;
    if (word.quoted && word.parameter === undefined) loose.push(word);
    else if (/^-[a-z_?]/i.test(word.text)) {
      const parameter = parameterOf(of, word.text.slice(1, word.parameter));
      if (parameter === null || given.has(parameter)) return null;
      if (word.parameter !== undefined) given.set(parameter, valueIn(word));
      else if (parameter.use === 'switch') given.set(parameter, null);
      else {
        i += 1;
        const value = args[i];
        if (value === undefined || value.parameter !== undefined || (!value.quoted && /^-[a-z_?-]/i.test(value.text))) return null;
        given.set(parameter, value);
      }
    } else if (/^(?:--|@)/.test(word.text)) return null;
    else loose.push(word);
  }
  // The words without a name go to what is still open, in order. A place that was given literally is given.
  const literal = [...given.keys()].some((parameter) => parameter.name === 'literalpath');
  const open = of.parameters.filter((parameter) => parameter.at !== undefined && !given.has(parameter) && !(literal && parameter.at === 0)).sort((a, b) => (a.at as number) - (b.at as number));
  if (loose.length > open.length) return null;
  loose.forEach((word, at) => given.set(open[at] as Parameter, word));
  return given;
}

export interface CommandUse {
  /** Nothing here can say what it does: it asks. */
  asks?: true;
  /** It reaches another computer. */
  network?: true;
  /** Something of this computer's goes there. */
  sends?: true;
  /** Places it writes, changes or goes to. For a command that writes, all of them are here. */
  writes?: GivenWord[];
  /** It writes at a place that is not written in the line. */
  elsewhere?: true;
  /** A pattern beside the places decides what is taken there (`-Include`, `-Filter`), or which part of it (`-Stream`). */
  picks?: true;
}

/**
 * What a command of PowerShell's own does with its words. `rule`: the classifier has labels of its own for it. `ofLine`: a
 * function this line defines. `unknownInput`: something comes through the pipe that may name places.
 */
export function useOf(program: string, args: readonly GivenWord[], about: { rule: boolean; ofLine: boolean; unknownInput: boolean; piped: boolean }): CommandUse {
  const asks: CommandUse = { asks: true };
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i] as GivenWord;
    if (word.quoted && word.parameter === undefined) continue;
    const name = word.text.slice(0, word.parameter);
    if (!NAMES_A_VARIABLE.test(name) && !(/^-sv$/i.test(name) && program.startsWith('invoke-'))) continue;
    const value = word.parameter !== undefined ? valueIn(word) : args[i + 1];
    if (value !== undefined && (value.dynamic || !plainVariableNames(value.text))) return asks;
  }
  const of = about.ofLine ? undefined : WRITERS[program];
  if (of === undefined) {
    // The words are in a table this reading knows nothing of.
    if (args.some((word) => !word.quoted && word.text.startsWith('@'))) return asks;
    if (about.ofLine) return {};
    if (LOOKS_UP.has(program)) {
      return !about.piped && args.every((word) => (word.quoted || !word.text.startsWith('-') ? !word.dynamic && word.text.split(',').every((name) => LOOKED_UP.test(name)) : /^-(?:name|all|syntax|commandtype|listavailable|full|examples|detailed|verbose|erroraction|ea)$/i.test(word.text))) ? {} : asks;
    }
    if (about.rule) return {};
    if (!PLAIN_CMDLETS.has(program)) return asks;
    return args.some((word) => ANOTHER_COMPUTER.test(word.text.slice(0, word.parameter)) && !(word.quoted && word.parameter === undefined)) ? { network: true } : {};
  }
  const given = bound(of, args);
  if (given === null) return asks;
  const value = (name: string): GivenWord | null | undefined => {
    for (const [parameter, word] of given) if (parameter.name === name) return word;
    return undefined;
  };
  const use: CommandUse = { writes: [] };
  for (const [parameter, word] of given) {
    if (parameter.use === 'asks' || (parameter.use === 'member' && (word === null || word.dynamic || !/^noteproperty$/i.test(word.text)))) return asks;
    if (parameter.use === 'variable' && (word === null || word.dynamic || !plainVariableNames(word.text))) return asks;
    if (parameter.use === 'writes' && word !== null) use.writes?.push(word);
    if (parameter.use === 'sends' || (parameter.use === 'method' && (word === null || word.dynamic || !/^(?:default|get|head|options|download)$/i.test(word.text)))) use.sends = true;
  }
  if (['filter', 'include', 'exclude', 'stream'].some((name) => value(name) !== undefined)) use.picks = true;
  if (program === 'add-member') return {};
  if (/^(?:invoke|start)-/.test(program)) {
    // What comes through the pipe is the body.
    if (about.piped) use.sends = true;
    return use;
  }
  const place = value('path') ?? value('filepath') ?? value('literalpath');
  const target = value('destination') ?? value('destinationpath');
  if (program === 'new-item') {
    const kind = value('itemtype');
    // A link leads to where it says, and what is written through it lands there.
    if (kind !== undefined && !(kind !== null && !kind.dynamic && /^(?:file|directory)$/i.test(kind.text))) return kind !== null && /^(?:symboliclink|junction|hardlink)$/i.test(kind.text) ? { ...use, elsewhere: true } : asks;
    const name = value('name');
    if (name != null) {
      // The name may climb out of the place by itself.
      const base = place ?? { text: '.', quoted: false, dynamic: false };
      for (const one of base.text.split(',')) use.writes?.push({ text: `${one}/${name.text}`, quoted: true, dynamic: name.dynamic || base.dynamic });
    }
  }
  // Without a place it goes to the home folder.
  if (program === 'set-location' && place === undefined && !about.piped) use.elsewhere = true;
  if (about.unknownInput) {
    const takesPlace = program !== 'copy-item' && program !== 'expand-archive' && program !== 'compress-archive' && !(program === 'tee-object' && value('variable') !== undefined);
    if ((takesPlace && place === undefined) || ((program === 'copy-item' || program === 'move-item') && target === undefined) || program === 'new-item') use.elsewhere = true;
  }
  return use;
}

