// HTTP + real isolated MongoDB. Never load .env or contact payment/storage providers.
import assert from 'node:assert/strict';
import { before, beforeEach, after, test, type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import path from 'node:path';
import dotenv from 'dotenv';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Cashfree, type CreateOrderRequest } from 'cashfree-pg';
import { cloudinary } from '../config/cloudinary.js';
import Order from '../models/Order.js';
import Book from '../models/Book.js';
import User from '../models/User.js';
import Cart from '../models/Cart.js';
import RateLimit from '../models/RateLimit.js';
import GuestCheckoutSession from '../models/GuestCheckoutSession.js';
import { guestTestEnv } from '../test/guestFixtures.js';
import { decryptGuestSecret, hashGuestToken } from '../services/guestCrypto.js';
import { applyGuestMigration } from '../migrations/guestOrders.js';
import { guestCreateInput, cashfreeGuestPhone } from '../services/guestCheckoutInput.js';
import { rateStore } from '../middleware/rateLimit.js';

dotenv.config = () => ({ parsed: {} });
const client = 'https://store.example.test';
process.env.CLIENT_URL = client;
const app = (require('../index.js') as typeof import('../index.js')).default;
let memory: MongoMemoryServer, server: Server, base: string, bookId: string;
let calls: CreateOrderRequest[], provider: Map<string, Record<string, unknown>>;
const customer = { name: '  Synthetic   Reader  ', email: 'Reader+Tag@Example.test ', phone: '(98765) 43210' };
const body = () => ({ bookId, customer, expectedAmountInPaise: 14900 });
before(async () => {
  memory = await MongoMemoryServer.create({ binary: { version: '7.0.24',
    systemBinary: path.resolve(__dirname, '../../../.local-tools/mongodb/mongod-x64-win32-7.0.24.exe') },
    instance: { ip: '127.0.0.1', dbName: 'test_guest_checkout_api' } });
  await mongoose.connect(memory.getUri('test_guest_checkout_api'), { autoIndex: false, autoCreate: false });
  server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string'); base = `http://127.0.0.1:${address.port}/api/guest-checkout`;
});
beforeEach(async context => {
  const t = context as TestContext;
  Object.assign(process.env, guestTestEnv, { NODE_ENV: 'test', CLIENT_URL: client, GUEST_CHECKOUT_ENABLED: 'true',
    CASHFREE_ENV: 'sandbox', CASHFREE_APP_ID: 'synthetic', CASHFREE_SECRET_KEY: 'synthetic' });
  cloudinary.config({ cloud_name: 'guest-test' });
  assert.equal(mongoose.connection.name, 'test_guest_checkout_api');
  await mongoose.connection.db!.dropDatabase();
  await applyGuestMigration(mongoose.connection.db!);
  await RateLimit.createIndexes();
  const book = await Book.create({ title: 'Synthetic book', slug: 'synthetic', authors: ['Writer'], description: 'Synthetic',
    priceInPaise: 14900, language: new Types.ObjectId(), pdfUrl: 'https://res.cloudinary.com/guest-test/raw/private/v1/ebook-store/pdfs/synthetic.pdf' });
  bookId = String(book._id); calls = []; provider = new Map();
  t.mock.method(Cashfree.prototype, 'PGCreateOrder', async (params: CreateOrderRequest, _request: unknown, key: string) => {
    calls.push(params);
    const local = await Order.findOne({ cashfreeOrderId: params.order_id });
    assert.ok(local, 'local order must exist before provider I/O');
    assert.equal(key, params.order_id!.slice(6));
    const data = { order_id: params.order_id, order_amount: params.order_amount, order_currency: params.order_currency,
      order_status: 'ACTIVE', payment_session_id: `session_${params.order_id}` };
    provider.set(params.order_id!, data); return { data };
  });
  t.mock.method(Cashfree.prototype, 'PGFetchOrder', async (id: string) => {
    if (!provider.has(id)) throw { response: { status: 404 } };
    return { data: provider.get(id) };
  });
});
after(async () => {
  if (server) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  await mongoose.disconnect(); await memory?.stop();
});
async function request(route: string, input?: unknown, token?: string, key?: string, headers: Record<string, string> = {}) {
  const response = await fetch(base + route, { method: input === undefined ? 'GET' : 'POST',
    headers: { Origin: client, 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(key ? { 'Idempotency-Key': key } : {}), ...headers },
    body: input === undefined ? undefined : JSON.stringify(input) });
  return { status: response.status, headers: response.headers, body: await response.json() as any };
}
async function session() {
  const result = await request('/sessions', {}); assert.equal(result.status, 201);
  return result.body.data.token as string;
}
async function checkout(token: string, key: string = randomUUID(), input: unknown = body()) { return request('/orders', input, token, key); }

