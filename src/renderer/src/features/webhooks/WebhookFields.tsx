import { useEffect, useState } from 'react';
import type { RoutineTrigger } from '../../../../shared/routines';
import type { WebhookStatus } from '../../../../shared/webhooks';
import { useAppStore } from '../../state/appStore';
import { toolLabel } from '../routines/toolWords';
import { signingRecipe, WEBHOOK_COPY, webhookStatusLine, webhookUrl } from './webhookCopy';

type WebhookTrigger = Extract<RoutineTrigger, { kind: 'webhook' }>;

export interface WebhookFieldsProps {
  /**
   * The id the task is, or will be, saved under. The secret is kept in the
   * app's safe under this id. Null only where the form has no id to offer;
   * a secret cannot be made then.
   */
  routineId: string | null;
  trigger: WebhookTrigger;
  onChange(next: WebhookTrigger): void;
  /** The tools of the bot this task belongs to: a run started this way can be given some of these, never more. */
  botTools?: readonly string[];
}

export interface WebhookFieldsViewProps extends WebhookFieldsProps {
  status: WebhookStatus | null;
  enabled: boolean;
  port: number;
  /** Null while it is not known yet. */
  hasSecret: boolean | null;
  /** What the last press of "Make a new secret" did. */
  made: 'copied' | 'failed' | null;
  busy: boolean;
  onEnable(on: boolean): void;
  onNewSecret(): void;
}

