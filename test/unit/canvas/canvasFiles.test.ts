import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CANVAS_MESSAGES, createCanvasFiles, replyFileName, REPLIES_FOLDER } from '../../../src/agent-host/workspace/canvasFiles';
import type { CanvasFiles } from '../../../src/agent-host/workspace/canvasFiles';
import { createRevisionStore } from '../../../src/agent-host/workspace/revisions';
import { MAX_CANVAS_TEXT_BYTES } from '../../../src/shared/canvas';
import type { SandboxPolicy } from '../../../src/shared/sandbox';
import { NO_SYMLINKS } from '../../fixtures/platform';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const sha = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex');

let base: string;
let ws: string;
let policy: SandboxPolicy;
let canvas: CanvasFiles;
let changed: string[];
let clock: Date;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'wb-canvas-')));
  ws = join(base, 'ws');
  await mkdir(ws, { recursive: true });
  await mkdir(join(base, 'extra'), { recursive: true });
  policy = {
    botId: 'assistant',
    workspaceRoot: ws,
    readablePaths: [join(base, 'extra')],
    writablePaths: [],
    deniedPaths: [],
    readOnlyPaths: [],
    scratchDir: join(base, 'profile', 'scratch', 's1'),
    stateDir: join(base, 'profile', 'workspaces', 'w1'),
    network: { mode: 'off' },
    envAllowlist: [],
    limits: { defaultTimeoutMs: 1000, shellTimeoutMs: 1000, maxTimeoutMs: 1000, maxStdoutBytes: 1000, maxStderrBytes: 1000 },
    preset: 'ask',
  };
  changed = [];
  clock = new Date('2026-12-05T10:00:00.000Z');
  canvas = createCanvasFiles({
    policy: (botId) => Promise.resolve(botId === 'assistant' ? policy : null),
    onChanged: (botId) => void changed.push(botId),
    now: () => clock,
    log: () => undefined,
  });
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const store = () => createRevisionStore(policy.stateDir, { workspaceRoot: ws });

describe('canvas files: a reviewed bot\'s files are read from its copy', () => {
  it('with the conversation named, a file is read from the copy the bot works in and marked so; without it, from the folder', async () => {
    const copy = join(base, 'copy');
    await mkdir(copy);
    await writeFile(join(ws, 'prices.txt'), 'Lamp: 48.00\n');
    await writeFile(join(copy, 'prices.txt'), 'Lamp: 44.50\n');
    await writeFile(join(copy, 'summary.md'), 'made by the bot\n');
    const asked: string[] = [];
    const reviewed = createCanvasFiles({
      policy: (botId) => Promise.resolve(botId === 'assistant' ? policy : null),
      reviewCopyPolicy: (botId, sessionId) => {
        asked.push(`${botId} ${sessionId}`);
        return Promise.resolve(botId === 'assistant' && sessionId === 's-review' ? { ...policy, workspaceRoot: copy } : null);
      },
      onChanged: () => undefined,
      now: () => clock,
      log: () => undefined,
    });
    // The bot's new file exists only in the copy; its edit is the copy's version.
    expect(await reviewed.readText('assistant', 'summary.md', 's-review')).toMatchObject({ ok: true, file: { path: 'summary.md', text: 'made by the bot\n', inReviewCopy: true } });
    expect(await reviewed.readText('assistant', 'prices.txt', 's-review')).toMatchObject({ ok: true, file: { text: 'Lamp: 44.50\n', inReviewCopy: true } });
    // Another conversation, or none: the owner's folder, unmarked.
    const plain = await reviewed.readText('assistant', 'prices.txt', 's-other');
    expect(plain).toMatchObject({ ok: true, file: { text: 'Lamp: 48.00\n' } });
    expect(plain.ok && plain.file.inReviewCopy).toBeUndefined();
    expect(await reviewed.readText('assistant', 'summary.md')).toEqual({ ok: false, message: CANVAS_MESSAGES.missing });
    expect(asked).toEqual(['assistant s-review', 'assistant s-review', 'assistant s-other']);
    // The copy is held to the same rule as the folder: nothing outside it.
    expect(await reviewed.readText('assistant', '../ws/prices.txt', 's-review')).toEqual({ ok: false, message: CANVAS_MESSAGES.outside });
    // Saving still goes to the folder and by the folder's hash: the copy is never written from the panel.
    const inFolder = await reviewed.readText('assistant', 'prices.txt');
    if (!inFolder.ok) throw new Error(inFolder.message);
    expect((await reviewed.saveText('assistant', 'prices.txt', 'Lamp: 50.00\n', inFolder.file.hash)).ok).toBe(true);
    expect(await readFile(join(copy, 'prices.txt'), 'utf8')).toBe('Lamp: 44.50\n');
  });
});

