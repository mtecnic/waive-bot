import { expect, test } from '@playwright/test';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { closeCurrent, launch, TEST_KEY } from './harness';
import { answerApproval, auditLines, chatBodies, send, toolCard, transcriptRecords, turnOver, waitForPicker, wireText } from './helpers';
import { readUnlocked, WINDOWS } from '../fixtures/platform';

/**
 * Each test here fails if one mechanism of the agent host is not called from
 * the running app (as opposed to passing its own unit tests while nothing
 * invokes it). Retry, failover, the watchdogs, the call guard, retention,
 * compaction, approvals, the audit log, the budget check, the scheduler's
 * claim and memory proposals have their own specs; these are the rest.
 */
test.afterEach(closeCurrent);

/**
 * A command that prints `count` lines, "<word> 0 <rest>" to "<word> <count - 1> <rest>": a loop for sh, and a
 * pipeline for PowerShell, which is the shell the app runs commands in on Windows.
 */
const manyLines = (count: number, word: string, rest: string): string =>
  WINDOWS
    ? `0..${String(count - 1)} | ForEach-Object { "${word} $_ ${rest}" }`
    : `i=0; while [ $i -lt ${String(count)} ]; do echo "${word} $i ${rest}"; i=$((i+1)); done`;

type ToolRow = { name: string; status: string; ok: boolean; modelText: string; spill?: string };
const tools = (dir: string): ToolRow[] => transcriptRecords(dir).filter((r) => r.kind === 'tool') as unknown as ToolRow[];

test('read tracker: an edit of a file the bot has not read is refused; after a read it goes through; an unchanged file is not sent twice', async () => {
  const { page, dir, workspaceDir } = await launch({
    bot: { preset: 'auto' },
    server: {
      script: [
        { toolCalls: [{ name: 'edit_file', args: { path: 'prices.txt', edits: [{ old_string: '4 euros', new_string: '5 euros' }] } }] },
        { toolCalls: [{ name: 'read_file', args: { path: 'prices.txt' } }] },
        { toolCalls: [{ name: 'read_file', args: { path: 'prices.txt' } }] },
        { toolCalls: [{ name: 'edit_file', args: { path: 'prices.txt', edits: [{ old_string: '4 euros', new_string: '5 euros' }] } }] },
        { text: 'The price is updated.' },
      ],
    },
  });
  writeFileSync(join(workspaceDir, 'prices.txt'), 'Widgets cost 4 euros.\n');
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'Raise the price');
  await expect(page.getByTestId('message-assistant').last()).toContainText('The price is updated.');
  await turnOver(page);
  const rows = tools(dir);
  expect(rows.map((r) => r.name)).toEqual(['edit_file', 'read_file', 'read_file', 'edit_file']);
  // Refused unread, and the file was untouched at that point.
  expect(rows[0]!.ok).toBe(false);
  expect(rows[0]!.modelText).toMatch(/read/i);
  // The second identical read of an unchanged file returns a pointer to the first, not the content again.
  expect(rows[1]!.modelText).toContain('Widgets cost 4 euros.');
  expect(rows[2]!.modelText).not.toContain('Widgets cost 4 euros.');
  expect(rows[3]!.ok).toBe(true);
  expect(readFileSync(join(workspaceDir, 'prices.txt'), 'utf8')).toBe('Widgets cost 5 euros.\n');
});

