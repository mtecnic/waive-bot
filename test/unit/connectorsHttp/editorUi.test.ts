/**
 * The connection editor's part of C2: how an action's content is sent, the
 * client secret of the owner's own sign-in registration, and the words for
 * a sign-in that did not finish.
 */
import { createElement } from 'react';
import type { FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  BODY_ENCODING_LABELS,
  BODY_ENCODING_NOTE,
  botToSignIn,
  checkDraft,
  OAUTH_CLIENT_AUTH_LABELS,
  OAUTH_SECRET_NOTE,
  oauthFailureText,
  operationFromHand,
  sendsContent,
  setBodyEncoding,
} from '../../../src/renderer/src/features/connectors/model';
import { HttpApiConnector } from '../../../src/shared/connectors';
import type { HttpOperation } from '../../../src/shared/connectors';
import { OAUTH_FAILURE_COPY } from '../../../src/shared/oauth';
import { Settings } from '../../../src/shared/settings';

/** The components are .tsx files, which the type check of the tests does not compile; they are loaded by path at run time. */
const FEATURE = '../../../src/renderer/src/features/connectors';

const BOOKS = HttpApiConnector.parse({
  kind: 'http-api',
  id: 'books',
  name: 'Books',
  baseUrl: 'https://api.books.example.test',
  auth: { type: 'oauth2', authorizationUrl: 'https://id.books.example.test/authorize', tokenUrl: 'https://id.books.example.test/token', clientId: 'client-1', scopes: ['read'], clientAuth: 'basic' },
  operations: [
    { name: 'list', description: '', method: 'GET', path: '/books', access: 'read' },
    { name: 'add', description: '', method: 'POST', path: '/books', bodyEncoding: 'form', access: 'write' },
  ],
});

describe('C2: how an action\'s content is sent', () => {
  it('an action added by hand is JSON unless "a web form" is chosen, and one that only reads has no choice to make', () => {
    const json = operationFromHand({ method: 'POST', path: '/orders', description: '', parameters: [{ name: 'item', in: 'body', kind: 'text', required: true }] }, []);
    expect(json.ok && json.operation.bodyEncoding).toBe('json');
    const form = operationFromHand({ method: 'POST', path: '/orders', description: '', parameters: [{ name: 'item', in: 'body', kind: 'text', required: true }], bodyEncoding: 'form' }, []);
    expect(form.ok && form.operation.bodyEncoding).toBe('form');
    const read = operationFromHand({ method: 'GET', path: '/orders', description: '', parameters: [], bodyEncoding: 'form' }, []);
    expect(read.ok && read.operation.bodyEncoding).toBe('json');
  });

  it('can be changed on an action read from a description, and survives the check before saving', () => {
    const [list, add] = BOOKS.operations as [HttpOperation, HttpOperation];
    expect(sendsContent(list)).toBe(false);
    expect(sendsContent(add)).toBe(true);
    expect(setBodyEncoding(list, 'form').bodyEncoding).toBe('json');
    expect(setBodyEncoding(add, 'json').bodyEncoding).toBe('json');
    const checked = checkDraft({ ...BOOKS, operations: [list, setBodyEncoding({ ...add, bodyEncoding: 'json' }, 'form')] });
    expect(checked.ok && checked.connector.operations[1]?.bodyEncoding).toBe('form');
    expect(BODY_ENCODING_LABELS).toEqual({ json: 'As JSON (the usual way)', form: 'As a web form' });
    expect(BODY_ENCODING_NOTE).toMatch(/names and plain values only/);
  });
});

