import { join } from 'node:path';
import { createElement } from 'react';
import type { FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { describeApproval } from '../../../src/renderer/src/features/approvals/describe';
import { databaseWords, describeDbStatement } from '../../../src/renderer/src/features/databases/approvalText';
import {
  cellText,
  certificateLines,
  connectorFromDraft,
  COPY,
  draftOf,
  draftProblem,
  editDraft,
  ENGINE_CHOICES,
  fingerprintWords,
  newConnectorId,
  probeTarget,
  READ_ONLY_ADVICE,
  secretInputOf,
  wholeNumber,
} from '../../../src/renderer/src/features/databases/dbCopy';
import { DatabaseConnector, dbTarget } from '../../../src/shared/connectors';
import type { DbStatementPayload } from '../../../src/shared/connectors';
import { connectorOf } from './rig';

import type { ConnectorSecretInput, ConnectorTestResult, ConnectorVerifyResult, DatabaseEngine, DbSchema } from '../../../src/shared/connectors';

// The components are .tsx files, which the type check of the tests does not read: they are loaded by path, and
// their props are restated here.
const FEATURE = join(__dirname, '..', '..', '..', 'src', 'renderer', 'src', 'features', 'databases');
interface EditorProps {
  connector?: DatabaseConnector;
  onSave: (connector: DatabaseConnector) => void;
  onCancel: () => void;
  onSecrets?: (input: ConnectorSecretInput) => void;
}
const editorModule = (await import(join(FEATURE, 'DatabaseConnectorEditor.tsx'))) as {
  DatabaseConnectorEditor: FunctionComponent<EditorProps>;
  LoginAdviceBox: FunctionComponent<{ engine: DatabaseEngine }>;
};
const toolsModule = (await import(join(FEATURE, 'DatabaseTools.tsx'))) as {
  DatabaseTools: FunctionComponent<{ connector: DatabaseConnector }>;
  CertificateChoice: FunctionComponent<{ result: ConnectorVerifyResult; onTrust?: (sha256: string) => void }>;
  ResultTable: FunctionComponent<{ result: ConnectorTestResult }>;
  SchemaList: FunctionComponent<{ schema: DbSchema }>;
};
const { DatabaseConnectorEditor, LoginAdviceBox } = editorModule;
const { CertificateChoice, DatabaseTools, ResultTable, SchemaList } = toolsModule;

const FINGERPRINT = `SHA256:${'A'.repeat(43)}`;
const noop = (): void => undefined;
const editorHtml = (connector?: DatabaseConnector, withSecrets = false): string =>
  renderToStaticMarkup(createElement(DatabaseConnectorEditor, { ...(connector !== undefined ? { connector } : {}), onSave: noop, onCancel: noop, ...(withSecrets ? { onSecrets: noop } : {}) }));

const pg = (extra: Partial<DatabaseConnector> = {}): DatabaseConnector => connectorOf({ engine: 'postgresql', host: 'db.office.test', port: 5432, database: 'shop', username: 'waivebot_reader', ...extra });

describe('C3 the database connection form', () => {
  it('C3 a new connection starts as SQLite, read-only, with the usual limits, and shows the file chooser', () => {
    const html = editorHtml();
    for (const id of ['db-engine', 'db-file-pick', 'db-allow-writes', 'db-max-rows', 'db-save']) expect(html, id).toContain(`data-testid="${id}"`);
    // Server fields and the tunnel belong to databases that are servers.
    for (const id of ['db-host', 'db-tunnel-toggle']) expect(html, id).not.toContain(`data-testid="${id}"`);
    expect(html).toMatch(/<input data-testid="db-allow-writes" type="checkbox"\/>/);
    expect(html).toContain(COPY.allowWritesOff);
    expect(html).toContain('value="200"');
    expect(html).toContain('No file chosen yet');
    expect(draftOf()).toMatchObject({ engine: 'sqlite', allowWrites: false, maxRows: '200', timeoutSeconds: '15', tunnelOn: false, tls: 'verify' });
  });

  it('C3 every kind of database can be chosen, and each says what was tried and what is not supported', () => {
    const html = editorHtml();
    for (const [value, label] of [['sqlite', 'SQLite (a database file on this computer)'], ['postgresql', 'PostgreSQL'], ['mysql', 'MySQL or MariaDB'], ['mssql', 'Microsoft SQL Server']]) {
      expect(html).toContain(`<option value="${value}"${value === 'sqlite' ? ' selected=""' : ''}>${label}</option>`);
    }
    expect(html).not.toContain('disabled');
    expect(html).not.toContain('not available');
    expect(ENGINE_CHOICES.map((choice) => choice.engine)).toEqual(['sqlite', 'postgresql', 'mysql', 'mssql']);
    // What was tried, and with what: nobody should take "listed" for "proven everywhere".
    const note = (engine: DatabaseEngine): string => ENGINE_CHOICES.find((choice) => choice.engine === engine)?.note ?? '';
    expect(note('mysql')).toContain('Tested with MySQL 8.4 and MariaDB 11.4');
    expect(note('mysql')).toContain('Not yet tried with hosted MySQL services');
    expect(note('mysql')).toContain('ed25519 and PAM sign-ins, Kerberos and LDAP are not supported');
    expect(note('mssql')).toContain('Tested with SQL Server 2022');
    expect(note('mssql')).toContain('Not yet tried with Azure SQL');
    // Windows sign-in is out of scope, and the page says so where the owner chooses SQL Server.
    expect(note('mssql')).toContain('Signing in with a Windows account (integrated sign-in) or with Microsoft Entra ID is not supported');
    const sqlServer = editorHtml(connectorOf({ engine: 'mssql', host: 'db.office.test', database: 'tills', username: 'waivebot_reader' }));
    expect(sqlServer).toContain('data-testid="db-engine-note"');
    expect(sqlServer).toContain('Signing in with a Windows account (integrated sign-in) or with Microsoft Entra ID is not supported');
    // Such a connection can be saved, with the engine's own default port.
    for (const [engine, port] of [['mysql', 3306], ['mssql', 1433]] as const) {
      expect(draftProblem({ ...draftOf(pg()), engine })).toBeNull();
      const built = connectorFromDraft({ ...draftOf(pg()), engine, port: '' }, undefined, []);
      expect(built.ok && [built.connector.engine, built.connector.port]).toEqual([engine, port]);
    }
    // Its tools panel offers the same things as PostgreSQL's (here: nothing yet, because no bot has it switched on).
    const tools = renderToStaticMarkup(createElement(DatabaseTools, { connector: connectorOf({ engine: 'mssql', host: 'h', database: 'd', username: 'u' }) }));
    expect(tools).toContain('data-testid="db-no-bot"');
  });

  it('C3 SQL Server: the advice says honestly that the login is what protects the data there', () => {
    const advice = renderToStaticMarkup(createElement(LoginAdviceBox, { engine: 'mssql' }));
    expect(advice).toContain('it has no switch that makes a connection read-only, so the login is the one protection the database itself enforces');
    expect(advice).toContain('ALTER ROLE db_datareader ADD MEMBER waivebot_reader;');
    expect(READ_ONLY_ADVICE.mysql.intro).toContain('nothing a bot does can change your data');
  });

  it('C3 a trusted certificate is shown in the form, can be dropped, and is forgotten when the server changes', () => {
    const pin = 'ab'.repeat(32);
    const pinned = pg({ tlsPinnedCertSha256: pin });
    const html = editorHtml(pinned);
    expect(html).toContain('data-testid="db-cert-pinned"');
    expect(html).toContain(COPY.certPinned);
    expect(html).toContain(fingerprintWords(pin));
    expect(fingerprintWords(pin)).toBe(Array.from({ length: 32 }, () => 'AB').join(':'));
    expect(html).toContain('data-testid="db-cert-forget"');
    expect(editorHtml(pg())).not.toContain('db-cert-pinned');
    const draft = draftOf(pinned);
    expect(draft.tlsPin).toBe(pin);
    // Saved again untouched, it is kept; another name, port or kind of database, or no encryption, and it is gone.
    const saved = connectorFromDraft(draft, pinned, []);
    expect(saved.ok && saved.connector.tlsPinnedCertSha256).toBe(pin);
    expect(editDraft(draft, { name: 'Renamed' }).tlsPin).toBe(pin);
    expect(editDraft(draft, { host: 'DB.office.test' }).tlsPin).toBe(pin);
    for (const change of [{ host: 'other.office.test' }, { port: '5433' }, { engine: 'mysql' as const }, { tls: 'off' as const }]) expect(editDraft(draft, change).tlsPin, JSON.stringify(change)).toBe('');
    const dropped = connectorFromDraft(editDraft(draft, { tlsPin: '' }), pinned, []);
    expect(dropped.ok && 'tlsPinnedCertSha256' in dropped.connector).toBe(false);
  });

  it('C3 a certificate that could not be checked is laid out for comparing, with the choice only where it can be saved', () => {
    const certificate = { sha256: 'cd'.repeat(32), subject: 'CN=db.office.test', issuer: 'CN=db.office.test', validTo: '2036-12-04T08:09:44.000Z' };
    expect(certificateLines(certificate)).toEqual([
      { label: 'Issued to', value: 'CN=db.office.test' },
      { label: 'Issued by', value: 'CN=db.office.test' },
      { label: 'Valid until', value: '2036-12-04' },
      { label: 'Fingerprint (SHA-256)', value: fingerprintWords('cd'.repeat(32)) },
    ]);
    const result = { ok: false, message: 'refused', certificate };
    const offered = renderToStaticMarkup(createElement(CertificateChoice, { result, onTrust: noop }));
    expect(offered).toContain(COPY.certTitle);
    expect(offered).toContain(fingerprintWords('cd'.repeat(32)));
    expect(offered).toContain('data-testid="db-cert-trust"');
    expect(offered).toContain(COPY.certTrust);
    // It says what trusting means, and that the password is asked for again.
    expect(COPY.certBody).toContain('it is also what an impostor in between would look like');
    expect(COPY.certBody).toContain('accept exactly this certificate for this connection and refuse any other');
    expect(offered).toContain(COPY.certAfter);
    expect(offered).not.toContain('db-cert-changed');
    // A different certificate from the one trusted before is called out.
    const changed = renderToStaticMarkup(createElement(CertificateChoice, { result: { ...result, certificateChanged: true }, onTrust: noop }));
    expect(changed).toContain('data-testid="db-cert-changed"');
    expect(changed).toContain(COPY.certChanged);
    // Shown without the choice where nothing could store it; and nothing at all for an ordinary failure.
    expect(renderToStaticMarkup(createElement(CertificateChoice, { result }))).not.toContain('db-cert-trust');
    expect(renderToStaticMarkup(createElement(CertificateChoice, { result: { ok: false, message: 'refused' } }))).toBe('');
  });

  it('C3 a server connection shows address, port, database and user, the tunnel section, and where secrets go', () => {
    const html = editorHtml(pg());
    for (const id of ['db-host', 'db-port', 'db-database', 'db-username', 'db-tls', 'db-tunnel-toggle', 'db-secrets-later']) expect(html, id).toContain(`data-testid="${id}"`);
    expect(html).not.toContain('data-testid="db-file-pick"');
    expect(html).toContain('value="db.office.test"');
    // Without somewhere to store them, the form asks for no password or key.
    expect(html).not.toContain('type="password"');
    expect(html).toContain('Passwords and keys are entered after saving');
    const withSecrets = editorHtml(pg({ tunnel: { host: 'gate.office.test', port: 22, username: 'tunnel', auth: 'key', hostKeyFingerprint: FINGERPRINT } }), true);
    for (const id of ['db-password', 'db-tunnel-key', 'db-tunnel-key-pick', 'db-tunnel-passphrase', 'db-tunnel-probe', 'db-tunnel-pinned']) expect(withSecrets, id).toContain(`data-testid="${id}"`);
    // A saved secret is never put back into the page.
    expect(withSecrets).toMatch(/data-testid="db-password" type="password" autoComplete="off" placeholder="Leave empty to keep the saved one" value=""/);
    expect(withSecrets).toContain(FINGERPRINT);
  });

  it('C3 the read-only login advice is there for every kind of database, with the commands to create one', () => {
    expect(editorHtml()).toContain('data-testid="db-readonly-advice"');
    expect(Object.keys(READ_ONLY_ADVICE).sort()).toEqual(['mssql', 'mysql', 'postgresql', 'sqlite']);
    const postgres = renderToStaticMarkup(createElement(LoginAdviceBox, { engine: 'postgresql' }));
    expect(postgres).toContain('Use a login that can only read');
    expect(postgres).toContain('CREATE ROLE waivebot_reader LOGIN PASSWORD');
    expect(postgres).toContain('GRANT SELECT ON ALL TABLES IN SCHEMA public TO waivebot_reader;');
    expect(READ_ONLY_ADVICE.mysql.commands.join('\n')).toContain("GRANT SELECT ON your_database.* TO 'waivebot_reader'@'%';");
    expect(READ_ONLY_ADVICE.mssql.commands.join('\n')).toContain('ALTER ROLE db_datareader ADD MEMBER waivebot_reader;');
    expect(READ_ONLY_ADVICE.sqlite.commands).toEqual([]);
    // None of the examples grants anything beyond reading.
    for (const advice of Object.values(READ_ONLY_ADVICE)) expect(advice.commands.join('\n')).not.toMatch(/INSERT|UPDATE|DELETE|ALL PRIVILEGES|db_owner|SUPERUSER/i);
  });

  it('C3 switching changes on shows a plain warning in place of the reassurance', () => {
    const html = editorHtml(pg({ allowWrites: true }));
    expect(html).toMatch(/data-testid="db-allow-writes" type="checkbox" checked=""/);
    expect(html).toContain(COPY.allowWritesWarning.slice(0, 120));
    expect(COPY.allowWritesWarning).toContain('nothing runs until you say yes');
    expect(COPY.allowWritesWarning).toContain('there is no "always allow"');
  });

  it('C3 the form says in plain words what stops it from being saved', () => {
    const good = draftOf(pg());
    expect(draftProblem(good)).toBeNull();
    expect(draftProblem({ ...good, name: ' ' })).toBe('Give this connection a name.');
    expect(draftProblem({ ...good, host: 'not a host!' })).toContain('Enter the address of the database server');
    expect(draftProblem({ ...good, port: '70000' })).toContain('The port must be');
    expect(draftProblem({ ...good, database: '' })).toBe('Enter the name of the database.');
    expect(draftProblem({ ...good, username: '' })).toBe('Enter the user name of the database login.');
    expect(draftProblem({ ...good, maxRows: '0' })).toContain('row limit');
    expect(draftProblem({ ...good, maxRows: '5001' })).toContain('row limit');
    expect(draftProblem({ ...good, timeoutSeconds: '121' })).toContain('time limit');
    expect(draftProblem({ ...draftOf(), name: 'Shop' })).toBe('Choose the database file.');
    expect(wholeNumber('12', 1, 20)).toBe(12);
    expect([wholeNumber('1.5', 1, 20), wholeNumber('-1', 1, 20), wholeNumber('', 1, 20), wholeNumber('21', 1, 20)]).toEqual([null, null, null, null]);
  });

  it('C3 what is saved is exactly what the settings accept', () => {
    const built = connectorFromDraft({ ...draftOf(), name: ' Shop orders ', file: '/data/shop.sqlite' }, undefined, ['shop-orders']);
    expect(built).toEqual({ ok: true, connector: { kind: 'database', id: 'shop-orders-2', name: 'Shop orders', enabled: true, engine: 'sqlite', file: '/data/shop.sqlite', tls: 'verify', allowWrites: false, maxRows: 200, timeoutMs: 15_000 } });
    // Editing keeps the id and whether it is switched on, and a round trip changes nothing.
    const existing = pg({ id: 'books', enabled: false, maxRows: 50, timeoutMs: 30_000, tls: 'off' });
    expect(connectorFromDraft(draftOf(existing), existing, ['books'])).toEqual({ ok: true, connector: existing });
    expect(connectorFromDraft({ ...draftOf(existing), port: '' }, existing, [])).toMatchObject({ ok: true, connector: { port: 5432 } });
    expect(connectorFromDraft({ ...draftOf(), name: '' }, undefined, [])).toEqual({ ok: false, message: 'Give this connection a name.' });
    expect(newConnectorId('Shop orders!', [])).toBe('shop-orders');
    expect(newConnectorId('Über Café № 5', [])).toBe('uber-cafe-no-5');
    expect(newConnectorId('!!!', ['database'])).toBe('database-2');
    expect(newConnectorId('a very long name for a database connection', [])).toHaveLength(20);
    for (const name of ['Shop', 'x'.repeat(80), '日本', '--']) expect(DatabaseConnector.shape.id.safeParse(newConnectorId(name, [])).success, name).toBe(true);
  });
});

describe('C5 the secure tunnel section of the form', () => {
  const tunnelDraft = { ...draftOf(pg()), tunnelOn: true, tunnelHost: 'gate.office.test', tunnelPort: '22', tunnelUser: 'tunnel' };

  it('C5 the server has to be checked and its fingerprint confirmed before the connection can be saved', () => {
    expect(probeTarget(tunnelDraft)).toEqual({ host: 'gate.office.test', port: 22 });
    expect(probeTarget({ ...tunnelDraft, tunnelHost: 'bad host' })).toBeNull();
    expect(probeTarget({ ...tunnelDraft, tunnelPort: '0' })).toBeNull();
    expect(draftProblem(tunnelDraft)).toBe(COPY.mustConfirm);
    expect(draftProblem({ ...tunnelDraft, tunnelFingerprint: 'SHA256:short' })).toBe(COPY.mustConfirm);
    const confirmed = editDraft(tunnelDraft, { tunnelFingerprint: FINGERPRINT });
    expect(draftProblem(confirmed)).toBeNull();
    expect(connectorFromDraft(confirmed, undefined, [])).toMatchObject({ ok: true, connector: { tunnel: { host: 'gate.office.test', port: 22, username: 'tunnel', auth: 'key', hostKeyFingerprint: FINGERPRINT } } });
    expect(draftProblem({ ...confirmed, tunnelUser: '' })).toBe('Enter the user name for the computer to go through.');
  });

  it('C5 naming another server forgets the confirmed fingerprint', () => {
    const confirmed = editDraft(tunnelDraft, { tunnelFingerprint: FINGERPRINT });
    expect(editDraft(confirmed, { tunnelHost: 'other.office.test' }).tunnelFingerprint).toBe('');
    expect(editDraft(confirmed, { tunnelPort: '2222' }).tunnelFingerprint).toBe('');
    // Anything else leaves it alone.
    expect(editDraft(confirmed, { tunnelUser: 'someone', name: 'New name' }).tunnelFingerprint).toBe(FINGERPRINT);
    expect(editDraft(confirmed, { tunnelHost: ' gate.office.test ' }).tunnelFingerprint).toBe(FINGERPRINT);
  });

  it('C5 switching the tunnel off, or choosing a file database, saves no tunnel', () => {
    const confirmed = editDraft(tunnelDraft, { tunnelFingerprint: FINGERPRINT });
    const off = connectorFromDraft({ ...confirmed, tunnelOn: false }, undefined, []);
    expect(off.ok && off.connector.tunnel).toBeUndefined();
    const fileDb = connectorFromDraft({ ...confirmed, engine: 'sqlite', file: '/data/shop.sqlite' }, undefined, []);
    expect(fileDb.ok && [fileDb.connector.tunnel, fileDb.connector.host]).toEqual([undefined, undefined]);
  });

  it('C5 the open tunnel section offers the check, and only empty secret fields are left out of what is stored', () => {
    const html = editorHtml(pg({ tunnel: { host: 'gate.office.test', port: 22, username: 'tunnel', auth: 'password', hostKeyFingerprint: FINGERPRINT } }), true);
    for (const id of ['db-tunnel-toggle', 'db-tunnel-host', 'db-tunnel-probe', 'db-tunnel-pinned', 'db-tunnel-password']) expect(html, id).toContain(`data-testid="${id}"`);
    expect(html).toContain(COPY.probeHelp.slice(0, 60));
    // The fingerprint and the button to confirm it appear once the server has been asked; not before.
    expect(html).not.toContain('data-testid="db-tunnel-confirm"');
    expect(secretInputOf({ dbPassword: '', tunnelKey: ' \n', tunnelPassphrase: '', tunnelPassword: '' })).toBeNull();
    expect(secretInputOf({ dbPassword: 'pw', tunnelKey: '-----BEGIN KEY-----\nabc\n-----END KEY-----', tunnelPassphrase: '', tunnelPassword: '' })).toEqual({ dbPassword: 'pw', tunnelKey: '-----BEGIN KEY-----\nabc\n-----END KEY-----\n' });
  });
});

describe('C3 the schema browser and the question box', () => {
  it('C3 lists every table with its columns, types and keys', () => {
    const html = renderToStaticMarkup(
      createElement(SchemaList, {
        schema: {
          truncated: true,
          tables: [
            { name: 'customers', columns: [{ name: 'id', type: 'integer', nullable: false, primaryKey: true }, { name: 'email', type: 'text', nullable: true, primaryKey: false }] },
            { schema: 'sales', name: 'orders', columns: [{ name: 'customer_id', type: 'integer', nullable: false, primaryKey: false, references: 'customers.id' }] },
          ],
        },
      }),
    );
    expect(html).toContain('data-testid="db-schema"');
    expect(html).toContain('data-testid="db-schema-table-customers"');
    expect(html).toContain('data-testid="db-schema-table-sales.orders"');
    expect(html).toContain('<td>id</td><td class="muted">integer</td><td class="muted">key</td>');
    expect(html).toContain('<td>email</td><td class="muted">text</td><td class="muted">may be empty</td>');
    expect(html).toContain('required, links to customers.id');
    expect(html).toContain('The list was cut');
    expect(renderToStaticMarkup(createElement(SchemaList, { schema: { tables: [], truncated: false } }))).toContain('it has no tables this login can see');
  });

  it('C9 shows a result as a plain table; whatever a row holds is text, never markup', () => {
    const html = renderToStaticMarkup(
      createElement(ResultTable, {
        result: { ok: true, message: 'The database answered: 2 rows.', rows: { columns: ['id', 'note'], rows: [[1, '<img src=x onerror=alert(1)>'], [2, null]], truncated: true } },
      }),
    );
    expect(html).toContain('data-testid="db-query-result"');
    expect(html).toContain('<th>id</th><th>note</th>');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).not.toContain('<img');
    expect(html).toContain('<td class="muted">(empty)</td>');
    expect(html).toContain('the result was cut at this connection’s row limit');
    expect([cellText(null), cellText(0), cellText(false), cellText('')]).toEqual(['(empty)', '0', 'false', '']);
    const failed = renderToStaticMarkup(createElement(ResultTable, { result: { ok: false, message: 'Not run: only a single read (a SELECT) can be tried here.' } }));
    expect(failed).toContain('class="db-warning" data-testid="db-query-message">Not run');
    expect(failed).not.toContain('<table');
  });

  it('C3 before any bot has the connection switched on, the panel says what to do first', () => {
    const html = renderToStaticMarkup(createElement(DatabaseTools, { connector: connectorOf({ engine: 'sqlite', file: '/data/shop.sqlite' }) }));
    expect(html).toContain(`data-testid="db-no-bot">${COPY.noBot}`);
  });
});

