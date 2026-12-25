import { describe, expect, it } from 'vitest';
import {
  addPublisher,
  canConfirm,
  installedNeedsNetworkConsent,
  needsNetworkConsent,
  networkText,
  PLUGINS_NO_CATALOGUE,
  removePublisher,
  revoke,
  revokedText,
  serverText,
  signatureText,
  stateText,
  unrevoke,
} from '../../../src/renderer/src/features/plugins/pluginsModel';
import { PluginManifest } from '../../../src/shared/plugins';
import type { PluginInstallPreview } from '../../../src/shared/plugins';
import { Settings } from '../../../src/shared/settings';
import { makePublisher } from '../../fixtures/plugins/makePlugin';

const acme = makePublisher('acme-2026');
const base = Settings.parse({});
const manifest = (over: Record<string, unknown> = {}): PluginManifest =>
  PluginManifest.parse({ name: 'hello', version: '1.0.0', publisher: { name: 'Example Tools Ltd', keyId: 'acme-2026' }, description: 'Says hello', server: { kind: 'stdio', command: 'node', args: ['server/index.mjs'] }, tools: [], ...over });
const preview = (over: Partial<PluginInstallPreview> = {}): PluginInstallPreview => ({ previewId: 'p', manifest: manifest(), signature: 'valid', findings: [], ...over });

describe('what the packages page says', () => {
  it('says there is no catalogue and no built-in publisher', () => {
    expect(PLUGINS_NO_CATALOGUE).toMatch(/no catalogue/);
    expect(PLUGINS_NO_CATALOGUE).toMatch(/no publisher it trusts by itself/);
    expect(PLUGINS_NO_CATALOGUE).toMatch(/does not tell you the package is safe/);
  });

  it('puts each signature result and each state in plain words', () => {
    expect(signatureText(preview())).toMatch(/^Signed by "Example Tools Ltd", a publisher on your list/);
    expect(signatureText(preview({ signature: 'invalid' }))).toMatch(/changed after it was signed/);
    expect(signatureText(preview({ signature: 'unknown-publisher' }))).toMatch(/not on your list/);
    expect(signatureText({ signature: 'missing' })).toMatch(/Not signed/);
    expect(stateText('enabled')).toBe('Switched on');
    expect(stateText('blocked')).toMatch(/files changed/);
    expect(stateText('revoked')).toMatch(/withdrew your trust/);
    expect(stateText('installed')).toBe('Installed, switched off');
    expect(serverText(manifest())).toBe('It runs a program on this computer: node server/index.mjs');
    expect(networkText(manifest())).toBe('It asks for no internet and gets none.');
    expect(networkText(manifest({ permissions: { network: ['api.example.com'] } }))).toBe('It asks to reach: api.example.com.');
    const remote = manifest({ server: { kind: 'http', url: 'https://mcp.example.com/mcp' }, permissions: { network: ['mcp.example.com'] } });
    expect(serverText(remote)).toMatch(/does not run on this computer.*only to that address/);
    expect(networkText(remote)).toMatch(/is sent to mcp\.example\.com/);
  });

  it('needs the owner\'s tick before a program that declares sites can be installed or switched on', () => {
    const netty = manifest({ permissions: { network: ['api.example.com'] } });
    expect(needsNetworkConsent(netty)).toBe(true);
    expect(needsNetworkConsent(manifest())).toBe(false);
    expect(needsNetworkConsent(manifest({ server: { kind: 'http', url: 'https://mcp.example.com/mcp' }, permissions: { network: ['mcp.example.com'] } }))).toBe(false);
    expect(canConfirm(preview({ manifest: netty }), false)).toBe(false);
    expect(canConfirm(preview({ manifest: netty }), true)).toBe(true);
    expect(canConfirm(preview(), false)).toBe(true);
    // Nothing that was refused, is unsigned or has no readable manifest can be confirmed, ticked or not.
    expect(canConfirm(preview({ refused: 'no' }), true)).toBe(false);
    expect(canConfirm(preview({ signature: 'unknown-publisher' }), true)).toBe(false);
    expect(canConfirm({ previewId: 'p', signature: 'valid', findings: [] }, true)).toBe(false);

    // From what the files of the package say. What the settings hold about it can come from a backup made by hand.
    const program = manifest().server;
    expect(installedNeedsNetworkConsent({ network: [], server: program })).toBe(false);
    expect(installedNeedsNetworkConsent({ network: ['api.example.com'], server: program })).toBe(true);
    expect(installedNeedsNetworkConsent({ network: ['api.example.com'], server: null })).toBe(true);
    expect(installedNeedsNetworkConsent({ network: ['mcp.example.com'], server: { kind: 'http', url: 'https://mcp.example.com/mcp' } })).toBe(false);
  });
});

describe('the list of publishers the owner trusts', () => {
  it('adds a publisher from what was pasted, and refuses what is not a key or is already there', () => {
    const pasted = `${acme.trusted.publicKey.slice(0, 20)}\n  ${acme.trusted.publicKey.slice(20)}\n`;
    const added = addPublisher(base, { name: ' Example Tools Ltd ', keyId: ' acme-2026 ', publicKey: pasted });
    expect(added.ok && added.settings.plugins.trustedPublishers).toEqual([acme.trusted]);
    expect(added.ok && Settings.safeParse(added.settings).success).toBe(true);
    if (!added.ok) return;
    expect(addPublisher(added.settings, { name: 'Again', keyId: 'acme-2026', publicKey: acme.trusted.publicKey })).toMatchObject({ ok: false, message: expect.stringMatching(/already on the list/) as string });
    expect(addPublisher(base, { name: '', keyId: 'acme-2026', publicKey: acme.trusted.publicKey })).toMatchObject({ ok: false });
    expect(addPublisher(base, { name: 'X', keyId: 'a b', publicKey: acme.trusted.publicKey })).toMatchObject({ ok: false, message: expect.stringMatching(/key id/) as string });
    expect(addPublisher(base, { name: 'X', keyId: 'acme-2026', publicKey: 'not a key!' })).toMatchObject({ ok: false, message: expect.stringMatching(/public key/) as string });
    expect(removePublisher(added.settings, 'acme-2026').plugins.trustedPublishers).toEqual([]);
  });

  it('withdraws trust from one package or one key, and gives it back', () => {
    const digest = 'd'.repeat(64);
    const once = revoke(base, digest);
    expect(once.ok && once.settings.plugins.revoked).toEqual([digest]);
    if (!once.ok) return;
    const twice = revoke(once.settings, digest);
    expect(twice.ok && twice.settings.plugins.revoked).toEqual([digest]);
    expect(unrevoke(once.settings, digest).plugins.revoked).toEqual([]);
    const installed = [{ name: 'hello', version: '1.0.0', publisher: { name: 'Example Tools Ltd', keyId: 'acme-2026' }, digest, state: 'revoked' as const, network: [], server: null, installedAt: '' }];
    expect(revokedText(digest, base, installed)).toBe('The package "hello" version 1.0.0');
    expect(revokedText('e'.repeat(64), base, installed)).toMatch(/^A package \(eeeeeeeeeeee/);
    expect(revokedText('acme-2026', base, installed)).toBe('Everything signed with the key acme-2026');
    const known = addPublisher(base, { name: 'Example Tools Ltd', keyId: 'acme-2026', publicKey: acme.trusted.publicKey });
    expect(known.ok && revokedText('acme-2026', known.settings, installed)).toBe('Everything signed by Example Tools Ltd (acme-2026)');
  });
});
