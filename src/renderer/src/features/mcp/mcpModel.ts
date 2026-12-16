import { ID_PATTERN } from '../../../../shared/ids';
import { McpServerConfig, mcpOfTool } from '../../../../shared/mcp';
import type { McpAuthStatus, McpServerStatus, McpToolStatus } from '../../../../shared/mcp';
import { isSecretName } from '../../../../shared/sandbox';
import type { Settings } from '../../../../shared/settings';

/**
 * What the "Tool servers" section does to settings, as plain functions. A
 * server's key never passes through here: it goes from the form straight to
 * the main process and is never part of settings.
 */

export const MAX_MCP_SERVERS = 32;

/** Said wherever tool servers are set up. Nothing on the internet was contacted while this was built. */
export const MCP_UNTESTED_NOTE =
  'Tool servers were tried only against stand-ins on the computer this app was built on, never against a real server on the internet, so a real one may behave differently from what is described here. That includes signing in to a server through the browser: it was built from the published rules and tried against a stand-in only.';

export const MCP_INTRO =
  'A tool server is a program or an online service that gives your bots extra tools (the technical name is MCP server). A newly added server offers nothing: you tick each tool a bot may be offered. Every use of a tool asks you first, unless you mark the tool as one that only reads or set the bot to Trusted or Full auto. What a server says about its tools, and what its tools return, is treated as information and never as an instruction.';

export interface ServerForm {
  kind: 'stdio' | 'http';
  label: string;
  command: string;
  args: string;
  env: string;
  network: boolean;
  url: string;
  /** Only looked at to decide whether the server takes a key; the key itself is not put into the entry. */
  token: string;
  /** How the server knows it is the owner: nothing or a key (decided by `token`), or a sign-in in the browser. */
  access: 'key' | 'sign-in';
  /** For a sign-in: the client id the owner registered with the server's sign-in service, if they have one. Not a secret. */
  clientId: string;
}

export const EMPTY_FORM: ServerForm = { kind: 'stdio', label: '', command: '', args: '', env: '', network: false, url: '', token: '', access: 'key', clientId: '' };

/** Said beside the sign-in choice, so nobody expects the app to enrol itself somewhere. */
export const MCP_SIGN_IN_NOTE =
  'You sign in on the server\'s own page in your browser; the app never sees your password. The app does not register itself with a server automatically: if the server asks for a client id, get one from whoever runs it and type it here.';

/**
 * Splits what was typed into the arguments box the way a command line
 * would: on blanks, with "double" or 'single' quotes keeping blanks
 * together. Nothing is run through a shell; this only saves the owner from
 * a field per argument.
 */
export function parseArgs(text: string): string[] {
  const out: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let started = false;
  for (const ch of text) {
    if (quote !== null) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
    } else if (/\s/.test(ch)) {
      if (started || current !== '') out.push(current);
      current = '';
      started = false;
    } else {
      current += ch;
    }
  }
  if (started || current !== '') out.push(current);
  return out;
}

/** An id for a new server: from its name, lower case, at most 24 characters, not one a connector or another server has. */
export function serverIdFor(label: string, taken: readonly string[]): string {
  const base =
    label
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 20)
      .replace(/-+$/, '') || 'server';
  // "plugin-" is the packages' own corner of the list.
  const safe = base.startsWith('plugin-') || base === 'plugin' ? `my-${base}`.slice(0, 20) : base;
  let id = safe;
  for (let n = 2; taken.includes(id) || !ID_PATTERN.test(id); n += 1) id = `${safe}-${n}`;
  return id;
}

export type BuildResult = { ok: true; server: McpServerConfig; hasToken: boolean } | { ok: false; message: string };

