import mongoose, { Schema } from 'mongoose';
import { digestPattern } from './guestSchemas.js';

const schema = new Schema({
  tokenHash: { type: String, required: true, match: digestPattern, select: false },
  expiresAt: { type: Date, required: true },
  revokedAt: { type: Date },
  // Atomic admission slots prevent parallel distinct keys exceeding the pending limit.
  orderSlots: { type: [Schema.Types.ObjectId], default: [], select: false },
}, { timestamps: true, strict: 'throw' });
schema.index({ tokenHash: 1 }, { unique: true, name: 'guest_session_hash_v1' });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'guest_session_expiry_v1' });
export default mongoose.model('GuestCheckoutSession', schema);
