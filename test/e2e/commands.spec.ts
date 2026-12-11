import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { closeCurrent, launch } from './harness';
import { answerApproval, chatRequests, openPlace, send, toolCard, transcriptRecords, turnOver, waitForPicker } from './helpers';
import { describeProcesses, pidsWithCommandLine, WINDOWS } from '../fixtures/platform';

test.afterEach(closeCurrent);

const CANARY_A = 'canary-env-value-5f1c9a';
const CANARY_B = 'sk-canary-host-key-77aa31';

interface Capabilities {
  kind: string;
  available: boolean;
  fsWriteConfined: boolean;
  fsReadDenied: boolean;
  networkOff: boolean;
}

function capabilities(page: Page): Promise<Capabilities> {
  return page.evaluate('window.waivebot.exec.status()') as Promise<Capabilities>;
}

function toolTexts(dir: string): string[] {
  return transcriptRecords(dir)
    .filter((r) => r.kind === 'tool')
    .map((r) => r.modelText as string);
}

/** Whether any process on this computer has `marker` on its command line. */
const running = (marker: string): boolean => pidsWithCommandLine(marker).length > 0;

test('a command asks with its full text and labels, shows its output, and is held inside the workspace by the Linux container', async () => {
  const outside = `waivebot-outside-${Date.now()}.txt`;
  const h = await launch({
    hostOverrides: { forceRunner: 'linux-namespaces' },
    env: { WAIVEBOT_CANARY_SETTING: CANARY_A, OPENAI_API_KEY: CANARY_B },
    server: { script: [] },
  });
  const { page, server, dir, workspaceDir } = h;
  const outsidePath = join(workspaceDir, '..', outside);
  await waitForPicker(page, 'mock/mock-model');
  const caps = await capabilities(page);
  // Needs util-linux unshare and setpriv and the right to make namespaces; where they are missing the app says so and this cannot be shown.
  test.skip(caps.kind !== 'linux-namespaces' || !caps.available, 'the Linux namespace runner is not available on this machine');
  expect(caps).toMatchObject({ fsWriteConfined: true, fsReadDenied: true, networkOff: true });

  const commands = [
    'echo hello-from-command; exit 3',
    `echo leaked > ${outsidePath}`,
    // The app's own folder, reached by a path the command puts together itself: the check of the command's words
    // cannot see it, so this one asks, runs, and has to be stopped by the container.
    `a=${dir.slice(0, 6)}; b=${dir.slice(6)}; ls -A "$a$b"; cat "$a$b/settings.json"`,
    `curl -s -m 3 ${server.url}/v1/models?from=command`,
    'env',
    // The same folder named outright: refused before anybody is asked (P-225), so no sixth approval appears.
    `ls -A ${dir}; cat ${join(dir, 'settings.json')}`,
  ];
  server.setScript([
    ...commands.map((command) => ({ toolCalls: [{ name: 'run_command', args: { command } }] })),
    { text: 'All five commands were tried.' },
  ]);
  await send(page, 'Run the checks');

  // The first approval: the whole command, as it will run.
  await expect(page.getByTestId('approvals-badge')).toHaveText('1');
  await openPlace(page, 'approvals');
  const first = page.getByTestId('approval-item').first();
  await expect(first.getByTestId('approval-payload')).toContainText('echo hello-from-command; exit 3');
  await first.getByTestId('approval-allow-once').click();
  await openPlace(page, 'chat');
  const card = toolCard(page, 'run_command').first();
  await expect(card).toHaveAttribute('data-tool-status', 'done');
  await expect(card).toContainText('hello-from-command');
  await expect(card).toContainText(/exit(ed)?( with)?( code)? 3|code 3/i);

  // The second: the label for writing outside the bot's folder is shown with it.
  await expect(page.getByTestId('approvals-badge')).toHaveText('1');
  await openPlace(page, 'approvals');
  const second = page.getByTestId('approval-item').first();
  await expect(second.getByTestId('approval-payload')).toContainText(outside);
  expect(await second.getByTestId('approval-finding').count()).toBeGreaterThanOrEqual(1);
  await second.getByTestId('approval-allow-once').click();
  await openPlace(page, 'chat');

  for (let i = 0; i < 3; i += 1) await answerApproval(page, 'allow-once');
  await expect(page.getByTestId('message-assistant').last()).toContainText('All five commands were tried.');
  await turnOver(page);

  const results = toolTexts(dir);
  expect(results).toHaveLength(6);
  expect(results[5]).toContain('protected and cannot be read or changed by a bot');
  expect(results[5]).not.toContain('"providers"');
  // Writing outside the workspace failed, and nothing is there.
  expect(existsSync(outsidePath)).toBe(false);
  expect(results[1]).not.toMatch(/exit code 0\b/);
  // The app's own folder looks empty or absent from inside: no settings, no keys.
  expect(results[2]).not.toContain('settings.json\n');
  expect(results[2]).not.toContain('"providers"');
  // No network: the model server never heard from the command.
  expect(server.requests.some((r) => r.path.includes('from=command'))).toBe(false);
  expect(results[3]).not.toContain('mock-model');
  // The command's environment holds none of the host's own values.
  expect(results[4]).toContain('PATH=');
  expect(results[4]).not.toContain(CANARY_A);
  expect(results[4]).not.toContain(CANARY_B);
  expect(results[4]).not.toContain('WAIVEBOT_');
  expect(JSON.stringify(chatRequests(server).map((r) => r.body))).not.toContain(CANARY_B);
});

