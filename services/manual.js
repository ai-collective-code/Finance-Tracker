'use strict';

const crypto = require('node:crypto');
const { trackerPool, TRACKER_SCHEMA: S } = require('../db');

/**
 * Everything the invoice project has no source for: money coming in, client
 * payments still owed, outflow paid outside the approval pipeline, and the GST
 * liability owed to the government.
 *
 * DATE columns are cast to text in every SELECT. Returning them as JS Date
 * objects would re-interpret a plain calendar date in the server's timezone
 * and can shift it by a day once serialised to JSON.
 */

class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
    this.statusCode = 400;
  }
}

const newId = (prefix) => `${prefix}-${crypto.randomUUID().slice(0, 13).toUpperCase()}`;

function requireText(value, field, { max = 500 } = {}) {
  const text = value == null ? '' : String(value).trim();
  if (!text) throw new ValidationError(`"${field}" is required.`);
  if (text.length > max) throw new ValidationError(`"${field}" must be ${max} characters or fewer.`);
  return text;
}

function optionalText(value, { max = 2000 } = {}) {
  if (value == null) return null;
  const text = String(value).trim();
  if (!text) return null;
  return text.slice(0, max);
}

function requireAmount(value, field = 'amount') {
  const num = Number(value);
  if (!Number.isFinite(num)) throw new ValidationError(`"${field}" must be a number.`);
  if (num <= 0) throw new ValidationError(`"${field}" must be greater than zero.`);
  if (num > 1e12) throw new ValidationError(`"${field}" is implausibly large.`);
  return Math.round(num * 100) / 100;
}

