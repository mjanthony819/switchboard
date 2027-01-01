// Simulated sample books for one company, three financial years. Every figure here is generated
// deterministically so the same command always produces the same answer, and every screen that
// shows it is labelled "simulated". Nothing in this file touches a real TallyPrime install.

const seed = 20270101;
function rng() {
  let s = seed;
  return () => {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    return s / 0x7fffffff;
  };
}

const CLIENTS = [
  { name: 'Sunrise Textiles Pvt Ltd', gstin: '29AABCS1234C1Z5', creditDays: 30, state: 'Karnataka' },
  { name: 'Meridian Polymers LLP', gstin: '27AACFM5678D1Z2', creditDays: 45, state: 'Maharashtra' },
  { name: 'Kaveri Traders', gstin: '29AAFCK9012E1Z8', creditDays: 30, state: 'Karnataka' },
  { name: 'Northline Logistics', gstin: '07AAGCN3456F1Z1', creditDays: 30, state: 'Delhi' },
  { name: 'Bluepeak Systems', gstin: '29AABCB7890G1Z4', creditDays: 60, state: 'Karnataka' },
  { name: 'Deccan Hardware', gstin: '36AADCD2345H1Z9', creditDays: 30, state: 'Telangana' },
];

const VENDORS = [
  { name: 'Shakti Steel & Alloys', gstin: '29AAGCS4567K1Z3', state: 'Karnataka' },
  { name: 'Peninsular Packaging', gstin: '32AAECP7890L1Z7', state: 'Kerala' },
  { name: 'Veda Chemicals', gstin: '24AAFCV1234M1Z6', state: 'Gujarat' },
  { name: 'Arun Transport Co', gstin: '29AAFCA5678N1Z4', state: 'Karnataka' },
];

const EXPENSE_LEDGERS = [
  { ledger: 'Rent', group: 'Indirect Expenses', base: 85000, months: 12 },
  { ledger: 'Salaries', group: 'Indirect Expenses', base: 640000, months: 12 },
  { ledger: 'Power & Fuel', group: 'Direct Expenses', base: 42000, months: 12 },
  { ledger: 'Freight Outward', group: 'Direct Expenses', base: 68000, months: 12 },
  { ledger: 'Professional Fees', group: 'Indirect Expenses', base: 25000, months: 4 },
  { ledger: 'Bank Charges', group: 'Indirect Expenses', base: 3200, months: 12 },
  { ledger: 'Interest on Term Loan', group: 'Finance Costs', base: 48000, months: 12 },
];

const pad = n => String(n).padStart(2, '0');
const iso = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
const round = n => Math.round(n);

