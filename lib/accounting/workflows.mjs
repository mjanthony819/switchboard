// The seven accounting workflows. Each one names the operations it needs, and composes its answer
// only from what those operations returned. No number is written that did not come back from a call.
const inr = n => new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format(Math.round(n));
const pct = n => `${n > 0 ? '+' : ''}${n.toFixed(1)}%`;

// The Produck leg of an answer: a real market-data call, cited, or an explicit "not available".
function fxFinding(fx) {
  if (!fx) return [];
  if (!fx.ok) return [`Currency conversion not available: ${fx.error || 'the catalogue returned no rate'}.`];
  return [`At the ${fx.provider} rate of ${fx.rate} ${fx.quote} per ${fx.base} on ${fx.date}, that is about ${inr(fx.converted)} ${fx.quote} [${fx.provider}].`];
}

export const WORKFLOWS = [
  {
    id: 'overdue',
    title: 'Overdue receivables',
    command: 'Find all clients with overdue payments and summarise their outstanding balances.',
    keywords: ['overdue', 'receivable', 'outstanding', 'clients owe', 'collections', 'debtors', 'due'],
    ops: ['receivables', 'clientStatus'],
    produck: ['fx'],
    fxAmount: r => r.receivables.totals.overdue,
    compose(r) {
      const rec = r.receivables, cli = r.clientStatus;
      const top = [...cli.rows].filter(x => x.oldestOverdueDays > 0).slice(0, 4);
      return {
        headline: `${inr(rec.totals.overdue)} is overdue across ${rec.totals.overdueInvoices} invoices from ${rec.totals.clients} clients.`,
        findings: [
          `${inr(rec.totals.outstanding)} is outstanding in total, of which ${inr(rec.totals.overdue)} has passed its due date.`,
          `The oldest unpaid invoice is ${rec.totals.oldestDays} days past due.`,
          ...top.map(c => `${c.client}: ${inr(c.outstanding)} outstanding, oldest ${c.oldestOverdueDays} days overdue, marked ${c.status}.`),
          ...fxFinding(r.fx),
        ],
        table: {
          caption: 'Overdue invoices, most overdue first',
          columns: ['Invoice', 'Client', 'Due', 'Overdue days', 'Outstanding'],
          rows: rec.rows.slice(0, 12).map(x => [x.invoice, x.client, x.dueDate, String(x.overdueDays), inr(x.outstanding)]),
        },
        caveats: ['Balances are as of the books\' as-of date; receipts after that date are not reflected.'],
      };
    },
  },
  {
    id: 'gst',
    title: 'GST reconciliation',
    command: 'Identify discrepancies between purchase invoices and GST records.',
    keywords: ['gst', 'gstr', '2b', 'reconcil', 'tax discrepancy', 'input credit', 'itc', 'discrepanc', 'purchase invoice'],
    ops: ['gstReconciliation'],
    compose(r) {
      const g = r.gstReconciliation;
      return {
        headline: `${g.totals.matched} of ${g.totals.purchases} purchase invoices in this year match GSTR-2B; ${g.totals.attention} need attention.`,
        findings: [
          `${g.totals.mismatched} invoice has a tax amount that differs between the books and the portal.`,
          `${g.totals.missingInPortal} purchase invoice in the books is not in GSTR-2B.`,
          `${g.totals.missingInBooks} entry in GSTR-2B has no purchase invoice in the books.`,
          `The tax difference on mismatched invoices is ${inr(g.totals.taxDifference)}.`,
        ],
        table: {
          caption: 'Reconciliation exceptions',
          columns: ['Type', 'Invoice', 'GSTIN', 'Books tax', 'Portal tax'],
          rows: g.rows.map(x => [x.kind, x.invoice, x.gstin, x.booksTax === null ? 'not in books' : inr(x.booksTax), x.gstPortalTax === null ? 'not in 2B' : inr(x.gstPortalTax)]),
        },
        caveats: ['Portal figures are the simulated GSTR-2B extract; a live run would read the filed return.'],
      };
    },
  },
  {
    id: 'duplicates',
    title: 'Duplicate transactions',
    command: 'Find duplicate transactions in the current financial year.',
    keywords: ['duplicate', 'double entry', 'same invoice twice', 'repeat'],
    ops: ['duplicates'],
    compose(r) {
      const d = r.duplicates;
      return {
        headline: `${d.totals.pairs} likely duplicate pairs were found, worth ${inr(d.totals.value)}.`,
        findings: d.rows.map(x => `${x.party}: ${inr(x.amount)} posted twice, ${x.vouchers}, ${x.gapDays} days apart.`),
        table: {
          caption: 'Suspected duplicates',
          columns: ['Client', 'Amount', 'Vouchers', 'Dates', 'Gap'],
          rows: d.rows.map(x => [x.party, inr(x.amount), x.vouchers, x.dates, `${x.gapDays} days`]),
        },
        caveats: ['Matched on client, exact amount and a three-day window. A genuine second sale of the same value would look the same, so each pair needs a human look before any reversal.'],
      };
    },
  },
  {
    id: 'expenses',
    title: 'Expense summary',
    command: 'Generate an expense summary for the last quarter.',
    keywords: ['expense', 'spend', 'cost', 'quarter', 'summary of expenses'],
    ops: ['expenseSummary'],
    compose(r) {
      const e = r.expenseSummary;
      const top = e.rows.slice(0, 3);
      return {
        headline: `${inr(e.totals.total)} of expenses across ${e.totals.ledgers} ledgers from ${e.totals.from} to ${e.totals.to}.`,
        findings: top.map(x => `${x.ledger} (${x.group}): ${inr(x.amount)} over ${x.count} vouchers.`),
        table: {
          caption: 'Expenses by ledger',
          columns: ['Ledger', 'Group', 'Vouchers', 'Amount'],
          rows: e.rows.map(x => [x.ledger, x.group, String(x.count), inr(x.amount)]),
        },
        caveats: [],
      };
    },
  },
  {
    id: 'audit',
    title: 'Unusual ledger entries',
    command: 'Identify unusual ledger entries that might require an audit.',
    keywords: ['unusual', 'anomal', 'audit', 'suspicious', 'large transaction', 'flag'],
    ops: ['unusualEntries'],
    compose(r) {
      const u = r.unusualEntries;
      return {
        headline: `${u.totals.flagged} of ${u.totals.examined} expense vouchers this year score above the review line.`,
        findings: [
          `They total ${inr(u.totals.value)}.`,
          ...u.rows.slice(0, 4).map(x => `${x.voucher} on ${x.date}, ${x.ledger}, ${inr(x.amount)} (score ${x.score}): ${x.reasons.join('; ')}.`),
        ],
        table: {
          caption: 'Entries worth a second look, largest first',
          columns: ['Voucher', 'Date', 'Ledger', 'Amount', 'Score', 'Why it was flagged'],
          rows: u.rows.map(x => [x.voucher, x.date, x.ledger, inr(x.amount), String(x.score), x.reasons.join('; ')]),
        },
        caveats: [
          `The score comes from a logistic regression over ten features of the vouchers; anything at or above ${u.totals.threshold} is listed, highest first, with the features that pushed it up.`,
          'These are review prompts, not findings of wrongdoing. Every reason is stated so the entry can be checked by hand.',
        ],
      };
    },
  },
  {
    id: 'revenue',
    title: 'Revenue across years',
    command: "Compare the company's revenue across the last three financial years.",
    keywords: ['revenue', 'turnover', 'three years', 'year on year', 'compare sales', 'growth'],
    ops: ['revenueByYear'],
    produck: ['fx'],
    fxAmount: r => r.revenueByYear.rows[r.revenueByYear.rows.length - 1].aprToDec,
    compose(r) {
      const y = r.revenueByYear;
      const last = y.rows[y.rows.length - 1];
      const prev = y.rows[y.rows.length - 2];
      return {
        headline: `Revenue is ${inr(last.aprToDec)} for April to December of ${last.fy}, ${pct(last.growth)} on the same months last year.`,
        findings: [
          ...y.rows.map(x => `${x.fy}: ${inr(x.revenue)} invoiced over ${x.months} months${x.growth === null ? '' : `, ${pct(x.growth)} April to December`}.`),
          `${prev.fy} closed at ${inr(prev.revenue)} for the full year.`,
          ...fxFinding(r.fx),
        ],
        table: {
          caption: 'Revenue by financial year',
          columns: ['Year', 'Months', 'Revenue', 'April to December', 'Growth'],
          rows: y.rows.map(x => [x.fy, String(x.months), inr(x.revenue), inr(x.aprToDec), x.growth === null ? '—' : pct(x.growth)]),
        },
        caveats: ['The current year is part-year, so growth compares April to December in each year.'],
      };
    },
  },
  {
    id: 'clientStatus',
    title: 'Client status report',
    command: 'Prepare a client-wise accounting status report.',
    keywords: ['client status', 'client-wise', 'client wise', 'status report', 'per client'],
    ops: ['clientStatus', 'receivables'],
    produck: ['fx'],
    fxAmount: r => r.clientStatus.totals.outstanding,
    compose(r) {
      const c = r.clientStatus;
      const escalate = c.rows.filter(x => x.status === 'escalate');
      return {
        headline: `${c.totals.clients} clients billed ${inr(c.totals.billed)} with ${inr(c.totals.outstanding)} still outstanding.`,
        findings: [
          escalate.length ? `${escalate.length} client${escalate.length === 1 ? '' : 's'} need escalation: ${escalate.map(x => x.client).join(', ')}.` : 'No client is past 90 days overdue.',
          ...c.rows.slice(0, 4).map(x => `${x.client}: billed ${inr(x.billed)}, received ${inr(x.received)}, outstanding ${inr(x.outstanding)}, oldest ${x.oldestOverdueDays} days.`),
          ...fxFinding(r.fx),
        ],
        table: {
          caption: 'Client-wise status',
          columns: ['Client', 'GSTIN', 'Invoices', 'Billed', 'Received', 'Outstanding', 'Status'],
          rows: c.rows.map(x => [x.client, x.gstin, String(x.invoices), inr(x.billed), inr(x.received), inr(x.outstanding), x.status]),
        },
        caveats: [],
      };
    },
  },
  {
    id: 'entity',
    title: 'Legal entity verification',
    command: 'Verify the legal entity and registration status of Infosys in the company registry.',
    keywords: ['legal entity', 'registry', 'lei', 'verify the company', 'registration status', 'gleif', 'kyc'],
    ops: [],
    produck: ['entity'],
    entityName: command => {
      const m = command.match(/(?:of|for|behind|about)\s+([A-Z][\w&.\-]*(?:\s+[A-Z][\w&.\-]*){0,4})/);
      if (m) return m[1].replace(/[.,]$/, '');
      const cap = command.match(/\b([A-Z][\w&.\-]*(?:\s+[A-Z][\w&.\-]*){1,4})\b/);
      return cap ? cap[1] : null;
    },
    compose(r) {
      const e = r.entity;
      if (!e || !e.ok) {
        return {
          headline: `The registry lookup did not return an entity${e?.error ? `: ${e.error}` : '.'}`,
          findings: [
            'The lookup went to the catalogue, which chose the service and the route. Nothing is cached and nothing is assumed.',
            ...(e?.attempts || []).slice(0, 3).map(a => `${a.provider} ${a.route}: ${a.skipped || `HTTP ${a.status}`}.`),
          ],
          table: null,
          caveats: ['A name that is not in the registry cannot be verified from it. This is not a statement about the company, only about the lookup.'],
        };
      }
      return {
        headline: `The registry returned ${e.name}${e.status ? `, status ${e.status}` : ''}${e.lei ? `, LEI ${e.lei}` : ''}.`,
        findings: [
          `Matched by name filter on the registry, through ${e.provider} (${e.route}).`,
          'A name match is not proof of identity: confirm the LEI and registered address against the client master before relying on it.',
        ],
        table: {
          caption: 'Registry record',
          columns: ['Field', 'Value'],
          rows: [['Legal name', e.name || 'not returned'], ['LEI', e.lei || 'not returned'], ['Status', e.status || 'not returned'], ['Source', `${e.provider} · ${e.route}`]],
        },
        caveats: ['One name match from a public registry. The sample books in this build are fictional, so this is a live registry lookup of the name you asked about, not of a client in the books.'],
      };
    },
  },
];

export function matchWorkflow(command) {
  const text = String(command || '').toLowerCase();
  const STRONG = ['gst', 'gstr', '2b', 'itc'];
  const scored = WORKFLOWS.map(w => {
    let score = 0;
    for (const k of w.keywords) {
      if (!text.includes(k)) continue;
      score += STRONG.includes(k) ? 3 : k.includes(' ') ? 2 : 1;
    }
    for (const word of w.title.toLowerCase().split(/\W+/)) if (word.length > 3 && text.includes(word)) score += 1;
    return { workflow: w, score };
  }).sort((a, b) => b.score - a.score);
  const best = scored[0];
  return best && best.score >= 2 ? best.workflow : null;
}