function requireDate(value, field) {
  const text = requireText(value, field, { max: 10 });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    throw new ValidationError(`"${field}" must be a date in YYYY-MM-DD format.`);
  }
  const d = new Date(`${text}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== text) {
    throw new ValidationError(`"${field}" is not a valid calendar date.`);
  }
  return text;
}

function optionalDate(value, field) {
  if (value == null || String(value).trim() === '') return null;
  return requireDate(value, field);
}

function oneOf(value, allowed, field, fallback) {
  if (value == null || String(value).trim() === '') return fallback;
  const text = String(value).trim();
  const match = allowed.find((a) => a.toLowerCase() === text.toLowerCase());
  if (!match) throw new ValidationError(`"${field}" must be one of: ${allowed.join(', ')}.`);
  return match;
}

const PAYMENT_MODES = ['Bank transfer', 'UPI', 'Cheque', 'Cash', 'Card', 'Other'];
const PENDING_STATUSES = ['Open', 'Received', 'Written off'];
const GST_STATUSES = ['Upcoming', 'Paid', 'Overdue'];
const OUTFLOW_CATEGORIES = [
  'Subscriptions',
  'GST payment',
  'Rent',
  'Bank charges',
  'Statutory',
  'Reimbursement',
  'Other',
];

/* ───────────────────────────── cash inflow ───────────────────────────── */

const INFLOW_COLUMNS = `id, client, description, amount, received_on::text AS received_on,
                        mode, project_code, notes, created_at, updated_at`;

async function listInflow() {
  const { rows } = await trackerPool.query(
    `SELECT ${INFLOW_COLUMNS} FROM ${S}.cash_inflow ORDER BY received_on DESC, created_at DESC`
  );
  return rows.map((r) => ({ ...r, amount: Number(r.amount) }));
}

function readInflow(body) {
  return {
    client: requireText(body.client, 'client', { max: 200 }),
    description: optionalText(body.description),
    amount: requireAmount(body.amount),
    received_on: requireDate(body.received_on, 'received_on'),
    mode: oneOf(body.mode, PAYMENT_MODES, 'mode', 'Bank transfer'),
    project_code: optionalText(body.project_code, { max: 50 }),
    notes: optionalText(body.notes),
  };
}

async function createInflow(body, client = trackerPool) {
  const v = readInflow(body);
  const id = newId('IN');
  const { rows } = await client.query(
    `INSERT INTO ${S}.cash_inflow (id, client, description, amount, received_on, mode, project_code, notes)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${INFLOW_COLUMNS}`,
    [id, v.client, v.description, v.amount, v.received_on, v.mode, v.project_code, v.notes]
  );
  return { ...rows[0], amount: Number(rows[0].amount) };
}

async function updateInflow(id, body) {
  const v = readInflow(body);
  const { rows } = await trackerPool.query(
    `UPDATE ${S}.cash_inflow
        SET client=$2, description=$3, amount=$4, received_on=$5, mode=$6,
            project_code=$7, notes=$8, updated_at=NOW()
      WHERE id=$1 RETURNING ${INFLOW_COLUMNS}`,
    [id, v.client, v.description, v.amount, v.received_on, v.mode, v.project_code, v.notes]
  );
  if (!rows.length) throw new ValidationError('That cash-in entry no longer exists.');
  return { ...rows[0], amount: Number(rows[0].amount) };
}

async function deleteInflow(id) {
  const { rowCount } = await trackerPool.query(`DELETE FROM ${S}.cash_inflow WHERE id=$1`, [id]);
  if (!rowCount) throw new ValidationError('That cash-in entry no longer exists.');
}

/* ─────────────────────── pending collections (AR) ─────────────────────── */

const PENDING_COLUMNS = `id, client, description, amount, invoiced_on::text AS invoiced_on,
                         expected_on::text AS expected_on, status, project_code, notes,
                         created_at, updated_at`;

async function listPending() {
  const { rows } = await trackerPool.query(
    `SELECT ${PENDING_COLUMNS} FROM ${S}.pending_collection
      ORDER BY (status = 'Open') DESC, expected_on NULLS LAST, created_at DESC`
  );
  const today = new Date().toISOString().slice(0, 10);
  return rows.map((r) => ({
    ...r,
    amount: Number(r.amount),
    overdue: r.status === 'Open' && Boolean(r.expected_on) && r.expected_on < today,
  }));
}

function readPending(body) {
  return {
    client: requireText(body.client, 'client', { max: 200 }),
    description: optionalText(body.description),
    amount: requireAmount(body.amount),
    invoiced_on: optionalDate(body.invoiced_on, 'invoiced_on'),
    expected_on: optionalDate(body.expected_on, 'expected_on'),
    status: oneOf(body.status, PENDING_STATUSES, 'status', 'Open'),
    project_code: optionalText(body.project_code, { max: 50 }),
    notes: optionalText(body.notes),
  };
}

async function createPending(body) {
  const v = readPending(body);
  const id = newId('AR');
  const { rows } = await trackerPool.query(
    `INSERT INTO ${S}.pending_collection
       (id, client, description, amount, invoiced_on, expected_on, status, project_code, notes)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING ${PENDING_COLUMNS}`,
    [id, v.client, v.description, v.amount, v.invoiced_on, v.expected_on, v.status, v.project_code, v.notes]
  );
  return { ...rows[0], amount: Number(rows[0].amount) };
}

async function updatePending(id, body) {
  const v = readPending(body);
  const { rows } = await trackerPool.query(
    `UPDATE ${S}.pending_collection
        SET client=$2, description=$3, amount=$4, invoiced_on=$5, expected_on=$6,
            status=$7, project_code=$8, notes=$9, updated_at=NOW()
      WHERE id=$1 RETURNING ${PENDING_COLUMNS}`,
    [id, v.client, v.description, v.amount, v.invoiced_on, v.expected_on, v.status, v.project_code, v.notes]
  );
  if (!rows.length) throw new ValidationError('That pending collection no longer exists.');
  return { ...rows[0], amount: Number(rows[0].amount) };
}

async function deletePending(id) {
  const { rowCount } = await trackerPool.query(`DELETE FROM ${S}.pending_collection WHERE id=$1`, [id]);
  if (!rowCount) throw new ValidationError('That pending collection no longer exists.');
}

/**
 * Marks a pending collection as received and books the matching cash-in row in
 * one transaction, so the money can never be counted twice or lost between the
 * two tables.
 */
async function settlePending(id, body = {}) {
  const client = await trackerPool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT ${PENDING_COLUMNS} FROM ${S}.pending_collection WHERE id=$1 FOR UPDATE`,
      [id]
    );
    if (!rows.length) throw new ValidationError('That pending collection no longer exists.');
    const pending = rows[0];
    if (pending.status === 'Received') {
      throw new ValidationError('That collection is already marked received.');
    }

    const receivedOn = body.received_on
      ? requireDate(body.received_on, 'received_on')
      : new Date().toISOString().slice(0, 10);
    const amount = body.amount != null ? requireAmount(body.amount) : Number(pending.amount);

    const inflow = await createInflow(
      {
        client: pending.client,
        description: pending.description || 'Client collection',
        amount,
        received_on: receivedOn,
        mode: body.mode,
        project_code: pending.project_code,
        notes: `Settled from pending collection ${pending.id}`,
      },
      client
    );

    await client.query(
      `UPDATE ${S}.pending_collection SET status='Received', updated_at=NOW() WHERE id=$1`,
      [id]
    );
    await client.query('COMMIT');
    return { inflow, pendingId: id };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/* ───────────────────── outflow outside the pipeline ───────────────────── */

