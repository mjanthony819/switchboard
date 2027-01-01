// Reads a GSTR-2B file as the GST portal downloads it, and turns it into the rows the
// reconciliation needs. The portal's shape is nested (docdata.b2b[].inv[].itms[].itm_det); a flat
// list of invoices is accepted too, so a spreadsheet export can be fed in without reshaping it.

const num = v => {
  const n = Number(String(v ?? 0).replace(/,/g, ''));
  return Number.isFinite(n) ? n : 0;
};

// "01-01-2027", "2027-01-01" and "01/01/2027" all mean the same day
export function normaliseDate(d) {
  const s = String(d || '').trim();
  let m = s.match(/^(\d{2})-(\d{2})-(\d{4})$/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  m = s.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return s;
  return null;
}

const normInvoice = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

function invoiceTax(inv) {
  let taxable = 0, tax = 0;
  const items = inv.itms || inv.items || [];
  for (const it of items) {
    const det = it.itm_det || it;
    taxable += num(det.txval ?? det.taxable_value ?? det.taxable);
    tax += num(det.camt ?? det.cgst) + num(det.samt ?? det.sgst) + num(det.iamt ?? det.igst) + num(det.csamt ?? det.cess);
  }
  if (!items.length) {
    taxable = num(inv.txval ?? inv.taxable ?? inv.taxableValue);
    tax = num(inv.tax ?? inv.totalTax) || (num(inv.cgst) + num(inv.sgst) + num(inv.igst));
  }
  return { taxable, tax };
}

// Returns { records, meta, warnings } or throws with a readable reason.
export function parseGstr2b(input) {
  const doc = typeof input === 'string' ? JSON.parse(input) : input;
  const warnings = [];
  const records = [];
  const push = (gstin, inv) => {
    const invoiceNo = inv.inum || inv.invoiceNo || inv.invoice_number || inv.number;
    if (!invoiceNo) { warnings.push('an invoice without a number was skipped'); return; }
    const { taxable, tax } = invoiceTax(inv);
    records.push({
      gstin: String(inv.ctin || gstin || '').toUpperCase(),
      invoiceNo: String(invoiceNo),
      invoiceDate: normaliseDate(inv.dt || inv.invoiceDate || inv.date),
      taxable, tax,
      supplier: inv.trdnm || inv.supplier || null,
    });
  };

  const b2b = doc?.data?.docdata?.b2b || doc?.docdata?.b2b || doc?.b2b;
  if (Array.isArray(b2b)) {
    for (const supplier of b2b) {
      const gstin = supplier.ctin || supplier.gstin;
      for (const inv of supplier.inv || supplier.invoices || []) push(gstin, inv);
    }
  } else if (Array.isArray(doc)) {
    for (const inv of doc) push(inv.gstin || inv.ctin, inv);
  } else if (Array.isArray(doc?.invoices)) {
    for (const inv of doc.invoices) push(inv.gstin || inv.ctin, inv);
  } else {
    throw new Error('this file does not look like a GSTR-2B download: no b2b invoices found');
  }

  const gstins = [...new Set(records.map(r => r.gstin).filter(Boolean))];
  for (const g of gstins) if (g.length !== 15) warnings.push(`GSTIN ${g} is not 15 characters`);
  return {
    records,
    warnings,
    meta: {
      gstin: doc.gstin || doc?.data?.gstin || null,
      period: doc.rtnprd || doc?.data?.rtnprd || doc?.ret_period || null,
      generatedOn: doc.gendt || doc?.data?.gendt || null,
      count: records.length,
      taxTotal: Math.round(records.reduce((a, r) => a + r.tax, 0)),
      taxableTotal: Math.round(records.reduce((a, r) => a + r.taxable, 0)),
    },
  };
}

export const matchKey = normInvoice;
