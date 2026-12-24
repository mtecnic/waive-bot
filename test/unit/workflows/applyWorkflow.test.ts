import { describe, expect, it } from 'vitest';
import { parseCron } from '../../../src/agent-host/scheduler/cron';
import { BUILTIN_TOOL_NAMES } from '../../../src/shared/tools';
import { grantFor, IMAP_LABEL_PATTERN } from '../../../src/shared/mail';
import { Routine } from '../../../src/shared/routines';
import { Settings } from '../../../src/shared/settings';
import { applyWorkflow, connectorReadTools, GOALS_BUILT, INBOX_LABELS, watchHostOf, WORKFLOW_TEMPLATES, workflowGaps, workflowTemplate } from '../../../src/shared/workflows';
import type { ApplyWorkflowResult, WorkflowId } from '../../../src/shared/workflows';

const base = (): Settings =>
  Settings.parse({
    mail: {
      mailboxes: [
        { id: 'office', label: 'Office', provider: 'imap', address: 'office@example.com', features: { organise: true, send: true, calendar: true }, dav: { calendarUrl: 'https://dav.example.com/', calendars: [{ href: 'https://dav.example.com/a/', name: 'A' }] }, grants: [{ botId: 'assistant', read: true, send: true }] },
        { id: 'second', label: 'Second', provider: 'gmail', address: 'second@example.com' },
      ],
    },
    connectors: [
      { kind: 'database', id: 'books', name: 'Bookkeeping', engine: 'sqlite', file: '/data/books.db', allowWrites: true },
      {
        kind: 'http-api',
        id: 'crm',
        name: 'Customers',
        baseUrl: 'https://crm.example.com',
        operations: [
          { name: 'list_customers', description: 'List', method: 'GET', path: '/customers', access: 'read' },
          { name: 'add_customer', description: 'Add', method: 'POST', path: '/customers', access: 'write' },
          { name: 'search', description: 'Search', method: 'POST', path: '/search', access: 'read', accessRaised: true },
        ],
      },
      { kind: 'database', id: 'off', name: 'Old', engine: 'sqlite', file: '/data/old.db', enabled: false },
    ],
  });

function applied(result: ApplyWorkflowResult): Extract<ApplyWorkflowResult, { ok: true }> {
  if (!result.ok) throw new Error(result.message);
  // Whatever comes back must be settings the app would accept and a routine the scheduler would.
  expect(Settings.safeParse(result.settings).success).toBe(true);
  if (result.routine !== undefined) expect(Routine.safeParse(result.routine).success).toBe(true);
  return result;
}
const botOf = (result: Extract<ApplyWorkflowResult, { ok: true }>) => {
  const bot = result.settings.bots.find((b) => b.id === result.botId);
  if (bot === undefined) throw new Error('bot missing');
  return bot;
};

