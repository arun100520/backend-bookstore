import mongoose, { Schema } from 'mongoose';

export interface IStoreMetric {
  day: string;
  bookViews: number;
  buyNowClicks: number;
  accountCheckoutStarts: number;
  authFailures: number;
  expiresAt: Date;
}

const schema = new Schema<IStoreMetric>(
  {
    day: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
    bookViews: { type: Number, default: 0, min: 0 },
    buyNowClicks: { type: Number, default: 0, min: 0 },
    accountCheckoutStarts: { type: Number, default: 0, min: 0 },
    authFailures: { type: Number, default: 0, min: 0 },
    expiresAt: { type: Date, required: true },
  },
  { timestamps: false, strict: 'throw' },
);

schema.index({ day: 1 }, { unique: true, name: 'store_metric_day_v1' });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'store_metric_ttl_v1' });

export default mongoose.model<IStoreMetric>('StoreMetric', schema);
