'use strict';

/* ── state ───────────────────────────────────────────────────────────── */

let data = null;
let options = {
  paymentModes: ['Bank transfer'],
  pendingStatuses: ['Open'],
  gstStatuses: ['Upcoming'],
  outflowCategories: ['Other'],
  currencySymbol: '₹',
  defaultMonths: 6,
};
const state = { months: 6 };
let invoices = { rows: [], byStatus: [], error: null };
const invView = { status: 'ALL', search: '' };

const $ = (id) => document.getElementById(id);
const today = () => new Date().toISOString().slice(0, 10);

/* ── formatting ──────────────────────────────────────────────────────── */

const grouper = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 });

/** Full Indian-grouped currency, e.g. ₹4,17,615 — tables, tooltips, axes. */
function money(n) {
  const num = Number(n) || 0;
  const sign = num < 0 ? '−' : '';
  return `${sign}${options.currencySymbol}${grouper.format(Math.round(Math.abs(num)))}`;
}

const trimZeros = (s) => s.replace(/\.0+$|(\.\d*[1-9])0+$/, '$1');

/** Compact Indian notation for stat tiles and axis ticks: ₹5.81L, ₹1.2Cr. */
function moneyCompact(n) {
  const num = Number(n) || 0;
  const abs = Math.abs(num);
  const sign = num < 0 ? '−' : '';
  let body;
  if (abs >= 1e7) body = `${trimZeros((abs / 1e7).toFixed(2))}Cr`;
  else if (abs >= 1e5) body = `${trimZeros((abs / 1e5).toFixed(2))}L`;
  else if (abs >= 1e3) body = `${trimZeros((abs / 1e3).toFixed(1))}k`;
  else body = grouper.format(Math.round(abs));
  return `${sign}${options.currencySymbol}${body}`;
}

/** Blank instead of ₹0 keeps sparse month grids readable. */
const moneyOrDash = (n) => (Math.round(Number(n) || 0) === 0 ? '—' : money(n));

const negClass = (n) => (Number(n) < 0 ? 'neg' : '');

const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function monthLabel(ym) {
  if (!ym) return '—';
  const [y, m] = ym.split('-').map(Number);
  return `${MONTH_NAMES[m - 1] || '?'} ${y}`;
}

const monthShort = (ym) => (ym ? MONTH_NAMES[Number(ym.split('-')[1]) - 1] || '?' : '—');

