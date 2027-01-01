// Read-only accounting operations. Each one is a single call with explicit arguments, and returns
// rows plus a labelled source, so the timeline can show exactly what was asked and what came back.
import { requests, pick, probe } from './tally.mjs';
import { expenseFeatures, FEATURE_LABELS } from './features.mjs';
import { matchKey } from './gstr2b.mjs';
import { loadAnomalyModel, scoreRow } from './anomaly.mjs';

const inr = n => new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format(Math.round(n));

// A GSTR-2B file the user imported with import-gstr2b.mjs, if there is one. Absent means the
// built-in sample extract is used, and the source label says so.
async function loadImported2b() {
  try {
    const { readFile } = await import('node:fs/promises');
    const raw = JSON.parse(await readFile(new URL('../../data/gstr2b.json', import.meta.url), 'utf8'));
    return Array.isArray(raw.records) && raw.records.length ? raw : null;
  } catch {
    return null;
  }
}
const day = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
const fyOf = (date) => {
  const y = Number(date.slice(0, 4)), m = Number(date.slice(5, 7));
  const start = m >= 4 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
};
const inRange = (v, from, to) => v.date >= from && v.date <= to;

export const OPS = {
  receivables: {
    title: 'Outstanding receivables',
    args: { asOf: '2027-01-01' },
    async run({ books, tally }) {
      const rows = books.vouchers
        .filter(v => v.type === 'sales' && (v.outstanding || 0) > 0)
        .map(v => ({
          invoice: v.id, client: v.party, date: v.date, dueDate: v.dueDate,
          total: v.total, outstanding: v.outstanding, overdueDays: Math.max(0, day(v.dueDate, '2027-01-01')),
        }))
        .sort((a, b) => b.overdueDays - a.overdueDays);
      const overdue = rows.filter(r => r.overdueDays > 0);
      return {
        rows: overdue.slice(0, 40),
        totals: {
          invoices: rows.length, overdueInvoices: overdue.length,
          outstanding: rows.reduce((a, r) => a + r.outstanding, 0),
          overdue: overdue.reduce((a, r) => a + r.outstanding, 0),
          clients: new Set(rows.map(r => r.client)).size,
          oldestDays: overdue.length ? overdue[0].overdueDays : 0,
        },
      };
    },
  },

  payables: {
    title: 'Outstanding payables',
    args: { asOf: '2027-01-01' },
    async run({ books }) {
      const rows = books.vouchers.filter(v => v.type === 'purchase').map(v => ({
        invoice: v.id, vendor: v.party, date: v.date, total: v.total,
        daysOld: day(v.date, '2027-01-01'),
      })).sort((a, b) => b.daysOld - a.daysOld);
      return { rows: rows.slice(0, 30), totals: { invoices: rows.length, payable: rows.reduce((a, r) => a + r.total, 0) } };
    },
  },

  gstReconciliation: {
    title: 'GST reconciliation against GSTR-2B',
    args: { fy: '2026-27' },
    async run({ books, fy }) {
      const purchases = books.vouchers.filter(v => v.type === 'purchase' && v.fy === fy);
      const imported = await loadImported2b();
      const portal = imported
        ? imported.records.filter(r => !r.invoiceDate || fyOf(r.invoiceDate) === fy)
        : books.gstRecords
            .filter(r => !r.invoiceId || purchases.some(p => p.id === r.invoiceId))
            .map(r => ({ invoiceNo: r.invoiceNo, gstin: r.gstin, taxable: r.taxable, tax: r.tax, invoiceDate: null }));
      const source = imported
        ? { source: 'import', label: `Imported GSTR-2B${imported.meta?.period ? ` · ${imported.meta.period}` : ''}`, detail: `${imported.sourceFile} · ${imported.records.length} invoices` }
        : { source: 'simulated', label: 'Simulated GSTR-2B extract' };

      const byKey = new Map(purchases.map(p => [matchKey(p.id), p]));
      const seen = new Set();
      const rows = [];
      let matched = 0;
      for (const r of portal) {
        const p = byKey.get(matchKey(r.invoiceNo));
        if (!p) { rows.push({ kind: 'in 2B, not in books', invoice: r.invoiceNo, gstin: r.gstin, booksTax: null, gstPortalTax: r.tax }); continue; }
        seen.add(p.id);
        if (Math.abs((p.tax || 0) - r.tax) <= 1) { matched++; continue; }
        rows.push({ kind: 'tax mismatch', invoice: p.id, gstin: r.gstin || p.partyGstin, booksTax: p.tax, gstPortalTax: r.tax });
      }
      const missingRows = purchases.filter(p => !seen.has(p.id)).map(p => ({ kind: 'in books, not in 2B', invoice: p.id, gstin: p.partyGstin, booksTax: p.tax, gstPortalTax: null }));
      const notInBooks = rows.filter(r => r.kind === 'in 2B, not in books');
      const mismatched = rows.filter(r => r.kind === 'tax mismatch');
      const allRows = [...mismatched, ...missingRows, ...notInBooks];
      return {
        source,
        rows: allRows,
        totals: {
          purchases: purchases.length, matched, mismatched: mismatched.length,
          attention: allRows.length,
          missingInPortal: missingRows.length, missingInBooks: notInBooks.length,
          taxDifference: mismatched.reduce((a, r) => a + Math.abs((r.booksTax ?? 0) - (r.gstPortalTax ?? 0)), 0),
          portalSource: source.label,
        },
      };
    },
  },

  duplicates: {
    title: 'Duplicate vouchers',
    args: { fy: '2026-27', windowDays: 3 },
    async run({ books, fy }) {
      const sales = books.vouchers.filter(v => v.type === 'sales' && v.fy === fy);
      const groups = [];
      for (const v of sales) {
        const twin = sales.find(o => o.id !== v.id && o.party === v.party && Math.abs(o.total - v.total) < 1 && Math.abs(day(v.date, o.date)) <= 3);
        if (!twin) continue;
        const key = [v.id, twin.id].sort().join('|');
        if (groups.some(g => g.key === key)) continue;
        groups.push({ key, party: v.party, amount: v.total, first: v.id, second: twin.id, firstDate: [v.date, twin.date].sort()[0], secondDate: [v.date, twin.date].sort()[1] });
      }
      return {
        rows: groups.map(g => ({ party: g.party, amount: g.amount, vouchers: `${g.first} / ${g.second}`, dates: `${g.firstDate} → ${g.secondDate}`, gapDays: day(g.firstDate, g.secondDate) })),
        totals: { pairs: groups.length, value: groups.reduce((a, g) => a + g.amount, 0) },
      };
    },
  },

  expenseSummary: {
    title: 'Expense summary by ledger',
    args: { from: '2026-10-01', to: '2026-12-31' },
    async run({ books, from, to }) {
      const rows = new Map();
      for (const v of books.vouchers) {
        if (v.type !== 'expense' || !inRange(v, from, to)) continue;
        const key = v.ledger;
        const cur = rows.get(key) || { ledger: key, group: v.group, amount: 0, count: 0 };
        cur.amount += v.total; cur.count += 1;
        rows.set(key, cur);
      }
      const list = [...rows.values()].sort((a, b) => b.amount - a.amount);
      return { rows: list, totals: { ledgers: list.length, total: list.reduce((a, r) => a + r.amount, 0), from, to } };
    },
  },

  unusualEntries: {
    title: 'Unusual ledger entries',
    args: { fy: '2026-27' },
    async run({ books, fy }) {
      const model = await loadAnomalyModel();
      const rows = expenseFeatures(books.vouchers).filter(r => r.voucher.fy === fy);
      const scored = rows.map(r => {
        const p = scoreRow(r.values, model);
        // which features pushed this voucher up, so a reviewer can see the reason and not just a score
        const contributions = model.features
          .map((f, j) => ({ feature: f, label: FEATURE_LABELS[f], contribution: (r.values[f] - model.standardisation.mean[j]) / model.standardisation.sd[j] * model.weights[f] }))
          .filter(c => c.contribution > 0)
          .sort((a, b) => b.contribution - a.contribution)
          .slice(0, 3);
        return { r, p, contributions };
      });
      const flagged = scored.filter(x => x.p >= model.threshold)
        .sort((a, b) => b.p - a.p);
      return {
        rows: flagged.slice(0, 20).map(x => ({
          voucher: x.r.voucher.id, date: x.r.voucher.date, ledger: x.r.voucher.ledger,
          amount: x.r.voucher.total, score: Number(x.p.toFixed(3)),
          reasons: x.contributions.map(c => c.label),
        })),
        totals: {
          flagged: flagged.length, examined: rows.length,
          value: flagged.reduce((a, x) => a + Math.abs(x.r.voucher.total), 0),
          threshold: model.threshold, model: model.kind,
          measured: model.measured.held_out.model, baseline: model.measured.held_out.baseline_three_rules,
          measured_rows: model.measured.held_out.rows,
        },
      };
    },
  },

  revenueByYear: {
    title: 'Revenue by financial year',
    args: { years: ['2024-25', '2025-26', '2026-27'] },
    async run({ books, years }) {
      const rows = years.map(fy => {
        const sales = books.vouchers.filter(v => v.type === 'sales' && v.fy === fy);
        const startYear = Number(fy.slice(0, 4));
        // April to December of the same financial year, so a part-year compares like for like
        const aprToDec = sales.filter(v => {
          const y = Number(v.date.slice(0, 4)), m = Number(v.date.slice(5, 7));
          return y === startYear && m >= 4;
        });
        return {
          fy, invoices: sales.length,
          revenue: sales.reduce((a, v) => a + v.taxable, 0),
          tax: sales.reduce((a, v) => a + v.tax, 0),
          months: new Set(sales.map(v => v.date.slice(0, 7))).size,
          aprToDec: aprToDec.reduce((a, v) => a + v.taxable, 0),
        };
      });
      const withGrowth = rows.map((r, i) => ({
        ...r,
        growth: i === 0 ? null : Number((((r.aprToDec - rows[i - 1].aprToDec) / rows[i - 1].aprToDec) * 100).toFixed(1)),
        basis: i === 0 ? 'full year' : 'April to December, like for like',
      }));
      return { rows: withGrowth, totals: { years: rows.length, latest: rows[rows.length - 1].revenue, first: rows[0].revenue } };
    },
  },

  clientStatus: {
    title: 'Client-wise accounting status',
    args: { asOf: '2027-01-01' },
    async run({ books }) {
      const rows = books.clients.map(c => {
        const invoices = books.vouchers.filter(v => v.type === 'sales' && v.party === c.name);
        const billed = invoices.reduce((a, v) => a + v.total, 0);
        const received = invoices.reduce((a, v) => a + (v.received || 0), 0);
        const open = invoices.filter(v => (v.outstanding || 0) > 0);
        const oldest = open.length ? Math.max(...open.map(v => Math.max(0, day(v.dueDate, '2027-01-01')))) : 0;
        return {
          client: c.name, gstin: c.gstin, invoices: invoices.length,
          billed, received, outstanding: billed - received, oldestOverdueDays: oldest,
          status: oldest > 90 ? 'escalate' : oldest > 0 ? 'overdue' : 'current',
        };
      }).sort((a, b) => b.outstanding - a.outstanding);
      return { rows, totals: { clients: rows.length, billed: rows.reduce((a, r) => a + r.billed, 0), outstanding: rows.reduce((a, r) => a + r.outstanding, 0) } };
    },
  },

  trialBalance: {
    title: 'Trial balance',
    args: { fy: '2026-27' },
    async run({ books, fy }) {
      const byLedger = new Map();
      const add = (ledger, dr, cr) => {
        const cur = byLedger.get(ledger) || { ledger, debit: 0, credit: 0 };
        cur.debit += dr; cur.credit += cr;
        byLedger.set(ledger, cur);
      };
      // opening balances from the Tally ledger master, posted first so the year starts where the
      // books start; they are marked on the row so a reader can see what came in as an opening
      const openings = Array.isArray(books.openingBalances) ? books.openingBalances : [];
      for (const o of openings) {
        if (!o.ledger) continue;
        const amount = Math.abs(o.amount);
        if (o.amount < 0) add(o.ledger, amount, 0); else add(o.ledger, 0, amount);
        const row = byLedger.get(o.ledger);
        if (row) row.opening = true;
      }
      for (const v of books.vouchers.filter(v => v.fy === fy)) {
        // A voucher read from Tally carries its own ledger entries: post those, so payments, contras,
        // journals and notes land on the right ledgers instead of being re-derived from the type.
        if (Array.isArray(v.entries) && v.entries.length) {
          for (const e of v.entries) if (e.ledger) add(e.ledger, e.debit || 0, e.credit || 0);
          continue;
        }
        if (v.type === 'sales') { add('Sundry Debtors', v.total, 0); add(v.ledger, 0, v.taxable); add('Output GST', 0, v.tax); }
        if (v.type === 'purchase') { add('Purchases - Raw Material', v.taxable, 0); add('Input GST', v.tax, 0); add('Sundry Creditors', 0, v.total); }
        if (v.type === 'expense') add(v.ledger, v.total, 0);
        if (v.type === 'receipt') { add('Bank - Current', v.total, 0); add('Sundry Debtors', 0, v.total); }
      }
      const rows = [...byLedger.values()].map(r => ({ ...r, balance: r.debit - r.credit })).sort((a, b) => Math.abs(b.balance) - Math.abs(a.balance));
      return {
        rows,
        totals: {
          ledgers: rows.length,
          debit: rows.reduce((a, r) => a + r.debit, 0),
          credit: rows.reduce((a, r) => a + r.credit, 0),
          openingBalances: openings.length,
        },
      };
    },
  },
};

