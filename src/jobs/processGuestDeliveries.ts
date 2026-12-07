import { randomUUID } from 'node:crypto';
import type { Types } from 'mongoose';
import GuestAccessGrant from '../models/GuestAccessGrant.js';
import GuestAccessToken from '../models/GuestAccessToken.js';
import GuestDeliveryAttempt from '../models/GuestDeliveryAttempt.js';
import GuestDeliveryJob from '../models/GuestDeliveryJob.js';
import Order from '../models/Order.js';
import { guestEmailInput } from '../services/guestCheckoutInput.js';
import { decryptGuestSecret } from '../services/guestCrypto.js';
import { guestAccessUrl, renderGuestPurchaseReceipt, sendTransactionalEmail } from '../services/mailService.js';

const LEASE_DURATION_MS = 2 * 60_000;
export const DELIVERY_RETRY_DELAYS_MS = [
  60_000,
  5 * 60_000,
  30 * 60_000,
  2 * 60 * 60_000,
  12 * 60 * 60_000,
] as const;
export const MAX_DELIVERY_ATTEMPTS = DELIVERY_RETRY_DELAYS_MS.length + 1;
const MAX_PAYLOAD_WINDOW_MS = 24 * 60 * 60_000;

export function deliveryWorkerConfig(env = process.env) {
  if (env.DELIVERY_WORKER_ENABLED !== undefined && !['true', 'false'].includes(env.DELIVERY_WORKER_ENABLED)) {
    throw new Error('DELIVERY_WORKER_ENABLED must be true or false');
  }
  const intervalSec = env.DELIVERY_WORKER_INTERVAL_SECONDS === undefined ? 15 : Number(env.DELIVERY_WORKER_INTERVAL_SECONDS);
  if (!Number.isInteger(intervalSec) || intervalSec < 1 || intervalSec > 3600) {
    throw new Error('DELIVERY_WORKER_INTERVAL_SECONDS must be an integer from 1 to 3600');
  }
  return {
    enabled: env.DELIVERY_WORKER_ENABLED !== 'false',
    intervalMs: intervalSec * 1_000,
  };
}

async function finalizeJob(
  jobId: Types.ObjectId,
  orderId: Types.ObjectId,
  leaseOwner: string,
  attemptNumber: number,
  startedAt: Date,
  update: {
    status: 'accepted' | 'retry_wait' | 'failed' | 'cancelled';
    failureCategory?: 'transient' | 'uncertain' | 'permanent' | 'configuration' | 'expired' | 'revoked';
    providerMessageId?: string;
    nextAttemptAt?: Date;
    payloadExpiresAt?: Date;
    clearPayload: boolean;
  },
) {
  const finishedAt = new Date();
  const $set: Record<string, unknown> = { status: update.status };
  const $unset: Record<string, 1> = { leaseOwner: 1, leaseExpiresAt: 1 };
  if (update.failureCategory) $set.failureCategory = update.failureCategory;
  else $unset.failureCategory = 1;
  if (update.providerMessageId) $set.providerMessageId = update.providerMessageId;
  if (update.nextAttemptAt) $set.nextAttemptAt = update.nextAttemptAt;
  if (update.clearPayload) {
    $unset.payload = 1;
    $unset.payloadExpiresAt = 1;
  } else if (update.payloadExpiresAt) {
    $set.payloadExpiresAt = update.payloadExpiresAt;
  }

  const updated = await GuestDeliveryJob.findOneAndUpdate(
    { _id: jobId, status: 'sending', leaseOwner },
    { $set, $unset },
    { returnDocument: 'after' },
  );
  if (!updated) return false;

  await GuestDeliveryAttempt.updateOne(
    { job: jobId, attemptNumber },
    {
      $setOnInsert: {
        order: orderId,
        job: jobId,
        attemptNumber,
        status: update.status,
        ...(update.failureCategory ? { failureCategory: update.failureCategory } : {}),
        ...(update.providerMessageId ? { providerMessageId: update.providerMessageId } : {}),
        startedAt,
        finishedAt,
      },
    },
    { upsert: true, runValidators: true },
  );
  return true;
}

