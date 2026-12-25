import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import { z } from 'zod';
import { readFileIfExists, writeFileAtomic } from '../settingsStore';
import type { Cipher } from '../vault';
import { restoredEntries } from './table';

/**
 * The note that says "at the next start, put this prepared restore in place".
 *
 * It is the most dangerous file the app reads: whoever could write it could
 * replace the owner's settings, permissions and secrets with their own. It
 * lies in the app's data folder, which bots are kept out of, but that is not
 * relied on alone. The note carries a code (HMAC-SHA256) made with a random
 * key, and the key is locked by the system's secure storage, which only this
 * app, run by this person, can use. The code covers the digest of everything
 * that would be put in place, so neither the note nor what it names can be
 * swapped for something else. It is good for one day, and what it can have
 * replaced are only entries the table (table.ts) says a restore may move. It
 * also names the new folders the bots' files go into, outside the data folder,
 * and is written before the first of them is there: those are only ever moved
 * out of the way (aside.ts).
 *
 * On a PC without secure storage there is nothing to make the code with. The
 * restore then asks once more, in a window of the system, before it does
 * anything (swap.ts).
 */

export const MARKER_FILE = 'restore.json';
export const RESTORE_DIR = 'restore';
/** How long a prepared restore may wait for the restart that carries it out. */
const MAX_AGE_MS = 24 * 3600_000;
/** A clock may be put right by a little between two starts. */
const MAX_AHEAD_MS = 10 * 60_000;

const Hex64 = z.string().regex(/^[0-9a-f]{64}$/);

export const RestorePlan = z
  .object({
    v: z.literal(1),
    /** The folder in `restore/` everything was unpacked into. */
    id: z.string().regex(/^[0-9a-f]{16}$/),
    /** The folder what is here now is kept in. */
    before: z.string().regex(/^before-restore-\d{8}-\d{6}(?:-\d{1,3})?$/),
    /** When the backup was made, and when the restore was prepared. */
    madeAt: z.iso.datetime(),
    preparedAt: z.iso.datetime(),
    /** 'placing': the running app is still putting files into the new folders, and nothing else is ready. 'back': it did not work out. From both, everything goes back to where it was. */
    direction: z.enum(['placing', 'forward', 'back']),
    /** Per entry, the digest of what takes its place, or null when nothing does. */
    entries: z.array(z.object({ name: z.string().max(64), digest: Hex64.nullable() }).strict()).min(1).max(100),
    /** Which entries this PC had. Written before the first one is moved, so its presence says the moving has begun. */
    had: z.array(z.string().max(64)).max(100).optional(),
    /** The new folders for bots, by their whole path. */
    folders: z.array(z.string().min(1).max(4096)).max(500).optional(),
  })
  .strict()
  .superRefine((plan, ctx) => {
    const allowed = new Map(restoredEntries().map((entry) => [entry.name, entry.onRestore]));
    const names = new Set<string>();
    for (const { name, digest } of plan.entries) {
      const kind = allowed.get(name);
      if (names.has(name) || kind === undefined || (kind === 'clear' && digest !== null)) ctx.addIssue({ code: 'custom', message: 'not an entry a restore may move' });
      names.add(name);
    }
    if (plan.folders?.some((folder) => !isAbsolute(folder) || normalize(folder) !== folder || dirname(dirname(folder)) === dirname(folder)) === true) ctx.addIssue({ code: 'custom', message: 'not a folder of a bot' });
    if (plan.had?.some((name) => !names.has(name)) === true) ctx.addIssue({ code: 'custom', message: 'not an entry of this restore' });
  });
export type RestorePlan = z.infer<typeof RestorePlan>;

const MarkerFile = z.object({ plan: z.string().max(4 * 1024 * 1024), key: z.string().max(4096).nullable(), mac: Hex64.nullable() }).strict();

/** What stands before the key inside the locked text. A saved password or token can never be taken for one of these keys. */
const KEY_LINE = 'waivebot: key of a restore that was started in the window';
const sumOf = (key: string): string => createHash('sha256').update(`${KEY_LINE}\n${key}`).digest('hex');
const lockedText = (key: string): string => `${KEY_LINE}\n${key}\n${sumOf(key)}`;

function keyFrom(text: string): Buffer | null {
  const [line, key, sum, ...more] = text.split('\n');
  if (line !== KEY_LINE || key === undefined || !/^[0-9a-f]{64}$/.test(key) || sum !== sumOf(key) || more.length > 0) return null;
  return Buffer.from(key, 'hex');
}

const macOf = (key: Buffer, plan: string): Buffer => createHmac('sha256', key).update('waivebot restore 1\n').update(plan).digest();

/** Writes the note, replacing one that is there in one step. */
export async function writeMarker(dir: string, plan: RestorePlan, cipher: Cipher): Promise<void> {
  const text = JSON.stringify(RestorePlan.parse(plan));
  let locked: string | null = null;
  let mac: string | null = null;
  if (await cipher.isAvailable()) {
    const key = randomBytes(32);
    locked = (await cipher.encrypt(lockedText(key.toString('hex')))).toString('base64');
    mac = macOf(key, text).toString('hex');
    key.fill(0);
  }
  await writeFileAtomic(join(dir, MARKER_FILE), `${JSON.stringify({ plan: text, key: locked, mac })}\n`);
}

export type MarkerRead =
  | { kind: 'none' }
  /** `proven`: the code was right. Otherwise this PC cannot tell, and the owner is asked. */
  | { kind: 'plan'; plan: RestorePlan; proven: boolean }
  /** `claims`: what it says about itself. Not proven, so where things are by it is only ever told to the owner, never acted on. */
  | { kind: 'refused'; claims?: RestorePlan };

function parsedOr(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export async function readMarker(dir: string, cipher: Cipher): Promise<MarkerRead> {
  let raw: string | null;
  try {
    raw = await readFileIfExists(join(dir, MARKER_FILE));
  } catch {
    return { kind: 'refused' };
  }
  if (raw === null) return { kind: 'none' };
  let claims: RestorePlan | undefined;
  const refused = (): MarkerRead => ({ kind: 'refused', ...(claims !== undefined ? { claims } : {}) });
  try {
    const file = MarkerFile.parse(JSON.parse(raw));
    claims = RestorePlan.safeParse(parsedOr(file.plan)).data;
    // Where there is secure storage, a note without a right code is no note, whatever it says about itself.
    const proven = await cipher.isAvailable();
    if (proven) {
      if (file.key === null || file.mac === null) return refused();
      const key = keyFrom((await cipher.decrypt(Buffer.from(file.key, 'base64'))).value);
      if (key === null || !timingSafeEqual(macOf(key, file.plan), Buffer.from(file.mac, 'hex'))) return refused();
    }
    return { kind: 'plan', plan: RestorePlan.parse(JSON.parse(file.plan)), proven };
  } catch {
    return refused();
  }
}

/** Whether a restore that has not begun yet was prepared lately enough to be carried out. */
export function isFresh(plan: RestorePlan, now: Date): boolean {
  const age = now.getTime() - Date.parse(plan.preparedAt);
  return age <= MAX_AGE_MS && age >= -MAX_AHEAD_MS;
}
