// Isolated, disposable MongoDB only. Project .env and external providers are never used.
import '../test/httpFixtures.js';
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import path from 'node:path';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Cashfree } from 'cashfree-pg';
import app from '../index.js';
import Order from '../models/Order.js';
import User from '../models/User.js';
import Cart from '../models/Cart.js';
import Book from '../models/Book.js';
import Entitlement from '../models/Entitlement.js';
import PaymentEvent from '../models/PaymentEvent.js';
import GuestAccessGrant from '../models/GuestAccessGrant.js';
import GuestAccessToken from '../models/GuestAccessToken.js';
import GuestCheckoutSession from '../models/GuestCheckoutSession.js';
import GuestDeliveryJob from '../models/GuestDeliveryJob.js';
import { guestOrderFixture, guestTestEnv } from '../test/guestFixtures.js';
import { decryptGuestSecret, guestCryptoConfig, newGuestToken } from '../services/guestCrypto.js';
import { generateAccessToken } from '../utils/jwt.js';
import { reconcileOrder } from '../jobs/reconcilePendingOrders.js';
import { applyGuestMigration, inspectGuestMigration, migrationId, rollbackGuestMigration } from './guestOrders.js';

let memory: MongoMemoryServer, server: Server, origin: string;
before(async () => {
  memory = await MongoMemoryServer.create({ binary: {
    version: '7.0.24', systemBinary: path.resolve(__dirname, '../../../.local-tools/mongodb/mongod-x64-win32-7.0.24.exe'),
  }, instance: { ip: '127.0.0.1', dbName: 'test_guest_orders' } });
  await mongoose.connect(memory.getUri('test_guest_orders'), { autoIndex: false, autoCreate: false });
  Object.assign(process.env, { NODE_ENV: 'test', JWT_SECRET: 'guest-data-test-only-access-secret',
    CASHFREE_SECRET_KEY: 'guest-data-test-only-provider-secret', CASHFREE_APP_ID: 'synthetic', CASHFREE_ENV: 'sandbox' });
  server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address !== 'string'); origin = `http://127.0.0.1:${address.port}`;
});
beforeEach(async () => {
  assert.equal(mongoose.connection.name, 'test_guest_orders');
  await mongoose.connection.db!.dropDatabase();
  await mongoose.connection.db!.createCollection('orders');
  // Recreate the previously deployed account uniqueness, not the new schema indexes.
  await Order.collection.createIndex({ orderNumber: 1 }, { unique: true });
  await Order.collection.createIndex({ user: 1, checkoutKey: 1 }, { unique: true, partialFilterExpression: { checkoutKey: { $type: 'string' } } });
});
after(async () => {
  if (server) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  await mongoose.disconnect(); await memory?.stop();
});
const db = () => mongoose.connection.db!;
function legacy() {
  return { _id: new Types.ObjectId(), user: new Types.ObjectId(), orderNumber: `ebook_${randomUUID()}`,
    items: [{ book: new Types.ObjectId(), quantity: 1, priceAtPurchase: 14900 }],
    amountInPaise: 14900, currency: 'INR', status: 'created' as const, __v: 0, createdAt: new Date(), updatedAt: new Date() };
}
async function request(route: string, token?: string, body?: unknown, headers = {}) {
  const response = await fetch(origin + '/api' + route, { method: body ? 'POST' : 'GET',
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined });
  return { status: response.status, body: await response.json() as any };
}
async function webhook(order: { cashfreeOrderId?: string; amountInPaise: number }, type = 'PAYMENT_SUCCESS_WEBHOOK') {
  const body = { type, data: { order: { order_id: order.cashfreeOrderId, order_amount: order.amountInPaise / 100, order_currency: 'INR' },
    payment: { cf_payment_id: 'synthetic-payment', payment_status: 'SUCCESS', payment_amount: order.amountInPaise / 100, payment_currency: 'INR' } } };
  const timestamp = String(Date.now());
  const signature = createHmac('sha256', process.env.CASHFREE_SECRET_KEY!).update(timestamp).update(JSON.stringify(body)).digest('base64');
  return request('/webhooks/cashfree', undefined, body, { 'x-webhook-signature': signature, 'x-webhook-timestamp': timestamp });
}

