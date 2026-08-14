'use strict';

require('dotenv').config();

const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');

const { initTrackerSchema, inspectInvoiceSchema, describe, trackerPool, invoicePool } = require('./db');
const { getDashboard } = require('./services/dashboard');
const { getAllRequests } = require('./services/outflow');
const manual = require('./services/manual');

const PORT = parseInt(process.env.PORT || '4000', 10);
const HOST = process.env.HOST || '127.0.0.1';
const PASSWORD = process.env.TRACKER_PASSWORD || '';
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const COOKIE = 'aic_tracker_session';

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '256kb' }));

/* ─────────────────────────── access control ─────────────────────────── */
/**
 * Optional shared-password gate. Off when TRACKER_PASSWORD is unset, which is
 * fine while the server is bound to 127.0.0.1; required before exposing this
 * on any other interface, since every figure here is company financial data.
 */

function sign(value) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(value).digest('hex');
}

function issueToken() {
  const expires = Date.now() + 12 * 60 * 60 * 1000;
  return `${expires}.${sign(String(expires))}`;
}

function tokenValid(token) {
  if (!token) return false;
  const [expires, signature] = String(token).split('.');
  if (!expires || !signature) return false;
  if (Number(expires) < Date.now()) return false;
  const expected = sign(expires);
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function readCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return null;
}

const authRequired = Boolean(PASSWORD);

function requireAuth(req, res, next) {
  if (!authRequired) return next();
  if (tokenValid(readCookie(req, COOKIE))) return next();
  return res.status(401).json({ error: 'Not signed in.', authRequired: true });
}

app.get('/api/auth/status', (req, res) => {
  res.json({
    authRequired,
    signedIn: !authRequired || tokenValid(readCookie(req, COOKIE)),
  });
});

// Brute-force guard: 5 failed attempts per IP locks login for 15 minutes.
const loginAttempts = new Map();
const MAX_ATTEMPTS = 5;
const LOCK_WINDOW_MS = 15 * 60 * 1000;

function attemptsFor(ip) {
  const now = Date.now();
  const rec = loginAttempts.get(ip);
  if (!rec || rec.resetAt <= now) return null;
  return rec;
}

app.post('/api/auth/login', async (req, res) => {
  if (!authRequired) return res.json({ signedIn: true, authRequired: false });

  const ip = req.ip || req.socket.remoteAddress || 'local';
  const rec = attemptsFor(ip);
  if (rec && rec.count >= MAX_ATTEMPTS) {
    const mins = Math.ceil((rec.resetAt - Date.now()) / 60000);
    return res.status(429).json({ error: `Too many attempts. Try again in ${mins} minute${mins === 1 ? '' : 's'}.` });
  }

  const supplied = String(req.body?.password ?? '');
  const a = Buffer.from(supplied);
  const b = Buffer.from(PASSWORD);
  const ok = a.length === b.length && crypto.timingSafeEqual(a, b);

  if (!ok) {
    const cur = attemptsFor(ip) || { count: 0, resetAt: Date.now() + LOCK_WINDOW_MS };
    cur.count += 1;
    loginAttempts.set(ip, cur);
    await new Promise((r) => setTimeout(r, 300)); // flatten timing, slow guessing
    const left = MAX_ATTEMPTS - cur.count;
    return res.status(401).json({
      error: left > 0 ? `Incorrect password. ${left} attempt${left === 1 ? '' : 's'} left.` : 'Incorrect password. Login locked for 15 minutes.',
    });
  }

  loginAttempts.delete(ip);
  res.setHeader(
    'Set-Cookie',
    `${COOKIE}=${encodeURIComponent(issueToken())}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${12 * 3600}`
  );
  res.json({ signedIn: true });
});

app.post('/api/auth/logout', (req, res) => {
  res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
  res.json({ signedIn: false });
});

/* ───────────────────────────── diagnostics ───────────────────────────── */

app.get('/api/health', async (req, res) => {
  const out = { ok: true, connection: describe(), checks: {} };
  try {
    await trackerPool.query('SELECT 1');
    out.checks.trackerDb = 'ok';
  } catch (err) {
    out.ok = false;
    out.checks.trackerDb = err.message;
  }
  try {
    const schema = await inspectInvoiceSchema();
    out.checks.invoiceTables = schema.missing.length
      ? `missing: ${schema.missing.join(', ')}`
      : 'ok';
    if (schema.missing.length) out.ok = false;
  } catch (err) {
    out.ok = false;
    out.checks.invoiceTables = err.message;
  }
  res.status(out.ok ? 200 : 503).json(out);
});

/* ───────────────────────────── the screen ───────────────────────────── */

app.get('/api/dashboard', requireAuth, async (req, res, next) => {
  try {
    res.json(await getDashboard({ months: req.query.months, endMonth: req.query.endMonth }));
  } catch (err) {
    next(err);
  }
});

// The complete invoice register — every request in the invoice project,
// any status, with per-status totals. Read-only, straight from the pipeline.
app.get('/api/invoices', requireAuth, async (req, res, next) => {
  try {
    const rows = await getAllRequests();
    const byStatus = {};
    for (const r of rows) {
      const bucket = (byStatus[r.status] ??= { status: r.status, stage: r.stage, count: 0, total: 0 });
      bucket.count += 1;
      bucket.total += r.amount;
    }
    res.json({ data: rows, byStatus: Object.values(byStatus), count: rows.length });
  } catch (err) {
    next(err);
  }
});

