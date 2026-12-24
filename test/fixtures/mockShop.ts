import { createServer } from 'node:http';
import type { IncomingHttpHeaders, Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A stand-in for a WooCommerce shop and for Stripe on this computer. The
 * answers have the shape the two services document (wc/v3 and version
 * 2026-12-16.endive), with the parts a bot must not be shown left in.
 */

/** Things in the answers that must never reach a bot. */
export const PRIVATE_IN_ORDER = ['203.0.113.77', 'Mozilla/5.0 (customer)', 'wc_order_key_abc', 'plugin-token-xyz'] as const;

export interface ShopRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: IncomingHttpHeaders;
  body: string;
}

export interface MockShop {
  origin: string;
  requests: ShopRequest[];
  /** When set, every address answers with this web page and "200 OK", as a shop does at a wrong address. */
  page?: string;
  close(): Promise<void>;
}

const order = (id: number, status: string): Record<string, unknown> => ({
  id,
  number: String(id),
  status,
  currency: 'EUR',
  order_key: 'wc_order_key_abc',
  date_created: '2026-03-14T09:30:00',
  date_paid: '2026-03-14T09:31:00',
  date_completed: null,
  total: '59.00',
  total_tax: '10.24',
  shipping_total: '4.95',
  discount_total: '0.00',
  payment_method_title: 'Card',
  customer_id: 12,
  customer_ip_address: '203.0.113.77',
  customer_user_agent: 'Mozilla/5.0 (customer)',
  customer_note: 'Please ring twice',
  billing: { first_name: 'Ada', last_name: 'Miller', company: '', address_1: '1 Mill Lane', address_2: '', city: 'Haarlem', postcode: '2011', country: 'NL', email: 'ada@example.com', phone: '555 0100' },
  shipping: { first_name: 'Ada', last_name: 'Miller', address_1: '1 Mill Lane', city: 'Haarlem', postcode: '2011', country: 'NL' },
  meta_data: [{ id: 1, key: '_gateway', value: 'plugin-token-xyz' }],
  line_items: [{ id: 5, name: 'Oak stool', product_id: 93, variation_id: 0, quantity: 1, sku: 'OAK-1', total: '54.05', meta_data: [] }],
  refunds: [],
  _links: { self: [{ href: 'https://shop.example/wp-json/wc/v3/orders/1' }] },
});

const charge = (id: string, amount: number, currency: string): Record<string, unknown> => ({
  id,
  object: 'charge',
  amount,
  amount_refunded: 0,
  currency,
  status: 'succeeded',
  refunded: false,
  disputed: false,
  created: 1_773_480_600,
  description: null,
  customer: 'cus_1',
  billing_details: { name: 'Ada Miller', email: 'ada@example.com', phone: null, address: { line1: '1 Mill Lane' } },
  payment_method_details: { card: { last4: '4242', fingerprint: 'card-fingerprint' } },
  failure_message: null,
  payment_intent: 'pi_1',
});

export async function startMockShop(expect: { basic?: string; bearer?: string }): Promise<MockShop> {
  const requests: ShopRequest[] = [];
  const shop: MockShop = { origin: '', requests, close: () => new Promise((resolve) => (server.closeAllConnections(), server.close(() => resolve()))) };
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://shop');
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
    req.on('end', () => {
      requests.push({ method: req.method ?? '', path: url.pathname, query: url.searchParams, headers: req.headers, body });
      const json = (status: number, value: unknown): void => void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
      if (shop.page !== undefined) return void res.writeHead(200, { 'content-type': 'text/html' }).end(shop.page);
      const auth = req.headers.authorization;
      if (url.pathname.startsWith('/wp-json/wc/v3/')) {
        if (auth !== `Basic ${Buffer.from(expect.basic ?? '').toString('base64')}`) return json(401, { code: 'woocommerce_rest_cannot_view', message: 'Sorry, you cannot list resources.', data: { status: 401 } });
        const path = url.pathname.slice('/wp-json/wc/v3'.length);
        if (req.method === 'GET' && path === '/orders') return json(200, url.searchParams.get('search') === 'nobody' ? [] : [order(727, url.searchParams.get('status') ?? 'processing'), order(726, 'completed')]);
        if (req.method === 'GET' && /^\/orders\/\d+$/.test(path)) return json(200, order(Number(path.split('/')[2]), 'processing'));
        if (req.method === 'PUT' && /^\/orders\/\d+$/.test(path)) return json(200, order(Number(path.split('/')[2]), (JSON.parse(body) as { status: string }).status));
        return json(404, { code: 'rest_no_route', message: 'No route was found matching the URL and request method.', data: { status: 404 } });
      }
      if (url.pathname.startsWith('/v1/')) {
        if (auth !== `Bearer ${expect.bearer ?? ''}`) return json(401, { error: { message: 'Invalid API Key provided', type: 'invalid_request_error' } });
        if (url.pathname === '/v1/balance') return json(200, { object: 'balance', livemode: false, available: [{ amount: 123_456, currency: 'eur', source_types: { card: 123_456 } }], pending: [{ amount: 500, currency: 'jpy' }] });
        if (url.pathname === '/v1/charges') return json(200, { object: 'list', url: '/v1/charges', has_more: true, data: [charge('ch_1', 2500, 'eur'), charge('ch_2', 500, 'jpy')] });
        return json(200, { object: 'list', has_more: false, data: [] });
      }
      return json(404, {});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  shop.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return shop;
}
