import type { Request, Response, NextFunction } from 'express';
import { isObjectIdOrHexString } from 'mongoose';
import { z } from 'zod';
import Order from '../models/Order.js';
import PaymentEvent from '../models/PaymentEvent.js';
import AdminAuditLog from '../models/AdminAuditLog.js';
import GuestAccessGrant from '../models/GuestAccessGrant.js';
import GuestAccessToken from '../models/GuestAccessToken.js';
import GuestDeliveryJob from '../models/GuestDeliveryJob.js';
import { AppError } from '../middleware/errorHandler.js';
import { reconcileOrder } from '../jobs/reconcilePendingOrders.js';
import { decryptGuestSecret, encryptGuestSecret, guestDigest } from '../services/guestCrypto.js';
import { reissueGuestDelivery } from '../services/guestDelivery.js';
import { queryStoreMetrics } from '../services/metrics.js';

const querySchema = z.object({
  page: z.string().regex(/^[1-9]\d*$/).default('1').transform(Number).pipe(z.number().int().max(1_000_000)),
  limit: z.string().regex(/^[1-9]\d*$/).default('20').transform(Number).pipe(z.number().int().max(100)),
  purchaseType: z.enum(['account', 'guest']).optional(),
  status: z.enum(['created', 'paid', 'failed', 'refunded']).optional(),
  q: z.string().trim().max(100).optional(),
});

function pagination(req: Request) {
  const parsed = querySchema.safeParse(req.query);
  if (!parsed.success) throw new AppError(400, 'Invalid pagination or filter');
  return parsed.data;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function maskEmail(email: string): string {
  const [local, domain] = email.split('@');
  if (!local || !domain) return 'Masked';
  const visible = local.slice(0, Math.min(2, local.length));
  return `${visible}***@${domain}`;
}

export function maskPhone(phone: string): string {
  const trimmed = phone.trim();
  if (trimmed.length <= 4) return '****';
  return `${trimmed.slice(0, Math.min(3, trimmed.length - 4))}${'*'.repeat(Math.max(4, trimmed.length - 7))}${trimmed.slice(-4)}`;
}

function safeDecryptSummary(orderId: unknown, envelope: unknown): {
  maskedEmail: string;
  maskedPhone: string;
  redacted: boolean;
} {
  if (!envelope || typeof envelope !== 'object') {
    return { maskedEmail: 'Unavailable', maskedPhone: 'Unavailable', redacted: false };
  }
  try {
    const contact = decryptGuestSecret(envelope as never, 'order-contact', String(orderId));
    const redacted = contact.redacted === true;
    const email = typeof contact.email === 'string' ? maskEmail(contact.email) : redacted ? 'Redacted (retention)' : 'Unavailable';
    const phone = typeof contact.phone === 'string' ? maskPhone(contact.phone) : redacted ? 'Redacted (retention)' : 'Unavailable';
    return { maskedEmail: email, maskedPhone: phone, redacted };
  } catch {
    return { maskedEmail: 'Encrypted', maskedPhone: 'Encrypted', redacted: false };
  }
}

async function requireOrder(req: Request) {
  if (!isObjectIdOrHexString(req.params.id)) throw new AppError(400, 'Invalid order ID');
  const order = await Order.findById(req.params.id);
  if (!order) throw new AppError(404, 'Order not found');
  return order;
}

export async function listAdminOrders(req: Request, res: Response, next: NextFunction): Promise<void> {
  res.set('Cache-Control', 'no-store');
  try {
    const { page, limit, purchaseType, status, q } = pagination(req);
    const filter: Record<string, unknown> = {};
    if (purchaseType === 'account') filter.$or = [{ purchaseType: 'account' }, { purchaseType: { $exists: false } }];
    else if (purchaseType === 'guest') filter.purchaseType = 'guest';
    if (status) filter.status = status;
    if (q) filter.orderNumber = { $regex: escapeRegex(q), $options: 'i' };

    const [orders, total] = await Promise.all([
      Order.find(filter).select('_id user purchaseType orderNumber items amountInPaise currency status cashfreeOrderId createdAt updatedAt')
        .sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      Order.countDocuments(filter),
    ]);

    const guestIds = orders.filter(o => o.purchaseType === 'guest').map(o => o._id);
    if (!guestIds.length) {
      res.json({ data: orders, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } });
      return;
    }

    const [guestContacts, latestJobs] = await Promise.all([
      Order.find({ _id: { $in: guestIds } }).select('_id guestCustomer guestAccessVersion').lean(),
      GuestDeliveryJob.find({ order: { $in: guestIds } })
        .select('order accessVersion generation status')
        .sort({ generation: -1, _id: -1 })
        .lean(),
    ]);

    const contactMap = new Map(guestContacts.map(row => [String(row._id), row]));
    const jobStatusMap = new Map<string, string>();
    for (const job of latestJobs) {
      const key = String(job.order);
      if (!jobStatusMap.has(key)) jobStatusMap.set(key, job.status);
    }

    const enriched = orders.map(order => {
      if (order.purchaseType !== 'guest') return order;
      const contactRow = contactMap.get(String(order._id));
      const summary = safeDecryptSummary(order._id, contactRow?.guestCustomer);
      return {
        ...order,
        deliveryStatus: jobStatusMap.get(String(order._id)) ?? 'not_queued',
        guestSummary: { maskedEmail: summary.maskedEmail },
      };
    });

    res.json({ data: enriched, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } });
  } catch (err) { next(err); }
}

