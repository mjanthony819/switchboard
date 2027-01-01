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

  gstReport: {
    title: 'GST reporting',
    args: { fy: '2026-27' },
    async run({ books, fy }) {
      const inFy = books.vouchers.filter(v => v.fy === fy);
      const months = new Map();
      const bucket = (m) => {
        const cur = months.get(m) || {
          month: m, outwardTaxable: 0, outputTax: 0, igst: 0, cgst: 0, sgst: 0,
          inwardTaxable: 0, inputTax: 0, invoices: 0, purchases: 0,
        };
        months.set(m, cur);
        return cur;
      };
      for (const v of inFy) {
        const m = v.date.slice(0, 7);
        if (v.type === 'sales') {
          const b = bucket(m);
          b.outwardTaxable += v.taxable; b.outputTax += v.tax; b.invoices++;
          const split = v.taxSplit || {};
          b.igst += split.igst || 0; b.cgst += split.cgst || 0; b.sgst += split.sgst || 0;
        }
        if (v.type === 'purchase') {
          const b = bucket(m);
          b.inwardTaxable += v.taxable; b.inputTax += v.tax; b.purchases++;
        }
      }
      const rows = [...months.values()].sort((a, b) => a.month.localeCompare(b.month))
        .map(b => ({ ...b, netPayable: Math.round(b.outputTax - b.inputTax) }));
      const totals = {
        outwardTaxable: rows.reduce((a, r) => a + r.outwardTaxable, 0),
        outputTax: rows.reduce((a, r) => a + r.outputTax, 0),
        inputTax: rows.reduce((a, r) => a + r.inputTax, 0),
        netPayable: rows.reduce((a, r) => a + r.netPayable, 0),
        // rounded here, not at display time: the gate compares the figure shown with the figure held
        igst: Math.round(rows.reduce((a, r) => a + r.igst, 0)),
        cgst: Math.round(rows.reduce((a, r) => a + r.cgst, 0)),
        sgst: Math.round(rows.reduce((a, r) => a + r.sgst, 0)),
        months: rows.length,
        invoices: rows.reduce((a, r) => a + r.invoices, 0),
        purchases: rows.reduce((a, r) => a + r.purchases, 0),
      };
      // the split must add up to the output tax, or the report is wrong and should say so
      const splitSum = Math.round(totals.igst + totals.cgst + totals.sgst);
      return {
        rows,
        totals: { ...totals, splitCheck: Math.abs(splitSum - Math.round(totals.outputTax)) <= 2 },
        caveats: [
          'This is a books-side summary in the shape of GSTR-1 and GSTR-3B, computed from the sales and purchase vouchers. It is not a filed return and nothing here is submitted anywhere.',
        ],
      };
    },
  },

  auditObservations: {
    title: 'Audit observations',
    args: { fy: '2026-27' },
    async run({ books, fy, prior = {} }) {
      const unusual = prior.unusualEntries;
      const duplicates = prior.duplicates;
      const inFy = books.vouchers.filter(v => v.fy === fy);
      const observations = [];
      const push = (o) => observations.push({ id: `OBS-${observations.length + 1}`, ...o });
      const flagged = unusual?.rows || [];
      if (flagged.length) {
        const value = flagged.reduce((a, r) => a + r.amount, 0);
        push({
          severity: 'medium',
          area: 'Expense postings',
          finding: `${flagged.length} expense vouchers score above the review line, totalling ${inr(value)}.`,
          evidence: flagged.slice(0, 3).map(r => `${r.voucher} on ${r.date}: ${r.ledger}, ${inr(r.amount)} (${r.reasons.join('; ')})`).join(' | '),
          vouchers: flagged.slice(0, 3).map(r => r.voucher),
          nextStep: 'Pull the vouchers and the approval behind them before accepting the postings.',
        });
      }
      const pairs = duplicates?.rows || [];
      if (pairs.length) {
        push({
          severity: 'high',
          area: 'Duplicate postings',
          finding: `${pairs.length} pairs look like the same invoice posted twice, worth ${inr(pairs.reduce((a, r) => a + r.amount, 0))}.`,
          evidence: pairs.slice(0, 3).map(r => `${r.party} ${inr(r.amount)}, ${r.vouchers}, ${r.gapDays} days apart`).join(' | '),
          vouchers: pairs.slice(0, 3).flatMap(r => r.vouchers.split(' / ')),
          nextStep: 'Confirm with the billing copies; a genuine second sale of the same value looks identical.',
        });
      }
      // round-sum sales invoices above a lakh: a common shape for a plug or an estimate
      const roundSales = inFy.filter(v => v.type === 'sales' && v.total >= 100000 && v.total % 100000 === 0);
      if (roundSales.length) {
        push({
          severity: 'low',
          area: 'Revenue recognition',
          finding: `${roundSales.length} sales invoices are exact round lakhs above 1,00,000.`,
          evidence: roundSales.slice(0, 3).map(v => `${v.id} on ${v.date}: ${inr(v.total)}`).join(' | '),
          vouchers: roundSales.slice(0, 3).map(v => v.id),
          nextStep: 'Check the underlying order and dispatch documents for these invoices.',
        });
      }
      // purchases in the last week of the year: cut-off risk
      const fyEnd = inFy.length ? inFy.map(v => v.date).sort().slice(-1)[0] : null;
      const cutOff = fyEnd ? inFy.filter(v => v.type === 'purchase' && v.date >= fyEnd.slice(0, 4) + '-12-25') : [];
      if (cutOff.length) {
        push({
          severity: 'medium',
          area: 'Cut-off',
          finding: `${cutOff.length} purchase vouchers are dated in the last week of the books, worth ${inr(cutOff.reduce((a, v) => a + v.total, 0))}.`,
          evidence: cutOff.slice(0, 3).map(v => `${v.id} on ${v.date}: ${inr(v.total)}`).join(' | '),
          vouchers: cutOff.slice(0, 3).map(v => v.id),
          nextStep: 'Check the goods receipt dates: a purchase billed before year end but received after it belongs to the next period.',
        });
      }
      // debtors past their credit period, aged into buckets
      const asOf = '2027-01-01';
      const openSales = inFy.filter(v => v.type === 'sales' && (v.outstanding || 0) > 0);
      const aged = openSales.map(v => ({ id: v.id, party: v.party, due: v.dueDate, days: Math.max(0, day(v.dueDate, asOf)), amount: v.outstanding }));
      const over90 = aged.filter(a => a.days > 90);
      if (over90.length) {
        push({
          severity: 'medium',
          area: 'Receivables ageing',
          finding: `${over90.length} invoices worth ${inr(over90.reduce((a, r) => a + r.amount, 0))} are more than 90 days past their due date.`,
          evidence: over90.slice(0, 3).map(r => `${r.id} (${r.party}) due ${r.due}, ${r.days} days old, ${inr(r.amount)}`).join(' | '),
          vouchers: over90.slice(0, 3).map(r => r.id),
          nextStep: 'Confirm the balance with the client and check whether a provision is needed.',
        });
      }
      // GST charged at something other than the rate the invoice implies
      const offRate = inFy.filter(v => (v.type === 'sales' || v.type === 'purchase') && v.taxable > 0)
        .map(v => ({ ...v, implied: Number(((v.tax / v.taxable) * 100).toFixed(2)) }))
        .filter(v => Math.abs(v.implied - 18) > 0.5);
      if (offRate.length) {
        push({
          severity: 'medium',
          area: 'GST rate',
          finding: `${offRate.length} vouchers carry tax at a rate other than 18%.`,
          evidence: offRate.slice(0, 3).map(v => `${v.id}: tax ${inr(v.tax)} on ${inr(v.taxable)}, ${v.implied}%`).join(' | '),
          vouchers: offRate.slice(0, 3).map(v => v.id),
          nextStep: 'Check the HSN or SAC on each line: a mixed-rate invoice is fine, a wrong rate is not.',
        });
      }
      return {
        rows: observations,
        totals: {
          observations: observations.length,
          high: observations.filter(o => o.severity === 'high').length,
          medium: observations.filter(o => o.severity === 'medium').length,
          low: observations.filter(o => o.severity === 'low').length,
          vouchersCited: [...new Set(observations.flatMap(o => o.vouchers))].length,
        },
        caveats: [
          'Each observation states the evidence it rests on and the step that would settle it. None of them asserts fraud or misstatement.',
        ],
      };
    },
  },

  profitAndLoss: {
    title: 'Profit and loss',
    args: { fy: '2026-27' },
    async run({ books, fy }) {
      const inFy = books.vouchers.filter(v => v.fy === fy);
      const income = new Map(), spend = new Map();
      const bump = (map, key, amount, group) => {
        const cur = map.get(key) || { ledger: key, group: group || null, amount: 0 };
        cur.amount += amount;
        map.set(key, cur);
      };
      for (const v of inFy) {
        if (v.type === 'sales') bump(income, v.ledger || 'Sales', v.taxable, 'Sales Accounts');
        if (v.type === 'creditNote') bump(income, v.ledger || 'Sales returns', -v.taxable, 'Sales Accounts');
        if (v.type === 'purchase') bump(spend, v.ledger || 'Purchases', v.taxable, 'Purchase Accounts');
        if (v.type === 'debitNote') bump(spend, v.ledger || 'Purchase returns', -v.taxable, 'Purchase Accounts');
        if (v.type === 'expense') bump(spend, v.ledger || 'Expenses', v.total, v.group || 'Indirect Expenses');
      }
      const incomeRows = [...income.values()].sort((a, b) => b.amount - a.amount);
      const spendRows = [...spend.values()].sort((a, b) => b.amount - a.amount);
      const revenue = incomeRows.reduce((a, r) => a + r.amount, 0);
      const purchases = spendRows.filter(r => /purchase/i.test(r.group || '')).reduce((a, r) => a + r.amount, 0);
      const expenses = spendRows.filter(r => !/purchase/i.test(r.group || '')).reduce((a, r) => a + r.amount, 0);
      const grossProfit = revenue - purchases;
      const netProfit = grossProfit - expenses;
      // quarter by quarter, because a year-end total hides the shape of the year
      const quarters = ['Q1', 'Q2', 'Q3', 'Q4'].map((q, i) => {
        const months = [4 + i * 3, 5 + i * 3, 6 + i * 3].map(m => (m > 12 ? m - 12 : m));
        const inQ = inFy.filter(v => months.includes(Number(v.date.slice(5, 7))));
        const rev = inQ.filter(v => v.type === 'sales').reduce((a, v) => a + v.taxable, 0)
          - inQ.filter(v => v.type === 'creditNote').reduce((a, v) => a + v.taxable, 0);
        const exp = inQ.filter(v => v.type === 'purchase').reduce((a, v) => a + v.taxable, 0)
          + inQ.filter(v => v.type === 'expense').reduce((a, v) => a + v.total, 0);
        return { quarter: q, revenue: rev, expenses: exp, profit: rev - exp };
      });
      return {
        rows: [
          ...incomeRows.map(r => ({ ...r, side: 'income' })),
          ...spendRows.map(r => ({ ...r, side: 'expense' })),
        ],
        totals: {
          revenue, purchases, grossProfit, expenses, netProfit,
          margin: revenue ? Number(((netProfit / revenue) * 100).toFixed(1)) : 0,
          incomeLedgers: incomeRows.length, expenseLedgers: spendRows.length,
        },
        quarters,
      };
    },
  },

  balanceSheet: {
    title: 'Balance sheet',
    args: { fy: '2026-27' },
    async run({ books, fy }) {
      const inFy = books.vouchers.filter(v => v.fy === fy);
      // Which side a ledger sits on comes from its Tally group when the ledger master was read.
      const groups = new Map((books.ledgerGroups || []).map(g => [String(g.ledger).toLowerCase(), g.group]));
      const ASSET = /bank|cash|debtor|asset|stock|inventor|advance|deposit|loan \(asset\)/i;
      const LIABILITY = /capital|creditor|liabilit|duties|tax|provision|loan|reserve|equity/i;
      const byLedger = new Map();
      const add = (ledger, dr, cr, group) => {
        const cur = byLedger.get(ledger) || { ledger, group: group || null, debit: 0, credit: 0 };
        cur.debit += dr; cur.credit += cr;
        byLedger.set(ledger, cur);
      };
      const withEntries = inFy.some(v => Array.isArray(v.entries) && v.entries.length);
      if (withEntries) {
        for (const o of books.openingBalances || []) {
          if (o.amount < 0) add(o.ledger, Math.abs(o.amount), 0, groups.get(String(o.ledger).toLowerCase()));
          else add(o.ledger, 0, Math.abs(o.amount), groups.get(String(o.ledger).toLowerCase()));
        }
        for (const v of inFy) {
          if (!Array.isArray(v.entries)) continue;
          for (const e of v.entries) if (e.ledger) add(e.ledger, e.debit || 0, e.credit || 0, groups.get(String(e.ledger).toLowerCase()));
        }
      } else {
        // The sample book carries no capital, loan or fixed-asset ledgers, so this statement is what
        // those books can actually support, and the caveat says so.
        const outstanding = inFy.filter(v => v.type === 'sales').reduce((a, v) => a + (v.outstanding || 0), 0);
        const purchases = inFy.filter(v => v.type === 'purchase');
        const receipts = inFy.filter(v => v.type === 'receipt').reduce((a, v) => a + v.total, 0);
        const outputTax = inFy.filter(v => v.type === 'sales').reduce((a, v) => a + v.tax, 0);
        const inputTax = purchases.reduce((a, v) => a + v.tax, 0);
        add('Sundry Debtors', outstanding, 0, 'Current Assets');
        add('Bank - Current', receipts, 0, 'Bank Accounts');
        add('Sundry Creditors', 0, purchases.reduce((a, v) => a + v.total, 0) - receipts, 'Current Liabilities');
        const gst = outputTax - inputTax;
        if (gst >= 0) add('GST payable', 0, gst, 'Duties & Taxes'); else add('GST credit receivable', -gst, 0, 'Current Assets');
      }
      const rows = [...byLedger.values()].map(r => {
        const balance = r.debit - r.credit;
        const group = r.group || '';
        const side = ASSET.test(group) ? 'asset' : LIABILITY.test(group) ? 'liability' : (balance >= 0 ? 'asset' : 'liability');
        return { ...r, balance, side, group: group || null };
      }).filter(r => Math.abs(r.balance) >= 1);
      const assets = rows.filter(r => r.side === 'asset');
      const liabilities = rows.filter(r => r.side === 'liability');
      return {
        rows: [...assets, ...liabilities],
        totals: {
          assets: assets.reduce((a, r) => a + Math.abs(r.balance), 0),
          liabilities: liabilities.reduce((a, r) => a + Math.abs(r.balance), 0),
          ledgers: rows.length,
          complete: withEntries,
        },
        caveats: withEntries ? [] : ['This sample book has no capital, loan or fixed-asset ledgers, so the statement shows only debtors, creditors, bank and GST. It is not a complete balance sheet.'],
      };
    },
  },

  transactionSummary: {
    title: 'Transaction summary',
    args: { from: '2026-10-01', to: '2026-12-31' },
    async run({ books, from, to }) {
      const rows = books.vouchers.filter(v => inRange(v, from, to));
      const byType = new Map(), byMonth = new Map(), byParty = new Map();
      for (const v of rows) {
        const t = byType.get(v.type) || { type: v.type, count: 0, value: 0 };
        t.count++; t.value += v.total; byType.set(v.type, t);
        const m = byMonth.get(v.date.slice(0, 7)) || { month: v.date.slice(0, 7), count: 0, value: 0 };
        m.count++; m.value += v.total; byMonth.set(v.date.slice(0, 7), m);
        if (v.party) {
          const p = byParty.get(v.party) || { party: v.party, count: 0, value: 0 };
          p.count++; p.value += v.total; byParty.set(v.party, p);
        }
      }
      const types = [...byType.values()].sort((a, b) => b.value - a.value);
      const months = [...byMonth.values()].sort((a, b) => a.month.localeCompare(b.month));
      const parties = [...byParty.values()].sort((a, b) => b.value - a.value);
      return {
        rows: months.map(m => ({ month: m.month, vouchers: m.count, value: m.value })),
        totals: {
          vouchers: rows.length,
          value: rows.reduce((a, v) => a + v.total, 0),
          types: types.length, parties: parties.length,
          from, to,
          busiestMonth: months.length ? months.slice().sort((a, b) => b.count - a.count)[0].month : null,
        },
        byType: types,
        topParties: parties.slice(0, 5),
      };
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
  const result = await op.run({ books: ctx.books, tally: ctx.tally, prior: ctx.prior || {}, ...merged });
  const src = ctx.source || await sourceLabel(ctx.tally);
  // any other field the operation returned (quarters, byType, caveats) travels with it, so a
  // workflow can compose from it without the operation being re-run
  const extra = {};
  for (const [k, v] of Object.entries(result)) {
    if (k === 'rows' || k === 'totals' || k === 'source') continue;
    extra[k] = v;
  }
  return {
    ...extra,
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
