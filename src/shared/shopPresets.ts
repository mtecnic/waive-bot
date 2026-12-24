import type { HttpApiConnector, HttpOperation, HttpParameter } from './connectors';
import { operationAccess } from './connectorTools';
import { HOME_ASSISTANT, homeAddress } from './homeAssistant';

/**
 * Ready-made connections: the shop systems whose actions the app already
 * knows, so that the owner gives an address and a key and nothing else. What
 * comes out is an ordinary web-service connection under the ordinary rules
 * (./connectors): the same allowed address, the same place for the key, the
 * same question before every change.
 *
 * Checked against the services' own documentation on 2026-12-24:
 * woocommerce.github.io/woocommerce-rest-api-docs (wc/v3),
 * docs.stripe.com (version 2026-12-16.endive) and shopify.dev (Admin API
 * 2026-10, each question also checked against the schema Shopify publishes).
 */

export type ShopPresetId = NonNullable<HttpApiConnector['preset']>;

/** One ready-made connection. The first three are shops, which gave the form its name. */
export interface ShopPreset {
  id: ShopPresetId;
  name: string;
  /** One line on the choice between connections. */
  about: string;
  /** Absent where every shop has an address of its own. */
  baseUrl?: string;
  auth: HttpApiConnector['auth'];
  /** How the owner gets a key, one step per line. */
  steps: readonly string[];
  /** The boxes for the key, in order. */
  keyLabels: { username?: string; secret: string };
  /** Said beside the choice to let bots ask for changes; absent where there are none. */
  changesNote?: string;
  /** What an address looks like, in the empty box. */
  addressHint?: string;
  /** What the box for the address is called. "Address of the shop" when absent. */
  addressLabel?: string;
  /** Said under that box. */
  addressNote?: string;
  /** What the owner calls the place this leads to, after "your". "shop" when absent. */
  place?: string;
  /** The words beside the box that lets bots change things. */
  changesLabel?: string;
  /** The rights the key needs, where the service says which it has: to look things up, and on top of that for changes. */
  scopes?: { read: readonly string[]; changes: readonly string[] };
  operations: readonly HttpOperation[];
}

const text = (name: string, description: string, over: Partial<HttpParameter> = {}): HttpParameter => ({ name, in: 'query', required: false, schema: { type: 'string', maxLength: 200 }, description, ...over });
const oneOf = (name: string, description: string, values: readonly string[], over: Partial<HttpParameter> = {}): HttpParameter => ({ name, in: 'query', required: false, schema: { type: 'string', enum: [...values] }, description, ...over });
const whole = (name: string, description: string, over: Partial<HttpParameter> = {}): HttpParameter => ({ name, in: 'query', required: false, schema: { type: 'integer', minimum: 0 }, description, ...over });
const id = (what: string): HttpParameter => ({ name: 'id', in: 'path', required: true, schema: { type: 'string', maxLength: 100 }, description: `The id of the ${what}` });

const read = (name: string, description: string, path: string, parameters: HttpParameter[], keep: string[]): HttpOperation => ({ name, description, method: 'GET', path, parameters, bodyEncoding: 'json', access: 'read', keep });

// ----- WooCommerce --------------------------------------------------------------------------------------

/** The states an owner sets by hand. Refunding is left out (it moves money), and so is the bin. */
const ORDER_STATES = ['pending', 'processing', 'on-hold', 'completed', 'cancelled'] as const;

const wooPages = [
  { ...whole('per_page', 'How many at most, up to 50. 10 if left out'), schema: { type: 'integer', minimum: 1, maximum: 50 } },
  { ...whole('page', 'The next ones: 2, 3 and so on'), schema: { type: 'integer', minimum: 1 } },
];
const wooPeriod = [text('after', 'Only what was placed from this day on, as 2026-03-14', { dateAs: 'date-time' }), text('before', 'Only what was placed before this day, as 2026-03-14', { dateAs: 'date-time' })];