function fyStart(fy) { return Number(fy.slice(0, 4)); }
// a plain posting never lands on a weekend: it moves back to the Friday before
function weekdaySafe(dateStr) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  const day = d.getUTCDay();
  if (day === 6) d.setUTCDate(d.getUTCDate() - 1);
  if (day === 0) d.setUTCDate(d.getUTCDate() - 2);
  return d.toISOString().slice(0, 10);
}
function addDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function makeVouchers() {
  const rand = rng();
  const vouchers = [];
  let seq = 1;
  const id = (prefix) => `${prefix}-${String(seq++).padStart(4, '0')}`;

  // three years of sales, purchases and expenses; the current year is part-year
  const years = [
    { fy: '2024-25', months: [4, 5, 6, 7, 8, 9, 10, 11, 12, 1, 2, 3], scale: 1.0 },
    { fy: '2025-26', months: [4, 5, 6, 7, 8, 9, 10, 11, 12, 1, 2, 3], scale: 1.18 },
    { fy: '2026-27', months: [4, 5, 6, 7, 8, 9, 10, 11, 12], scale: 1.31 },
  ];

  for (const year of years) {
    const startYear = fyStart(year.fy);
    for (const month of year.months) {
      const calendarYear = month >= 4 ? startYear : startYear + 1;

      for (const client of CLIENTS) {
        const invoices = 1 + Math.floor(rand() * 2);
        for (let i = 0; i < invoices; i++) {
          const day = 3 + Math.floor(rand() * 24);
          const date = iso(calendarYear, month, day);
          const amount = round((45000 + rand() * 260000) * year.scale);
          const interState = client.state !== 'Karnataka';
          const taxRate = 0.18;
          const taxable = amount;
          const tax = round(taxable * taxRate);
          const total = taxable + tax;
          vouchers.push({
            id: id('SI'), type: 'sales', date, party: client.name, partyGstin: client.gstin,
            ledger: interState ? 'Sales - Inter State' : 'Sales - Domestic',
            taxable, tax, total, dueDate: addDays(date, client.creditDays),
            taxSplit: interState ? { igst: tax, cgst: 0, sgst: 0 } : { igst: 0, cgst: tax / 2, sgst: tax / 2 },
            fy: year.fy, source: 'simulated',
          });
        }
      }

      for (const vendor of VENDORS) {
        if (rand() > 0.55) continue;
        const day = 4 + Math.floor(rand() * 22);
        const date = iso(calendarYear, month, day);
        const taxable = round((28000 + rand() * 190000) * year.scale);
        const tax = round(taxable * 0.18);
        vouchers.push({
          id: id('PI'), type: 'purchase', date, party: vendor.name, partyGstin: vendor.gstin,
          ledger: 'Purchases - Raw Material', taxable, tax, total: taxable + tax,
          fy: year.fy, source: 'simulated',
        });
      }

      for (const e of EXPENSE_LEDGERS) {
        if (e.months < 12 && month > 3) continue;
        let amount = round(e.base * (0.92 + rand() * 0.16) * (month === 3 && e.ledger === 'Salaries' ? 1.09 : 1));
        // ordinary postings stay clear of the anomaly rules, so a truth label means what it says:
        // no round fifty-thousands, and nothing in the 95,000-99,999 band under the approval line
        if (amount % 50000 === 0) amount += 137;
        if (amount >= 95000 && amount < 100000) amount += 2600;
        vouchers.push({
          id: id('EV'), type: 'expense', date: weekdaySafe(iso(calendarYear, month, 28)), party: null,
          ledger: e.ledger, group: e.group, taxable: amount, tax: 0, total: amount,
          fy: year.fy, source: 'simulated',
        });
      }
    }
  }

  // receipts against the older sales invoices, allocated oldest first per client
  for (const client of CLIENTS) {
    const invoices = vouchers.filter(v => v.type === 'sales' && v.party === client.name)
      .sort((a, b) => a.date.localeCompare(b.date));
    let budget = 1;
    for (const inv of invoices) {
      const age = (Date.parse('2027-01-01') - Date.parse(inv.date)) / 86400000;
      const payRatio = age > 210 ? 1 : age > 120 ? 0.82 : age > 60 ? 0.45 : age > 30 ? 0.18 : 0;
      const received = round(inv.total * Math.min(1, payRatio * (0.75 + budget * 0.35)));
      inv.received = received;
      inv.outstanding = inv.total - received;
      if (received > 0) {
        vouchers.push({
          id: id('RC'), type: 'receipt', date: addDays(inv.date, Math.min(200, Math.round(age * 0.7) || 12)),
          party: client.name, ledger: 'Bank - Current', taxable: received, tax: 0, total: received,
          against: inv.id, fy: inv.fy, source: 'simulated',
        });
      }
    }
  }

  // three deliberate duplicate pairs in the current year: same client, same amount, two days apart
  const currentYearSales = vouchers.filter(v => v.type === 'sales' && v.fy === '2026-27');
  const dupSources = [currentYearSales[4], currentYearSales[11], currentYearSales[19]].filter(Boolean);
  dupSources.forEach((v, i) => {
    const copy = { ...v, id: id('SI'), date: addDays(v.date, 2), duplicateOf: v.id, source: 'simulated', taxSplit: { ...v.taxSplit } };
    copy.received = 0;
    copy.outstanding = copy.total;
    vouchers.push(copy);
  });

  // A labelled set of unusual entries in the current year. Each one carries the rule it breaks, so
  // the anomaly model can be trained and tested against a known answer instead of against itself.
  const ANOMALIES = [
    // round sums at or above 100,000
    ['round_sum', iso(2026, 5, 17), 'Professional Fees', 'Indirect Expenses', 450000, null],
    ['round_sum', iso(2026, 7, 14), 'Repairs & Maintenance', 'Indirect Expenses', 250000, null],
    ['round_sum', iso(2026, 9, 8), 'Freight Outward', 'Direct Expenses', 300000, null],
    ['round_sum', iso(2026, 10, 6), 'Power & Fuel', 'Direct Expenses', 150000, null],
    ['round_sum', iso(2026, 12, 2), 'Professional Fees', 'Indirect Expenses', 500000, null],
    // posted on a weekend
    ['weekend', iso(2026, 6, 6), 'Bank Charges', 'Indirect Expenses', 24800, null],
    ['weekend', iso(2026, 8, 15), 'Repairs & Maintenance', 'Indirect Expenses', 38500, null],
    ['weekend', iso(2026, 11, 22), 'Freight Outward', 'Direct Expenses', 52300, null],
    ['weekend', iso(2026, 4, 4), 'Power & Fuel', 'Direct Expenses', 41800, null],
    // far above what the ledger normally carries
    ['far_above_median', iso(2026, 6, 19), 'Rent', 'Indirect Expenses', 340000, null],
    ['far_above_median', iso(2026, 10, 21), 'Bank Charges', 'Indirect Expenses', 42000, null],
    ['far_above_median', iso(2026, 12, 9), 'Interest on Term Loan', 'Finance Costs', 260000, null],
    // just under a 100,000 approval line
    ['just_under', iso(2026, 5, 12), 'Professional Fees', 'Indirect Expenses', 99500, null],
    ['just_under', iso(2026, 8, 11), 'Repairs & Maintenance', 'Indirect Expenses', 99000, null],
    ['just_under', iso(2026, 11, 5), 'Freight Outward', 'Direct Expenses', 98500, null],
    ['just_under', iso(2026, 12, 16), 'Power & Fuel', 'Direct Expenses', 99900, null],
    // a party that never otherwise appears against that ledger
    ['rare_pairing', iso(2026, 7, 23), 'Rent', 'Indirect Expenses', 88000, 'Veda Chemicals'],
    ['rare_pairing', iso(2026, 9, 17), 'Salaries', 'Indirect Expenses', 712000, 'Arun Transport Co'],
    ['rare_pairing', iso(2026, 10, 28), 'Bank Charges', 'Indirect Expenses', 8600, 'Peninsular Packaging'],
    ['rare_pairing', iso(2026, 11, 13), 'Interest on Term Loan', 'Finance Costs', 61000, 'Shakti Steel & Alloys'],
    // the same amount to the same party twice inside a week
    ['repeat_amount', iso(2026, 6, 10), 'Repairs & Maintenance', 'Indirect Expenses', 74500, 'Arun Transport Co'],
    ['repeat_amount', iso(2026, 6, 12), 'Repairs & Maintenance', 'Indirect Expenses', 74500, 'Arun Transport Co'],
    ['repeat_amount', iso(2026, 9, 22), 'Professional Fees', 'Indirect Expenses', 64000, 'Peninsular Packaging'],
    ['repeat_amount', iso(2026, 9, 25), 'Professional Fees', 'Indirect Expenses', 64000, 'Peninsular Packaging'],
    // a credit note sitting inside an expense ledger
    ['credit_in_expense', iso(2026, 8, 27), 'Power & Fuel', 'Direct Expenses', -38600, null],
    ['credit_in_expense', iso(2026, 12, 21), 'Freight Outward', 'Direct Expenses', -27400, null],
    // posted on a day the ledger never uses
    ['odd_posting_day', iso(2026, 5, 2), 'Salaries', 'Indirect Expenses', 651000, null],
    ['odd_posting_day', iso(2026, 10, 3), 'Rent', 'Indirect Expenses', 84300, null],
  ];
  for (const [kind, date, ledger, group, amount, party] of ANOMALIES) {
    vouchers.push({
      id: id('EV'), type: 'expense', date, party, ledger, group,
      taxable: amount, tax: 0, total: amount, fy: '2026-27', source: 'simulated', anomaly: kind,
    });
  }

  return vouchers.sort((a, b) => a.date.localeCompare(b.date));
}

