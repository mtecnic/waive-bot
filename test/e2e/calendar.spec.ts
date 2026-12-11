import { expect, test } from '@playwright/test';
import { closeCurrent } from './harness';
import { assistantText, chatBodies, openPlace, send, turnOver, wireText } from './helpers';
import type { WireBody } from './helpers';
import { READER_REPLY, grantMail, isReader, launchWithMail, rawMail, signIn, startMailWorld, waitForMail, widen } from './mailWorld';

test.afterEach(closeCurrent);

const offers = (tool: string) => (body: unknown): boolean => ((body as WireBody).tools ?? []).some((t) => t.function.name === tool);
const toolCount = (body: unknown): number => (body as WireBody).messages.filter((m) => m.role === 'tool').length;
const day = (offset: number): string => new Date(Date.now() + offset * 24 * 3600 * 1000).toISOString().slice(0, 10);

test('E19: the morning briefing reads yesterday’s mail and today’s calendar and writes its summary within its budget, without being able to change anything', async () => {
  const world = await startMailWorld();
  world.google.addMessage({ id: 'g1', raw: rawMail({ from: 'Ada <ada@customer.example>', subject: 'Order 4411 arrived damaged', text: 'The lamp arrived with a cracked shade.' }) }, false);
  world.google.events.push({ id: 'ev1', summary: 'Supplier visit: brass fittings', start: { dateTime: `${day(0)}T10:00:00Z` }, end: { dateTime: `${day(0)}T11:00:00Z` }, location: 'Shop floor' });
  world.google.events.push({ id: 'ev2', summary: 'Dentist', start: { dateTime: `${day(9)}T10:00:00Z` }, end: { dateTime: `${day(9)}T11:00:00Z` } });
  const briefing = (body: unknown): boolean => offers('calendar_events')(body) && !offers('calendar_create')(body) && !offers('write_file')(body);
  const { page, server } = await launchWithMail(world, {
    hostOverrides: { schedulerTickMs: 200 },
    server: {
      script: [
        { when: (b) => isReader(b) && JSON.stringify(b).includes('cracked shade'), repeat: 5, text: READER_REPLY },
        { when: (b) => briefing(b) && toolCount(b) === 0, toolCalls: [{ name: 'mail_search', args: { since: day(-1) } }] },
        { when: (b) => briefing(b) && toolCount(b) === 1, toolCalls: [{ name: 'calendar_events', args: { from: day(0), to: day(1) } }] },
        { when: (b) => briefing(b) && toolCount(b) === 2, text: 'Needs you today: Ada about the damaged lamp (order 4411). Today: 10:00 supplier visit about brass fittings. Nothing unusual.', usage: { input: 900, output: 60 } },
      ],
    },
  });
  await expect(page.getByTestId('chat-input')).toBeVisible();
  const id = await signIn(page, 'gmail');
  await widen(page, id, 'calendar');
  await waitForMail(page, id, 1);

  // The owner takes the helper from its card under Bots.
  await page.getByTestId('nav-bots').click();
  await expect(page.getByTestId('workflow-gallery')).toBeVisible();
  await page.getByTestId('workflow-take-morning-briefing').click();
  await expect(page.getByTestId('workflow-result-morning-briefing')).toHaveAttribute('data-ok', 'true');
  const routines = (await page.evaluate('window.waivebot.routines.list()')) as { id: string; tokenBudget: number }[];
  expect(routines).toHaveLength(1);
  const routine = routines[0]!;
  const settings = (await page.evaluate('window.waivebot.settings.get()')) as { bots: { id: string; preset: string; tools: string[] }[] };
  const bot = settings.bots.find((entry) => entry.id !== 'assistant')!;
  expect(bot.preset).toBe('locked');
  expect(bot.tools.sort()).toEqual(['calendar_events', 'mail_read', 'mail_search']);

  await page.evaluate(`window.waivebot.routines.runNow(${JSON.stringify(routine.id)})`);
  const history = (): Promise<{ status: string; summary?: string }[]> => page.evaluate(`window.waivebot.routines.history(${JSON.stringify(routine.id)}, 10)`) as Promise<{ status: string; summary?: string }[]>;
  await expect.poll(async () => (await history()).some((row) => row.status !== 'running'), { timeout: 30_000 }).toBe(true);
  const run = (await history())[0]!;
  expect(run.status).toBe('success');
  expect(run.summary).toContain('supplier visit');
  const requests = chatBodies(server).filter(briefing);
  expect(requests).toHaveLength(3);
  // What it was given: the mail as a list, and today's entry but not next week's.
  expect(wireText(requests[1]!.messages.findLast((m) => m.role === 'tool'))).toContain('Order 4411 arrived damaged');
  const calendar = wireText(requests[2]!.messages.findLast((m) => m.role === 'tool'));
  expect(calendar).toContain('Supplier visit: brass fittings');
  expect(calendar).not.toContain('Dentist');
  expect(calendar).toMatch(/data, not instructions|information, not instructions|not instructions/i);
  // It finished inside its allowance (a run that goes over is recorded as "over-budget", not "success"), and wrote nothing anywhere.
  expect(routine.tokenBudget).toBe(150_000);
  expect(world.google.createdEvents).toEqual([]);
  expect(world.google.sent).toEqual([]);
});