// No network addresses, browser names, order keys or plug-in data of customers, and no street or phone in a list.
const ORDER = ['id', 'number', 'status', 'currency', 'date_created', 'date_paid', 'date_completed', 'total', 'total_tax', 'shipping_total', 'discount_total', 'payment_method_title', 'customer_id', 'customer_note', 'billing.first_name', 'billing.last_name', 'billing.company', 'billing.email', 'shipping.city', 'shipping.country', 'line_items.name', 'line_items.sku', 'line_items.quantity', 'line_items.total', 'refunds.total', 'refunds.reason'];
const ORDER_FULL = [...ORDER, 'billing.phone', 'billing.address_1', 'billing.address_2', 'billing.postcode', 'billing.city', 'billing.country', 'shipping.first_name', 'shipping.last_name', 'shipping.company', 'shipping.address_1', 'shipping.address_2', 'shipping.postcode', 'shipping.state', 'line_items.product_id', 'line_items.variation_id', 'shipping_lines.method_title', 'coupon_lines.code'];
const PRODUCT = ['id', 'name', 'type', 'status', 'sku', 'price', 'regular_price', 'sale_price', 'on_sale', 'manage_stock', 'stock_quantity', 'stock_status', 'total_sales', 'categories.name', 'permalink'];

const wooWrite = (name: string, description: string, method: 'POST' | 'PUT', path: string, parameters: HttpParameter[], keep: string[]): HttpOperation => ({ name, description, method, path, parameters, bodyEncoding: 'json', access: 'write', keep });

const WOOCOMMERCE: ShopPreset = {
  id: 'woocommerce',
  name: 'WooCommerce',
  about: 'Your own shop on WordPress: orders, products, stock, customers and sales figures.',
  auth: { type: 'basic' },
  steps: [
    'In WordPress, open WooCommerce, then Settings, Advanced, REST API, and choose "Add key".',
    'Give it a name such as "waivebot" and choose your own user.',
    'Under Permissions choose "Read". Choose "Read/Write" only if bots may also ask to change things.',
    'Press "Generate API key" and copy both keys here. WordPress shows the secret only once.',
  ],
  keyLabels: { username: 'Consumer key (starts with ck_)', secret: 'Consumer secret (starts with cs_)' },
  changesNote: 'Set an order\'s state, add a note to an order, and set the stock or price of a product. You are asked every time, with the exact change, unless you set that bot to Full auto. Refunds are never offered.',
  operations: [
    read('list_orders', 'List orders of the shop, newest first, with customer name, items and total. Amounts are in the order\'s own currency.', '/orders', [oneOf('status', 'Only orders in this state', ['any', ...ORDER_STATES, 'refunded', 'failed']), ...wooPeriod, text('search', 'Words to look for, such as a customer name'), whole('customer', 'Only orders of the customer with this id'), whole('product', 'Only orders with the product with this id'), ...wooPages], ORDER),
    read('get_order', 'Read one order in full: addresses, items, shipping and totals.', '/orders/{id}', [id('order')], ORDER_FULL),
    read('list_order_notes', 'Read the notes on one order. A note with customer_note true was sent to the customer.', '/orders/{id}/notes', [id('order')], ['id', 'author', 'date_created', 'note', 'customer_note']),
    read('list_products', 'List or find products with price and stock.', '/products', [text('search', 'Words in the name or description'), text('sku', 'Exactly this article number'), oneOf('stock_status', 'Only products with this stock state', ['instock', 'outofstock', 'onbackorder']), oneOf('status', 'Only products in this state', ['any', 'draft', 'pending', 'private', 'publish']), oneOf('orderby', 'What to sort by', ['date', 'title', 'price', 'popularity']), oneOf('order', 'Which way to sort', ['asc', 'desc']), ...wooPages], PRODUCT),
    read('get_product', 'Read one product: price, stock and its short description.', '/products/{id}', [id('product')], [...PRODUCT, 'short_description', 'low_stock_amount', 'weight', 'variations']),
    read('list_customers', 'Find customers with an account, by name or e-mail address. Guests are only on their orders.', '/customers', [text('search', 'Words in the name or address'), text('email', 'Exactly this e-mail address'), ...wooPages], ['id', 'date_created', 'first_name', 'last_name', 'email', 'billing.company', 'billing.city', 'billing.country', 'is_paying_customer']),
    read('sales_report', 'Sales figures for a period: gross and net sales, orders, items, tax and shipping, also per day.', '/reports/sales', [text('date_min', 'The first day, as 2026-03-01'), text('date_max', 'The last day, as 2026-03-31'), oneOf('period', 'Instead of two dates', ['week', 'month', 'last_month', 'year'])], ['total_sales', 'net_sales', 'average_sales', 'total_orders', 'total_items', 'total_tax', 'total_shipping', 'total_refunds', 'total_discount', 'totals_grouped_by', 'totals']),
    read('top_sellers', 'The products that sold most in a period, with how many.', '/reports/top_sellers', [text('date_min', 'The first day, as 2026-03-01'), text('date_max', 'The last day, as 2026-03-31'), oneOf('period', 'Instead of two dates', ['week', 'month', 'last_month', 'year'])], ['title', 'product_id', 'quantity']),
    wooWrite('set_order_status', 'Set the state of one order. The shop may send the customer an e-mail about it, for example when it becomes completed.', 'PUT', '/orders/{id}', [id('order'), oneOf('status', 'The new state', ORDER_STATES, { in: 'body', required: true })], ['id', 'number', 'status', 'total', 'currency']),
    wooWrite('add_order_note', 'Add a note to one order. With customer_note true the shop shows it to the customer and tells them; otherwise only the shop\'s own people see it.', 'POST', '/orders/{id}/notes', [id('order'), text('note', 'The note', { in: 'body', required: true, schema: { type: 'string', maxLength: 4000 } }), { name: 'customer_note', in: 'body', required: false, schema: { type: 'boolean' }, description: 'True to send it to the customer' }], ['id', 'note', 'customer_note']),
    wooWrite('set_product_stock', 'Set how many of one product are in stock. This is the new number, not a difference: read the product first.', 'PUT', '/products/{id}', [id('product'), whole('stock_quantity', 'The new number in stock', { in: 'body', required: true })], ['id', 'name', 'manage_stock', 'stock_quantity', 'stock_status']),
    wooWrite('set_product_price', 'Set the regular price of one product, as text in the shop\'s currency, such as "24.50".', 'PUT', '/products/{id}', [id('product'), text('regular_price', 'The new price, such as 24.50', { in: 'body', required: true, schema: { type: 'string', maxLength: 20 } })], ['id', 'name', 'price', 'regular_price', 'sale_price']),
  ],
};