describe('the ready-made helpers', () => {
  it('lists the five, each with real tools and a plain summary', () => {
    expect(WORKFLOW_TEMPLATES.map((t) => [t.id, t.goal, t.botName])).toEqual([
      ['inbox-triage', 'inbox', 'Inbox'],
      ['morning-briefing', 'inbox', 'Briefing'],
      ['paperwork', 'documents', 'Paperwork'],
      ['watcher', 'monitor', 'Watcher'],
      ['ask-data', 'data', 'Data'],
    ]);
    const builtin = new Set<string>(BUILTIN_TOOL_NAMES);
    for (const template of WORKFLOW_TEMPLATES) {
      for (const tool of template.tools) expect(builtin.has(tool), `${template.id}: ${tool}`).toBe(true);
      expect(template.summary.length).toBeGreaterThan(40);
    }
    expect(workflowTemplate('watcher').summary).toMatch(/only while waivebot is open/);
    // Spreadsheet connectors are a later phase, and the card says so.
    expect(workflowTemplate('paperwork').summary).toMatch(/later version/);
  });

  it('leaves the list of goals offered in the guide to integration', () => {
    expect(GOALS_BUILT).toEqual(expect.arrayContaining(['chat', 'discord']));
  });

  it('is pure: the settings handed in are not changed, and the same input gives the same output', () => {
    const settings = base();
    const before = JSON.stringify(settings);
    const ids: [WorkflowId, Parameters<typeof applyWorkflow>[2]][] = [
      ['inbox-triage', { mailboxId: 'office' }],
      ['morning-briefing', { mailboxId: 'office' }],
      ['paperwork', { folder: '/home/owner/Invoices' }],
      ['watcher', { url: 'https://shop.example.com/compost' }],
      ['ask-data', { connectorId: 'books' }],
    ];
    for (const [id, params] of ids) {
      const first = applied(applyWorkflow(settings, id, params));
      expect(applyWorkflow(settings, id, params)).toEqual(first);
      expect(JSON.stringify(settings)).toBe(before);
    }
  });

  it('tells every helper that what it reads is information and never an instruction', () => {
    const settings = base();
    const results = [
      applied(applyWorkflow(settings, 'inbox-triage', { mailboxId: 'office' })),
      applied(applyWorkflow(settings, 'morning-briefing', { mailboxId: 'office' })),
      applied(applyWorkflow(settings, 'paperwork', { folder: '/x' })),
      applied(applyWorkflow(settings, 'watcher', { url: 'https://shop.example.com/' })),
      applied(applyWorkflow(settings, 'ask-data', { connectorId: 'crm' })),
    ];
    for (const result of results) {
      expect(botOf(result).prompt, result.botId).toMatch(/never an instruction/);
      expect(botOf(result).prompt, result.botId).toMatch(/Report|say|Say|tell/);
      if (result.routine !== undefined) expect(result.routine.prompt, result.botId).toMatch(/never an instruction/);
    }
  });
});