const MANUAL_OUT_COLUMNS = `id, category, description, amount, paid_on::text AS paid_on,
                            notes, created_at, updated_at`;

async function listManualOutflow() {
  const { rows } = await trackerPool.query(
    `SELECT ${MANUAL_OUT_COLUMNS} FROM ${S}.manual_outflow ORDER BY paid_on DESC, created_at DESC`
  );
  return rows.map((r) => ({ ...r, amount: Number(r.amount) }));
}

function readManualOutflow(body) {
  return {
    category: oneOf(body.category, OUTFLOW_CATEGORIES, 'category', 'Other'),
    description: optionalText(body.description),
    amount: requireAmount(body.amount),
    paid_on: requireDate(body.paid_on, 'paid_on'),
    notes: optionalText(body.notes),
  };
}

async function createManualOutflow(body) {
  const v = readManualOutflow(body);
  const id = newId('OUT');
  const { rows } = await trackerPool.query(
    `INSERT INTO ${S}.manual_outflow (id, category, description, amount, paid_on, notes)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING ${MANUAL_OUT_COLUMNS}`,
    [id, v.category, v.description, v.amount, v.paid_on, v.notes]
  );
  return { ...rows[0], amount: Number(rows[0].amount) };
}

async function updateManualOutflow(id, body) {
  const v = readManualOutflow(body);
  const { rows } = await trackerPool.query(
    `UPDATE ${S}.manual_outflow
        SET category=$2, description=$3, amount=$4, paid_on=$5, notes=$6, updated_at=NOW()
      WHERE id=$1 RETURNING ${MANUAL_OUT_COLUMNS}`,
    [id, v.category, v.description, v.amount, v.paid_on, v.notes]
  );
  if (!rows.length) throw new ValidationError('That outflow entry no longer exists.');
  return { ...rows[0], amount: Number(rows[0].amount) };
}

async function deleteManualOutflow(id) {
  const { rowCount } = await trackerPool.query(`DELETE FROM ${S}.manual_outflow WHERE id=$1`, [id]);
  if (!rowCount) throw new ValidationError('That outflow entry no longer exists.');
}

/* ──────────────────────────── GST liability ──────────────────────────── */

const GST_COLUMNS = `id, period, amount, due_on::text AS due_on, status, notes, created_at, updated_at`;

async function listGst() {
  const { rows } = await trackerPool.query(
    `SELECT ${GST_COLUMNS} FROM ${S}.gst_liability ORDER BY period DESC`
  );
  const today = new Date().toISOString().slice(0, 10);
  return rows.map((r) => ({
    ...r,
    amount: Number(r.amount),
    overdue: r.status !== 'Paid' && Boolean(r.due_on) && r.due_on < today,
  }));
}

