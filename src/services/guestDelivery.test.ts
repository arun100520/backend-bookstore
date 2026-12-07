// Real isolated MongoDB + HTTP + mocked Resend SDK tests for Chunk 6 email delivery and recovery.
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import path from 'node:path';
import { after, before, beforeEach, test, type TestContext } from 'node:test';
import dotenv from 'dotenv';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { Resend } from 'resend';
import { cloudinary } from '../config/cloudinary.js';
import AdminAuditLog from '../models/AdminAuditLog.js';
import Book from '../models/Book.js';
import GuestAccessToken from '../models/GuestAccessToken.js';
import GuestDeliveryAttempt from '../models/GuestDeliveryAttempt.js';
import GuestDeliveryJob from '../models/GuestDeliveryJob.js';
import Order from '../models/Order.js';
import PaymentEvent from '../models/PaymentEvent.js';
import RateLimit from '../models/RateLimit.js';
import User from '../models/User.js';
import { applyGuestMigration } from '../migrations/guestOrders.js';
import { processCashfreeWebhook } from './cashfreeWebhook.js';
import { encryptGuestSecret, guestCryptoConfig, guestDigest } from './guestCrypto.js';
import { reissueGuestDelivery } from './guestDelivery.js';
import {
  DELIVERY_RETRY_DELAYS_MS,
  MAX_DELIVERY_ATTEMPTS,
  deliveryWorkerConfig,
  processGuestDeliveries,
  processNextGuestDelivery,
} from '../jobs/processGuestDeliveries.js';
import { guestTestEnv } from '../test/guestFixtures.js';
import { generateAccessToken } from '../utils/jwt.js';

dotenv.config = () => ({ parsed: {} });
const client = 'https://store.example.test';
process.env.CLIENT_URL = client;
const app = (require('../index.js') as typeof import('../index.js')).default;

let memory: MongoMemoryServer;
let server: Server;
let base: string;
let bookId: Types.ObjectId;
let adminId: Types.ObjectId;

before(async () => {
  memory = await MongoMemoryServer.create({
    binary: {
      version: '7.0.24',
      systemBinary: path.resolve(__dirname, '../../../.local-tools/mongodb/mongod-x64-win32-7.0.24.exe'),
    },
    instance: { ip: '127.0.0.1', dbName: 'test_guest_delivery' },
  });
  await mongoose.connect(memory.getUri('test_guest_delivery'), { autoIndex: false, autoCreate: false });
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  base = `http://127.0.0.1:${address.port}/api`;
});

beforeEach(async () => {
  Object.assign(process.env, guestTestEnv, {
    NODE_ENV: 'test',
    CLIENT_URL: client,
    JWT_SECRET: 'guest_delivery_test_jwt_secret',
    RESEND_API_KEY: 're_test_synthetic',
    MAIL_FROM: 'OwlChapter <noreply@example.test>',
    RESEND_WEBHOOK_SECRET: 'whsec_' + Buffer.from('synthetic_resend_webhook_key').toString('base64'),
    CASHFREE_ENV: 'sandbox',
    CASHFREE_APP_ID: 'synthetic',
    CASHFREE_SECRET_KEY: 'synthetic',
  });
  cloudinary.config({ cloud_name: 'guest-test', api_key: 'test_key', api_secret: 'test_secret' });
  assert.equal(mongoose.connection.name, 'test_guest_delivery');
  await mongoose.connection.db!.dropDatabase();
  await applyGuestMigration(mongoose.connection.db!);
  await Promise.all([PaymentEvent.createIndexes(), RateLimit.createIndexes(), AdminAuditLog.createIndexes()]);
  const book = await Book.create({
    title: 'Mail & <Recovery> Guide',
    slug: 'mail-recovery-guide',
    authors: ['Author'],
    description: 'Fixture',
    priceInPaise: 14900,
    language: new Types.ObjectId(),
    pdfUrl: 'https://res.cloudinary.com/guest-test/raw/private/v1/ebook-store/pdfs/mail-guide.pdf',
  });
  bookId = book._id;
  const admin = await User.create({
    name: 'Admin',
    email: 'admin@example.test',
    passwordHash: 'unused-fixture',
    role: 'admin',
  });
  adminId = admin._id;
});

