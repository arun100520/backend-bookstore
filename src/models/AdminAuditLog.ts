import mongoose, { Schema } from 'mongoose';

const schema = new Schema({
  actor: { type: Schema.Types.ObjectId, ref: 'User', required: true, immutable: true },
  order: { type: Schema.Types.ObjectId, ref: 'Order', required: true, immutable: true },
  action: {
    type: String,
    enum: ['guest_delivery_resend', 'guest_delivery_contact_correction', 'guest_contact_reveal', 'order_reconciliation'],
    required: true,
    immutable: true,
  },
  reason: { type: String, required: true, maxlength: 500 },
  proofReference: { type: String, maxlength: 200 },
  summary: { type: String, required: true, maxlength: 500 },
}, { timestamps: { createdAt: true, updatedAt: false }, strict: 'throw' });

schema.index({ order: 1, createdAt: -1 }, { name: 'admin_audit_order_v1' });

export default mongoose.model('AdminAuditLog', schema);
