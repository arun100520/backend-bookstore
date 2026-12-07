import { validateBody, validateId, emptyBody } from '../middleware/validate.js';
import { Router } from 'express';
import { z } from 'zod';
import { authenticate, isAdmin } from '../middleware/auth.js';
import { rateLimit } from '../middleware/rateLimit.js';
import { listAdminOrders, getOrderEvents, resyncOrder, getAdminOrder, resendGuestOrderDelivery, revealGuestOrderContact, correctGuestOrderContact, getAdminMetrics } from '../controllers/adminOrderController.js';
import { guestEmailInput } from '../services/guestCheckoutInput.js';

const adminResendSchema = z.object({ reason: z.string().trim().min(3).max(500) }).strict();
const adminRevealSchema = z.object({ reason: z.string().trim().min(3).max(500) }).strict();
const adminContactCorrectionSchema = z.object({
  email: guestEmailInput,
  reason: z.string().trim().min(5).max(500),
  proofReference: z.string().trim().min(5).max(200),
}).strict();
const router = Router();
router.use(authenticate, isAdmin);
router.get('/', listAdminOrders);
router.get('/metrics', getAdminMetrics);
router.get('/:id', getAdminOrder);
router.get('/:id/events', getOrderEvents);
router.post('/:id/resync', validateId(), validateBody(emptyBody), resyncOrder);
router.post(
  '/:id/guest-delivery/resend',
  validateId(),
  validateBody(adminResendSchema),
  rateLimit('admin-resend-actor', 5, 60 * 60_000, req => req.user!.userId),
  rateLimit('admin-resend-order', 3, 60 * 60_000, req => String(req.params.id)),
  resendGuestOrderDelivery,
);
router.post(
  '/:id/guest-delivery/contact-reveal',
  validateId(),
  validateBody(adminRevealSchema),
  rateLimit('admin-contact-reveal', 20, 60 * 60_000, req => req.user!.userId),
  revealGuestOrderContact,
);
router.patch(
  '/:id/guest-delivery/contact',
  validateId(),
  validateBody(adminContactCorrectionSchema),
  rateLimit('admin-contact-actor', 5, 60 * 60_000, req => req.user!.userId),
  correctGuestOrderContact,
);
export default router;
