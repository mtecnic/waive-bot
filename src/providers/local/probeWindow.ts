import { providerAuthHeaders } from '../authHeaders';
import { canonicalBaseUrl, chatCompletionsUrl } from '../../shared/url';
import { parseOverflowNumbers } from '../errors';
import type { AdapterContext } from '../types';
import { statedContext } from './generic';

/** A reply no server can give. One that checks limits before generating refuses and says what its limit is. */
export const PROBE_MAX_TOKENS = 10_000_000;
const PROBE_TIMEOUT_MS = 15_000;

function authHeaders(ctx: AdapterContext): Record<string, string> {
  return providerAuthHeaders(ctx.config, ctx.apiKey);
}

/**
 * Learns a server's context window when no listing states it: one request
 * asking for an impossible number of output tokens. A server that checks
 * limits refuses and states its window; one that starts streaming is closed
 * at once. Undefined when nothing was learned. Contacts only `ctx`'s endpoint.
 *
 * For a server marked local the cheaper routes are asked first (`/tokenize`,
 * `/info`, `/server_info`), which state the window without any model call.
 * Only OpenAI-style endpoints: the other protocol lists its windows.
 *
 * Every request goes to the address the user configured for this provider
 * and nowhere else, and redirects are refused. Never rejects.
 *
 * Not verified against a real server in this build environment.
 */
export async function probeWindow(ctx: AdapterContext, modelId: string, signal: AbortSignal): Promise<number | undefined> {
  if (ctx.config.adapter !== 'openai-chat') return undefined;
  const doFetch = ctx.fetch ?? globalThis.fetch;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]);
  try {
    if (ctx.config.local) {
      const root = canonicalBaseUrl(ctx.config.baseUrl).replace(/\/v\d+[a-z0-9]*$/i, '');
      const stated = await statedContext(root, { fetch: doFetch, signal: deadline }, modelId);
      if (stated !== undefined) return stated;
    }
    const response = await doFetch(chatCompletionsUrl(ctx.config.baseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream', ...authHeaders(ctx) },
      body: JSON.stringify({
        model: modelId,
        messages: [{ role: 'user', content: '.' }],
        [ctx.config.compat.maxTokensField ?? 'max_tokens']: PROBE_MAX_TOKENS,
        stream: true,
      }),
      signal: deadline,
      redirect: 'error',
    });
    if (response.ok) {
      // It did not check and has started to answer: close at once, so it costs a token or two.
      await response.body?.cancel().catch(() => undefined);
      return undefined;
    }
    const text = await response.text().catch(() => '');
    return parseOverflowNumbers(text).statedWindow;
  } catch {
    return undefined;
  }
}
