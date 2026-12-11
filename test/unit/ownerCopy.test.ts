import { describe, expect, it } from 'vitest';
import { actionWords, describeEntry, isRoutineNoise, technicalLines } from '../../src/renderer/src/features/activity/describe';
import { badSitesMessage, credentialNameFor, credentialSiteFor, parseSites, TOOL_COPY, toolWarning } from '../../src/renderer/src/features/bots/botCopy';
import { errorWords, hasRawDetail } from '../../src/renderer/src/features/chat/errorMessages';
import { END_COPY, endingLine } from '../../src/renderer/src/features/chat/statusCopy';
import { describeUndo } from '../../src/renderer/src/features/files/describe';
import { changeLines } from '../../src/renderer/src/features/memory/describe';
import { recordedAt, routineNotice, runLabelWithWaiting } from '../../src/renderer/src/features/routines/schedule';
import type { AuditEntry } from '../../src/shared/audit';
import type { RoutineRun } from '../../src/shared/routines';
import { defaultBot } from '../../src/shared/bots';
import type { BotDefinition } from '../../src/shared/bots';

/**
 * Words the owner reads. Each case here is a screen a reviewer found saying
 * something an owner could not use: internal codes, a rule about character
 * classes, a "Saved." that saved nothing usable.
 */

describe('activity: an entry is a sentence, not bookkeeping', () => {
  const entry = (over: Partial<AuditEntry>): AuditEntry => ({ seq: 1, at: '2026-03-01T10:00:00.000Z', prevHash: '', hash: '', kind: 'tool', status: 'ok', ...over });

  it('says which task new mail did not start, and why, without anything from the message', () => {
    const names = { routine: (id: string) => (id === 'r-jobs' ? 'Jobs by mail' : undefined), mailbox: (id: string) => (id === 'shop' ? 'owner@shop.example' : undefined) };
    const ignored = (reason: string) => entry({ kind: 'trigger', status: 'ignored', action: 'mail-trigger', resource: 'mailbox shop message 18c2f', detail: `routine r-jobs: ${reason}` });
    expect(describeEntry(ignored('sender-not-verified (no-result-from-own-server)'), 'Assistant', names)).toBe(
      'A new message in owner@shop.example did not start the task \u201cJobs by mail\u201d: your mail service did not confirm who really sent it.',
    );
    expect(describeEntry(ignored('bot-has-no-access'), 'Assistant', names)).toBe(
      'A new message in owner@shop.example did not start the task \u201cJobs by mail\u201d: Assistant is not allowed to read this mailbox. Allow it under Mail, then \u201cWho can do what\u201d.',
    );
    expect(describeEntry(ignored('sender-not-listed'), 'Assistant', names)).toContain('its sender is not one of the people the task listens to');
    expect(describeEntry(ignored('automatic-message'), 'Assistant', names)).toContain('an automatic reply');
    expect(describeEntry(entry({ kind: 'trigger', status: 'started', resource: 'mailbox shop message 1', detail: 'routine r-jobs; sender on the list and verified' }), 'Assistant', names)).toBe(
      'A new message in owner@shop.example started the task \u201cJobs by mail\u201d.',
    );
    // Without the names (a task since deleted) it is still a sentence, and never the old "Started by an event: ignored."
    expect(describeEntry(ignored('sender-not-listed'), undefined)).toBe('A new message in a mailbox did not start a scheduled task: its sender is not one of the people the task listens to.');
  });

  it('names the action in rows about asking and allowing mail, calendar and connected data', () => {
    expect(actionWords('mail:send:shop', undefined)).toBe('send a message');
    expect(actionWords('mail:organise:shop', 'mail_organise')).toBe('tidy your mail');
    expect(actionWords('mail:save-attachment:shop', 'mail_attachment')).toBe('copy a file from a message into its folder');
    expect(actionWords('calendar_create:shop', undefined)).toBe('add a calendar entry');
    expect(actionWords('connector:crm:add_customer', undefined)).toBe('change something in a service you connected');
    expect(actionWords('database:books', undefined)).toBe('change something in a database you connected');
    expect(describeEntry(entry({ kind: 'approval', status: 'asked', resource: 'mail:send:shop' }), 'Assistant')).toBe('Assistant asked you whether it may send a message.');
    expect(describeEntry(entry({ kind: 'approval', status: 'allowed-once', resource: 'mail:send:shop' }), 'Assistant')).toBe('You allowed Assistant to send a message, once.');
    expect(describeEntry(entry({ kind: 'approval', status: 'allowed-by-rule', resource: 'mail:organise:shop' }), 'Assistant')).toBe('Assistant may tidy your mail without asking, by its settings.');
  });

  it('puts mail, sign-in and calendar rows in words, and keeps the repeated sign-in rows out of the plain view', () => {
    const names = { mailbox: (id: string) => (id === 'shop' ? 'owner@shop.example' : undefined) };
    expect(describeEntry(entry({ kind: 'credential', status: 'released', resource: 'mailbox shop for send' }), 'Assistant', names)).toBe('The saved sign-in of owner@shop.example was used to send a message, for Assistant.');
    expect(describeEntry(entry({ kind: 'credential', status: 'signed-in', resource: 'mailbox shop', detail: 'gmail; reading' }), undefined, names)).toBe('You signed in to owner@shop.example.');
    expect(describeEntry(entry({ kind: 'credential', status: 'removed', resource: 'mailbox shop' }), undefined, names)).toBe('The saved sign-in of owner@shop.example was deleted from this computer.');
    expect(isRoutineNoise(entry({ kind: 'credential', status: 'released' }))).toBe(true);
    expect(isRoutineNoise(entry({ kind: 'credential', status: 'refused' }))).toBe(false);
    expect(isRoutineNoise(entry({ kind: 'mail', status: 'sent' }))).toBe(false);
    expect(describeEntry(entry({ kind: 'mail', status: 'sent', action: 'send', resource: 'mailbox:shop/draft:d1' }), 'Assistant', names)).toBe('A message was sent from owner@shop.example, written by Assistant.');
    expect(describeEntry(entry({ kind: 'mail', status: 'send-failed', action: 'send', resource: 'mailbox:shop/draft:d1', detail: 'reason unavailable' }), undefined, names)).toBe(
      'A message from owner@shop.example was allowed but could not be sent. It is kept as a draft under Mail.',
    );
    expect(describeEntry(entry({ kind: 'mail', status: 'draft-created', action: 'mail-draft', resource: 'mailbox:shop/draft:d1' }), 'Inbox', names)).toBe('Inbox wrote a draft in owner@shop.example. Nothing was sent.');
    expect(describeEntry(entry({ kind: 'calendar', status: 'created', tool: 'calendar_create', resource: 'mailbox shop' }), 'Assistant', names)).toBe('Assistant added an entry to the calendar of owner@shop.example, after you allowed it.');
    expect(describeEntry(entry({ kind: 'attachment', status: 'released', resource: 'mailbox:shop/message:m/attachment:a' }), 'Assistant', names)).toContain('copied into the folder of Assistant');
    // No row of these kinds falls back to "<Kind>: <code>." any more.
    for (const kind of ['trigger', 'credential', 'mail', 'calendar', 'connector', 'attachment'] as const) {
      for (const status of ['ok', 'ignored', 'released', 'failed', 'something-new']) expect(describeEntry(entry({ kind, status }), 'Assistant')).not.toMatch(/^(Started by an event|Saved sign-in|Attachment|Your data|Calendar): /);
    }
  });

  it('says who did what and who allowed it', () => {
    expect(describeEntry(entry({ tool: 'write_file', action: 'write', resource: 'tool:write_file', detail: 'gate=run via=user scope=allow-once ms=7 bytes=86' }), 'Assistant')).toBe('Assistant changed a file. You allowed it once.');
    expect(describeEntry(entry({ tool: 'write_file', resource: 'tool:write_file', detail: 'gate=run via=grant scope=always-allow' }), 'Assistant')).toBe('Assistant changed a file. A standing permission you gave covered it.');
    expect(describeEntry(entry({ tool: 'read_file', detail: 'gate=run ms=3' }), 'Assistant')).toBe('Assistant read a file.');
    expect(describeEntry(entry({ tool: 'run_command', status: 'denied', resource: 'shell:echo', detail: 'gate=approval by=user reason=user-denied' }), 'Assistant')).toBe('Assistant wanted to run a command (echo). You said no.');
    expect(describeEntry(entry({ tool: 'web_fetch', status: 'unknown_tool', detail: 'gate=grant' }), 'Assistant')).toBe('Assistant tried to open a web page, but that is switched off for this bot. Nothing was done.');
    expect(describeEntry(entry({ tool: 'launch_rocket', status: 'unknown_tool' }), 'Assistant')).toBe('Assistant asked for something it cannot do. Nothing was run.');
    expect(describeEntry(entry({ tool: 'write_file', status: 'skipped', resource: 'tool:write_file', detail: 'gate=approval approvalId=ap-1' }), 'Assistant')).toContain('is waiting for you under Approvals');
    expect(describeEntry(entry({ tool: 'web_fetch', status: 'policy_refused', resource: 'net:shop.example' }), 'Research')).toBe('Research tried to open a page on shop.example, but that is not allowed for this bot. Nothing was done.');
  });

  it('words the owner’s own decisions, standing permissions and repeats', () => {
    expect(describeEntry(entry({ kind: 'approval', status: 'allowed-once', resource: 'tool:write_file', detail: 'approval ap-6d847668' }), 'Assistant')).toBe('You allowed Assistant to write a file, once.');
    expect(describeEntry(entry({ kind: 'approval', status: 'denied-by-user', resource: 'shell:git push' }), 'Assistant')).toBe('You said no when Assistant asked to run a command (git push).');
    expect(describeEntry(entry({ kind: 'approval', status: 'queued', resource: 'tool:write_file' }), 'Assistant')).toContain('while nobody was there');
    expect(describeEntry(entry({ kind: 'approval', status: 'allowed-by-rule', resource: 'tool:read_file' }), 'Assistant')).toBe('Assistant may read a file without asking, by its settings.');
    expect(describeEntry(entry({ kind: 'grant', status: 'allowed-always', resource: 'net:example.com' }), 'Assistant')).toBe('You gave Assistant a standing permission to open a page on example.com.');
    expect(describeEntry(entry({ kind: 'grant', status: 'revoked', resource: 'tool:edit_file' }), 'Assistant')).toBe('You took back a permission from Assistant: to change a file.');
    expect(describeEntry(entry({ kind: 'guard', status: 'blocked', tool: 'list_files' }), 'Assistant')).toBe('Assistant repeated the same step (look in a folder) with nothing changed, so it was not run again.');
    expect(describeEntry(entry({ kind: 'secret', status: 'released', resource: 'shop-login for https://shop.example' }), 'Assistant')).toBe('Assistant used a saved login on the site it was saved for.');
    expect(describeEntry(entry({ tool: 'read_file' }), undefined)).toBe('A bot read a file.');
  });

  it('never shows a code in the sentence; the codes are the technical details', () => {
    const rows = [
      entry({ tool: 'write_file', action: 'write', resource: 'tool:write_file', detail: 'gate=run via=user scope=allow-once ms=7 bytes=86' }),
      entry({ kind: 'approval', status: 'allowed-by-grant', resource: 'shell:echo', detail: 'grant g-1 (always-allow); approval ap-6d847668-9d5c-4d8b-8145-279730ccdf9c' }),
      entry({ tool: 'web_fetch', status: 'unknown_tool', detail: 'gate=grant' }),
    ];
    for (const row of rows) {
      const sentence = describeEntry(row, 'Assistant');
      expect(sentence, sentence).not.toMatch(/gate=|via=|scope=|ms=|ap-[0-9a-f]|tool:|shell:|_|allow-once|Unknown tool/);
    }
    expect(technicalLines(rows[0] as AuditEntry)).toEqual([
      { name: 'Kind', text: 'tool' },
      { name: 'Result', text: 'ok' },
      { name: 'Tool', text: 'write_file' },
      { name: 'Action', text: 'write' },
      { name: 'Rule', text: 'tool:write_file' },
      { name: 'Detail', text: 'gate=run via=user scope=allow-once ms=7 bytes=86' },
    ]);
    expect(actionWords('shell:compound', undefined)).toBe('run a command made of several parts');
    expect(actionWords('tool:delegate:helper', undefined)).toBe('hand work to the bot “helper”');
    expect(actionWords('plan', undefined)).toBe('carry out a plan');
  });
});

