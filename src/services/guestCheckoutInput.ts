import { z } from 'zod';

const controls = /[\p{Cc}\p{Cf}]/u;
const objectId = z.string().regex(/^[a-f0-9]{24}$/i).transform(value => value.toLowerCase());
const name = z.string().refine(value => [...value].length <= 200 && !controls.test(value))
  .transform(value => value.normalize('NFC').trim().replace(/\s+/gu, ' '))
  .refine(value => [...value].length >= 1 && [...value].length <= 100);
const email = z.string().max(256).refine(value => !controls.test(value))
  .transform(value => value.trim().toLowerCase()).refine(value => {
    if (value.length > 254) return false;
    const parts = value.split('@');
    if (parts.length !== 2) return false;
    const [local, domain] = parts;
    return local.length >= 1 && local.length <= 64 && !local.startsWith('.') && !local.endsWith('.') &&
      !local.includes('..') && /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(local) &&
      domain.includes('.') && domain.split('.').every(label =>
        label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label));
  });
export const guestEmailInput = email;
const phone = z.string().max(32).transform(value => value.replace(/[ ()-]/g, ''))
  .transform(value => /^[6-9]\d{9}$/.test(value) ? `+91${value}` : value)
  .refine(value => /^\+[1-9]\d{7,14}$/.test(value));

export const guestCustomerInput = z.object({ name, email, phone }).strict();
export const guestCreateInput = z.object({
  bookId: objectId, customer: guestCustomerInput,
  expectedAmountInPaise: z.number().int().positive().refine(Number.isSafeInteger),
}).strict();
export const guestOrderInput = z.union([
  guestCreateInput, z.object({ orderId: objectId }).strict(), z.object({ resume: z.literal(true) }).strict(),
]);
export type GuestCreateInput = z.infer<typeof guestCreateInput>;

// Explicit ordering makes equivalent normalized requests share a fingerprint.
export function canonicalGuestRequest(input: GuestCreateInput): string {
  return JSON.stringify([input.bookId, input.customer.name, input.customer.email, input.customer.phone, input.expectedAmountInPaise]);
}

/** Cashfree accepts national 10-digit numbers or international numbers prefixed with +. */
export function cashfreeGuestPhone(canonical: string): string {
  if (!/^\+[1-9]\d{7,14}$/.test(canonical)) throw new Error('Invalid guest provider phone');
  return /^\+91[6-9]\d{9}$/.test(canonical) ? canonical.slice(3) : canonical;
}
