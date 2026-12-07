import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import type { EncryptedEnvelope } from '../models/guestSchemas.js';
import { keyVersionPattern } from '../models/guestSchemas.js';

type Keyring = { activeVersion: string; keys: Map<string, Buffer> };
export type GuestCryptoConfig = { encryption: Keyring; lookup: Keyring };

function keyring(raw: string | undefined, activeVersion: string | undefined): Keyring {
  try {
    if (!activeVersion || !keyVersionPattern.test(activeVersion)) throw new Error();
    const values: unknown = JSON.parse(raw || '');
    if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error();
    const keys = new Map<string, Buffer>();
    for (const [version, value] of Object.entries(values)) {
      if (!keyVersionPattern.test(version) || typeof value !== 'string' || !/^[a-f0-9]{64}$/i.test(value)) throw new Error();
      keys.set(version, Buffer.from(value, 'hex'));
    }
    if (!keys.has(activeVersion) || keys.size > 20) throw new Error();
    return { activeVersion, keys };
  } catch { throw new Error('Guest key configuration is invalid'); }
}

/** Read at call time. Never include raw config, payloads or provider errors in logs. */
export function guestCryptoConfig(env = process.env): GuestCryptoConfig {
  const encryption = keyring(env.GUEST_ENCRYPTION_KEYS, env.GUEST_ENCRYPTION_ACTIVE_VERSION);
  const lookup = keyring(env.GUEST_LOOKUP_KEYS, env.GUEST_LOOKUP_ACTIVE_VERSION);
  const seen = new Set<string>();
  for (const key of [...encryption.keys.values(), ...lookup.keys.values()]) {
    const encoded = key.toString('hex');
    if (seen.has(encoded)) throw new Error('Guest encryption and lookup keys must be distinct across versions');
    seen.add(encoded);
  }
  return { encryption, lookup };
}

export function validateGuestConfig(env = process.env): void {
  if (env.GUEST_CHECKOUT_ENABLED !== undefined && !['true', 'false'].includes(env.GUEST_CHECKOUT_ENABLED)) {
    throw new Error('GUEST_CHECKOUT_ENABLED must be true or false');
  }
  if (env.GUEST_CHECKOUT_ENABLED === 'true' || [env.GUEST_ENCRYPTION_KEYS, env.GUEST_LOOKUP_KEYS,
    env.GUEST_ENCRYPTION_ACTIVE_VERSION, env.GUEST_LOOKUP_ACTIVE_VERSION].some(Boolean)) guestCryptoConfig(env);
}

export type GuestSecretPurpose = 'order-contact' | 'delivery-payload';
function context(purpose: GuestSecretPurpose, recordId: string) {
  if (!['order-contact', 'delivery-payload'].includes(purpose) || !/^[a-f0-9]{24}$/i.test(recordId)) throw new Error('Invalid guest encryption context');
  return Buffer.from(JSON.stringify(['guest-v1', purpose, recordId.toLowerCase()]));
}

export function encryptGuestSecret(value: Record<string, unknown>, purpose: GuestSecretPurpose, recordId: string,
  config = guestCryptoConfig()): EncryptedEnvelope {
  const plaintext = Buffer.from(JSON.stringify(value));
  if (plaintext.length > 32768) throw new Error('Guest secret payload is too large');
  const iv = randomBytes(12);
  const keyVersion = config.encryption.activeVersion;
  const cipher = createCipheriv('aes-256-gcm', config.encryption.keys.get(keyVersion)!, iv);
  cipher.setAAD(context(purpose, recordId));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { keyVersion, iv: iv.toString('hex'), ciphertext: ciphertext.toString('hex'), authTag: cipher.getAuthTag().toString('hex') };
}

export function decryptGuestSecret(envelope: EncryptedEnvelope, purpose: GuestSecretPurpose, recordId: string,
  config = guestCryptoConfig()): Record<string, unknown> {
  try {
    const key = config.encryption.keys.get(envelope.keyVersion);
    if (!key || !/^[a-f0-9]{24}$/.test(envelope.iv) || !/^[a-f0-9]{32}$/.test(envelope.authTag) ||
      !/^(?:[a-f0-9]{2})+$/.test(envelope.ciphertext) || envelope.ciphertext.length > 65536) throw new Error();
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'hex'));
    decipher.setAAD(context(purpose, recordId));
    decipher.setAuthTag(Buffer.from(envelope.authTag, 'hex'));
    const value: unknown = JSON.parse(Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'hex')), decipher.final()]).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  } catch { throw new Error('Guest secret could not be decrypted'); }
}

/** Input must already be canonical. Retain keyVersion for retries after key rotation. */
export function guestDigest(purpose: 'email-lookup' | 'checkout-fingerprint', value: string,
  config = guestCryptoConfig(), keyVersion = config.lookup.activeVersion) {
  const key = config.lookup.keys.get(keyVersion);
  if (!key || !['email-lookup', 'checkout-fingerprint'].includes(purpose)) throw new Error('Guest lookup key is unavailable');
  return { keyVersion, digest: createHmac('sha256', key).update(JSON.stringify(['guest-v1', purpose, value])).digest('hex') };
}

export function newGuestToken() {
  const token = randomBytes(32).toString('base64url');
  return { token, tokenHash: hashGuestToken(token) };
}
export function hashGuestToken(token: string): string {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token) || Buffer.from(token, 'base64url').toString('base64url') !== token) throw new Error('Invalid guest token');
  return createHash('sha256').update(token).digest('hex');
}