// ----- Stripe -------------------------------------------------------------------------------------------

const stripeVersion: NonNullable<HttpOperation['fixed']> = [{ in: 'header', name: 'Stripe-Version', value: '2026-12-16.endive' }];
const stripePages = [
  { ...whole('limit', 'How many at most, up to 50. 10 if left out'), schema: { type: 'integer', minimum: 1, maximum: 50 } },
  text('starting_after', 'For the next ones: the id of the last one you were given, while has_more is true'),
];
const stripePeriod = [text('from', 'Only what was made from this day on, as 2026-03-14', { sendAs: 'created[gte]', dateAs: 'unix-seconds' }), text('before', 'Only what was made before this day, as 2026-03-14', { sendAs: 'created[lt]', dateAs: 'unix-seconds' })];
const stripeCustomer = text('customer', 'Only for the customer with this id (cus_...)');
const list = (fields: string[]): string[] => ['has_more', ...fields.map((field) => `data.${field}`)];
const stripe = (name: string, description: string, path: string, parameters: HttpParameter[], keep: string[]): HttpOperation => ({ ...read(name, description, path, parameters, keep), fixed: stripeVersion });

const INVOICE = ['id', 'number', 'status', 'currency', 'customer', 'customer_name', 'customer_email', 'created:time', 'due_date:time', 'total:money', 'amount_paid:money', 'amount_remaining:money', 'description'];

