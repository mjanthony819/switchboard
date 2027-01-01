// TallyPrime connector. Written against Tally's documented integration interface:
//   - HTTP/XML gateway: TallyPrime listens on port 9000 and answers POSTed XML envelopes.
//   - ODBC: TallyPrime exposes a 32-bit ODBC driver (TallyODBC) for SQL-style reads.
// Both are real interfaces; this module talks to the XML gateway and documents the ODBC path.
// Nothing here pretends a gateway exists: probe() reports what it actually found.

const HOST = process.env.TALLY_HOST || '127.0.0.1';
const PORT = Number(process.env.TALLY_PORT || 9000);
const TIMEOUT_MS = Number(process.env.TALLY_TIMEOUT_MS || 1500);

export const endpoint = `http://${HOST}:${PORT}`;

// The envelope TallyPrime expects. TDL collection requests are sent as one XML document.
export function envelope(reportName, { from = '20260401', to = '20270101', extra = '' } = {}) {
  return `<ENVELOPE>
  <HEADER>
    <TALLYREQUEST>Export Data</TALLYREQUEST>
  </HEADER>
  <BODY>
    <EXPORTDATA>
      <REQUESTDESC>
        <REPORTNAME>${reportName}</REPORTNAME>
        <STATICVARIABLES>
          <SVFROMDATE TYPE="Date">${from}</SVFROMDATE>
          <SVTODATE TYPE="Date">${to}</SVTODATE>
          <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
          ${extra}
        </STATICVARIABLES>
      </REQUESTDESC>
    </EXPORTDATA>
  </BODY>
</ENVELOPE>`;
}

export async function send(xml) {
  const started = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'text/xml; charset=utf-8' },
      body: xml,
      signal: ctrl.signal,
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, ms: Date.now() - started, text };
  } catch (e) {
    const cause = e.cause?.code || e.code;
    const why = e.name === 'AbortError'
      ? `no response within ${TIMEOUT_MS} ms`
      : cause === 'ECONNREFUSED' ? `connection refused at ${endpoint}`
      : e.message;
    return { ok: false, status: 0, ms: Date.now() - started, error: why };
  } finally {
    clearTimeout(timer);
  }
}

// What the UI shows on every screen. Cached briefly so a page load does not hammer the port.
let probeCache = { at: 0, value: null };
export async function probe({ force = false } = {}) {
  if (!force && probeCache.value && Date.now() - probeCache.at < 15000) return probeCache.value;
  const r = await send(envelope('List of Companies'));
  const connected = Boolean(r.ok && /<ENVELOPE|<COMPANY|<DATA/i.test(r.text || ''));
  const value = {
    platform: 'TallyPrime',
    interface: 'HTTP/XML gateway',
    endpoint,
    odbc: 'TallyODBC (32-bit) — documented alternative, see docs/TALLY.md',
    connected,
    state: connected ? 'connected' : 'not_connected',
    detail: connected
      ? `Gateway answered in ${r.ms} ms`
      : r.error || `No TallyPrime gateway answered at ${endpoint} (HTTP ${r.status || 'n/a'})`,
    checkedAt: new Date().toISOString(),
    latencyMs: r.ms,
  };
  probeCache = { at: Date.now(), value };
  return value;
}

// Minimal Tally XML reader: pull the tags we ask for out of the response.
export function pick(text, tag) {
  const out = [];
  const re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'gi');
  let m;
  while ((m = re.exec(text || ''))) out.push(m[1].trim());
  return out;
}

export function attr(text, tag, name) {
  const re = new RegExp(`<${tag}[^>]*\\b${name}="([^"]*)"`, 'i');
  const m = re.exec(text || '');
  return m ? m[1] : null;
}

export const requests = {
  ledgers: (range) => envelope('List of Ledgers', range),
  vouchers: (range) => envelope('List of Vouchers', range),
  outstandingReceivables: (range) => envelope('Outstanding Receivables', range),
  outstandingPayables: (range) => envelope('Outstanding Payables', range),
  trialBalance: (range) => envelope('Trial Balance', range),
  profitAndLoss: (range) => envelope('Profit & Loss A/c', range),
  balanceSheet: (range) => envelope('Balance Sheet', range),
  gstSummary: (range) => envelope('GST Summary', range),
};

// ---------------------------------------------------------------------------------------------
// Reading vouchers. The gateway answers a collection export with one <VOUCHER> per voucher, each
// carrying its ledger entries and, when bill-wise details are kept, its bill allocations.
// ---------------------------------------------------------------------------------------------

