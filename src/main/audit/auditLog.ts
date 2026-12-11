import { createHash } from 'node:crypto';
import { mkdir, open, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AuditEntry, AuditInput, AuditListReq, AuditVerifyResult } from '../../shared/audit';
import { AuditKind } from '../../shared/audit';
import { canonicalJson } from '../../shared/canonical';

export interface AuditLogOptions {
  now(): Date;
  /** Secret values currently known to the main process; any occurrence in an entry is replaced before it is written. */
  secrets(): readonly string[];
  /**
   * Told of every entry once it is on disk (a notification may follow from its kind and status). A listener
   * that throws changes nothing about the entry.
   */
  onAppended?(entry: AuditEntry): void;
}

/** `prevHash` of the first entry. */
export const AUDIT_GENESIS = '0'.repeat(64);
/** What a known secret value is replaced with. */
export const AUDIT_REDACTED = '[secret removed]';

const FILE_NAME = 'audit.jsonl';
const HEAD_NAME = 'audit.head.json';

/** Caps per field. Entries name things; they never carry bodies. */
const CAPS = {
  botId: 64,
  runId: 96,
  sessionId: 64,
  tool: 64,
  action: 64,
  status: 64,
  resource: 2048,
  detail: 4000,
  payloadHash: 128,
} as const;
type TextField = keyof typeof CAPS;
const TEXT_FIELDS = Object.keys(CAPS) as TextField[];

/** Shorter values would turn ordinary words into "[secret removed]". */
const MIN_SECRET_LENGTH = 6;
const MAX_NOTED_SECRETS = 2000;

interface Tail {
  seq: number;
  hash: string;
  /** The file ends in a partial line (a write was cut short); the next append starts on a fresh line. */
  needsNewline: boolean;
}

/**
 * The append-only record of what bots did and what was decided
 * (audit/audit.jsonl): one JSON entry per line, each carrying the hash of the
 * line before it, so a changed, removed or reordered line breaks the chain
 * from that point on. Written only by the main process, through one queue.
 *
 * Tamper-evident, not tamper-proof. The chain detects accidental damage and
 * naive edits. It cannot stop a program running as the same user from
 * rewriting the whole file with a fresh, consistent chain: the file and the
 * means to hash it are both on this PC, under this account. Nothing here
 * should be read as proof against a determined local attacker.
 *
 * Entries hold identifiers and hashes, never bodies. Every free-text field is
 * capped, and any known secret value in it is replaced by exact match before
 * the entry is hashed or written.
 */
export class AuditLog {
  private readonly file: string;
  private readonly headFile: string;
  private tail: Tail | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  /** Values the vault released or saved in this run of the app. Memory only. */
  private readonly noted = new Set<string>();

  constructor(
    private readonly dir: string,
    private readonly options: AuditLogOptions,
  ) {
    this.file = join(dir, FILE_NAME);
    this.headFile = join(dir, HEAD_NAME);
  }

  /** Tells the log a secret value exists so it can never appear in an entry. Held in memory only. */
  noteSecret(value: string): void {
    if (value.length < MIN_SECRET_LENGTH) return;
    if (this.noted.size >= MAX_NOTED_SECRETS) {
      const oldest = this.noted.values().next();
      if (oldest.done !== true) this.noted.delete(oldest.value);
    }
    this.noted.add(value);
  }

  append(input: AuditInput): Promise<AuditEntry> {
    return this.enqueue(async () => {
      const tail = await this.loadTail();
      const body = this.clean(input);
      const withoutHash = { ...body, seq: tail.seq + 1, at: this.options.now().toISOString(), prevHash: tail.hash };
      const entry: AuditEntry = { ...withoutHash, hash: hashOf(withoutHash) };
      const line = `${tail.needsNewline ? '\n' : ''}${JSON.stringify(entry)}\n`;
      await mkdir(this.dir, { recursive: true });
      const handle = await open(this.file, 'a', 0o600);
      try {
        await handle.appendFile(line, 'utf8');
        // On disk before the caller acts on it: a decision is recorded before it is returned.
        await handle.datasync().catch(() => undefined);
      } finally {
        await handle.close();
      }
      this.tail = { seq: entry.seq, hash: entry.hash, needsNewline: false };
      try {
        this.options.onAppended?.(entry);
      } catch {
        // The entry is written; whoever listens has its own problem.
      }
      // Where the log ended, kept beside it, so lines cut off the end are noticed too. Best effort:
      // a crash between the two writes leaves the note behind the log, which verifies as fine.
      await writeFile(this.headFile, `${JSON.stringify({ seq: entry.seq, hash: entry.hash })}\n`, { encoding: 'utf8', mode: 0o600 }).catch(
        () => undefined,
      );
      return entry;
    });
  }

