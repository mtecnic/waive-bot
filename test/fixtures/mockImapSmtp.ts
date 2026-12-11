/**
 * An IMAP server and an SMTP server on this machine, in this process, for
 * tests of the generic mailbox connector. They stand in for a real mail
 * host: a test maps two made-up names to them (see `hosts()`), e.g.
 *
 *   const cert = makeTestCertificate(['imap.example.test', 'smtp.example.test']);
 *   const mock = await startMockMail({ certificate: cert });
 *   const deps = { testHosts: mock.hosts('imap.example.test', 'smtp.example.test'), testCaFile: cert.caFile, ... };
 *
 * Nothing here is a real account: the default user is `shop@example.test`
 * with the password `app-password`.
 *
 * OPTIONS (`startMockMail(options)`)
 *   certificate        { key, cert } PEM, from `makeTestCertificate` in mockWeb.ts. To test a
 *                      certificate "outside the test authority", make a second certificate and
 *                      give the client the FIRST one's caFile.
 *   imapMode, smtpMode How each server treats encryption (default 'tls'):
 *     'tls'               TLS from the first byte (ports 993 / 465 style).
 *     'starttls'          plain greeting, STARTTLS offered and honoured (143 / 587 style).
 *     'plaintext'         no TLS at all and no STARTTLS offered. Sign-in over plaintext IS accepted
 *                         and recorded, so a client that leaks a password is caught by `credentials`.
 *     'starttls-stripped' as an attacker in the middle would make it look: STARTTLS removed from
 *                         what the server offers, and refused if asked for anyway.
 *     'starttls-refused'  STARTTLS offered, but answered with an error.
 *     'starttls-injected' STARTTLS offered and accepted, with extra plaintext bytes sent in the
 *                         same packet as the "go ahead" (the response-injection attack).
 *   users              username -> password (default { 'shop@example.test': 'app-password' }).
 *   oauthTokens        username -> bearer token accepted by XOAUTH2 (default none).
 *   imap               feature switches, all default true unless noted:
 *     move, uidplus, specialUse, authPlain, saslIr, keywords, xoauth2,
 *     literalPlus (default false), loginDisabled (default false),
 *     idle (default true): IDLE is offered (RFC 2177). With false it is neither offered nor accepted.
 *     folders: [{ name, specialUse?, noSelect? }] (default INBOX, Drafts, Sent, Trash, Junk, Archive
 *     with their \Drafts ... attributes; with specialUse false the attributes are not sent). A name
 *     is given as the server writes it, so one outside ASCII is in modified UTF-7 ("Entw&APw-rfe");
 *     `noSelect` lists the folder as one that only holds other folders.
 *     plaintextExtraCapabilities: capabilities claimed ONLY before TLS (what an attacker could
 *     write into the plaintext part of a STARTTLS session); after TLS the real list is given.
 *   smtp               auth: mechanisms offered (default ['PLAIN', 'LOGIN', 'XOAUTH2']);
 *                      rejectRecipients: addresses answered with 550; sizeLimit: bytes for SIZE;
 *                      plaintextAuth: the AUTH list claimed ONLY before TLS (default: same as auth).
 *
 * WHAT IT RECORDS (all arrays grow for the life of the mock)
 *   commands     every command line received: { protocol, secure, line }. Literal bytes are
 *                shown as "{n bytes}" except in sign-in commands, where the text is kept.
 *   credentials  every sign-in attempt: { protocol, mechanism, username, secret, secure, ok }.
 *                `secure: false` means a password crossed the wire unencrypted.
 *   plaintext    all bytes received on unencrypted connections, per protocol (Buffer).
 *   appended     messages added with APPEND: { folder, flags, raw }.
 *   delivered    messages accepted by SMTP: { from, to, raw } (raw is un-dot-stuffed).
 *   connections  how many connections each server has accepted.
 *   idle         { started, ended }: IDLE commands accepted, and IDLEs ended politely with DONE.
 *
 * IDLE
 *   A connection that sent IDLE is told "* n EXISTS" the moment `addMessage` puts a message in the
 *   folder it selected. `idling()` says how many connections are waiting right now; `dropIdle()`
 *   cuts every one of them off without a word, as a flaky network or a server restart does.
 *
 * MAILBOX
 *   addMessage(folder, raw, { flags?, date?, claimedSize? })  -> uid. `claimedSize` makes the
 *                server report a size other than the real one (to test the too-large rule
 *                without a 30 MB fixture).
 *   messages(folder)       the messages now in a folder: { uid, flags, raw, date }.
 *   renumber(folder)       gives the folder a new UIDVALIDITY and new UIDs, as a server does
 *                          after a restore.
 *
 * FAULTS (`mock.fault.imap` / `mock.fault.smtp`, settable at any time; undefined = healthy)
 *   imap: 'throttle'        every command after sign-in answers NO [THROTTLED]
 *         'unavailable'     ... NO [UNAVAILABLE]
 *         'inuse'           ... NO [INUSE]
 *         'drop-mid-fetch'  a body FETCH sends half the message and drops the connection
 *         'hang'            commands after sign-in are never answered
 *         'hang-greeting'   a new connection is never greeted
 *         'bye'             the next command gets "* BYE" and the connection is closed
 *   smtp: 'throttle'        MAIL FROM answers 451 4.7.0
 *         'hang'            MAIL FROM is never answered
 *         'hang-greeting'   a new connection is never greeted
 *         'drop-at-data'    the connection is dropped after the message body is received
 *   `mock.fault.imapCommand` limits an IMAP fault to one command word (e.g. 'SEARCH', 'FETCH').
 *
 * This is a test double written from the RFCs, not a copy of any real server.
 * Passing against it does not prove behaviour against Dovecot, Exchange or Gmail.
 */
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import tls from 'node:tls';

