'use strict';

const { getOutflow } = require('./outflow');
const manual = require('./manual');
const { describe, inspectInvoiceSchema } = require('../db');

/** Inclusive list of 'YYYY-MM' buckets, oldest first. */
function monthRange(count, endMonth) {
  const end = /^\d{4}-\d{2}$/.test(endMonth || '') ? endMonth : new Date().toISOString().slice(0, 7);
  const [year, month] = end.split('-').map(Number);
  const months = [];
  for (let i = count - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(year, month - 1 - i, 1));
    months.push(d.toISOString().slice(0, 7));
  }
  return months;
}

const monthOfDate = (isoDate) => (isoDate ? String(isoDate).slice(0, 7) : null);

function bucketByMonth(rows, dateField, months) {
  const out = {};
  let total = 0;
  for (const row of rows) {
    const m = monthOfDate(row[dateField]);
    if (!m || !months.includes(m)) continue;
    out[m] = (out[m] || 0) + Number(row.amount || 0);
    total += Number(row.amount || 0);
  }
  return { byMonth: out, total };
}

function groupTotals(rows, keyField, months, dateField) {
  const map = new Map();
  for (const row of rows) {
    const m = monthOfDate(row[dateField]);
    if (!m || !months.includes(m)) continue;
    const key = row[keyField] || 'Other';
    const entry = map.get(key) || { key, total: 0, count: 0, byMonth: {} };
    entry.total += Number(row.amount || 0);
    entry.count += 1;
    entry.byMonth[m] = (entry.byMonth[m] || 0) + Number(row.amount || 0);
    map.set(key, entry);
  }
  return [...map.values()].sort((a, b) => b.total - a.total);
}

/**
 * Stand-in used when the invoice database cannot be read, so the manually
 * tracked half of the screen still renders instead of the whole page failing.
 */
function emptyOutflow(error) {
  return {
    error,
    paid: { rows: [], byMonth: {}, byCategory: [], total: 0, count: 0, allTimeTotal: 0, estimatedDateCount: 0 },
    pipeline: { rows: [], byStage: [], aging: [], total: 0, count: 0 },
    rejected: { total: 0, count: 0 },
    gstInput: { byMonth: {}, total: 0, invoiceCount: 0 },
    vendors: [],
    employees: [],
    projects: [],
    projectDirectory: [],
    subscriptions: { rows: [], activeCount: 0, monthlyEquivalent: 0, unavailable: error },
  };
}

/**
 * Assembles the whole financial screen in one payload:
 *   • outflow, payables and GST input credit — live from the invoice project
 *   • inflow, pending collections, other outflow, GST liability — manual
 */
