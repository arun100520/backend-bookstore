import { Router, json } from 'express';
import { downloadGuestBook, exchangeGuestAccess, recoverGuestAccess } from '../controllers/guestAccessController.js';
import {
  authenticateGuestDownload,
  guestBrowserRequest,
  guestErrors,
  guestLimit,
  guestPrivacy,
  rejectDuplicateJsonKeys,
} from '../middleware/guestCheckout.js';

const router = Router();
router.use(guestPrivacy, guestBrowserRequest);
router.post(
  '/exchange',
  guestLimit('access-exchange-ip', 10, 10 * 60_000),
  json({ limit: '8kb', inflate: false, verify: rejectDuplicateJsonKeys }),
  exchangeGuestAccess,
);
router.post(
  '/download',
  guestLimit('access-download-ip', 30, 10 * 60_000),
  authenticateGuestDownload,
  guestLimit('access-download-session', 10, 10 * 60_000, true),
  json({ limit: '8kb', inflate: false, verify: rejectDuplicateJsonKeys }),
  downloadGuestBook,
);
router.post(
  '/recover',
  guestLimit('access-recover-ip', 5, 60 * 60_000),
  json({ limit: '8kb', inflate: false, verify: rejectDuplicateJsonKeys }),
  recoverGuestAccess,
);
router.use(guestErrors);
export default router;