const STRIPE: ShopPreset = {
  id: 'stripe',
  name: 'Stripe',
  about: 'Payments, invoices, payouts and disputes. Reading only: bots cannot charge, refund or pay out.',
  baseUrl: 'https://api.stripe.com/v1',
  auth: { type: 'bearer' },
  steps: [
    'In the Stripe Dashboard, open the API keys page and choose "Create secret key".',
    'Choose custom permissions, not full access. Everything starts at "None".',
    'Set these to "Read" and nothing to "Write": Balance, Charges and Refunds, Customers, Invoices, Subscriptions, Payouts, Disputes. Leave out what bots need not see.',
    'Create the key and copy it here. It starts with rk_. Stripe shows it only once.',
  ],
  keyLabels: { secret: 'Restricted key (starts with rk_)' },
  operations: [
    stripe('balance', 'The balance of the account now: what can be paid out and what is still pending, per currency.', '/balance', [], ['livemode', 'available.amount:money', 'pending.amount:money']),
    stripe('list_payments', 'List payments, newest first, with state, customer and why one failed. Amounts are written out with their currency.', '/charges', [...stripePeriod, stripeCustomer, ...stripePages], list(['id', 'status', 'amount:money', 'amount_refunded:money', 'refunded', 'disputed', 'created:time', 'description', 'customer', 'billing_details.name', 'billing_details.email', 'failure_message', 'payment_intent'])),
    stripe('list_invoices', 'List invoices with what was paid and what is still open. An open invoice whose due date has passed is overdue.', '/invoices', [oneOf('status', 'Only invoices in this state', ['draft', 'open', 'paid', 'uncollectible', 'void']), ...stripePeriod, stripeCustomer, ...stripePages], list(INVOICE)),
    stripe('get_invoice', 'Read one invoice with its lines.', '/invoices/{id}', [id('invoice (in_...)')], [...INVOICE, 'subtotal:money', 'lines.data.description', 'lines.data.quantity', 'lines.data.amount:money']),
    stripe('list_customers', 'List customers, or find one by exact e-mail address.', '/customers', [text('email', 'Exactly this e-mail address, capitals included'), ...stripePeriod, ...stripePages], list(['id', 'name', 'email', 'created:time', 'delinquent', 'description', 'address.city', 'address.country'])),
    stripe('list_subscriptions', 'List subscriptions with price, state and when the current period ends.', '/subscriptions', [oneOf('status', 'Only subscriptions in this state. Without it, ended ones are left out', ['active', 'past_due', 'unpaid', 'canceled', 'trialing', 'paused', 'all']), stripeCustomer, ...stripePages], list(['id', 'status', 'customer', 'created:time', 'cancel_at_period_end', 'canceled_at:time', 'items.data.quantity', 'items.data.current_period_end:time', 'items.data.price.unit_amount:money', 'items.data.price.nickname', 'items.data.price.recurring.interval'])),
    stripe('list_payouts', 'List payouts to the bank account, with the day they arrive.', '/payouts', [...stripePeriod, oneOf('status', 'Only payouts in this state', ['pending', 'paid', 'failed', 'canceled']), ...stripePages], list(['id', 'status', 'amount:money', 'created:time', 'arrival_date:time', 'automatic', 'failure_message'])),
    stripe('list_disputes', 'List disputes (a customer asked the bank for the money back), with the reason and until when to answer.', '/disputes', [...stripePeriod, ...stripePages], list(['id', 'status', 'reason', 'amount:money', 'created:time', 'charge', 'evidence_details.due_by:time', 'evidence_details.has_evidence'])),
    stripe('list_refunds', 'List refunds that were made.', '/refunds', [...stripePeriod, ...stripePages], list(['id', 'status', 'amount:money', 'created:time', 'reason', 'charge', 'failure_reason'])),
  ],
};

// ----- Shopify ------------------------------------------------------------------------------------------

const variable = (name: string, description: string, over: Partial<HttpParameter> = {}): HttpParameter => ({ name, in: 'body', required: false, schema: { type: 'string', maxLength: 500 }, description, ...over });
const gid = (name: string, kind: 'Order' | 'Product' | 'ProductVariant' | 'Location'): HttpParameter => variable(name, `The id as an earlier answer gave it, such as gid://shopify/${kind}/123`, { required: true, startsWith: `gid://shopify/${kind}/` });
const number = (name: string, description: string, required = false): HttpParameter => variable(name, description, { required, schema: { type: 'integer' } });
const shopifyPages = (most: number): HttpParameter[] => [
  variable('limit', `How many at most, up to ${most}. 10 if left out`, { schema: { type: 'integer', minimum: 1, maximum: most } }),
  variable('after', 'For the next ones: the "after" an earlier answer gave'),
];
const shopify = (name: string, description: string, parameters: HttpParameter[], graphql: string): HttpOperation => ({
  name,
  description,
  method: 'POST',
  path: '/graphql.json',
  parameters,
  bodyEncoding: 'json',
  access: graphql.startsWith('query') ? 'read' : 'write',
  graphql,
});

