import type { ConnectorConfig, DatabaseConnector, FilesConnector, GoogleSheetsConnector, HttpApiConnector, HttpOperation } from './connectors';
import { CONNECTOR_TOOL_SEPARATOR } from './tools';

/**
 * Pure readers of connector settings: tool names, the host allowlist, and
 * what an operation takes. One place, used by the host (to register tools),
 * the page (to tick them on a bot) and the main process (to bind a secret
 * to where it may go).
 */

/** `<connectorId>__<operation>`. */
export function connectorToolName(connectorId: string, operation: string): string {
  return `${connectorId}${CONNECTOR_TOOL_SEPARATOR}${operation}`;
}

/** The fixed tools of a database connector. `execute` exists only where the owner allowed changes. */
export const DB_TOOL_SCHEMA = 'schema';
export const DB_TOOL_QUERY = 'query';
export const DB_TOOL_EXECUTE = 'execute';

/** The fixed tools of a files connector. `append` exists only where a folder allows it. */
export const FILES_TOOL_LIST = 'list';
export const FILES_TOOL_READ = 'read';
export const FILES_TOOL_QUERY = 'query';
export const FILES_TOOL_APPEND = 'append';

/** Whether any of a files connector's folders may be appended to. */
export function filesAllowAppend(connector: Pick<FilesConnector, 'folders'>): boolean {
  return connector.folders.some((folder) => folder.append);
}

/** The fixed tools of a Google Sheets connection. The two that change something exist only where the owner allowed changes. */
export const SHEETS_TOOL_LIST = 'list';
export const SHEETS_TOOL_READ = 'read';
export const SHEETS_TOOL_FIND = 'find';
export const SHEETS_TOOL_ADD_ROWS = 'add_rows';
export const SHEETS_TOOL_CHANGE_CELLS = 'change_cells';
export const SHEETS_READ_TOOLS = [SHEETS_TOOL_LIST, SHEETS_TOOL_READ, SHEETS_TOOL_FIND] as const;
export const SHEETS_CHANGE_TOOLS = [SHEETS_TOOL_ADD_ROWS, SHEETS_TOOL_CHANGE_CELLS] as const;

/** The operations of a Google Sheets connection as it is set up now. */
export function sheetsOperations(connector: Pick<GoogleSheetsConnector, 'allowChanges'>): string[] {
  return [...SHEETS_READ_TOOLS, ...(connector.allowChanges ? SHEETS_CHANGE_TOOLS : [])];
}

/** The fixed tools of a QuickBooks connection. None of them changes anything. */
export const QUICKBOOKS_TOOL_CUSTOMERS = 'find_customers';
export const QUICKBOOKS_TOOL_INVOICES = 'find_invoices';
export const QUICKBOOKS_TOOL_BILLS = 'find_bills';
export const QUICKBOOKS_TOOL_ACCOUNTS = 'find_accounts';
export const QUICKBOOKS_TOOL_OPEN = 'open';
export const QUICKBOOKS_TOOL_REPORT = 'report';
export const QUICKBOOKS_TOOLS = [QUICKBOOKS_TOOL_CUSTOMERS, QUICKBOOKS_TOOL_INVOICES, QUICKBOOKS_TOOL_BILLS, QUICKBOOKS_TOOL_ACCOUNTS, QUICKBOOKS_TOOL_OPEN, QUICKBOOKS_TOOL_REPORT] as const;

/** Every tool name a connector provides, whether or not it is enabled. */
export function connectorToolNames(connector: ConnectorConfig): string[] {
  if (connector.kind === 'files') {
    const names = [FILES_TOOL_LIST, FILES_TOOL_READ, FILES_TOOL_QUERY].map((tool) => connectorToolName(connector.id, tool));
    if (filesAllowAppend(connector)) names.push(connectorToolName(connector.id, FILES_TOOL_APPEND));
    return names;
  }
  if (connector.kind === 'database') {
    const names = [connectorToolName(connector.id, DB_TOOL_SCHEMA), connectorToolName(connector.id, DB_TOOL_QUERY)];
    if (connector.allowWrites) names.push(connectorToolName(connector.id, DB_TOOL_EXECUTE));
    return names;
  }
  if (connector.kind === 'google-sheets') return sheetsOperations(connector).map((tool) => connectorToolName(connector.id, tool));
  if (connector.kind === 'quickbooks') return QUICKBOOKS_TOOLS.map((tool) => connectorToolName(connector.id, tool));
  return connector.operations.map((operation) => connectorToolName(connector.id, operation.name));
}

/** Splits a tool name into its connector and operation, or null for a name that is not a connector tool's. */
export function connectorOfTool(name: string): { connectorId: string; operation: string } | null {
  const at = name.indexOf(CONNECTOR_TOOL_SEPARATOR);
  if (at <= 0) return null;
  const operation = name.slice(at + CONNECTOR_TOOL_SEPARATOR.length);
  return operation === '' ? null : { connectorId: name.slice(0, at), operation };
}

/** The connectors a bot can use right now: enabled, and with at least one of their tools on the bot's allowlist. */
export function connectorsForBot(connectors: readonly ConnectorConfig[], botTools: readonly string[]): ConnectorConfig[] {
  const allowed = new Set(botTools);
  return connectors.filter((connector) => connector.enabled && connectorToolNames(connector).some((name) => allowed.has(name)));
}

const DEFAULT_PORTS: Record<string, string> = { 'http:': '80', 'https:': '443' };