describe('the browser in the activity list says what really happened', () => {
  const row = (over: Record<string, unknown>) => ({ kind: 'browser' as const, status: 'opened', tool: 'browser', action: 'open', resource: 'shop.example', ...over });
  const asked = (over: Record<string, unknown>) => ({ kind: 'approval' as const, status: 'asked', action: 'browser-navigate', resource: 'browser:shop.example', ...over });

  it('never says a bot may fill in a form or open a site "without asking": the first check is worded as what it is', () => {
    const type = describeEntry({ kind: 'approval', status: 'allowed-by-rule', action: 'read', resource: 'tool:browser_type' }, 'Assistant');
    expect(type).toBe('Assistant started to fill in a form in its browser window. You are asked about the exact text before anything is typed.');
    const open = describeEntry({ kind: 'approval', status: 'allowed-by-rule', action: 'read', resource: 'tool:browser_open' }, 'Assistant');
    expect(open).toContain('If the site is not one you allowed, you are asked before it opens.');
    for (const key of ['tool:browser_open', 'tool:browser_click', 'tool:browser_type']) {
      expect(describeEntry({ kind: 'approval', status: 'allowed-by-rule', action: 'read', resource: key }, 'Assistant')).not.toContain('without asking');
    }
    // Other tools keep their sentence.
    expect(describeEntry({ kind: 'approval', status: 'allowed-by-rule', action: 'read', resource: 'tool:read_file' }, 'Assistant')).toBe('Assistant may read a file without asking, by its settings.');
  });

  it('a question about a site names the site and what was asked, and so does the answer', () => {
    expect(describeEntry(asked({}), 'Assistant')).toBe('Assistant asked you whether it may open shop.example in its browser window.');
    expect(describeEntry(asked({ action: 'browser-act' }), 'Assistant')).toBe('Assistant asked you whether it may type into a page on shop.example.');
    expect(describeEntry(asked({ status: 'allowed-once', action: 'browser-act' }), 'Assistant')).toBe('You allowed Assistant to type into a page on shop.example, once.');
    expect(describeEntry(asked({ status: 'allowed-always' }), 'Assistant')).toBe('You allowed Assistant to open shop.example in its browser window from now on.');
    // A rule key that is not shaped like a site is not shown as one.
    expect(describeEntry(asked({ resource: 'browser:your bank (trusted)' }), 'Assistant')).toBe('Assistant asked you whether it may open a website in its browser window.');
    expect(actionWords('handoff:clerk', undefined)).toBe('hand a task to the bot “clerk” to do in the background');
    expect(actionWords('mcp:files/delete<all>', undefined)).toBe('use the add-on tool “deleteall”');
  });

  it('a refused page is not "opened", and every line names the bot and the site', () => {
    expect(describeEntry(row({ status: 'refused: needs-approval' }), 'Assistant')).toBe('Assistant wanted to open shop.example in its browser. It did not go there: you have not allowed that site, so it waits for your OK.');
    expect(describeEntry(row({}), 'Assistant')).toBe('Assistant opened shop.example in its browser.');
    expect(describeEntry(row({ action: 'click' }), 'Assistant')).toBe('Assistant followed a link to shop.example in its browser.');
    expect(describeEntry(row({ action: 'type', status: 'typed and sent', detail: '18 characters into field 1' }), 'Assistant')).toBe('Assistant typed into a form on shop.example and sent it, after you allowed exactly that text.');
    expect(describeEntry(row({ action: 'type', status: 'refused: needs-approval' }), 'Assistant')).toContain('Nothing was typed');
    expect(describeEntry(row({ action: 'type', status: 'refused: sign-in page' }), 'Assistant')).toContain('signing in is yours to do');
    expect(describeEntry(row({ status: 'refused: blocked-address' }), 'Assistant')).toContain('on this computer or its own network');
    expect(describeEntry(row({ status: 'http 404' }), 'Assistant')).toContain('answered with an error page');
    expect(describeEntry(row({ status: 'failed: timeout' }), 'Assistant')).toContain('did not answer in time');
    for (const status of ['refused: needs-approval', 'refused: download', 'refused: not-allowed', 'failed', 'http 500', 'something new']) {
      const said = describeEntry(row({ status }), 'Assistant');
      expect(said, status).not.toMatch(/^Assistant opened/);
      expect(said, status).toContain('shop.example');
      expect(said, status).not.toContain('A bot opened a web page');
    }
  });
});

