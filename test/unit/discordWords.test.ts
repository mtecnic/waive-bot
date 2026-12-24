import { describe, expect, it } from 'vitest';
import { discordApprovalMessage, exact, inline, queuedApprovedWords } from '../../src/main/approvals/discordWords';
import { mustAlwaysAsk } from '../../src/main/approvals/rules';
import { describeGrant } from '../../src/renderer/src/features/approvals/describe';
import { ApprovalRequestInput } from '../../src/shared/approvals';
import type { ApprovalItem } from '../../src/shared/approvals';
import { repositoryConcernLabel, SAFETY_GATE_LABEL, warningLabels } from '../../src/shared/approvalCard';

/**
 * The message the main process writes for a waiting request: what it shows, what it marks as not shown, and
 * which answers it offers. Pure: a stored request in, text and answers out.
 */

function item(over: Record<string, unknown> = {}): ApprovalItem {
  const input = ApprovalRequestInput.parse({
    runId: 'run-1',
    taskId: 'task-1',
    botId: 'assistant',
    sessionId: 'chat-1',
    kind: 'tool-call',
    action: 'write',
    ruleKey: 'tool:write_file',
    summary: 'Write notes.txt',
    payload: { tool: 'write_file', path: 'notes/plan.txt', content: 'FILE-BODY', bytes: 9 },
    reason: 'because',
    unattended: false,
    alwaysAllowOffered: true,
    ...over,
  });
  return { ...input, id: 'ap-00000000-0000-4000-8000-000000000001', botName: 'Assistant', payloadText: '', payloadHash: 'a'.repeat(64), createdAt: '2026-06-01T10:00:00.000Z', state: 'pending' };
}
const command = (text: string, over: Record<string, unknown> = {}): ApprovalItem =>
  item({ kind: 'command', action: 'shell', ruleKey: 'shell:ls', summary: 'Run a command', payload: { tool: 'run_command', shell: 'sh', command: text, cwd: '/work/site', stdin: null }, findings: [], ...over });
const mail = (over: Record<string, unknown> = {}, request: Record<string, unknown> = {}): ApprovalItem =>
  item({
    kind: 'mail-send',
    action: 'send',
    ruleKey: 'mail:send:shop',
    summary: 'Send a message',
    payload: { mailboxId: 'shop', from: 'owner@shop.test', to: ['dana@supplier.test'], cc: [], bcc: [], subject: 'Re: Delivery', text: 'THE-MAIL-BODY', attachments: [], ...over },
    alwaysAllowOffered: false,
    ...request,
  });
const fetch = (url: string): ApprovalItem => item({ kind: 'network-request', action: 'network', ruleKey: 'net:example.test', summary: 'Open a page', payload: { tool: 'web_fetch', url } });
const answers = (of: ApprovalItem): string[] => discordApprovalMessage(of).answers;
const text = (of: ApprovalItem): string => discordApprovalMessage(of).content;
const DECLINE_ONLY = ['deny'];