export type MockTlsMode = 'tls' | 'starttls' | 'plaintext' | 'starttls-stripped' | 'starttls-refused' | 'starttls-injected';

export interface MockMailOptions {
  certificate: { key: string; cert: string };
  imapMode?: MockTlsMode;
  smtpMode?: MockTlsMode;
  users?: Record<string, string>;
  oauthTokens?: Record<string, string>;
  imap?: {
    move?: boolean;
    uidplus?: boolean;
    specialUse?: boolean;
    authPlain?: boolean;
    saslIr?: boolean;
    keywords?: boolean;
    xoauth2?: boolean;
    literalPlus?: boolean;
    loginDisabled?: boolean;
    idle?: boolean;
    /** What the server says when it refuses a sign-in, after the tag and "NO ". Default: "[AUTHENTICATIONFAILED] Invalid credentials". */
    authFailure?: string;
    folders?: { name: string; specialUse?: string; noSelect?: boolean }[];
    plaintextExtraCapabilities?: string[];
  };
  smtp?: {
    auth?: ('PLAIN' | 'LOGIN' | 'XOAUTH2')[];
    rejectRecipients?: string[];
    sizeLimit?: number;
    plaintextAuth?: string[];
    /** The whole reply to a refused sign-in. Default: "535 5.7.8 Sign-in failed". */
    authFailure?: string;
  };
}

export interface MockMessage {
  uid: number;
  flags: Set<string>;
  raw: Buffer;
  date: Date;
  claimedSize?: number;
}

export interface MockCredential {
  protocol: 'imap' | 'smtp';
  mechanism: string;
  username: string;
  secret: string;
  secure: boolean;
  ok: boolean;
}

export type MockImapFault = 'throttle' | 'unavailable' | 'inuse' | 'drop-mid-fetch' | 'hang' | 'hang-greeting' | 'bye';
export type MockSmtpFault = 'throttle' | 'hang' | 'hang-greeting' | 'drop-at-data';

export interface MockMail {
  imapPort: number;
  smtpPort: number;
  /** The test-host mapping for the two made-up names: name -> "127.0.0.1:port". */
  hosts(imapName: string, smtpName: string): Record<string, string>;
  commands: { protocol: 'imap' | 'smtp'; secure: boolean; line: string }[];
  credentials: MockCredential[];
  plaintext: { imap: Buffer; smtp: Buffer };
  appended: { folder: string; flags: string[]; raw: Buffer }[];
  delivered: { from: string; to: string[]; raw: Buffer }[];
  connections: { imap: number; smtp: number };
  idle: { started: number; ended: number };
  /** Connections waiting in IDLE right now. */
  idling(): number;
  /** Cuts off every connection that is waiting in IDLE. */
  dropIdle(): void;
  fault: { imap?: MockImapFault; imapCommand?: string; smtp?: MockSmtpFault };
  addMessage(folder: string, raw: string | Uint8Array, options?: { flags?: string[]; date?: Date; claimedSize?: number }): number;
  messages(folder: string): MockMessage[];
  renumber(folder: string): void;
  close(): Promise<void>;
}

interface Folder {
  name: string;
  specialUse?: string;
  noSelect?: boolean;
  uidValidity: number;
  uidNext: number;
  messages: MockMessage[];
}