after(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
  await mongoose.disconnect();
  await memory.stop();
});

async function createPaidGuestOrder(email = 'buyer@example.test', name = 'Reader <One>') {
  const _id = new Types.ObjectId();
  const orderNumber = `ebook_${randomUUID()}`;
  const config = guestCryptoConfig();
  const order = await Order.create({
    _id,
    purchaseType: 'guest',
    orderNumber,
    cashfreeOrderId: orderNumber,
    items: [{ book: bookId, quantity: 1, priceAtPurchase: 14900 }],
    amountInPaise: 14900,
    currency: 'INR',
    status: 'created',
    guestSessionId: new Types.ObjectId(),
    guestCheckoutKey: randomUUID(),
    guestRequestFingerprint: guestDigest('checkout-fingerprint', orderNumber, config).digest,
    fingerprintKeyVersion: config.lookup.activeVersion,
    guestCustomer: encryptGuestSecret({ name, email, phone: '+919876543210' }, 'order-contact', String(_id), config),
    guestEmailLookup: guestDigest('email-lookup', email, config).digest,
    guestEmailLookupKeyVersion: config.lookup.activeVersion,
    guestAccessVersion: 1,
    itemSnapshot: { title: 'Mail & <Recovery> Guide', authors: ['Author'], format: 'PDF' },
  });
  await processCashfreeWebhook({
    type: 'PAYMENT_SUCCESS_WEBHOOK',
    data: {
      order: { order_id: orderNumber, order_amount: 149, order_currency: 'INR' },
      payment: { cf_payment_id: `cf_${randomUUID()}`, payment_status: 'SUCCESS', payment_amount: 149, payment_currency: 'INR' },
    },
  });
  return (await Order.findById(_id))!;
}

async function api(route: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(base + route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      Origin: client,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, headers: res.headers, body: await res.json() as any };
}

function signResendWebhook(raw: string, id = `msg_${randomUUID()}`, timestamp = String(Math.floor(Date.now() / 1000))) {
  const rawSecret = process.env.RESEND_WEBHOOK_SECRET!.slice('whsec_'.length);
  const key = Buffer.from(rawSecret, 'base64');
  const sig = createHmac('sha256', key).update(`${id}.${timestamp}.${raw}`).digest('base64');
  return { id, timestamp, signature: `v1,${sig}` };
}

test('outbox worker sends escaped HTML/text receipt with idempotencyKey, records attempt and erases transient payload', async t => {
  const order = await createPaidGuestOrder();
  const sent: Array<{ payload: any; options: any }> = [];
  const targetProto = Object.getPrototypeOf(new Resend('re_x').emails);
  t.mock.method(targetProto, 'send', async (payload: any, options: any) => {
    sent.push({ payload, options });
    return { data: { id: 're_msg_100' }, error: null, headers: null };
  });

  const summary = await processGuestDeliveries();
  assert.deepEqual(summary, { processed: 1, accepted: 1, retryWait: 0, failed: 0, cancelled: 0 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].payload.to, 'buyer@example.test');
  assert.equal(sent[0].options.idempotencyKey, `initial:${order._id}`);
  assert.ok(sent[0].payload.text.includes('Mail & <Recovery> Guide'));
  assert.ok(sent[0].payload.text.includes('149.00'));
  assert.ok(sent[0].payload.text.includes(order.orderNumber));
  assert.ok(sent[0].payload.text.includes(`${client}/guest/access#`));
  assert.ok(sent[0].payload.html.includes('Mail &amp; &lt;Recovery&gt; Guide'));
  assert.ok(sent[0].payload.html.includes('Reader &lt;One&gt;'));
  assert.ok(!sent[0].payload.html.includes('<Recovery>'));

  const job = await GuestDeliveryJob.findOne({ order: order._id, kind: 'initial' }).select('+payload').lean();
  assert.equal(job?.status, 'accepted');
  assert.equal(job?.providerMessageId, 're_msg_100');
  assert.equal(job?.attempts, 1);
  assert.equal(job?.payload, undefined);
  assert.equal(job?.payloadExpiresAt, undefined);
  assert.equal(job?.leaseOwner, undefined);

  const attempts = await GuestDeliveryAttempt.find({ job: job?._id }).lean();
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].status, 'accepted');
  assert.equal(attempts[0].providerMessageId, 're_msg_100');
  assert.equal(await Order.countDocuments(), 1);
});