describe('C3 the approval text for a database change', () => {
  const payload = (sql: string, connector = pg({ id: 'books' })): DbStatementPayload => ({ connectorId: connector.id, engine: connector.engine, database: dbTarget(connector), sql });

  it('C3 shows the database and the exact statement, untouched', () => {
    const sql = "  UPDATE customers\n\tSET city = 'York'   WHERE id = 1 -- moved\n";
    const described = describeDbStatement(payload(sql));
    expect(described?.title).toBe('Change data in a database');
    expect(described?.lines[0]).toEqual({ label: 'Database', value: 'PostgreSQL database "shop" on db.office.test:5432, signed in as "waivebot_reader" (encrypted connection)' });
    expect(described?.lines.find((line) => line.label === 'Statement, exactly as it will run')?.value).toBe(sql);
    // Through the inbox it is one of the fields drawn in fixed-width type, whole.
    const viaInbox = describeApproval({ kind: 'db-statement', payload: payload(sql) });
    expect(viaInbox?.lines.some((line) => line.value === sql)).toBe(true);
  });

  it('C3 names a file database by its path and says when a connection is not encrypted', () => {
    expect(describeDbStatement(payload('DELETE FROM orders', connectorOf({ engine: 'sqlite', file: '/data/shop.sqlite' })))?.lines[0]?.value).toBe('The SQLite file /data/shop.sqlite');
    expect(databaseWords('postgresql', dbTarget(pg({ tls: 'off' })))).toContain('(no encryption)');
    expect(databaseWords('postgresql', 'something else')).toBe('PostgreSQL: something else');
  });

  it('C3 a payload that is not a database statement is left to be listed field by field', () => {
    for (const bad of [null, 'DELETE', [], {}, { connectorId: 'x', engine: 'oracle', database: 'd', sql: 'x' }, { connectorId: 'x', engine: 'sqlite', database: 'd', sql: '' }, { connectorId: 'x', engine: 'sqlite', database: 'd' }]) {
      expect(describeDbStatement(bad)).toBeNull();
    }
  });
});
