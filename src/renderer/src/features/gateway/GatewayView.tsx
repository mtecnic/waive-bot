import { useEffect, useState } from 'react';
import type { GatewayPairing, GatewayPlatform, GatewayStatus, GatewayTier } from '../../../../shared/gateway';
import type { Settings } from '../../../../shared/settings';
import { useAppStore } from '../../state/appStore';
import { gatewayCopy, PLATFORM_COPY, TIER_COPY } from './gatewayCopy';
import { updateSettings } from './actions';
import { ApprovalsInDm } from './ApprovalsInDm';
import { Behaviour } from './Behaviour';
import { allowToolsOf, cardFacts, platformBot, PLATFORMS, savedBotName, TIERS, withPlatformBot } from './model';
import { ToolAccess } from './ToolAccess';
import { useGatewayStatus } from './useGatewayStatus';
import '../discord/discord.css';
import './gateway.css';

/**
 * The Messaging page: one bordered card per platform. A platform that is off
 * is one line with a "Set up" button; opened, it shows which bot answers
 * there and its three setup steps (open the platform's page, paste the token
 * or tokens, check that it is online). One that is connected shows its status, who is waiting to
 * be let in, who and where it answers, what each may ask it to do, and how
 * the bot behaves there (what it knows, when it answers, what it keeps).
 *
 * Tokens typed here go straight to the main process, which checks them and
 * puts them in the vault; the page never gets one back.
 */

const STATE_LABEL: Record<GatewayStatus['state'], string> = {
  off: gatewayCopy.statusOff,
  connecting: gatewayCopy.statusConnecting,
  online: gatewayCopy.statusOnline,
  error: gatewayCopy.statusError,
};

function Spinner() {
  return <span className="dc-spinner" aria-hidden="true" />;
}

function Untested({ platform }: { platform: GatewayPlatform }) {
  return (
    <p className="dc-note" data-testid={`gateway-untested-${platform}`}>
      {PLATFORM_COPY[platform].untested}
    </p>
  );
}

function StatusLine({ platform, status, botName, showError = true }: { platform: GatewayPlatform; status: GatewayStatus | undefined; botName: string | undefined; showError?: boolean }) {
  const state = status?.state ?? 'off';
  return (
    <div className="dc-status" data-testid={`gateway-status-${platform}`} data-state={state} role="status">
      <span className={`dc-dot dc-dot-${state}`} aria-hidden="true" />
      <span className="dc-status-text">
        {botName !== undefined && state !== 'off' && <strong>{botName}</strong>}
        {botName !== undefined && state !== 'off' && ' · '}
        {status === undefined ? gatewayCopy.loading : STATE_LABEL[state]}
      </span>
      {showError && state === 'error' && status?.error !== undefined && <p className="inline-error dc-status-error">{status.error}</p>}
    </div>
  );
}

