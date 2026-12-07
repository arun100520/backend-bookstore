import mongoose, { Schema } from 'mongoose';
import { digestPattern, positiveInteger } from './guestSchemas.js';

const schema = new Schema({
  tokenHash: { type: String, required: true, match: digestPattern, select: false },
  order: { type: Schema.Types.ObjectId, ref: 'Order', required: true, immutable: true },
  book: { type: Schema.Types.ObjectId, ref: 'Book', required: true, immutable: true },
  accessVersion: { type: Number, required: true, validate: positiveInteger },
  generation: { type: Number, required: true, validate: positiveInteger },
  purpose: { type: String, enum: ['email-access', 'download-session'], required: true },
  expiresAt: { type: Date, required: true },
  revokedAt: { type: Date },
}, { timestamps: true, strict: 'throw' });
schema.index({ tokenHash: 1 }, { unique: true, name: 'guest_token_hash_v1' });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'guest_token_expiry_v1' });
schema.index({ order: 1, purpose: 1, generation: -1 }, { name: 'guest_token_order_v1' });
export default mongoose.model('GuestAccessToken', schema);
