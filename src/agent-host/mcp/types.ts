/**
 * Model Context Protocol client: the seams. (These interfaces used to be a
 * sketch under stubs/; they are now the contract the client, the transports
 * and the service are built to.)
 *
 * Requirements: M7 (client over stdio and Streamable HTTP, a settings page),
 * SEC13 (tool descriptions and results are untrusted; a server on this
 * computer starts inside the sandbox with a filtered environment), SEC9 (a
 * server a project brings along needs folder trust first).
 */
import type { McpServerConfig } from '../../shared/mcp';
import type { Timers } from '../../providers/types';

export type { McpServerConfig } from '../../shared/mcp';

/** One JSON-RPC 2.0 message, already parsed. Its content is untrusted. */
export type JsonRpcMessage = Record<string, unknown>;

/**
 * How messages reach a server. Two exist: lines over a process's standard
 * streams, and Streamable HTTP. A transport moves messages; it knows nothing
 * of tools.
 */
export interface McpTransport {
  /** Opens the connection. Rejects with a plain-language Error when the server cannot be reached. */
  start(signal?: AbortSignal): Promise<void>;
  send(message: JsonRpcMessage, signal?: AbortSignal): Promise<void>;
  onMessage(cb: (message: JsonRpcMessage) => void): void;
  /** Called once, when the connection ends for any reason other than `close`. */
  onClose(cb: (reason: string) => void): void;
  close(): Promise<void>;
  /** For a server run on this computer: whether its process is held inside the command sandbox. Undefined for HTTP. */
  contained?(): boolean | undefined;
  /** Told the revision the two sides agreed on, for a transport that has to repeat it (the HTTP header). */
  setProtocolVersion?(version: string): void;
  /** Lines or bodies that were not a JSON object and were dropped. */
  malformed?(): number;
}

/** A tool as the server describes it. Every string is untrusted: shown as data, never followed. */
export interface McpToolInfo {
  name: string;
  description: string;
  /** JSON Schema of the arguments, as sent. Checked and bounded before it is offered to a model. */
  inputSchema: Record<string, unknown>;
}

export interface McpToolResult {
  isError: boolean;
  /** Untrusted data (SEC13): the text parts of the result, joined. */
  content: string;
  /** The result held parts that are not text (pictures, resources); they were named, not embedded. */
  omitted?: number;
  /** The text was longer than `maxResultBytes` and was cut there. */
  truncated?: boolean;
}

export interface McpClientOptions {
  clientName: string;
  clientVersion: string;
  /** How long one request may take. */
  requestTimeoutMs: number;
  /** The most text one result may hold; the rest is cut and the result says so. */
  maxResultBytes: number;
  /** How long the opening handshake and the tool listing may take. Defaults to `requestTimeoutMs`. */
  connectTimeoutMs?: number;
  /** Injectable so time limits can be tested without waiting. */
  timers?: Timers;
  log(message: string, err?: unknown): void;
}

/** What the reader dropped, for the log and for tests. Nothing here is shown to a model. */
export interface McpClientStats {
  /** Answers whose id matched no waiting request (late, repeated or invented). */
  unknownIds: number;
  /** Messages that were not JSON-RPC at all. */
  malformed: number;
}

export interface McpClient {
  /** The initialize handshake. Rejects when the server speaks no revision this client knows. */
  connect(signal?: AbortSignal): Promise<void>;
  /** Protocol revision negotiated with the server. */
  protocolVersion(): string | undefined;
  listTools(signal?: AbortSignal): Promise<McpToolInfo[]>;
  callTool(name: string, args: unknown, signal?: AbortSignal): Promise<McpToolResult>;
  /** Asks the server whether it is still there. */
  ping(signal?: AbortSignal): Promise<void>;
  /** Called when the server says its tool list changed. The client does not re-read the list by itself. */
  onToolsChanged(cb: () => void): void;
  onClose(cb: (reason: string) => void): void;
  stats(): McpClientStats;
  close(): Promise<void>;
}

/** What the service needs to know to build a transport for one configured server. */
export type McpServerSpec = McpServerConfig;
