import { createElement, type FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it } from 'vitest';

/** A .tsx file, loaded by path at run time: the type check of the tests has no JSX setting (see skillsView.test.ts). */
let AppNote: FunctionComponent<{ note: { text: string; line?: string } }>;
beforeAll(async () => {
  const file = '../../src/renderer/src/features/chat/AppNote';
  AppNote = ((await import(file)) as { AppNote: typeof AppNote }).AppNote;
});

describe('what the app itself says on the card of a command', () => {
  it('is said in the app’s name, with the line to copy on its own', () => {
    const html = renderToStaticMarkup(createElement(AppNote, { note: { text: 'Python does not start.', line: 'icacls "C:\\Python315" /grant "*S-1-15-2-1:(OI)(CI)RX"' } }));
    expect(html).toContain('<strong>From waivebot</strong>');
    expect(html).toContain('Python does not start.');
    expect(html).toMatch(/<pre[^>]*>icacls &quot;C:\\Python315&quot; \/grant &quot;\*S-1-15-2-1:\(OI\)\(CI\)RX&quot;<\/pre>/);
  });

  it('without a line there is nothing to copy, and a folder’s name stays text', () => {
    const html = renderToStaticMarkup(createElement(AppNote, { note: { text: 'It is in C:\\<b>x</b>' } }));
    expect(html).not.toContain('<pre');
    expect(html).toContain('&lt;b&gt;x&lt;/b&gt;');
  });
});