async function getDashboard({ months: monthCount, endMonth } = {}) {
  const count = Math.min(Math.max(parseInt(monthCount, 10) || 6, 1), 36);
  const months = monthRange(count, endMonth);

  const [outflow, inflowRows, pendingRows, manualOutRows, gstRows, milestoneRows, complianceRows, settings, schema] =
    await Promise.all([
      getOutflow({ months }).catch((err) => emptyOutflow(err.message)),
      manual.listInflow(),
      manual.listPending(),
      manual.listManualOutflow(),
      manual.listGst(),
      manual.listMilestones(),
      manual.listCompliance(),
      manual.getSettings(),
      inspectInvoiceSchema().catch((err) => ({ error: err.message, missing: [], found: [] })),
    ]);

  const inflow = bucketByMonth(inflowRows, 'received_on', months);
  const manualOut = bucketByMonth(manualOutRows, 'paid_on', months);

  // Monthly ledger with a running closing balance.
  const opening = Number(settings.opening_balance) || 0;
  let running = opening;
  const ledger = months.map((month) => {
    const cashIn = inflow.byMonth[month] || 0;
    const invoiceOut = outflow.paid.byMonth[month] || 0;
    const otherOut = manualOut.byMonth[month] || 0;
    const cashOut = invoiceOut + otherOut;
    const net = cashIn - cashOut;
    running += net;
    return { month, cashIn, invoiceOut, otherOut, cashOut, net, closing: running };
  });

  const totalIn = inflow.total;
  const totalOut = outflow.paid.total + manualOut.total;
  const closingBalance = running;
  const actual = Number(settings.actual_bank_balance) || 0;
  const openPending = pendingRows.filter((p) => p.status === 'Open');

  // Flag an opening balance that isn't anchored to the start of the range,
  // since the closing figure would otherwise be quietly wrong.
  const expectedOpeningDate = `${months[0]}-01`;
  const openingWarning =
    settings.opening_balance_date && settings.opening_balance_date !== expectedOpeningDate
      ? `Opening balance is dated ${settings.opening_balance_date} but this view starts ${expectedOpeningDate}. Closing balances assume the opening figure is correct as at ${expectedOpeningDate}.`
      : !settings.opening_balance_date
      ? `No date recorded for the opening balance. It is assumed to be the balance as at ${expectedOpeningDate}.`
      : null;

  return {
    generatedAt: new Date().toISOString(),
    range: { months, from: months[0], to: months[months.length - 1], count },
    connection: {
      ...describe(),
      invoiceSchema: outflow.error ? { ...schema, error: outflow.error } : schema,
    },
    settings,
    warnings: [openingWarning].filter(Boolean),

    summary: {
      openingBalance: opening,
      totalIn,
      totalOut,
      netCashflow: totalIn - totalOut,
      closingBalance,
      actualBankBalance: actual,
      variance: closingBalance - actual,
      payablesOutstanding: outflow.pipeline.total,
      receivablesOutstanding: openPending.reduce((s, p) => s + p.amount, 0),
      overdueReceivables: openPending.filter((p) => p.overdue).reduce((s, p) => s + p.amount, 0),
      runway:
        totalOut > 0 && count > 0
          ? closingBalance / (totalOut / count)
          : null,
    },

    ledger,

    inflow: {
      rows: inflowRows,
      byMonth: inflow.byMonth,
      total: totalIn,
      byClient: groupTotals(inflowRows, 'client', months, 'received_on'),
      source: 'manual',
    },

    pending: {
      rows: pendingRows,
      total: openPending.reduce((s, p) => s + p.amount, 0),
      overdueTotal: openPending.filter((p) => p.overdue).reduce((s, p) => s + p.amount, 0),
      openCount: openPending.length,
      source: 'manual',
    },

    outflow: {
      invoiceProject: {
        ...outflow.paid,
        source: 'invoice-project',
      },
      payables: { ...outflow.pipeline, source: 'invoice-project' },
      rejected: outflow.rejected,
      other: {
        rows: manualOutRows,
        byMonth: manualOut.byMonth,
        total: manualOut.total,
        byCategory: groupTotals(manualOutRows, 'category', months, 'paid_on'),
        source: 'manual',
      },
      subscriptions: { ...outflow.subscriptions, source: 'invoice-project' },
      total: totalOut,
    },

    gst: {
      inputCredit: { ...outflow.gstInput, source: 'invoice-project' },
      liability: {
        rows: gstRows,
        total: gstRows.filter((g) => g.status !== 'Paid').reduce((s, g) => s + g.amount, 0),
        source: 'manual',
      },
      netPosition:
        gstRows.filter((g) => g.status !== 'Paid').reduce((s, g) => s + g.amount, 0) -
        outflow.gstInput.total,
    },

    breakdown: {
      vendors: outflow.vendors,
      employees: outflow.employees,
      projects: outflow.projects,
      projectDirectory: outflow.projectDirectory,
      revenueByClient: groupTotals(inflowRows, 'client', months, 'received_on'),
      revenueByProject: groupTotals(
        inflowRows.map((r) => ({ ...r, project_label: r.project_code || 'Unallocated' })),
        'project_label',
        months,
        'received_on'
      ),
    },

    milestones: {
      rows: milestoneRows,
      source: 'manual',
      plannedValue: milestoneRows
        .filter((m) => m.status !== 'Cancelled')
        .reduce((s, m) => s + m.value, 0),
      awaitingInvoice: milestoneRows.filter((m) => m.invoiceOverdueDays != null).length,
      awaitingCollection: milestoneRows.filter((m) => m.collectionOverdueDays != null).length,
      behindSchedule: milestoneRows.filter((m) => m.completionOverdueDays != null).length,
      avgCollectionDelay: (() => {
        const d = milestoneRows.map((m) => m.collectionDelayDays).filter((v) => v != null);
        return d.length ? Math.round(d.reduce((a, b) => a + b, 0) / d.length) : null;
      })(),
    },

    compliance: {
      rows: complianceRows,
      source: 'manual',
      // GST liabilities are surfaced here too so one list answers "what is due"
      gstDue: gstRows.filter((g) => g.status !== 'Paid'),
      overdue: complianceRows.filter((c) => c.overdue),
      dueSoon: complianceRows.filter((c) => c.dueSoon),
      openTotal: complianceRows.filter((c) => !c.settled).reduce((s, c) => s + c.amount, 0),
    },

    pnl: profitAndLoss({ months, inflowRows, outflow, manualOutRows, gstRows }),
  };
}

