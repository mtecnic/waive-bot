import { useEffect, useState } from 'react';
import { GATEWAY_INSTRUCTION_MAX, GATEWAY_KEEP_MESSAGES_MAX, GATEWAY_KEEP_MESSAGES_MIN } from '../../../../shared/gateway';
import type { GatewayBehaviour, GatewayPlatform } from '../../../../shared/gateway';
import type { Settings } from '../../../../shared/settings';
import { SavedCheckbox } from '../discord/parts';
import { updateSettings } from './actions';
import { ALL_MESSAGES_STEPS, BEHAVIOUR_COPY, gatewayCopy, PLATFORM_COPY } from './gatewayCopy';
import { allowToolsOf, behaviourOf, PRESETS, recapNeedsOwner, withBehaviourEdit, withPreset } from './model';
import '../discord/discord.css';

/**
 * "How the bot behaves" on one platform: three presets to start from, then
 * the settings themselves. Everything here is the owner's choice, made in
 * this window and saved at once; nothing typed on the platform reaches it.
 *
 * It decides what a reply may know, when the bot speaks and what it keeps.
 * It gives nobody a tool: that is the separate switch further up the card,
 * which no preset touches.
 *
 * Shown on the Messaging page and, for Discord, again in Settings; `scope`
 * keeps the two apart for tests.
 */

const KNOWS: readonly GatewayBehaviour['knows'][] = ['nothing', 'bot-memory', 'memory-and-latest-chat'];

