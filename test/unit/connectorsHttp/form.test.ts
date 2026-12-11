/**
 * A connector action that sends a web form (C2): the body is
 * `application/x-www-form-urlencoded`, built from plain values only, and
 * what the owner is shown for approval (and in the test panel) is the text
 * that leaves, character for character.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SECRET_MASK } from '../../../src/agent-host/connectors/framing';
import { displayRequest, encodeFormBody, isFormRequest, MAX_FORM_FIELDS, planRequest } from '../../../src/agent-host/connectors/http/request';
import { describeConnectorCall } from '../../../src/renderer/src/features/connectors/approvalText';
import { HttpApiConnector } from '../../../src/shared/connectors';
import type { ConnectorCallPayload } from '../../../src/shared/connectors';
import { approveOnce, createRig, denyByUser } from '../connectors/helpers';
import type { Rig } from '../connectors/helpers';
import { startRecorder } from './helpers';
import type { Recorder } from './helpers';

const TOKEN = 'canary-form-token-41c7';
/** Every kind of character that is easy to get wrong in a form. */
const AWKWARD = {
  name: 'Zoë & Søn = "Ltd"',
  note: 'a+b c%20d\r\nline two\ttab',
  money: '€ 1.250,00 + 19%',
  emoji: 'ok 👍 ~!*\'()',
  path: '../../etc?x=1#frag',
  count: 3,
  rush: true,
  slow: false,
  empty: '',
};

let api: Recorder;
beforeAll(async () => {
  api = await startRecorder();
});
afterAll(() => api.close());
beforeEach(() => {
  api.received.length = 0;
});

const connectorFor = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  kind: 'http-api',
  id: 'crm',
  name: 'CRM',
  baseUrl: `${api.origin}/api`,
  allowedHosts: [api.host],
  auth: { type: 'bearer' },
  operations: [
    { name: 'add_contact', description: 'Add a contact', method: 'POST', path: '/contacts', bodySchema: { type: 'object' }, bodyEncoding: 'form', access: 'write' },
    {
      name: 'add_lead',
      description: 'Add a lead',
      method: 'POST',
      path: '/leads',
      parameters: [
        { name: 'email', in: 'body', required: true, schema: { type: 'string' } },
        { name: 'score', in: 'body', required: false, schema: { type: 'integer' } },
        { name: 'source', in: 'query', required: false, schema: { type: 'string' } },
      ],
      bodyEncoding: 'form',
      access: 'write',
    },
    { name: 'add_json', description: 'The same as JSON', method: 'POST', path: '/contacts', bodySchema: { type: 'object' }, access: 'write' },
    { name: 'find', description: 'Reads', method: 'GET', path: '/contacts', bodyEncoding: 'form', access: 'read' },
  ],
  ...over,
});

const rig = (over: Parameters<typeof createRig>[0] extends infer O ? Partial<O> : never = {}): Rig =>
  createRig({ settings: { bots: [{ id: 'clerk', name: 'Clerk', tools: ['crm__add_contact', 'crm__add_lead', 'crm__add_json', 'crm__find'] }], connectors: [connectorFor()] }, credential: () => ({ bearer: TOKEN }), decide: approveOnce, ...over });