// Where an operation's rows came from. The label follows the read, not the probe: a gateway that
// answers the ping but returns nothing readable still leaves the rows simulated, and says why.
export async function sourceLabel(read) {
  if (read?.ok) {
    const name = read.books?.company?.name;
    return { source: 'tally', label: name ? `TallyPrime · ${name}` : 'TallyPrime', detail: read.detail };
  }
  const p = read?.probe || await probe();
  const why = read?.detail || p.detail;
  const state = !p.connected
    ? `${p.platform} not connected`
    : 'gateway answered but no readable vouchers came back';
  return { source: 'simulated', label: 'Simulated sample books', detail: `${state} — ${why}` };
}

export async function runOperation(id, args, ctx) {
  const op = OPS[id];
  if (!op) throw new Error(`unknown operation ${id}`);
  const started = Date.now();
  const merged = { ...op.args, ...(args || {}) };
  const result = await op.run({ books: ctx.books, tally: ctx.tally, ...merged });
  const src = ctx.source || await sourceLabel(ctx.tally);
  return {
    op: id,
    title: op.title,
    args: merged,
    rows: result.rows,
    totals: result.totals,
    // an operation that reads something other than the books says so itself
    source: result.source || src,
    ms: Date.now() - started,
  };
}

export { inr, requests, pick };
