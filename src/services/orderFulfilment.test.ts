// Real isolated MongoDB + HTTP webhook + reconciliation tests for Chunk 4 guest fulfilment.
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import path from 'node:path';
import { after, before, beforeEach, test, type TestContext } from 'node:test';
import dotenv from 'dotenv';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Cashfree } from 'cashfree-pg';
import Order from '../models/Order.js';
import PaymentEvent from '../models/PaymentEvent.js';
import Entitlement from '../models/Entitlement.js';
import Cart from '../models/Cart.js';
import GuestAccessGrant from '../models/GuestAccessGrant.js';
import GuestAccessToken from '../models/GuestAccessToken.js';
import GuestDeliveryJob from '../models/GuestDeliveryJob.js';
import { applyGuestMigration } from '../migrations/guestOrders.js';
import { guestOrderFixture, guestTestEnv } from '../test/guestFixtures.js';
import { decryptGuestSecret, hashGuestToken } from './guestCrypto.js';
import { reconcilePendingOrders } from '../jobs/reconcilePendingOrders.js';

dotenv.config = () => ({ parsed: {} });
const app = (require('../index.js') as typeof import('../index.js')).default;

let memory: MongoMemoryServer;
let server: Server;
let webhookUrl: string;

before(async () => {
  memory = await MongoMemoryServer.create({
    binary: {
      version: '7.0.24',
      systemBinary: path.resolve(__dirname, '../../../.local-tools/mongodb/mongod-x64-win32-7.0.24.exe'),
    },
    instance: { ip: '127.0.0.1', dbName: 'test_guest_fulfilment' },
  });
  await mongoose.connect(memory.getUri('test_guest_fulfilment'), { autoIndex: false, autoCreate: false });
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  webhookUrl = `http://127.0.0.1:${address.port}/api/webhooks/cashfree`;
});

beforeEach(async () => {
  Object.assign(process.env, guestTestEnv, {
    NODE_ENV: 'test',
    CASHFREE_ENV: 'sandbox',
    CASHFREE_APP_ID: 'synthetic',
    CASHFREE_SECRET_KEY: 'webhook_fulfilment_secret',
  });
  assert.equal(mongoose.connection.name, 'test_guest_fulfilment');
  await mongoose.connection.db!.dropDatabase();
  await applyGuestMigration(mongoose.connection.db!);
  await Promise.all([PaymentEvent.createIndexes(), Entitlement.createIndexes()]);
});

after(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
  await mongoose.disconnect();
  await memory.stop();
});

async function postWebhook(payload: unknown, signatureOverride?: string) {
  const raw = JSON.stringify(payload);
  const timestamp = String(Date.now());
  const signature =
    signatureOverride ??
    createHmac('sha256', 'webhook_fulfilment_secret').update(timestamp).update(raw).digest('base64');
  const response = await fetch(webhookUrl, {
    method: 'POST',
    body: raw,
    headers: {
      'Content-Type': 'application/json',
      'x-webhook-timestamp': timestamp,
      'x-webhook-signature': signature,
    },
  });
  return { status: response.status, body: await response.json() };
}

function paymentPayload(
  order: { cashfreeOrderId?: string; amountInPaise: number; currency?: string },
  status: 'SUCCESS' | 'FAILED' | 'USER_DROPPED' = 'SUCCESS',
  paymentId = `cf_pay_${randomUUID()}`,
  overrides: { orderAmount?: number; paymentAmount?: number; currency?: string } = {},
) {
  const orderAmount = overrides.orderAmount ?? order.amountInPaise / 100;
  const paymentAmount = overrides.paymentAmount ?? order.amountInPaise / 100;
  const currency = overrides.currency ?? order.currency ?? 'INR';
  return {
    type: `PAYMENT_${status}_WEBHOOK`,
    data: {
      order: { order_id: order.cashfreeOrderId!, order_amount: orderAmount, order_currency: currency },
      payment: {
        cf_payment_id: paymentId,
        payment_status: status,
        payment_amount: paymentAmount,
        payment_currency: currency,
      },
    },
  };
}

function refundPayload(
  order: { cashfreeOrderId?: string; amountInPaise: number; currency?: string },
  amountInPaise: number,
  refundId = `cf_ref_${randomUUID()}`,
  status: 'SUCCESS' | 'PENDING' = 'SUCCESS',
) {
  return {
    type: 'REFUND_STATUS_WEBHOOK',
    data: {
      refund: {
        cf_refund_id: refundId,
        order_id: order.cashfreeOrderId!,
        refund_amount: amountInPaise / 100,
        refund_currency: order.currency ?? 'INR',
        refund_status: status,
        refund_type: 'MERCHANT_INITIATED',
      },
    },
  };
}

