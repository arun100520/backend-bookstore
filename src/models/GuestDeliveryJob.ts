import mongoose, { Schema } from 'mongoose';
import { encryptedEnvelopeSchema, positiveInteger } from './guestSchemas.js';

export const deliveryStatuses = ['queued', 'sending', 'retry_wait', 'accepted', 'delivered', 'bounced', 'failed', 'cancelled'] as const;
const schema = new Schema({
  order: { type: Schema.Types.ObjectId, ref: 'Order', required: true, immutable: true },
  kind: { type: String, enum: ['initial', 'recovery', 'correction'], required: true },
  generation: { type: Number, required: true, validate: positiveInteger },
  accessVersion: { type: Number, required: true, validate: positiveInteger },
  deduplicationKey: { type: String, required: true, maxlength: 200, immutable: true },
  payload: { type: encryptedEnvelopeSchema, select: false },
  payloadExpiresAt: { type: Date }, // Cleanup must unset payload, never TTL-delete the delivery audit.
  status: { type: String, enum: deliveryStatuses, required: true, default: 'queued' },
  attempts: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
  nextAttemptAt: { type: Date, default: Date.now },
  leaseOwner: { type: String, maxlength: 100 },
  leaseExpiresAt: { type: Date },
  providerMessageId: { type: String, maxlength: 200 },
  failureCategory: { type: String, enum: ['transient', 'uncertain', 'permanent', 'configuration', 'expired', 'revoked'] },
}, { timestamps: true, strict: 'throw' });
schema.index({ deduplicationKey: 1 }, { unique: true, name: 'guest_delivery_dedup_v1' });
schema.index({ order: 1, generation: 1 }, { unique: true, name: 'guest_delivery_generation_v1' });
schema.index({ order: 1, kind: 1 }, { unique: true, name: 'guest_delivery_initial_v1', partialFilterExpression: { kind: 'initial' } });
schema.index({ status: 1, nextAttemptAt: 1, leaseExpiresAt: 1 }, { name: 'guest_delivery_queue_v1' });
export default mongoose.model('GuestDeliveryJob', schema);
