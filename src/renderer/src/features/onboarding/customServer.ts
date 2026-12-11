import { usableAuthHeader } from '../../../../shared/settings';
import { canonicalBaseUrl, isLoopbackUrl } from '../../../../shared/url';
import type { ProviderDraft } from '../settings/presets';
import { CUSTOM_PRESET_ID } from '../../../../shared/presets';

/**
 * "Any other server": the way to connect a model server the app has no
 * entry of its own for, without opening the full settings. Three things are
 * asked: the server's address, how it wants to be signed in to, and the key
 * when it wants one. Kept apart from the markup so the decisions can be
 * read and tested on their own.
 */

export type CustomAuthChoice = 'none' | 'bearer' | 'custom-header';

export interface CustomServerInput {
  baseUrl: string;
  auth: CustomAuthChoice;
  /** With 'custom-header': the header's name. */
  header: string;
  /** With 'bearer' and 'custom-header'. Goes to the vault and nowhere else. */
  key: string;
}

export const EMPTY_CUSTOM_SERVER: CustomServerInput = { baseUrl: '', auth: 'none', header: '', key: '' };

export const CUSTOM_SERVER_COPY = {
  choice: 'Another server',
  choiceHint: 'Any server that speaks the OpenAI chat API: a model server in your office, a company gateway, or a service that is not in this list.',
  intro: 'Enter the address of the server. If it wants a key, say how the key is sent; whoever runs the server will know.',
  address: 'Address of the server',
  addressPlaceholder: 'https://models.example.com/v1',
  addressHelp: 'The address its instructions give for "OpenAI-compatible" programs. It usually ends in /v1.',
  authTitle: 'How does it want to be signed in to?',
  auth: {
    none: 'It needs no key',
    bearer: 'With a key, sent the usual way',
    'custom-header': 'With a key, sent in a header I name',
  } satisfies Record<CustomAuthChoice, string>,
  authHelp: {
    none: 'For a server on this computer or on your own network that is open to it.',
    bearer: 'Sent as "Authorization: Bearer" followed by the key. This is what most servers and services expect.',
    'custom-header': 'For a server or gateway that wants the key under a name of its own, such as "api-key" or "X-Token".',
  } satisfies Record<CustomAuthChoice, string>,
  header: 'Name of the header',
  headerPlaceholder: 'api-key',
  key: 'Key',
  keyHelp: 'Kept in this computer’s secure storage. It is sent only to this server, and it is never shown again.',
  submit: 'Check and connect',
  testing: 'Asking the server which models it has…',
  rejected: 'The server did not accept that. Check the key, and that it is sent the way the server expects, then try again.',
  unreachable: 'The server could not be reached at that address. Check the address, that the server is running, and that this computer can reach it.',
  noModels: 'The server answered but listed no models. It may still be starting, or the address may be missing its last part (often /v1).',
  notSaved: 'The details could not be saved. Please try again.',
  noVault: 'This computer’s secure storage is not available, so a key cannot be kept safely. A server that needs no key can still be connected.',
  plainHttp: 'This address is not encrypted (it starts with http, not https) and is not on this computer. The key would travel in the open, so it was not sent. Use the https address, or connect a server that needs no key.',
} as const;

/** The address as it will be saved, or null when it is not a web address. */
export function customBaseUrl(typed: string): string | null {
  const text = typed.trim();
  if (text === '' || text.length > 2048) return null;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.hostname === '' || url.username !== '' || url.password !== '') return null;
    return canonicalBaseUrl(url.toString());
  } catch {
    return null;
  }
}

/** Why the form cannot be sent as it is, in one sentence, or null. */
export function customServerProblem(input: CustomServerInput, vaultAvailable: boolean): string | null {
  const baseUrl = customBaseUrl(input.baseUrl);
  if (baseUrl === null) return 'Enter the full address of the server, for example https://models.example.com/v1.';
  if (input.auth === 'none') return null;
  if (!vaultAvailable) return CUSTOM_SERVER_COPY.noVault;
  if (input.auth === 'custom-header' && !usableAuthHeader(input.header.trim())) {
    return 'Enter the name of the header the key is sent in: letters, digits and hyphens, such as api-key. A name the connection itself uses (Host, Content-Type and the like) cannot be used.';
  }
  if (input.key.trim() === '') return 'Enter the key, or choose "It needs no key".';
  if (/[\r\n]/.test(input.key.trim())) return 'A key is one line. Copy it again without the line break.';
  // A key over an unencrypted connection to somewhere else would be readable by anyone on the way.
  if (baseUrl.startsWith('http://') && !isLoopbackUrl(baseUrl)) return CUSTOM_SERVER_COPY.plainHttp;
  return null;
}

/** What is saved as the provider: the same shape the full settings form makes for a custom server. */
export function customServerDraft(input: CustomServerInput): ProviderDraft | null {
  const baseUrl = customBaseUrl(input.baseUrl);
  if (baseUrl === null) return null;
  let host: string;
  try {
    host = new URL(baseUrl).host;
  } catch {
    return null;
  }
  return {
    presetId: CUSTOM_PRESET_ID,
    label: `Server at ${host}`,
    baseUrl,
    auth: input.auth,
    ...(input.auth === 'custom-header' ? { authHeader: input.header.trim() } : {}),
  };
}