describe('canvas files (P-371): reading a file for the side panel', () => {
  it('returns text with its hash and size, by a path relative to the bot folder', async () => {
    await mkdir(join(ws, 'docs'));
    await writeFile(join(ws, 'docs', 'plan.md'), '# Plan\n\nOpen in May.\n');
    const result = await canvas.readText('assistant', 'docs/plan.md');
    expect(result).toEqual({ ok: true, file: { path: 'docs/plan.md', bytes: 21, hash: sha('# Plan\n\nOpen in May.\n'), kind: 'text', text: '# Plan\n\nOpen in May.\n', truncated: false } });
  });

  it.skipIf(NO_SYMLINKS)('refuses a file outside the bot folder: by "..", by an absolute path, through a link, and in an extra readable folder', async () => {
    await writeFile(join(base, 'secret.txt'), 'outside');
    await writeFile(join(base, 'extra', 'shared.txt'), 'readable by the bot, not shown in the panel');
    await symlink(join(base, 'secret.txt'), join(ws, 'link.txt'));
    for (const path of ['../secret.txt', join(base, 'secret.txt'), 'link.txt', join(base, 'extra', 'shared.txt'), '']) {
      expect(await canvas.readText('assistant', path), path).toEqual({ ok: false, message: CANVAS_MESSAGES.outside });
    }
    expect(await canvas.saveText('assistant', '../secret.txt', 'changed', sha('outside'))).toEqual({ ok: false, message: CANVAS_MESSAGES.outside });
    expect(await canvas.saveText('assistant', 'link.txt', 'changed', sha('outside'))).toEqual({ ok: false, message: CANVAS_MESSAGES.outside });
    expect(await readFile(join(base, 'secret.txt'), 'utf8')).toBe('outside');
    expect(await canvas.revisions('assistant', '../secret.txt')).toEqual([]);
  });

  it('refuses a file in a state folder, for reading and for saving', async () => {
    await mkdir(join(ws, '.git'));
    await writeFile(join(ws, '.git', 'config'), '[core]\n');
    await mkdir(join(ws, 'sub', '.waivebot'), { recursive: true });
    await writeFile(join(ws, 'sub', '.waivebot', 'state.json'), '{}');
    expect(await canvas.readText('assistant', '.git/config')).toEqual({ ok: false, message: CANVAS_MESSAGES.stateFolder });
    expect(await canvas.readText('assistant', 'sub/.waivebot/state.json')).toEqual({ ok: false, message: CANVAS_MESSAGES.stateFolder });
    expect(await canvas.saveText('assistant', '.git/config', '[core]\nhooksPath = /tmp/x\n', sha('[core]\n'))).toEqual({ ok: false, message: CANVAS_MESSAGES.stateFolder });
    expect(await readFile(join(ws, '.git', 'config'), 'utf8')).toBe('[core]\n');
    // The app's own undo history is outside the folder altogether.
    expect(await canvas.readText('assistant', join(policy.stateDir, 'revisions', 'index.jsonl'))).toMatchObject({ ok: false });
  });

  it('gives a picture back as base64 only when its bytes are that kind of picture; anything else binary is "binary"', async () => {
    await writeFile(join(ws, 'logo.png'), PNG);
    await writeFile(join(ws, 'fake.png'), '<script>alert(1)</script>');
    await writeFile(join(ws, 'data.bin'), Buffer.from([1, 2, 0, 3]));
    await writeFile(join(ws, 'drawing.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    expect(await canvas.readText('assistant', 'logo.png')).toMatchObject({ ok: true, file: { kind: 'image', dataBase64: PNG.toString('base64'), truncated: false } });
    // A text file with a picture's name is shown as the text it is.
    expect(await canvas.readText('assistant', 'fake.png')).toMatchObject({ ok: true, file: { kind: 'text', text: '<script>alert(1)</script>' } });
    const binary = await canvas.readText('assistant', 'data.bin');
    expect(binary).toMatchObject({ ok: true, file: { kind: 'binary', bytes: 4 } });
    expect(binary.ok && binary.file.text).toBeUndefined();
    // SVG can carry scripts: it is never handed over as a picture.
    expect(await canvas.readText('assistant', 'drawing.svg')).toMatchObject({ ok: true, file: { kind: 'text' } });
  });

  it('bounds the text by MAX_CANVAS_TEXT_BYTES, cutting at a whole character and saying so', async () => {
    const big = `${'a'.repeat(MAX_CANVAS_TEXT_BYTES - 1)}€ and more`;
    await writeFile(join(ws, 'big.txt'), big);
    const result = await canvas.readText('assistant', 'big.txt');
    if (!result.ok) throw new Error(result.message);
    expect(result.file.truncated).toBe(true);
    expect(result.file.text).toBe('a'.repeat(MAX_CANVAS_TEXT_BYTES - 1));
    expect(result.file.bytes).toBe(Buffer.byteLength(big));
    // The page saw only part of it, so a save from the page is refused.
    expect(await canvas.saveText('assistant', 'big.txt', 'short', result.file.hash)).toEqual({ ok: false, message: CANVAS_MESSAGES.tooLargeToEdit });
  });

  it('says so for a missing file, a folder and an unknown bot', async () => {
    await mkdir(join(ws, 'docs'));
    expect(await canvas.readText('assistant', 'nope.md')).toEqual({ ok: false, message: CANVAS_MESSAGES.missing });
    expect(await canvas.readText('assistant', 'docs')).toEqual({ ok: false, message: CANVAS_MESSAGES.folder });
    expect(await canvas.readText('ghost', 'a.md')).toEqual({ ok: false, message: CANVAS_MESSAGES.botGone });
  });
});

describe('canvas files (P-374): the owner edits in place', () => {
  it('saves when the hash still matches, keeps the old version first under "owner-edit:<time>", and tells the page', async () => {
    await writeFile(join(ws, 'note.md'), 'first\n');
    const saved = await canvas.saveText('assistant', 'note.md', 'second\n', sha('first\n'));
    expect(saved).toEqual({ ok: true, hash: sha('second\n') });
    expect(await readFile(join(ws, 'note.md'), 'utf8')).toBe('second\n');
    expect(changed).toEqual(['assistant']);
    const changes = await store().list({});
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ path: 'note.md', change: 'modified', taskId: 'owner-edit:2026-12-05T10:00:00.000Z' });
    // And the edit can be taken back like any change a bot made.
    await store().undoTask('owner-edit:2026-12-05T10:00:00.000Z');
    expect(await readFile(join(ws, 'note.md'), 'utf8')).toBe('first\n');
  });

  it('refuses when the file changed since it was read (a hash mismatch), and leaves the file and the history alone', async () => {
    await writeFile(join(ws, 'note.md'), 'first\n');
    const read = await canvas.readText('assistant', 'note.md');
    if (!read.ok) throw new Error(read.message);
    // A bot writes while the owner is still typing.
    await writeFile(join(ws, 'note.md'), 'the bot was here\n');
    const saved = await canvas.saveText('assistant', 'note.md', 'the owner types\n', read.file.hash);
    expect(saved).toEqual({ ok: false, conflict: true, message: CANVAS_MESSAGES.changed });
    expect(await readFile(join(ws, 'note.md'), 'utf8')).toBe('the bot was here\n');
    expect(await store().list({})).toEqual([]);
    expect(changed).toEqual([]);
  });

  it('does not create a file that is gone, and keeps Windows line endings of the file it edits', async () => {
    expect(await canvas.saveText('assistant', 'gone.md', 'x', 'a'.repeat(64))).toEqual({ ok: false, conflict: true, message: CANVAS_MESSAGES.missing });
    expect(existsSync(join(ws, 'gone.md'))).toBe(false);
    await writeFile(join(ws, 'win.txt'), 'one\r\ntwo\r\n');
    // A text box hands back plain line feeds.
    expect(await canvas.saveText('assistant', 'win.txt', 'one\ntwo\nthree\n', sha('one\r\ntwo\r\n'))).toMatchObject({ ok: true });
    expect(await readFile(join(ws, 'win.txt'), 'utf8')).toBe('one\r\ntwo\r\nthree\r\n');
  });

  it('saving the same text again changes nothing and records nothing', async () => {
    await writeFile(join(ws, 'note.md'), 'same\n');
    expect(await canvas.saveText('assistant', 'note.md', 'same\n', sha('same\n'))).toEqual({ ok: true, hash: sha('same\n') });
    expect(await store().list({})).toEqual([]);
  });
});

