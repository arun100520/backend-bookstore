import { createHash, randomUUID } from 'node:crypto';
import { isObjectIdOrHexString, Types } from 'mongoose';
import type { RequestHandler } from 'express';
import { z } from 'zod';
import Book from '../models/Book.js';
import GuestDeliveryJob from '../models/GuestDeliveryJob.js';
import Order, { type IOrder } from '../models/Order.js';
import GuestCheckoutSession from '../models/GuestCheckoutSession.js';
import { GuestCheckoutError, guestEnabled, requireGuestEnabled, singleHeader } from '../middleware/guestCheckout.js';
import { canonicalGuestRequest, cashfreeGuestPhone, guestCustomerInput, guestOrderInput, type GuestCreateInput } from '../services/guestCheckoutInput.js';
import { decryptGuestSecret, encryptGuestSecret, guestDigest, newGuestToken } from '../services/guestCrypto.js';
import { createOrder, getOrderStatus } from '../services/cashfreeService.js';
import { pdfPublicIdFromUrl } from '../services/cloudinaryService.js';
import { clientOrigin } from '../config/authCookies.js';

const privateFields = '+guestCustomer +guestRequestFingerprint +fingerprintKeyVersion';
const scope = (sessionId: Types.ObjectId, key: string) => ({ purchaseType: 'guest' as const, guestSessionId: sessionId, guestCheckoutKey: key });
const resolved = (order: IOrder) => order.status === 'paid' || order.status === 'refunded' || order.providerClosed;
type StatusOrder = Pick<IOrder, '_id' | 'orderNumber' | 'status' | 'providerClosed' | 'amountInPaise' | 'currency' | 'itemSnapshot' | 'guestAccessVersion' | 'updatedAt'>;
function projection(order: StatusOrder) {
  return { orderId: String(order._id), orderNumber: order.orderNumber, status: order.status,
    providerClosed: Boolean(order.providerClosed), amountInPaise: order.amountInPaise, currency: order.currency,
    book: { title: order.itemSnapshot!.title, format: 'PDF' as const }, updatedAt: order.updatedAt };
}
async function resolveDeliveryStatus(order: Pick<IOrder, '_id' | 'guestAccessVersion'>) {
  const latest = await GuestDeliveryJob.findOne({
    order: order._id,
    ...(order.guestAccessVersion ? { accessVersion: order.guestAccessVersion } : {}),
  }).sort({ generation: -1, _id: -1 }).select('status').lean();
  return latest?.status ?? 'not_queued';
}
export const guestCheckoutConfig: RequestHandler = (_req, res) => { res.json({ data: { enabled: guestEnabled() } }); };
export const getGuestOrderStatus: RequestHandler = async (req, res) => {
  const orderId = Array.isArray(req.params.orderId) ? req.params.orderId[0] : req.params.orderId;
  if (!orderId || !isObjectIdOrHexString(orderId)) throw new GuestCheckoutError(404, 'ORDER_UNAVAILABLE', 'Order unavailable.');
  const sessionId = res.locals.guestSessionId as Types.ObjectId;
  const order = await Order.findOne({ _id: orderId, purchaseType: 'guest', guestSessionId: sessionId })
    .select('_id orderNumber status providerClosed amountInPaise currency itemSnapshot guestAccessVersion updatedAt').lean();
  if (!order) throw new GuestCheckoutError(404, 'ORDER_UNAVAILABLE', 'Order unavailable.');
  const deliveryStatus = await resolveDeliveryStatus(order);
  res.json({ data: { ...projection(order), deliveryStatus } });
};
export const createGuestSession: RequestHandler = async (req, res) => {
  requireGuestEnabled();
  z.object({}).strict().parse(req.body);
  const { token, tokenHash } = newGuestToken();
  const expiresAt = new Date(Date.now() + 24 * 60 * 60_000);
  await GuestCheckoutSession.create({ tokenHash, expiresAt });
  res.status(201).json({ data: { token, expiresAt } });
};

