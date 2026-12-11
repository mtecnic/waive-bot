import { describe, expect, it } from 'vitest';
import type { AssistantMessage, ChatItem, ToolCallView } from '../../../src/renderer/src/features/chat/model';
import { canvasReducer, EMPTY_CANVAS, latestLongReply, LONG_REPLY_CHARS, MAX_TABS, replyFileName, writtenFiles } from '../../../src/renderer/src/features/canvas/canvasLogic';
import type { CanvasAction, CanvasState } from '../../../src/renderer/src/features/canvas/canvasLogic';
import { foldUnchanged, lineDiff } from '../../../src/renderer/src/features/canvas/lineDiff';
import type { CanvasFile } from '../../../src/shared/canvas';
import type { ToolUiPayload } from '../../../src/shared/tools';

let seq = 0;
function toolCall(ui: ToolUiPayload | undefined, ok = true): ToolCallView {
  seq += 1;
  return { index: 0, id: `c${String(seq)}`, name: 'write_file', argsText: '{}', done: true, result: { ok, status: ok ? 'ok' : 'error', summary: 's', ...(ui !== undefined ? { ui } : {}) } };
}
function reply(text: string, calls: ToolCallView[] = [], streaming = false): AssistantMessage {
  seq += 1;
  return { role: 'assistant', id: `m${String(seq)}`, turnId: `t${String(seq)}`, streaming, parts: [{ kind: 'step', text, reasoning: '', reasoningDone: true, toolCalls: calls, closed: !streaming }] };
}
const user = (text: string): ChatItem => ({ role: 'user', id: `u${String((seq += 1))}`, text }) as ChatItem;
const wrote = (path: string, change: 'created' | 'modified' | 'deleted' = 'created'): ToolCallView => toolCall({ kind: 'file', path, change, bytes: 10 });

describe('files a conversation wrote (P-371): read from tool results, not from what the model says', () => {
  it('lists each file once, in the order of its last change, counting how often it was written', () => {
    const messages: ChatItem[] = [
      user('make a plan'),
      reply('I wrote docs/secret.md for you', [wrote('plan.md'), wrote('site/index.html')]),
      user('change the plan'),
      reply('done', [wrote('plan.md', 'modified'), toolCall({ kind: 'web', url: 'https://a.example/', status: 200 }), toolCall(undefined)]),
    ];
    expect(writtenFiles(messages)).toEqual([
      { path: 'site/index.html', change: 'created', version: 1 },
      { path: 'plan.md', change: 'modified', version: 2 },
    ]);
  });

  it('ignores a write that failed, and keeps a deletion as the last word on a file', () => {
    const messages: ChatItem[] = [reply('', [toolCall({ kind: 'file', path: 'no.md', change: 'created' }, false), wrote('a.md'), wrote('a.md', 'deleted')])];
    expect(writtenFiles(messages)).toEqual([{ path: 'a.md', change: 'deleted', version: 2 }]);
    expect(writtenFiles([])).toEqual([]);
  });
});

describe('"save this reply as a file" (P-374): offered for a long, finished reply only', () => {
  const long = `# Offer for Ms Li\n\n${'A sentence of the offer. '.repeat(80)}`;
  it('offers the newest reply when it is long and finished', () => {
    expect(long.length).toBeGreaterThan(LONG_REPLY_CHARS);
    const found = latestLongReply([user('write an offer'), reply(long)]);
    expect(found?.text).toBe(long.trim());
  });

  it('offers nothing for a short reply, a reply still being written, or when a short reply came after the long one', () => {
    expect(latestLongReply([reply('ok')])).toBeNull();
    expect(latestLongReply([reply(long, [], true)])).toBeNull();
    expect(latestLongReply([reply(long), user('thanks'), reply('You are welcome.')])).toBeNull();
    expect(latestLongReply([])).toBeNull();
  });

  it('names the file from the first heading, as letters, digits, spaces and hyphens only', () => {
    expect(replyFileName(long)).toBe('Offer for Ms Li');
    expect(replyFileName('\n\n## Q3: results/plan *final* <b>\nmore')).toBe('Q3 results plan final b');
    expect(replyFileName('../../etc/passwd')).toBe('etc passwd');
    expect(replyFileName('???')).toBe('reply');
    expect(replyFileName('x'.repeat(200)).length).toBeLessThanOrEqual(60);
  });
});

