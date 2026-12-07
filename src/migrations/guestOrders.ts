import type { mongo } from 'mongoose';
import Order, { guestOrderFields } from '../models/Order.js';
import GuestCheckoutSession from '../models/GuestCheckoutSession.js';
import GuestAccessGrant from '../models/GuestAccessGrant.js';
import GuestAccessToken from '../models/GuestAccessToken.js';
import GuestDeliveryAttempt from '../models/GuestDeliveryAttempt.js';
import GuestDeliveryJob from '../models/GuestDeliveryJob.js';

export const guestModels = [GuestCheckoutSession, GuestAccessGrant, GuestAccessToken, GuestDeliveryJob, GuestDeliveryAttempt];
export const migrationId = 'guest-orders-v1';
const marker = '_guestOwnershipBackfill';
const models = [Order, ...guestModels];
const hash = { bsonType: 'string', pattern: '^[a-f0-9]{64}$' };
const version = { bsonType: 'string', pattern: '^[a-zA-Z0-9_-]{1,32}$' };
const integer = { bsonType: ['int', 'long', 'double', 'decimal'], minimum: 1, maximum: Number.MAX_SAFE_INTEGER, multipleOf: 1 };
const encrypted = { bsonType: 'object', required: ['keyVersion', 'iv', 'ciphertext', 'authTag'], additionalProperties: false,
  properties: { keyVersion: version, iv: { bsonType: 'string', pattern: '^[a-f0-9]{24}$' },
    authTag: { bsonType: 'string', pattern: '^[a-f0-9]{32}$' },
    ciphertext: { bsonType: 'string', pattern: '^(?:[a-f0-9]{2})+$', maxLength: 65536 } } };

/** Includes the legacy account shape; no implicit migration of ownership on reads. */
export const guestOrderValidator = {
  $and: [
    { $or: [
      { $and: [
        { $or: [{ purchaseType: { $exists: false } }, { purchaseType: 'account' }] },
        { user: { $type: 'objectId' } },
        ...guestOrderFields.map(field => ({ [field]: { $exists: false } })),
      ] },
      { $and: [
        { purchaseType: 'guest', user: { $exists: false }, checkoutKey: { $exists: false }, checkoutPhoneHash: { $exists: false } },
        { $jsonSchema: { bsonType: 'object', required: [...guestOrderFields, 'items', 'amountInPaise', 'currency', 'status', 'orderNumber'],
          properties: {
            guestSessionId: { bsonType: 'objectId' },
            guestCheckoutKey: { bsonType: 'string', pattern: '^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$' },
            guestRequestFingerprint: hash, fingerprintKeyVersion: version,
            guestCustomer: encrypted, guestEmailLookup: hash, guestEmailLookupKeyVersion: version, guestAccessVersion: integer,
            itemSnapshot: { bsonType: 'object', required: ['title', 'authors', 'format'], additionalProperties: false,
              properties: { title: { bsonType: 'string', minLength: 1, maxLength: 1000 },
                authors: { bsonType: 'array', items: { bsonType: 'string' } }, format: { enum: ['PDF'] } } },
            items: { bsonType: 'array', minItems: 1, maxItems: 1, items: { bsonType: 'object', required: ['book', 'quantity', 'priceAtPurchase'],
              properties: { book: { bsonType: 'objectId' }, quantity: { enum: [1] }, priceAtPurchase: { ...integer, minimum: 100 } },
              not: { required: ['cartItemId'] } } },
            amountInPaise: { ...integer, minimum: 100 }, currency: { enum: ['INR'] },
            status: { enum: ['created', 'paid', 'failed', 'refunded'] }, orderNumber: { bsonType: 'string', minLength: 1 },
          } } },
      ] },
    ] },
    { $expr: { $cond: [{ $eq: ['$purchaseType', 'guest'] },
      { $eq: ['$amountInPaise', { $arrayElemAt: [{ $cond: [{ $isArray: '$items' }, '$items.priceAtPurchase', []] }, 0] }] }, true] } },
  ],
};

