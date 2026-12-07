import type { IOrder } from '../models/Order.js';
import { AppError } from '../middleware/errorHandler.js';

/** Chunk 2 compatibility guard. Chunk 4 will dispatch guest fulfilment separately. */
export function requireAccountFulfilment(order: Pick<IOrder, 'user'> & Partial<Pick<IOrder, 'purchaseType'>>) {
  if (order.purchaseType === 'guest') throw new AppError(503, 'Guest fulfilment is not available yet');
  if (!order.user) throw new AppError(503, 'Order ownership is unavailable');
  return order.user;
}