export async function getAdminOrder(req: Request, res: Response, next: NextFunction): Promise<void> {
  res.set('Cache-Control', 'no-store');
  try {
    if (!isObjectIdOrHexString(req.params.id)) throw new AppError(400, 'Invalid order ID');
    const order = await Order.findById(req.params.id)
      .select('_id user purchaseType orderNumber items amountInPaise currency status cashfreeOrderId createdAt updatedAt').lean();
    if (!order) throw new AppError(404, 'Order not found');

    if (order.purchaseType !== 'guest') {
      res.json({ data: order });
      return;
    }

    const [guestDetail, deliveryJobs, auditLogs] = await Promise.all([
      Order.findById(order._id).select('+guestCustomer guestAccessVersion itemSnapshot providerClosed disputeHold').lean(),
      GuestDeliveryJob.find({ order: order._id })
        .select('_id kind generation accessVersion status attempts nextAttemptAt providerMessageId failureCategory createdAt updatedAt')
        .sort({ generation: -1, _id: -1 })
        .lean(),
      AdminAuditLog.find({ order: order._id })
        .select('_id actor action reason proofReference summary createdAt')
        .sort({ createdAt: -1, _id: -1 })
        .limit(25)
        .lean(),
    ]);

    const summary = safeDecryptSummary(order._id, guestDetail?.guestCustomer);
    res.json({
      data: {
        ...order,
        providerClosed: Boolean(guestDetail?.providerClosed),
        disputeHold: Boolean(guestDetail?.disputeHold),
        itemSnapshot: guestDetail?.itemSnapshot,
        guestSummary: {
          maskedEmail: summary.maskedEmail,
          maskedPhone: summary.maskedPhone,
          redacted: summary.redacted,
          guestAccessVersion: guestDetail?.guestAccessVersion ?? 1,
        },
        deliveryStatus: deliveryJobs[0]?.status ?? 'not_queued',
        deliveryJobs,
        auditLogs,
      },
    });
  } catch (err) { next(err); }
}

export async function getOrderEvents(req: Request, res: Response, next: NextFunction): Promise<void> {
  res.set('Cache-Control', 'no-store');
  try {
    const { page, limit } = pagination(req);
    const order = await requireOrder(req);
    const filter = { order: order._id };
    const [events, total] = await Promise.all([
      PaymentEvent.find(filter).sort({ receivedAt: 1, _id: 1 }).skip((page - 1) * limit).limit(limit).lean(),
      PaymentEvent.countDocuments(filter),
    ]);
    res.json({ data: events, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } });
  } catch (err) { next(err); }
}

export async function resyncOrder(req: Request, res: Response, next: NextFunction): Promise<void> {
  res.set('Cache-Control', 'no-store');
  try {
    const order = await requireOrder(req);
    const status = await reconcileOrder(order);
    await AdminAuditLog.create({
      actor: req.user!.userId,
      order: order._id,
      action: 'order_reconciliation',
      reason: 'Manual admin resync',
      summary: `Reconciled order status -> ${status}`,
    });
    res.json({ data: { orderId: String(order._id), status } });
  } catch (err) { next(err); }
}

export async function resendGuestOrderDelivery(req: Request, res: Response, next: NextFunction): Promise<void> {
  res.set('Cache-Control', 'no-store');
  try {
    const order = await requireOrder(req);
    if (order.purchaseType !== 'guest') throw new AppError(409, 'Guest delivery resend is only supported for guest orders');
    if (order.status !== 'paid') throw new AppError(409, 'Only paid guest orders can be resent');
    const { generation } = await reissueGuestDelivery(order, 'recovery');
    await AdminAuditLog.create({
      actor: req.user!.userId,
      order: order._id,
      action: 'guest_delivery_resend',
      reason: req.body.reason,
      summary: `Queued guest delivery generation ${generation} (accessVersion ${order.guestAccessVersion})`,
    });
    res.status(202).json({ data: { orderId: String(order._id), generation, status: 'queued' } });
  } catch (err) { next(err); }
}

export async function revealGuestOrderContact(req: Request, res: Response, next: NextFunction): Promise<void> {
  res.set('Cache-Control', 'no-store');
  try {
    if (!isObjectIdOrHexString(req.params.id)) throw new AppError(400, 'Invalid order ID');
    const order = await Order.findById(req.params.id).select('+guestCustomer purchaseType').lean();
    if (!order) throw new AppError(404, 'Order not found');
    if (order.purchaseType !== 'guest') throw new AppError(409, 'Contact details are only stored on guest orders');
    if (!order.guestCustomer) throw new AppError(409, 'Guest contact is unavailable');

    const decrypted = decryptGuestSecret(order.guestCustomer, 'order-contact', String(order._id));
    await AdminAuditLog.create({
      actor: req.user!.userId,
      order: order._id,
      action: 'guest_contact_reveal',
      reason: req.body.reason,
      summary: 'Administrator viewed full guest contact details',
    });

    res.json({
      data: {
        name: typeof decrypted.name === 'string' ? decrypted.name : null,
        email: typeof decrypted.email === 'string' ? decrypted.email : null,
        phone: typeof decrypted.phone === 'string' ? decrypted.phone : null,
        redacted: decrypted.redacted === true,
      },
    });
  } catch (err) { next(err); }
}

