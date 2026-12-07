import type { ErrorRequestHandler, Request, RequestHandler } from 'express';
import { ZodError } from 'zod';
import { clientOrigin } from '../config/authCookies.js';
import GuestAccessToken from '../models/GuestAccessToken.js';
import GuestCheckoutSession from '../models/GuestCheckoutSession.js';
import { hashGuestToken } from '../services/guestCrypto.js';
import { incrementMetric } from '../services/metrics.js';
import { rateStore, sourceKey } from './rateLimit.js';

export class GuestCheckoutError extends Error {
  constructor(public status: number, public code: string, message: string,
    public data?: { orderId: string; orderNumber: string }) { super(message); }
}
export const guestEnabled = () => process.env.GUEST_CHECKOUT_ENABLED === 'true';
export function requireGuestEnabled(): void {
  if (!guestEnabled()) throw new GuestCheckoutError(503, 'GUEST_CHECKOUT_DISABLED', 'Guest checkout is unavailable.');
}
export const guestPrivacy: RequestHandler = (_req, res, next) => {
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow' });
  next();
};
export function singleHeader(req: Request, name: string): string | undefined {
  let count = 0;
  for (let i = 0; i < req.rawHeaders.length; i += 2) if (req.rawHeaders[i].toLowerCase() === name.toLowerCase()) count++;
  return count === 1 ? req.get(name) : undefined;
}
export const guestBrowserRequest: RequestHandler = (req, _res, next) => {
  if (Object.keys(req.query).length) return next(new GuestCheckoutError(400, 'INVALID_REQUEST', 'Query parameters are not accepted.'));
  if (req.method === 'POST') {
    if (singleHeader(req, 'Origin') !== clientOrigin()) return next(new GuestCheckoutError(403, 'ORIGIN_NOT_ALLOWED', 'Request origin is not allowed.'));
    if (!req.is('application/json')) return next(new GuestCheckoutError(415, 'JSON_REQUIRED', 'Use application/json.'));
  }
  next();
};
export const authenticateGuest: RequestHandler = async (req, res, next) => {
  const token = singleHeader(req, 'Authorization')?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
  let tokenHash: string;
  try { tokenHash = hashGuestToken(token || ''); }
  catch { return next(new GuestCheckoutError(401, 'GUEST_ACCESS_REQUIRED', 'A valid guest checkout session is required.')); }
  try {
    const session = await GuestCheckoutSession.findOne({ tokenHash, expiresAt: { $gt: new Date() }, revokedAt: { $exists: false } }).select('_id');
    if (!session) throw new GuestCheckoutError(401, 'GUEST_ACCESS_REQUIRED', 'A valid guest checkout session is required.');
    res.locals.guestSessionId = session._id;
    next();
  } catch (error) { next(error); }
};
export const authenticateGuestDownload: RequestHandler = async (req, res, next) => {
  const token = singleHeader(req, 'Authorization')?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
  let tokenHash: string;
  try { tokenHash = hashGuestToken(token || ''); }
  catch { return next(new GuestCheckoutError(401, 'GUEST_ACCESS_REQUIRED', 'A valid download session is required.')); }
  try {
    const record = await GuestAccessToken.findOne({ tokenHash, purpose: 'download-session' })
      .select('_id order book accessVersion generation expiresAt revokedAt').lean();
    if (!record || record.expiresAt.getTime() <= Date.now()) {
      throw new GuestCheckoutError(401, 'GUEST_ACCESS_REQUIRED', 'Your download session has expired. Open your email link again.');
    }
    res.locals.guestSessionId = record._id;
    res.locals.guestDownloadToken = record;
    next();
  } catch (error) { next(error); }
};
export function guestLimit(scope: string, max: number, windowMs: number, session = false): RequestHandler {
  return async (req, res, next) => {
    try {
      const key = session ? String(res.locals.guestSessionId) : sourceKey(req);
      const result = await rateStore.consume(`guest-${scope}:${key}`, windowMs);
      if (result.count > max) {
        res.set('Retry-After', String(result.retryAfter));
        throw new GuestCheckoutError(429, 'RATE_LIMITED', 'Too many requests. Please try again later.');
      }
      next();
    } catch (error) {
      next(error instanceof GuestCheckoutError ? error : new GuestCheckoutError(503, 'GUEST_SERVICE_UNAVAILABLE', 'Please try again later.'));
    }
  };
}

// JSON.parse silently accepts duplicate keys. Reject them before schema validation.
export function rejectDuplicateJsonKeys(_req: Request, _res: unknown, buffer: Buffer): void {
  const source = buffer.toString('utf8');
  JSON.parse(source); // Let the bounded parser reject malformed JSON.
  const tokens = source.match(/"(?:\\.|[^"\\])*"|[{}\[\]:,]|[^\s{}\[\]:,]+/g) || [];
  let index = 0;
  function value(): void {
    const token = tokens[index++];
    if (token === '{') {
      const keys = new Set<string>();
      while (tokens[index] !== '}') {
        const key = JSON.parse(tokens[index++]) as string;
        if (keys.has(key)) throw new GuestCheckoutError(400, 'INVALID_REQUEST', 'Duplicate JSON fields are not accepted.');
        keys.add(key); index++; value();
        if (tokens[index] !== ',') break;
        index++;
      }
      index++;
    } else if (token === '[') {
      while (tokens[index] !== ']') { value(); if (tokens[index] !== ',') break; index++; }
      index++;
    }
  }
  value();
}

// Do not let provider, database or parser exceptions reach generic logging with PII.
export const guestErrors: ErrorRequestHandler = (error, _req, res, _next) => {
  if (error instanceof GuestCheckoutError) {
    if (error.status === 401 || error.status === 403) incrementMetric('authFailures');
    res.status(error.status).json({ code: error.code, message: error.message, ...(error.data ? { data: error.data } : {}) });
  } else if (error instanceof ZodError) {
    res.status(400).json({ code: 'INVALID_REQUEST', message: 'Check the book, price and customer details.' });
  } else if (['entity.too.large', 'entity.parse.failed', 'entity.verify.failed', 'encoding.unsupported', 'charset.unsupported', 'request.aborted', 'request.size.invalid'].includes(error?.type)) {
    const status = error.type === 'entity.too.large' ? 413 : error.type.endsWith('unsupported') ? 415 : 400;
    res.status(status).json({ code: 'INVALID_REQUEST', message: 'Invalid request body.' });
  } else {
    res.status(503).json({ code: 'GUEST_SERVICE_UNAVAILABLE', message: 'Please try again with the same checkout key.' });
  }
};
