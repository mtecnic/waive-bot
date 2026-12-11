import type { DatabaseEngine, StatementClass } from '../../../shared/connectors';

/**
 * Decides what one piece of SQL is before it is allowed anywhere near a
 * database: a single read, a single change, or something that is refused.
 *
 * This is one layer of several (the database login, a read-only session,
 * limits, approvals). It is deliberately one-sided: whenever two readings of
 * the text are possible (a server setting that changes how a backslash or a
 * comment is read), the answer is 'unknown', and 'unknown' is refused. A
 * read that is wrongly refused costs a retry; a change that is wrongly let
 * through as a read costs the owner's data.
 *
 * The text is only read here, never rewritten: what is classified is what
 * is run.
 */

export interface Classification {
  class: StatementClass;
  /** How many statements the text holds. More than one is always 'multi'. */
  statements: number;
  /** Plain words: why it is not a read, or why it could not be placed. */
  reason?: string;
}

type TokenKind = 'word' | 'ident' | 'string' | 'number' | 'punct';

interface Token {
  kind: TokenKind;
  /** A word in upper case, an identifier without its quotes, a punctuation mark as written. */
  text: string;
}

class Unreadable extends Error {}

const isWordStart = (ch: string): boolean => /[A-Za-z_\u0080-￿]/.test(ch);
const isWordPart = (ch: string): boolean => /[A-Za-z0-9_$#@\u0080-￿]/.test(ch);
const isSpace = (ch: string): boolean => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v';

/**
 * Splits the text into statements of tokens. Strings, quoted names and
 * comments are skipped as each engine reads them, so a semicolon or a
 * keyword inside one of them is not mistaken for SQL, and SQL hidden behind
 * something that only looks like one of them is not missed.
 */
function tokenize(sql: string, engine: DatabaseEngine): Token[][] {
  const statements: Token[][] = [];
  let current: Token[] = [];
  const n = sql.length;
  let i = 0;

  /**
   * A quoted run that ends at the same quote character, where the quote is
   * written twice to mean itself. `backslash` says how a backslash is read:
   * 'escape' (it protects the next character), 'plain' (it is an ordinary
   * character), or 'either' (the server's settings decide, so a backslash
   * right before a quote makes the text unreadable for us).
   */
  const quoted = (start: number, quote: string, backslash: 'escape' | 'plain' | 'either'): { end: number; text: string } => {
    let j = start + 1;
    let text = '';
    for (;;) {
      if (j >= n) throw new Unreadable('a quoted part is never closed');
      const ch = sql.charAt(j);
      if (ch === '\\' && backslash !== 'plain') {
        if (backslash === 'escape') {
          if (j + 1 >= n) throw new Unreadable('a quoted part is never closed');
          text += sql.charAt(j + 1);
          j += 2;
          continue;
        }
        // 'either': count the run of backslashes. Only an odd run directly before a quote reads two ways.
        let run = 0;
        while (sql.charAt(j + run) === '\\') run += 1;
        if (run % 2 === 1 && sql.charAt(j + run) === quote) throw new Unreadable('a backslash before a quote can be read two ways');
        text += sql.slice(j, j + run);
        j += run;
        continue;
      }
      if (ch === quote) {
        if (sql.charAt(j + 1) === quote) {
          text += quote;
          j += 2;
          continue;
        }
        return { end: j + 1, text };
      }
      text += ch;
      j += 1;
    }
  };

  const stringBackslash: 'plain' | 'either' = engine === 'postgresql' || engine === 'mysql' ? 'either' : 'plain';
  const nestedComments = engine === 'postgresql' || engine === 'mssql';

  while (i < n) {
    const ch = sql.charAt(i);
    const next = sql.charAt(i + 1);
    if (ch === '\u0000') throw new Unreadable('the text holds a character that is not allowed');
    if (isSpace(ch)) {
      i += 1;
      continue;
    }
    // Line comments.
    if (ch === '-' && next === '-') {
      // MySQL reads "--" as a comment only when a space follows; otherwise it is two minus signs.
      if (engine === 'mysql') {
        const after = sql.charAt(i + 2);
        if (after !== '' && !isSpace(after)) throw new Unreadable('two dashes without a space can be read two ways');
      }
      while (i < n && sql.charAt(i) !== '\n') i += 1;
      continue;
    }
    if (ch === '#' && engine === 'mysql') {
      while (i < n && sql.charAt(i) !== '\n') i += 1;
      continue;
    }
    // Block comments.
    if (ch === '/' && next === '*') {
      // MySQL and MariaDB run the inside of these as SQL.
      if (engine === 'mysql' && (sql.charAt(i + 2) === '!' || sql.slice(i + 2, i + 4).toUpperCase() === 'M!')) {
        throw new Unreadable('a comment of this form is run as SQL by the database');
      }
      let depth = 1;
      let j = i + 2;
      while (depth > 0) {
        if (j >= n) throw new Unreadable('a comment is never closed');
        if (sql.charAt(j) === '*' && sql.charAt(j + 1) === '/') {
          depth -= 1;
          j += 2;
        } else if (nestedComments && sql.charAt(j) === '/' && sql.charAt(j + 1) === '*') {
          depth += 1;
          j += 2;
        } else {
          j += 1;
        }
      }
      i = j;
      continue;
    }
    if (ch === ';') {
      if (current.length > 0) statements.push(current);
      current = [];
      i += 1;
      continue;
    }
    // PostgreSQL U&"..." and U&'...' hold escapes (\0064 for "d", or another escape character named by UESCAPE)
    // that the server decodes before it looks the name up. Read as written, U&"\0064blink_exec" is not on any
    // list here, and the server would still call dblink_exec. Refused rather than decoded: nobody needs these to read.
    if (engine === 'postgresql' && (ch === 'U' || ch === 'u') && next === '&' && (sql.charAt(i + 2) === '"' || sql.charAt(i + 2) === "'")) {
      throw new Unreadable('a name or text written with U& escapes cannot be checked');
    }
    if (ch === "'") {
      const q = quoted(i, "'", stringBackslash);
      current.push({ kind: 'string', text: q.text });
      i = q.end;
      continue;
    }
    // PostgreSQL E'...' strings always read a backslash as an escape.
    if (engine === 'postgresql' && (ch === 'E' || ch === 'e') && next === "'") {
      const q = quoted(i + 1, "'", 'escape');
      current.push({ kind: 'string', text: q.text });
      i = q.end;
      continue;
    }
    if (ch === '"') {
      // A name everywhere except MySQL, where it is a string unless a server mode says otherwise: one token either way.
      const q = quoted(i, '"', engine === 'mysql' ? 'either' : 'plain');
      current.push({ kind: engine === 'mysql' ? 'string' : 'ident', text: q.text });
      i = q.end;
      continue;
    }
    if (ch === '`') {
      if (engine === 'postgresql' || engine === 'mssql') throw new Unreadable('a backtick is not part of this database’s SQL');
      const q = quoted(i, '`', 'plain');
      current.push({ kind: 'ident', text: q.text });
      i = q.end;
      continue;
    }
    if (ch === '[' && (engine === 'mssql' || engine === 'sqlite')) {
      let j = i + 1;
      let text = '';
      for (;;) {
        if (j >= n) throw new Unreadable('a quoted part is never closed');
        const c = sql.charAt(j);
        if (c === ']') {
          if (engine === 'mssql' && sql.charAt(j + 1) === ']') {
            text += ']';
            j += 2;
            continue;
          }
          break;
        }
        text += c;
        j += 1;
      }
      current.push({ kind: 'ident', text });
      i = j + 1;
      continue;
    }
    // PostgreSQL dollar quoting: $$ ... $$ or $tag$ ... $tag$.
    if (ch === '$' && engine === 'postgresql') {
      const m = /^\$([A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?\$/.exec(sql.slice(i, i + 130));
      if (m !== null) {
        const tag = m[0];
        const close = sql.indexOf(tag, i + tag.length);
        if (close === -1) throw new Unreadable('a quoted part is never closed');
        current.push({ kind: 'string', text: sql.slice(i + tag.length, close) });
        i = close + tag.length;
        continue;
      }
    }
    if (isWordStart(ch)) {
      let j = i + 1;
      while (j < n && isWordPart(sql.charAt(j))) j += 1;
      current.push({ kind: 'word', text: sql.slice(i, j).toUpperCase() });
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[0-9A-Za-z_.]/.test(sql.charAt(j))) j += 1;
      current.push({ kind: 'number', text: sql.slice(i, j) });
      i = j;
      continue;
    }
    current.push({ kind: 'punct', text: ch });
    i += 1;
  }
  if (current.length > 0) statements.push(current);
  return statements;
}

const READ_VERBS = new Set(['SELECT', 'VALUES', 'TABLE']);
const WRITE_VERBS = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'REPLACE', 'TRUNCATE', 'UPSERT']);
const DDL_VERBS = new Set(['CREATE', 'ALTER', 'DROP', 'RENAME', 'COMMENT', 'REINDEX', 'REFRESH']);
const TRANSACTION_VERBS = new Set(['BEGIN', 'START', 'COMMIT', 'ROLLBACK', 'SAVEPOINT', 'RELEASE', 'END', 'ABORT', 'LOCK', 'UNLOCK']);
const ADMIN_VERBS = new Set([
  'SET', 'RESET', 'PRAGMA', 'ATTACH', 'DETACH', 'COPY', 'CALL', 'DO', 'EXEC', 'EXECUTE', 'PREPARE', 'DEALLOCATE', 'GRANT', 'REVOKE', 'DENY',
  'VACUUM', 'ANALYZE', 'ANALYSE', 'CLUSTER', 'CHECKPOINT', 'LISTEN', 'NOTIFY', 'UNLISTEN', 'LOAD', 'DISCARD', 'USE', 'KILL', 'FLUSH', 'HANDLER',
  'INSTALL', 'UNINSTALL', 'SHUTDOWN', 'BACKUP', 'RESTORE', 'DBCC', 'BULK', 'DECLARE', 'FETCH', 'MOVE', 'CLOSE', 'IMPORT', 'SECURITY', 'REASSIGN',
  'OPTIMIZE', 'REPAIR', 'CHECK', 'PURGE', 'CHANGE', 'XA', 'GO', 'WAITFOR', 'PRINT', 'RAISERROR', 'THROW', 'IF', 'WHILE', 'RETURN', 'OPEN',
]);
/** After CREATE, ALTER or DROP: things that belong to the server, not to the owner's data. */
const SERVER_OBJECTS = new Set(['SYSTEM', 'ROLE', 'USER', 'LOGIN', 'DATABASE', 'SERVER', 'EXTENSION', 'TABLESPACE', 'GROUP', 'SUBSCRIPTION', 'PUBLICATION', 'LANGUAGE', 'ENDPOINT', 'CREDENTIAL', 'CERTIFICATE', 'EVENT']);