describe('C2: signing a connection in', () => {
  it('a short code from the main process becomes a sentence about this connection; a sentence is passed on', () => {
    for (const code of ['cancelled', 'denied', 'timeout', 'state-mismatch', 'issuer-mismatch', 'exchange-failed', 'busy']) {
      const text = oauthFailureText(code);
      expect(text, code).not.toBe(code);
      expect(text, code).toMatch(/[.]$/);
      // Not the mailbox wording: this is a connection.
      expect(text, code).not.toMatch(/mailbox/);
    }
    expect(Object.keys(OAUTH_FAILURE_COPY).filter((code) => !['unverified-address', 'no-client-id', 'vault-unavailable'].includes(code)).every((code) => oauthFailureText(code) !== 'The sign-in did not finish. Nothing was saved.')).toBe(true);
    expect(oauthFailureText('This sign-in needs the client secret of your own app registration. Enter it on the connection first, then sign in.')).toMatch(/^This sign-in needs the client secret/);
    expect(oauthFailureText('some_unknown_code')).toBe('The sign-in did not finish. Nothing was saved.');
    expect(oauthFailureText(undefined)).toBe('The sign-in did not finish. Nothing was saved.');
  });

  it('the Sign in button acts for the first bot that is not signed in, else the first, so a lapsed sign-in can be renewed', () => {
    expect(botToSignIn(['a', 'b'], { a: true })).toBe('b');
    expect(botToSignIn(['a', 'b'], { a: true, b: true })).toBe('a');
    expect(botToSignIn([], {})).toBeUndefined();
  });

  it('says what a client secret is for and that it is never shown again', () => {
    expect(Object.keys(OAUTH_CLIENT_AUTH_LABELS)).toEqual(['none', 'post', 'basic']);
    expect(OAUTH_SECRET_NOTE).toMatch(/never shown again/);
    expect(OAUTH_SECRET_NOTE).toMatch(/enter it again/);
  });
});

describe('C2: the editor and the test panel', () => {
  interface EditorProps {
    settings: Settings;
    saveSettings(next: Settings): Promise<boolean>;
    saved?: HttpApiConnector;
    onSaved(id: string): void;
    onClose(): void;
  }
  let Editor: FunctionComponent<EditorProps>;
  beforeAll(async () => {
    Editor = ((await import(`${FEATURE}/HttpConnectorEditor`)) as { HttpConnectorEditor: typeof Editor }).HttpConnectorEditor;
  });
  const settings = Settings.parse({ bots: [{ id: 'clerk', name: 'Clerk', tools: ['books__list', 'books__add'] }], connectors: [BOOKS] });
  const props = (saved: HttpApiConnector): EditorProps => ({ settings, saveSettings: () => Promise.resolve(true), saved, onSaved: () => undefined, onClose: () => undefined });

  it('a connection that signs in with a client secret shows the choice, a write-only secret box and Sign in', () => {
    const html = renderToStaticMarkup(createElement(Editor, props(BOOKS)));
    for (const id of ['connector-oauth-client-auth', 'connector-oauth-secret', 'connector-oauth-signin', 'connector-op-encoding-add']) expect(html).toContain(`data-testid="${id}"`);
    // The box is a password box and starts empty: a stored secret is never put back into the page.
    expect(html).toMatch(/<input[^>]*type="password"[^>]*data-testid="connector-oauth-secret"[^>]*value=""/);
    // Nothing is known to be stored yet, so the sign-in cannot start without the secret.
    expect(html).toMatch(/<button[^>]*data-testid="connector-oauth-signin"[^>]*disabled=""/);
    expect(html).toContain('Enter the client secret and save, then sign in.');
    // Only an action that sends content gets the choice, and the saved one is selected.
    expect(html).not.toContain('data-testid="connector-op-encoding-list"');
    expect(html).toMatch(/data-testid="connector-op-encoding-add"[^>]*>.*?<option value="form" selected="">As a web form<\/option>/s);
    expect(html).toContain('Tried against a stand-in only, not against a real service.');
  });

  it('a public client has no secret box, and its Sign in button is ready once a bot is ticked and saved', () => {
    const open = HttpApiConnector.parse({ ...BOOKS, auth: { ...BOOKS.auth, clientAuth: 'none' } });
    const html = renderToStaticMarkup(createElement(Editor, { ...props(open), settings: Settings.parse({ ...settings, connectors: [open] }) }));
    expect(html).not.toContain('data-testid="connector-oauth-secret"');
    expect(html).toMatch(/<button[^>]*data-testid="connector-oauth-signin"(?![^>]*disabled)/);
  });

  it('the test panel opens for a form action (what it shows as sent is the text the host built: see form.test.ts)', async () => {
    const { TestCallPanel } = (await import(`${FEATURE}/TestCallPanel`)) as { TestCallPanel: FunctionComponent<Record<string, unknown>> };
    const html = renderToStaticMarkup(createElement(TestCallPanel, { connector: BOOKS, operation: BOOKS.operations[1], bots: [{ id: 'clerk', name: 'Clerk' }], onClose: () => undefined }));
    expect(html).toContain('data-testid="connector-test-panel"');
    expect(html).toContain('Show what would be sent');
  });
});