// A collection export asks Tally for a named collection of vouchers and the fields we need.
export function voucherEnvelope({ from = '20260401', to = '20270101' } = {}) {
  return `<ENVELOPE>
  <HEADER>
    <TALLYREQUEST>Export Data</TALLYREQUEST>
    <TYPE>Collection</TYPE>
    <ID>SwitchboardVouchers</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        <SVFROMDATE TYPE="Date">${from}</SVFROMDATE>
        <SVTODATE TYPE="Date">${to}</SVTODATE>
        <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
      </STATICVARIABLES>
      <TDL>
        <TDLMESSAGE>
          <COLLECTION NAME="SwitchboardVouchers" ISMODIFY="No">
            <TYPE>Voucher</TYPE>
            <FETCH>Date,VoucherTypeName,VoucherNumber,PartyLedgerName,Amount,Narration,
                   AllLedgerEntries.LedgerName,AllLedgerEntries.Amount,
                   BillAllocations.Name,BillAllocations.BillType,BillAllocations.Amount,
                   BillAllocations.BillCreditPeriod</FETCH>
          </COLLECTION>
        </TDLMESSAGE>
      </TDL>
    </DESC>
  </BODY>
</ENVELOPE>`;
}

const VOUCHER_TYPE = {
  sales: 'sales', 'sales voucher': 'sales', purchase: 'purchase', 'purchase voucher': 'purchase',
  receipt: 'receipt', payment: 'payment', journal: 'journal', contra: 'contra',
  'credit note': 'creditNote', 'debit note': 'debitNote',
  expense: 'expense', 'expenses': 'expense',
};

