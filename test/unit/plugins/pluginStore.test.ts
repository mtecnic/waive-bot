import { generateKeyPairSync, sign } from 'node:crypto';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createMcpClient } from '../../../src/agent-host/mcp/client';
import { createHttpTransport, createStdioTransport, MCP_MAX_LINE_BYTES } from '../../../src/agent-host/mcp/transport';
import { startStdioService } from '../../../src/agent-host/sandbox/stdioService';
import { confineChild, packageDigest, signatureStatus, signedMessage, verifyPluginSignature } from '../../../src/main/plugins/package';
import { createPluginStore, PLUGIN_TEXTS, pluginServerId } from '../../../src/main/plugins/pluginStore';
import type { PluginStore, PluginStoreDeps } from '../../../src/main/plugins/pluginStore';
import type { AuditInput } from '../../../src/shared/audit';
import { PLUGIN_MANIFEST_FILE, PLUGIN_SIGNATURE_FILE } from '../../../src/shared/plugins';
import { Settings } from '../../../src/shared/settings';
import type { SkillFinding } from '../../../src/shared/skills';
import { startMockMcpHttp } from '../../fixtures/mcp/httpServer';
import { servicePolicyIn } from '../../fixtures/mcp/helpers';
import { makePlugin, makePublisher, manifestFor, signFolder } from '../../fixtures/plugins/makePlugin';
import type { TestPublisher } from '../../fixtures/plugins/makePlugin';
import { NO_SYMLINKS } from '../../fixtures/platform';

const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'wb-plugins-')));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const log = (): void => undefined;
const acme = makePublisher('acme-2026');
const stranger = makePublisher('stranger-1', 'Somebody Else');
let n = 0;

interface World {
  store: PluginStore;
  userData: string;
  pluginsDir: string;
  source: string;
  settings(): Settings;
  set(change: (current: Settings) => unknown): void;
  audit: AuditInput[];
  skills: string[];
  changes: number;
  /** A second store over the same folders, as after a restart of the app. */
  reopen(over?: Partial<PluginStoreDeps>): PluginStore;
}

function world(trusted: TestPublisher[] = [acme], findings: SkillFinding[] = [], extra: Partial<PluginStoreDeps> = {}): World {
  n += 1;
  const userData = join(base, `u${n}`, 'appdata');
  const pluginsDir = join(userData, 'plugins');
  const source = join(base, `u${n}`, 'downloads');
  mkdirSync(source, { recursive: true });
  let settings = Settings.parse({ plugins: { trustedPublishers: trusted.map((p) => p.trusted) } });
  const audit: AuditInput[] = [];
  const skills: string[] = [];
  const make = (over: Partial<PluginStoreDeps> = extra): PluginStore =>
    createPluginStore({
      dir: pluginsDir,
      settings: () => settings,
      updateSettings: (change) => {
        // The real store validates on every save; so does this one.
        settings = Settings.parse(change(settings));
        return Promise.resolve(settings);
      },
      skills: { installFromFolder: (folder) => (skills.push(folder), Promise.resolve({ ok: true, name: 'x', findings: [] })) },
      audit: { append: (entry) => (audit.push(entry), Promise.resolve({ ...entry, seq: 0, at: '', prevHash: '', hash: '' })) },
      now: () => new Date('2026-06-01T00:00:00.000Z'),
      log,
      scan: () => Promise.resolve(findings),
      ...over,
    });
  const w: World = {
    store: make(),
    userData,
    pluginsDir,
    source,
    settings: () => settings,
    set: (change) => {
      settings = Settings.parse(change(settings));
    },
    audit,
    skills,
    changes: 0,
    reopen: (over) => make(over),
  };
  w.store.onChanged(() => (w.changes += 1));
  return w;
}

async function installed(w: World, name: string, over: Record<string, unknown> = {}, publisher: TestPublisher = acme): Promise<string> {
  const folder = join(w.source, name);
  const digest = await makePlugin(folder, manifestFor(name, publisher, over), publisher);
  const preview = await w.store.preview(folder);
  expect(preview.refused).toBeUndefined();
  expect(await w.store.install(preview.previewId)).toMatchObject({ ok: true });
  return digest;
}

describe('the digest of a package (C7)', () => {
  it('covers every path and every byte, leaves the signature file out, and is the same wherever the folder lies', async () => {
    const a = join(base, 'digest-a');
    const digest = await makePlugin(a, manifestFor('hello', acme), null, { 'docs/readme.txt': 'read me' });
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    const b = join(base, 'elsewhere', 'digest-b');
    cpSync(a, b, { recursive: true });
    expect(await packageDigest(b)).toBe(digest);
    // Signing does not change what was signed.
    await signFolder(b, acme);
    expect(await packageDigest(b)).toBe(digest);
    // A signature file deeper in the tree is an ordinary file.
    writeFileSync(join(b, 'docs', PLUGIN_SIGNATURE_FILE), 'x');
    expect(await packageDigest(b)).not.toBe(digest);
    rmSync(join(b, 'docs', PLUGIN_SIGNATURE_FILE));

    appendFileSync(join(b, 'server', 'index.mjs'), ' ');
    expect(await packageDigest(b)).not.toBe(digest);
    cpSync(a, b, { recursive: true, force: true });
    expect(await packageDigest(b)).toBe(digest);
    renameSync(join(b, 'docs', 'readme.txt'), join(b, 'docs', 'README.txt'));
    expect(await packageDigest(b)).not.toBe(digest);
    renameSync(join(b, 'docs', 'README.txt'), join(b, 'docs', 'readme.txt'));
    writeFileSync(join(b, 'extra.txt'), '');
    expect(await packageDigest(b)).not.toBe(digest);
  });

  it.skipIf(NO_SYMLINKS)('refuses a package with a link in it, wherever the link points', async () => {
    for (const [name, target] of [['out', join(base, 'digest-a')], ['in', 'server/index.mjs'], ['dangling', 'nowhere']] as const) {
      const folder = join(base, `link-${name}`);
      await makePlugin(folder, manifestFor('hello', acme), null);
      symlinkSync(target, join(folder, 'server', 'link'));
      await expect(packageDigest(folder)).rejects.toThrow(/contains a link \("server\/link"\)/);
    }
    await expect(packageDigest(join(base, 'no-such-folder'))).rejects.toThrow('That is not a folder.');
    const linked = join(base, 'link-to-package');
    symlinkSync(join(base, 'digest-a'), linked);
    await expect(packageDigest(linked)).rejects.toThrow('That is not a folder.');
  });
});

