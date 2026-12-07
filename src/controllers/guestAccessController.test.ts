// Real isolated MongoDB + HTTP tests for Chunk 5 guest status, token exchange and PDF download.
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
import { cloudinary } from '../config/cloudinary.js';
import Book from '../models/Book.js';
import GuestAccessGrant from '../models/GuestAccessGrant.js';
import GuestAccessToken from '../models/GuestAccessToken.js';
import GuestDeliveryJob from '../models/GuestDeliveryJob.js';
import Order from '../models/Order.js';
import PaymentEvent from '../models/PaymentEvent.js';
import RateLimit from '../models/RateLimit.js';
import { applyGuestMigration } from '../migrations/guestOrders.js';
import { decryptGuestSecret, hashGuestToken, newGuestToken } from '../services/guestCrypto.js';
import { guestTestEnv } from '../test/guestFixtures.js';
import { generateAccessToken } from '../utils/jwt.js';

dotenv.config = () => ({ parsed: {} });
const client = 'https://store.example.test';
process.env.CLIENT_URL = client;
const app = (require('../index.js') as typeof import('../index.js')).default;

let memory: MongoMemoryServer;
let server: Server;
let base: string;
let bookId: string;

const customer = { name: 'Guest Reader', email: 'guest-reader@example.test', phone: '+919876543210' };

before(async () => {
  memory = await MongoMemoryServer.create({
    binary: {
      version: '7.0.24',
      systemBinary: path.resolve(__dirname, '../../../.local-tools/mongodb/mongod-x64-win32-7.0.24.exe'),
    },
    instance: { ip: '127.0.0.1', dbName: 'test_guest_access' },
  });
  await mongoose.connect(memory.getUri('test_guest_access'), { autoIndex: false, autoCreate: false });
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
    JWT_SECRET: 'guest_access_test_jwt_secret',
    GUEST_CHECKOUT_ENABLED: 'true',
    CASHFREE_ENV: 'sandbox',
    CASHFREE_APP_ID: 'synthetic',
    CASHFREE_SECRET_KEY: 'access_test_webhook_secret',
  });
  cloudinary.config({ cloud_name: 'guest-test', api_key: 'test_key', api_secret: 'test_secret' });
  assert.equal(mongoose.connection.name, 'test_guest_access');
  await mongoose.connection.db!.dropDatabase();
  await applyGuestMigration(mongoose.connection.db!);
  await Promise.all([PaymentEvent.createIndexes(), RateLimit.createIndexes()]);
  const book = await Book.create({
    title: 'Protected Guide',
    slug: 'protected-guide',
    authors: ['Author One'],
    description: 'Protected PDF book',
    priceInPaise: 14900,
    language: new Types.ObjectId(),
    pdfUrl: 'https://res.cloudinary.com/guest-test/raw/private/v1/ebook-store/pdfs/protected-guide.pdf',
  });
  bookId = String(book._id);
});

after(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
  await mongoose.disconnect();
  await memory.stop();
});

