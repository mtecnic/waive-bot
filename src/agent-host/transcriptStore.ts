import { appendFile, mkdir, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DEFAULT_BOT_ID } from '../shared/bots';
import { hasImages, textOf } from '../shared/events';
import type { SessionItem, SessionSummary, SessionView } from '../shared/sessions';
import type { TranscriptRecord, TranscriptSink } from './contracts';
import type { TurnState } from './runs/turnState';
import { writeFileAtomic } from './fsRetry';

export type { TranscriptRecord, TranscriptSink } from './contracts';

/**
 * The session id becomes a file name, so anything outside this alphabet
 * (path separators, dots, NUL) is refused before it reaches the file system.
 */
export const SESSION_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

export function isValidSessionId(sessionId: unknown): sessionId is string {
  return typeof sessionId === 'string' && SESSION_ID_PATTERN.test(sessionId);
}

export class InvalidSessionIdError extends Error {
  constructor() {
    // The offending value is not echoed: it is untrusted input headed for a log.
    super('Invalid session id: expected 1-64 letters, digits, underscores or hyphens.');
    this.name = 'InvalidSessionIdError';
  }
}

/** The prefix a conversation's id starts with says what kind it is. One table, so nobody spells a prefix twice. */
export const SESSION_PREFIX = {
  discord: 'discord-',
  telegram: 'telegram-',
  slack: 'slack-',
  routine: 'routine-',
  subagent: 'sub-',
  /** A background task one bot runs for the owner or for another bot. */
  background: 'task-',
  group: 'group-',
  /** One step of a workflow run. Read by the owner, never continued from the page. */
  workflow: 'flow-',
} as const;

const GATEWAY_PLATFORMS = ['discord', 'telegram', 'slack'] as const;

/** The messaging platform a conversation happens on, or undefined when it is not a gateway conversation. */
export function sessionPlatformOf(sessionId: string): SessionSummary['platform'] {
  return GATEWAY_PLATFORMS.find((platform) => sessionId.startsWith(SESSION_PREFIX[platform]));
}

/**
 * What kind of run a session belongs to, from the prefix the host gives its
 * id: a platform's name for the gateway, "routine-" for scheduled runs,
 * "sub-" for sub-agents, "task-" for background tasks, "group-" for group
 * chats. Anything else is a chat.
 */
export function sessionKindOf(sessionId: string): SessionSummary['kind'] {
  if (sessionPlatformOf(sessionId) !== undefined) return 'gateway';
  if (sessionId.startsWith(SESSION_PREFIX.routine)) return 'scheduled';
  if (sessionId.startsWith(SESSION_PREFIX.subagent)) return 'subagent';
  if (sessionId.startsWith(SESSION_PREFIX.background)) return 'background';
  if (sessionId.startsWith(SESSION_PREFIX.group)) return 'group';
  if (sessionId.startsWith(SESSION_PREFIX.workflow)) return 'workflow';
  return 'chat';
}

/** Where a conversation belongs. Ids and a title: never content. */
export interface SessionMeta {
  groupId?: string;
  parent?: { sessionId: string; taskId?: string; title?: string };
}

const SESSION_META_VERSION = 1;
const META_MAX_BYTES = 4096;

function parseMeta(text: string): SessionMeta {
  const out: SessionMeta = {};
  if (text.length > META_MAX_BYTES) return out;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return out;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return out;
  const v = raw as Record<string, unknown>;
  if (v.version !== SESSION_META_VERSION) return out;
  if (typeof v.groupId === 'string' && /^[a-z0-9][a-z0-9-]{0,62}$/.test(v.groupId)) out.groupId = v.groupId;
  const parent = v.parent;
  if (typeof parent === 'object' && parent !== null && !Array.isArray(parent)) {
    const p = parent as Record<string, unknown>;
    if (isValidSessionId(p.sessionId)) {
      out.parent = { sessionId: p.sessionId };
      if (typeof p.taskId === 'string' && /^[a-zA-Z0-9_.:-]{1,96}$/.test(p.taskId)) out.parent.taskId = p.taskId;
      if (typeof p.title === 'string') out.parent.title = p.title.slice(0, 200);
    }
  }
  return out;
}

const KINDS = new Set(['user', 'assistant', 'tool', 'status', 'compaction', 'trim', 'turn-end', 'title']);
const TITLE_CHARS = 60;
const MARKS_MAX_BYTES = 2 * 1024 * 1024;

