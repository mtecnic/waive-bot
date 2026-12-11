/**
 * The "Tool servers" section for a server the owner signs in to (SEC13):
 * the form's choice, the entry it builds, and the buttons and status on the
 * card. The page never holds a token: it only shows "signed in" or "not".
 */
import { createElement } from 'react';
import type { FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it } from 'vitest';
import { authStatusText, buildServer, EMPTY_FORM, MCP_SIGN_IN_NOTE, MCP_UNTESTED_NOTE, needsSignIn, signsIn, withClientMetadataUrl } from '../../../src/renderer/src/features/mcp/mcpModel';
import { McpServerConfig } from '../../../src/shared/mcp';
import type { McpServerStatus } from '../../../src/shared/mcp';
import { Settings } from '../../../src/shared/settings';

/** The components are .tsx files, which the type check of the tests does not compile; they are loaded by path at run time. */
const FEATURE = '../../../src/renderer/src/features/mcp';

const base = Settings.parse({});

describe('adding a tool server that signs in', () => {
  it('builds an entry set to sign in, with the owner\'s client id when one was typed, and never a key', () => {
    const built = buildServer({ ...EMPTY_FORM, kind: 'http', label: 'Team notes', url: 'https://notes.example/mcp', access: 'sign-in', clientId: '  my-client  ', token: 'typed-then-switched' }, base);
    expect(built).toMatchObject({ ok: true, hasToken: false, server: { id: 'team-notes', transport: { kind: 'http', url: 'https://notes.example/mcp', auth: 'oauth', oauthClientId: 'my-client' } } });
    const bare = buildServer({ ...EMPTY_FORM, kind: 'http', label: 'x', url: 'https://notes.example/mcp', access: 'sign-in' }, base);
    expect(bare.ok && bare.server.transport).toEqual({ kind: 'http', url: 'https://notes.example/mcp', auth: 'oauth' });
    expect(bare.ok && signsIn(bare.server)).toBe(true);
    // The sign-in service is never typed: main writes it after a sign-in.
    expect(JSON.stringify(bare)).not.toContain('oauthIssuer');
  });

  it('refuses a sign-in over an unencrypted address, and keeps the key choice as it was', () => {
    expect(buildServer({ ...EMPTY_FORM, kind: 'http', label: 'x', url: 'http://notes.example/mcp', access: 'sign-in' }, base)).toEqual({ ok: false, message: 'Signing in needs an address that starts with https://' });
    expect(buildServer({ ...EMPTY_FORM, kind: 'http', label: 'x', url: 'http://127.0.0.1:9000/mcp', access: 'sign-in' }, base).ok).toBe(true);
    const keyed = buildServer({ ...EMPTY_FORM, kind: 'http', label: 'x', url: 'https://notes.example/mcp', token: 'k' }, base);
    expect(keyed).toMatchObject({ ok: true, hasToken: true, server: { transport: { auth: 'bearer' } } });
    expect(buildServer({ ...EMPTY_FORM, kind: 'http', label: 'x', url: 'https://notes.example/mcp' }, base)).toMatchObject({ ok: true, hasToken: false, server: { transport: { auth: 'none' } } });
  });

  it('says in plain words what a sign-in is, that the app never registers itself, and what was not tried', () => {
    expect(MCP_SIGN_IN_NOTE).toMatch(/does not register itself with a server automatically/);
    expect(MCP_UNTESTED_NOTE).toMatch(/signing in to a server through the browser/);
    expect(MCP_UNTESTED_NOTE).toMatch(/stand-in only/);
    expect(MCP_UNTESTED_NOTE).not.toMatch(/cannot be used in this version/);
  });

  it('the status line and the host\'s "needs a sign-in" mark', () => {
    expect(authStatusText(null)).toBe('Checking whether you are signed in…');
    expect(authStatusText({ signedIn: true, issuer: 'https://id.notes.example/tenant' })).toBe('Signed in at id.notes.example.');
    expect(authStatusText({ signedIn: true, issuer: 'not an address' })).toBe('Signed in.');
    expect(authStatusText({ signedIn: false })).toBe('Not signed in.');
    expect(authStatusText({ signedIn: false, message: 'The sign-in was cancelled. Nothing was saved.' })).toBe('Not signed in. The sign-in was cancelled. Nothing was saved.');
    const error = { id: 'a', state: 'error', tools: [] } as McpServerStatus;
    expect(needsSignIn({ ...error, needsSignIn: true } as McpServerStatus)).toBe(true);
    expect(needsSignIn(error)).toBe(false);
    expect(needsSignIn({ ...error, state: 'ready', needsSignIn: true } as McpServerStatus)).toBe(false);
    expect(needsSignIn(undefined)).toBe(false);
  });

  it('the app\'s own client document address is https only, and an empty box clears it', () => {
    const set = withClientMetadataUrl(base, ' https://shop.example/waivebot-client.json ');
    expect(set?.mcp.clientMetadataUrl).toBe('https://shop.example/waivebot-client.json');
    expect(Settings.safeParse(set).success).toBe(true);
    expect(withClientMetadataUrl(base, 'http://shop.example/x.json')).toBeNull();
    expect(withClientMetadataUrl(base, 'nonsense')).toBeNull();
    expect(set !== null && 'clientMetadataUrl' in (withClientMetadataUrl(set, '  ') ?? set).mcp).toBe(false);
  });
});