describe('C2: encoding a form body', () => {
  it('encodes awkward characters the way the URL standard says, and decodes back to exactly what was given', () => {
    const encoded = encodeFormBody(AWKWARD);
    expect(encoded.ok).toBe(true);
    const text = encoded.ok ? encoded.text : '';
    expect(text).toBe(
      'name=Zo%C3%AB+%26+S%C3%B8n+%3D+%22Ltd%22' +
        '&note=a%2Bb+c%2520d%0D%0Aline+two%09tab' +
        '&money=%E2%82%AC+1.250%2C00+%2B+19%25' +
        '&emoji=ok+%F0%9F%91%8D+%7E%21*%27%28%29' +
        '&path=..%2F..%2Fetc%3Fx%3D1%23frag' +
        '&count=3&rush=true&slow=false&empty=',
    );
    // Only what a form may hold unescaped is left unescaped; nothing can end a pair or start another.
    expect(text).toMatch(/^[A-Za-z0-9*\-._%+=&]+$/);
    const back = Object.fromEntries(new URLSearchParams(text));
    expect(back).toEqual(Object.fromEntries(Object.entries(AWKWARD).map(([name, value]) => [name, String(value)])));
  });

  it('a name with awkward characters is encoded too, and a field without a value is left out', () => {
    expect(encodeFormBody({ 'a b&c=d': 'x', gone: null, also: undefined })).toEqual({ ok: true, text: 'a+b%26c%3Dd=x' });
    expect(encodeFormBody({})).toEqual({ ok: true, text: '' });
  });

  it('refuses a list, a value with fields of its own, a number that is not one, and anything that is not a set of fields', () => {
    expect(encodeFormBody({ ok: 'x', tags: ['a', 'b'] })).toEqual({ ok: false, parameter: 'tags' });
    expect(encodeFormBody({ address: { city: 'Oslo' } })).toEqual({ ok: false, parameter: 'address' });
    expect(encodeFormBody({ n: Number.NaN })).toEqual({ ok: false, parameter: 'n' });
    expect(encodeFormBody({ '': 'x' })).toEqual({ ok: false, parameter: 'body' });
    for (const body of [['a', 'b'], 'a=b', 7, null]) expect(encodeFormBody(body)).toEqual({ ok: false, parameter: 'body' });
    const many = Object.fromEntries(Array.from({ length: MAX_FORM_FIELDS + 1 }, (_, i) => [`f${i}`, 'x']));
    expect(encodeFormBody(many).ok).toBe(false);
  });

  it('planRequest sets the form content type and the exact text; a JSON action is unchanged', () => {
    const connector = HttpApiConnector.parse(connectorFor());
    const [form, lead, json] = connector.operations;
    if (form === undefined || lead === undefined || json === undefined) throw new Error('fixture');
    const planned = planRequest(connector, form, { body: { name: 'A & B', n: 1 } });
    expect(planned).toMatchObject({ ok: true, request: { method: 'POST', bodyText: 'name=A+%26+B&n=1', headers: { 'content-type': 'application/x-www-form-urlencoded' } } });
    if (!planned.ok) throw new Error('plan');
    expect(isFormRequest(planned.request)).toBe(true);
    // Named values that go "in the content" become the fields; one for the address stays in the address.
    const named = planRequest(connector, lead, { email: 'a+b@shop.example', score: 5, source: 'web site' });
    expect(named).toMatchObject({ ok: true, request: { url: `${api.origin}/api/leads?source=web+site`, bodyText: 'email=a%2Bb%40shop.example&score=5' } });
    expect(planRequest(connector, form, { body: { deep: { a: 1 } } })).toEqual({ ok: false, reason: 'form-value', parameter: 'deep' });
    expect(planRequest(connector, form, { body: ['x'] })).toEqual({ ok: false, reason: 'form-value', parameter: 'body' });
    const asJson = planRequest(connector, json, { body: { name: 'A & B', deep: { a: 1 } } });
    expect(asJson).toMatchObject({ ok: true, request: { bodyText: '{"name":"A & B","deep":{"a":1}}', headers: { 'content-type': 'application/json' } } });
    // What is shown: for a form the text itself, for JSON the value; the sign-in is a mask either way.
    expect(displayRequest(connector, planned.request)).toMatchObject({ body: 'name=A+%26+B&n=1', headers: { authorization: `Bearer ${SECRET_MASK}` } });
    if (asJson.ok) expect(displayRequest(connector, asJson.request).body).toEqual({ name: 'A & B', deep: { a: 1 } });
  });

  it('an action that reads sends no body, whatever its encoding says', () => {
    const connector = HttpApiConnector.parse(connectorFor());
    const find = connector.operations[3];
    if (find === undefined) throw new Error('fixture');
    const planned = planRequest(connector, find, { body: { a: 1 } });
    expect(planned.ok && planned.request.bodyText).toBeUndefined();
  });
});