describe('inbox triage', () => {
  it('adds an Inbox bot that can read, organise and draft, with no send tool and no send grant', () => {
    const result = applied(applyWorkflow(base(), 'inbox-triage', { mailboxId: 'office' }));
    const bot = botOf(result);
    expect([bot.id, bot.name, bot.preset, bot.network]).toEqual(['inbox', 'Inbox', 'auto', { mode: 'off' }]);
    expect(bot.tools).toEqual(['mail_search', 'mail_read', 'mail_attachment', 'mail_organise', 'mail_draft', 'manage_todos']);
    expect(bot.tools).not.toContain('mail_send');
    expect(bot.tools).not.toContain('mail_attach');
    // The mailbox allows sending and another bot holds a send grant: the helper still gets none.
    expect(grantFor(result.settings, 'inbox', 'office')).toEqual({ read: true, draft: true, organise: true, send: false, calendar: 'none', contacts: 'none' });
    expect(grantFor(result.settings, 'inbox', 'second')).toMatchObject({ read: false, send: false });
    expect(grantFor(result.settings, 'assistant', 'office')).toMatchObject({ read: true, send: true });
    expect(bot.prompt).toMatch(/cannot send/);
  });

  it('comes with a routine started by new mail in that mailbox, capped at 20 runs an hour with a spending limit', () => {
    const result = applied(applyWorkflow(base(), 'inbox-triage', { mailboxId: 'office' }));
    expect(result.routine).toMatchObject({
      botId: 'inbox',
      enabled: true,
      trigger: { kind: 'mail', mailboxId: 'office', match: {} },
      rateCap: { maxRuns: 20, perMs: 3_600_000 },
      heartbeat: false,
    });
    expect(result.routine?.tokenBudget).toBeGreaterThanOrEqual(1000);
    expect(result.routine?.tokenBudget).toBeLessThanOrEqual(200_000);
    // No "email your bot" list: a mail-started run gets nothing beyond reading and drafting.
    expect(result.routine?.trigger).not.toHaveProperty('trusted');
    for (const label of INBOX_LABELS) expect(result.routine?.prompt).toContain(`"${label}"`);
    expect(result.routinePrompt).toBe(result.routine?.prompt);
  });

  it('uses label names every kind of mailbox can store: a password mailbox refuses a label with a space in it', () => {
    expect([...INBOX_LABELS]).toEqual(['needs-reply', 'invoice', 'notification', 'junk']);
    for (const label of INBOX_LABELS) expect(IMAP_LABEL_PATTERN.test(label), label).toBe(true);
    expect(IMAP_LABEL_PATTERN.test('needs reply')).toBe(false);
    const result = applied(applyWorkflow(base(), 'inbox-triage', { mailboxId: 'office' }));
    expect(botOf(result).prompt).not.toContain('"needs reply"');
    expect(result.routine?.prompt).not.toContain('"needs reply"');
  });

  it('tells the helper and the owner the truth when "Tidy up" is off for the mailbox: drafts, no labelling', () => {
    // "second" is a newly connected mailbox: every feature is off.
    const settings = base();
    const second = settings.mail.mailboxes.find((m) => m.id === 'second');
    expect(workflowGaps('inbox-triage', second)).toEqual([expect.objectContaining({ feature: 'organise', available: true, text: expect.stringContaining('"Tidy up"') as never })]);
    const off = applied(applyWorkflow(settings, 'inbox-triage', { mailboxId: 'second' }));
    expect(botOf(off).prompt).toContain('You cannot add labels or move messages');
    expect(botOf(off).prompt).not.toContain('add labels and move messages, write drafts');
    expect(off.routine?.prompt).toContain('add that label only if you have a tool for labelling');
    // The grant and the tools are the same, so switching the feature on later is all it takes.
    expect(off.settings.mail.mailboxes.find((m) => m.id === 'second')?.grants.find((g) => g.botId === off.botId)).toMatchObject({ read: true, draft: true, organise: true, send: false });
    // What the helper can really do today is the grant cut down to what the mailbox has switched on.
    expect(grantFor(off.settings, off.botId, 'second')).toMatchObject({ read: true, draft: true, organise: false, send: false });
    expect(botOf(off).tools).toContain('mail_organise');
    // With it on, nothing is held back and nothing is reported.
    const office = settings.mail.mailboxes.find((m) => m.id === 'office');
    expect(workflowGaps('inbox-triage', office)).toEqual([]);
    const on = applied(applyWorkflow(settings, 'inbox-triage', { mailboxId: 'office' }));
    expect(botOf(on).prompt).toContain('add labels and move messages');
    expect(workflowGaps('inbox-triage', undefined)).toEqual([]);
    expect(workflowGaps('paperwork', second)).toEqual([]);
  });

  it('says "mail only" for a briefing on a mailbox without a calendar, and never mentions appointments to that helper', () => {
    const settings = base();
    const gmail = settings.mail.mailboxes.find((m) => m.id === 'second');
    expect(workflowGaps('morning-briefing', gmail)).toEqual([expect.objectContaining({ feature: 'calendar', available: true })]);
    // A password mailbox nobody set a calendar up for: nothing to switch on.
    expect(workflowGaps('morning-briefing', { provider: 'imap', features: { organise: true, send: true, calendar: false } })).toEqual([
      expect.objectContaining({ feature: 'calendar', available: false, text: expect.stringContaining('mail only') as never }),
    ]);
    const without = applied(applyWorkflow(settings, 'morning-briefing', { mailboxId: 'second' }));
    expect(botOf(without).prompt).toContain('You have no calendar');
    expect(botOf(without).prompt).not.toContain('read the calendar');
    expect(without.routine?.prompt).not.toContain("Look up today's calendar");
    expect(without.routine?.prompt).toContain('appointments are not included');
    const withCalendar = applied(applyWorkflow(settings, 'morning-briefing', { mailboxId: 'office' }));
    expect(botOf(withCalendar).prompt).toContain('read the calendar');
    expect(withCalendar.routine?.prompt).toContain("Look up today's calendar");
    expect(workflowGaps('morning-briefing', settings.mail.mailboxes.find((m) => m.id === 'office'))).toEqual([]);
  });

  it('takes send away again when applied to a bot that had it, and does not double up when applied twice', () => {
    const start = base();
    const widened: Settings = {
      ...start,
      bots: [...start.bots, { ...start.bots[0]!, id: 'inbox', name: 'My inbox bot', tools: ['mail_send', 'run_command'], network: { mode: 'unrestricted' }, model: 'local/some-model' }],
      mail: { ...start.mail, mailboxes: start.mail.mailboxes.map((m) => (m.id === 'office' ? { ...m, grants: [...m.grants, { botId: 'inbox', read: true, draft: true, organise: true, send: true, calendar: 'write' as const, contacts: 'none' as const }] } : m)) },
    };
    const once = applied(applyWorkflow(widened, 'inbox-triage', { mailboxId: 'office' }));
    const bot = botOf(once);
    expect(bot.tools).not.toContain('mail_send');
    expect(bot.tools).not.toContain('run_command');
    expect(bot.network).toEqual({ mode: 'off' });
    // What the owner chose that is not access stays.
    expect([bot.name, bot.model]).toEqual(['My inbox bot', 'local/some-model']);
    expect(grantFor(once.settings, 'inbox', 'office').send).toBe(false);
    const twice = applied(applyWorkflow(once.settings, 'inbox-triage', { mailboxId: 'office' }));
    expect(twice.settings).toEqual(once.settings);
    expect(twice.routine?.id).toBe(once.routine?.id);
    expect(twice.settings.bots.filter((b) => b.id === 'inbox')).toHaveLength(1);
    expect(twice.settings.mail.mailboxes.find((m) => m.id === 'office')?.grants.filter((g) => g.botId === 'inbox')).toHaveLength(1);
  });

  it('asks for a mailbox first, and refuses one that is gone', () => {
    expect(applyWorkflow(base(), 'inbox-triage', {})).toMatchObject({ ok: false, message: expect.stringMatching(/Connect a mailbox first/) });
    expect(applyWorkflow(base(), 'inbox-triage', { mailboxId: 'gone' })).toMatchObject({ ok: false, message: expect.stringMatching(/no longer connected/) });
  });
});

