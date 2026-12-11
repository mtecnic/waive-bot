import { useEffect, useState } from 'react';
import { useAppStore } from '../../state/appStore';
import { MailboxesPanel } from '../mailboxes/MailboxesPanel';
import { AccessSection, RulesSection } from './AccessAndRules';
import { DraftsSection } from './DraftsSection';
import { MAIL_TABS, TAB_COPY } from './mailLogic';
import type { MailTab } from './mailLogic';
import { MessagesSection } from './MessagesSection';
import './mail.css';

/**
 * The Mail page: the owner's own view of their mailboxes, what was held back
 * from the bots, the drafts waiting to be sent, who may do what, and the
 * sending rules. Nothing on this page sends a message by itself: the nearest
 * thing, "Ask to send", raises a request in Approvals like a bot's would.
 */
export function MailView() {
  const settings = useAppStore((s) => s.settings);
  const wanted = useAppStore((s) => s.mailTabWanted);
  const [tab, setTab] = useState<MailTab>(wanted ?? 'mailboxes');
  // Another page asked for a tab ("Open Drafts"): show it once, then the owner's own clicks decide again.
  useEffect(() => {
    if (wanted === null) return;
    setTab(wanted);
    useAppStore.setState({ mailTabWanted: null });
  }, [wanted]);

  return (
    <section className="feature-view mail-view" data-testid="mail-view">
      <h2>Mail</h2>
      <p className="muted">Your mailboxes, the mail that was kept from bots, the drafts bots have written, and who may do what. Nothing here sends a message by itself.</p>
      <div className="mail-tabs" role="tablist" aria-label="Mail">
        {MAIL_TABS.map((name) => (
          <button key={name} type="button" role="tab" aria-selected={tab === name} className={tab === name ? 'mail-tab mail-tab-on' : 'mail-tab'} data-testid={`mail-tab-${name}`} onClick={() => setTab(name)}>
            {TAB_COPY[name]}
          </button>
        ))}
      </div>
      <div className="mail-panel" role="tabpanel" data-testid={`mail-panel-${tab}`}>
        {tab === 'mailboxes' && <MailboxesPanel onConnected={() => setTab('access')} />}
        {settings === null && tab !== 'mailboxes' && <p className="muted">Settings are still loading.</p>}
        {settings !== null && tab === 'messages' && <MessagesSection mailboxes={settings.mail.mailboxes} bots={settings.bots} />}
        {settings !== null && tab === 'drafts' && <DraftsSection mailboxes={settings.mail.mailboxes} bots={settings.bots} />}
        {settings !== null && tab === 'access' && <AccessSection settings={settings} />}
        {settings !== null && tab === 'rules' && <RulesSection settings={settings} />}
      </div>
    </section>
  );
}
