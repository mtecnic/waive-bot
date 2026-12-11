import { z } from 'zod';
import { ID_PATTERN } from './ids';
import { isLoopbackUrl } from './url';

/**
 * Contract for Model Context Protocol servers. A server is the owner's own
 * choice, but everything it says (tool names, descriptions, results) is
 * untrusted input: it is shown as data and can never grant a permission.
 * A credential for a server lives in the vault, never here.
 */
export const McpServerId = z.string().regex(ID_PATTERN).max(24);

/** https anywhere, or http on this computer only. */
const McpHttpUrl = z
  .string()
  .url()
  .max(2048)
  .refine((value) => /^https:\/\//i.test(value) || (/^http:\/\//i.test(value) && isLoopbackUrl(value)), 'Use an https address, or http on this computer.');

export const McpTransport = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('stdio'),
    command: z.string().min(1).max(4096),
    args: z.array(z.string().max(4096)).max(32).default([]),
    /** Names of environment variables passed through. Nothing else is inherited, and a name that looks like a secret never is. */
    envAllowlist: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)).max(32).default([]),
    /** Whether the server's process may use the network. Off unless the owner says otherwise. */
    network: z.enum(['off', 'unrestricted']).default('off'),
    /**
     * The owner's choice to start this program as an ordinary one although this computer has a protective
     * container for programs. Off unless the owner says otherwise: a program that cannot run inside the container
     * is reported as such and is not started outside it by itself.
     */
    runUncontained: z.boolean().default(false),
  }),
  z.object({
    kind: z.literal('http'),
    url: McpHttpUrl,
    /** 'oauth': the owner signs in at the server's own sign-in service; the tokens stay in the main process. */
    auth: z.enum(['none', 'bearer', 'oauth']).default('none'),
    /** A client id the owner registered with the server's sign-in service beforehand. Unset: the app's metadata address is its id. */
    oauthClientId: z.string().min(1).max(512).optional(),
    /** Written by main after a sign-in: the sign-in service the tokens came from. A saved token is released only while this still matches. */
    oauthIssuer: McpHttpUrl.optional(),
  }),
]);
export type McpTransport = z.infer<typeof McpTransport>;

export const McpServerConfig = z.object({
  id: McpServerId,
  label: z.string().min(1).max(80),
  enabled: z.boolean().default(true),
  transport: McpTransport,
  /** The server's tools a bot may be offered at all. Empty means none: a newly added server offers nothing. */
  toolAllowlist: z.array(z.string().min(1).max(128)).max(200).default([]),
  /** Tools the owner marked as changing nothing. Every other tool asks before it runs. */
  readOnlyTools: z.array(z.string().min(1).max(128)).max(200).default([]),
  /** Set when the server came from an installed plugin package. */
  pluginName: z.string().min(1).max(64).optional(),
});
export type McpServerConfig = z.infer<typeof McpServerConfig>;

export const McpSettings = z.object({
  servers: z.array(McpServerConfig).max(32).default([]),
  /**
   * Where the app's own Client ID Metadata Document is published, when the owner hosts one. Used as the
   * client id at sign-in services that accept such documents. The app never registers itself dynamically.
   */
  clientMetadataUrl: McpHttpUrl.optional(),
});

export interface McpAuthStatus {
  id: string;
  /** The server is set to sign in. */
  needed: boolean;
  signedIn: boolean;
  /** The sign-in service the saved tokens came from. */
  issuer?: string;
  /** ISO 8601. */
  expiresAt?: string;
  /** Plain words: why signing in is not possible, or why the last attempt failed. */
  message?: string;
}
export type McpSettings = z.infer<typeof McpSettings>;

export interface McpToolStatus {
  /** The name the server gave it. Untrusted text. */
  name: string;
  /** The name it is registered under for bots: see mcpToolName. */
  registeredName: string;
  /** Untrusted text from the server, shown as a quote. */
  description: string;
  /**
   * The names of the arguments bots are told the tool takes. Of the server's own description of its arguments
   * only these names, their types and short lists of choices are passed on; none of its wording is.
   */
  fields?: string[];
  allowed: boolean;
  readOnly: boolean;
}

export interface McpServerStatus {
  id: string;
  state: 'off' | 'connecting' | 'ready' | 'error';
  protocolVersion?: string;
  /** For a server run on this computer: whether its process is held inside the command sandbox. */
  contained?: boolean;
  /** Plain-language reason when state is 'error'. */
  error?: string;
  /** With state 'error': the server answered that the owner has to sign in (or sign in again) first. */
  needsSignIn?: boolean;
  tools: McpToolStatus[];
}

/** Every MCP tool group and registered name starts with this, so it can never be mistaken for a connector's. */
export const MCP_GROUP_PREFIX = 'mcp-';
const MCP_TOOL_NAME_MAX = 64;

/** The registry group of a server's tools. */
export function mcpGroup(serverId: string): string {
  return `${MCP_GROUP_PREFIX}${serverId}`;
}

/**
 * The name a server's tool is registered under: `mcp-<serverId>__<tool>`,
 * with anything outside [a-zA-Z0-9_-] replaced, no double underscore inside
 * the tool part (that is the separator) and at most 64 characters in all.
 * Two tools of one server that end up with the same name are told apart by
 * the service that registers them, not here.
 */
export function mcpToolName(serverId: string, tool: string): string {
  const head = `${mcpGroup(serverId)}__`;
  const cleaned = tool.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_{2,}/g, '_').replace(/^_+|_+$/g, '');
  return `${head}${cleaned === '' ? 'tool' : cleaned}`.slice(0, MCP_TOOL_NAME_MAX);
}

/** Splits a registered name into its server and tool part, or null when it is not an MCP tool's name. */
export function mcpOfTool(name: string): { serverId: string; tool: string } | null {
  if (!name.startsWith(MCP_GROUP_PREFIX)) return null;
  const at = name.indexOf('__');
  if (at <= MCP_GROUP_PREFIX.length || at + 2 >= name.length) return null;
  return { serverId: name.slice(MCP_GROUP_PREFIX.length, at), tool: name.slice(at + 2) };
}

/** What a standing permission for one tool of one server is keyed by. Compared whole, never by prefix. */
export function mcpGrantKey(serverId: string, tool: string): string {
  return `mcp:${serverId}/${tool}`;
}

/** The ids of the servers that are switched on and have a tool on this bot's allowlist. */
export function mcpServersForBot(servers: readonly McpServerConfig[], botTools: readonly string[]): string[] {
  return servers.filter((server) => server.enabled && botTools.some((name) => mcpOfTool(name)?.serverId === server.id)).map((server) => server.id);
}