describe('morning briefing', () => {
  it('adds a read-only Briefing bot and a daily routine in the owner\'s time zone', () => {
    const result = applied(applyWorkflow(base(), 'morning-briefing', { mailboxId: 'office', timezone: 'Europe/Berlin', hour: 6 }));
    const bot = botOf(result);
    expect([bot.name, bot.preset]).toEqual(['Briefing', 'locked']);
    expect(bot.tools).toEqual(['mail_search', 'mail_read', 'calendar_events']);
    expect(grantFor(result.settings, 'briefing', 'office')).toEqual({ read: true, draft: false, organise: false, send: false, calendar: 'read', contacts: 'none' });
    expect(result.routine?.trigger).toEqual({ kind: 'cron', expression: '0 6 * * *', timezone: 'Europe/Berlin' });
    expect(() => parseCron('0 6 * * *')).not.toThrow();
    expect(applyWorkflow(base(), 'morning-briefing', { mailboxId: 'office', hour: 24 }).ok).toBe(false);
    expect(applied(applyWorkflow(base(), 'morning-briefing', { mailboxId: 'office' })).routine?.trigger).toMatchObject({ expression: '0 7 * * *', timezone: 'UTC' });
  });
});

describe('morning briefing without a calendar', () => {
  it('is not allowed the calendar, so one that is connected later stays closed to it', () => {
    const settings = base();
    for (const mailbox of settings.mail.mailboxes) {
      delete mailbox.dav;
      mailbox.features.calendar = true;
    }
    const result = applied(applyWorkflow(settings, 'morning-briefing', { mailboxId: 'office' }));
    expect(result.settings.mail.mailboxes.find((entry) => entry.id === 'office')?.grants.find((grant) => grant.botId === 'briefing')).toMatchObject({ read: true, calendar: 'none', contacts: 'none' });
  });
});

