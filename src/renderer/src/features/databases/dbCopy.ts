import { DatabaseConnector, defaultDbPort, SshTunnelConfig } from '../../../../shared/connectors';
import type { DatabaseEngine, DbCertificate, ConnectorSecretInput } from '../../../../shared/connectors';
import { ID_PATTERN } from '../../../../shared/ids';

/**
 * The words and the small decisions of the database forms, kept apart from
 * the components so they can be read and tested on their own.
 */

export interface EngineChoice {
  engine: DatabaseEngine;
  label: string;
  /** What has and has not been tried, so nobody takes "listed" for "proven". */
  note: string;
}

export const ENGINE_CHOICES: readonly EngineChoice[] = [
  { engine: 'sqlite', label: 'SQLite (a database file on this computer)', note: 'Tested with real SQLite files.' },
  {
    engine: 'postgresql',
    label: 'PostgreSQL',
    note: 'Tested with PostgreSQL 16 on a test machine. Not yet tried with hosted PostgreSQL services, so check the connection after you save.',
  },
  {
    engine: 'mysql',
    label: 'MySQL or MariaDB',
    note:
      'Tested with MySQL 8.4 and MariaDB 11.4 on a test machine. Not yet tried with hosted MySQL services, so check the connection after you save. ' +
      'It signs in with a user name and password, the usual way. MariaDB’s ed25519 and PAM sign-ins, Kerberos and LDAP are not supported.',
  },
  {
    engine: 'mssql',
    label: 'Microsoft SQL Server',
    note:
      'Tested with SQL Server 2022 on a test machine. Not yet tried with Azure SQL, so check the connection after you save. ' +
      'It signs in with a SQL Server user name and password only. Signing in with a Windows account (integrated sign-in) or with Microsoft Entra ID is not supported: ask for a SQL Server login instead. ' +
      'For a named instance, enter that instance’s own port.',
  },
];

export const engineChoice = (engine: DatabaseEngine): EngineChoice => ENGINE_CHOICES.find((choice) => choice.engine === engine) ?? (ENGINE_CHOICES[0] as EngineChoice);

export interface LoginAdvice {
  intro: string;
  /** Commands for whoever looks after the database, to run there. Empty for a database that is a file. */
  commands: string[];
  after: string;
}

/**
 * Why and how to give waivebot a login that can only read. This is the one
 * protection the database itself enforces; everything waivebot does on top
 * of it is a second line.
 */
export const READ_ONLY_ADVICE: Readonly<Record<DatabaseEngine, LoginAdvice>> = {
  sqlite: {
    intro:
      'A SQLite database is a single file. waivebot opens it for reading only unless you allow changes below. If another program writes to this file all day, consider pointing waivebot at a copy: a long question can make that program wait.',
    commands: [],
    after: 'Nothing has to be set up in the database itself.',
  },
  postgresql: {
    intro:
      'Give waivebot its own login that can only read. Then nothing a bot does can change your data, whatever else goes wrong. Ask whoever looks after the database to run this there, with your own database name and a long password:',
    commands: [
      "CREATE ROLE waivebot_reader LOGIN PASSWORD 'choose-a-long-password';",
      'GRANT CONNECT ON DATABASE your_database TO waivebot_reader;',
      'GRANT USAGE ON SCHEMA public TO waivebot_reader;',
      'GRANT SELECT ON ALL TABLES IN SCHEMA public TO waivebot_reader;',
      'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO waivebot_reader;',
    ],
    after: 'Then enter waivebot_reader as the user name here.',
  },
  mysql: {
    intro:
      'Give waivebot its own login that can only read. Then nothing a bot does can change your data, whatever else goes wrong. Ask whoever looks after the database to run this there, with your own database name and a long password:',
    commands: ["CREATE USER 'waivebot_reader'@'%' IDENTIFIED BY 'choose-a-long-password';", "GRANT SELECT ON your_database.* TO 'waivebot_reader'@'%';"],
    after: 'Then enter waivebot_reader as the user name here.',
  },
  mssql: {
    intro:
      'Give waivebot its own login that can only read. This matters more for SQL Server than for the other kinds: it has no switch that makes a connection read-only, so the login is the one protection the database itself enforces. ' +
      'waivebot still checks every statement before sending it and undoes whatever a question did, but those are second lines. Ask whoever looks after the database to run this there, with your own database name and a long password:',
    commands: [
      "CREATE LOGIN waivebot_reader WITH PASSWORD = 'choose-a-long-password';",
      'USE your_database;',
      'CREATE USER waivebot_reader FOR LOGIN waivebot_reader;',
      'ALTER ROLE db_datareader ADD MEMBER waivebot_reader;',
    ],
    after: 'Then enter waivebot_reader as the user name here.',
  },
};