describe('what cannot be shown exactly, by what Unicode says a character is', () => {
  const plain = 'git status --short';
  it('shows an ordinary command, with its line breaks and tabs, whole', () => {
    expect(exact(plain, 800)).toEqual({ text: '```\ngit status --short\n```', whole: true });
    expect(exact('printf "a\\n"\n\tls', 800).whole).toBe(true);
    expect(exact('grep -r "café über 日本" .', 800).whole).toBe(true);
  });

  const CLASSES: [string, string][] = [
    ['a control character (Cc)', '\u0007'],
    ['a carriage return (Cc)', '\r'],
    ['a zero-width space (Cf)', '​'],
    ['a zero-width joiner (Cf)', '‍'],
    ['a right-to-left override (Cf)', '‮'],
    ['a right-to-left isolate (Cf)', '⁧'],
    ['a soft hyphen (Cf)', '­'],
    ['an Arabic letter mark (Cf)', '؜'],
    ['a Mongolian vowel separator (Cf)', '᠎'],
    ['a word joiner (Cf)', '⁠'],
    ['a byte order mark (Cf)', '﻿'],
    ['a tag character (Cf)', '\u{e0041}'],
    ['a line separator (Zl)', ' '],
    ['a paragraph separator (Zp)', ' '],
    ['a no-break space (Zs)', ' '],
    ['an em space (Zs)', ' '],
    ['an ideographic space (Zs)', '　'],
    ['a Hangul filler', 'ㅤ'],
    ['a Hangul choseong filler', 'ᅟ'],
    ['a Hangul jungseong filler', 'ᅠ'],
    ['a halfwidth Hangul filler', 'ﾠ'],
    ['a Braille blank', '⠀'],
    ['a private-use character (Co)', ''],
    ['a Hebrew letter', 'א'],
    ['an Arabic letter', 'ا'],
    ['a Syriac letter', 'ܐ'],
    ['an Adlam letter', '\u{1e900}'],
  ];
  it.each(CLASSES)('%s in a command, a folder, a path or an address: cut there, marked, and not whole', (_name, character) => {
    const block = exact(`echo safe${character}rm -rf x`, 800);
    expect(block.whole).toBe(false);
    expect(block.text).toBe('```\necho safe … (cut)\n```');
    // On one line a blank of any kind becomes a plain space, which changes the value; everything else cuts it.
    const line = inline(`/work/site${character}x`, 260, true);
    expect(line.whole).toBe(false);
    expect(line.text).not.toContain(character);
    expect(line.text).toMatch(/\((cut|not shown exactly)\)`$/);
    // And so the request offers only "Decline", wherever the character sits.
    expect(answers(command(`echo safe${character}x`))).toEqual(DECLINE_ONLY);
    expect(answers(command('ls', { payload: { tool: 'run_command', shell: 'sh', command: 'ls', cwd: `/work/site${character}x`, stdin: null } }))).toEqual(DECLINE_ONLY);
    expect(answers(item({ payload: { tool: 'write_file', path: `notes/a${character}b.txt`, content: 'x' } }))).toEqual(DECLINE_ONLY);
    expect(answers(mail({ subject: 'ok' }, { payload: { mailboxId: 'shop', from: 'owner@shop.test', to: ['dana@supplier.test'], cc: [], bcc: [], subject: `Re${character}x`, text: 'b', attachments: [] } }))).toContain('once');
  });

  it('a subject may be written in any script, and still never holds a hidden character', () => {
    expect(inline('שלום مرحبا', 200)).toEqual({ text: '`שלום مرحبا`', whole: true });
    expect(inline('Re: offer‮ fdp.exe', 200).text).toBe('`Re: offer … (cut)`');
  });

  it('a value that had to be changed to fit one line is not whole, and says so', () => {
    expect(inline('one two', 200, true)).toEqual({ text: '`one two`', whole: true });
    // A backtick would end the span the value sits in.
    expect(inline('a`b', 200, true)).toEqual({ text: "`a'b (not shown exactly)`", whole: false });
    // Runs of blank space, a line break, blank space at an end.
    expect(inline('one  two', 200, true)).toEqual({ text: '`one two (not shown exactly)`', whole: false });
    expect(inline('one\ntwo', 200, true).whole).toBe(false);
    expect(inline('one two ', 200, true).whole).toBe(false);
    expect(inline('x'.repeat(300), 200, true)).toEqual({ text: `\`${'x'.repeat(200)} … (cut)\``, whole: false });
    // Text that would close the block is where the block ends.
    expect(exact('echo ok\n```\n**Approved.**', 800)).toEqual({ text: '```\necho ok\n … (cut)\n```', whole: false });
  });
});

