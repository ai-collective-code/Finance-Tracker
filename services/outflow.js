'use strict';

const { invoicePool } = require('../db');

/**
 * Derives every cash-outflow figure from the partner-invoice project.
 *
 * The invoice project models an approval pipeline on the `requests` table:
 *
 *     PND ──► OWN ──► FIN ──► DSB          REJ
 *   pending  owner  finance  disbursed   rejected
 *                            (cash left
 *                             the bank)
 *
 * `VRF` is a retired first-line-verify stage; rows can still sit there, so it
 * is treated as part of the open pipeline.
 *
 * Two things matter for correctness:
 *
 *  1. Only `DSB` is real cash out. Everything else is a commitment, not a
 *     payment, and belongs in the payables pipeline instead.
 *
 *  2. The month a payment lands in must come from the DSB *transition* in
 *     `audit_logs`, not from `requests.ts` (which is when the invoice was
 *     submitted). A request raised on 30 Jun and paid on 2 Jul is July cash.
 */

const PAID = 'DSB';
const REJECTED = 'REJ';
const PIPELINE_ORDER = ['PND', 'VRF', 'OWN', 'FIN'];

const STAGE_LABEL = {
  PND: 'Pending approval',
  VRF: 'First verified',
  OWN: 'Owner authorised',
  FIN: 'Finance review',
  DSB: 'Disbursed',
  REJ: 'Rejected',
};

const CATEGORY = {
  SALARY: 'Salary',
  VENDOR: 'Vendor payment',
  OTHER: 'Other outflow',
};

