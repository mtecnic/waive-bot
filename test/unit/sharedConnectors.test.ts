import { describe, expect, it } from 'vitest';
import { BotDefinition } from '../../src/shared/bots';
import {
  ConnectorConfig,
  ConnectorCredential,
  connectorOfTool,
  connectorsForBot,
  ConnectorSecretInput,
  connectorToolName,
  connectorToolNames,
  DatabaseConnector,
  dbLimits,
  dbTarget,
  defaultDbPort,
  hostAllowed,
  HttpApiConnector,
  HttpOperation,
  operationAccess,
  operationParametersSchema,
  SshTunnelConfig,
} from '../../src/shared/connectors';
import { ID_PATTERN } from '../../src/shared/ids';
import { BUILTIN_TOOL_NAMES, CONNECTOR_TOOL_SEPARATOR, isConnectorToolName } from '../../src/shared/tools';

const api = HttpApiConnector.parse({
  kind: 'http-api',
  id: 'crm',
  name: 'CRM',
  baseUrl: 'https://api.crm.example/v2',
  allowedHosts: ['files.crm.example', 'legacy.crm.example:8443'],
  auth: { type: 'api-key', in: 'header', name: 'X-Api-Key' },
  operations: [
    { name: 'list_customers', description: 'Lists customers.', method: 'GET', path: '/customers', access: 'read' },
    {
      name: 'update_customer',
      description: 'Changes a customer.',
      method: 'PATCH',
      path: '/customers/{id}',
      access: 'write',
      parameters: [
        { name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: 'The customer number.' },
        { name: 'notify', in: 'query', required: false, schema: { type: 'boolean' } },
      ],
      bodySchema: { type: 'object', properties: { name: { type: 'string' } } },
    },
  ],
});
const db = DatabaseConnector.parse({ kind: 'database', id: 'books', name: 'Books', engine: 'postgresql', host: 'DB.Example.test', database: 'books', username: 'reader' });

describe('connector tool names', () => {
  it('are <connectorId>__<operation>, and can be taken apart again', () => {
    expect(connectorToolName('crm', 'list_customers')).toBe('crm__list_customers');
    expect(connectorToolNames(api)).toEqual(['crm__list_customers', 'crm__update_customer']);
    expect(connectorOfTool('crm__list_customers')).toEqual({ connectorId: 'crm', operation: 'list_customers' });
    expect(connectorOfTool('read_file')).toBeNull();
    expect(connectorOfTool('__x')).toBeNull();
    expect(connectorOfTool('crm__')).toBeNull();
  });

  it('give a database a schema and a query tool, and an execute tool only where changes are allowed', () => {
    expect(connectorToolNames(db)).toEqual(['books__schema', 'books__query']);
    expect(connectorToolNames({ ...db, allowWrites: true })).toEqual(['books__schema', 'books__query', 'books__execute']);
  });

  it('can never be mistaken for a built-in, and a built-in never for one of them', () => {
    for (const name of BUILTIN_TOOL_NAMES) {
      expect(name.includes(CONNECTOR_TOOL_SEPARATOR), name).toBe(false);
      expect(isConnectorToolName(name)).toBe(false);
      expect(connectorOfTool(name)).toBeNull();
    }
    expect(isConnectorToolName('crm__list_customers')).toBe(true);
    // A connector id has no underscore at all and an operation name no double one, so a name splits one way only.
    expect(ID_PATTERN.test('my_crm')).toBe(false);
    expect(HttpOperation.safeParse({ name: 'a__b', description: '', method: 'GET', path: '/', access: 'read' }).success).toBe(false);
    expect(HttpOperation.safeParse({ name: 'List', description: '', method: 'GET', path: '/', access: 'read' }).success).toBe(false);
  });

  it('always fit a function name: 24 characters of id, two of separator, 38 of operation', () => {
    expect(HttpApiConnector.safeParse({ ...api, id: 'a'.repeat(25) }).success).toBe(false);
    expect(HttpOperation.safeParse({ name: 'a'.repeat(39), description: '', method: 'GET', path: '/', access: 'read' }).success).toBe(false);
    expect(connectorToolName('a'.repeat(24), 'b'.repeat(38)).length).toBe(64);
    // The bot's allowlist accepts a name of that length.
    expect(BotDefinition.safeParse({ id: 'b', name: 'B', tools: [connectorToolName('a'.repeat(24), 'b'.repeat(38))] }).success).toBe(true);
  });

  it('list the connectors a bot can use: switched on, and with at least one tool on its allowlist', () => {
    expect(connectorsForBot([api, db], ['read_file', 'crm__list_customers']).map((c) => c.id)).toEqual(['crm']);
    expect(connectorsForBot([api, db], ['read_file'])).toEqual([]);
    expect(connectorsForBot([{ ...api, enabled: false }, db], ['crm__list_customers', 'books__query']).map((c) => c.id)).toEqual(['books']);
    // A write tool that does not exist (changes are not allowed) switches nothing on.
    expect(connectorsForBot([db], ['books__execute'])).toEqual([]);
  });
});