/**
 * Whether a URL is one this connector may call. The host of the base URL is
 * always allowed; anything else must be listed. An entry without a port
 * allows the scheme's default port only, so listing `api.example.com` does
 * not open every port on that machine. Compared exactly: no wildcards, no
 * suffix match (`example.com` does not allow `evil-example.com` or
 * `a.example.com`).
 */
export function hostAllowed(connector: Pick<HttpApiConnector, 'baseUrl' | 'allowedHosts'>, url: string): boolean {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return false;
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return false;
  if (target.username !== '' || target.password !== '') return false;
  const host = target.hostname.toLowerCase();
  const port = target.port !== '' ? target.port : (DEFAULT_PORTS[target.protocol] ?? '');
  try {
    const base = new URL(connector.baseUrl);
    const basePort = base.port !== '' ? base.port : (DEFAULT_PORTS[base.protocol] ?? '');
    if (base.protocol === target.protocol && base.hostname.toLowerCase() === host && basePort === port) return true;
  } catch {
    /* an unreadable base URL allows nothing by itself */
  }
  return connector.allowedHosts.some((entry) => {
    const [entryHost, entryPort] = entry.toLowerCase().split(':');
    if (entryHost !== host) return false;
    return entryPort === undefined ? port === (DEFAULT_PORTS[target.protocol] ?? '') : entryPort === port;
  });
}

/**
 * Whether a GraphQL document can only read: it holds exactly one operation
 * and that is a `query`, which by the language's own rules changes nothing.
 * GraphQL sends reads and changes alike as POST, so the document is what
 * tells them apart. Anything not plainly that, a shape this does not know
 * included, is taken for a change.
 */
export function graphqlReads(document: string): boolean {
  if (document.includes('"""')) return false;
  // Texts and remarks may hold any word; what is left is the structure.
  const bare = document.replace(/"(?:\\.|[^"\\\r\n])*"|#[^\r\n]*/g, ' ');
  if (bare.includes('"')) return false;
  const open: string[] = [];
  const words: string[] = [];
  // Between two definitions a word has to come first; a bracket there would begin an operation without one.
  let between = true;
  for (const [token] of bare.matchAll(/[A-Za-z_][A-Za-z0-9_]*|[{}()[\]]/g)) {
    if (token === '{' || token === '(' || token === '[') {
      // An operation without a word before it: allowed by the language, not used here.
      if (open.length === 0 && between) return false;
      open.push(token);
    } else if (token === '}' || token === ')' || token === ']') {
      if (open.pop() !== (token === '}' ? '{' : token === ')' ? '(' : '[')) return false;
      if (open.length === 0 && token === '}') between = true;
    } else if (open.length === 0) {
      words.push(token);
      between = false;
    }
  }
  return open.length === 0 && words[0] === 'query' && words.filter((word) => word === 'query').length === 1 && !words.includes('mutation') && !words.includes('subscription');
}

/**
 * What approving is needed for. Decided from the method, not from the stored
 * `access` field: only GET and HEAD, and a GraphQL document that can only
 * read, can ever be a read, whatever a settings file that was edited by hand
 * or restored from elsewhere says. A read the owner raised to 'write' stays one. The stored field can only make an
 * operation stricter, never looser.
 */
export function operationAccess(operation: Pick<HttpOperation, 'method' | 'access' | 'accessRaised' | 'graphql'>): 'read' | 'write' {
  const reads = operation.method === 'GET' || operation.method === 'HEAD' || (operation.method === 'POST' && operation.graphql !== undefined && graphqlReads(operation.graphql));
  if (!reads) return 'write';
  return operation.accessRaised === true || operation.access === 'write' ? 'write' : 'read';
}

/**
 * The JSON Schema of an operation's tool arguments: one property per
 * parameter (a body parameter and the body schema's own properties side by
 * side with path, query and header parameters), `required` from the
 * parameters. A name used twice keeps its first meaning.
 */
export function operationParametersSchema(operation: Pick<HttpOperation, 'parameters' | 'bodySchema'>): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const parameter of operation.parameters) {
    if (parameter.name in properties) continue;
    properties[parameter.name] = parameter.description !== undefined ? { ...parameter.schema, description: parameter.description } : parameter.schema;
    if (parameter.required) required.push(parameter.name);
  }
  if (operation.bodySchema !== undefined && !('body' in properties)) properties.body = operation.bodySchema;
  return { type: 'object', properties, ...(required.length > 0 ? { required } : {}), additionalProperties: false };
}

/** The two ceilings every database call runs under, as the driver needs them. */
export function dbLimits(connector: Pick<DatabaseConnector, 'maxRows' | 'timeoutMs'>): { maxRows: number; timeoutMs: number } {
  return { maxRows: connector.maxRows, timeoutMs: connector.timeoutMs };
}

/**
 * Where a database connector really connects, in one line that names no
 * secret: used in approvals ("database"), in test results and in the
 * credential binding.
 */
export function dbTarget(connector: DatabaseConnector): string {
  if (connector.engine === 'sqlite') return `sqlite:${connector.file ?? ''}`;
  const tls = connector.tls === 'verify' ? 'tls' : 'no-tls';
  return `${connector.engine}://${connector.username ?? ''}@${(connector.host ?? '').toLowerCase()}:${connector.port ?? defaultDbPort(connector.engine)}/${connector.database ?? ''}?${tls}`;
}

export function defaultDbPort(engine: DatabaseConnector['engine']): number {
  return engine === 'postgresql' ? 5432 : engine === 'mysql' ? 3306 : engine === 'mssql' ? 1433 : 0;
}