app.get('/api/options', requireAuth, (req, res) => {
  res.json({
    paymentModes: manual.PAYMENT_MODES,
    pendingStatuses: manual.PENDING_STATUSES,
    gstStatuses: manual.GST_STATUSES,
    outflowCategories: manual.OUTFLOW_CATEGORIES,
    milestoneStatuses: manual.MILESTONE_STATUSES,
    complianceCategories: manual.COMPLIANCE_CATEGORIES,
    complianceStatuses: manual.COMPLIANCE_STATUSES,
    recurrences: manual.RECURRENCES,
    currencySymbol: process.env.CURRENCY_SYMBOL || '₹',
    defaultMonths: parseInt(process.env.DEFAULT_MONTHS || '6', 10),
  });
});

/**
 * Wires standard list/create/update/delete routes for one manual table.
 * Keeps the four resources consistent instead of repeating the same handler
 * shape sixteen times.
 */
function crud(route, handlers) {
  const base = `/api/${route}`;
  app.get(base, requireAuth, async (req, res, next) => {
    try {
      res.json({ data: await handlers.list() });
    } catch (err) {
      next(err);
    }
  });
  app.post(base, requireAuth, async (req, res, next) => {
    try {
      res.status(201).json({ data: await handlers.create(req.body || {}) });
    } catch (err) {
      next(err);
    }
  });
  app.put(`${base}/:id`, requireAuth, async (req, res, next) => {
    try {
      res.json({ data: await handlers.update(req.params.id, req.body || {}) });
    } catch (err) {
      next(err);
    }
  });
  app.delete(`${base}/:id`, requireAuth, async (req, res, next) => {
    try {
      await handlers.remove(req.params.id);
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });
}

crud('inflow', {
  list: manual.listInflow,
  create: manual.createInflow,
  update: manual.updateInflow,
  remove: manual.deleteInflow,
});
crud('pending', {
  list: manual.listPending,
  create: manual.createPending,
  update: manual.updatePending,
  remove: manual.deletePending,
});
crud('outflow', {
  list: manual.listManualOutflow,
  create: manual.createManualOutflow,
  update: manual.updateManualOutflow,
  remove: manual.deleteManualOutflow,
});
crud('gst', {
  list: manual.listGst,
  create: manual.createGst,
  update: manual.updateGst,
  remove: manual.deleteGst,
});
crud('milestones', {
  list: manual.listMilestones,
  create: manual.createMilestone,
  update: manual.updateMilestone,
  remove: manual.deleteMilestone,
});
crud('compliance', {
  list: manual.listCompliance,
  create: manual.createCompliance,
  update: manual.updateCompliance,
  remove: manual.deleteCompliance,
});

// Mark a pending collection received and book the cash-in row in one step.
app.post('/api/pending/:id/settle', requireAuth, async (req, res, next) => {
  try {
    res.json({ data: await manual.settlePending(req.params.id, req.body || {}) });
  } catch (err) {
    next(err);
  }
});

app.get('/api/settings', requireAuth, async (req, res, next) => {
  try {
    res.json({ data: await manual.getSettings() });
  } catch (err) {
    next(err);
  }
});

app.put('/api/settings', requireAuth, async (req, res, next) => {
  try {
    res.json({ data: await manual.updateSettings(req.body || {}) });
  } catch (err) {
    next(err);
  }
});

/* ─────────────────────────── static + errors ─────────────────────────── */

app.use(express.static(path.join(__dirname, 'public')));

app.use('/api', (req, res) => res.status(404).json({ error: 'Unknown endpoint.' }));

app.use((err, req, res, next) => {
  const status = err.statusCode || (err.name === 'ValidationError' ? 400 : 500);
  if (status >= 500) console.error('[error]', err);
  res.status(status).json({
    error: status >= 500 ? 'Something went wrong on the server.' : err.message,
  });
});

/* ────────────────────────────── bootstrap ────────────────────────────── */

async function start() {
  const target = describe();
  console.log('AIC Finance Tracker');
  console.log(`  tracker schema : ${target.schema} @ ${target.tracker}`);
  console.log(`  invoice data   : ${target.invoice}${target.separateReadOnlyRole ? ' (read-only role)' : ''}`);

  if (!process.env.DATABASE_URL && !process.env.PGHOST) {
    console.error('\n  DATABASE_URL is not set. Copy .env.example to .env and add your');
    console.error('  Render "External Database URL", then start again.\n');
    process.exit(1);
  }

  try {
    await initTrackerSchema();
    console.log('  tracker tables : ready');
  } catch (err) {
    console.error(`\n  Could not prepare the tracker schema: ${err.message}`);
    console.error('  Check that DATABASE_URL is correct and the role may CREATE.\n');
    process.exit(1);
  }

  try {
    const schema = await inspectInvoiceSchema();
    if (schema.missing.length) {
      console.warn(`  invoice tables : MISSING ${schema.missing.join(', ')}`);
      console.warn('                   outflow figures will be empty until this is resolved.');
    } else {
      console.log('  invoice tables : found');
    }
  } catch (err) {
    console.warn(`  invoice tables : unreadable (${err.message})`);
  }

  if (!authRequired && HOST !== '127.0.0.1' && HOST !== 'localhost') {
    console.warn(`\n  WARNING: bound to ${HOST} with no TRACKER_PASSWORD set.`);
    console.warn('  Anyone who can reach this port can read the company financials.\n');
  }

  app.listen(PORT, HOST, () => {
    console.log(`\n  Financial screen: http://${HOST}:${PORT}\n`);
  });
}

async function shutdown() {
  await Promise.allSettled([trackerPool.end(), invoicePool === trackerPool ? null : invoicePool.end()]);
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

start();