/** Words that change data wherever they stand in a statement that claims to be a read. */
const CHANGING_WORDS = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'TRUNCATE', 'UPSERT']);
/** Words that cannot be part of a read at all. */
const NEVER_IN_A_READ = new Set(['DROP', 'CREATE', 'ALTER', 'GRANT', 'REVOKE']);
/** SQL Server runs a second statement without a semicolon between them, so these may not appear in a read either. */
const MSSQL_NEVER_IN_A_READ = new Set(['EXEC', 'EXECUTE', 'USE', 'BACKUP', 'RESTORE', 'SHUTDOWN', 'DBCC', 'KILL', 'WAITFOR', 'BEGIN', 'COMMIT', 'ROLLBACK', 'DECLARE', 'DENY', 'BULK', 'GO', 'PRINT', 'RAISERROR', 'THROW', 'WHILE', 'RETURN', 'SAVE']);

interface FunctionList {
  names: ReadonlySet<string>;
  prefixes: readonly string[];
}

/**
 * Functions that do something besides compute: move a sequence, read or
 * write a file on the server, reach another server, take a lock, change a
 * setting, stop someone else's session. A read that calls one is not a read.
 */
const SIDE_EFFECT_FUNCTIONS: Readonly<Record<DatabaseEngine, FunctionList>> = {
  postgresql: {
    names: new Set([
      'nextval', 'setval', 'lowrite', 'loread', 'set_config', 'pg_notify', 'pg_reload_conf', 'pg_rotate_logfile', 'pg_promote', 'pg_switch_wal',
      'pg_start_backup', 'pg_stop_backup', 'pg_stat_file', 'pg_import_system_collations', 'query_to_xml', 'query_to_xml_and_xmlschema',
      'query_to_xmlschema', 'cursor_to_xml', 'cursor_to_xmlschema', 'pg_current_logfile', 'pg_try_advisory_lock', 'pg_try_advisory_xact_lock',
      'pg_try_advisory_lock_shared', 'pg_try_advisory_xact_lock_shared', 'txid_current', 'pg_current_xact_id', 'pg_export_snapshot',
    ]),
    prefixes: ['lo_', 'dblink', 'pg_advisory_', 'pg_stat_reset', 'pg_ls_', 'pg_read_', 'pg_file_', 'pg_logical_', 'pg_replication_', 'pg_create_', 'pg_drop_', 'pg_wal_', 'pg_backup_', 'pg_terminate_', 'pg_cancel_'],
  },
  sqlite: {
    names: new Set(['load_extension', 'readfile', 'writefile', 'edit', 'fts3_tokenizer', 'zipfile', 'sqlite_dbpage', 'fsdir', 'lsdir']),
    prefixes: [],
  },
  mysql: {
    names: new Set(['load_file', 'get_lock', 'release_lock', 'release_all_locks', 'sys_exec', 'sys_eval', 'nextval', 'setval', 'master_pos_wait', 'source_pos_wait', 'sleep', 'benchmark']),
    prefixes: [],
  },
  mssql: {
    names: new Set(['openrowset', 'opendatasource', 'openquery', 'openxml', 'xp_cmdshell', 'sp_executesql']),
    prefixes: ['xp_', 'sp_'],
  },
};

