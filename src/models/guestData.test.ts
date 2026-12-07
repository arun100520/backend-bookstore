import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Types } from 'mongoose';
import Order, { guestOrderFields } from './Order.js';
import GuestAccessToken from './GuestAccessToken.js';
import GuestDeliveryJob from './GuestDeliveryJob.js';
import { guestOrderFixture } from '../test/guestFixtures.js';
import { requireAccountFulfilment } from '../services/accountFulfilment.js';
import { removePurchasedCartItems } from '../services/purchasedCart.js';
import Cart from './Cart.js';

test('legacy account documents default to account while explicit guests omit user', async () => {
  const legacy = new Order({ user: new Types.ObjectId(), orderNumber: 'legacy', items: [], amountInPaise: 100 });
  await legacy.validate();
  assert.equal(legacy.purchaseType, 'account');
  const guest = new Order(guestOrderFixture());
  await guest.validate();
  assert.equal(guest.user, undefined);
  assert.equal(guest.checkoutKey, undefined);
});
test('rejects absent/mixed ownership and every incomplete guest identity', async () => {
  const guest = guestOrderFixture();
  await assert.rejects(new Order({ orderNumber: 'no-owner', amountInPaise: 100, items: [] }).validate());
  await assert.rejects(new Order({ ...guest, user: new Types.ObjectId() }).validate());
  await assert.rejects(new Order({ ...guest, checkoutKey: guest.guestCheckoutKey }).validate());
  await assert.rejects(new Order({ ...guest, purchaseType: 'account', user: new Types.ObjectId() }).validate());
  for (const field of guestOrderFields) {
    const input = { ...guest, [field]: undefined };
    await assert.rejects(new Order(input).validate(), (error: any) => error.name === 'ValidationError', `Missing ${field}`);
  }
});
test('guest snapshots reject multiple books, cart lines, invalid prices, currency and plaintext contact', async () => {
  const guest = guestOrderFixture();
  for (const overrides of [
    { items: [] }, { items: [...guest.items, ...guest.items] },
    { items: [{ ...guest.items[0], quantity: 2 }] }, { items: [{ ...guest.items[0], cartItemId: new Types.ObjectId() }] },
    { amountInPaise: 14901 }, { amountInPaise: 0 }, { amountInPaise: 14900.5 }, { currency: 'USD' },
    { guestCustomer: { email: 'private@example.test' } }, { guestAccessVersion: 0 },
  ]) await assert.rejects(new Order({ ...guest, ...overrides }).validate());
});
test('scoped token and outbox schemas reject raw bearer fields and plaintext payload', async () => {
  assert.throws(() => new GuestAccessToken({ token: 'plaintext-token' }), /strict mode/);
  await assert.rejects(new GuestAccessToken({ tokenHash: 'not-a-hash' }).validate());
  await assert.rejects(new GuestDeliveryJob({ order: new Types.ObjectId(), kind: 'initial', generation: 1,
    accessVersion: 1, deduplicationKey: 'initial:order', payload: { html: 'raw-token-link' } }).validate());
});
test('guest/missing-owner records never enter account entitlement or cart cleanup paths', async t => {
  const update = t.mock.method(Cart, 'updateOne', () => { throw new Error('Cart must not be touched'); });
  const guest = guestOrderFixture();
  assert.throws(() => requireAccountFulfilment(guest), /Guest fulfilment/);
  assert.throws(() => requireAccountFulfilment({}), /ownership/);
  const user = new Types.ObjectId();
  assert.equal(requireAccountFulfilment({ user }), user);
  const items = [{ ...guest.items[0], cartItemId: new Types.ObjectId() }];
  await removePurchasedCartItems({ purchaseType: 'guest', user, items });
  await removePurchasedCartItems({ items });
  assert.equal(update.mock.callCount(), 0);
});
