import { createHash } from 'node:crypto';
import { realpath as realpathByName } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { AuditInput } from '../../../shared/audit';
import { connectorOfTool, connectorToolName, DB_TOOL_EXECUTE, DB_TOOL_QUERY, DB_TOOL_SCHEMA, dbLimits, dbTarget, defaultDbPort } from '../../../shared/connectors';
import type { ConnectorTestResult, ConnectorVerifyResult, DatabaseConnector, DatabaseEngine, DbCertificate, DbSchema, DbStatementPayload } from '../../../shared/connectors';
import type { ConnectorTestCallReq, DbSchemaResult } from '../../../shared/ipc';
import type { AnyToolSpec, ApprovalDescriptor, ToolOutput, ToolRunContext, ToolSpec } from '../../contracts';
import { isInsidePath } from '../../workspace/paths';
import { dataNote } from '../../tools/guardrails';
import { PERMANENT_NOTE, REFUSAL_PREFIX, RETRY_NOTE, RefusedBeforeAsking } from '../../tools/refusals';
import { deniedRoots } from '../files/paths';
import { TunnelError } from '../types';
import type { ConnectorDeps, ConnectorKindHandler, TunnelHandle } from '../types';
import { classifyStatement, MAX_SQL_CHARS } from './classify';
import type { Classification } from './classify';
import { DbError } from './driver';
import type { DatabaseDriver, DbSession } from './driver';
import { createMssqlDriver } from './mssql';
import { createMysqlDriver } from './mysql';
import { createPostgresDriver } from './postgres';
import { ENGINE_NAMES, renderChange, renderRows, renderSchema } from './render';
import { createSqliteDriver } from './sqlite';

/**
 * The database connector: a read-only schema tool, a read-only query tool
 * and, only where the owner switched changes on, a tool for one changing
 * statement that asks the owner every single time.
 *
 * Read-only is held in layers, because no one of them is enough: the login
 * the owner was advised to create, a read-only file or transaction, the
 * statement classifier, and the row and time limits. A change is never run
 * on the model's say-so: the exact text goes to the owner, and the text that
 * runs is the text they saw.
 *
 * Everything a database returns is untrusted data. It is framed as data for
 * the model and nothing in it can approve anything.
 */

export interface DatabaseHandlerOptions {
  drivers?: Partial<Record<DatabaseEngine, DatabaseDriver>>;
}

const DEFAULT_DRIVERS: Readonly<Record<DatabaseEngine, DatabaseDriver>> = {
  sqlite: createSqliteDriver(),
  postgresql: createPostgresDriver(),
  mysql: createMysqlDriver(),
  mssql: createMssqlDriver(),
};

const VERIFY_TIMEOUT_MS = 15_000;

/** Stopped because the server in between is not the one the owner confirmed. Said the same way everywhere. */
export const HOST_KEY_CHANGED_TEXT =
  'The connection was stopped because the server’s identity changed: the computer in between presented a different security key from the one confirmed when this connection was set up. Nothing was sent to it, not even a sign-in.';

const NOT_AN_EMPTY_RESULT = 'The database was not asked, so this says nothing about what it holds: do not treat it as an empty result.';

interface Failure {
  /** A short machine word for the audit row. */
  status: string;
  /** Plain words for the owner. */
  message: string;
  /** True when the database never answered. */
  outage: boolean;
  detail?: string;
  /** A certificate the server showed that was refused, for the owner to look at. */
  certificate?: DbCertificate;
  certificateChanged?: boolean;
}

