require('dotenv').config();
const { pool } = require('../src/config/db');
const { backfillReconnectCycles } = require('../src/utils/reconnectCycles');

(async () => {
  try {
    const result = await backfillReconnectCycles(pool);
    console.log('Backfill completed:', result);
    process.exit(0);
  } catch (err) {
    console.error('Backfill failed:', err);
    process.exit(1);
  }
})();
