import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, lstat, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, win32 } from 'node:path';
import type { BotDefinition } from '../../shared/bots';
import { TelegramToken } from '../../shared/gateway';
import { ID_PATTERN } from '../../shared/ids';
import { importableSecretName } from '../../shared/importer';
import type { ImportApplyReq, ImportPreview, ImportResult, ImportSource, ImportSourceKind, ImportChooseResult } from '../../shared/importer';
import type { ExportBotResult } from '../../shared/ipc';
import { MEMORY_LIMITS } from '../../shared/memory';
import { providerFromPreset, uniqueProviderId } from '../../shared/presets';
import type { Settings } from '../../shared/settings';
import type { AuditLog } from '../audit/auditLog';
import type { SkillStore } from '../skills/skillStore';
import { IMPORT_MAX_READ_BYTES, readEnvValue, scanFolder, SECRET_HOMES, skillDigest, skillFiles } from './layout';
import type { HeldItem } from './layout';
import { findWslSetups } from './wsl';
import type { WslSetup } from './wsl';
import { renameWithRetry, writeFileAtomic } from '../fsRetry';
import { defaultBotFolder } from '../policy/defaultFolder';

export interface ImporterDeps {
  /** The owner's home folder, where the other apps keep their setups. */
  homeDir: string;
  /** Test builds only: folders that stand in for the other apps' homes. */
  homes?: { hermes?: string; openclaw?: string };
  /** `<userData>/importer`: records/<time>.json of what each import brought over (names only, never values). */
  dir: string;
  settings(): Settings;
  /** Main is the only writer of settings. */
  updateSettings(change: (current: Settings) => Settings): Promise<Settings>;
  /** Where an imported secret goes: straight to the vault. No value is returned, logged or written to settings. */
  secrets: {
    available(): Promise<boolean>;
    setProviderKey(providerId: string, value: string): Promise<void>;
    setTelegramToken(value: string): Promise<void>;
  };
  /** An imported skill is installed quarantined, like any other. */
  skills: Pick<SkillStore, 'installFromFolder'>;
  /** Memory files are written by the agent host, the single writer of memory. */
  memory: {
    write(scope: string, path: string, content: string): Promise<void>;
    exportTo(scope: string, folder: string): Promise<void>;
  };
  audit: Pick<AuditLog, 'append'>;
  now(): Date;
  log(message: string, err?: unknown): void;
  /**
   * The owner's Documents folder, under which a bot without a folder of its own works
   * (`<Documents>/waivebot/<botId>`, the same rule as the sandbox policy). Left out, main's own answer is used.
   */
  documentsDir?(): string;
  /** Read for `HERMES_HOME` and `LOCALAPPDATA` only. Defaults to this process's. */
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Looks for setups inside Linux installations on this PC (WSL). Tests replace it; left out, the real search runs (Windows only). */
  findWslSetups?(): Promise<WslSetup[]>;
}

export interface Importer {
  detect(): Promise<ImportSource[]>;
  /**
   * Reads the folder and says what could be brought over. Nothing is changed. Null when there is no such folder.
   * `sourceId` names one of the extra places `detect` found (a setup inside WSL); without it the usual folder is read.
   */
  preview(kind: ImportSourceKind, sourceId?: string): Promise<ImportPreview | null>;
  /**
   * The same for a folder the owner chose in the system's folder window (main shows it; the page never names a
   * path). The folder may be anywhere the owner can open, a Linux installation's files under `\\wsl.localhost`
   * included. It is only ever read.
   */
  previewFolder(kind: ImportSourceKind, folder: string): Promise<ImportChooseResult>;
  apply(req: ImportApplyReq): Promise<ImportResult>;
  /** Writes a bot's definition, memory and skills to a folder the owner picked. No secret is written. */
  exportBot(botId: string, folder: string): Promise<ExportBotResult>;
}

