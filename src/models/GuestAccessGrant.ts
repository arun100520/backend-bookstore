import mongoose, { Schema } from 'mongoose';
import { positiveInteger } from './guestSchemas.js';

const schema = new Schema({
  order: { type: Schema.Types.ObjectId, ref: 'Order', required: true, immutable: true },
  book: { type: Schema.Types.ObjectId, ref: 'Book', required: true, immutable: true },
  accessVersion: { type: Number, required: true, validate: positiveInteger },
  grantedAt: { type: Date, required: true, default: Date.now },
  revokedAt: { type: Date },
}, { strict: 'throw' });
schema.index({ order: 1, book: 1 }, { unique: true, name: 'guest_grant_order_book_v1' });
export default mongoose.model('GuestAccessGrant', schema);