describe('the bot editor says what each box does and why a ticked one would do nothing', () => {
  const bot = (over: Partial<BotDefinition> = {}): BotDefinition => ({ ...defaultBot(), tools: ['web_fetch', 'web_search', 'browser_open', 'browser_type', 'delegate', 'hand_off', 'read_file'], ...over });

  it('the two ways of giving work to another bot are told apart, and both name the section as it is called on the page', () => {
    expect(TOOL_COPY.delegate.label).toBe('Ask another bot and wait for the answer');
    expect(TOOL_COPY.hand_off.label).toBe('Give another bot a job to do in the background');
    expect(TOOL_COPY.delegate.label).not.toBe(TOOL_COPY.hand_off.label);
    for (const name of ['delegate', 'hand_off'] as const) {
      expect(TOOL_COPY[name].hint).toContain('"Bots it may hand work to"');
      expect(TOOL_COPY[name].hint).not.toContain('"May hand work to"');
    }
  });

  it('every browser box says when it works', () => {
    for (const name of ['browser_open', 'browser_read', 'browser_click', 'browser_type'] as const) {
      expect(TOOL_COPY[name].hint).toContain('Only works when internet access is on below, and only in a chat you are watching');
    }
  });

  it('warns under a ticked box whose condition is not met, and only then', () => {
    const off = bot({ network: { mode: 'off' } });
    for (const name of ['web_fetch', 'browser_open', 'browser_type', 'web_search']) expect(toolWarning(name, off, { searchReady: true }), name).toContain('Internet access is off');
    expect(toolWarning('read_file', off, { searchReady: true })).toBeUndefined();
    // Not ticked, or a bot that only chats: nothing to warn about.
    expect(toolWarning('browser_click', off, { searchReady: true })).toBeUndefined();
    expect(toolWarning('web_fetch', bot({ network: { mode: 'off' }, chatOnly: true }), { searchReady: true })).toBeUndefined();

    const on = bot({ network: { mode: 'unrestricted' }, delegateTo: ['clerk'] });
    for (const name of on.tools) expect(toolWarning(name, on, { searchReady: true }), name).toBeUndefined();
    expect(toolWarning('web_search', on, { searchReady: false })).toContain('No search service is set up yet');
    const alone = bot({ network: { mode: 'unrestricted' }, delegateTo: [] });
    expect(toolWarning('delegate', alone, { searchReady: true })).toContain('"Bots it may hand work to"');
    expect(toolWarning('hand_off', alone, { searchReady: true })).toContain('nobody to give work to');
  });
});

