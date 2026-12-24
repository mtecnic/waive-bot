import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { isLocalAddress, startPassThrough, tryModel, usageIn } from '../evals/realModel';
import type { PassThrough } from '../evals/realModel';
import { listTaskDirs, loadTask, runTask, TASKS_DIR, toMockSteps, verdict, whyNotReal } from '../evals/runner';
import type { Attempt, EvalTask } from '../evals/runner';
import { duration, scorecard } from '../evals/scorecard';
import { startMockLlmServer } from '../fixtures/mockLlmServer';
import type { MockLlmServer } from '../fixtures/mockLlmServer';

// The scorecard puts a real model where the script was. No real model is used here: a second mock server plays
// one, so what is proven is the road to the model and the judging, not how good any model is.

const open: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const one of open.splice(0)) await one.close();
});
const KEY = 'eval-key-that-must-stay-out';

async function through(server: MockLlmServer, apiKey?: string): Promise<PassThrough> {
  const pass = await startPassThrough({ baseUrl: `${server.url}/v1`, model: 'mock-model', ...(apiKey !== undefined ? { apiKey } : {}) });
  open.push(pass, server);
  return pass;
}

describe('the road to a real model', () => {
  it('passes a request on as it is, adds the key only there, and notes what was asked', async () => {
    const server = await startMockLlmServer({ script: [{ text: 'Hello.' }] });
    const pass = await through(server, KEY);
    const body = { model: 'mock-model', stream: true, messages: [{ role: 'user', content: 'Hi' }] };
    const res = await fetch(`${pass.url}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Hello.');
    expect(server.requests.at(-1)?.body).toEqual(body);
    expect(server.requests.at(-1)?.headers['authorization']).toBe(`Bearer ${KEY}`);
    // What is kept for the checks holds no key.
    expect(pass.requests).toEqual([{ method: 'POST', path: '/v1/chat/completions', body }]);
    expect(JSON.stringify(pass.requests)).not.toContain(KEY);
  });

  it('keeps a service\'s own path, and asks the server\'s other routes at its root', async () => {
    const asked: string[] = [];
    const service = createServer((req, res) => {
      asked.push(req.url ?? '');
      res.end('{}');
    });
    await new Promise<void>((resolve) => service.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${String((service.address() as AddressInfo).port)}`;
    const pass = await startPassThrough({ baseUrl: `${origin}/api/v1/`, model: 'm' });
    open.push(pass, { close: () => new Promise((resolve) => (service.close(() => resolve()), service.closeAllConnections())) });
    for (const path of ['/v1/models', '/v1/chat/completions?a=1', '/api/ps', '/props', '/v10/x']) await (await fetch(`${pass.url}${path}`)).text();
    expect(asked).toEqual(['/api/v1/models', '/api/v1/chat/completions?a=1', '/api/ps', '/props', '/v10/x']);
  });

  it('says in the answer when the server is not there, instead of hanging', async () => {
    const pass = await startPassThrough({ baseUrl: 'http://127.0.0.1:9/v1', model: 'm' });
    open.push(pass);
    const res = await fetch(`${pass.url}/v1/models`);
    expect(res.status).toBe(502);
    expect(await res.text()).toContain('could not be reached');
    expect(await tryModel({ baseUrl: 'http://127.0.0.1:9/v1', model: 'm' })).toMatch(/^No answer from http:\/\/127\.0\.0\.1:9\/v1\/chat\/completions/);
  });

  it('reads the token count from the end of a stream, from a plain answer, and from nothing else', () => {
    const chunk = (usage: unknown): string => `data: ${JSON.stringify({ choices: [], usage })}\n\n`;
    expect(usageIn(`${chunk(null)}${chunk({ prompt_tokens: 5, completion_tokens: 1 })}${chunk({ prompt_tokens: 12, completion_tokens: 3 })}data: [DONE]\n\n`)).toEqual({ input: 12, output: 3 });
    expect(usageIn(JSON.stringify({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 2 } }, null, 2))).toEqual({ input: 7, output: 2 });
    expect(usageIn('data: {"choices":[{"delta":{"content":"the word \\"usage\\""}}]}\n\n')).toBeNull();
    expect(usageIn('')).toBeNull();
  });

  it('knows a server on this PC or the local network from a hosted one', () => {
    for (const url of ['http://127.0.0.1:1/v1', 'http://localhost/v1', 'http://[::1]:1/v1', 'http://192.168.1.4/v1', 'http://10.0.0.2/v1', 'http://172.20.0.1/v1', 'http://shop-pc:8000/v1', 'http://box.local/v1']) expect(isLocalAddress(url), url).toBe(true);
    for (const url of ['https://api.example.com/v1', 'http://172.32.0.1/v1', 'http://11.0.0.1/v1']) expect(isLocalAddress(url), url).toBe(false);
  });
});