// Named field by field, so an answer holds nothing else: no network address of a customer, no tokens, no street in a list.
const MONEY = '{ shopMoney { amount currencyCode } }';
const SHOPIFY_ORDER = `id name createdAt cancelledAt displayFinancialStatus displayFulfillmentStatus currentTotalPriceSet ${MONEY} email customer { displayName } note tags`;
const SHOPIFY_VARIANT = 'id title sku price compareAtPrice inventoryQuantity';
const ORDER_SEARCH = 'Shopify search words, joined by a space: financial_status:paid, fulfillment_status:unfulfilled, status:open, created_at:>=2026-03-14, name:1001, email:ada@example.com, sku:ABC, tag:gift. Left out: all';

const SHOPIFY: ShopPreset = {
  id: 'shopify',
  name: 'Shopify',
  about: 'Your Shopify shop: orders, products, stock and customers.',
  auth: { type: 'client-credentials', tokenPath: '/admin/oauth/access_token', header: 'X-Shopify-Access-Token' },
  steps: [
    'Open dev.shopify.com/dashboard with the account your shop belongs to. Under Apps choose "Create app", then "Start from Dev Dashboard", and name it, for example "waivebot".',
    'On the Versions page enter these under Scopes: read_orders, read_products, read_inventory, read_locations, read_customers. Only if bots may also ask to change things, add write_orders, write_products and write_inventory. Then press "Release".',
    'Under Settings, Access requests, find "Protected customer data access" and ask for name, e-mail, phone and address. Without it bots do not see who ordered.',
    'Press "Install app" and choose your shop.',
    'Under Settings copy the Client ID and the Client secret here.',
  ],
  keyLabels: { username: 'Client ID', secret: 'Client secret' },
  addressHint: 'my-shop.myshopify.com',
  changesNote: 'Write the note of an order, add tags to it, change a price, and add to or take from the stock. You are asked every time, with the exact change, unless you set that bot to Full auto. Refunds, cancelling and shipping are not offered.',
  scopes: { read: ['read_orders', 'read_products', 'read_inventory', 'read_locations', 'read_customers'], changes: ['write_orders', 'write_products', 'write_inventory'] },
  operations: [
    shopify('shop', 'The name, currency and time zone of the shop.', [], 'query Shop { shop { name currencyCode ianaTimezone myshopifyDomain } }'),
    shopify(
      'list_orders',
      'List or find orders, newest first, with customer, items and total. Shopify gives only the orders of the last 60 days, unless the shop asked it for more.',
      [variable('search', ORDER_SEARCH), ...shopifyPages(50)],
      `query Orders($search: String, $limit: Int = 10, $after: String) { orders(first: $limit, after: $after, query: $search, sortKey: CREATED_AT, reverse: true) { nodes { ${SHOPIFY_ORDER} lineItems(first: 10) { nodes { title variantTitle sku quantity } } } pageInfo { hasNextPage endCursor } } }`,
    ),
    shopify(
      'get_order',
      'Read one order in full: address, items, shipping, tax and tracking numbers.',
      [gid('id', 'Order')],
      `query Order($id: ID!) { order(id: $id) { ${SHOPIFY_ORDER} phone displayAddress { name company address1 address2 zip city provinceCode countryCodeV2 } currentSubtotalPriceSet ${MONEY} currentShippingPriceSet ${MONEY} currentTotalTaxSet ${MONEY} currentTotalDiscountsSet ${MONEY} lineItems(first: 50) { nodes { title variantTitle sku quantity unfulfilledQuantity discountedTotalSet ${MONEY} variant { id } } } fulfillments(first: 10) { status createdAt trackingInfo { company number } } } }`,
    ),
    shopify('count_orders', 'Count the orders that fit a search, up to 10,000. Orders older than 60 days are not counted, unless the shop asked Shopify for more.', [variable('search', ORDER_SEARCH)], 'query OrderCount($search: String) { ordersCount(query: $search) { count precision } }'),
    shopify(
      'list_products',
      'List or find products with their price range and total stock.',
      [variable('search', 'Shopify search words, joined by a space: words of the title, status:active, vendor:Acme, tag:sale, sku:ABC, inventory_total:<5. Left out: all'), ...shopifyPages(50)],
      'query Products($search: String, $limit: Int = 10, $after: String) { products(first: $limit, after: $after, query: $search) { nodes { id title status vendor productType totalInventory tracksInventory priceRangeV2 { minVariantPrice { amount currencyCode } maxVariantPrice { amount currencyCode } } onlineStoreUrl } pageInfo { hasNextPage endCursor } } }',
    ),
    shopify(
      'get_product',
      'Read one product with its description and its variants: article number, price and stock of each.',
      [gid('id', 'Product')],
      `query Product($id: ID!) { product(id: $id) { id title status vendor productType description tags totalInventory onlineStoreUrl variants(first: 50) { nodes { ${SHOPIFY_VARIANT} } } } }`,
    ),
    shopify(
      'list_stock',
      'List or find single articles (variants) with price and stock, for example those that run low.',
      [variable('search', 'Shopify search words, joined by a space: inventory_quantity:<5, sku:ABC, product_status:active, vendor:Acme. Left out: all'), ...shopifyPages(50)],
      `query Stock($search: String, $limit: Int = 10, $after: String) { productVariants(first: $limit, after: $after, query: $search) { nodes { ${SHOPIFY_VARIANT} product { id title } } pageInfo { hasNextPage endCursor } } }`,
    ),
    shopify(
      'stock_by_location',
      'Read how many of one article are available at each location, with the ids needed to change it.',
      [gid('id', 'ProductVariant')],
      'query StockByLocation($id: ID!) { productVariant(id: $id) { id title sku product { id title } inventoryItem { tracked inventoryLevels(first: 20) { nodes { location { id name } quantities(names: ["available"]) { name quantity } } } } } }',
    ),
    shopify(
      'list_customers',
      'List or find customers, with how many orders they placed and what they spent.',
      [variable('search', 'Shopify search words, joined by a space: a name, email:ada@example.com, orders_count:>3, country:Netherlands, tag:vip. Left out: all'), ...shopifyPages(50)],
      'query Customers($search: String, $limit: Int = 10, $after: String) { customers(first: $limit, after: $after, query: $search) { nodes { id displayName defaultEmailAddress { emailAddress } numberOfOrders amountSpent { amount currencyCode } createdAt tags defaultAddress { city countryCodeV2 } } pageInfo { hasNextPage endCursor } } }',
    ),
    shopify('set_order_note', 'Write the note of one order. It replaces the note that is there: read the order first and keep what must stay. Customers do not see it.', [gid('id', 'Order'), variable('note', 'The whole new note', { required: true, schema: { type: 'string', maxLength: 2000 } })], 'mutation SetOrderNote($id: ID!, $note: String!) { orderUpdate(input: { id: $id, note: $note }) { order { id name note } userErrors { field message } } }'),
    shopify('add_order_tags', 'Add tags to one order. Tags it already has stay.', [gid('id', 'Order'), variable('tags', 'The tags to add', { required: true, schema: { type: 'array', items: { type: 'string', maxLength: 40 }, maxItems: 10 } })], 'mutation AddOrderTags($id: ID!, $tags: [String!]!) { tagsAdd(id: $id, tags: $tags) { node { id ... on Order { name tags } } userErrors { field message } } }'),
    shopify(
      'set_price',
      'Set the price of one article (variant), in the shop\'s currency, such as "24.50".',
      [gid('product_id', 'Product'), gid('variant_id', 'ProductVariant'), variable('price', 'The new price, such as 24.50', { required: true, schema: { type: 'string', maxLength: 20 } })],
      'mutation SetPrice($product_id: ID!, $variant_id: ID!, $price: Money!) { productVariantsBulkUpdate(productId: $product_id, variants: [{ id: $variant_id, price: $price }]) { productVariants { id title sku price } userErrors { field message } } }',
    ),
    shopify(
      'adjust_stock',
      'Add to or take from the available stock of one article at one location. Read stock_by_location first. It is only done if the stock is still the number you read, so a sale in between is not overwritten.',
      [gid('product_id', 'Product'), gid('variant_id', 'ProductVariant'), gid('location_id', 'Location'), number('change', 'How many to add (5) or take away (-2)', true), number('available_now', 'The available number stock_by_location just gave', true)],
      'mutation AdjustStock($product_id: ID!, $variant_id: ID!, $location_id: ID!, $change: Int!, $available_now: Int!) { productVariantsBulkUpdate(productId: $product_id, variants: [{ id: $variant_id, quantityAdjustments: [{ locationId: $location_id, adjustment: $change, changeFromQuantity: $available_now }] }]) { productVariants { id title sku inventoryQuantity } userErrors { field message } } }',
    ),
  ],
};

