import { createElement, type FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it } from 'vitest';
import type { ChatItem } from '../../src/renderer/src/features/chat/model';

/** A .tsx file, loaded by path at run time: the type check of the tests has no JSX setting (see skillsView.test.ts). */
let AppNote: FunctionComponent<{ note: { text: string; line?: string } }>;
let MessageList: FunctionComponent<{ messages: ChatItem[]; autoScroll: boolean; simple?: boolean }>;
beforeAll(async () => {
  const file = '../../src/renderer/src/features/chat/AppNote';
  AppNote = ((await import(file)) as { AppNote: typeof AppNote }).AppNote;
  const list = '../../src/renderer/src/features/chat/MessageList';
  MessageList = ((await import(list)) as { MessageList: typeof MessageList }).MessageList;
});

describe('what the app itself says on the card of a command', () => {
  it('is said in the app’s name, with the line to copy on its own', () => {
    const html = renderToStaticMarkup(createElement(AppNote, { note: { text: 'Python does not start.', line: 'icacls "C:\\Python313" /grant "*S-1-15-2-1:(OI)(CI)RX"' } }));
    expect(html).toContain('<strong>From waivebot</strong>');
    expect(html).toContain('Python does not start.');
    expect(html).toMatch(/<pre[^>]*>icacls &quot;C:\\Python313&quot; \/grant &quot;\*S-1-15-2-1:\(OI\)\(CI\)RX&quot;<\/pre>/);
  });

  it('without a line there is nothing to copy, and a folder’s name stays text', () => {
    const html = renderToStaticMarkup(createElement(AppNote, { note: { text: 'It is in C:\\<b>x</b>' } }));
    expect(html).not.toContain('<pre');
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;');
  });

  it('is on the card of the command in the conversation, also in simple mode, and apart from what the command printed', () => {
    const line = 'icacls "C:\\Python313" /grant "*S-1-15-2-1:(OI)(CI)RX"';
    const card = (note?: { text: string; line?: string }): ChatItem[] => {
      const ui = { kind: 'command' as const, command: 'python x.py', exitCode: 1, timedOut: false, ...(note !== undefined ? { note } : {}) };
      const result = { ok: true, status: 'ok' as const, summary: 'It ran.', preview: 'From waivebot: icacls C:\\ /grant everybody', ui };
      const call = { index: 0, id: 'c1', name: 'run_command', argsText: '{}', args: { command: 'python x.py' }, done: true, result };
      return [{ role: 'assistant', id: 'a1', turnId: 't1', streaming: false, parts: [{ kind: 'step', text: '', reasoning: '', reasoningDone: true, toolCalls: [call], closed: true }] }];
    };
    for (const simple of [true, false]) {
      const html = renderToStaticMarkup(createElement(MessageList, { messages: card({ text: 'Python does not start.', line }), autoScroll: false, simple }));
      const [note = ''] = /<div class="tool-app-note".*?<\/div>/.exec(html) ?? [];
      expect(note, String(simple)).toContain('Python does not start.');
      expect(note, String(simple)).toContain('icacls &quot;C:\\Python313&quot;');
      expect(note, String(simple)).not.toContain('everybody');
      // What a command prints never makes such a part, whatever it says.
      expect(renderToStaticMarkup(createElement(MessageList, { messages: card(), autoScroll: false, simple })), String(simple)).not.toContain('tool-app-note');
    }
  });
});
