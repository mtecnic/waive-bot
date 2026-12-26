import { davPartitionsUnder } from './dav';
import { DISCORD_ORIGIN } from './discord';
import { SLACK_ORIGIN, TELEGRAM_ORIGIN } from './gateway';
import { GOOGLE_SHEETS_ORIGIN } from './googleSheets';
import { QUICKBOOKS_ORIGINS, QUICKBOOKS_SIGN_IN } from './quickbooks';
import { OAUTH_ENDPOINTS } from './oauth';
import { RUNTIME_DOWNLOAD_HOSTS } from './runtime';
import { searchOrigin } from './search';
import { splitModelRef } from './settings';
import type { Settings } from './settings';
import { RELEASES_ORIGIN } from './updates';
import { isLoopbackHost, isLoopbackUrl } from './url';

/**
 * Every place the app may connect to with these settings, and why. Shown
 * under "Where waivebot connects" in Settings (requirement D11): nothing is
 * contacted that is not a consequence of something the owner set up, and
 * this is the list of those consequences.
 *
 * Derived from settings alone, so it is the same list in every process. It
 * names what is configured, not what happened: a web page a bot opened or a
 * site it fetched is in the activity log, not here.
 */
export interface EgressDestination {
  /** Host name, with the port when it is not the scheme's own. Lower case. */
  host: string;
  /** Plain words; several reasons for one host are joined. */
  why: string;
  /** True for an address on this computer: nothing leaves the PC. */
  local: boolean;
}

/**
 * Where the two hosted mail services are reached, beyond their sign-in addresses. Gmail takes a large message at
 * the same host as everything else. Microsoft hands out a separate address for each large file (an "upload
 * session"); it is on outlook.office.com, and the app follows such an address only to a Microsoft host.
 */
const MAIL_API_HOSTS = {
  gmail: ['gmail.googleapis.com', 'www.googleapis.com'],
  microsoft: ['graph.microsoft.com', 'outlook.office.com'],
} as const;

function hostOf(url: string): { host: string; local: boolean } | null {
  try {
    const u = new URL(url.replace('{tenant}', 'common'));
    if (u.hostname === '') return null;
    return { host: u.host.toLowerCase(), local: isLoopbackHost(u.hostname) };
  } catch {
    return null;
  }
}

