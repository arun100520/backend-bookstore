import type { Request, Response, NextFunction } from 'express';
import { Resend } from 'resend';
import { AppError } from '../middleware/errorHandler.js';
import GuestDeliveryJob from '../models/GuestDeliveryJob.js';

export async function resendWebhook(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (!Buffer.isBuffer(req.body)) throw new AppError(415, 'Webhook requires application/json');
    const webhookSecret = process.env.RESEND_WEBHOOK_SECRET;
    const id = req.get('svix-id') || '';
    const timestamp = req.get('svix-timestamp') || '';
    const signature = req.get('svix-signature') || '';
    if (!webhookSecret || !id || !timestamp || !signature) {
      throw new AppError(401, 'Invalid webhook signature');
    }

    let event;
    try {
      const resend = new Resend(process.env.RESEND_API_KEY || 're_unused');
      event = resend.webhooks.verify({
        payload: req.body.toString('utf8'),
        headers: { id, timestamp, signature },
        webhookSecret,
      });
    } catch {
      throw new AppError(401, 'Invalid webhook signature');
    }

    const data = event.data as { email_id?: unknown } | undefined;
    const emailId = typeof data?.email_id === 'string' && data.email_id.trim() ? data.email_id : undefined;
    if (emailId) {
      if (event.type === 'email.delivered') {
        await GuestDeliveryJob.updateOne(
          { providerMessageId: emailId, status: { $in: ['accepted', 'sending'] } },
          {
            $set: { status: 'delivered' },
            $unset: { payload: 1, payloadExpiresAt: 1, leaseOwner: 1, leaseExpiresAt: 1, failureCategory: 1 },
          },
        );
      } else if (event.type === 'email.bounced' || event.type === 'email.complained' || event.type === 'email.suppressed') {
        await GuestDeliveryJob.updateOne(
          { providerMessageId: emailId, status: { $in: ['accepted', 'delivered'] } },
          {
            $set: { status: 'bounced', failureCategory: 'permanent' },
            $unset: { payload: 1, payloadExpiresAt: 1, leaseOwner: 1, leaseExpiresAt: 1 },
          },
        );
      } else if (event.type === 'email.failed') {
        await GuestDeliveryJob.updateOne(
          { providerMessageId: emailId, status: 'accepted' },
          {
            $set: { status: 'failed', failureCategory: 'permanent' },
            $unset: { payload: 1, payloadExpiresAt: 1, leaseOwner: 1, leaseExpiresAt: 1 },
          },
        );
      }
    }

    res.status(200).json({ received: true });
  } catch (error) {
    next(error);
  }
}
