import { Schema } from 'mongoose';

export interface EncryptedEnvelope {
  keyVersion: string;
  iv: string;
  ciphertext: string;
  authTag: string;
}

export const keyVersionPattern = /^[a-zA-Z0-9_-]{1,32}$/;
export const digestPattern = /^[a-f0-9]{64}$/;
export const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
export const positiveInteger = { validator: (n: number) => Number.isSafeInteger(n) && n >= 1, message: 'Must be a positive safe integer' };

export const encryptedEnvelopeSchema = new Schema<EncryptedEnvelope>({
  keyVersion: { type: String, required: true, match: keyVersionPattern },
  iv: { type: String, required: true, match: /^[a-f0-9]{24}$/ },
  ciphertext: { type: String, required: true, maxlength: 65536, match: /^(?:[a-f0-9]{2})+$/ },
  authTag: { type: String, required: true, match: /^[a-f0-9]{32}$/ },
}, { _id: false, strict: 'throw' });
