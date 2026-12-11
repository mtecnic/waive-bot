import { useState } from 'react';
import type { DiscordPairing, DiscordStatus } from '../../../../shared/discord';
import type { DiscordSettings } from '../../../../shared/settings';
import { useAppStore } from '../../state/appStore';
import { copy } from './copy';
import { removeApprovedUser, setChannelAllowed } from './settingsActions';
import './discord.css';

// Pieces shared by the setup steps and the Settings panel, so the channel
// picker and the approval list behave the same wherever they appear.

export function Spinner() {
  return <span className="dc-spinner" aria-hidden="true" />;
}

const STATE_LABEL: Record<DiscordStatus['state'], string> = {
  off: copy.statusOff,
  connecting: copy.statusConnecting,
  online: copy.statusOnline,
  error: copy.statusError,
};

/** The coloured dot with the bot's state in words, and the reason when it cannot connect. */
export function StatusLine({ status, botName }: { status: DiscordStatus | null; botName?: string }) {
  const state = status?.state ?? 'off';
  return (
    <div className="dc-status" data-testid="discord-status" data-state={state} role="status">
      <span className={`dc-dot dc-dot-${state}`} aria-hidden="true" />
      <span className="dc-status-text">
        {botName !== undefined && <strong>{botName}</strong>}
        {botName !== undefined && ' · '}
        {status === null ? copy.loading : STATE_LABEL[state]}
      </span>
      {state === 'error' && <p className="inline-error dc-status-error">{status?.error ?? copy.statusErrorFallback}</p>}
    </div>
  );
}

/**
 * A checkbox whose value is saved as soon as it is ticked. It shows the new
 * value at once and falls back to the saved one if the save fails, so a tick
 * never appears to be ignored while the save is on its way.
 */
export function SavedCheckbox(props: {
  checked: boolean;
  label: string;
  testId: string;
  className: string;
  onSave: (next: boolean) => Promise<boolean>;
}) {
  const [pending, setPending] = useState<boolean | null>(null);
  return (
    <label className={props.className}>
      <input
        type="checkbox"
        data-testid={props.testId}
        checked={pending ?? props.checked}
        onChange={(e) => {
          const next = e.target.checked;
          setPending(next);
          void props
            .onSave(next)
            .catch(() => false)
            .then(() => {
              // Only the latest tick may hand back to the saved value.
              setPending((current) => (current === next ? null : current));
            });
        }}
      />
      <span>{props.label}</span>
    </label>
  );
}

/** Servers and their text channels as checkboxes. Ticking saves at once. */
export function ChannelPicker({ status, discord }: { status: DiscordStatus | null; discord: DiscordSettings }) {
  const refreshDiscord = useAppStore((s) => s.refreshDiscord);
  const [refreshing, setRefreshing] = useState(false);
  const [failed, setFailed] = useState(false);
  const guilds = status?.guilds ?? [];
  const allowed = new Set(discord.allowedChannelIds);

  const refresh = (): void => {
    setRefreshing(true);
    void refreshDiscord().finally(() => {
      setRefreshing(false);
    });
  };

  return (
    <div className="dc-block" data-testid="discord-channels">
      <div className="row">
        <h4 className="dc-block-title">{copy.channelsTitle}</h4>
        <span className="spacer" />
        <button type="button" className="ghost" data-testid="discord-refresh" disabled={refreshing} onClick={refresh}>
          {refreshing ? <Spinner /> : null} {copy.refresh}
        </button>
      </div>
      {guilds.length === 0 && (
        <p className="muted" data-testid="discord-channels-empty">
          {copy.channelsEmpty}
        </p>
      )}
      {guilds.map((guild) => (
        <fieldset key={guild.id} className="dc-guild">
          <legend>{guild.name}</legend>
          {guild.channels.length === 0 && <p className="muted">{copy.channelsNone}</p>}
          {guild.channels.map((channel) => (
            <SavedCheckbox
              key={channel.id}
              className="dc-channel"
              testId={`discord-channel-${channel.id}`}
              checked={allowed.has(channel.id)}
              label={`# ${channel.name}`}
              onSave={(next) => {
                setFailed(false);
                return setChannelAllowed(channel.id, next).then((ok) => {
                  if (!ok) setFailed(true);
                  return ok;
                });
              }}
            />
          ))}
        </fieldset>
      ))}
      {failed && <p className="inline-error">{copy.saveFailed}</p>}
    </div>
  );
}

