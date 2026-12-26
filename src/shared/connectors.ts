import { z } from 'zod';
import { ID_PATTERN } from './ids';

/**
 * Connectors: the owner's own HTTP APIs and databases, offered to bots as
 * tools. A connector is a manifest (below, stored in settings) plus
 * credentials (in the vault, per connector AND per bot). Which bots may use
 * which connector tool is the bot's tool allowlist and nothing else.
 *
 * The helpers that read these settings live in ./connectorTools and are
 * re-exported at the foot of this file.
 */

/** Short enough that `<id>__<operation>` always fits a function name (64 characters). */
export const ConnectorId = z.string().regex(ID_PATTERN).max(24);

export const ConnectorAuth = z.discriminatedUnion('type', [
  z.object({ type: z.literal('none') }),
  z.object({ type: z.literal('api-key'), in: z.enum(['header', 'query']), name: z.string().min(1).max(100).regex(/^[A-Za-z0-9_-]+$/) }),
  z.object({ type: z.literal('bearer') }),
  z.object({ type: z.literal('basic') }),
  z.object({
    type: z.literal('oauth2'),
    authorizationUrl: z.string().url().max(2048),
    tokenUrl: z.string().url().max(2048),
    clientId: z.string().min(1).max(256),
    scopes: z.array(z.string().min(1).max(200)).max(50),
    /**
     * How the client proves itself at the token address. 'none': a public client (PKCE only). 'post' and
     * 'basic' send a client secret, which lives in the vault (`connectoroauth:<connectorId>`), never here.
     */
    clientAuth: z.enum(['none', 'post', 'basic']).default('none'),
  }),
  /**
   * A client id and a secret, typed like a user name and a password, that the main process exchanges for a token
   * of a few hours at the service's own address (OAuth's "client credentials"). Only that token, never the secret,
   * is used for calls, in the header named here.
   */
  z.object({
    type: z.literal('client-credentials'),
    tokenPath: z.string().max(200).regex(/^(\/[A-Za-z0-9_-]+)+$/),
    header: z.string().min(1).max(100).regex(/^[A-Za-z0-9-]+$/),
  }),
]);
export type ConnectorAuth = z.infer<typeof ConnectorAuth>;

const JsonSchemaObject = z.record(z.string(), z.unknown());

export const HttpParameter = z.object({
  name: z.string().min(1).max(100),
  /** 'answer': not sent. The app keeps only what fits it of the answer (see `answer` of an operation). */
  in: z.enum(['path', 'query', 'header', 'body', 'answer']),
  required: z.boolean(),
  /** JSON Schema of the value. */
  schema: JsonSchemaObject,
  description: z.string().max(1000).optional(),
  /** The name on the wire, where a tool argument cannot carry it: "from" is sent as "created[gte]". */
  sendAs: z.string().min(1).max(100).optional(),
  /** A day the bot writes as 2026-03-14 is sent the way the service wants it. Midnight is this computer's. */
  dateAs: z.enum(['unix-seconds', 'date-time']).optional(),
  /** The value has to begin with this, or nothing is sent. For ids that name their own kind, so that an order's action cannot be pointed at a customer. */
  startsWith: z.string().min(1).max(100).optional(),
});
export type HttpParameter = z.infer<typeof HttpParameter>;

