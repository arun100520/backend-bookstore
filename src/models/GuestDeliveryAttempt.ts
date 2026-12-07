import mongoose, { Schema } from 'mongoose';
import { positiveInteger } from './guestSchemas.js';

const schema = new Schema({
  order: { type: Schema.Types.ObjectId, ref: 'Order', required: true, immutable: true },
  job: { type: Schema.Types.ObjectId, ref: 'GuestDeliveryJob', required: true, immutable: true },
  attemptNumber: { type: Number, required: true, validate: positiveInteger },
  status: { type: String, enum: ['accepted', 'retry_wait', 'failed', 'cancelled'], required: true },
  failureCategory: { type: String, enum: ['transient', 'uncertain', 'permanent', 'configuration', 'expired', 'revoked'] },
  providerMessageId: { type: String, maxlength: 200 },
  startedAt: { type: Date, required: true },
  finishedAt: { type: Date, required: true },
}, { timestamps: false, strict: 'throw' });

schema.index({ job: 1, attemptNumber: 1 }, { unique: true, name: 'guest_delivery_attempt_v1' });
schema.index({ order: 1, startedAt: -1 }, { name: 'guest_delivery_attempt_order_v1' });

export default mongoose.model('GuestDeliveryAttempt', schema);
