#!/usr/bin/env node
// A stand-in for the GitHub Copilot CLI: `copilot -p <task>` prints plain
// text; `copilot --acp --stdio` speaks the Agent Client Protocol (handed to
// fakeAcpAgent.mjs). See fakeCommon.mjs for the switches. Not the real program.
import process from 'node:process';
import { answerText, argv, finish, flag, record, sideEffects, versionAndExit } from './fakeCommon.mjs';

versionAndExit('0.0.350');
if (argv.includes('--acp')) {
  await import('./fakeAcpAgent.mjs');
} else {
  record();
  const at = argv.indexOf('-p');
  const task = at === -1 ? '' : (argv[at + 1] ?? '');
  sideEffects();
  if (!flag('hang')) process.stdout.write(`\u001b[32m●\u001b[0m ${answerText(task)}\n`);
  finish();
}