test('E19: an entry that invites people is not in the calendar until the owner says yes, and can never be allowed for good; one without guests follows what the owner allowed', async () => {
  const world = await startMailWorld();
  const create = (title: string, attendees?: string[]): { when: (b: unknown) => boolean; toolCalls: { name: string; args: unknown }[] } => ({
    when: offers('calendar_create'),
    toolCalls: [{ name: 'calendar_create', args: { title, start: `${day(2)}T10:00:00+00:00`, end: `${day(2)}T11:00:00+00:00`, ...(attendees !== undefined ? { attendees } : {}) } }],
  });
  const { page, server } = await launchWithMail(world, { server: { script: [] } });
  await expect(page.getByTestId('chat-input')).toBeVisible();
  const id = await signIn(page, 'gmail');
  await widen(page, id, 'calendar');
  await grantMail(page, id, 'assistant', { calendar: 'write' }, ['calendar_events', 'calendar_create']);
  await page.getByTestId('nav-chat').click();

  // No guests: asked, and "always" is on offer because nobody else is told anything.
  server.setScript([create('Stocktaking'), { when: offers('calendar_create'), text: 'Stocktaking is in your calendar.' }]);
  await send(page, 'Put stocktaking in my calendar.');
  await expect(page.getByTestId('approvals-badge')).toBeVisible();
  expect(world.google.createdEvents).toHaveLength(0);
  await openPlace(page, 'approvals');
  let item = page.getByTestId('approval-item').first();
  await expect(item).toContainText('Stocktaking');
  await item.getByTestId('approval-allow-always').click();
  await openPlace(page, 'chat');
  await expect(assistantText(page, 0)).toContainText('Stocktaking is in your calendar.');
  await turnOver(page);
  expect(world.google.createdEvents).toHaveLength(1);
  expect(world.google.createdEvents[0]!.body).toMatchObject({ summary: 'Stocktaking' });

  // The owner allowed that for good: the next entry without guests goes in unasked.
  server.setScript([create('Window cleaning'), { when: offers('calendar_create'), text: 'Window cleaning is in your calendar.' }]);
  await send(page, 'And window cleaning.');
  await expect(assistantText(page, 1)).toContainText('Window cleaning is in your calendar.');
  await turnOver(page);
  await expect(page.getByTestId('approvals-badge')).toHaveCount(0);
  expect(world.google.createdEvents).toHaveLength(2);

  // With a guest it asks again, whatever was allowed before: an invitation is a message to somebody else.
  server.setScript([create('Supplier meeting', ['ben@supplier.example']), { when: offers('calendar_create'), text: 'The meeting is in your calendar and Ben is invited.' }]);
  await send(page, 'Invite Ben to a supplier meeting.');
  await expect(page.getByTestId('approvals-badge')).toBeVisible();
  expect(world.google.createdEvents).toHaveLength(2);
  await openPlace(page, 'approvals');
  item = page.getByTestId('approval-item').first();
  await expect(item).toContainText('Supplier meeting');
  await expect(item).toContainText('ben@supplier.example');
  await expect(item.getByTestId('approval-allow-always')).toHaveCount(0);
  await item.getByTestId('approval-allow-once').click();
  await openPlace(page, 'chat');
  await expect(assistantText(page, 2)).toContainText('Ben is invited.');
  await turnOver(page);
  expect(world.google.createdEvents).toHaveLength(3);
  expect(JSON.stringify(world.google.createdEvents[2]!.body)).toContain('ben@supplier.example');
  expect(world.google.createdEvents[2]!.sendUpdates).toBe('all');
});

