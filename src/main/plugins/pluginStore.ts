import { randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { OkMessage } from '../../shared/ipc';
import { McpServerConfig } from '../../shared/mcp';
import { PLUGIN_MANIFEST_FILE, PLUGIN_SIGNATURE_FILE, PluginManifest, PluginName } from '../../shared/plugins';
import type { InstalledPlugin, PluginInstallPreview } from '../../shared/plugins';
import type { Settings } from '../../shared/settings';
import type { SkillFinding } from '../../shared/skills';
import type { AuditLog } from '../audit/auditLog';
import { removeWithRetry, renameWithRetry } from '../fsRetry';
import type { RetryOps } from '../fsRetry';
import { scanSkillFolder } from '../skills/guard';
import type { SkillStore } from '../skills/skillStore';
import { confineChild, copyPackage, listPackageFiles, packageDigest, PackageError, signatureStatus } from './package';
import type { SignatureStatus } from './package';

export { packageDigest, verifyPluginSignature } from './package';

export interface PluginStoreDeps {
  /** `<userData>/plugins`: installed.json (with a `version` field) and one folder per package. */
  dir: string;
  settings(): Settings;
  /** Main is the only writer of settings: switching a package on adds its server to `mcp.servers` through this. */
  updateSettings(change: (current: Settings) => Settings): Promise<Settings>;
  /** For a package that brings skills: they are installed quarantined like any other. */
  skills: Pick<SkillStore, 'installFromFolder'>;
  audit: Pick<AuditLog, 'append'>;
  now(): Date;
  log(message: string, err?: unknown): void;
  /** What an owner should see before trusting a folder's text. Defaults to the skills guard. */
  scan?(folder: string): Promise<SkillFinding[]>;
  /** Where an add-on server's working folder is. Defaults to `<userData>/mcp-work/<serverId>`, as the sandbox policy has it. */
  workDir?(serverId: string): string;
  /**
   * Asks the agent host to stop this add-on server and resolves once its program has ended. A running program
   * keeps its folder: on Windows nothing in it can be deleted until the program has gone. Without it (tests of
   * the store alone) nothing is waited for.
   */
  stopServer?(serverId: string): Promise<void>;
  /** The file calls a removal makes and the waits between its tries; a test plays a locked folder through these. */
  fs?: Partial<RetryOps>;
}

export interface PluginStore {
  list(): Promise<InstalledPlugin[]>;
  /** Looks at a folder the owner picked: its manifest, its signature and what it asks for. Nothing is installed. */
  preview(folder: string): Promise<PluginInstallPreview>;
  /** Installs exactly the package that was previewed; a preview that is gone or whose folder changed is refused. */
  install(previewId: string): Promise<OkMessage>;
  setEnabled(name: string, on: boolean): Promise<OkMessage>;
  /**
   * Stops the package's server, waits for its program to end, then deletes its files. A package whose files are
   * still held by another program is taken off the list all the same and can no longer be started; what is left
   * of it is deleted at the next start.
   */
  remove(name: string): Promise<void>;
  /**
   * Checks every installed package again against its digest, its publisher's key and the revoked list, and
   * deletes what an earlier removal had to leave behind.
   */
  verifyAll(): Promise<void>;
  /** Plain sentences for the owner about remains that could not be deleted at this start either. Empty when all is well. */
  notices(): string[];
  /**
   * Checks one package the same way, by the id of its server (`plugin-<name>`). True when the server may start.
   * For whoever hands out the rules a server starts under: called there, a package is checked at every start.
   */
  verifyServer(serverId: string): Promise<boolean>;
  onChanged(cb: () => void): () => void;
}

/** The id of the add-on server a package runs as. */
export const PLUGIN_SERVER_PREFIX = 'plugin-';
/** A server id holds 24 characters at most, and seven of them are the prefix. */
export const PLUGIN_NAME_MAX_CHARS = 17;
const STORE_FILE = 'installed.json';
const STORE_VERSION = 1;
const MANIFEST_MAX_BYTES = 64 * 1024;
const PREVIEW_TTL_MS = 15 * 60 * 1000;
const MAX_PREVIEWS = 20;
const STAGED_FOLDER = 'package';
/** How long a removal waits for the agent host to say the package's program has ended. The host itself gives a program a few seconds and then ends it. */
const STOP_WAIT_MS = 15_000;

export function pluginServerId(name: string): string {
  return `${PLUGIN_SERVER_PREFIX}${name}`;
}

const StoredPlugin = z.object({
  // The name is used to build paths; one that is not a plain package name is not a record at all (X-39).
  name: PluginName.max(PLUGIN_NAME_MAX_CHARS),
  version: z.string().max(64),
  publisher: z.object({ name: z.string().max(100), keyId: z.string().max(64) }),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  state: z.enum(['installed', 'enabled', 'blocked', 'revoked']),
  network: z.array(z.string().max(253)).max(20),
  installedAt: z.string().max(64),
  manifest: PluginManifest,
});
type StoredPlugin = z.infer<typeof StoredPlugin>;

export const PLUGIN_TEXTS = {
  noManifest: `This folder is not an add-on package: it has no "${PLUGIN_MANIFEST_FILE}" file, or that file is not valid.`,
  nameTooLong: `The package's name is too long. A name can have ${PLUGIN_NAME_MAX_CHARS} characters at most.`,
  missing: 'This package is not signed, so there is no way to tell who made it or whether it was changed since. It cannot be installed.',
  invalid: 'The signature does not match the package: it was changed after it was signed, or it was signed with another key. It cannot be installed.',
  revoked: 'You withdrew your trust from this package or from its publisher. It cannot be installed or switched on.',
  undeclared: 'The package wants to connect to an address it did not list under the sites it needs. It cannot be installed.',
  badServer: 'The package describes its program or address in a way that cannot be used. It cannot be installed.',
  previewGone: 'That look at the package has expired. Choose the folder again.',
  changedSincePreview: 'The folder changed after you looked at it. Choose it again to see what it holds now.',
  notInstalled: 'That package is not installed.',
  changed: 'The files of this package are no longer the ones that were installed, so it was switched off. Install it again from a copy you trust.',
  full: 'No more add-on servers can be added. Remove one first.',
} as const;

function oneLine(text: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function unknownPublisherText(manifest: PluginManifest): string {
  return `This package says it is from "${oneLine(manifest.publisher.name, 100)}" (key id ${manifest.publisher.keyId}). That publisher is not on your list of trusted publishers, so the package cannot be installed. If you trust them, add their key under "Publishers you trust" first.`;
}

function isRevoked(settings: Settings, digest: string, keyId: string): boolean {
  return settings.plugins.revoked.includes(digest) || settings.plugins.revoked.includes(keyId);
}

/** Why a package may not be installed or run, or null. The order is the order an owner would want to hear it in. */
function refusalFor(signature: SignatureStatus, manifest: PluginManifest, digest: string, settings: Settings): string | null {
  if (isRevoked(settings, digest, manifest.publisher.keyId)) return PLUGIN_TEXTS.revoked;
  if (signature === 'missing') return PLUGIN_TEXTS.missing;
  if (signature === 'unknown-publisher') return unknownPublisherText(manifest);
  if (signature === 'invalid') return PLUGIN_TEXTS.invalid;
  return null;
}

/**
 * Whether the record says about a package what its own files say. The files are signed, the record is not: in a
 * backup made by hand it can name another program under a good signature.
 */
function sameAsFiles(record: StoredPlugin, manifest: PluginManifest): boolean {
  return (
    isDeepStrictEqual(record.manifest, manifest) &&
    record.name === manifest.name &&
    record.version === manifest.version &&
    isDeepStrictEqual(record.publisher, manifest.publisher) &&
    isDeepStrictEqual(record.network, manifest.permissions.network)
  );
}

/** What is wrong with how a manifest describes its server, or null. Checked before anything is installed. */
function serverProblem(manifest: PluginManifest): string | null {
  const { server } = manifest;
  if (server.kind === 'http') {
    let url: URL;
    try {
      url = new URL(server.url);
    } catch {
      return PLUGIN_TEXTS.badServer;
    }
    // A remote package may talk to the one address it names, and that address has to be among the sites it declared.
    if (!manifest.permissions.network.includes(url.host.toLowerCase())) return PLUGIN_TEXTS.undeclared;
    const entry = McpServerConfig.safeParse({ id: pluginServerId(manifest.name), label: manifest.name, transport: { kind: 'http', url: server.url } });
    return entry.success ? null : PLUGIN_TEXTS.badServer;
  }
  const { command } = server;
  if (/[\0\r\n]/.test(command)) return PLUGIN_TEXTS.badServer;
  if (/[\\/]/.test(command)) {
    // A path is a file of the package itself: never one elsewhere on the computer, and never a way out of the folder.
    if (isAbsolute(command) || /^[A-Za-z]:/.test(command) || command.split(/[\\/]/).some((part) => part === '..')) return PLUGIN_TEXTS.badServer;
  }
  return null;
}

async function readSmall(path: string, maxBytes: number): Promise<string | null> {
  try {
    const info = await stat(path);
    if (!info.isFile() || info.size > maxBytes) return null;
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

interface Looked {
  manifest: PluginManifest;
  digest: string;
  signature: SignatureStatus;
}

/** Reads a package folder: its manifest, its digest and whether its signature is good by the owner's list. */
async function look(folder: string, settings: Settings): Promise<{ ok: true; looked: Looked } | { ok: false; message: string }> {
  const text = await readSmall(join(folder, PLUGIN_MANIFEST_FILE), MANIFEST_MAX_BYTES);
  if (text === null) return { ok: false, message: PLUGIN_TEXTS.noManifest };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, message: PLUGIN_TEXTS.noManifest };
  }
  const parsed = PluginManifest.safeParse(raw);
  if (!parsed.success) return { ok: false, message: PLUGIN_TEXTS.noManifest };
  const manifest = parsed.data;
  if (manifest.name.length > PLUGIN_NAME_MAX_CHARS) return { ok: false, message: PLUGIN_TEXTS.nameTooLong };
  let digest: string;
  try {
    digest = await packageDigest(folder);
  } catch (err) {
    return { ok: false, message: err instanceof PackageError ? err.message : 'The package folder could not be read.' };
  }
  const signatureText = await readSmall(join(folder, PLUGIN_SIGNATURE_FILE), 1024);
  const signature = signatureStatus({ digest, signature: signatureText, keyId: manifest.publisher.keyId, trusted: settings.plugins.trustedPublishers });
  return { ok: true, looked: { manifest, digest, signature } };
}

/**
 * Installed add-on packages (C7, SEC10), held in the main process so that
 * nothing a bot or an add-on does can install or switch one on.
 *
 * A package is never code this app loads into itself. The earlier project
 * imported every class it found in a plugins folder and ran it with all of
 * the app's own rights (X-25). Here a package is data until the owner
 * switches it on, and then it is an add-on (MCP) server like any other: a
 * program inside the command sandbox, or an address on the internet,
 * offering tools that ask before they run.
 *
 * - Only a folder the owner picked is looked at, and only a package whose
 *   signature checks out against a publisher on the owner's own list is
 *   installed. There is no built-in publisher and no catalogue: both are
 *   places a later version can fill, and the page says so.
 * - Installing copies the files and records their digest. Nothing runs.
 * - A folder that merely appears in the plugins directory is not in the
 *   record and is never loaded.
 * - Before a package's server may start (when it is switched on, when the
 *   app starts, and through `verifyServer`), its files are digested again.
 *   One changed byte switches it off until it is installed again.
 * - What runs, what the page shows and what the owner is asked about are read
 *   from those checked files each time. The record only says what was
 *   installed; one that says something else than the files blocks the package.
 * - Every path made from a package's name is confined to its parent
 *   folder (X-39).
 */
export function createPluginStore(deps: PluginStoreDeps): PluginStore {
  const listeners = new Set<() => void>();
  const previews = new Map<string, { folder: string; digest: string; at: number }>();
  const scan = deps.scan ?? scanSkillFolder;
  const workDir = deps.workDir ?? ((serverId: string): string => join(dirname(resolve(deps.dir)), 'mcp-work', serverId));
  let records: StoredPlugin[] | null = null;
  /** What the files of a package said when they were last checked and found to be the ones that were installed. */
  const fromFiles = new WeakMap<StoredPlugin, PluginManifest>();
  /** Removed packages whose files could not be deleted yet. Not on the list, not startable; deleted at the next start. */
  let pendingRemoval: string[] = [];
  let notices: string[] = [];
  let queue: Promise<unknown> = Promise.resolve();

  /** One change at a time: two clicks in a row must not interleave their reads and writes of the record. */
  const serial = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task, task);
    queue = run.catch(() => undefined);
    return run;
  };

  const changed = (): void => {
    for (const cb of listeners) {
      try {
        cb();
      } catch (err) {
        deps.log('add-on packages: a listener failed', err);
      }
    }
  };

  const audit = (action: string, status: string, name: string, detail?: string): void => {
    void deps.audit
      .append({ kind: 'plugin', action, status, resource: `plugin:${name.slice(0, 64)}`, ...(detail !== undefined ? { detail } : {}) })
      .catch((err: unknown) => deps.log('add-on packages: an audit entry could not be written', err));
  };

  const load = async (): Promise<StoredPlugin[]> => {
    if (records !== null) return records;
    const loaded: StoredPlugin[] = [];
    const text = await readSmall(join(deps.dir, STORE_FILE), 8 * 1024 * 1024);
    if (text !== null) {
      try {
        const raw = JSON.parse(text) as { version?: unknown; plugins?: unknown; pendingRemoval?: unknown };
        if (raw.version === STORE_VERSION && Array.isArray(raw.pendingRemoval)) {
          // Names build paths: only a plain package name is kept, and never one that is installed.
          for (const entry of raw.pendingRemoval.slice(0, 100)) {
            const name = PluginName.max(PLUGIN_NAME_MAX_CHARS).safeParse(entry);
            if (name.success && !pendingRemoval.includes(name.data)) pendingRemoval.push(name.data);
          }
        }
        if (raw.version === STORE_VERSION && Array.isArray(raw.plugins)) {
          for (const entry of raw.plugins) {
            const parsed = StoredPlugin.safeParse(entry);
            // A record that does not check out is dropped: its package is then simply not installed.
            if (parsed.success && !loaded.some((other) => other.name === parsed.data.name)) loaded.push(parsed.data);
          }
        }
      } catch (err) {
        deps.log('add-on packages: the list of installed packages could not be read', err);
      }
    }
    pendingRemoval = pendingRemoval.filter((name) => !loaded.some((record) => record.name === name));
    records = loaded;
    return loaded;
  };

  const save = async (): Promise<void> => {
    await mkdir(deps.dir, { recursive: true, mode: 0o700 });
    const target = join(deps.dir, STORE_FILE);
    const temp = `${target}.${randomBytes(6).toString('hex')}.tmp`;
    await writeFile(temp, JSON.stringify({ version: STORE_VERSION, plugins: records ?? [], ...(pendingRemoval.length > 0 ? { pendingRemoval } : {}) }, null, 2), { mode: 0o600 });
    await renameWithRetry(temp, target);
  };

  const view = (record: StoredPlugin): InstalledPlugin => {
    const manifest = fromFiles.get(record);
    return {
      name: record.name,
      version: record.version,
      publisher: { ...record.publisher },
      digest: record.digest,
      state: record.state,
      network: [...(manifest?.permissions.network ?? [])],
      server: manifest === undefined ? null : structuredClone(manifest.server),
      installedAt: record.installedAt,
    };
  };

  const folderOf = (name: string): string | null => confineChild(deps.dir, name);

  /** Takes the package's server out of use: the entry stays (with the owner's ticks) but is switched off. */
  const switchServerOff = async (name: string): Promise<void> => {
    const id = pluginServerId(name);
    if (!deps.settings().mcp.servers.some((server) => server.id === id && server.enabled)) return;
    await deps.updateSettings((current) => ({ ...current, mcp: { ...current.mcp, servers: current.mcp.servers.map((server) => (server.id === id ? { ...server, enabled: false } : server)) } }));
  };

  /**
   * Deletes a package's own folder and the working folder of its server. False when something in them is still
   * held after every try; what could be deleted is gone by then.
   */
  const deleteFolders = async (name: string): Promise<boolean> => {
    const id = pluginServerId(name);
    let all = true;
    for (const path of [folderOf(name), confineChild(dirname(workDir(id)), id)]) {
      if (path === null) continue;
      try {
        await removeWithRetry(path, deps.fs);
      } catch (err) {
        deps.log(`add-on package ${name}: ${path} could not be deleted`, err);
        all = false;
      }
    }
    return all;
  };

  /** Waits, for a bounded time, until the agent host says the server's program has ended. */
  const stopServer = async (name: string): Promise<void> => {
    if (deps.stopServer === undefined) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        deps.stopServer(pluginServerId(name)),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, STOP_WAIT_MS);
        }),
      ]);
    } catch (err) {
      // No agent host to ask (it is restarting, or the app is closing): its programs went with it.
      deps.log(`add-on package ${name}: the agent host did not confirm that its server stopped`, err);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  /** At a start: what an earlier removal could not delete is deleted now. The owner hears of it only if that fails again. */
  const sweepRemoved = async (): Promise<void> => {
    await load();
    if (pendingRemoval.length === 0) return;
    const still: string[] = [];
    for (const name of pendingRemoval) {
      if (await deleteFolders(name)) audit('remove', 'ok', name, 'remains deleted at start');
      else still.push(name);
    }
    pendingRemoval = still;
    notices = still.map((name) => {
      const folder = folderOf(name);
      return `The add-on package "${name}" was removed, but some of its files could not be deleted because another program is still using them. It cannot run. The app will try again the next time it starts${folder !== null ? `; you can also delete this folder yourself: ${folder}` : ''}.`;
    });
    await save();
  };

  const dropServer = async (name: string): Promise<void> => {
    const id = pluginServerId(name);
    if (!deps.settings().mcp.servers.some((server) => server.id === id)) return;
    await deps.updateSettings((current) => ({ ...current, mcp: { ...current.mcp, servers: current.mcp.servers.filter((server) => server.id !== id) } }));
  };

  /**
   * Whether an installed package is still what was installed and still
   * trusted. Its state is updated and, when it may not run, its server is
   * switched off. Blocked stays blocked: files that changed once are not
   * believed again because they changed back.
   */
  const check = async (record: StoredPlugin): Promise<{ ok: true; manifest: PluginManifest } | { ok: false; message: string }> => {
    const settings = deps.settings();
    fromFiles.delete(record);
    const before = record.state;
    const fail = async (state: 'blocked' | 'revoked', message: string): Promise<{ ok: false; message: string }> => {
      record.state = state;
      await switchServerOff(record.name);
      if (before !== state) audit('verify', state, record.name);
      return { ok: false, message };
    };
    if (isRevoked(settings, record.digest, record.publisher.keyId)) return fail('revoked', PLUGIN_TEXTS.revoked);
    if (record.state === 'blocked') return fail('blocked', PLUGIN_TEXTS.changed);
    const folder = folderOf(record.name);
    if (folder === null) return fail('blocked', PLUGIN_TEXTS.changed);
    const looked = await look(folder, settings);
    if (!looked.ok || looked.looked.digest !== record.digest) return fail('blocked', PLUGIN_TEXTS.changed);
    const { manifest, signature } = looked.looked;
    if (!sameAsFiles(record, manifest) || serverProblem(manifest) !== null) return fail('blocked', PLUGIN_TEXTS.changed);
    fromFiles.set(record, manifest);
    const refusal = refusalFor(signature, manifest, record.digest, settings);
    if (refusal !== null) {
      // The publisher was taken off the list: the package is whole, but nobody the owner trusts vouches for it
      // any more. It is switched off, not blocked: putting the publisher back is enough to use it again.
      record.state = 'installed';
      await switchServerOff(record.name);
      if (before === 'enabled') audit('verify', 'untrusted', record.name);
      return { ok: false, message: refusal };
    }
    if (record.state === 'revoked') record.state = 'installed';
    return { ok: true, manifest };
  };

  /** Whether the owner switched "Run without the container" on for this package's server. */
  const ownerRunsUncontained = (record: StoredPlugin): boolean => {
    const existing = deps.settings().mcp.servers.find((server) => server.id === pluginServerId(record.name));
    return existing !== undefined && existing.pluginName === record.name && existing.transport.kind === 'stdio' && existing.transport.runUncontained;
  };

  /** Puts a fresh copy of the package where its program runs, and returns the server entry for it. `manifest` is what `check` just read. */
  const serverEntry = async (record: StoredPlugin, manifest: PluginManifest): Promise<{ ok: true; transport: McpServerConfig['transport'] } | { ok: false; message: string }> => {
    if (manifest.server.kind === 'http') return { ok: true, transport: { kind: 'http', url: manifest.server.url, auth: 'none' } };
    const installed = folderOf(record.name);
    const work = workDir(pluginServerId(record.name));
    if (installed === null) return { ok: false, message: PLUGIN_TEXTS.changed };
    // The program runs from a copy inside its own working folder, which is the one place the sandbox lets it see
    // of the app's data. The copy is made again from the checked files at every start, so whatever the program
    // did to its own copy last time is gone.
    const staged = join(work, STAGED_FOLDER);
    const files = await listPackageFiles(installed);
    await removeWithRetry(staged, deps.fs);
    await copyPackage(files, null, staged);
    const inPackage = async (path: string): Promise<string | null> => {
      if (path === '' || path.startsWith('-') || isAbsolute(path) || path.split(/[\\/]/).some((part) => part === '..' || part === '')) return null;
      const abs = resolve(staged, ...path.split(/[\\/]/));
      try {
        return (await stat(abs)).isFile() ? abs : null;
      } catch {
        return null;
      }
    };
    let command = manifest.server.command;
    if (/[\\/]/.test(command)) {
      const own = await inPackage(command);
      if (own === null) return { ok: false, message: PLUGIN_TEXTS.badServer };
      command = own;
    }
    const args: string[] = [];
    // An argument that names a file of the package (the script to run) is given as the place the copy is.
    for (const arg of manifest.server.args) args.push((await inPackage(arg)) ?? arg);
    return {
      ok: true,
      transport: {
        kind: 'stdio',
        command,
        args,
        envAllowlist: [],
        // This computer cannot hold a program to a list of sites: with any site declared, the program gets the
        // whole network, and the owner is told so before switching it on. With none declared it gets none.
        network: manifest.permissions.network.length > 0 ? 'unrestricted' : 'off',
        // "Run without the container" is the owner's word to give, per server, and is kept when the entry is rebuilt.
        runUncontained: ownerRunsUncontained(record),
      },
    };
  };

  const enable = async (record: StoredPlugin): Promise<OkMessage> => {
    const verdict = await check(record);
    if (!verdict.ok) return { ok: false, message: verdict.message };
    const { manifest } = verdict;
    const built = await serverEntry(record, manifest);
    if (!built.ok) return { ok: false, message: built.message };
    const id = pluginServerId(record.name);
    const existing = deps.settings().mcp.servers.find((server) => server.id === id);
    if (existing === undefined && deps.settings().mcp.servers.length >= 32) return { ok: false, message: PLUGIN_TEXTS.full };
    const declared = manifest.tools.map((tool) => tool.name);
    const entry: McpServerConfig = {
      id,
      label: record.name,
      enabled: true,
      transport: built.transport,
      // The tools the owner was shown before installing. Anything else the server lists later is not offered.
      // None is marked as only reading: that is the owner's word to give, not the publisher's.
      toolAllowlist: existing !== undefined && existing.pluginName === record.name ? existing.toolAllowlist.filter((tool) => declared.includes(tool)) : declared,
      readOnlyTools: existing !== undefined && existing.pluginName === record.name ? existing.readOnlyTools.filter((tool) => declared.includes(tool)) : [],
      pluginName: record.name,
    };
    // Written only when something differs: a check at every start must not save the same settings again each time.
    if (existing === undefined || JSON.stringify(McpServerConfig.parse(existing)) !== JSON.stringify(McpServerConfig.parse(entry))) {
      await deps.updateSettings((current) => ({
        ...current,
        mcp: { ...current.mcp, servers: current.mcp.servers.some((server) => server.id === id) ? current.mcp.servers.map((server) => (server.id === id ? entry : server)) : [...current.mcp.servers, entry] },
      }));
    }
    record.state = 'enabled';
    return { ok: true };
  };

  /** Server entries that claim to be a package's but are not backed by an enabled, checked package are switched off. */
  const switchOffStrays = async (): Promise<void> => {
    const all = await load();
    const backed = new Set(all.filter((record) => record.state === 'enabled').map((record) => pluginServerId(record.name)));
    const strays = deps.settings().mcp.servers.filter((server) => server.pluginName !== undefined && server.enabled && !backed.has(server.id));
    if (strays.length === 0) return;
    const ids = new Set(strays.map((server) => server.id));
    await deps.updateSettings((current) => ({ ...current, mcp: { ...current.mcp, servers: current.mcp.servers.map((server) => (ids.has(server.id) ? { ...server, enabled: false } : server)) } }));
    for (const id of ids) audit('verify', 'stray-server-off', id);
  };

  const verifyRecord = async (record: StoredPlugin): Promise<boolean> => {
    const was = record.state;
    if (was === 'enabled') {
      // Checked, copied afresh and its server entry written again from the manifest: an entry edited by hand
      // (another program, more network) does not survive a start.
      const result = await enable(record).catch((err: unknown) => {
        deps.log(`add-on package ${record.name}: could not be checked`, err);
        return { ok: false } as OkMessage;
      });
      if (!result.ok && record.state === 'enabled') {
        // It could not be prepared to run (its program is gone from the copy, the disk is full): not run, then.
        record.state = 'blocked';
        await switchServerOff(record.name);
      }
      return result.ok;
    }
    await check(record).catch((err: unknown) => deps.log(`add-on package ${record.name}: could not be checked`, err));
    return false;
  };

  return {
    list: () =>
      serial(async () => {
        const all = await load();
        // Cheap and done at every look: trust the owner withdrew applies as soon as the page asks again.
        const settings = deps.settings();
        let touched = false;
        for (const record of all) {
          const was = record.state;
          const trustMoved = (was === 'revoked') !== isRevoked(settings, record.digest, record.publisher.keyId) || (was === 'enabled' && !settings.plugins.trustedPublishers.some((publisher) => publisher.keyId === record.publisher.keyId));
          // Nothing about a package is shown, or asked, before its files were read in this run of the app.
          const unread = was !== 'blocked' && was !== 'revoked' && !fromFiles.has(record);
          if (!trustMoved && !unread) continue;
          await check(record);
          touched ||= trustMoved || record.state !== was;
        }
        if (touched) await save();
        return all.map(view);
      }),

    async preview(folder) {
      const previewId = randomBytes(16).toString('hex');
      const settings = deps.settings();
      const looked = await look(folder, settings);
      if (!looked.ok) return { previewId, signature: 'missing', findings: [], refused: looked.message };
      const { manifest, digest, signature } = looked.looked;
      let findings: SkillFinding[];
      try {
        findings = await scan(folder);
      } catch (err) {
        deps.log('add-on packages: the folder could not be checked for hidden text', err);
        findings = [{ id: 'not-scanned', rule: 'not-scanned', severity: 'high', file: '', excerpt: 'This folder was not checked.' }];
      }
      const refused = refusalFor(signature, manifest, digest, settings) ?? serverProblem(manifest);
      if (refused === null) {
        const at = deps.now().getTime();
        for (const [id, entry] of previews) if (at - entry.at > PREVIEW_TTL_MS) previews.delete(id);
        while (previews.size >= MAX_PREVIEWS) {
          const oldest = previews.keys().next().value;
          if (oldest === undefined) break;
          previews.delete(oldest);
        }
        previews.set(previewId, { folder, digest, at });
      }
      audit('preview', refused === null ? 'ok' : 'refused', manifest.name, `signature=${signature}`);
      return { previewId, manifest, signature, findings, ...(refused !== null ? { refused } : {}) };
    },

    install: (previewId) =>
      serial(async () => {
        const preview = previews.get(previewId);
        previews.delete(previewId);
        if (preview === undefined || deps.now().getTime() - preview.at > PREVIEW_TTL_MS) return { ok: false, message: PLUGIN_TEXTS.previewGone };
        const settings = deps.settings();
        // Looked at again, now: what is installed is what is in the folder at this moment, and it must be what was shown.
        const looked = await look(preview.folder, settings);
        if (!looked.ok) return { ok: false, message: looked.message };
        const { manifest, digest, signature } = looked.looked;
        if (digest !== preview.digest) return { ok: false, message: PLUGIN_TEXTS.changedSincePreview };
        const refused = refusalFor(signature, manifest, digest, settings) ?? serverProblem(manifest);
        if (refused !== null) return { ok: false, message: refused };
        const target = folderOf(manifest.name);
        if (target === null) return { ok: false, message: PLUGIN_TEXTS.noManifest };

        const all = await load();
        const previous = all.find((record) => record.name === manifest.name);
        if (previous !== undefined) await switchServerOff(previous.name);
        const files = await listPackageFiles(preview.folder);
        await mkdir(deps.dir, { recursive: true, mode: 0o700 });
        const temp = join(deps.dir, `.incoming-${randomBytes(6).toString('hex')}`);
        try {
          await copyPackage(files, join(preview.folder, PLUGIN_SIGNATURE_FILE), temp);
          // The copy is digested too: what is recorded is what is now on disk here, not what was read a moment ago.
          if ((await packageDigest(temp)) !== digest) return { ok: false, message: PLUGIN_TEXTS.changedSincePreview };
          // An earlier version of the package may have been running until a moment ago (Windows keeps its files until then).
          if (previous !== undefined) await stopServer(previous.name);
          await removeWithRetry(target, deps.fs);
          await renameWithRetry(temp, target, deps.fs);
        } catch (err) {
          deps.log(`add-on package ${manifest.name}: could not be copied`, err);
          return { ok: false, message: err instanceof PackageError ? err.message : 'The package could not be copied. Nothing was installed.' };
        } finally {
          await rm(temp, { recursive: true, force: true }).catch(() => undefined);
        }
        const record: StoredPlugin = {
          name: manifest.name,
          version: manifest.version,
          publisher: { ...manifest.publisher },
          digest,
          // Installed is not running: nothing of the package starts until the owner switches it on.
          state: 'installed',
          network: [...manifest.permissions.network],
          installedAt: deps.now().toISOString(),
          manifest,
        };
        records = [...all.filter((other) => other.name !== manifest.name), record];
        // Installed again under a name whose old files were still waiting to be deleted: the folder is the new package's now.
        pendingRemoval = pendingRemoval.filter((name) => name !== manifest.name);
        await save();
        audit('install', 'ok', manifest.name, `version=${manifest.version} digest=${digest.slice(0, 16)} key=${manifest.publisher.keyId}`);

        // Skills a package brings go where every skill goes: into quarantine, for the owner to read first.
        let skillNote = '';
        const skillsDir = join(target, 'skills');
        const names = await readdir(skillsDir).catch(() => [] as string[]);
        let brought = 0;
        for (const name of names.slice(0, 20)) {
          const folder = confineChild(skillsDir, name);
          if (folder === null || !(await stat(folder).then((info) => info.isDirectory(), () => false))) continue;
          const result = await deps.skills.installFromFolder(folder, 'plugin', `plugin:${manifest.name}`).catch(() => ({ ok: false }));
          if (result.ok) brought += 1;
        }
        if (brought > 0) skillNote = ` It brought ${brought} skill${brought === 1 ? '' : 's'}, which wait for your review under Skills.`;
        changed();
        return { ok: true, message: `Installed. It is switched off until you switch it on.${skillNote}` };
      }),

    setEnabled: (name, on) =>
      serial(async () => {
        const all = await load();
        const record = all.find((entry) => entry.name === name);
        if (record === undefined) return { ok: false, message: PLUGIN_TEXTS.notInstalled };
        let result: OkMessage;
        if (on) {
          try {
            result = await enable(record);
          } catch (err) {
            deps.log(`add-on package ${record.name}: could not be switched on`, err);
            result = { ok: false, message: err instanceof PackageError ? err.message : 'The package could not be switched on.' };
          }
        } else {
          await switchServerOff(record.name);
          if (record.state === 'enabled') record.state = 'installed';
          result = { ok: true };
        }
        await save();
        audit(on ? 'enable' : 'disable', result.ok ? 'ok' : 'refused', record.name);
        changed();
        return result;
      }),

    remove: (name) =>
      serial(async () => {
        const all = await load();
        const record = all.find((entry) => entry.name === name);
        // Only a package in the record can be removed, and its folders are found from its checked name alone.
        if (record === undefined) return;
        // The server leaves the settings, which makes the agent host end its program; the files are only touched
        // once the host says the program has gone. On Windows a running program's folder cannot be deleted.
        await dropServer(record.name);
        await stopServer(record.name);
        const deleted = await deleteFolders(record.name);
        // Off the list either way: a package the owner removed must not stay listed, or startable, because a
        // file was busy. What is left is written down and deleted at the next start.
        records = all.filter((entry) => entry.name !== name);
        if (!deleted && !pendingRemoval.includes(record.name)) pendingRemoval = [...pendingRemoval, record.name];
        await save();
        audit('remove', deleted ? 'ok' : 'files-left', record.name);
        changed();
      }),

    verifyAll: () =>
      serial(async () => {
        await sweepRemoved();
        const all = await load();
        const before = JSON.stringify(all.map((record) => record.state));
        for (const record of all) await verifyRecord(record);
        await switchOffStrays();
        if (JSON.stringify(all.map((record) => record.state)) !== before) {
          await save();
          changed();
        }
      }),

    verifyServer: (serverId) =>
      serial(async () => {
        if (!serverId.startsWith(PLUGIN_SERVER_PREFIX)) return true;
        const all = await load();
        const record = all.find((entry) => pluginServerId(entry.name) === serverId);
        if (record === undefined || record.state !== 'enabled') {
          await switchOffStrays();
          return false;
        }
        const ok = await verifyRecord(record);
        if (!ok) {
          await save();
          changed();
        }
        return ok;
      }),

    notices: () => [...notices],

    onChanged(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };
}