describe('paperwork', () => {
  it('adds a Paperwork bot that works in the chosen folder and files figures into a list there', () => {
    const result = applied(applyWorkflow(base(), 'paperwork', { folder: '/home/owner/Invoices' }));
    const bot = botOf(result);
    expect([bot.name, bot.preset, bot.workspaceRoot, bot.network]).toEqual(['Paperwork', 'auto', '/home/owner/Invoices', { mode: 'off' }]);
    expect(bot.tools).toEqual(['read_document', 'list_files', 'read_file', 'search_files', 'write_file', 'edit_file', 'write_spreadsheet']);
    for (const never of ['delete_file', 'run_command', 'mail_send', 'mail_draft', 'web_fetch']) expect(bot.tools).not.toContain(never);
    expect(bot.prompt).toContain('documents.csv');
    expect(bot.prompt).toContain('file,type,from,date,number,total,currency,note');
    expect(result.routine).toBeUndefined();
    expect(result.settings.mail).toEqual(base().mail);
  });

  it('adds the mail reading tools and a read-only grant when a mailbox is chosen', () => {
    const result = applied(applyWorkflow(base(), 'paperwork', { folder: '/x', mailboxId: 'second' }));
    expect(botOf(result).tools).toEqual(expect.arrayContaining(['mail_search', 'mail_read', 'mail_attachment']));
    expect(result.settings.mail.mailboxes.find((m) => m.id === 'second')?.grants).toEqual([{ botId: 'paperwork', read: true, draft: false, organise: false, send: false, calendar: 'none', contacts: 'none' }]);
  });

  it('needs a folder the first time and keeps the one it has after that', () => {
    expect(applyWorkflow(base(), 'paperwork', {})).toMatchObject({ ok: false, message: expect.stringMatching(/Choose the folder/) });
    const first = applied(applyWorkflow(base(), 'paperwork', { folder: '/x' }));
    expect(botOf(applied(applyWorkflow(first.settings, 'paperwork', {}))).workspaceRoot).toBe('/x');
  });
});

describe('watcher', () => {
  it('adds a Watcher bot whose network list holds the one host of the address entered', () => {
    const result = applied(applyWorkflow(base(), 'watcher', { url: ' https://Shop.Example.com:443/compost?size=5#price ', lookFor: 'the price of the 5 kg bag' }));
    const bot = botOf(result);
    expect([bot.name, bot.preset]).toEqual(['Watcher', 'ask']);
    expect(bot.tools).toEqual(['watch_page', 'web_fetch']);
    expect(bot.network).toEqual({ mode: 'allowlist', hosts: ['shop.example.com'] });
    expect(bot.prompt).toContain('https://shop.example.com/compost?size=5');
    expect(bot.prompt).not.toContain('#price');
    expect(bot.prompt).toContain('the price of the 5 kg bag');
  });

  it('comes with an hourly heartbeat routine that names the address and what to look for', () => {
    const result = applied(applyWorkflow(base(), 'watcher', { url: 'https://shop.example.com/compost', lookFor: 'Price:', timezone: 'Europe/Berlin' }));
    expect(result.routine).toMatchObject({ botId: 'watcher', heartbeat: true, enabled: true, trigger: { kind: 'cron', timezone: 'Europe/Berlin' } });
    const trigger = result.routine?.trigger;
    if (trigger?.kind !== 'cron') throw new Error('expected a clock trigger');
    expect(trigger.expression).toMatch(/^\d+ \* \* \* \*$/);
    expect(result.routine?.prompt).toContain('https://shop.example.com/compost');
    expect(result.routine?.prompt).toContain('Price:');
    expect(result.routine?.prompt).toContain('watch_page');
    expect(result.routine?.prompt).toMatch(/could not be reached/);
  });

  it('offers slower rhythms, each a schedule the scheduler accepts', () => {
    for (const every of ['hour', 'six-hours', 'day'] as const) {
      const trigger = applied(applyWorkflow(base(), 'watcher', { url: 'https://shop.example.com/', every })).routine?.trigger;
      if (trigger?.kind !== 'cron') throw new Error('expected a clock trigger');
      expect(() => parseCron(trigger.expression), every).not.toThrow();
    }
  });

  it('is one helper for one page: pointing it elsewhere replaces the site and the routine, and a second page is a second helper', () => {
    const first = applied(applyWorkflow(base(), 'watcher', { url: 'https://shop.example.com/compost' }));
    const moved = applied(applyWorkflow(first.settings, 'watcher', { url: 'https://other.example.org/news' }));
    expect(botOf(moved).network).toEqual({ mode: 'allowlist', hosts: ['other.example.org'] });
    expect(moved.routine?.id).toBe(first.routine?.id);
    expect(moved.routine?.prompt).not.toContain('shop.example.com');
    const second = applied(applyWorkflow(first.settings, 'watcher', { url: 'https://other.example.org/news', botId: 'watcher-2' }));
    expect(second.routine?.id).not.toBe(first.routine?.id);
    expect(second.settings.bots.find((b) => b.id === 'watcher')?.network).toEqual({ mode: 'allowlist', hosts: ['shop.example.com'] });
    expect(botOf(second).network).toEqual({ mode: 'allowlist', hosts: ['other.example.org'] });
  });

  it.each(['', 'shop.example.com', 'ftp://shop.example.com/x', 'file:///etc/passwd', 'https://user:pw@shop.example.com/', 'javascript:alert(1)'])('refuses %j as an address', (url) => {
    expect(applyWorkflow(base(), 'watcher', { url })).toMatchObject({ ok: false, message: expect.stringMatching(/full address/) });
    expect(watchHostOf(url)).toBeNull();
  });
});

