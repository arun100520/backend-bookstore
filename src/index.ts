import express from 'express';
import { clientOrigin } from './config/authCookies.js';
import dotenv from 'dotenv';
import cors from 'cors';
import cookieParser from 'cookie-parser';

import { connectDB } from './config/db.js';
import { configureCloudinary } from './config/cloudinary.js';
import { errorHandler } from './middleware/errorHandler.js';
import { notFound } from './middleware/notFound.js';
import authRoutes from './routes/authRoutes.js';
import adminBookRoutes from './routes/adminBookRoutes.js';
import adminOrderRoutes from './routes/adminOrderRoutes.js';
import adminTaxonomyRoutes from './routes/adminTaxonomyRoutes.js';
import catalogRoutes from './routes/catalogRoutes.js';
import cartRoutes from './routes/cartRoutes.js';
import checkoutRoutes from './routes/checkoutRoutes.js';
import guestAccessRoutes from './routes/guestAccessRoutes.js';
import guestCheckoutRoutes from './routes/guestCheckoutRoutes.js';
import metricsRoutes from './routes/metricsRoutes.js';
import orderRoutes from './routes/orderRoutes.js';
import libraryRoutes from './routes/libraryRoutes.js';
import userRoutes from './routes/userRoutes.js';
import webhookRoutes from './routes/webhookRoutes.js';
import PaymentEvent from './models/PaymentEvent.js';
import Entitlement from './models/Entitlement.js';
import { reconciliationConfig, startReconciliationJob } from './jobs/reconcilePendingOrders.js';
import { deliveryWorkerConfig, startDeliveryWorker } from './jobs/processGuestDeliveries.js';
import { retentionConfig, startGuestRetentionJob } from './jobs/cleanupGuestData.js';
import AdminAuditLog from './models/AdminAuditLog.js';
import StoreMetric from './models/StoreMetric.js';
import { securityHeaders, trustedProxies, validateProductionConfig } from './config/security.js';
import RateLimit from './models/RateLimit.js';
import Registration from './models/Registration.js';
import VerificationReceipt from './models/VerificationReceipt.js';
import User from './models/User.js';
import Order from './models/Order.js';
import { guestCryptoConfig, validateGuestConfig } from './services/guestCrypto.js';
import { guestModels, inspectGuestMigration } from './migrations/guestOrders.js';
import mongoose from 'mongoose';

dotenv.config();

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', trustedProxies());
app.use(securityHeaders);
const PORT = process.env.PORT || 5000;

// ── Global middleware ─────────────────────────────────────────────────────────
app.use(
  cors({
    origin: clientOrigin(),
    credentials: true, // allow cookies to be sent cross-origin
  }),
);
app.use(cookieParser());
// Signature verification needs exact bytes, before the global JSON parser.
app.use('/api/webhooks', webhookRoutes);
// Guest routes own a strict 8 KiB parser and sanitized errors, before global JSON.
app.use('/api/guest-checkout', guestCheckoutRoutes);
app.use('/api/guest-access', guestAccessRoutes);
app.use('/api/metrics', metricsRoutes);
app.use(express.json());

// ── Routes ───────────────────────────────────────────────────────────────────
app.get('/health', (_req, res) => {
  res.status(200).json({ status: 'ok', timestamp: new Date().toISOString() });
});

// ── API Routes ────────────────────────────────────────────────────────────────
app.use('/api', catalogRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/cart', cartRoutes);
app.use('/api/checkout', checkoutRoutes);
app.use('/api/orders', orderRoutes);
app.use('/api/library', libraryRoutes);
app.use('/api/users', userRoutes);
app.use('/api/admin/books', adminBookRoutes);
app.use('/api/admin/orders', adminOrderRoutes);
app.use('/api/admin/taxonomy', adminTaxonomyRoutes);

// ── 404 + error handlers (must be last) ──────────────────────────────────────
app.use(notFound);
app.use(errorHandler);

// ── Boot ─────────────────────────────────────────────────────────────────────
async function start() {
  validateProductionConfig();
  validateGuestConfig();
  reconciliationConfig();
  deliveryWorkerConfig();
  retentionConfig();
  await connectDB(); // exits process on failure
  await Promise.all([PaymentEvent.init(), Entitlement.init(), RateLimit.init(), Registration.init(), VerificationReceipt.init(), User.init(), Order.init(), AdminAuditLog.init(), StoreMetric.init()]);
  await Promise.all(guestModels.map(model => model.init()));
  // Turning off purchase creation cannot make stored guest contacts undecryptable.
  if (await Order.exists({ purchaseType: 'guest' })) guestCryptoConfig();
  if (process.env.GUEST_CHECKOUT_ENABLED === 'true') {
    const schema = await inspectGuestMigration(mongoose.connection.db!);
    if (schema.migrationState !== 'applied' || !schema.validatorInstalled || schema.invalidOrders || schema.existingValidatorViolations || schema.missingIndexes.length) {
      throw new Error('Apply and verify the guest order schema migration before enabling guest checkout');
    }
  }
  configureCloudinary(); // warns if vars missing but doesn't block
  app.listen(PORT, () => {
    console.log(`[server] Running on http://localhost:${PORT}`);
  });
  startReconciliationJob();
  startDeliveryWorker();
  startGuestRetentionJob();
}

// Importing the app for HTTP tests must not start a second server or DB connection.
if (require.main === module) start();

export default app;