export const HttpOperation = z.object({
  /** Becomes the second half of the tool name. No double underscore: that is the separator. */
  name: z
    .string()
    .regex(/^[a-z0-9_]{1,38}$/)
    .refine((name) => !name.includes('__'), 'An operation name cannot contain two underscores in a row.'),
  description: z.string().max(2000),
  method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']),
  /** Path under the base URL, with {placeholders} for path parameters. */
  path: z.string().min(1).max(2000).regex(/^\//),
  parameters: z.array(HttpParameter).max(50).default([]),
  bodySchema: JsonSchemaObject.optional(),
  /** How a body is sent: JSON, or as a web form (application/x-www-form-urlencoded). */
  bodyEncoding: z.enum(['json', 'form']).default('json'),
  /** GET and HEAD import as 'read', everything else as 'write'. */
  access: z.enum(['read', 'write']),
  /** The owner marked a read operation as one that changes things. It can be raised, never lowered. */
  accessRaised: z.boolean().optional(),
  /** Sent with every call and never chosen by a bot, such as the version of the service's interface. */
  fixed: z.array(z.object({ in: z.enum(['query', 'header']), name: z.string().min(1).max(100), value: z.string().max(500) })).max(10).optional(),
  /**
   * The only parts of an answer a bot is given: "billing.email", through lists as if they were not there.
   * ":money" turns an amount in the currency's smallest unit into "25.00 EUR", ":time" seconds into a date.
   */
  keep: z.array(z.string().regex(/^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*(:money|:time)?$/).max(120)).max(80).optional(),
  /**
   * For a service that is asked in GraphQL: the question, written here once. A bot fills in its variables (the
   * parameters, all of them sent in the body) and never the question. See `operationAccess` for what makes it a read.
   */
  graphql: z.string().min(1).max(4000).optional(),
  /** The answer is what Home Assistant says about devices, or about their past: written out in a line each (agent-host/connectors/http/home.ts). */
  answer: z.enum(['home-states', 'home-history']).optional(),
})
  .refine((operation) => operation.answer !== undefined || operation.parameters.every((parameter) => parameter.in !== 'answer'), 'Only an action whose answer the app reads can have a parameter for the answer.')
  .refine(
    (operation) =>
      operation.graphql === undefined ||
      (operation.method === 'POST' && operation.bodyEncoding === 'json' && operation.bodySchema === undefined && !operation.path.includes('{') && operation.parameters.every((parameter) => parameter.in === 'body') && !(operation.fixed ?? []).some((entry) => entry.in === 'query')),
    'A GraphQL action is a POST whose parameters are all sent in the body: nothing else may carry a second question.',
  );
export type HttpOperation = z.infer<typeof HttpOperation>;

export const SshTunnelConfig = z.object({
  host: z.string().min(1).max(253),
  port: z.number().int().min(1).max(65535).default(22),
  username: z.string().min(1).max(100),
  auth: z.enum(['key', 'password']),
  /** Pinned when the tunnel is set up. A server that presents another key is not talked to. */
  hostKeyFingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}=?$/),
});
export type SshTunnelConfig = z.infer<typeof SshTunnelConfig>;

/** `host` or `host:port`. */
const AllowedHost = z.string().min(1).max(260).regex(/^[A-Za-z0-9.-]+(:\d{1,5})?$/);

export const HttpApiConnector = z.object({
  kind: z.literal('http-api'),
  id: ConnectorId,
  name: z.string().min(1).max(80),
  enabled: z.boolean().default(true),
  baseUrl: z.string().url().max(2048),
  /** The only hosts a call may go to, redirects included. */
  allowedHosts: z.array(AllowedHost).max(50).default([]),
  auth: ConnectorAuth.default({ type: 'none' }),
  operations: z.array(HttpOperation).max(100).default([]),
  tunnel: SshTunnelConfig.optional(),
  /** Set up from a ready-made connection (./shopPresets). Decides which form the page shows, and for a smart home that its actions are judged by stricter rules of their own (./homeAssistant). */
  preset: z.enum(['woocommerce', 'shopify', 'stripe', 'home-assistant']).optional(),
});
export type HttpApiConnector = z.infer<typeof HttpApiConnector>;

export const DatabaseEngine = z.enum(['sqlite', 'postgresql', 'mysql', 'mssql']);
export type DatabaseEngine = z.infer<typeof DatabaseEngine>;

export const DatabaseConnector = z.object({
  kind: z.literal('database'),
  id: ConnectorId,
  name: z.string().min(1).max(80),
  enabled: z.boolean().default(true),
  engine: DatabaseEngine,
  /** SQLite only: the database file, chosen in the system's own dialog. */
  file: z.string().min(1).max(4096).optional(),
  host: z.string().min(1).max(253).optional(),
  port: z.number().int().min(1).max(65535).optional(),
  database: z.string().min(1).max(128).optional(),
  username: z.string().min(1).max(128).optional(),
  tls: z.enum(['verify', 'off']).default('verify'),
  /**
   * SHA-256 (hex) of the one server certificate the owner chose to trust for this connection, for a server
   * whose certificate does not pass the usual check (a self-signed one, say). With it set, the server must
   * present exactly this certificate; any other is refused.
   */
  tlsPinnedCertSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  /** Read-only is the default. Even when true, every statement that is not a read asks first. */
  allowWrites: z.boolean().default(false),
  maxRows: z.number().int().min(1).max(5000).default(200),
  timeoutMs: z.number().int().min(1000).max(120_000).default(15_000),
  tunnel: SshTunnelConfig.optional(),
});
export type DatabaseConnector = z.infer<typeof DatabaseConnector>;

export const FILES_MAX_FOLDERS = 8;

/**
 * Folders of spreadsheets and other files the owner shares with bots: listed,
 * read and queried as tables, and (per folder, when the owner allows it)
 * appended to. Nothing here has a credential. A folder is chosen in the
 * system's own dialog; a file found in it is untrusted input.
 */