async function persistGuestOrder(sessionId: Types.ObjectId, key: string, input: GuestCreateInput) {
  requireGuestEnabled();
  const book = await Book.findById(input.bookId).select('title authors isActive priceInPaise pdfUrl');
  if (!book?.isActive) throw new GuestCheckoutError(404, 'BOOK_UNAVAILABLE', 'This book is unavailable.');
  const amount = book.priceInPaise;
  // Verify the JSON rupee representation can still round-trip to the exact paise.
  if (!Number.isSafeInteger(amount) || amount < 100 || Math.round((amount / 100) * 100) !== amount) {
    throw new GuestCheckoutError(409, 'BOOK_NOT_PURCHASABLE', 'This book is not available for payment.');
  }
  if (amount !== input.expectedAmountInPaise) throw new GuestCheckoutError(409, 'PRICE_CHANGED', 'The price changed. Review the book price before starting a new attempt.');
  try { pdfPublicIdFromUrl(book.pdfUrl); }
  catch { throw new GuestCheckoutError(409, 'BOOK_NOT_DELIVERABLE', 'This book is temporarily unavailable for delivery.'); }

  // A deterministic reservation survives crashes before the Order insert. Only a
  // full-body retry can finish that insert; resume alone never creates anything.
  const _id = new Types.ObjectId(createHash('sha256').update(JSON.stringify(['guest-order-v1', String(sessionId), key])).digest('hex').slice(0, 24));
  const fingerprint = guestDigest('checkout-fingerprint', canonicalGuestRequest(input));
  const lookup = guestDigest('email-lookup', input.customer.email);
  const guestCustomer = encryptGuestSecret(input.customer, 'order-contact', String(_id));
  const closed = await Order.find({ purchaseType: 'guest', guestSessionId: sessionId,
    $or: [{ status: { $in: ['paid', 'refunded'] } }, { providerClosed: true }] }).select('_id').lean();
  if (closed.length) await GuestCheckoutSession.updateOne({ _id: sessionId }, { $pull: { orderSlots: { $in: closed.map(order => order._id) } } });
  const admitted = await GuestCheckoutSession.findOneAndUpdate({ _id: sessionId,
    expiresAt: { $gt: new Date() }, revokedAt: { $exists: false },
    $or: [{ orderSlots: _id }, { 'orderSlots.2': { $exists: false } }],
  }, { $addToSet: { orderSlots: _id } });
  if (!admitted) throw new GuestCheckoutError(409, 'CHECKOUT_CAPACITY_REACHED', 'Resolve your existing checkouts or check your session before starting another.');
  // Recheck the feature flag immediately before the durable insert.
  requireGuestEnabled();
  const orderNumber = `ebook_${randomUUID()}`;
  try {
    const order = await Order.create({ _id, ...scope(sessionId, key), orderNumber, cashfreeOrderId: orderNumber,
      items: [{ book: book._id, quantity: 1, priceAtPurchase: amount }], amountInPaise: amount, currency: 'INR', status: 'created',
      guestCustomer, guestRequestFingerprint: fingerprint.digest, fingerprintKeyVersion: fingerprint.keyVersion,
      guestEmailLookup: lookup.digest, guestEmailLookupKeyVersion: lookup.keyVersion, guestAccessVersion: 1,
      itemSnapshot: { title: book.title, authors: book.authors, format: 'PDF' },
    });
    return { order, created: true };
  } catch (error) {
    if ((error as { code?: number }).code !== 11000) throw error;
    const order = await Order.findOne(scope(sessionId, key)).select(privateFields);
    if (!order) throw error;
    return { order, created: false };
  }
}