type PairingBusy = 'approving' | 'denying' | 'failed';

function PairingRow({ pairing }: { pairing: DiscordPairing }) {
  const refreshDiscord = useAppStore((s) => s.refreshDiscord);
  const [busy, setBusy] = useState<PairingBusy | null>(null);
  const working = busy === 'approving' || busy === 'denying';

  const approve = (): void => {
    setBusy('approving');
    // The main process remembers the person in settings when the code is
    // accepted; saving them from here as well could overwrite that write.
    window.waivebot.discord.approvePairing(pairing.code).then(
      (ok) => {
        setBusy(ok ? null : 'failed');
        void refreshDiscord();
      },
      () => {
        setBusy('failed');
      },
    );
  };
  const deny = (): void => {
    setBusy('denying');
    window.waivebot.discord.denyPairing(pairing.code).then(
      () => {
        setBusy(null);
        void refreshDiscord();
      },
      () => {
        setBusy('failed');
      },
    );
  };

  return (
    <li className="dc-pairing">
      <div className="row">
        <span className="dc-pairing-who">
          <strong>{pairing.userName}</strong> <span className="muted mono">{copy.pairingCode(pairing.code)}</span>
        </span>
        <span className="spacer" />
        <button
          type="button"
          className="primary"
          data-testid={`discord-approve-${pairing.code}`}
          disabled={working}
          onClick={approve}
        >
          {copy.approve}
        </button>
        <button type="button" data-testid={`discord-deny-${pairing.code}`} disabled={working} onClick={deny}>
          {copy.deny}
        </button>
      </div>
      {busy === 'failed' && <p className="inline-error">{copy.pairingFailed}</p>}
    </li>
  );
}

function ApprovedRow({ userId, name }: { userId: string; name: string }) {
  const [state, setState] = useState<'idle' | 'removing' | 'failed'>('idle');
  return (
    <li className="dc-pairing" data-testid={`discord-approved-${userId}`}>
      <div className="row">
        <span className="dc-pairing-who">
          <strong>{name}</strong>
        </span>
        <span className="spacer" />
        <button
          type="button"
          data-testid={`discord-remove-${userId}`}
          aria-label={copy.removePersonLabel(name)}
          disabled={state === 'removing'}
          onClick={() => {
            setState('removing');
            void removeApprovedUser(userId)
              .catch(() => false)
              .then((ok) => {
                // On success the row goes away with the saved settings.
                if (!ok) setState('failed');
              });
          }}
        >
          {copy.removePerson}
        </button>
      </div>
      {state === 'failed' && <p className="inline-error">{copy.saveFailed}</p>}
    </li>
  );
}

/** People who messaged the bot and wait for the owner's yes or no, then the people already approved. */
export function PairingList({
  status,
  discord,
  showIntro = true,
}: {
  status: DiscordStatus | null;
  discord: DiscordSettings;
  showIntro?: boolean;
}) {
  const pending = status?.pendingPairings ?? [];
  return (
    <div className="dc-block" data-testid="discord-pairing">
      <h4 className="dc-block-title">{copy.dmsTitle}</h4>
      {showIntro && <p className="muted">{copy.dmsIntro}</p>}
      {!discord.respondToDms && <p className="muted">{copy.dmsOff}</p>}
      {pending.length === 0 ? (
        <p className="muted" data-testid="discord-pairing-empty">
          {copy.dmsEmpty}
        </p>
      ) : (
        <ul className="dc-pairings">
          {pending.map((pairing) => (
            <PairingRow key={pairing.code} pairing={pairing} />
          ))}
        </ul>
      )}
      {discord.allowedUserIds.length > 0 && (
        // An approval can be taken back: without this list the only way was editing the settings file.
        <>
          <h5 className="dc-block-subtitle">{copy.approvedTitle}</h5>
          <ul className="dc-pairings" data-testid="discord-approved">
            {discord.allowedUserIds.map((id) => (
              <ApprovedRow key={id} userId={id} name={discord.allowedUserNames[id] ?? copy.approvedUnknown} />
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