type IndexSpec = { collection: string; key: mongo.IndexSpecification; name: string; options: mongo.CreateIndexesOptions };
type Journal = {
  _id: string; state: 'prepared' | 'applied' | 'rolled_back';
  previousValidator: mongo.Document; previousLevel: 'strict' | 'moderate' | 'off'; previousAction: 'error' | 'warn';
  installedValidator: mongo.Document; addedIndexes: IndexSpec[]; createdAt: Date;
};
const journalCollection = (db: mongo.Db) => db.collection<Journal>('_schemaMigrations');

async function collectionInfo(db: mongo.Db, name: string) {
  return db.listCollections({ name }, { nameOnly: false }).next();
}
async function indexList(db: mongo.Db, name: string) {
  return await collectionInfo(db, name) ? db.collection(name).listIndexes().toArray() : [];
}
function indexSpecs(): IndexSpec[] {
  return models.flatMap(model => model.schema.indexes().map(([key, options]) => {
    const name = options.name || Object.entries(key).map(([field, direction]) => `${field}_${direction}`).join('_');
    return { collection: model.collection.collectionName, key: key as mongo.IndexSpecification, name, options: { ...options, name } as mongo.CreateIndexesOptions };
  }));
}

function indexMatches(index: mongo.Document, spec: IndexSpec) {
  return index.name === spec.name && JSON.stringify(index.key) === JSON.stringify(spec.key) &&
    Boolean(index.unique) === Boolean(spec.options.unique) && Boolean(index.sparse) === Boolean(spec.options.sparse) &&
    JSON.stringify(index.partialFilterExpression || {}) === JSON.stringify(spec.options.partialFilterExpression || {}) &&
    index.expireAfterSeconds === spec.options.expireAfterSeconds && !index.collation;
}

/** Read-only. No .env load, auto-indexing, collection creation, or contact data output. */
export async function inspectGuestMigration(db: mongo.Db) {
  const orders = db.collection(Order.collection.collectionName);
  const info = await collectionInfo(db, orders.collectionName);
  const invalidOrders = info ? await orders.countDocuments({ $nor: [guestOrderValidator] }) : 0;
  const priorValidator = info?.options?.validator || {};
  const existingValidatorViolations = Object.keys(priorValidator).length
    ? await orders.countDocuments({ $nor: [priorValidator] }) : 0;
  const existing = new Map<string, Awaited<ReturnType<typeof indexList>>>();
  for (const model of models) existing.set(model.collection.collectionName, await indexList(db, model.collection.collectionName));
  const missing: IndexSpec[] = [];
  for (const spec of indexSpecs()) {
    const indexes = existing.get(spec.collection)!;
    const sameName = indexes.find(index => index.name === spec.name);
    const sameKey = indexes.find(index => JSON.stringify(index.key) === JSON.stringify(spec.key));
    const index = sameName || sameKey;
    if (index) {
      if (!indexMatches(index, spec)) {
        throw new Error(`Index conflict in ${spec.collection}: ${spec.name}; no indexes were removed`);
      }
    } else missing.push(spec);
  }
  const journal = await journalCollection(db).findOne({ _id: migrationId });
  const validatorInstalled = Boolean(journal && JSON.stringify(info?.options?.validator) === JSON.stringify(journal.installedValidator) &&
    info?.options?.validationLevel === 'strict' && info?.options?.validationAction === 'error');
  return { invalidOrders, existingValidatorViolations, validatorInstalled, legacyOrders: info ? await orders.countDocuments({ purchaseType: { $exists: false } }) : 0,
    guestOrders: info ? await orders.countDocuments({ purchaseType: 'guest' }) : 0,
    indexes: Object.fromEntries([...existing].map(([name, indexes]) => [name, indexes.map(i => ({ name: i.name, key: i.key, unique: i.unique ?? false }))])),
    missingIndexes: missing, migrationState: journal?.state || 'not_applied' };
}

