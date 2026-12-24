import { createServer } from 'node:http';
import type { IncomingHttpHeaders, Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A stand-in for a WooCommerce shop, Shopify and Stripe on this computer. The
 * answers have the shape the services document (wc/v3, Admin API 2026-10 and
 * version 2026-12-16.endive), with the parts a bot must not be shown left in.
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
  /** Shopify: the rights the shop granted, as its token address names them. */
  scopes: string;
  /** Shopify: tokens handed out so far; only the newest is accepted. */
  tokens: string[];
  /** Shopify: when set, the token address refuses with this documented error. */
  tokenError?: string;
  /** Shopify: when set, the next question gets this answer, as "200 OK". */
  nextAnswer?: unknown;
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

const money = (amount: string): Record<string, unknown> => ({ shopMoney: { amount, currencyCode: 'EUR' } });

/** What Shopify answers to the questions of the ready-made connection, by the name each question has. Only what was asked for is in an answer. */
function shopifyData(name: string, variables: Record<string, unknown>): Record<string, unknown> {
  const orderOf = (id: string): Record<string, unknown> => ({ id, name: '#1001', createdAt: '2026-03-14T09:30:00Z', cancelledAt: null, displayFinancialStatus: 'PAID', displayFulfillmentStatus: 'UNFULFILLED', currentTotalPriceSet: money('59.00'), email: 'ada@example.com', customer: { displayName: 'Ada Miller' }, note: null, tags: [], lineItems: { nodes: [{ title: 'Oak stool', variantTitle: null, sku: 'OAK-1', quantity: 1 }] } });
  switch (name) {
    case 'Shop':
      return { shop: { name: 'Mill Lane', currencyCode: 'EUR', ianaTimezone: 'Europe/Amsterdam', myshopifyDomain: 'mill-lane.myshopify.com' } };
    case 'Orders':
      return { orders: { nodes: variables['search'] === 'name:none' ? [] : [orderOf('gid://shopify/Order/1')], pageInfo: { hasNextPage: variables['search'] !== 'name:none', endCursor: 'cursor-1' } } };
    case 'Order':
      return { order: variables['id'] === 'gid://shopify/Order/1' ? orderOf('gid://shopify/Order/1') : null };
    case 'SetOrderNote':
      return { orderUpdate: { order: { id: variables['id'], name: '#1001', note: variables['note'] }, userErrors: [] } };
    case 'AdjustStock':
      return variables['available_now'] === 5
        ? { productVariantsBulkUpdate: { productVariants: [{ id: variables['variant_id'], title: 'Default', sku: 'OAK-1', inventoryQuantity: 5 + Number(variables['change']) }], userErrors: [] } }
        : { productVariantsBulkUpdate: { productVariants: null, userErrors: [{ field: ['variants', '0', 'quantityAdjustments'], message: 'The available quantity is no longer the one expected.' }] } };
    default:
      return {};
  }
}

export async function startMockShop(expect: { basic?: string; bearer?: string; client?: { id: string; secret: string } }): Promise<MockShop> {
  const requests: ShopRequest[] = [];
  const shop: MockShop = { origin: '', requests, scopes: 'read_orders,read_products,read_inventory,read_locations,read_customers', tokens: [], close: () => new Promise((resolve) => (server.closeAllConnections(), server.close(() => resolve()))) };
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://shop');
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
    req.on('end', () => {
      requests.push({ method: req.method ?? '', path: url.pathname, query: url.searchParams, headers: req.headers, body });
      const json = (status: number, value: unknown): void => void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
      if (shop.page !== undefined) return void res.writeHead(200, { 'content-type': 'text/html' }).end(shop.page);
      if (url.pathname === '/admin/oauth/access_token') {
        const form = new URLSearchParams(body);
        // Shopify answers a refusal with a page and not with data.
        const refuse = (error: string): void => void res.writeHead(400, { 'content-type': 'text/html' }).end(`<html><body>Oauth error ${error}: not possible.</body></html>`);
        if (shop.tokenError !== undefined) return refuse(shop.tokenError);
        if (form.get('grant_type') !== 'client_credentials' || form.get('client_id') !== expect.client?.id) return refuse('application_cannot_be_found');
        if (form.get('client_secret') !== expect.client?.secret) return json(401, { error: 'invalid_client' });
        const token = ['shpat', `made${shop.tokens.length + 1}`].join('_');
        shop.tokens.push(token);
        return json(200, { access_token: token, scope: shop.scopes, expires_in: 86_399 });
      }
      if (url.pathname === '/admin/api/2026-10/graphql.json') {
        if (req.headers['x-shopify-access-token'] !== shop.tokens.at(-1)) return json(401, { errors: '[API] Invalid API key or access token (unrecognized login or wrong password)' });
        const asked = JSON.parse(body) as { query: string; variables: Record<string, unknown> };
        const answer = shop.nextAnswer ?? { data: shopifyData(/^(?:query|mutation) (\w+)/.exec(asked.query)?.[1] ?? '', asked.variables), extensions: { cost: { requestedQueryCost: 12, throttleStatus: { currentlyAvailable: 1988 } } } };
        delete shop.nextAnswer;
        return json(200, answer);
      }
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