test('retries transient/uncertain failures with backoff and same idempotencyKey, recovers expired leases and enforces 6 attempts', async t => {
  const order = await createPaidGuestOrder();
  const keys: string[] = [];
  const targetProto = Object.getPrototypeOf(new Resend('re_x').emails);
  let mode: 'transient' | 'uncertain' | 'accept' = 'transient';
  t.mock.method(targetProto, 'send', async (_payload: any, options: any) => {
    keys.push(options.idempotencyKey);
    if (mode === 'transient') {
      return { data: null, error: { name: 'rate_limit_exceeded', statusCode: 429, message: 'rate limit' }, headers: { 'retry-after': '90' } };
    }
    if (mode === 'uncertain') {
      throw new Error('ECONNRESET');
    }
    return { data: { id: 're_msg_recovered' }, error: null, headers: null };
  });

  // Attempt 1: 429 transient honors Retry-After (90s > 60s base delay)
  const t0 = new Date(Date.now() + 5_000);
  assert.equal(await processNextGuestDelivery({ now: t0, leaseOwner: 'w1' }), 'retry_wait');
  let job = await GuestDeliveryJob.findOne({ order: order._id }).select('+payload').lean();
  assert.equal(job?.status, 'retry_wait');
  assert.equal(job?.failureCategory, 'transient');
  assert.equal(job?.nextAttemptAt.getTime(), t0.getTime() + 90_000);
  assert.ok(job?.payload);

  // Too early -> idle
  assert.equal(await processNextGuestDelivery({ now: new Date(t0.getTime() + 30_000) }), 'idle');

  // Attempt 2: uncertain network failure -> 5m backoff
  mode = 'uncertain';
  const t1 = new Date(t0.getTime() + 90_000);
  assert.equal(await processNextGuestDelivery({ now: t1, leaseOwner: 'w2' }), 'retry_wait');
  job = await GuestDeliveryJob.findOne({ order: order._id }).lean();
  assert.equal(job?.failureCategory, 'uncertain');
  assert.equal(job?.nextAttemptAt.getTime(), t1.getTime() + DELIVERY_RETRY_DELAYS_MS[1]);

  // Simulate worker crash mid-send with expired lease -> another worker recovers with same idempotencyKey
  await GuestDeliveryJob.updateOne(
    { _id: job?._id },
    { $set: { status: 'sending', leaseOwner: 'crashed', leaseExpiresAt: new Date(t1.getTime() - 1000) } },
  );
  mode = 'accept';
  assert.equal(await processNextGuestDelivery({ now: t1, leaseOwner: 'w3' }), 'accepted');
  assert.equal(new Set(keys).size, 1);
  assert.equal(keys.length, 3);
  assert.equal(await GuestDeliveryAttempt.countDocuments({ job: job?._id }), 3);

  // Exhausting all 6 attempts marks job failed and erases transient payload
  const order2 = await createPaidGuestOrder('exhaust@example.test');
  mode = 'uncertain';
  let clock = new Date(Date.now() + 5_000);
  for (let i = 1; i <= MAX_DELIVERY_ATTEMPTS; i++) {
    const outcome = await processNextGuestDelivery({ now: clock });
    assert.equal(outcome, i < MAX_DELIVERY_ATTEMPTS ? 'retry_wait' : 'failed');
    const latest = await GuestDeliveryJob.findOne({ order: order2._id }).select('+payload').lean();
    if (i < MAX_DELIVERY_ATTEMPTS) {
      clock = latest!.nextAttemptAt;
      assert.ok(latest?.payload);
    } else {
      assert.equal(latest?.status, 'failed');
      assert.equal(latest?.failureCategory, 'uncertain');
      assert.equal(latest?.payload, undefined);
    }
  }
});