function sideEffectFunction(name: string, engine: DatabaseEngine): boolean {
  const lower = name.toLowerCase();
  const list = SIDE_EFFECT_FUNCTIONS[engine];
  return list.names.has(lower) || list.prefixes.some((prefix) => lower.startsWith(prefix));
}

const isWord = (token: Token | undefined, ...words: string[]): boolean => token !== undefined && token.kind === 'word' && words.includes(token.text);
const isPunct = (token: Token | undefined, mark: string): boolean => token !== undefined && token.kind === 'punct' && token.text === mark;

type Verdict = Omit<Classification, 'statements'>;

/** Everything a statement that starts like a read must also be free of. */
function checkReadBody(tokens: Token[], engine: DatabaseEngine): Verdict {
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === undefined) continue;
    const next = tokens[i + 1];
    // A function call by its plain or its quoted name, whatever schema is written in front of it.
    if ((token.kind === 'word' || token.kind === 'ident') && isPunct(next, '(') && sideEffectFunction(token.text, engine)) {
      return { class: 'write', reason: `it calls ${token.text.toLowerCase()}(), which does more than read` };
    }
    if (token.kind !== 'word') continue;
    const word = token.text;
    if (CHANGING_WORDS.has(word)) return { class: 'write', reason: `it contains ${word}, which changes data` };
    // REPLACE is a statement in MySQL and SQLite and a harmless text function everywhere.
    if (word === 'REPLACE' && !isPunct(next, '(')) return { class: 'write', reason: 'it contains REPLACE, which changes data' };
    if (word === 'INTO') return { class: 'write', reason: 'SELECT ... INTO writes its result somewhere' };
    if (word === 'FOR' && isWord(next, 'UPDATE', 'SHARE', 'NO', 'KEY')) return { class: 'write', reason: 'it locks the rows it reads (FOR UPDATE or FOR SHARE)' };
    if (word === 'LOCK' && isWord(next, 'IN')) return { class: 'write', reason: 'it locks the rows it reads' };
    if (word === 'NEXT' && isWord(next, 'VALUE') && isWord(tokens[i + 2], 'FOR')) return { class: 'write', reason: 'it moves a sequence forward' };
    if (NEVER_IN_A_READ.has(word)) return { class: 'unknown', reason: `${word} cannot be part of a read` };
    if (engine === 'mssql' && (MSSQL_NEVER_IN_A_READ.has(word) || (word === 'SET' && i > 0))) return { class: 'unknown', reason: `${word} would start a second statement` };
  }
  return { class: 'read' };
}

