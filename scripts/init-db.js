'use strict';

/**
 * Creates the tracker's own schema and tables. The server does this on every
 * start, so this script only exists for setting the database up ahead of time
 * or after changing TRACKER_SCHEMA.
 */

require('dotenv').config();

const { initTrackerSchema, trackerPool, invoicePool, TRACKER_SCHEMA } = require('../db');

(async () => {
  try {
    await initTrackerSchema();
    const { rows } = await trackerPool.query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = $1 ORDER BY table_name`,
      [TRACKER_SCHEMA]
    );
    console.log(`\nSchema "${TRACKER_SCHEMA}" ready with tables:`);
    for (const r of rows) console.log(`  - ${r.table_name}`);
    console.log('\nThe invoice project\'s tables were not touched.\n');
  } catch (err) {
    console.error(`\nFailed to prepare the schema: ${err.message}\n`);
    process.exitCode = 1;
  } finally {
    await Promise.allSettled([
      trackerPool.end(),
      invoicePool === trackerPool ? Promise.resolve() : invoicePool.end(),
    ]);
  }
})();