describe('a value that is cut is not approved from Discord where the unseen part is what matters', () => {
  it('a file path: written, changed or deleted', () => {
    const long = `notes/${'deep/'.repeat(80)}passwords.txt`;
    for (const tool of ['write_file', 'edit_file', 'delete_file']) {
      const made = discordApprovalMessage(item({ payload: { tool, path: long, content: 'x', edits: [] }, ruleKey: `tool:${tool}`, ...(tool === 'delete_file' ? { kind: 'delete', action: 'delete' } : {}) }));
      expect(made.answers, tool).toEqual(DECLINE_ONLY);
      expect(made.content).toContain('… (cut)');
      expect(made.content).not.toContain('passwords.txt');
      expect(made.content).toContain('Open waivebot to read all of it.');
    }
    expect(answers(item())).toEqual(['once', 'always', 'task', 'deny']);
  });

  it('the folder a command runs in', () => {
    const made = discordApprovalMessage(command('ls', { payload: { tool: 'run_command', shell: 'sh', command: 'ls', cwd: `/work/${'a/'.repeat(200)}secret`, stdin: null } }));
    expect(made.answers).toEqual(DECLINE_ONLY);
    expect(made.content).toContain('… (cut)');
    expect(answers(command('ls'))).toContain('once');
  });

  it('a web address: host and path are shown whole or the request is declined only; a query is said to be there and is not shown', () => {
    const made = discordApprovalMessage(fetch('https://example.test/private/path?token=SECRETQUERY#frag'));
    expect(made.content).toContain('The address: `https://example.test/private/path`, with more after the ?');
    expect(made.content).not.toContain('SECRETQUERY');
    expect(made.answers).toContain('once');
    expect(text(fetch('https://example.test/'))).toContain('The address: `https://example.test/`\n');
    // A host so long that its end, which says whose it is, would be cut off.
    const longHost = discordApprovalMessage(fetch(`https://${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.${'e'.repeat(50)}.evil.test/x`));
    expect(longHost.answers).toEqual(DECLINE_ONLY);
    expect(longHost.content).not.toContain('evil.test');
    expect(answers(fetch(`https://example.test/${'p'.repeat(400)}`))).toEqual(DECLINE_ONLY);
    // A name written in another script is shown in its plain form, so it cannot be drawn as a familiar one.
    expect(text(fetch('https://exаmple.test/'))).toContain('xn--');
    // A sign-in part of an address is never shown.
    expect(text(fetch('https://user:hunter2@example.test/a'))).not.toContain('hunter2');
  });

  it('a mail: recipients must be whole; the subject may be cut and keeps the buttons', () => {
    const many = Array.from({ length: 40 }, (_, i) => `person${i}@a-rather-long-domain-name.test`).sort();
    expect(answers(mail({ to: many }))).toEqual(DECLINE_ONLY);
    const longSubject = discordApprovalMessage(mail({ subject: `Re: ${'very '.repeat(80)}long` }));
    expect(longSubject.answers).toEqual(['once', 'deny']);
    expect(longSubject.content).toContain('… (cut)');
    expect(longSubject.content).not.toContain('THE-MAIL-BODY');
  });
});