const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** Version of the files under `importer/records/`. */
export const IMPORT_RECORD_VERSION = 1;
/** A daily note may be this long in memory (the memory store's own limit for a day's log). */
const DAILY_CAP_CHARS = 200_000;
const PROMPT_CAP_CHARS = 20_000;
const HELD_PREVIEWS = 4;
const EXPORT_MAX_FILE_BYTES = 1024 * 1024;

const SOURCE_NAMES: Record<ImportSourceKind, string> = { hermes: 'Hermes', openclaw: 'OpenClaw' };

interface HeldPreview {
  id: string;
  kind: ImportSourceKind;
  path: string;
  items: HeldItem[];
}

/** A bot id made from a name: lower-case letters, digits and hyphens, and not one already in use. */
export function importedBotId(name: string, taken: readonly string[]): string {
  const base =
    name
      .normalize('NFD')
      .replace(/\p{M}+/gu, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'bot';
  // 'shared' names the memory every bot reads; a bot with that id would be given the shared memory as its own.
  const reserved = new Set([...taken, 'shared']);
  if (!reserved.has(base) && ID_PATTERN.test(base)) return base;
  for (let n = 2; ; n += 1) {
    const candidate = `${base.slice(0, 36)}-${n}`;
    if (!reserved.has(candidate) && ID_PATTERN.test(candidate)) return candidate;
  }
}

/** A folder next to nothing: `base`, or `base-2`, `base-3`… when that name is taken. Never an existing one. */
async function freshFolder(parent: string, base: string): Promise<string> {
  for (let n = 1; n < 1000; n += 1) {
    const candidate = join(parent, n === 1 ? base : `${base}-${n}`);
    try {
      await lstat(candidate);
    } catch {
      return candidate;
    }
  }
  throw new Error('no free folder name');
}

/**
 * Brings a setup over from Hermes or OpenClaw (S7, O7), and writes a bot
 * out in the same layout.
 *
 * It lives in the main process because an imported key has to go straight
 * into the vault: it never passes through the agent host, the page, a log,
 * the audit line or the record of the import.
 *
 * - `detect` only checks whether the folders exist. Nothing is read until
 *   the owner asks for a preview.
 * - `preview` reads the folder and lists what is in it (layout.ts). The
 *   layouts are an unverified reading of the other apps' documentation;
 *   see the note at the top of layout.ts.
 * - `apply` brings over only what the owner ticked in that very preview.
 *   A file that changed since the preview is not brought over unseen. The
 *   persona becomes a new bot's instructions; the new bot is given no tools,
 *   no internet and no secrets, because nothing that was imported may grant
 *   anything. Skills go to quarantine. Secrets need their own tick and a
 *   name on the short list, and a provider that is already set up here
 *   keeps its key.
 * - The source folder is only ever read.
 */
/** A name from another program's folder as one harmless line. */
function oneLine(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80);
}

