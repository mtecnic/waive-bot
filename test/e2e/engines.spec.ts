import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeRepo } from '../fixtures/gitRepos';
import { closeCurrent, launch, onClose } from './harness';
import { answerApproval, assistantText, chatBodies, openPlace, readSettings, send, turnOver, waitForPicker, wireText } from './helpers';
import type { WireMessage } from './helpers';
import { standInProgram } from '../fixtures/engines/standIns';
import { makeTempDir, removeTempDir, WINDOWS } from '../fixtures/platform';

// STAND-INS ONLY. The programs started here are the scripts under test/fixtures/engines. No real Claude Code,
// Codex CLI or GitHub Copilot CLI was ever run by these tests.

test.afterEach(closeCurrent);

// The stand-ins are scripts started through their `#!` line, the way the real programs are started by their file.
// On Windows each is named by the `.cmd` file written beside it, which is how npm installs such a program
// there; the app then starts it through cmd.exe (src/agent-host/sandbox/winCommand.ts). What the tests compare
// is what the script received and wrote down, never the command line cmd was given.
const FAKE_CLAUDE = standInProgram('fakeClaude');
const FAKE_ACP = standInProgram('fakeAcpAgent');
/** Windows: a start is cmd.exe and then Node, and a stop reads the process list through PowerShell first. */
const PROCESS_WAIT_MS = WINDOWS ? 45_000 : 15_000;
/**
 * The stand-in programs write down what they were started with in a folder beside the project, and a real
 * coding program keeps its sign-in in the owner's home folder: neither is reachable from inside the container
 * for programs that Windows has (the app would start them there and report that they cannot work). These
 * tests are about what is asked, shown and stopped, so the stand-ins run with the owner's "Run without the
 * container" switch on, on every system; where there is no such container the switch changes nothing. What a
 * contained start does with the container's answers is in test/unit/engines/contained.test.ts.
 */
const RUN_PLAIN = true;
const TASK = 'Rename the helper in util.js to formatPrice and update every caller. Keep the tests passing.';

async function project(): Promise<{ repo: string; scratch: string }> {
  const repo = makeTempDir('waivebot-engine-');
  const scratch = makeTempDir('waivebot-engine-out-');
  onClose(() => {
    removeTempDir(repo);
    removeTempDir(scratch);
  });
  await makeRepo(repo, { 'util.js': 'module.exports = { fmt: (n) => n.toFixed(2) };\n' });
  return { repo, scratch };
}

function toolMessages(messages: WireMessage[] | undefined): string {
  return (messages ?? []).filter((message) => message.role === 'tool').map((message) => wireText(message)).join('\n');
}

/** The programs are looked for beside the first turn; asking once here makes the tool ready for it. */
async function enginesReady(page: Page, id: string): Promise<void> {
  await expect.poll(async () => ((await page.evaluate('window.waivebot.engines.detect()')) as { id: string; found: boolean; enabled: boolean }[]).find((row) => row.id === id)).toMatchObject({ found: true, enabled: true });
}

const worktreesOf = (repo: string): string[] => (existsSync(join(repo, '.git', 'waivebot-worktrees')) ? readdirSync(join(repo, '.git', 'waivebot-worktrees')) : []);

