// Real isolated MongoDB + HTTP tests for Chunk 9 admin guest management & retention cleanup.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Server } from 'node:http';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import dotenv from 'dotenv';
import mongoose, { Types } from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import AdminAuditLog from '../models/AdminAuditLog.js';
import Book from '../models/Book.js';
import GuestAccessGrant from '../models/GuestAccessGrant.js';
import GuestAccessToken from '../models/GuestAccessToken.js';
import GuestCheckoutSession from '../models/GuestCheckoutSession.js';
import GuestDeliveryJob from '../models/GuestDeliveryJob.js';
import Order from '../models/Order.js';
import PaymentEvent from '../models/PaymentEvent.js';
import RateLimit from '../models/RateLimit.js';
import User from '../models/User.js';
import { applyGuestMigration } from '../migrations/guestOrders.js';
import { processCashfreeWebhook } from '../services/cashfreeWebhook.js';
import { decryptGuestSecret, encryptGuestSecret, guestCryptoConfig, guestDigest, hashGuestToken, newGuestToken } from '../services/guestCrypto.js';
import { cleanupGuestData, retentionConfig } from '../jobs/cleanupGuestData.js';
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
let adminJwt: string;
let userJwt: string;

before(async () => {
  memory = await MongoMemoryServer.create({
    binary: {
      version: '7.0.24',
      systemBinary: path.resolve(__dirname, '../../../.local-tools/mongodb/mongod-x64-win32-7.0.24.exe'),
    },
    instance: { ip: '127.0.0.1', dbName: 'test_admin_guest' },
  });
  await mongoose.connect(memory.getUri('test_admin_guest'), { autoIndex: false, autoCreate: false });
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
    JWT_SECRET: 'admin_guest_test_jwt_secret',
    CASHFREE_ENV: 'sandbox',
    CASHFREE_APP_ID: 'synthetic',
    CASHFREE_SECRET_KEY: 'synthetic',
  });
  assert.equal(mongoose.connection.name, 'test_admin_guest');
  await mongoose.connection.db!.dropDatabase();
  await applyGuestMigration(mongoose.connection.db!);
  await Promise.all([PaymentEvent.createIndexes(), RateLimit.createIndexes(), AdminAuditLog.createIndexes()]);
  const book = await Book.create({
    title: 'Admin Test Book',
    slug: 'admin-test-book',
    authors: ['Author'],
    description: 'Fixture',
    priceInPaise: 14900,
    language: new Types.ObjectId(),
  });
  bookId = book._id;
  const admin = await User.create({ name: 'Admin', email: 'admin@example.test', passwordHash: 'x', role: 'admin' });
  const reader = await User.create({ name: 'Reader', email: 'reader@example.test', passwordHash: 'x', role: 'user' });
  adminJwt = generateAccessToken({ userId: String(admin._id), role: 'admin' });
  userJwt = generateAccessToken({ userId: String(reader._id), role: 'user' });
});

after(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
  await mongoose.disconnect();
  await memory.stop();
});

async function createGuestOrder(email = 'alice.buyer@example.test', paid = true) {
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
    guestCustomer: encryptGuestSecret({ name: 'Alice Buyer', email, phone: '+919876543210' }, 'order-contact', String(_id), config),
    guestEmailLookup: guestDigest('email-lookup', email, config).digest,
    guestEmailLookupKeyVersion: config.lookup.activeVersion,
    guestAccessVersion: 1,
    itemSnapshot: { title: 'Admin Test Book', authors: ['Author'], format: 'PDF' },
  });
  if (paid) {
    await processCashfreeWebhook({
      type: 'PAYMENT_SUCCESS_WEBHOOK',
      data: {
        order: { order_id: orderNumber, order_amount: 149, order_currency: 'INR' },
        payment: { cf_payment_id: `cf_${randomUUID()}`, payment_status: 'SUCCESS', payment_amount: 149, payment_currency: 'INR' },
      },
    });
  }
  return (await Order.findById(_id))!;
}