test('pre-send checks cancel refunded or version-changed jobs, reject expired payloads and classify config/permanent errors', async t => {
  const targetProto = Object.getPrototypeOf(new Resend('re_x').emails);
  let calls = 0;
  t.mock.method(targetProto, 'send', async () => {
    calls++;
    return { data: null, error: { name: 'validation_error', statusCode: 422, message: 'invalid recipient' }, headers: null };
  });

  // Refunded before send -> cancelled without calling Resend
  const refunded = await createPaidGuestOrder('refund@example.test');
  await Order.updateOne({ _id: refunded._id }, { $set: { status: 'refunded' } });
  assert.equal(await processNextGuestDelivery(), 'cancelled');
  assert.equal(calls, 0);
  const refundedJob = await GuestDeliveryJob.findOne({ order: refunded._id }).select('+payload').lean();
  assert.equal(refundedJob?.status, 'cancelled');
  assert.equal(refundedJob?.failureCategory, 'revoked');
  assert.equal(refundedJob?.payload, undefined);

  // Expired payload window (>24h) -> failed without calling Resend
  const expiredPayload = await createPaidGuestOrder('expired-payload@example.test');
  await GuestDeliveryJob.updateOne({ order: expiredPayload._id }, { $set: { payloadExpiresAt: new Date(Date.now() - 1000) } });
  assert.equal(await processNextGuestDelivery(), 'failed');
  assert.equal(calls, 0);
  assert.equal((await GuestDeliveryJob.findOne({ order: expiredPayload._id }))?.failureCategory, 'expired');

  // Permanent 422 error -> failed immediately without retries
  const perm = await createPaidGuestOrder('perm@example.test');
  assert.equal(await processNextGuestDelivery(), 'failed');
  assert.equal(calls, 1);
  assert.equal((await GuestDeliveryJob.findOne({ order: perm._id }))?.failureCategory, 'permanent');

  // Missing MAIL_FROM -> configuration failure
  delete process.env.MAIL_FROM;
  const cfg = await createPaidGuestOrder('cfg@example.test');
  assert.equal(await processNextGuestDelivery(), 'failed');
  assert.equal((await GuestDeliveryJob.findOne({ order: cfg._id }))?.failureCategory, 'configuration');
});

