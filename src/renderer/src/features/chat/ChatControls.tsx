import { PermissionPreset } from '../../../../shared/sandbox';
import type { ChatControls as Controls, ChatControlsPatch } from '../../../../shared/sessions';
import type { Settings } from '../../../../shared/settings';
import { PERMISSION_LABELS, PERMISSION_ORDER, THINKING_LABELS } from './statusCopy';

interface ChatControlsProps {
  settings: Settings;
  controls: Controls;
  botId: string;
  /** False once the conversation has started: it stays with the bot it began with. */
  botChangeable: boolean;
  /** Set in a group conversation: the group answers, so there is no single bot to pick and none is shown. */
  groupName?: string;
  planFirst: boolean;
  disabled: boolean;
  onControls(patch: ChatControlsPatch): void;
  onBot(botId: string): void;
  onPlanFirst(value: boolean): void;
}

const THINKING_VALUES = ['off', 'auto', 'on'] as const;

/**
 * The switches of one conversation: who answers, how much it may do without
 * asking and how carefully it thinks. They are sent to the host, which applies
 * them to a running task from its next step; the page itself enforces nothing.
 */
export function ChatControls({ settings, controls, botId, botChangeable, groupName, planFirst, disabled, onControls, onBot, onPlanFirst }: ChatControlsProps) {
  const simple = settings.ui.simpleMode;
  const known = settings.bots.some((bot) => bot.id === botId);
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
          value={controls.permissionMode}
          disabled={disabled}
          title={PERMISSION_LABELS[controls.permissionMode].hint}
          onChange={(e) => {
            const mode = PermissionPreset.safeParse(e.target.value);
            if (mode.success) onControls({ permissionMode: mode.data });
          }}
        >
          {PERMISSION_ORDER.map((mode) => (
            <option key={mode} value={mode} title={PERMISSION_LABELS[mode].hint}>
              {PERMISSION_LABELS[mode].label}
            </option>
          ))}
        </select>
      </label>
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
        <label className="row" title="The bot writes a plan and waits for your OK before it starts">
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