function failureOf(err: unknown, connector: DatabaseConnector): Failure {
  if (err instanceof TunnelError) {
    const through = connector.tunnel?.host ?? 'the computer in between';
    switch (err.kind) {
      case 'host-key-changed':
        return {
          status: 'host-key-changed',
          message: `${HOST_KEY_CHANGED_TEXT} If you replaced or reinstalled ${through} yourself, open this connection's settings and check the server again.`,
          outage: true,
          detail: `pinned=${connector.tunnel?.hostKeyFingerprint ?? ''} seen=${err.seenFingerprint ?? ''}`,
        };
      case 'auth':
        return { status: 'tunnel-auth', message: `${through} did not accept the sign-in for the secure tunnel. Check the user name and the key or password saved for it.`, outage: true };
      case 'refused':
        return { status: 'tunnel-refused', message: `${through} was reached, but it could not connect on to the database. The database may be switched off, or its address or port may be wrong.`, outage: true };
      case 'timeout':
        return { status: 'tunnel-timeout', message: `${through} did not answer in time, so the secure tunnel was not opened.`, outage: true };
      default:
        return { status: 'tunnel-unreachable', message: `${through} could not be reached, so the secure tunnel was not opened.`, outage: true };
    }
  }
  if (err instanceof DbError) {
    const said = err.serverText !== undefined && err.serverText !== '' ? ` The database said: "${err.serverText.replace(/\s+/g, ' ').trim()}"` : '';
    if (err.kind === 'tls' && err.certificate !== undefined) {
      const changed = err.pinChanged === true;
      return {
        status: changed ? 'certificate-changed' : 'certificate-unchecked',
        message: err.message,
        outage: true,
        detail: `${changed ? `pinned=${connector.tlsPinnedCertSha256 ?? ''} ` : ''}seen=${err.certificate.sha256}`,
        certificate: err.certificate,
        ...(changed ? { certificateChanged: true } : {}),
      };
    }
    return { status: err.kind, message: `${err.message}${said}`, outage: err.outage };
  }
  return { status: 'error', message: 'The database call failed unexpectedly.', outage: true };
}

/**
 * The file of a SQLite connection, by where it really is, once it is known to lie outside every place nothing is
 * opened in. Asked before every session, however the file came into the settings (chosen by the owner, typed into the
 * file, restored from a backup) and whoever wants it opened, the owner's own check and test included. The file is then
 * opened by the place that was looked at, so a link that is turned elsewhere in between leads nowhere else.
 *
 * Another bot's folder is not such a place, unlike for the shared folders of a files connection: a database one bot
 * keeps and another one reads is something an owner may have set up on purpose.
 */