describe('the card of a server that signs in', () => {
  interface CardProps {
    server: McpServerConfig;
    status: McpServerStatus | undefined;
    settings: Settings;
  }
  let ServerCard: FunctionComponent<CardProps>;
  let ClientDocument: FunctionComponent<{ settings: Settings }>;
  beforeAll(async () => {
    const view = (await import(`${FEATURE}/McpView`)) as { ServerCard: typeof ServerCard; ClientDocument: typeof ClientDocument };
    ServerCard = view.ServerCard;
    ClientDocument = view.ClientDocument;
  });
  const notes = McpServerConfig.parse({ id: 'notes', label: 'Notes', transport: { kind: 'http', url: 'https://notes.example/mcp', auth: 'oauth' } });
  const keyed = McpServerConfig.parse({ id: 'keyed', label: 'Keyed', transport: { kind: 'http', url: 'https://keyed.example/mcp', auth: 'bearer' } });
  const settings = Settings.parse({ mcp: { servers: [notes, keyed] } });

  it('shows the sign-in status and a Sign in button, and until main has answered nobody is shown as signed in', () => {
    const status = { id: 'notes', state: 'error', error: 'You are not signed in to this server. Choose Sign in.', needsSignIn: true, tools: [] } as McpServerStatus;
    const html = renderToStaticMarkup(createElement(ServerCard, { server: notes, status, settings }));
    for (const id of ['mcp-auth-status-notes', 'mcp-signin-notes', 'mcp-error-notes']) expect(html).toContain(`data-testid="${id}"`);
    expect(html).toMatch(/data-testid="mcp-auth-status-notes"[^>]*data-signed-in="unknown"[^>]*data-needs-sign-in="true"/);
    // Nothing to sign out of yet.
    expect(html).not.toContain('data-testid="mcp-signout-notes"');
    expect(html).toContain('(you sign in in the browser)');
    expect(html).toContain('You are not signed in to this server. Choose Sign in.');
  });

  it('a server with a key gets none of it', () => {
    const html = renderToStaticMarkup(createElement(ServerCard, { server: keyed, status: undefined, settings }));
    for (const id of ['mcp-auth-status-keyed', 'mcp-signin-keyed', 'mcp-signout-keyed']) expect(html).not.toContain(`data-testid="${id}"`);
    expect(html).toContain('(with a saved key)');
  });

  it('the client document box says that nothing is published or registered by the app', () => {
    const html = renderToStaticMarkup(createElement(ClientDocument, { settings }));
    expect(html).toContain('data-testid="mcp-client-metadata-url"');
    expect(html).toContain('Nothing is published or registered by the app itself.');
  });
});
