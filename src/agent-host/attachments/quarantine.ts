import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Log } from '../contracts';
import type { QuarantineOwner } from './types';
import { renameWithRetry, writeFileAtomic } from '../fsRetry';

/**
 * The quarantine folder: every file from outside, stored once under the
 * SHA-256 of its content, with a generated name, no extension and no
 * execute bit, outside every bot's workspace. Nothing in the app opens these
 * files with a program; they are read as bytes by the isolated parser and by
 * `readOriginal`, the one way the original leaves (to be sent on, or
 * released into a workspace by the owner).
 *
 * The main process writes into the same folder with the same layout (see
 * ParserSupervisor.putBytes), which is why a file is addressed by hash alone
 * between the two.
 */

const HASH = /^[0-9a-f]{64}$/;
const INDEX_FILE = 'owners.json';

/** A claim nobody will ever drop by hand ends by itself: previews and one-off reads after an hour, web pages after a day. */
const CLAIM_TTL_MS: Readonly<Record<string, number>> = { transient: 3600_000, web: 24 * 3600_000 };
/** A file with no entry at all (the main process wrote it for a one-off read) is removed once it is this old. */
const UNCLAIMED_TTL_MS = 3600_000;
const SWEEP_EVERY_MS = 15 * 60_000;

export function ownerKey(owner: QuarantineOwner): string {
  return owner.kind === 'mail' ? `mail:${owner.mailboxId}` : owner.kind;
}

/** hash -> owner key -> when the claim was made (ms since the epoch). */
type Index = Record<string, Record<string, number>>;

export interface Quarantine {
  readonly dir: string;
  put(bytes: Uint8Array, owner: QuarantineOwner): Promise<{ sha256: string; sizeBytes: number }>;
  /** Adds the claims of `parent` to a file made from it (a page picture), so both live and die together. */
  adopt(sha256: string, parent: string): Promise<void>;
  size(sha256: string): Promise<number | null>;
  readOriginal(sha256: string): Promise<Uint8Array | null>;
  ownedByMail(sha256: string): Promise<boolean>;
  /** Drops an owner's claims. Returns the hashes of the files that were deleted because nobody else held them. */
  releaseOwner(owner: QuarantineOwner): Promise<string[]>;
  /** Removes expired claims and files nobody claims. Returns the hashes deleted. */
  sweep(): Promise<string[]>;
}