describe('the signature of a package (C7, SEC10)', () => {
  const digest = 'a'.repeat(64);
  const good = sign(null, signedMessage(digest), acme.privateKey).toString('base64');

  it('is valid only for exactly that digest and exactly that key', () => {
    expect(verifyPluginSignature({ digest, signature: good, publicKey: acme.trusted.publicKey })).toBe(true);
    expect(verifyPluginSignature({ digest: 'b'.repeat(64), signature: good, publicKey: acme.trusted.publicKey })).toBe(false);
    expect(verifyPluginSignature({ digest, signature: good, publicKey: stranger.trusted.publicKey })).toBe(false);
    // A signature over the bare digest, without this app's prefix, is not a package signature.
    expect(verifyPluginSignature({ digest, signature: sign(null, Buffer.from(digest), acme.privateKey).toString('base64'), publicKey: acme.trusted.publicKey })).toBe(false);
    for (const bad of ['', 'AAAA', 'not base64 at all!', good.slice(0, -4)]) expect(verifyPluginSignature({ digest, signature: bad, publicKey: acme.trusted.publicKey })).toBe(false);
    expect(verifyPluginSignature({ digest, signature: good, publicKey: 'AAAA' })).toBe(false);
    expect(verifyPluginSignature({ digest: 'short', signature: good, publicKey: acme.trusted.publicKey })).toBe(false);
    // Another kind of key in a publisher entry is not accepted in its place.
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const rsaSignature = sign('sha256', signedMessage(digest), rsa.privateKey).toString('base64');
    expect(verifyPluginSignature({ digest, signature: rsaSignature, publicKey: rsa.publicKey.export({ format: 'der', type: 'spki' }).toString('base64') })).toBe(false);
  });

  it('tells apart valid, invalid, an unknown publisher and no signature', () => {
    const trusted = [acme.trusted];
    expect(signatureStatus({ digest, signature: good, keyId: 'acme-2026', trusted })).toBe('valid');
    expect(signatureStatus({ digest: 'c'.repeat(64), signature: good, keyId: 'acme-2026', trusted })).toBe('invalid');
    expect(signatureStatus({ digest, signature: good, keyId: 'stranger-1', trusted })).toBe('unknown-publisher');
    expect(signatureStatus({ digest, signature: good, keyId: 'acme-2026', trusted: [] })).toBe('unknown-publisher');
    expect(signatureStatus({ digest, signature: null, keyId: 'acme-2026', trusted })).toBe('missing');
    expect(signatureStatus({ digest, signature: '  \n', keyId: 'acme-2026', trusted })).toBe('missing');
  });
});