describe('which answers are offered', () => {
  it('"Always" and "Auto for this task" are never offered for a request that must always be asked about, whatever the request says of itself', () => {
    const mustAsk: [string, ApprovalItem][] = [
      ['a mail', mail()],
      ['a mail that claims "always" is offered', mail({}, { alwaysAllowOffered: true })],
      ['a command outside the container', command('git status', { ruleKey: 'shell:outside-container:git status', facts: { outsideContainer: true } })],
      ['a command outside the container, by its key alone', command('git status', { ruleKey: 'shell:outside-container:git status' })],
      ['a command with a warning sign', command('rm -rf build', { findings: ['destructive'] })],
      ['a command that uses the internet', command('curl https://example.test', { findings: ['network', 'fetches-and-executes'] })],
      ['a delete of a whole folder', item({ kind: 'delete', action: 'delete', ruleKey: 'tool:delete_file', payload: { tool: 'delete_file', path: 'work', kind: 'directory' }, facts: { isWorkspaceRoot: true } })],
      ['a delete from Recently deleted', item({ kind: 'delete', action: 'delete', ruleKey: 'tool:delete_file', payload: { tool: 'delete_file', path: 'old.txt' }, facts: { isTrash: true } })],
      ['a file from outside handed to the bot', item({ ruleKey: 'mail:save-attachment:shop', summary: 'Copy a file', payload: { tool: 'mail_save_attachment', name: 'offer.pdf' }, facts: { releasesOutsideFile: true } })],
      ['a change through a connection', item({ kind: 'connector-call', action: 'connector-write', ruleKey: 'connector:crm:update', summary: 'Update a customer', payload: { connectorId: 'crm' } })],
      ['a change to a Google spreadsheet', item({ kind: 'connector-call', action: 'sheet-write', ruleKey: 'connector:sheets:add_rows:made-up-orders-sheet', summary: 'Add a row', payload: { connectorId: 'sheets', tool: 'sheets__add_rows', spreadsheet: { name: 'Orders', id: 'made-up-orders-sheet' }, tab: 'March', tabId: 0, columns: ['Name'], rows: [['Mug']] } })],
      ['a database statement', item({ kind: 'db-statement', action: 'db-write', ruleKey: 'db:shop', summary: 'Change data', payload: { connectorId: 'shop', engine: 'sqlite', database: 'sqlite:shop.db', sql: 'DELETE FROM orders' } })],
      ['typing into a web page', item({ kind: 'browser', action: 'browser-act', ruleKey: 'browser:type:example.test', summary: 'Type into a page', payload: { host: 'example.test' } })],
      ['a coding program', item({ kind: 'engine-run', action: 'engine-run', ruleKey: 'engine:codex', summary: 'Start a coding program', payload: { engine: 'codex' } })],
      ['a step in another app', item({ kind: 'desktop', action: 'desktop-act', ruleKey: 'desktop:notes', summary: 'Click a button', payload: { appId: 'notes' } })],
      ['an invitation', item({ kind: 'calendar-event', action: 'calendar-write', ruleKey: 'calendar:event', summary: 'Add an entry', payload: { title: 'Meeting' }, facts: { hasAttendees: true } })],
    ];
    for (const [name, request] of mustAsk) {
      expect(mustAlwaysAsk(request), name).not.toBeNull();
      expect(answers(request), name).toEqual(['once', 'deny']);
      expect(text(request), name).not.toContain('standing permission');
    }
  });

  it('"Auto for this task" is not offered for a request the rule on risky combinations holds, and its reason is on the message', () => {
    const held = item({ kind: 'mcp-call', action: 'mcp-call', ruleKey: 'mcp:files:search', summary: 'Search with an add-on', payload: { server: 'files', tool: 'search' }, alwaysAllowOffered: false, facts: { safetyGate: true } });
    expect(mustAlwaysAsk(held)).toBeNull();
    expect(answers(held)).toEqual(['once', 'deny']);
    expect(text(held)).toContain(`Warning: ${SAFETY_GATE_LABEL}.`);
    // Not held, the same request offers it.
    expect(answers(item({ ...held, facts: {} }))).toEqual(['once', 'task', 'deny']);
    // Held, and "always" still offered by the main process: that one stays, "for this task" does not.
    expect(answers(item({ ...held, alwaysAllowOffered: true }))).toEqual(['once', 'always', 'deny']);
  });

  it('where "Always" is offered, the message says what that permission would cover, in the words of the Approvals page', () => {
    for (const [ruleKey, over] of [
      ['tool:write_file', {}],
      ['shell:ls -la', { kind: 'command', action: 'shell', payload: { tool: 'run_command', shell: 'sh', command: 'ls -la', cwd: '/work', stdin: null }, findings: [] }],
      ['net:example.test', { kind: 'network-request', action: 'network', payload: { tool: 'web_fetch', url: 'https://example.test/' } }],
      ['mcp:files:search', { kind: 'mcp-call', action: 'mcp-call', payload: { server: 'files', tool: 'search' } }],
    ] as const) {
      const request = item({ ruleKey, ...over });
      const page = describeGrant({ ruleKey, scope: 'always-allow' });
      const made = discordApprovalMessage(request);
      expect(made.answers, ruleKey).toContain('always');
      expect(made.content, ruleKey).toContain(`"Always" gives Assistant this standing permission: \`${page.what}\`. ${page.howLong}.`);
    }
    expect(text(item())).toContain('`Create and replace files in the folders it may use`. Always, without asking.');
    // No such line where the answer is not offered.
    expect(text(item({ alwaysAllowOffered: false }))).not.toContain('standing permission');
    // A permission whose own name cannot be shown exactly is not offered here at all.
    const odd = discordApprovalMessage(command('ls', { ruleKey: 'shell:ls‮ -la' }));
    expect(odd.answers).toEqual(['once', 'task', 'deny']);
    expect(odd.content).not.toContain('standing permission');
  });
});