describe('where a connector may call', () => {
  it('allows the base URL\'s own host and the listed hosts, compared exactly', () => {
    expect(hostAllowed(api, 'https://api.crm.example/v2/customers')).toBe(true);
    expect(hostAllowed(api, 'https://API.CRM.example/anything')).toBe(true);
    expect(hostAllowed(api, 'https://files.crm.example/a.pdf')).toBe(true);
    expect(hostAllowed(api, 'https://legacy.crm.example:8443/x')).toBe(true);
  });

  it.each([
    ['another host', 'https://evil.example/v2/customers'],
    ['a look-alike suffix', 'https://api.crm.example.evil.test/'],
    ['a look-alike prefix', 'https://evil-api.crm.example/'],
    ['a subdomain of a listed host', 'https://a.files.crm.example/'],
    ['the base host over plain http', 'http://api.crm.example/v2/customers'],
    ['the base host on another port', 'https://api.crm.example:8443/'],
    ['a listed host on a port that was not listed', 'https://files.crm.example:8443/'],
    ['a host listed with a port, on the default port', 'https://legacy.crm.example/'],
    ['credentials in the address', 'https://user:pass@api.crm.example/'],
    ['the user-info trick', 'https://api.crm.example@evil.example/'],
    ['another scheme', 'file:///etc/passwd'],
    ['not an address', 'api.crm.example'],
    ['this computer', 'http://127.0.0.1:8080/'],
  ])('refuses %s', (_name, url) => {
    expect(hostAllowed(api, url)).toBe(false);
  });

  it('allows a loopback or private address only when the owner listed it', () => {
    const local = HttpApiConnector.parse({ kind: 'http-api', id: 'till', name: 'Till', baseUrl: 'http://192.168.1.20:8080', allowedHosts: [] });
    expect(hostAllowed(local, 'http://192.168.1.20:8080/sales')).toBe(true);
    expect(hostAllowed(local, 'http://192.168.1.21:8080/sales')).toBe(false);
    expect(hostAllowed(local, 'http://192.168.1.20/sales')).toBe(false);
  });
});

describe('operations', () => {
  const [read, write] = api.operations as [HttpOperation, HttpOperation];

  it('can be raised from read to write by the owner and never lowered', () => {
    expect(operationAccess(read)).toBe('read');
    expect(operationAccess({ ...read, accessRaised: true })).toBe('write');
    expect(operationAccess(write)).toBe('write');
    expect(operationAccess({ ...write, accessRaised: false })).toBe('write');
  });

  it.each([
    ['GET', 'read', 'read'],
    ['HEAD', 'read', 'read'],
    ['GET', 'write', 'write'],
    ['HEAD', 'write', 'write'],
    ['POST', 'read', 'write'],
    ['PUT', 'read', 'write'],
    ['PATCH', 'read', 'write'],
    ['DELETE', 'read', 'write'],
    ['POST', 'write', 'write'],
    ['DELETE', 'write', 'write'],
  ] as const)('%s stored as "%s" counts as a %s: a settings file cannot mark a changing method as a read', (method, access, expected) => {
    expect(operationAccess({ method, access })).toBe(expected);
    expect(operationAccess({ method, access, accessRaised: true })).toBe('write');
  });

  it('describe their arguments as one JSON Schema object', () => {
    expect(operationParametersSchema(read)).toEqual({ type: 'object', properties: {}, additionalProperties: false });
    expect(operationParametersSchema(write)).toEqual({
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The customer number.' },
        notify: { type: 'boolean' },
        body: { type: 'object', properties: { name: { type: 'string' } } },
      },
      required: ['id'],
      additionalProperties: false,
    });
  });
});

