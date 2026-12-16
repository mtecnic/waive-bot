import { useEffect, useState } from 'react';
import type { DiscordSettings as DiscordSettingsValue } from '../../../../shared/settings';
import { useAppStore } from '../../state/appStore';
import { copy } from '../discord/copy';
import { DiscordSetup } from '../discord/DiscordSetup';
import { ChannelPicker, PairingList, SavedCheckbox, Spinner, StatusLine } from '../discord/parts';
import { updateDiscordSettings } from '../discord/settingsActions';
import { ApprovalsInDm } from '../gateway/ApprovalsInDm';
import { Behaviour } from '../gateway/Behaviour';
import { ToolAccess } from '../gateway/ToolAccess';
import { useGatewayStatus } from '../gateway/useGatewayStatus';
import '../discord/discord.css';

type Busy = 'disconnect' | 'forget';

function ModelOverride({ discord }: { discord: DiscordSettingsValue }) {
  const providers = useAppStore((s) => s.settings?.providers);
  const models = useAppStore((s) => s.models);
  const enabled = (providers ?? []).filter((p) => p.enabled);
  const selected = discord.model ?? '';
  const listed = new Set<string>();
  for (const provider of enabled) {
    for (const model of models[provider.id]?.models ?? []) listed.add(`${provider.id}/${model.id}`);
  }
  return (
    <div className="dc-block">
      <h4 className="dc-block-title" id="discord-model-title">
        {copy.modelTitle}
      </h4>
      <select
        data-testid="discord-model"
        aria-labelledby="discord-model-title"
        value={selected}
        onChange={(e) => {
          const value = e.target.value;
          void updateDiscordSettings((d) => {
            if (value !== '') return { ...d, model: value };
            // "Same as chat" is the absence of an override, not an empty one.
            const { model: _model, ...rest } = d;
            return rest;
          });
        }}
      >
        <option value="">{copy.modelSameAsChat}</option>
        {/* Keeps the saved choice visible while its provider is still loading or unreachable. */}
        {selected !== '' && !listed.has(selected) && <option value={selected}>{copy.modelUnavailable(selected)}</option>}
        {enabled.map((provider) => (
          <optgroup key={provider.id} label={provider.label}>
            {(models[provider.id]?.models ?? []).map((model) => (
              <option key={model.id} value={`${provider.id}/${model.id}`}>
                {provider.label} / {model.id}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
    </div>
  );
}

/**
 * The owner's switch for tools on Discord, and what each approved person and
 * allowed channel may ask the bot to do. The same controls as on the
 * Messaging page; channels are ticked in the picker above, so this part only
 * sets what the ticked ones allow.
 */
function DiscordToolAccess() {
  const settings = useAppStore((s) => s.settings);
  const { statuses } = useGatewayStatus();
  if (settings === null) return null;
  return (
    <div className="dc-block" data-testid="discord-tool-access">
      <h4 className="dc-block-title">{copy.toolsTitle}</h4>
      <ToolAccess settings={settings} platform="discord" status={statuses.discord} scope="discord-settings" pickPlaces={false} />
      <ApprovalsInDm settings={settings} scope="discord-settings" />
      <Behaviour settings={settings} platform="discord" scope="discord-settings" />
    </div>
  );
}

function Manage({ discord }: { discord: DiscordSettingsValue }) {
  const status = useAppStore((s) => s.discord);
  const [busy, setBusy] = useState<Busy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inviteUrl = status?.inviteUrl;

  const disconnect = (forget: boolean): void => {
    setBusy(forget ? 'forget' : 'disconnect');
    setError(null);
    window.waivebot.discord
      .disconnect(forget)
      .then(
        (next) => {
          useAppStore.getState().acceptDiscordStatus(next);
        },
        () => {
          setError(copy.disconnectFailed);
        },
      )
      .finally(() => {
        setBusy(null);
      });
  };

  return (
    <div className="dc-settings" data-testid="discord-settings">
      <div className="dc-block">
        <StatusLine status={status} botName={status?.botName ?? discord.botName ?? copy.fallbackBotName} />
        <p className="muted">{copy.onlyWhileOpen}</p>
        <p className="dc-note" data-testid="discord-untested">
          {copy.untested}
        </p>
        <div className="row">
          <button
            type="button"
            data-testid="discord-invite"
            disabled={inviteUrl === undefined}
            onClick={() => {
              if (inviteUrl !== undefined) void window.waivebot.app.openExternal(inviteUrl).catch(() => undefined);
            }}
          >
            {copy.invite}
          </button>
        </div>
      </div>

      <ChannelPicker status={status} discord={discord} />
      <PairingList status={status} discord={discord} />

      <div className="dc-block">
        <h4 className="dc-block-title">{copy.answersTitle}</h4>
        <SavedCheckbox
          className="dc-toggle"
          testId="discord-respond-mentions"
          checked={discord.respondToMentions}
          label={copy.respondToMentions}
          onSave={(respondToMentions) => updateDiscordSettings((d) => ({ ...d, respondToMentions }))}
        />
        <SavedCheckbox
          className="dc-toggle"
          testId="discord-respond-dms"
          checked={discord.respondToDms}
          label={copy.respondToDms}
          onSave={(respondToDms) => updateDiscordSettings((d) => ({ ...d, respondToDms }))}
        />
      </div>

      <DiscordToolAccess />

      <ModelOverride discord={discord} />

      <div className="row">
        <button
          type="button"
          data-testid="discord-disconnect"
          disabled={busy !== null}
          onClick={() => {
            disconnect(false);
          }}
        >
          {busy === 'disconnect' ? <Spinner /> : null} {copy.disconnect}
        </button>
        <button
          type="button"
          className="danger"
          data-testid="discord-forget"
          disabled={busy !== null}
          onClick={() => {
            disconnect(true);
          }}
        >
          {busy === 'forget' ? <Spinner /> : null} {copy.disconnectForget}
        </button>
      </div>
      {error !== null && <p className="inline-error">{error}</p>}
    </div>
  );
}

/**
 * The Discord section of Settings. Shows the setup steps while there is no
 * running bot, and after that its status, where it answers, who may message
 * it, and the ways to switch it off.
 */
export function DiscordSettings() {
  const discord = useAppStore((s) => s.settings?.integrations.discord);
  const status = useAppStore((s) => s.discord);
  // Once the steps are on screen they stay until the owner closes them, even
  // though the bot comes online half way through.
  const [inSetup, setInSetup] = useState<boolean | null>(null);

  const off = status === null ? null : status.state === 'off';
  useEffect(() => {
    if (off === null) return;
    // A bot that is off has nothing to manage. The steps pick the right place
    // to start: step 2 when its token is still saved, step 1 otherwise.
    if (inSetup === null) setInSetup(off);
    else if (!inSetup && off) setInSetup(true);
  }, [off, inSetup]);

  if (discord === undefined || inSetup === null) {
    return (
      <p className="muted" data-testid="discord-settings-loading">
        {copy.loading}
      </p>
    );
  }
  if (inSetup) {
    return (
      <DiscordSetup
        onDone={() => {
          setInSetup(false);
        }}
      />
    );
  }
  return <Manage discord={discord} />;
}