function dateLabel(iso) {
  if (!iso) return '—';
  const d = new Date(String(iso).length <= 10 ? `${iso}T00:00:00Z` : iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 10);
  return `${d.getUTCDate()} ${MONTH_NAMES[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** Vendor names arrive from OCR, so treat all rendered values as untrusted. */
function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/* ── toast ───────────────────────────────────────────────────────────── */

let toastTimer = null;
function toast(message, bad = false) {
  const el = $('toast');
  el.textContent = message;
  el.className = bad ? 'show bad' : 'show';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.className = '';
  }, bad ? 6000 : 3000);
}

/* ── api ─────────────────────────────────────────────────────────────── */

async function api(path, opts = {}) {
  const res = await fetch(`/api${path}`, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status === 401 && !path.startsWith('/auth/')) {
    showGate();
    throw new Error('Session expired. Please sign in again.');
  }
  if (res.status === 204) return null;
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(payload.error || `Request failed (${res.status})`);
  return payload;
}

/* ── auth gate ───────────────────────────────────────────────────────── */

function showGate() {
  $('gate').classList.add('show');
  $('app').hidden = true;
  $('loading').hidden = true;
  setTimeout(() => $('gatePassword').focus(), 50);
}

$('pwToggle').addEventListener('click', () => {
  const input = $('gatePassword');
  const showing = input.type === 'text';
  input.type = showing ? 'password' : 'text';
  $('pwToggle').textContent = showing ? 'Show' : 'Hide';
  $('pwToggle').setAttribute('aria-pressed', String(!showing));
  input.focus();
});

$('gateForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('gateError');
  const submit = $('gateSubmit');
  err.classList.remove('show');
  submit.disabled = true;
  submit.textContent = 'Signing in…';
  try {
    await api('/auth/login', { method: 'POST', body: { password: $('gatePassword').value } });
    $('gate').classList.remove('show');
    $('gatePassword').value = '';
    $('loading').hidden = false;
    await boot();
  } catch (e2) {
    err.textContent = e2.message;
    err.classList.add('show');
  } finally {
    submit.disabled = false;
    submit.textContent = 'Sign in';
  }
});

$('logoutBtn').addEventListener('click', async () => {
  await api('/auth/logout', { method: 'POST' }).catch(() => {});
  showGate();
});

/* ── table helper ────────────────────────────────────────────────────── */

/**
 * Renders a table from a column spec. Each column is
 *   { head, get(row), align: 'l'|'r', cls(row), raw: true }
 * `raw: true` means get() already returns escaped HTML.
 */
function renderTable(tableId, columns, rows, { emptyMessage, totalRow } = {}) {
  const table = $(tableId);
  if (!table) return;

  if (!rows.length) {
    table.innerHTML = `<tbody><tr><td class="empty" colspan="${columns.length}">${esc(
      emptyMessage || 'Nothing here yet.'
    )}</td></tr></tbody>`;
    return;
  }

  const head = columns
    .map((c) => `<th class="${c.align === 'l' ? 'l' : 'num'}">${esc(c.head)}</th>`)
    .join('');

  const body = rows
    .map((row) => {
      const cells = columns
        .map((c) => {
          const value = c.get(row);
          const cls = [c.align === 'l' ? 'l' : 'num', c.cls ? c.cls(row) : '', c.wrap ? 'wrap-cell' : '']
            .filter(Boolean)
            .join(' ');
          return `<td class="${cls}">${c.raw ? value : esc(value)}</td>`;
        })
        .join('');
      return `<tr>${cells}</tr>`;
    })
    .join('');

  const total = totalRow
    ? `<tr class="total-row">${columns
        .map((c) => {
          const value = totalRow[c.head];
          const cls = [c.align === 'l' ? 'l' : 'num', totalRow.__cls?.[c.head] || ''].filter(Boolean).join(' ');
          return `<td class="${cls}">${value == null ? '' : c.raw || totalRow.__raw ? value : esc(value)}</td>`;
        })
        .join('')}</tr>`
    : '';

  table.innerHTML = `<thead><tr>${head}</tr></thead><tbody>${body}${total}</tbody>`;
}

const actionButtons = (kind, id, extra = '') =>
  `<div class="row-actions">${extra}
     <button class="btn btn-sm" data-edit="${esc(kind)}" data-id="${esc(id)}">Edit</button>
     <button class="btn btn-sm btn-danger" data-del="${esc(kind)}" data-id="${esc(id)}">Delete</button>
   </div>`;

/* ── forms ───────────────────────────────────────────────────────────── */

const FORMS = {
  inflow: {
    title: 'Cash in',
    hint: 'Client money actually received into the bank.',
    fields: [
      { name: 'client', label: 'Client', type: 'text', required: true },
      { name: 'amount', label: 'Amount', type: 'number', required: true, step: '0.01' },
      { name: 'received_on', label: 'Received on', type: 'date', required: true, default: today },
      { name: 'mode', label: 'Mode', type: 'select', opts: () => options.paymentModes },
      { name: 'project_code', label: 'Project code', type: 'text' },
      { name: 'description', label: 'Description', type: 'text' },
      { name: 'notes', label: 'Notes', type: 'textarea', full: true },
    ],
  },
  pending: {
    title: 'Pending collection',
    hint: 'Invoiced to a client but not yet received.',
    fields: [
      { name: 'client', label: 'Client', type: 'text', required: true },
      { name: 'amount', label: 'Amount', type: 'number', required: true, step: '0.01' },
      { name: 'invoiced_on', label: 'Invoiced on', type: 'date' },
      { name: 'expected_on', label: 'Expected on', type: 'date' },
      { name: 'status', label: 'Status', type: 'select', opts: () => options.pendingStatuses },
      { name: 'project_code', label: 'Project code', type: 'text' },
      { name: 'description', label: 'Description', type: 'text' },
      { name: 'notes', label: 'Notes', type: 'textarea', full: true },
    ],
  },
  outflow: {
    title: 'Other cash out',
    hint: 'Payments made outside the invoice approval pipeline.',
    fields: [
      { name: 'category', label: 'Category', type: 'select', opts: () => options.outflowCategories },
      { name: 'amount', label: 'Amount', type: 'number', required: true, step: '0.01' },
      { name: 'paid_on', label: 'Paid on', type: 'date', required: true, default: today },
      { name: 'description', label: 'Description', type: 'text' },
      { name: 'notes', label: 'Notes', type: 'textarea', full: true },
    ],
  },
  gst: {
    title: 'GST liability',
    hint: 'Output GST owed for a return period (GSTR-3B).',
    fields: [
      { name: 'period', label: 'Period (YYYY-MM)', type: 'month', required: true },
      { name: 'amount', label: 'Amount', type: 'number', required: true, step: '0.01' },
      { name: 'due_on', label: 'Due on', type: 'date' },
      { name: 'status', label: 'Status', type: 'select', opts: () => options.gstStatuses },
      { name: 'notes', label: 'Notes', type: 'textarea', full: true },
    ],
  },
  milestones: {
    title: 'Project milestone',
    hint: 'Plan the dates, then fill in the actuals as they happen — delays are computed for you.',
    fields: [
      { name: 'project_name', label: 'Project', type: 'text', required: true },
      { name: 'project_code', label: 'Project code', type: 'text' },
      { name: 'client', label: 'Client', type: 'text' },
      { name: 'value', label: 'Value', type: 'number', step: '0.01' },
      { name: 'target_completion', label: 'Target completion', type: 'date' },
      { name: 'projected_invoice', label: 'Projected invoice date', type: 'date' },
      { name: 'expected_collection', label: 'Expected collection', type: 'date' },
      { name: 'status', label: 'Status', type: 'select', opts: () => options.milestoneStatuses },
      { name: 'actual_invoice', label: 'Actual invoice date', type: 'date' },
      { name: 'actual_collection', label: 'Actual collection date', type: 'date' },
      { name: 'notes', label: 'Notes', type: 'textarea', full: true },
    ],
  },
  compliance: {
    title: 'Compliance deadline',
    hint: 'A statutory or regulatory due date — TDS, PF/ESI, ROC, licence renewal, audit.',
    fields: [
      { name: 'title', label: 'What is due', type: 'text', required: true },
      { name: 'category', label: 'Category', type: 'select', opts: () => options.complianceCategories },
      { name: 'due_on', label: 'Due on', type: 'date', required: true, default: today },
      { name: 'amount', label: 'Amount (if any)', type: 'number', step: '0.01' },
      { name: 'status', label: 'Status', type: 'select', opts: () => options.complianceStatuses },
      { name: 'recurrence', label: 'Repeats', type: 'select', opts: () => options.recurrences },
      { name: 'notes', label: 'Notes', type: 'textarea', full: true },
    ],
  },
};

let editing = { kind: null, id: null };

function openForm(kind, row = null) {
  const spec = FORMS[kind];
  if (!spec) return;
  editing = { kind, id: row?.id || null };

  $('dialogTitle').textContent = `${row ? 'Edit' : 'Add'} ${spec.title.toLowerCase()}`;
  $('dialogHint').textContent = spec.hint;

  $('dialogBody').innerHTML =
    `<div class="form-error" id="formError" role="alert"></div>` +
    spec.fields
      .map((f) => {
        const value = row?.[f.name] ?? (typeof f.default === 'function' ? f.default() : f.default ?? '');
        const req = f.required ? 'required' : '';
        let control;
        if (f.type === 'select') {
          control = `<select name="${f.name}" id="ff-${f.name}" ${req}>${f
            .opts()
            .map((o) => `<option value="${esc(o)}"${o === value ? ' selected' : ''}>${esc(o)}</option>`)
            .join('')}</select>`;
        } else if (f.type === 'textarea') {
          control = `<textarea name="${f.name}" id="ff-${f.name}" rows="2">${esc(value)}</textarea>`;
        } else {
          const step = f.step ? `step="${f.step}"` : '';
          control = `<input type="${f.type}" name="${f.name}" id="ff-${f.name}" value="${esc(value)}" ${step} ${req}>`;
        }
        return `<div class="${f.full ? 'full' : ''}">
                  <label for="ff-${f.name}">${esc(f.label)}${f.required ? ' *' : ''}</label>${control}
                </div>`;
      })
      .join('');

  $('formDialog').showModal();
}

$('dialogCancel').addEventListener('click', () => $('formDialog').close());

$('entryForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const spec = FORMS[editing.kind];
  if (!spec) return;

  const body = {};
  for (const field of spec.fields) {
    const el = $('entryForm').elements[field.name];
    if (el) body[field.name] = el.value;
  }

  const err = $('formError');
  const save = $('dialogSave');
  save.disabled = true;
  try {
    if (editing.id) {
      await api(`/${editing.kind}/${encodeURIComponent(editing.id)}`, { method: 'PUT', body });
      toast('Entry updated.');
    } else {
      await api(`/${editing.kind}`, { method: 'POST', body });
      toast('Entry added.');
    }
    $('formDialog').close();
    await load();
  } catch (e2) {
    err.textContent = e2.message;
    err.classList.add('show');
  } finally {
    save.disabled = false;
  }
});

/* delegated row actions */
document.addEventListener('click', async (e) => {
  const addBtn = e.target.closest('[data-add]');
  if (addBtn) return openForm(addBtn.dataset.add);

  const editBtn = e.target.closest('[data-edit]');
  if (editBtn) {
    const { edit: kind, id } = editBtn.dataset;
    const row = findRow(kind, id);
    if (row) openForm(kind, row);
    return;
  }

  const delBtn = e.target.closest('[data-del]');
  if (delBtn) {
    const { del: kind, id } = delBtn.dataset;
    const row = findRow(kind, id);
    const what = row ? `${row.client || row.category || row.period} · ${money(row.amount)}` : id;
    if (!confirm(`Delete this entry?\n\n${what}\n\nThis cannot be undone.`)) return;
    try {
      await api(`/${kind}/${encodeURIComponent(id)}`, { method: 'DELETE' });
      toast('Entry deleted.');
      await load();
    } catch (e2) {
      toast(e2.message, true);
    }
    return;
  }

  const settleBtn = e.target.closest('[data-settle]');
  if (settleBtn) {
    const id = settleBtn.dataset.settle;
    const row = findRow('pending', id);
    const when = prompt(
      `Mark as received — this books a cash-in entry of ${money(row?.amount)} from ${row?.client}.\n\nDate received (YYYY-MM-DD):`,
      today()
    );
    if (!when) return;
    try {
      await api(`/pending/${encodeURIComponent(id)}/settle`, { method: 'POST', body: { received_on: when } });
      toast('Collection received and booked as cash in.');
      await load();
    } catch (e2) {
      toast(e2.message, true);
    }
  }
});

function findRow(kind, id) {
  const source = {
    inflow: data?.inflow.rows,
    pending: data?.pending.rows,
    outflow: data?.outflow.other.rows,
    gst: data?.gst.liability.rows,
    milestones: data?.milestones.rows,
    compliance: data?.compliance.rows,
  }[kind];
  return source?.find((r) => r.id === id) || null;
}

/* ══════════════════════════════════════════════════════════════════════
   CHART — hand-rolled SVG, no library.
   Two plot regions share one x-scale: closing-balance line+area on top,
   cash in vs cash out grouped columns below. One axis per plot — never a
   dual-axis chart. Crosshair + single tooltip listing every series at the
   hovered month; every month band is keyboard-focusable; the Monthly
   summary table below is the accessible table view of the same data.
   ══════════════════════════════════════════════════════════════════════ */

const NS = 'http://www.w3.org/2000/svg';

function svgEl(tag, attrs = {}, cls) {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null) el.setAttribute(k, v);
  if (cls) el.setAttribute('class', cls);
  return el;
}

function niceNum(x, round) {
  if (x <= 0) return 1;
  const exp = Math.floor(Math.log10(x));
  const f = x / 10 ** exp;
  let nf;
  if (round) nf = f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10;
  else nf = f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10;
  return nf * 10 ** exp;
}

/** Clean rounded ticks (1/2/5 steps) covering [lo, hi]. */
function niceScale(lo, hi, tickCount = 4) {
  if (lo === hi) hi = lo + 1;
  const step = niceNum(niceNum(hi - lo, false) / Math.max(1, tickCount - 1), true);
  const gLo = Math.floor(lo / step) * step;
  const gHi = Math.ceil(hi / step) * step;
  const ticks = [];
  for (let v = gLo; v <= gHi + step / 2; v += step) ticks.push(Math.round(v * 100) / 100);
  return { lo: gLo, hi: gHi, ticks };
}

/** Column with a 4px rounded data-end and a square baseline. */
function barPath(x, yTop, w, h, r = 4) {
  if (h <= 0.5) return null;
  const rr = Math.min(r, h, w / 2);
  const yB = yTop + h;
  return `M${x},${yB} L${x},${yTop + rr} Q${x},${yTop} ${x + rr},${yTop} L${x + w - rr},${yTop} Q${x + w},${yTop} ${x + w},${yTop + rr} L${x + w},${yB} Z`;
}

const chart = { lastWidth: 0, tip: null, cross: null, geom: null };

function fillTip(tip, title, rows) {
  tip.replaceChildren();
  const h = document.createElement('div');
  h.className = 'tip-title';
  h.textContent = title;
  tip.appendChild(h);
  for (const r of rows) {
    const row = document.createElement('div');
    row.className = 'tip-row';
    const key = document.createElement('span');
    key.className = r.line ? 'tip-key-line' : 'tip-key-rect';
    key.style.background = r.color || 'transparent';
    const label = document.createElement('span');
    label.className = 'tip-label';
    label.textContent = r.label;
    const value = document.createElement('span');
    value.className = 'tip-value';
    value.textContent = r.value;
    row.append(key, label, value);
    tip.appendChild(row);
  }
}

function renderCashflowChart(d) {
  const mount = $('chartMount');
  mount.replaceChildren();
  chart.geom = null;

  const led = d.ledger;
  const hasActivity =
    led.some((r) => r.cashIn !== 0 || r.cashOut !== 0 || r.closing !== 0) ||
    (Number(d.summary.openingBalance) || 0) !== 0;

  $('chartLegend').style.visibility = hasActivity ? 'visible' : 'hidden';

  if (!led.length || !hasActivity) {
    const empty = document.createElement('div');
    empty.className = 'chart-empty';
    empty.innerHTML = `<div><div class="big">📈</div>No cash activity in this period yet.<br>
      The chart fills in as you record cash in, or as the invoice project disburses payments.</div>`;
    mount.appendChild(empty);
    return;
  }

  const W = Math.max(340, mount.clientWidth || 900);
  chart.lastWidth = W;

  // geometry — the container height includes the x-axis band
  const PAD = { l: 68, r: 20 };
  const topPad = 30;
  const balH = 168;
  const gap = 48;
  const flowH = 148;
  const axisH = 32;
  const H = topPad + balH + gap + flowH + axisH;
  const flowTop = topPad + balH + gap;
  const innerW = W - PAD.l - PAD.r;
  const n = led.length;
  const band = innerW / n;
  const cx = (i) => PAD.l + band * (i + 0.5);

  const svg = svgEl('svg', {
    viewBox: `0 0 ${W} ${H}`,
    width: '100%',
    height: H,
    role: 'img',
    'aria-label':
      'Cashflow chart: monthly closing balance, and cash in versus cash out. The monthly summary table below carries the same data.',
  });

  // ── scales ──
  const closings = led.map((r) => r.closing);
  const bScale = niceScale(Math.min(0, ...closings), Math.max(0, ...closings), 4);
  const yB = (v) => topPad + balH - ((v - bScale.lo) / (bScale.hi - bScale.lo)) * balH;

  const flowMax = Math.max(1, ...led.map((r) => Math.max(r.cashIn, r.cashOut)));
  const fScale = niceScale(0, flowMax, 4);
  const yF = (v) => flowTop + flowH - ((v - fScale.lo) / (fScale.hi - fScale.lo)) * flowH;

  // ── grid + axis ticks (hairline, solid, recessive) ──
  for (const t of bScale.ticks) {
    const y = yB(t);
    svg.appendChild(svgEl('line', { x1: PAD.l, x2: W - PAD.r, y1: y, y2: y }, t === 0 ? 'c-zero' : 'c-grid'));
    const txt = svgEl('text', { x: PAD.l - 9, y: y + 3.5, 'text-anchor': 'end' }, 'c-axis-tick');
    txt.textContent = moneyCompact(t);
    svg.appendChild(txt);
  }
  for (const t of fScale.ticks) {
    const y = yF(t);
    svg.appendChild(svgEl('line', { x1: PAD.l, x2: W - PAD.r, y1: y, y2: y }, t === 0 ? 'c-zero' : 'c-grid'));
    const txt = svgEl('text', { x: PAD.l - 9, y: y + 3.5, 'text-anchor': 'end' }, 'c-axis-tick');
    txt.textContent = moneyCompact(t);
    svg.appendChild(txt);
  }

  // region titles
  const t1 = svgEl('text', { x: PAD.l, y: topPad - 13 }, 'c-region-title');
  t1.textContent = 'Closing balance';
  svg.appendChild(t1);
  const t2 = svgEl('text', { x: PAD.l, y: flowTop - 13 }, 'c-region-title');
  t2.textContent = 'Cash in vs cash out';
  svg.appendChild(t2);

  // ── balance region: area wash + 2px line + ringed end marker ──
  if (n > 1) {
    const pts = led.map((r, i) => `${cx(i).toFixed(1)},${yB(r.closing).toFixed(1)}`);
    const zeroY = yB(Math.max(bScale.lo, Math.min(bScale.hi, 0)));
    svg.appendChild(
      svgEl('path', {
        d: `M${cx(0).toFixed(1)},${zeroY.toFixed(1)} L${pts.join(' L')} L${cx(n - 1).toFixed(1)},${zeroY.toFixed(1)} Z`,
      }, 'c-area')
    );
    svg.appendChild(svgEl('path', { d: `M${pts.join(' L')}` }, 'c-line'));
  }
  const lastI = n - 1;
  const lastY = yB(led[lastI].closing);
  svg.appendChild(svgEl('circle', { cx: cx(lastI), cy: lastY, r: 6.5 }, 'c-ring'));
  svg.appendChild(svgEl('circle', { cx: cx(lastI), cy: lastY, r: 4.5 }, 'c-dot'));

  // direct label on the endpoint only — selective, never every point
  const endLabel = svgEl('text', {
    x: Math.min(cx(lastI), W - PAD.r),
    y: Math.max(topPad + 10, lastY - 12),
    'text-anchor': 'end',
  }, 'c-end-label');
  endLabel.textContent = moneyCompact(led[lastI].closing);
  svg.appendChild(endLabel);

  // ── flow region: grouped columns, ≤24px, 2px surface gap in the pair ──
  const barW = Math.min(24, Math.max(5, band * 0.28));
  const fZero = yF(0);
  for (let i = 0; i < n; i++) {
    const inH = fZero - yF(led[i].cashIn);
    const outH = fZero - yF(led[i].cashOut);
    const dIn = barPath(cx(i) - barW - 1, yF(led[i].cashIn), barW, inH);
    const dOut = barPath(cx(i) + 1, yF(led[i].cashOut), barW, outH);
    if (dIn) svg.appendChild(svgEl('path', { d: dIn }, 'c-bar-in'));
    if (dOut) svg.appendChild(svgEl('path', { d: dOut }, 'c-bar-out'));
  }

  // ── shared x-axis labels ──
  const every = Math.max(1, Math.ceil(46 / band));
  led.forEach((r, i) => {
    if (i % every !== 0 && i !== n - 1) return;
    const txt = svgEl('text', { x: cx(i), y: H - 10, 'text-anchor': 'middle' }, 'c-x-tick');
    txt.textContent = n > 12 ? monthShort(r.month) : monthLabel(r.month);
    svg.appendChild(txt);
  });

  // ── crosshair + hover/focus layer ──
  const cross = svgEl('line', {
    y1: topPad - 16,
    y2: flowTop + flowH,
    x1: 0,
    x2: 0,
    visibility: 'hidden',
  }, 'c-cross');
  svg.appendChild(cross);

  const tip = document.createElement('div');
  tip.className = 'chart-tip';
  mount.appendChild(tip);

  const showMonth = (i) => {
    const r = led[i];
    const x = cx(i);
    cross.setAttribute('x1', x);
    cross.setAttribute('x2', x);
    cross.setAttribute('visibility', 'visible');
    const css = getComputedStyle(document.body);
    fillTip(tip, monthLabel(r.month), [
      { label: 'Closing balance', value: money(r.closing), color: css.getPropertyValue('--series-in'), line: true },
      { label: 'Cash in', value: money(r.cashIn), color: css.getPropertyValue('--series-in') },
      { label: 'Cash out', value: money(r.cashOut), color: css.getPropertyValue('--series-out') },
      { label: 'Net', value: money(r.net) },
    ]);
    tip.classList.add('show');
    const tw = tip.offsetWidth || 180;
    const left = x + 14 + tw > W ? x - tw - 14 : x + 14;
    tip.style.left = `${Math.max(4, left)}px`;
    tip.style.top = `${topPad + 2}px`;
  };
  const hide = () => {
    cross.setAttribute('visibility', 'hidden');
    tip.classList.remove('show');
  };

  // hit bands — one per month, wider than any mark, keyboard-focusable
  for (let i = 0; i < n; i++) {
    const r = led[i];
    const band$ = svgEl('rect', {
      x: PAD.l + band * i,
      y: topPad - 16,
      width: band,
      height: flowTop + flowH - (topPad - 16),
      fill: 'transparent',
      tabindex: 0,
      role: 'img',
      'aria-label': `${monthLabel(r.month)}: cash in ${money(r.cashIn)}, cash out ${money(r.cashOut)}, net ${money(r.net)}, closing balance ${money(r.closing)}`,
    }, 'focus-band');
    band$.addEventListener('pointerenter', () => showMonth(i));
    band$.addEventListener('focus', () => showMonth(i));
    band$.addEventListener('blur', hide);
    svg.appendChild(band$);
  }
  svg.addEventListener('pointerleave', hide);

  mount.appendChild(svg);
}

/* rebuild on container resize (theme changes are pure CSS, no rebuild) */
const chartResizer = new ResizeObserver(() => {
  const mount = $('chartMount');
  if (!data || !mount) return;
  const w = mount.clientWidth;
  if (Math.abs(w - chart.lastWidth) > 8) {
    requestAnimationFrame(() => renderCashflowChart(data));
  }
});

/* ── KPI stat tiles: value + delta + sparkline ───────────────────────── */

function sparklineSVG(values) {
  const vals = values.map((v) => Number(v) || 0);
  if (vals.length < 2 || !vals.some((v) => v !== 0)) return '';
  const W = 110, H = 30, px = 5, py = 5;
  const lo = Math.min(...vals, 0);
  const hi = Math.max(...vals, 0);
  const span = hi - lo || 1;
  const x = (i) => px + ((W - 2 * px) * i) / (vals.length - 1);
  const y = (v) => H - py - (H - 2 * py) * ((v - lo) / span);
  const pts = vals.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const lx = x(vals.length - 1).toFixed(1);
  const ly = y(vals[vals.length - 1]).toFixed(1);
  return `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" aria-hidden="true">
    <polyline class="sp-line" points="${pts}"/>
    <circle class="sp-ring" cx="${lx}" cy="${ly}" r="4.4"/>
    <circle class="sp-dot" cx="${lx}" cy="${ly}" r="2.8"/>
  </svg>`;
}

function deltaHTML(cur, prev, upIsGood, vsLabel) {
  if (prev == null) return '';
  const diff = cur - prev;
  if (cur === 0 && prev === 0) return '';
  if (Math.round(Math.abs(diff)) === 0) {
    return `<div class="delta delta-flat">— flat <span class="vs">vs ${esc(vsLabel)}</span></div>`;
  }
  const good = diff > 0 === upIsGood;
  const arrow = diff > 0 ? '▲' : '▼';
  return `<div class="delta ${good ? 'delta-up' : 'delta-down'}">${arrow} ${moneyCompact(Math.abs(diff))}
    <span class="vs">vs ${esc(vsLabel)}</span></div>`;
}

function renderCards(d) {
  const s = d.summary;
  const led = d.ledger;
  const last = led[led.length - 1];
  const prev = led.length > 1 ? led[led.length - 2] : null;
  const vs = prev ? monthShort(prev.month) : '';
  const series = (k) => led.map((r) => r[k]);
  const period = `${monthLabel(d.range.from)} – ${monthLabel(d.range.to)}`;

  const tiles = [
    {
      label: 'Cash in', badge: 'manual',
      value: s.totalIn,
      delta: prev ? deltaHTML(last.cashIn, prev.cashIn, true, vs) : '',
      spark: sparklineSVG(series('cashIn')),
      foot: period,
    },
    {
      label: 'Cash out', badge: 'live',
      value: s.totalOut,
      delta: prev ? deltaHTML(last.cashOut, prev.cashOut, false, vs) : '',
      spark: sparklineSVG(series('cashOut')),
      foot: `${moneyCompact(d.outflow.invoiceProject.total)} via invoices · ${moneyCompact(d.outflow.other.total)} other`,
    },
    {
      label: 'Net cashflow',
      value: s.netCashflow,
      delta: prev ? deltaHTML(last.net, prev.net, true, vs) : '',
      spark: sparklineSVG(series('net')),
      foot: period,
    },
    {
      label: 'Closing balance',
      value: s.closingBalance,
      delta: prev ? deltaHTML(last.closing, prev.closing, true, vs) : '',
      spark: sparklineSVG(series('closing')),
      foot:
        s.runway != null && s.runway > 0 && s.runway < 120
          ? `Opened at ${moneyCompact(s.openingBalance)} · ~${s.runway.toFixed(1)} mo runway`
          : `Opened at ${moneyCompact(s.openingBalance)}`,
    },
    {
      label: 'Payables outstanding', badge: 'live',
      value: s.payablesOutstanding,
      foot: `${d.outflow.payables.count} request${d.outflow.payables.count === 1 ? '' : 's'} awaiting payment`,
    },
    {
      label: 'Receivables outstanding', badge: 'manual',
      value: s.receivablesOutstanding,
      foot:
        s.overdueReceivables > 0
          ? `⚠ ${moneyCompact(s.overdueReceivables)} overdue`
          : `${d.pending.openCount} open item${d.pending.openCount === 1 ? '' : 's'}`,
      footClass: s.overdueReceivables > 0 ? 'neg' : '',
    },
  ];

  $('cards').innerHTML = tiles
    .map(
      (t) => `<div class="card">
        <div class="label"><span>${esc(t.label)}</span>${
        t.badge
          ? `<span class="badge badge-${t.badge}"><span class="dot"></span>${t.badge === 'live' ? 'Live' : 'Manual'}</span>`
          : ''
      }</div>
        <div class="value" title="${esc(money(t.value))}">${esc(moneyCompact(t.value))}</div>
        ${t.delta || ''}
        ${t.spark ? `<div class="spark">${t.spark}</div>` : ''}
        <div class="foot ${t.footClass || ''}">${esc(t.foot)}</div>
      </div>`
    )
    .join('');
}

/* ── payables ageing — ordinal ramp, one hue light→dark ──────────────── */

const AGE_SLOT = { '0–7 days': 1, '8–15 days': 2, '16–30 days': 3, '31–60 days': 4, '60+ days': 5 };

function renderAgingViz(p) {
  const host = $('agingViz');
  if (!p.aging.length || p.total <= 0) {
    host.innerHTML = '';
    return;
  }
  const segs = p.aging
    .map((b) => {
      const slot = AGE_SLOT[b.label] || 3;
      const pct = Math.max(1.5, (b.total / p.total) * 100);
      const label = `${b.label}: ${b.count} request${b.count === 1 ? '' : 's'}, ${money(b.total)}`;
      return `<div class="aging-seg" style="width:${pct.toFixed(2)}%;background:var(--ord-${slot})"
                tabindex="0" role="img" title="${esc(label)}" aria-label="${esc(label)}"></div>`;
    })
    .join('');
  const legend = p.aging
    .map((b) => {
      const slot = AGE_SLOT[b.label] || 3;
      return `<span class="key"><span class="key-rect" style="background:var(--ord-${slot})"></span>
        ${esc(b.label)} · <b>${esc(moneyCompact(b.total))}</b>&nbsp;(${b.count})</span>`;
    })
    .join('');
  host.innerHTML = `
    <div class="aging-bar" role="group" aria-label="Payables by waiting time — share of amount outstanding">${segs}</div>
    <div class="aging-legend">${legend}</div>`;
}

/* ── renderers ───────────────────────────────────────────────────────── */

function renderConnection(d) {
  const schema = d.connection.invoiceSchema || {};
  const ok = !schema.missing?.length && !schema.error;
  $('connStrip').innerHTML = `
    <span class="pill ${ok ? 'pill-ok' : 'pill-bad'}">${ok ? '✓ Invoice project connected' : '⚠ Invoice data unavailable'}</span>
    <span>Reading <code>${esc(d.connection.invoice)}</code></span>
    <span>Manual entries in <code>${esc(d.connection.schema)}</code></span>
    ${d.connection.separateReadOnlyRole
      ? '<span class="pill pill-info">read-only role</span>'
      : '<span class="pill pill-mute">shared role</span>'}`;
  $('refreshedAt').textContent = `Refreshed ${new Date(d.generatedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
}

function renderBanners(d) {
  const out = [];
  const schema = d.connection.invoiceSchema || {};
  const banner = (cls, ico, html) =>
    `<div class="banner banner-${cls}" role="${cls === 'bad' ? 'alert' : 'status'}"><span class="ico">${ico}</span><span>${html}</span></div>`;

  if (schema.error) {
    out.push(banner('bad', '⚠', `Could not read the invoice project's database: ${esc(schema.error)} — outflow figures are empty.`));
  } else if (schema.missing?.length) {
    out.push(banner('bad', '⚠', `These invoice tables are missing from the database: <strong>${esc(
      schema.missing.join(', ')
    )}</strong>. Check that DATABASE_URL points at the invoice project's database.`));
  }

  const { variance, closingBalance, actualBankBalance } = d.summary;
  if (actualBankBalance) {
    out.push(
      Math.abs(variance) < 1
        ? banner('ok', '✓', `Modeled closing balance (${money(closingBalance)}) ties out to your actual bank balance.`)
        : banner('warn', '⚠', `Modeled closing balance (${money(closingBalance)}) is ${money(Math.abs(variance))} ${
            variance > 0 ? 'higher' : 'lower'
          } than your actual bank balance (${money(actualBankBalance)}). Likely causes: an opening balance that needs correcting, cash in not yet entered, or payments made outside the pipeline.`)
    );
  } else {
    out.push(banner('warn', '⚠', 'Enter your actual bank balance under Bank position to reconcile these figures against reality.'));
  }

  // proactive compliance reminders — overdue first, then due within 14 days
  const cmp = d.compliance;
  const gstDue = (cmp.gstDue || []).filter((g) => g.overdue);
  if (cmp.overdue.length || gstDue.length) {
    const items = [
      ...cmp.overdue.map((c) => `${c.title} (${Math.abs(c.daysUntil)}d overdue)`),
      ...gstDue.map((g) => `GST ${g.period} (overdue)`),
    ];
    out.unshift(banner('bad', '⚠', `<strong>Overdue compliance:</strong> ${esc(items.join(' · '))}`));
  }
  if (cmp.dueSoon.length) {
    const items = cmp.dueSoon.map((c) => `${c.title} in ${c.daysUntil}d`);
    out.push(banner('warn', '🗓', `<strong>Due within 14 days:</strong> ${esc(items.join(' · '))}`));
  }

  // collection reminders from milestone plans
  const mAwait = d.milestones.rows.filter((m) => m.collectionOverdueDays != null);
  if (mAwait.length) {
    const items = mAwait.map((m) => `${m.project_name} (${m.collectionOverdueDays}d past expected)`);
    out.push(banner('warn', '⏱', `<strong>Collections past expected date:</strong> ${esc(items.join(' · '))}`));
  }

  for (const w of d.warnings || []) out.push(banner('warn', '⚠', esc(w)));
  $('banners').innerHTML = out.join('');
}

function renderLedger(d) {
  const totals = d.ledger.reduce(
    (a, r) => ({
      cashIn: a.cashIn + r.cashIn,
      invoiceOut: a.invoiceOut + r.invoiceOut,
      otherOut: a.otherOut + r.otherOut,
      cashOut: a.cashOut + r.cashOut,
      net: a.net + r.net,
    }),
    { cashIn: 0, invoiceOut: 0, otherOut: 0, cashOut: 0, net: 0 }
  );

  renderTable(
    'ledgerTable',
    [
      { head: 'Month', align: 'l', get: (r) => monthLabel(r.month) },
      { head: 'Cash in', get: (r) => moneyOrDash(r.cashIn) },
      { head: 'Out via invoices', get: (r) => moneyOrDash(r.invoiceOut) },
      { head: 'Other out', get: (r) => moneyOrDash(r.otherOut) },
      { head: 'Total out', get: (r) => moneyOrDash(r.cashOut) },
      { head: 'Net', get: (r) => moneyOrDash(r.net), cls: (r) => negClass(r.net) },
      { head: 'Closing balance', get: (r) => money(r.closing), cls: (r) => negClass(r.closing) },
    ],
    d.ledger,
    {
      totalRow: {
        Month: 'Total',
        'Cash in': moneyOrDash(totals.cashIn),
        'Out via invoices': moneyOrDash(totals.invoiceOut),
        'Other out': moneyOrDash(totals.otherOut),
        'Total out': moneyOrDash(totals.cashOut),
        Net: moneyOrDash(totals.net),
        'Closing balance': money(d.summary.closingBalance),
        __cls: { Net: negClass(totals.net), 'Closing balance': negClass(d.summary.closingBalance) },
      },
    }
  );
}

function renderInflow(d) {
  renderTable(
    'inflowTable',
    [
      { head: 'Received', align: 'l', get: (r) => dateLabel(r.received_on) },
      { head: 'Client', align: 'l', get: (r) => r.client },
      { head: 'Description', align: 'l', wrap: true, get: (r) => r.description || '—' },
      { head: 'Mode', align: 'l', get: (r) => r.mode || '—' },
      { head: 'Project', align: 'l', get: (r) => r.project_code || '—' },
      { head: 'Amount', get: (r) => money(r.amount) },
      { head: '', raw: true, get: (r) => actionButtons('inflow', r.id) },
    ],
    d.inflow.rows,
    {
      emptyMessage: 'No cash-in entries yet. Use "Add cash in" to record client payments received.',
      totalRow: { Received: 'Total received', Amount: money(d.inflow.total) },
    }
  );
}

function renderPending(d) {
  renderTable(
    'pendingTable',
    [
      { head: 'Client', align: 'l', get: (r) => r.client },
      { head: 'Description', align: 'l', wrap: true, get: (r) => r.description || '—' },
      { head: 'Invoiced', align: 'l', get: (r) => dateLabel(r.invoiced_on) },
      { head: 'Expected', align: 'l', get: (r) => dateLabel(r.expected_on) },
      { head: 'Amount', get: (r) => money(r.amount) },
      {
        head: 'Status',
        align: 'l',
        raw: true,
        get: (r) => {
          if (r.status === 'Received') return '<span class="pill pill-ok">✓ Received</span>';
          if (r.status === 'Written off') return '<span class="pill pill-mute">— Written off</span>';
          return r.overdue
            ? '<span class="pill pill-bad">⚠ Overdue</span>'
            : '<span class="pill pill-warn">○ Open</span>';
        },
      },
      {
        head: '',
        raw: true,
        get: (r) =>
          actionButtons(
            'pending',
            r.id,
            r.status === 'Open'
              ? `<button class="btn btn-sm btn-primary" data-settle="${esc(r.id)}">Mark received</button>`
              : ''
          ),
      },
    ],
    d.pending.rows,
    {
      emptyMessage: 'Nothing outstanding. Add the invoices clients have not paid yet.',
      totalRow: { Client: 'Total open', Amount: money(d.pending.total) },
    }
  );
}

function renderOutflow(d) {
  const months = d.range.months;
  const cats = d.outflow.invoiceProject.byCategory;

  renderTable(
    'outflowTable',
    [
      { head: 'Category', align: 'l', get: (r) => r.category },
      ...months.map((m) => ({ head: monthLabel(m), get: (r) => moneyOrDash(r.byMonth[m]) })),
      { head: 'Total', get: (r) => money(r.total) },
    ],
    cats,
    {
      emptyMessage:
        'No disbursed payments in this period. Requests only appear here once Finance marks them Disbursed.',
      totalRow: {
        Category: 'Total disbursed',
        ...Object.fromEntries(months.map((m) => [monthLabel(m), moneyOrDash(d.outflow.invoiceProject.byMonth[m])])),
        Total: money(d.outflow.invoiceProject.total),
      },
    }
  );

  renderTable(
    'outflowRowsTable',
    [
      { head: 'Paid on', align: 'l', get: (r) => dateLabel(r.paidAt) },
      { head: 'Payee', align: 'l', get: (r) => r.payee },
      { head: 'Category', align: 'l', get: (r) => r.category },
      { head: 'Project', align: 'l', get: (r) => r.project.label },
      { head: 'Purpose', align: 'l', wrap: true, get: (r) => r.purpose.slice(0, 90) },
      { head: 'GST', get: (r) => moneyOrDash(r.gst.amount) },
      { head: 'Amount', get: (r) => money(r.amount) },
      { head: 'Request', align: 'l', get: (r) => r.id },
    ],
    d.outflow.invoiceProject.rows,
    { emptyMessage: 'No disbursed transactions in this period.' }
  );
}

function renderPayables(d) {
  const p = d.outflow.payables;

  renderAgingViz(p);

  renderTable(
    'payStageTable',
    [
      { head: 'Approval stage', align: 'l', get: (r) => r.label },
      { head: 'Requests', get: (r) => r.count },
      { head: 'Amount', get: (r) => money(r.total) },
    ],
    p.byStage,
    {
      emptyMessage: 'Nothing in the pipeline — every request has been paid or rejected.',
      totalRow: { 'Approval stage': 'Total committed', Requests: p.count, Amount: money(p.total) },
    }
  );

  renderTable(
    'payAgingTable',
    [
      { head: 'Waiting', align: 'l', get: (r) => r.label },
      { head: 'Requests', get: (r) => r.count },
      { head: 'Amount', get: (r) => money(r.total) },
    ],
    p.aging,
    { emptyMessage: 'No ageing to report.' }
  );

  renderTable(
    'payRowsTable',
    [
      { head: 'Raised', align: 'l', get: (r) => dateLabel(r.raisedAt) },
      { head: 'Waiting', get: (r) => (r.ageDays == null ? '—' : `${r.ageDays}d`), cls: (r) => (r.ageDays > 30 ? 'neg' : '') },
      { head: 'Stage', align: 'l', get: (r) => r.stage },
      { head: 'Payee', align: 'l', get: (r) => r.payee },
      { head: 'Category', align: 'l', get: (r) => r.category },
      { head: 'Project', align: 'l', get: (r) => r.project.label },
      { head: 'Amount', get: (r) => money(r.amount) },
      { head: 'Request', align: 'l', get: (r) => r.id },
    ],
    p.rows,
    { emptyMessage: 'Nothing awaiting payment.' }
  );
}

/* ── profit & loss ───────────────────────────────────────────────────── */

const pct = (v) => (v == null ? '—' : `${(v * 100).toFixed(1)}%`);

function renderPnl(d) {
  const p = d.pnl;
  const t = p.totals;

  $('pnlCards').innerHTML = [
    { label: 'Revenue', value: t.revenue },
    { label: 'Gross profit', value: t.grossProfit, foot: `${pct(t.grossMargin)} margin`, signed: true },
    { label: 'Total costs', value: t.totalCost },
    { label: 'Operating profit', value: t.operatingProfit, foot: `${pct(t.netMargin)} net margin`, signed: true },
  ]
    .map(
      (c) => `<div class="card">
        <div class="label"><span>${esc(c.label)}</span></div>
        <div class="value ${c.signed ? (c.value < 0 ? 'neg' : c.value > 0 ? 'pos' : '') : ''}"
             title="${esc(money(c.value))}">${esc(moneyCompact(c.value))}</div>
        ${c.foot ? `<div class="foot">${esc(c.foot)}</div>` : ''}
      </div>`
    )
    .join('');

  // one row per P&L line, one column per month — the table IS the statement
  const months = d.range.months;
  const rows = [
    ...p.lines.map((l) => ({ ...l, isLine: true })),
    { label: 'Gross profit', derived: 'grossProfit', emphasis: true },
    { label: 'Operating profit', derived: 'operatingProfit', emphasis: true },
    { label: 'Net margin', derived: 'netMargin', isPct: true },
    { label: p.statutory.label, byMonth: p.statutory.byMonth, total: p.statutory.total, muted: true },
  ];

  const cell = (row, m) => {
    if (row.isPct) {
      const mm = p.byMonth.find((x) => x.month === m);
      return pct(mm ? mm.netMargin : null);
    }
    if (row.derived) {
      const mm = p.byMonth.find((x) => x.month === m);
      return moneyOrDash(mm ? mm[row.derived] : 0);
    }
    return moneyOrDash(row.byMonth?.[m]);
  };
  const totalCell = (row) => {
    if (row.isPct) return pct(t.netMargin);
    if (row.derived) return moneyOrDash(t[row.derived]);
    return moneyOrDash(row.total);
  };
  const rowCls = (row) => {
    if (row.isPct || row.derived) {
      const v = row.isPct ? t.netMargin : t[row.derived];
      return v != null && v < 0 ? 'neg' : v > 0 ? 'pos' : '';
    }
    return row.muted ? 'muted' : '';
  };

  renderTable(
    'pnlTable',
    [
      {
        head: 'Line',
        align: 'l',
        raw: true,
        get: (r) => (r.emphasis ? `<strong>${esc(r.label)}</strong>` : esc(r.label)),
      },
      ...months.map((m) => ({ head: monthLabel(m), get: (r) => cell(r, m), cls: rowCls })),
      { head: 'Total', get: totalCell, cls: rowCls },
    ],
    rows,
    { emptyMessage: 'No revenue or costs recorded for this period yet.' }
  );

  $('pnlNotes').innerHTML = p.notes.map((n) => esc(n)).join('<br>');
}

/* ── milestones & delays ─────────────────────────────────────────────── */

const delayCell = (delay, overdue) => {
  if (delay != null) {
    if (delay > 0) return `<span class="pill pill-bad">${delay}d late</span>`;
    if (delay < 0) return `<span class="pill pill-ok">${Math.abs(delay)}d early</span>`;
    return '<span class="pill pill-ok">On time</span>';
  }
  if (overdue != null) return `<span class="pill pill-warn">${overdue}d overdue</span>`;
  return '<span class="muted">—</span>';
};

function renderMilestones(d) {
  const m = d.milestones;

  $('milestoneCards').innerHTML = [
    { label: 'Planned revenue', value: moneyCompact(m.plannedValue), foot: `${m.rows.length} milestone${m.rows.length === 1 ? '' : 's'}` },
    { label: 'Behind schedule', value: String(m.behindSchedule), foot: 'past target completion', bad: m.behindSchedule > 0 },
    { label: 'Invoice overdue', value: String(m.awaitingInvoice), foot: 'not invoiced on plan', bad: m.awaitingInvoice > 0 },
    {
      label: 'Avg collection delay',
      value: m.avgCollectionDelay == null ? '—' : `${m.avgCollectionDelay}d`,
      foot: m.avgCollectionDelay == null ? 'no collections recorded' : 'vs expected date',
      bad: (m.avgCollectionDelay ?? 0) > 0,
    },
  ]
    .map(
      (c) => `<div class="card">
        <div class="label"><span>${esc(c.label)}</span></div>
        <div class="value ${c.bad ? 'neg' : ''}">${esc(c.value)}</div>
        <div class="foot">${esc(c.foot)}</div>
      </div>`
    )
    .join('');

  renderTable(
    'milestoneTable',
    [
      { head: 'Project', align: 'l', get: (r) => r.project_name + (r.project_code ? ` (${r.project_code})` : '') },
      { head: 'Client', align: 'l', get: (r) => r.client || '—' },
      { head: 'Value', get: (r) => moneyOrDash(r.value) },
      {
        head: 'Target completion', align: 'l', raw: true,
        get: (r) =>
          r.completionOverdueDays != null
            ? `${esc(dateLabel(r.target_completion))} <span class="pill pill-warn">${r.completionOverdueDays}d over</span>`
            : esc(dateLabel(r.target_completion)),
      },
      { head: 'Invoice: plan → actual', align: 'l', get: (r) => `${dateLabel(r.projected_invoice)} → ${dateLabel(r.actual_invoice)}` },
      { head: 'Invoice delay', align: 'l', raw: true, get: (r) => delayCell(r.invoiceDelayDays, r.invoiceOverdueDays) },
      { head: 'Collection: plan → actual', align: 'l', get: (r) => `${dateLabel(r.expected_collection)} → ${dateLabel(r.actual_collection)}` },
      { head: 'Collection delay', align: 'l', raw: true, get: (r) => delayCell(r.collectionDelayDays, r.collectionOverdueDays) },
      {
        head: 'Status', align: 'l', raw: true,
        get: (r) =>
          r.status === 'Collected'
            ? '<span class="pill pill-ok">✓ Collected</span>'
            : r.status === 'Cancelled'
            ? '<span class="pill pill-mute">— Cancelled</span>'
            : r.status === 'Invoiced'
            ? '<span class="pill pill-info">◷ Invoiced</span>'
            : `<span class="pill pill-warn">○ ${esc(r.status)}</span>`,
      },
      { head: '', raw: true, get: (r) => actionButtons('milestones', r.id) },
    ],
    m.rows,
    {
      emptyMessage:
        'No milestones yet. Add a project with its target completion, projected invoice and expected collection dates to start tracking delays.',
      totalRow: m.rows.length ? { Project: 'Planned total', Value: money(m.plannedValue) } : null,
    }
  );
}

/* ── compliance calendar ─────────────────────────────────────────────── */

function renderCompliance(d) {
  renderTable(
    'complianceTable',
    [
      { head: 'Due', align: 'l', get: (r) => dateLabel(r.due_on) },
      {
        head: 'In', align: 'l', raw: true,
        get: (r) =>
          r.settled
            ? '<span class="muted">—</span>'
            : r.daysUntil < 0
            ? `<span class="pill pill-bad">${Math.abs(r.daysUntil)}d overdue</span>`
            : r.daysUntil <= 14
            ? `<span class="pill pill-warn">${r.daysUntil}d</span>`
            : `<span class="muted">${r.daysUntil}d</span>`,
      },
      { head: 'What is due', align: 'l', wrap: true, get: (r) => r.title },
      { head: 'Category', align: 'l', get: (r) => r.category },
      { head: 'Repeats', align: 'l', get: (r) => (r.recurrence === 'None' ? '—' : r.recurrence) },
      { head: 'Amount', get: (r) => moneyOrDash(r.amount) },
      {
        head: 'Status', align: 'l', raw: true,
        get: (r) =>
          r.settled
            ? `<span class="pill pill-ok">✓ ${esc(r.status)}</span>`
            : r.overdue
            ? '<span class="pill pill-bad">⚠ Overdue</span>'
            : '<span class="pill pill-warn">○ Upcoming</span>',
      },
      { head: '', raw: true, get: (r) => actionButtons('compliance', r.id) },
    ],
    d.compliance.rows,
    {
      emptyMessage:
        'No deadlines recorded. Add TDS, PF/ESI, ROC filings, licence renewals or audits to get reminders here.',
      totalRow: d.compliance.rows.length
        ? { Due: 'Open total', Amount: money(d.compliance.openTotal) }
        : null,
    }
  );
}

/* ── full invoice register ───────────────────────────────────────────── */

const INV_STATUS_ORDER = ['PND', 'VRF', 'OWN', 'FIN', 'DSB', 'REJ'];

const invStagePill = (r) => {
  if (r.status === 'DSB') return `<span class="pill pill-ok">✓ ${esc(r.stage)}</span>`;
  if (r.status === 'REJ') return `<span class="pill pill-bad">✕ ${esc(r.stage)}</span>`;
  if (r.status === 'PND') return `<span class="pill pill-warn">○ ${esc(r.stage)}</span>`;
  return `<span class="pill pill-info">◷ ${esc(r.stage)}</span>`;
};

function invFilteredRows() {
  const q = invView.search.trim().toLowerCase();
  return invoices.rows.filter((r) => {
    if (invView.status !== 'ALL' && r.status !== invView.status) return false;
    if (!q) return true;
    return [r.payee, r.purpose, r.id, r.project.label, r.category, r.requester, r.salaryMonth]
      .some((f) => f && String(f).toLowerCase().includes(q));
  });
}

function renderInvoices() {
  // stage chips with counts — All first, then pipeline order
  const total = invoices.rows.length;
  const byStatus = Object.fromEntries(invoices.byStatus.map((b) => [b.status, b]));
  const chips = [
    `<button class="chip" data-inv-status="ALL" aria-pressed="${invView.status === 'ALL'}">All <b>${total}</b></button>`,
    ...INV_STATUS_ORDER.filter((s) => byStatus[s]).map(
      (s) =>
        `<button class="chip" data-inv-status="${s}" aria-pressed="${invView.status === s}">${esc(
          byStatus[s].stage
        )} <b>${byStatus[s].count}</b> · ${esc(moneyCompact(byStatus[s].total))}</button>`
    ),
  ];
  $('invStatusChips').innerHTML = chips.join('');

  const rows = invFilteredRows();
  const sum = rows.reduce((a, r) => a + r.amount, 0);

  renderTable(
    'invoicesTable',
    [
      { head: 'Raised', align: 'l', get: (r) => dateLabel(r.raisedAt) },
      { head: 'Request', align: 'l', get: (r) => r.id },
      { head: 'Payee', align: 'l', get: (r) => r.payee },
      { head: 'Category', align: 'l', get: (r) => r.category },
      { head: 'Project', align: 'l', get: (r) => r.project.label },
      { head: 'Purpose', align: 'l', wrap: true, get: (r) => (r.purpose || '—').slice(0, 90) },
      { head: 'Stage', align: 'l', raw: true, get: invStagePill },
      { head: 'GST', get: (r) => moneyOrDash(r.gst.amount) },
      { head: 'Amount', get: (r) => money(r.amount) },
      { head: 'Paid on', align: 'l', get: (r) => (r.status === 'DSB' ? dateLabel(r.paidAt) : '—') },
    ],
    rows,
    {
      emptyMessage: invoices.error
        ? `Could not read the invoice project: ${invoices.error}`
        : invView.search || invView.status !== 'ALL'
        ? 'No requests match this filter.'
        : 'No invoice requests found in the invoice project yet.',
      totalRow: rows.length
        ? { Raised: `${rows.length} shown`, Amount: money(sum) }
        : null,
    }
  );
}

$('invStatusChips').addEventListener('click', (e) => {
  const chip = e.target.closest('[data-inv-status]');
  if (!chip) return;
  invView.status = chip.dataset.invStatus;
  renderInvoices();
});

$('invSearch').addEventListener('input', () => {
  invView.search = $('invSearch').value;
  renderInvoices();
});

function renderManualOut(d) {
  renderTable(
    'manualOutTable',
    [
      { head: 'Paid on', align: 'l', get: (r) => dateLabel(r.paid_on) },
      { head: 'Category', align: 'l', get: (r) => r.category },
      { head: 'Description', align: 'l', wrap: true, get: (r) => r.description || '—' },
      { head: 'Amount', get: (r) => money(r.amount) },
      { head: '', raw: true, get: (r) => actionButtons('outflow', r.id) },
    ],
    d.outflow.other.rows,
    {
      emptyMessage: 'Nothing recorded. Add subscriptions, GST challans, rent or bank charges here.',
      totalRow: { 'Paid on': 'Total', Amount: money(d.outflow.other.total) },
    }
  );
}

function renderGst(d) {
  const months = d.range.months;
  const inputRows = months
    .map((m) => ({ month: m, amount: d.gst.inputCredit.byMonth[m] || 0 }))
    .filter((r) => r.amount > 0);

  renderTable(
    'gstInputTable',
    [
      { head: 'Month', align: 'l', get: (r) => monthLabel(r.month) },
      { head: 'Input credit', get: (r) => money(r.amount) },
    ],
    inputRows,
    {
      emptyMessage: 'No GST found on disbursed purchase invoices in this period.',
      totalRow: { Month: 'Total claimable', 'Input credit': money(d.gst.inputCredit.total) },
    }
  );

  renderTable(
    'gstLiabTable',
    [
      { head: 'Period', align: 'l', get: (r) => monthLabel(r.period) },
      { head: 'Due', align: 'l', get: (r) => dateLabel(r.due_on) },
      { head: 'Amount', get: (r) => money(r.amount) },
      {
        head: 'Status',
        align: 'l',
        raw: true,
        get: (r) =>
          r.status === 'Paid'
            ? '<span class="pill pill-ok">✓ Paid</span>'
            : r.overdue
            ? '<span class="pill pill-bad">⚠ Overdue</span>'
            : '<span class="pill pill-warn">○ Upcoming</span>',
      },
      { head: '', raw: true, get: (r) => actionButtons('gst', r.id) },
    ],
    d.gst.liability.rows,
    {
      emptyMessage: 'No GST liability recorded. Add each return period as you file it.',
      totalRow: { Period: 'Unpaid total', Amount: money(d.gst.liability.total) },
    }
  );
}

function renderBreakdowns(d) {
  const spend = (label) => [
    { head: label, align: 'l', get: (r) => r.key },
    { head: 'Payments', get: (r) => r.count },
    { head: 'Amount', get: (r) => money(r.total) },
  ];

  renderTable('vendorTable', spend('Vendor'), d.breakdown.vendors, {
    emptyMessage: 'No vendor payments disbursed in this period.',
  });
  renderTable('employeeTable', spend('Employee'), d.breakdown.employees, {
    emptyMessage: 'No salary payments disbursed in this period.',
  });
  renderTable('projectTable', spend('Project'), d.breakdown.projects, {
    emptyMessage: 'No project-allocated spend in this period.',
  });

  const subs = d.outflow.subscriptions;
  renderTable(
    'subsTable',
    [
      { head: 'Subscription', align: 'l', get: (r) => r.name },
      { head: 'Cycle', align: 'l', get: (r) => r.cycle || '—' },
      { head: 'Renews', align: 'l', get: (r) => dateLabel(r.nextRenewal) },
      { head: 'Cost', get: (r) => money(r.cost) },
    ],
    subs.rows || [],
    {
      emptyMessage: subs.unavailable
        ? 'Subscriptions table not available in the invoice database.'
        : 'No subscriptions recorded in the invoice project.',
      totalRow: subs.rows?.length
        ? { Subscription: 'Monthly equivalent', Cost: money(subs.monthlyEquivalent) }
        : null,
    }
  );
}

function renderSettings(d) {
  $('openingBalance').value = d.settings.opening_balance ?? 0;
  $('openingBalanceDate').value = d.settings.opening_balance_date || '';
  $('actualBankBalance').value = d.settings.actual_bank_balance ?? 0;

  const s = d.summary;
  $('reconNote').innerHTML = s.actualBankBalance
    ? `<span class="pill ${Math.abs(s.variance) < 1 ? 'pill-ok' : 'pill-warn'}">${
        Math.abs(s.variance) < 1 ? '✓ Reconciled' : `⚠ Variance ${money(s.variance)}`
      }</span>`
    : '<span class="pill pill-mute">Not reconciled</span>';
}

function renderFootnote(d) {
  const est = d.outflow.invoiceProject.estimatedDateCount;
  const parts = [
    `Outflow, payables, GST input credit and spend breakdowns are read live from the partner-invoice project (${esc(
      d.connection.invoice
    )}). The tracker never writes to those tables.`,
    `Cash in, pending collections, other outflow, GST liability and balances are stored in the tracker's own <code>${esc(
      d.connection.schema
    )}</code> schema.`,
    `Payments are attributed to the month Finance marked them disbursed.`,
  ];
  if (est > 0) {
    parts.push(
      `${est} disbursed payment${est === 1 ? '' : 's'} had no audit entry for the disbursement, so the request date was used instead.`
    );
  }
  if (d.outflow.rejected.count) {
    parts.push(
      `${d.outflow.rejected.count} rejected request${
        d.outflow.rejected.count === 1 ? '' : 's'
      } worth ${money(d.outflow.rejected.total)} are excluded.`
    );
  }
  $('footnote').innerHTML = parts.join('<br>');
}

/* ── load ────────────────────────────────────────────────────────────── */

async function load() {
  const query = new URLSearchParams({ months: state.months });
  const endMonth = $('endMonth').value;
  if (endMonth) query.set('endMonth', endMonth);

  const btn = $('refreshBtn');
  btn.disabled = true;
  const firstLoad = $('app').hidden;
  if (!firstLoad) $('app').classList.add('refreshing'); // hold the frame, never flash

  try {
    // the register is independent of the dashboard — fetch both in parallel,
    // and let a register failure degrade to its own empty state
    const [dash, inv] = await Promise.all([
      api(`/dashboard?${query}`),
      api('/invoices').catch((err) => ({ data: [], byStatus: [], error: err.message })),
    ]);
    data = dash;
    invoices = { rows: inv.data || [], byStatus: inv.byStatus || [], error: inv.error || null };
    renderConnection(data);
    renderBanners(data);
    renderCards(data);
    renderSettings(data);
    renderCashflowChart(data);
    renderPnl(data);
    renderLedger(data);
    renderMilestones(data);
    renderCompliance(data);
    renderInflow(data);
    renderPending(data);
    renderOutflow(data);
    renderInvoices();
    renderPayables(data);
    renderManualOut(data);
    renderGst(data);
    renderBreakdowns(data);
    renderFootnote(data);
    $('loading').hidden = true;
    $('app').hidden = false;
  } catch (err) {
    toast(err.message, true);
    if (firstLoad) $('loading').textContent = `Could not load data: ${err.message}`;
  } finally {
    btn.disabled = false;
    $('app').classList.remove('refreshing');
  }
}

/* ── filter row ──────────────────────────────────────────────────────── */

function setMonths(m) {
  state.months = m;
  document.querySelectorAll('.seg-btn').forEach((b) => {
    b.setAttribute('aria-pressed', String(Number(b.dataset.months) === m));
  });
}

document.querySelectorAll('.seg-btn').forEach((b) => {
  b.addEventListener('click', () => {
    setMonths(Number(b.dataset.months));
    load();
  });
});

$('endMonth').addEventListener('change', load);
$('refreshBtn').addEventListener('click', load);

$('saveBalances').addEventListener('click', async () => {
  const btn = $('saveBalances');
  btn.disabled = true;
  try {
    await api('/settings', {
      method: 'PUT',
      body: {
        opening_balance: $('openingBalance').value,
        opening_balance_date: $('openingBalanceDate').value,
        actual_bank_balance: $('actualBankBalance').value,
      },
    });
    toast('Balances saved.');
    await load();
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = false;
  }
});

for (const [btnId, panelId] of [['toggleOutRows', 'outflowRows'], ['togglePayRows', 'payRows']]) {
  $(btnId).addEventListener('click', () => {
    const panel = $(panelId);
    panel.hidden = !panel.hidden;
    $(btnId).textContent = panel.hidden ? 'Show transactions' : 'Hide transactions';
    $(btnId).setAttribute('aria-expanded', String(!panel.hidden));
  });
}

/* ── boot ────────────────────────────────────────────────────────────── */

async function boot() {
  try {
    const status = await api('/auth/status');
    if (status.authRequired && !status.signedIn) return showGate();
    $('logoutBtn').hidden = !status.authRequired;
  } catch {
    return showGate();
  }
  try {
    options = { ...options, ...(await api('/options')) };
    setMonths(options.defaultMonths);
  } catch {
    /* defaults are fine */
  }
  chartResizer.observe($('chartMount'));
  await load();
}

boot();