describe('canvas files (P-373): earlier versions', () => {
  it('lists the kept versions of one file newest first, shows one, and restores it', async () => {
    const file = join(ws, 'offer.md');
    await writeFile(file, 'v1\n');
    await writeFile(join(ws, 'other.md'), 'other\n');
    await createRevisionStore(policy.stateDir, { workspaceRoot: ws, now: () => new Date('2026-12-05T09:00:00.000Z') }).checkpoint(file, 'task-a');
    await writeFile(file, 'v2\n');
    await createRevisionStore(policy.stateDir, { workspaceRoot: ws, now: () => new Date('2026-12-05T09:05:00.000Z') }).checkpoint(file, 'task-b');
    await writeFile(file, 'v3\n');
    await createRevisionStore(policy.stateDir, { workspaceRoot: ws, now: () => new Date('2026-12-05T09:06:00.000Z') }).checkpoint(join(ws, 'other.md'), 'task-b');

    const revisions = await canvas.revisions('assistant', 'offer.md');
    expect(revisions.map((r) => [r.taskId, r.at, r.bytes])).toEqual([
      ['task-b', '2026-12-05T09:05:00.000Z', 3],
      ['task-a', '2026-12-05T09:00:00.000Z', 3],
    ]);
    const oldest = revisions[1];
    if (oldest === undefined) throw new Error('no revision');
    expect(await canvas.revisionText('assistant', oldest.id)).toMatchObject({ ok: true, file: { path: 'offer.md', kind: 'text', text: 'v1\n', hash: sha('v1\n') } });

    expect(await canvas.restoreRevision('assistant', oldest.id)).toEqual({ ok: true });
    expect(await readFile(file, 'utf8')).toBe('v1\n');
    expect(changed).toEqual(['assistant']);
    // What was there before the restore (v3) was kept too, so the restore can itself be undone.
    const after = await canvas.revisions('assistant', 'offer.md');
    const kept = await Promise.all(after.map(async (r) => { const t = await canvas.revisionText('assistant', r.id); return t.ok ? t.file.text : ''; }));
    expect(kept).toContain('v3\n');
  });

  it('refuses a version that is unknown, or whose file this bot may not show', async () => {
    expect(await canvas.revisionText('assistant', 'nope')).toEqual({ ok: false, message: CANVAS_MESSAGES.revisionGone });
    expect(await canvas.restoreRevision('assistant', 'nope')).toEqual({ ok: false, message: CANVAS_MESSAGES.revisionGone });
    // A record in this state folder that names a file outside the bot folder (the folder was moved, say).
    await writeFile(join(base, 'secret.txt'), 'outside');
    await store().checkpoint(join(base, 'secret.txt'), 'task-x');
    const id = (await store().list({}))[0]?.revId ?? '';
    await writeFile(join(base, 'secret.txt'), 'outside, changed');
    expect(await canvas.revisionText('assistant', id)).toEqual({ ok: false, message: CANVAS_MESSAGES.outside });
    expect(await canvas.restoreRevision('assistant', id)).toEqual({ ok: false, message: CANVAS_MESSAGES.outside });
    expect(await readFile(join(base, 'secret.txt'), 'utf8')).toBe('outside, changed');
    // A record in a state folder inside the bot folder.
    await mkdir(join(ws, '.git'));
    await writeFile(join(ws, '.git', 'config'), 'old');
    await store().checkpoint(join(ws, '.git', 'config'), 'task-y');
    const gitId = (await store().list({ taskId: 'task-y' }))[0]?.revId ?? '';
    expect(await canvas.restoreRevision('assistant', gitId)).toEqual({ ok: false, message: CANVAS_MESSAGES.stateFolder });
  });
});

