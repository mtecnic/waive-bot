import { expect, test } from '@playwright/test';
import { X509Certificate } from 'node:crypto';
import { startMockMysql } from '../fixtures/mockMysql';
import { col, startMockTds, val } from '../fixtures/mockTds';
import { makeTestCertificate } from '../fixtures/mockWeb';
import { closeCurrent, launch, onClose } from './harness';
import { assistantText, auditLines, auditOnce, readSettings, send, turnOver, waitForPicker } from './helpers';

test.afterEach(closeCurrent);

const DB_PASSWORD = 'e2e-db-password-5c1e';

/** The pairs-with-colons form the page prints a fingerprint in. */
const printed = (sha256: string): string => (sha256.toUpperCase().match(/.{1,2}/g) ?? []).join(':');

test('C3: MySQL/MariaDB and SQL Server connections work in the app as PostgreSQL does: chosen in the form, checked, tables shown, a question tried, and a bot’s query answered', async () => {
  const my = await startMockMysql({ auth: 'caching-fast', password: DB_PASSWORD, database: 'stock' });
  const ms = await startMockTds({ password: DB_PASSWORD, database: 'tills' });
  onClose(async () => {
    await my.close();
    await ms.close();
  });
  my.on(/FROM items/, { columns: [{ name: 'id', type: 3, charset: 63 }, 'name'], rows: [['1', 'Mug'], ['2', 'Teapot']] });
  my.on(/information_schema\.TABLES/, { columns: ['a', 'b'], rows: [['stock', 'items']] });
  my.on(/information_schema\.COLUMNS/, { columns: ['a', 'b', 'c', 'd', 'e'], rows: [['stock', 'items', 'id', 'int', 'NO'], ['stock', 'items', 'name', 'varchar(100)', 'NO']] });
  my.on(/KEY_COLUMN_USAGE/, { columns: ['a', 'b', 'c', 'd', 'e', 'f', 'g'], rows: [['stock', 'items', 'id', 'p', null, null, null]] });
  const text = (values: (string | null)[]): Buffer[] => values.map((value) => val.nvarchar(value));
  const names = (count: number): ReturnType<typeof col.nvarchar>[] => Array.from({ length: count }, (_, i) => col.nvarchar(`c${i}`));
  ms.on(/FROM sales/, { columns: [col.int('id'), col.nvarchar('till')], rows: [[val.int(7), val.nvarchar('Front till')]] });
  ms.on(/INFORMATION_SCHEMA\.TABLES/, { columns: names(2), rows: [text(['dbo', 'sales'])] });
  ms.on(/INFORMATION_SCHEMA\.COLUMNS/, { columns: names(5), rows: [text(['dbo', 'sales', 'id', 'int', 'NO']), text(['dbo', 'sales', 'till', 'nvarchar(50)', 'YES'])] });
  ms.on(/sys\.foreign_key_columns/, { columns: names(7), rows: [text(['dbo', 'sales', 'id', 'p', null, null, null])] });

  const { page, dir } = await launch({
    settings: {
      connectors: [
        { kind: 'database', id: 'stock', name: 'Stock', engine: 'mysql', host: '127.0.0.1', port: my.port, database: 'stock', username: 'reader', tls: 'off' },
        { kind: 'database', id: 'tills', name: 'Tills', engine: 'mssql', host: '127.0.0.1', port: ms.port, database: 'tills', username: 'reader', tls: 'off' },
      ],
    },
    bot: { tools: ['read_file', 'stock__schema', 'stock__query', 'tills__schema', 'tills__query'] },
    server: {
      script: [
        { toolCalls: [{ name: 'stock__query', args: { sql: 'SELECT id, name FROM items' } }] },
        { toolCalls: [{ name: 'tills__query', args: { sql: 'SELECT id, till FROM sales' } }] },
        { toolCalls: [{ name: 'tills__query', args: { sql: 'DELETE FROM sales' } }] },
        { text: 'Two items, one till.' },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');

  // Both kinds can be chosen for a new connection, and SQL Server says what it cannot do.
  await page.getByTestId('nav-connectors').click();
  await page.getByTestId('connector-add').click();
  await page.getByTestId('connector-add-database').click();
  for (const engine of ['mysql', 'mssql']) await expect(page.locator(`[data-testid="db-engine"] option[value="${engine}"]`)).toBeEnabled();
  await page.getByTestId('db-engine').selectOption('mssql');
  await expect(page.getByTestId('db-engine-note')).toContainText('Signing in with a Windows account (integrated sign-in) or with Microsoft Entra ID is not supported');
  await expect(page.getByTestId('db-readonly-advice')).toContainText('it has no switch that makes a connection read-only');
  await expect(page.getByTestId('db-port')).toHaveAttribute('placeholder', '1433');
  await page.getByTestId('db-engine').selectOption('mysql');
  await expect(page.getByTestId('db-engine-note')).toContainText('Tested with MySQL 8.4 and MariaDB 11.4');
  await expect(page.getByTestId('db-port')).toHaveAttribute('placeholder', '3306');
  await page.getByTestId('db-cancel').click();

  // Each saved connection: password in, checked, tables shown, a question tried.
  for (const [name, table, question, cell] of [['Stock', 'items', 'SELECT id, name FROM items', 'Teapot'], ['Tills', 'sales', 'SELECT id, till FROM sales', 'Front till']] as const) {
    await page.getByTestId('connector-row').filter({ hasText: name }).click();
    await expect(page.getByTestId('db-tools')).toBeVisible();
    await page.getByTestId('db-secret-password').fill(DB_PASSWORD);
    await page.getByTestId('db-secret-save').click();
    await expect(page.getByTestId('db-status')).toContainText('Saved in the app’s safe.');
    await page.getByTestId('db-verify').click();
    await expect(page.getByTestId('db-status')).toHaveText('Connected: the database answered.');
    await page.getByTestId('db-schema-load').click();
    await expect(page.getByTestId(`db-schema-table-${table}`)).toBeVisible();
    await page.getByTestId('db-query-input').fill(question);
    await page.getByTestId('db-query-run').click();
    await expect(page.getByTestId('db-query-message')).toContainText('The database answered');
    await expect(page.getByTestId('db-query-result')).toContainText(cell);
    // A change typed into the question box is refused before the server hears of it.
    await page.getByTestId('db-query-input').fill('DELETE FROM everything');
    await page.getByTestId('db-query-run').click();
    await expect(page.getByTestId('db-query-message')).toContainText('Not run: only a single read');
  }
  expect([...my.received, ...ms.received].some((sql) => sql.includes('DELETE'))).toBe(false);

  // A bot asks both, and its attempt to change one is refused.
  await page.getByTestId('nav-chat').click();
  await send(page, 'What do we have?');
  await expect(assistantText(page, 0)).toContainText('Two items, one till.', { timeout: 30_000 });
  await turnOver(page);
  expect(my.received).toContain('SELECT id, name FROM items');
  expect(ms.received).toContain('SELECT id, till FROM sales');
  expect(ms.received.some((sql) => sql.includes('DELETE'))).toBe(false);
  const rows = (
    await auditOnce(
      dir,
      (lines) => ['stock__query:ok', 'tills__query:ok', 'tills__query:refused-write'].every((want) => lines.some((row) => row.kind === 'connector' && `${String(row.tool)}:${String(row.status)}` === want)),
      'the two questions that were answered and the one that was refused',
    )
  ).filter((row) => row.kind === 'connector');
  expect(rows.some((row) => row.tool === 'stock__query' && row.status === 'ok')).toBe(true);
  expect(rows.some((row) => row.tool === 'tills__query' && row.status === 'ok')).toBe(true);
  expect(rows.some((row) => row.tool === 'tills__query' && row.status === 'refused-write')).toBe(true);
  // The password is in none of it.
  expect(JSON.stringify(auditLines(dir))).not.toContain(DB_PASSWORD);
  expect(JSON.stringify(readSettings(dir))).not.toContain(DB_PASSWORD);
});

test('C3: "trust this certificate": a database whose certificate cannot be checked is refused, shown with its fingerprint, and used once the owner trusts exactly that one; the password is asked for again', async () => {
  const cert = makeTestCertificate(['db.shop.test']);
  test.skip(cert === null, 'the openssl program is not installed, so no test certificate could be made');
  if (cert === null) return;
  const my = await startMockMysql({ auth: 'caching-full', password: DB_PASSWORD, database: 'stock', tls: cert });
  onClose(async () => {
    await my.close();
    cert.remove();
  });
  const sha256 = new X509Certificate(cert.cert).fingerprint256.replace(/:/g, '').toLowerCase();

  const { page, dir } = await launch({
    settings: { connectors: [{ kind: 'database', id: 'stock', name: 'Stock', engine: 'mysql', host: '127.0.0.1', port: my.port, database: 'stock', username: 'reader', tls: 'verify' }] },
    bot: { tools: ['read_file', 'stock__schema', 'stock__query'] },
  });
  await waitForPicker(page, 'mock/mock-model');
  await page.getByTestId('nav-connectors').click();
  await page.getByTestId('connector-row').filter({ hasText: 'Stock' }).click();
  await page.getByTestId('db-secret-password').fill(DB_PASSWORD);
  await page.getByTestId('db-secret-save').click();
  await expect(page.getByTestId('db-status')).toContainText('Saved in the app’s safe.');

  // Refused, with the certificate laid out for comparing. Nothing was signed in.
  await page.getByTestId('db-verify').click();
  await expect(page.getByTestId('db-status')).toContainText('the server’s security certificate could not be checked');
  await expect(page.getByTestId('db-cert')).toContainText('Trust this one certificate for this database?');
  await expect(page.getByTestId('db-cert')).toContainText(printed(sha256));
  await expect(page.getByTestId('db-cert')).toContainText('db.shop.test');
  expect(my.sessions).toEqual([]);
  await expect(page.getByTestId('db-cert-pinned')).toHaveCount(0);

  // Trusted: stored with the connection, shown in the form, and the saved password no longer fits.
  await page.getByTestId('db-cert-trust').click();
  await expect(page.getByTestId('db-cert-pinned')).toContainText(printed(sha256));
  await expect(page.getByTestId('db-status')).toContainText('Enter the database password again');
  const stored = readSettings(dir) as { connectors: { tlsPinnedCertSha256?: string }[] };
  expect(stored.connectors[0]?.tlsPinnedCertSha256).toBe(sha256);
  await page.getByTestId('db-verify').click();
  // The password saved before belonged to the connection as it was: it is not handed out for the changed one.
  await expect(page.getByTestId('db-status')).toContainText('The database asked for a password, and none has been saved for this connection.');
  expect(my.sessions.filter((session) => session.signedIn)).toEqual([]);
  expect(my.sessions.every((session) => session.cleartextPassword !== DB_PASSWORD)).toBe(true);

  await page.getByTestId('db-secret-password').fill(DB_PASSWORD);
  await page.getByTestId('db-secret-save').click();
  await expect(page.getByTestId('db-status')).toContainText('Saved in the app’s safe.');
  await page.getByTestId('db-verify').click();
  await expect(page.getByTestId('db-status')).toHaveText('Connected: the database answered.');
  expect(my.sessions.at(-1)).toMatchObject({ encrypted: true, signedIn: true, cleartextPassword: DB_PASSWORD, usedPublicKey: false });

  // Another certificate under the same pin is refused and called out as a change.
  await page.evaluate(`(async () => { const s = await window.waivebot.settings.get(); s.connectors[0].tlsPinnedCertSha256 = ${JSON.stringify('ab'.repeat(32))}; await window.waivebot.settings.set(s); })()`);
  const before = my.sessions.length;
  const answer = (await page.evaluate(`(async () => { await window.waivebot.connectors.setSecret('stock', 'assistant', { dbPassword: ${JSON.stringify(DB_PASSWORD)} }); return window.waivebot.connectors.verify('stock', 'assistant'); })()`)) as { ok: boolean; message: string; certificateChanged?: boolean; certificate?: { sha256: string } };
  expect(answer.ok).toBe(false);
  expect(answer.message).toContain('is not the one you trusted for this connection');
  expect(answer.certificateChanged).toBe(true);
  expect(answer.certificate?.sha256).toBe(sha256);
  expect(my.sessions.length).toBe(before);
});
