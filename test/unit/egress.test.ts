import { describe, expect, it } from 'vitest';
import { defaultBot } from '../../src/shared/bots';
import { botsWithOpenNetwork, egressDestinations, egressNotes, OLLAMA_LIBRARY_NOTE } from '../../src/shared/egress';
import { Settings } from '../../src/shared/settings';

const hosts = (settings: Settings): string[] => egressDestinations(settings).map((destination) => destination.host);
const why = (settings: Settings, host: string): string | undefined => egressDestinations(settings).find((destination) => destination.host === host)?.why;

describe('where the app connects (D11)', () => {
  it('a new profile contacts nothing', () => {
    expect(egressDestinations(Settings.parse({}))).toEqual([]);
    expect(botsWithOpenNetwork(Settings.parse({}))).toEqual([]);
  });

  it('lists a model provider by its host, says when it is on this computer, and leaves out one that is switched off', () => {
    const settings = Settings.parse({
      providers: [
        { id: 'ollama', label: 'Ollama', adapter: 'openai-chat', baseUrl: 'http://127.0.0.1:11434/v1', auth: 'none', local: true },
        { id: 'openai', label: 'OpenAI', adapter: 'openai-chat', baseUrl: 'https://api.openai.com/v1', auth: 'bearer', local: false },
        { id: 'lan', label: 'Office server', adapter: 'openai-chat', baseUrl: 'http://192.168.1.20:8000/v1', auth: 'none', local: true },
        { id: 'off', label: 'Off', adapter: 'openai-chat', baseUrl: 'https://off.example/v1', auth: 'bearer', local: false, enabled: false },
        { id: 'managed-llama', label: 'Built-in', adapter: 'openai-chat', baseUrl: 'http://127.0.0.1:8123/v1', auth: 'none', local: true, managed: true },
      ],
    });
    // What leaves the PC comes first; what stays on it last.
    expect(egressDestinations(settings)).toEqual([
      { host: '192.168.1.20:8000', why: 'Model provider "Office server"', local: false },
      { host: 'api.openai.com', why: 'Model provider "OpenAI"', local: false },
      { host: '127.0.0.1:11434', why: 'Model provider "Ollama"', local: true },
      { host: '127.0.0.1:8123', why: 'The built-in model runner on this computer', local: true },
    ]);
  });

  it('names the service the memory is sent to, once a model for finding by meaning is chosen', () => {
    const providers = [
      { id: 'openai', label: 'OpenAI', adapter: 'openai-chat', baseUrl: 'https://api.openai.com/v1', auth: 'bearer', local: false },
      { id: 'other', label: 'Other', adapter: 'openai-chat', baseUrl: 'https://other.example/v1', auth: 'bearer', local: false },
    ];
    expect(why(Settings.parse({ providers }), 'api.openai.com')).toBe('Model provider "OpenAI"');
    const chosen = Settings.parse({ providers, roles: { memory: 'openai/text-embedding-3-small' } });
    expect(why(chosen, 'api.openai.com')).toMatch(/Model provider "OpenAI"[^]*lines of memory and what is searched for/);
    expect(why(chosen, 'other.example')).toBe('Model provider "Other"');
  });

  it('says that Ollama fetches models itself while an Ollama on this computer is connected, and lists no host for it', () => {
    const ollama = { id: 'ollama', preset: 'ollama', label: 'Ollama', adapter: 'openai-chat', baseUrl: 'http://127.0.0.1:11434/v1', auth: 'none', local: true };
    const withOne = (over: Record<string, unknown> = {}): Settings => Settings.parse({ providers: [{ ...ollama, ...over }] });
    expect(egressNotes(withOne())).toContain(OLLAMA_LIBRARY_NOTE);
    expect(OLLAMA_LIBRARY_NOTE).toMatch(/connection of Ollama, not of waivebot[^]*only when you press the button/);
    expect(hosts(withOne())).toEqual(['127.0.0.1:11434']);
    // Not for one that is off, on another computer, or not Ollama: the app downloads nothing through those.
    expect(egressNotes(withOne({ enabled: false }))).not.toContain(OLLAMA_LIBRARY_NOTE);
    expect(egressNotes(withOne({ baseUrl: 'http://192.168.1.20:11434/v1' }))).not.toContain(OLLAMA_LIBRARY_NOTE);
    expect(egressNotes(withOne({ preset: 'lmstudio' }))).not.toContain(OLLAMA_LIBRARY_NOTE);
  });

  it('lists a mailbox\'s servers, or its service and where it signs in', () => {
    const settings = Settings.parse({
      mail: {
        mailboxes: [
          { id: 'shop', label: 'Shop', provider: 'imap', address: 'shop@example.test', imap: { host: 'IMAP.example.test', port: 993, security: 'tls', smtpHost: 'smtp.example.test', smtpPort: 465, smtpSecurity: 'tls', username: 'shop@example.test' } },
          { id: 'g', label: 'G', provider: 'gmail', address: 'owner@example.test' },
          { id: 'm', label: 'M', provider: 'microsoft', address: 'office@example.test', enabled: false },
        ],
      },
    });
    expect(hosts(settings)).toEqual(['accounts.google.com', 'gmail.googleapis.com', 'imap.example.test', 'oauth2.googleapis.com', 'openidconnect.googleapis.com', 'smtp.example.test', 'www.googleapis.com']);
    expect(why(settings, 'imap.example.test')).toBe('Mailbox shop@example.test (receiving)');
    expect(why(settings, 'smtp.example.test')).toBe('Mailbox shop@example.test (sending)');
    expect(why(settings, 'accounts.google.com')).toBe('Mailbox owner@example.test (signing in)');
    // The Microsoft mailbox is switched off: nothing of it is contacted.
    expect(hosts(settings)).not.toContain('graph.microsoft.com');
  });

  it('lists a connection\'s own host and every other host it may call, a database, and the tunnel a connection goes through', () => {
    const tunnel = { host: 'office.example.test', port: 2222, username: 't', auth: 'key', hostKeyFingerprint: `SHA256:${'A'.repeat(43)}` };
    const settings = Settings.parse({
      connectors: [
        { kind: 'http-api', id: 'crm', name: 'CRM', baseUrl: 'https://api.crm.example/v2', allowedHosts: ['files.crm.example', 'cdn.crm.example:8443'], auth: { type: 'oauth2', authorizationUrl: 'https://login.crm.example/auth', tokenUrl: 'https://login.crm.example/token', clientId: 'c', scopes: [] } },
        { kind: 'database', id: 'books', name: 'Books', engine: 'postgresql', host: 'db.example.test', port: 5432, database: 'books', username: 'r' },
        { kind: 'database', id: 'inner', name: 'Inner', engine: 'postgresql', host: 'db.internal', database: 'x', username: 'r', tunnel },
        { kind: 'database', id: 'file', name: 'File', engine: 'sqlite', file: '/x.sqlite' },
        { kind: 'files', id: 'sheets', name: 'Sheets', folders: [{ path: '/data' }] },
        { kind: 'http-api', id: 'off', name: 'Off', baseUrl: 'https://off.example', enabled: false },
      ],
    });
    expect(hosts(settings)).toEqual(['api.crm.example', 'cdn.crm.example:8443', 'db.example.test:5432', 'files.crm.example', 'login.crm.example', 'office.example.test:2222']);
    expect(why(settings, 'login.crm.example')).toBe('Your connection "CRM" (signing in)');
    // Through a tunnel the database is reached from the far end: this PC only ever contacts the tunnel.
    expect(hosts(settings)).not.toContain('db.internal');
    expect(why(settings, 'office.example.test:2222')).toBe('Your connection "Inner" (secure tunnel)');
  });

  it('lists the books of a QuickBooks connection, the test company or the real ones, and where it signs in', () => {
    const books = (over: Record<string, unknown>): Settings => Settings.parse({ connectors: [{ kind: 'quickbooks', id: 'quickbooks', name: 'QuickBooks', ...over }] });
    const signIn = ['appcenter.intuit.com', 'developer.api.intuit.com', 'oauth.platform.intuit.com'];
    expect(hosts(books({}))).toEqual([...signIn, 'sandbox-quickbooks.api.intuit.com']);
    expect(hosts(books({ books: 'real' }))).toEqual([...signIn, 'quickbooks.api.intuit.com']);
    expect(why(books({}), 'oauth.platform.intuit.com')).toBe('Your connection "QuickBooks" (signing in)');
    expect(hosts(books({ enabled: false }))).toEqual([]);
  });

  it('lists a messaging platform, a search provider, an add-on server, a trace address and the runner\'s downloads only once each is switched on', () => {
    const off = Settings.parse({
      search: { providers: [{ id: 'brave', kind: 'brave', label: 'Brave', enabled: false }] },
      mcp: { servers: [{ id: 'remote', label: 'Remote', enabled: false, transport: { kind: 'http', url: 'https://mcp.example/mcp' } }, { id: 'local', label: 'Local', transport: { kind: 'stdio', command: 'x' } }] },
      traces: { exportEnabled: false, otlpEndpoint: 'https://collector.example/v1/traces' },
      runtime: { enabled: false },
    });
    expect(egressDestinations(off)).toEqual([]);

    const on = Settings.parse({
      integrations: { discord: { enabled: true }, telegram: { enabled: true }, slack: { enabled: true } },
      search: { providers: [{ id: 'brave', kind: 'brave', label: 'Brave' }, { id: 'mine', kind: 'searxng', label: 'My search', baseUrl: 'https://search.example/' }] },
      mcp: { servers: [{ id: 'remote', label: 'Remote', transport: { kind: 'http', url: 'https://mcp.example/mcp' } }] },
      traces: { exportEnabled: true, otlpEndpoint: 'http://127.0.0.1:4318/v1/traces' },
      runtime: { enabled: true },
    });
    expect(hosts(on)).toEqual(['api.search.brave.com', 'api.telegram.org', 'discord.com', 'gateway.discord.gg', 'github.com', 'huggingface.co', 'mcp.example', 'objects.githubusercontent.com', 'search.example', 'slack.com', '127.0.0.1:4318']);
    expect(why(on, 'api.telegram.org')).toBe('Your Telegram bot');
    expect(why(on, 'search.example')).toBe('Web search through "My search"');
    expect(why(on, 'mcp.example')).toBe('Add-on server "Remote"');
    expect(egressDestinations(on).at(-1)).toEqual({ host: '127.0.0.1:4318', why: 'Sending activity traces, which you switched on', local: true });
    // With the owner's own runner there is nothing to download.
    expect(hosts(Settings.parse({ runtime: { enabled: true, binaryPath: '/opt/llama-server' } }))).toEqual([]);
    // Traces that are switched off altogether send nothing, whatever the export switch says.
    expect(hosts(Settings.parse({ traces: { enabled: false, exportEnabled: true, otlpEndpoint: 'https://collector.example/v1/traces' } }))).toEqual([]);
  });

  it('lists the sites a bot may open and where its saved logins go, joins the reasons for one host, and names the bots whose sites cannot be listed', () => {
    const settings = Settings.parse({
      providers: [{ id: 'shop-llm', label: 'Shop model', adapter: 'openai-chat', baseUrl: 'https://Shop.example/v1', auth: 'bearer', local: false }],
      bots: [
        { ...defaultBot(), network: { mode: 'allowlist', hosts: ['shop.example', 'docs.example'] }, credentials: [{ name: 'crm', origin: 'https://crm.example' }] },
        { ...defaultBot(), id: 'free', name: 'Researcher', network: { mode: 'unrestricted' } },
      ],
      browser: { allowedHosts: ['docs.example'] },
    });
    expect(hosts(settings)).toEqual(['crm.example', 'docs.example', 'shop.example']);
    expect(why(settings, 'shop.example')).toBe('Model provider "Shop model"; Sites the bot "Assistant" may open');
    expect(why(settings, 'docs.example')).toBe('Sites the bot "Assistant" may open; Sites a bot may open in its browser without asking');
    expect(why(settings, 'crm.example')).toBe('A saved login of the bot "Assistant"');
    expect(botsWithOpenNetwork(settings)).toEqual(['Researcher']);
  });
});