export const COPY = {
  allowWrites: 'Allow changes',
  allowWritesOff: 'Off: bots can only look things up. Statements that would change anything are refused.',
  allowWritesWarning:
    'With this on, a bot can ask to add, change or delete data and tables. You are shown the exact statement every time and nothing runs until you say yes; there is no "always allow". The one exception is a bot you set to Full auto on the Bots page, whose changes run without asking. A wrong yes can still lose data, and waivebot cannot undo it. Keep a backup, and leave this off unless you need it.',
  rowLimit: 'Most rows returned for one question',
  rowLimitHelp: 'A longer result is cut here, and the bot is told it was cut.',
  timeLimit: 'Longest a question may run (seconds)',
  timeLimitHelp: 'A question that takes longer is stopped.',
  noTls:
    'Without encryption, the password and your data cross the network readable by anyone on it. waivebot only allows this for a database on your own network (or through the secure tunnel below).',
  tunnelToggle: 'Reach it through another computer (SSH)',
  tunnelHelp:
    'Use this when the database only answers computers inside your office. waivebot signs in to one computer there over a secure connection (SSH) and reaches the database from it. The connection is opened for each question and closed straight after.',
  tunnelUntested: 'Tested with a test server on this machine. Not yet tried with real office servers, so check the connection after you save.',
  probe: 'Check this server',
  probeHelp:
    'waivebot asks the server for its security key and shows you its fingerprint. Compare it with the fingerprint the person who runs that computer gives you. If they match, confirm: from then on waivebot refuses to talk to anything that presents a different key.',
  confirm: 'This is the right server',
  pinned: 'Confirmed. waivebot will only connect to the server with this key.',
  mustConfirm: 'Check the server and confirm its fingerprint before saving.',
  secretsLater: 'Passwords and keys are entered after saving, under "Sign-in details". They are kept in the app’s safe and are never shown again.',
  certTitle: 'Trust this one certificate for this database?',
  certBody:
    'The server’s security certificate could not be checked the usual way. That is normal for a database that made its own certificate, and it is also what an impostor in between would look like. ' +
    'Only trust it if the fingerprint below matches the one shown on the server itself, or given to you by whoever runs it. waivebot will then accept exactly this certificate for this connection and refuse any other.',
  certChanged: 'This is not the certificate you trusted before. Only trust the new one if you know the server’s certificate was replaced on purpose.',
  certTrust: 'Trust this certificate',
  certAfter: 'The saved password is tied to the server it was entered for, so you will be asked to enter it again.',
  certTrusted: 'Saved. Enter the database password again, then check the connection.',
  certPinned: 'waivebot trusts one certificate for this server and refuses any other:',
  certForget: 'Stop trusting it',
  noBot: 'No bot has this connection switched on yet. Switch it on for a bot first; the sign-in details are kept per bot.',
} as const;

/** What the form holds while it is being filled in. Numbers are text until checked. */
export interface EditorDraft {
  name: string;
  engine: DatabaseEngine;
  file: string;
  host: string;
  port: string;
  database: string;
  username: string;
  tls: 'verify' | 'off';
  /** SHA-256 of the one certificate the owner chose to trust for this server. Empty when there is none. */
  tlsPin: string;
  allowWrites: boolean;
  maxRows: string;
  timeoutSeconds: string;
  tunnelOn: boolean;
  tunnelHost: string;
  tunnelPort: string;
  tunnelUser: string;
  tunnelAuth: 'key' | 'password';
  /** The fingerprint the owner confirmed. Empty until they have. */
  tunnelFingerprint: string;
}