export const FilesConnector = z.object({
  kind: z.literal('files'),
  id: ConnectorId,
  name: z.string().min(1).max(80),
  enabled: z.boolean().default(true),
  folders: z
    .array(
      z.object({
        path: z.string().min(1).max(4096),
        /** Rows may be added to the tables in this folder. Every append still asks first. */
        append: z.boolean().default(false),
      }),
    )
    .min(1)
    .max(FILES_MAX_FOLDERS),
});
export type FilesConnector = z.infer<typeof FilesConnector>;

export const SHEETS_MAX_SPREADSHEETS = 20;

/** The id in the address of a Google spreadsheet. No dot, slash or percent sign, so it is always exactly one part of a path. */
export const SpreadsheetId = z.string().regex(/^[A-Za-z0-9_-]{10,128}$/);

/**
 * Spreadsheets in Google Sheets the owner shares with bots, one by one. The
 * list is the whole reach of the connection: the main process refuses a
 * request about any other spreadsheet (main/broker/sheetsGuard.ts). There is
 * no address in here and no client id: the one is fixed, the other is the
 * registration Gmail uses (`integrations.oauth.google`).
 */
export const GoogleSheetsConnector = z.object({
  kind: z.literal('google-sheets'),
  id: ConnectorId,
  name: z.string().min(1).max(80),
  enabled: z.boolean().default(true),
  spreadsheets: z
    .array(
      z.object({
        id: SpreadsheetId,
        /** Its title when the owner added it, made unique in this list. What a bot calls it by. */
        name: z.string().min(1).max(120),
        /** The tabs it had when it was last looked up. For the owner's page only: a bot is always told the tabs there are now. */
        tabs: z.array(z.string().max(200)).max(200).default([]),
        /**
         * The owner's tick "Bots may add rows here without asking", for this one spreadsheet. Absent means off. No
         * ordinary save of the settings can switch it on, whoever asks for the save: see main/sheetTicks.ts.
         */
        addRowsUnasked: z.boolean().optional(),
      }),
    )
    .max(SHEETS_MAX_SPREADSHEETS)
    .refine((list) => new Set(list.map((entry) => entry.id)).size === list.length, 'A spreadsheet is in the list twice.')
    .refine((list) => new Set(list.map((entry) => entry.name.toLowerCase())).size === list.length, 'Two spreadsheets in the list have the same name.')
    .default([]),
  /**
   * Off: the sign-in asks for reading only, and no tool that changes anything exists. On: a sign-in of its own with
   * the wider permission, and a change still asks first, but for rows added to a spreadsheet the owner ticked for it.
   */
  allowChanges: z.boolean().default(false),
});
export type GoogleSheetsConnector = z.infer<typeof GoogleSheetsConnector>;

/** The number Intuit gives a company ("realm id"). Digits only, so it is always exactly one part of a path. */
export const QuickBooksCompanyId = z.string().regex(/^\d{1,32}$/);

/**
 * The books of one company in QuickBooks Online, for reading. Which company
 * that is, is not in here: it comes with the sign-in and is kept with it, so
 * no change of the settings can point a sign-in at another one. The client
 * id is that of the owner's own app at Intuit; its secret is in the vault.
 */
export const QuickBooksConnector = z.object({
  kind: z.literal('quickbooks'),
  id: ConnectorId,
  name: z.string().min(1).max(80),
  enabled: z.boolean().default(true),
  /** 'test': the free test company every developer account has, with its own keys and its own address. 'real': the owner's books. */
  books: z.enum(['test', 'real']).default('test'),
  clientId: z.string().regex(/^[A-Za-z0-9_-]{8,256}$/).optional(),
});
export type QuickBooksConnector = z.infer<typeof QuickBooksConnector>;

export const ConnectorConfig = z.discriminatedUnion('kind', [HttpApiConnector, DatabaseConnector, FilesConnector, GoogleSheetsConnector, QuickBooksConnector]);
export type ConnectorConfig = z.infer<typeof ConnectorConfig>;

const SecretText = z.string().min(1).max(16_384);

/**
 * What the host is handed to make one call. Everything here is a secret:
 * it is attached at the network boundary and never shown to a model, written
 * to a transcript or logged.
 */
export const ConnectorCredential = z.object({
  apiKey: SecretText.optional(),
  bearer: SecretText.optional(),
  basic: z.object({ username: z.string().max(320), password: SecretText }).optional(),
  /** A short-lived access token only; the refresh token stays in the main process. */
  oauth: z
    .object({
      accessToken: SecretText,
      expiresAt: z.string().max(64),
      /** QuickBooks: the company the sign-in is for. Not a secret: it stands in the address of every request. */
      company: QuickBooksCompanyId.optional(),
    })
    .optional(),
  dbPassword: SecretText.optional(),
  tunnelKey: z.string().min(1).max(32_768).optional(),
  tunnelPassphrase: SecretText.optional(),
  tunnelPassword: SecretText.optional(),
});
export type ConnectorCredential = z.infer<typeof ConnectorCredential>;