export function createImporter(deps: ImporterDeps): Importer {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const held = new Map<string, HeldPreview>();
  /** The extra places the last `detect` found, by the id the page was given for each. */
  const extra = new Map<string, { kind: ImportSourceKind; path: string }>();

  const hold = (kind: ImportSourceKind, path: string, items: HeldItem[]): ImportPreview => {
    const id = randomUUID();
    held.set(id, { id, kind, path, items });
    // Only the last few previews are kept: an old one cannot be applied long after it was looked at.
    for (const old of [...held.keys()].slice(0, Math.max(0, held.size - HELD_PREVIEWS))) held.delete(old);
    return { kind, path, previewId: id, items: items.map((entry) => entry.item) };
  };

  const homeOf = (kind: ImportSourceKind): string | null => {
    // A test build names both folders; nothing on the real machine is looked at then.
    if (deps.homes !== undefined) return deps.homes[kind] ?? null;
    if (kind === 'openclaw') return join(deps.homeDir, '.openclaw');
    const fromEnv = env['HERMES_HOME'];
    if (fromEnv !== undefined && fromEnv.trim() !== '' && isAbsolute(fromEnv.trim())) return fromEnv.trim();
    if (platform === 'win32') {
      const local = env['LOCALAPPDATA'];
      return local !== undefined && local !== '' ? join(local, 'hermes') : join(deps.homeDir, 'AppData', 'Local', 'hermes');
    }
    return join(deps.homeDir, '.hermes');
  };

  const isFolder = async (path: string): Promise<boolean> => {
    try {
      return (await stat(path)).isDirectory();
    } catch {
      return false;
    }
  };

  const audit = async (entry: { action: string; status: string; resource?: string; detail?: string; botId?: string }): Promise<void> => {
    try {
      await deps.audit.append({ kind: 'import', ...entry });
    } catch (err) {
      deps.log('audit write failed for an import', err);
    }
  };

  const documentsDir = async (): Promise<string> => {
    if (deps.documentsDir !== undefined) return deps.documentsDir();
    // Loaded only when needed: this module is also used where the app's own window code is not.
    const paths = await import('../paths');
    return paths.documentsDir();
  };
  // The same rule the sandbox policy applies (policy/defaultFolder.ts): under Documents, or under the home folder for
  // a bot that has no folder yet on a PC whose Documents is kept inside OneDrive.
  const workspaceOf = async (bot: Pick<BotDefinition, 'id' | 'workspaceRoot'>): Promise<string> => {
    if (bot.workspaceRoot !== undefined) return bot.workspaceRoot;
    const documents = await documentsDir();
    return defaultBotFolder(bot.id, { platform: process.platform, homeDir: deps.homeDir, documentsDir: documents, env: process.env }, existsSync) ?? join(documents, 'waivebot', bot.id);
  };

  /** Where copies of the skills that came with a bot are kept, so the bot can be written out again with them. */
  const keptSkills = (botId: string): string => join(deps.dir, 'skills', botId);

  const copySkillFolder = async (from: string, to: string): Promise<boolean> => {
    const files = await skillFiles(from);
    if (files === null) return false;
    for (const file of files) {
      const target = join(to, ...file.rel.split('/'));
      await mkdir(dirname(target), { recursive: true });
      await copyFile(file.abs, target);
    }
    return true;
  };

  /** Still the file that was previewed? */
  const unchanged = async (item: HeldItem): Promise<Buffer | null> => {
    if (item.abs === undefined || item.sha256 === undefined) return null;
    try {
      const info = await lstat(item.abs);
      if (!info.isFile() || info.size > IMPORT_MAX_READ_BYTES) return null;
      const bytes = await readFile(item.abs);
      return sha256Hex(bytes) === item.sha256 ? bytes : null;
    } catch {
      return null;
    }
  };

  const importSecret = async (item: HeldItem): Promise<string | null> => {
    const name = item.secretName;
    const home = name === undefined ? null : (SECRET_HOMES[name] ?? null);
    // Checked again here, whatever the preview said: only a name on the short list, and never a sign-in token.
    if (name === undefined || item.abs === undefined || home === null || !importableSecretName(name)) return 'It is not one of the keys that can be brought over.';
    if (home.kind === 'telegram') {
      const telegram = deps.settings().integrations.telegram;
      if (telegram.enabled || telegram.botUserId !== undefined) return 'Telegram is already set up here, so its token was left as it is.';
      const value = await readEnvValue(item.abs, name);
      if (value === null) return 'The file gives it no value.';
      if (!TelegramToken.safeParse(value).success) return 'What the file holds does not look like a Telegram bot token.';
      await deps.secrets.setTelegramToken(value);
      return null;
    }
    if (deps.settings().providers.some((provider) => provider.preset === home.preset)) return `${home.label} is already set up here, so its key was left as it is.`;
    const value = await readEnvValue(item.abs, name);
    if (value === null) return 'The file gives it no value.';
    if (value.length < 8 || value.length > 512 || /\s/.test(value)) return 'What the file holds does not look like a key.';
    let providerId = '';
    await deps.updateSettings((current) => {
      const provider = providerFromPreset(home.preset, { id: uniqueProviderId(current.providers.map((entry) => entry.id), home.preset) });
      providerId = provider.id;
      return { ...current, providers: [...current.providers, provider] };
    });
    try {
      // Bound to where that provider points, exactly like a key the owner pastes.
      await deps.secrets.setProviderKey(providerId, value);
    } catch (err) {
      // No key was saved, so the entry that was made for it goes again.
      await deps.updateSettings((current) => ({ ...current, providers: current.providers.filter((entry) => entry.id !== providerId) })).catch(() => undefined);
      throw err;
    }
    return null;
  };

  return {
    async detect() {
      const out: ImportSource[] = [];
      for (const kind of ['hermes', 'openclaw'] as const) {
        const path = homeOf(kind);
        // Existence only. Nothing inside is listed, opened or read.
        out.push({ kind, path: path ?? '', found: path !== null && (await isFolder(path)) });
      }
      // Someone who ran the other app under WSL has its folder in the Linux home folder. A test build that names
      // its own folders looks nowhere on the real machine.
      extra.clear();
      const inWsl = deps.findWslSetups !== undefined ? await deps.findWslSetups().catch((): WslSetup[] => []) : deps.homes !== undefined ? [] : await findWslSetups({ platform });
      inWsl.slice(0, 20).forEach((setup, index) => {
        const id = `wsl-${index + 1}`;
        extra.set(id, { kind: setup.kind, path: setup.path });
        out.push({ kind: setup.kind, path: setup.path, found: true, id, label: `${oneLine(setup.distro)}, Linux on this PC, user ${oneLine(setup.user)}` });
      });
      return out;
    },

    async preview(kind, sourceId) {
      let path: string | null;
      if (sourceId !== undefined) {
        // Only a place this app found itself, and only as the kind it was found as.
        const place = extra.get(sourceId);
        path = place !== undefined && place.kind === kind ? place.path : null;
      } else path = homeOf(kind);
      if (path === null || !(await isFolder(path))) return null;
      const scan = await scanFolder(path, kind);
      return hold(kind, path, scan.items);
    },

    async previewFolder(kind, folder) {
      const path = folder.trim();
      if (path === '' || path.length > 4096 || !(platform === 'win32' ? win32.isAbsolute(path) : isAbsolute(path)) || !(await isFolder(path))) {
        return { ok: false, reason: 'not-a-folder', message: 'That folder could not be opened.' };
      }
      const scan = await scanFolder(path, kind);
      // A folder with nothing in it that this app knows is told apart from a setup: an empty preview would look like one.
      if (!scan.items.some((entry) => entry.item.kind !== 'left-behind')) {
        await audit({ action: 'preview', status: 'nothing-found', resource: `${kind} folder chosen by the owner` });
        return { ok: false, reason: 'nothing-found', message: `Nothing in that folder looks like a ${kind === 'hermes' ? 'Hermes' : 'OpenClaw'} setup. Choose the folder that holds its files (it is usually called ${kind === 'hermes' ? '.hermes' : '.openclaw'}).` };
      }
      return { ok: true, preview: hold(kind, path, scan.items) };
    },

    async apply(req) {
      const preview = held.get(req.previewId);
      if (preview === undefined) return { ok: false, imported: [], skipped: [], message: 'That preview is no longer open. Open the preview again and choose what to bring over.' };
      // One preview, one import.
      held.delete(req.previewId);
      const ticked = new Set(req.itemIds);
      const imported: string[] = [];
      const skipped: { id: string; why: string }[] = [];
      const chosen: HeldItem[] = [];
      for (const entry of preview.items) {
        if (!ticked.has(entry.item.id)) continue;
        if (!entry.item.importable) skipped.push({ id: entry.item.id, why: 'This is shown for your information and cannot be brought over.' });
        else if (entry.item.kind === 'secret' && !req.importSecrets) skipped.push({ id: entry.item.id, why: 'Keys are only brought over when “Also bring the keys I tick” is ticked.' });
        else chosen.push(entry);
      }
      for (const id of ticked) if (!preview.items.some((entry) => entry.item.id === id)) skipped.push({ id, why: 'This was not in the preview.' });

      const source = SOURCE_NAMES[preview.kind];
      const done = async (entry: HeldItem, botId?: string): Promise<void> => {
        imported.push(entry.item.id);
        // Names only: what kind of thing, and what it is called.
        await audit({ action: 'import-item', status: 'imported', resource: `${entry.item.kind}:${entry.item.name}`.slice(0, 2048), detail: `from=${preview.kind}`, ...(botId !== undefined ? { botId } : {}) });
      };
      const skip = (entry: HeldItem, why: string): void => void skipped.push({ id: entry.item.id, why });
      const CHANGED = 'The file changed after the preview was shown, so it was not brought over. Open the preview again.';

      // The new bot exists only when something for a bot was ticked.
      const forBot = chosen.filter((entry) => entry.item.kind === 'persona' || entry.item.kind === 'memory' || entry.item.kind === 'instructions');
      let bot: BotDefinition | undefined;
      if (forBot.length > 0) {
        let prompt = '';
        const persona = forBot.find((entry) => entry.item.kind === 'persona');
        let personaTaken = false;
        if (persona !== undefined) {
          const bytes = await unchanged(persona);
          const text = bytes?.toString('utf8').trim() ?? '';
          if (bytes === null) skip(persona, CHANGED);
          else if (text.length > PROMPT_CAP_CHARS) skip(persona, `It is longer than the ${PROMPT_CAP_CHARS.toLocaleString('en-US')} characters a bot’s instructions may hold. Shorten it, or copy the part you want into the bot by hand.`);
          else {
            prompt = text;
            personaTaken = true;
          }
        }
        try {
          let made: BotDefinition | undefined;
          await deps.updateSettings((current) => {
            // No tools, no internet, no secrets and nobody to hand work to: what was imported grants nothing.
            // The owner switches on what this bot may use, on the Bots page.
            made = {
              id: importedBotId(req.botName, current.bots.map((entry) => entry.id)),
              name: req.botName,
              prompt,
              chatOnly: false,
              tools: [],
              memoryScope: 'bot',
              extraFolders: [],
              credentials: [],
              preset: 'ask',
              network: { mode: 'off' },
              delegateTo: [],
              skills: [],
              review: 'off',
              allowRiskyCombination: false,
            };
            const added = made;
            return { ...current, bots: [...current.bots, added] };
          });
          bot = made;
        } catch (err) {
          deps.log('import: the new bot could not be saved', err);
        }
        if (bot === undefined) {
          for (const entry of forBot) if (!skipped.some((s) => s.id === entry.item.id)) skip(entry, 'The new bot could not be created, so this was not brought over.');
        } else {
          if (persona !== undefined && personaTaken) await done(persona, bot.id);
          for (const entry of forBot) {
            if (entry.item.kind === 'persona') continue;
            const bytes = await unchanged(entry);
            if (bytes === null) {
              skip(entry, CHANGED);
              continue;
            }
            const text = bytes.toString('utf8');
            try {
              if (entry.item.kind === 'memory') {
                const path = entry.memoryPath ?? '';
                const cap = path.startsWith('daily/') ? DAILY_CAP_CHARS : MEMORY_LIMITS.capChars;
                if (text.length > cap) {
                  skip(entry, `It is longer than the ${cap.toLocaleString('en-US')} characters a memory file may hold here. Shorten it, or copy the parts you want into the bot’s memory by hand.`);
                  continue;
                }
                await deps.memory.write(bot.id, path, text);
              } else {
                const workspace = await workspaceOf(bot);
                const target = join(workspace, 'AGENTS.md');
                await mkdir(workspace, { recursive: true });
                const there = await lstat(target).catch(() => null);
                if (there !== null) {
                  skip(entry, 'The new bot’s folder already holds an AGENTS.md, which was left as it is.');
                  continue;
                }
                await writeFile(target, text, { flag: 'wx' });
              }
              await done(entry, bot.id);
            } catch (err) {
              deps.log(`import: ${entry.item.kind} could not be written`, err);
              skip(entry, 'It could not be saved here.');
            }
          }
        }
      }

      for (const entry of chosen.filter((item) => item.item.kind === 'skill')) {
        if (entry.abs === undefined || (await skillDigest(entry.abs))?.sha256 !== entry.sha256) {
          skip(entry, CHANGED);
          continue;
        }
        try {
          // Quarantined, whatever the folder says about itself; nothing in it is run and no bot gets it.
          const result = await deps.skills.installFromFolder(entry.abs, 'imported', `${source} setup`);
          if (!result.ok) {
            skip(entry, result.message ?? 'The skill could not be brought over.');
            continue;
          }
          if (bot !== undefined) {
            // A copy of what came with this bot, so the bot can be written out again with it. Failing to keep one
            // does not undo the import.
            await copySkillFolder(entry.abs, join(keptSkills(bot.id), entry.item.name)).catch((err: unknown) => deps.log('import: a skill copy could not be kept', err));
          }
          await done(entry, bot?.id);
        } catch (err) {
          deps.log('import: a skill could not be installed', err);
          skip(entry, 'The skill could not be brought over.');
        }
      }

      const secrets = chosen.filter((entry) => entry.item.kind === 'secret');
      if (secrets.length > 0) {
        const safe = await deps.secrets.available().catch(() => false);
        for (const entry of secrets) {
          if (!safe) {
            skip(entry, 'The app’s safe for keys is not available on this computer right now, so no key was brought over.');
            continue;
          }
          try {
            const why = await importSecret(entry);
            if (why !== null) skip(entry, why);
            else await done(entry);
          } catch (err) {
            // The error is not logged with its text: nothing that may carry a value goes to the log.
            deps.log(`import: the key ${entry.item.name} could not be saved`, err instanceof Error ? new Error(err.name) : undefined);
            skip(entry, 'The key could not be saved in the app’s safe.');
          }
        }
      }

      // The preview is kept as the record of what came across: names and outcomes, never a value.
      try {
        const records = join(deps.dir, 'records');
        await mkdir(records, { recursive: true });
        const record = {
          version: IMPORT_RECORD_VERSION,
          at: deps.now().toISOString(),
          kind: preview.kind,
          path: preview.path,
          ...(bot !== undefined ? { botId: bot.id, botName: bot.name } : {}),
          importSecrets: req.importSecrets,
          items: preview.items.map((entry) => entry.item),
          imported,
          skipped,
        };
        const file = join(records, `${record.at.replace(/[:.]/g, '-')}-${preview.kind}-${randomUUID().slice(0, 8)}.json`);
        await writeFileAtomic(file, JSON.stringify(record, null, 2));
      } catch (err) {
        deps.log('import: the record could not be written', err);
      }

      const message =
        imported.length === 0
          ? 'Nothing was brought over.'
          : `${imported.length} ${imported.length === 1 ? 'thing was' : 'things were'} brought over from ${source}.${bot !== undefined ? ` The new bot “${bot.name}” has no tools switched on yet: choose what it may use under Bots.` : ''}`;
      return { ok: true, imported, skipped, ...(bot !== undefined ? { botId: bot.id } : {}), message } satisfies ImportResult;
    },

    async exportBot(botId, folder) {
      const bot = deps.settings().bots.find((entry) => entry.id === botId);
      if (bot === undefined) return { ok: false, message: 'That bot no longer exists.' };
      if (!isAbsolute(folder) || !(await isFolder(folder))) return { ok: false, message: 'Choose a folder to save the copy in.' };
      let target: string;
      try {
        target = await freshFolder(folder, `waivebot-${bot.id}`);
        await mkdir(target);
      } catch (err) {
        deps.log('export: the folder could not be created', err);
        return { ok: false, message: 'The copy could not be saved in that folder. Choose another one.' };
      }
      try {
        // Memory first, through the one writer of memory, into a folder of its own inside the copy.
        const scope = bot.memoryScope === 'none' ? null : bot.memoryScope === 'shared' ? 'shared' : bot.id;
        let memorySoul: string | null = null;
        if (scope !== null) {
          const staging = join(target, '.memory');
          await mkdir(staging);
          try {
            await deps.memory.exportTo(scope, staging);
          } catch (err) {
            deps.log('export: the memory could not be copied', err);
          }
          // The memory store writes one folder of its own. Its files are moved into the layout the importer reads.
          for (const inner of await readdir(staging, { withFileTypes: true })) {
            if (!inner.isDirectory()) continue;
            const from = join(staging, inner.name);
            for (const name of ['MEMORY.md', 'USER.md']) await renameWithRetry(join(from, name), join(target, name)).catch(() => undefined);
            memorySoul = await readFile(join(from, 'SOUL.md'), 'utf8').catch(() => null);
            const days = await readdir(join(from, 'daily')).catch(() => [] as string[]);
            if (days.length > 0) await mkdir(join(target, 'memory'), { recursive: true });
            for (const day of days) await renameWithRetry(join(from, 'daily', day), join(target, 'memory', day)).catch(() => undefined);
          }
          await rm(staging, { recursive: true, force: true });
        }
        const persona = bot.prompt.trim() !== '' ? bot.prompt : (memorySoul ?? '');
        if (persona.trim() !== '') await writeFile(join(target, 'SOUL.md'), persona, 'utf8');

        // The bot's own AGENTS.md, when its folder has one: an ordinary file of ordinary size, never a link.
        try {
          const agents = join(await workspaceOf(bot), 'AGENTS.md');
          const info = await lstat(agents);
          if (info.isFile() && info.size <= EXPORT_MAX_FILE_BYTES) await copyFile(agents, join(target, 'AGENTS.md'));
        } catch {
          // No such file: nothing to take along.
        }

        // The skills that came in with this bot.
        const kept = await readdir(keptSkills(bot.id), { withFileTypes: true }).catch(() => []);
        const written: string[] = [];
        for (const entry of kept) {
          if (!entry.isDirectory()) continue;
          if (await copySkillFolder(join(keptSkills(bot.id), entry.name), join(target, 'skills', entry.name))) written.push(entry.name);
        }
        const missing = bot.skills.filter((name) => !written.includes(name));
        await audit({ action: 'export-bot', status: 'ok', botId: bot.id, resource: target.slice(0, 2048) });
        return {
          ok: true,
          folder: target,
          message: `Saved a copy of “${bot.name}”: its instructions, its memory${written.length > 0 ? ` and ${written.length} ${written.length === 1 ? 'skill' : 'skills'}` : ''}. No key or password is in the copy.${missing.length > 0 ? ` ${missing.length === 1 ? 'One skill' : `${missing.length} skills`} switched on for this bot did not come in through an import, so ${missing.length === 1 ? 'it is' : 'they are'} not in the copy.` : ''}`,
        } satisfies ExportBotResult;
      } catch (err) {
        deps.log('export: the copy could not be written', err);
        await rm(target, { recursive: true, force: true }).catch(() => undefined);
        return { ok: false, message: 'The copy could not be saved. Nothing was left behind in that folder.' };
      }
    },
  };
}