export function draftOf(connector?: DatabaseConnector): EditorDraft {
  return {
    name: connector?.name ?? '',
    engine: connector?.engine ?? 'sqlite',
    file: connector?.file ?? '',
    host: connector?.host ?? '',
    port: connector?.port !== undefined ? String(connector.port) : '',
    database: connector?.database ?? '',
    username: connector?.username ?? '',
    tls: connector?.tls ?? 'verify',
    tlsPin: connector?.tlsPinnedCertSha256 ?? '',
    // Off unless the owner already switched it on for this connection.
    allowWrites: connector?.allowWrites ?? false,
    maxRows: String(connector?.maxRows ?? 200),
    timeoutSeconds: String(Math.round((connector?.timeoutMs ?? 15_000) / 1000)),
    tunnelOn: connector?.tunnel !== undefined,
    tunnelHost: connector?.tunnel?.host ?? '',
    tunnelPort: String(connector?.tunnel?.port ?? 22),
    tunnelUser: connector?.tunnel?.username ?? '',
    tunnelAuth: connector?.tunnel?.auth ?? 'key',
    tunnelFingerprint: connector?.tunnel?.hostKeyFingerprint ?? '',
  };
}

/** A change to the form. Naming another server forgets the confirmed fingerprint or the trusted certificate: it belonged to the old one. */
export function editDraft(draft: EditorDraft, change: Partial<EditorDraft>): EditorDraft {
  const next = { ...draft, ...change };
  const elsewhere = next.host.trim().toLowerCase() !== draft.host.trim().toLowerCase() || next.port.trim() !== draft.port.trim() || next.engine !== draft.engine || next.tls === 'off';
  if (elsewhere && change.tlsPin === undefined) next.tlsPin = '';
  const moved = next.tunnelHost.trim() !== draft.tunnelHost.trim() || next.tunnelPort.trim() !== draft.tunnelPort.trim();
  if (moved && change.tunnelFingerprint === undefined) next.tunnelFingerprint = '';
  return next;
}

export function wholeNumber(text: string, min: number, max: number): number | null {
  if (!/^\d{1,7}$/.test(text.trim())) return null;
  const value = Number(text.trim());
  return value >= min && value <= max ? value : null;
}

const HOST = /^[A-Za-z0-9.-]{1,253}$/;

/** What `probeHostKey` can be asked for, or why not yet. */
export function probeTarget(draft: EditorDraft): { host: string; port: number } | null {
  const host = draft.tunnelHost.trim();
  const port = wholeNumber(draft.tunnelPort, 1, 65535);
  return HOST.test(host) && port !== null ? { host, port } : null;
}

/** The first thing that stops the form from being saved, in plain words. Null when it can be saved. */
export function draftProblem(draft: EditorDraft): string | null {
  if (draft.name.trim() === '') return 'Give this connection a name.';
  if (draft.name.trim().length > 80) return 'The name is too long.';
  if (wholeNumber(draft.maxRows, 1, 5000) === null) return 'The row limit must be a whole number from 1 to 5,000.';
  if (wholeNumber(draft.timeoutSeconds, 1, 120) === null) return 'The time limit must be a whole number of seconds from 1 to 120.';
  if (draft.engine === 'sqlite') return draft.file.trim() === '' ? 'Choose the database file.' : null;
  if (!HOST.test(draft.host.trim())) return 'Enter the address of the database server (a name or a number like 192.168.1.20).';
  if (draft.port.trim() !== '' && wholeNumber(draft.port, 1, 65535) === null) return 'The port must be a whole number from 1 to 65,535.';
  if (draft.database.trim() === '') return 'Enter the name of the database.';
  if (draft.username.trim() === '') return 'Enter the user name of the database login.';
  if (draft.tunnelOn) {
    if (probeTarget(draft) === null) return 'Enter the address and port of the computer to go through.';
    if (draft.tunnelUser.trim() === '') return 'Enter the user name for the computer to go through.';
    if (!SshTunnelConfig.shape.hostKeyFingerprint.safeParse(draft.tunnelFingerprint).success) return COPY.mustConfirm;
  }
  return null;
}

/** An id for a new connection, from its name: short, plain, and not one already in use. */
export function newConnectorId(name: string, existing: readonly string[]): string {
  const base = name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20) || 'database';
  const taken = new Set(existing);
  if (!taken.has(base) && ID_PATTERN.test(base)) return base;
  for (let n = 2; n < 1000; n += 1) {
    const candidate = `${base.slice(0, 20)}-${n}`;
    if (!taken.has(candidate) && ID_PATTERN.test(candidate) && candidate.length <= 24) return candidate;
  }
  return `db-${Date.now().toString(36)}`;
}