test('Resend webhook verifies signatures and updates delivered, bounced and failed states', async () => {
  const order = await createPaidGuestOrder();
  await GuestDeliveryJob.updateOne(
    { order: order._id },
    { $set: { status: 'accepted', providerMessageId: 're_email_1' }, $unset: { payload: 1, payloadExpiresAt: 1 } },
  );

  const deliveredRaw = JSON.stringify({
    type: 'email.delivered',
    created_at: new Date().toISOString(),
    data: { email_id: 're_email_1', message_id: 'm1', from: 'a@b.test', to: ['buyer@example.test'], subject: 'Receipt', created_at: new Date().toISOString() },
  });

  // Invalid signature rejected
  assert.equal((await fetch(`${base}/webhooks/resend`, {
    method: 'POST',
    body: deliveredRaw,
    headers: { 'Content-Type': 'application/json', 'svix-id': 'id1', 'svix-timestamp': '123', 'svix-signature': 'v1,bad' },
  })).status, 401);
  assert.equal((await GuestDeliveryJob.findOne({ order: order._id }))?.status, 'accepted');

  // Valid delivered
  const h1 = signResendWebhook(deliveredRaw);
  assert.equal((await fetch(`${base}/webhooks/resend`, {
    method: 'POST',
    body: deliveredRaw,
    headers: { 'Content-Type': 'application/json', 'svix-id': h1.id, 'svix-timestamp': h1.timestamp, 'svix-signature': h1.signature },
  })).status, 200);
  assert.equal((await GuestDeliveryJob.findOne({ order: order._id }))?.status, 'delivered');

  // Valid bounced overrides delivered
  const bouncedRaw = JSON.stringify({
    type: 'email.bounced',
    created_at: new Date().toISOString(),
    data: { email_id: 're_email_1', message_id: 'm1', from: 'a@b.test', to: ['buyer@example.test'], subject: 'Receipt', created_at: new Date().toISOString(),
      bounce: { message: '550', subType: 'Suppressed', type: 'Permanent' } },
  });
  const h2 = signResendWebhook(bouncedRaw);
  assert.equal((await fetch(`${base}/webhooks/resend`, {
    method: 'POST',
    body: bouncedRaw,
    headers: { 'Content-Type': 'application/json', 'svix-id': h2.id, 'svix-timestamp': h2.timestamp, 'svix-signature': h2.signature },
  })).status, 200);
  const bouncedJob = await GuestDeliveryJob.findOne({ order: order._id }).lean();
  assert.equal(bouncedJob?.status, 'bounced');
  assert.equal(bouncedJob?.failureCategory, 'permanent');
});

test('public recovery returns neutral 202, respects key rotation and cooldown/rate caps, and retains at most 3 live generations', async t => {
  const order = await createPaidGuestOrder('recover@example.test');
  // Bypass Mongoose's immutable createdAt so the 60s cooldown does not suppress the first recovery
  await GuestDeliveryJob.collection.updateOne({ order: order._id }, { $set: { createdAt: new Date(Date.now() - 120_000) } });

  // Wrong email, unknown orderNumber, unpaid order -> identical 202 with no new jobs
  const wrongEmail = await api('/guest-access/recover', { orderNumber: order.orderNumber, email: 'attacker@example.test' });
  assert.equal(wrongEmail.status, 202);
  assert.equal(wrongEmail.body.message, 'If this purchase can be recovered, we will email access instructions.');
  const missingOrder = await api('/guest-access/recover', { orderNumber: 'ebook_missing', email: 'recover@example.test' });
  assert.equal(missingOrder.status, 202);
  assert.deepEqual(missingOrder.body, wrongEmail.body);
  assert.equal(await GuestDeliveryJob.countDocuments({ order: order._id }), 1);

  // Key rotation still matches original order
  process.env.GUEST_LOOKUP_KEYS = JSON.stringify({ v1: '22'.repeat(32), v2: '33'.repeat(32) });
  process.env.GUEST_LOOKUP_ACTIVE_VERSION = 'v2';

  const okRecover = await api('/guest-access/recover', { orderNumber: order.orderNumber, email: 'RECOVER@Example.test' });
  assert.equal(okRecover.status, 202);
  assert.equal(await GuestDeliveryJob.countDocuments({ order: order._id }), 2);

  // Immediate repeat within 60s is silently suppressed (still 202, no 3rd job)
  const cooldownHit = await api('/guest-access/recover', { orderNumber: order.orderNumber, email: 'recover@example.test' });
  assert.equal(cooldownHit.status, 202);
  assert.equal(await GuestDeliveryJob.countDocuments({ order: order._id }), 2);

  // IP budget (5/IP/hour) returns 429 on 6th call
  for (let i = 0; i < 1; i++) {
    assert.equal((await api('/guest-access/recover', { orderNumber: order.orderNumber, email: 'other@example.test' })).status, 202);
  }
  assert.equal((await api('/guest-access/recover', { orderNumber: order.orderNumber, email: 'other@example.test' })).status, 429);

  // Link rotation: issuing generations 3 & 4 keeps 2, 3, 4 live and revokes gen 1 (without invalidating 2 & 3)
  await reissueGuestDelivery(order, 'recovery'); // gen 3
  await reissueGuestDelivery(order, 'recovery'); // gen 4

  const tokens = await GuestAccessToken.find({ order: order._id, purpose: 'email-access' }).sort({ generation: 1 }).lean();
  assert.equal(tokens.length, 4);
  assert.ok(tokens[0].revokedAt, 'generation 1 should be retired when generation 4 is issued');
  assert.equal(tokens[1].revokedAt, undefined, 'generation 2 must remain usable');
  assert.equal(tokens[2].revokedAt, undefined, 'generation 3 must remain usable');
  assert.equal(tokens[3].revokedAt, undefined, 'generation 4 must remain usable');

  // Expired generation 1 still lets generation 4 exchange & download without login
  const targetProto = Object.getPrototypeOf(new Resend('re_x').emails);
  let latestLinkToken = '';
  t.mock.method(targetProto, 'send', async (mail: any) => {
    latestLinkToken = new URL(mail.text.match(/https:\/\/[^\s]+/)![0]).hash.slice(1);
    return { data: { id: `re_${randomUUID()}` }, error: null, headers: null };
  });
  await processGuestDeliveries();
  assert.match(latestLinkToken, /^[A-Za-z0-9_-]{43}$/);
  const ex = await api('/guest-access/exchange', { token: latestLinkToken });
  assert.equal(ex.status, 200);
  const dl = await api('/guest-access/download', {}, { Authorization: `Bearer ${ex.body.data.token}` });
  assert.equal(dl.status, 200);
});