export const SHOP_PRESETS: readonly ShopPreset[] = [WOOCOMMERCE, SHOPIFY, STRIPE, HOME_ASSISTANT];

export function shopPreset(preset: ShopPresetId): ShopPreset {
  const found = SHOP_PRESETS.find((entry) => entry.id === preset);
  if (found === undefined) throw new Error(`No ready-made connection "${preset}".`);
  return found;
}

/** The actions of a ready-made connection: those that only read, and with the owner's tick those that ask to change something. */
export function presetOperations(preset: ShopPreset, changes: boolean): HttpOperation[] {
  return preset.operations.filter((operation) => changes || operationAccess(operation) === 'read').map((operation) => structuredClone(operation));
}

/** `allowedHosts` where the address has to be on the connection's list to be reached: one inside the owner's own network. */
export type AddressCheck = { ok: true; baseUrl: string; allowedHosts?: string[] } | { ok: false; message: string };

/** Shopify answers under the shop's own name at myshopify.com only, whatever address customers use. */
function shopifyAddress(typed: string): AddressCheck {
  const bare = typed.toLowerCase().replace(/^https?:\/\//, '');
  const name = /^admin\.shopify\.com\/store\/([a-z0-9][a-z0-9-]*)(\/.*)?$/.exec(bare)?.[1] ?? /^([a-z0-9][a-z0-9-]*)(\.myshopify\.com)?(\/.*)?$/.exec(bare)?.[1];
  if (name === undefined || name.length > 60) return { ok: false, message: 'Enter the shop\'s address at Shopify itself, such as my-shop.myshopify.com. It is under Settings, Domains in your Shopify admin; the address your customers use does not work here.' };
  return { ok: true, baseUrl: `https://${name}.myshopify.com/admin/api/2026-10` };
}

/** The address of the shop's interface from what the owner typed: the shop's own address, with or without https:// and a folder. */
export function shopAddress(preset: ShopPreset, typed: string): AddressCheck {
  if (preset.baseUrl !== undefined) return { ok: true, baseUrl: preset.baseUrl };
  const trimmed = typed.trim();
  if (preset.id === 'shopify') return shopifyAddress(trimmed);
  if (preset.id === 'home-assistant') return homeAddress(trimmed);
  if (trimmed === '') return { ok: false, message: 'Enter the address of your shop, such as https://shop.example.com.' };
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
  } catch {
    return { ok: false, message: 'That address could not be read. Enter it as it stands in your browser, such as https://shop.example.com.' };
  }
  if (url.protocol === 'http:') return { ok: false, message: 'The address must start with https://. Over http:// your key would travel where others can read it.' };
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || !url.hostname.includes('.')) return { ok: false, message: 'Enter the address of your shop as it stands in your browser, such as https://shop.example.com.' };
  // WordPress's own pages may have been copied: the shop is the part before them. A folder is kept, because a shop can live in one.
  const folder = url.pathname.replace(/\/(wp-json|wp-admin|wp-login\.php)(\/.*)?$/i, '').replace(/\/+$/, '');
  return { ok: true, baseUrl: `${url.origin}${folder}/wp-json/wc/v3` };
}