  /** Newest first. `beforeSeq` pages backwards: only entries older than it are returned. */
  read(q: AuditListReq): Promise<AuditEntry[]> {
    return this.enqueue(async () => {
      const out: AuditEntry[] = [];
      const lines = await this.lines();
      for (let i = lines.length - 1; i >= 0 && out.length < q.limit; i--) {
        const entry = parseEntry(lines[i] ?? '');
        // A damaged line cannot be shown; `verify` is what reports it.
        if (entry === null) continue;
        if (q.beforeSeq !== undefined && entry.seq >= q.beforeSeq) continue;
        out.push(entry);
      }
      return out;
    });
  }

  /**
   * Re-computes the chain over the whole file and reports the first place it
   * breaks: the sequence number that should have been there.
   */
  verify(): Promise<AuditVerifyResult> {
    return this.enqueue(async () => {
      const lines = await this.lines();
      let expectedSeq = 1;
      let prevHash = AUDIT_GENESIS;
      for (const line of lines) {
        const entry = parseEntry(line);
        if (entry === null || entry.seq !== expectedSeq || entry.prevHash !== prevHash) return { ok: false, brokenAtSeq: expectedSeq };
        const { hash, ...withoutHash } = entry;
        if (hashOf(withoutHash) !== hash) return { ok: false, brokenAtSeq: expectedSeq };
        prevHash = hash;
        expectedSeq += 1;
      }
      const head = await this.readHead();
      const lastSeq = expectedSeq - 1;
      if (head !== null && (head.seq > lastSeq || (head.seq === lastSeq && head.hash !== prevHash))) {
        return { ok: false, brokenAtSeq: Math.min(head.seq, lastSeq + 1) };
      }
      return { ok: true };
    });
  }

  /** Keeps only the known fields, caps each and removes known secret values from all of them. */
  private clean(input: AuditInput): AuditInput {
    const secrets = this.secretValues();
    const kind = AuditKind.safeParse(input.kind);
    const out: AuditInput = { kind: kind.success ? kind.data : 'policy', status: 'unknown' };
    for (const field of TEXT_FIELDS) {
      const raw: unknown = input[field];
      if (typeof raw !== 'string') continue;
      // Redact before cutting, so a cut cannot leave half a secret that no longer matches.
      const text = redact(raw, secrets).slice(0, CAPS[field]);
      if (field === 'status') out.status = text === '' ? 'unknown' : text;
      else out[field] = text;
    }
    return out;
  }

  private secretValues(): string[] {
    const all = new Set<string>(this.noted);
    try {
      for (const value of this.options.secrets()) if (typeof value === 'string' && value.length >= MIN_SECRET_LENGTH) all.add(value);
    } catch {
      /* a failing source must not stop the record */
    }
    // Longest first, so a secret that contains another is removed whole.
    return [...all].sort((a, b) => b.length - a.length);
  }

  private async lines(): Promise<string[]> {
    let text: string;
    try {
      text = await readFile(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    const lines = text.split('\n');
    // The file ends with a newline, so the last piece is empty; any other empty line is damage and stays.
    if (lines[lines.length - 1] === '') lines.pop();
    return lines;
  }

  private async loadTail(): Promise<Tail> {
    if (this.tail !== null) return this.tail;
    let text = '';
    try {
      text = await readFile(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    const tail: Tail = { seq: 0, hash: AUDIT_GENESIS, needsNewline: text !== '' && !text.endsWith('\n') };
    // Continue from the last line that can be read. Damage before it stays where it is and `verify` reports it.
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const entry = parseEntry(lines[i] ?? '');
      if (entry !== null) {
        tail.seq = entry.seq;
        tail.hash = entry.hash;
        break;
      }
    }
    this.tail = tail;
    return tail;
  }

  private async readHead(): Promise<{ seq: number; hash: string } | null> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.headFile, 'utf8'));
      if (typeof parsed !== 'object' || parsed === null) return null;
      const { seq, hash } = parsed as { seq?: unknown; hash?: unknown };
      return typeof seq === 'number' && Number.isInteger(seq) && typeof hash === 'string' ? { seq, hash } : null;
    } catch {
      return null;
    }
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }
}

function hashOf(entryWithoutHash: Omit<AuditEntry, 'hash'>): string {
  return createHash('sha256').update(canonicalJson(entryWithoutHash), 'utf8').digest('hex');
}

function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) if (out.includes(secret)) out = out.split(secret).join(AUDIT_REDACTED);
  return out;
}

function parseEntry(line: string): AuditEntry | null {
  if (line === '') return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const { seq, at, prevHash, hash, kind, status } = record;
  if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 1) return null;
  if (typeof at !== 'string' || typeof prevHash !== 'string' || typeof hash !== 'string') return null;
  if (typeof status !== 'string' || !AuditKind.safeParse(kind).success) return null;
  for (const field of TEXT_FIELDS) {
    const value = record[field];
    if (value !== undefined && typeof value !== 'string') return null;
  }
  // Unknown keys are kept: they are part of what was hashed, so dropping one would hide an edit.
  return record as unknown as AuditEntry;
}
