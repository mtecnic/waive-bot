import { useEffect, useState } from 'react';
import type { PermissionPreset } from '../../../../shared/sandbox';
import type { ChatControls as Controls, ChatControlsPatch } from '../../../../shared/sessions';
import type { Settings } from '../../../../shared/settings';
import { levelUnchangedYet, needsTrustConfirmation, TRUST_CONFIRM_COPY } from '../bots/botCopy';
import type { ConfirmedLevel } from '../bots/botCopy';
import { chatLevel } from './levelModel';
import { PERMISSION_LABELS, PERMISSION_ORDER, THINKING_LABELS } from './statusCopy';

interface ChatControlsProps {
  settings: Settings;
  controls: Controls;
  /** Whether this conversation has a level of its own. While false the picker shows its bot's. */
  modeChosen: boolean;
  botId: string;
  /** False once the conversation has started: it stays with the bot it began with. */
  botChangeable: boolean;
  /** Set in a group conversation: the group answers, so there is no single bot to pick and none is shown. */
  groupName?: string;
  planFirst: boolean;
  disabled: boolean;
  onControls(patch: ChatControlsPatch): void;
  /** The owner said yes to "Trusted" or "Full auto" for this bot for the first time: remembered with the bot. */
  onLevelConfirmed(botId: string, level: ConfirmedLevel): void;
  onBot(botId: string): void;
  onPlanFirst(value: boolean): void;
}

const THINKING_VALUES = ['off', 'auto', 'on'] as const;

/**
 * The switches of one conversation: who answers, how much it may do without
 * asking and how carefully it thinks. They are sent to the host, which applies
 * them to a running task from its next step, and the level also to a request
 * that is waiting for the owner; the page itself enforces nothing.
 */
export function ChatControls({ settings, controls, modeChosen, botId, botChangeable, groupName, planFirst, disabled, onControls, onLevelConfirmed, onBot, onPlanFirst }: ChatControlsProps) {
  const simple = settings.ui.simpleMode;
  const bot = settings.bots.find((entry) => entry.id === botId);
  const known = bot !== undefined;
  const group = groupName !== undefined;
  const level = chatLevel({ modeChosen, mode: controls.permissionMode, bot, group });
  /** "Trusted" or "Full auto" was picked and has to be confirmed first; nothing was sent yet. */
  const [asked, setAsked] = useState<ConfirmedLevel | null>(null);
  // The question belongs to one bot and one conversation: it does not follow the owner to another.
  useEffect(() => {
    setAsked(null);
  }, [botId, groupName]);

  const choose = (mode: PermissionPreset): void => {
    // In a group there is no one bot to remember the answer with, so the two loosest levels are asked about each time.
    if (needsTrustConfirmation(mode, group ? undefined : bot)) setAsked(mode);
    else {
      setAsked(null);
      onControls({ permissionMode: mode });
    }
  };
  const confirm = (mode: ConfirmedLevel): void => {
    setAsked(null);
    if (!group && bot !== undefined) onLevelConfirmed(bot.id, mode);
    onControls({ permissionMode: mode });
  };
  return (
    <div className="chat-controls" data-testid="chat-controls">
      {groupName !== undefined ? (
        // A picker naming one bot here suggested that bot was taking part, even when it is not in the group.
        <span data-testid="chat-group-label">
          <span className="muted">Group</span> {groupName}
        </span>
      ) : (
        <label>
          <span className="muted">Bot</span>
          <select
            data-testid="bot-picker"
            value={botId}
            disabled={disabled || !botChangeable}
            title={botChangeable ? undefined : 'Start a new chat to talk to another bot'}
            onChange={(e) => {
              onBot(e.target.value);
            }}
          >
            {/* The bot this conversation was held with is gone: said in words, never as its internal name. */}
            {!known && <option value={botId}>A bot that was deleted</option>}
            {settings.bots.map((bot) => (
              <option key={bot.id} value={bot.id}>
                {bot.name}
              </option>
            ))}
          </select>
        </label>
      )}
      <label>
        <span className="muted">Asking</span>
        <select
          data-testid="chat-permission-mode"
          // The bot's own level is on the page whatever this conversation is set to.
          data-bot-level={level.botLevel ?? ''}
          value={level.shown ?? ''}
          disabled={disabled || level.fixed}
          title={level.fixed ? 'This bot is set to Read only on the Bots page. A chat cannot loosen that.' : level.shown !== null ? PERMISSION_LABELS[level.shown].hint : 'Each bot works at the level set for it on the Bots page.'}
          onChange={(e) => {
            const mode = PERMISSION_ORDER.find((entry) => entry === e.target.value);
            if (mode !== undefined) choose(mode);
          }}
        >
          {level.shown === null && <option value="">{group ? 'Each bot\u2019s own' : 'The bot\u2019s own'}</option>}
          {PERMISSION_ORDER.map((mode) => (
            <option key={mode} value={mode} title={PERMISSION_LABELS[mode].hint}>
              {PERMISSION_LABELS[mode].label}
            </option>
          ))}
        </select>
      </label>
      {level.note !== null && (
        <span className="muted chat-level-note" data-testid="chat-level-note">
          {level.note}
        </span>
      )}
      {asked !== null && (
        // Nothing has changed yet: "No" leaves the conversation at the level it had.
        <div className="chat-level-confirm" role="alertdialog" aria-label={`Confirm ${PERMISSION_LABELS[asked].label}`} data-testid="chat-level-confirm" data-level={asked}>
          <span data-testid="chat-level-question">{TRUST_CONFIRM_COPY[asked].question(group ? 'the bots in this chat' : (bot?.name ?? 'this bot'))}</span>
          <strong data-testid="chat-level-unchanged">{levelUnchangedYet(level.shown)}</strong>
          <button type="button" className="primary" data-testid="chat-level-yes" onClick={() => confirm(asked)}>
            {TRUST_CONFIRM_COPY[asked].yes}
          </button>
          <button type="button" data-testid="chat-level-no" onClick={() => setAsked(null)}>
            {TRUST_CONFIRM_COPY[asked].no}
          </button>
        </div>
      )}
      <label>
        <span className="muted">Thinking</span>
        <select
          data-testid="chat-thinking"
          value={controls.thinking}
          disabled={disabled}
          title={THINKING_LABELS[controls.thinking].hint}
          onChange={(e) => {
            const value = THINKING_VALUES.find((v) => v === e.target.value);
            if (value !== undefined) onControls({ thinking: value });
          }}
        >
          {THINKING_VALUES.map((value) => (
            <option key={value} value={value} title={THINKING_LABELS[value].hint}>
              {THINKING_LABELS[value].label}
            </option>
          ))}
        </select>
      </label>
      {!simple && (
        <label className="row" title="The bot writes a plan first. It waits for your OK before it starts, unless it is set to Trusted or Full auto, where it shows the plan and carries on">
          <input
            type="checkbox"
            data-testid="plan-first"
            checked={planFirst}
            disabled={disabled}
            onChange={(e) => {
              onPlanFirst(e.target.checked);
            }}
          />
          Plan first
        </label>
      )}
    </div>
  );
}