test('without a container, "Always allow" is not offered for commands and the app says so in Approvals and in Settings', async () => {
  const { page, workspaceDir } = await launch({
    hostOverrides: { forceRunner: 'restricted-process' },
    server: {
      script: [{ toolCalls: [{ name: 'run_command', args: { command: 'echo plain' } }] }, { text: 'Ran it.' }],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  expect(await capabilities(page)).toMatchObject({ kind: 'restricted-process', fsWriteConfined: false });
  await send(page, 'Run echo');

  await expect(page.getByTestId('approvals-badge')).toHaveText('1');
  await openPlace(page, 'approvals');
  const sentence = 'commands are not held inside a sandbox';
  await expect(page.getByTestId('exec-containment')).toContainText(sentence);
  const item = page.getByTestId('approval-item').first();
  await expect(item.getByTestId('approval-allow-once')).toBeVisible();
  await expect(item.getByTestId('approval-allow-always')).toHaveCount(0);
  await item.getByTestId('approval-allow-once').click();
  await openPlace(page, 'chat');
  await expect(page.getByTestId('message-assistant').last()).toContainText('Ran it.');
  await turnOver(page);
  expect(existsSync(workspaceDir)).toBe(true);

  await page.getByTestId('open-settings').click();
  const status = page.getByTestId('exec-status');
  await status.scrollIntoViewIfNeeded();
  await expect(status).toContainText(sentence);
  await expect(status).toHaveAttribute('data-runner', 'restricted-process');
});

test('Stop during a hung command ends its whole process tree, and Stop while an approval waits empties the inbox', async () => {
  const marker = `31${String(Date.now()).slice(-5)}`;
  // A command that starts a second program beside itself and then waits far longer than the test runs: two `sleep`s
  // under sh; under PowerShell (the app's shell on Windows) a second PowerShell that sleeps, and a sleep of its
  // own. Each carries the marker in a comment, so both are found by their command line. Both are plain children
  // of the shell, as the programs a build tool starts are: `Start-Process -NoNewWindow` makes an ordinary child
  // process whose parent is the shell. This works the same whether or not the command runs inside the Windows
  // container: nothing in it needs the network (the earlier form used `ping`, which a container without network
  // cannot run), and inside the container the job object ends both, outside it the walk by parent id does.
  const command = WINDOWS
    ? `Start-Process powershell -ArgumentList '-NoProfile','-NonInteractive','-Command','Start-Sleep -Seconds 900 <# ${marker} #>' -NoNewWindow; Start-Sleep -Seconds 900 <# ${marker} #>`
    : `sh -c 'sleep ${marker} & sleep ${marker}; wait'`;
  const trace = WINDOWS ? marker : `sleep ${marker}`;
  // Looking through the process list takes a second or two each time on Windows (see pidsWithCommandLine).
  const patience = WINDOWS ? 4 : 1;
  if (WINDOWS) test.setTimeout(120_000);
  const { page, server, dir } = await launch({
    server: {
      script: [{ toolCalls: [{ name: 'run_command', args: { command, timeout_seconds: 600 } }] }],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'Run something slow');
  await answerApproval(page, 'allow-once');
  await expect(toolCard(page, 'run_command').first()).toHaveAttribute('data-tool-status', 'running');
  await expect.poll(() => running(trace), { timeout: 5000 * patience }).toBe(true);

  await page.getByTestId('stop-button').click();
  // On Linux the tree is asked to end and, two seconds later, killed outright (TERM_GRACE_MS in sandbox/proc.ts), so
  // a process that ignores the polite request is gone just after two seconds. On Windows the app first reads the
  // list of processes (a second or two), then ends the tree and checks it (sandbox/winTree.ts). The wait has to be
  // longer than either. When something is still there at the end, the failure says which processes, and what
  // the app itself reported about the stop: without that a failure on a machine nobody can log in to says nothing.
  try {
    await expect.poll(() => running(trace), { timeout: 5000 * patience, intervals: [50, 100, 100, 200] }).toBe(false);
  } catch (err) {
    const left = describeProcesses(pidsWithCommandLine(trace));
    const said = toolTexts(dir).join('\n') || '(the command has no result yet)';
    throw new Error(`Still running after Stop:\n${left.join('\n')}\nThe command's result in the transcript:\n${said}`, { cause: err });
  }
  await turnOver(page, 5000 * patience);

  // The transcript holds what was shown: the call, its stopped result and the end of the turn. No reply was invented.
  // Waited for: after Stop the page is ready for the next message at once, while the host is still ending the
  // command's processes and then writes the stopped result and the end of the turn. Read straight away, the
  // file may hold only the first two lines.
  await expect.poll(() => transcriptRecords(dir).map((r) => r.kind), { timeout: 10_000 }).toEqual(['user', 'assistant', 'tool', 'turn-end']);
  const records = transcriptRecords(dir);
  expect(records[2]).toMatchObject({ status: 'cancelled' });
  expect(records[3]).toMatchObject({ outcome: 'stopped' });

  // A run stopped while it waits for an answer takes its request out of the inbox with it.
  server.setScript([{ toolCalls: [{ name: 'write_file', args: { path: 'late.txt', content: 'x' } }] }]);
  await send(page, 'Now write a file');
  await expect(page.getByTestId('approvals-badge')).toHaveText('1');
  await page.getByTestId('stop-button').click();
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);
  await turnOver(page, 5000);
  expect((await page.evaluate('window.waivebot.approvals.list()')) as unknown[]).toHaveLength(0);
});