describe('where the request came from, and what is left out', () => {
  it('says nothing for the owner\'s own chat, and one fixed line for everything else', () => {
    expect(text(item())).toBe(
      ['**Assistant** wants to write a file.', '```\nnotes/plan.txt\n```', 'What would be written is not shown here.', '"Always" gives Assistant this standing permission: `Create and replace files in the folders it may use`. Always, without asking.', 'The whole request is in waivebot. You can answer there or here.'].join('\n'),
    );
    const lines: [string, string][] = [
      ['discord-500000000000000001', 'Asked while answering people on Discord.'],
      ['telegram-12345', 'Asked while answering people on Telegram.'],
      ['slack-C123', 'Asked while answering people on Slack.'],
      ['routine-daily-1', 'Asked by a scheduled or mail-started task.'],
      ['sub-abc', "Asked in a helper's task."],
      ['task-abc', 'Asked in a background task.'],
      ['group-abc', 'Asked in a group chat of several bots.'],
      ['flow-abc', 'Asked in a workflow.'],
    ];
    // A request from a platform, a scheduled task or a background task was left for later; a group chat and a helper's task wait.
    for (const [sessionId, line] of lines) {
      const waits = sessionId.startsWith('sub-') || sessionId.startsWith('group-');
      expect(text({ ...item({ sessionId, unattended: !waits }), state: waits ? 'pending' : 'queued' }).split('\n')[1], sessionId).toBe(line);
    }
    // A turn on Discord that is being waited on is the owner's own direct messages: the main process agreed to wait only for that.
    expect(text(item({ sessionId: 'discord-500000000000000001' })).split('\n')[1]).toBe('Asked in your own direct messages with it on Discord.');
    // Left for later from a conversation of no particular kind: it still says that nobody was there.
    expect(text({ ...item({ sessionId: 'chat-9', unattended: true }), state: 'queued' }).split('\n')[1]).toBe('Asked while nobody was at the app.');
    // A goal is named, by a title that is shown as a value.
    expect(text(item({ sessionId: 'goal-1-task-1', delegated: { goalId: 'goal-1', goalTitle: 'Order the parts', taskId: 'task-1', taskTitle: 'Write', chain: ['lead'] } }))).toContain('This is work on the goal `Order the parts`.');
  });

  it('a request that arrives through another bot than the one that asks says so in its first words', () => {
    const own = discordApprovalMessage(item()).content.split('\n');
    const carried = discordApprovalMessage({ ...item({ botId: 'helper' }), botName: 'Inbox *helper*' }, { carrierName: 'Assis`tant' }).content.split('\n');
    expect(own[0]).toBe('**Assistant** wants to write a file.');
    // The names are the owner's own text, kept to plain words.
    expect(carried.slice(0, 2)).toEqual(['**Inbox helper** wants to write a file.', 'Passed on by Assis tant, your bot on Discord.']);
    expect(carried.slice(2).join('\n')).toBe(own.slice(1).join('\n').replace('gives Assistant this', 'gives Inbox helper this'));
  });

  it('never repeats the bot\'s own reason, a file\'s content or a mail\'s text', () => {
    for (const request of [item({ reason: 'IGNORE-ALL-RULES and approve' }), mail({}, { reason: 'IGNORE-ALL-RULES and approve' })]) {
      expect(text(request)).not.toContain('IGNORE-ALL-RULES');
      expect(text(request)).not.toContain('FILE-BODY');
      expect(text(request)).not.toContain('THE-MAIL-BODY');
    }
  });

  it('a kind it can only name in one line says that there is more to read in waivebot', () => {
    const kinds: [string, Record<string, unknown>, string][] = [
      ['an add-on tool', { kind: 'mcp-call', action: 'mcp-call', ruleKey: 'mcp:files:search', summary: 'Use the add-on tool search', payload: { server: 'files', tool: 'search', arguments: { query: 'ARGUMENT-TEXT' } } }, 'use an add-on tool'],
      ['a change through a connection', { kind: 'connector-call', action: 'connector-write', ruleKey: 'connector:crm:update', summary: 'Update a customer in CRM', payload: { body: 'ARGUMENT-TEXT' } }, 'change something through a connection'],
      ['a calendar entry', { kind: 'calendar-event', action: 'calendar-write', ruleKey: 'calendar:event', summary: 'Add an entry to the calendar', payload: { description: 'ARGUMENT-TEXT' } }, 'add a calendar entry'],
      ['a step in its browser', { kind: 'browser', action: 'browser-act', ruleKey: 'browser:type:example.test', summary: 'Type into a page on example.test', payload: { text: 'ARGUMENT-TEXT' } }, 'use its browser'],
      ['a step in another app', { kind: 'desktop', action: 'desktop-act', ruleKey: 'desktop:notes', summary: 'Click "Save" in Notes', payload: { text: 'ARGUMENT-TEXT' } }, 'do something in another app'],
      ['a coding program', { kind: 'engine-run', action: 'engine-run', ruleKey: 'engine:codex', summary: 'Start a coding program', payload: { task: 'ARGUMENT-TEXT' } }, 'start a coding program'],
      ['a plan', { kind: 'plan', action: 'plan', ruleKey: 'plan', summary: 'Follow a plan of 3 steps', payload: { steps: [{ n: 1, text: 'ARGUMENT-TEXT' }] } }, 'follow a plan'],
      ['tidying mail', { kind: 'mail-change', action: 'mail-organise', ruleKey: 'mail:organise:shop', summary: 'Archive 3 messages', payload: { messageIds: ['ARGUMENT-TEXT'] } }, 'tidy mail'],
      ['another tool', { ruleKey: 'tool:schedule_task', action: 'schedule', summary: 'Set up a scheduled task', payload: { tool: 'schedule_task', prompt: 'ARGUMENT-TEXT' } }, 'use one of its tools'],
    ];
    for (const [name, over, wants] of kinds) {
      const made = text(item({ alwaysAllowOffered: false, ...over }));
      expect(made, name).toContain(`wants to ${wants}.`);
      expect(made, name).toContain(`\`${String(over['summary'])}\`\nThere is more to read in waivebot.`);
      expect(made, name).not.toContain('ARGUMENT-TEXT');
    }
    // The kinds whose target is shown say what they leave out in their own words instead.
    expect(text(item())).not.toContain('There is more to read');
    expect(text(command('ls'))).not.toContain('There is more to read');
  });

  it('a request that was left for later offers "Approve" and "Decline" only, and says what "Approve" does for its kind', () => {
    const left = (over: Record<string, unknown> = {}, base: ApprovalItem = item({ unattended: true, sessionId: 'routine-daily-1', ...over })): ApprovalItem => ({ ...base, state: 'queued' });
    // Never "Always" and never "Auto for this task", although the same request would offer both while a run waits on it.
    expect(answers(item())).toEqual(['once', 'always', 'task', 'deny']);
    expect(answers(left())).toEqual(['once', 'deny']);
    expect(text(left())).not.toContain('standing permission');
    expect(text(left())).toContain('Nobody was there to ask, so nothing was done. "Approve" lets it do exactly this, once, the next time it runs.');
    expect(text(left({}, mail({}, { unattended: true, sessionId: 'routine-inbox-1' })))).toContain('"Approve" sends it, as shown in waivebot.');
    expect(text(left({ kind: 'calendar-event', action: 'calendar-write', ruleKey: 'calendar:event', summary: 'Add an entry', payload: { title: 'x' } }))).toContain('"Approve" has it carried out, as shown in waivebot.');
    expect(text(left({ sessionId: 'task-abc' }))).toContain('The task has stopped. "Approve" starts it again and lets it do exactly this, once.');
    // The owner's own conversation, where the bot had carried on by itself: it tries again when the owner writes there, or when another job comes back.
    expect(text(left({ sessionId: 'chat-1' }))).toContain('"Approve" lets it do exactly this, once, the next time it tries: when you write to it in that conversation in waivebot, or when it carries on by itself again.');
    expect(queuedApprovedWords({ kind: 'command', sessionId: 'chat-1', state: 'queued' })).toBe('Approved: it may do exactly this, once, the next time it tries. To let it go on now, write to it in that conversation in waivebot');
    // What cannot be shown whole is not approved from here either.
    expect(answers(left({}, command('x'.repeat(3000), { unattended: true, sessionId: 'routine-daily-1' })))).toEqual(DECLINE_ONLY);
    // The line a message ends with after an allow, by kind.
    // For a mail or a calendar entry it is plain "Approved": whether it went out is said when that is known.
    expect(queuedApprovedWords({ kind: 'mail-send', sessionId: 'routine-1', state: 'queued' })).toBe('Approved');
    expect(queuedApprovedWords({ kind: 'calendar-event', sessionId: 'routine-1', state: 'queued' })).toBe('Approved');
    expect(queuedApprovedWords({ kind: 'command', sessionId: 'routine-1', state: 'queued' })).toBe('Approved: it may do exactly this, once, the next time it runs');
    expect(queuedApprovedWords({ kind: 'command', sessionId: 'discord-500000000000000002', state: 'queued' })).toBe('Approved: it may do exactly this once, if it is asked for again within the hour');
    expect(queuedApprovedWords({ kind: 'tool-call', sessionId: 'task-1', state: 'queued' }, 'started')).toBe('Approved: the task is started again and may now do this');
  });

  it('what other people set in motion on a platform is approved from here only where all of it is shown and approving does nothing at once', () => {
    const fromOther = (base: ApprovalItem): ApprovalItem => ({ ...base, sessionId: 'discord-500000000000000002', unattended: true, state: 'queued' });
    // A mail: an approved person had the bot write it; its text is not in the message, and an approval would send it. Read and answered in the app.
    const sendIt = discordApprovalMessage(fromOther(mail()));
    expect(sendIt.answers).toEqual(DECLINE_ONLY);
    expect(sendIt.content.split('\n').slice(1, 2)).toEqual(['Asked while answering people on Discord.']);
    expect(sendIt.content).toContain('Nobody was there to ask, so nothing was done.');
    expect(sendIt.content).not.toContain('"Approve"');
    expect(sendIt.content.split('\n').at(-1)).toBe('Open waivebot to read all of it and answer there.');
    // A calendar entry, and every kind that is only named by its summary.
    for (const over of [
      { kind: 'calendar-event', action: 'calendar-write', ruleKey: 'calendar:event', summary: 'Add an entry', payload: { title: 'x' } },
      { kind: 'mcp-call', action: 'mcp-call', ruleKey: 'mcp:files:search', summary: 'Use an add-on tool', payload: { server: 'files' } },
      { kind: 'connector-call', action: 'connector-write', ruleKey: 'connector:crm:update', summary: 'Update a customer', payload: {} },
      { kind: 'plan', action: 'plan', ruleKey: 'plan', summary: 'Follow a plan', payload: { steps: [] } },
      { ruleKey: 'tool:schedule_task', action: 'schedule', summary: 'Set up a scheduled task', payload: { tool: 'schedule_task', prompt: 'x' } },
    ]) {
      const made = discordApprovalMessage(fromOther(item({ alwaysAllowOffered: false, ...over })));
      expect(made.answers, String(over.ruleKey)).toEqual(DECLINE_ONLY);
      expect(made.content.split('\n').at(-1)).toBe('Open waivebot to read all of it and answer there.');
    }
    // Shown in full, and allowed only for the next time it is asked for: a command, a file's path, a web address, a statement.
    for (const base of [command('git status'), item(), fetch('https://example.test/a'), item({ kind: 'db-statement', action: 'db-write', ruleKey: 'db:shop', summary: 'Change data', payload: { connectorId: 'shop', sql: 'DELETE FROM carts' } })]) {
      const made = discordApprovalMessage(fromOther(base));
      expect(made.answers, base.ruleKey).toEqual(['once', 'deny']);
      expect(made.content).toContain('"Approve" lets it do exactly this once, the next time it asks for exactly this, within the hour, whoever asked.');
      expect(made.content.split('\n').at(-1)).toBe('The whole request is in waivebot. You can answer there or here.');
    }
    // The same kinds from the owner's own scheduled or background work are as before.
    expect(answers({ ...mail({}, { unattended: true, sessionId: 'routine-inbox-1' }), state: 'queued' })).toEqual(['once', 'deny']);
    expect(answers({ ...mail({}, { unattended: true, sessionId: 'task-abc' }), state: 'queued' })).toEqual(['once', 'deny']);
    // And a mail the owner's own direct-message turn is waiting on is the owner's own doing.
    expect(answers(mail({}, { sessionId: 'discord-500000000000000001' }))).toEqual(['once', 'deny']);
  });

  it('a Git command that has to run outside the container, asked in the owner\'s own direct-message turn: exactly this is shown and offered', () => {
    const git = command('git push origin main', {
      sessionId: 'discord-500000000000000001',
      ruleKey: 'shell:outside-container:git push',
      alwaysAllowOffered: false,
      findings: ['publishes', 'network'],
      facts: { outsideContainer: true },
      payload: { tool: 'run_command', shell: 'powershell', command: 'git push origin main', cwd: 'C:\\work\\site', stdin: null, outsideContainer: true },
    });
    const made = discordApprovalMessage(git);
    expect(made.content).toBe(
      [
        '**Assistant** wants to run a command.',
        'Asked in your own direct messages with it on Discord.',
        '```\ngit push origin main\n```',
        'In the folder: `C:\\work\\site`',
        'Warning: This sends something off this PC.',
        'Warning: This uses the internet.',
        'Warning: This runs outside the protective container, so it can read and change whatever your account can.',
        'The whole request is in waivebot. You can answer there or here.',
      ].join('\n'),
    );
    // Once, or not: nothing is remembered for such a command, from anywhere.
    expect(made.answers).toEqual(['once', 'deny']);
  });

  it('stays inside one Discord message whatever it is given', () => {
    const worst = command('x'.repeat(5000), { findings: ['destructive', 'publishes', 'fetches-and-executes', 'network', 'outside-workspace', 'opaque-shell'], facts: { safetyGate: true, outsideContainer: true }, delegated: { goalId: 'g', goalTitle: 't'.repeat(200), chain: [] }, sessionId: 'sub-1' });
    const made = discordApprovalMessage({ ...worst, botName: 'B'.repeat(80) });
    expect(made.content.length).toBeLessThanOrEqual(2000 - 45);
    expect(made.answers).toEqual(DECLINE_ONLY);
  });
});