export async function correctGuestOrderContact(req: Request, res: Response, next: NextFunction): Promise<void> {
  res.set('Cache-Control', 'no-store');
  try {
    if (!isObjectIdOrHexString(req.params.id)) throw new AppError(400, 'Invalid order ID');
    const order = await Order.findById(req.params.id).select('+guestCustomer');
    if (!order) throw new AppError(404, 'Order not found');
    if (order.purchaseType !== 'guest') throw new AppError(409, 'Contact correction is only supported for guest orders');
    if (order.status !== 'paid') throw new AppError(409, 'Only paid guest orders can be corrected');
    if (!order.guestCustomer) throw new AppError(409, 'Guest contact is unavailable');

    const currentContact = decryptGuestSecret(order.guestCustomer, 'order-contact', String(order._id));
    if (currentContact.redacted === true && typeof currentContact.email !== 'string') {
      throw new AppError(409, 'Contact details were permanently redacted for retention');
    }

    const oldEmail = typeof currentContact.email === 'string' ? currentContact.email : '';
    const newEmail = req.body.email as string;
    if (oldEmail === newEmail) {
      throw new AppError(409, 'New delivery email matches the existing purchase email');
    }

    const currentVersion = order.guestAccessVersion ?? 1;
    const nextVersion = currentVersion + 1;
    const updatedContact: Record<string, unknown> = {
      ...(typeof currentContact.name === 'string' ? { name: currentContact.name } : {}),
      email: newEmail,
      ...(typeof currentContact.phone === 'string' ? { phone: currentContact.phone } : {}),
      ...(currentContact.redacted === true ? { redacted: true } : {}),
    };

    const guestCustomer = encryptGuestSecret(updatedContact, 'order-contact', String(order._id));
    const lookup = guestDigest('email-lookup', newEmail);
    const updated = await Order.findOneAndUpdate(
      { _id: order._id, status: 'paid', guestAccessVersion: currentVersion },
      {
        $set: {
          guestCustomer,
          guestEmailLookup: lookup.digest,
          guestEmailLookupKeyVersion: lookup.keyVersion,
          guestAccessVersion: nextVersion,
        },
      },
      { returnDocument: 'after', runValidators: true },
    );
    if (!updated) throw new AppError(409, 'Order state changed concurrently; refresh and retry');

    const now = new Date();
    await Promise.all([
      GuestAccessToken.updateMany(
        { order: order._id, accessVersion: { $lt: nextVersion }, revokedAt: { $exists: false } },
        { $set: { revokedAt: now } },
      ),
      GuestAccessGrant.updateMany(
        { order: order._id },
        { $set: { accessVersion: nextVersion } },
      ),
      GuestDeliveryJob.updateMany(
        { order: order._id, accessVersion: { $lt: nextVersion }, status: { $in: ['queued', 'sending', 'retry_wait'] } },
        {
          $set: { status: 'cancelled', failureCategory: 'expired' },
          $unset: { payload: 1, payloadExpiresAt: 1, leaseOwner: 1, leaseExpiresAt: 1 },
        },
      ),
    ]);

    const { generation } = await reissueGuestDelivery(updated, 'correction');
    await AdminAuditLog.create({
      actor: req.user!.userId,
      order: order._id,
      action: 'guest_delivery_contact_correction',
      reason: req.body.reason,
      proofReference: req.body.proofReference,
      summary: `Corrected guest email (${oldEmail ? maskEmail(oldEmail) : 'unknown'} -> ${maskEmail(newEmail)}), accessVersion ${currentVersion} -> ${nextVersion}, queued generation ${generation}`,
    });

    res.json({
      data: {
        orderId: String(order._id),
        guestAccessVersion: nextVersion,
        generation,
        guestSummary: { maskedEmail: maskEmail(newEmail) },
      },
    });
  } catch (err) { next(err); }
}

const metricsQuerySchema = z.object({
  days: z.string().regex(/^[1-9]\d*$/).default('7').transform(Number).pipe(z.number().int().min(1).max(90)),
});

export async function getAdminMetrics(req: Request, res: Response, next: NextFunction): Promise<void> {
  res.set('Cache-Control', 'no-store');
  try {
    const parsed = metricsQuerySchema.safeParse(req.query);
    if (!parsed.success) throw new AppError(400, 'Invalid metrics window');
    const data = await queryStoreMetrics(parsed.data.days);
    res.json({ data });
  } catch (err) { next(err); }
}