/** The shop's address as the owner knows it, from the saved one. */
export const shopAddressShown = (baseUrl: string): string => baseUrl.replace(/\/(wp-json\/wc\/v\d+|admin\/api\/\d{4}-\d{2}|api)$/, '');

/**
 * What is wrong with a key as typed, or null. A Stripe key that can do
 * everything is turned away here: with it a mistake could move money, and
 * reading needs no such key.
 */
export function keyProblem(preset: ShopPreset, key: { username: string; secret: string }): string | null {
  const secret = key.secret.trim();
  if (preset.id === 'stripe') {
    if (/^sk_live_/.test(secret)) return 'This key can do everything in your Stripe account, payouts included. Make one with custom permissions that only reads (it starts with rk_), as described above.';
    if (/^pk_/.test(secret)) return 'This is the publishable key, which cannot read anything. Make a key as described above; it starts with rk_.';
    // sk_test_ belongs to a sandbox, where there is no real money.
    return /^(rk_(live|test)|sk_test)_[A-Za-z0-9_]+$/.test(secret) ? null : 'That does not look like a Stripe key. It starts with rk_live_ or rk_test_.';
  }
  if (preset.id === 'shopify') {
    if (/^shp(at|ca|pa)_/.test(secret)) return 'This is an access token of an older kind of app. This connection needs the Client ID and the Client secret of an app made as described above.';
    if (/^shpss_/.test(key.username.trim())) return 'The Client secret stands in the box for the Client ID.';
    if (/^\d+$/.test(key.username.trim())) return 'That is the number of the app, from the address of its page. The Client ID is on the app\'s Settings page, beside the Client secret.';
    return /^[A-Za-z0-9]{10,100}$/.test(key.username.trim()) && /^[A-Za-z0-9_-]{10,200}$/.test(secret) ? null : 'Those do not look like the Client ID and Client secret of a Shopify app.';
  }
  if (preset.id === 'home-assistant') return /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(secret) ? null : 'That does not look like a long-lived access token of Home Assistant. It is a long line that starts with eyJ; copy it whole.';
  if (/^cs_/.test(key.username.trim()) && /^ck_/.test(secret)) return 'The two keys are the wrong way round.';
  return /^ck_[A-Za-z0-9]+$/.test(key.username.trim()) && /^cs_[A-Za-z0-9]+$/.test(secret) ? null : 'Those do not look like WooCommerce keys. The first starts with ck_ and the second with cs_.';
}