test('spill: output too long for the conversation is kept whole in a scratch file and the model gets a preview that names it', async () => {
  const { page, dir } = await launch({
    server: {
      script: [{ toolCalls: [{ name: 'run_command', args: { command: manyLines(3000, 'row', 'of the long listing') } }] }, { text: 'That was long.' }],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  const caps = (await page.evaluate('window.waivebot.exec.status()')) as { available: boolean };
  test.skip(!caps.available, 'no shell is available to run a command on this machine');
  await send(page, 'List everything');
  await answerApproval(page, 'allow-once');
  await expect(page.getByTestId('message-assistant').last()).toContainText('That was long.');
  await turnOver(page);
  const row = tools(dir)[0]!;
  expect(row.ok).toBe(true);
  // A preview with the head and the tail, far shorter than the 80 KB that was printed.
  expect(row.modelText.length).toBeLessThan(12_000);
  expect(row.modelText).toContain('row 0 of the long listing');
  expect(row.modelText).toContain('row 2999 of the long listing');
  expect(row.modelText).not.toContain('row 1500 of the long listing');
  // The whole output is in a scratch file the result names.
  const scratch = join(dir, 'scratch');
  const files = readdirSync(scratch, { recursive: true }).map(String).filter((f) => f.includes('spill-'));
  expect(files.length).toBeGreaterThanOrEqual(1);
  const saved = readFileSync(join(scratch, files[0]!), 'utf8');
  expect(saved).toContain('row 1500 of the long listing');
  expect(row.modelText).toContain(files[0]!.split(/[\\/]/).at(-1)!);
});

test('lanes: several reads in one reply all run, and their results are recorded in the order the calls were written', async () => {
  const names = ['c.txt', 'a.txt', 'b.txt', 'missing.txt'];
  const { page, server, dir, workspaceDir } = await launch({
    server: {
      script: [{ toolCalls: names.map((path, i) => ({ id: `call_lane_${i}`, name: 'read_file', args: { path } })) }, { text: 'Read them.' }],
    },
  });
  for (const name of names.slice(0, 3)) writeFileSync(join(workspaceDir, name), `content of ${name}`);
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'Read the files');
  await expect(page.getByTestId('message-assistant').last()).toContainText('Read them.');
  await turnOver(page);
  const rows = tools(dir);
  expect(rows.map((r) => r.ok)).toEqual([true, true, true, false]);
  expect(rows.slice(0, 3).map((r) => /content of (\w\.txt)/.exec(r.modelText)?.[1])).toEqual(['c.txt', 'a.txt', 'b.txt']);
  // One failing call did not stop its siblings, and the request that follows pairs every result with its call.
  const second = chatBodies(server)[1]!;
  const ids = second.messages.find((m) => m.role === 'assistant')!.tool_calls!.map((c) => c.id);
  expect(second.messages.filter((m) => m.role === 'tool').map((m) => m.tool_call_id)).toEqual(ids);
  await expect(toolCard(page, 'read_file')).toHaveCount(4);
});

test('nudges: a reply that stops with its own task list unfinished is sent back to finish it, without the owner doing anything', async () => {
  const { page, server, dir } = await launch({
    bot: { preset: 'auto' },
    server: {
      script: [
        {
          toolCalls: [
            { name: 'write_file', args: { path: 'checked.txt', content: 'checked' } },
            { name: 'manage_todos', args: { items: [{ text: 'Check the folder', status: 'done' }, { text: 'Write the note', status: 'pending' }] } },
          ],
        },
        { text: 'I am finished.' },
        { toolCalls: [{ name: 'manage_todos', args: { items: [{ text: 'Check the folder', status: 'done' }, { text: 'Write the note', status: 'done' }] } }] },
        { text: 'Now everything on the list is done.' },
      ],
    },
  });
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'Do both things');
  await expect(page.getByTestId('message-assistant').last()).toContainText('Now everything on the list is done.');
  await turnOver(page);
  const bodies = chatBodies(server);
  expect(bodies).toHaveLength(4);
  // The third request carries the app's note about the open item, marked as coming from the app.
  const note = wireText(bodies[2]!.messages.at(-1));
  expect(note).toContain('[waivebot, not the user]');
  expect(note).toContain('Write the note');
  expect(transcriptRecords(dir).at(-1)).toMatchObject({ kind: 'turn-end', outcome: 'done' });
});

test('text-form calls: a tool call a local model writes out as text is run as a call and never shown as an answer', async () => {
  const { page, server, dir, workspaceDir } = await launch({
    server: {
      script: [
        { text: 'Let me look. ', textFormCalls: '<tool_call>{"name": "read_file", "arguments": {"path": "notes.txt"}}</tool_call>' },
        { text: 'The note says hello.' },
      ],
    },
  });
  writeFileSync(join(workspaceDir, 'notes.txt'), 'hello from the note');
  await waitForPicker(page, 'mock/mock-model');
  await send(page, 'Read the note');
  await expect(page.getByTestId('message-assistant').last()).toContainText('The note says hello.');
  await turnOver(page);
  expect(tools(dir)).toHaveLength(1);
  expect(tools(dir)[0]).toMatchObject({ name: 'read_file', ok: true });
  expect(await page.getByTestId('message-assistant').last().innerText()).not.toContain('<tool_call>');
  const second = chatBodies(server)[1]!;
  expect(second.messages.find((m) => m.role === 'assistant')!.tool_calls?.[0]?.function.name).toBe('read_file');
  expect(wireText(second.messages.find((m) => m.role === 'tool'))).toContain('hello from the note');
});

/**
 * A full run with two canary secrets, a provider key and a bot's saved
 * login, then a search of everything the app wrote and everything the model
 * was sent. Neither value may appear anywhere (the vault file holds them
 * encrypted in a real build; under test it is the one file not searched).
 */
test('full-run secret scan: a provider key and a bot login appear in no file the app writes and in no request to the model', async () => {
  const LOGIN = 'bot-login-canary-41c7e2a9d0';
  const { app, page, server, dir, workspaceDir } = await launch({
    keyed: true,
    bot: { preset: 'auto', network: { mode: 'unrestricted' }, credentials: [{ name: 'crm', origin: 'https://crm.example.test' }] },
    hostOverrides: { ssrfTestHosts: {} },
    server: {
      script: [
        { toolCalls: [{ name: 'read_file', args: { path: 'notes.txt' } }] },
        { toolCalls: [{ name: 'write_file', args: { path: 'out.txt', content: 'result' } }] },
        { toolCalls: [{ name: 'remember', args: { facts: ['The owner files invoices monthly.'] } }] },
        { toolCalls: [{ name: 'web_fetch', args: { url: 'https://crm.example.test/account', credential: 'crm' } }] },
        { toolCalls: [{ name: 'run_command', args: { command: manyLines(4000, 'line', 'of the output') } }] },
        { text: 'Everything was tried.' },
      ],
    },
  });
  let console_ = '';
  app.process().stdout?.on('data', (chunk: Buffer) => (console_ += chunk.toString('utf8')));
  app.process().stderr?.on('data', (chunk: Buffer) => (console_ += chunk.toString('utf8')));
  writeFileSync(join(workspaceDir, 'notes.txt'), 'plain notes');
  await expect(page.getByTestId('chat-input')).toBeVisible();
  await page.evaluate(`window.waivebot.vault.setSecret('keyed', '${TEST_KEY}')`);
  await page.evaluate(`window.waivebot.botSecrets.set('assistant', 'crm', 'https://crm.example.test', '${LOGIN}')`);

  await send(page, 'Run through everything');
  // The page asks: under this bot's "Auto inside its folder" level opening a page asks on every computer. The fetch
  // then fails (there is no such site), which is fine: the login was resolved for it. Each answer is complete
  // before the next request is looked for (see answerApproval): the command only comes up after the fetch has
  // failed, which takes a while where looking up a name that does not exist is slow.
  await answerApproval(page, 'allow-once');
  const command = toolCard(page, 'run_command');
  await expect(command).toHaveCount(1, { timeout: 30_000 });
  // The command asks only where nothing holds commands in a container, or where the labeller put a warning sign
  // on it; held in a container and without one, it runs by itself at this level. Either way it has to run.
  const badge = page.getByTestId('approvals-badge');
  await expect.poll(async () => (await badge.count()) > 0 || (await command.getAttribute('data-tool-status')) === 'done', { timeout: 30_000 }).toBe(true);
  if ((await badge.count()) > 0) await answerApproval(page, 'allow-once');
  await expect(page.getByTestId('message-assistant').last()).toContainText('Everything was tried.', { timeout: 30_000 });
  await turnOver(page);
  // Both secrets were really in use during the run.
  expect(server.requests.filter((r) => r.headers['authorization'] === `Bearer ${TEST_KEY}`).length).toBeGreaterThan(0);
  expect(auditLines(dir).some((line) => line.kind === 'secret' && line.botId === 'assistant')).toBe(true);
  expect(tools(dir).map((r) => r.name)).toEqual(['read_file', 'write_file', 'remember', 'web_fetch', 'run_command']);

  // Every file under the profile except the vault and Chromium's own stores.
  const skip = new Set(['vault.json', 'secrets.json']);
  const chromium = /^(Cache|Code Cache|GPUCache|DawnGraphiteCache|DawnWebGPUCache|Local Storage|Session Storage|Network|blob_storage|Shared Dictionary|shared_proto_db|Crashpad|component_crx_cache|extensions_crx_cache|Dictionaries|WebStorage|VideoDecodeStats)$/;
  const searched: string[] = [];
  const walk = (folder: string, top: boolean): void => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name);
      if (entry.isDirectory()) {
        if (top && chromium.test(entry.name)) continue;
        walk(path, false);
      } else if (entry.isFile() && !skip.has(entry.name) && !/vault/i.test(entry.name)) {
        // The app is still running: on Windows some of these files have bytes it has locked (see readUnlocked).
        const text = readUnlocked(path);
        searched.push(path.slice(dir.length + 1).replaceAll('\\', '/'));
        expect(text.includes(TEST_KEY), `provider key found in ${path}`).toBe(false);
        expect(text.includes(LOGIN), `bot login found in ${path}`).toBe(false);
      }
    }
  };
  walk(dir, true);
  // The places the brief names were all really there to be searched.
  for (const place of ['sessions/', 'usage/', 'audit/audit.jsonl', 'memory/', 'scratch/', 'scheduler/', 'settings.json']) {
    expect(searched.some((f) => f.startsWith(place) || f === place), `${place} was searched`).toBe(true);
  }
  expect(searched.some((f) => f.startsWith('sessions/') && f.endsWith('.state.json'))).toBe(true);
  expect(searched.some((f) => f.startsWith('approvals/'))).toBe(true);
  expect(searched.some((f) => f.startsWith('workspaces/'))).toBe(true);
  // Everything the model server received, headers apart from the key's own header included.
  for (const request of server.requests) {
    expect(JSON.stringify(request.body ?? '')).not.toContain(TEST_KEY);
    expect(JSON.stringify(request.body ?? '')).not.toContain(LOGIN);
    expect(JSON.stringify(request.headers)).not.toContain(LOGIN);
  }
  expect(console_).not.toContain(TEST_KEY);
  expect(console_).not.toContain(LOGIN);
  const bridge = await page.evaluate(`Promise.all([window.waivebot.settings.get(), window.waivebot.approvals.list(), window.waivebot.audit.list({ limit: 500 }), window.waivebot.usage.summary(), window.waivebot.memory.proposals(), window.waivebot.sessions.list()])`);
  expect(JSON.stringify(bridge)).not.toContain(TEST_KEY);
  expect(JSON.stringify(bridge)).not.toContain(LOGIN);
});