/** The fields, drawn from what they are given. No calls are made from here. */
export function WebhookFieldsView({ routineId, trigger, onChange, botTools = [], status, enabled, port, hasSecret, made, busy, onEnable, onNewSecret }: WebhookFieldsViewProps) {
  const address = webhookUrl(trigger.hookId, status, { port });
  const line = webhookStatusLine(status, enabled);
  const tools = trigger.tools ?? [];
  const toggleTool = (name: string, on: boolean): void => onChange({ ...trigger, tools: on ? [...new Set([...tools, name])] : tools.filter((tool) => tool !== name) });
  return (
    <fieldset className="routine-mail" data-testid="routine-webhook-fields">
      <legend>{WEBHOOK_COPY.legend}</legend>
      <p className="muted">{WEBHOOK_COPY.what}</p>
      <p className="muted" data-testid="webhook-not-vendors">
        {WEBHOOK_COPY.notVendors}
      </p>

      <label className="routine-check">
        <input type="checkbox" data-testid="webhooks-enable" checked={enabled} onChange={(event) => onEnable(event.target.checked)} />
        {WEBHOOK_COPY.enable}
      </label>
      <p className="muted">{WEBHOOK_COPY.enableWhy}</p>
      <p className={line.tone === 'warn' ? 'routines-banner warn' : line.tone === 'ok' ? 'routines-banner ok' : 'muted'} data-testid="webhook-status" data-listening={status?.listening === true ? 'true' : 'false'} role="status">
        {line.text}
      </p>

      <label>
        Address to give the other app
        <input data-testid="webhook-url" readOnly value={address.url} spellCheck={false} onFocus={(event) => event.target.select()} />
      </label>
      {!address.portKnown && <p className="muted">The port number is chosen when the app starts listening. Switch listening on to see the full address.</p>}
      <p className="muted" data-testid="webhook-only-this-pc">
        {WEBHOOK_COPY.onlyThisPc}
      </p>

      <div>
        <strong>{WEBHOOK_COPY.secretTitle}</strong>
        <p className={hasSecret === false ? 'routines-banner warn' : 'muted'} data-testid="webhook-has-secret" data-has={hasSecret === true ? 'true' : 'false'}>
          {hasSecret === null ? 'Checking…' : hasSecret ? WEBHOOK_COPY.hasSecret : WEBHOOK_COPY.noSecret}
        </p>
        <button type="button" data-testid="webhook-new-secret" disabled={busy || routineId === null} onClick={onNewSecret}>
          {hasSecret === true ? WEBHOOK_COPY.replaceSecret : WEBHOOK_COPY.newSecret}
        </button>
        {made === 'copied' && (
          <p className="routines-banner ok" data-testid="webhook-secret-copied" role="status">
            {WEBHOOK_COPY.copied}
          </p>
        )}
        {made === 'failed' && (
          <p className="routines-banner danger" data-testid="webhook-secret-failed" role="alert">
            {WEBHOOK_COPY.secretFailed}
          </p>
        )}
      </div>

      <details>
        <summary>{WEBHOOK_COPY.recipeTitle}</summary>
        <ol data-testid="webhook-recipe">
          {signingRecipe().map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
        <p className="muted">{WEBHOOK_COPY.untested}</p>
      </details>

      <p className="muted" data-testid="webhook-payload-note">
        {WEBHOOK_COPY.payload}
      </p>
      <strong>{WEBHOOK_COPY.toolsTitle}</strong>
      <p className="muted">{WEBHOOK_COPY.toolsWhy}</p>
      {botTools.length === 0 ? (
        <p className="muted">{WEBHOOK_COPY.noTools}</p>
      ) : (
        <ul className="routine-mail-tools">
          {botTools.map((name) => (
            <li key={name}>
              <label className="routine-check">
                <input type="checkbox" data-testid="webhook-tool" data-tool={name} checked={tools.includes(name)} onChange={(event) => toggleTool(name, event.target.checked)} />
                {toolLabel(name)}
              </label>
            </li>
          ))}
        </ul>
      )}
    </fieldset>
  );
}

/**
 * The part of the scheduled-task form for "When another app calls in" (C6):
 * the address to give the other app, whether the app is listening at all,
 * the signing secret and the tools a run started this way may use.
 *
 * The secret never reaches this page. "Make a new secret" asks the app's
 * main process to make one, keep it in its safe and put it on the
 * clipboard; the page learns only that it happened.
 */
export function WebhookFields(props: WebhookFieldsProps) {
  const settings = useAppStore((s) => s.settings);
  const saveSettings = useAppStore((s) => s.saveSettings);
  const [status, setStatus] = useState<WebhookStatus | null>(null);
  const [hasSecret, setHasSecret] = useState<boolean | null>(null);
  const [made, setMade] = useState<'copied' | 'failed' | null>(null);
  const [busy, setBusy] = useState(false);
  const { routineId } = props;

  useEffect(() => {
    let cancelled = false;
    void window.waivebot.webhooks.status().then(
      (next) => {
        if (!cancelled) setStatus(next);
      },
      () => undefined,
    );
    const off = window.waivebot.webhooks.onStatus((next) => {
      if (!cancelled) setStatus(next);
    });
    return () => {
      cancelled = true;
      off();
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setMade(null);
    if (routineId === null) {
      setHasSecret(false);
      return;
    }
    setHasSecret(null);
    void window.waivebot.webhooks.hasSecret(routineId).then(
      (has) => {
        if (!cancelled) setHasSecret(has);
      },
      () => {
        if (!cancelled) setHasSecret(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [routineId]);

  const newSecret = async (): Promise<void> => {
    if (routineId === null) return;
    setBusy(true);
    try {
      const result = await window.waivebot.webhooks.newSecret(routineId);
      setMade(result.ok ? 'copied' : 'failed');
      if (result.ok) setHasSecret(true);
    } catch {
      setMade('failed');
    } finally {
      setBusy(false);
    }
  };

  if (settings === null) return null;
  return (
    <WebhookFieldsView
      {...props}
      status={status}
      enabled={settings.webhooks.enabled}
      port={settings.webhooks.port}
      hasSecret={hasSecret}
      made={made}
      busy={busy}
      onEnable={(on) => void saveSettings({ ...settings, webhooks: { ...settings.webhooks, enabled: on } })}
      onNewSecret={() => void newSecret()}
    />
  );
}