test('verified payment creates one grant, encrypted initial delivery job and hashed token without touching account carts', async () => {
  const guest = await Order.create(guestOrderFixture());
  const userCart = await Cart.create({
    user: new Types.ObjectId(),
    items: [{ book: guest.items[0].book, quantity: 1 }],
  });

  const payload = paymentPayload(guest, 'SUCCESS', 'cf_1');
  const results = await Promise.all([postWebhook(payload), postWebhook(payload), postWebhook(payload)]);
  assert.ok(results.every(r => r.status === 200));

  const updated = await Order.findById(guest._id);
  assert.equal(updated?.status, 'paid');
  assert.equal(await PaymentEvent.countDocuments({ order: guest._id }), 1);
  assert.equal(await Entitlement.countDocuments(), 0);
  assert.equal((await Cart.findById(userCart._id))?.items.length, 1);

  const grants = await GuestAccessGrant.find({ order: guest._id });
  assert.equal(grants.length, 1);
  assert.equal(String(grants[0].book), String(guest.items[0].book));
  assert.equal(grants[0].accessVersion, 1);
  assert.equal(grants[0].revokedAt, undefined);

  const jobs = await GuestDeliveryJob.find({ order: guest._id }).select('+payload');
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].kind, 'initial');
  assert.equal(jobs[0].generation, 1);
  assert.equal(jobs[0].status, 'queued');
  assert.ok(jobs[0].payload?.ciphertext);
  assert.ok(jobs[0].payloadExpiresAt);

  const rawJob = await GuestDeliveryJob.collection.findOne({ _id: jobs[0]._id });
  const decrypted = decryptGuestSecret(jobs[0].payload!, 'delivery-payload', String(jobs[0]._id));
  assert.equal(typeof decrypted.token, 'string');
  assert.ok(!JSON.stringify(rawJob).includes(decrypted.token as string));
  assert.equal(decrypted.orderNumber, guest.orderNumber);
  assert.equal(decrypted.bookTitle, 'Fixture book');
  assert.equal(decrypted.amountInPaise, 14900);

  const tokens = await GuestAccessToken.find({ order: guest._id }).select('+tokenHash');
  assert.equal(tokens.length, 1);
  assert.equal(tokens[0].purpose, 'email-access');
  assert.equal(tokens[0].generation, 1);
  assert.equal(tokens[0].accessVersion, 1);
  assert.equal(tokens[0].tokenHash, hashGuestToken(decrypted.token as string));
  assert.ok(tokens[0].expiresAt.getTime() > Date.now() + 6 * 24 * 60 * 60_000);
});

test('invalid signatures and mismatched amounts/currencies never grant access or queue mail', async () => {
  const guest = await Order.create(guestOrderFixture());
  assert.equal((await postWebhook(paymentPayload(guest), 'bad-signature')).status, 401);
  assert.equal((await postWebhook(paymentPayload(guest, 'SUCCESS', 'p1', { orderAmount: 148 }))).status, 400);
  assert.equal((await postWebhook(paymentPayload(guest, 'SUCCESS', 'p2', { paymentAmount: 148 }))).status, 400);
  assert.equal((await postWebhook(paymentPayload(guest, 'SUCCESS', 'p3', { currency: 'USD' }))).status, 400);

  assert.equal((await Order.findById(guest._id))?.status, 'created');
  assert.equal(await PaymentEvent.countDocuments({ order: guest._id }), 0);
  assert.equal(await GuestAccessGrant.countDocuments({ order: guest._id }), 0);
  assert.equal(await GuestDeliveryJob.countDocuments({ order: guest._id }), 0);
  assert.equal(await GuestAccessToken.countDocuments({ order: guest._id }), 0);
});

