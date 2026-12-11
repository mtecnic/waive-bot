import { join } from 'node:path';
import { discoverSkills } from '../../agent-host/skills/format';
import { readGatedFiles, trustKey, WORKSPACE_SKILL_DIRS } from '../../agent-host/skills/workspace';
import type { SkillInstallResult, SkillSource } from '../../shared/skills';
import type { TrustAnswer, TrustChoice, TrustedFolder, TrustPrompt } from '../../shared/trust';
import type { AuditLog } from '../audit/auditLog';
import { readFileIfExists, writeFileAtomic } from '../settingsStore';

export interface FolderTrustDeps {
  /** `<userData>/trust`: folders.json (with a `version` field). */
  dir: string;
  audit: Pick<AuditLog, 'append'>;
  now(): Date;
  log(message: string, err?: unknown): void;
  /**
   * Where a trusted folder's own skills are sent. They are not thereby
   * usable: each is copied in, checked and kept apart until the owner
   * reviews it, like a skill from anywhere else. Without this, a folder's
   * skills are simply never picked up.
   */
  skills?: { installFromFolder(folder: string, source: SkillSource, provenance?: string): Promise<SkillInstallResult> };
}

export interface FolderTrust {
  /**
   * Whether the owner trusted this folder with exactly these files. An
   * 'untrusted' or 'changed' answer also records the question, so the owner
   * is asked; the caller (the agent host) is only ever told the answer.
   */
  check(prompt: TrustPrompt): Promise<TrustAnswer>;
  /** Questions waiting for the owner. */
  pending(): TrustPrompt[];
  /** False when no such question is waiting: a decision can only answer what was asked. */
  decide(folder: string, digest: string, choice: TrustChoice): Promise<boolean>;
  list(): Promise<TrustedFolder[]>;
  revoke(folder: string): Promise<void>;
  onChanged(cb: () => void): () => void;
}

const FILE = 'folders.json';
const VERSION = 1;
const MAX_FOLDERS = 500;
const MAX_PENDING = 20;
const MAX_FILES_SHOWN = 64;

interface State {
  /** By resolved folder. */
  trusted: Map<string, { digest: string; trustedAt: string }>;
  /** Folders the owner said no to, with the content they said it about. The same content does not ask again; a change does. */
  declined: Map<string, string>;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const DIGEST = /^[0-9a-f]{64}$/;

/**
 * The record of which folders' own instructions and skills the owner
 * trusted (SEC9), held in the main process and stored outside every
 * workspace, where nothing a bot can write reaches it.
 *
 * What is gated: a workspace's AGENTS.md and the skills under its `skills`
 * or `.agents/skills` folder. Until the owner says yes for a folder, none of
 * that is read into any prompt. Trust is for a folder as the file system
 * resolves it and for a digest of exactly those files, so a change to any of
 * them asks again, while a change to anything else does not.
 *
 * Nothing else is loaded from a folder at all in this version: no project
 * file can raise a permission mode, add a rule that allows something, or
 * supply an add-on (MCP) server, because no such file is read. Trusting a
 * folder therefore never widens what a bot may do; it only lets the folder's
 * text be read as guidance.
 *
 * The digest is worked out here again, from the files, and the agent host's
 * own figure counts only if it agrees: the host asks, main decides.
 */
export function createFolderTrust(deps: FolderTrustDeps): FolderTrust {
  const listeners = new Set<() => void>();
  const pending = new Map<string, TrustPrompt>();
  let state: State | null = null;
  let queue: Promise<unknown> = Promise.resolve();

  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };

  const emit = (): void => {
    for (const cb of listeners) {
      try {
        cb();
      } catch (err) {
        deps.log('trust: a listener failed', err);
      }
    }
  };

  const audit = (action: string, status: string, folder: string, detail?: string, botId?: string): void => {
    void deps.audit
      .append({ kind: 'trust', action, status, resource: folder.slice(0, 2048), ...(detail !== undefined ? { detail } : {}), ...(botId !== undefined ? { botId: botId.slice(0, 64) } : {}) })
      .catch((err: unknown) => deps.log('trust: the activity record could not be written', err));
  };

  const load = async (): Promise<State> => {
    if (state !== null) return state;
    const loaded: State = { trusted: new Map(), declined: new Map() };
    const raw = await readFileIfExists(join(deps.dir, FILE));
    if (raw !== null) {
      try {
        const parsed: unknown = JSON.parse(raw);
        if (isRecord(parsed)) {
          for (const [folder, value] of Object.entries(isRecord(parsed['folders']) ? parsed['folders'] : {})) {
            if (isRecord(value) && typeof value['digest'] === 'string' && DIGEST.test(value['digest'])) {
              loaded.trusted.set(folder, { digest: value['digest'], trustedAt: typeof value['trustedAt'] === 'string' ? value['trustedAt'].slice(0, 64) : '' });
            }
          }
          for (const [folder, value] of Object.entries(isRecord(parsed['declined']) ? parsed['declined'] : {})) {
            if (typeof value === 'string' && DIGEST.test(value)) loaded.declined.set(folder, value);
          }
        }
      } catch (err) {
        // An unreadable record trusts nothing.
        deps.log('trust: the record of trusted folders could not be read', err);
      }
    }
    state = loaded;
    return loaded;
  };