export function egressDestinations(settings: Settings): EgressDestination[] {
  const found = new Map<string, { whys: string[]; local: boolean }>();
  const add = (host: string, why: string, local = false): void => {
    const key = host.toLowerCase();
    const entry = found.get(key) ?? { whys: [], local };
    if (!entry.whys.includes(why)) entry.whys.push(why);
    found.set(key, entry);
  };
  const addUrl = (url: string | undefined, why: string): void => {
    const parsed = url === undefined ? null : hostOf(url);
    if (parsed !== null) add(parsed.host, why, parsed.local);
  };

  for (const provider of settings.providers) {
    if (!provider.enabled) continue;
    addUrl(provider.baseUrl, provider.managed === true ? 'The built-in model runner on this computer' : `Model provider "${provider.label}"`);
    if (settings.roles.memory !== undefined && splitModelRef(settings.roles.memory).providerId === provider.id) addUrl(provider.baseUrl, 'Finding memory by meaning: the lines of memory and what is searched for');
  }

  for (const mailbox of settings.mail.mailboxes) {
    if (!mailbox.enabled) continue;
    const why = `Mailbox ${mailbox.address}`;
    if (mailbox.provider === 'imap') {
      if (mailbox.imap !== undefined) {
        add(mailbox.imap.host.toLowerCase(), `${why} (receiving)`);
        add(mailbox.imap.smtpHost.toLowerCase(), `${why} (sending)`);
      }
      for (const [url, what] of [[mailbox.dav?.calendarUrl, 'calendar'], [mailbox.dav?.contactsUrl, 'contacts']] as const) {
        // The provider's other hosts are named only in its answers, so they are described and not listed by name.
        const partitions = url === undefined ? null : davPartitionsUnder(url);
        addUrl(url, `${why} (${what}${partitions === null ? '' : `; the provider also names hosts of its own ending in .${partitions}`})`);
      }
      continue;
    }
    const service = mailbox.provider === 'gmail' ? 'google' : 'microsoft';
    for (const host of MAIL_API_HOSTS[mailbox.provider]) add(host, why);
    for (const url of Object.values(OAUTH_ENDPOINTS[service])) addUrl(url, `${why} (signing in)`);
  }

  for (const connector of settings.connectors) {
    if (!connector.enabled || connector.kind === 'files') continue;
    const why = `Your connection "${connector.name}"`;
    if (connector.kind === 'google-sheets') {
      addUrl(GOOGLE_SHEETS_ORIGIN, why);
      for (const url of [OAUTH_ENDPOINTS.google.authUrl, OAUTH_ENDPOINTS.google.tokenUrl]) addUrl(url, `${why} (signing in)`);
      continue;
    }
    if (connector.kind === 'quickbooks') {
      addUrl(QUICKBOOKS_ORIGINS[connector.books], why);
      for (const url of Object.values(QUICKBOOKS_SIGN_IN)) addUrl(url, `${why} (signing in)`);
      continue;
    }
    if (connector.tunnel !== undefined) add(connector.tunnel.port === 22 ? connector.tunnel.host.toLowerCase() : `${connector.tunnel.host.toLowerCase()}:${connector.tunnel.port}`, `${why} (secure tunnel)`);
    if (connector.kind === 'database') {
      // Through a tunnel the database is reached from the far end, not from this PC.
      if (connector.host !== undefined && connector.tunnel === undefined) add(connector.port !== undefined ? `${connector.host.toLowerCase()}:${connector.port}` : connector.host.toLowerCase(), why, isLoopbackHost(connector.host));
      continue;
    }
    addUrl(connector.baseUrl, why);
    for (const host of connector.allowedHosts) add(host.toLowerCase(), why);
    if (connector.auth.type === 'oauth2') {
      addUrl(connector.auth.authorizationUrl, `${why} (signing in)`);
      addUrl(connector.auth.tokenUrl, `${why} (signing in)`);
    }
  }

  const { discord, telegram, slack } = settings.integrations;
  if (discord.enabled) {
    addUrl(DISCORD_ORIGIN, 'Your Discord bot');
    add('gateway.discord.gg', 'Your Discord bot (receiving messages)');
  }
  if (telegram.enabled) addUrl(TELEGRAM_ORIGIN, 'Your Telegram bot');
  // Slack hands out the address messages are received on when the bot connects; it is one of Slack's own and is
  // not known beforehand, so it is described here and not listed as a host of its own.
  if (slack.enabled) addUrl(SLACK_ORIGIN, 'Your Slack bot (Slack also names a second address of its own for receiving messages)');

  for (const provider of settings.search.providers) {
    if (!provider.enabled) continue;
    const origin = searchOrigin(provider);
    if (origin !== null) addUrl(origin, `Web search through "${provider.label}"`);
  }

  for (const server of settings.mcp.servers) {
    if (!server.enabled) continue;
    if (server.transport.kind !== 'http') continue;
    addUrl(server.transport.url, `Add-on server "${server.label}"`);
    // The sign-in service of a server that signs in is a second place: tokens are fetched and renewed there.
    if (server.transport.auth === 'oauth') addUrl(server.transport.oauthIssuer, `Add-on server "${server.label}" (signing in)`);
  }
  if (settings.mcp.clientMetadataUrl !== undefined && settings.mcp.servers.some((server) => server.enabled && server.transport.kind === 'http' && server.transport.auth === 'oauth')) {
    // Never fetched by the app itself: a sign-in service reads it. Listed because its address is sent there.
    addUrl(settings.mcp.clientMetadataUrl, 'The description of this app that add-on sign-in services read');
  }

  if (settings.voice.enabled) {
    addUrl(settings.voice.stt.baseUrl, 'Turning what you say into text');
    addUrl(settings.voice.tts.baseUrl, 'Reading replies aloud');
  }

  const chatgpt = settings.integrations.signIn.chatgpt;
  if (chatgpt.enabled) {
    for (const url of [chatgpt.authUrl, chatgpt.tokenUrl, chatgpt.revokeUrl]) addUrl(url, 'Signing in with ChatGPT');
    addUrl(chatgpt.apiBaseUrl, 'Models used through your ChatGPT sign-in');
  }

  if (settings.traces.enabled && settings.traces.exportEnabled && settings.traces.otlpEndpoint !== undefined) {
    addUrl(settings.traces.otlpEndpoint, 'Sending activity traces, which you switched on');
  }

  if (settings.runtime.enabled && settings.runtime.binaryPath === undefined) {
    for (const host of RUNTIME_DOWNLOAD_HOSTS) add(host, 'Downloading the built-in model runner and its models, when you ask for it');
  }

  if (settings.updates.check) addUrl(RELEASES_ORIGIN, 'Asking once a day whether there is a newer waivebot, which you switched on');

  for (const bot of settings.bots) {
    if (bot.network.mode === 'allowlist') for (const host of bot.network.hosts) add(host.toLowerCase(), `Sites the bot "${bot.name}" may open`);
    for (const credential of bot.credentials) addUrl(credential.origin, `A saved login of the bot "${bot.name}"`);
  }
  for (const host of settings.browser.allowedHosts) add(host, 'Sites a bot may open in its browser without asking');

  return [...found.entries()]
    .map(([host, entry]) => ({ host, why: entry.whys.join('; '), local: entry.local }))
    .sort((a, b) => (a.local === b.local ? a.host.localeCompare(b.host) : a.local ? 1 : -1));
}

