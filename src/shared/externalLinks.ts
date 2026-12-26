import { DISCORD_ORIGIN } from './discord';
import { PRESETS } from './presets';

function originOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' ? parsed.origin : null;
  } catch {
    return null;
  }
}

/**
 * The only sites the app will open in the system browser. The page can ask
 * for any URL, so the list is explicit: provider key pages from the preset
 * table, Discord (bot setup and invites), the two runtime download sites, and
 * the Google, Microsoft and Intuit sign-in and app-registration pages.
 */
export const EXTERNAL_ORIGIN_ALLOWLIST: readonly string[] = [
  ...new Set([
    ...PRESETS.flatMap((p) => {
      const origin = p.keyPageUrl === undefined ? null : originOf(p.keyPageUrl);
      return origin === null ? [] : [origin];
    }),
    DISCORD_ORIGIN,
    'https://ollama.com',
    'https://lmstudio.ai',
    // Signing a mailbox in, and the two consoles where the owner registers the app for it.
    'https://accounts.google.com',
    'https://login.microsoftonline.com',
    'https://console.cloud.google.com',
    'https://entra.microsoft.com',
    'https://aistudio.google.com',
    // The same two for QuickBooks: Intuit's sign-in, and where the owner registers their own app.
    'https://appcenter.intuit.com',
    'https://developer.intuit.com',
  ]),
];

/** True only for an https URL, without embedded credentials, whose origin is on the allowlist. */
export function isAllowedExternalUrl(url: unknown): url is string {
  if (typeof url !== 'string' || url.length > 2048) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') return false;
  return EXTERNAL_ORIGIN_ALLOWLIST.includes(parsed.origin);
}