async function openableFile(file: string, deps: ConnectorDeps): Promise<string> {
  // The second way is for a drive the system itself cannot name a real place on (a RAM disk on Windows, say).
  const real = await realpath(file).catch(() => promisify(realpathByName)(file).catch(() => null));
  if (real === null) throw new DbError('missing-file', 'The database file was not found. It may have been moved, renamed or deleted.');
  const places = await deps.protectedPlaces();
  if (places === null) throw new DbError('unavailable', 'It could not be checked where this database file is, so it was not opened.');
  if ((await deniedRoots(places)).some((place) => isInsidePath(real, place))) {
    throw new DbError('protected', 'The database file is in a protected place: the app\u2019s own data, or a folder that holds keys, passwords or a browser\u2019s data. Nothing is opened there. Choose another file for this connection.');
  }
  return real;
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

export interface DatabaseHandler {
  handler: ConnectorKindHandler<DatabaseConnector>;
  browseSchema(connector: DatabaseConnector, botId: string, deps: ConnectorDeps, signal: AbortSignal): Promise<DbSchemaResult>;
}

export function createDatabaseHandler(options: DatabaseHandlerOptions = {}): DatabaseHandler {
  const drivers: Record<DatabaseEngine, DatabaseDriver> = { ...DEFAULT_DRIVERS, ...options.drivers };

  /**
   * Opens what one call needs (the tunnel if there is one, then the
   * session), runs `work`, and closes both whatever happened. Nothing is
   * kept open for a next call.
   */
  async function withSession<T>(connector: DatabaseConnector, botId: string, deps: ConnectorDeps, signal: AbortSignal, readOnly: boolean, work: (session: DbSession) => Promise<T>, noteSecret?: (value: string) => void): Promise<T> {
    const at = connector.engine === 'sqlite' && connector.file !== undefined && connector.file !== '' ? { ...connector, file: await openableFile(connector.file, deps) } : connector;
    let credential;
    try {
      credential = await deps.credential(connector.id, botId);
    } catch {
      credential = null;
    }
    if (credential === null || credential === 'not-answering') {
      throw new DbError('config', 'The sign-in details for this connection were not released. The bot may not have this connection switched on, or the app’s safe may be locked.');
    }
    for (const secret of [credential.dbPassword, credential.tunnelPassword, credential.tunnelPassphrase]) if (secret !== undefined) noteSecret?.(secret);

    let tunnel: TunnelHandle | null = null;
    if (connector.tunnel !== undefined && connector.engine !== 'sqlite') {
      if (connector.host === undefined) throw new DbError('config', 'This connection is missing its server address.');
      tunnel = await deps.tunnel.open(
        connector.tunnel,
        {
          ...(credential.tunnelKey !== undefined ? { key: credential.tunnelKey } : {}),
          ...(credential.tunnelPassphrase !== undefined ? { passphrase: credential.tunnelPassphrase } : {}),
          ...(credential.tunnelPassword !== undefined ? { password: credential.tunnelPassword } : {}),
        },
        { host: connector.host, port: connector.port ?? defaultDbPort(connector.engine) },
        signal,
      );
    }
    try {
      const session = await drivers[connector.engine].connect(at, credential, { readOnly, signal, ...(tunnel !== null ? { stream: tunnel.stream } : {}) });
      try {
        return await work(session);
      } finally {
        await session.close().catch(() => undefined);
      }
    } finally {
      if (tunnel !== null) await tunnel.close().catch(() => undefined);
    }
  }

  /** The connector as the settings hold it now. A tool registered a moment ago must not outlive the owner switching it off. */
  const current = (registered: DatabaseConnector, deps: ConnectorDeps): DatabaseConnector | null => {
    const found = deps.settings().connectors.find((entry) => entry.id === registered.id);
    return found !== undefined && found.kind === 'database' && found.enabled ? found : null;
  };

  const refused = (text: string, summary: string): ToolOutput => ({ ok: false, status: 'policy_refused', modelText: text, summary, meta: { spillExempt: true } });

  const GONE = refused(`${REFUSAL_PREFIX}This database connection has been switched off or removed. ${PERMANENT_NOTE} Tell the user it is no longer available.`, 'Not run: this connection is switched off');

  function readRefusal(connector: DatabaseConnector, verdict: Classification): ToolOutput {
    const why = verdict.reason !== undefined ? ` (${verdict.reason})` : '';
    if (verdict.class === 'multi') {
      return refused(`${REFUSAL_PREFIX}Only one statement can be run at a time, and this text holds more than one. ${RETRY_NOTE} Send a single SELECT.`, 'Not run: more than one statement');
    }
    if (verdict.class === 'unknown') {
      return refused(`${REFUSAL_PREFIX}The statement could not be recognised as a single read${why}, so it was not run. ${RETRY_NOTE} Send one plain SELECT statement.`, 'Not run: the statement was not recognised as a read');
    }
    const instead = connector.allowWrites && (verdict.class === 'write' || verdict.class === 'ddl')
      ? `To change data, use ${connectorToolName(connector.id, DB_TOOL_EXECUTE)}, which asks the user first.`
      : 'This connection only reads. If a change is needed, say in your reply what you would change, so the user can decide.';
    return refused(`${REFUSAL_PREFIX}This tool only reads, and that statement is not a read${why}. ${PERMANENT_NOTE} ${instead}`, 'Not run: the statement is not a read');
  }

  function failed(connector: DatabaseConnector, failure: Failure, tool: string): ToolOutput {
    const text = failure.outage
      ? `${REFUSAL_PREFIX}The database "${connector.name}" could not be asked. ${failure.message} ${NOT_AN_EMPTY_RESULT} ${failure.status === 'host-key-changed' || failure.status === 'certificate-changed' || failure.status === 'certificate-unchecked' || failure.status === 'protected' ? PERMANENT_NOTE : RETRY_NOTE} Tell the user what happened.`
      : `The database "${connector.name}" answered with an error. ${failure.message} ${RETRY_NOTE} Correct the statement and send it again.`;
    return {
      ok: false,
      status: 'error',
      modelText: text,
      summary: failure.outage ? `Could not reach the database "${connector.name}"` : `The database "${connector.name}" refused the statement`,
      ui: { kind: 'connector', connectorId: connector.id, tool },
      meta: { spillExempt: true },
    };
  }

  /** One row per database call in the tamper-evident log: who, which database, how it ended. Never the SQL itself, only its hash. */
  async function audit(ctx: ToolRunContext, deps: ConnectorDeps, connector: DatabaseConnector, tool: string, action: string, status: string, sql?: string, detail?: string): Promise<void> {
    const entry: AuditInput = {
      kind: 'connector',
      botId: ctx.botId.slice(0, 64),
      runId: ctx.runId.slice(0, 96),
      sessionId: ctx.sessionId.slice(0, 64),
      tool: connectorToolName(connector.id, tool).slice(0, 64),
      action,
      status: status.slice(0, 64),
      resource: dbTarget(connector).slice(0, 2048),
      ...(detail !== undefined ? { detail: detail.slice(0, 4000) } : {}),
      ...(sql !== undefined ? { payloadHash: sha256(sql) } : {}),
    };
    try {
      await ctx.services.audit.append(entry);
    } catch (err) {
      deps.log('audit write failed for a database call', err);
    }
  }

  function tools(connector: DatabaseConnector, deps: ConnectorDeps): AnyToolSpec[] {
    const engineName = ENGINE_NAMES[connector.engine];
    const limits = dbLimits(connector);
    const common = {
      category: 'connector' as const,
      timeoutMs: limits.timeoutMs + 45_000,
      maxInputBytes: MAX_SQL_CHARS * 3 + 1024,
      maxOutputBytes: 1_000_000,
      network: connector.engine === 'sqlite' ? ('none' as const) : ('egress' as const),
      rateLimit: { max: 60, perMs: 60_000 },
      available: (ctx: { configured: { connectors: string[] } }) => ctx.configured.connectors.includes(connector.id),
    };
    const source = `the database "${connector.name}"`;

    const schemaTool: ToolSpec<Record<string, never>> = {
      ...common,
      name: connectorToolName(connector.id, DB_TOOL_SCHEMA),
      description: `List the tables of the user's ${engineName} database "${connector.name}", with their columns, types and keys. Read-only. Call this before writing a query.`,
      effect: 'read',
      contentKind: 'external',
      schema: z.object({}) as z.ZodType<Record<string, never>>,
      async run(_args, ctx): Promise<ToolOutput> {
        const now = current(connector, deps);
        if (now === null) return GONE;
        try {
          const schema = await withSession(now, ctx.botId, deps, ctx.signal, true, (session) => session.schema(), ctx.noteSecret);
          await audit(ctx, deps, now, DB_TOOL_SCHEMA, 'db-schema', 'ok');
          return {
            ok: true,
            modelText: dataNote(renderSchema(now, schema), source),
            summary: `Looked at the tables of "${now.name}"`,
            ui: { kind: 'connector', connectorId: now.id, tool: DB_TOOL_SCHEMA },
            meta: { dataFramed: true },
          };
        } catch (err) {
          const failure = failureOf(err, now);
          await audit(ctx, deps, now, DB_TOOL_SCHEMA, 'db-schema', failure.status, undefined, failure.detail);
          return failed(now, failure, DB_TOOL_SCHEMA);
        }
      },
    };

    const SqlArgs = z.object({
      // Not trimmed or normalised in any way: the text that is checked is the text that runs.
      sql: z.string().min(1).max(MAX_SQL_CHARS).describe('One SQL statement, complete, exactly as it should run'),
    });
    type SqlArgs = z.infer<typeof SqlArgs>;

    const queryTool: ToolSpec<SqlArgs> = {
      ...common,
      name: connectorToolName(connector.id, DB_TOOL_QUERY),
      description:
        `Run one read-only SQL query (a single SELECT, in ${engineName} syntax) on the user's database "${connector.name}". ` +
        `At most ${limits.maxRows.toLocaleString('en-US')} rows come back and the result says when it was cut, so count with COUNT(*) instead of counting rows yourself. ` +
        `Statements that change anything are refused. Use ${connectorToolName(connector.id, DB_TOOL_SCHEMA)} first to see the tables.`,
      effect: 'read',
      contentKind: 'external',
      schema: SqlArgs,
      async run(args, ctx): Promise<ToolOutput> {
        const now = current(connector, deps);
        if (now === null) return GONE;
        const verdict = classifyStatement(args.sql, now.engine);
        if (verdict.class !== 'read') {
          await audit(ctx, deps, now, DB_TOOL_QUERY, 'db-read', `refused-${verdict.class}`, args.sql);
          return readRefusal(now, verdict);
        }
        try {
          const result = await withSession(now, ctx.botId, deps, ctx.signal, true, (session) => session.query(args.sql, dbLimits(now)), ctx.noteSecret);
          await audit(ctx, deps, now, DB_TOOL_QUERY, 'db-read', result.truncated ? 'ok-truncated' : 'ok', args.sql, `rows=${result.rows.length}`);
          return {
            ok: true,
            modelText: dataNote(renderRows(now, result), source),
            summary: result.rows.length === 0 ? `Asked "${now.name}": no rows match` : `Asked "${now.name}": ${result.rows.length.toLocaleString('en-US')} ${result.rows.length === 1 ? 'row' : 'rows'}${result.truncated ? ' (cut at the limit)' : ''}`,
            ui: { kind: 'connector', connectorId: now.id, tool: DB_TOOL_QUERY },
            meta: { dataFramed: true },
          };
        } catch (err) {
          const failure = failureOf(err, now);
          await audit(ctx, deps, now, DB_TOOL_QUERY, 'db-read', failure.status, args.sql, failure.detail);
          return failed(now, failure, DB_TOOL_QUERY);
        }
      },
    };

    const specs: AnyToolSpec[] = [schemaTool, queryTool];
    // The changing tool does not exist at all unless the owner switched changes on for this connection.
    if (!connector.allowWrites) return specs;

    /** Refuses, or says exactly what would be run. Used when asking and again when running, so the two cannot differ. */
    const describeChange = (args: SqlArgs): { refusal: ToolOutput } | { connector: DatabaseConnector; payload: DbStatementPayload; verdict: Classification } => {
      const now = current(connector, deps);
      if (now === null) return { refusal: GONE };
      if (!now.allowWrites) {
        return { refusal: refused(`${REFUSAL_PREFIX}Changes are switched off for this database connection. ${PERMANENT_NOTE} Say in your reply what you would change, so the user can decide.`, 'Not run: changes are switched off') };
      }
      const verdict = classifyStatement(args.sql, now.engine);
      if (verdict.class === 'read') {
        return { refusal: refused(`${REFUSAL_PREFIX}That statement only reads, and this tool is for changes. ${PERMANENT_NOTE} Use ${connectorToolName(now.id, DB_TOOL_QUERY)} for it instead.`, 'Not run: that is a read') };
      }
      if (verdict.class === 'multi') {
        return { refusal: refused(`${REFUSAL_PREFIX}Only one statement can be run at a time, and this text holds more than one. ${RETRY_NOTE} Send each change as its own call; the user is asked about each.`, 'Not run: more than one statement') };
      }
      if (verdict.class !== 'write' && verdict.class !== 'ddl') {
        const why = verdict.reason !== undefined ? ` (${verdict.reason})` : '';
        return { refusal: refused(`${REFUSAL_PREFIX}Only a single statement that changes data or tables can be run with this tool, and this one is something else${why}. ${PERMANENT_NOTE} Say in your reply what you wanted to do.`, 'Not run: not a statement this tool runs') };
      }
      return { connector: now, verdict, payload: { connectorId: now.id, engine: now.engine, database: dbTarget(now), sql: args.sql } };
    };

    const executeTool: ToolSpec<SqlArgs> = {
      ...common,
      name: connectorToolName(connector.id, DB_TOOL_EXECUTE),
      description:
        `Run one SQL statement that changes the user's ${engineName} database "${connector.name}" (INSERT, UPDATE, DELETE, or a change to a table). ` +
        'The user is shown the exact statement and must say yes every time; nothing runs without that. One statement per call.',
      effect: 'write',
      contentKind: 'external',
      schema: SqlArgs,
      approval(args): Promise<ApprovalDescriptor | null> {
        const described = describeChange(args);
        if ('refusal' in described) return Promise.reject(new RefusedBeforeAsking(described.refusal));
        const firstLine = args.sql.trim().split(/\r?\n/)[0] ?? '';
        return Promise.resolve({
          kind: 'db-statement',
          action: 'db-write',
          ruleKey: `database:${described.connector.id}`,
          summary: `Change the database "${described.connector.name}": ${firstLine.slice(0, 160)}`,
          payload: described.payload,
          reason: described.verdict.reason ?? 'This statement changes the database.',
          // A database change is never something to wave through "from now on": each one is looked at.
          alwaysAllowOffered: false,
        });
      },
      async run(args, ctx): Promise<ToolOutput> {
        const described = describeChange(args);
        if ('refusal' in described) return described.refusal;
        const now = described.connector;
        // The text handed to the database is the `sql` field of the payload the owner approved, untouched.
        const sql = described.payload.sql;
        try {
          const result = await withSession(now, ctx.botId, deps, ctx.signal, false, (session) => session.query(sql, dbLimits(now)), ctx.noteSecret);
          await audit(ctx, deps, now, DB_TOOL_EXECUTE, 'db-write', 'ok', sql, result.rowsAffected !== undefined ? `rows=${result.rowsAffected}` : undefined);
          return {
            ok: true,
            modelText: dataNote(renderChange(now, result), source),
            summary: `Changed the database "${now.name}"${result.rowsAffected !== undefined ? `: ${result.rowsAffected.toLocaleString('en-US')} ${result.rowsAffected === 1 ? 'row' : 'rows'}` : ''}`,
            ui: { kind: 'connector', connectorId: now.id, tool: DB_TOOL_EXECUTE },
            meta: { dataFramed: true },
          };
        } catch (err) {
          const failure = failureOf(err, now);
          await audit(ctx, deps, now, DB_TOOL_EXECUTE, 'db-write', failure.status, sql, failure.detail);
          return failed(now, failure, DB_TOOL_EXECUTE);
        }
      },
    };
    specs.push(executeTool);
    return specs;
  }

  async function verify(connector: DatabaseConnector, botId: string, deps: ConnectorDeps, signal: AbortSignal): Promise<ConnectorVerifyResult> {
    try {
      await withSession(connector, botId, deps, signal, true, (session) => session.query('SELECT 1', { maxRows: 1, timeoutMs: Math.min(connector.timeoutMs, VERIFY_TIMEOUT_MS) }));
      return { ok: true, message: connector.engine === 'sqlite' ? 'The database file was opened and it answered.' : 'Connected: the database answered.' };
    } catch (err) {
      if (!(err instanceof DbError) && !(err instanceof TunnelError)) deps.log('database check failed', err);
      const failure = failureOf(err, connector);
      // The owner's own check is where a certificate that could not be verified is shown, so they can decide about it.
      return {
        ok: false,
        message: failure.message,
        ...(failure.certificate !== undefined ? { certificate: failure.certificate } : {}),
        ...(failure.certificateChanged === true ? { certificateChanged: true } : {}),
      };
    }
  }

  async function browseSchema(connector: DatabaseConnector, botId: string, deps: ConnectorDeps, signal: AbortSignal): Promise<DbSchemaResult> {
    try {
      const schema: DbSchema = await withSession(connector, botId, deps, signal, true, (session) => session.schema());
      return { ok: true, schema };
    } catch (err) {
      if (!(err instanceof DbError) && !(err instanceof TunnelError)) deps.log('reading the database tables failed', err);
      return { ok: false, message: failureOf(err, connector).message };
    }
  }

  /** The owner's own test button. A changing statement runs only when they confirmed that exact call. */
  async function testCall(connector: DatabaseConnector, req: ConnectorTestCallReq, deps: ConnectorDeps, signal: AbortSignal): Promise<ConnectorTestResult> {
    const started = Date.now();
    const operation = connectorOfTool(req.tool);
    if (operation === null || operation.connectorId !== connector.id) return { ok: false, message: 'That is not one of this connection’s tools.' };
    const sql = req.args.sql;
    try {
      if (operation.operation === DB_TOOL_SCHEMA) {
        const schema = await withSession(connector, req.botId, deps, signal, true, (session) => session.schema());
        return {
          ok: true,
          message: schema.tables.length === 0 ? 'The database answered: it has no tables this login can see.' : `The database answered: ${schema.tables.length} ${schema.tables.length === 1 ? 'table' : 'tables'}${schema.truncated ? ' (the list was cut)' : ''}.`,
          rows: { columns: ['Table', 'Columns'], rows: schema.tables.map((table) => [table.schema !== undefined ? `${table.schema}.${table.name}` : table.name, table.columns.map((column) => column.name).join(', ')]), truncated: schema.truncated },
          durationMs: Date.now() - started,
        };
      }
      if (typeof sql !== 'string' || sql === '' || sql.length > MAX_SQL_CHARS) return { ok: false, message: 'Type one SQL statement to try.' };
      const verdict = classifyStatement(sql, connector.engine);
      if (operation.operation === DB_TOOL_QUERY) {
        if (verdict.class !== 'read') {
          return { ok: false, message: `Not run: only a single read (a SELECT) can be tried here${verdict.reason !== undefined ? `, and ${verdict.reason}` : ''}.` };
        }
        const result = await withSession(connector, req.botId, deps, signal, true, (session) => session.query(sql, dbLimits(connector)));
        return {
          ok: true,
          message: result.rows.length === 0 ? 'The database answered: no rows match.' : `The database answered: ${result.rows.length} ${result.rows.length === 1 ? 'row' : 'rows'}${result.truncated ? `, cut at this connection's limit of ${connector.maxRows}` : ''}.`,
          rows: { columns: result.columns, rows: result.rows, truncated: result.truncated },
          durationMs: Date.now() - started,
        };
      }
      if (operation.operation === DB_TOOL_EXECUTE) {
        if (!connector.allowWrites) return { ok: false, message: 'Not run: changes are switched off for this connection.' };
        if (verdict.class !== 'write' && verdict.class !== 'ddl') {
          return { ok: false, message: `Not run: only a single statement that changes data or tables can be tried here${verdict.reason !== undefined ? ` (${verdict.reason})` : ''}.` };
        }
        if (req.confirmWrite !== true) return { ok: false, needsConfirm: true, message: 'This statement changes your database. Nothing has been run. Confirm to run it exactly as written.' };
        const result = await withSession(connector, req.botId, deps, signal, false, (session) => session.query(sql, dbLimits(connector)));
        return {
          ok: true,
          message: result.rowsAffected !== undefined ? `The statement ran. ${result.rowsAffected} ${result.rowsAffected === 1 ? 'row was' : 'rows were'} changed.` : 'The statement ran.',
          ...(result.columns.length > 0 ? { rows: { columns: result.columns, rows: result.rows, truncated: result.truncated } } : {}),
          durationMs: Date.now() - started,
        };
      }
      return { ok: false, message: 'That is not one of this connection’s tools.' };
    } catch (err) {
      if (!(err instanceof DbError) && !(err instanceof TunnelError)) deps.log('database test call failed', err);
      return { ok: false, message: failureOf(err, connector).message, durationMs: Date.now() - started };
    }
  }

  return { handler: { kind: 'database', tools, verify, testCall }, browseSchema };
}

const DEFAULT = createDatabaseHandler();

/** Connector for a database: `<id>__schema`, `<id>__query` and, where the owner allowed changes, `<id>__execute`. */
export const databaseHandler: ConnectorKindHandler<DatabaseConnector> = DEFAULT.handler;

/** Tables, columns, types and keys, for the owner's schema view. */
export function browseSchema(connector: DatabaseConnector, botId: string, deps: ConnectorDeps, signal: AbortSignal): Promise<DbSchemaResult> {
  return DEFAULT.browseSchema(connector, botId, deps, signal);
}