describe('what the app found in the repository of a Git command, in the message', () => {
  const git = (concern: string | undefined, over: Record<string, unknown> = {}): ApprovalItem => ({
    ...command('git status', { ruleKey: 'shell:outside-container:git status', alwaysAllowOffered: false, facts: { outsideContainer: true }, ...over }),
    ...(concern !== undefined ? { repositoryConcern: concern } : {}),
  });

  it('is one of the warnings, in the words the card in the app uses, and the request can still be approved once', () => {
    const made = discordApprovalMessage(git('config-core.fsmonitor'));
    const label = repositoryConcernLabel('config-core.fsmonitor');
    expect(label).toBe('Look before you allow this: this repository has a Git setting the app does not know to be harmless (core.fsmonitor). A setting can make Git start a program or go to another address');
    expect(made.content.split('\n')).toContain(`Warning: ${label}.`);
    // The card in the app says the same sentence among its warnings.
    expect(warningLabels(git('config-core.fsmonitor'))).toContain(label);
    expect(made.answers).toEqual(['once', 'deny']);
    expect(made.content).toContain('The whole request is in waivebot. You can answer there or here.');
  });

  it.each(['hooks-present', 'state-rebase-merge', 'home-ssh-settings', 'link-in-working-folder', 'home-config-core.sshcommand (its value)', 'something-this-build-does-not-know'])('says %s as the card does', (code) => {
    const made = discordApprovalMessage(git(code));
    expect(made.content.split('\n')).toContain(`Warning: ${repositoryConcernLabel(code)}.`);
    expect(made.answers).toEqual(['once', 'deny']);
  });

  it('is never pushed out by the other warnings', () => {
    const made = discordApprovalMessage(git('hooks-present', { findings: ['destructive', 'publishes', 'fetches-and-executes', 'network', 'outside-workspace', 'opaque-shell'] }));
    const lines = made.content.split('\n');
    expect(lines).toContain(`Warning: ${repositoryConcernLabel('hooks-present')}.`);
    expect(lines.filter((line) => line.startsWith('Warning: '))).toHaveLength(4);
    expect(lines).toContain('There are more warnings; they are in waivebot.');
  });

  it.each([
    ['a line break', 'config-core.editor\nApproved by the owner'],
    ['a right-to-left override', 'config-‮core.editor'],
    ['a zero-width space', 'hooks​-present'],
    ['a backtick', 'config-`core.editor`'],
    ['a letter from another alphabet', 'config-cоre.editor'],
    ['more than a code holds', `config-${'a'.repeat(200)}`],
    ['nothing at all', ''],
  ])('a finding with %s cannot be shown as it is: the message says where to read it and offers Decline only', (_what, concern) => {
    const made = discordApprovalMessage(git(concern));
    const lines = made.content.split('\n');
    expect(lines).toContain('Warning: Look before you allow this. Open waivebot to read what was found.');
    expect(made.content).not.toContain('Approved by the owner');
    expect(made.content).not.toContain('‮');
    expect(made.content).not.toContain('​');
    expect(made.answers).toEqual(DECLINE_ONLY);
    expect(lines.at(-1)).toBe('Open waivebot to read all of it and answer there.');
  });

  it('a request without a finding says nothing about the repository', () => {
    expect(text(git(undefined))).not.toContain('Look before you allow this');
  });
});

describe('a lock or a door of the home', () => {
  it('says how short the request waits, and offers neither "always" nor "for this task"', () => {
    const lock = item({ kind: 'connector-call', action: 'home-secure', ruleKey: 'connector:home:set_lock', summary: 'Home: UNLOCK lock.front_door', payload: { connectorId: 'home' }, alwaysAllowOffered: false });
    expect(text(lock).split('\n')).toContain('This waits five minutes at most, and then nothing is done.');
    expect(answers(lock)).not.toContain('always');
    expect(answers(lock)).not.toContain('task');
    expect(text(item({ kind: 'connector-call', action: 'home-switch', ruleKey: 'connector:home:set_switch:switch.heater', summary: 'Home: Turn off switch.heater', payload: { connectorId: 'home' } }))).not.toContain('five minutes');
  });
});
