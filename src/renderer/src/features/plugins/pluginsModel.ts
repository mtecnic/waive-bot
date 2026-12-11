import { TrustedPublisher } from '../../../../shared/plugins';
import type { InstalledPlugin, PluginInstallPreview, PluginManifest } from '../../../../shared/plugins';
import type { Settings } from '../../../../shared/settings';

/**
 * What the "Add-on packages" section says and does to settings, as plain
 * functions. Installing, switching on and removing are done by the main
 * process; this page only asks.
 */

export const PLUGINS_INTRO =
  'An add-on package is a folder somebody made that brings a tool server with it. It is installed only from a folder you choose, only when its signature shows it comes unchanged from a publisher on your own list below, and it does nothing until you switch it on. Once on, it is a tool server like any other: its tools ask before they are used.';

/** There is no shop and no publisher the app trusts by itself. Said in so many words, because a page with an "install" button suggests otherwise. */
export const PLUGINS_NO_CATALOGUE =
  'This version has no catalogue of packages to pick from and comes with no publisher it trusts by itself. You get a package from its maker, and you add the maker’s key to your list yourself. A signature tells you who made a package and that it was not changed; it does not tell you the package is safe.';

export const MAX_PUBLISHERS = 32;
export const MAX_REVOKED = 200;

export function signatureText(preview: Pick<PluginInstallPreview, 'signature' | 'manifest'>): string {
  const who = preview.manifest === undefined ? 'its publisher' : `"${preview.manifest.publisher.name}"`;
  switch (preview.signature) {
    case 'valid':
      return `Signed by ${who}, a publisher on your list, and unchanged since it was signed.`;
    case 'invalid':
      return 'The signature does not match: the package was changed after it was signed, or it was signed with another key.';
    case 'unknown-publisher':
      return `It says it is from ${who}, who is not on your list of trusted publishers.`;
    default:
      return 'Not signed. There is no way to tell who made it.';
  }
}

export function stateText(state: InstalledPlugin['state']): string {
  switch (state) {
    case 'enabled':
      return 'Switched on';
    case 'blocked':
      return 'Blocked: its files changed after it was installed. Install it again from a copy you trust.';
    case 'revoked':
      return 'Switched off: you withdrew your trust from it or from its publisher.';
    default:
      return 'Installed, switched off';
  }
}

/** How the package would run, in the owner's words. */
export function serverText(manifest: PluginManifest): string {
  if (manifest.server.kind === 'http') return `It does not run on this computer. Its tools are at the address ${manifest.server.url}, and the app will talk only to that address.`;
  return `It runs a program on this computer: ${[manifest.server.command, ...manifest.server.args].join(' ')}`;
}

/** What the package may reach, in the owner's words. */
export function networkText(manifest: PluginManifest): string {
  const sites = manifest.permissions.network;
  if (manifest.server.kind === 'http') return `Whatever a bot gives its tools is sent to ${sites.join(', ')}.`;
  if (sites.length === 0) return 'It asks for no internet and gets none.';
  return `It asks to reach: ${sites.join(', ')}.`;
}

/**
 * A program on this computer that declares sites gets the whole internet,
 * because no list of sites can be enforced for a program here. The owner
 * has to be told and has to agree before it is switched on.
 */
export const NETWORK_WARNING =
  'This computer cannot limit a program to particular sites. If you allow this, the package’s program can reach anything on the internet, not only the sites it listed.';

export function needsNetworkConsent(manifest: PluginManifest): boolean {
  return manifest.server.kind === 'stdio' && manifest.permissions.network.length > 0;
}

/** For an installed package, where only the list of sites is known: the same question unless it is known to be an address, not a program. */
export function installedNeedsNetworkConsent(plugin: Pick<InstalledPlugin, 'name' | 'network'>, settings: Settings): boolean {
  if (plugin.network.length === 0) return false;
  const entry = settings.mcp.servers.find((server) => server.pluginName === plugin.name);
  return entry?.transport.kind !== 'http';
}

export function canConfirm(preview: PluginInstallPreview, networkAccepted: boolean): boolean {
  if (preview.refused !== undefined || preview.manifest === undefined || preview.signature !== 'valid') return false;
  return !needsNetworkConsent(preview.manifest) || networkAccepted;
}

export type PublisherResult = { ok: true; settings: Settings } | { ok: false; message: string };

export function addPublisher(settings: Settings, form: { name: string; keyId: string; publicKey: string }): PublisherResult {
  const list = settings.plugins.trustedPublishers;
  if (list.length >= MAX_PUBLISHERS) return { ok: false, message: 'The list is full. Remove a publisher first.' };
  const name = form.name.trim();
  const keyId = form.keyId.trim();
  // A key is often pasted with line breaks in it.
  const publicKey = form.publicKey.replace(/\s+/g, '');
  if (name === '') return { ok: false, message: 'Type the publisher’s name.' };
  const parsed = TrustedPublisher.safeParse({ name, keyId, publicKey });
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0];
    if (field === 'keyId') return { ok: false, message: 'The key id is 4 to 64 letters, digits, dashes or underscores, exactly as the publisher gives it.' };
    if (field === 'publicKey') return { ok: false, message: 'That does not look like a publisher’s public key. Paste it exactly as the publisher gives it.' };
    return { ok: false, message: 'That name is too long.' };
  }
  if (list.some((publisher) => publisher.keyId === keyId)) return { ok: false, message: 'A publisher with that key id is already on the list.' };
  return { ok: true, settings: { ...settings, plugins: { ...settings.plugins, trustedPublishers: [...list, parsed.data] } } };
}

export function removePublisher(settings: Settings, keyId: string): Settings {
  return { ...settings, plugins: { ...settings.plugins, trustedPublishers: settings.plugins.trustedPublishers.filter((publisher) => publisher.keyId !== keyId) } };
}

/** Withdraws trust from one package (by its digest) or from everything a key signed (by its key id). */
export function revoke(settings: Settings, value: string): PublisherResult {
  if (settings.plugins.revoked.includes(value)) return { ok: true, settings };
  if (settings.plugins.revoked.length >= MAX_REVOKED) return { ok: false, message: 'The list is full.' };
  return { ok: true, settings: { ...settings, plugins: { ...settings.plugins, revoked: [...settings.plugins.revoked, value] } } };
}

export function unrevoke(settings: Settings, value: string): Settings {
  return { ...settings, plugins: { ...settings.plugins, revoked: settings.plugins.revoked.filter((entry) => entry !== value) } };
}

/** A withdrawn entry in words: a publisher's name where the key id is known, else the start of a package's digest. */
export function revokedText(value: string, settings: Settings, installed: readonly InstalledPlugin[]): string {
  const publisher = settings.plugins.trustedPublishers.find((entry) => entry.keyId === value);
  if (publisher !== undefined) return `Everything signed by ${publisher.name} (${value})`;
  const plugin = installed.find((entry) => entry.digest === value);
  if (plugin !== undefined) return `The package "${plugin.name}" version ${plugin.version}`;
  return /^[0-9a-f]{64}$/.test(value) ? `A package (${value.slice(0, 12)}…)` : `Everything signed with the key ${value}`;
}
