import { z } from 'zod';
import { isLoopbackUrl } from './url';

/**
 * Contract for signing in to a model provider with a subscription
 * (requirement S8). One route exists: OpenAI's own sign-in programme
 * ("Sign in with ChatGPT"). It has no built-in client id or address: it
 * stays off until the owner enters the details the programme gave them.
 * No Anthropic, Google or xAI subscription sign-in exists or may be
 * configured here: those hosts are refused by the schema itself.
 *
 * Tokens stay in the main process. The agent host gets a broker handle,
 * good only towards the provider the sign-in belongs to.
 */
export const SignInRouteId = z.enum(['chatgpt']);
export type SignInRouteId = z.infer<typeof SignInRouteId>;

/** Sign-in may never be pointed at these, or at any name under them. */
export const SIGNIN_FORBIDDEN_HOSTS: readonly string[] = ['anthropic.com', 'claude.ai', 'claude.com', 'accounts.google.com', 'gemini.google.com', 'x.ai'];

export function isForbiddenSignInHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return SIGNIN_FORBIDDEN_HOSTS.some((banned) => host === banned || host.endsWith(`.${banned}`));
}

/**
 * https anywhere but the forbidden hosts. Http on this computer parses too,
 * because a test build points sign-in at a mock; main refuses a loopback
 * sign-in address outside a test build (see main/oauth/signInRoutes.ts).
 */
const SignInUrl = z
  .string()
  .url()
  .max(2048)
  .refine((value) => /^https:\/\//i.test(value) || (/^http:\/\//i.test(value) && isLoopbackUrl(value)), 'Use an https address.')
  .refine((value) => {
    try {
      return !isForbiddenSignInHost(new URL(value).hostname);
    } catch {
      return false;
    }
  }, 'Signing in with a subscription is not available for this service. Use an API key instead.');

export const SignInRouteSettings = z.object({
  enabled: z.boolean().default(false),
  /** From the owner's own enrolment in the programme. There is no default. */
  clientId: z.string().min(1).max(256).optional(),
  authUrl: SignInUrl.optional(),
  tokenUrl: SignInUrl.optional(),
  revokeUrl: SignInUrl.optional(),
  /** Where model calls made with the sign-in go. */
  apiBaseUrl: SignInUrl.optional(),
  adapter: z.enum(['openai-responses', 'openai-chat']).default('openai-responses'),
  scopes: z.array(z.string().min(1).max(200)).max(20).default([]),
});
export type SignInRouteSettings = z.infer<typeof SignInRouteSettings>;

export const SignInSettings = z.object({
  chatgpt: SignInRouteSettings.prefault({}),
});
export type SignInSettings = z.infer<typeof SignInSettings>;

/** Whether a route has everything a sign-in needs. Says nothing about whether the details are right. */
export function signInConfigured(route: SignInRouteSettings): boolean {
  return route.enabled && route.clientId !== undefined && route.authUrl !== undefined && route.tokenUrl !== undefined && route.apiBaseUrl !== undefined;
}

export interface SignInStatus {
  route: SignInRouteId;
  configured: boolean;
  signedIn: boolean;
  /** Plain words: what is missing, or why the route cannot be used. */
  disabledReason?: string;
  /** ISO 8601: when the current access ends, if the service said. */
  expiresAt?: string;
}

export type SignInResult = { ok: true } | { ok: false; code: 'not-configured' | 'cancelled' | 'refused' | 'failed' | 'vault-unavailable'; message: string };

export const SignInRouteReq = z.object({ route: SignInRouteId });
