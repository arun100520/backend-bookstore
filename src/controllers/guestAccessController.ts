import { createHash } from 'node:crypto';
import type { RequestHandler } from 'express';
import { Types } from 'mongoose';
import { z } from 'zod';
import Book from '../models/Book.js';
import GuestAccessGrant from '../models/GuestAccessGrant.js';
import GuestAccessToken from '../models/GuestAccessToken.js';
import GuestDeliveryJob from '../models/GuestDeliveryJob.js';
import Order from '../models/Order.js';
import { GuestCheckoutError } from '../middleware/guestCheckout.js';
import { rateStore } from '../middleware/rateLimit.js';
import { generateSignedPdfUrl, pdfPublicIdFromUrl } from '../services/cloudinaryService.js';
import { guestEmailInput } from '../services/guestCheckoutInput.js';
import { decryptGuestSecret, guestCryptoConfig, guestDigest, hashGuestToken, newGuestToken } from '../services/guestCrypto.js';
import { reissueGuestDelivery } from '../services/guestDelivery.js';

const DOWNLOAD_SESSION_TTL_MS = 15 * 60_000;
const RECOVERY_COOLDOWN_MS = 60_000;
const RECOVERY_MESSAGE = 'If this purchase can be recovered, we will email access instructions.';
const exchangeBodySchema = z.object({ token: z.string().min(1).max(128) }).strict();
const recoverBodySchema = z.object({
  orderNumber: z.string().trim().min(1).max(100),
  email: guestEmailInput,
}).strict();
const emptyBodySchema = z.object({}).strict();

type AccessRecord = {
  _id: Types.ObjectId;
  order: Types.ObjectId;
  book: Types.ObjectId;
  accessVersion: number;
  generation: number;
  revokedAt?: Date | null;
};

async function validateActiveGuestAccess(record: AccessRecord) {
  const [order, grant] = await Promise.all([
    Order.findById(record.order).select('_id purchaseType status items guestAccessVersion itemSnapshot').lean(),
    GuestAccessGrant.findOne({ order: record.order, book: record.book }).select('_id accessVersion revokedAt').lean(),
  ]);
  if (
    !order ||
    order.purchaseType !== 'guest' ||
    order.items.length !== 1 ||
    String(order.items[0].book) !== String(record.book)
  ) {
    throw new GuestCheckoutError(401, 'GUEST_ACCESS_REQUIRED', 'This access link is invalid or expired.');
  }
  if (order.status === 'refunded') {
    throw new GuestCheckoutError(403, 'ORDER_REFUNDED', 'This purchase has been refunded and access is no longer available.');
  }
  if (
    record.revokedAt ||
    order.status !== 'paid' ||
    !order.guestAccessVersion ||
    record.accessVersion !== order.guestAccessVersion ||
    !grant ||
    grant.revokedAt ||
    grant.accessVersion !== order.guestAccessVersion
  ) {
    throw new GuestCheckoutError(401, 'GUEST_ACCESS_REQUIRED', 'This access link is invalid or expired.');
  }
  return order;
}

export const exchangeGuestAccess: RequestHandler = async (req, res) => {
  const { token } = exchangeBodySchema.parse(req.body);
  let tokenHash: string;
  try {
    tokenHash = hashGuestToken(token);
  } catch {
    throw new GuestCheckoutError(401, 'GUEST_ACCESS_REQUIRED', 'This access link is invalid or expired.');
  }

  let limitResult;
  try {
    limitResult = await rateStore.consume(`guest-access-exchange-token:${tokenHash}`, 60_000);
  } catch {
    throw new GuestCheckoutError(503, 'GUEST_SERVICE_UNAVAILABLE', 'Please try again later.');
  }
  if (limitResult.count > 5) {
    res.set('Retry-After', String(limitResult.retryAfter));
    throw new GuestCheckoutError(429, 'RATE_LIMITED', 'Too many requests. Please try again later.');
  }

  const record = await GuestAccessToken.findOne({ tokenHash, purpose: 'email-access' })
    .select('_id order book accessVersion generation expiresAt revokedAt')
    .lean();
  if (!record || record.expiresAt.getTime() <= Date.now()) {
    throw new GuestCheckoutError(401, 'GUEST_ACCESS_REQUIRED', 'This access link is invalid or expired.');
  }

  const order = await validateActiveGuestAccess(record);
  const { token: sessionToken, tokenHash: sessionTokenHash } = newGuestToken();
  const expiresAt = new Date(Date.now() + DOWNLOAD_SESSION_TTL_MS);
  await GuestAccessToken.create({
    tokenHash: sessionTokenHash,
    order: order._id,
    book: record.book,
    accessVersion: order.guestAccessVersion!,
    generation: record.generation,
    purpose: 'download-session',
    expiresAt,
  });

  res.status(200).json({
    data: {
      token: sessionToken,
      expiresAt: expiresAt.toISOString(),
      book: { title: order.itemSnapshot!.title, format: 'PDF' as const },
    },
  });
};

