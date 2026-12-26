import { OAUTH_ENDPOINTS } from '../../shared/oauth';
import type { OAuthProviderId, OAuthSettings } from '../../shared/oauth';
import { QUICKBOOKS_SIGN_IN } from '../../shared/quickbooks';
import { isLoopbackUrl } from '../../shared/url';
import type { TestOAuthOverrides } from '../testOverrides';

export interface ProviderEndpoints {
  authUrl: string;
  tokenUrl: string;
  /** Absent where the provider has no way to withdraw a sign-in from outside (Microsoft). */
  revokeUrl?: string;
  /** Where the signed-in account's own address is read from. */
  userinfoUrl: string;
}

/** True for the only kind of address a test stand-in may have. */
export function isLoopbackHttp(url: string): boolean {
  return /^http:\/\//i.test(url) && isLoopbackUrl(url);
}

/**
 * Whether a sign-in address may be contacted at all: https anywhere, or
 * plain http on this computer when a test build asked for stand-ins. The
 * authorization code, the client secret and the refresh token all go to
 * these addresses, so nothing else is ever acceptable.
 */
export function endpointAllowed(url: string, testBuild: boolean): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.username !== '' || parsed.password !== '') return false;
  if (parsed.protocol === 'https:') return true;
  return testBuild && isLoopbackHttp(url);
}

/**
 * The provider's sign-in addresses: the documented ones, or a test build's
 * stand-ins, which are used only when every one of them is http on loopback
 * (checked here again, whatever checked them before).
 */
export function endpointsFor(provider: OAuthProviderId, settings: OAuthSettings, overrides?: TestOAuthOverrides): ProviderEndpoints {
  if (provider === 'google') {
    const test = overrides?.endpoints?.google;
    if (test !== undefined && Object.values(test).every(isLoopbackHttp)) return { ...test };
    return { ...OAUTH_ENDPOINTS.google };
  }
  const test = overrides?.endpoints?.microsoft;
  if (test !== undefined && Object.values(test).every(isLoopbackHttp)) return { ...test };
  const tenant = encodeURIComponent(settings.microsoft.tenant);
  const real = OAUTH_ENDPOINTS.microsoft;
  return { authUrl: real.authUrl.replace('{tenant}', tenant), tokenUrl: real.tokenUrl.replace('{tenant}', tenant), userinfoUrl: real.userinfoUrl };
}

/** Intuit's sign-in addresses, or a test build's stand-ins under the same condition. */
export function quickbooksEndpoints(overrides?: TestOAuthOverrides): { authUrl: string; tokenUrl: string; revokeUrl: string } {
  const test = overrides?.endpoints?.quickbooks;
  return test !== undefined && Object.values(test).every(isLoopbackHttp) ? { ...test } : { ...QUICKBOOKS_SIGN_IN };
}
