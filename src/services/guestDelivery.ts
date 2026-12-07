import { Types } from 'mongoose';
import GuestAccessGrant from '../models/GuestAccessGrant.js';
import GuestAccessToken from '../models/GuestAccessToken.js';
import GuestDeliveryJob from '../models/GuestDeliveryJob.js';
import type { IOrder } from '../models/Order.js';
import { AppError } from '../middleware/errorHandler.js';
import { encryptGuestSecret, newGuestToken } from './guestCrypto.js';
import { fulfilGuestOrder, type FulfillableOrder } from './orderFulfilment.js';

const EMAIL_ACCESS_TTL_MS = 7 * 24 * 60 * 60_000;
const DELIVERY_PAYLOAD_TTL_MS = 24 * 60 * 60_000;
const MAX_LIVE_GENERATIONS = 3;

function duplicateKey(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 11000;
}

export async function retireOldEmailGenerations(orderId: Types.ObjectId, accessVersion: number, now = new Date()): Promise<void> {
  const liveTokens = await GuestAccessToken.find({
    order: orderId,
    purpose: 'email-access',
    accessVersion,
    revokedAt: { $exists: false },
    expiresAt: { $gt: now },
  })
    .sort({ generation: -1 })
    .select('generation')
    .lean();

  const distinctGenerations = [...new Set(liveTokens.map(t => t.generation))];
  if (distinctGenerations.length <= MAX_LIVE_GENERATIONS) return;

  const keep = distinctGenerations.slice(0, MAX_LIVE_GENERATIONS);
  await Promise.all([
    GuestAccessToken.updateMany(
      {
        order: orderId,
        purpose: 'email-access',
        accessVersion,
        revokedAt: { $exists: false },
        generation: { $nin: keep },
      },
      { $set: { revokedAt: now } },
    ),
    GuestDeliveryJob.updateMany(
      {
        order: orderId,
        accessVersion,
        generation: { $nin: keep },
        status: { $in: ['queued', 'sending', 'retry_wait'] },
      },
      {
        $set: { status: 'cancelled', failureCategory: 'expired' },
        $unset: { payload: 1, payloadExpiresAt: 1, leaseOwner: 1, leaseExpiresAt: 1 },
      },
    ),
  ]);
}

/**
 * Queue a new delivery generation for an already-paid guest order while preserving
 * up to 3 live email-access generations (atomically retiring the oldest beyond 3).
 */
export async function reissueGuestDelivery(
  order: FulfillableOrder & Pick<IOrder, 'status'>,
  kind: 'recovery' | 'correction' = 'recovery',
): Promise<{ generation: number; jobId: string }> {
  if (order.purchaseType !== 'guest' || order.status !== 'paid' || !order.guestAccessVersion || order.items.length !== 1 || !order.itemSnapshot?.title) {
    throw new AppError(409, 'Order is not eligible for guest delivery');
  }

  const bookId = order.items[0].book;
  const accessVersion = order.guestAccessVersion;
  let grant = await GuestAccessGrant.findOne({ order: order._id, book: bookId }).select('_id accessVersion revokedAt').lean();
  if (!grant) {
    await fulfilGuestOrder(order);
    grant = await GuestAccessGrant.findOne({ order: order._id, book: bookId }).select('_id accessVersion revokedAt').lean();
  }
  if (!grant || grant.revokedAt || grant.accessVersion !== accessVersion) {
    throw new AppError(409, 'Guest access grant is unavailable for this order');
  }

  for (let attempt = 0; attempt < 5; attempt++) {
    const now = new Date();
    const latest = await GuestDeliveryJob.findOne({ order: order._id }).sort({ generation: -1 }).select('generation').lean();
    const generation = (latest?.generation ?? 0) + 1;
    const { token, tokenHash } = newGuestToken();
    const tokenExpiresAt = new Date(now.getTime() + EMAIL_ACCESS_TTL_MS);
    const payloadExpiresAt = new Date(now.getTime() + DELIVERY_PAYLOAD_TTL_MS);
    const jobId = new Types.ObjectId();
    const payload = encryptGuestSecret(
      {
        token,
        tokenExpiresAt: tokenExpiresAt.toISOString(),
        orderNumber: order.orderNumber,
        bookTitle: order.itemSnapshot.title,
        amountInPaise: order.amountInPaise,
        currency: order.currency,
      },
      'delivery-payload',
      String(jobId),
    );

    try {
      await GuestDeliveryJob.create({
        _id: jobId,
        order: order._id,
        kind,
        generation,
        accessVersion,
        deduplicationKey: `${kind}:${String(order._id)}:${generation}`,
        payload,
        payloadExpiresAt,
        status: 'queued',
        nextAttemptAt: now,
      });
    } catch (error) {
      if (duplicateKey(error)) continue;
      throw error;
    }

    try {
      await GuestAccessToken.updateOne(
        { tokenHash },
        {
          $setOnInsert: {
            tokenHash,
            order: order._id,
            book: bookId,
            accessVersion,
            generation,
            purpose: 'email-access',
            expiresAt: tokenExpiresAt,
          },
        },
        { upsert: true, runValidators: true },
      );
    } catch (error) {
      if (!duplicateKey(error) || !await GuestAccessToken.exists({ tokenHash })) throw error;
    }

    await retireOldEmailGenerations(order._id, accessVersion, now);
    return { generation, jobId: String(jobId) };
  }

  throw new AppError(409, 'Could not allocate delivery generation; please retry');
}
