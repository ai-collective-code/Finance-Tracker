'use strict';

const { Pool } = require('pg');

/**
 * Two logical connections, usually to the same Render database:
 *
 *   invoicePool  — READ ONLY. Reads the partner-invoice project's tables
 *                  (requests, audit_logs, users, projects, vendors,
 *                  subscriptions). Nothing here ever issues a write.
 *
 *   trackerPool  — READ/WRITE, but only ever touches our own schema
 *                  (default `tracker`), which holds the manually entered
 *                  cash-in, pending collections, other outflow and settings.
 *
 * If INVOICE_DATABASE_URL is set (a read-only Postgres role) the separation is
 * enforced by the database itself rather than by convention.
 */

const TRACKER_SCHEMA = sanitizeIdentifier(process.env.TRACKER_SCHEMA || 'tracker');

function sanitizeIdentifier(name) {
  const clean = String(name).replace(/[^a-zA-Z0-9_]/g, '');
  if (!clean) throw new Error('TRACKER_SCHEMA must contain at least one alphanumeric character');
  return clean.toLowerCase();
}

/** Managed Postgres providers terminate TLS with certs Node won't chain-verify. */
function needsSsl(target) {
  if (process.env.PGSSL === 'true') return true;
  if (process.env.PGSSL === 'false') return false;
  return /render\.com|neon\.tech|supabase\.(co|com)|amazonaws\.com|azure|heroku|cockroachlabs/i.test(
    target || ''
  );
}

function baseOptions(label) {
  return {
    max: 5,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 20_000,
    application_name: `aic-finance-tracker:${label}`,
  };
}

function buildPool(label, url) {
  if (url) {
    return new Pool({
      ...baseOptions(label),
      connectionString: url,
      ssl: needsSsl(url) ? { rejectUnauthorized: false } : false,
    });
  }
  // Fall back to discrete PG* variables so a local Postgres works with no URL.
  const host = process.env.PGHOST || 'localhost';
  return new Pool({
    ...baseOptions(label),
    host,
    port: parseInt(process.env.PGPORT || '5432', 10),
    user: process.env.PGUSER || 'postgres',
    password: process.env.PGPASSWORD || 'postgres',
    database: process.env.PGDATABASE || 'finance',
    ssl: needsSsl(host) ? { rejectUnauthorized: false } : false,
  });
}

const trackerPool = buildPool('tracker', process.env.DATABASE_URL);
const invoicePool = process.env.INVOICE_DATABASE_URL
  ? buildPool('invoice-ro', process.env.INVOICE_DATABASE_URL)
  : trackerPool;

// A pool-level error handler prevents an idle-client disconnect (common with
// managed Postgres) from taking the whole process down.
for (const [label, pool] of [['tracker', trackerPool], ['invoice', invoicePool]]) {
  if (pool.listenerCount('error') === 0) {
    pool.on('error', (err) => {
      console.error(`[db:${label}] idle client error: ${err.message}`);
    });
  }
}

/** Human-readable description of what we're connected to, minus the password. */
function describeTarget(url) {
  if (!url) {
    return `${process.env.PGHOST || 'localhost'}:${process.env.PGPORT || 5432}/${
      process.env.PGDATABASE || 'finance'
    }`;
  }
  try {
    const u = new URL(url);
    return `${u.hostname}:${u.port || 5432}${u.pathname}`;
  } catch {
    return '(unparseable connection string)';
  }
}

const describe = () => ({
  schema: TRACKER_SCHEMA,
  tracker: describeTarget(process.env.DATABASE_URL),
  invoice: describeTarget(process.env.INVOICE_DATABASE_URL || process.env.DATABASE_URL),
  separateReadOnlyRole: Boolean(process.env.INVOICE_DATABASE_URL),
});

/**
 * Creates the tracker's own schema and tables. Safe to run repeatedly.
 * Deliberately touches nothing outside TRACKER_SCHEMA.
 */