/**
 * Profit & loss on a cash basis — which is what the underlying data supports.
 *
 * Revenue is cash received; costs are cash disbursed. Requests still in the
 * approval pipeline are deliberately excluded (they are commitments, not costs
 * incurred), and GST is excluded from cost entirely: input credit is
 * recoverable, so treating it as an expense would overstate costs.
 */
function profitAndLoss({ months, inflowRows, outflow, manualOutRows, gstRows }) {
  const revenue = bucketByMonth(inflowRows, 'received_on', months);

  // Direct project costs vs overheads, from the invoice pipeline's categories.
  const paidRows = outflow.paid.rows || [];
  const pick = (fn) => {
    const rows = paidRows.filter(fn);
    const byMonth = {};
    let total = 0;
    for (const r of rows) {
      if (!r.month || !months.includes(r.month)) continue;
      // exclude recoverable GST from the cost line
      const net = r.amount - (r.gst?.amount || 0);
      byMonth[r.month] = (byMonth[r.month] || 0) + net;
      total += net;
    }
    return { byMonth, total };
  };

  const vendorCost = pick((r) => r.category === 'Vendor payment');
  const salaryCost = pick((r) => r.category === 'Salary');
  const otherPipeline = pick((r) => r.category === 'Other outflow');

  // Manual outflow, split so statutory payments don't read as operating cost.
  const isStatutory = (c) => c === 'GST payment' || c === 'Statutory';
  const manualOps = bucketByMonth(manualOutRows.filter((r) => !isStatutory(r.category)), 'paid_on', months);
  const statutory = bucketByMonth(manualOutRows.filter((r) => isStatutory(r.category)), 'paid_on', months);

  const lines = [
    { key: 'revenue', label: 'Revenue (cash received)', kind: 'revenue', ...revenue },
    { key: 'vendor', label: 'Direct project costs — vendors', kind: 'cost', ...vendorCost },
    { key: 'salary', label: 'Salaries', kind: 'cost', ...salaryCost },
    { key: 'otherPipeline', label: 'Other approved spend', kind: 'cost', ...otherPipeline },
    { key: 'opex', label: 'Operating expenses', kind: 'cost', ...manualOps },
  ];

  const sumAt = (line, m) => line.byMonth[m] || 0;
  const costLines = lines.filter((l) => l.kind === 'cost');

  const byMonth = months.map((m) => {
    const rev = sumAt(lines[0], m);
    const directCost = sumAt(vendorCost, m);
    const cost = costLines.reduce((s, l) => s + sumAt(l, m), 0);
    const grossProfit = rev - directCost;
    const operatingProfit = rev - cost;
    return {
      month: m,
      revenue: rev,
      directCost,
      grossProfit,
      grossMargin: rev > 0 ? grossProfit / rev : null,
      totalCost: cost,
      operatingProfit,
      netMargin: rev > 0 ? operatingProfit / rev : null,
      statutory: sumAt(statutory, m),
    };
  });

  const totalRevenue = revenue.total;
  const totalCost = costLines.reduce((s, l) => s + l.total, 0);

  return {
    lines,
    byMonth,
    statutory: { label: 'Statutory / GST payments', ...statutory },
    totals: {
      revenue: totalRevenue,
      directCost: vendorCost.total,
      grossProfit: totalRevenue - vendorCost.total,
      grossMargin: totalRevenue > 0 ? (totalRevenue - vendorCost.total) / totalRevenue : null,
      totalCost,
      operatingProfit: totalRevenue - totalCost,
      netMargin: totalRevenue > 0 ? (totalRevenue - totalCost) / totalRevenue : null,
      statutory: statutory.total,
    },
    basis: 'cash',
    notes: [
      'Cash basis: revenue is money received, costs are money paid.',
      'Requests still awaiting approval are excluded — they are commitments, not costs incurred.',
      'GST is excluded from costs because input credit is recoverable; GST paid to the government is shown separately.',
      gstRows.length ? null : 'No GST liability recorded yet.',
    ].filter(Boolean),
  };
}

module.exports = { getDashboard, monthRange };