/** Whether a token for the platform is saved on this PC. Asked again each time the bot changes state. */
function useSavedToken(platform: GatewayPlatform, state: GatewayStatus['state'] | undefined): [boolean, (saved: boolean) => void] {
  const [hasSaved, setHasSaved] = useState(false);
  useEffect(() => {
    let live = true;
    window.waivebot.gateway.hasToken(platform).then(
      (saved) => {
        if (live) setHasSaved(saved);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [platform, state]);
  return [hasSaved, setHasSaved];
}

/** The three steps for a platform that is not connected. */
function Setup({ platform, status, onStatus, hasSaved, onForgotten }: { platform: GatewayPlatform; status: GatewayStatus | undefined; onStatus: (status: GatewayStatus) => void; hasSaved: boolean; onForgotten: () => void }) {
  const words = PLATFORM_COPY[platform];
  const two = platform === 'slack';
  const pageUrl = words.pageUrl;
  const [token, setToken] = useState('');
  const [token2, setToken2] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pageRefused, setPageRefused] = useState(false);

  const connect = (): void => {
    const bot = token.trim();
    const app = token2.trim();
    if (bot === '' || (two && app === '')) {
      setError(gatewayCopy.tokenEmpty(two));
      return;
    }
    setBusy(true);
    setError(null);
    window.waivebot.gateway
      .connect(platform, two ? { bot, app } : { bot })
      .then(
        (next) => {
          // The fields are emptied whatever happened: a token is typed once and not kept on the page.
          setToken('');
          setToken2('');
          onStatus(next);
          if (next.state === 'error') setError(next.error ?? gatewayCopy.connectFailed);
        },
        () => setError(gatewayCopy.connectFailed),
      )
      .finally(() => setBusy(false));
  };

  const forget = (): void => {
    setBusy(true);
    window.waivebot.gateway
      .disconnect(platform, true)
      .then(
        (next) => {
          onForgotten();
          onStatus(next);
        },
        () => setError(gatewayCopy.disconnectFailed),
      )
      .finally(() => setBusy(false));
  };

  return (
    <div className="dc-settings" data-testid={`gateway-setup-${platform}`}>
      <div className="dc-step">
        <div className="dc-step-count">{gatewayCopy.stepOf(1)}</div>
        <h4 className="dc-title">{gatewayCopy.step1}</h4>
        {pageUrl !== undefined && (
          <div className="row">
            <button
              type="button"
              data-testid={`gateway-open-page-${platform}`}
              onClick={() => {
                window.waivebot.app.openExternal(pageUrl).then(
                  (opened) => setPageRefused(!opened),
                  () => setPageRefused(true),
                );
              }}
            >
              {words.openPage}
            </button>
          </div>
        )}
        {pageRefused && pageUrl !== undefined && (
          <p className="muted" data-testid={`gateway-page-address-${platform}`}>
            {gatewayCopy.addressHint} <span className="mono">{pageUrl}</span>
          </p>
        )}
        <ol className="dc-guide">
          {words.guide.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ol>
      </div>

      <div className="dc-step">
        <div className="dc-step-count">{gatewayCopy.stepOf(2)}</div>
        <h4 className="dc-title">{gatewayCopy.step2(two)}</h4>
        <p className="muted">{gatewayCopy.tokenIntro(two)}</p>
        {hasSaved && <p className="muted">{gatewayCopy.savedToken}</p>}
        <label className="dc-field">
          <span>{words.tokenLabel}</span>
          <input type="password" autoComplete="off" spellCheck={false} data-testid={`gateway-token-${platform}`} placeholder={words.tokenPlaceholder} value={token} disabled={busy} onChange={(e) => setToken(e.target.value)} />
        </label>
        {two && (
          <label className="dc-field">
            <span>{words.token2Label}</span>
            <input type="password" autoComplete="off" spellCheck={false} data-testid="gateway-token2-slack" placeholder={words.token2Placeholder} value={token2} disabled={busy} onChange={(e) => setToken2(e.target.value)} />
          </label>
        )}
        <div className="row">
          <button type="button" className="primary" data-testid={`gateway-connect-${platform}`} disabled={busy} onClick={connect}>
            {busy ? <Spinner /> : null} {busy ? gatewayCopy.connecting : gatewayCopy.connect}
          </button>
          {hasSaved && (
            <button type="button" className="danger" data-testid={`gateway-forget-${platform}`} disabled={busy} onClick={forget}>
              {gatewayCopy.forgetOnly}
            </button>
          )}
        </div>
        {error !== null && (
          <p className="inline-error" data-testid={`gateway-error-${platform}`}>
            {error}
          </p>
        )}
      </div>

      <div className="dc-step">
        <div className="dc-step-count">{gatewayCopy.stepOf(3)}</div>
        <h4 className="dc-title">{gatewayCopy.step3}</h4>
        {/* Before anything was tried there is nothing to report; an "Off" light under the last step read as a result. */}
        {status === undefined || status.state === 'off' ? <p className="muted">{gatewayCopy.step3Before}</p> : null}
        {/* The reason for a failed connect is said once, under the Connect button; it is repeated here only when that line is not showing. */}
        {status !== undefined && status.state !== 'off' && <StatusLine platform={platform} status={status} botName={status.botName} showError={error === null} />}
      </div>
    </div>
  );
}

function PairingRow({ platform, pairing, chooseTier, onDone }: { platform: GatewayPlatform; pairing: GatewayPairing; chooseTier: boolean; onDone: () => void }) {
  const [tier, setTier] = useState<GatewayTier>('chat');
  const [busy, setBusy] = useState<'working' | 'failed' | null>(null);
  const approve = (): void => {
    setBusy('working');
    window.waivebot.gateway.approvePairing(platform, pairing.code, chooseTier ? tier : 'chat').then(
      (ok) => {
        setBusy(ok ? null : 'failed');
        onDone();
      },
      () => setBusy('failed'),
    );
  };
  const deny = (): void => {
    setBusy('working');
    window.waivebot.gateway.denyPairing(platform, pairing.code).then(
      () => {
        setBusy(null);
        onDone();
      },
      () => setBusy('failed'),
    );
  };
  return (
    <li className="dc-pairing" data-testid={`gateway-pairing-${platform}-${pairing.code}`}>
      <div className="row">
        <span className="dc-pairing-who">
          <strong>{pairing.userName}</strong> <span className="muted mono">{gatewayCopy.pairingCode(pairing.code)}</span>
        </span>
        <span className="spacer" />
        {chooseTier && (
          <select data-testid={`gateway-pairing-tier-${platform}-${pairing.code}`} aria-label={gatewayCopy.approveAs} value={tier} title={TIER_COPY[tier].hint} onChange={(e) => setTier(e.target.value as GatewayTier)}>
            {TIERS.map((option) => (
              <option key={option} value={option}>
                {TIER_COPY[option].label}
              </option>
            ))}
          </select>
        )}
        <button type="button" className="primary" data-testid={`gateway-pairing-approve-${platform}-${pairing.code}`} disabled={busy === 'working'} onClick={approve}>
          {gatewayCopy.approve}
        </button>
        <button type="button" data-testid={`gateway-pairing-deny-${platform}-${pairing.code}`} disabled={busy === 'working'} onClick={deny}>
          {gatewayCopy.deny}
        </button>
      </div>
      {busy === 'failed' && <p className="inline-error">{gatewayCopy.pairingFailed}</p>}
    </li>
  );
}

function Connected({ settings, platform, status, onStatus, refresh }: { settings: Settings; platform: GatewayPlatform; status: GatewayStatus; onStatus: (status: GatewayStatus) => void; refresh: () => Promise<void> }) {
  const [busy, setBusy] = useState<'disconnect' | 'forget' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const disconnect = (forget: boolean): void => {
    setBusy(forget ? 'forget' : 'disconnect');
    setError(null);
    window.waivebot.gateway
      .disconnect(platform, forget)
      .then(onStatus, () => setError(gatewayCopy.disconnectFailed))
      .finally(() => setBusy(null));
  };
  const name = status.botName ?? savedBotName(settings, platform);
  return (
    <div className="dc-settings" data-testid={`gateway-connected-${platform}`}>
      <div className="dc-block">
        <StatusLine platform={platform} status={status} botName={name} />
        {name !== undefined && status.state === 'online' && <p className="muted">{gatewayCopy.found(name)}</p>}
      </div>

      <div className="dc-block" data-testid={`gateway-waiting-${platform}`}>
        <h4 className="dc-block-title">{gatewayCopy.waitingTitle}</h4>
        <p className="muted">{gatewayCopy.waitingIntro}</p>
        {status.pendingPairings.length === 0 ? (
          <p className="muted">{gatewayCopy.waitingEmpty}</p>
        ) : (
          <ul className="dc-pairings">
            {status.pendingPairings.map((pairing) => (
              <PairingRow key={pairing.code} platform={platform} pairing={pairing} chooseTier={allowToolsOf(settings, platform)} onDone={() => void refresh()} />
            ))}
          </ul>
        )}
      </div>

      <ToolAccess settings={settings} platform={platform} status={status} />

      {platform === 'discord' && <ApprovalsInDm settings={settings} />}
      {platform === 'telegram' && <ApprovalsInDm settings={settings} platform="telegram" scope="gateway-telegram" />}

      <Behaviour settings={settings} platform={platform} />

      <div className="row">
        <button type="button" data-testid={`gateway-disconnect-${platform}`} disabled={busy !== null} onClick={() => disconnect(false)}>
          {busy === 'disconnect' ? <Spinner /> : null} {gatewayCopy.disconnect}
        </button>
        <button type="button" className="danger" data-testid={`gateway-forget-${platform}`} disabled={busy !== null} onClick={() => disconnect(true)}>
          {busy === 'forget' ? <Spinner /> : null} {gatewayCopy.forget}
        </button>
      </div>
      {error !== null && <p className="inline-error">{error}</p>}
    </div>
  );
}

/** The bot the owner put on a platform. Shown whether or not the platform is connected, so it can be chosen before the first person writes. */
function AnsweringBot({ settings, platform }: { settings: Settings; platform: GatewayPlatform }) {
  const [failed, setFailed] = useState(false);
  const current = platformBot(settings, platform);
  return (
    <div className="dc-block" data-testid={`gateway-bot-block-${platform}`}>
      <label className="dc-field">
        <span>{gatewayCopy.answeredBy}</span>
        <select
          data-testid={`gateway-bot-${platform}`}
          value={current?.id ?? ''}
          onChange={(e) => {
            const botId = e.target.value;
            setFailed(false);
            void updateSettings((latest) => withPlatformBot(latest, platform, botId)).then((ok) => setFailed(!ok));
          }}
        >
          {settings.bots.map((bot) => (
            <option key={bot.id} value={bot.id}>
              {bot.name}
            </option>
          ))}
        </select>
      </label>
      <p className="muted">{gatewayCopy.answeredByHint(PLATFORM_COPY[platform].name)}</p>
      {failed && <p className="inline-error">{gatewayCopy.saveFailed}</p>}
    </div>
  );
}

function PlatformCard({ settings, platform, status, onStatus, refresh }: { settings: Settings; platform: GatewayPlatform; status: GatewayStatus | undefined; onStatus: (status: GatewayStatus) => void; refresh: () => Promise<void> }) {
  // "Connecting" and "online" are a running bot; "error" keeps the steps on screen so the token can be pasted again.
  const running = status !== undefined && (status.state === 'online' || status.state === 'connecting');
  const state = status?.state ?? 'off';
  // A platform nobody set up is one line with a button, not a page of steps: three sets of steps at once read
  // as one long form. The steps stay open once opened, and are shown without asking when a connection failed.
  const [open, setOpen] = useState(false);
  const steps = !running && (open || state === 'error');
  const [hasSaved, setHasSaved] = useSavedToken(platform, status?.state);
  const [reconnecting, setReconnecting] = useState(false);
  const [notReached, setNotReached] = useState(false);
  // A bot that was switched off, by the owner or by a restored backup, comes back with one click: its token is still here.
  const reconnect = (): void => {
    setReconnecting(true);
    setNotReached(false);
    window.waivebot.gateway
      .reconnect(platform)
      .then(onStatus, () => setNotReached(true))
      .finally(() => setReconnecting(false));
  };
  return (
    <section className="gw-card dc-settings" data-testid={`gateway-card-${platform}`} data-open={running || steps ? 'true' : 'false'}>
      <div className="gw-card-head">
        <h3>{PLATFORM_COPY[platform].name}</h3>
        {!running && (
          <span className="pill" data-state={state} data-testid={`gateway-card-state-${platform}`}>
            {status === undefined ? gatewayCopy.loading : STATE_LABEL[state]}
          </span>
        )}
        <span className="spacer" />
        {!running && hasSaved && (
          <button type="button" className="primary" data-testid={`gateway-reconnect-${platform}`} disabled={reconnecting} onClick={reconnect}>
            {reconnecting ? <Spinner /> : null} {reconnecting ? gatewayCopy.connecting : gatewayCopy.reconnect}
          </button>
        )}
        {!running && state !== 'error' && (
          <button type="button" className={open || hasSaved ? undefined : 'primary'} data-testid={`gateway-open-${platform}`} aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? gatewayCopy.hideSteps : gatewayCopy.setUp}
          </button>
        )}
      </div>
      {notReached && <p className="inline-error">{gatewayCopy.connectFailed}</p>}
      {/* Who answers here and who may write: on the card it is about. */}
      <p className="muted gw-card-facts" data-testid={`gateway-summary-${platform}`}>
        {cardFacts(settings, platform)}
      </p>
      {(running || steps) && (
        <>
          <Untested platform={platform} />
          <AnsweringBot settings={settings} platform={platform} />
          {running ? <Connected settings={settings} platform={platform} status={status} onStatus={onStatus} refresh={refresh} /> : <Setup platform={platform} status={status} onStatus={onStatus} hasSaved={hasSaved} onForgotten={() => setHasSaved(false)} />}
        </>
      )}
    </section>
  );
}

export function GatewayView() {
  const settings = useAppStore((s) => s.settings);
  const { statuses, refresh, accept } = useGatewayStatus();
  return (
    <section className="feature-view" data-testid="gateway-view">
      <h2>{gatewayCopy.title}</h2>
      <p className="muted">{gatewayCopy.intro}</p>
      <p className="muted" data-testid="gateway-only-while-open">
        {gatewayCopy.onlyWhileOpen}
      </p>
      {settings === null ? (
        <p className="muted">{gatewayCopy.loading}</p>
      ) : (
        <>
          {/* The summary that used to be a list above the cards is said by the cards themselves, one line each. */}
          <div className="gw-cards" data-testid="gateway-summary">
            {PLATFORMS.map((platform) => (
              <PlatformCard key={platform} settings={settings} platform={platform} status={statuses[platform]} onStatus={accept} refresh={refresh} />
            ))}
          </div>
        </>
      )}
    </section>
  );
}
