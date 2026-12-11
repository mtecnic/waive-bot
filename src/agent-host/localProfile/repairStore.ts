import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RepairCountRow } from '../../shared/insights';
import { writeFileAtomic } from '../fsRetry';

export type RepairKind = 'call' | 'promotion' | 'json-repair' | 'shape-repair';

export interface RepairStore {
  /** Counts one event for a model ("providerId/modelId"). Never throws. */
  record(model: string, kind: RepairKind): void;
  rows(): RepairCountRow[];
  /** Resolves once everything counted so far is on disk. */
  flush(): Promise<void>;
}

const FILE_VERSION = 1;
const FILE_NAME = 'repairs.json';
/** Counting is frequent and unimportant to the second: one write per burst of calls is enough. */
const WRITE_DELAY_MS = 2000;
/** Models come and go; the file must not grow for ever. The least used rows go first. */
const MAX_MODELS = 200;
const MAX_MODEL_CHARS = 200;
const MAX_FILE_BYTES = 512 * 1024;

const FIELD: Record<RepairKind, 'calls' | 'promotions' | 'jsonRepairs' | 'shapeRepairs'> = {
  call: 'calls',
  promotion: 'promotions',
  'json-repair': 'jsonRepairs',
  'shape-repair': 'shapeRepairs',
};

function count(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/** Reads a stored file defensively: anything that is not a row is left out, never trusted. */
function parseFile(text: string): RepairCountRow[] {
  if (text.length > MAX_FILE_BYTES) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return [];
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return [];
  const file = raw as Record<string, unknown>;
  if (file.version !== FILE_VERSION || !Array.isArray(file.models)) return [];
  const rows: RepairCountRow[] = [];
  for (const entry of file.models.slice(0, MAX_MODELS) as unknown[]) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const row = entry as Record<string, unknown>;
    if (typeof row.model !== 'string' || row.model === '' || row.model.length > MAX_MODEL_CHARS) continue;
    rows.push({
      model: row.model,
      calls: count(row.calls),
      promotions: count(row.promotions),
      jsonRepairs: count(row.jsonRepairs),
      shapeRepairs: count(row.shapeRepairs),
      since: typeof row.since === 'string' && row.since.length <= 40 ? row.since : '',
    });
  }
  return rows;
}

/**
 * Per-model counts of tool calls and of the ones that had to be mended, kept
 * in `<dir>/repairs.json` so the owner can see which model needs how much
 * help. This is the evidence behind "this model works well here": in the
 * earlier project the count lived in memory, nothing read it, and it was gone
 * at the next start.
 *
 * Counts and model names only: never an argument, never a reply. Counting
 * must not break or slow the work it describes, so `record` only changes
 * memory and a write follows a little later.
 */
export function createRepairStore(dir: string, now: () => Date): RepairStore {
  const file = join(dir, FILE_NAME);
  const models = new Map<string, RepairCountRow>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let dirty = false;
  let writing: Promise<void> = Promise.resolve();

  const merge = (stored: RepairCountRow[]): void => {
    for (const row of stored) {
      const live = models.get(row.model);
      if (live === undefined) models.set(row.model, row);
      else {
        live.calls += row.calls;
        live.promotions += row.promotions;
        live.jsonRepairs += row.jsonRepairs;
        live.shapeRepairs += row.shapeRepairs;
        if (row.since !== '' && (live.since === '' || row.since < live.since)) live.since = row.since;
      }
    }
  };

  // Events counted before the stored file was read are laid over it once it is.
  const loading: Promise<void> = readFile(file, 'utf8').then((text) => merge(parseFile(text)), () => undefined);

  const write = async (): Promise<void> => {
    await loading;
    if (!dirty) return;
    dirty = false;
    const kept = [...models.values()].sort((a, b) => b.calls - a.calls).slice(0, MAX_MODELS);
    const body = JSON.stringify({ version: FILE_VERSION, models: kept });
    try {
      await mkdir(dir, { recursive: true });
      // Written beside and moved into place: a host killed mid-write leaves the old counts, not half a file.
      await writeFileAtomic(file, body);
    } catch {
      // The counts are still in memory; the next write tries again.
      dirty = true;
    }
  };

  const schedule = (): void => {
    dirty = true;
    if (timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      writing = writing.then(write);
    }, WRITE_DELAY_MS);
    // Counting must never keep the host alive at shutdown; `flush` is what makes the write certain.
    timer.unref();
  };

  return {
    record(model, kind) {
      try {
        const name = model.trim().slice(0, MAX_MODEL_CHARS);
        if (name === '') return;
        let row = models.get(name);
        if (row === undefined) {
          row = { model: name, calls: 0, promotions: 0, jsonRepairs: 0, shapeRepairs: 0, since: now().toISOString() };
          models.set(name, row);
        } else if (row.since === '') row.since = now().toISOString();
        row[FIELD[kind]] += 1;
        schedule();
      } catch {
        // Never the caller's problem.
      }
    },
    rows() {
      // Before the stored file is read this is what was counted since start: honest, only incomplete for a moment.
      return [...models.values()].map((row) => ({ ...row })).sort((a, b) => b.calls - a.calls || a.model.localeCompare(b.model));
    },
    async flush() {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      writing = writing.then(write);
      await writing;
    },
  };
}