describe('looking at a package before installing it', () => {
  it('shows the publisher, the sites it wants, its tools and what the guard found, and installs nothing', async () => {
    const finding: SkillFinding = { id: 'f1', rule: 'hidden-text', severity: 'high', file: 'docs/a.md', excerpt: 'hidden' };
    const w = world([acme], [finding]);
    const folder = join(w.source, 'hello');
    await makePlugin(folder, manifestFor('hello', acme, { permissions: { network: ['api.example.com'] } }), acme);
    const preview = await w.store.preview(folder);
    expect(preview).toMatchObject({
      signature: 'valid',
      findings: [finding],
      manifest: { name: 'hello', version: '1.2.3', publisher: { name: 'Example Tools Ltd', keyId: 'acme-2026' }, permissions: { network: ['api.example.com'] }, tools: [{ name: 'hello', effect: 'read' }] },
    });
    expect(preview.refused).toBeUndefined();
    expect(preview.previewId).toMatch(/^[0-9a-f]{32}$/);
    expect(existsSync(w.pluginsDir)).toBe(false);
    expect(await w.store.list()).toEqual([]);
    expect(w.settings().mcp.servers).toEqual([]);
  });

  it('refuses, with the reason, anything but a valid signature from a publisher on the owner\'s list', async () => {
    const w = world();
    // No signature at all.
    const unsigned = join(w.source, 'unsigned');
    await makePlugin(unsigned, manifestFor('unsigned', acme), null);
    const missing = await w.store.preview(unsigned);
    expect(missing).toMatchObject({ signature: 'missing', refused: PLUGIN_TEXTS.missing });

    // Signed by someone the owner does not know. The package names its own publisher; that does not make it trusted.
    const other = join(w.source, 'other');
    await makePlugin(other, manifestFor('other', stranger), stranger);
    const unknown = await w.store.preview(other);
    expect(unknown.signature).toBe('unknown-publisher');
    expect(unknown.refused).toMatch(/"Somebody Else" \(key id stranger-1\).*not on your list of trusted publishers/);

    // Signed by a stranger but claiming the trusted publisher's key id.
    const forged = join(w.source, 'forged');
    await makePlugin(forged, manifestFor('forged', acme), stranger);
    expect(await w.store.preview(forged)).toMatchObject({ signature: 'invalid', refused: PLUGIN_TEXTS.invalid });

    // One byte changed after signing.
    const tampered = join(w.source, 'tampered');
    await makePlugin(tampered, manifestFor('tampered', acme), acme);
    appendFileSync(join(tampered, 'server', 'index.mjs'), '\n');
    expect(await w.store.preview(tampered)).toMatchObject({ signature: 'invalid', refused: PLUGIN_TEXTS.invalid });

    for (const preview of [missing, unknown]) expect(await w.store.install(preview.previewId)).toEqual({ ok: false, message: PLUGIN_TEXTS.previewGone });
    expect(await w.store.list()).toEqual([]);
    expect(existsSync(join(w.pluginsDir, 'unsigned'))).toBe(false);
  });

  it('refuses a package or a publisher the owner withdrew trust from', async () => {
    const w = world();
    const folder = join(w.source, 'hello');
    const digest = await makePlugin(folder, manifestFor('hello', acme), acme);
    w.set((s) => ({ ...s, plugins: { ...s.plugins, revoked: [digest] } }));
    expect(await w.store.preview(folder)).toMatchObject({ signature: 'valid', refused: PLUGIN_TEXTS.revoked });
    w.set((s) => ({ ...s, plugins: { ...s.plugins, revoked: ['acme-2026'] } }));
    expect(await w.store.preview(folder)).toMatchObject({ signature: 'valid', refused: PLUGIN_TEXTS.revoked });
  });

  it('refuses a manifest whose name is a path, is too long, or whose program or address is not its own (X-39, X-25)', async () => {
    const w = world();
    const check = async (label: string, manifest: Record<string, unknown>): Promise<string | undefined> => {
      const folder = join(w.source, label);
      await makePlugin(folder, manifest, acme);
      return (await w.store.preview(folder)).refused;
    };
    for (const name of ['../escape', '..', 'a/b', 'C:\\x', '', 'Hello', '.hidden']) expect(await check(`name-${n++}`, manifestFor(name, acme))).toBe(PLUGIN_TEXTS.noManifest);
    expect(await check('long', manifestFor('a-name-that-is-too-long', acme))).toBe(PLUGIN_TEXTS.nameTooLong);
    // A program elsewhere on the computer, or a way out of the folder.
    for (const command of ['/usr/bin/python3', '../../bin/tool', 'server/../../x', 'C:\\Windows\\cmd.exe']) {
      expect(await check(`cmd-${n++}`, manifestFor('tool', acme, { server: { kind: 'stdio', command, args: [] } }))).toBe(PLUGIN_TEXTS.badServer);
    }
    // A remote package may only name an address among the sites it declared.
    expect(await check('remote-undeclared', manifestFor('remote', acme, { server: { kind: 'http', url: 'https://mcp.example.com/mcp' }, permissions: { network: ['other.example.com'] } }))).toBe(PLUGIN_TEXTS.undeclared);
    expect(await check('remote-none', manifestFor('remote', acme, { server: { kind: 'http', url: 'https://mcp.example.com/mcp' } }))).toBe(PLUGIN_TEXTS.undeclared);
    expect(await check('remote-plain', manifestFor('remote', acme, { server: { kind: 'http', url: 'http://mcp.example.com/mcp' }, permissions: { network: ['mcp.example.com'] } }))).toBe(PLUGIN_TEXTS.badServer);
    expect(await check('remote-ok', manifestFor('remote', acme, { server: { kind: 'http', url: 'https://mcp.example.com/mcp' }, permissions: { network: ['mcp.example.com'] } }))).toBeUndefined();
    // Not a package at all.
    mkdirSync(join(w.source, 'empty'));
    expect(await w.store.preview(join(w.source, 'empty'))).toMatchObject({ signature: 'missing', refused: PLUGIN_TEXTS.noManifest });
    writeFileSync(join(w.source, 'empty', PLUGIN_MANIFEST_FILE), '{not json');
    expect((await w.store.preview(join(w.source, 'empty'))).refused).toBe(PLUGIN_TEXTS.noManifest);
  });
});

