import { describe, expect, it } from 'vitest';
import { describeMcpCall } from '../../../src/renderer/src/features/mcp/approvalText';
import {
  addServer,
  buildServer,
  containedNote,
  EMPTY_FORM,
  MCP_UNTESTED_NOTE,
  parseArgs,
  removeServer,
  serverIdFor,
  setBotTool,
  setServerEnabled,
  setToolAllowed,
  setToolReadOnly,
  stateText,
} from '../../../src/renderer/src/features/mcp/mcpModel';
import { McpServerConfig } from '../../../src/shared/mcp';
import { Settings } from '../../../src/shared/settings';

const base = Settings.parse({});
const botId = base.bots[0]?.id ?? 'assistant';

describe('the "Tool servers" form', () => {
  it('splits arguments like a command line would, without running anything through a shell', () => {
    expect(parseArgs('-y  some-server --root "/home/me/My Files" \'a b\' ""')).toEqual(['-y', 'some-server', '--root', '/home/me/My Files', 'a b', '']);
    expect(parseArgs('  ')).toEqual([]);
    expect(parseArgs('a; rm -rf / $(x)')).toEqual(['a;', 'rm', '-rf', '/', '$(x)']);
  });

  it('builds a program entry that offers nothing yet, with the network off unless ticked', () => {
    const built = buildServer({ ...EMPTY_FORM, label: 'My CRM tools', command: ' npx ', args: '-y crm-server', env: 'CRM_REGION, TZ' }, base);
    expect(built).toEqual({
      ok: true,
      hasToken: false,
      server: { id: 'my-crm-tools', label: 'My CRM tools', enabled: true, transport: { kind: 'stdio', command: 'npx', args: ['-y', 'crm-server'], envAllowlist: ['CRM_REGION', 'TZ'], network: 'off', runUncontained: false }, toolAllowlist: [], readOnlyTools: [] },
    });
    const open = buildServer({ ...EMPTY_FORM, label: 'x', command: 'x', network: true }, base);
    expect(open.ok && open.server.transport).toMatchObject({ network: 'unrestricted' });
  });

  it('never lets a secret-looking name be passed to a program, and says why', () => {
    for (const env of ['GITHUB_TOKEN', 'TZ, OPENAI_API_KEY', 'db_password']) {
      const built = buildServer({ ...EMPTY_FORM, label: 'x', command: 'x', env }, base);
      expect(built).toMatchObject({ ok: false });
      expect(!built.ok && built.message).toMatch(/looks like the name of a key or password/);
    }
    expect(buildServer({ ...EMPTY_FORM, label: 'x', command: 'x', env: 'NOT A NAME=1' }, base)).toMatchObject({ ok: false });
  });

  it('builds an address entry; the key decides only that the server takes one and is not put into settings', () => {
    const built = buildServer({ ...EMPTY_FORM, kind: 'http', label: 'Remote', url: ' https://tools.example/mcp ', token: ' tok-123 ' }, base);
    expect(built).toMatchObject({ ok: true, hasToken: true, server: { id: 'remote', transport: { kind: 'http', url: 'https://tools.example/mcp', auth: 'bearer' } } });
    expect(JSON.stringify(built)).not.toContain('tok-123');
    expect(buildServer({ ...EMPTY_FORM, kind: 'http', label: 'Remote', url: 'https://tools.example/mcp' }, base)).toMatchObject({ ok: true, hasToken: false, server: { transport: { auth: 'none' } } });
    // Plain http is only for a server on this computer.
    expect(buildServer({ ...EMPTY_FORM, kind: 'http', label: 'Remote', url: 'http://tools.example/mcp' }, base)).toMatchObject({ ok: false });
    expect(buildServer({ ...EMPTY_FORM, kind: 'http', label: 'Local', url: 'http://127.0.0.1:8765/mcp' }, base)).toMatchObject({ ok: true });
    expect(buildServer({ ...EMPTY_FORM, kind: 'http', label: 'x', url: '' }, base)).toMatchObject({ ok: false });
    expect(buildServer({ ...EMPTY_FORM, label: '', command: 'x' }, base)).toMatchObject({ ok: false });
    expect(buildServer({ ...EMPTY_FORM, label: 'x', command: '' }, base)).toMatchObject({ ok: false });
  });

  it('gives a new server an id nothing else has, and never one in the packages\' corner', () => {
    expect(serverIdFor('Files & Folders!', [])).toBe('files-folders');
    expect(serverIdFor('Files', ['files', 'files-2'])).toBe('files-3');
    expect(serverIdFor('Plugin Hello', [])).toBe('my-plugin-hello');
    expect(serverIdFor('???', [])).toBe('server');
    expect(serverIdFor('a'.repeat(100), []).length).toBeLessThanOrEqual(24);
    const withConnector = Settings.parse({ connectors: [{ kind: 'http-api', id: 'crm', name: 'CRM', baseUrl: 'https://crm.example', allowedHosts: ['crm.example'], operations: [] }] });
    const built = buildServer({ ...EMPTY_FORM, label: 'CRM', command: 'x' }, withConnector);
    expect(built.ok && built.server.id).toBe('crm-2');
    expect(built.ok && Settings.safeParse(addServer(withConnector, built.server)).success).toBe(true);
  });
});