describe('the tabs (P-371)', () => {
  const file = (path: string, text: string, over: Partial<CanvasFile> = {}): CanvasFile => ({ path, bytes: text.length, hash: 'a'.repeat(64), kind: 'text', text, truncated: false, ...over });
  const run = (state: CanvasState, ...actions: CanvasAction[]): CanvasState => actions.reduce(canvasReducer, state);
  const loaded = (path: string, text: string, version = 1): CanvasAction => ({ type: 'loaded', path, version, result: { ok: true, file: file(path, text) } });
  const tab = (state: CanvasState, path: string) => {
    const found = state.tabs.find((t) => t.path === path);
    if (found === undefined) throw new Error(`no tab ${path}`);
    return found;
  };

  it('opens a tab once, makes it the one shown, and closing shows a neighbour', () => {
    let state = run(EMPTY_CANVAS, { type: 'open', path: 'a.md' }, { type: 'open', path: 'b.md' }, { type: 'open', path: 'a.md' });
    expect(state.tabs.map((t) => t.path)).toEqual(['a.md', 'b.md']);
    expect(state.active).toBe('a.md');
    state = run(state, { type: 'close', path: 'a.md' });
    expect(state).toMatchObject({ active: 'b.md' });
    expect(run(state, { type: 'close', path: 'b.md' })).toEqual({ tabs: [], active: null });
    expect(run(EMPTY_CANVAS, { type: 'open', path: '' })).toBe(EMPTY_CANVAS);
  });

  it('keeps the number of tabs bounded, and never closes one that is being edited to make room', () => {
    let state = run(EMPTY_CANVAS, { type: 'open', path: 'first.md' }, loaded('first.md', 'x'), { type: 'edit-start', path: 'first.md' });
    for (let i = 0; i < MAX_TABS + 3; i += 1) state = run(state, { type: 'open', path: `f${String(i)}.md` });
    expect(state.tabs).toHaveLength(MAX_TABS);
    expect(state.tabs[0]?.path).toBe('first.md');
    expect(state.active).toBe(`f${String(MAX_TABS + 2)}.md`);
  });

  it('reads a file again when it changed, and drops an answer that a newer request has overtaken', () => {
    let state = run(EMPTY_CANVAS, { type: 'open', path: 'a.md' }, loaded('a.md', 'v1'));
    state = run(state, { type: 'reload', path: 'a.md' });
    expect(tab(state, 'a.md').version).toBe(2);
    // The old content stays on screen until the new one arrives.
    expect(tab(state, 'a.md').load).toMatchObject({ phase: 'done' });
    state = run(state, loaded('a.md', 'stale answer', 1));
    expect(tab(state, 'a.md').load).toMatchObject({ result: { file: { text: 'v1' } } });
    state = run(state, loaded('a.md', 'v2', 2));
    expect(tab(state, 'a.md').load).toMatchObject({ result: { file: { text: 'v2' } } });
  });

  it('never replaces what the owner is typing: a change underneath an edit is flagged, and read after Discard', () => {
    let state = run(EMPTY_CANVAS, { type: 'open', path: 'a.md' }, loaded('a.md', 'v1'), { type: 'edit-start', path: 'a.md' }, { type: 'edit-change', path: 'a.md', draft: 'mine' });
    state = run(state, { type: 'reload-all' });
    expect(tab(state, 'a.md')).toMatchObject({ version: 1, edit: { draft: 'mine', stale: true } });
    state = run(state, { type: 'edit-discard', path: 'a.md' });
    expect(tab(state, 'a.md')).toMatchObject({ version: 2, edit: null });
  });

  it('only text that is all there can be edited', () => {
    const open = (f: CanvasFile): CanvasState => run(EMPTY_CANVAS, { type: 'open', path: f.path }, { type: 'loaded', path: f.path, version: 1, result: { ok: true, file: f } }, { type: 'edit-start', path: f.path });
    expect(tab(open(file('a.md', 'x')), 'a.md').edit).toMatchObject({ draft: 'x' });
    expect(tab(open(file('big.txt', 'x', { truncated: true })), 'big.txt').edit).toBeNull();
    expect(tab(open(file('a.png', '', { kind: 'image' })), 'a.png').edit).toBeNull();
    const failed = run(EMPTY_CANVAS, { type: 'open', path: 'gone.md' }, { type: 'loaded', path: 'gone.md', version: 1, result: { ok: false, message: 'gone' } }, { type: 'edit-start', path: 'gone.md' });
    expect(tab(failed, 'gone.md').edit).toBeNull();
  });

  it('a save keeps the draft on failure and shows the saved text with its new hash on success', () => {
    let state = run(EMPTY_CANVAS, { type: 'open', path: 'a.md' }, loaded('a.md', 'v1'), { type: 'edit-start', path: 'a.md' }, { type: 'edit-change', path: 'a.md', draft: 'v2 é' }, { type: 'save-start', path: 'a.md' });
    expect(tab(state, 'a.md').edit).toMatchObject({ saving: true });
    // Typing is not taken while the save is on its way.
    expect(tab(run(state, { type: 'edit-change', path: 'a.md', draft: 'typed during save' }), 'a.md').edit?.draft).toBe('v2 é');
    const failed = run(state, { type: 'save-failed', path: 'a.md', message: 'changed' });
    expect(tab(failed, 'a.md').edit).toMatchObject({ draft: 'v2 é', saving: false, error: 'changed' });
    state = run(state, { type: 'saved', path: 'a.md', hash: 'b'.repeat(64), content: 'v2 é', notice: 'Saved.' });
    expect(tab(state, 'a.md')).toMatchObject({ edit: null, notice: 'Saved.', version: 2, load: { result: { file: { text: 'v2 é', hash: 'b'.repeat(64), bytes: 5 } } } });
  });

  it('the versions menu: a restore reads the file again and closes the menu; a failed one says why', () => {
    let state = run(EMPTY_CANVAS, { type: 'open', path: 'a.md' }, loaded('a.md', 'v2'), { type: 'revisions-toggle', path: 'a.md' });
    expect(tab(state, 'a.md').revisions).toEqual({ open: true, list: null, restoring: false });
    state = run(state, { type: 'revisions-loaded', path: 'a.md', list: [{ id: 'r1', taskId: 't', at: '2026-12-05T09:00:00.000Z', bytes: 2 }] }, { type: 'revision-select', path: 'a.md', id: 'r1' });
    // An answer for a version that is no longer the chosen one is dropped.
    expect(tab(run(state, { type: 'revision-loaded', path: 'a.md', id: 'other', result: { ok: false, message: 'x' } }), 'a.md').revisions.selected).toEqual({ id: 'r1', state: 'loading' });
    const failed = run(state, { type: 'restore-start', path: 'a.md' }, { type: 'restore-done', path: 'a.md', ok: false, message: 'It could not be put back.' });
    expect(tab(failed, 'a.md').revisions).toMatchObject({ open: true, restoring: false, error: 'It could not be put back.' });
    const done = run(state, { type: 'restore-start', path: 'a.md' }, { type: 'restore-done', path: 'a.md', ok: true, message: 'Back.' });
    expect(tab(done, 'a.md')).toMatchObject({ version: 2, notice: 'Back.', revisions: { open: false, list: null } });
  });

  it('an action for a tab that is not open changes nothing', () => {
    const state = run(EMPTY_CANVAS, { type: 'open', path: 'a.md' });
    expect(run(state, { type: 'reload', path: 'zzz' }, { type: 'mode', path: 'zzz', mode: 'raw' }, { type: 'close', path: 'zzz' })).toBe(state);
    expect(run(state, { type: 'reset' })).toBe(EMPTY_CANVAS);
  });
});

