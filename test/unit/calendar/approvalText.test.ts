import { describe, expect, it } from 'vitest';
import { describeCalendarChange, describeCalendarEvent } from '../../../src/renderer/src/features/mailboxes/calendarApprovalText';

const base = { mailboxId: 'shop', title: 'Supplier call', start: '2026-03-05T10:00:00+01:00', end: '2026-03-05T11:00:00+01:00', attendees: [], sendsInvitations: false };

describe('E19 what the owner reads before a calendar entry is added', () => {
  it('E19: the whole entry in reading order, with the times exactly as they will be written', () => {
    const context = { mailboxAddress: (id: string) => (id === 'shop' ? 'owner@shop.example' : undefined) };
    const text = describeCalendarEvent({ ...base, location: 'Back office', description: 'Bring the price list.\nAsk about delivery.' }, context);
    // The calendar is named by the mailbox's address, never by the app's internal id for it.
    expect(describeCalendarEvent(base)?.lines[0]).toEqual({ label: 'Calendar of', value: 'a mailbox that is no longer connected (shop)' });
    expect(text).toEqual({
      title: 'Add a calendar entry',
      lines: [
        { label: 'Calendar of', value: 'owner@shop.example' },
        { label: 'Title', value: 'Supplier call' },
        { label: 'Starts', value: '2026-03-05 at 10:00 (UTC+01:00)' },
        { label: 'Ends', value: '2026-03-05 at 11:00 (UTC+01:00)' },
        { label: 'Where', value: 'Back office' },
        { label: 'Invites', value: 'Nobody. No invitation is sent.' },
      ],
      body: 'Bring the price list.\nAsk about delivery.',
    });
  });

  it('E19: an entry with attendees names every one of them and says invitations go out in the owner\'s name', () => {
    const attendees = Array.from({ length: 30 }, (_, i) => `guest${i}@partner.example`);
    const text = describeCalendarEvent({ ...base, attendees, sendsInvitations: true });
    expect(text?.title).toBe('Add a calendar entry and invite people');
    const invites = text?.lines.find((line) => line.label === 'Invites')?.value ?? '';
    for (const address of attendees) expect(invites).toContain(address);
    expect(text?.lines.find((line) => line.label === 'Invitations')?.value).toContain('sent in your name to these 30 people');
  });

  it('E19: a wall-clock time shows its time zone; an all-day entry shows its last day, not the day after', () => {
    const local = describeCalendarEvent({ ...base, start: '2026-03-05T10:00', end: '2026-03-05T11:30:00', timezone: 'Europe/Berlin' });
    expect(local?.lines.find((line) => line.label === 'Starts')?.value).toBe('2026-03-05 at 10:00 (Europe/Berlin)');
    expect(local?.lines.find((line) => line.label === 'Ends')?.value).toBe('2026-03-05 at 11:30 (Europe/Berlin)');
    expect(describeCalendarEvent({ ...base, start: '2026-03-05T10:00:00Z', end: '2026-03-05T11:00:00Z' })?.lines.find((line) => line.label === 'Starts')?.value).toBe('2026-03-05 at 10:00 (UTC)');
    expect(describeCalendarEvent({ ...base, start: '2026-03-05', end: '2026-03-06' })?.lines.find((line) => line.label === 'When')?.value).toBe('2026-03-05, all day');
    expect(describeCalendarEvent({ ...base, start: '2026-03-05', end: '2026-03-08' })?.lines.find((line) => line.label === 'When')?.value).toBe('2026-03-05 to 2026-03-07, all day');
  });

  it('E19: a flag and a guest list that disagree are both shown, never smoothed over', () => {
    const odd = describeCalendarEvent({ ...base, attendees: [], sendsInvitations: true });
    expect(odd?.lines.find((line) => line.label === 'Invites')?.value).toBe('nobody listed');
    expect(odd?.lines.find((line) => line.label === 'Invitations')?.value).toContain('An invitation is sent');
    const quiet = describeCalendarEvent({ ...base, attendees: ['a@partner.example'], sendsInvitations: false });
    expect(quiet?.lines.find((line) => line.label === 'Invitations')?.value).toBe('No invitation is sent.');
  });

  it('a payload that is not a calendar entry gets the title alone, so the page lists it as stored', () => {
    expect(describeCalendarEvent({ anything: 'x' })).toEqual({ title: 'Add a calendar entry', lines: [] });
    expect(describeCalendarEvent(null)).toEqual({ title: 'Add a calendar entry', lines: [] });
  });
});