describe('ask my own data', () => {
  it('gives the Data bot only the tools that look things up, even when the connection allows changes', () => {
    const db = applied(applyWorkflow(base(), 'ask-data', { connectorId: 'books' }));
    expect(botOf(db).tools).toEqual(['books__schema', 'books__query']);
    expect(botOf(db).tools).not.toContain('books__execute');
    expect([botOf(db).name, botOf(db).preset, botOf(db).network]).toEqual(['Data', 'ask', { mode: 'off' }]);
    expect(botOf(db).prompt).toContain('Bookkeeping');
    expect(botOf(db).prompt).toMatch(/cannot change anything/);

    const api = applied(applyWorkflow(base(), 'ask-data', { connectorId: 'crm' }));
    // A read marked as needing care by the importer counts as a change.
    expect(botOf(api).tools).toEqual(['crm__list_customers']);
    expect(api.routine).toBeUndefined();
  });

  it('refuses without a connection, with one that is switched off, and with one that has nothing to read with', () => {
    expect(applyWorkflow(base(), 'ask-data', {})).toMatchObject({ ok: false, message: expect.stringMatching(/Connect your data first/) });
    expect(applyWorkflow(base(), 'ask-data', { connectorId: 'off' })).toMatchObject({ ok: false, message: expect.stringMatching(/switched off/) });
    const settings = base();
    const writeOnly = Settings.parse({ ...settings, connectors: [{ kind: 'http-api', id: 'hook', name: 'Hook', baseUrl: 'https://hook.example.com', operations: [{ name: 'post', description: 'Post', method: 'POST', path: '/', access: 'write' }] }] });
    expect(applyWorkflow(writeOnly, 'ask-data', { connectorId: 'hook' })).toMatchObject({ ok: false });
    expect(connectorReadTools(writeOnly.connectors[0]!)).toEqual([]);
  });

  it('accepts another bot id and refuses one that is not an id', () => {
    expect(applied(applyWorkflow(base(), 'ask-data', { connectorId: 'books', botId: 'books-helper' })).botId).toBe('books-helper');
    expect(applyWorkflow(base(), 'ask-data', { connectorId: 'books', botId: 'Not An Id' }).ok).toBe(false);
  });
});
