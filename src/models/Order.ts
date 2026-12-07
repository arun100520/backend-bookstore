import mongoose, { Document, Schema, Types } from 'mongoose';
import { encryptedEnvelopeSchema, digestPattern, keyVersionPattern, positiveInteger, uuidPattern, type EncryptedEnvelope } from './guestSchemas.js';

export interface IOrderItem {
  cartItemId?: Types.ObjectId; // Exact cart line selected for this checkout
  book: Types.ObjectId;
  quantity: number;
  priceAtPurchase: number; // Snapshot of the price in paise at the time of order
}

export interface IOrder extends Document {
  purchaseType: 'account' | 'guest';
  user?: Types.ObjectId;
  guestSessionId?: Types.ObjectId;
  guestCheckoutKey?: string;
  guestRequestFingerprint?: string;
  fingerprintKeyVersion?: string;
  guestCustomer?: EncryptedEnvelope;
  guestEmailLookup?: string;
  guestEmailLookupKeyVersion?: string;
  guestAccessVersion?: number;
  itemSnapshot?: { title: string; authors: string[]; format: 'PDF' };
  orderNumber: string;
  items: IOrderItem[];
  amountInPaise: number;
  currency: string;
  status: 'created' | 'paid' | 'failed' | 'refunded';
  cashfreeOrderId?: string;
  checkoutKey?: string;
  checkoutPhoneHash?: string;
  providerClosed?: boolean;
  disputeHold?: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const orderItemSchema = new Schema<IOrderItem>({
  cartItemId: { type: Schema.Types.ObjectId },
  book: { type: Schema.Types.ObjectId, ref: 'Book', required: true },
  quantity: { type: Number, required: true, default: 1, min: 1 },
  priceAtPurchase: { type: Number, required: true },
});

const orderSchema = new Schema<IOrder>(
  {
    purchaseType: { type: String, enum: ['account', 'guest'], default: 'account', immutable: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: function () { return this.purchaseType !== 'guest'; } },
    guestSessionId: { type: Schema.Types.ObjectId, ref: 'GuestCheckoutSession', required: guestRequired, immutable: true },
    guestCheckoutKey: { type: String, lowercase: true, match: uuidPattern, required: guestRequired, immutable: true },
    guestRequestFingerprint: { type: String, match: digestPattern, required: guestRequired, select: false },
    fingerprintKeyVersion: { type: String, match: keyVersionPattern, required: guestRequired, select: false },
    guestCustomer: { type: encryptedEnvelopeSchema, required: guestRequired, select: false },
    guestEmailLookup: { type: String, match: digestPattern, required: guestRequired, select: false },
    guestEmailLookupKeyVersion: { type: String, match: keyVersionPattern, required: guestRequired, select: false },
    guestAccessVersion: { type: Number, required: guestRequired, validate: positiveInteger },
    itemSnapshot: { type: new Schema({
      title: { type: String, required: true, maxlength: 1000 },
      authors: { type: [String], required: true },
      format: { type: String, enum: ['PDF'], required: true },
    }, { _id: false, strict: 'throw' }), required: guestRequired },
    orderNumber: { type: String, required: true, unique: true },
    items: { type: [orderItemSchema], required: true },
    amountInPaise: { type: Number, required: true },
    currency: { type: String, required: true, default: 'INR' },
    status: {
      type: String,
      enum: ['created', 'paid', 'failed', 'refunded'],
      default: 'created',
    },
    cashfreeOrderId: { type: String }, // Merchant order_id, saved before calling Cashfree
    checkoutKey: { type: String },
    checkoutPhoneHash: { type: String },
    providerClosed: { type: Boolean, default: false },
    disputeHold: { type: Boolean },
  },
  { timestamps: true }
);

function guestRequired(this: IOrder) { return this.purchaseType === 'guest'; }
export const guestOrderFields = ['guestSessionId', 'guestCheckoutKey', 'guestRequestFingerprint', 'fingerprintKeyVersion',
  'guestCustomer', 'guestEmailLookup', 'guestEmailLookupKeyVersion', 'guestAccessVersion', 'itemSnapshot'] as const;

orderSchema.pre('validate', function () {
  const forbidden = this.purchaseType === 'guest' ? ['user', 'checkoutKey', 'checkoutPhoneHash'] : guestOrderFields;
  for (const field of forbidden) {
    if (this.get(field) !== undefined) this.invalidate(field, 'Field is not allowed for this purchase type');
  }
  if (this.purchaseType === 'guest' && this.isSelected('items') &&
    (this.items.length !== 1 || this.items[0]?.quantity !== 1 || this.items[0]?.cartItemId !== undefined)) {
    this.invalidate('items', 'Guest orders require one book, quantity one, without a cart line');
  }
  if (this.purchaseType === 'guest' && this.isSelected('amountInPaise') &&
    (!Number.isSafeInteger(this.amountInPaise) || this.amountInPaise < 100 ||
      (this.isSelected('items') && this.items[0]?.priceAtPurchase !== this.amountInPaise))) {
    this.invalidate('amountInPaise', 'Invalid guest order amount');
  }
  if (this.purchaseType === 'guest' && this.isSelected('currency') && this.currency !== 'INR') this.invalidate('currency', 'Guest orders use INR');
});

orderSchema.index({ status: 1, createdAt: 1 });
orderSchema.index({ user: 1, createdAt: -1, _id: -1 });
orderSchema.index({ user: 1, status: 1, 'items.book': 1 });
orderSchema.index({ user: 1, checkoutKey: 1 }, { unique: true, partialFilterExpression: { checkoutKey: { $type: 'string' } } });
orderSchema.index({ guestSessionId: 1, guestCheckoutKey: 1 }, { name: 'guest_checkout_unique_v1', unique: true,
  partialFilterExpression: { guestCheckoutKey: { $type: 'string' } } });
orderSchema.index({ guestEmailLookupKeyVersion: 1, guestEmailLookup: 1 }, { name: 'guest_email_lookup_v1',
  partialFilterExpression: { guestEmailLookup: { $type: 'string' } } });
const Order = mongoose.model<IOrder>('Order', orderSchema);
export default Order;