test('failed/dropped attempts and provider closure never grant access; later success wins', async t => {
  const guest = await Order.create(guestOrderFixture());
  assert.equal((await postWebhook(paymentPayload(guest, 'FAILED', 'f1'))).status, 200);
  assert.equal((await postWebhook(paymentPayload(guest, 'USER_DROPPED', 'd1'))).status, 200);
  assert.equal((await Order.findById(guest._id))?.status, 'failed');
  assert.equal(await GuestAccessGrant.countDocuments({ order: guest._id }), 0);
  assert.equal(await GuestDeliveryJob.countDocuments({ order: guest._id }), 0);

  assert.equal((await postWebhook(paymentPayload(guest, 'SUCCESS', 's1'))).status, 200);
  assert.equal((await Order.findById(guest._id))?.status, 'paid');
  assert.equal(await GuestAccessGrant.countDocuments({ order: guest._id }), 1);
  assert.equal(await GuestDeliveryJob.countDocuments({ order: guest._id }), 1);
  assert.equal(await GuestAccessToken.countDocuments({ order: guest._id }), 1);

  const expiredGuest = await Order.create(guestOrderFixture());
  await Order.collection.updateOne({ _id: expiredGuest._id }, { $set: { createdAt: new Date(Date.now() - 30 * 60_000) } });
  t.mock.method(Cashfree.prototype, 'PGFetchOrder', async () => ({
    data: { order_id: expiredGuest.cashfreeOrderId, order_amount: 149, order_currency: 'INR', order_status: 'EXPIRED' },
  }));
  await reconcilePendingOrders({ orderId: String(expiredGuest._id), minAgeMs: 60_000 });
  const closed = await Order.findById(expiredGuest._id);
  assert.equal(closed?.status, 'failed');
  assert.equal(closed?.providerClosed, true);
  assert.equal(await GuestAccessGrant.countDocuments({ order: expiredGuest._id }), 0);
  assert.equal(await GuestDeliveryJob.countDocuments({ order: expiredGuest._id }), 0);
});

test('repairs crashes at every fulfilment boundary without repeated webhooks or browser return', async t => {
  // 1) Crash right after Order becomes paid (before grant)
  const g1 = await Order.create(guestOrderFixture());
  t.mock.method(GuestAccessGrant, 'updateOne', async () => { throw new Error('DB outage at grant'); }, { times: 1 });
  t.mock.method(console, 'error', () => {});
  assert.equal((await postWebhook(paymentPayload(g1, 'SUCCESS', 'c1'))).status, 500);
  assert.equal((await Order.findById(g1._id))?.status, 'paid');
  assert.equal(await GuestAccessGrant.countDocuments({ order: g1._id }), 0);
  assert.equal(await GuestDeliveryJob.countDocuments({ order: g1._id }), 0);

  const r1 = await reconcilePendingOrders({ orderId: String(g1._id), minAgeMs: 60_000 });
  assert.equal(r1.repaired, 1);
  assert.equal(r1.failed, 0);
  assert.equal(await GuestAccessGrant.countDocuments({ order: g1._id }), 1);
  assert.equal(await GuestDeliveryJob.countDocuments({ order: g1._id }), 1);
  assert.equal(await GuestAccessToken.countDocuments({ order: g1._id }), 1);

  // 2) Crash after grant, before delivery job
  const g2 = await Order.create(guestOrderFixture());
  t.mock.method(GuestDeliveryJob, 'create', async () => { throw new Error('DB outage at job'); }, { times: 1 });
  assert.equal((await postWebhook(paymentPayload(g2, 'SUCCESS', 'c2'))).status, 500);
  assert.equal(await GuestAccessGrant.countDocuments({ order: g2._id }), 1);
  assert.equal(await GuestDeliveryJob.countDocuments({ order: g2._id }), 0);

  const r2 = await reconcilePendingOrders({ orderId: String(g2._id), minAgeMs: 60_000 });
  assert.equal(r2.repaired, 1);
  assert.equal(await GuestAccessGrant.countDocuments({ order: g2._id }), 1);
  assert.equal(await GuestDeliveryJob.countDocuments({ order: g2._id }), 1);
  assert.equal(await GuestAccessToken.countDocuments({ order: g2._id }), 1);

  // 3) Crash after delivery job, before access token
  const g3 = await Order.create(guestOrderFixture());
  t.mock.method(GuestAccessToken, 'updateOne', async () => { throw new Error('DB outage at token'); }, { times: 1 });
  assert.equal((await postWebhook(paymentPayload(g3, 'SUCCESS', 'c3'))).status, 500);
  assert.equal(await GuestAccessGrant.countDocuments({ order: g3._id }), 1);
  assert.equal(await GuestDeliveryJob.countDocuments({ order: g3._id }), 1);
  assert.equal(await GuestAccessToken.countDocuments({ order: g3._id }), 0);

  const r3 = await reconcilePendingOrders({ orderId: String(g3._id), minAgeMs: 60_000 });
  assert.equal(r3.repaired, 1);
  assert.equal(await GuestDeliveryJob.countDocuments({ order: g3._id }), 1);
  const job3 = await GuestDeliveryJob.findOne({ order: g3._id }).select('+payload');
  const token3 = await GuestAccessToken.findOne({ order: g3._id }).select('+tokenHash');
  assert.ok(job3?.payload && token3);
  const dec3 = decryptGuestSecret(job3.payload, 'delivery-payload', String(job3._id));
  assert.equal(token3.tokenHash, hashGuestToken(dec3.token as string));

  // 4) Subsequent run is a clean no-op, including after job acceptance & payload erasure
  assert.equal((await reconcilePendingOrders({ orderId: String(g3._id), minAgeMs: 60_000 })).repaired, 0);
  await GuestDeliveryJob.updateOne({ _id: job3._id }, { $set: { status: 'accepted' }, $unset: { payload: 1, payloadExpiresAt: 1 } });
  await GuestAccessToken.deleteOne({ _id: token3._id });
  assert.equal((await reconcilePendingOrders({ orderId: String(g3._id), minAgeMs: 60_000 })).repaired, 0);
});

