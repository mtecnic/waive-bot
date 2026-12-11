import { describe, expect, it } from 'vitest';
import { createThinkTagSplitter, THINK_RECLAIM_CHARS } from '../../src/providers/thinkTags';
import type { ThinkTagPiece } from '../../src/providers/thinkTags';
import corpus from '../fixtures/reasoningCorpus.json';

/** Feeds the chunks and returns what ended up where; a reclaim moves the text shown so far to reasoning. */
function run(chunks: string[], tags?: { open?: string; close?: string }): { text: string; reasoning: string; reclaims: number } {
  const splitter = createThinkTagSplitter(tags);
  let text = '';
  let reasoning = '';
  let reclaims = 0;
  const take = (pieces: ThinkTagPiece[]): void => {
    for (const piece of pieces) {
      if (piece.kind === 'text') text += piece.text;
      else if (piece.kind === 'reasoning') reasoning += piece.text;
      else {
        // The caller takes back exactly what it was given as text.
        expect(piece.text).toBe(text);
        reasoning += text;
        text = '';
        reclaims += 1;
      }
    }
  };
  for (const chunk of chunks) take(splitter.push(chunk));
  take(splitter.flush());
  return { text, reasoning, reclaims };
}

describe('think-tag splitter (P-007)', () => {
  it('moves a think block to reasoning', () => {
    expect(run(['<think>hmm</think>answer'])).toEqual({ text: 'answer', reasoning: 'hmm', reclaims: 0 });
  });

  it('handles a tag split across chunk boundaries', () => {
    expect(run(['<thi', 'nk>hm', 'm</thin', 'k>done'])).toEqual({ text: 'done', reasoning: 'hmm', reclaims: 0 });
  });

  it('treats an unclosed block as all reasoning', () => {
    expect(run(['<think>still going'])).toEqual({ text: '', reasoning: 'still going', reclaims: 0 });
  });

  it('leaves content without tags untouched, including stray angle brackets', () => {
    expect(run(['plain < text > here'])).toEqual({ text: 'plain < text > here', reasoning: '', reclaims: 0 });
    expect(run(['a <', 'b> c </', 'd>'])).toEqual({ text: 'a <b> c </d>', reasoning: '', reclaims: 0 });
  });

  it('gives the same result wherever the stream is cut, at every offset', () => {
    const whole = 'Before <think>first thought</think> middle <think>second</think> end <not a tag> </thinx>';
    const expected = run([whole]);
    expect(expected).toEqual({
      text: 'Before  middle  end <not a tag> </thinx>',
      reasoning: 'first thoughtsecond',
      reclaims: 0,
    });
    for (let cut = 0; cut <= whole.length; cut++) {
      expect(run([whole.slice(0, cut), whole.slice(cut)]), `cut at ${String(cut)}`).toEqual(expected);
    }
    // And one character at a time.
    expect(run([...whole])).toEqual(expected);
  });

  it('holds back only what could still become a tag', () => {
    const splitter = createThinkTagSplitter();
    expect(splitter.push('hello <th')).toEqual([{ kind: 'text', text: 'hello ' }]);
    expect(splitter.push('at')).toEqual([{ kind: 'text', text: '<that' }]);
    expect(splitter.flush()).toEqual([]);
    const tail = createThinkTagSplitter();
    expect(tail.push('ends with <thi')).toEqual([{ kind: 'text', text: 'ends with ' }]);
    expect(tail.flush()).toEqual([{ kind: 'text', text: '<thi' }]);
  });

  it('takes the tag names as parameters', () => {
    const tags = { open: '<thinking>', close: '</thinking>' };
    const whole = 'a<thinking>deep</thinking>b<think>not a tag here</think>';
    const expected = { text: 'ab<think>not a tag here</think>', reasoning: 'deep', reclaims: 0 };
    for (let cut = 0; cut <= whole.length; cut++) {
      expect(run([whole.slice(0, cut), whole.slice(cut)], tags), `cut at ${String(cut)}`).toEqual(expected);
    }
  });

  it('survives real reasoning sentences cut at arbitrary places', () => {
    const sentences = (corpus as { sentences: string[] }).sentences;
    expect(sentences.length).toBeGreaterThan(100);
    const thought = sentences.slice(0, 60).join('\n');
    const answer = sentences.slice(60, 80).join(' ');
    const whole = `<think>${thought}</think>${answer}`;
    let seed = 7;
    const next = (): number => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let round = 0; round < 25; round++) {
      const chunks: string[] = [];
      for (let at = 0; at < whole.length; ) {
        const size = 1 + Math.floor(next() * 12);
        chunks.push(whole.slice(at, at + size));
        at += size;
      }
      expect(run(chunks)).toEqual({ text: answer, reasoning: thought, reclaims: 0 });
    }
  });
});

describe('closing tag with no opener (P-008)', () => {
  it('reclaims the text already handed out and relabels it as reasoning', () => {
    const splitter = createThinkTagSplitter();
    expect(splitter.push('I should check ')).toEqual([{ kind: 'text', text: 'I should check ' }]);
    expect(splitter.push('the file.</think>Here it is.')).toEqual([
      { kind: 'reclaim', text: 'I should check ' },
      { kind: 'reasoning', text: 'the file.' },
      { kind: 'text', text: 'Here it is.' },
    ]);
  });

  it('gives the same split wherever the stream is cut', () => {
    const whole = 'thinking it over</think>the answer';
    for (let cut = 0; cut <= whole.length; cut++) {
      const result = run([whole.slice(0, cut), whole.slice(cut)]);
      expect({ text: result.text, reasoning: result.reasoning }, `cut at ${String(cut)}`).toEqual({
        text: 'the answer',
        reasoning: 'thinking it over',
      });
    }
  });

  it('reclaims at most once, and never after an opening tag was seen', () => {
    // Nothing had been handed out yet, so there is nothing to take back: 'a' goes straight to reasoning.
    expect(run(['a</think>b</think>c'])).toEqual({ text: 'b</think>c', reasoning: 'a', reclaims: 0 });
    expect(run(['a', '</think>b</think>c'])).toEqual({ text: 'b</think>c', reasoning: 'a', reclaims: 1 });
    expect(run(['<think>x</think>visible', ' more</think>tail'])).toEqual({
      text: 'visible more</think>tail',
      reasoning: 'x',
      reclaims: 0,
    });
  });

  it('stops offering a reclaim once more text went out than it remembers', () => {
    const long = 'x'.repeat(THINK_RECLAIM_CHARS + 1);
    expect(run([long, '</think>after'])).toEqual({ text: `${long}</think>after`, reasoning: '', reclaims: 0 });
    const short = 'x'.repeat(THINK_RECLAIM_CHARS);
    expect(run([short, '</think>after'])).toEqual({ text: 'after', reasoning: short, reclaims: 1 });
  });
});