async function api(route: string, options: { method?: 'GET' | 'POST'; body?: unknown; token?: string; headers?: Record<string, string> } = {}) {
  const method = options.method ?? (options.body === undefined ? 'GET' : 'POST');
  const response = await fetch(base + route, {
    method,
    headers: {
      Origin: client,
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      ...options.headers,
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  return { status: response.status, headers: response.headers, body: await response.json() as any };
}

async function createPaidGuestPurchase(t: TestContext) {
  t.mock.method(Cashfree.prototype, 'PGCreateOrder', async (params: { order_id?: string }) => ({
    data: {
      order_id: params.order_id,
      order_amount: 149,
      order_currency: 'INR',
      order_status: 'ACTIVE',
      payment_session_id: `session_${params.order_id}`,
    },
  }));
  const sess = await api('/guest-checkout/sessions', { body: {} });
  assert.equal(sess.status, 201);
  const sessionToken = sess.body.data.token as string;
  const created = await api('/guest-checkout/orders', {
    token: sessionToken,
    headers: { 'Idempotency-Key': randomUUID() },
    body: { bookId, customer, expectedAmountInPaise: 14900 },
  });
  assert.equal(created.status, 201);
  const orderId = created.body.data.orderId as string;
  const order = await Order.findById(orderId).lean();
  assert.ok(order);

  const raw = JSON.stringify({
    type: 'PAYMENT_SUCCESS_WEBHOOK',
    data: {
      order: { order_id: order.cashfreeOrderId, order_amount: 149, order_currency: 'INR' },
      payment: { cf_payment_id: `pay_${randomUUID()}`, payment_status: 'SUCCESS', payment_amount: 149, payment_currency: 'INR' },
    },
  });
  const ts = String(Date.now());
  const sig = createHmac('sha256', 'access_test_webhook_secret').update(ts).update(raw).digest('base64');
  const wh = await fetch(`${base}/webhooks/cashfree`, {
    method: 'POST',
    body: raw,
    headers: { 'Content-Type': 'application/json', 'x-webhook-timestamp': ts, 'x-webhook-signature': sig },
  });
  assert.equal(wh.status, 200);

  const job = await GuestDeliveryJob.findOne({ order: orderId, kind: 'initial' }).select('+payload').lean();
  assert.ok(job?.payload);
  const payload = decryptGuestSecret(job.payload, 'delivery-payload', String(job._id));
  return { sessionToken, orderId, orderNumber: order.orderNumber, cashfreeOrderId: order.cashfreeOrderId!, emailToken: payload.token as string };
}

test('scoped guest order status returns minimal state without provider I/O and blocks other sessions/accounts', async t => {
  const { sessionToken, orderId, orderNumber } = await createPaidGuestPurchase(t);
  const fetchSpy = t.mock.method(Cashfree.prototype, 'PGFetchOrder', async () => {
    throw new Error('Status polling must not call Cashfree');
  });

  // Works even when new guest checkouts are disabled
  delete process.env.GUEST_CHECKOUT_ENABLED;
  const statusRes = await api(`/guest-checkout/orders/${orderId}`, { token: sessionToken });
  assert.equal(statusRes.status, 200);
  assert.equal(fetchSpy.mock.callCount(), 0);
  assert.equal(statusRes.headers.get('cache-control'), 'no-store');
  assert.equal(statusRes.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(statusRes.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.deepEqual(Object.keys(statusRes.body.data).sort(), [
    'amountInPaise', 'book', 'currency', 'deliveryStatus', 'orderId', 'orderNumber', 'providerClosed', 'status', 'updatedAt',
  ]);
  assert.equal(statusRes.body.data.orderNumber, orderNumber);
  assert.equal(statusRes.body.data.status, 'paid');
  assert.equal(statusRes.body.data.deliveryStatus, 'queued');
  assert.deepEqual(statusRes.body.data.book, { title: 'Protected Guide', format: 'PDF' });
  for (const leaked of ['guest-reader@example.test', '9876543210', 'Guest Reader', 'pdfUrl', 'tokenHash']) {
    assert.ok(!JSON.stringify(statusRes.body).includes(leaked));
  }

  // Another guest session, malformed ID, unknown ID, and account JWT cannot read it
  process.env.GUEST_CHECKOUT_ENABLED = 'true';
  const otherSess = (await api('/guest-checkout/sessions', { body: {} })).body.data.token as string;
  assert.equal((await api(`/guest-checkout/orders/${orderId}`, { token: otherSess })).status, 404);
  assert.equal((await api(`/guest-checkout/orders/${new Types.ObjectId()}`, { token: sessionToken })).status, 404);
  assert.equal((await api('/guest-checkout/orders/not-an-id', { token: sessionToken })).status, 404);
  const accountJwt = generateAccessToken({ userId: String(new Types.ObjectId()), role: 'user' });
  assert.equal((await api(`/guest-checkout/orders/${orderId}`, { token: accountJwt })).status, 401);
  assert.equal((await api(`/guest-checkout/orders/${orderId}`)).status, 401);

  // Account order cannot be read via guest status
  const accountOrder = await Order.create({
    user: new Types.ObjectId(),
    orderNumber: `acct_${randomUUID()}`,
    items: [{ book: new Types.ObjectId(bookId), quantity: 1, priceAtPurchase: 14900 }],
    amountInPaise: 14900,
    currency: 'INR',
    status: 'paid',
  });
  assert.equal((await api(`/guest-checkout/orders/${accountOrder._id}`, { token: sessionToken })).status, 404);
});

test('email link exchange and download issue a signed PDF URL without login, even when book is deactivated or guest checkout disabled', async t => {
  const { sessionToken, emailToken } = await createPaidGuestPurchase(t);

  // GET requests (e.g., email link scanners) never exchange or download
  assert.equal((await api('/guest-access/exchange', { method: 'GET' })).status, 404);
  assert.equal((await api('/guest-access/download', { method: 'GET', token: emailToken })).status, 404);

  // Checkout session token cannot be exchanged or used as a download bearer
  assert.equal((await api('/guest-access/exchange', { body: { token: sessionToken } })).status, 401);
  assert.equal((await api('/guest-access/download', { token: sessionToken, body: {} })).status, 401);
  // Email-access token cannot be used directly on /download
  assert.equal((await api('/guest-access/download', { token: emailToken, body: {} })).status, 401);

  // Disable new guest checkouts and deactivate book: paid recipient can still access
  delete process.env.GUEST_CHECKOUT_ENABLED;
  await Book.updateOne({ _id: bookId }, { $set: { isActive: false } });

  const exchanged = await api('/guest-access/exchange', { body: { token: emailToken } });
  assert.equal(exchanged.status, 200);
  assert.equal(exchanged.headers.get('cache-control'), 'no-store');
  assert.equal(exchanged.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(exchanged.headers.get('x-robots-tag'), 'noindex, nofollow');
  const downloadToken = exchanged.body.data.token as string;
  assert.match(downloadToken, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(exchanged.body.data.book, { title: 'Protected Guide', format: 'PDF' });
  const ttlMs = new Date(exchanged.body.data.expiresAt).getTime() - Date.now();
  assert.ok(ttlMs > 14 * 60_000 && ttlMs <= 15 * 60_000 + 5_000);

  // Download-session token cannot be re-exchanged
  assert.equal((await api('/guest-access/exchange', { body: { token: downloadToken } })).status, 401);
  // Extra fields (e.g. attempting to request another bookId) are rejected
  assert.equal((await api('/guest-access/download', { token: downloadToken, body: { bookId } })).status, 400);

  const downloaded = await api('/guest-access/download', { token: downloadToken, body: {} });
  assert.equal(downloaded.status, 200);
  assert.equal(downloaded.headers.get('cache-control'), 'no-store');
  const signedUrl = new URL(downloaded.body.data.url as string);
  assert.equal(signedUrl.hostname, 'api.cloudinary.com');
  assert.ok(signedUrl.searchParams.get('signature'));
  const pdfTtl = new Date(downloaded.body.data.expiresAt).getTime() - Date.now();
  assert.ok(pdfTtl > 4 * 60_000 && pdfTtl <= 5 * 60_000 + 5_000);

  // Email link remains exchangeable on another device within 7 days
  const secondExchange = await api('/guest-access/exchange', { body: { token: emailToken } });
  assert.equal(secondExchange.status, 200);
  assert.notEqual(secondExchange.body.data.token, downloadToken);
});

test('expired, guessed, revoked, version-mismatched, unpaid and refunded orders cannot exchange or download', async t => {
  const { orderId, cashfreeOrderId, emailToken } = await createPaidGuestPurchase(t);
  const validExchange = await api('/guest-access/exchange', { body: { token: emailToken } });
  assert.equal(validExchange.status, 200);
  const downloadToken = validExchange.body.data.token as string;

  // Guessed / malformed tokens
  assert.equal((await api('/guest-access/exchange', { body: { token: 'bad-token' } })).status, 401);
  assert.equal((await api('/guest-access/exchange', { body: { token: newGuestToken().token } })).status, 401);
  assert.equal((await api('/guest-access/download', { token: newGuestToken().token, body: {} })).status, 401);

  // Access version mismatch (simulating email correction revocation)
  await Order.updateOne({ _id: orderId }, { $set: { guestAccessVersion: 2 } });
  assert.equal((await api('/guest-access/exchange', { body: { token: emailToken } })).status, 401);
  assert.equal((await api('/guest-access/download', { token: downloadToken, body: {} })).status, 401);
  await Order.updateOne({ _id: orderId }, { $set: { guestAccessVersion: 1 } });

  // Unpaid status cannot obtain download session or PDF
  await Order.updateOne({ _id: orderId }, { $set: { status: 'created' } });
  assert.equal((await api('/guest-access/exchange', { body: { token: emailToken } })).status, 401);
  assert.equal((await api('/guest-access/download', { token: downloadToken, body: {} })).status, 401);
  await Order.updateOne({ _id: orderId }, { $set: { status: 'paid' } });

  // Full refund webhook revokes both exchange and already-issued download session
  const rawRefund = JSON.stringify({
    type: 'REFUND_STATUS_WEBHOOK',
    data: {
      refund: {
        cf_refund_id: `ref_${randomUUID()}`,
        order_id: cashfreeOrderId,
        refund_amount: 149,
        refund_currency: 'INR',
        refund_status: 'SUCCESS',
        refund_type: 'MERCHANT_INITIATED',
      },
    },
  });
  const ts = String(Date.now());
  const sig = createHmac('sha256', 'access_test_webhook_secret').update(ts).update(rawRefund).digest('base64');
  assert.equal((await fetch(`${base}/webhooks/cashfree`, {
    method: 'POST',
    body: rawRefund,
    headers: { 'Content-Type': 'application/json', 'x-webhook-timestamp': ts, 'x-webhook-signature': sig },
  })).status, 200);

  const refundedExchange = await api('/guest-access/exchange', { body: { token: emailToken } });
  assert.equal(refundedExchange.status, 403);
  assert.equal(refundedExchange.body.code, 'ORDER_REFUNDED');
  const refundedDownload = await api('/guest-access/download', { token: downloadToken, body: {} });
  assert.equal(refundedDownload.status, 403);
  assert.equal(refundedDownload.body.code, 'ORDER_REFUNDED');

  // Expired tokens fail closed
  const { orderId: o2, emailToken: e2 } = await createPaidGuestPurchase(t);
  const ex2 = await api('/guest-access/exchange', { body: { token: e2 } });
  assert.equal(ex2.status, 200);
  await GuestAccessToken.updateOne({ tokenHash: hashGuestToken(e2) }, { $set: { expiresAt: new Date(0) } });
  await GuestAccessToken.updateOne({ tokenHash: hashGuestToken(ex2.body.data.token) }, { $set: { expiresAt: new Date(0) } });
  assert.equal((await api('/guest-access/exchange', { body: { token: e2 } })).status, 401);
  assert.equal((await api('/guest-access/download', { token: ex2.body.data.token, body: {} })).status, 401);
  assert.equal(await GuestAccessGrant.countDocuments({ order: o2 }), 1);
});

test('missing PDF and unavailable signing provider fail safely without exposing storage identifiers', async t => {
  const { emailToken } = await createPaidGuestPurchase(t);
  const ex = await api('/guest-access/exchange', { body: { token: emailToken } });
  assert.equal(ex.status, 200);
  const downloadToken = ex.body.data.token as string;

  await Book.updateOne({ _id: bookId }, { $set: { pdfUrl: '' } });
  const missingPdf = await api('/guest-access/download', { token: downloadToken, body: {} });
  assert.equal(missingPdf.status, 404);
  assert.equal(missingPdf.body.code, 'BOOK_PDF_UNAVAILABLE');

  await Book.updateOne({ _id: bookId }, { $set: { pdfUrl: 'https://evil.example/secret-bucket/my-book.pdf' } });
  const badUrl = await api('/guest-access/download', { token: downloadToken, body: {} });
  assert.equal(badUrl.status, 503);
  assert.equal(badUrl.body.code, 'PDF_DOWNLOAD_UNAVAILABLE');
  assert.ok(!JSON.stringify(badUrl.body).includes('secret-bucket'));
  assert.ok(!JSON.stringify(badUrl.body).includes('test_secret'));
});

test('rate limits enforce token/session/IP budgets and protect against abuse', async t => {
  const { emailToken } = await createPaidGuestPurchase(t);

  // 5/token/minute on exchange (while IP limit is 10/10m)
  let downloadToken = '';
  for (let i = 0; i < 5; i++) {
    const res = await api('/guest-access/exchange', { body: { token: emailToken } });
    assert.equal(res.status, 200);
    downloadToken = res.body.data.token as string;
  }
  const tokenLimited = await api('/guest-access/exchange', { body: { token: emailToken } });
  assert.equal(tokenLimited.status, 429);
  assert.equal(tokenLimited.body.code, 'RATE_LIMITED');
  assert.ok(tokenLimited.headers.get('retry-after'));

  // 10/session/10m on download
  for (let i = 0; i < 10; i++) {
    assert.equal((await api('/guest-access/download', { token: downloadToken, body: {} })).status, 200);
  }
  const downloadLimited = await api('/guest-access/download', { token: downloadToken, body: {} });
  assert.equal(downloadLimited.status, 429);
  assert.equal(downloadLimited.body.code, 'RATE_LIMITED');
});