test('anonymous session and order: encrypted canonical contact, exact amount and private response', async () => {
  const token = await session();
  const storedSession = await GuestCheckoutSession.findOne().select('+tokenHash');
  assert.equal(storedSession!.tokenHash, hashGuestToken(token));
  assert.ok(storedSession!.expiresAt.getTime() - Date.now() <= 86400000);
  assert.ok(!JSON.stringify(storedSession).includes(token));
  const result = await checkout(token);
  assert.equal(result.status, 201); assert.equal(result.body.data.amountInPaise, 14900);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.equal(result.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(result.headers.get('access-control-allow-origin'), client);
  const order = await Order.findById(result.body.data.orderId).select('+guestCustomer');
  assert.equal(order!.purchaseType, 'guest'); assert.equal(order!.user, undefined);
  assert.equal(order!.items.length, 1); assert.equal(order!.items[0].quantity, 1);
  assert.deepEqual(decryptGuestSecret(order!.guestCustomer!, 'order-contact', String(order!._id)),
    { name: 'Synthetic Reader', email: 'reader+tag@example.test', phone: '+919876543210' });
  assert.equal(calls[0].order_amount, 149);
  assert.equal(calls[0].customer_details!.customer_phone, '9876543210');
  assert.match(calls[0].customer_details!.customer_id, /^guest[a-f0-9]{24}$/);
  assert.equal(calls[0].order_meta!.return_url, `${client}/guest/checkout/return?orderId=${order!._id}`);
  for (const secret of ['reader+tag', '9876543210', 'guestCustomer', 'guestSessionId', 'pdfUrl', 'tokenHash']) assert.ok(!JSON.stringify(result.body).includes(secret));
  assert.equal(await User.countDocuments(), 0); assert.equal(await Cart.countDocuments(), 0);
});

test('normalization, international phones and strict validation reject price/quantity/customer tampering', async () => {
  const token = await session();
  const invalid = [ { ...body(), price: 1 }, { ...body(), quantity: 2 }, { ...body(), currency: 'USD' },
    { ...body(), expectedAmountInPaise: 149.1 }, { ...body(), bookId: 'nope' },
    ...[{ ...customer, name: 'a'.repeat(201) }, { ...customer, name: 'bad\nname' },
      { ...customer, email: 'a..b@example.test' }, { ...customer, email: 'ü@example.test' },
      { ...customer, phone: '1234567890' }, { ...customer, phone: '+019876543210' },
      { ...customer, phone: '+919876543210 x2' }, { ...customer, name: '' }, { ...customer, extra: true }]
      .map(customer => ({ ...body(), customer })) ];
  // Pure validation covers every malformed case without exhausting the HTTP abuse budget.
  for (const input of invalid) assert.equal(guestCreateInput.safeParse(input).success, false);
  for (const input of invalid.slice(0, 5)) assert.equal((await checkout(token, randomUUID(), input)).status, 400);
  assert.equal(await Order.countDocuments(), 0); assert.equal(calls.length, 0);
  const normalized = guestCreateInput.parse({ ...body(), customer: { name: 'Jose\u0301', email: 'a+b@example.test', phone: '+1 (202) 555-0123' } });
  assert.equal(normalized.customer.name, 'José'); assert.equal(cashfreeGuestPhone(normalized.customer.phone), '+12025550123');
  assert.equal((await checkout(token, randomUUID(), normalized)).status, 201);
});

test('parser enforces 8 KiB, JSON, duplicate field rejection and exact browser origin', async () => {
  const token = await session();
  assert.equal((await checkout(token, randomUUID(), { ...body(), junk: 'x'.repeat(9000) })).status, 413);
  for (const origin of ['', 'null', 'https://attacker.test']) assert.equal((await request('/orders', body(), token, randomUUID(), { Origin: origin })).status, 403);
  assert.equal((await request('/orders', body(), token, randomUUID(), { 'Content-Type': 'text/plain' })).status, 415);
  for (const raw of ['{"resume":true,"resume":true}', '{"customer":{"email":"a","email":"b"}}', '{', '[]', 'null']) {
    const response = await fetch(base + '/orders', { method: 'POST', headers: { Origin: client,
      'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'Idempotency-Key': randomUUID() }, body: raw });
    assert.equal(response.status, 400); assert.ok(!(await response.text()).includes('"email":"a"'));
  }
  assert.equal(await Order.countDocuments(), 0);
});

test('capabilities are required; expired, revoked and account-shaped tokens cannot authorize', async () => {
  for (const token of [undefined, 'account.jwt.token', 'x'.repeat(43)]) assert.equal((await request('/orders', body(), token, randomUUID())).status, 401);
  const expired = await session(), revoked = await session();
  await GuestCheckoutSession.updateOne({ tokenHash: hashGuestToken(expired) }, { $set: { expiresAt: new Date(0) } });
  await GuestCheckoutSession.updateOne({ tokenHash: hashGuestToken(revoked) }, { $set: { revokedAt: new Date() } });
  for (const token of [expired, revoked]) assert.equal((await checkout(token)).status, 401);
  assert.equal(await Order.countDocuments(), 0);
});

test('availability, PDF shape, zero/subminimum/unsafe prices and stale price block provider calls', async () => {
  const token = await session();
  assert.equal((await checkout(token, randomUUID(), { ...body(), bookId: String(new Types.ObjectId()) })).body.code, 'BOOK_UNAVAILABLE');
  const cases = [ [{ isActive: false }, 'BOOK_UNAVAILABLE'], [{ isActive: true, pdfUrl: '' }, 'BOOK_NOT_DELIVERABLE'],
    [{ pdfUrl: 'https://evil.test/private.pdf' }, 'BOOK_NOT_DELIVERABLE'],
    ...[0, -1, 99, 149.5, Number.MAX_SAFE_INTEGER + 1].map(priceInPaise => [{ priceInPaise }, 'BOOK_NOT_PURCHASABLE']),
    [{ priceInPaise: 15000 }, 'PRICE_CHANGED'] ] as const;
  for (const [update, code] of cases) {
    await Book.collection.updateOne({ _id: new Types.ObjectId(bookId) }, { $set: update as Record<string, unknown> });
    assert.equal((await checkout(token)).body.code, code);
  }
  assert.equal(await Order.countDocuments(), 0); assert.equal(calls.length, 0);
});

test('concurrent double clicks and resumes reuse one order, provider ID and session', async () => {
  const token = await session(), key = randomUUID();
  const results = await Promise.all(Array.from({ length: 6 }, () => checkout(token, key)));
  assert.equal(results.filter(result => result.status === 201).length, 1);
  assert.ok(results.every(result => [200, 201].includes(result.status)), JSON.stringify(results));
  assert.equal(new Set(results.map(result => result.body.data.orderId)).size, 1);
  assert.equal(new Set(results.map(result => result.body.data.payment_session_id)).size, 1);
  assert.equal(await Order.countDocuments(), 1); assert.equal(new Set(calls.map(call => call.order_id)).size, 1);
  const resumed = await checkout(token, key, { resume: true }); assert.equal(resumed.status, 200);
  assert.equal((await checkout(token, key, { orderId: resumed.body.data.orderId })).status, 200);
});

test('same key canonical retry works; changes conflict; stored price survives catalog changes', async () => {
  const token = await session(), key = randomUUID();
  const first = await checkout(token, key); assert.equal(first.status, 201);
  const equivalent = guestCreateInput.parse(body());
  assert.equal((await checkout(token, key.toUpperCase(), equivalent)).status, 200);
  for (const changed of [{ ...body(), expectedAmountInPaise: 15000 }, { ...body(), customer: { ...customer, email: 'different@example.test' } },
    { ...body(), bookId: String(new Types.ObjectId()) }]) assert.equal((await checkout(token, key, changed)).body.code, 'CHECKOUT_INPUT_CHANGED');
  await Book.updateOne({ _id: bookId }, { $set: { priceInPaise: 20000, isActive: false, pdfUrl: '' } });
  const retry = await checkout(token, key); assert.equal(retry.status, 200); assert.equal(retry.body.data.amountInPaise, 14900);
  assert.equal(calls.length, 1);
});

test('different sessions never collide and cannot resume one another\'s order', async () => {
  const first = await session(), second = await session(), key = randomUUID();
  const a = await checkout(first, key);
  assert.equal((await checkout(second, key, { resume: true })).body.code, 'ATTEMPT_UNAVAILABLE');
  assert.equal((await checkout(second, key, { orderId: a.body.data.orderId })).body.code, 'ORDER_UNAVAILABLE');
  const b = await checkout(second, key); assert.equal(b.status, 201);
  assert.notEqual(a.body.data.orderId, b.body.data.orderId); assert.equal(await Order.countDocuments(), 2);
  assert.equal((await checkout(first, key, { orderId: b.body.data.orderId })).status, 404);
});

test('flag blocks new sessions/orders but keeps existing retries available', async () => {
  const token = await session(), key = randomUUID(); await checkout(token, key);
  delete process.env.GUEST_CHECKOUT_ENABLED;
  assert.equal((await request('/config')).body.data.enabled, false);
  assert.equal((await request('/sessions', {})).body.code, 'GUEST_CHECKOUT_DISABLED');
  assert.equal((await checkout(token)).body.code, 'GUEST_CHECKOUT_DISABLED');
  assert.equal((await checkout(token, key, { resume: true })).status, 200);
  assert.equal(await Order.countDocuments(), 1);
});

test('ambiguous timeout retains order; retry fetches provider session without another create', async t => {
  const token = await session(), key = randomUUID();
  let id: string;
  t.mock.method(Cashfree.prototype, 'PGCreateOrder', async (params: CreateOrderRequest) => {
    id = params.order_id!;
    assert.equal(await Order.countDocuments({ cashfreeOrderId: id }), 1);
    throw new Error('secret contact provider error');
  });
  const failed = await checkout(token, key);
  assert.equal(failed.status, 502); assert.equal(failed.body.code, 'PAYMENT_INITIALIZATION_UNCERTAIN');
  assert.ok(!JSON.stringify(failed.body).includes('secret contact'));
  assert.equal((await Order.findById(failed.body.data.orderId))!.status, 'created');
  provider.set(id!, { order_id: id!, order_amount: 149, order_currency: 'INR', order_status: 'ACTIVE', payment_session_id: 'recovered' });
  const retry = await checkout(token, key, { resume: true });
  assert.equal(retry.status, 200); assert.equal(retry.body.data.payment_session_id, 'recovered');
  assert.equal(retry.body.data.orderId, failed.body.data.orderId); assert.equal(await Order.countDocuments(), 1);
});

test('timeout before provider creation retries the original provider ID/key', async t => {
  const token = await session(), key = randomUUID();
  const original = Cashfree.prototype.PGCreateOrder;
  const ids: string[] = [];
  t.mock.method(Cashfree.prototype, 'PGCreateOrder', async function(this: Cashfree, ...args: Parameters<Cashfree['PGCreateOrder']>) {
    ids.push(args[0].order_id!);
    if (ids.length === 1) throw new Error('timeout');
    return original.apply(this, args);
  });
  assert.equal((await checkout(token, key)).status, 502);
  assert.equal((await checkout(token, key, { resume: true })).status, 200);
  assert.equal(ids.length, 2); assert.equal(ids[0], ids[1]); assert.equal(await Order.countDocuments(), 1);
});

test('provider identity, amount, currency, status and session mismatches fail closed', async t => {
  const token = await session(), key = randomUUID(); const initial = await checkout(token, key);
  const id = (await Order.findById(initial.body.data.orderId))!.cashfreeOrderId!;
  const valid = provider.get(id)!;
  for (const patch of [{ order_id: 'other' }, { order_amount: 1 }, { order_currency: 'USD' }, { order_status: 'UNKNOWN' }, { payment_session_id: '' }]) {
    provider.set(id, { ...valid, ...patch });
    const result = await checkout(token, key, { resume: true }); assert.equal(result.status, 502);
    assert.equal(result.body.data.payment_session_id, undefined);
  }
  t.mock.method(Cashfree.prototype, 'PGFetchOrder', async () => { throw { response: { status: 503 } }; });
  assert.equal((await checkout(token, key, { resume: true })).status, 502); assert.equal(calls.length, 1);
});

test('resolved local and non-active provider states never expose a payment session', async () => {
  const token = await session(), key = randomUUID(); const initial = await checkout(token, key);
  const id = (await Order.findById(initial.body.data.orderId))!.cashfreeOrderId!;
  for (const status of ['PAID', 'EXPIRED', 'TERMINATED', 'TERMINATION_REQUESTED']) {
    provider.get(id)!.order_status = status;
    const response = await checkout(token, key, { resume: true }); assert.equal(response.status, 200);
    assert.equal(response.body.data.payment_session_id, undefined);
    assert.equal((await Order.findById(initial.body.data.orderId))!.status, 'created', 'creation must not grant paid status');
  }
  for (const status of ['paid', 'refunded']) {
    await Order.updateOne({ _id: initial.body.data.orderId }, { $set: { status } });
    const result = await checkout(token, key, { resume: true }); assert.equal(result.body.data.status, status);
    assert.equal(result.body.data.payment_session_id, undefined);
  }
});

test('atomic capacity limits distinct parallel attempts to three and frees resolved slots', async () => {
  const token = await session();
  const results = await Promise.all(Array.from({ length: 6 }, () => checkout(token)));
  assert.equal(results.filter(result => result.status === 201).length, 3);
  assert.equal(results.filter(result => result.body.code === 'CHECKOUT_CAPACITY_REACHED').length, 3);
  assert.equal(await Order.countDocuments(), 3);
  const paid = results.find(result => result.status === 201)!;
  await Order.updateOne({ _id: paid.body.data.orderId }, { $set: { status: 'paid' } });
  assert.equal((await checkout(token)).status, 201); assert.equal(await Order.countDocuments(), 4);
});

test('shared session/IP rate limits enforce thresholds and store errors fail closed', async t => {
  const token = await session();
  for (let i = 0; i < 10; i++) assert.equal((await checkout(token, randomUUID(), { resume: true })).status, 404);
  const limited = await checkout(token); assert.equal(limited.status, 429); assert.ok(limited.headers.get('retry-after'));
  const second = await session();
  for (let i = 0; i < 9; i++) assert.equal((await checkout(second, randomUUID(), { resume: true })).status, 404);
  assert.equal((await checkout(second)).status, 429); // IP budget spans sessions
  t.mock.method(rateStore, 'consume', async () => { throw new Error('database connection secret'); });
  const failed = await request('/sessions', {}); assert.equal(failed.status, 503);
  assert.ok(!JSON.stringify(failed.body).includes('secret'));
});

test('session issuance IP budget, absent/invalid keys and query parameters are rejected', async () => {
  const token = await session();
  for (const key of [undefined, 'bad', '00000000-0000-0000-0000-000000000000']) assert.equal((await request('/orders', body(), token, key)).status, 400);
  assert.equal((await request('/orders?price=1', body(), token, randomUUID())).status, 400);
  for (let i = 0; i < 9; i++) await session();
  assert.equal((await request('/sessions', {})).status, 429);
  assert.equal(await Order.countDocuments(), 0);
});

test('a crash after slot reservation is recoverable by the same full request without another slot', async t => {
  const token = await session(), key = randomUUID();
  const create = Order.create;
  const blocked = t.mock.method(Order, 'create', async () => { throw new Error('simulated insert outage'); });
  assert.equal((await checkout(token, key)).status, 503);
  assert.equal(await Order.countDocuments(), 0);
  const reserved = await GuestCheckoutSession.findOne().select('+orderSlots');
  assert.equal(reserved!.orderSlots.length, 1);
  assert.equal((await checkout(token, key, { resume: true })).body.code, 'ATTEMPT_UNAVAILABLE');
  blocked.mock.restore(); assert.equal(Order.create, create);
  const recovered = await checkout(token, key); assert.equal(recovered.status, 201);
  assert.equal(recovered.body.data.orderId, String(reserved!.orderSlots[0]));
  assert.equal((await GuestCheckoutSession.findOne().select('+orderSlots'))!.orderSlots.length, 1);
});

test('competing changed input cannot replace the winning snapshot under the same key', async () => {
  const token = await session(), key = randomUUID();
  const inputs = [body(), { ...body(), customer: { ...customer, email: 'second@example.test' } }];
  const results = await Promise.all(inputs.map(input => checkout(token, key, input)));
  assert.equal(results.filter(result => result.status === 201).length, 1);
  assert.equal(results.filter(result => result.body.code === 'CHECKOUT_INPUT_CHANGED').length, 1);
  assert.equal(await Order.countDocuments(), 1);
  const winner = results.findIndex(result => result.status === 201);
  const order = await Order.findOne().select('+guestCustomer');
  assert.equal(decryptGuestSecret(order!.guestCustomer!, 'order-contact', String(order!._id)).email,
    guestCreateInput.parse(inputs[winner]).customer.email);
});

test('key rotation retains canonical retries and encrypted contact recovery', async () => {
  const token = await session(), key = randomUUID(); const first = await checkout(token, key);
  process.env.GUEST_LOOKUP_KEYS = JSON.stringify({ v1: '22'.repeat(32), v2: '33'.repeat(32) });
  process.env.GUEST_LOOKUP_ACTIVE_VERSION = 'v2';
  process.env.GUEST_ENCRYPTION_KEYS = JSON.stringify({ v1: '11'.repeat(32), v2: '44'.repeat(32) });
  process.env.GUEST_ENCRYPTION_ACTIVE_VERSION = 'v2';
  provider.clear(); // force decrypt-and-create with the existing provider ID
  const retry = await checkout(token, key); assert.equal(retry.status, 200);
  assert.equal(retry.body.data.orderId, first.body.data.orderId);
  assert.deepEqual(calls[1], calls[0]);
});

test('a webhook resolution during provider I/O suppresses the returned payment session', async t => {
  const token = await session();
  t.mock.method(Cashfree.prototype, 'PGCreateOrder', async (params: CreateOrderRequest) => {
    await Order.updateOne({ cashfreeOrderId: params.order_id }, { $set: { status: 'paid' } });
    return { data: { order_id: params.order_id, order_amount: 149, order_currency: 'INR', order_status: 'ACTIVE', payment_session_id: 'stale' } };
  });
  const result = await checkout(token);
  assert.equal(result.status, 200); assert.equal(result.body.data.status, 'paid');
  assert.equal(result.body.data.payment_session_id, undefined);
});

test('a provisional failure remains payable; a provider-closed local order cannot be reopened', async () => {
  const token = await session(), key = randomUUID(); const first = await checkout(token, key);
  await Order.updateOne({ _id: first.body.data.orderId }, { $set: { status: 'failed' } });
  const retry = await checkout(token, key, { resume: true }); assert.equal(retry.status, 200);
  assert.ok(retry.body.data.payment_session_id);
  await Order.updateOne({ _id: first.body.data.orderId }, { $set: { providerClosed: true } });
  const closed = await checkout(token, key, { resume: true }); assert.equal(closed.status, 200);
  assert.equal(closed.body.data.providerClosed, true); assert.equal(closed.body.data.payment_session_id, undefined);
});

test('cross-origin preflight permits dedicated bearer and retry headers', async () => {
  const response = await fetch(base + '/orders', { method: 'OPTIONS', headers: { Origin: client,
    'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type,idempotency-key' } });
  assert.equal(response.status, 204); assert.equal(response.headers.get('access-control-allow-origin'), client);
  assert.equal(response.headers.get('access-control-allow-headers'), 'authorization,content-type,idempotency-key');
});
