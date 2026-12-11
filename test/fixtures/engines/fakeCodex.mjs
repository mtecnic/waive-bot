#!/usr/bin/env node
// A stand-in for the Codex CLI's documented non-interactive mode:
//   codex exec --json <task>
// One JSON event per line. See fakeCommon.mjs for the switches. Not the real program.
import process from 'node:process';
import { answerText, argv, finish, flag, record, sideEffects, versionAndExit } from './fakeCommon.mjs';

versionAndExit('codex-cli 0.50.0');
record();
const task = argv[argv.length - 1] ?? '';
const line = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);

line({ type: 'thread.started', thread_id: 'fake-thread' });
line({ type: 'turn.started' });
sideEffects();
line({ type: 'item.completed', item: { id: 'item_0', type: 'reasoning', text: 'Thinking about it.' } });
line({ type: 'item.completed', item: { id: 'item_1', type: 'command_execution', command: 'ls', aggregated_output: '', exit_code: 0, status: 'completed' } });
if (!flag('hang')) {
  line({ type: 'item.completed', item: { id: 'item_2', type: 'agent_message', text: answerText(task) } });
  line({ type: 'turn.completed', usage: { input_tokens: 2400, cached_input_tokens: 1200, output_tokens: 310 } });
}
finish();