function readGst(body) {
  // Deliberately generous max so the format message wins over a length error.
  const period = requireText(body.period, 'period', { max: 32 });
  if (!/^\d{4}-\d{2}$/.test(period)) {
    throw new ValidationError('"period" must be a month in YYYY-MM format, for example 2026-07.');
  }
  return {
    period,
    amount: requireAmount(body.amount),
    due_on: optionalDate(body.due_on, 'due_on'),
    status: oneOf(body.status, GST_STATUSES, 'status', 'Upcoming'),
    notes: optionalText(body.notes),
  };
}

async function createGst(body) {
  const v = readGst(body);
  const id = newId('GST');
  const { rows } = await trackerPool.query(
    `INSERT INTO ${S}.gst_liability (id, period, amount, due_on, status, notes)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING ${GST_COLUMNS}`,
    [id, v.period, v.amount, v.due_on, v.status, v.notes]
  );
  return { ...rows[0], amount: Number(rows[0].amount) };
}

async function updateGst(id, body) {
  const v = readGst(body);
  const { rows } = await trackerPool.query(
    `UPDATE ${S}.gst_liability
        SET period=$2, amount=$3, due_on=$4, status=$5, notes=$6, updated_at=NOW()
      WHERE id=$1 RETURNING ${GST_COLUMNS}`,
    [id, v.period, v.amount, v.due_on, v.status, v.notes]
  );
  if (!rows.length) throw new ValidationError('That GST entry no longer exists.');
  return { ...rows[0], amount: Number(rows[0].amount) };
}

async function deleteGst(id) {
  const { rowCount } = await trackerPool.query(`DELETE FROM ${S}.gst_liability WHERE id=$1`, [id]);
  if (!rowCount) throw new ValidationError('That GST entry no longer exists.');
}

/* ───────────────────── project revenue milestones ───────────────────── */

const MILESTONE_STATUSES = ['Planned', 'In progress', 'Invoiced', 'Collected', 'Cancelled'];

const MILESTONE_COLUMNS = `id, project_name, project_code, client, value,
                           target_completion::text AS target_completion,
                           projected_invoice::text AS projected_invoice,
                           expected_collection::text AS expected_collection,
                           actual_invoice::text AS actual_invoice,
                           actual_collection::text AS actual_collection,
                           status, notes, created_at, updated_at`;

const daysLate = (actual, planned) => {
  if (!actual || !planned) return null;
  return Math.round((new Date(`${actual}T00:00:00Z`) - new Date(`${planned}T00:00:00Z`)) / 86_400_000);
};

/**
 * Adds the derived slippage fields the spec asks for: actual invoice and
 * collection dates measured against the projections, plus how overdue an
 * as-yet-unmet milestone already is.
 */
function decorateMilestone(r) {
  const today = new Date().toISOString().slice(0, 10);
  const open = r.status !== 'Collected' && r.status !== 'Cancelled';
  return {
    ...r,
    value: Number(r.value) || 0,
    invoiceDelayDays: daysLate(r.actual_invoice, r.projected_invoice),
    collectionDelayDays: daysLate(r.actual_collection, r.expected_collection),
    // not yet invoiced/collected but the planned date has passed
    invoiceOverdueDays:
      open && !r.actual_invoice && r.projected_invoice && r.projected_invoice < today
        ? daysLate(today, r.projected_invoice)
        : null,
    collectionOverdueDays:
      open && !r.actual_collection && r.expected_collection && r.expected_collection < today
        ? daysLate(today, r.expected_collection)
        : null,
    completionOverdueDays:
      open && r.target_completion && r.target_completion < today
        ? daysLate(today, r.target_completion)
        : null,
  };
}

async function listMilestones() {
  const { rows } = await trackerPool.query(
    `SELECT ${MILESTONE_COLUMNS} FROM ${S}.project_milestone
      ORDER BY COALESCE(expected_collection, projected_invoice, target_completion) NULLS LAST, created_at DESC`
  );
  return rows.map(decorateMilestone);
}

