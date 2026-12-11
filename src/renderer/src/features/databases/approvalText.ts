import type { DatabaseEngine } from '../../../../shared/connectors';
import type { ApprovalDescription } from '../approvals/describers';

/**
 * The words for a database change waiting in the approvals inbox. The
 * statement is shown whole and untouched, in fixed-width type: it is the
 * text the approval is bound to and the text that will run.
 */

const ENGINE_NAMES: Readonly<Record<DatabaseEngine, string>> = {
  sqlite: 'SQLite',
  postgresql: 'PostgreSQL',
  mysql: 'MySQL or MariaDB',
  mssql: 'Microsoft SQL Server',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** The stored target line in plain words: which file, or which database on which server as which user. */
export function databaseWords(engine: DatabaseEngine, target: string): string {
  if (engine === 'sqlite') return `The SQLite file ${target.replace(/^sqlite:/, '')}`;
  const match = /^[a-z]+:\/\/([^@]*)@([^/]*)\/(.*)\?(tls|no-tls)$/.exec(target);
  if (match === null) return `${ENGINE_NAMES[engine]}: ${target}`;
  const [, user, server, database, tls] = match;
  return `${ENGINE_NAMES[engine]} database "${database ?? ''}" on ${server ?? ''}, signed in as "${user ?? ''}" (${tls === 'tls' ? 'encrypted connection' : 'no encryption'})`;
}

/**
 * A database statement that is not a read: which database, and the exact
 * statement. Null when the payload is not one, so the inbox lists it field
 * by field instead of guessing.
 */
export function describeDbStatement(payload: unknown): ApprovalDescription | null {
  if (!isRecord(payload)) return null;
  const { connectorId, engine, database, sql } = payload;
  if (typeof connectorId !== 'string' || typeof database !== 'string' || typeof sql !== 'string' || sql === '') return null;
  if (engine !== 'sqlite' && engine !== 'postgresql' && engine !== 'mysql' && engine !== 'mssql') return null;
  return {
    title: 'Change data in a database',
    lines: [
      { label: 'Database', value: databaseWords(engine, database) },
      { label: 'Connection', value: connectorId },
      // Every line is drawn in fixed-width type by the inbox; the statement is not trimmed, wrapped or tidied here.
      { label: 'Statement, exactly as it will run', value: sql },
      { label: 'Can this be undone?', value: 'Not by waivebot. If you are not sure what this statement does, say no.' },
    ],
  };
}