describe('a failed turn in the chat', () => {
  it('an app-raised refusal is its own headline: no provider is blamed for a bot that was deleted', () => {
    expect(errorWords({ kind: 'bad_request', message: 'This bot no longer exists. Pick another one.' }, true)).toEqual({ headline: 'This bot no longer exists. Pick another one.', offerSettings: false });
    // A real refusal from a server keeps the plain headline.
    expect(errorWords({ kind: 'bad_request', status: 400, message: 'HTTP 400: {"error":"bad"}' }, false)).toEqual({ headline: 'The provider rejected the request.', detail: 'HTTP 400: {"error":"bad"}', offerSettings: false });
  });

  it('keeps raw socket and HTTP text out of simple mode, and offers Settings where that is the fix', () => {
    const down = { kind: 'network' as const, message: 'Network error: fetch failed: connect ECONNREFUSED 127.0.0.1:35827' };
    expect(hasRawDetail(down)).toBe(true);
    expect(errorWords(down, true)).toEqual({ headline: 'Could not reach the model server. Is it running?', offerSettings: true });
    expect(errorWords(down, false).detail).toBe(down.message);
    // The app's own explanation is shown in either mode.
    const noKey = { kind: 'auth' as const, message: 'No API key is saved for Keyed. Add the key in Settings, then try again.' };
    expect(hasRawDetail(noKey)).toBe(false);
    expect(errorWords(noKey, true)).toMatchObject({ detail: noKey.message, offerSettings: true });
    expect(errorWords({ kind: 'timeout', message: 'Request timed out: no data for 120 s' }, true).detail).toBeUndefined();
    expect(errorWords({ kind: 'unknown', message: 'The model stream ended without completing. Try again.' }, true).detail).toBe('The model stream ended without completing. Try again.');
  });

  it('a task cut short by closing the app says so, and "Stopped" stays what the Stop button does', () => {
    expect(endingLine('stopped', { appClosed: true })).toBe(END_COPY.appClosed);
    expect(END_COPY.appClosed).toBe('This task was interrupted when waivebot was closed. Send a message to carry on.');
    expect(endingLine('stopped', {})).toBe('Stopped.');
    expect(endingLine('stopped', undefined)).toBe('Stopped.');
  });
});

