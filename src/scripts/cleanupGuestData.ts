import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { connectDB } from '../config/db.js';
import { cleanupGuestData } from '../jobs/cleanupGuestData.js';

dotenv.config();

async function run() {
  await connectDB();
  const result = await cleanupGuestData();
  console.log('[retention] Completed:', result);
}

run()
  .catch(err => {
    console.error('[retention] Failed:', err instanceof Error ? err.name : 'Error');
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