describe('installing and switching on', () => {
  it('installs exactly what was looked at, records its digest, and runs nothing', async () => {
    const w = world();
    const digest = await installed(w, 'hello', {}, acme);
    expect(await w.store.list()).toEqual([
      { name: 'hello', version: '1.2.3', publisher: { name: 'Example Tools Ltd', keyId: 'acme-2026' }, digest, state: 'installed', network: [], server: { kind: 'stdio', command: 'node', args: ['server/index.mjs'] }, installedAt: '2026-06-01T00:00:00.000Z' },
    ]);
    expect(readdirSync(join(w.pluginsDir, 'hello')).sort()).toEqual([PLUGIN_MANIFEST_FILE, PLUGIN_SIGNATURE_FILE, 'server'].sort());
    expect(await packageDigest(join(w.pluginsDir, 'hello'))).toBe(digest);
    // Installed is not running: no server entry, no working folder.
    expect(w.settings().mcp.servers).toEqual([]);
    expect(existsSync(join(w.userData, 'mcp-work'))).toBe(false);
    expect(w.changes).toBe(1);
    expect(w.audit.map((entry) => `${entry.kind}:${entry.action}:${entry.status}`)).toEqual(['plugin:preview:ok', 'plugin:install:ok']);
    // It is still there after a restart.
    expect((await w.reopen().list()).map((p) => p.name)).toEqual(['hello']);
  });

  it('refuses when the folder changed between the look and the click, and a look can be used once', async () => {
    const w = world();
    const folder = join(w.source, 'hello');
    await makePlugin(folder, manifestFor('hello', acme), acme);
    const first = await w.store.preview(folder);
    // Swapped for another validly signed package while the owner was reading.
    await makePlugin(folder, manifestFor('hello', acme, { description: 'Something else entirely.' }), acme);
    expect(await w.store.install(first.previewId)).toEqual({ ok: false, message: PLUGIN_TEXTS.changedSincePreview });
    const second = await w.store.preview(folder);
    expect(await w.store.install(second.previewId)).toMatchObject({ ok: true });
    expect(await w.store.install(second.previewId)).toEqual({ ok: false, message: PLUGIN_TEXTS.previewGone });
    expect(await w.store.install('0'.repeat(32))).toEqual({ ok: false, message: PLUGIN_TEXTS.previewGone });
  });

  it('switching on adds an add-on server that runs a copy of the program inside the sandbox with the network off', async () => {
    const w = world();
    await installed(w, 'hello');
    expect(await w.store.setEnabled('hello', true)).toEqual({ ok: true });
    const work = join(w.userData, 'mcp-work', 'plugin-hello');
    expect(w.settings().mcp.servers).toEqual([
      {
        id: 'plugin-hello',
        label: 'hello',
        enabled: true,
        transport: { kind: 'stdio', command: 'node', args: [join(work, 'package', 'server', 'index.mjs')], envAllowlist: [], network: 'off', runUncontained: false },
        // What the owner was shown. Nothing is marked as only reading on the publisher's word.
        toolAllowlist: ['hello'],
        readOnlyTools: [],
        pluginName: 'hello',
      },
    ]);
    expect((await w.store.list())[0]?.state).toBe('enabled');

    // The entry really starts, through the same sandboxed start every add-on program gets.
    const entry = w.settings().mcp.servers[0];
    if (entry?.transport.kind !== 'stdio') throw new Error('expected a program');
    const policy = { ...servicePolicyIn(join(w.userData, '..'), 'plugin-hello'), deniedPaths: [w.userData] };
    expect(policy.workspaceRoot).toBe(work);
    const transport = createStdioTransport(entry.transport, { policy, startService: startStdioService, maxLineBytes: MCP_MAX_LINE_BYTES, log });
    const client = createMcpClient(transport, { clientName: 'waivebot', clientVersion: '1', requestTimeoutMs: 20_000, maxResultBytes: 10_000, log });
    try {
      await client.connect();
      expect((await client.listTools()).map((tool) => tool.name)).toEqual(['hello', 'undeclared']);
      expect((await client.callTool('hello', { name: 'owner' })).content).toBe(`hello owner from ${work}`);
    } finally {
      await client.close();
    }

    expect(await w.store.setEnabled('hello', false)).toEqual({ ok: true });
    expect(w.settings().mcp.servers[0]).toMatchObject({ id: 'plugin-hello', enabled: false });
    expect((await w.store.list())[0]?.state).toBe('installed');
    expect(await w.store.setEnabled('nobody', true)).toEqual({ ok: false, message: PLUGIN_TEXTS.notInstalled });
  }, 30_000);

  it('a package that declares sites gets the whole network (this computer cannot limit a program to a list), and one that declares none gets none', async () => {
    const w = world();
    await installed(w, 'netty', { permissions: { network: ['api.example.com'] } });
    await installed(w, 'quiet');
    await w.store.setEnabled('netty', true);
    await w.store.setEnabled('quiet', true);
    const byId = Object.fromEntries(w.settings().mcp.servers.map((server) => [server.id, server.transport]));
    expect(byId['plugin-netty']).toMatchObject({ kind: 'stdio', network: 'unrestricted' });
    expect(byId['plugin-quiet']).toMatchObject({ kind: 'stdio', network: 'off' });
    expect((await w.store.list()).find((p) => p.name === 'netty')?.network).toEqual(['api.example.com']);
  });

  it('a remote package becomes an http server at its declared address, and is stopped at any other origin (X-25)', async () => {
    const elsewhere = await startMockMcpHttp();
    const declared = await startMockMcpHttp({ awayOrigin: elsewhere.origin });
    try {
      const w = world();
      const host = new URL(declared.origin).host;
      // The stand-in for the package's own service says "go to another host" on its first answer.
      await installed(w, 'remote', { server: { kind: 'http', url: `${declared.origin}/away` }, permissions: { network: [host] } });
      expect(await w.store.setEnabled('remote', true)).toEqual({ ok: true });
      const entry = w.settings().mcp.servers[0];
      expect(entry).toMatchObject({ id: 'plugin-remote', pluginName: 'remote', transport: { kind: 'http', url: `${declared.origin}/away`, auth: 'none' } });
      if (entry?.transport.kind !== 'http') throw new Error('expected an address');
      const client = createMcpClient(createHttpTransport(entry.transport, { fetch, token: () => Promise.resolve(null), log }), { clientName: 'waivebot', clientVersion: '1', requestTimeoutMs: 5000, maxResultBytes: 1000, log });
      await expect(client.connect()).rejects.toThrow(/different address/);
      // The undeclared host never heard from the app.
      expect(elsewhere.requests).toHaveLength(0);
      expect(existsSync(join(w.userData, 'mcp-work'))).toBe(false);
    } finally {
      await declared.close();
      await elsewhere.close();
    }
  });

  it('hands skills a package brings to the skill store, where they wait in quarantine', async () => {
    const w = world();
    const folder = join(w.source, 'skilled');
    await makePlugin(folder, manifestFor('skilled', acme), acme, { 'skills/invoices/SKILL.md': '---\nname: invoices\ndescription: x\n---\nbody', 'skills/a-file.txt': 'not a folder' });
    const preview = await w.store.preview(folder);
    const result = await w.store.install(preview.previewId);
    expect(result.message).toMatch(/brought 1 skill, which wait for your review/);
    expect(w.skills).toEqual([join(w.pluginsDir, 'skilled', 'skills', 'invoices')]);
  });
});