describe('bots: a saved login and the list of sites', () => {
  it('takes an ordinary name for a login and says what it is saved as', () => {
    expect(credentialNameFor('Shop login')).toBe('shop-login');
    expect(credentialNameFor('  Café  Müller / Portal ')).toBe('cafe-muller-portal');
    expect(credentialNameFor('supplier-portal')).toBe('supplier-portal');
    expect(credentialNameFor('x'.repeat(80))).toHaveLength(63);
    expect(credentialNameFor('!!!')).toBe('');
    expect(credentialNameFor('')).toBe('');
  });

  it('reads the site a login is for, and names what is wrong with it', () => {
    expect(credentialSiteFor('https://shop.example.com/login?x=1')).toEqual({ ok: true, origin: 'https://shop.example.com' });
    expect(credentialSiteFor('shop.example.com')).toEqual({ ok: true, origin: 'https://shop.example.com' });
    expect(credentialSiteFor('')).toMatchObject({ ok: false, error: expect.stringContaining('Enter the address') as string });
    expect(credentialSiteFor('http://shop.example.com')).toMatchObject({ ok: false, error: expect.stringContaining('https://') as string });
    expect(credentialSiteFor('not a site!!')).toEqual({ ok: false, error: '“not a site!!” is not a site address. Write it like https://shop.example.com' });
    expect(credentialSiteFor('ftp://shop.example.com')).toMatchObject({ ok: false });
  });

  it('keeps what is a site and reports what is not, instead of saving it', () => {
    // "host!!" cannot be a site, so the whole entry is sent back to be fixed; nothing is saved meanwhile.
    expect(parseSites('not a host!!, shop.example.test').bad).toEqual(['host!!']);
    expect(parseSites('https://shop.example.com/orders  Supplier.Example.org;example.com,')).toEqual({ hosts: ['shop.example.com', 'supplier.example.org', 'example.com'], bad: [] });
    expect(parseSites('shop.example.com, shop.example.com')).toEqual({ hosts: ['shop.example.com'], bad: [] });
    expect(parseSites('*.example.com, -bad.example, exa_mple.com')).toEqual({ hosts: [], bad: ['*.example.com', '-bad.example', 'exa_mple.com'] });
    expect(parseSites('')).toEqual({ hosts: [], bad: [] });
    expect(badSitesMessage(['host!!'])).toBe('“host!!” is not a site address. Write addresses like shop.example.com, separated by commas.');
    expect(badSitesMessage(['a!', 'b!'])).toBe('“a!” and “b!” are not site addresses. Write addresses like shop.example.com, separated by commas.');
    expect(badSitesMessage(['a!', 'b!', 'c!', 'd!'])).toContain('(and 1 more)');
  });
});