describe('E19 what the owner reads before a calendar entry is changed or cancelled', () => {
  const context = { mailboxAddress: (id: string) => (id === 'shop' ? 'owner@shop.example' : undefined) };
  const fixed = { timeZone: 'UTC', locale: 'en-GB' };
  const before = { title: 'Dentist', start: '2026-03-03T10:00:00.000Z', end: '2026-03-03T11:00:00.000Z', attendees: ['owner@shop.example', 'ana@else.example', 'ben@else.example'], etag: '"v1"' };
  const move = { op: 'update', mailboxId: 'shop', eventId: 'e1', before, patch: { start: '2026-03-04T12:00:00+01:00', end: '2026-03-04T13:00:00+01:00' }, notifyAttendees: true };

  it('E19: a move is said in one plain sentence, with now and after side by side on the same clock', () => {
    const text = describeCalendarChange(move, context, fixed);
    expect(text).toEqual({
      title: 'Move a calendar entry and tell people',
      lines: [
        { label: 'Calendar of', value: 'owner@shop.example' },
        { label: 'In short', value: "Move 'Dentist' from Tue 3 Mar 10:00 to Wed 4 Mar 11:00; 2 people will be told" },
        { label: 'Entry', value: 'Dentist' },
        { label: 'Now', value: 'Tue 3 Mar 2026, 10:00 to 11:00' },
        { label: 'After', value: 'Wed 4 Mar 2026, 11:00 to 12:00' },
        { label: 'Who is told', value: 'ana@else.example, ben@else.example. A notice of the change is sent in your name as soon as you allow this.' },
        { label: 'Times', value: 'Shown on this computer\u2019s clock unless a time zone is named.' },
      ],
    });
    // The registered describer tells a change from a new entry by itself.
    expect(describeCalendarEvent(move, context)?.title).toBe('Move a calendar entry and tell people');
  });

  it('E19: a cancellation names the entry, when it is, and that it goes; an entry of the owner alone tells nobody', () => {
    const cancel = describeCalendarChange({ op: 'cancel', mailboxId: 'shop', eventId: 'e1', before, notifyAttendees: true }, context, fixed);
    expect(cancel?.title).toBe('Cancel a calendar entry and tell people');
    expect(cancel?.lines).toContainEqual({ label: 'In short', value: "Cancel 'Dentist' on Tue 3 Mar 10:00; 2 people will be told" });
    expect(cancel?.lines).toContainEqual({ label: 'When', value: 'Tue 3 Mar 2026, 10:00 to 11:00' });
    expect(cancel?.lines).toContainEqual({ label: 'Who is told', value: 'ana@else.example, ben@else.example. A cancellation is sent in your name as soon as you allow this.' });

    const alone = describeCalendarChange({ op: 'cancel', mailboxId: 'shop', eventId: 'e1', before: { ...before, attendees: [] }, notifyAttendees: false }, context, fixed);
    expect(alone?.title).toBe('Cancel a calendar entry');
    expect(alone?.lines).toContainEqual({ label: 'Who is told', value: 'Nobody. No notice is sent.' });
    expect(alone?.lines.find((line) => line.label === 'In short')?.value).toBe("Cancel 'Dentist' on Tue 3 Mar 10:00; nobody else is told");
  });

  it('E19: other changes are listed one by one: a new title, place, notes in full, guests added and removed; a wall-clock time names its zone; a whole day reads as one', () => {
    const text = describeCalendarChange(
      { op: 'update', mailboxId: 'shop', eventId: 'e1', before, patch: { title: 'Dentist (hygienist)', location: 'New practice', description: 'Bring the card.\nSecond floor.', attendees: ['ana@else.example', 'cy@else.example'], start: '2026-03-04T09:00:00', end: '2026-03-04T09:30:00', timezone: 'Europe/Berlin' }, notifyAttendees: true },
      context,
      fixed,
    );
    expect(text?.lines).toContainEqual({ label: 'In short', value: "Move 'Dentist' from Tue 3 Mar 10:00 to Wed 4 Mar 09:00 (Europe/Berlin time), and change the title, the place, the notes, the guests; 3 people will be told" });
    expect(text?.lines).toContainEqual({ label: 'New title', value: 'Dentist (hygienist)' });
    expect(text?.lines).toContainEqual({ label: 'After', value: 'Wed 4 Mar 2026, 09:00 to 09:30 (Europe/Berlin time)' });
    expect(text?.lines).toContainEqual({ label: 'New place', value: 'New practice' });
    expect(text?.lines).toContainEqual({ label: 'Guests now', value: 'ana@else.example, ben@else.example' });
    expect(text?.lines).toContainEqual({ label: 'Guests after', value: 'ana@else.example, cy@else.example' });
    expect(text?.lines).toContainEqual({ label: 'Added', value: 'cy@else.example' });
    expect(text?.lines).toContainEqual({ label: 'Removed', value: 'ben@else.example' });
    expect(text?.body).toBe('Bring the card.\nSecond floor.');

    const day = describeCalendarChange({ op: 'update', mailboxId: 'shop', eventId: 'e2', before: { title: 'Stocktake', start: '2026-03-05T00:00:00', end: '2026-03-06T00:00:00', attendees: [] }, patch: { start: '2026-03-09', end: '2026-03-11' }, notifyAttendees: false }, context, fixed);
    expect(day?.lines).toContainEqual({ label: 'Now', value: 'Thu 5 Mar 2026, all day' });
    expect(day?.lines).toContainEqual({ label: 'After', value: 'Mon 9 Mar 2026 to Tue 10 Mar 2026, all day' });
    expect(day?.lines.find((line) => line.label === 'In short')?.value).toBe("Move 'Stocktake' from Thu 5 Mar to Mon 9 Mar; nobody else is told");
  });

  it('E19: something that is not a change shows a title alone, so the page falls back to the stored payload', () => {
    expect(describeCalendarChange({ op: 'update', mailboxId: 'shop' })).toEqual({ title: 'Change a calendar entry', lines: [] });
    expect(describeCalendarEvent({ op: 'wipe' })).toEqual({ title: 'Change a calendar entry', lines: [] });
  });
});
