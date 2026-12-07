import { Router, json } from 'express';
import { z } from 'zod';
import { guestErrors, guestPrivacy } from '../middleware/guestCheckout.js';
import { rateLimit } from '../middleware/rateLimit.js';
import { incrementMetric } from '../services/metrics.js';

const funnelEventSchema = z.strictObject({
  event: z.enum(['book_view', 'buy_now_click', 'checkout_start']),
  bookId: z.string().regex(/^[a-f0-9]{24}$/i).optional(),
});

const router = Router();
router.use(guestPrivacy);

router.post(
  '/funnel',
  rateLimit('metrics-ip', 120, 60_000),
  json({ limit: '2kb', inflate: false }),
  (req, res, next) => {
    try {
      const parsed = funnelEventSchema.parse(req.body);
      const field =
        parsed.event === 'book_view'
          ? 'bookViews'
          : parsed.event === 'buy_now_click'
            ? 'buyNowClicks'
            : 'accountCheckoutStarts';
      incrementMetric(field);
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  },
);

router.use(guestErrors);
export default router;
