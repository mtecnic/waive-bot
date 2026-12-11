import type { ReactNode } from 'react';
import type { BotDefinition } from '../../../../shared/bots';

export interface BotGrantsProps {
  bots: readonly Pick<BotDefinition, 'id' | 'name' | 'chatOnly'>[];
  allowed: ReadonlySet<string>;
  onToggle: (botId: string, on: boolean) => void;
  /** Shown after a bot's name: for example whether its sign-in details are saved. */
  status?: (botId: string) => ReactNode;
  disabled?: boolean;
}

/**
 * "Bots that may use this": one tick per bot. A tick puts the connection's
 * actions on that bot's own tool list, which is the only thing that switches
 * a connection on for a bot.
 */
export function BotGrants({ bots, allowed, onToggle, status, disabled }: BotGrantsProps) {
  return (
    <fieldset className="connector-group">
      <legend>Bots that may use this</legend>
      <p className="muted">Only the bots you tick can see or use this connection. Every other bot does not know it exists.</p>
      <ul className="connector-bots">
        {bots.map((bot) => (
          <li key={bot.id} className="row">
            <label className="connector-check">
              <input type="checkbox" data-testid={`connector-bot-${bot.id}`} checked={allowed.has(bot.id)} disabled={disabled === true} onChange={(e) => onToggle(bot.id, e.target.checked)} />
              {bot.name}
            </label>
            {bot.chatOnly && allowed.has(bot.id) && <span className="muted">This bot only talks, so it will not use tools until that is changed on the Bots page.</span>}
            {allowed.has(bot.id) && status?.(bot.id)}
          </li>
        ))}
      </ul>
    </fieldset>
  );
}