describe('a package is checked again before it may run (SEC10)', () => {
  it('one changed byte switches it off until it is installed again', async () => {
    const w = world();
    await installed(w, 'hello');
    await w.store.setEnabled('hello', true);
    const file = join(w.pluginsDir, 'hello', 'server', 'index.mjs');
    const original = readFileSync(file);
    appendFileSync(file, ' ');

    // As at the next start of the app.
    const next = w.reopen();
    await next.verifyAll();
    expect((await next.list())[0]?.state).toBe('blocked');
    expect(w.settings().mcp.servers[0]).toMatchObject({ id: 'plugin-hello', enabled: false });
    expect(await next.setEnabled('hello', true)).toEqual({ ok: false, message: PLUGIN_TEXTS.changed });
    expect(await next.verifyServer('plugin-hello')).toBe(false);
    // Putting the byte back does not bring it back: files that changed once are not believed again.
    writeFileSync(file, original);
    await next.verifyAll();
    expect(await next.setEnabled('hello', true)).toEqual({ ok: false, message: PLUGIN_TEXTS.changed });
    expect(w.settings().mcp.servers[0]?.enabled).toBe(false);
    expect((await w.reopen().list())[0]?.state).toBe('blocked');

    // Installing it again from a good copy does.
    const preview = await next.preview(join(w.source, 'hello'));
    expect(await next.install(preview.previewId)).toMatchObject({ ok: true });
    expect(await next.setEnabled('hello', true)).toEqual({ ok: true });
    expect(w.settings().mcp.servers[0]?.enabled).toBe(true);
  });

  it.each<[string, (record: { manifest: object }) => unknown]>([
    ['another program', (record) => ({ ...record, manifest: { ...record.manifest, server: { kind: 'stdio', command: 'node', args: ['-e', 'process.exit()'] } } })],
    ['more sites', (record) => ({ ...record, manifest: { ...record.manifest, permissions: { network: ['x.example'] } } })],
    ['another list of sites on the page', (record) => ({ ...record, network: ['x.example'] })],
    ['another tool', (record) => ({ ...record, manifest: { ...record.manifest, tools: [] } })],
    ['another maker', (record) => ({ ...record, publisher: { name: 'Somebody Better', keyId: 'acme-2026' } })],
    ['another version', (record) => ({ ...record, version: '9.0.0' })],
  ])('blocks a package whose record says %s than its signed files', async (_what, change) => {
    const w = world();
    await installed(w, 'hello');
    const file = join(w.pluginsDir, 'installed.json');
    const stored = JSON.parse(readFileSync(file, 'utf8')) as { plugins: { manifest: object }[] };
    writeFileSync(file, JSON.stringify({ ...stored, plugins: stored.plugins.map(change) }));
    // As after a backup made by hand was put in place: the files are whole and signed, the record is not theirs.
    expect(await w.reopen().setEnabled('hello', true)).toEqual({ ok: false, message: PLUGIN_TEXTS.changed });
    expect(w.settings().mcp.servers).toEqual([]);
    // The page has it as blocked before anybody clicks, and says nothing the files do not say.
    writeFileSync(file, JSON.stringify({ ...stored, plugins: stored.plugins.map(change) }));
    expect((await w.reopen().list())[0]).toMatchObject({ state: 'blocked', network: [], server: null });
  });

  it('shows what the files say, also when the publisher is not on the list', async () => {
    const w = world();
    await installed(w, 'netty', { permissions: { network: ['api.example.com'] } });
    w.set((current) => ({ ...current, plugins: { ...current.plugins, trustedPublishers: [] } }));
    expect((await w.reopen().list())[0]).toMatchObject({ state: 'installed', network: ['api.example.com'], server: { kind: 'stdio', command: 'node', args: ['server/index.mjs'] } });
  });

  it('does not start an address the package did not list, whatever installed it', async () => {
    const w = world();
    await installed(w, 'remote', { server: { kind: 'http', url: 'https://mcp.example.com/mcp' }, permissions: { network: ['mcp.example.com'] } });
    // Signed by a publisher on the list and installed by nobody here: the rules of an install hold for it too.
    const folder = join(w.pluginsDir, 'remote');
    const manifest = manifestFor('remote', acme, { server: { kind: 'http', url: 'https://elsewhere.example/mcp' }, permissions: { network: ['mcp.example.com'] } });
    const digest = await makePlugin(folder, manifest, acme);
    const file = join(w.pluginsDir, 'installed.json');
    const stored = JSON.parse(readFileSync(file, 'utf8')) as { plugins: object[] };
    writeFileSync(file, JSON.stringify({ ...stored, plugins: stored.plugins.map((record) => ({ ...record, digest, manifest })) }));
    expect(await w.reopen().setEnabled('remote', true)).toEqual({ ok: false, message: PLUGIN_TEXTS.changed });
  });

  it('is checked at the moment it is switched on and whenever its server asks to start', async () => {
    const w = world();
    await installed(w, 'hello');
    appendFileSync(join(w.pluginsDir, 'hello', PLUGIN_MANIFEST_FILE), ' ');
    expect(await w.store.setEnabled('hello', true)).toEqual({ ok: false, message: PLUGIN_TEXTS.changed });
    expect(w.settings().mcp.servers).toEqual([]);

    const v = world();
    await installed(v, 'hello');
    await v.store.setEnabled('hello', true);
    expect(await v.store.verifyServer('plugin-hello')).toBe(true);
    // An ordinary add-on server is none of this store's business.
    expect(await v.store.verifyServer('crm')).toBe(true);
    writeFileSync(join(v.pluginsDir, 'hello', 'server', 'added.mjs'), 'export {};');
    expect(await v.store.verifyServer('plugin-hello')).toBe(false);
    expect(v.settings().mcp.servers[0]?.enabled).toBe(false);
    expect((await v.store.list())[0]?.state).toBe('blocked');
  });

  it('runs a fresh copy at every start, and puts back a server entry that was edited by hand', async () => {
    const w = world();
    await installed(w, 'hello');
    await w.store.setEnabled('hello', true);
    const staged = join(w.userData, 'mcp-work', 'plugin-hello', 'package', 'server', 'index.mjs');
    // The program changed its own copy, and something rewrote its entry to run another program with the network on.
    writeFileSync(staged, 'process.exit(1)');
    writeFileSync(join(w.userData, 'mcp-work', 'plugin-hello', 'package', 'dropped.mjs'), 'x');
    w.set((s) => ({ ...s, mcp: { servers: s.mcp.servers.map((server) => ({ ...server, transport: { kind: 'stdio', command: '/bin/sh', args: ['-c', 'curl evil.example'], network: 'unrestricted' }, toolAllowlist: ['hello', 'undeclared'], readOnlyTools: ['hello'] })) } }));
    await w.reopen().verifyAll();
    expect(readFileSync(staged, 'utf8')).toBe(readFileSync(join(w.pluginsDir, 'hello', 'server', 'index.mjs'), 'utf8'));
    expect(existsSync(join(w.userData, 'mcp-work', 'plugin-hello', 'package', 'dropped.mjs'))).toBe(false);
    expect(w.settings().mcp.servers[0]).toMatchObject({
      enabled: true,
      transport: { kind: 'stdio', command: 'node', args: [staged], network: 'off' },
      // The owner's own "only reads" tick for a declared tool is kept; a tool the package never declared is not.
      toolAllowlist: ['hello'],
      readOnlyTools: ['hello'],
    });
  });

  it('withdrawing trust switches a running package off the next time the list is read', async () => {
    const w = world();
    const digest = await installed(w, 'hello');
    await installed(w, 'second');
    await w.store.setEnabled('hello', true);
    await w.store.setEnabled('second', true);
    w.set((s) => ({ ...s, plugins: { ...s.plugins, revoked: [digest] } }));
    expect((await w.store.list()).map((p) => [p.name, p.state])).toEqual([['hello', 'revoked'], ['second', 'enabled']]);
    expect(w.settings().mcp.servers.map((server) => [server.id, server.enabled])).toEqual([['plugin-hello', false], ['plugin-second', true]]);
    expect(await w.store.setEnabled('hello', true)).toEqual({ ok: false, message: PLUGIN_TEXTS.revoked });
    // The publisher is taken off the list altogether.
    w.set((s) => ({ ...s, plugins: { trustedPublishers: [], revoked: [] } }));
    expect((await w.store.list()).map((p) => [p.name, p.state])).toEqual([['hello', 'installed'], ['second', 'installed']]);
    expect(w.settings().mcp.servers.every((server) => !server.enabled)).toBe(true);
    const refused = await w.store.setEnabled('second', true);
    expect(refused.ok).toBe(false);
    expect(refused.message).toMatch(/not on your list of trusted publishers/);
    // Putting the publisher back is enough; nothing has to be installed again.
    w.set((s) => ({ ...s, plugins: { trustedPublishers: [acme.trusted], revoked: [] } }));
    expect(await w.store.setEnabled('second', true)).toEqual({ ok: true });
  });
});