describe('lineDiff (P-373)', () => {
  const kinds = (older: string, newer: string): string[] => lineDiff(older, newer).lines.map((l) => `${l.kind === 'same' ? ' ' : l.kind === 'added' ? '+' : '-'}${l.text}`);

  it('finds added, removed and unchanged lines, removed before added', () => {
    expect(kinds('a\nb\nc\n', 'a\nB\nc\nd\n')).toEqual([' a', '-b', '+B', ' c', '+d']);
    expect(lineDiff('a\nb\nc\n', 'a\nB\nc\nd\n')).toMatchObject({ added: 2, removed: 1, tooLong: false });
  });

  it('numbers the lines of both versions', () => {
    const diff = lineDiff('a\nb\nc', 'a\nc\nd');
    expect(diff.lines).toEqual([
      { kind: 'same', text: 'a', oldLine: 1, newLine: 1 },
      { kind: 'removed', text: 'b', oldLine: 2 },
      { kind: 'same', text: 'c', oldLine: 3, newLine: 2 },
      { kind: 'added', text: 'd', newLine: 3 },
    ]);
  });

  it('handles empty versions, identical versions and line endings', () => {
    expect(kinds('', 'a\nb')).toEqual(['+a', '+b']);
    expect(kinds('a\nb', '')).toEqual(['-a', '-b']);
    expect(lineDiff('', '')).toEqual({ lines: [], added: 0, removed: 0, tooLong: false });
    expect(lineDiff('same\ntext\n', 'same\ntext\n')).toMatchObject({ added: 0, removed: 0 });
    // A Windows file and the same text with plain line feeds are the same lines.
    expect(lineDiff('a\r\nb\r\n', 'a\nb\n')).toMatchObject({ added: 0, removed: 0 });
    // A missing final line break is not a changed line.
    expect(lineDiff('a\nb', 'a\nb\n')).toMatchObject({ added: 0, removed: 0 });
  });

  it('finds the smallest change in a moved block and a repeated line', () => {
    expect(kinds('x\nx\nx', 'x\nx')).toEqual([' x', ' x', '-x']);
    const diff = lineDiff('one\ntwo\nthree\nfour\nfive', 'one\nfour\nfive\ntwo\nthree');
    expect(diff.added + diff.removed).toBe(4);
    // Applying the diff gives the newer version.
    expect(diff.lines.filter((l) => l.kind !== 'removed').map((l) => l.text)).toEqual(['one', 'four', 'five', 'two', 'three']);
    expect(diff.lines.filter((l) => l.kind !== 'added').map((l) => l.text)).toEqual(['one', 'two', 'three', 'four', 'five']);
  });

  it('is cheap for a small edit in a long file, and refuses to build a huge table', () => {
    const long = Array.from({ length: 20_000 }, (_, i) => `line ${String(i)}`);
    const edited = [...long];
    edited[10_000] = 'changed';
    const diff = lineDiff(long.join('\n'), edited.join('\n'));
    expect(diff).toMatchObject({ added: 1, removed: 1, tooLong: false });
    const other = Array.from({ length: 20_000 }, (_, i) => `other ${String(i)}`);
    expect(lineDiff(long.join('\n'), other.join('\n'))).toEqual({ lines: [], added: 0, removed: 0, tooLong: true });
    expect(lineDiff('a\nb\nc', 'x\ny\nz', 4).tooLong).toBe(true);
  });

  it('folds long unchanged stretches, keeping a few lines around each change', () => {
    const older = Array.from({ length: 30 }, (_, i) => `l${String(i)}`);
    const newer = [...older];
    newer[15] = 'changed';
    const folded = foldUnchanged(lineDiff(older.join('\n'), newer.join('\n')).lines, 2);
    expect(folded.map((l) => (l === null ? '…' : l.text))).toEqual(['…', 'l13', 'l14', 'l15', 'changed', 'l16', 'l17', '…']);
    expect(foldUnchanged([])).toEqual([]);
  });
});
