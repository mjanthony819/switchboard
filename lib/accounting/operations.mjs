// Read-only accounting operations. Each one is a single call with explicit arguments, and returns
// rows plus a labelled source, so the timeline can show exactly what was asked and what came back.
import { requests, pick, probe } from './tally.mjs';
import { expenseFeatures, FEATURE_LABELS } from './features.mjs';
import { loadAnomalyModel, scoreRow } from './anomaly.mjs';

const inr = n => new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format(Math.round(n));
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
      const booksPurchases = books.vouchers.filter(v => v.type === 'purchase' && v.fy === fy);
      const records = books.gstRecords.filter(r => !r.invoiceId || booksPurchases.some(p => p.id === r.invoiceId));
      const matched = records.filter(r => r.status === 'matched');
      const mismatched = records.filter(r => r.status === 'tax_mismatch');
      const notInBooks = records.filter(r => r.status === 'not_in_books');
      const inBooks = new Set(records.map(r => r.invoiceId).filter(Boolean));
      const missing = booksPurchases.filter(p => !inBooks.has(p.id));
      return {
        rows: [
          ...mismatched.map(r => ({ kind: 'tax mismatch', invoice: r.invoiceId, gstin: r.gstin, booksTax: booksPurchases.find(p => p.id === r.invoiceId)?.tax ?? null, gstPortalTax: r.tax })),
          ...missing.map(p => ({ kind: 'in books, not in 2B', invoice: p.id, gstin: p.partyGstin, booksTax: p.tax, gstPortalTax: null })),
          ...notInBooks.map(r => ({ kind: 'in 2B, not in books', invoice: r.invoiceNo, gstin: r.gstin, booksTax: null, gstPortalTax: r.tax })),
        ],
        totals: {
          purchases: booksPurchases.length, matched: matched.length, mismatched: mismatched.length,
          attention: mismatched.length + missing.length + notInBooks.length,
          missingInPortal: missing.length, missingInBooks: notInBooks.length,
          taxDifference: mismatched.reduce((a, r) => a + Math.abs((booksPurchases.find(p => p.id === r.invoiceId)?.tax ?? 0) - r.tax), 0),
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
      for (const v of books.vouchers.filter(v => v.fy === fy)) {
        if (v.type === 'sales') { add('Sundry Debtors', v.total, 0); add(v.ledger, 0, v.taxable); add('Output GST', 0, v.tax); }
        if (v.type === 'purchase') { add('Purchases - Raw Material', v.taxable, 0); add('Input GST', v.tax, 0); add('Sundry Creditors', 0, v.total); }
        if (v.type === 'expense') add(v.ledger, v.total, 0);
        if (v.type === 'receipt') { add('Bank - Current', v.total, 0); add('Sundry Debtors', 0, v.total); }
      }
      const rows = [...byLedger.values()].map(r => ({ ...r, balance: r.debit - r.credit })).sort((a, b) => Math.abs(b.balance) - Math.abs(a.balance));
      return { rows, totals: { ledgers: rows.length, debit: rows.reduce((a, r) => a + r.debit, 0), credit: rows.reduce((a, r) => a + r.credit, 0) } };
    },
  },
};

// Where an operation's rows came from. The Tally path is real code; it only runs when the
// gateway actually answers, and the label says which one produced the rows.
export async function sourceLabel() {
  const p = await probe();
  return p.connected
    ? { source: 'tally', label: 'TallyPrime', detail: p.detail }
    : { source: 'simulated', label: 'Simulated sample books', detail: `${p.platform}: ${p.state.replace('_', ' ')} — ${p.detail}` };
}

export async function runOperation(id, args, ctx) {
  const op = OPS[id];
  if (!op) throw new Error(`unknown operation ${id}`);
  const started = Date.now();
  const merged = { ...op.args, ...(args || {}) };
  const result = await op.run({ books: ctx.books, tally: ctx.tally, ...merged });
  const src = await sourceLabel();
  return {
    op: id,
    title: op.title,
    args: merged,
    rows: result.rows,
    totals: result.totals,
    source: src,
    ms: Date.now() - started,
  };
}

export { inr, requests, pick };