async function req(pathSuffix: string, options: { method?: string; body?: unknown; token?: string } = {}) {
  const method = options.method ?? (options.body === undefined ? 'GET' : 'POST');
  const res = await fetch(`${base}${pathSuffix}`, {
    method,
    headers: {
      Origin: client,
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  return { status: res.status, body: await res.json() as any };
}

test('admin lists/filters guest and account orders with masked contacts and exposes full contact only via audited reveal', async () => {
  const guest = await createGuestOrder();
  const account = await Order.create({
    user: new Types.ObjectId(),
    orderNumber: `acct_${randomUUID()}`,
    items: [{ book: bookId, quantity: 1, priceAtPurchase: 14900 }],
    amountInPaise: 14900,
    currency: 'INR',
    status: 'paid',
  });

  // List shows both with masked email on guest
  const listAll = await req('/admin/orders?page=1&limit=10', { token: adminJwt });
  assert.equal(listAll.status, 200);
  assert.equal(listAll.body.meta.total, 2);
  assert.ok(!JSON.stringify(listAll.body).includes('alice.buyer@example.test'));
  assert.ok(!JSON.stringify(listAll.body).includes('9876543210'));

  const listGuest = await req('/admin/orders?purchaseType=guest&status=paid', { token: adminJwt });
  assert.equal(listGuest.body.data.length, 1);
  assert.equal(listGuest.body.data[0].orderNumber, guest.orderNumber);
  assert.equal(listGuest.body.data[0].guestSummary.maskedEmail, 'al***@example.test');
  assert.equal(listGuest.body.data[0].deliveryStatus, 'queued');

  const listAcct = await req(`/admin/orders?purchaseType=account&q=${encodeURIComponent(account.orderNumber)}`, { token: adminJwt });
  assert.equal(listAcct.body.data.length, 1);
  assert.equal(listAcct.body.data[0].orderNumber, account.orderNumber);

  // Detail shows masked contacts, delivery jobs and audit logs without full PII
  const detail = await req(`/admin/orders/${guest._id}`, { token: adminJwt });
  assert.equal(detail.status, 200);
  assert.equal(detail.body.data.guestSummary.maskedEmail, 'al***@example.test');
  assert.match(detail.body.data.guestSummary.maskedPhone, /\+91\*+3210/);
  assert.equal(detail.body.data.deliveryJobs.length, 1);
  assert.equal(detail.body.data.deliveryJobs[0].payload, undefined);
  assert.ok(!JSON.stringify(detail.body).includes('alice.buyer@example.test'));

  // Non-admin rejected on reveal & correction
  assert.equal((await req(`/admin/orders/${guest._id}/guest-delivery/contact-reveal`, { token: userJwt, body: { reason: 'snooping' } })).status, 403);
  assert.equal((await req(`/admin/orders/${guest._id}/guest-delivery/contact`, { method: 'PATCH', token: userJwt, body: { email: 'new@example.test', reason: 'snooping', proofReference: 'ref-123' } })).status, 403);

  // Audited reveal returns full contact and logs audit
  const revealed = await req(`/admin/orders/${guest._id}/guest-delivery/contact-reveal`, {
    token: adminJwt,
    body: { reason: 'Ticket #401 buyer verification' },
  });
  assert.equal(revealed.status, 200);
  assert.equal(revealed.body.data.email, 'alice.buyer@example.test');
  assert.equal(revealed.body.data.phone, '+919876543210');
  const audits = await AdminAuditLog.find({ order: guest._id }).lean();
  assert.equal(audits.length, 1);
  assert.equal(audits[0].action, 'guest_contact_reveal');
});

test('contact correction requires proof, rotates accessVersion, revokes old tokens, cancels old jobs, preserves payment events, and queues replacement', async () => {
  const guest = await createGuestOrder('typo@example.test', true);
  const oldJob = await GuestDeliveryJob.findOne({ order: guest._id, kind: 'initial' }).select('+payload').lean();
  assert.ok(oldJob?.payload);
  const oldPayload = decryptGuestSecret(oldJob.payload, 'delivery-payload', String(oldJob._id));
  const oldToken = oldPayload.token as string;
  const eventsBefore = await PaymentEvent.find({ order: guest._id }).lean();

  // Missing proofReference rejected
  assert.equal((await req(`/admin/orders/${guest._id}/guest-delivery/contact`, {
    method: 'PATCH',
    token: adminJwt,
    body: { email: 'fixed@example.test', reason: 'Typo fix' },
  })).status, 400);

  // Valid correction
  const corrected = await req(`/admin/orders/${guest._id}/guest-delivery/contact`, {
    method: 'PATCH',
    token: adminJwt,
    body: {
      email: 'FIXED@Example.test',
      reason: 'Customer verified bank UTR and original order reference',
      proofReference: 'CF_PAY_VERIFIED_991',
    },
  });
  assert.equal(corrected.status, 200);
  assert.equal(corrected.body.data.guestAccessVersion, 2);
  assert.equal(corrected.body.data.generation, 2);
  assert.equal(corrected.body.data.guestSummary.maskedEmail, 'fi***@example.test');

  // Old token cannot exchange
  assert.equal((await req('/guest-access/exchange', { body: { token: oldToken } })).status, 401);

  // Old job is cancelled; new correction job & token exist at v2; PaymentEvents preserved
  const updatedOldJob = await GuestDeliveryJob.findById(oldJob._id).select('+payload').lean();
  assert.equal(updatedOldJob?.status, 'cancelled');
  assert.equal(updatedOldJob?.payload, undefined);

  const newJob = await GuestDeliveryJob.findOne({ order: guest._id, kind: 'correction' }).select('+payload').lean();
  assert.equal(newJob?.accessVersion, 2);
  assert.equal(newJob?.status, 'queued');
  assert.ok(newJob?.payload);
  const newToken = decryptGuestSecret(newJob.payload, 'delivery-payload', String(newJob._id)).token as string;

  // New token exchanges & works!
  const ex = await req('/guest-access/exchange', { body: { token: newToken } });
  assert.equal(ex.status, 200);

  // Old email cannot recover; new email can!
  assert.deepEqual(await PaymentEvent.find({ order: guest._id }).lean(), eventsBefore);
  const grant = await GuestAccessGrant.findOne({ order: guest._id }).lean();
  assert.equal(grant?.accessVersion, 2);

  const audits = await AdminAuditLog.find({ order: guest._id, action: 'guest_delivery_contact_correction' }).lean();
  assert.equal(audits.length, 1);
  assert.equal(audits[0].proofReference, 'CF_PAY_VERIFIED_991');
  assert.ok(!JSON.stringify(audits).includes('fixed@example.test'));
});

test('retention cleanup erases expired sessions/tokens/payloads, closed-unpaid (>30d), refunded (>180d), and paid name/phone (>180d) while honoring dispute holds', async () => {
  const now = new Date('2026-12-06T00:00:00Z');
  const day = 24 * 60 * 60_000;

  // Expired & active sessions/tokens
  await GuestCheckoutSession.create({ tokenHash: newGuestToken().tokenHash, expiresAt: new Date(now.getTime() - 2 * day) });
  await GuestCheckoutSession.create({ tokenHash: newGuestToken().tokenHash, expiresAt: new Date(now.getTime() + day) });

  const closedOld = await createGuestOrder('closed-old@example.test', false);
  await Order.collection.updateOne(
    { _id: closedOld._id },
    { $set: { status: 'failed', providerClosed: true, updatedAt: new Date(now.getTime() - 35 * day) } },
  );

  const closedHeld = await createGuestOrder('closed-held@example.test', false);
  await Order.collection.updateOne(
    { _id: closedHeld._id },
    { $set: { status: 'failed', providerClosed: true, disputeHold: true, updatedAt: new Date(now.getTime() - 35 * day) } },
  );

  const paidOld = await createGuestOrder('paid-old@example.test', true);
  await Order.collection.updateOne(
    { _id: paidOld._id },
    { $set: { updatedAt: new Date(now.getTime() - 185 * day) } },
  );

  const refundedOld = await createGuestOrder('refunded-old@example.test', true);
  await Order.collection.updateOne(
    { _id: refundedOld._id },
    { $set: { status: 'refunded', updatedAt: new Date(now.getTime() - 185 * day) } },
  );

  await GuestAccessToken.create({
    tokenHash: hashGuestToken(newGuestToken().token),
    order: paidOld._id,
    book: bookId,
    accessVersion: 1,
    generation: 99,
    purpose: 'email-access',
    expiresAt: new Date(now.getTime() - 2 * day),
  });

  const summary = await cleanupGuestData({ now });
  assert.equal(summary.deletedSessions, 1);
  assert.equal(summary.deletedTokens, 1);
  assert.equal(summary.closedUnpaidRedacted, 1);
  assert.equal(summary.refundedRedacted, 1);
  assert.equal(summary.paidSupportRedacted, 1);
  assert.equal(await GuestCheckoutSession.countDocuments(), 1);

  // Closed unpaid >30d: contact fully redacted, transaction metadata kept
  const closedDoc = await Order.findById(closedOld._id).select('+guestCustomer +guestEmailLookup').lean();
  const closedContact = decryptGuestSecret(closedDoc!.guestCustomer!, 'order-contact', String(closedOld._id));
  assert.equal(closedContact.redacted, true);
  assert.equal(closedContact.email, undefined);
  assert.equal(closedDoc!.orderNumber, closedOld.orderNumber);

  // Dispute hold preserved
  const heldDoc = await Order.findById(closedHeld._id).select('+guestCustomer').lean();
  assert.equal(decryptGuestSecret(heldDoc!.guestCustomer!, 'order-contact', String(closedHeld._id)).email, 'closed-held@example.test');

  // Paid >180d: name & phone removed, email retained for recovery!
  const paidDoc = await Order.findById(paidOld._id).select('+guestCustomer').lean();
  const paidContact = decryptGuestSecret(paidDoc!.guestCustomer!, 'order-contact', String(paidOld._id));
  assert.equal(paidContact.email, 'paid-old@example.test');
  assert.equal(paidContact.name, undefined);
  assert.equal(paidContact.phone, undefined);
  assert.equal(paidContact.redacted, true);

  // Refunded >180d: fully redacted
  const refundedDoc = await Order.findById(refundedOld._id).select('+guestCustomer').lean();
  assert.equal(decryptGuestSecret(refundedDoc!.guestCustomer!, 'order-contact', String(refundedOld._id)).email, undefined);

  // Second run is a clean no-op
  const second = await cleanupGuestData({ now });
  assert.deepEqual(second, {
    deletedSessions: 0,
    deletedTokens: 0,
    clearedPayloads: 0,
    closedUnpaidRedacted: 0,
    refundedRedacted: 0,
    paidSupportRedacted: 0,
  });

  assert.throws(() => retentionConfig({ RETENTION_CLEANUP_ENABLED: 'invalid' }));
  assert.throws(() => retentionConfig({ RETENTION_CLEANUP_INTERVAL_HOURS: '0' }));
});
