import { randomUUID } from 'node:crypto';
import { Types } from 'mongoose';
import { encryptGuestSecret, guestCryptoConfig, guestDigest } from '../services/guestCrypto.js';

export const guestTestEnv = {
  GUEST_ENCRYPTION_ACTIVE_VERSION: 'v1', GUEST_ENCRYPTION_KEYS: JSON.stringify({ v1: '11'.repeat(32) }),
  GUEST_LOOKUP_ACTIVE_VERSION: 'v1', GUEST_LOOKUP_KEYS: JSON.stringify({ v1: '22'.repeat(32) }),
};
export function guestOrderFixture() {
  const _id = new Types.ObjectId();
  const config = guestCryptoConfig(guestTestEnv);
  const email = 'synthetic@example.test';
  return {
    _id, purchaseType: 'guest' as const, orderNumber: `ebook_${randomUUID()}`, cashfreeOrderId: `ebook_${randomUUID()}`,
    items: [{ book: new Types.ObjectId(), quantity: 1, priceAtPurchase: 14900 }],
    amountInPaise: 14900, currency: 'INR', status: 'created' as const,
    guestSessionId: new Types.ObjectId(), guestCheckoutKey: randomUUID(),
    guestRequestFingerprint: guestDigest('checkout-fingerprint', 'canonical-fixture', config).digest, fingerprintKeyVersion: 'v1',
    guestCustomer: encryptGuestSecret({ name: 'Synthetic Reader', email, phone: '+919876543210' }, 'order-contact', String(_id), config),
    guestEmailLookup: guestDigest('email-lookup', email, config).digest, guestEmailLookupKeyVersion: 'v1', guestAccessVersion: 1,
    itemSnapshot: { title: 'Fixture book', authors: ['Fixture author'], format: 'PDF' as const },
  };
}
