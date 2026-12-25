import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { McpServerConfig } from '../../shared/mcp';
import { PLUGIN_MANIFEST_FILE, PluginManifest, PluginName } from '../../shared/plugins';
import { pluginServerId } from '../plugins/pluginStore';

/** More than any manifest needs. */
const MAX_MANIFEST_BYTES = 256 * 1024;

/**
 * The add-on packages in an opened backup, each with what its own files say it runs. The list beside them says it
 * too, but only the files are signed, and only they are what is started (plugins/pluginStore.ts). Null for a package
 * whose files do not say it: the app blocks that one.
 */
export async function packagesIn(fresh: string): Promise<Map<string, PluginManifest | null>> {
  const found = new Map<string, PluginManifest | null>();
  let list: unknown;
  try {
    list = (JSON.parse(await readFile(join(fresh, 'plugins', 'installed.json'), 'utf8')) as { plugins?: unknown } | null)?.plugins;
  } catch {
    return found;
  }
  for (const entry of Array.isArray(list) ? (list as unknown[]) : []) {
    const name = PluginName.safeParse((entry as { name?: unknown } | null)?.name);
    if (name.success && !found.has(name.data)) found.set(name.data, await manifestOf(join(fresh, 'plugins', name.data), name.data));
  }
  return found;
}

async function manifestOf(folder: string, name: string): Promise<PluginManifest | null> {
  const file = join(folder, PLUGIN_MANIFEST_FILE);
  try {
    if ((await stat(file)).size > MAX_MANIFEST_BYTES) return null;
    const manifest = PluginManifest.parse(JSON.parse(await readFile(file, 'utf8')));
    return manifest.name === name ? manifest : null;
  } catch {
    return null;
  }
}

/** Whether the entry of an add-on server is the one the app itself writes for a package that is there. `packages`: the names of those. */
export function isOfPackage(server: Pick<McpServerConfig, 'id' | 'pluginName'>, packages: ReadonlySet<string>): boolean {
  return server.pluginName !== undefined && packages.has(server.pluginName) && server.id === pluginServerId(server.pluginName);
}
