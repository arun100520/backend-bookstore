import mongoose from 'mongoose';
import GuestDeliveryJob from '../models/GuestDeliveryJob.js';
import Order from '../models/Order.js';
import StoreMetric from '../models/StoreMetric.js';

export type MetricField = 'bookViews' | 'buyNowClicks' | 'accountCheckoutStarts' | 'authFailures';

const METRIC_RETENTION_MS = 180 * 24 * 60 * 60_000;
const STUCK_ORDER_AGE_MS = 15 * 60_000;

export function utcDay(date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

/**
 * Atomically increment a daily store-level counter without recording PII or tokens.
 * Silently no-ops when Mongoose is disconnected (e.g. controller unit tests).
 */
export function incrementMetric(field: MetricField, now = new Date()): void {
  if (mongoose.connection.readyState !== 1) return;
  const day = utcDay(now);
  const expiresAt = new Date(now.getTime() + METRIC_RETENTION_MS);
  void StoreMetric.updateOne(
    { day },
    { $inc: { [field]: 1 }, $setOnInsert: { expiresAt } },
    { upsert: true },
  ).catch(() => {});
}

export interface StoreMetricsSnapshot {
  windowDays: number;
  funnel: {
    bookViews: number;
    buyNowClicks: number;
    accountCheckoutStarts: number;
    guestCheckoutCreated: number;
    guestOrdersPaid: number;
    accountCheckoutCreated: number;
    accountOrdersPaid: number;
    guestCompletionRatePct: number;
    accountCompletionRatePct: number;
    authFailures: number;
  };
  operations: {
    stuckPaidOrders: number;
    mailBacklog: { queued: number; retryWait: number };
    deliveryOutcomes: { accepted: number; delivered: number; bounced: number; failed: number; cancelled: number };
    bounceOrFailureRatePct: number;
    flags: {
      guestCheckoutEnabled: boolean;
      deliveryWorkerEnabled: boolean;
      reconciliationEnabled: boolean;
    };
  };
}

export async function queryStoreMetrics(windowDays = 7, now = new Date()): Promise<StoreMetricsSnapshot> {
  const days = Math.min(Math.max(Math.trunc(windowDays), 1), 90);
  const since = new Date(now.getTime() - days * 24 * 60 * 60_000);
  const sinceDay = utcDay(since);
  const stuckCutoff = new Date(now.getTime() - STUCK_ORDER_AGE_MS);

  const [dailyRows, orderCounts, stuckOrders, deliveryCounts] = await Promise.all([
    StoreMetric.aggregate<{
      bookViews: number;
      buyNowClicks: number;
      accountCheckoutStarts: number;
      authFailures: number;
    }>([
      { $match: { day: { $gte: sinceDay } } },
      {
        $group: {
          _id: null,
          bookViews: { $sum: '$bookViews' },
          buyNowClicks: { $sum: '$buyNowClicks' },
          accountCheckoutStarts: { $sum: '$accountCheckoutStarts' },
          authFailures: { $sum: '$authFailures' },
        },
      },
    ]),
    Order.aggregate<{ _id: { guest: boolean; paid: boolean }; count: number }>([
      { $match: { createdAt: { $gte: since } } },
      {
        $group: {
          _id: {
            guest: { $eq: ['$purchaseType', 'guest'] },
            paid: { $eq: ['$status', 'paid'] },
          },
          count: { $sum: 1 },
        },
      },
    ]),
    Order.find({ purchaseType: 'guest', status: 'paid', createdAt: { $lte: stuckCutoff } }).select('_id').lean(),
    GuestDeliveryJob.aggregate<{ _id: string; count: number }>([
      { $group: { _id: '$status', count: { $sum: 1 } } },
    ]),
  ]);

  const daily = dailyRows[0] || { bookViews: 0, buyNowClicks: 0, accountCheckoutStarts: 0, authFailures: 0 };

  let guestCheckoutCreated = 0;
  let guestOrdersPaid = 0;
  let accountCheckoutCreated = 0;
  let accountOrdersPaid = 0;
  for (const row of orderCounts) {
    if (row._id.guest) {
      guestCheckoutCreated += row.count;
      if (row._id.paid) guestOrdersPaid += row.count;
    } else {
      accountCheckoutCreated += row.count;
      if (row._id.paid) accountOrdersPaid += row.count;
    }
  }

  let stuckPaidOrders = 0;
  if (stuckOrders.length > 0) {
    const paidIds = stuckOrders.map(o => o._id);
    const fulfilledJobs = await GuestDeliveryJob.distinct('order', {
      order: { $in: paidIds },
      status: { $in: ['accepted', 'delivered'] },
    });
    stuckPaidOrders = Math.max(0, paidIds.length - fulfilledJobs.length);
  }

  const byJobStatus: Record<string, number> = {};
  for (const row of deliveryCounts) byJobStatus[row._id] = row.count;

  const queued = byJobStatus.queued || 0;
  const retryWait = byJobStatus.retry_wait || 0;
  const accepted = byJobStatus.accepted || 0;
  const delivered = byJobStatus.delivered || 0;
  const bounced = byJobStatus.bounced || 0;
  const failed = byJobStatus.failed || 0;
  const cancelled = byJobStatus.cancelled || 0;
  const terminalMail = accepted + delivered + bounced + failed;

  return {
    windowDays: days,
    funnel: {
      bookViews: daily.bookViews,
      buyNowClicks: daily.buyNowClicks,
      accountCheckoutStarts: daily.accountCheckoutStarts,
      guestCheckoutCreated,
      guestOrdersPaid,
      accountCheckoutCreated,
      accountOrdersPaid,
      guestCompletionRatePct: guestCheckoutCreated ? Number(((guestOrdersPaid / guestCheckoutCreated) * 100).toFixed(1)) : 0,
      accountCompletionRatePct: accountCheckoutCreated ? Number(((accountOrdersPaid / accountCheckoutCreated) * 100).toFixed(1)) : 0,
      authFailures: daily.authFailures,
    },
    operations: {
      stuckPaidOrders,
      mailBacklog: { queued, retryWait },
      deliveryOutcomes: { accepted, delivered, bounced, failed, cancelled },
      bounceOrFailureRatePct: terminalMail ? Number((((bounced + failed) / terminalMail) * 100).toFixed(1)) : 0,
      flags: {
        guestCheckoutEnabled: process.env.GUEST_CHECKOUT_ENABLED === 'true',
        deliveryWorkerEnabled: process.env.DELIVERY_WORKER_ENABLED !== 'false',
        reconciliationEnabled: process.env.RECONCILIATION_ENABLED !== 'false',
      },
    },
  };
}