/** The connection as it will be saved, or the reason it cannot be. An edited connection keeps its id and whether it is switched on. */
export function connectorFromDraft(draft: EditorDraft, existing: DatabaseConnector | undefined, takenIds: readonly string[]): { ok: true; connector: DatabaseConnector } | { ok: false; message: string } {
  const problem = draftProblem(draft);
  if (problem !== null) return { ok: false, message: problem };
  const server = draft.engine !== 'sqlite';
  const port = wholeNumber(draft.port, 1, 65535);
  const target = probeTarget(draft);
  const parsed = DatabaseConnector.safeParse({
    kind: 'database',
    id: existing?.id ?? newConnectorId(draft.name, takenIds),
    name: draft.name.trim(),
    enabled: existing?.enabled ?? true,
    engine: draft.engine,
    ...(server
      ? {
          host: draft.host.trim(),
          port: port ?? defaultDbPort(draft.engine),
          database: draft.database.trim(),
          username: draft.username.trim(),
          tls: draft.tls,
          ...(draft.tls === 'verify' && draft.tlsPin !== '' ? { tlsPinnedCertSha256: draft.tlsPin } : {}),
        }
      : { file: draft.file.trim() }),
    allowWrites: draft.allowWrites,
    maxRows: wholeNumber(draft.maxRows, 1, 5000),
    timeoutMs: (wholeNumber(draft.timeoutSeconds, 1, 120) ?? 15) * 1000,
    ...(server && draft.tunnelOn && target !== null
      ? { tunnel: { host: target.host, port: target.port, username: draft.tunnelUser.trim(), auth: draft.tunnelAuth, hostKeyFingerprint: draft.tunnelFingerprint } }
      : {}),
  });
  return parsed.success ? { ok: true, connector: parsed.data } : { ok: false, message: 'Some of what was entered cannot be saved. Check the fields and try again.' };
}

/** What the owner typed into the secret fields. Empty fields are left out, so saving never blanks a secret that was not retyped. */
export interface SecretDraft {
  dbPassword: string;
  tunnelKey: string;
  tunnelPassphrase: string;
  tunnelPassword: string;
}
export const EMPTY_SECRETS: SecretDraft = { dbPassword: '', tunnelKey: '', tunnelPassphrase: '', tunnelPassword: '' };

export function secretInputOf(draft: SecretDraft): ConnectorSecretInput | null {
  const input: ConnectorSecretInput = {};
  if (draft.dbPassword !== '') input.dbPassword = draft.dbPassword;
  if (draft.tunnelKey.trim() !== '') input.tunnelKey = draft.tunnelKey.endsWith('\n') ? draft.tunnelKey : `${draft.tunnelKey}\n`;
  if (draft.tunnelPassphrase !== '') input.tunnelPassphrase = draft.tunnelPassphrase;
  if (draft.tunnelPassword !== '') input.tunnelPassword = draft.tunnelPassword;
  return Object.keys(input).length === 0 ? null : input;
}

/** How one value of a result is shown in a table cell. */
export function cellText(value: unknown): string {
  if (value === null || value === undefined) return '(empty)';
  return typeof value === 'string' ? value : String(value);
}

/** A certificate fingerprint in pairs, the way servers and browsers print it, so the two can be compared by eye. */
export function fingerprintWords(sha256: string): string {
  return (sha256.toUpperCase().match(/.{1,2}/g) ?? []).join(':');
}

/** A refused certificate, line by line, for the owner to compare before trusting it. */
export function certificateLines(certificate: DbCertificate): { label: string; value: string }[] {
  const until = new Date(certificate.validTo);
  return [
    { label: 'Issued to', value: certificate.subject.slice(0, 200) || '(not stated)' },
    { label: 'Issued by', value: certificate.issuer.slice(0, 200) || '(not stated)' },
    { label: 'Valid until', value: Number.isNaN(until.getTime()) ? certificate.validTo.slice(0, 64) : until.toISOString().slice(0, 10) },
    { label: 'Fingerprint (SHA-256)', value: fingerprintWords(certificate.sha256) },
  ];
}
