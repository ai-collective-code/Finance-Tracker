# AIC Finance Tracker

One screen for every financial activity of the company.

Cash **going out** is read live from the existing partner-invoice project — every
vendor payment and salary that passes through its approval pipeline shows up here
automatically. Cash **coming in** and **pending collections** are typed in here,
because the invoice project has no source for them.

```
┌──────────────────────────────┐         ┌────────────────────────────────┐
│  Ai Collective Finance       │         │  AIC Finance Tracker (this)    │
│  (partner invoice project)   │         │                                │
│                              │         │  ┌──────────────────────────┐  │
│  requests    ─┐              │  READ   │  │ Cash out       [LIVE]    │  │
│  audit_logs  ─┼──────────────┼────────►│  │ Payables       [LIVE]    │  │
│  users       ─┤   never      │  ONLY   │  │ GST input      [LIVE]    │  │
│  projects    ─┤   written    │         │  │ Vendor/project [LIVE]    │  │
│  vendors     ─┤              │         │  ├──────────────────────────┤  │
│  subscriptions┘              │         │  │ Cash in      [MANUAL]    │  │
│                              │         │  │ Pending      [MANUAL]    │  │
│                              │         │  │ GST payable  [MANUAL]    │  │
│                              │  WRITE  │  │ Balances     [MANUAL]    │  │
│  schema: tracker  ◄──────────┼─────────┼──┘ (own schema, isolated)   │  │
└──────────────────────────────┘         └────────────────────────────────┘
```

The tracker issues **only `SELECT`** against the invoice project's tables. Its own
data lives in a separate `tracker` schema, so the invoice project cannot be
affected by anything you do here.

---

## 1. Connect it to your Render database

### What to copy

In the Render dashboard, open your PostgreSQL instance → **Connections** → copy
the **External Database URL**.

> **Use the External URL, not the Internal one.** The Internal URL (host looks
> like `dpg-abc123-a` with no domain) only resolves from inside Render's own
> network. From your laptop you need the External URL, whose host looks like
> `dpg-abc123-a.oregon-postgres.render.com`.

It has this shape:

```
postgresql://USER:PASSWORD@dpg-abc123-a.oregon-postgres.render.com/DBNAME
```

### Where to put it

Put it in a local `.env` file — **do not paste it into a chat, ticket, or commit.**
It grants full access to your company's financial data.

```bash
cd "Finance tracker"
cp .env.example .env
```

Then open `.env` and set:

```ini
DATABASE_URL=postgresql://USER:PASSWORD@dpg-abc123-a.oregon-postgres.render.com/DBNAME
```

SSL is required by Render and is enabled automatically for `*.render.com` hosts —
you do not need to configure it.

### Verify before doing anything else

```bash
npm install
npm run check
```

This confirms the connection, checks that the invoice project's tables are
readable, reports how many requests exist at each approval stage, and confirms the
tracker can create its own schema. It prints a specific fix for each failure mode
rather than a raw Postgres error.

### Run it

```bash
npm start
```

Then open <http://127.0.0.1:4000>.

---

## 2. Locking down access (recommended once it works)

