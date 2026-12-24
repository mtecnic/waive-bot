import type { HttpApiConnector, HttpOperation, HttpParameter } from './connectors';
import { operationAccess } from './connectorTools';

/**
 * Ready-made connections: the shop systems whose actions the app already
 * knows, so that the owner gives an address and a key and nothing else. What
 * comes out is an ordinary web-service connection under the ordinary rules
 * (./connectors): the same allowed address, the same place for the key, the
 * same question before every change.
 *
 * Checked against the services' own documentation on 2026-12-24:
 * woocommerce.github.io/woocommerce-rest-api-docs (wc/v3) and
 * docs.stripe.com (version 2026-12-16.endive).
 */

export type ShopPresetId = NonNullable<HttpApiConnector['preset']>;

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

export const SHOP_PRESETS: readonly ShopPreset[] = [WOOCOMMERCE, STRIPE];

export function shopPreset(preset: ShopPresetId): ShopPreset {
  const found = SHOP_PRESETS.find((entry) => entry.id === preset);
  if (found === undefined) throw new Error(`No ready-made connection "${preset}".`);
  return found;
}

/** The actions of a ready-made connection: those that only read, and with the owner's tick those that ask to change something. */
export function presetOperations(preset: ShopPreset, changes: boolean): HttpOperation[] {
  return preset.operations.filter((operation) => changes || operationAccess(operation) === 'read').map((operation) => structuredClone(operation));
}

export type AddressCheck = { ok: true; baseUrl: string } | { ok: false; message: string };

/** The address of the shop's interface from what the owner typed: the shop's own address, with or without https:// and a folder. */
export function shopAddress(preset: ShopPreset, typed: string): AddressCheck {
  if (preset.baseUrl !== undefined) return { ok: true, baseUrl: preset.baseUrl };
  const trimmed = typed.trim();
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
export const shopAddressShown = (baseUrl: string): string => baseUrl.replace(/\/wp-json\/wc\/v\d+$/, '');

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
  if (/^cs_/.test(key.username.trim()) && /^ck_/.test(secret)) return 'The two keys are the wrong way round.';
  return /^ck_[A-Za-z0-9]+$/.test(key.username.trim()) && /^cs_[A-Za-z0-9]+$/.test(secret) ? null : 'Those do not look like WooCommerce keys. The first starts with ck_ and the second with cs_.';
}

/** The connection to save. */
export function presetConnector(preset: ShopPreset, choice: { id: string; name: string; baseUrl: string; changes: boolean }): HttpApiConnector {
  return { kind: 'http-api', id: choice.id, name: choice.name, enabled: true, baseUrl: choice.baseUrl, allowedHosts: [], auth: preset.auth, operations: presetOperations(preset, choice.changes), preset: preset.id };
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