/** What the owner types in. OAuth tokens are not typed: they come from a sign-in. */
export const ConnectorSecretInput = ConnectorCredential.omit({ oauth: true });
export type ConnectorSecretInput = z.infer<typeof ConnectorSecretInput>;

/** The approval payload of a write call: the request exactly as it will be made, with secrets masked. */
export interface ConnectorCallPayload {
  connectorId: string;
  tool: string;
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: unknown;
}

/** The approval payload of an append to a table file: the rows shown are the rows written. */
export interface FileAppendPayload {
  connectorId: string;
  /** Absolute path of the file. */
  file: string;
  rows: string[][];
}

/** How many cells of a row a card shows beside the ones that change. */
export const SHEETS_ROW_CELLS_SHOWN = 5;

/** What a cell can be given: a text, a number or yes/no. Never a formula: values are sent as they are (RAW). */
export const SheetValue = z.union([z.string(), z.number(), z.boolean()]);
export type SheetValue = z.infer<typeof SheetValue>;

const SheetPlace = z.object({
  connectorId: ConnectorId,
  tool: z.string().max(64),
  /** The name is the owner's list's, the id is where the change really goes. */
  spreadsheet: z.object({ name: z.string().max(120), id: SpreadsheetId }),
  tab: z.string().max(500),
  /** Google's own number for the tab. A name can be given to another tab between the question and the change; this cannot. */
  tabId: z.number().int().min(0),
});

/** The approval payload of rows added to a tab: the rows shown are the rows written. `null` is a cell left empty. */
export const SheetRowsPayload = SheetPlace.extend({ columns: z.array(z.string()), rows: z.array(z.array(SheetValue.nullable())) });
export type SheetRowsPayload = z.infer<typeof SheetRowsPayload>;

/**
 * The approval payload of changed cells, each with what it holds now. `holds` is the content itself (a formula's own
 * text), `shown` what the spreadsheet displays for it. Both are read again right before writing and must be the same.
 */
export const SheetCellsPayload = SheetPlace.extend({
  cells: z.array(
    z.object({
      cell: z.string().max(20),
      column: z.string(),
      row: z.number().int(),
      /** What the first few cells of the row that are not empty show, so that a person sees which row it is. */
      rowShows: z.array(z.string()).max(SHEETS_ROW_CELLS_SHOWN),
      /** SHA-256 over every cell of the row, what it holds and what it shows: another row in its place, or a change anywhere in it, is noticed. */
      rowHash: z.string().regex(/^[0-9a-f]{64}$/),
      before: z.object({ shown: z.string(), holds: SheetValue.nullable() }),
      after: SheetValue,
    }),
  ),
});
export type SheetCellsPayload = z.infer<typeof SheetCellsPayload>;

/** The approval payload of a statement that is not a read: the SQL shown is the SQL run. */
export interface DbStatementPayload {
  connectorId: string;
  engine: DatabaseEngine;
  database: string;
  sql: string;
}

/** `unknown` is refused like a write: a statement the classifier cannot read is never run as a read. */
export type StatementClass = 'read' | 'write' | 'ddl' | 'multi' | 'transaction' | 'admin' | 'unknown';

export interface ConnectorTestResult {
  ok: boolean;
  /** Plain words: what happened. */
  message: string;
  /** The request as made, secrets masked. */
  request?: { method: string; url: string; headers: Record<string, string>; body?: string };
  response?: { status: number; headers: Record<string, string>; body: string; truncated: boolean };
  /** For a database: column names and the first rows. */
  rows?: { columns: string[]; rows: unknown[][]; truncated: boolean };
  /** The call would change something and was not made because the owner had not confirmed it. */
  needsConfirm?: boolean;
  durationMs?: number;
}

/** A server certificate that was refused, as the owner is shown it before deciding whether to trust it. */
export interface DbCertificate {
  /** SHA-256 of the certificate, in hex. */
  sha256: string;
  subject: string;
  issuer: string;
  validTo: string;
}

/** The answer to "check this connection". */
export interface ConnectorVerifyResult {
  ok: boolean;
  message: string;
  /** A database server's certificate that could not be checked, or that is not the one trusted before. */
  certificate?: DbCertificate;
  /** True when `certificate` differs from the one the owner trusted for this connection. */
  certificateChanged?: boolean;
}

export interface DbSchema {
  tables: {
    schema?: string;
    name: string;
    columns: { name: string; type: string; nullable: boolean; primaryKey: boolean; references?: string }[];
  }[];
  /** The database has more tables or columns than are listed. */
  truncated: boolean;
}

export type OpenApiImportResult = { ok: true; draft: HttpApiConnector; notes: string[] } | { ok: false; message: string };

export * from './connectorTools';
