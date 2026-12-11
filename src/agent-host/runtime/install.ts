import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, mkdir, open, readFile, rm, stat, statfs, writeFile } from 'node:fs/promises';
import { dirname, join, sep } from 'node:path';
import { z } from 'zod';
import { PARSER_LIMITS } from '../../shared/attachments';
import { openZip } from '../../parser-child/zip';
import type { ModelCatalogueEntry, RuntimeBuild } from '../../providers/local/managed/catalogue';
import { renameWithRetry, writeFileAtomic } from '../fsRetry';

/**
 * Fetching the model runner and a model (S1). Built and tested against a
 * stand-in download server only: the shipped catalogue holds no entry (no
 * real artefact's hash could be pinned from the build environment), so in
 * a shipped build nothing here is ever reached.
 *
 * The rules, each from a way a download goes wrong:
 * - A file is fetched to `<name>.part` and moved into place only after its
 *   size and SHA-256 match the catalogue. A mismatch deletes the download.
 * - A download that was cut off is continued from where it stopped; a
 *   server that ignores the request for the rest is read from the start.
 * - Never more bytes than the catalogue states are written.
 * - Only the hosts on the list are contacted, redirects included.
 */

const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const RelPath = z.string().min(1).max(1024);

const BuildSchema = z.object({
  platform: z.string().min(1).max(16),
  arch: z.string().min(1).max(16),
  backend: z.enum(['cpu', 'cuda', 'vulkan']),
  version: z.string().regex(/^[A-Za-z0-9._-]{1,48}$/),
  path: RelPath,
  sha256: Sha256,
  bytes: z.number().int().positive(),
  binary: z.string().min(1).max(256),
});

const ModelSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/),
  label: z.string().min(1).max(120),
  note: z.string().max(400),
  trainedContext: z.number().int().positive(),
  quants: z.array(z.object({ quant: z.string().regex(/^[A-Za-z0-9._-]{1,32}$/), bytes: z.number().int().positive(), minRamBytes: z.number().int().nonnegative() })).max(16),
  files: z.array(z.object({ quant: z.string().regex(/^[A-Za-z0-9._-]{1,32}$/), path: RelPath, sha256: Sha256, bytes: z.number().int().positive() })).max(16),
});

const CatalogueFile = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  builds: z.array(BuildSchema).max(64),
  models: z.array(ModelSchema).max(64),
});

export interface CatalogueSource {
  date: string;
  builds: readonly RuntimeBuild[];
  models: readonly ModelCatalogueEntry[];
}