test('inspect is read-only; migration backfills legacy orders, preserves indexes and rolls back exactly', async () => {
  const old = legacy();
  await Order.collection.insertOne(old);
  const beforeIndexes = await Order.collection.listIndexes().toArray();
  const beforeDocument = await Order.collection.findOne({ _id: old._id });
  const inspect = await inspectGuestMigration(db());
  assert.equal(inspect.legacyOrders, 1);
  assert.equal(inspect.migrationState, 'not_applied');
  assert.deepEqual(await Order.collection.findOne({ _id: old._id }), beforeDocument);
  assert.equal(await db().collection('_schemaMigrations').countDocuments(), 0);
  await applyGuestMigration(db());
  assert.equal((await Order.collection.findOne({ _id: old._id }))?.purchaseType, 'account');
  assert.equal((await inspectGuestMigration(db())).missingIndexes.length, 0);
  await applyGuestMigration(db()); // idempotent
  const newer = await Order.create({ ...legacy(), purchaseType: 'account' });
  await rollbackGuestMigration(db());
  assert.deepEqual(await Order.collection.findOne({ _id: old._id }), beforeDocument);
  assert.equal((await Order.collection.findOne({ _id: newer._id }))?.purchaseType, 'account');
  assert.deepEqual(await Order.collection.listIndexes().toArray(), beforeIndexes);
  await rollbackGuestMigration(db());
  assert.equal((await inspectGuestMigration(db())).migrationState, 'rolled_back');
  await applyGuestMigration(db());
  assert.equal((await inspectGuestMigration(db())).migrationState, 'applied');
});
test('preflight refuses invalid legacy ownership and conflicting indexes without changing data', async () => {
  const malformed = { ...legacy(), user: undefined };
  await Order.collection.insertOne(malformed as never);
  assert.equal((await inspectGuestMigration(db())).invalidOrders, 1);
  await assert.rejects(applyGuestMigration(db()), /Invalid order ownership/);
  assert.equal(await db().collection('_schemaMigrations').countDocuments(), 0);
  await Order.collection.deleteOne({ _id: malformed._id });
  await Order.collection.createIndex({ guestSessionId: 1, guestCheckoutKey: 1 }, { name: 'wrong_nonunique_index' });
  await assert.rejects(applyGuestMigration(db()), /Index conflict/);
});
test('database validator rejects mixed or missing ownership on native insert/update and preserves prior validators', async () => {
  await db().command({ collMod: 'orders', validator: { amountInPaise: { $gte: 100 } }, validationLevel: 'strict', validationAction: 'error' });
  const originalOptions = (await db().listCollections({ name: 'orders' }, { nameOnly: false }).next())!.options;
  await applyGuestMigration(db());
  const guest = guestOrderFixture();
  await Order.collection.insertOne(guest as never);
  for (const update of [
    { $set: { user: new Types.ObjectId() } }, { $unset: { guestCustomer: '' } }, { $set: { purchaseType: 'account' } },
    { $set: { amountInPaise: 14901 } }, { $set: { guestCustomer: { email: 'plaintext@example.test' } } },
    { $set: { guestAccessVersion: 1.5 } },
  ]) await assert.rejects(Order.collection.updateOne({ _id: guest._id }, update as never), (e: any) => e.code === 121);
  const account = await Order.create(legacy());
  await assert.rejects(Order.updateOne({ _id: account._id }, { $unset: { user: '' } }), (e: any) => e.code === 121);
  await assert.rejects(Order.collection.insertOne({ ...legacy(), amountInPaise: 1 }), (e: any) => e.code === 121);
  await Order.collection.deleteOne({ _id: guest._id });
  await rollbackGuestMigration(db());
  const options = (await db().listCollections({ name: 'orders' }, { nameOnly: false }).next())!.options;
  assert.deepEqual(options, originalOptions);
});
test('concurrent retries share the guest unique scope; other sessions and account keys remain independent', async () => {
  await applyGuestMigration(db());
  const fixture = guestOrderFixture();
  const attempts = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => Order.create({ ...fixture, _id: new Types.ObjectId(), orderNumber: `guest-${i}` })));
  assert.equal(attempts.filter(a => a.status === 'fulfilled').length, 1);
  for (const result of attempts) if (result.status === 'rejected') assert.equal(result.reason.code, 11000);
  await Order.create({ ...fixture, _id: new Types.ObjectId(), orderNumber: 'different-session', guestSessionId: new Types.ObjectId() });
  const account = { ...legacy(), checkoutKey: fixture.guestCheckoutKey };
  await Order.create(account);
  await assert.rejects(Order.create({ ...account, _id: new Types.ObjectId(), orderNumber: 'account-duplicate' }), (e: any) => e.code === 11000);
  await Order.create({ ...account, _id: new Types.ObjectId(), user: new Types.ObjectId(), orderNumber: 'another-account' });
  assert.equal(await Order.countDocuments({ purchaseType: 'guest' }), 2);
});
test('default queries conceal encrypted contacts/digests; explicit internal reads decrypt and can save', async () => {
  await applyGuestMigration(db());
  const guest = await Order.create(guestOrderFixture());
  const read = await Order.findById(guest._id);
  assert.ok(read);
  assert.equal(read.guestCustomer, undefined);
  assert.equal(read.guestEmailLookup, undefined);
  assert.equal(read.guestRequestFingerprint, undefined);
  read.status = 'failed'; await read.save();
  const internal = await Order.findById(guest._id).select('+guestCustomer').lean();
  const contact = decryptGuestSecret(internal!.guestCustomer!, 'order-contact', String(guest._id), guestCryptoConfig(guestTestEnv));
  assert.equal(contact.email, 'synthetic@example.test');
  const raw = await Order.collection.findOne({ _id: guest._id });
  assert.ok(!JSON.stringify(raw).includes('synthetic@example.test'));
  assert.ok(!JSON.stringify(raw).includes('+919876543210'));
});
test('grants, hashed tokens and delivery jobs enforce unique identities and safe expiry indexes', async () => {
  await applyGuestMigration(db());
  const order = new Types.ObjectId(), book = new Types.ObjectId();
  await GuestAccessGrant.create({ order, book, accessVersion: 1 });
  await assert.rejects(GuestAccessGrant.create({ order, book, accessVersion: 1 }), (e: any) => e.code === 11000);
  const { token, tokenHash } = newGuestToken();
  const entry = { order, book, accessVersion: 1, generation: 1, purpose: 'email-access' as const, tokenHash, expiresAt: new Date(Date.now() + 86400000) };
  await GuestAccessToken.create(entry);
  await assert.rejects(GuestAccessToken.create(entry), (e: any) => e.code === 11000);
  assert.ok(!JSON.stringify(await GuestAccessToken.collection.findOne({ tokenHash })).includes(token));
  await GuestDeliveryJob.create({ order, kind: 'initial', generation: 1, accessVersion: 1, deduplicationKey: 'initial-1' });
  await assert.rejects(GuestDeliveryJob.create({ order, kind: 'initial', generation: 2, accessVersion: 1, deduplicationKey: 'initial-2' }), (e: any) => e.code === 11000);
  await GuestDeliveryJob.create({ order, kind: 'recovery', generation: 2, accessVersion: 1, deduplicationKey: 'recovery-2' });
  assert.equal((await GuestAccessToken.collection.listIndexes().toArray()).find(i => i.name === 'guest_token_expiry_v1')?.expireAfterSeconds, 0);
  assert.ok((await GuestDeliveryJob.collection.listIndexes().toArray()).every(i => i.expireAfterSeconds === undefined));
});
test('rollback refuses guest orders and even unexpired session-only data', async () => {
  await applyGuestMigration(db());
  const guest = await Order.create(guestOrderFixture());
  await assert.rejects(rollbackGuestMigration(db()), /guest orders exist/);
  await Order.deleteOne({ _id: guest._id });
  const secret = newGuestToken();
  await GuestCheckoutSession.create({ tokenHash: secret.tokenHash, expiresAt: new Date(Date.now() + 86400000) });
  await assert.rejects(rollbackGuestMigration(db()), /guest records exist/);
  assert.equal((await inspectGuestMigration(db())).migrationState, 'applied');
});
test('interrupted prepared migration resumes and validator drift is detected after apply', async () => {
  await Order.collection.insertOne(legacy());
  await applyGuestMigration(db());
  await db().collection('_schemaMigrations').updateOne({ _id: migrationId as never }, { $set: { state: 'prepared' } });
  await Order.collection.updateMany({}, { $unset: { purchaseType: '', _guestOwnershipBackfill: '' } });
  await Order.collection.dropIndex('guest_checkout_unique_v1');
  await applyGuestMigration(db());
  assert.equal((await inspectGuestMigration(db())).legacyOrders, 0);
  assert.equal((await inspectGuestMigration(db())).missingIndexes.length, 0);
  await db().command({ collMod: 'orders', validator: { currency: 'INR' } });
  await assert.rejects(applyGuestMigration(db()), /drift/);
  await assert.rejects(rollbackGuestMigration(db()), /Validator changed/);
});
test('preflight does not turn a permissive previous validator into a breaking strict rule', async () => {
  await Order.collection.insertOne(legacy());
  await db().command({ collMod: 'orders', validator: { amountInPaise: { $gte: 20000 } }, validationLevel: 'strict', validationAction: 'warn' });
  assert.equal((await inspectGuestMigration(db())).existingValidatorViolations, 1);
  await assert.rejects(applyGuestMigration(db()), /Existing validator violations/);
  assert.equal(await db().collection('_schemaMigrations').countDocuments(), 0);
  assert.equal((await db().listCollections({ name: 'orders' }, { nameOnly: false }).next())!.options?.validationAction, 'warn');
});
test('legacy checkout retry remains payable and webhook fulfilment retains account access after migration', async t => {
  const account = legacy();
  const phone = '9876543210', checkoutKey = randomUUID();
  const old = { ...account, cashfreeOrderId: account.orderNumber, checkoutKey, checkoutPhoneHash: createHash('sha256').update(phone).digest('hex') };
  await Order.collection.insertOne(old);
  await User.create({ _id: old.user, name: 'Legacy Reader', email: 'legacy@example.test', passwordHash: 'unused-fixture' });
  await Book.create({ _id: old.items[0].book, title: 'Legacy book', slug: 'legacy-book', authors: ['Author'], description: 'Fixture', priceInPaise: 14900,
    language: new Types.ObjectId(), isActive: true });
  await applyGuestMigration(db());
  await Entitlement.createIndexes(); await PaymentEvent.createIndexes();
  t.mock.method(Cashfree.prototype, 'PGCreateOrder', async (input: any) => {
    assert.equal(input.order_id, old.cashfreeOrderId); assert.equal(input.order_amount, 149);
    return { data: { order_id: old.cashfreeOrderId, payment_session_id: 'synthetic-session' } };
  });
  const token = generateAccessToken({ userId: String(old.user), role: 'user' });
  const checkout = await request('/checkout/create-order', token, { customerPhone: phone }, { 'Idempotency-Key': checkoutKey });
  assert.equal(checkout.status, 201);
  assert.equal(checkout.body.data.orderId, String(old._id));
  assert.equal(await Order.countDocuments(), 1);
  assert.equal((await webhook(old)).status, 200);
  assert.equal((await Order.findById(old._id))?.status, 'paid');
  assert.equal(await Entitlement.countDocuments({ user: old.user, book: old.items[0].book }), 1);
  assert.equal((await request(`/orders/${old._id}/status`, token)).body.data.status, 'paid');
  assert.equal((await request('/library', token)).body.data.length, 1);
});
test('guest records remain private to account endpoints; admin projections omit internal fields', async () => {
  await applyGuestMigration(db());
  const guest = await Order.create(guestOrderFixture());
  const user = new Types.ObjectId();
  const token = generateAccessToken({ userId: String(user), role: 'user' });
  for (const suffix of ['', '/status', '/events']) assert.equal((await request(`/orders/${guest._id}${suffix}`, token)).status, 404);
  assert.equal((await request('/orders', token)).body.data.length, 0);
  assert.equal((await request('/library', token)).body.data.length, 0);
  const admin = generateAccessToken({ userId: String(new Types.ObjectId()), role: 'admin' });
  const detail = await request(`/admin/orders/${guest._id}`, admin);
  assert.equal(detail.status, 200); assert.equal(detail.body.data.purchaseType, 'guest');
  for (const field of ['guestCustomer', 'guestEmailLookup', 'guestSessionId', 'guestCheckoutKey', 'guestRequestFingerprint']) assert.equal(detail.body.data[field], undefined);
});
test('guest webhook and reconciliation fulfil guest grants/jobs without touching entitlements or carts', async t => {
  Object.assign(process.env, guestTestEnv);
  try {
    await applyGuestMigration(db());
    await PaymentEvent.createIndexes(); await Entitlement.createIndexes();
    const guest = await Order.create(guestOrderFixture());
    await Cart.create({ user: new Types.ObjectId(), items: [{ book: guest.items[0].book, quantity: 1 }] });
    const beforeCart = await Cart.find({}).lean();
    const receipt = await webhook(guest);
    assert.equal(receipt.status, 200);
    assert.equal((await Order.findById(guest._id))?.status, 'paid');
    assert.equal(await PaymentEvent.countDocuments({ order: guest._id }), 1);
    assert.equal(await GuestAccessGrant.countDocuments({ order: guest._id }), 1);
    assert.equal(await GuestDeliveryJob.countDocuments({ order: guest._id, kind: 'initial' }), 1);
    assert.equal(await GuestAccessToken.countDocuments({ order: guest._id, purpose: 'email-access' }), 1);
    assert.equal(await Entitlement.countDocuments(), 0);
    t.mock.method(Cashfree.prototype, 'PGFetchOrder', async () => ({ data: { order_id: guest.cashfreeOrderId,
      order_amount: 149, order_currency: 'INR', order_status: 'PAID' } }));
    assert.equal(await reconcileOrder(guest), 'paid');
    assert.equal(await GuestAccessGrant.countDocuments({ order: guest._id }), 1);
    assert.equal(await GuestDeliveryJob.countDocuments({ order: guest._id, kind: 'initial' }), 1);
    assert.equal(await GuestAccessToken.countDocuments({ order: guest._id, purpose: 'email-access' }), 1);
    assert.equal(await Entitlement.countDocuments(), 0);
    assert.deepEqual(await Cart.find({}).lean(), beforeCart);
    const evidence = await PaymentEvent.findOne({ order: guest._id, source: 'reconciliation' });
    assert.ok(evidence); assert.ok(evidence.processedAt);
  } finally {
    for (const key of Object.keys(guestTestEnv)) delete process.env[key];
  }
});
