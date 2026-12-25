import { useCallback, useEffect, useMemo, useState } from 'react';
import { describeAtoms, describeHow, LEARNED_RULE_IDLE_DAYS } from '../../../../shared/learnedTrust';
import type { LearnedNotice, LearnedRule } from '../../../../shared/learnedTrust';
import { useAppStore } from '../../state/appStore';
import { formatWhen } from './describe';
import './approvals.css';

/**
 * Learned trust as the owner sees it: every rule the app made from the owner's own answers, what it covers, how
 * it came about, when it was last used, and the button that takes it back. Nothing here makes a rule or adds to
 * a count; the page can only read the list and take a rule back. The names and addresses are data, shown as text.
 */

function useNames(): { botName(id: string): string; mailboxAddress(id: string): string | undefined } {
  const bots = useAppStore((state) => state.settings?.bots);
  const mailboxes = useAppStore((state) => state.settings?.mail.mailboxes);
  return useMemo(
    () => ({
      botName: (id: string) => bots?.find((bot) => bot.id === id)?.name ?? id,
      mailboxAddress: (id: string) => mailboxes?.find((mailbox) => mailbox.id === id)?.address,
    }),
    [bots, mailboxes],
  );
}

function capital(text: string): string {
  return text === '' ? text : `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

/** The list on the Approvals page, under the standing permissions. */
export function LearnedRules() {
  const [rules, setRules] = useState<LearnedRule[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const names = useNames();

  const refresh = useCallback(async () => {
    try {
      setRules(await window.waivebot.approvals.learned());
    } catch {
      setRules([]);
    }
  }, []);

  useEffect(() => {
    void refresh();
    return window.waivebot.approvals.onLearnedChanged(() => void refresh());
  }, [refresh]);

  const takeBack = async (rule: LearnedRule): Promise<void> => {
    setNotice(null);
    try {
      await window.waivebot.approvals.revokeLearned(rule.id);
    } catch {
      setNotice('That could not be taken back. Please try again.');
    }
    void refresh();
  };

  return (
    <section className="approvals-grants approvals-learned" data-testid="learned-rules" aria-label="What you stopped being asked about">
      <h3>What you stopped being asked about</h3>
      {notice !== null && (
        <p className="approvals-notice" role="status">
          {notice}
        </p>
      )}
      {rules.length === 0 ? (
        <p className="muted" data-testid="learned-empty">
          Nothing yet. Sending mail, and on Windows a Git command, ask every time. After you have allowed the same thing several times in a row, the request offers “Allow and stop asking for this”, and what you choose there is listed here. A Git command
          that can throw work away always asks, and so does a Git push, unless you switched on in Settings that it can stop asking.
        </p>
      ) : (
        <>
          <p className="muted">
            Each of these came from your own answers and covers exactly what it says. One “Don’t allow” for it ends it, it ends by itself when it was not used for {LEARNED_RULE_IDLE_DAYS} days, and you can take it back here.
          </p>
          <p className="muted">
            Each address stands by itself: a message you allowed to several people is listed once for each of them, and a later message to just one of them goes without asking too. A message still asks when the bot has read things other people wrote
            earlier in the same conversation or task (unless the bot is at Full auto), when it carries a file that came from outside, and after the daily limit. Unless you switched it on in Settings, a Git command goes without asking only while you
            are at the app (never in a scheduled task), and never for a push. It asks again whenever the app finds something in the folder it does not know to be harmless.
          </p>
          <ul className="approvals-grant-list">
            {rules.map((rule) => (
              <li key={rule.id} className="approvals-grant" data-testid="learned-row" data-learned-type={rule.atom.type} data-learned-how={rule.how}>
                <div>
                  <div className="approvals-grant-what" data-testid="learned-what">
                    {capital(describeAtoms([rule.atom], { botName: names.botName(rule.botId), mailboxAddress: names.mailboxAddress }))}
                  </div>
                  <div className="muted" data-testid="learned-how">
                    {describeHow(rule)}
                    {rule.answers.length > 0 ? ` on ${rule.answers.map((at) => formatWhen(at) || at).join(', ')}` : ''}. {rule.lastUsedAt !== undefined ? `Last used ${formatWhen(rule.lastUsedAt) || rule.lastUsedAt}` : 'Not used yet'}; used{' '}
                    {rule.uses === 1 ? 'once' : `${rule.uses} times`}.
                  </div>
                </div>
                <button type="button" data-testid="learned-revoke" onClick={() => void takeBack(rule)}>
                  Take back
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

/**
 * Told once, wherever the owner is, when the app made a rule by itself: at Full auto, at the last of the
 * owner's answers in a row. It says exactly what stopped asking and offers to take it back on the spot.
 */
export function LearnedNoticeBar() {
  const [notices, setNotices] = useState<LearnedNotice[]>([]);
  const names = useNames();

  useEffect(() => window.waivebot.approvals.onLearnedNotice((notice) => setNotices((before) => [...before, notice].slice(-5))), []);

  const current = notices[0];
  if (current === undefined) return null;
  const done = (): void => setNotices((before) => before.slice(1));
  const takeBack = async (): Promise<void> => {
    for (const rule of current.rules) await window.waivebot.approvals.revokeLearned(rule.id).catch(() => undefined);
    done();
  };
  return (
    <aside className="learned-notice" role="status" data-testid="learned-notice">
      <p>
        <strong>The app stopped asking about something.</strong> You allowed it several times in a row, and {current.botName} is at Full auto, so from now on this goes without asking:{' '}
        <span data-testid="learned-notice-what">{describeAtoms(current.rules.map((rule) => rule.atom), { botName: current.botName, mailboxAddress: names.mailboxAddress })}</span>. It is listed on the Approvals page.
      </p>
      <div className="learned-notice-actions">
        <button type="button" data-testid="learned-notice-undo" onClick={() => void takeBack()}>
          Take back
        </button>
        <button type="button" className="primary" data-testid="learned-notice-ok" onClick={done}>
          OK
        </button>
      </div>
    </aside>
  );
}
