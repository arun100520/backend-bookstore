import { Router, json } from 'express';
import { createGuestOrder, createGuestSession, getGuestOrderStatus, guestCheckoutConfig } from '../controllers/guestCheckoutController.js';
import { authenticateGuest, guestBrowserRequest, guestErrors, guestLimit, guestPrivacy, rejectDuplicateJsonKeys } from '../middleware/guestCheckout.js';

const router = Router();
router.use(guestPrivacy, guestBrowserRequest);
router.get('/config', guestLimit('config-ip', 120, 60_000), guestCheckoutConfig);
router.post('/sessions', guestLimit('sessions-ip', 10, 10 * 60_000),
  json({ limit: '8kb', inflate: false, verify: rejectDuplicateJsonKeys }), createGuestSession);
router.post('/orders', guestLimit('orders-ip', 20, 10 * 60_000), authenticateGuest,
  guestLimit('orders-session', 10, 60_000, true),
  json({ limit: '8kb', inflate: false, verify: rejectDuplicateJsonKeys }), createGuestOrder);
router.get('/orders/:orderId', guestLimit('order-status-ip', 120, 60_000), authenticateGuest,
  guestLimit('order-status-session', 30, 60_000, true), getGuestOrderStatus);
router.use(guestErrors);
export default router;