describe('database connectors', () => {
  it('are read-only, bounded and verified by default', () => {
    expect(db).toMatchObject({ enabled: true, tls: 'verify', allowWrites: false, maxRows: 200, timeoutMs: 15_000 });
    expect(dbLimits(db)).toEqual({ maxRows: 200, timeoutMs: 15_000 });
    for (const bad of [{ maxRows: 0 }, { maxRows: 5001 }, { timeoutMs: 999 }, { timeoutMs: 120_001 }, { engine: 'oracle' }, { tls: 'prefer' }]) {
      expect(DatabaseConnector.safeParse({ ...db, ...bad }).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('say where they connect in one line that holds no secret', () => {
    expect(dbTarget(db)).toBe('postgresql://reader@db.example.test:5432/books?tls');
    expect(dbTarget({ ...db, tls: 'off', port: 6543 })).toBe('postgresql://reader@db.example.test:6543/books?no-tls');
    expect(dbTarget(DatabaseConnector.parse({ kind: 'database', id: 'local', name: 'Local', engine: 'sqlite', file: '/data/shop.sqlite' }))).toBe('sqlite:/data/shop.sqlite');
    expect([defaultDbPort('postgresql'), defaultDbPort('mysql'), defaultDbPort('mssql')]).toEqual([5432, 3306, 1433]);
  });
});

describe('tunnels and credentials', () => {
  it('needs a pinned host key in the standard SHA-256 form', () => {
    const tunnel = { host: 'office.example.test', username: 'tunnel', auth: 'key', hostKeyFingerprint: `SHA256:${'A'.repeat(43)}` };
    expect(SshTunnelConfig.parse(tunnel)).toEqual({ ...tunnel, port: 22 });
    for (const bad of ['', 'MD5:aa:bb', `SHA256:${'A'.repeat(42)}`, 'A'.repeat(43), `sha256:${'A'.repeat(43)}`]) {
      expect(SshTunnelConfig.safeParse({ ...tunnel, hostKeyFingerprint: bad }).success, bad).toBe(false);
    }
    expect(SshTunnelConfig.safeParse({ host: 'h', username: 'u', auth: 'key' }).success).toBe(false);
  });

  it('keeps every secret out of the connector itself', () => {
    const parsed = ConnectorConfig.parse({ ...api, apiKey: 'sk-secret', auth: { type: 'bearer', token: 'sk-secret' }, tunnel: { host: 'h.test', username: 'u', auth: 'password', hostKeyFingerprint: `SHA256:${'A'.repeat(43)}`, password: 'sk-secret' } });
    expect(JSON.stringify(parsed)).not.toContain('sk-secret');
  });

  it('lets the owner type every secret except a sign-in token', () => {
    expect(ConnectorSecretInput.parse({ apiKey: 'k', oauth: { accessToken: 't', expiresAt: 'x' } })).toEqual({ apiKey: 'k' });
    expect(ConnectorCredential.parse({ oauth: { accessToken: 't', expiresAt: 'x' } })).toEqual({ oauth: { accessToken: 't', expiresAt: 'x' } });
    expect(ConnectorSecretInput.safeParse({ apiKey: '' }).success).toBe(false);
    // An empty credential is valid: a connector that needs no secret has one.
    expect(ConnectorCredential.parse({})).toEqual({});
  });
});
