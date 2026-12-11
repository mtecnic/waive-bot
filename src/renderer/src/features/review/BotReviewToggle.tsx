import { useEffect, useState } from 'react';
import type { BotDefinition } from '../../../../shared/bots';
import type { ReviewAvailability } from '../../../../shared/review';
import { reviewToggleNote } from './reviewModel';

export interface BotReviewToggleProps {
  bot: BotDefinition;
  /** Simple mode: the switch is shown only when it is already on, so it can be switched off. */
  simple: boolean;
  onChange(review: BotDefinition['review']): void;
}

/**
 * The switch on a bot's page for "its changes are reviewed before they
 * land". It says what a review needs (Git on the computer, and this bot's
 * own folder being a Git project) and what happens when a review cannot be
 * had (the bot can only read). It cannot be switched on where Git is
 * missing or where this bot's folder cannot be reviewed, so no bot is left
 * read-only by a switch that could never work; it can always be switched
 * off.
 */
export function BotReviewToggle({ bot, simple, onChange }: BotReviewToggleProps) {
  const on = bot.review === 'worktree';
  const shown = !simple || on;
  const [availability, setAvailability] = useState<ReviewAvailability | null>(null);

  useEffect(() => {
    if (!shown) return;
    let live = true;
    setAvailability(null);
    window.waivebot.review.status(bot.id).then(
      (status) => {
        if (live) setAvailability(status);
      },
      () => {
        if (live) setAvailability({ git: false });
      },
    );
    return () => {
      live = false;
    };
    // The folder is part of what is asked: another folder for the same bot is another answer.
  }, [shown, bot.id, bot.workspaceRoot]);

  if (!shown) return null;
  const unusable = availability !== null && (!availability.git || availability.folder?.ok === false);
  const note = reviewToggleNote(availability, on);
  return (
    <fieldset className="bot-group" data-testid="bot-review">
      <legend>Review its changes first</legend>
      <label className="bot-check">
        <input type="checkbox" data-testid="bot-review-toggle" checked={on} disabled={!on && (availability === null || unusable)} onChange={(e) => onChange(e.target.checked ? 'worktree' : 'off')} />
        <span>
          <strong>Show me what it changed before anything lands in its folder</strong>
          <span className="muted"> You accept or reject each file under &quot;Changes to review&quot;.</span>
        </span>
      </label>
      <p className={note.warn ? 'banner banner-warn' : 'muted'} role={note.warn ? 'alert' : undefined} data-testid="bot-review-needs">
        {note.text}
      </p>
    </fieldset>
  );
}