export async function processNextGuestDelivery(options: { now?: Date; leaseOwner?: string } = {}): Promise<'idle' | 'accepted' | 'retry_wait' | 'failed' | 'cancelled'> {
  const now = options.now ?? new Date();
  const leaseOwner = options.leaseOwner ?? `worker-${randomUUID()}`;
  const leaseExpiresAt = new Date(now.getTime() + LEASE_DURATION_MS);

  const job = await GuestDeliveryJob.findOneAndUpdate(
    {
      $or: [
        { status: { $in: ['queued', 'retry_wait'] }, nextAttemptAt: { $lte: now } },
        { status: 'sending', leaseExpiresAt: { $lte: now } },
      ],
    },
    {
      $set: { status: 'sending', leaseOwner, leaseExpiresAt },
      $inc: { attempts: 1 },
    },
    { sort: { nextAttemptAt: 1, _id: 1 }, returnDocument: 'after' },
  ).select('+payload');

  if (!job) return 'idle';

  const startedAt = new Date();
  const attemptNumber = job.attempts;
  const maxPayloadExpiry = new Date(startedAt.getTime() + MAX_PAYLOAD_WINDOW_MS);
  const cappedPayloadExpiry =
    job.payloadExpiresAt && job.payloadExpiresAt.getTime() < maxPayloadExpiry.getTime()
      ? job.payloadExpiresAt
      : maxPayloadExpiry;

  const order = await Order.findById(job.order)
    .select('_id purchaseType status guestAccessVersion guestCustomer orderNumber amountInPaise currency itemSnapshot items')
    .lean();

  if (!order || order.purchaseType !== 'guest' || order.status === 'refunded' || order.status !== 'paid' || order.guestAccessVersion !== job.accessVersion) {
    await finalizeJob(job._id, job.order, leaseOwner, attemptNumber, startedAt, {
      status: 'cancelled',
      failureCategory: order?.status === 'refunded' ? 'revoked' : 'expired',
      clearPayload: true,
    });
    return 'cancelled';
  }

  const [grant, activeToken] = await Promise.all([
    GuestAccessGrant.findOne({ order: order._id, book: order.items[0]?.book }).select('accessVersion revokedAt').lean(),
    GuestAccessToken.findOne({
      order: order._id,
      purpose: 'email-access',
      generation: job.generation,
      accessVersion: job.accessVersion,
      revokedAt: { $exists: false },
      expiresAt: { $gt: now },
    }).select('_id').lean(),
  ]);

  if (!grant || grant.revokedAt || grant.accessVersion !== order.guestAccessVersion || !activeToken) {
    await finalizeJob(job._id, job.order, leaseOwner, attemptNumber, startedAt, {
      status: 'cancelled',
      failureCategory: grant?.revokedAt ? 'revoked' : 'expired',
      clearPayload: true,
    });
    return 'cancelled';
  }

  if (!job.payload || (job.payloadExpiresAt && job.payloadExpiresAt.getTime() <= now.getTime())) {
    await finalizeJob(job._id, job.order, leaseOwner, attemptNumber, startedAt, {
      status: 'failed',
      failureCategory: 'expired',
      clearPayload: true,
    });
    return 'failed';
  }

  let email: string;
  let customerName: string;
  let token: string;
  let bookTitle: string;
  let accessUrl: string;
  try {
    const rawCustomer = decryptGuestSecret(order.guestCustomer!, 'order-contact', String(order._id));
    if (rawCustomer.redacted === true && typeof rawCustomer.email !== 'string') {
      throw new Error('Redacted');
    }
    const parsedEmail = guestEmailInput.parse(rawCustomer.email);
    const parsedName = typeof rawCustomer.name === 'string' && rawCustomer.name.trim() ? rawCustomer.name.trim() : 'Reader';
    const payload = decryptGuestSecret(job.payload, 'delivery-payload', String(job._id));
    if (typeof payload.token !== 'string' || !payload.token) throw new Error('Missing token');
    email = parsedEmail;
    customerName = parsedName;
    token = payload.token;
    bookTitle = typeof payload.bookTitle === 'string' && payload.bookTitle ? payload.bookTitle : order.itemSnapshot!.title;
    accessUrl = guestAccessUrl(token);
  } catch {
    await finalizeJob(job._id, job.order, leaseOwner, attemptNumber, startedAt, {
      status: 'failed',
      failureCategory: 'configuration',
      clearPayload: false,
      payloadExpiresAt: cappedPayloadExpiry,
    });
    return 'failed';
  }

  const rendered = renderGuestPurchaseReceipt({
    customerName,
    bookTitle,
    amountInPaise: order.amountInPaise,
    orderNumber: order.orderNumber,
    accessUrl,
    kind: job.kind,
  });

  const sendResult = await sendTransactionalEmail({
    to: email,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
    idempotencyKey: job.deduplicationKey,
  });

  if (sendResult.outcome === 'accepted') {
    await finalizeJob(job._id, job.order, leaseOwner, attemptNumber, startedAt, {
      status: 'accepted',
      providerMessageId: sendResult.messageId,
      clearPayload: true,
    });
    return 'accepted';
  }

  if (sendResult.outcome === 'retry' && attemptNumber < MAX_DELIVERY_ATTEMPTS) {
    const baseDelay = DELIVERY_RETRY_DELAYS_MS[attemptNumber - 1];
    const hintDelay = sendResult.retryAfterSeconds ? Math.min(sendResult.retryAfterSeconds * 1_000, MAX_PAYLOAD_WINDOW_MS) : 0;
    const delayMs = Math.max(baseDelay, hintDelay);
    const nextAttemptAt = new Date(now.getTime() + delayMs);
    await finalizeJob(job._id, job.order, leaseOwner, attemptNumber, startedAt, {
      status: 'retry_wait',
      failureCategory: sendResult.category,
      nextAttemptAt,
      payloadExpiresAt: cappedPayloadExpiry,
      clearPayload: false,
    });
    return 'retry_wait';
  }

  await finalizeJob(job._id, job.order, leaseOwner, attemptNumber, startedAt, {
    status: 'failed',
    failureCategory: sendResult.category,
    clearPayload: true,
  });
  return 'failed';
}