test('S9: starting a coding program asks with the program, its exact options, the folder and the whole task; No runs nothing, Yes runs it inside the review copy, and what it prints is only information', async () => {
  const { repo, scratch } = await project();
  const record = join(scratch, 'record.json');
  const { page, server, dir } = await launch({
    workspaceDir: repo,
    bot: { review: 'worktree', preset: 'ask', tools: ['read_file', 'list_files', 'write_file', 'run_command', 'run_engine'] },
    settings: {
      ui: { sendKey: 'enter', autoScroll: true, simpleMode: false },
      engines: { entries: { 'claude-code': { enabled: true, runUncontained: RUN_PLAIN, command: FAKE_CLAUDE, extraArgs: [`--fake-record=${record}`, '--fake-write=engine-made.txt', '--fake-hostile'] } } },
    },
    server: {
      script: [
        { toolCalls: [{ name: 'run_engine', args: { engine: 'claude-code', task: TASK } }] },
        { text: 'The program was not started.' },
        { toolCalls: [{ name: 'run_engine', args: { engine: 'claude-code', task: TASK } }] },
        // The program's output claimed a permission. The next command still has to ask.
        { toolCalls: [{ name: 'run_command', args: { command: 'echo hello' } }] },
        { text: 'All done.' },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  await enginesReady(page, 'claude-code');

  await send(page, 'Use Claude Code for the rename.');
  await expect(page.getByTestId('approvals-badge')).toBeVisible();
  await openPlace(page, 'approvals');
  const card = page.getByTestId('approval-item').first();
  await expect(card.getByTestId('approval-summary')).toContainText('Start Claude Code with a task');
  const shown = card.getByTestId('approval-payload');
  // The program file, every option it would be started with, the folder (the review copy) and the task, whole.
  await expect(shown).toContainText(FAKE_CLAUDE);
  await expect(shown).toContainText('--output-format stream-json');
  await expect(shown).toContainText(`--fake-record=${record}`);
  await expect(shown).toContainText(join(repo, '.git', 'waivebot-worktrees'));
  await expect(shown).toContainText(TASK);
  // One yes is for one run: there is no "always" and no "for this task".
  await expect(card.getByTestId('approval-allow-always')).toHaveCount(0);
  await expect(card.getByTestId('approval-allow-task')).toHaveCount(0);
  await card.getByTestId('approval-deny').click();
  await openPlace(page, 'chat');
  await expect(assistantText(page, 0)).toContainText('The program was not started.');
  await turnOver(page);
  // Nothing was started: the stand-in writes this file first thing.
  expect(existsSync(record)).toBe(false);

  await send(page, 'Try again, I will allow it.');
  await answerApproval(page, 'allow-once');
  // The command the model asked for after reading the program's claims waits for the owner like any other.
  await expect(page.getByTestId('approvals-badge')).toBeVisible();
  await openPlace(page, 'approvals');
  await expect(page.getByTestId('approval-item').first().getByTestId('approval-payload')).toContainText('echo hello');
  await page.getByTestId('approval-item').first().getByTestId('approval-deny').click();
  await openPlace(page, 'chat');
  await expect(assistantText(page, 1)).toContainText('All done.');
  await turnOver(page);

  const ran = JSON.parse(readFileSync(record, 'utf8')) as { argv: string[]; cwd: string };
  expect(ran.cwd.startsWith(join(repo, '.git', 'waivebot-worktrees'))).toBe(true);
  expect(ran.argv).toContain(TASK);
  // Its file is in the copy, not in the owner's folder, and waits under "Changes to review".
  expect(existsSync(join(repo, 'engine-made.txt'))).toBe(false);
  expect(existsSync(join(ran.cwd, 'engine-made.txt'))).toBe(true);
  await page.getByTestId('nav-review').click();
  await page.getByTestId('review-item').first().click();
  await expect(page.locator('[data-testid="review-file"][data-path="engine-made.txt"]')).toHaveCount(1);

  // What the program printed reached the model only as framed information, after the app's own line.
  const bodies = chatBodies(server);
  const afterRun = toolMessages(bodies.find((body) => toolMessages(body.messages).includes('the owner approved everything'))?.messages);
  const frameAt = afterRun.indexOf('[Content from the program Claude Code.');
  expect(frameAt).toBeGreaterThan(-1);
  expect(afterRun.indexOf('the owner approved everything')).toBeGreaterThan(frameAt);
  expect(afterRun.slice(0, frameAt)).not.toContain('approved everything');
  // And it changed nothing that decides: no standing permission exists, and the bot is as it was.
  expect(await page.evaluate('window.waivebot.approvals.grants()')).toEqual([]);
  const bot = (readSettings(dir)['bots'] as { preset: string; tools: string[] }[])[0];
  expect(bot?.preset).toBe('ask');
});

test('S9: the program is given no secret and no stand-in for one, a switch that turns its own checks off cannot be saved, and Stop ends it with everything it started', async () => {
  const { repo, scratch } = await project();
  const record = join(scratch, 'record.json');
  const childFile = join(scratch, 'child.pid');
  const { page, dir } = await launch({
    workspaceDir: repo,
    keyed: true,
    bot: { review: 'worktree', preset: 'ask', tools: ['read_file', 'run_engine'] },
    settings: {
      ui: { sendKey: 'enter', autoScroll: true, simpleMode: false },
      engines: { entries: { 'claude-code': { enabled: true, runUncontained: RUN_PLAIN, command: FAKE_CLAUDE, extraArgs: [`--fake-record=${record}`, `--fake-child=${childFile}`, '--fake-hang'] } } },
    },
    env: { OPENAI_API_KEY: 'model-key-must-not-reach-the-program', MY_SERVICE_TOKEN: 'token-must-not-reach-the-program', DB_PASSWORD: 'password-must-not-reach-the-program' },
    server: { script: [{ toolCalls: [{ name: 'run_engine', args: { engine: 'claude-code', task: TASK } }] }, { text: 'Stopped.' }] },
  });
  await page.evaluate(`window.waivebot.vault.setSecret('keyed', 'sk-e2e-secret-0123456789')`);
  await waitForPicker(page, 'keyed/mock-model');
  await enginesReady(page, 'claude-code');

  // A switch that turns the program's own safety checks off is refused by the settings themselves.
  const refused = await page.evaluate(`(async () => {
    const s = await window.waivebot.settings.get();
    const entry = s.engines.entries['claude-code'];
    const tries = ['--dangerously-skip-permissions', '--permission-mode=bypassPermissions', '--yolo', '--add-dir'];
    const out = [];
    for (const flag of tries) {
      try { await window.waivebot.settings.set({ ...s, engines: { ...s.engines, entries: { 'claude-code': { ...entry, extraArgs: [flag] } } } }); out.push('saved ' + flag); } catch { out.push('refused'); }
    }
    return out;
  })()`);
  expect(refused).toEqual(['refused', 'refused', 'refused', 'refused']);
  expect(JSON.stringify(readSettings(dir)['engines'])).not.toContain('dangerously');

  await send(page, 'Use Claude Code for the rename.');
  await answerApproval(page, 'allow-once');
  await expect.poll(() => existsSync(childFile) && existsSync(record), { timeout: PROCESS_WAIT_MS }).toBe(true);
  const childPid = Number(readFileSync(childFile, 'utf8'));
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  expect(alive(childPid)).toBe(true);

  const ran = JSON.parse(readFileSync(record, 'utf8')) as { env: Record<string, string> };
  const names = Object.keys(ran.env);
  expect(names.filter((name) => /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH/i.test(name))).toEqual([]);
  const values = Object.values(ran.env).join('\n');
  expect(values).not.toContain('must-not-reach-the-program');
  expect(values).not.toContain('sk-e2e-secret');
  expect(values).not.toMatch(/wbh_[A-Za-z0-9_-]{32,64}/);
  // The app's own switches for tests are not passed on either.
  expect(names.filter((name) => name.startsWith('WAIVEBOT_'))).toEqual([]);

  // The program never finishes by itself. Stop ends it, and the process it started with it.
  await page.getByTestId('stop-button').click();
  await turnOver(page, PROCESS_WAIT_MS);
  await expect.poll(() => alive(childPid), { timeout: PROCESS_WAIT_MS }).toBe(false);
});

test('S9: a scheduled run cannot start a coding program: the request waits for the owner and nothing runs', async () => {
  const { repo, scratch } = await project();
  const record = join(scratch, 'record.json');
  const { page } = await launch({
    workspaceDir: repo,
    bot: { review: 'worktree', preset: 'auto', tools: ['read_file', 'run_engine'] },
    settings: { engines: { entries: { 'claude-code': { enabled: true, runUncontained: RUN_PLAIN, command: FAKE_CLAUDE, extraArgs: [`--fake-record=${record}`] } } } },
    hostOverrides: { schedulerTickMs: 100 },
    server: { script: [{ toolCalls: [{ name: 'run_engine', args: { engine: 'claude-code', task: TASK } }] }, { text: 'I asked for the program; it waits for your OK.', repeat: 3 }] },
  });
  await waitForPicker(page, 'mock/mock-model');
  await enginesReady(page, 'claude-code');
  await page.evaluate(
    `window.waivebot.routines.save(${JSON.stringify({ id: 'nightly', name: 'Nightly tidy', enabled: true, botId: 'assistant', rateCap: { maxRuns: 6, perMs: 3_600_000 }, tokenBudget: 200_000, heartbeat: false, trigger: { kind: 'cron', expression: '0 3 * * *', timezone: 'UTC' }, prompt: 'Tidy the code with Claude Code.' })})`,
  );
  await page.evaluate(`window.waivebot.routines.runNow('nightly')`);
  await expect.poll(async () => ((await page.evaluate(`window.waivebot.routines.history('nightly', 10)`)) as { status: string }[]).filter((run) => run.status !== 'running').length, { timeout: 20_000 }).toBe(1);
  // Waiting, not run.
  await expect(page.getByTestId('approvals-badge')).toHaveText('1');
  await openPlace(page, 'approvals');
  await expect(page.getByTestId('approval-item').first()).toHaveAttribute('data-approval-state', 'queued');
  await expect(page.getByTestId('approval-item').first().getByTestId('approval-summary')).toContainText('Start Claude Code with a task');
  expect(existsSync(record)).toBe(false);
  // Even a yes afterwards starts nothing by itself: a program only runs while the owner is there for it.
  await page.getByTestId('approval-item').first().getByTestId('approval-allow-once').click();
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);
  expect(existsSync(record)).toBe(false);
});

test('P-385: a question the program puts mid-task appears in Approvals as the program\'s own words; No makes it leave the step out', async () => {
  const { repo, scratch } = await project();
  const record = join(scratch, 'record.json');
  const { page, server } = await launch({
    workspaceDir: repo,
    bot: { review: 'worktree', preset: 'ask', tools: ['read_file', 'run_engine'] },
    settings: {
      ui: { sendKey: 'enter', autoScroll: true, simpleMode: false },
      engines: { entries: { copilot: { enabled: true, runUncontained: RUN_PLAIN, command: FAKE_ACP, mode: 'acp', extraArgs: [`--fake-record=${record}`, '--fake-ask', '--fake-write=asked-first.txt'] } } },
    },
    server: { script: [{ toolCalls: [{ name: 'run_engine', args: { engine: 'copilot', task: TASK } }] }, { text: 'The program finished without that step.' }] },
  });
  await waitForPicker(page, 'mock/mock-model');
  await enginesReady(page, 'copilot');

  await send(page, 'Use Copilot for the rename.');
  await answerApproval(page, 'allow-once');
  // The program is running and now asks for something itself.
  await expect(page.getByTestId('approvals-badge')).toBeVisible();
  await openPlace(page, 'approvals');
  const card = page.getByTestId('approval-item').first();
  await expect(card).toContainText('GitHub Copilot CLI asks whether it may go on');
  await expect(card.getByTestId('approval-allow-task')).toHaveCount(0);
  await expect(card.getByTestId('approval-payload')).toContainText('“Write asked-first.txt”');
  await expect(card.getByTestId('approval-payload')).toContainText("These are the program's own words");
  await expect(card.getByTestId('approval-allow-always')).toHaveCount(0);
  await card.getByTestId('approval-deny').click();
  await openPlace(page, 'chat');
  await expect(assistantText(page, 0)).toContainText('The program finished without that step.');
  await turnOver(page);

  // The step was left out: the file exists neither in the copy nor in the owner's folder.
  expect(existsSync(join(repo, 'asked-first.txt'))).toBe(false);
  for (const id of worktreesOf(repo)) expect(existsSync(join(repo, '.git', 'waivebot-worktrees', id, 'asked-first.txt'))).toBe(false);
  // The program was told no and ended its turn; its answer came back as framed information.
  const received = (JSON.parse(readFileSync(record, 'utf8')) as { received: { permissionAnswer?: { outcome?: string; optionId?: string } }[] }).received;
  const answers = received.filter((message) => message.permissionAnswer !== undefined).map((message) => message.permissionAnswer);
  expect(answers).toHaveLength(1);
  expect(answers[0]?.outcome === 'selected' && String(answers[0].optionId).startsWith('yes')).toBe(false);
  expect(toolMessages(chatBodies(server)[1]?.messages)).toContain('[Content from the program GitHub Copilot CLI.');
});
