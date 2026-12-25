import { z } from 'zod';
import type { SkillFinding } from './skills';

/**
 * Contract for plugin packages: a folder with a manifest, a signature and an
 * MCP server. A package is installed only from a folder the owner picked,
 * only after they saw what it asks for, and its server runs under the same
 * rules as any other MCP server. The list of installed packages is held by
 * the main process.
 *
 * Checking a signature is real (Ed25519 over the package digest). Whose keys
 * to trust is the owner's list below: there is no built-in publisher, and no
 * store was contacted to build this.
 */
export const PluginName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);

const PluginHost = z.string().min(1).max(253).regex(/^[a-z0-9.-]+(:\d{1,5})?$/);

export const PluginManifest = z.object({
  name: PluginName,
  version: z.string().regex(/^\d{1,5}\.\d{1,5}\.\d{1,5}(-[0-9A-Za-z.-]{1,32})?$/),
  publisher: z.object({ name: z.string().min(1).max(100), keyId: z.string().regex(/^[A-Za-z0-9_-]{4,64}$/) }),
  description: z.string().max(1000),
  permissions: z.object({ network: z.array(PluginHost).max(20).default([]) }).prefault({}),
  server: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('stdio'), command: z.string().min(1).max(1024), args: z.array(z.string().max(1024)).max(32).default([]) }),
    z.object({ kind: z.literal('http'), url: z.string().url().max(2048) }),
  ]),
  tools: z
    .array(z.object({ name: z.string().min(1).max(128), description: z.string().max(2000), effect: z.enum(['read', 'write']) }))
    .max(64)
    .default([]),
});
export type PluginManifest = z.infer<typeof PluginManifest>;

export const TrustedPublisher = z.object({
  keyId: z.string().regex(/^[A-Za-z0-9_-]{4,64}$/),
  name: z.string().min(1).max(100),
  /** Base64 of the key in SPKI form (Ed25519). A public key: not a secret. */
  publicKey: z.string().min(40).max(200).regex(/^[A-Za-z0-9+/]+=*$/),
});
export type TrustedPublisher = z.infer<typeof TrustedPublisher>;

export const PluginSettings = z.object({
  trustedPublishers: z.array(TrustedPublisher).max(32).default([]),
  /** Package digests (SHA-256, hex) or key ids the owner withdrew trust from. */
  revoked: z.array(z.string().min(4).max(128)).max(200).default([]),
});
export type PluginSettings = z.infer<typeof PluginSettings>;

export interface InstalledPlugin {
  name: string;
  version: string;
  publisher: { name: string; keyId: string };
  /** SHA-256 over the package's files, hex. */
  digest: string;
  state: 'installed' | 'enabled' | 'blocked' | 'revoked';
  /** Hosts the package says it needs, read from its checked files. */
  network: string[];
  /** The program or the address of its server, read from its checked files. Null while they are not the ones that were installed. */
  server: PluginManifest['server'] | null;
  /** ISO 8601. */
  installedAt: string;
}

export interface PluginInstallPreview {
  previewId: string;
  manifest?: PluginManifest;
  signature: 'valid' | 'invalid' | 'unknown-publisher' | 'missing';
  findings: SkillFinding[];
  /** Plain words when the package cannot be installed at all. */
  refused?: string;
}

export const PLUGIN_MANIFEST_FILE = 'plugin.json';
export const PLUGIN_SIGNATURE_FILE = 'plugin.sig';