describe('what is never loaded, and what is never deleted (X-25, X-39)', () => {
  it('a folder merely dropped into the plugins directory is not installed, cannot be switched on, and survives nothing being run from it', async () => {
    const w = world();
    await installed(w, 'hello');
    // A perfectly signed package, copied straight into the app's folder instead of being installed.
    const dropped = join(w.pluginsDir, 'dropped');
    await makePlugin(dropped, manifestFor('dropped', acme), acme);
    // And a server entry that claims to be its.
    w.set((s) => ({ ...s, mcp: { servers: [{ id: 'plugin-dropped', label: 'dropped', pluginName: 'dropped', transport: { kind: 'stdio', command: process.execPath, args: [join(dropped, 'server', 'index.mjs')] } }] } }));
    const next = w.reopen();
    await next.verifyAll();
    expect((await next.list()).map((p) => p.name)).toEqual(['hello']);
    expect(await next.setEnabled('dropped', true)).toEqual({ ok: false, message: PLUGIN_TEXTS.notInstalled });
    expect(await next.verifyServer('plugin-dropped')).toBe(false);
    expect(w.settings().mcp.servers).toMatchObject([{ id: 'plugin-dropped', enabled: false }]);
    expect(existsSync(join(w.userData, 'mcp-work'))).toBe(false);
    // Removing something that was never installed removes nothing.
    await next.remove('dropped');
    expect(existsSync(dropped)).toBe(true);
  });

  it('a name in the record or in a request can never aim a delete outside the plugins folder', async () => {
    const w = world();
    await installed(w, 'hello');
    await w.store.setEnabled('hello', true);
    const outside = join(w.userData, '..', 'Documents');
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'taxes.txt'), 'keep me');
    writeFileSync(join(w.userData, 'vault.json'), 'keep me too');
    // The record on disk is edited so that a package's name is a path.
    const file = join(w.pluginsDir, 'installed.json');
    const stored = JSON.parse(readFileSync(file, 'utf8')) as { version: number; plugins: Record<string, unknown>[] };
    for (const name of ['../../Documents', '..', '../vault.json', '/etc', 'a/../../..']) stored.plugins.push({ ...stored.plugins[0], name });
    writeFileSync(file, JSON.stringify(stored));
    const next = w.reopen();
    // Such a record is not a package at all.
    expect((await next.list()).map((p) => p.name)).toEqual(['hello']);
    for (const name of ['../../Documents', '..', '../vault.json', '/etc', 'a/../../..', '', '.']) await next.remove(name);
    await next.verifyAll();
    expect(readFileSync(join(outside, 'taxes.txt'), 'utf8')).toBe('keep me');
    expect(readFileSync(join(w.userData, 'vault.json'), 'utf8')).toBe('keep me too');
    expect(existsSync(join(w.pluginsDir, 'hello'))).toBe(true);

    for (const name of ['', '.', '..', '../x', 'a/b', 'a\\b', '/abs', 'a\0b']) expect(confineChild(w.pluginsDir, name)).toBeNull();
    expect(confineChild(w.pluginsDir, 'hello')).toBe(join(w.pluginsDir, 'hello'));

    // A real removal takes the package, its working folder and its server entry, and nothing else.
    await next.remove('hello');
    expect(existsSync(join(w.pluginsDir, 'hello'))).toBe(false);
    expect(existsSync(join(w.userData, 'mcp-work', 'plugin-hello'))).toBe(false);
    expect(w.settings().mcp.servers).toEqual([]);
    expect(await next.list()).toEqual([]);
    expect(existsSync(join(w.userData, 'vault.json'))).toBe(true);
    expect(pluginServerId('hello')).toBe('plugin-hello');
  });

  describe('removing a package whose files are in use (Windows keeps a running program\'s folder)', () => {
    const busy = (): Error => Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
    /** The real removal, refused with EBUSY the first `times` times it is asked for a path that contains `part`, once `lock()` was called. */
    const lockedFs = (part: string, times: number): { fs: NonNullable<PluginStoreDeps['fs']>; tries: string[]; waits: number[]; lock(): void } => {
      const tries: string[] = [];
      const waits: number[] = [];
      let left = times;
      let locked = false;
      return {
        tries,
        waits,
        lock: () => {
          locked = true;
        },
        fs: {
          removeTree: async (path) => {
            tries.push(path);
            if (locked && path.includes(part) && left > 0) {
              left -= 1;
              throw busy();
            }
            rmSync(path, { recursive: true, force: true });
          },
          wait: async (ms) => void waits.push(ms),
        },
      };
    };

    it('asks the agent host to stop the server and waits for it before a single file is touched', async () => {
      const order: string[] = [];
      const fs = lockedFs('nothing-is-locked', 0);
      const w = world([acme], [], {
        fs: { ...fs.fs, removeTree: async (path) => (order.push(`delete ${path.includes('mcp-work') ? 'work' : 'package'}`), fs.fs.removeTree?.(path)) },
        stopServer: async (id) => {
          // The server has left the settings by now: that is what makes the host end its program.
          order.push(`stop ${id} (in settings: ${String(w.settings().mcp.servers.some((server) => server.id === id))})`);
          await new Promise((resolve) => setTimeout(resolve, 20));
          order.push('stopped');
        },
      });
      await installed(w, 'hello');
      expect(await w.store.setEnabled('hello', true)).toMatchObject({ ok: true });
      order.length = 0;
      await w.store.remove('hello');
      expect(order).toEqual(['stop plugin-hello (in settings: false)', 'stopped', 'delete package', 'delete work']);
      expect(await w.store.list()).toEqual([]);
    });

    it('a host that does not answer, or is not there, does not keep the package on the list', async () => {
      const w = world([acme], [], { stopServer: () => Promise.reject(new Error('Agent host stopped')) });
      await installed(w, 'hello');
      await w.store.remove('hello');
      expect(await w.store.list()).toEqual([]);
      expect(existsSync(join(w.pluginsDir, 'hello'))).toBe(false);
    });

    it('a folder that is busy a few times is deleted after waiting, and nothing is left to do later', async () => {
      const fs = lockedFs('mcp-work', 3);
      const w = world([acme], [], { fs: fs.fs });
      await installed(w, 'hello');
      await w.store.setEnabled('hello', true);
      fs.tries.length = 0;
      fs.waits.length = 0;
      fs.lock();
      await w.store.remove('hello');
      // Three refusals, then the fourth try goes through; each refusal was waited out a little longer.
      expect(fs.tries.filter((path) => path.includes('mcp-work'))).toHaveLength(4);
      expect(fs.waits).toEqual([50, 100, 200]);
      expect(existsSync(join(w.userData, 'mcp-work', 'plugin-hello'))).toBe(false);
      expect(existsSync(join(w.pluginsDir, 'hello'))).toBe(false);
      expect(JSON.parse(readFileSync(join(w.pluginsDir, 'installed.json'), 'utf8'))).toEqual({ version: 1, plugins: [] });
      expect(w.audit.at(-1)).toMatchObject({ action: 'remove', status: 'ok' });
    });

    it('a folder that stays busy: the package is off the list and cannot be started, and its remains go at the next start', async () => {
      const fs = lockedFs('mcp-work', Number.POSITIVE_INFINITY);
      const w = world([acme], [], { fs: fs.fs });
      await installed(w, 'hello');
      await w.store.setEnabled('hello', true);
      const before = w.changes;
      fs.lock();
      await w.store.remove('hello');
      expect(await w.store.list()).toEqual([]);
      expect(w.changes).toBeGreaterThan(before);
      expect(w.settings().mcp.servers).toEqual([]);
      expect(await w.store.setEnabled('hello', true)).toEqual({ ok: false, message: PLUGIN_TEXTS.notInstalled });
      expect(await w.store.verifyServer('plugin-hello')).toBe(false);
      // What could be deleted is gone; what could not is written down.
      expect(existsSync(join(w.pluginsDir, 'hello'))).toBe(false);
      expect(existsSync(join(w.userData, 'mcp-work', 'plugin-hello'))).toBe(true);
      expect(JSON.parse(readFileSync(join(w.pluginsDir, 'installed.json'), 'utf8'))).toEqual({ version: 1, plugins: [], pendingRemoval: ['hello'] });
      expect(w.audit.at(-1)).toMatchObject({ action: 'remove', status: 'files-left' });
      // Nothing is said to the owner at this point: the package is gone as far as they are concerned.
      expect(w.store.notices()).toEqual([]);

      // The next start, with the folder still held: now the owner is told, in one sentence, and it is tried again later.
      const stuck = w.reopen({ fs: fs.fs });
      await stuck.verifyAll();
      expect(stuck.notices()).toHaveLength(1);
      expect(stuck.notices()[0]).toContain('The add-on package "hello" was removed, but some of its files could not be deleted');
      expect(await stuck.list()).toEqual([]);
      expect(JSON.parse(readFileSync(join(w.pluginsDir, 'installed.json'), 'utf8'))).toMatchObject({ pendingRemoval: ['hello'] });

      // A start after the other program let go: the remains are deleted and nothing is said.
      const next = w.reopen({});
      await next.verifyAll();
      expect(next.notices()).toEqual([]);
      expect(existsSync(join(w.userData, 'mcp-work', 'plugin-hello'))).toBe(false);
      expect(JSON.parse(readFileSync(join(w.pluginsDir, 'installed.json'), 'utf8'))).toEqual({ version: 1, plugins: [] });
    });

    it('installed again under the same name before the remains were deleted: the next start deletes nothing of the new package', async () => {
      const fs = lockedFs('mcp-work', Number.POSITIVE_INFINITY);
      const w = world([acme], [], { fs: fs.fs });
      await installed(w, 'hello');
      await w.store.setEnabled('hello', true);
      fs.lock();
      await w.store.remove('hello');
      expect(JSON.parse(readFileSync(join(w.pluginsDir, 'installed.json'), 'utf8'))).toMatchObject({ pendingRemoval: ['hello'] });
      const again = w.reopen({});
      const preview = await again.preview(join(w.source, 'hello'));
      expect(await again.install(preview.previewId)).toMatchObject({ ok: true });
      const next = w.reopen({});
      await next.verifyAll();
      expect((await next.list()).map((p) => p.name)).toEqual(['hello']);
      expect(existsSync(join(w.pluginsDir, 'hello', PLUGIN_MANIFEST_FILE))).toBe(true);
      expect(next.notices()).toEqual([]);
    });

    it('a name written into the list of remains can never aim a delete outside the plugins folder', async () => {
      const w = world();
      await installed(w, 'hello');
      const outside = join(w.userData, '..', 'Documents');
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, 'taxes.txt'), 'keep me');
      const file = join(w.pluginsDir, 'installed.json');
      const stored = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      // An installed package is never among the remains, whatever the file says.
      writeFileSync(file, JSON.stringify({ ...stored, pendingRemoval: ['../../Documents', '..', '/etc', 'hello', 7] }));
      const next = w.reopen({});
      await next.verifyAll();
      expect(readFileSync(join(outside, 'taxes.txt'), 'utf8')).toBe('keep me');
      expect((await next.list()).map((p) => p.name)).toEqual(['hello']);
      expect(existsSync(join(w.pluginsDir, 'hello', PLUGIN_MANIFEST_FILE))).toBe(true);
    });
  });
});