Give the tracker a role that physically cannot modify invoice data. Run this once
against your Render database (psql, or Render's shell):

```sql
-- Read-only role for the invoice tables
CREATE ROLE tracker_reader LOGIN PASSWORD 'choose-a-strong-password';
GRANT CONNECT ON DATABASE your_db_name TO tracker_reader;
GRANT USAGE ON SCHEMA public TO tracker_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO tracker_reader;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO tracker_reader;
```

Then in `.env`, keep `DATABASE_URL` (needed to write the tracker's own schema) and
add:

```ini
INVOICE_DATABASE_URL=postgresql://tracker_reader:choose-a-strong-password@dpg-...render.com/your_db_name
```

The screen will show a **read-only role** badge once this is active.

### Login

The tracker has a login page, enabled whenever `TRACKER_PASSWORD` is set in
`.env` (it is, by default — open `.env` to see or change it). Sessions last
12 hours; five wrong attempts lock login for 15 minutes per IP. Clearing
`TRACKER_PASSWORD` disables the login entirely — acceptable only while the
tracker is bound to `127.0.0.1`.

If you expose the tracker beyond your own machine, keep the password set and
use a fresh `SESSION_SECRET`:

```ini
HOST=0.0.0.0
TRACKER_PASSWORD=a-strong-shared-password
SESSION_SECRET=a-long-random-string
```

---

## 3. What is live and what you type in

| Section on the screen | Source | Where it comes from |
| --- | --- | --- |
| Cash out — disbursed | **Live** | `requests` at status `DSB`, dated from the `DSB` entry in `audit_logs` |
| Payables pipeline | **Live** | `requests` at `PND` / `VRF` / `OWN` / `FIN`, with ageing |
| All invoice requests | **Live** | every row of `requests`, any status, searchable |
| GST input credit | **Live** | `metadata.gstAmount` on disbursed purchase invoices |
| Vendor / employee / project spend | **Live** | `metadata.vendorName`, `companyName`, `employeeName`, `projectName` |
| Subscriptions | **Live** | the invoice project's `subscriptions` table |
| Profit & loss | **Derived** | computed from the live + manual figures below (cash basis) |
| Cash in — received | Manual | entered here |
| Pending collections | Manual | entered here |
| Other cash out | Manual | subscriptions on card, GST challans, rent, bank charges |
| GST liability (GSTR-3B) | Manual | entered here |
| Project milestones & delays | Manual | planned dates vs actuals; delays computed |
| Compliance calendar | Manual | TDS, PF/ESI, ROC, renewals — drives the reminder banners |
| Opening / actual bank balance | Manual | entered here |

### How the P&L is computed

Cash basis, because that is what the underlying data supports:

- **Revenue** = cash actually received (manual Cash in).
- **Gross profit** = revenue − direct project costs (disbursed vendor payments).
- **Operating profit** = revenue − all costs (vendors, salaries, other approved
  spend, operating expenses).
- Requests still awaiting approval are **excluded** — they are commitments, not
  costs incurred. They appear under Payables pipeline instead.
- **GST is excluded from costs** because input credit is recoverable. GST paid to
  the government is shown on its own line so it never inflates operating cost.

### Milestones and delay tracking

Record each project's plan (target completion, projected invoice date, expected
collection) and then the actuals. The tracker computes:

- **Invoice delay** — actual invoice date vs projected
- **Collection delay** — actual collection date vs expected
- **Overdue** — how far past a planned date something already is, when the actual
  has not happened yet

Anything past its expected collection date raises a banner at the top of the screen.

### Compliance reminders

Deadlines are flagged in two bands: **overdue** (red banner, top of screen) and
**due within 14 days** (amber). Unpaid GST liabilities are folded into the same
check. These are on-screen reminders — the tracker sends no email or SMS.

### Two things worth knowing

**Only disbursed requests count as cash out.** A request sitting at "Finance
review" is a commitment, not a payment. It appears under *Payables pipeline*
instead, so your cash position is never overstated.

**Payments are dated by when they were disbursed, not when the invoice was
raised.** An invoice raised 28 June and paid 2 July is July cash. The tracker
takes that date from the `DSB` transition in `audit_logs`. If a disbursed request
has no audit entry (older records), the request date is used and the screen tells
you how many rows that affected.

### Why income is manual

The invoice project models money flowing *out* — vendor invoices and salary
requests moving through approval. It has no client-invoice, sales, or receipts
table, so there is nothing to read for income. Those figures previously lived in
`Revenue_Collection Report AiC.xlsx`.

"Mark received" on a pending collection books the cash-in row and closes the
pending item in a single transaction, so money is never double-counted or lost
between the two.

---

## 4. Everyday use

1. **Set your balances once.** Under *Bank position*, enter the opening balance
   for the start of the period and today's actual bank balance, then Save. The
   banner reconciles the modelled closing balance against reality and tells you
   the gap.
2. **Log cash in as it arrives**, or add it as a pending collection first and
   mark it received when the money lands.
3. **Vendor payments and salaries need no entry** — they appear once Finance
   marks the request Disbursed in the invoice project.
4. **Add anything paid outside the pipeline** under *Other cash out*.

The period selector at the top controls every table and the chart.

---

## 5. Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `getaddrinfo ENOTFOUND dpg-...-a` | You used the Internal URL. Use the External Database URL. |
| Connection times out | Free Render instances suspend when idle — open the Render dashboard to wake it. Also check outbound port 5432 isn't blocked. |
| `password authentication failed` | Re-copy the URL; Render rotates credentials when you recreate an instance. |
| "invoice tables missing" | `DATABASE_URL` points at a different database than the invoice project's. |
| Cash out is zero but requests exist | No request has reached `DSB` yet. `npm run check` shows the count at each stage. |
| `permission denied to create schema` | The role needs `CREATE` on the database, or pre-create the schema and grant usage. |
| Chart missing | Chart.js loads from a CDN; the rest of the screen works offline without it. |

---

## 6. Layout

```
server.js                  Express API + static hosting
db.js                      connection pools, tracker schema bootstrap
services/outflow.js        derives all live figures from the invoice project
services/manual.js         validation + CRUD for manually entered data
services/dashboard.js      combines both into one screen payload
public/                    the financial screen (no build step)
scripts/check-connection.js  connection diagnostic  → npm run check
scripts/init-db.js         create the tracker schema → npm run init-db
```

### API

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/dashboard?months=6&endMonth=2026-08` | everything the screen renders |
| GET | `/api/health` | connection and schema status |
| GET/POST/PUT/DELETE | `/api/inflow` | cash received |
| GET/POST/PUT/DELETE | `/api/pending` | pending collections |
| POST | `/api/pending/:id/settle` | mark received and book cash in |
| GET/POST/PUT/DELETE | `/api/outflow` | outflow paid outside the pipeline |
| GET/POST/PUT/DELETE | `/api/gst` | GST liability |
| GET/POST/PUT/DELETE | `/api/milestones` | project milestones + delay tracking |
| GET/POST/PUT/DELETE | `/api/compliance` | statutory deadlines |
| GET | `/api/invoices` | full invoice register (read-only, all statuses) |
| GET/PUT | `/api/settings` | opening and actual balances |
| POST | `/api/auth/login` · `/api/auth/logout` | session login |
