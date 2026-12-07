import { Types } from 'mongoose';
import Entitlement from '../models/Entitlement.js';
import GuestAccessGrant from '../models/GuestAccessGrant.js';
import GuestAccessToken from '../models/GuestAccessToken.js';
import GuestDeliveryJob from '../models/GuestDeliveryJob.js';
import Order, { type IOrder } from '../models/Order.js';
import type { OrderStatus } from '../types/index.js';
import { AppError } from '../middleware/errorHandler.js';
import { requireAccountFulfilment } from './accountFulfilment.js';
import { decryptGuestSecret, encryptGuestSecret, hashGuestToken, newGuestToken } from './guestCrypto.js';
import { kickDeliveryWorker } from '../jobs/processGuestDeliveries.js';
import { removePurchasedCartItems } from './purchasedCart.js';

const EMAIL_ACCESS_TTL_MS = 7 * 24 * 60 * 60_000;
const DELIVERY_PAYLOAD_TTL_MS = 24 * 60 * 60_000;

export type FulfillableOrder = Pick<
  IOrder,
  '_id' | 'purchaseType' | 'user' | 'items' | 'orderNumber' | 'amountInPaise' | 'currency' | 'guestAccessVersion' | 'itemSnapshot'
>;

function duplicateKey(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 11000;
}

function initialDeduplicationKey(orderId: Types.ObjectId): string {
  return `initial:${String(orderId)}`;
}

async function upsertEntitlements(order: FulfillableOrder, user: Types.ObjectId): Promise<void> {
  for (const bookId of new Set(order.items.map(item => String(item.book)))) {
    const filter = { user, book: bookId };
    try {
      await Entitlement.updateOne(filter, { $setOnInsert: { ...filter, order: order._id } }, { upsert: true, runValidators: true });
    } catch (error) {
      if (!duplicateKey(error) || !await Entitlement.exists(filter)) throw error;
    }
  }
}

function validateGuestOrderForFulfilment(order: FulfillableOrder) {
  const accessVersion = order.guestAccessVersion;
  if (
    order.purchaseType !== 'guest' ||
    order.items.length !== 1 ||
    !order.items[0]?.book ||
    !Number.isSafeInteger(accessVersion) ||
    !accessVersion ||
    accessVersion < 1 ||
    !order.itemSnapshot?.title
  ) {
    throw new AppError(500, 'Guest order fulfilment metadata is incomplete');
  }
  return { bookId: order.items[0].book, accessVersion };
}

/**
 * Idempotently ensure a paid guest order has its access grant, initial delivery
 * job (with encrypted bearer payload) and hashed email-access token.
 * Creating the delivery job before the token lets replay repair any crash
 * between steps without requiring multi-document transactions.
 */