export const downloadGuestBook: RequestHandler = async (req, res) => {
  emptyBodySchema.parse(req.body);
  const record = res.locals.guestDownloadToken as AccessRecord | undefined;
  if (!record) {
    throw new GuestCheckoutError(401, 'GUEST_ACCESS_REQUIRED', 'A valid download session is required.');
  }

  await validateActiveGuestAccess(record);

  const book = await Book.findById(record.book).select('pdfUrl').lean();
  if (!book || !book.pdfUrl) {
    throw new GuestCheckoutError(404, 'BOOK_PDF_UNAVAILABLE', 'The PDF for this book is temporarily unavailable.');
  }

  let url: string;
  try {
    url = generateSignedPdfUrl(pdfPublicIdFromUrl(book.pdfUrl));
  } catch {
    throw new GuestCheckoutError(503, 'PDF_DOWNLOAD_UNAVAILABLE', 'PDF download is temporarily unavailable. Please try again shortly.');
  }

  const expiresAtEpoch = Number(new URL(url).searchParams.get('expires_at'));
  if (!Number.isFinite(expiresAtEpoch)) {
    throw new GuestCheckoutError(503, 'PDF_DOWNLOAD_UNAVAILABLE', 'PDF download is temporarily unavailable. Please try again shortly.');
  }

  res.status(200).json({
    data: {
      url,
      expiresAt: new Date(expiresAtEpoch * 1000).toISOString(),
    },
  });
};

export const recoverGuestAccess: RequestHandler = async (req, res) => {
  const { orderNumber, email } = recoverBodySchema.parse(req.body);
  const config = guestCryptoConfig();
  const orderDigest = createHash('sha256').update(orderNumber).digest('hex');
  const emailDigest = guestDigest('email-lookup', email, config).digest;

  let orderBudget;
  let emailBudget;
  try {
    [orderBudget, emailBudget] = await Promise.all([
      rateStore.consume(`guest-recover-order:${orderDigest}`, 60 * 60_000),
      rateStore.consume(`guest-recover-email:${emailDigest}`, 24 * 60 * 60_000),
    ]);
  } catch {
    throw new GuestCheckoutError(503, 'GUEST_SERVICE_UNAVAILABLE', 'Please try again later.');
  }

  if (orderBudget.count <= 3 && emailBudget.count <= 5) {
    const lookupPairs = [...config.lookup.keys.keys()].map(version => ({
      guestEmailLookupKeyVersion: version,
      guestEmailLookup: guestDigest('email-lookup', email, config, version).digest,
    }));
    const candidates = await Order.find({
      purchaseType: 'guest',
      status: 'paid',
      orderNumber,
      $or: lookupPairs,
    })
      .select('+guestCustomer _id orderNumber purchaseType status items amountInPaise currency guestAccessVersion itemSnapshot')
      .limit(2)
      .lean();

    for (const candidate of candidates) {
      let customerEmail: unknown;
      try {
        customerEmail = decryptGuestSecret(candidate.guestCustomer!, 'order-contact', String(candidate._id), config).email;
      } catch {
        continue;
      }
      if (customerEmail !== email) continue;

      const recentJob = await GuestDeliveryJob.exists({
        order: candidate._id,
        createdAt: { $gt: new Date(Date.now() - RECOVERY_COOLDOWN_MS) },
      });
      if (!recentJob) {
        await reissueGuestDelivery(candidate, 'recovery');
      }
      break;
    }
  }

  res.status(202).json({ message: RECOVERY_MESSAGE });
};