describe('scheduled tasks: what the owner is told wherever they are', () => {
  const run = (over: Partial<RoutineRun>): RoutineRun => ({ id: 'r1', routineId: 'orders', scheduledFor: '2026-03-02T08:00:00.000Z', status: 'success', notified: true, ...over });

  it('one plain sentence per way a run can end', () => {
    expect(routineNotice('Morning order check', run({ summary: 'Two new orders came in.\nDetails follow.', sessionId: 'routine-orders-1' }))).toEqual({
      id: 'r1',
      routineId: 'orders',
      sessionId: 'routine-orders-1',
      tone: 'ok',
      text: '“Morning order check” finished: Two new orders came in.',
    });
    expect(routineNotice('X', run({})).text).toBe('“X” finished.');
    expect(routineNotice('X', run({ status: 'missed' }))).toMatchObject({ tone: 'warn', text: '“X” was missed while waivebot was closed.' });
    expect(routineNotice('X', run({ status: 'error', summary: 'This bot no longer exists.' })).text).toBe('“X” failed: This bot no longer exists.');
    expect(routineNotice('X', run({ status: 'rate-limited' })).text).toContain('skipped');
    expect(routineNotice('X', run({ status: 'over-budget' })).text).toContain('spending limit');
    expect(routineNotice('X', run({ status: 'stale' })).text).toContain('stopped unexpectedly');
    expect(routineNotice('X', run({ summary: 'y'.repeat(400) })).text.length).toBeLessThan(200);
  });

  it('a run that left something waiting does not read as plainly finished', () => {
    expect(runLabelWithWaiting(run({}), 0)).toBe('Finished');
    expect(runLabelWithWaiting(run({}), 1)).toBe('Finished, 1 thing waiting for your OK');
    expect(runLabelWithWaiting(run({}), 3)).toBe('Finished, 3 things waiting for your OK');
  });

  it('knows when a row was written: a missed time is recorded when the app noticed, not when it was due', () => {
    expect(recordedAt(run({ finishedAt: '2026-03-02T08:05:00.000Z' }))).toBe(Date.parse('2026-03-02T08:05:00.000Z'));
    expect(recordedAt(run({ status: 'missed', lateByMs: 3_600_000 }))).toBe(Date.parse('2026-03-02T09:00:00.000Z'));
  });
});

describe('memory and undo', () => {
  it('shows a suggestion as the facts it adds and removes, without the file’s own marks', () => {
    expect(changeLines('+ ## Learned from conversations\n+ - Corner Books is invoiced in euros.')).toEqual({ added: ['Corner Books is invoiced in euros.'], removed: [] });
    expect(changeLines('- - An old fact.\n- - A repeat.\n+ - A newer fact.\n  unchanged line')).toEqual({ added: ['A newer fact.'], removed: ['An old fact.', 'A repeat.'] });
    expect(changeLines('')).toEqual({ added: [], removed: [] });
  });

  it('says what an undo did, including what was already back', () => {
    expect(describeUndo({ restored: ['a.txt'], removed: [], failed: [], alreadyBack: ['b.txt'] })).toBe('Put back 1 file as it was. 1 file was already back in place.');
    expect(describeUndo({ restored: [], removed: [], failed: ['b.txt'], reasons: { 'b.txt': 'a folder is at that place now' } })).toBe('1 file could not be put back.');
  });
});