/** Requests carry a JSON blob; a malformed one must not break the screen. */
function parseMetadata(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** 'YYYY-MM' bucket from an ISO timestamp string. */
function monthOf(iso) {
  return iso ? String(iso).slice(0, 7) : null;
}

/**
 * Salary requests are tagged `type: 'salary'` by the salary form; vendor
 * invoices instead carry vendor/company fields from the OCR extraction.
 */
function categoryOf(meta) {
  if (meta.type === 'salary') return CATEGORY.SALARY;
  if (meta.vendorName || meta.companyName) return CATEGORY.VENDOR;
  return CATEGORY.OTHER;
}

function payeeOf(meta, requesterName) {
  if (meta.type === 'salary') return meta.employeeName || requesterName || 'Unknown employee';
  return meta.companyName || meta.vendorName || requesterName || 'Unknown payee';
}

/** metadata.projectName arrives as "MYK Interface (112)". */
function projectOf(meta) {
  const raw = (meta.projectName || '').trim();
  if (!raw) return { name: 'Unallocated', code: null, label: 'Unallocated' };
  const m = raw.match(/^(.*?)\s*\((\d+)\)\s*$/);
  return m
    ? { name: m[1].trim(), code: m[2], label: raw }
    : { name: raw, code: null, label: raw };
}

function gstOf(meta) {
  const amount = Number(meta.gstAmount) || 0;
  return {
    isGst: Boolean(meta.isGst) && amount > 0,
    amount: Boolean(meta.isGst) ? amount : 0,
    number: meta.gstNumber || null,
    type: meta.gstType || null,
    rate: Number(meta.gstPercentage) || null,
  };
}

function daysBetween(fromIso, to = new Date()) {
  if (!fromIso) return null;
  const from = new Date(fromIso);
  if (Number.isNaN(from.getTime())) return null;
  return Math.floor((to - from) / 86_400_000);
}

/**
 * One row per request, with the true disbursement timestamp attached.
 * `reqId` is written unquoted so Postgres' lower-casing resolves it correctly.
 */
const REQUEST_QUERY = `
  SELECT r.id,
         r.amount,
         r.purpose,
         r.status,
         r.requester,
         r.verifier,
         r.ts,
         r.metadata,
         u.name  AS requester_name,
         d.paid_at
    FROM requests r
    LEFT JOIN users u ON u.id = r.requester
    LEFT JOIN (
           SELECT reqId AS req_id, MIN(ts) AS paid_at
             FROM audit_logs
            WHERE next = 'DSB'
         GROUP BY reqId
         ) d ON d.req_id = r.id
   WHERE r.deleted_at IS NULL
   ORDER BY r.ts DESC
   LIMIT 20000
`;

function normalise(row) {
  const meta = parseMetadata(row.metadata);
  const amount = Number(row.amount) || 0;
  const project = projectOf(meta);
  const gst = gstOf(meta);

  // A disbursed row should always have an audit entry; fall back to the
  // request date rather than dropping real spend out of the totals.
  const cashDate = row.status === PAID ? row.paid_at || row.ts : null;

  return {
    id: row.id,
    amount,
    purpose: row.purpose || '',
    status: row.status,
    stage: STAGE_LABEL[row.status] || row.status,
    raisedAt: row.ts,
    paidAt: cashDate,
    paidDateEstimated: row.status === PAID && !row.paid_at,
    month: monthOf(cashDate),
    raisedMonth: monthOf(row.ts),
    category: categoryOf(meta),
    payee: payeeOf(meta, row.requester_name),
    requester: row.requester_name || row.requester,
    verifier: row.verifier,
    project,
    gst,
    baseAmount: Number(meta.baseAmount ?? meta.netAmount) || amount,
    advanceAmount: Number(meta.advanceAmount) || 0,
    salaryMonth: meta.month || null,
    department: meta.department || null,
    ageDays: daysBetween(row.ts),
  };
}

const addTo = (bucket, key, amount) => {
  if (!key) return;
  bucket[key] = (bucket[key] || 0) + amount;
};

function sumBy(rows, keyFn) {
  const out = new Map();
  for (const row of rows) {
    const key = keyFn(row);
    if (!key) continue;
    const entry = out.get(key) || { key, total: 0, count: 0 };
    entry.total += row.amount;
    entry.count += 1;
    out.set(key, entry);
  }
  return [...out.values()].sort((a, b) => b.total - a.total);
}

/**
 * Subscriptions live in their own table in the invoice project and represent a
 * recurring commitment rather than a settled payment, so they are reported
 * separately instead of being folded into paid outflow.
 */
async function loadSubscriptions() {
  try {
    const { rows } = await invoicePool.query(
      `SELECT s.id, s.name, s.cost, s.billing_cycle, s.next_renewal_date, s.status,
              v.name AS vendor_name
         FROM subscriptions s
         LEFT JOIN vendors v ON v.id = s.vendor_id
        ORDER BY s.cost DESC`
    );
    const active = rows.filter((r) => (r.status || 'Active').toLowerCase() === 'active');
    const monthlyEquivalent = active.reduce((sum, r) => {
      const cost = Number(r.cost) || 0;
      const cycle = String(r.billing_cycle || 'Monthly').toLowerCase();
      if (cycle.startsWith('year') || cycle.startsWith('annual')) return sum + cost / 12;
      if (cycle.startsWith('quarter')) return sum + cost / 3;
      if (cycle.startsWith('week')) return sum + (cost * 52) / 12;
      return sum + cost;
    }, 0);
    return {
      rows: rows.map((r) => ({
        id: r.id,
        name: r.name,
        vendor: r.vendor_name,
        cost: Number(r.cost) || 0,
        cycle: r.billing_cycle,
        nextRenewal: r.next_renewal_date,
        status: r.status,
      })),
      activeCount: active.length,
      monthlyEquivalent,
    };
  } catch (err) {
    // Older deployments may predate the subscriptions table.
    return { rows: [], activeCount: 0, monthlyEquivalent: 0, unavailable: err.message };
  }
}

async function loadProjectDirectory() {
  try {
    const { rows } = await invoicePool.query(
      `SELECT name, code, status, partner_name FROM projects ORDER BY created_at DESC`
    );
    return rows;
  } catch {
    return [];
  }
}

/**
 * The complete register: every request in the invoice project, any status,
 * newest first — for the "all invoice requests" view.
 */
async function getAllRequests() {
  const { rows } = await invoicePool.query(REQUEST_QUERY);
  return rows.map(normalise);
}

/**
 * @param {{months: string[]}} opts  the 'YYYY-MM' buckets the screen is showing
 */
async function getOutflow({ months }) {
  const { rows } = await invoicePool.query(REQUEST_QUERY);
  const all = rows.map(normalise);

  const inRange = (m) => !months || !m || months.includes(m);

  const paidAll = all.filter((r) => r.status === PAID);
  const paid = paidAll.filter((r) => inRange(r.month));
  const pipeline = all.filter((r) => PIPELINE_ORDER.includes(r.status));
  const rejected = all.filter((r) => r.status === REJECTED);

  // Paid outflow, bucketed by month and by month-within-category.
  const paidByMonth = {};
  const byCategory = {};
  for (const row of paid) {
    addTo(paidByMonth, row.month, row.amount);
    const cat = (byCategory[row.category] ??= { category: row.category, byMonth: {}, total: 0, count: 0 });
    addTo(cat.byMonth, row.month, row.amount);
    cat.total += row.amount;
    cat.count += 1;
  }

  // GST paid on purchases — claimable input credit, tracked against the
  // output liability entered manually.
  const gstInputByMonth = {};
  let gstInputTotal = 0;
  for (const row of paid) {
    if (!row.gst.isGst) continue;
    addTo(gstInputByMonth, row.month, row.gst.amount);
    gstInputTotal += row.gst.amount;
  }

  const byStage = PIPELINE_ORDER.filter((s) => pipeline.some((r) => r.status === s)).map((stage) => {
    const rowsAtStage = pipeline.filter((r) => r.status === stage);
    return {
      status: stage,
      label: STAGE_LABEL[stage],
      count: rowsAtStage.length,
      total: rowsAtStage.reduce((s, r) => s + r.amount, 0),
    };
  });

  const AGE_BUCKETS = [
    { label: '0–7 days', min: 0, max: 7 },
    { label: '8–15 days', min: 8, max: 15 },
    { label: '16–30 days', min: 16, max: 30 },
    { label: '31–60 days', min: 31, max: 60 },
    { label: '60+ days', min: 61, max: Infinity },
  ];
  const aging = AGE_BUCKETS.map((b) => {
    const rowsInBucket = pipeline.filter((r) => r.ageDays !== null && r.ageDays >= b.min && r.ageDays <= b.max);
    return {
      label: b.label,
      count: rowsInBucket.length,
      total: rowsInBucket.reduce((s, r) => s + r.amount, 0),
    };
  }).filter((b) => b.count > 0);

  const [subscriptions, projectDirectory] = await Promise.all([
    loadSubscriptions(),
    loadProjectDirectory(),
  ]);

  return {
    paid: {
      rows: paid,
      byMonth: paidByMonth,
      byCategory: Object.values(byCategory).sort((a, b) => b.total - a.total),
      total: paid.reduce((s, r) => s + r.amount, 0),
      count: paid.length,
      allTimeTotal: paidAll.reduce((s, r) => s + r.amount, 0),
      estimatedDateCount: paid.filter((r) => r.paidDateEstimated).length,
    },
    pipeline: {
      rows: pipeline.sort((a, b) => (b.ageDays ?? 0) - (a.ageDays ?? 0)),
      byStage,
      aging,
      total: pipeline.reduce((s, r) => s + r.amount, 0),
      count: pipeline.length,
    },
    rejected: {
      total: rejected.reduce((s, r) => s + r.amount, 0),
      count: rejected.length,
    },
    gstInput: {
      byMonth: gstInputByMonth,
      total: gstInputTotal,
      invoiceCount: paid.filter((r) => r.gst.isGst).length,
    },
    vendors: sumBy(
      paid.filter((r) => r.category === CATEGORY.VENDOR),
      (r) => r.payee
    ).slice(0, 15),
    employees: sumBy(
      paid.filter((r) => r.category === CATEGORY.SALARY),
      (r) => r.payee
    ).slice(0, 15),
    projects: sumBy(paid, (r) => r.project.label).slice(0, 15),
    projectDirectory,
    subscriptions,
  };
}

module.exports = { getOutflow, getAllRequests, STAGE_LABEL, CATEGORY, PIPELINE_ORDER, PAID };
