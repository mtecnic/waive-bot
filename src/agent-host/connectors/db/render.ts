import type { DatabaseConnector, DatabaseEngine, DbSchema } from '../../../shared/connectors';
import type { QueryResult } from './driver';

/**
 * How a database answer is written out for a model. Everything a row holds
 * is somebody's data: it is laid out as a plain table and nothing in it is
 * interpreted.
 */

export const ENGINE_NAMES: Readonly<Record<DatabaseEngine, string>> = {
  sqlite: 'SQLite',
  postgresql: 'PostgreSQL',
  mysql: 'MySQL or MariaDB',
  mssql: 'Microsoft SQL Server',
};

/** One cell on one line: a line break or a column bar inside a value must not look like the table's own. */
function cell(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  const text = typeof value === 'string' ? value : String(value);
  return text.replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/\|/g, '\\|');
}

const plural = (count: number, one: string, many: string): string => `${count.toLocaleString('en-US')} ${count === 1 ? one : many}`;

/** The words that keep "the database answered: nothing matches" apart from every kind of failure. */
export const NO_ROWS_TEXT = 'The query ran and the database answered: no rows match. This is a real, empty result.';

export function renderRows(connector: Pick<DatabaseConnector, 'name' | 'maxRows'>, result: QueryResult): string {
  if (result.columns.length === 0 && result.rows.length === 0) return NO_ROWS_TEXT;
  const lines: string[] = [];
  if (result.rows.length === 0) {
    lines.push(NO_ROWS_TEXT, `Columns: ${result.columns.map(cell).join(' | ')}`);
    return lines.join('\n');
  }
  lines.push(`Result from the database "${connector.name}": ${plural(result.rows.length, 'row', 'rows')}${result.truncated ? ' shown' : ''}, ${plural(result.columns.length, 'column', 'columns')}.`);
  lines.push(result.columns.map(cell).join(' | '));
  for (const row of result.rows) lines.push(row.map(cell).join(' | '));
  if (result.truncated) {
    lines.push(
      `[The result was cut: the database has more rows than this connection's limit of ${connector.maxRows.toLocaleString('en-US')}. Only the first ${result.rows.length.toLocaleString('en-US')} are shown. ` +
        'Do not treat this as the complete answer: count with COUNT(*), or narrow the query with WHERE, to work with all of it.]',
    );
  }
  return lines.join('\n');
}

export function renderSchema(connector: Pick<DatabaseConnector, 'name' | 'engine'>, schema: DbSchema): string {
  if (schema.tables.length === 0) return `The database "${connector.name}" answered: it has no tables this login can see.`;
  const lines = [`Tables in the database "${connector.name}" (${ENGINE_NAMES[connector.engine]}), ${plural(schema.tables.length, 'table', 'tables')}:`];
  for (const table of schema.tables) {
    const columns = table.columns.map((column) => {
      const parts = [cell(column.name), cell(column.type)];
      if (column.primaryKey) parts.push('key');
      else if (!column.nullable) parts.push('required');
      if (column.references !== undefined) parts.push(`-> ${cell(column.references)}`);
      return parts.join(' ');
    });
    lines.push(`- ${table.schema !== undefined ? `${cell(table.schema)}.` : ''}${cell(table.name)}: ${columns.join(', ')}`);
  }
  if (schema.truncated) lines.push('[The list was cut: the database has more tables or columns than are shown here.]');
  return lines.join('\n');
}

export function renderChange(connector: Pick<DatabaseConnector, 'name'>, result: QueryResult): string {
  const head =
    result.rowsAffected !== undefined
      ? `The statement ran on the database "${connector.name}". ${plural(result.rowsAffected, 'row was', 'rows were')} changed.`
      : `The statement ran on the database "${connector.name}".`;
  if (result.rows.length === 0) return head;
  return `${head}\nIt returned:\n${result.columns.map(cell).join(' | ')}\n${result.rows.map((row) => row.map(cell).join(' | ')).join('\n')}`;
}