type Token = { kind: 'atom' | 'string' | 'list'; value: string } | { kind: 'literal'; value: Buffer };

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function internalDate(date: Date): string {
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${two(date.getUTCDate())}-${MONTHS[date.getUTCMonth()] ?? 'Jan'}-${date.getUTCFullYear()} ${two(date.getUTCHours())}:${two(date.getUTCMinutes())}:${two(date.getUTCSeconds())} +0000`;
}

function parseSearchDate(text: string): number {
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(text);
  if (m === null) return 0;
  return Date.UTC(Number(m[3]), MONTHS.findIndex((name) => name.toLowerCase() === (m[2] ?? '').toLowerCase()), Number(m[1]));
}

function tokenize(parts: (string | Buffer)[]): Token[] {
  const out: Token[] = [];
  for (const part of parts) {
    if (typeof part !== 'string') {
      out.push({ kind: 'literal', value: part });
      continue;
    }
    let i = 0;
    while (i < part.length) {
      const ch = part.charAt(i);
      if (ch === ' ') {
        i += 1;
      } else if (ch === '"') {
        let value = '';
        i += 1;
        while (i < part.length && part.charAt(i) !== '"') {
          if (part.charAt(i) === '\\') i += 1;
          value += part.charAt(i);
          i += 1;
        }
        i += 1;
        out.push({ kind: 'string', value });
      } else if (ch === '(') {
        let depth = 0;
        let j = i;
        do {
          if (part.charAt(j) === '(') depth += 1;
          else if (part.charAt(j) === ')') depth -= 1;
          j += 1;
        } while (j < part.length && depth > 0);
        out.push({ kind: 'list', value: part.slice(i + 1, j - 1) });
        i = j;
      } else {
        let j = i;
        while (j < part.length && part.charAt(j) !== ' ') j += 1;
        out.push({ kind: 'atom', value: part.slice(i, j) });
        i = j;
      }
    }
  }
  return out;
}

function text(token: Token | undefined): string {
  if (token === undefined) return '';
  return typeof token.value === 'string' ? token.value : token.value.toString('utf8');
}

function inSet(set: string, uid: number, max: number): boolean {
  return set.split(',').some((range) => {
    const [a, b] = range.split(':');
    const lo = a === '*' ? max : Number(a);
    const hi = b === undefined ? lo : b === '*' ? max : Number(b);
    return uid >= Math.min(lo, hi) && uid <= Math.max(lo, hi);
  });
}

export async function startMockMail(options: MockMailOptions): Promise<MockMail> {
  const users = options.users ?? { 'shop@example.test': 'app-password' };
  const oauthTokens = options.oauthTokens ?? {};
  const imapMode = options.imapMode ?? 'tls';
  const smtpMode = options.smtpMode ?? 'tls';
  const feature = {
    move: options.imap?.move ?? true,
    uidplus: options.imap?.uidplus ?? true,
    specialUse: options.imap?.specialUse ?? true,
    authPlain: options.imap?.authPlain ?? true,
    saslIr: options.imap?.saslIr ?? true,
    keywords: options.imap?.keywords ?? true,
    xoauth2: options.imap?.xoauth2 ?? true,
    literalPlus: options.imap?.literalPlus ?? false,
    loginDisabled: options.imap?.loginDisabled ?? false,
    idle: options.imap?.idle ?? true,
  };
  /** Connections in IDLE: which folder each is watching, and how to speak to or cut it. */
  const idlers = new Set<{ folder: Folder; tell(line: string): void; cut(): void }>();
  const smtpAuth = options.smtp?.auth ?? ['PLAIN', 'LOGIN', 'XOAUTH2'];
  const rejected = new Set(options.smtp?.rejectRecipients ?? []);
  const secureContext = tls.createSecureContext({ key: options.certificate.key, cert: options.certificate.cert });

  let validityCounter = 1000;
  const folders = new Map<string, Folder>();
  const folderList = options.imap?.folders ?? [
    { name: 'INBOX' },
    { name: 'Drafts', specialUse: '\\Drafts' },
    { name: 'Sent', specialUse: '\\Sent' },
    { name: 'Trash', specialUse: '\\Trash' },
    { name: 'Junk', specialUse: '\\Junk' },
    { name: 'Archive', specialUse: '\\Archive' },
  ];
  for (const entry of folderList) {
    validityCounter += 1;
    folders.set(entry.name, { name: entry.name, ...(entry.specialUse !== undefined ? { specialUse: entry.specialUse } : {}), ...(entry.noSelect === true ? { noSelect: true } : {}), uidValidity: validityCounter, uidNext: 1, messages: [] });
  }
  const folderNamed = (name: string): Folder | undefined => folders.get(name.toUpperCase() === 'INBOX' ? 'INBOX' : name);

  const sockets = new Set<net.Socket>();
  const mock: MockMail = {
    imapPort: 0,
    smtpPort: 0,
    hosts: (imapName, smtpName) => ({ [imapName]: `127.0.0.1:${mock.imapPort}`, [smtpName]: `127.0.0.1:${mock.smtpPort}` }),
    commands: [],
    credentials: [],
    plaintext: { imap: Buffer.alloc(0), smtp: Buffer.alloc(0) },
    appended: [],
    delivered: [],
    connections: { imap: 0, smtp: 0 },
    idle: { started: 0, ended: 0 },
    idling: () => idlers.size,
    dropIdle() {
      for (const idler of [...idlers]) idler.cut();
    },
    fault: {},
    addMessage(folder, raw, opts = {}) {
      const box = folderNamed(folder);
      if (box === undefined) throw new Error(`mock mail: no folder ${folder}`);
      const uid = box.uidNext;
      box.uidNext += 1;
      box.messages.push({
        uid,
        flags: new Set(opts.flags ?? []),
        raw: typeof raw === 'string' ? Buffer.from(raw, 'utf8') : Buffer.from(raw),
        date: opts.date ?? new Date(),
        ...(opts.claimedSize !== undefined ? { claimedSize: opts.claimedSize } : {}),
      });
      for (const idler of idlers) if (idler.folder === box) idler.tell(`* ${box.messages.length} EXISTS\r\n`);
      return uid;
    },
    messages: (folder) => folderNamed(folder)?.messages ?? [],
    renumber(folder) {
      const box = folderNamed(folder);
      if (box === undefined) return;
      validityCounter += 1;
      box.uidValidity = validityCounter;
      let uid = 1;
      for (const message of box.messages) {
        message.uid = uid;
        uid += 1;
      }
      box.uidNext = uid;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        let left = 2;
        const done = (): void => {
          left -= 1;
          if (left === 0) resolve();
        };
        imapServer.close(done);
        smtpServer.close(done);
      }),
  };

  const checkPassword = (username: string, password: string): boolean => Object.hasOwn(users, username) && users[username] === password;
  const checkToken = (username: string, token: string): boolean => Object.hasOwn(oauthTokens, username) && oauthTokens[username] === token;
  const parseXoauth2 = (b64: string): { username: string; token: string } => {
    const decoded = Buffer.from(b64, 'base64').toString('utf8');
    const fields = decoded.split('\x01');
    const field = (prefix: string): string => fields.find((part) => part.startsWith(prefix))?.slice(prefix.length) ?? '';
    return { username: field('user='), token: field('auth=Bearer ') };
  };
  const parsePlain = (b64: string): { username: string; password: string } => {
    const [, username = '', password = ''] = Buffer.from(b64, 'base64').toString('utf8').split('\0');
    return { username, password };
  };

  // ---------------------------------------------------------------------------
  // IMAP
  // ---------------------------------------------------------------------------

  const serveImap = (initial: net.Socket, startsSecure: boolean): void => {
    mock.connections.imap += 1;
    let socket = initial;
    let secure = startsSecure;
    let buffer = Buffer.alloc(0);
    let user: string | undefined;
    let selected: Folder | undefined;
    /** The message count this connection was last told for its selected folder. */
    let toldExists = 0;
    let parts: (string | Buffer)[] = [];
    let literalNeeded = -1;
    let continuation: ((line: string) => void) | undefined;
    sockets.add(initial);

    const send = (data: string | Buffer): void => {
      if (!socket.destroyed) socket.write(data);
    };
    const capabilities = (): string => {
      const caps = ['IMAP4rev1'];
      if (!secure && (imapMode === 'starttls' || imapMode === 'starttls-refused' || imapMode === 'starttls-injected')) caps.push('STARTTLS');
      if (!secure) caps.push(...(options.imap?.plaintextExtraCapabilities ?? []));
      if (feature.loginDisabled) caps.push('LOGINDISABLED');
      if (feature.authPlain) caps.push('AUTH=PLAIN');
      if (feature.xoauth2) caps.push('AUTH=XOAUTH2');
      if (feature.saslIr) caps.push('SASL-IR');
      if (feature.literalPlus) caps.push('LITERAL+');
      if (feature.move) caps.push('MOVE');
      if (feature.uidplus) caps.push('UIDPLUS');
      if (feature.specialUse) caps.push('SPECIAL-USE');
      if (feature.idle) caps.push('IDLE');
      return caps.join(' ');
    };

    const onData = (chunk: Buffer): void => {
      if (!secure) mock.plaintext.imap = Buffer.concat([mock.plaintext.imap, chunk]);
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (literalNeeded >= 0) {
          if (buffer.length < literalNeeded) return;
          parts.push(buffer.subarray(0, literalNeeded));
          buffer = buffer.subarray(literalNeeded);
          literalNeeded = -1;
        }
        const end = buffer.indexOf('\r\n');
        if (end === -1) return;
        const line = buffer.subarray(0, end).toString('utf8');
        buffer = buffer.subarray(end + 2);
        if (continuation !== undefined) {
          const handler = continuation;
          continuation = undefined;
          handler(line);
          continue;
        }
        const literal = /\{(\d+)(\+?)\}$/.exec(line);
        if (literal !== null) {
          parts.push(line.slice(0, literal.index));
          literalNeeded = Number(literal[1]);
          if (literal[2] !== '+') send('+ Ready for literal data\r\n');
          continue;
        }
        parts.push(line);
        const command = parts;
        parts = [];
        handle(command);
      }
    };
    const listen = (target: net.Socket): void => {
      target.on('data', onData);
      target.on('error', () => undefined);
      target.on('close', () => sockets.delete(target));
    };

    const authResult = (tag: string, mechanism: string, username: string, secret: string, ok: boolean): void => {
      mock.credentials.push({ protocol: 'imap', mechanism, username, secret, secure, ok });
      if (ok) {
        user = username;
        send(`${tag} OK [CAPABILITY ${capabilities()}] Signed in\r\n`);
      } else {
        send(`${tag} NO ${options.imap?.authFailure ?? '[AUTHENTICATIONFAILED] Invalid credentials'}\r\n`);
      }
    };

    const fetchLine = (box: Folder, message: MockMessage, items: string, withUid: boolean): Buffer[] => {
      const seq = box.messages.indexOf(message) + 1;
      const fields: (string | Buffer)[] = [];
      const upper = items.toUpperCase();
      if (withUid || upper.includes('UID')) fields.push(`UID ${message.uid}`);
      if (upper.includes('FLAGS')) fields.push(`FLAGS (${[...message.flags].join(' ')})`);
      if (upper.includes('INTERNALDATE')) fields.push(`INTERNALDATE "${internalDate(message.date)}"`);
      if (upper.includes('RFC822.SIZE')) fields.push(`RFC822.SIZE ${message.claimedSize ?? message.raw.length}`);
      const out: Buffer[] = [Buffer.from(`* ${seq} FETCH (`)];
      fields.forEach((field, index) => out.push(Buffer.from(`${index > 0 ? ' ' : ''}${field as string}`)));
      const body = /BODY(?:\.PEEK)?\[(HEADER)?\]/i.exec(items);
      if (body !== null) {
        let bytes = message.raw;
        if (body[1] !== undefined) {
          const cut = bytes.indexOf('\r\n\r\n');
          bytes = cut === -1 ? bytes : bytes.subarray(0, cut + 4);
        } else if (!/PEEK/i.test(items)) {
          message.flags.add('\\Seen');
        }
        out.push(Buffer.from(`${fields.length > 0 ? ' ' : ''}BODY[${body[1] !== undefined ? 'HEADER' : ''}] {${bytes.length}}\r\n`));
        out.push(bytes);
      }
      out.push(Buffer.from(')\r\n'));
      return out;
    };

    const search = (box: Folder, criteria: Token[]): number[] => {
      const max = box.uidNext - 1;
      let pool = box.messages;
      for (let i = 0; i < criteria.length; i += 1) {
        const key = text(criteria[i]).toUpperCase();
        if (key === 'ALL') continue;
        if (key === 'SINCE') {
          const from = parseSearchDate(text(criteria[i + 1]));
          pool = pool.filter((m) => Date.UTC(m.date.getUTCFullYear(), m.date.getUTCMonth(), m.date.getUTCDate()) >= from);
          i += 1;
        } else if (key === 'UID') {
          const set = text(criteria[i + 1]);
          // RFC 3501: "n:*" always includes the highest UID, even when it is below n.
          const top = Math.max(0, ...box.messages.map((m) => m.uid));
          pool = pool.filter((m) => inSet(set, m.uid, top) || (set.endsWith(':*') && m.uid === top && max >= 0));
          i += 1;
        } else if (key === 'HEADER') {
          const name = text(criteria[i + 1]).toLowerCase();
          const value = text(criteria[i + 2]).toLowerCase();
          pool = pool.filter((m) => {
            const head = m.raw.toString('latin1').split('\r\n\r\n')[0] ?? '';
            return head.split('\r\n').some((line) => line.toLowerCase().startsWith(`${name}:`) && line.toLowerCase().includes(value));
          });
          i += 2;
        } else if (key === 'UNSEEN') {
          pool = pool.filter((m) => !m.flags.has('\\Seen'));
        }
      }
      return pool.map((m) => m.uid);
    };

    const handle = (command: (string | Buffer)[]): void => {
      const tokens = tokenize(command);
      const tag = text(tokens[0]);
      let name = text(tokens[1]).toUpperCase();
      let args = tokens.slice(2);
      const isSignIn = name === 'LOGIN' || name === 'AUTHENTICATE';
      mock.commands.push({
        protocol: 'imap',
        secure,
        line: command.map((part) => (typeof part === 'string' ? part : isSignIn ? `{${part.toString('utf8')}}` : `{${part.length} bytes}`)).join(''),
      });
      const ok = (message = 'done'): void => send(`${tag} OK ${message}\r\n`);
      const no = (message: string): void => send(`${tag} NO ${message}\r\n`);
      const bad = (message: string): void => send(`${tag} BAD ${message}\r\n`);

      if (name === 'CAPABILITY') {
        send(`* CAPABILITY ${capabilities()}\r\n`);
        return ok();
      }
      if (name === 'LOGOUT') {
        send('* BYE Logging out\r\n');
        ok();
        socket.end();
        return;
      }
      if (name === 'STARTTLS') {
        if (secure || imapMode === 'tls' || imapMode === 'plaintext' || imapMode === 'starttls-stripped') return bad('STARTTLS is not available');
        if (imapMode === 'starttls-refused') return no('TLS is not available right now');
        const plain = socket;
        plain.removeListener('data', onData);
        // The injected line rides in the same packet as the go-ahead, before any encryption exists.
        plain.write(imapMode === 'starttls-injected' ? `${tag} OK Begin TLS\r\n* CAPABILITY IMAP4rev1 AUTH=PLAIN LOGIN\r\n` : `${tag} OK Begin TLS\r\n`);
        const upgraded = new tls.TLSSocket(plain, { isServer: true, secureContext });
        sockets.add(upgraded);
        socket = upgraded;
        secure = true;
        buffer = Buffer.alloc(0);
        listen(upgraded);
        return;
      }
      if (name === 'LOGIN') {
        if (feature.loginDisabled) return no('LOGIN is disabled');
        const username = text(args[0]);
        const password = text(args[1]);
        return authResult(tag, 'LOGIN', username, password, checkPassword(username, password));
      }
      if (name === 'AUTHENTICATE') {
        const mechanism = text(args[0]).toUpperCase();
        const finish = (payload: string): void => {
          if (mechanism === 'PLAIN' && feature.authPlain) {
            const { username, password } = parsePlain(payload);
            authResult(tag, 'PLAIN', username, password, checkPassword(username, password));
          } else if (mechanism === 'XOAUTH2' && feature.xoauth2) {
            const { username, token } = parseXoauth2(payload);
            if (checkToken(username, token)) return authResult(tag, 'XOAUTH2', username, token, true);
            // XOAUTH2 describes its refusal in a challenge and waits for an empty reply.
            send(`+ ${Buffer.from('{"status":"401","schemes":"bearer"}').toString('base64')}\r\n`);
            continuation = () => authResult(tag, 'XOAUTH2', username, token, false);
          } else {
            no('Unsupported sign-in method');
          }
        };
        if (args[1] !== undefined) return finish(text(args[1]));
        send('+ \r\n');
        continuation = finish;
        return;
      }
      if (user === undefined) return no('Sign in first');

      const fault = mock.fault.imap;
      if (fault !== undefined && (mock.fault.imapCommand === undefined || command.join(' ').toUpperCase().includes(mock.fault.imapCommand.toUpperCase()))) {
        if (fault === 'throttle') return no('[THROTTLED] Too many requests, slow down');
        if (fault === 'unavailable') return no('[UNAVAILABLE] Temporary failure');
        if (fault === 'inuse') return no('[INUSE] Mailbox is locked by another session');
        if (fault === 'hang') return;
        if (fault === 'bye') {
          send('* BYE [UNAVAILABLE] Server shutting down\r\n');
          socket.destroy();
          return;
        }
      }

      if (name === 'NOOP') return ok();
      if (name === 'LIST') {
        for (const folder of folders.values()) {
          const attrs = [folder.noSelect === true ? '\\Noselect' : '\\HasNoChildren', ...(feature.specialUse && folder.specialUse !== undefined ? [folder.specialUse] : [])];
          send(`* LIST (${attrs.join(' ')}) "/" "${folder.name}"\r\n`);
        }
        return ok();
      }
      if (name === 'SELECT' || name === 'EXAMINE') {
        const box = folderNamed(text(args[0]));
        if (box === undefined || box.noSelect === true) return no('[NONEXISTENT] No such mailbox');
        selected = box;
        toldExists = box.messages.length;
        send(`* ${box.messages.length} EXISTS\r\n* 0 RECENT\r\n* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)\r\n`);
        send(`* OK [PERMANENTFLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft${feature.keywords ? ' \\*' : ''})] Flags permitted\r\n`);
        send(`* OK [UIDVALIDITY ${box.uidValidity}] UIDs valid\r\n* OK [UIDNEXT ${box.uidNext}] Predicted next UID\r\n`);
        return send(`${tag} OK [${name === 'SELECT' ? 'READ-WRITE' : 'READ-ONLY'}] ${name} completed\r\n`);
      }
      if (name === 'APPEND') {
        const box = folderNamed(text(args[0]));
        if (box === undefined) return no('[TRYCREATE] No such mailbox');
        const flags = args.find((token) => token.kind === 'list');
        const body = args.find((token) => token.kind === 'literal');
        if (body === undefined || body.kind !== 'literal') return bad('APPEND needs a message');
        const flagList = flags !== undefined ? text(flags).split(' ').filter((f) => f !== '') : [];
        const uid = mock.addMessage(box.name, body.value, { flags: flagList });
        mock.appended.push({ folder: box.name, flags: flagList, raw: Buffer.from(body.value) });
        return send(feature.uidplus ? `${tag} OK [APPENDUID ${box.uidValidity} ${uid}] APPEND completed\r\n` : `${tag} OK APPEND completed\r\n`);
      }

      if (name === 'IDLE') {
        if (!feature.idle) return bad('Unknown command');
        if (selected === undefined) return bad('No mailbox selected');
        mock.idle.started += 1;
        const watched = selected;
        const idler = {
          folder: watched,
          tell: (line: string): void => {
            toldExists = watched.messages.length;
            send(line);
          },
          cut: (): void => void (idlers.delete(idler), socket.destroy()),
        };
        idlers.add(idler);
        socket.once('close', () => idlers.delete(idler));
        send('+ idling\r\n');
        // As a real server does: what arrived while this connection was not waiting is said as soon as it waits again.
        if (watched.messages.length !== toldExists) idler.tell(`* ${watched.messages.length} EXISTS\r\n`);
        continuation = (line) => {
          idlers.delete(idler);
          if (line.trim().toUpperCase() !== 'DONE') return bad('Expected DONE');
          mock.idle.ended += 1;
          ok('IDLE terminated');
        };
        return;
      }

      let byUid = false;
      if (name === 'UID') {
        byUid = true;
        name = text(args[0]).toUpperCase();
        args = args.slice(1);
      }
      if (selected === undefined) return bad('No mailbox selected');
      const box = selected;
      const top = Math.max(0, ...box.messages.map((m) => m.uid));
      const pick = (set: string): MockMessage[] => box.messages.filter((m, index) => inSet(set, byUid ? m.uid : index + 1, byUid ? top : box.messages.length));

      if (name === 'SEARCH') {
        const found = search(box, args);
        return void (send(`* SEARCH${found.length > 0 ? ` ${found.join(' ')}` : ''}\r\n`), ok('SEARCH completed'));
      }
      if (name === 'FETCH') {
        const items = text(args[1]);
        for (const message of pick(text(args[0]))) {
          const out = Buffer.concat(fetchLine(box, message, items, byUid));
          if (fault === 'drop-mid-fetch' && /BODY/i.test(items)) {
            socket.write(out.subarray(0, Math.floor(out.length / 2)), () => socket.destroy());
            return;
          }
          send(out);
        }
        return ok('FETCH completed');
      }
      if (name === 'STORE') {
        const mode = text(args[1]).toUpperCase();
        const flags = text(args[2]).split(' ').filter((f) => f !== '');
        if (!feature.keywords && flags.some((f) => !f.startsWith('\\'))) return no('Keywords are not supported');
        for (const message of pick(text(args[0]))) {
          if (mode.startsWith('+')) for (const f of flags) message.flags.add(f);
          else if (mode.startsWith('-')) for (const f of flags) message.flags.delete(f);
          else message.flags = new Set(flags);
          if (!mode.includes('.SILENT')) send(`* ${box.messages.indexOf(message) + 1} FETCH (UID ${message.uid} FLAGS (${[...message.flags].join(' ')}))\r\n`);
        }
        return ok('STORE completed');
      }
      if (name === 'COPY' || name === 'MOVE') {
        if (name === 'MOVE' && !feature.move) return bad('Unknown command');
        const target = folderNamed(text(args[1]));
        if (target === undefined) return no('[TRYCREATE] No such mailbox');
        for (const message of pick(text(args[0]))) {
          const uid = target.uidNext;
          target.uidNext += 1;
          target.messages.push({ ...message, uid, flags: new Set(message.flags) });
          if (name === 'MOVE') {
            const seq = box.messages.indexOf(message) + 1;
            box.messages.splice(seq - 1, 1);
            send(`* ${seq} EXPUNGE\r\n`);
          }
        }
        return ok(`${name} completed`);
      }
      if (name === 'EXPUNGE') {
        if (byUid && !feature.uidplus) return bad('Unknown command');
        const only = byUid ? text(args[0]) : undefined;
        for (const message of [...box.messages]) {
          if (!message.flags.has('\\Deleted')) continue;
          if (only !== undefined && !inSet(only, message.uid, top)) continue;
          const seq = box.messages.indexOf(message) + 1;
          box.messages.splice(seq - 1, 1);
          send(`* ${seq} EXPUNGE\r\n`);
        }
        return ok('EXPUNGE completed');
      }
      return bad('Unknown command');
    };

    listen(initial);
    if (mock.fault.imap !== 'hang-greeting') send(`* OK [CAPABILITY ${capabilities()}] Mock IMAP ready\r\n`);
  };

  // ---------------------------------------------------------------------------
  // SMTP
  // ---------------------------------------------------------------------------

  const serveSmtp = (initial: net.Socket, startsSecure: boolean): void => {
    mock.connections.smtp += 1;
    let socket = initial;
    let secure = startsSecure;
    let buffer = Buffer.alloc(0);
    let authed = false;
    let from: string | undefined;
    let to: string[] = [];
    let inData = false;
    let continuation: ((line: string) => void) | undefined;
    sockets.add(initial);

    const send = (line: string): void => {
      if (!socket.destroyed) socket.write(`${line}\r\n`);
    };
    const authResult = (mechanism: string, username: string, secret: string, ok: boolean): void => {
      mock.credentials.push({ protocol: 'smtp', mechanism, username, secret, secure, ok });
      authed = ok;
      send(ok ? '235 2.7.0 Signed in' : (options.smtp?.authFailure ?? '535 5.7.8 Sign-in failed'));
    };

    const handle = (line: string): void => {
      mock.commands.push({ protocol: 'smtp', secure, line });
      const upper = line.toUpperCase();
      if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
        const lines = ['mock.smtp.test'];
        if (!secure && (smtpMode === 'starttls' || smtpMode === 'starttls-refused' || smtpMode === 'starttls-injected')) lines.push('STARTTLS');
        const offered = secure ? smtpAuth : (options.smtp?.plaintextAuth ?? smtpAuth);
        if (offered.length > 0) lines.push(`AUTH ${offered.join(' ')}`);
        lines.push('8BITMIME', 'SMTPUTF8');
        if (options.smtp?.sizeLimit !== undefined) lines.push(`SIZE ${options.smtp.sizeLimit}`);
        lines.forEach((entry, index) => send(`250${index === lines.length - 1 ? ' ' : '-'}${entry}`));
        return;
      }
      if (upper === 'STARTTLS') {
        if (secure || smtpMode === 'tls' || smtpMode === 'plaintext' || smtpMode === 'starttls-stripped') return send('502 5.5.1 STARTTLS is not available');
        if (smtpMode === 'starttls-refused') return send('454 4.7.0 TLS is not available right now');
        const plain = socket;
        plain.removeListener('data', onData);
        plain.write(smtpMode === 'starttls-injected' ? '220 2.0.0 Ready to start TLS\r\n250-mock.smtp.test\r\n250 AUTH PLAIN LOGIN\r\n' : '220 2.0.0 Ready to start TLS\r\n');
        const upgraded = new tls.TLSSocket(plain, { isServer: true, secureContext });
        sockets.add(upgraded);
        socket = upgraded;
        secure = true;
        buffer = Buffer.alloc(0);
        listen(upgraded);
        return;
      }
      if (upper.startsWith('AUTH ')) {
        const [, mechanismRaw = '', initialResponse] = line.split(' ');
        const mechanism = mechanismRaw.toUpperCase();
        if (!(smtpAuth as string[]).includes(mechanism)) return send('504 5.5.4 Unsupported sign-in method');
        if (mechanism === 'PLAIN') {
          const finish = (payload: string): void => {
            const { username, password } = parsePlain(payload);
            authResult('PLAIN', username, password, checkPassword(username, password));
          };
          if (initialResponse !== undefined) return finish(initialResponse);
          send('334 ');
          continuation = finish;
          return;
        }
        if (mechanism === 'LOGIN') {
          send(`334 ${Buffer.from('Username:').toString('base64')}`);
          continuation = (userLine) => {
            send(`334 ${Buffer.from('Password:').toString('base64')}`);
            continuation = (passLine) => {
              const username = Buffer.from(userLine, 'base64').toString('utf8');
              const password = Buffer.from(passLine, 'base64').toString('utf8');
              authResult('LOGIN', username, password, checkPassword(username, password));
            };
          };
          return;
        }
        const { username, token } = parseXoauth2(initialResponse ?? '');
        if (checkToken(username, token)) return authResult('XOAUTH2', username, token, true);
        send(`334 ${Buffer.from('{"status":"401","schemes":"bearer"}').toString('base64')}`);
        continuation = () => authResult('XOAUTH2', username, token, false);
        return;
      }
      if (upper === 'QUIT') {
        send('221 2.0.0 Bye');
        socket.end();
        return;
      }
      if (upper === 'RSET') {
        from = undefined;
        to = [];
        return send('250 2.0.0 Reset');
      }
      if (upper === 'NOOP') return send('250 2.0.0 OK');
      if (!authed) return send('530 5.7.0 Sign in first');
      if (upper.startsWith('MAIL FROM:')) {
        if (mock.fault.smtp === 'hang') return;
        if (mock.fault.smtp === 'throttle') return send('451 4.7.0 Too many messages, try again later');
        from = /<([^>]*)>/.exec(line)?.[1] ?? '';
        to = [];
        return send('250 2.1.0 Sender OK');
      }
      if (upper.startsWith('RCPT TO:')) {
        if (from === undefined) return send('503 5.5.1 MAIL first');
        const address = /<([^>]*)>/.exec(line)?.[1] ?? '';
        if (rejected.has(address)) return send('550 5.1.1 No such user');
        to.push(address);
        return send('250 2.1.5 Recipient OK');
      }
      if (upper === 'DATA') {
        if (from === undefined || to.length === 0) return send('503 5.5.1 RCPT first');
        inData = true;
        return send('354 End data with <CR><LF>.<CR><LF>');
      }
      send('500 5.5.2 Unknown command');
    };

    const onData = (chunk: Buffer): void => {
      if (!secure) mock.plaintext.smtp = Buffer.concat([mock.plaintext.smtp, chunk]);
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (inData) {
          const startsWithEnd = buffer.length >= 3 && buffer.subarray(0, 3).toString('latin1') === '.\r\n';
          const end = startsWithEnd ? -2 : buffer.indexOf('\r\n.\r\n');
          if (end === -1) return;
          const stuffed = end === -2 ? Buffer.alloc(0) : buffer.subarray(0, end + 2);
          buffer = buffer.subarray(end + 5);
          inData = false;
          if (mock.fault.smtp === 'drop-at-data') {
            socket.destroy();
            return;
          }
          // Undo dot-stuffing, as a receiving server does.
          mock.delivered.push({ from: from ?? '', to: [...to], raw: unstuff(stuffed) });
          from = undefined;
          to = [];
          send('250 2.0.0 Message accepted');
          continue;
        }
        const end = buffer.indexOf('\r\n');
        if (end === -1) return;
        const line = buffer.subarray(0, end).toString('utf8');
        buffer = buffer.subarray(end + 2);
        if (continuation !== undefined) {
          const handler = continuation;
          continuation = undefined;
          mock.commands.push({ protocol: 'smtp', secure, line });
          handler(line);
          continue;
        }
        handle(line);
      }
    };
    const listen = (target: net.Socket): void => {
      target.on('data', onData);
      target.on('error', () => undefined);
      target.on('close', () => sockets.delete(target));
    };
    listen(initial);
    if (mock.fault.smtp !== 'hang-greeting') send('220 mock.smtp.test ESMTP ready');
  };

  const makeServer = (mode: MockTlsMode, serve: (socket: net.Socket, secure: boolean) => void): net.Server =>
    mode === 'tls'
      ? tls.createServer({ key: options.certificate.key, cert: options.certificate.cert }, (socket) => serve(socket, true)).on('tlsClientError', () => undefined)
      : net.createServer((socket) => serve(socket, false));
  const imapServer = makeServer(imapMode, serveImap);
  const smtpServer = makeServer(smtpMode, serveSmtp);
  const listen = (server: net.Server): Promise<number> =>
    new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
    });
  mock.imapPort = await listen(imapServer);
  mock.smtpPort = await listen(smtpServer);
  return mock;
}

/** Removes the extra dot SMTP puts before a line that starts with one. */
function unstuff(stuffed: Buffer): Buffer {
  const out: number[] = [];
  let lineStart = true;
  for (let i = 0; i < stuffed.length; i += 1) {
    const byte = stuffed[i] ?? 0;
    if (lineStart && byte === 0x2e) {
      lineStart = false;
      continue;
    }
    out.push(byte);
    lineStart = byte === 0x0a;
  }
  return Buffer.from(out);
}