/** A catalogue given as a file (test builds only). Null when the file is missing or not a catalogue: nothing is then offered. */
export async function readCatalogueFile(path: string): Promise<CatalogueSource | null> {
  try {
    const parsed = CatalogueFile.safeParse(JSON.parse(await readFile(path, 'utf8')));
    if (!parsed.success) return null;
    return { date: parsed.data.date, builds: parsed.data.builds.map((build) => ({ ...build, platform: build.platform as NodeJS.Platform })), models: parsed.data.models };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// What is installed
// ---------------------------------------------------------------------------

const RecordSchema = z.object({
  version: z.literal(1),
  runner: z.object({ version: z.string(), backend: z.enum(['cpu', 'cuda', 'vulkan']), sha256: Sha256, folder: z.string(), binary: z.string() }).optional(),
  models: z.array(z.object({ id: z.string(), quant: z.string(), file: z.string(), sha256: Sha256, bytes: z.number() })).default([]),
});
export type InstalledRecord = z.infer<typeof RecordSchema>;

export const RECORD_FILE = 'runtime.json';

export function emptyRecord(): InstalledRecord {
  return { version: 1, models: [] };
}

/** What the app itself installed. A missing or unreadable record means nothing is. */
export async function readRecord(dir: string): Promise<InstalledRecord> {
  try {
    const parsed = RecordSchema.safeParse(JSON.parse(await readFile(join(dir, RECORD_FILE), 'utf8')));
    return parsed.success ? parsed.data : emptyRecord();
  } catch {
    return emptyRecord();
  }
}

export async function writeRecord(dir: string, record: InstalledRecord): Promise<void> {
  await mkdir(dir, { recursive: true });
  await writeFileAtomic(join(dir, RECORD_FILE), JSON.stringify(record, null, 2));
}

/** Absolute path of something the record names. Paths in the record are relative to the runtime folder and must stay inside it. */
export function insideDir(dir: string, relative: string): string | null {
  if (relative === '' || relative.includes('\0') || /^[A-Za-z]:/.test(relative) || relative.startsWith('/') || relative.startsWith('\\')) return null;
  const parts = relative.split(/[\\/]/);
  if (parts.some((part) => part === '..' || part === '')) return null;
  return join(dir, ...parts);
}

// ---------------------------------------------------------------------------
// Download
// ---------------------------------------------------------------------------

export type DownloadFailure = 'refused-address' | 'network' | 'http' | 'mismatch' | 'too-large' | 'aborted' | 'no-space';

export type DownloadResult = { ok: true; resumedFrom: number } | { ok: false; reason: DownloadFailure };

export interface DownloadInput {
  url: string;
  /** Final place of the file. The download is written beside it as `<dest>.part`. */
  dest: string;
  bytes: number;
  sha256: string;
  /** May this address be contacted? Asked for the first address and for every redirect. */
  allowed(url: URL): boolean;
  fetch: typeof fetch;
  signal: AbortSignal;
  onProgress(receivedBytes: number): void;
}

const MAX_REDIRECTS = 5;
/** Free space wanted beyond the file itself, so a full disk is refused before it happens. */
const SPACE_MARGIN_BYTES = 64 * 1024 * 1024;

async function sizeOf(path: string): Promise<number> {
  try {
    const info = await stat(path);
    return info.isFile() ? info.size : 0;
  } catch {
    return 0;
  }
}

export function sha256OfFile(path: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(path, signal !== undefined ? { signal } : {});
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/** One request, following redirects by hand so that each new address is checked against the list before it is contacted. */
async function fetchAllowed(input: DownloadInput, from: number): Promise<Response | DownloadFailure> {
  let url: URL;
  try {
    url = new URL(input.url);
  } catch {
    return 'refused-address';
  }
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (!input.allowed(url)) return 'refused-address';
    let response: Response;
    try {
      response = await input.fetch(url, {
        method: 'GET',
        redirect: 'manual',
        signal: input.signal,
        headers: from > 0 ? { range: `bytes=${String(from)}-` } : {},
      });
    } catch {
      return input.signal.aborted ? 'aborted' : 'network';
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => undefined);
      if (location === null) return 'http';
      try {
        url = new URL(location, url);
      } catch {
        return 'refused-address';
      }
      continue;
    }
    return response;
  }
  return 'http';
}

/**
 * Fetches one file into place. Resolves with the reason on any failure and
 * never rejects. A partial file is kept after a network fault or a cancel
 * (the next try continues it) and deleted when it is wrong.
 */
export async function downloadVerified(input: DownloadInput): Promise<DownloadResult> {
  const part = `${input.dest}.part`;
  await mkdir(dirname(input.dest), { recursive: true });

  let have = await sizeOf(part);
  // A partial file as large as the whole, or larger, cannot be continued: it is checked as it is below, or thrown away.
  if (have > input.bytes) {
    await rm(part, { force: true });
    have = 0;
  }
  const resumedFrom = have;

  if (have < input.bytes) {
    try {
      const space = await statfs(dirname(input.dest));
      if (space.bavail * space.bsize < input.bytes - have + SPACE_MARGIN_BYTES) return { ok: false, reason: 'no-space' };
    } catch {
      // A file system that cannot say how full it is does not stop the download; a full disk then fails the write.
    }

    let response = await fetchAllowed(input, have);
    if (typeof response === 'string') return { ok: false, reason: response };
    if (have > 0 && response.status === 416) {
      // The server has nothing from that point on: what is on disk is not a prefix of its file.
      await response.body?.cancel().catch(() => undefined);
      await rm(part, { force: true });
      have = 0;
      response = await fetchAllowed(input, 0);
      if (typeof response === 'string') return { ok: false, reason: response };
    }
    const continues = have > 0 && response.status === 206 && rangeStart(response.headers.get('content-range')) === have;
    if (!continues) {
      if (response.status !== 200 && !(have === 0 && response.status === 206)) {
        await response.body?.cancel().catch(() => undefined);
        return { ok: false, reason: 'http' };
      }
      // The whole file is coming, whatever was asked: start over.
      have = 0;
    }
    if (response.body === null) return { ok: false, reason: 'network' };

    const file = await open(part, have > 0 ? 'a' : 'w');
    let received = have;
    let failure: DownloadFailure | undefined;
    const reader = response.body.getReader();
    try {
      input.onProgress(received);
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.byteLength;
        if (received > input.bytes) {
          failure = 'too-large';
          break;
        }
        await file.write(value);
        input.onProgress(received);
      }
    } catch {
      failure = input.signal.aborted ? 'aborted' : 'network';
    } finally {
      await reader.cancel().catch(() => undefined);
      await file.close().catch(() => undefined);
    }
    if (failure === 'too-large') {
      await rm(part, { force: true });
      return { ok: false, reason: failure };
    }
    if (failure !== undefined) return { ok: false, reason: failure };
    if (received < input.bytes) return { ok: false, reason: input.signal.aborted ? 'aborted' : 'network' };
  }

  // Nothing is moved into place before the whole file has been read back and its hash compared.
  let digest: string;
  try {
    digest = await sha256OfFile(part, input.signal);
  } catch {
    return { ok: false, reason: input.signal.aborted ? 'aborted' : 'network' };
  }
  if ((await sizeOf(part)) !== input.bytes || digest !== input.sha256.toLowerCase()) {
    await rm(part, { force: true });
    return { ok: false, reason: 'mismatch' };
  }
  await rm(input.dest, { force: true });
  await renameWithRetry(part, input.dest);
  return { ok: true, resumedFrom };
}