/** Run with checkout/admin/payment writers paused; journal allows retry after interruption. */
export async function applyGuestMigration(db: mongo.Db) {
  const report = await inspectGuestMigration(db);
  if (report.invalidOrders) throw new Error('Invalid order ownership exists; migration refused before changes');
  if (report.existingValidatorViolations) throw new Error('Existing validator violations must be resolved before enforcing strict validation');
  const orders = db.collection(Order.collection.collectionName);
  let journal = await journalCollection(db).findOne({ _id: migrationId });
  if (journal?.state === 'applied') {
    if (!report.validatorInstalled || report.missingIndexes.length) {
      throw new Error('Applied guest migration has drift; inspect before retrying');
    }
    return report;
  }
  if (!journal || journal.state === 'rolled_back') {
    const options = (await collectionInfo(db, orders.collectionName))?.options || {};
    const previousValidator = options.validator || {};
    const installedValidator = Object.keys(previousValidator).length ? { $and: [previousValidator, guestOrderValidator] } : guestOrderValidator;
    journal = { _id: migrationId, state: 'prepared', previousValidator,
      previousLevel: options.validationLevel || 'strict', previousAction: options.validationAction || 'error',
      installedValidator, addedIndexes: report.missingIndexes, createdAt: new Date() };
    await journalCollection(db).replaceOne({ _id: migrationId }, journal, { upsert: true });
  } else {
    const validator = (await collectionInfo(db, orders.collectionName))?.options?.validator || {};
    if (JSON.stringify(validator) !== JSON.stringify(journal.previousValidator) &&
      JSON.stringify(validator) !== JSON.stringify(journal.installedValidator)) throw new Error('Prepared migration has validator drift; inspect before retrying');
  }
  for (const model of models) {
    const name = model.collection.collectionName;
    if (!await collectionInfo(db, name)) await db.createCollection(name);
  }
  await db.command({ collMod: orders.collectionName, validator: journal.installedValidator, validationLevel: 'strict', validationAction: 'error' });
  for (const spec of journal.addedIndexes) await db.collection(spec.collection).createIndex(spec.key, spec.options);
  await orders.updateMany({ purchaseType: { $exists: false }, user: { $type: 'objectId' } },
    { $set: { purchaseType: 'account', [marker]: migrationId } });
  await journalCollection(db).updateOne({ _id: migrationId }, { $set: { state: 'applied' } });
  return inspectGuestMigration(db);
}

/** Refuses to strand guest data. Does not delete orders, collections, or existing indexes. */
export async function rollbackGuestMigration(db: mongo.Db) {
  const journal = await journalCollection(db).findOne({ _id: migrationId });
  if (!journal || journal.state === 'rolled_back') return;
  const orders = db.collection(Order.collection.collectionName);
  if (await orders.countDocuments({ $or: [{ purchaseType: 'guest' }, ...guestOrderFields.map(field => ({ [field]: { $exists: true } }))] })) {
    throw new Error('Rollback refused: guest orders exist; disable new guest checkout and keep the compatible backend');
  }
  for (const model of guestModels) {
    if (await db.collection(model.collection.collectionName).countDocuments({})) throw new Error('Rollback refused: guest records exist');
  }
  const options = (await collectionInfo(db, orders.collectionName))?.options;
  const current = JSON.stringify(options?.validator || {});
  if (current !== JSON.stringify(journal.installedValidator) && current !== JSON.stringify(journal.previousValidator)) {
    throw new Error('Validator changed outside this migration; rollback refused');
  }
  // Check every index before undoing any part of the migration.
  for (const spec of journal.addedIndexes) {
    const index = (await indexList(db, spec.collection)).find(i => i.name === spec.name);
    if (index && !indexMatches(index, spec)) throw new Error('Index changed outside this migration; rollback refused');
  }
  // Restore only rows tagged by this migration, not newly created account orders.
  await orders.updateMany({ [marker]: migrationId, purchaseType: 'account' }, { $unset: { purchaseType: '', [marker]: '' } });
  if (options) await db.command({ collMod: orders.collectionName, validator: journal.previousValidator,
    validationLevel: journal.previousLevel, validationAction: journal.previousAction });
  for (const spec of journal.addedIndexes) {
    const indexes = await indexList(db, spec.collection);
    const index = indexes.find(i => i.name === spec.name);
    if (index && !indexMatches(index, spec)) throw new Error('Index changed outside this migration; rollback refused');
    if (index) await db.collection(spec.collection).dropIndex(spec.name);
  }
  await journalCollection(db).updateOne({ _id: migrationId }, { $set: { state: 'rolled_back' } });
}