test('full and cumulative partial refunds revoke grants/tokens and cancel unsent jobs; out-of-order replay cannot restore access', async t => {
  // Partial refund preserves access until full amount refunded
  const guest = await Order.create(guestOrderFixture());
  assert.equal((await postWebhook(paymentPayload(guest, 'SUCCESS', 'pay_1'))).status, 200);
  assert.equal((await postWebhook(refundPayload(guest, 5000, 'ref_part_1'))).status, 200);
  assert.equal((await Order.findById(guest._id))?.status, 'paid');
  assert.equal((await GuestAccessGrant.findOne({ order: guest._id }))?.revokedAt, undefined);
  assert.equal((await GuestAccessToken.findOne({ order: guest._id }))?.revokedAt, undefined);
  assert.equal((await GuestDeliveryJob.findOne({ order: guest._id }))?.status, 'queued');

  // Second partial refund reaches total -> full revocation
  assert.equal((await postWebhook(refundPayload(guest, 9900, 'ref_part_2'))).status, 200);
  assert.equal((await Order.findById(guest._id))?.status, 'refunded');
  assert.ok((await GuestAccessGrant.findOne({ order: guest._id }))?.revokedAt);
  assert.ok((await GuestAccessToken.findOne({ order: guest._id }))?.revokedAt);
  const cancelledJob = await GuestDeliveryJob.findOne({ order: guest._id }).select('+payload');
  assert.equal(cancelledJob?.status, 'cancelled');
  assert.equal(cancelledJob?.failureCategory, 'revoked');
  assert.equal(cancelledJob?.payload, undefined);

  // Replaying payment success after refund cannot restore status or create new grants/jobs/tokens
  assert.equal((await postWebhook(paymentPayload(guest, 'SUCCESS', 'pay_1'))).status, 200);
  assert.equal((await Order.findById(guest._id))?.status, 'refunded');
  assert.equal(await GuestAccessGrant.countDocuments({ order: guest._id }), 1);
  assert.equal(await GuestDeliveryJob.countDocuments({ order: guest._id }), 1);
  assert.equal(await GuestAccessToken.countDocuments({ order: guest._id }), 1);
  assert.ok((await GuestAccessGrant.findOne({ order: guest._id }))?.revokedAt);

  // Out-of-order: refund arrives before payment success
  const outOfOrder = await Order.create(guestOrderFixture());
  assert.equal((await postWebhook(refundPayload(outOfOrder, 14900, 'ref_ooo'))).status, 200);
  assert.equal((await postWebhook(paymentPayload(outOfOrder, 'SUCCESS', 'pay_ooo'))).status, 200);
  assert.equal((await Order.findById(outOfOrder._id))?.status, 'refunded');
  assert.equal(await GuestAccessGrant.countDocuments({ order: outOfOrder._id }), 0);
  assert.equal(await GuestDeliveryJob.countDocuments({ order: outOfOrder._id }), 0);
  assert.equal(await GuestAccessToken.countDocuments({ order: outOfOrder._id }), 0);

  // Crash during refund revocation is repaired by reconciliation
  const crashRefund = await Order.create(guestOrderFixture());
  assert.equal((await postWebhook(paymentPayload(crashRefund, 'SUCCESS', 'pay_cr'))).status, 200);
  t.mock.method(GuestAccessGrant, 'updateMany', async () => { throw new Error('DB outage during revocation'); }, { times: 1 });
  t.mock.method(console, 'error', () => {});
  assert.equal((await postWebhook(refundPayload(crashRefund, 14900, 'ref_cr'))).status, 500);
  assert.equal((await Order.findById(crashRefund._id))?.status, 'refunded');
  assert.equal((await GuestAccessGrant.findOne({ order: crashRefund._id }))?.revokedAt, undefined);

  const repaired = await reconcilePendingOrders({ orderId: String(crashRefund._id), minAgeMs: 60_000 });
  assert.equal(repaired.repaired, 1);
  assert.ok((await GuestAccessGrant.findOne({ order: crashRefund._id }))?.revokedAt);
  assert.ok((await GuestAccessToken.findOne({ order: crashRefund._id }))?.revokedAt);
  assert.equal((await GuestDeliveryJob.findOne({ order: crashRefund._id }))?.status, 'cancelled');
});
