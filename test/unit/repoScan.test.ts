import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DAV_PRESETS } from '../../src/shared/dav';
import { EXTERNAL_ORIGIN_ALLOWLIST } from '../../src/shared/externalLinks';
import { OAUTH_ENDPOINTS } from '../../src/shared/oauth';
import { PRESETS } from '../../src/shared/presets';
import { QUICKBOOKS_ORIGINS, QUICKBOOKS_SIGN_IN } from '../../src/shared/quickbooks';

/**
 * The repository scan (X-35).
 *
 * Three things are easy to ship by accident: a private address written into
 * a tool, an internal server as the fallback of an environment variable, and
 * a development signing key as the default when none was set. Each works on
 * the author's machine and is wrong everywhere else, and the last one is a
 * security hole. None of them stands out in a diff.
 *
 * So the source, the tests and the docs are read here for four things: a
 * private network address, an internal-looking host name, a string shaped
 * like a real key, and a secret or address used as a fallback. What is
 * allowed is written out below and is short: loopback, network ranges as
 * ranges, one made-up home network for examples, the documented provider
 * and sign-in origins, and test values that are plainly fake.
 */

const ROOT = join(__dirname, '..', '..');
const TEXT = /\.(ts|tsx|js|cjs|mjs|json|md|css|html|yml|yaml|txt|sse|eml|csv)$/;
const MAX_BYTES = 2 * 1024 * 1024;

interface Source {
  /** Relative, with forward slashes. */
  path: string;
  text: string;
}

function walk(dir: string, out: Source[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'out' || entry.name === 'dist') continue;
      walk(full, out);
    } else if (TEXT.test(entry.name) && statSync(full).size <= MAX_BYTES) {
      out.push({ path: relative(ROOT, full).split(sep).join('/'), text: readFileSync(full, 'utf8') });
    }
  }
}

function sourcesUnder(...dirs: string[]): Source[] {
  const out: Source[] = [];
  for (const dir of dirs) walk(join(ROOT, dir), out);
  return out;
}

interface Finding {
  path: string;
  line: number;
  what: string;
}

function lineOf(text: string, index: number): number {
  return text.slice(0, index).split('\n').length;
}

// ----- 1. Private network addresses -------------------------------------------------------------------

const PRIVATE_ADDRESS =
  /(?<![\d.])(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})(?![\d])/g;

/** The private ranges themselves, named as ranges when the app explains what it refuses or scans. */
const RANGE_BASES: ReadonlySet<string> = new Set(['10.0.0.0', '172.16.0.0', '192.168.0.0', '169.254.0.0', '100.64.0.0']);
/**
 * One made-up home network, used wherever the app or its docs show what an
 * address on "your network" looks like. Anything else in a private range is
 * somebody's real machine until shown otherwise.
 */
const EXAMPLE_NETWORK = /^192\.168\.1\.\d{1,3}$/;
/** Files that hold another private address for a stated reason. */
const PRIVATE_ADDRESS_FILES: Readonly<Record<string, string>> = {
  // A comment showing the IPv4-in-IPv6 form the address check has to parse.
  'src/agent-host/web/ssrf.ts': '10.0.0.1',
};

function privateAddressFindings(source: Source): Finding[] {
  const found: Finding[] = [];
  for (const match of source.text.matchAll(PRIVATE_ADDRESS)) {
    const address = match[1] ?? '';
    const after = source.text.slice(match.index + match[0].length, match.index + match[0].length + 3);
    // "192.168.1.0/24" is a range, not a machine.
    if (/^\/\d/.test(after) || RANGE_BASES.has(address) || EXAMPLE_NETWORK.test(address)) continue;
    if (PRIVATE_ADDRESS_FILES[source.path] === address) continue;
    found.push({ path: source.path, line: lineOf(source.text, match.index), what: `private network address ${address}` });
  }
  return found;
}

// ----- 2. Host names: only documented origins are built in ------------------------------------------------