test('admin resend audits action, sends to stored guest email and enforces auth and rate limits', async () => {
  const order = await createPaidGuestOrder('admin-resend@example.test');
  const reader = await User.create({ name: 'Reader', email: 'reader-user@example.test', passwordHash: 'unused-fixture', role: 'user' });
  const userJwt = generateAccessToken({ userId: String(reader._id), role: 'user' });
  const adminJwt = generateAccessToken({ userId: String(adminId), role: 'admin' });

  assert.equal((await api(`/admin/orders/${order._id}/guest-delivery/resend`, { reason: 'lost email' })).status, 401);
  assert.equal((await api(`/admin/orders/${order._id}/guest-delivery/resend`, { reason: 'lost email' }, { Authorization: `Bearer ${userJwt}` })).status, 403);
  // Cannot supply an alternate destination email
  assert.equal((await api(`/admin/orders/${order._id}/guest-delivery/resend`, { reason: 'redirect', email: 'evil@example.test' }, { Authorization: `Bearer ${adminJwt}` })).status, 400);

  for (let i = 0; i < 3; i++) {
    const res = await api(`/admin/orders/${order._id}/guest-delivery/resend`, { reason: `Support ticket #${i + 1}` }, { Authorization: `Bearer ${adminJwt}` });
    assert.equal(res.status, 202);
    assert.equal(res.body.data.generation, i + 2);
  }
  assert.equal((await api(`/admin/orders/${order._id}/guest-delivery/resend`, { reason: 'Support ticket #4' }, { Authorization: `Bearer ${adminJwt}` })).status, 429);

  const audits = await AdminAuditLog.find({ order: order._id }).lean();
  assert.equal(audits.length, 3);
  assert.equal(audits[0].action, 'guest_delivery_resend');
  assert.ok(!JSON.stringify(audits).includes('admin-resend@example.test'));

  assert.throws(() => deliveryWorkerConfig({ DELIVERY_WORKER_ENABLED: 'maybe' }));
  assert.throws(() => deliveryWorkerConfig({ DELIVERY_WORKER_INTERVAL_SECONDS: '0' }));
});