/** Lines written before records had ids are given one from their position, so every record can be referred to. */
function toRecord(value: unknown, line: number): TranscriptRecord | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.kind !== 'string' || !KINDS.has(v.kind) || typeof v.turnId !== 'string') return null;
  if ((v.kind === 'user' || v.kind === 'assistant') && typeof v.content !== 'string' && !Array.isArray(v.content)) return null;
  if (typeof v.id !== 'string' || v.id === '') v.id = `line-${line}`;
  if (typeof v.at !== 'string') v.at = '';
  return v as unknown as TranscriptRecord;
}

function titleOf(records: TranscriptRecord[]): string {
  let title: string | undefined;
  let firstUser: string | undefined;
  for (const record of records) {
    if (record.kind === 'title') title = record.title;
    else if (record.kind === 'user' && firstUser === undefined) firstUser = textOf(record.content).trim();
  }
  if (title !== undefined && title !== '') return title;
  if (firstUser === undefined || firstUser === '') return 'New chat';
  const oneLine = firstUser.replace(/\s+/g, ' ');
  return oneLine.length > TITLE_CHARS ? `${oneLine.slice(0, TITLE_CHARS - 1)}…` : oneLine;
}

/** True when the file is missing, empty or ends with a line break. */
async function endsOnLineBreak(file: string): Promise<boolean> {
  let handle;
  try {
    handle = await open(file, 'r');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw err;
  }
  try {
    const { size } = await handle.stat();
    if (size === 0) return true;
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(1), 0, 1, size - 1);
    return bytesRead === 1 && buffer[0] === 0x0a;
  } finally {
    await handle.close();
  }
}

/** The bot a session belongs to, from its turn-state file. Read loosely: a damaged file only loses the name. */
async function botIdOf(stateFile: string): Promise<string> {
  try {
    const parsed: unknown = JSON.parse(await readFile(stateFile, 'utf8'));
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const botId = (parsed as Record<string, unknown>).botId;
      if (typeof botId === 'string' && botId !== '') return botId;
    }
  } catch {
    // No state yet, or unreadable.
  }
  return DEFAULT_BOT_ID;
}

/**
 * JSON Lines, one file per session, append-only. Stored content is never
 * rewritten: what the model no longer sees is recorded by appended
 * compaction and trim records and by the marks file next to the transcript,
 * so the text a search index or an audit reads is always what was said.
 */
export class TranscriptStore implements TranscriptSink {
  private readonly dir: string;
  /** Tail of the pending write chain per session, so concurrent appends keep their order. */
  private readonly queues = new Map<string, Promise<void>>();
  /** Sessions whose file is known to end on a line break, so the next record starts a line of its own. */
  private readonly clean = new Set<string>();

  constructor(userDataDir: string) {
    this.dir = join(userDataDir, 'sessions');
  }

  pathFor(sessionId: string): string {
    if (!isValidSessionId(sessionId)) throw new InvalidSessionIdError();
    return join(this.dir, `${sessionId}.jsonl`);
  }

  private metaPath(sessionId: string): string {
    return `${this.pathFor(sessionId).slice(0, -'.jsonl'.length)}.meta.json`;
  }

  /** Where a conversation belongs (its group, or what it is a side chat of). Empty when nothing was recorded. */
  async readMeta(sessionId: string): Promise<SessionMeta> {
    try {
      return parseMeta(await readFile(this.metaPath(sessionId), 'utf8'));
    } catch {
      return {};
    }
  }