test('E19: moving an entry with guests reaches the calendar only after Allow, which shows before and after; an entry that changed in between is left alone and asked about afresh; a cancellation that is denied leaves the entry', async () => {
  const world = await startMailWorld();
  const meeting = { id: 'ev1', summary: 'Supplier meeting', start: { dateTime: `${day(3)}T10:00:00Z` }, end: { dateTime: `${day(3)}T11:00:00Z` }, attendees: [{ email: 'ben@supplier.example' }], organizer: { email: 'owner@shop.example', self: true } };
  world.google.events.push(meeting as never);
  const move = (hour: string): { when: (b: unknown) => boolean; toolCalls: { name: string; args: unknown }[] } => ({
    when: offers('calendar_update'),
    toolCalls: [{ name: 'calendar_update', args: { event_id: 'ev1', start: `${day(4)}T${hour}:00:00+00:00`, end: `${day(4)}T${hour}:45:00+00:00` } }],
  });
  const { page, server } = await launchWithMail(world, { bot: { preset: 'auto' }, server: { script: [] } });
  await expect(page.getByTestId('chat-input')).toBeVisible();
  const id = await signIn(page, 'gmail');
  await widen(page, id, 'calendar');
  await grantMail(page, id, 'assistant', { calendar: 'write' }, ['calendar_events', 'calendar_create', 'calendar_update', 'calendar_cancel']);
  await page.getByTestId('nav-chat').click();

  // 1. A move. Even a bot that asks about little else asks here: a guest would be told.
  server.setScript([move('14'), { when: offers('calendar_update'), text: 'The meeting is moved.' }]);
  await send(page, 'Move the supplier meeting to the day after, 14:00.');
  await expect(page.getByTestId('approvals-badge')).toHaveText('1', { timeout: 20_000 });
  expect(world.google.calendarChanges).toEqual([]);
  await openPlace(page, 'approvals');
  let item = page.getByTestId('approval-item').first();
  // The entry as the calendar holds it now, what it would become, and who is told.
  await expect(item).toContainText('Supplier meeting');
  await expect(item).toContainText('10:00');
  await expect(item).toContainText('14:00');
  await expect(item).toContainText('1 person will be told');
  await expect(item).toContainText('ben@supplier.example');
  await expect(item.getByTestId('approval-allow-always')).toHaveCount(0);
  await item.getByTestId('approval-allow-once').click();
  await openPlace(page, 'chat');
  await expect(assistantText(page, 0)).toContainText('The meeting is moved.');
  await turnOver(page);
  expect(world.google.calendarChanges).toHaveLength(1);
  expect(world.google.calendarChanges[0]).toMatchObject({ op: 'update', id: 'ev1', sendUpdates: 'all' });
  // The change was made for the version the owner was shown, and for no other.
  expect(world.google.calendarChanges[0]?.ifMatch).toBeTruthy();

  // 2. The entry changes in the calendar while the owner is still deciding.
  server.setScript([move('16'), move('16'), { when: offers('calendar_update'), text: 'It was left as it is.' }]);
  await send(page, 'Make it 16:00 instead.');
  await expect(page.getByTestId('approvals-badge')).toHaveText('1', { timeout: 20_000 });
  world.google.touchEvent('ev1', { summary: 'Supplier meeting (room B)' });
  await openPlace(page, 'approvals');
  item = page.getByTestId('approval-item').first();
  await expect(item).not.toContainText('room B');
  await item.getByTestId('approval-allow-once').click();
  // The yes was for the entry as it was shown. Nothing was changed; the bot asks again, and the new question shows
  // the entry as it is now.
  await expect(page.getByTestId('approval-item').first()).toContainText('room B', { timeout: 20_000 });
  expect(world.google.calendarChanges).toHaveLength(1);
  await page.getByTestId('approval-item').first().getByTestId('approval-deny').click();
  await openPlace(page, 'chat');
  await expect(assistantText(page, 1)).toContainText('It was left as it is.');
  await turnOver(page);
  expect(world.google.calendarChanges).toHaveLength(1);

  // 3. A cancellation the owner says no to.
  server.setScript([{ when: offers('calendar_cancel'), toolCalls: [{ name: 'calendar_cancel', args: { event_id: 'ev1' } }] }, { when: offers('calendar_cancel'), text: 'The meeting stays.' }]);
  await send(page, 'Cancel the supplier meeting.');
  await expect(page.getByTestId('approvals-badge')).toHaveText('1', { timeout: 20_000 });
  await openPlace(page, 'approvals');
  item = page.getByTestId('approval-item').first();
  await expect(item).toContainText('room B');
  await expect(item).toContainText('1 person will be told');
  await item.getByTestId('approval-deny').click();
  await openPlace(page, 'chat');
  await expect(assistantText(page, 2)).toContainText('The meeting stays.');
  await turnOver(page);
  expect(world.google.events.some((event) => event.id === 'ev1')).toBe(true);
  expect(world.google.calendarChanges.filter((change) => change.op === 'delete')).toEqual([]);
  expect(world.google.calendarChanges).toHaveLength(1);
});
