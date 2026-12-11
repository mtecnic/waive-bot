import { authHeaderOf } from '../shared/settings';
import type { AuthKind } from '../shared/settings';

/**
 * The header a provider's key travels in, for the servers that speak an
 * OpenAI-style API. One function, used by the chat adapter, the responses
 * adapter, the model list, the token counter and the context probe, so a
 * provider signs in the same way wherever it is asked something.
 *
 * - 'bearer': `Authorization: Bearer <key>`, what most servers expect.
 * - 'x-api-key': the key as it is in `x-api-key`.
 * - 'custom-header': the key as it is in the header the owner named. A
 *   provider that names none that can be used sends no key at all (the
 *   server then says so) rather than guessing a header.
 * - anything else, or no key: nothing.
 *
 * A key with a line break in it is never sent: it would not be a header.
 */
export function providerAuthHeaders(config: { auth: AuthKind; authHeader?: string | undefined }, apiKey: string | null): Record<string, string> {
  if (config.auth === 'none' || apiKey === null || apiKey === '' || apiKey.includes('\r') || apiKey.includes('\n') || apiKey.includes('\u0000')) return {};
  if (config.auth === 'x-api-key') return { 'x-api-key': apiKey };
  if (config.auth === 'custom-header') {
    const name = authHeaderOf(config);
    return name === null ? {} : { [name]: apiKey };
  }
  return { Authorization: `Bearer ${apiKey}` };
}