// GSTR-2B style purchase records: most match the books, a few do not.
function makeGstRecords(vouchers) {
  const purchases = vouchers.filter(v => v.type === 'purchase');
  const records = purchases.map((v, i) => {
    const variant = i % 17;
    if (variant === 3) return { invoiceId: v.id, gstin: v.partyGstin, invoiceNo: v.id, taxable: v.taxable, tax: round(v.tax * 0.72), status: 'tax_mismatch', source: 'simulated' };
    if (variant === 8) return { invoiceId: v.id, gstin: v.partyGstin, invoiceNo: v.id, taxable: v.taxable, tax: v.tax, status: 'matched', source: 'simulated' };
    if (variant === 11) return null; // missing from 2B
    return { invoiceId: v.id, gstin: v.partyGstin, invoiceNo: v.id, taxable: v.taxable, tax: v.tax, status: 'matched', source: 'simulated' };
  }).filter(Boolean);

  // two records in 2B that never reached the books
  records.push(
    { invoiceId: null, gstin: '24AAFCV1234M1Z6', invoiceNo: 'VC/26-27/0891', taxable: 142000, tax: 25560, status: 'not_in_books', source: 'simulated' },
    { invoiceId: null, gstin: '29AAGCS4567K1Z3', invoiceNo: 'SS/26-27/1204', taxable: 96500, tax: 17370, status: 'not_in_books', source: 'simulated' },
  );
  return records;
}

let cache = null;
export function books() {
  if (cache) return cache;
  const vouchers = makeVouchers();
  cache = {
    company: { name: 'Asteria Components Pvt Ltd', gstin: '29AABCA1122B1Z3', state: 'Karnataka', fy: '2026-27' },
    clients: CLIENTS,
    vendors: VENDORS,
    expenseLedgers: EXPENSE_LEDGERS,
    vouchers,
    gstRecords: makeGstRecords(vouchers),
    meta: {
      source: 'simulated',
      label: 'Simulated sample books',
      note: 'Generated deterministically for this demo. Not a live TallyPrime connection and not real client data.',
      asOf: '2027-01-01',
    },
  };
  return cache;
}