/** The first word that is not inside any parentheses and is a statement verb: the statement a WITH clause leads up to. */
function mainVerbAfterWith(tokens: Token[]): string | null {
  let depth = 0;
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === undefined) continue;
    if (token.kind === 'punct' && token.text === '(') depth += 1;
    else if (token.kind === 'punct' && token.text === ')') depth -= 1;
    else if (depth === 0 && token.kind === 'word' && (READ_VERBS.has(token.text) || WRITE_VERBS.has(token.text))) return token.text;
    if (depth < 0) return null;
  }
  return null;
}

const EXPLAIN_FILLER = new Set(['VERBOSE', 'QUERY', 'PLAN', 'EXTENDED', 'PARTITIONS', 'FORMAT', 'JSON', 'TREE', 'TRADITIONAL', 'TEXT', 'XML', 'YAML']);

function classifyExplain(tokens: Token[], engine: DatabaseEngine): Verdict {
  if (engine === 'mssql') return { class: 'unknown', reason: 'EXPLAIN is not part of this database’s SQL' };
  let i = 1;
  // PostgreSQL's option list: EXPLAIN (ANALYZE, FORMAT JSON) ...
  if (isPunct(tokens[i], '(') && !isWord(tokens[i + 1], 'SELECT', 'VALUES', 'WITH', 'TABLE') && !isPunct(tokens[i + 1], '(')) {
    let depth = 0;
    for (; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (isPunct(token, '(')) depth += 1;
      else if (isPunct(token, ')')) {
        depth -= 1;
        if (depth === 0) {
          i += 1;
          break;
        }
      } else if (isWord(token, 'ANALYZE', 'ANALYSE')) {
        return { class: 'admin', reason: 'EXPLAIN ANALYZE really runs the statement' };
      }
    }
    if (depth !== 0) return { class: 'unknown', reason: 'the brackets do not match' };
  }
  for (; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (isWord(token, 'ANALYZE', 'ANALYSE')) return { class: 'admin', reason: 'EXPLAIN ANALYZE really runs the statement' };
    if (token !== undefined && token.kind === 'word' && EXPLAIN_FILLER.has(token.text)) continue;
    if (isPunct(token, '=')) continue;
    break;
  }
  const rest = tokens.slice(i);
  if (rest.length === 0) return { class: 'unknown', reason: 'there is nothing to explain' };
  // MySQL: EXPLAIN <table> describes the table.
  const only = rest[0];
  if (engine === 'mysql' && rest.length === 1 && only !== undefined && (only.kind === 'word' || only.kind === 'ident')) return { class: 'read' };
  const inner = classifyTokens(rest, engine);
  if (inner.class === 'read') return { class: 'read' };
  return { class: 'unknown', reason: 'only the plan of a read can be asked for' };
}