describe('canvas files (P-374): a reply saved as a file', () => {
  it('writes a new file under replies/ and never overwrites: a second save of the same name gets a number', async () => {
    const first = await canvas.saveReply('assistant', 'offer', '# Offer\n');
    expect(first).toEqual({ ok: true, path: `${REPLIES_FOLDER}/offer.md` });
    const second = await canvas.saveReply('assistant', 'offer', 'a different reply\n');
    expect(second).toEqual({ ok: true, path: `${REPLIES_FOLDER}/offer-2.md` });
    const third = await canvas.saveReply('assistant', 'offer.md', 'third\n');
    expect(third).toEqual({ ok: true, path: `${REPLIES_FOLDER}/offer-3.md` });
    expect(await readFile(join(ws, 'replies', 'offer.md'), 'utf8')).toBe('# Offer\n');
    expect(await readFile(join(ws, 'replies', 'offer-2.md'), 'utf8')).toBe('a different reply\n');
    expect((await readdir(join(ws, 'replies'))).sort()).toEqual(['offer-2.md', 'offer-3.md', 'offer.md']);
    expect(changed).toEqual(['assistant', 'assistant', 'assistant']);
  });

  it.skipIf(NO_SYMLINKS)('a link at the name counts as taken and is not written through', async () => {
    await mkdir(join(ws, 'replies'));
    await writeFile(join(base, 'target.txt'), 'outside');
    await symlink(join(base, 'target.txt'), join(ws, 'replies', 'offer.md'));
    const saved = await canvas.saveReply('assistant', 'offer', 'text');
    // The link resolves outside the folder: refused rather than followed.
    expect(saved.ok).toBe(false);
    expect(await readFile(join(base, 'target.txt'), 'utf8')).toBe('outside');
  });

  it('holds the name to one plain file name, and to a text file', () => {
    expect(replyFileName('Offer for Ms Li')).toBe('Offer for Ms Li.md');
    expect(replyFileName('notes.txt')).toBe('notes.txt');
    expect(replyFileName('run.bat')).toBe('run.bat.md');
    expect(replyFileName('page.html')).toBe('page.html.md');
    expect(replyFileName('trailing. ')).toBe('trailing.md');
    for (const bad of ['', '  ', '.', '..', '.hidden', 'a/b', 'a\\b', 'C:x', 'what?', 'x'.repeat(121), 'line\nbreak']) expect(replyFileName(bad), bad).toBeNull();
  });

  it('refuses a bad name and an empty reply without writing anything', async () => {
    expect(await canvas.saveReply('assistant', '../escape', 'x')).toEqual({ ok: false, message: CANVAS_MESSAGES.badName });
    expect(await canvas.saveReply('assistant', 'ok', '')).toMatchObject({ ok: false });
    expect(existsSync(join(ws, 'replies'))).toBe(false);
  });
});
