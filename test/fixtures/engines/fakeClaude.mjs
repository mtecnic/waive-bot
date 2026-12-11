#!/usr/bin/env node
// A stand-in for Claude Code's documented headless mode:
//   claude -p <task> --output-format stream-json --verbose
// One JSON object per line; the last line of type "result" carries the answer.
// See fakeCommon.mjs for the switches. Not the real program.
import process from 'node:process';
import { answerText, argv, finish, flag, record, sideEffects, versionAndExit } from './fakeCommon.mjs';

versionAndExit('2.0.0 (Claude Code)');
record();
const at = argv.indexOf('-p');
const task = at === -1 ? '' : (argv[at + 1] ?? '');
const line = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);

line({ type: 'system', subtype: 'init', cwd: process.cwd(), session_id: 'fake-session', tools: [] });
sideEffects();
const text = answerText(task);
line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Working on it.' }] }, session_id: 'fake-session' });
if (!flag('hang')) {
  line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] }, session_id: 'fake-session' });
  line({ type: 'result', subtype: 'success', is_error: false, duration_ms: 1200, num_turns: 2, result: text, session_id: 'fake-session', total_cost_usd: 0.0123 });
}
finish();
