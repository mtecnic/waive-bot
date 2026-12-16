import { useState } from 'react';
import type { Settings } from '../../../../shared/settings';
import { SavedCheckbox } from '../discord/parts';
import { updateSettings } from './actions';
import { APPROVALS_IN_DM_COPY, gatewayCopy } from './gatewayCopy';
import { approvalsInDmOf, ownerOf, withApprovalsInDm } from './model';
import '../discord/discord.css';

/**
 * "Send approval requests from all my bots to my Discord DMs", for Discord only: when any bot of the app
 * needs the owner's answer, the bot on Discord sends them a direct message with buttons. Off until the owner switches it on here, and it needs somebody on the approved list
 * marked "This is me": the message goes to that one account and to nobody else.
 *
 * This is a setting like any other on this page. The messages are written and the answers are checked by the
 * main process; nothing here takes part in either.
 *
 * Shown on the Messaging page and again in Settings; `scope` keeps the two apart for tests.
 */
export function ApprovalsInDm({ settings, scope = 'gateway' }: { settings: Settings; scope?: string }) {
  const owner = ownerOf(settings, 'discord');
  const on = approvalsInDmOf(settings);
  const [failed, setFailed] = useState(false);
  const save = (next: boolean): Promise<boolean> => {
    setFailed(false);
    return updateSettings((latest) => withApprovalsInDm(latest, next))
      .catch(() => false)
      .then((ok) => {
        if (!ok) setFailed(true);
        return ok;
      });
  };
  return (
    <div className="dc-block" data-testid={`${scope}-approvals-in-dm`} data-on={on && owner !== undefined ? 'true' : 'false'}>
      <h4 className="dc-block-title">{APPROVALS_IN_DM_COPY.title}</h4>
      {/* As everywhere on this card: the switch and how it stands first, what it means under it. */}
      {owner === undefined ? (
        <p className="dc-note" data-testid={`${scope}-approvals-in-dm-needs-owner`}>
          {APPROVALS_IN_DM_COPY.needsOwner}
        </p>
      ) : (
        <>
          <SavedCheckbox className="dc-toggle" testId={`${scope}-approvals-in-dm-switch`} checked={on} label={APPROVALS_IN_DM_COPY.label} onSave={save} />
          <p className="muted" data-testid={`${scope}-approvals-in-dm-who`}>
            {on ? APPROVALS_IN_DM_COPY.onFor(owner.name) : APPROVALS_IN_DM_COPY.offFor(owner.name)}
          </p>
        </>
      )}
      <p className="muted">{APPROVALS_IN_DM_COPY.intro}</p>
      <p className="muted">{APPROVALS_IN_DM_COPY.limits}</p>
      {failed && <p className="inline-error">{gatewayCopy.saveFailed}</p>}
    </div>
  );
}