async function initTrackerSchema() {
  const s = TRACKER_SCHEMA;
  await trackerPool.query(`CREATE SCHEMA IF NOT EXISTS ${s}`);

  await trackerPool.query(`
    CREATE TABLE IF NOT EXISTS ${s}.cash_inflow (
      id            TEXT PRIMARY KEY,
      client        TEXT NOT NULL,
      description   TEXT,
      amount        DOUBLE PRECISION NOT NULL,
      received_on   DATE NOT NULL,
      mode          TEXT DEFAULT 'Bank transfer',
      project_code  TEXT,
      notes         TEXT,
      created_at    TIMESTAMPTZ DEFAULT NOW(),
      updated_at    TIMESTAMPTZ DEFAULT NOW()
    )`);

  await trackerPool.query(`
    CREATE TABLE IF NOT EXISTS ${s}.pending_collection (
      id            TEXT PRIMARY KEY,
      client        TEXT NOT NULL,
      description   TEXT,
      amount        DOUBLE PRECISION NOT NULL,
      invoiced_on   DATE,
      expected_on   DATE,
      status        TEXT NOT NULL DEFAULT 'Open',
      project_code  TEXT,
      notes         TEXT,
      created_at    TIMESTAMPTZ DEFAULT NOW(),
      updated_at    TIMESTAMPTZ DEFAULT NOW()
    )`);

  // Outflow that does NOT route through the invoice approval pipeline —
  // subscriptions paid by card, GST challans, bank charges, rent, etc.
  await trackerPool.query(`
    CREATE TABLE IF NOT EXISTS ${s}.manual_outflow (
      id            TEXT PRIMARY KEY,
      category      TEXT NOT NULL DEFAULT 'Other',
      description   TEXT,
      amount        DOUBLE PRECISION NOT NULL,
      paid_on       DATE NOT NULL,
      notes         TEXT,
      created_at    TIMESTAMPTZ DEFAULT NOW(),
      updated_at    TIMESTAMPTZ DEFAULT NOW()
    )`);

  // GST payable to the government (output liability / GSTR-3B). Distinct from
  // the input credit the tracker derives from purchase invoices.
  await trackerPool.query(`
    CREATE TABLE IF NOT EXISTS ${s}.gst_liability (
      id            TEXT PRIMARY KEY,
      period        TEXT NOT NULL,
      amount        DOUBLE PRECISION NOT NULL,
      due_on        DATE,
      status        TEXT NOT NULL DEFAULT 'Upcoming',
      notes         TEXT,
      created_at    TIMESTAMPTZ DEFAULT NOW(),
      updated_at    TIMESTAMPTZ DEFAULT NOW()
    )`);

  // Project revenue milestones — the plan against which actual invoicing and
  // collection dates are measured, so slippage is visible rather than implied.
  await trackerPool.query(`
    CREATE TABLE IF NOT EXISTS ${s}.project_milestone (
      id                TEXT PRIMARY KEY,
      project_name      TEXT NOT NULL,
      project_code      TEXT,
      client            TEXT,
      value             DOUBLE PRECISION DEFAULT 0,
      target_completion DATE,
      projected_invoice DATE,
      expected_collection DATE,
      actual_invoice    DATE,
      actual_collection DATE,
      status            TEXT NOT NULL DEFAULT 'Planned',
      notes             TEXT,
      created_at        TIMESTAMPTZ DEFAULT NOW(),
      updated_at        TIMESTAMPTZ DEFAULT NOW()
    )`);

  // Compliance and statutory deadlines beyond GST — TDS, ROC, PF/ESI, renewals.
  await trackerPool.query(`
    CREATE TABLE IF NOT EXISTS ${s}.compliance_item (
      id          TEXT PRIMARY KEY,
      title       TEXT NOT NULL,
      category    TEXT NOT NULL DEFAULT 'Other',
      amount      DOUBLE PRECISION DEFAULT 0,
      due_on      DATE NOT NULL,
      status      TEXT NOT NULL DEFAULT 'Upcoming',
      recurrence  TEXT NOT NULL DEFAULT 'None',
      notes       TEXT,
      created_at  TIMESTAMPTZ DEFAULT NOW(),
      updated_at  TIMESTAMPTZ DEFAULT NOW()
    )`);

  await trackerPool.query(`
    CREATE TABLE IF NOT EXISTS ${s}.settings (
      key         TEXT PRIMARY KEY,
      value       TEXT,
      updated_at  TIMESTAMPTZ DEFAULT NOW()
    )`);

  await trackerPool.query(
    `CREATE INDEX IF NOT EXISTS idx_${s}_inflow_date ON ${s}.cash_inflow(received_on)`
  );
  await trackerPool.query(
    `CREATE INDEX IF NOT EXISTS idx_${s}_outflow_date ON ${s}.manual_outflow(paid_on)`
  );
  await trackerPool.query(
    `CREATE INDEX IF NOT EXISTS idx_${s}_pending_status ON ${s}.pending_collection(status)`
  );
  await trackerPool.query(
    `CREATE INDEX IF NOT EXISTS idx_${s}_compliance_due ON ${s}.compliance_item(due_on)`
  );
  await trackerPool.query(
    `CREATE INDEX IF NOT EXISTS idx_${s}_milestone_project ON ${s}.project_milestone(project_code)`
  );
}

/**
 * Confirms the invoice project's tables are visible and reports which are
 * missing, so a misconfigured connection string fails loudly and clearly
 * instead of silently rendering zeros.
 */
async function inspectInvoiceSchema() {
  const expected = ['requests', 'audit_logs', 'users', 'projects', 'vendors', 'subscriptions'];
  const { rows } = await invoicePool.query(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name = ANY($1::text[])`,
    [expected]
  );
  const found = rows.map((r) => r.table_name);
  return { expected, found, missing: expected.filter((t) => !found.includes(t)) };
}

module.exports = {
  trackerPool,
  invoicePool,
  TRACKER_SCHEMA,
  initTrackerSchema,
  inspectInvoiceSchema,
  describe,
};