  const save = async (): Promise<void> => {
    const current = await load();
    const folders: Record<string, { digest: string; trustedAt: string }> = {};
    for (const key of [...current.trusted.keys()].sort()) {
      const value = current.trusted.get(key);
      if (value !== undefined) folders[key] = value;
    }
    const declined: Record<string, string> = {};
    for (const key of [...current.declined.keys()].sort()) {
      const value = current.declined.get(key);
      if (value !== undefined) declined[key] = value;
    }
    await writeFileAtomic(join(deps.dir, FILE), `${JSON.stringify({ version: VERSION, folders, declined }, null, 2)}\n`);
  };

  /** After a yes: the folder's skills go to quarantine, to be reviewed one by one. */
  const offerSkills = async (folder: string): Promise<void> => {
    if (deps.skills === undefined) return;
    try {
      const found = await discoverSkills(WORKSPACE_SKILL_DIRS.map((dir) => join(folder, ...dir.split('/'))));
      for (const skill of found.slice(0, 50)) {
        const result = await deps.skills.installFromFolder(skill.flat ? skill.file : skill.dir, 'workspace', `From the folder ${folder}`);
        if (!result.ok) deps.log(`trust: a skill of a trusted folder was not added: ${result.message ?? ''}`);
      }
    } catch (err) {
      deps.log('trust: the skills of a trusted folder could not be added', err);
    }
  };

  return {
    check: (prompt) =>
      serial(async (): Promise<TrustAnswer> => {
        const current = await load();
        // Worked out here, from the files as they are now. What the host sent is only compared with it.
        const gated = await readGatedFiles(prompt.folder);
        if (gated === null) return 'untrusted';
        const folder = await trustKey(prompt.folder);
        const record = current.trusted.get(folder);
        if (record !== undefined && record.digest === gated.digest && gated.digest === prompt.digest && !gated.overflow) return 'trusted';
        const answer: TrustAnswer = record !== undefined ? 'changed' : 'untrusted';
        // A folder with more gated files than can be read is never trusted, and asking would promise something that cannot be kept.
        if (gated.overflow) return answer;
        if (current.declined.get(folder) === gated.digest) return answer;
        const waiting = pending.get(folder);
        if (waiting === undefined || waiting.digest !== gated.digest) {
          if (!pending.has(folder) && pending.size >= MAX_PENDING) {
            const oldest = pending.keys().next().value;
            if (oldest !== undefined) pending.delete(oldest);
          }
          pending.set(folder, { botId: prompt.botId.slice(0, 64), folder, digest: gated.digest, files: gated.files.slice(0, MAX_FILES_SHOWN).map((file) => file.path) });
          audit('ask', answer, folder, undefined, prompt.botId);
          emit();
        }
        return answer;
      }),

    pending: () => [...pending.values()],

    decide: (folder, digest, choice) =>
      serial(async () => {
        const waiting = pending.get(folder);
        // Only a question that was asked can be answered, and only for the content it was asked about.
        if (waiting === undefined || waiting.digest !== digest) return false;
        const current = await load();
        pending.delete(folder);
        if (choice === 'trust') {
          // The files are read once more: a yes is for what is there now, and if that moved since the question, the question is asked again.
          const gated = await readGatedFiles(folder);
          if (gated === null || gated.digest !== digest || gated.overflow) {
            emit();
            return false;
          }
          if (!current.trusted.has(folder) && current.trusted.size >= MAX_FOLDERS) {
            const oldest = current.trusted.keys().next().value;
            if (oldest !== undefined) current.trusted.delete(oldest);
          }
          current.trusted.set(folder, { digest, trustedAt: deps.now().toISOString() });
          current.declined.delete(folder);
          await save();
          audit('decide', 'trusted', folder, `digest ${digest.slice(0, 16)}`);
          await offerSkills(folder);
        } else {
          current.trusted.delete(folder);
          current.declined.set(folder, digest);
          await save();
          audit('decide', 'declined', folder, `digest ${digest.slice(0, 16)}`);
        }
        emit();
        return true;
      }),

    list: () =>
      serial(async () =>
        [...(await load()).trusted.entries()]
          .map(([folder, value]) => ({ folder, digest: value.digest, trustedAt: value.trustedAt }))
          .sort((a, b) => (a.folder < b.folder ? -1 : a.folder > b.folder ? 1 : 0)),
      ),

    revoke: (folder) =>
      serial(async () => {
        const current = await load();
        const had = current.trusted.delete(folder);
        // Forgetting a "no" as well, so the owner can be asked afresh.
        const declined = current.declined.delete(folder);
        pending.delete(folder);
        if (!had && !declined) return;
        await save();
        audit('revoke', 'ok', folder);
        emit();
      }),

    onChanged: (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };
}
