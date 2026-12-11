/**
 * "When another app calls in" on the scheduled-task form: the address, the
 * sentence that it only works on this PC, the signing recipe (which must be
 * the recipe the listener really checks), and that the secret is never on
 * the page.
 */
import { createHmac } from 'node:crypto';
import { join } from 'node:path';
import { createElement } from 'react';
import type { FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { signWebhook } from '../../../src/main/webhooks/server';
import { signingRecipe, WEBHOOK_COPY, webhookStatusLine, webhookUrl } from '../../../src/renderer/src/features/webhooks/webhookCopy';

const FEATURES = join(__dirname, '..', '..', '..', 'src', 'renderer', 'src', 'features');
type Props = Record<string, unknown>;
async function component(file: string, name: string): Promise<FunctionComponent<Props>> {
  const loaded = (await import(join(FEATURES, file))) as Record<string, FunctionComponent<Props>>;
  const found = loaded[name];
  if (found === undefined) throw new Error(`${file} does not export ${name}`);
  return found;
}

describe('the address and the status line', () => {
  it('uses the port the app is really listening on, and says when it is not known yet', () => {
    expect(webhookUrl('hook-1', { listening: true, port: 50123 }, { port: 0 })).toEqual({ url: 'http://127.0.0.1:50123/hooks/hook-1', portKnown: true });
    expect(webhookUrl('hook-1', { listening: false }, { port: 47811 })).toEqual({ url: 'http://127.0.0.1:47811/hooks/hook-1', portKnown: true });
    expect(webhookUrl('hook-1', null, { port: 0 })).toEqual({ url: 'http://127.0.0.1:<port>/hooks/hook-1', portKnown: false });
    expect(webhookStatusLine({ enabled: true, listening: true, port: 47811 }, true)).toEqual({ tone: 'ok', text: 'Listening on this PC only, port 47811.' });
    expect(webhookStatusLine({ enabled: false, listening: false }, false).tone).toBe('warn');
    expect(webhookStatusLine({ enabled: true, listening: false, error: 'Another program is already using this port.' }, true)).toEqual({ tone: 'warn', text: 'Another program is already using this port.' });
    expect(webhookStatusLine(null, true).tone).toBe('muted');
  });
});

describe('the signing recipe', () => {
  it('is the recipe the listener checks: following it by hand gives the signature the app computes', () => {
    const recipe = signingRecipe().join('\n');
    expect(recipe).toContain('X-Waivebot-Timestamp');
    expect(recipe).toContain('X-Waivebot-Signature');
    expect(recipe).toContain('HMAC-SHA256');
    expect(recipe).toContain('the timestamp, a dot, then the content exactly as sent');
    expect(recipe).toContain('“sha256=”');
    expect(recipe).toContain('5 minutes');
    expect(recipe).toContain('256 KB');
    // By hand, as the steps say.
    const secret = 'not-real-signing-secret-0123456789';
    const byHand = `sha256=${createHmac('sha256', secret).update('1765000000.{"order":17}').digest('hex')}`;
    expect(signWebhook(secret, '1765000000', '{"order":17}')).toBe(byHand);
  });
});

describe('the fields, rendered', async () => {
  const View = await component('webhooks/WebhookFields.tsx', 'WebhookFieldsView');
  const base = {
    routineId: 'routine-1',
    trigger: { kind: 'webhook', hookId: 'hook-1', tools: ['notes'] },
    onChange: () => undefined,
    botTools: ['read_file', 'notes'],
    status: { enabled: true, listening: true, port: 47811 },
    enabled: true,
    port: 47811,
    hasSecret: true,
    made: null,
    busy: false,
    onEnable: () => undefined,
    onNewSecret: () => undefined,
  };

  it('shows the address, the only-on-this-PC sentence, the recipe and the tools', () => {
    const html = renderToStaticMarkup(createElement(View, base));
    for (const id of ['routine-webhook-fields', 'webhooks-enable', 'webhook-status', 'webhook-url', 'webhook-only-this-pc', 'webhook-new-secret', 'webhook-recipe', 'webhook-payload-note', 'webhook-tool']) expect(html).toContain(`data-testid="${id}"`);
    expect(html).toContain('value="http://127.0.0.1:47811/hooks/hook-1"');
    expect(html).toContain('This address only works on this PC');
    expect(html).toContain('your own tunnel');
    expect(html).toContain('Listening on this PC only, port 47811.');
    expect(html).toContain(WEBHOOK_COPY.hasSecret);
    expect(html).toContain(WEBHOOK_COPY.replaceSecret);
    expect(html).toContain('never as instructions');
    expect(html).toContain(WEBHOOK_COPY.untested);
    // It does not promise what it cannot do: a shop or payment service signs its own way and needs a helper in between.
    expect(html).toContain('data-testid="webhook-not-vendors"');
    expect(WEBHOOK_COPY.what).not.toMatch(/A shop, a payment service or a form tool can start this task/);
    expect(WEBHOOK_COPY.notVendors).toContain('sign their messages in their own way');
    expect(WEBHOOK_COPY.notVendors).toContain('helper in between');
    expect(html).not.toContain('webhook-secret-copied');
  });

  it('says a secret is missing and what to do, and after making one says only that it is on the clipboard', () => {
    const missing = renderToStaticMarkup(createElement(View, { ...base, hasSecret: false }));
    expect(missing).toContain(WEBHOOK_COPY.noSecret);
    expect(missing).toContain('data-has="false"');
    const copied = renderToStaticMarkup(createElement(View, { ...base, made: 'copied' }));
    expect(copied).toContain('data-testid="webhook-secret-copied"');
    expect(copied).toContain('on your clipboard');
    expect(copied).toContain('never shown here');
    const failed = renderToStaticMarkup(createElement(View, { ...base, made: 'failed', hasSecret: false }));
    expect(failed).toContain('data-testid="webhook-secret-failed"');
  });

  it('has no field that could hold or show a secret', () => {
    const html = renderToStaticMarkup(createElement(View, { ...base, made: 'copied' }));
    // The only input with a value is the address; there is no password or secret box at all.
    expect(html.match(/<input[^>]*type="password"/g)).toBeNull();
    expect(html.match(/<input[^>]*readOnly=""[^>]*>/gi)?.length ?? 0).toBeLessThanOrEqual(1);
    expect(html.match(/<textarea/g)).toBeNull();
  });

  it('says when the app is not listening, and when the port is not known yet', () => {
    const off = renderToStaticMarkup(createElement(View, { ...base, enabled: false, status: { enabled: false, listening: false }, port: 0 }));
    expect(off).toContain('Not listening: calls from other apps are switched off.');
    expect(off).toContain('http://127.0.0.1:&lt;port&gt;/hooks/hook-1');
    expect(off).toContain('The port number is chosen when the app starts listening');
  });
});