export async function fulfilGuestOrder(order: FulfillableOrder): Promise<void> {
  const { bookId, accessVersion } = validateGuestOrderForFulfilment(order);
  const now = new Date();

  const grantFilter = { order: order._id, book: bookId };
  try {
    await GuestAccessGrant.updateOne(
      grantFilter,
      { $setOnInsert: { ...grantFilter, accessVersion, grantedAt: now } },
      { upsert: true, runValidators: true },
    );
  } catch (error) {
    if (!duplicateKey(error) || !await GuestAccessGrant.exists(grantFilter)) throw error;
  }

  let job = await GuestDeliveryJob.findOne({ order: order._id, kind: 'initial' }).select('+payload');
  if (!job) {
    const { token, tokenHash } = newGuestToken();
    const tokenExpiresAt = new Date(now.getTime() + EMAIL_ACCESS_TTL_MS);
    const payloadExpiresAt = new Date(now.getTime() + DELIVERY_PAYLOAD_TTL_MS);
    const jobId = new Types.ObjectId();
    const payload = encryptGuestSecret(
      {
        token,
        tokenExpiresAt: tokenExpiresAt.toISOString(),
        orderNumber: order.orderNumber,
        bookTitle: order.itemSnapshot!.title,
        amountInPaise: order.amountInPaise,
        currency: order.currency,
      },
      'delivery-payload',
      String(jobId),
    );
    try {
      job = await GuestDeliveryJob.create({
        _id: jobId,
        order: order._id,
        kind: 'initial',
        generation: 1,
        accessVersion,
        deduplicationKey: initialDeduplicationKey(order._id),
        payload,
        payloadExpiresAt,
        status: 'queued',
        nextAttemptAt: now,
      });
    } catch (error) {
      if (!duplicateKey(error)) throw error;
      job = await GuestDeliveryJob.findOne({ order: order._id, kind: 'initial' }).select('+payload');
      if (!job) throw error;
    }

    // Fast-path: we already hold the plaintext tokenHash in memory on initial creation.
    if (job && String(job._id) === String(jobId)) {
      await ensureInitialEmailToken(order._id, bookId, job.accessVersion, job.generation, tokenHash, tokenExpiresAt);
      kickDeliveryWorker();
      return;
    }
  }

  if (job.status === 'cancelled' || job.accessVersion !== accessVersion || !job.payload) return;

  const hasToken = await GuestAccessToken.exists({
    order: order._id,
    purpose: 'email-access',
    generation: job.generation,
    accessVersion: job.accessVersion,
  });
  if (hasToken) return;

  const decrypted = decryptGuestSecret(job.payload, 'delivery-payload', String(job._id));
  const token = typeof decrypted.token === 'string' ? decrypted.token : '';
  const rawExpiry = typeof decrypted.tokenExpiresAt === 'string' ? new Date(decrypted.tokenExpiresAt) : null;
  if (!token || !rawExpiry || !Number.isFinite(rawExpiry.getTime())) {
    throw new AppError(500, 'Guest delivery payload is invalid');
  }
  const tokenHash = hashGuestToken(token);
  await ensureInitialEmailToken(order._id, bookId, job.accessVersion, job.generation, tokenHash, rawExpiry);
  kickDeliveryWorker();
}

async function ensureInitialEmailToken(
  orderId: Types.ObjectId,
  bookId: Types.ObjectId,
  accessVersion: number,
  generation: number,
  tokenHash: string,
  expiresAt: Date,
): Promise<void> {
  const tokenFilter = { tokenHash };
  try {
    await GuestAccessToken.updateOne(
      tokenFilter,
      {
        $setOnInsert: {
          tokenHash,
          order: orderId,
          book: bookId,
          accessVersion,
          generation,
          purpose: 'email-access',
          expiresAt,
        },
      },
      { upsert: true, runValidators: true },
    );
  } catch (error) {
    if (!duplicateKey(error) || !await GuestAccessToken.exists(tokenFilter)) throw error;
  }
}

/**
 * Revoke guest grants/tokens and cancel unsent delivery jobs upon full refund.
 * Never revokes account orders or touches unrelated orders.
 */
export async function revokeGuestOrder(order: Pick<IOrder, '_id' | 'purchaseType'>): Promise<void> {
  if (order.purchaseType !== 'guest') return;
  const now = new Date();
  await GuestAccessGrant.updateMany(
    { order: order._id, revokedAt: { $exists: false } },
    { $set: { revokedAt: now } },
  );
  await GuestAccessToken.updateMany(
    { order: order._id, revokedAt: { $exists: false } },
    { $set: { revokedAt: now } },
  );
  await GuestDeliveryJob.updateMany(
    { order: order._id, status: { $in: ['queued', 'sending', 'retry_wait'] } },
    {
      $set: { status: 'cancelled', failureCategory: 'revoked' },
      $unset: { payload: 1, payloadExpiresAt: 1, leaseOwner: 1, leaseExpiresAt: 1 },
    },
  );
}

/** Shared fulfilment dispatcher called by both webhook ingestion and reconciliation. */
export async function applyOrderFulfilment(order: FulfillableOrder, status: OrderStatus): Promise<void> {
  if (order.purchaseType === 'guest') {
    if (status === 'paid') await fulfilGuestOrder(order);
    else if (status === 'refunded') await revokeGuestOrder(order);
    return;
  }

  if (status !== 'paid') return;
  const user = requireAccountFulfilment(order);
  await upsertEntitlements(order, user);
  await removePurchasedCartItems(order);
}

/**
 * Repair paid guest orders missing grants, initial jobs or initial tokens,
 * and refunded guest orders still holding active grants/tokens/pending jobs.
 */
