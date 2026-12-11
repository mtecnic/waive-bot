import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { challengeFor, createPkcePair, VERIFIER_PATTERN } from '../../../src/main/oauth/pkce';
import { endpointAllowed, endpointsFor } from '../../../src/main/oauth/providers';
import { OAuthStateStore, STATE_LIFETIME_MS } from '../../../src/main/oauth/stateStore';
import { OAuthSettings } from '../../../src/shared/oauth';

describe('X-33 PKCE: the proof that replaces a client secret', () => {
  it('makes a verifier of 43 to 128 allowed characters and its S256 challenge', () => {
    for (const bytes of [32, 48, 96]) {
      const pair = createPkcePair(bytes);
      expect(pair.verifier).toMatch(VERIFIER_PATTERN);
      expect(pair.verifier.length).toBe(Math.ceil((bytes * 4) / 3));
      expect(pair.method).toBe('S256');
      expect(pair.challenge).toBe(createHash('sha256').update(pair.verifier).digest('base64url'));
      expect(pair.challenge).toHaveLength(43);
    }
    expect(createPkcePair().verifier).not.toBe(createPkcePair().verifier);
    expect(() => createPkcePair(16)).toThrow(RangeError);
    expect(() => createPkcePair(200)).toThrow(RangeError);
  });

  it('matches the worked example in RFC 7636, appendix B', () => {
    expect(challengeFor('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });
});

describe('P-324 / X-33 state: single use, short-lived, kept in the process and bound to one sign-in', () => {
  const binding = { provider: 'https://token.example', port: 40001 };

  it('accepts a value once for the sign-in it was made for; a replay is refused', () => {
    const store = new OAuthStateStore();
    const state = store.issue(binding);
    // 32 random bytes, base64url.
    expect(Buffer.from(state, 'base64url')).toHaveLength(32);
    expect(store.issue(binding)).not.toBe(state);
    expect(store.consume(state, binding)).toBe('ok');
    expect(store.consume(state, binding)).toBe('unknown');
  });

  it('refuses a value nobody issued, and an empty or missing one', () => {
    const store = new OAuthStateStore();
    store.issue(binding);
    expect(store.consume('never-issued', binding)).toBe('unknown');
    expect(store.consume('', binding)).toBe('unknown');
    expect(store.consume(null, binding)).toBe('unknown');
    expect(store.size).toBe(1);
  });

  it('refuses a value after ten minutes, and uses it up in refusing', () => {
    let now = 1_000_000;
    const store = new OAuthStateStore(() => now);
    const state = store.issue(binding);
    now += STATE_LIFETIME_MS - 1;
    const fresh = store.issue(binding);
    now += 1;
    expect(store.consume(state, binding)).toBe('expired');
    expect(store.consume(state, binding)).toBe('unknown');
    expect(store.consume(fresh, binding)).toBe('ok');
    expect(STATE_LIFETIME_MS).toBe(600_000);
  });

  it('refuses a value that comes back on another port or for another provider, and uses it up', () => {
    const store = new OAuthStateStore();
    const a = store.issue(binding);
    expect(store.consume(a, { ...binding, port: 40002 })).toBe('foreign');
    expect(store.consume(a, binding)).toBe('unknown');
    const b = store.issue(binding);
    expect(store.consume(b, { ...binding, provider: 'https://other.example' })).toBe('foreign');
    expect(store.consume(b, binding)).toBe('unknown');
  });

  it('forgets a value that was withdrawn', () => {
    const store = new OAuthStateStore();
    const state = store.issue(binding);
    store.discard(state);
    expect(store.consume(state, binding)).toBe('unknown');
    expect(store.size).toBe(0);
  });
});

describe('X-33 sign-in addresses', () => {
  const settings = OAuthSettings.parse({ microsoft: { tenant: 'contoso.example' } });

  it('uses the documented addresses, with the tenant filled in', () => {
    expect(endpointsFor('google', settings)).toEqual({
      authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      revokeUrl: 'https://oauth2.googleapis.com/revoke',
      userinfoUrl: 'https://openidconnect.googleapis.com/v1/userinfo',
    });
    const microsoft = endpointsFor('microsoft', settings);
    expect(microsoft.tokenUrl).toBe('https://login.microsoftonline.com/contoso.example/oauth2/v2.0/token');
    expect(microsoft.revokeUrl).toBeUndefined();
  });

  it('takes a test stand-in only when every address is plain http on this computer', () => {
    const local = { authUrl: 'http://127.0.0.1:5001/authorize', tokenUrl: 'http://127.0.0.1:5001/token', revokeUrl: 'http://127.0.0.1:5001/revoke', userinfoUrl: 'http://127.0.0.1:5001/userinfo' };
    expect(endpointsFor('google', settings, { endpoints: { google: local } }).tokenUrl).toBe(local.tokenUrl);
    for (const bad of ['http://evil.example/token', 'https://127.0.0.1:5001/token', 'http://127.0.0.1.evil.example/token']) {
      expect(endpointsFor('google', settings, { endpoints: { google: { ...local, tokenUrl: bad } } }).tokenUrl, bad).toBe('https://oauth2.googleapis.com/token');
    }
  });

  it('contacts https anywhere, plain http only on this computer in a test build, and nothing with a password in the address', () => {
    expect(endpointAllowed('https://oauth2.googleapis.com/token', false)).toBe(true);
    expect(endpointAllowed('http://127.0.0.1:5001/token', true)).toBe(true);
    expect(endpointAllowed('http://127.0.0.1:5001/token', false)).toBe(false);
    expect(endpointAllowed('http://example.com/token', true)).toBe(false);
    expect(endpointAllowed('https://user:pw@example.com/token', false)).toBe(false);
    expect(endpointAllowed('file:///etc/passwd', true)).toBe(false);
    expect(endpointAllowed('not a url', true)).toBe(false);
  });
});