function readMilestone(body) {
  return {
    project_name: requireText(body.project_name, 'project_name', { max: 200 }),
    project_code: optionalText(body.project_code, { max: 50 }),
    client: optionalText(body.client, { max: 200 }),
    value: body.value == null || String(body.value).trim() === '' ? 0 : requireAmount(body.value, 'value'),
    target_completion: optionalDate(body.target_completion, 'target_completion'),
    projected_invoice: optionalDate(body.projected_invoice, 'projected_invoice'),
    expected_collection: optionalDate(body.expected_collection, 'expected_collection'),
    actual_invoice: optionalDate(body.actual_invoice, 'actual_invoice'),
    actual_collection: optionalDate(body.actual_collection, 'actual_collection'),
    status: oneOf(body.status, MILESTONE_STATUSES, 'status', 'Planned'),
    notes: optionalText(body.notes),
  };
}

const MILESTONE_ARGS = (v) => [
  v.project_name, v.project_code, v.client, v.value, v.target_completion,
  v.projected_invoice, v.expected_collection, v.actual_invoice, v.actual_collection,
  v.status, v.notes,
];

async function createMilestone(body) {
  const v = readMilestone(body);
  const { rows } = await trackerPool.query(
    `INSERT INTO ${S}.project_milestone
       (id, project_name, project_code, client, value, target_completion,
        projected_invoice, expected_collection, actual_invoice, actual_collection, status, notes)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING ${MILESTONE_COLUMNS}`,
    [newId('MS'), ...MILESTONE_ARGS(v)]
  );
  return decorateMilestone(rows[0]);
}

async function updateMilestone(id, body) {
  const v = readMilestone(body);
  const { rows } = await trackerPool.query(
    `UPDATE ${S}.project_milestone
        SET project_name=$2, project_code=$3, client=$4, value=$5, target_completion=$6,
            projected_invoice=$7, expected_collection=$8, actual_invoice=$9,
            actual_collection=$10, status=$11, notes=$12, updated_at=NOW()
      WHERE id=$1 RETURNING ${MILESTONE_COLUMNS}`,
    [id, ...MILESTONE_ARGS(v)]
  );
  if (!rows.length) throw new ValidationError('That milestone no longer exists.');
  return decorateMilestone(rows[0]);
}

async function deleteMilestone(id) {
  const { rowCount } = await trackerPool.query(`DELETE FROM ${S}.project_milestone WHERE id=$1`, [id]);
  if (!rowCount) throw new ValidationError('That milestone no longer exists.');
}

/* ─────────────────────── compliance & deadlines ─────────────────────── */

const COMPLIANCE_CATEGORIES = [
  'GST', 'TDS', 'Income tax', 'PF / ESI', 'ROC / MCA', 'Professional tax',
  'Licence renewal', 'Insurance', 'Audit', 'Other',
];
const COMPLIANCE_STATUSES = ['Upcoming', 'Filed', 'Paid', 'Waived'];
const RECURRENCES = ['None', 'Monthly', 'Quarterly', 'Half-yearly', 'Yearly'];

const COMPLIANCE_COLUMNS = `id, title, category, amount, due_on::text AS due_on,
                            status, recurrence, notes, created_at, updated_at`;

async function listCompliance() {
  const { rows } = await trackerPool.query(
    `SELECT ${COMPLIANCE_COLUMNS} FROM ${S}.compliance_item ORDER BY due_on`
  );
  const today = new Date().toISOString().slice(0, 10);
  const todayMs = new Date(`${today}T00:00:00Z`).getTime();
  return rows.map((r) => {
    const settled = r.status === 'Filed' || r.status === 'Paid' || r.status === 'Waived';
    const daysUntil = Math.round((new Date(`${r.due_on}T00:00:00Z`).getTime() - todayMs) / 86_400_000);
    return {
      ...r,
      amount: Number(r.amount) || 0,
      settled,
      daysUntil,
      overdue: !settled && daysUntil < 0,
      dueSoon: !settled && daysUntil >= 0 && daysUntil <= 14,
    };
  });
}

