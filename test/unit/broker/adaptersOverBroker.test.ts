import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBrokerFetch } from '../../../src/agent-host/broker/brokerFetch';
import { BROKER_SECRET_MARKER } from '../../../src/main/broker/credentialBroker';
import { anthropicMessagesAdapter } from '../../../src/providers/adapters/anthropicMessages';
import { bedrockConverseAdapter } from '../../../src/providers/adapters/bedrockConverse';
import { openaiChatAdapter } from '../../../src/providers/adapters/openaiChat';
import { signAwsRequest } from '../../../src/providers/aws/sigv4';
import type { ModelStreamEvent } from '../../../src/shared/events';
import type { SecretResolveRequest } from '../../../src/shared/ipc';
import { ProviderConfig, Settings } from '../../../src/shared/settings';
import type { Upstream } from './helpers';
import { linkOver, makeBroker, startUpstream } from './helpers';

/**
 * "Callers keep their fetch and their key parameter": the unchanged wire
 * adapters, given a handle as the key and the broker fetch as their fetch,
 * make a whole streamed model call through the real broker. The server gets
 * the real key (or a valid signature); the adapter never holds it.
 */

let up: Upstream;
beforeAll(async () => {
  up = await startUpstream();
});
afterAll(async () => {
  await up.close();
});

const NOW = Date.parse('2026-06-01T09:00:00Z');
const never = new AbortController().signal;

async function collect(stream: AsyncIterable<ModelStreamEvent>): Promise<ModelStreamEvent[]> {
  const events: ModelStreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

function world(provider: Record<string, unknown>, secret: string) {
  const config = ProviderConfig.parse({ label: 'P', local: false, ...provider });
  const settings = Settings.parse({ providers: [config] });
  const made = makeBroker();
  const link = linkOver(made.broker);
  const request: SecretResolveRequest = { type: 'secret.resolve', requestId: 'q', key: config.id, via: 'broker' };
  const handle = made.broker.wrap(request, secret, settings) ?? '';
  return { ...made, link, handle, ctx: { config, apiKey: handle, fetch: createBrokerFetch(link) } };
}

describe('a model call through the credential broker (D3)', () => {
  it('OpenAI-style: the key travels as a handle, the server gets the key, and the stream arrives piece by piece', async () => {
    const KEY = 'sk-canary-provider-0f9e8d7c6b5a';
    up.on('/v1/chat/completions', (req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const frames = [
        { choices: [{ delta: { content: 'Hel' } }] },
        // A model that repeats the key it was called with: the page never sees it.
        { choices: [{ delta: { content: `lo ${String(req.headers.authorization)}` } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2 } },
      ];
      let i = 0;
      const tick = (): void => {
        const frame = frames[i];
        i += 1;
        if (frame === undefined) {
          res.end('data: [DONE]\n\n');
          return;
        }
        res.write(`data: ${JSON.stringify(frame)}\n\n`);
        setTimeout(tick, 10);
      };
      tick();
    });
    const w = world({ id: 'openai', adapter: 'openai-chat', baseUrl: `${up.origin}/v1`, auth: 'bearer' }, KEY);
    const events = await collect(openaiChatAdapter.stream(w.ctx, { model: 'm', messages: [{ role: 'user', content: 'hi' }] }, never));
    expect(up.seen.at(-1)?.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(up.seen.at(-1)?.body ?? '{}')).toMatchObject({ model: 'm', stream: true });
    const text = events.map((event) => (event.type === 'text-delta' ? event.text : '')).join('');
    expect(text).toBe(`Hello Bearer ${BROKER_SECRET_MARKER}`);
    expect(events.at(-1)).toEqual({ type: 'finish', reason: 'stop' });
    expect(JSON.stringify(w.link.asked.map((asked) => asked.headers))).not.toContain(KEY);

    // The model list goes the same way.
    up.on('/v1/models', (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"data":[{"id":"m"}]}');
    });
    expect(await openaiChatAdapter.listModels(w.ctx)).toEqual([{ id: 'm' }]);
    expect(up.seen.at(-1)?.headers.authorization).toBe(`Bearer ${KEY}`);
  });

  it('a key in a header of its own (x-api-key) is put in the same way', async () => {
    const KEY = 'sk-ant-canary-11aa22bb33cc';
    up.on('/v1/messages', (_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}');
    });
    const w = world({ id: 'anthropic', adapter: 'anthropic-messages', baseUrl: up.origin, auth: 'x-api-key' }, KEY);
    const events = await collect(anthropicMessagesAdapter.stream(w.ctx, { model: 'claude-test', messages: [{ role: 'user', content: 'hi' }] }, never));
    expect(up.seen.at(-1)?.headers['x-api-key']).toBe(KEY);
    // An HTTP refusal comes back as the same classified error as without the broker.
    expect(events[0]).toMatchObject({ type: 'error', error: { kind: 'auth', status: 401 } });
  });

  it('Bedrock: the adapter sends the handle, main signs with the stored key pair, and the recorded answer streams back', async () => {
    const PAIR = { accessKeyId: 'AKIDEXAMPLE0000000', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' };
    const recorded = readFileSync(join(__dirname, '..', '..', 'fixtures', 'native', 'bedrock', 'streams-text.bin'));
    let signatureValid: boolean | undefined;
    up.on('/model/us.amazon.nova-micro-v1%3A0/converse-stream', (req, res) => {
      // What the service does: sign the request it received with the key it knows, and compare.
      const expected = signAwsRequest({
        method: req.method,
        url: `${up.origin}${req.url}`,
        headers: { 'content-type': String(req.headers['content-type']) },
        body: req.body,
        region: 'us-east-1',
        service: 'bedrock',
        ...PAIR,
        now: new Date(NOW),
      });
      signatureValid = req.headers.authorization === expected.authorization && req.headers['x-amz-date'] === expected['x-amz-date'];
      res.writeHead(200, { 'content-type': 'application/vnd.amazon.eventstream' });
      res.write(recorded.subarray(0, 300));
      setTimeout(() => res.end(recorded.subarray(300)), 10);
    });
    const w = world({ id: 'aws', adapter: 'bedrock-converse', baseUrl: up.origin, auth: 'aws-sigv4' }, `${PAIR.accessKeyId}:${PAIR.secretAccessKey}`);
    const events = await collect(bedrockConverseAdapter.stream(w.ctx, { model: 'us.amazon.nova-micro-v1:0', messages: [{ role: 'user', content: 'Say hello.' }], maxOutputTokens: 16 }, never));
    expect(signatureValid).toBe(true);
    expect(events).toEqual([{ type: 'text-delta', text: 'Hello' }, { type: 'usage', input: 12, output: 2 }, { type: 'finish', reason: 'stop' }]);
    // What left the host carried the handle where the signature goes, and no part of the key pair.
    expect(w.link.asked[0]?.headers['authorization']).toBe(w.handle);
    expect(JSON.stringify(w.link.asked.map((asked) => asked.headers))).not.toContain('wJalrXUtnFEMI');
  });
});