export function Behaviour({ settings, platform, scope = 'gateway' }: { settings: Settings; platform: GatewayPlatform; scope?: string }) {
  const behaviour = behaviourOf(settings, platform);
  const words = PLATFORM_COPY[platform];
  const places = `${words.place}s`;
  const [failed, setFailed] = useState(false);
  const save = (change: (current: Settings) => Settings): Promise<boolean> => {
    setFailed(false);
    return updateSettings(change)
      .catch(() => false)
      .then((ok) => {
        if (!ok) setFailed(true);
        return ok;
      });
  };
  const edit = (change: Parameters<typeof withBehaviourEdit>[2]): Promise<boolean> => save((latest) => withBehaviourEdit(latest, platform, change));

  // Typed values are kept here until the field is left, so a half-typed number or sentence is never saved.
  const [instruction, setInstruction] = useState(behaviour.instruction ?? '');
  const [keep, setKeep] = useState(String(behaviour.conversations.keepMessages));
  useEffect(() => setInstruction(behaviour.instruction ?? ''), [behaviour.instruction]);
  useEffect(() => setKeep(String(behaviour.conversations.keepMessages)), [behaviour.conversations.keepMessages]);

  const saveKeep = (): void => {
    const typed = Math.round(Number(keep));
    if (!Number.isFinite(typed)) {
      setKeep(String(behaviour.conversations.keepMessages));
      return;
    }
    const next = Math.min(GATEWAY_KEEP_MESSAGES_MAX, Math.max(GATEWAY_KEEP_MESSAGES_MIN, typed));
    setKeep(String(next));
    if (next !== behaviour.conversations.keepMessages) void edit({ conversations: { keepMessages: next } });
  };
  const saveInstruction = (): void => {
    const next = instruction.trim().slice(0, GATEWAY_INSTRUCTION_MAX);
    if (next !== (behaviour.instruction ?? '')) void edit({ instruction: next });
  };

  return (
    <div className="dc-block" data-testid={`${scope}-behaviour-${platform}`} data-preset={behaviour.preset}>
      <h4 className="dc-block-title">{BEHAVIOUR_COPY.title}</h4>
      <p className="muted">{BEHAVIOUR_COPY.intro(words.name)}</p>
      <ul className="dc-pairings">
        {PRESETS.map((preset) => (
          <li className="dc-pairing" key={preset}>
            <div className="row">
              <button type="button" className={behaviour.preset === preset ? 'primary' : undefined} aria-pressed={behaviour.preset === preset} data-testid={`${scope}-preset-${platform}-${preset}`} onClick={() => void save((latest) => withPreset(latest, platform, preset))}>
                {BEHAVIOUR_COPY.presets[preset].label}
              </button>
              <span className="muted">{BEHAVIOUR_COPY.presets[preset].hint}</span>
            </div>
          </li>
        ))}
      </ul>
      <p className="muted" data-testid={`${scope}-preset-now-${platform}`}>
        {behaviour.preset === 'custom' ? BEHAVIOUR_COPY.presetCustom : BEHAVIOUR_COPY.presetNow(BEHAVIOUR_COPY.presets[behaviour.preset].label)}
      </p>
      {behaviour.preset === 'public' && (
        <p className="dc-note" data-testid={`${scope}-public-tools-${platform}`} data-tools={allowToolsOf(settings, platform) ? 'on' : 'off'}>
          {BEHAVIOUR_COPY.publicTools(allowToolsOf(settings, platform))}
        </p>
      )}

      <label className="dc-field">
        <span>{BEHAVIOUR_COPY.knows.label}</span>
        <select data-testid={`${scope}-knows-${platform}`} value={behaviour.knows} onChange={(e) => void edit({ knows: e.target.value as GatewayBehaviour['knows'] })}>
          {KNOWS.map((value) => (
            <option key={value} value={value}>
              {BEHAVIOUR_COPY.knows.options[value]}
            </option>
          ))}
        </select>
      </label>
      <p className="muted">{BEHAVIOUR_COPY.knows.hints[behaviour.knows]}</p>
      {recapNeedsOwner(settings, platform) && (
        <p className="dc-note" data-testid={`${scope}-needs-owner-${platform}`}>
          {BEHAVIOUR_COPY.knows.needsOwner}
        </p>
      )}

      <label className="dc-field">
        <span>{BEHAVIOUR_COPY.answers.label}</span>
        <select data-testid={`${scope}-answers-${platform}`} value={behaviour.answers} onChange={(e) => void edit({ answers: e.target.value as GatewayBehaviour['answers'] })}>
          <option value="direct">{BEHAVIOUR_COPY.answers.options.direct}</option>
          <option value="all-in-channels">{BEHAVIOUR_COPY.answers.options['all-in-channels'](places)}</option>
        </select>
      </label>
      {behaviour.answers === 'all-in-channels' && (
        <div data-testid={`${scope}-all-messages-steps-${platform}`}>
          <p className="muted">{BEHAVIOUR_COPY.answers.hint(places)}</p>
          <p className="muted">{BEHAVIOUR_COPY.answers.stepsTitle(words.name)}</p>
          <ol className="dc-guide">
            {ALL_MESSAGES_STEPS[platform].map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ol>
        </div>
      )}

      <label className="dc-field">
        <span>{BEHAVIOUR_COPY.conversations.label}</span>
        <select data-testid={`${scope}-scope-${platform}`} value={behaviour.conversations.scope} onChange={(e) => void edit({ conversations: { scope: e.target.value as GatewayBehaviour['conversations']['scope'] } })}>
          <option value="channel">{BEHAVIOUR_COPY.conversations.scope.channel(words.place)}</option>
          <option value="person">{BEHAVIOUR_COPY.conversations.scope.person(words.place)}</option>
        </select>
      </label>
      <p className="muted">{BEHAVIOUR_COPY.conversations.scopeHint}</p>
      <label className="dc-field">
        <span>{BEHAVIOUR_COPY.conversations.keep}</span>
        <input
          type="number"
          inputMode="numeric"
          min={GATEWAY_KEEP_MESSAGES_MIN}
          max={GATEWAY_KEEP_MESSAGES_MAX}
          step={1}
          data-testid={`${scope}-keep-${platform}`}
          value={keep}
          onChange={(e) => setKeep(e.target.value)}
          onBlur={saveKeep}
        />
      </label>
      <p className="muted">{BEHAVIOUR_COPY.conversations.keepHint}</p>
      <SavedCheckbox className="dc-toggle" testId={`gateway-remember-${platform}`} checked={behaviour.conversations.remember} label={BEHAVIOUR_COPY.conversations.remember} onSave={(on) => edit({ conversations: { remember: on } })} />
      <p className="muted">{BEHAVIOUR_COPY.conversations.rememberHint}</p>

      <label className="dc-field">
        <span>{BEHAVIOUR_COPY.talks.label}</span>
        <select data-testid={`${scope}-length-${platform}`} value={behaviour.replyLength} onChange={(e) => void edit({ replyLength: e.target.value as GatewayBehaviour['replyLength'] })}>
          <option value="normal">{BEHAVIOUR_COPY.talks.length.normal}</option>
          <option value="short">{BEHAVIOUR_COPY.talks.length.short}</option>
        </select>
      </label>
      <label className="dc-field">
        <span>{BEHAVIOUR_COPY.talks.instruction}</span>
        <textarea
          rows={3}
          maxLength={GATEWAY_INSTRUCTION_MAX}
          data-testid={`${scope}-instruction-${platform}`}
          placeholder={BEHAVIOUR_COPY.talks.instructionPlaceholder}
          value={instruction}
          onChange={(e) => setInstruction(e.target.value.slice(0, GATEWAY_INSTRUCTION_MAX))}
          onBlur={saveInstruction}
        />
      </label>
      <p className="muted">{BEHAVIOUR_COPY.talks.instructionHint(GATEWAY_INSTRUCTION_MAX - instruction.length)}</p>
      {failed && <p className="inline-error">{gatewayCopy.saveFailed}</p>}
    </div>
  );
}