function rangeStart(header: string | null): number | undefined {
  const match = header === null ? null : /^bytes (\d+)-/.exec(header.trim());
  return match === null ? undefined : Number(match[1]);
}

/** One plain sentence per failure, with what to do next. Never a status code. */
export function downloadFailureText(reason: DownloadFailure, what: 'runner' | 'model'): string {
  const thing = what === 'runner' ? 'model runner' : 'model';
  switch (reason) {
    case 'mismatch':
      return `The ${thing} that was downloaded is not the file that was expected, so it was deleted and nothing was installed. Try again; if it happens again, do not use this download.`;
    case 'too-large':
      return `The ${thing} download was larger than expected, so it was stopped and deleted. Nothing was installed.`;
    case 'refused-address':
      return `The ${thing} download pointed to an address that is not on the list of download sites, so it was not fetched.`;
    case 'no-space':
      return `There is not enough free space on this computer for the ${thing}. Free some space, then try again.`;
    case 'aborted':
      return 'The download was stopped. Start it again to continue from where it stopped.';
    case 'http':
      return `The download site did not have the ${thing}. Try again later.`;
    case 'network':
      return `The ${thing} download was interrupted. Check the internet connection, then try again; it continues from where it stopped.`;
  }
}

// ---------------------------------------------------------------------------
// Unpacking the runner
// ---------------------------------------------------------------------------

/** A runner archive is read into memory to be unpacked; one larger than this is refused. */
export const RUNNER_ARCHIVE_MAX_BYTES = 1024 * 1024 * 1024;
const RUNNER_UNPACKED_MAX_BYTES = 4 * 1024 * 1024 * 1024 - 1;
const RUNNER_MAX_ENTRIES = 5000;

export type UnpackResult = { ok: true } | { ok: false; message: string };

/**
 * Unpacks a verified runner archive (ZIP) into `folder`, which is created
 * fresh. Entry names are the archive's and are not trusted even though the
 * archive's hash matched: a name that would land outside the folder
 * refuses the whole archive.
 *
 * Limits, stated: ZIP only (no tar), no zip64, and a symbolic link stored
 * in the archive is written as an ordinary file. Tested with archives made
 * by the test; never with a published llama.cpp build.
 */
export async function unpackRunner(archivePath: string, folder: string, binary: string): Promise<UnpackResult> {
  const refuse = (message: string): UnpackResult => ({ ok: false, message });
  const broken = 'The model runner download could not be unpacked, so nothing was installed.';
  try {
    if ((await sizeOf(archivePath)) > RUNNER_ARCHIVE_MAX_BYTES) return refuse('The model runner download is larger than this version can unpack.');
    const bytes = await readFile(archivePath);
    const zip = openZip(bytes, {
      limits: { ...PARSER_LIMITS, maxZipEntries: RUNNER_MAX_ENTRIES, maxInflatedBytes: RUNNER_UNPACKED_MAX_BYTES },
      check: () => undefined,
    });
    const files = zip.entries.filter((entry) => !entry.name.endsWith('/'));
    const targets = new Map<string, string>();
    for (const entry of files) {
      const target = insideDir(folder, entry.name);
      if (target === null || !target.startsWith(folder + sep)) return refuse(broken);
      targets.set(entry.name, target);
    }
    const program = insideDir(folder, binary);
    if (program === null || !files.some((entry) => targets.get(entry.name) === program)) return refuse(broken);

    await rm(folder, { recursive: true, force: true });
    await mkdir(folder, { recursive: true });
    for (const entry of files) {
      const target = targets.get(entry.name);
      if (target === undefined) continue;
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, zip.read(entry, RUNNER_UNPACKED_MAX_BYTES));
      // The reader does not hand on the archive's permission bits; everything in a runner build is a program or a library.
      await chmod(target, 0o755).catch(() => undefined);
    }
    return { ok: true };
  } catch {
    await rm(folder, { recursive: true, force: true }).catch(() => undefined);
    return refuse(broken);
  }
}