/**
 * True when a bot can reach any site at all: its network rule is
 * "unrestricted". Such a bot's destinations cannot be listed, and the page
 * says so instead of showing a list that looks complete.
 */
export function botsWithOpenNetwork(settings: Settings): string[] {
  return settings.bots.filter((bot) => bot.network.mode === 'unrestricted').map((bot) => bot.name);
}

/**
 * What the list above cannot name, as whole sentences. One of the owner's
 * own coding programs is started as it is and talks to its maker's servers
 * with the owner's own login: the app neither routes nor sees those
 * connections, and the page says so in place of a host it does not know.
 */
/**
 * The look for model servers on the owner's own network: not a host the settings name, so it is said in a
 * sentence. Always present, because the button is always there and servers found once are asked again at start.
 */
export const SCAN_NOTE =
  'When you choose to look for model servers on your network, the app asks the addresses of your own local network (never the internet) whether a model server answers there. Servers found that way are asked again each time the app starts, until you forget them in Settings.';

/**
 * A model the owner has Ollama download comes to Ollama, not to the app: the app speaks only to Ollama on this
 * computer. Said while such an Ollama is connected, because Settings offers the download then.
 */
export const OLLAMA_LIBRARY_NOTE =
  'When you ask for a model to be downloaded, Ollama on this computer fetches it from its own library on the internet. That is a connection of Ollama, not of waivebot: waivebot only tells Ollama which model, and only when you press the button. Ollama may also look for updates by itself.';

export function egressNotes(settings: Settings): string[] {
  const notes: string[] = [SCAN_NOTE];
  if (settings.providers.some((p) => p.enabled && p.preset === 'ollama' && isLoopbackUrl(p.baseUrl))) notes.push(OLLAMA_LIBRARY_NOTE);
  const programs = settings.mcp.servers.filter((server) => server.enabled && server.transport.kind !== 'http').map((server) => `"${server.label}"`);
  if (programs.length > 0) {
    notes.push(
      `Add-on programs that run on this computer (${programs.join(', ')}) are started as they are. Only where the protective container is in force (Linux, or Windows once its check has passed) can the app keep such a program off the internet; anywhere else, and for a program you chose to run without the container, it can connect by itself, to places this list cannot show.`,
    );
  }
  if (Object.values(settings.engines.entries).some((entry) => entry?.enabled === true)) {
    notes.push('Programs you run as engines connect by themselves: they use their own login and reach their own services, which this list cannot show.');
  }
  return notes;
}