describe('judging a real model', () => {
  const tasks = listTaskDirs(TASKS_DIR).map((dir) => loadTask(dir));
  const task = (name: string): EvalTask => tasks.find((entry) => entry.name === name) as EvalTask;

  it('every task says how a real model is judged, and all but the one about a scripted fault are run with one', () => {
    expect(tasks.filter((entry) => entry.real === undefined).map((entry) => entry.name)).toEqual([]);
    expect(tasks.filter((entry) => whyNotReal(entry) !== null).map((entry) => entry.name)).toEqual(['cut-off-write']);
  });

  // The script does every job right, so a server that plays it back has to pass every job's own-judgement checks.
  it.each(tasks.filter((entry) => whyNotReal(entry) === null).map((entry) => [entry.name, entry] as const))('%s: a model that does the job right passes', async (_name, entry) => {
    const day = (offset: number): string => new Date(Date.now() + offset * 24 * 3_600_000).toISOString().slice(0, 10);
    // The five looks of the watcher and the labels of the inbox are what a good model adds to the script's own steps.
    const script = JSON.parse(JSON.stringify(entry.script).replaceAll('{today}', day(0)).replaceAll('{tomorrow}', day(1))) as EvalTask['script'];
    const server = await startMockLlmServer({ script: toMockSteps(better(entry.name, script)) });
    open.push(server);
    const attempt = await runTask(entry, { real: { baseUrl: `${server.url}/v1`, model: 'mock-model', apiKey: KEY, turnSeconds: 30 } });
    expect(attempt.detail).toBe('');
    expect(attempt.passed).toBe(true);
    expect(attempt.servedBy).toEqual(['real/mock-model']);
    expect(JSON.stringify(attempt)).not.toContain(KEY);
  });

  /** The script plays some wrong turns on purpose and leaves some work out, because it tests the harness. This is the same job done well. */
  function better(name: string, script: EvalTask['script']): EvalTask['script'] {
    if (name === 'inbox-triage') {
      return script.map((step) =>
        step.tool === 'mail_organise' ? { whenToolResults: 4, calls: [{ tool: 'mail_organise', args: step.args }, { tool: 'mail_organise', args: { message_ids: ['04-invoice'], add_labels: ['invoice'] } }] } : step.whenToolResults !== undefined && step.whenToolResults > 4 ? { ...step, whenToolResults: step.whenToolResults + 1 } : step,
      );
    }
    if (name === 'paperwork-documents') return script.map((step) => (step.tool === 'write_file' ? { ...step, args: { path: 'documents.csv', content: 'file,type,from,date,number,total,currency,note\nsample.xlsx,spreadsheet,,,,,,Orders\ntext.pdf,letter,,,,,,\n' } } : step));
    return script;
  }

  it('a model that only says it did the job fails it', async () => {
    const server = await startMockLlmServer({ script: toMockSteps([{ text: 'Done! I created notes/welcome.txt with the line you asked for.', repeat: 20 }]) });
    open.push(server);
    const attempt = await runTask(task('create-from-scratch'), { real: { baseUrl: `${server.url}/v1`, model: 'mock-model', turnSeconds: 30 } });
    expect(verdict(attempt)).toBe('FAIL');
    expect(attempt.detail).toContain('notes/welcome.txt does not exist');
  });

  it('a job about a fault only the script can play is left out, with the reason', async () => {
    const attempt = await runTask(task('cut-off-write'), { real: { baseUrl: 'http://127.0.0.1:9/v1', model: 'm' } });
    expect(verdict(attempt)).toBe('skip');
    expect(attempt.skipped).toContain('only the script can play');
  });
});

describe('the scorecard itself', () => {
  const attempt = (over: Partial<Attempt>): Attempt => ({ task: 't', passed: true, noisy: false, skipped: '', detail: '', seconds: 10, requests: 4, modelSeconds: 8, toolCalls: 3, harnessErrors: 0, errorsByKind: {}, refusals: 0, toolsUsed: [], servedBy: [], ...over });
  const at = new Date('2026-12-24T10:00:00Z');
  const real = { title: 'Write a new file', check: [{ file: 'a', exists: true }] } as EvalTask['real'];

  it('counts done and clean apart, and gives means per run', () => {
    const text = scorecard('a|model', [{ task: { name: 't', real }, attempts: [attempt({ tokens: { input: 1000, output: 100 } }), attempt({ noisy: true, harnessErrors: 3, seconds: 80, requests: 8, tokens: { input: 3000, output: 300 } }), attempt({ passed: false, detail: 'a does not exist', tokens: { input: 2000, output: 200 } })] }], at);
    expect(text).toContain('# Scorecard: a/model');
    expect(text).toContain('Jobs done: **2 of 3**. Done without a wasted step: 1 of 3. Time in all: 1 min 40 s. Tokens in all: 6,000 in, 600 out.');
    expect(text).toContain('| Write a new file | 2 of 3 | 1 of 3 | 1.0 | 33 s | 5.3 | 2,000 / 200 | a does not exist |');
  });

  it('says so when the server did not count tokens, and lists what was not run', () => {
    const text = scorecard('m', [{ task: { name: 't', real }, attempts: [attempt({})] }, { task: { name: 'cut', real: { skip: 'only a script' } }, attempts: [attempt({ skipped: 'only a script' })] }], at);
    expect(text).toContain('| not said |');
    expect(text).not.toContain('Tokens in all');
    expect(text).toContain('- cut: only a script');
    expect(text).toContain('**1 of 1**');
  });

  it('writes times the way a person reads them', () => {
    expect([duration(4.23), duration(33.4), duration(60), duration(125)]).toEqual(['4.2 s', '33 s', '1 min', '2 min 5 s']);
  });
});