export async function processGuestDeliveries(options: { maxJobs?: number; now?: Date; leaseOwner?: string } = {}) {
  const maxJobs = options.maxJobs ?? 25;
  const summary = { processed: 0, accepted: 0, retryWait: 0, failed: 0, cancelled: 0 };
  for (let i = 0; i < maxJobs; i++) {
    const outcome = await processNextGuestDelivery({ now: options.now, leaseOwner: options.leaseOwner });
    if (outcome === 'idle') break;
    summary.processed++;
    if (outcome === 'accepted') summary.accepted++;
    else if (outcome === 'retry_wait') summary.retryWait++;
    else if (outcome === 'failed') summary.failed++;
    else if (outcome === 'cancelled') summary.cancelled++;
  }
  return summary;
}

let wakeWorker: (() => void) | null = null;

/** Trigger an immediate delivery pass when the background worker is active. */
export function kickDeliveryWorker() {
  wakeWorker?.();
}

export function startDeliveryWorker() {
  const config = deliveryWorkerConfig();
  if (!config.enabled) return () => {};
  let stopped = false;
  let running = false;
  let queuedWake = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function tick() {
    if (running) {
      queuedWake = true;
      return;
    }
    running = true;
    try {
      const result = await processGuestDeliveries();
      if (result.processed > 0) console.log('[delivery-worker]', result);
    } catch {
      console.error('[delivery-worker] Run failed; will retry next interval');
    } finally {
      running = false;
    }
    if (stopped) return;
    const delay = queuedWake ? 50 : config.intervalMs;
    queuedWake = false;
    timer = setTimeout(tick, delay);
    timer.unref();
  }
  wakeWorker = () => {
    if (stopped) return;
    if (running) {
      queuedWake = true;
      return;
    }
    if (timer) clearTimeout(timer);
    timer = setTimeout(tick, 50);
    timer.unref();
  };
  void tick();
  return () => {
    stopped = true;
    wakeWorker = null;
    if (timer) clearTimeout(timer);
  };
}
