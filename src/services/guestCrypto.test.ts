import assert from 'node:assert/strict';
import { test } from 'node:test';
import { guestTestEnv } from '../test/guestFixtures.js';
import { decryptGuestSecret, encryptGuestSecret, guestCryptoConfig, guestDigest, hashGuestToken, newGuestToken, validateGuestConfig } from './guestCrypto.js';

const id = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const contact = { name: 'Reader', email: 'private@example.test', phone: '+919876543210' };
test('contact encryption round trips with random IVs and contains no plaintext', () => {
  const config = guestCryptoConfig(guestTestEnv);
  const first = encryptGuestSecret(contact, 'order-contact', id, config);
  const second = encryptGuestSecret(contact, 'order-contact', id, config);
  assert.notEqual(first.iv, second.iv);
  assert.notEqual(first.ciphertext, second.ciphertext);
  assert.deepEqual(decryptGuestSecret(first, 'order-contact', id, config), contact);
  assert.ok(!JSON.stringify(first).includes(contact.email));
  assert.ok(!JSON.stringify(first).includes(contact.phone));
});
test('tampering, another order, another purpose and missing keys fail with sanitized errors', () => {
  const config = guestCryptoConfig(guestTestEnv);
  const encrypted = encryptGuestSecret(contact, 'order-contact', id, config);
  for (const value of [
    { ...encrypted, ciphertext: (encrypted.ciphertext.startsWith('00') ? '01' : '00') + encrypted.ciphertext.slice(2) },
    { ...encrypted, authTag: '00'.repeat(16) }, { ...encrypted, keyVersion: 'missing' },
  ]) assert.throws(() => decryptGuestSecret(value, 'order-contact', id, config), /^Error: Guest secret could not be decrypted$/);
  assert.throws(() => decryptGuestSecret(encrypted, 'order-contact', 'bbbbbbbbbbbbbbbbbbbbbbbb', config), /could not be decrypted/);
  assert.throws(() => decryptGuestSecret(encrypted, 'delivery-payload', id, config), /could not be decrypted/);
});
test('rotation decrypts old records and reproduces old fingerprints without reusing keys', () => {
  const old = guestCryptoConfig(guestTestEnv);
  const rotated = guestCryptoConfig({ ...guestTestEnv, GUEST_ENCRYPTION_ACTIVE_VERSION: 'v2', GUEST_LOOKUP_ACTIVE_VERSION: 'v2',
    GUEST_ENCRYPTION_KEYS: JSON.stringify({ v1: '11'.repeat(32), v2: '33'.repeat(32) }),
    GUEST_LOOKUP_KEYS: JSON.stringify({ v1: '22'.repeat(32), v2: '44'.repeat(32) }) });
  const record = encryptGuestSecret(contact, 'order-contact', id, old);
  assert.deepEqual(decryptGuestSecret(record, 'order-contact', id, rotated), contact);
  assert.equal(encryptGuestSecret(contact, 'order-contact', id, rotated).keyVersion, 'v2');
  assert.deepEqual(guestDigest('checkout-fingerprint', 'input', old), guestDigest('checkout-fingerprint', 'input', rotated, 'v1'));
  assert.notEqual(guestDigest('email-lookup', contact.email, rotated).digest, guestDigest('email-lookup', contact.email, old).digest);
  assert.notEqual(guestDigest('email-lookup', 'same', old).digest, guestDigest('checkout-fingerprint', 'same', old).digest);
  assert.throws(() => guestDigest('email-lookup', 'input', rotated, 'missing'), /unavailable/);
});
test('config is optional for account-only deployments and required whenever guest keys/flag are set', () => {
  assert.doesNotThrow(() => validateGuestConfig({}));
  assert.doesNotThrow(() => validateGuestConfig({ GUEST_CHECKOUT_ENABLED: 'false' }));
  assert.doesNotThrow(() => validateGuestConfig({ ...guestTestEnv, GUEST_CHECKOUT_ENABLED: 'true' }));
  for (const env of [
    { GUEST_CHECKOUT_ENABLED: 'yes' }, { GUEST_CHECKOUT_ENABLED: 'true' },
    { ...guestTestEnv, GUEST_LOOKUP_KEYS: guestTestEnv.GUEST_ENCRYPTION_KEYS },
    { ...guestTestEnv, GUEST_ENCRYPTION_KEYS: 'private-invalid-value' },
    { ...guestTestEnv, GUEST_ENCRYPTION_ACTIVE_VERSION: 'missing' },
  ]) assert.throws(() => validateGuestConfig(env));
});
test('email payloads bind to their job, tokens are random canonical secrets and only digests persist', () => {
  const config = guestCryptoConfig(guestTestEnv);
  const first = newGuestToken(), second = newGuestToken();
  assert.equal(first.token.length, 43);
  assert.notEqual(first.token, second.token);
  assert.equal(first.tokenHash, hashGuestToken(first.token));
  assert.equal(first.tokenHash.length, 64);
  assert.throws(() => hashGuestToken('not-a-token'));
  const value = encryptGuestSecret({ html: `Access #${first.token}` }, 'delivery-payload', id, config);
  assert.ok(!JSON.stringify(value).includes(first.token));
  assert.deepEqual(decryptGuestSecret(value, 'delivery-payload', id, config), { html: `Access #${first.token}` });
});