const tidy = s => String(s || '').replace(/\s+/g, ' ').trim();
const unescapeXml = s => String(s || '')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const num = v => {
  const n = Number(String(v ?? '').replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) ? n : 0;
};
const isoDate = (v) => {
  const s = String(v || '').trim();
  let m = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/.exec(s);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return null;
};
const addDays = (dateStr, days) => {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
const fyOf = (date) => {
  const y = Number(date.slice(0, 4)), m = Number(date.slice(5, 7));
  const start = m >= 4 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
};

// Split a voucher block into its ledger entries and bill allocations.
function entries(block) {
  const out = [];
  const re = /<ALLLEDGERENTRIES\.LIST>([\s\S]*?)<\/ALLLEDGERENTRIES\.LIST>/gi;
  let m;
  while ((m = re.exec(block))) {
    const b = m[1];
    out.push({
      ledger: unescapeXml(tidy(pick(b, 'LEDGERNAME')[0] || '')),
      amount: num(pick(b, 'AMOUNT')[0]),
      negative: /yes/i.test(pick(b, 'ISDEEMEDPOSITIVE')[0] || ''),
    });
  }
  return out;
}
function bills(block) {
  const out = [];
  const re = /<BILLALLOCATIONS\.LIST>([\s\S]*?)<\/BILLALLOCATIONS\.LIST>/gi;
  let m;
  while ((m = re.exec(block))) {
    const b = m[1];
    out.push({
      name: unescapeXml(tidy(pick(b, 'NAME')[0] || '')),
      type: unescapeXml(tidy(pick(b, 'BILLTYPE')[0] || '')),
      amount: num(pick(b, 'AMOUNT')[0]),
      creditDays: num(pick(b, 'BILLCREDITPERIOD')[0]) || null,
    });
  }
  return out;
}

const GST_LEDGER = /(cgst|sgst|igst|output gst|input gst|gst)/i;

// The ledger master says which group each ledger sits under, which is how a journal or payment
// voucher is recognised as an expense posting rather than an adjustment.
const EXPENSE_GROUP = /expense|expenses|cost of|purchase|finance cost/i;
export function parseLedgers(xml) {
  const ledgers = new Map();
  const re = /<LEDGER\b[^>]*>([\s\S]*?)<\/LEDGER>/gi;
  let m;
  while ((m = re.exec(xml || ''))) {
    // the ledger name is an attribute on the element in Tally's export, and a child tag in others
    const name = unescapeXml(tidy(attr(m[0], 'LEDGER', 'NAME') || pick(m[1], 'NAME')[0] || ''));
    const parent = unescapeXml(tidy(pick(m[1], 'PARENT')[0] || attr(m[1], 'PARENT', 'NAME') || ''));
    // a party ledger carries its GSTIN in its own registration block, not on the voucher
    const gstin = unescapeXml(tidy(
      pick(m[1], 'GSTIN')[0] || pick(m[1], 'PARTYGSTIN')[0] ||
      attr(m[1], 'GSTIN', 'VALUE') || ''
    )).toUpperCase() || null;
    // a ledger's opening balance comes from the same master; Tally signs a debit balance negative,
    // the same convention it uses on voucher entries
    const openingRaw = pick(m[1], 'OPENINGBALANCE')[0];
    const opening = openingRaw === undefined ? null : num(openingRaw);
    if (name) ledgers.set(name.toLowerCase(), { name, parent, gstin, opening });
  }
  return ledgers;
}
// accepts either the old name -> parent map or the name -> { parent, gstin } map
const parentOf = (groups, name) => {
  const v = groups.get(String(name).toLowerCase());
  return typeof v === 'string' ? v : (v && v.parent) || null;
};
const gstinOf = (groups, name) => {
  const v = groups.get(String(name).toLowerCase());
  return (v && typeof v === 'object' && v.gstin) || null;
};
const isExpenseLedger = (name, groups) => {
  if (!name) return false;
  const parent = parentOf(groups, name);
  return parent ? EXPENSE_GROUP.test(parent) : false;
};

// Parse the gateway's voucher XML into the flat voucher rows the operations read.
// Anything the file does not carry is recorded in `warnings` rather than guessed.
export function parseVouchers(xml, { ledgerGroups = new Map() } = {}) {
  const vouchers = [];
  const warnings = [];
  const blocks = [];
  const re = /<VOUCHER\b[^>]*>([\s\S]*?)<\/VOUCHER>/gi;
  let m;
  while ((m = re.exec(xml || ''))) blocks.push(m[1]);
  if (!blocks.length) {
    // some exports wrap rows in <DATA><TALLYMESSAGE> without the VOUCHER tag; try the inner rows
    const inner = /<TALLYMESSAGE\b[^>]*>([\s\S]*?)<\/TALLYMESSAGE>/gi;
    while ((m = inner.exec(xml || ''))) {
      const chunk = m[1];
      const inner2 = /<VOUCHER\b[^>]*>([\s\S]*?)<\/VOUCHER>/gi;
      let k;
      while ((k = inner2.exec(chunk))) blocks.push(k[1]);
    }
  }
  if (!blocks.length) warnings.push('no <VOUCHER> elements in the response');

  let missingDueDates = 0;
  for (const block of blocks) {
    const date = isoDate(pick(block, 'DATE')[0]);
    const rawType = unescapeXml(tidy(pick(block, 'VOUCHERTYPENAME')[0] || ''));
    const type = VOUCHER_TYPE[rawType.toLowerCase()] || null;
    if (!date) { warnings.push(`voucher skipped: unreadable date "${pick(block, 'DATE')[0] || ''}"`); continue; }
    if (!type) { warnings.push(`voucher type "${rawType}" is not one of the nine workflows this build reads`); continue; }
    const party = unescapeXml(tidy(pick(block, 'PARTYLEDGERNAME')[0] || '')) || null;
    const amount = Math.abs(num(pick(block, 'AMOUNT')[0]));
    const led = entries(block);
    const tax = led.filter(e => GST_LEDGER.test(e.ledger)).reduce((a, e) => a + Math.abs(e.amount), 0);
    const nonTax = led.filter(e => !GST_LEDGER.test(e.ledger));
    const ledger = (nonTax.find(e => e.ledger && e.ledger !== party) || nonTax[0] || {}).ledger || null;
    const total = amount || nonTax.reduce((a, e) => a + Math.abs(e.amount), 0);
    const billList = bills(block);
    const creditDays = billList.find(b => b.creditDays)?.creditDays || null;
    let dueDate = null;
    if (creditDays) dueDate = addDays(date, creditDays);
    else { dueDate = addDays(date, 30); missingDueDates++; }
    // A journal, payment or contra that debits an expense ledger is an expense posting; the type
    // stays visible on the row so nothing is lost by the reclassification.
    const postedAs = type;
    const kind = (type === 'journal' || type === 'payment' || type === 'contra') && isExpenseLedger(ledger, ledgerGroups)
      ? 'expense' : type;
    vouchers.push({
      id: unescapeXml(tidy(pick(block, 'VOUCHERNUMBER')[0] || '')) || `T-${vouchers.length + 1}`,
      type: kind, postedAs, date, party,
      partyGstin: gstinOf(ledgerGroups, party),
      ledger,
      taxable: Math.max(0, total - tax),
      tax,
      total,
      dueDate,
      dueDateBasis: creditDays ? 'bill credit period in Tally' : 'assumed 30 days: Tally carries no due date for this voucher',
      fy: fyOf(date),
      source: 'tally',
      narration: unescapeXml(tidy(pick(block, 'NARRATION')[0] || '')) || null,
      bills: billList,
      // Tally marks a debit side with ISDEEMEDPOSITIVE Yes and carries the amount negative; keep the
      // entries as they came so the trial balance posts the voucher instead of re-deriving it
      entries: led.map(e => ({ ledger: e.ledger, debit: e.negative ? Math.abs(e.amount) : 0, credit: e.negative ? 0 : Math.abs(e.amount) })),
    });
  }
  if (missingDueDates) warnings.push(`${missingDueDates} voucher(s) carry no due date in Tally; 30 days assumed and labelled on each row`);

  // Receipts that name the invoice they settle reduce that invoice's outstanding balance.
  const settled = new Map();
  for (const v of vouchers) {
    // a receipt settles a bill; a credit note against the same bill reduces it just as much
    if (v.type !== 'receipt' && v.type !== 'creditNote') continue;
    for (const b of v.bills) {
      if (!b.name) continue;
      settled.set(b.name.toLowerCase(), (settled.get(b.name.toLowerCase()) || 0) + Math.abs(b.amount));
    }
  }
  for (const v of vouchers) {
    if (v.type !== 'sales') continue;
    const paid = settled.get(v.id.toLowerCase()) || 0;
    const own = v.bills.length ? Math.abs(v.bills.reduce((a, b) => a + b.amount, 0)) : v.total;
    v.outstanding = Math.max(0, Math.round((v.bills.length ? own : v.total) - paid));
  }
  return { vouchers, warnings };
}

// The books object the operations expect, assembled from parsed vouchers.
export function toBooks(vouchers, { company = null, warnings = [], ledgerIndex = new Map() } = {}) {
  const gstinFor = (name) => vouchers.find(v => v.party === name && v.partyGstin)?.partyGstin || null;
  const clients = [...new Set(vouchers.filter(v => v.type === 'sales' && v.party).map(v => v.party))]
    .map(name => ({ name, gstin: gstinFor(name), creditDays: null, state: null }));
  const vendors = [...new Set(vouchers.filter(v => v.type === 'purchase' && v.party).map(v => v.party))]
    .map(name => ({ name, gstin: gstinFor(name), state: null }));
  const expenseLedgers = [...new Set(vouchers.filter(v => v.type === 'expense' && v.ledger).map(v => v.ledger))]
    .map(ledger => ({ ledger, group: null, base: null, months: null }));
  const gstRecords = vouchers
    .filter(v => v.type === 'purchase')
    .map(v => ({ invoiceNo: v.id, gstin: v.partyGstin, taxable: v.taxable, tax: v.tax, invoiceId: v.id, invoiceDate: v.date }));
  const dates = vouchers.map(v => v.date).sort();
  const ledgerGroupsOut = [...ledgerIndex.entries()]
    .filter(([, v]) => v && typeof v === 'object' && v.parent)
    .map(([, v]) => ({ ledger: v.name, group: v.parent }));
  const openingBalances = [...ledgerIndex.entries()]
    .filter(([, v]) => v && typeof v === 'object' && v.opening !== null && v.opening !== undefined && v.opening !== 0)
    .map(([ledger, v]) => ({ ledger: v.name || ledger, amount: v.opening }));
  return {
    company: company || { name: null, gstin: null, state: null, fy: dates.length ? fyOf(dates[dates.length - 1]) : null },
    clients, vendors, expenseLedgers, vouchers, gstRecords, openingBalances, ledgerGroups: ledgerGroupsOut,
    meta: {
      source: 'tally',
      label: 'TallyPrime',
      note: warnings.length ? warnings.join('; ') : 'Read from the TallyPrime gateway.',
      asOf: dates.length ? dates[dates.length - 1] : null,
    },
  };
}

// Read the books over the gateway. Returns ok:false with a reason instead of falling back silently;
// the caller decides what to show.
export async function readBooks({ from = '20260401', to = '20270101' } = {}) {
  const p = await probe();
  if (!p.connected) return { ok: false, detail: p.detail, probe: p };
  const r = await send(voucherEnvelope({ from, to }));
  if (!r.ok) return { ok: false, detail: r.error || `gateway answered HTTP ${r.status}`, probe: p, ms: r.ms };
  const ledgerResponse = await send(envelope('List of Ledgers', { from, to }));
  const ledgerGroups = ledgerResponse.ok ? parseLedgers(ledgerResponse.text) : new Map();
  const parsed = parseVouchers(r.text, { ledgerGroups });
  if (!parsed.vouchers.length) {
    return { ok: false, detail: `gateway answered but no readable vouchers came back (${parsed.warnings[0] || 'empty response'})`, probe: p, ms: r.ms, warnings: parsed.warnings };
  }
  const company = unescapeXml(tidy(pick(r.text, 'COMPANYNAME')[0] || '')) || null;
  return {
    ok: true, ms: r.ms, probe: p,
    books: toBooks(parsed.vouchers, { company: company ? { name: company, gstin: null, state: null, fy: null } : null, warnings: parsed.warnings, ledgerIndex: ledgerGroups }),
    warnings: parsed.warnings,
    detail: `${parsed.vouchers.length} vouchers read over the gateway in ${r.ms} ms`,
  };
}