async function providerOrder(order: IOrder, created: boolean) {
  const orderId = order.cashfreeOrderId!;
  if (!created) {
    try { return await getOrderStatus(orderId); }
    catch (error) {
      // Only an explicit provider not-found permits creation of this same ID.
      if ((error as { response?: { status?: number } }).response?.status !== 404) throw error;
    }
  }
  const customer = guestCustomerInput.parse(decryptGuestSecret(order.guestCustomer!, 'order-contact', String(order._id)));
  try {
    return await createOrder({ order_id: orderId, order_amount: order.amountInPaise / 100, order_currency: order.currency,
      order_meta: { return_url: new URL(`/guest/checkout/return?orderId=${order._id}`, clientOrigin()).toString() },
      customer_details: { customer_id: `guest${order.guestSessionId}`, customer_name: customer.name,
        customer_email: customer.email, customer_phone: cashfreeGuestPhone(customer.phone) },
    });
  } catch {
    // Includes an already-created response and ambiguous POST timeout. GET can
    // recover the session without replacing the order or changing its payload.
    return await getOrderStatus(orderId);
  }
}

export const createGuestOrder: RequestHandler = async (req, res) => {
  const input = guestOrderInput.parse(req.body);
  const key = singleHeader(req, 'Idempotency-Key')?.toLowerCase();
  if (!key || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(key)) {
    throw new GuestCheckoutError(400, 'INVALID_REQUEST', 'A UUID v4 Idempotency-Key header is required.');
  }
  const sessionId = res.locals.guestSessionId as Types.ObjectId;
  let order = await Order.findOne(scope(sessionId, key)).select(privateFields);
  let created = false;
  if ('orderId' in input && (!order || String(order._id) !== input.orderId)) throw new GuestCheckoutError(404, 'ORDER_UNAVAILABLE', 'Order unavailable.');
  if (!order) {
    if (!('bookId' in input)) throw new GuestCheckoutError(404, 'ATTEMPT_UNAVAILABLE', 'Checkout attempt unavailable.');
    ({ order, created } = await persistGuestOrder(sessionId, key, input));
  }
  if ('bookId' in input && guestDigest('checkout-fingerprint', canonicalGuestRequest(input), undefined, order.fingerprintKeyVersion).digest !== order.guestRequestFingerprint) {
    throw new GuestCheckoutError(409, 'CHECKOUT_INPUT_CHANGED', 'This checkout key was already used with different details.');
  }
  if (resolved(order)) { res.json({ data: { ...projection(order), deliveryStatus: await resolveDeliveryStatus(order) } }); return; }
  let payment;
  try {
    payment = await providerOrder(order, created);
    if (payment.order_id !== order.cashfreeOrderId || payment.order_currency !== order.currency ||
      payment.order_amount !== order.amountInPaise / 100 || !['ACTIVE', 'PAID', 'EXPIRED', 'TERMINATED', 'TERMINATION_REQUESTED'].includes(payment.order_status || '') ||
      (payment.order_status === 'ACTIVE' && (typeof payment.payment_session_id !== 'string' || !payment.payment_session_id.trim()))) {
      throw new Error('Invalid provider evidence');
    }
  } catch {
    // Never log SDK errors, request bodies or contact fields.
    throw new GuestCheckoutError(502, 'PAYMENT_INITIALIZATION_UNCERTAIN', 'Payment could not be confirmed. Retry this same checkout attempt.',
      { orderId: String(order._id), orderNumber: order.orderNumber });
  }
  // A webhook/reconciler may have resolved the order while the provider call ran.
  const latest = await Order.findOne(scope(sessionId, key));
  if (!latest) throw new GuestCheckoutError(404, 'ORDER_UNAVAILABLE', 'Order unavailable.');
  order = latest;
  const data = projection(order);
  if (resolved(order)) { res.json({ data: { ...data, deliveryStatus: await resolveDeliveryStatus(order) } }); return; }
  if (payment.order_status !== 'ACTIVE') {
    // Payment promotion/fulfilment belongs to verified webhook/reconciliation.
    res.json({ data: { ...data, providerClosed: ['EXPIRED', 'TERMINATED'].includes(payment.order_status!),
      paymentConfirmationPending: payment.order_status === 'PAID' || payment.order_status === 'TERMINATION_REQUESTED' } });
    return;
  }
  res.status(created ? 201 : 200).json({ data: { ...data, payment_session_id: payment.payment_session_id,
    paymentMode: process.env.CASHFREE_ENV?.trim() || 'sandbox' } });
};