  /**
   * Records where a conversation belongs. Written once, when the conversation
   * starts: a later message cannot move a conversation to another group or
   * make it a side chat of something else.
   */
  async writeMetaOnce(sessionId: string, meta: SessionMeta): Promise<void> {
    if (meta.groupId === undefined && meta.parent === undefined) return;
    const file = this.metaPath(sessionId);
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    try {
      // 'wx': fails when the file is already there, which is the point.
      await writeFile(file, JSON.stringify({ version: SESSION_META_VERSION, ...meta }), { mode: 0o600, flag: 'wx' });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }

  append(sessionId: string, record: TranscriptRecord): Promise<void> {
    let file: string;
    try {
      file = this.pathFor(sessionId);
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
    // JSON.stringify escapes newlines, so one record is always exactly one line.
    const line = `${JSON.stringify(record)}\n`;
    const previous = this.queues.get(sessionId) ?? Promise.resolve();
    const write = previous
      // A failed earlier write must not block later ones.
      .catch(() => undefined)
      .then(async () => {
        // Transcripts are private to the user: owner-only on platforms that honour modes.
        await mkdir(this.dir, { recursive: true, mode: 0o700 });
        // A crash in the middle of an append leaves half a line with no line break. Written straight
        // after it, the next record would be glued to that half and lost with it.
        const lead = this.clean.has(sessionId) || (await endsOnLineBreak(file)) ? '' : '\n';
        await appendFile(file, lead + line, { encoding: 'utf8', mode: 0o600 });
        this.clean.add(sessionId);
      });
    this.queues.set(sessionId, write);
    const cleanup = (): void => {
      if (this.queues.get(sessionId) === write) this.queues.delete(sessionId);
    };
    write.then(cleanup, cleanup);
    return write;
  }

  /** Records in the order they were written. A session with no file yet is empty. */
  async read(sessionId: string): Promise<TranscriptRecord[]> {
    const file = this.pathFor(sessionId);
    // A read sees every append that was started before it.
    await (this.queues.get(sessionId) ?? Promise.resolve()).catch(() => undefined);
    let raw: string;
    try {
      raw = await readFile(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    const records: TranscriptRecord[] = [];
    let line = 0;
    for (const text of raw.split('\n')) {
      line += 1;
      if (text.trim() === '') continue;
      try {
        const record = toRecord(JSON.parse(text) as unknown, line);
        if (record !== null) records.push(record);
      } catch {
        // A crash mid-append can leave a torn line; the rest of the file is still good.
      }
    }
    return records;
  }

  /** Stored conversations, most recently changed first. */
  async list(): Promise<SessionSummary[]> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    const out: SessionSummary[] = [];
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      const id = name.slice(0, -'.jsonl'.length);
      if (!isValidSessionId(id)) continue;
      try {
        const [records, info, botId, meta] = await Promise.all([
          this.read(id),
          stat(join(this.dir, name)),
          botIdOf(join(this.dir, `${id}.state.json`)),
          this.readMeta(id),
        ]);
        if (records.length === 0) continue;
        // Each member of a group conversation keeps a working conversation of its own beside the shared one. Only the
        // shared one (the one that names its group) is the owner's conversation; the others are not listed.
        if (sessionKindOf(id) === 'group' && meta.groupId === undefined) continue;
        let lastOutcome: SessionSummary['lastOutcome'];
        let messageCount = 0;
        for (const record of records) {
          if (record.kind === 'turn-end') lastOutcome = record.outcome;
          if (record.kind === 'user' || record.kind === 'assistant') messageCount += 1;
        }
        const summary: SessionSummary = {
          id,
          title: titleOf(records),
          botId,
          updatedAt: info.mtime.toISOString(),
          messageCount,
          kind: sessionKindOf(id),
        };
        if (lastOutcome !== undefined) summary.lastOutcome = lastOutcome;
        const platform = sessionPlatformOf(id);
        if (platform !== undefined) summary.platform = platform;
        // A group id counts only on a conversation whose id says it is a group's.
        if (meta.groupId !== undefined && summary.kind === 'group') summary.groupId = meta.groupId;
        if (meta.parent !== undefined) summary.parent = meta.parent;
        out.push(summary);
      } catch {
        // One unreadable file must not hide every other conversation.
      }
    }
    return out.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
  }

  /** Deletes the transcript and its side files. Safe to call for a session that does not exist. */
  async remove(sessionId: string): Promise<void> {
    const file = this.pathFor(sessionId);
    await (this.queues.get(sessionId) ?? Promise.resolve()).catch(() => undefined);
    const base = file.slice(0, -'.jsonl'.length);
    await Promise.all([file, `${base}.marks.json`, `${base}.state.json`, `${base}.meta.json`].map((path) => rm(path, { force: true })));
    this.clean.delete(sessionId);
  }

  /** The stored conversation as the page draws it. Pure: reads nothing. */
  toSessionView(sessionId: string, records: TranscriptRecord[], state?: TurnState): SessionView {
    const items: SessionItem[] = [];
    type AssistantItem = Extract<SessionItem, { type: 'assistant' }>;
    /** Tool results attach to the call that asked for them, by id. */
    const calls = new Map<string, AssistantItem['toolCalls'][number]>();

    for (const record of records) {
      switch (record.kind) {
        case 'user': {
          const item: Extract<SessionItem, { type: 'user' }> = { type: 'user', id: record.id, text: textOf(record.content) };
          if (hasImages(record.content) && typeof record.content !== 'string') {
            item.images = record.content.filter((part) => part.type === 'image').length;
          }
          if (record.steered === true) item.steered = true;
          items.push(item);
          break;
        }
        case 'assistant': {
          const item: AssistantItem = { type: 'assistant', id: record.id, turnId: record.turnId, text: record.content, toolCalls: [] };
          for (const call of record.toolCalls ?? []) {
            const view = {
              id: call.id,
              name: call.name,
              argsText: call.argsText ?? (call.args === undefined ? '' : JSON.stringify(call.args)),
            };
            item.toolCalls.push(view);
            calls.set(call.id, view);
          }
          if (record.error !== undefined) item.error = record.error;
          item.finishReason = record.finish;
          if (record.servedBy !== undefined) item.servedBy = record.servedBy;
          if (record.usage !== undefined) item.usage = record.usage;
          if (record.speaker !== undefined) item.speaker = record.speaker;
          items.push(item);
          break;
        }
        case 'tool': {
          const call = calls.get(record.callId);
          if (call === undefined) break;
          call.result = { ok: record.ok, status: record.status, summary: record.summary };
          if (record.preview !== undefined) call.result.preview = record.preview;
          if (record.ui !== undefined) call.result.ui = record.ui;
          break;
        }
        case 'status':
          items.push({ type: 'status', id: record.id, kind: record.statusKind, text: record.text });
          break;
        case 'compaction':
          items.push({ type: 'status', id: record.id, kind: 'compacting', text: 'Earlier messages were summarised to save space.' });
          break;
        case 'trim':
          items.push({ type: 'status', id: record.id, kind: 'notice', text: record.notice });
          break;
        case 'turn-end': {
          const item: Extract<SessionItem, { type: 'turnEnd' }> = { type: 'turnEnd', id: record.id, exit: record.exit, outcome: record.outcome };
          if (record.open !== undefined) item.open = record.open;
          if (record.appClosed === true) item.appClosed = true;
          items.push(item);
          break;
        }
        case 'title':
          break;
      }
    }

    const view: SessionView = {
      id: sessionId,
      botId: state?.botId ?? DEFAULT_BOT_ID,
      title: titleOf(records),
      items,
      controls: {
        permissionMode: state?.controls.permissionMode ?? 'ask',
        thinking: state?.controls.thinking ?? 'auto',
      },
    };
    // Said only when the owner chose a level for this conversation: otherwise it runs at its bot's.
    if (state?.controls.permissionMode !== undefined) view.ownMode = true;
    if (state?.todo !== undefined) view.todo = state.todo.items;
    // Paused means the newest turn ended paused and nothing was said since. The transcript decides;
    // turn state only adds the reason, and only when it speaks of that same turn.
    let lastEnd: Extract<TranscriptRecord, { kind: 'turn-end' }> | undefined;
    for (const record of records) {
      if (record.kind === 'turn-end') lastEnd = record;
      else if (record.kind === 'user' && record.steered !== true) lastEnd = undefined;
    }
    if (lastEnd !== undefined && lastEnd.outcome === 'paused') {
      view.paused = { exit: lastEnd.exit };
      if (lastEnd.open !== undefined) view.paused.open = lastEnd.open;
      if (state?.last?.turnId === lastEnd.turnId && state.last.reason !== undefined) view.paused.reason = state.last.reason;
    }
    return view;
  }

  /** The context marks of a session as stored, or null when there are none. */
  async readMarks(sessionId: string): Promise<string | null> {
    const file = `${this.pathFor(sessionId).slice(0, -'.jsonl'.length)}.marks.json`;
    try {
      const text = await readFile(file, 'utf8');
      return text.length > MARKS_MAX_BYTES ? null : text;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
  }

  async writeMarks(sessionId: string, json: string): Promise<void> {
    const file = `${this.pathFor(sessionId).slice(0, -'.jsonl'.length)}.marks.json`;
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    // Written beside the file and moved into place, so a crash leaves the old marks or the new ones, never half of either.
    await writeFileAtomic(file, json, { mode: 0o600 });
  }
}
