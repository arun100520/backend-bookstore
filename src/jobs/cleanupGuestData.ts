import GuestAccessToken from '../models/GuestAccessToken.js';
import GuestCheckoutSession from '../models/GuestCheckoutSession.js';
import GuestDeliveryJob from '../models/GuestDeliveryJob.js';
import Order from '../models/Order.js';
import { decryptGuestSecret, encryptGuestSecret, guestDigest } from '../services/guestCrypto.js';

const DAY_MS = 24 * 60 * 60_000;

export function retentionConfig(env = process.env) {
  if (env.RETENTION_CLEANUP_ENABLED !== undefined && !['true', 'false'].includes(env.RETENTION_CLEANUP_ENABLED)) {
    throw new Error('RETENTION_CLEANUP_ENABLED must be true or false');
  }
  const hours = env.RETENTION_CLEANUP_INTERVAL_HOURS === undefined ? 24 : Number(env.RETENTION_CLEANUP_INTERVAL_HOURS);
  if (!Number.isInteger(hours) || hours < 1 || hours > 720) {
    throw new Error('RETENTION_CLEANUP_INTERVAL_HOURS must be an integer from 1 to 720');
  }
  return {
    enabled: env.RETENTION_CLEANUP_ENABLED !== 'false',
    intervalMs: hours * 60 * 60_000,
  };
}

export async function cleanupGuestData(options: { now?: Date } = {}) {
  const now = options.now ?? new Date();
  const oneDayAgo = new Date(now.getTime() - DAY_MS);
  const thirtyDaysAgo = new Date(now.getTime() - 30 * DAY_MS);
  const oneEightyDaysAgo = new Date(now.getTime() - 180 * DAY_MS);

  const [sessionsRes, tokensRes, payloadsRes] = await Promise.all([
    GuestCheckoutSession.deleteMany({ expiresAt: { $lte: oneDayAgo } }),
    GuestAccessToken.deleteMany({
      $or: [{ expiresAt: { $lte: oneDayAgo } }, { revokedAt: { $lte: oneDayAgo } }],
    }),
    GuestDeliveryJob.updateMany(
      {
        payload: { $exists: true },
        $or: [
          { payloadExpiresAt: { $lte: now } },
          { status: { $in: ['accepted', 'delivered', 'bounced', 'failed', 'cancelled'] } },
        ],
      },
      { $unset: { payload: 1, payloadExpiresAt: 1 } },
    ),
  ]);

  let closedUnpaidRedacted = 0;
  let refundedRedacted = 0;
  let paidSupportRedacted = 0;

  const fullRedactionCursor = Order.find({
    purchaseType: 'guest',
    disputeHold: { $ne: true },
    $or: [
      { status: { $in: ['created', 'failed'] }, providerClosed: true, updatedAt: { $lte: thirtyDaysAgo } },
      { status: 'refunded', updatedAt: { $lte: oneEightyDaysAgo } },
    ],
  })
    .select('+guestCustomer +guestEmailLookup status')
    .cursor();

  for await (const order of fullRedactionCursor) {
    const contact = decryptGuestSecret(order.guestCustomer!, 'order-contact', String(order._id));
    if (contact.redacted === true && contact.email === undefined) continue;
    const reason = order.status === 'refunded' ? 'refund_retention' : 'closed_unpaid_retention';
    const redactedCustomer = encryptGuestSecret({ redacted: true, reason }, 'order-contact', String(order._id));
    const redactedLookup = guestDigest('email-lookup', `redacted:${String(order._id)}`);
    await Order.updateOne(
      { _id: order._id },
      {
        $set: {
          guestCustomer: redactedCustomer,
          guestEmailLookup: redactedLookup.digest,
          guestEmailLookupKeyVersion: redactedLookup.keyVersion,
        },
      },
    );
    if (order.status === 'refunded') refundedRedacted++;
    else closedUnpaidRedacted++;
  }

  const paidCursor = Order.find({
    purchaseType: 'guest',
    status: 'paid',
    disputeHold: { $ne: true },
    updatedAt: { $lte: oneEightyDaysAgo },
  })
    .select('+guestCustomer')
    .cursor();

  for await (const order of paidCursor) {
    const contact = decryptGuestSecret(order.guestCustomer!, 'order-contact', String(order._id));
    if (typeof contact.email !== 'string') continue;
    if (contact.name === undefined && contact.phone === undefined && contact.redacted === true) continue;
    const emailOnly = encryptGuestSecret({ email: contact.email, redacted: true }, 'order-contact', String(order._id));
    await Order.updateOne({ _id: order._id }, { $set: { guestCustomer: emailOnly } });
    paidSupportRedacted++;
  }

  return {
    deletedSessions: sessionsRes.deletedCount ?? 0,
    deletedTokens: tokensRes.deletedCount ?? 0,
    clearedPayloads: payloadsRes.modifiedCount ?? 0,
    closedUnpaidRedacted,
    refundedRedacted,
    paidSupportRedacted,
  };
}

export function startGuestRetentionJob() {
  const config = retentionConfig();
  if (!config.enabled) return () => {};
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function tick() {
    try {
      const result = await cleanupGuestData();
      if (Object.values(result).some(v => v > 0)) console.log('[retention]', result);
    } catch {
      console.error('[retention] Cleanup run failed; will retry next interval');
    }
    if (!stopped) {
      timer = setTimeout(tick, config.intervalMs);
      timer.unref();
    }
  }
  timer = setTimeout(tick, 60_000);
  timer.unref();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