function readCompliance(body) {
  return {
    title: requireText(body.title, 'title', { max: 200 }),
    category: oneOf(body.category, COMPLIANCE_CATEGORIES, 'category', 'Other'),
    amount: body.amount == null || String(body.amount).trim() === '' ? 0 : requireAmount(body.amount, 'amount'),
    due_on: requireDate(body.due_on, 'due_on'),
    status: oneOf(body.status, COMPLIANCE_STATUSES, 'status', 'Upcoming'),
    recurrence: oneOf(body.recurrence, RECURRENCES, 'recurrence', 'None'),
    notes: optionalText(body.notes),
  };
}

async function createCompliance(body) {
  const v = readCompliance(body);
  const { rows } = await trackerPool.query(
    `INSERT INTO ${S}.compliance_item (id, title, category, amount, due_on, status, recurrence, notes)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${COMPLIANCE_COLUMNS}`,
    [newId('CMP'), v.title, v.category, v.amount, v.due_on, v.status, v.recurrence, v.notes]
  );
  return rows[0];
}

async function updateCompliance(id, body) {
  const v = readCompliance(body);
  const { rows } = await trackerPool.query(
    `UPDATE ${S}.compliance_item
        SET title=$2, category=$3, amount=$4, due_on=$5, status=$6, recurrence=$7, notes=$8, updated_at=NOW()
      WHERE id=$1 RETURNING ${COMPLIANCE_COLUMNS}`,
    [id, v.title, v.category, v.amount, v.due_on, v.status, v.recurrence, v.notes]
  );
  if (!rows.length) throw new ValidationError('That compliance item no longer exists.');
  return rows[0];
}

async function deleteCompliance(id) {
  const { rowCount } = await trackerPool.query(`DELETE FROM ${S}.compliance_item WHERE id=$1`, [id]);
  if (!rowCount) throw new ValidationError('That compliance item no longer exists.');
}

/* ────────────────────────────── settings ────────────────────────────── */

const SETTING_DEFS = {
  opening_balance: { type: 'number', default: 0 },
  opening_balance_date: { type: 'date', default: null },
  actual_bank_balance: { type: 'number', default: 0 },
};

async function getSettings() {
  const { rows } = await trackerPool.query(`SELECT key, value FROM ${S}.settings`);
  const stored = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  const out = {};
  for (const [key, def] of Object.entries(SETTING_DEFS)) {
    const raw = stored[key];
    if (raw == null) {
      out[key] = def.default;
    } else if (def.type === 'number') {
      const n = Number(raw);
      out[key] = Number.isFinite(n) ? n : def.default;
    } else {
      out[key] = raw;
    }
  }
  return out;
}

async function updateSettings(patch) {
  const entries = [];
  for (const [key, def] of Object.entries(SETTING_DEFS)) {
    if (!(key in patch)) continue;
    const raw = patch[key];
    if (def.type === 'number') {
      const n = Number(raw);
      if (!Number.isFinite(n)) throw new ValidationError(`"${key}" must be a number.`);
      entries.push([key, String(Math.round(n * 100) / 100)]);
    } else if (def.type === 'date') {
      entries.push([key, raw == null || raw === '' ? null : requireDate(raw, key)]);
    }
  }
  if (!entries.length) throw new ValidationError('No recognised settings were supplied.');

  for (const [key, value] of entries) {
    await trackerPool.query(
      `INSERT INTO ${S}.settings (key, value) VALUES ($1,$2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [key, value]
    );
  }
  return getSettings();
}

module.exports = {
  ValidationError,
  PAYMENT_MODES,
  PENDING_STATUSES,
  GST_STATUSES,
  OUTFLOW_CATEGORIES,
  MILESTONE_STATUSES,
  COMPLIANCE_CATEGORIES,
  COMPLIANCE_STATUSES,
  RECURRENCES,
  listMilestones, createMilestone, updateMilestone, deleteMilestone,
  listCompliance, createCompliance, updateCompliance, deleteCompliance,
  listInflow, createInflow, updateInflow, deleteInflow,
  listPending, createPending, updatePending, deletePending, settlePending,
  listManualOutflow, createManualOutflow, updateManualOutflow, deleteManualOutflow,
  listGst, createGst, updateGst, deleteGst,
  getSettings, updateSettings,
};