describe('C2: a form action through the real registry and executor', () => {
  it('the approval shows the exact encoded body, with the sign-in masked, and those are the bytes the service receives', async () => {
    const r = rig();
    const done = await r.execute('clerk', 'crm__add_contact', { body: AWKWARD });
    expect(done.ok).toBe(true);
    expect(r.requests).toHaveLength(1);
    const payload = r.requests[0]?.payload as ConnectorCallPayload;
    const sent = api.received[0];
    expect(sent?.method).toBe('POST');
    expect(sent?.headers['content-type']).toBe('application/x-www-form-urlencoded');
    // The approval text equals the bytes sent.
    expect(typeof payload.body).toBe('string');
    expect(payload.body).toBe(sent?.body);
    expect(Buffer.byteLength(sent?.body ?? '')).toBe(Number(sent?.headers['content-length']));
    expect(payload.headers).toMatchObject({ 'content-type': 'application/x-www-form-urlencoded', authorization: `Bearer ${SECRET_MASK}` });
    expect(JSON.stringify(r.requests)).not.toContain(TOKEN);
    expect(sent?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    // And the words the inbox builds from that payload carry the same text, untouched.
    const described = describeConnectorCall(payload);
    expect(described?.body).toBe(sent?.body);
    expect(described?.lines).toContainEqual({ label: 'Header content-type', value: 'application/x-www-form-urlencoded' });
    expect(described?.lines).toContainEqual({ label: 'Header authorization', value: `Bearer ${SECRET_MASK}` });
    // What was redeemed is what was shown.
    expect(r.redeemed[0]?.payload).toEqual(payload);
  });

  it('a nested value is refused with a clear message before anyone is asked, and nothing is sent', async () => {
    const r = rig();
    const refused = await r.execute('clerk', 'crm__add_contact', { body: { name: 'x', address: { city: 'Oslo' } } });
    expect(refused.ok).toBe(false);
    expect(refused.status).toBe('invalid_args');
    expect(refused.modelText).toContain('names and plain values only');
    expect(refused.modelText).toContain('"address"');
    expect(r.requests).toEqual([]);
    expect(r.credentialAsks).toEqual([]);
    expect(api.received).toHaveLength(0);
  });

  it('a denied form call sends nothing', async () => {
    const r = rig({ decide: denyByUser });
    await r.execute('clerk', 'crm__add_contact', { body: { name: 'x' } });
    expect(api.received).toHaveLength(0);
  });

  it('the test panel shows the exact encoded body before the owner confirms, and sends those bytes after', async () => {
    const r = rig();
    const req = { connectorId: 'crm', botId: 'clerk', tool: 'crm__add_contact', args: { body: AWKWARD } };
    const preview = await r.service.testCall(req);
    expect(preview).toMatchObject({ ok: false, needsConfirm: true });
    expect(api.received).toHaveLength(0);
    const sentNow = await r.service.testCall({ ...req, confirmWrite: true });
    expect(sentNow.ok).toBe(true);
    expect(preview.request?.body).toBe(api.received[0]?.body);
    expect(sentNow.request?.body).toBe(api.received[0]?.body);
    expect(sentNow.request?.headers['authorization']).toBe(`Bearer ${SECRET_MASK}`);
    expect(JSON.stringify([preview, sentNow])).not.toContain(TOKEN);
    const nested = await r.service.testCall({ ...req, args: { body: { list: [1, 2] } }, confirmWrite: true });
    expect(nested).toMatchObject({ ok: false });
    expect(nested.message).toContain('names and plain values only');
    expect(api.received).toHaveLength(1);
  });
});