export function createQuarantine(deps: { dir: string; now(): Date; log: Log }): Quarantine {
  const dir = join(deps.dir, 'quarantine');
  const indexPath = join(deps.dir, INDEX_FILE);
  let index: Index | null = null;
  let chain: Promise<unknown> = Promise.resolve();
  let lastSweep = 0;

  /** One change to the index at a time, each written before the next begins. */
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = chain.then(work, work);
    chain = next.catch(() => undefined);
    return next;
  };

  const load = async (): Promise<Index> => {
    if (index !== null) return index;
    const loaded: Index = {};
    try {
      const raw: unknown = JSON.parse(await readFile(indexPath, 'utf8'));
      if (typeof raw === 'object' && raw !== null) {
        for (const [hash, owners] of Object.entries(raw)) {
          if (!HASH.test(hash) || typeof owners !== 'object' || owners === null) continue;
          const claims: Record<string, number> = {};
          for (const [key, at] of Object.entries(owners as Record<string, unknown>)) if (typeof at === 'number' && key.length <= 200) claims[key] = at;
          if (Object.keys(claims).length > 0) loaded[hash] = claims;
        }
      }
    } catch {
      // No index yet, or an unreadable one: files then count as unclaimed and age out.
    }
    index = loaded;
    return loaded;
  };

  const save = async (current: Index): Promise<void> => {
    await mkdir(deps.dir, { recursive: true, mode: 0o700 });
    await writeFileAtomic(indexPath, JSON.stringify(current), { mode: 0o600 });
  };

  const remove = async (sha256: string): Promise<boolean> => unlink(join(dir, sha256)).then(() => true, () => false);

  const sweepNow = async (current: Index): Promise<string[]> => {
    const now = deps.now().getTime();
    lastSweep = now;
    const deleted: string[] = [];
    let changed = false;
    for (const [hash, claims] of Object.entries(current)) {
      for (const [key, at] of Object.entries(claims)) {
        const ttl = CLAIM_TTL_MS[key];
        if (ttl !== undefined && now - at > ttl) {
          delete claims[key];
          changed = true;
        }
      }
      if (Object.keys(claims).length === 0) {
        delete current[hash];
        changed = true;
        if (await remove(hash)) deleted.push(hash);
      }
    }
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      if (current[name] !== undefined) continue;
      const info = await stat(join(dir, name)).catch(() => null);
      // Half-written files and files the main process stored for a single read both end here once they are old.
      if (info !== null && info.isFile() && now - info.mtimeMs > UNCLAIMED_TTL_MS && (await remove(name)) && HASH.test(name)) deleted.push(name);
    }
    if (changed) await save(current);
    return deleted;
  };

  const maybeSweep = (): void => {
    if (deps.now().getTime() - lastSweep < SWEEP_EVERY_MS) return;
    lastSweep = deps.now().getTime();
    void serial(async () => sweepNow(await load())).catch((err: unknown) => deps.log('quarantine could not be tidied', err));
  };

  return {
    dir,
    put: (bytes, owner) =>
      serial(async () => {
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const target = join(dir, sha256);
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const exists = await stat(target).then((info) => info.isFile(), () => false);
        if (!exists) {
          // Written beside the target and moved into place, so a reader never sees half a file under a full hash.
          const temp = `${target}.${randomBytes(6).toString('hex')}.part`;
          await writeFile(temp, bytes, { mode: 0o600, flag: 'wx' });
          await renameWithRetry(temp, target);
        }
        const current = await load();
        const claims = current[sha256] ?? {};
        claims[ownerKey(owner)] = deps.now().getTime();
        current[sha256] = claims;
        await save(current);
        maybeSweep();
        return { sha256, sizeBytes: bytes.byteLength };
      }),

    adopt: (sha256, parent) =>
      serial(async () => {
        if (!HASH.test(sha256)) return;
        const current = await load();
        const from = current[parent];
        const now = deps.now().getTime();
        // A parent nobody claims (stored by the main process for one read) passes on a short-lived claim.
        current[sha256] = { ...(from !== undefined ? from : { transient: now }), ...current[sha256] };
        await save(current);
      }),

    async size(sha256): Promise<number | null> {
      if (!HASH.test(sha256)) return null;
      const info = await stat(join(dir, sha256)).catch(() => null);
      return info !== null && info.isFile() ? info.size : null;
    },

    async readOriginal(sha256): Promise<Uint8Array | null> {
      if (!HASH.test(sha256)) return null;
      const bytes = await readFile(join(dir, sha256)).catch(() => null);
      if (bytes === null) return null;
      // The name promises the content. A file that no longer matches is not handed out as if it did.
      return createHash('sha256').update(bytes).digest('hex') === sha256 ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : null;
    },

    ownedByMail: (sha256) => serial(async () => Object.keys((await load())[sha256] ?? {}).some((key) => key.startsWith('mail:'))),

    releaseOwner: (owner) =>
      serial(async () => {
        const current = await load();
        const key = ownerKey(owner);
        const deleted: string[] = [];
        let changed = false;
        for (const [hash, claims] of Object.entries(current)) {
          if (claims[key] === undefined) continue;
          delete claims[key];
          changed = true;
          if (Object.keys(claims).length > 0) continue;
          delete current[hash];
          if (await remove(hash)) deleted.push(hash);
        }
        if (changed) await save(current);
        return deleted;
      }),

    sweep: () => serial(async () => sweepNow(await load())),
  };
}