export function buildServer(form: ServerForm, settings: Settings): BuildResult {
  const label = form.label.trim();
  if (label === '') return { ok: false, message: 'Give the server a name you will recognise.' };
  if (label.length > 80) return { ok: false, message: 'That name is too long.' };
  if (settings.mcp.servers.length >= MAX_MCP_SERVERS) return { ok: false, message: 'The list is full. Remove a server first.' };
  const taken = [...settings.mcp.servers.map((server) => server.id), ...settings.connectors.map((connector) => connector.id)];
  const id = serverIdFor(label, taken);
  let transport: unknown;
  if (form.kind === 'stdio') {
    const command = form.command.trim();
    if (command === '') return { ok: false, message: 'Type the name of the program to start, for example npx or python.' };
    const args = parseArgs(form.args);
    if (args.length > 32) return { ok: false, message: 'That is too many arguments (32 at most).' };
    const names = form.env.split(/[\s,;]+/).filter((name) => name !== '');
    const bad = names.find((name) => !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name));
    if (bad !== undefined) return { ok: false, message: `"${bad.slice(0, 40)}" is not the name of a setting a program can read. Type names only, separated by commas.` };
    const secret = names.find(isSecretName);
    if (secret !== undefined) {
      return { ok: false, message: `"${secret}" looks like the name of a key or password. Those are never passed to a program started here, so leave it out.` };
    }
    transport = { kind: 'stdio', command, args, envAllowlist: names, network: form.network ? 'unrestricted' : 'off', runUncontained: false };
  } else {
    const url = form.url.trim();
    if (url === '') return { ok: false, message: 'Type the address of the server, starting with https://' };
    if (form.access === 'sign-in') {
      const clientId = form.clientId.trim();
      if (clientId.length > 512) return { ok: false, message: 'That client id is too long.' };
      // A sign-in is never sent over an unencrypted connection (the app itself refuses it); said here so the owner hears it before saving.
      if (!/^https:\/\//i.test(url) && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/i.test(url)) return { ok: false, message: 'Signing in needs an address that starts with https://' };
      transport = { kind: 'http', url, auth: 'oauth', ...(clientId !== '' ? { oauthClientId: clientId } : {}) };
    } else {
      transport = { kind: 'http', url, auth: form.token.trim() === '' ? 'none' : 'bearer' };
    }
  }
  const parsed = McpServerConfig.safeParse({ id, label, transport });
  if (!parsed.success) {
    return { ok: false, message: form.kind === 'http' ? 'That address cannot be used. It has to start with https:// (or http:// for a server on this computer).' : 'That program or its arguments cannot be used as typed.' };
  }
  return { ok: true, server: parsed.data, hasToken: form.kind === 'http' && form.access === 'key' && form.token.trim() !== '' };
}

const withServers = (settings: Settings, servers: McpServerConfig[]): Settings => ({ ...settings, mcp: { ...settings.mcp, servers } });
const mapServer = (settings: Settings, id: string, change: (server: McpServerConfig) => McpServerConfig): Settings =>
  withServers(settings, settings.mcp.servers.map((server) => (server.id === id ? change(server) : server)));

export function addServer(settings: Settings, server: McpServerConfig): Settings {
  return withServers(settings, [...settings.mcp.servers, server]);
}

/** Takes the server away, and its tools off every bot's list so no stale name is left behind. */
export function removeServer(settings: Settings, id: string): Settings {
  const bots = settings.bots.map((bot) => ({ ...bot, tools: bot.tools.filter((name) => mcpOfTool(name)?.serverId !== id) }));
  return { ...withServers(settings, settings.mcp.servers.filter((server) => server.id !== id)), bots };
}

export function setServerEnabled(settings: Settings, id: string, enabled: boolean): Settings {
  return mapServer(settings, id, (server) => ({ ...server, enabled }));
}

/** The owner's "Run without the container" for a program on this computer. Changes nothing for a server at an address. */
export function setServerUncontained(settings: Settings, id: string, uncontained: boolean): Settings {
  return mapServer(settings, id, (server) => (server.transport.kind === 'stdio' ? { ...server, transport: { ...server.transport, runUncontained: uncontained } } : server));
}

export const UNCONTAINED_LABEL = 'Run without the container';
export const UNCONTAINED_HELP =
  'Only for a program you trust that cannot work inside the protective container. It then runs as an ordinary program: nothing stops it from reading or changing your files or using the internet. The app never does this by itself.';

/** Ticks or unticks a tool for the server. Unticking also takes its "only reads" mark and takes it off every bot. */
export function setToolAllowed(settings: Settings, id: string, tool: Pick<McpToolStatus, 'name' | 'registeredName'>, allowed: boolean): Settings {
  const next = mapServer(settings, id, (server) => ({
    ...server,
    toolAllowlist: allowed ? [...new Set([...server.toolAllowlist, tool.name])] : server.toolAllowlist.filter((name) => name !== tool.name),
    readOnlyTools: allowed ? server.readOnlyTools : server.readOnlyTools.filter((name) => name !== tool.name),
  }));
  if (allowed) return next;
  return { ...next, bots: next.bots.map((bot) => ({ ...bot, tools: bot.tools.filter((name) => name !== tool.registeredName) })) };
}