export async function repairGuestFulfilment(options: { orderId?: string } = {}): Promise<{ repaired: number; failed: number }> {
  const result = { repaired: 0, failed: 0 };
  const idMatch = options.orderId ? { _id: new Types.ObjectId(options.orderId) } : {};

  const paidGaps = await Order.aggregate<FulfillableOrder>([
    { $match: { purchaseType: 'guest', status: 'paid', ...idMatch } },
    { $lookup: { from: GuestAccessGrant.collection.collectionName, localField: '_id', foreignField: 'order', as: 'grants' } },
    {
      $lookup: {
        from: GuestDeliveryJob.collection.collectionName,
        let: { orderId: '$_id' },
        pipeline: [{ $match: { $expr: { $and: [{ $eq: ['$order', '$$orderId'] }, { $eq: ['$kind', 'initial'] }] } } }],
        as: 'initialJobs',
      },
    },
    {
      $lookup: {
        from: GuestAccessToken.collection.collectionName,
        let: { orderId: '$_id', version: '$guestAccessVersion' },
        pipeline: [
          {
            $match: {
              $expr: {
                $and: [
                  { $eq: ['$order', '$$orderId'] },
                  { $eq: ['$purpose', 'email-access'] },
                  { $eq: ['$generation', 1] },
                  { $eq: ['$accessVersion', '$$version'] },
                ],
              },
            },
          },
        ],
        as: 'initialTokens',
      },
    },
    {
      $match: {
        $or: [
          { grants: { $size: 0 } },
          { initialJobs: { $size: 0 } },
          {
            $and: [
              { initialTokens: { $size: 0 } },
              { 'initialJobs.0.payload': { $exists: true } },
              { 'initialJobs.0.status': { $ne: 'cancelled' } },
              { $expr: { $eq: [{ $arrayElemAt: ['$initialJobs.accessVersion', 0] }, '$guestAccessVersion'] } },
            ],
          },
        ],
      },
    },
    { $project: { _id: 1, purchaseType: 1, items: 1, orderNumber: 1, amountInPaise: 1, currency: 1, guestAccessVersion: 1, itemSnapshot: 1 } },
  ]);

  for (const order of paidGaps) {
    try {
      await fulfilGuestOrder(order);
      result.repaired++;
    } catch (error) {
      result.failed++;
      const status = (error as { response?: { status?: number } })?.response?.status;
      console.warn('[reconciliation] Guest fulfilment repair failed', { orderId: String(order._id), httpStatus: status });
    }
  }

  const refundGaps = await Order.aggregate<Pick<IOrder, '_id' | 'purchaseType'>>([
    { $match: { purchaseType: 'guest', status: 'refunded', ...idMatch } },
    {
      $lookup: {
        from: GuestAccessGrant.collection.collectionName,
        let: { orderId: '$_id' },
        pipeline: [{ $match: { $expr: { $and: [{ $eq: ['$order', '$$orderId'] }, { $not: ['$revokedAt'] }] } } }],
        as: 'activeGrants',
      },
    },
    {
      $lookup: {
        from: GuestAccessToken.collection.collectionName,
        let: { orderId: '$_id' },
        pipeline: [{ $match: { $expr: { $and: [{ $eq: ['$order', '$$orderId'] }, { $not: ['$revokedAt'] }] } } }],
        as: 'activeTokens',
      },
    },
    {
      $lookup: {
        from: GuestDeliveryJob.collection.collectionName,
        let: { orderId: '$_id' },
        pipeline: [
          { $match: { $expr: { $and: [{ $eq: ['$order', '$$orderId'] }, { $in: ['$status', ['queued', 'sending', 'retry_wait']] }] } } },
        ],
        as: 'pendingJobs',
      },
    },
    { $match: { $or: [{ activeGrants: { $ne: [] } }, { activeTokens: { $ne: [] } }, { pendingJobs: { $ne: [] } }] } },
    { $project: { _id: 1, purchaseType: 1 } },
  ]);

  for (const order of refundGaps) {
    try {
      await revokeGuestOrder(order);
      result.repaired++;
    } catch (error) {
      result.failed++;
      const status = (error as { response?: { status?: number } })?.response?.status;
      console.warn('[reconciliation] Guest refund revocation repair failed', { orderId: String(order._id), httpStatus: status });
    }
  }

  return result;
}