function classifyTokens(tokens: Token[], engine: DatabaseEngine): Verdict {
  // Leading brackets: (SELECT ...) UNION (SELECT ...).
  let start = 0;
  while (isPunct(tokens[start], '(')) start += 1;
  const first = tokens[start];
  if (first === undefined || first.kind !== 'word') return { class: 'unknown', reason: 'it does not start with a statement this app knows' };
  const verb = first.text;
  const second = tokens[start + 1];

  if (READ_VERBS.has(verb)) {
    if (verb === 'TABLE' && engine !== 'postgresql' && engine !== 'mysql') return { class: 'unknown', reason: 'it does not start with a statement this app knows' };
    return checkReadBody(tokens, engine);
  }
  if (verb === 'WITH') {
    const main = mainVerbAfterWith(tokens.slice(start));
    if (main === null) return { class: 'unknown', reason: 'the statement after WITH could not be found' };
    if (WRITE_VERBS.has(main)) return { class: 'write', reason: `the WITH clause leads to ${main}, which changes data` };
    return checkReadBody(tokens, engine);
  }
  if (verb === 'SHOW') {
    if (engine !== 'postgresql' && engine !== 'mysql') return { class: 'unknown', reason: 'SHOW is not part of this database’s SQL' };
    // SHOW CREATE TABLE and SHOW GRANTS are reads that happen to contain those words. On these two engines a
    // second statement needs a semicolon, and that was ruled out before this point.
    return { class: 'read' };
  }
  if (verb === 'DESCRIBE' || verb === 'DESC') {
    if (engine !== 'mysql') return { class: 'unknown', reason: 'DESCRIBE is not part of this database’s SQL' };
    return checkReadBody(tokens, engine);
  }
  if (verb === 'EXPLAIN') return start === 0 ? classifyExplain(tokens, engine) : { class: 'unknown', reason: 'it does not start with a statement this app knows' };

  if (WRITE_VERBS.has(verb)) return { class: 'write', reason: `${verb} changes data` };
  if (DDL_VERBS.has(verb)) {
    const object = isWord(second, 'OR') ? tokens[start + 3] : second;
    if (object !== undefined && object.kind === 'word' && SERVER_OBJECTS.has(object.text)) {
      return { class: 'admin', reason: `${verb} ${object.text} changes the database server itself` };
    }
    return { class: 'ddl', reason: `${verb} changes the structure of the database` };
  }
  if (TRANSACTION_VERBS.has(verb)) return { class: 'transaction', reason: `${verb} controls a transaction, which the app does itself` };
  if (ADMIN_VERBS.has(verb)) return { class: 'admin', reason: `${verb} is not a read` };
  return { class: 'unknown', reason: 'it does not start with a statement this app knows' };
}

/** The longest SQL text looked at. Anything longer is refused unread. */
export const MAX_SQL_CHARS = 100_000;

export function classifyStatement(sql: string, engine: DatabaseEngine): Classification {
  if (typeof sql !== 'string' || sql.length > MAX_SQL_CHARS) return { class: 'unknown', statements: 0, reason: 'the statement is too long' };
  let statements: Token[][];
  try {
    statements = tokenize(sql, engine);
  } catch (err) {
    if (err instanceof Unreadable) return { class: 'unknown', statements: 0, reason: err.message };
    throw err;
  }
  if (statements.length === 0) return { class: 'unknown', statements: 0, reason: 'there is no statement' };
  if (statements.length > 1) return { class: 'multi', statements: statements.length, reason: 'it holds more than one statement' };
  const tokens = statements[0] ?? [];
  // Brackets that do not match mean the text is not what it looks like.
  let depth = 0;
  for (const token of tokens) {
    if (isPunct(token, '(')) depth += 1;
    else if (isPunct(token, ')')) depth -= 1;
    if (depth < 0) break;
  }
  if (depth !== 0) return { class: 'unknown', statements: 1, reason: 'the brackets do not match' };
  return { ...classifyTokens(tokens, engine), statements: 1 };
}