export function setToolReadOnly(settings: Settings, id: string, tool: string, readOnly: boolean): Settings {
  return mapServer(settings, id, (server) => ({
    ...server,
    readOnlyTools: readOnly ? [...new Set([...server.readOnlyTools, tool])] : server.readOnlyTools.filter((name) => name !== tool),
  }));
}

/** Puts a server's tool on one bot's own list, or takes it off. */
export function setBotTool(settings: Settings, botId: string, registeredName: string, on: boolean): Settings {
  return {
    ...settings,
    bots: settings.bots.map((bot) => (bot.id !== botId ? bot : { ...bot, tools: on ? [...new Set([...bot.tools, registeredName])] : bot.tools.filter((name) => name !== registeredName) })),
  };
}

export function stateText(status: McpServerStatus | undefined, enabled: boolean): string {
  if (!enabled) return 'Switched off';
  switch (status?.state) {
    case 'ready':
      return 'Connected';
    case 'connecting':
      return 'Connecting…';
    case 'error':
      return 'Not connected';
    default:
      return 'Not started';
  }
}

/**
 * Whether a server's program is held in the protective container on this
 * computer, in the owner's words. Says plainly when there is none.
 */
export function containedNote(server: McpServerConfig, status: McpServerStatus | undefined): string {
  if (server.transport.kind === 'http') {
    return 'This server runs somewhere else. The app only sends it requests, and only to the address above; nothing from it runs on this computer.';
  }
  const network = server.transport.network === 'unrestricted' ? 'It may use the internet, and this computer cannot limit it to particular sites.' : 'It has no internet.';
  if (status?.contained === true) {
    return `This program runs inside a protective container on this computer: it can change files only in its own working folder and cannot see the app's protected folders. Depending on the system it may still read other files on this computer (on Linux it can; on Windows it can read Windows and installed programs, not your own files). ${network}`;
  }
  if (status?.contained === false && server.transport.runUncontained) {
    return `You chose to run this program without the protective container, so it runs as an ordinary program: it starts without your saved keys, but nothing stops it from reading or changing your files or using the internet. Only do this for programs you trust.`;
  }
  if (status?.contained === false) {
    return `This computer has no protective container for programs, so this one runs as an ordinary program: it starts without your saved keys, but nothing stops it from reading or changing your files${server.transport.network === 'unrestricted' ? ' or using the internet' : ' or, on this computer, from using the internet'}. Only add programs you trust.`;
  }
  return `Whether this program can be held in a protective container is known once it has started. ${network}`;
}

/** The tools to list for a server: what it reported, or (before it ever connected) the ones already ticked. */
export function toolsToShow(server: McpServerConfig, status: McpServerStatus | undefined): McpToolStatus[] {
  if (status !== undefined && status.tools.length > 0) return status.tools;
  return [];
}

/** Whether a server is one the owner signs in to in the browser. */
export function signsIn(server: McpServerConfig): boolean {
  return server.transport.kind === 'http' && server.transport.auth === 'oauth';
}

/**
 * The host's status may say that only a sign-in puts the error right. The
 * field is read defensively: it is the server's own process that reports it.
 */
export function needsSignIn(status: McpServerStatus | undefined): boolean {
  return status !== undefined && status.state === 'error' && status.needsSignIn === true;
}

/** The one line under a server the owner signs in to. `auth` is null until main has answered. */
export function authStatusText(auth: Pick<McpAuthStatus, 'signedIn' | 'issuer' | 'message'> | null): string {
  if (auth === null) return 'Checking whether you are signed in…';
  if (auth.signedIn) {
    try {
      const host = auth.issuer !== undefined ? new URL(auth.issuer).host : '';
      return host !== '' ? `Signed in at ${host}.` : 'Signed in.';
    } catch {
      return 'Signed in.';
    }
  }
  return auth.message !== undefined && auth.message !== '' ? `Not signed in. ${auth.message}` : 'Not signed in.';
}

/** Settings with the app's client document address set, or cleared when the box is empty. Null when it is not an https address. */
export function withClientMetadataUrl(settings: Settings, typed: string): Settings | null {
  const url = typed.trim();
  if (url === '') {
    const { clientMetadataUrl: _gone, ...rest } = settings.mcp;
    return { ...settings, mcp: rest };
  }
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.hash !== '' || parsed.username !== '' || url.length > 2048) return null;
  } catch {
    return null;
  }
  return { ...settings, mcp: { ...settings.mcp, clientMetadataUrl: url } };
}
