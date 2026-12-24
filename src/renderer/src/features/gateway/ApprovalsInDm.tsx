import { useState } from 'react';
import type { Settings } from '../../../../shared/settings';
import { SavedCheckbox } from '../discord/parts';
import { updateSettings } from './actions';
import { APPROVALS_IN_DM_COPY, APPROVALS_ON_TELEGRAM_COPY, gatewayCopy } from './gatewayCopy';
import { approvalsInDmOf, ownerOf, withApprovalsInDm } from './model';
import type { AnswerPlatform } from './model';
import '../discord/discord.css';

/**
 * "Send approval requests from all my bots to my Discord DMs", and the same for Telegram: when any bot of the app
 * needs the owner's answer, the bot on that service sends them a direct message with buttons. Each is off until the
 * owner switches it on here, and needs somebody on the approved list marked "This is me": the message goes to that
 * one account and to nobody else.
 *
 * This is a setting like any other on this page. The messages are written and the answers are checked by the
 * main process; nothing here takes part in either.
 *
 * Shown on the Messaging page and, for Discord, again in Settings; `scope` keeps them apart for tests.
 */
export function ApprovalsInDm({ settings, platform = 'discord', scope = 'gateway' }: { settings: Settings; platform?: AnswerPlatform; scope?: string }) {
  const copy = platform === 'telegram' ? APPROVALS_ON_TELEGRAM_COPY : APPROVALS_IN_DM_COPY;
  const owner = ownerOf(settings, platform);
  const on = approvalsInDmOf(settings, platform);
  const [failed, setFailed] = useState(false);
  const save = (next: boolean): Promise<boolean> => {
    setFailed(false);
    return updateSettings((latest) => withApprovalsInDm(latest, next, platform))
      .catch(() => false)
      .then((ok) => {
        if (!ok) setFailed(true);
        return ok;
      });
  };
  return (
    <div className="dc-block" data-testid={`${scope}-approvals-in-dm`} data-on={on && owner !== undefined ? 'true' : 'false'}>
      <h4 className="dc-block-title">{copy.title}</h4>
      {/* As everywhere on this card: the switch and how it stands first, what it means under it. */}
      {owner === undefined ? (
        <p className="dc-note" data-testid={`${scope}-approvals-in-dm-needs-owner`}>
          {copy.needsOwner}
        </p>
      ) : (
        <>
          <SavedCheckbox className="dc-toggle" testId={`${scope}-approvals-in-dm-switch`} checked={on} label={copy.label} onSave={save} />
          <p className="muted" data-testid={`${scope}-approvals-in-dm-who`}>
            {on ? copy.onFor(owner.name) : copy.offFor(owner.name)}
          </p>
        </>
      )}
      <p className="muted">{copy.intro}</p>
      <p className="muted">{copy.limits}</p>
      {failed && <p className="inline-error">{gatewayCopy.saveFailed}</p>}
    </div>
  );
}
