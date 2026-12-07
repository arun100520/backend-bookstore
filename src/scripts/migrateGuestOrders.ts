import mongoose from 'mongoose';
import { applyGuestMigration, inspectGuestMigration, rollbackGuestMigration } from '../migrations/guestOrders.js';

async function main() {
  const command = process.argv[2] || 'inspect';
  if (!['inspect', 'apply', 'rollback'].includes(command)) throw new Error('Use inspect, apply or rollback');
  if (command !== 'inspect' && process.env.ALLOW_GUEST_SCHEMA_MIGRATION !== 'true') throw new Error('Set ALLOW_GUEST_SCHEMA_MIGRATION=true after pausing database writers');
  if (!process.env.MONGO_URI) throw new Error('Set MONGO_URI explicitly; this command never loads .env');
  await mongoose.connect(process.env.MONGO_URI, { autoIndex: false, autoCreate: false });
  try {
    const db = mongoose.connection.db!;
    if (command === 'rollback') await rollbackGuestMigration(db);
    else if (command === 'apply') await applyGuestMigration(db);
    console.log(JSON.stringify(await inspectGuestMigration(db), null, 2));
  } finally { await mongoose.disconnect(); }
}
if (require.main === module) main().catch(() => {
  // DB errors may contain URIs or failing documents. Inspect without printing those values.
  console.error('Guest order migration failed; inspect schema/index state and the migration runbook. No automatic destructive repair was attempted.');
  process.exitCode = 1;
});