const URL_HOST = /https?:\/\/(?:[^\s/@'"`<>()]*@)?(\[[0-9a-f:.]+\]|[A-Za-z0-9.-]+)/gi;
const INTERNAL_SUFFIX = /\.(internal|local|lan|corp|intranet|home\.arpa|localdomain)$/i;
/** Names reserved for examples and tests (RFC 2606, RFC 6761). They can never be anyone's server. */
const RESERVED_EXAMPLE = /(^|\.)(example\.(com|org|net)|example|test|invalid)$/i;

const hostOfUrl = (url: string): string => new URL(url.replace('{tenant}', 'common')).hostname.toLowerCase();

/** Every host the source may name: derived from the tables the docs describe, plus a short written list. */
const DOCUMENTED_HOSTS: ReadonlySet<string> = new Set([
  // This PC.
  '127.0.0.1',
  'localhost',
  // The provider presets: where each service is called and where its key page is.
  ...PRESETS.flatMap((preset) => [preset.baseUrl, preset.keyPageUrl]).flatMap((url) => (url === undefined || url === '' ? [] : [hostOfUrl(url)])),
  // Pages the app may open in the browser.
  ...EXTERNAL_ORIGIN_ALLOWLIST.map(hostOfUrl),
  // Sign-in for mailboxes.
  ...Object.values(OAUTH_ENDPOINTS).flatMap((endpoints) => Object.values(endpoints).map(hostOfUrl)),
  // The mail, calendar and Discord services themselves (docs/ARCHITECTURE.md, docs/OAUTH_SETUP.md).
  'gmail.googleapis.com',
  'www.googleapis.com',
  'graph.microsoft.com',
  'discord.com',
  // The calendar and contacts addresses offered for a password mailbox of those providers, contacted only once the owner
  // pressed "Check" (docs/ARCHITECTURE.md 23; src/shared/dav.ts).
  ...DAV_PRESETS.flatMap((preset) => [preset.calendarUrl, preset.contactsUrl]).map(hostOfUrl),
  // The messaging platforms and hosted search services of phase 2, each contacted only once the owner set it up
  // (docs/ARCHITECTURE.md 9.1 and 9.8; src/shared/gateway.ts, src/shared/search.ts).
  'api.telegram.org',
  'slack.com',
  'api.search.brave.com',
  'api.tavily.com',
  // The one ready-made shop connection with a fixed address; contacted only once the owner entered a key (src/shared/shopPresets.ts).
  'api.stripe.com',
  // Google Sheets; contacted only once the owner made that connection and signed in (docs/ARCHITECTURE.md 20, src/shared/googleSheets.ts).
  'sheets.googleapis.com',
  // QuickBooks; its two sets of books and its sign-in, contacted only once the owner made that connection (docs/ARCHITECTURE.md 29, src/shared/quickbooks.ts).
  ...[...Object.values(QUICKBOOKS_ORIGINS), ...Object.values(QUICKBOOKS_SIGN_IN)].map(hostOfUrl),
  // The project's own page, named in the user-agent Discord asks every bot to send. Nothing is fetched from it.
  'github.com',
  // Not a host of its own: the first label of "autoconfig.<the domain of the owner's own mail address>", where a
  // domain publishes its mail settings and where the app looks only when the owner asks (src/shared/mailPresets.ts,
  // docs/REQUIREMENTS.md "Stage 5").
  'autoconfig',
  // Placeholder words in examples of what an address looks like.
  'host',
  'my-server',
]);

/**
 * Names in the shape of an address that nothing ever connects to. Each is allowed in the one file that needs it, and
 * nowhere else in the source: what stands inside every Excel file, and the beginning of the link to a spreadsheet
 * the owner copies from their browser, which is checked and shown as an example.
 */
const FORMAT_NAMES: Readonly<Record<string, string>> = {
  'schemas.openxmlformats.org': 'src/agent-host/documents/xlsxWriter.ts',
  'docs.google.com': 'src/shared/googleSheets.ts',
};

/**
 * A name on the owner's own network that is the same in every home: Home Assistant gives itself this one, and its
 * documentation prints it. Shown as the example of what to type, in the one file that holds that form's words.
 */
const PRODUCT_NAMES: Readonly<Record<string, string>> = { 'homeassistant.local': 'src/shared/homeAssistant.ts' };

function hostFindings(source: Source, allowed: ReadonlySet<string> = DOCUMENTED_HOSTS): Finding[] {
  const found: Finding[] = [];
  for (const match of source.text.matchAll(URL_HOST)) {
    const host = (match[1] ?? '').toLowerCase().replace(/\.+$/, '');
    // "https://." and "https://${...}" are words about addresses, not addresses.
    if (host === '' || !/[a-z0-9]/.test(host)) continue;
    if (PRODUCT_NAMES[host] === source.path) continue;
    if (INTERNAL_SUFFIX.test(host)) {
      found.push({ path: source.path, line: lineOf(source.text, match.index), what: `internal-looking host name ${host}` });
      continue;
    }
    if (allowed.has(host) || RESERVED_EXAMPLE.test(host)) continue;
    if (FORMAT_NAMES[host] === source.path) continue;
    // Private addresses are the first rule's business; other bare addresses and names are this one's.
    if (/^(10|127|192\.168|172\.(1[6-9]|2\d|3[01])|169\.254)\./.test(host)) continue;
    found.push({ path: source.path, line: lineOf(source.text, match.index), what: `built-in address for ${host}, which is not a documented origin` });
  }
  return found;
}

// ----- 3. Strings shaped like real keys -----------------------------------------------------------------

const KEY_SHAPES: readonly [string, RegExp][] = [
  ['an API key (sk-...)', /\bsk-[A-Za-z0-9_-]{20,}/g],
  ['a GitHub token', /\bgh[pousr]_[A-Za-z0-9]{30,}/g],
  ['an AWS access key id', /\bAKIA[0-9A-Z]{16}\b/g],
  ['a Slack token', /\bxox[baprs]-[A-Za-z0-9-]{10,}/g],
  ['a Google API key', /\bAIza[0-9A-Za-z_-]{30,}/g],
  ['a signed web token', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g],
  ['a Discord bot token', /\b[MNO][A-Za-z\d_-]{23,25}\.[\w-]{6}\.[\w-]{27,}/g],
];
const PEM_HEADER = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;

/**
 * What makes a key-shaped test value plainly fake. A value used in a test
 * must carry one of these, so a real key pasted into a test stands out.
 */
const FAKE_MARKERS: readonly string[] = ['abcdefghij', '0123456789', 'EXAMPLE', 'canary', 'should-never', 'not-real', 'fake', 'mock', 'test', 'e2e', 'secret', 'dummy'];

function keyFindings(source: Source): Finding[] {
  const found: Finding[] = [];
  for (const [name, shape] of KEY_SHAPES) {
    for (const match of source.text.matchAll(shape)) {
      const value = match[0];
      if (FAKE_MARKERS.some((marker) => value.toLowerCase().includes(marker.toLowerCase()))) continue;
      found.push({ path: source.path, line: lineOf(source.text, match.index), what: `a string shaped like ${name}` });
    }
  }
  for (const match of source.text.matchAll(PEM_HEADER)) {
    // The header alone is a placeholder ("paste your key here"). A header with key material after it is a key.
    const after = source.text.slice(match.index + match[0].length, match.index + match[0].length + 400);
    if (/^(?:\s|\\n)*[A-Za-z0-9+/]{48,}/.test(after)) found.push({ path: source.path, line: lineOf(source.text, match.index), what: 'a private key' });
  }
  return found;
}

// ----- 4. Fallbacks: a secret or an address the code uses when none was configured ------------------------

const ENV_FALLBACK = /process\.env(?:\.(\w+)|\[['"](\w+)['"]\])\s*(?:\?\?|\|\|)\s*(['"`])([^'"`\n]{1,200})\3/g;
const SECRET_NAME = /(secret|password|passwd|token|api_?key|credential|private_?key)/i;
const SECRET_ASSIGNMENT = /\b((?:[A-Za-z_]*_)?(?:secret|password|passwd|api_?key|client_?secret|signing_?key|(?:access|refresh|bot|auth)_?token)[A-Za-z_]*)\s*[:=]\s*(['"])([A-Za-z0-9+/_\-.]{16,})\2/gi;

function fallbackFindings(source: Source): Finding[] {
  const found: Finding[] = [];
  for (const match of source.text.matchAll(ENV_FALLBACK)) {
    const name = match[1] ?? match[2] ?? '';
    const value = match[4] ?? '';
    const line = lineOf(source.text, match.index);
    if (SECRET_NAME.test(name)) found.push({ path: source.path, line, what: `a default value for the secret ${name}` });
    else if (/^https?:\/\//i.test(value) && hostFindings({ path: source.path, text: value }).length + privateAddressFindings({ path: source.path, text: value }).length > 0) {
      found.push({ path: source.path, line, what: `an undocumented address as the default for ${name}` });
    }
  }
  for (const match of source.text.matchAll(SECRET_ASSIGNMENT)) {
    const value = match[3] ?? '';
    // A written-in secret has letters and digits mixed; a field name or a sentence does not.
    if (!/\d/.test(value) || !/[A-Za-z]/.test(value)) continue;
    if (FAKE_MARKERS.some((marker) => value.toLowerCase().includes(marker.toLowerCase()))) continue;
    found.push({ path: source.path, line: lineOf(source.text, match.index), what: `a value written in for ${match[1] ?? 'a secret'}` });
  }
  return found;
}

const show = (findings: Finding[]): string[] => findings.map((finding) => `${finding.path}:${String(finding.line)}: ${finding.what}`);

// ----- The scan -----------------------------------------------------------------------------------------

describe('repository scan (X-35)', () => {
  const src = sourcesUnder('src');
  const docs = sourcesUnder('docs');
  const tests = sourcesUnder('test');

  it('reads a real amount of source, tests and docs', () => {
    expect(src.length).toBeGreaterThan(150);
    expect(tests.length).toBeGreaterThan(100);
    expect(docs.length).toBeGreaterThan(4);
  });

  it('finds no private network address in the source or the docs', () => {
    // Tests of the address checks and the network scan need made-up private addresses; nothing else does.
    expect(show([...src, ...docs].flatMap(privateAddressFindings))).toEqual([]);
  });

  it('builds in no address but the documented origins', () => {
    expect(show(src.flatMap((source) => hostFindings(source)))).toEqual([]);
  });

  it('finds no internal-looking host name in the docs', () => {
    expect(show(docs.flatMap((source) => hostFindings(source)).filter((finding) => finding.what.startsWith('internal-looking')))).toEqual([]);
  });

  it('finds no string shaped like a real key anywhere, tests included', () => {
    expect(show([...src, ...docs, ...tests].flatMap(keyFindings))).toEqual([]);
  });

  it('finds no default secret and no undocumented default address in the source', () => {
    expect(show(src.flatMap(fallbackFindings))).toEqual([]);
  });

  it('keeps the allowlist short and made of what the docs describe', () => {
    for (const preset of PRESETS) if (preset.baseUrl !== '') expect(DOCUMENTED_HOSTS.has(hostOfUrl(preset.baseUrl)), preset.baseUrl).toBe(true);
    expect(DOCUMENTED_HOSTS.size).toBeLessThan(46);
    expect(Object.keys(PRIVATE_ADDRESS_FILES)).toHaveLength(1);
  });
});

describe('repository scan: the rules catch what they are for', () => {
  // Samples are put together here so that this file does not itself hold what the scan looks for.
  const sample = (text: string): Source => ({ path: 'src/sample.ts', text });
  const dots = (...parts: number[]): string => parts.join('.');

  it('a private address is caught; a range, the example network and loopback are not', () => {
    const lines = [
      `const VIDEO_URL = "http://${dots(10, 20, 30, 40)}:8000/generate";`,
      `fetch('http://${dots(172, 20, 1, 5)}/x'); // ${dots(192, 168, 50, 7)} and ${dots(169, 254, 169, 254)} and ${dots(100, 64, 3, 2)}`,
      `const ok = ['${dots(10, 0, 0, 0)}/8', '${dots(192, 168, 1, 20)}', '${dots(127, 0, 0, 1)}', '${dots(192, 168, 7, 0)}/24', '${dots(8, 8, 8, 8)}', 'v${dots(110, 20, 30, 40)}'];`,
    ];
    const found = privateAddressFindings(sample(lines.join('\n')));
    expect(found.map((finding) => [finding.line, finding.what.replace('private network address ', '')])).toEqual([
      [1, dots(10, 20, 30, 40)],
      [2, dots(172, 20, 1, 5)],
      [2, dots(192, 168, 50, 7)],
      [2, dots(169, 254, 169, 254)],
      [2, dots(100, 64, 3, 2)],
    ]);
  });

  it('an internal host name and an undocumented origin are caught; presets and reserved example names are not', () => {
    const text = [
      `const A = 'http://gpu-box.${'internal'}:8000/v1';`,
      `const B = 'https://models.${'corp'}/api';`,
      `const C = 'https://api.some-startup.io/v1';`,
      `const D = ['https://api.openai.com/v1', 'http://127.0.0.1:11434/v1', 'https://shop.example.com/', 'http://shop.test/', 'https://user:pw@crm.example.org/'];`,
      'const E = `https://${host}/path`; // an address starting with https://.',
    ].join('\n');
    expect(hostFindings(sample(text)).map((finding) => [finding.line, finding.what])).toEqual([
      [1, 'internal-looking host name gpu-box.internal'],
      [2, 'internal-looking host name models.corp'],
      [3, 'built-in address for api.some-startup.io, which is not a documented origin'],
    ]);
  });

  it('a key-shaped string is caught unless it is plainly fake; a key header alone is a placeholder', () => {
    const real = `${'sk'}-${'Qz7Lm2Xv9Kp4Rt8Wn3Yb6Hd1'}`;
    const aws = `${'AKIA'}${'J7Q2W9X4R6T8Y3ZP'}`;
    const pemHeader = `-----BEGIN ${'OPENSSH'} PRIVATE KEY-----`;
    const body = 'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZWQyNTUxOQ';
    const text = [`const k = '${real}';`, `const a = '${aws}';`, `const fake = '${'sk'}-abcdefghijklmnopqrstuvwxyz012345';`, `placeholder="${pemHeader}"`, `${pemHeader}\n${body}\n`].join('\n');
    expect(keyFindings(sample(text)).map((finding) => [finding.line, finding.what])).toEqual([
      [1, 'a string shaped like an API key (sk-...)'],
      [2, 'a string shaped like an AWS access key id'],
      [5, 'a private key'],
    ]);
  });

  it('a secret or an internal address used as a fallback is caught; an ordinary default is not', () => {
    const env = 'process' + '.env';
    const text = [
      `const key = ${env}.SIGNING_SECRET ?? 'dev-only-change-me';`,
      `const url = ${env}.INTENT_URL || 'http://${dots(10, 1, 2, 3)}:8000';`,
      `const cfg = { client_secret: 'q8Zr2Lm9Xv4Kp7Wn3Yb6' };`,
      `const level = ${env}.LOG_LEVEL ?? 'info';`,
      `const base = ${env}.API_BASE ?? 'https://api.openai.com/v1';`,
      `const field = { maxTokensField: 'max_completion_tokens', password: 'choose-a-long-password' };`,
    ].join('\n');
    expect(fallbackFindings(sample(text)).map((finding) => [finding.line, finding.what])).toEqual([
      [1, 'a default value for the secret SIGNING_SECRET'],
      [2, 'an undocumented address as the default for INTENT_URL'],
      [3, 'a value written in for client_secret'],
    ]);
  });
});
