'use strict';

/**
 * Connection diagnostic. Run `npm run check` before starting the server —
 * it verifies the Render connection string, confirms the invoice project's
 * tables are readable, and translates the usual Render-specific failures into
 * something actionable.
 */

require('dotenv').config();

const { trackerPool, invoicePool, TRACKER_SCHEMA, describe, inspectInvoiceSchema } = require('../db');

const ok = (msg) => console.log(`  [ ok ]  ${msg}`);
const bad = (msg) => console.log(`  [FAIL]  ${msg}`);
const warn = (msg) => console.log(`  [warn]  ${msg}`);
const note = (msg) => console.log(`          ${msg}`);

/** Render's failure modes are distinctive enough to name precisely. */
function explain(err) {
  const m = (err.message || '').toLowerCase();
  const code = err.code || '';

  if (code === 'ENOTFOUND' || m.includes('getaddrinfo')) {
    return [
      'The database hostname could not be resolved.',
      'If your host ends in "-a" with no domain (e.g. dpg-xxxx-a) you have copied the',
      'INTERNAL connection string. That only works from inside Render. Use the',
      'External Database URL instead — its host looks like',
      'dpg-xxxx-a.oregon-postgres.render.com',
    ];
  }
  if (code === 'ETIMEDOUT' || m.includes('timeout')) {
    return [
      'The connection timed out.',
      'Check that the Render instance is running (free instances suspend when idle),',
      'and that your network permits outbound TCP on port 5432.',
    ];
  }
  if (m.includes('password authentication failed')) {
    return ['The username or password in DATABASE_URL is wrong. Re-copy it from Render.'];
  }
  if (m.includes('does not exist') && m.includes('database')) {
    return ['That database name does not exist on the server. Re-copy the URL from Render.'];
  }
  if (m.includes('no pg_hba.conf entry') || m.includes('ssl')) {
    return [
      'The server rejected the connection over SSL/non-SSL.',
      'Set PGSSL=true in .env to force SSL on.',
    ];
  }
  if (m.includes('permission denied')) {
    return [
      'Connected, but this role lacks the required privilege.',
      'The tracker needs SELECT on the invoice tables and CREATE on the database',
      'so it can make its own schema.',
    ];
  }
  return [err.message];
}

async function main() {
  const target = describe();
  console.log('\nAIC Finance Tracker — connection check\n');
  console.log(`  tracker target : ${target.tracker}`);
  console.log(`  invoice target : ${target.invoice}`);
  console.log(`  tracker schema : ${target.schema}`);
  console.log(`  read-only role : ${target.separateReadOnlyRole ? 'yes' : 'no (shared connection)'}\n`);

  if (!process.env.DATABASE_URL && !process.env.PGHOST) {
    bad('DATABASE_URL is not set.');
    note('Copy .env.example to .env and paste your Render External Database URL.');
    process.exitCode = 1;
    return;
  }

  let connected = false;
  try {
    const { rows } = await trackerPool.query('SELECT version(), current_user, current_database()');
    connected = true;
    ok(`connected as "${rows[0].current_user}" to "${rows[0].current_database}"`);
    note(rows[0].version.split(',')[0]);
  } catch (err) {
    bad('could not connect');
    for (const line of explain(err)) note(line);
    process.exitCode = 1;
    return;
  }

  if (!connected) return;

  // Invoice tables
  try {
    const schema = await inspectInvoiceSchema();
    if (schema.missing.length) {
      bad(`invoice tables missing: ${schema.missing.join(', ')}`);
      note('This database does not look like the invoice project\'s database.');
      note(`Found instead: ${schema.found.join(', ') || '(none of the expected tables)'}`);
      process.exitCode = 1;
    } else {
      ok(`invoice tables found: ${schema.found.join(', ')}`);
    }
  } catch (err) {
    bad(`could not list invoice tables: ${err.message}`);
    process.exitCode = 1;
  }

  // Readable data
  try {
    const { rows } = await invoicePool.query(
      `SELECT status, COUNT(*)::int AS n, COALESCE(SUM(amount), 0) AS total
         FROM requests WHERE deleted_at IS NULL GROUP BY status ORDER BY status`
    );
    if (!rows.length) {
      warn('the requests table is readable but empty — outflow figures will be zero');
    } else {
      ok('invoice request data is readable:');
      for (const r of rows) {
        note(`${r.status}: ${r.n} request(s), ₹${Math.round(Number(r.total)).toLocaleString('en-IN')}`);
      }
      const disbursed = rows.find((r) => r.status === 'DSB');
      if (!disbursed) {
        warn('no requests have status DSB yet, so there is no disbursed cash-out to show');
        note('Requests appear as cash out only once Finance marks them Disbursed.');
      }
    }
  } catch (err) {
    bad(`could not read requests: ${err.message}`);
    for (const line of explain(err)) note(line);
    process.exitCode = 1;
  }

  // Disbursement dates
  try {
    const { rows } = await invoicePool.query(
      `SELECT COUNT(*)::int AS n FROM audit_logs WHERE next = 'DSB'`
    );
    ok(`${rows[0].n} disbursement event(s) in the audit trail (used to date each payment)`);
  } catch (err) {
    warn(`audit_logs not readable (${err.message}) — payments will fall back to request dates`);
  }

  // Tracker schema write access
  try {
    await trackerPool.query(`CREATE SCHEMA IF NOT EXISTS ${TRACKER_SCHEMA}`);
    await trackerPool.query(
      `CREATE TABLE IF NOT EXISTS ${TRACKER_SCHEMA}._write_probe (id INT PRIMARY KEY)`
    );
    await trackerPool.query(`DROP TABLE ${TRACKER_SCHEMA}._write_probe`);
    ok(`schema "${TRACKER_SCHEMA}" is writable (manual entries will be stored here)`);
  } catch (err) {
    bad(`cannot create the tracker schema: ${err.message}`);
    note('The role in DATABASE_URL needs CREATE privilege on the database.');
    process.exitCode = 1;
  }

  console.log(
    process.exitCode
      ? '\nOne or more checks failed. Fix the items above, then run `npm run check` again.\n'
      : '\nAll checks passed. Start the tracker with `npm start`.\n'
  );
}

main()
  .catch((err) => {
    console.error('\nUnexpected error:', err.message, '\n');
    process.exitCode = 1;
  })
  .finally(async () => {
    await Promise.allSettled([
      trackerPool.end(),
      invoicePool === trackerPool ? Promise.resolve() : invoicePool.end(),
    ]);
  });