describe('ticks on the "Tool servers" page', () => {
  const server = McpServerConfig.parse({ id: 'files', label: 'Files', transport: { kind: 'stdio', command: 'x' } });
  const start = addServer(base, server);
  const tool = { name: 'list dir', registeredName: 'mcp-files__list_dir' };

  it('ticking a tool for the server does not give it to any bot; that is a second, separate tick', () => {
    const ticked = setToolAllowed(start, 'files', tool, true);
    expect(ticked.mcp.servers[0]?.toolAllowlist).toEqual(['list dir']);
    expect(ticked.bots.some((bot) => bot.tools.includes(tool.registeredName))).toBe(false);
    const given = setBotTool(ticked, botId, tool.registeredName, true);
    expect(given.bots[0]?.tools).toContain('mcp-files__list_dir');
    expect(setBotTool(given, botId, tool.registeredName, true).bots[0]?.tools.filter((name) => name === tool.registeredName)).toHaveLength(1);
    expect(Settings.safeParse(given).success).toBe(true);

    const readOnly = setToolReadOnly(given, 'files', 'list dir', true);
    expect(readOnly.mcp.servers[0]?.readOnlyTools).toEqual(['list dir']);
    // Unticking takes the "only reads" mark with it and takes the tool off every bot.
    const unticked = setToolAllowed(readOnly, 'files', tool, false);
    expect(unticked.mcp.servers[0]).toMatchObject({ toolAllowlist: [], readOnlyTools: [] });
    expect(unticked.bots[0]?.tools).not.toContain('mcp-files__list_dir');
    expect(setToolReadOnly(readOnly, 'files', 'list dir', false).mcp.servers[0]?.readOnlyTools).toEqual([]);
  });

  it('removing a server takes its tools off every bot and leaves other servers\' tools alone', () => {
    const other = addServer(start, McpServerConfig.parse({ id: 'files2', label: 'Files 2', transport: { kind: 'stdio', command: 'x' } }));
    const given = setBotTool(setBotTool(other, botId, 'mcp-files__a', true), botId, 'mcp-files2__a', true);
    const removed = removeServer(given, 'files');
    expect(removed.mcp.servers.map((entry) => entry.id)).toEqual(['files2']);
    expect(removed.bots[0]?.tools.filter((name) => name.startsWith('mcp-'))).toEqual(['mcp-files2__a']);
    expect(setServerEnabled(start, 'files', false).mcp.servers[0]?.enabled).toBe(false);
  });

  it('says plainly whether a program is held in the container, and when there is none', () => {
    const contained = containedNote(server, { id: 'files', state: 'ready', contained: true, tools: [] });
    expect(contained).toMatch(/inside a protective container/);
    expect(contained).toMatch(/may still read other files/);
    expect(contained).toMatch(/It has no internet\./);
    const plain = containedNote(server, { id: 'files', state: 'ready', contained: false, tools: [] });
    expect(plain).toMatch(/no protective container.*ordinary program.*nothing stops it/);
    expect(containedNote(server, undefined)).toMatch(/known once it has started/);
    const open = McpServerConfig.parse({ id: 'n', label: 'N', transport: { kind: 'stdio', command: 'x', network: 'unrestricted' } });
    expect(containedNote(open, { id: 'n', state: 'ready', contained: true, tools: [] })).toMatch(/cannot limit it to particular sites/);
    expect(containedNote(McpServerConfig.parse({ id: 'r', label: 'R', transport: { kind: 'http', url: 'https://x.example/mcp' } }), undefined)).toMatch(/nothing from it runs on this computer/);
    expect(stateText({ id: 'files', state: 'ready', tools: [] }, true)).toBe('Connected');
    expect(stateText({ id: 'files', state: 'ready', tools: [] }, false)).toBe('Switched off');
    expect(stateText(undefined, true)).toBe('Not started');
    expect(MCP_UNTESTED_NOTE).toMatch(/never against a real server on the internet/);
  });
});

describe('an add-on tool call in the approvals inbox', () => {
  it('names the server and the tool and shows the complete details the tool is given', () => {
    const args = { path: '/a', options: { recursive: true, depth: 3 }, note: 'x'.repeat(3000) };
    const described = describeMcpCall({ server: 'files', serverLabel: 'My files', tool: 'delete', arguments: args });
    expect(described).toMatchObject({ title: 'Use a tool from an add-on', lines: [{ label: 'Add-on', value: 'My files (files)' }, { label: 'Tool', value: 'delete' }] });
    // Nothing is shortened.
    expect(described?.body).toBe(`What the tool is given:\n${JSON.stringify(args, null, 2)}`);
    expect(describeMcpCall({ server: 'files', tool: 'list', arguments: {} })?.body).toBe('The tool is given no details.');
    for (const other of [null, 'text', {}, { server: 'files' }, { server: '', tool: 'x' }, { server: 1, tool: 'x' }]) expect(describeMcpCall(other)).toBeNull();
  });
});
