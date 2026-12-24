import { useState } from 'react';
import type { BotDefinition } from '../../../../shared/bots';
import type { FleetInboxItem, GroupChat } from '../../../../shared/fleet';
import { COPY } from './copy';
import { inboxRows } from './model';
import './fleet.css';

/**
 * Above a group conversation: the group's name, who is in it, and how to ask
 * one of them. A member that has since been removed is simply not listed.
 */
export function GroupHeader({ group, bots }: { group: GroupChat; bots: readonly BotDefinition[] }) {
  const members = group.members.flatMap((id) => {
    const bot = bots.find((candidate) => candidate.id === id);
    return bot === undefined ? [] : [bot];
  });
  const first = members[0];
  return (
    <div className="chat-group-header" data-testid="chat-group-header">
      <strong>{group.name}</strong>
      <span className="muted">{members.length > 0 ? members.map((bot) => bot.name).join(', ') : 'None of the bots in this group exist any more.'}</span>
      {first !== undefined && (
        <span className="muted">
          {COPY.groupHow(first.name)} {COPY.groupBotsTalk}
        </span>
      )}
    </div>
  );
}

/**
 * Above a side chat that has no message yet: which piece of work it is
 * about, and that talking here does not touch that work. Once the first
 * message is sent the conversation itself carries a line from the app that
 * says the same, so this is only for the empty page.
 */
export function SideChatHeader({ title, botName }: { title: string | undefined; botName: string | undefined }) {
  const about = title !== undefined && title.trim() !== '' ? `${COPY.sideChatAbout}: ${title.trim()}${botName !== undefined && botName !== '' ? ` (${botName})` : ''}` : COPY.sideChatAboutUnknown;
  return (
    <div className="chat-group-header" data-testid="chat-side-header">
      <strong>{about}</strong>
      <span className="muted">{COPY.sideChatHow}</span>
    </div>
  );
}

/**
 * In a conversation: results of background tasks that came back to it and
 * have not been handed to its bot yet. Nothing here starts the bot. A result
 * is handed over with the owner's next message, so "Continue with this"
 * only takes them to the message box and says so; one the bot is about to
 * read by itself says that.
 *
 * The text is what another bot wrote. It is shown as a quote, as text only.
 */
export function InboxCards({ sessionId, items, onOpenSession, onDismiss, onContinue }: { sessionId: string; items: readonly FleetInboxItem[]; onOpenSession(sessionId: string): void; onDismiss(id: string): void; onContinue(): void }) {
  const [armed, setArmed] = useState<string | null>(null);
  const [shown, setShown] = useState<string | null>(null);
  const rows = inboxRows(items.filter((item) => item.toSessionId === sessionId));
  if (rows.length === 0) return null;
  return (
    <div className="chat-inbox" role="region" aria-label={COPY.inboxTitle}>
      {rows.map((row) => (
        <div key={row.id} className="chat-inbox-card" data-testid={`chat-inbox-card-${row.id}`}>
          <strong>{row.headline}</strong>
          {shown === row.id && (
            <>
              <span className="muted">
                {COPY.reported(row.fromBotName)}. {COPY.otherBotsWords}
              </span>
              <blockquote className="fleet-quote">{row.text}</blockquote>
            </>
          )}
          {row.soon && armed !== row.id && (
            <span className="muted" role="status" data-testid={`chat-inbox-soon-${row.id}`}>
              {COPY.carriesOnSoon}
            </span>
          )}
          {armed === row.id && (
            <span className="muted" role="status">
              {COPY.continueArmed}
            </span>
          )}
          <div className="fleet-actions">
            <button
              type="button"
              className="primary"
              data-testid={`chat-inbox-continue-${row.id}`}
              onClick={() => {
                setArmed(row.id);
                // The message box belongs to the chat; this only puts the cursor in it.
                document.querySelector<HTMLTextAreaElement>('[data-testid="chat-input"]')?.focus();
                onContinue();
              }}
            >
              {COPY.continueWith}
            </button>
            <button type="button" data-testid={`chat-inbox-show-${row.id}`} aria-expanded={shown === row.id} onClick={() => setShown(shown === row.id ? null : row.id)}>
              {shown === row.id ? 'Hide what it said' : 'Show what it said'}
            </button>
            <button type="button" data-testid={`chat-inbox-open-${row.id}`} onClick={() => onOpenSession(row.taskSessionId)}>
              {COPY.open}
            </button>
            <button type="button" data-testid={`chat-inbox-dismiss-${row.id}`} onClick={() => onDismiss(row.id)}>
              {COPY.dismiss}
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}