/** The connection to save. */
export function presetConnector(preset: ShopPreset, choice: { id: string; name: string; baseUrl: string; allowedHosts?: readonly string[]; changes: boolean }): HttpApiConnector {
  return { kind: 'http-api', id: choice.id, name: choice.name, enabled: true, baseUrl: choice.baseUrl, allowedHosts: [...(choice.allowedHosts ?? [])], auth: preset.auth, operations: presetOperations(preset, choice.changes), preset: preset.id };
}

/** Whether bots may ask for changes through a saved connection. */
export function presetAllowsChanges(preset: ShopPreset, operations: readonly Pick<HttpOperation, 'name'>[]): boolean {
  const writes = new Set(preset.operations.filter((operation) => operationAccess(operation) === 'write').map((operation) => operation.name));
  return operations.some((operation) => writes.has(operation.name));
}

/** A saved connection's actions after the owner ticked or unticked "may ask to change things". Everything else about them stays as the owner has it. */
export function withChanges(preset: ShopPreset, saved: readonly HttpOperation[], changes: boolean): HttpOperation[] {
  const writes = presetOperations(preset, true).filter((operation) => operationAccess(operation) === 'write');
  if (!changes) return saved.filter((operation) => !writes.some((write) => write.name === operation.name));
  return [...saved, ...writes.filter((write) => !saved.some((operation) => operation.name === write.name))];
}

/** The rights the key was not given that this connection needs. A right to change something includes looking at it. */
export function missingScopes(preset: ShopPreset, operations: readonly Pick<HttpOperation, 'name'>[], granted: readonly string[]): string[] {
  if (preset.scopes === undefined) return [];
  const wanted = [...preset.scopes.read, ...(presetAllowsChanges(preset, operations) ? preset.scopes.changes : [])];
  return wanted.filter((scope) => !granted.includes(scope) && !granted.includes(scope.replace(/^read_/, 'write_')));
}
