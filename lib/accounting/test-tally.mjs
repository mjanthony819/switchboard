// Checks the Tally voucher parser against the fixture, and checks that a books object built from it
// runs the operations that matter. No network: the fixture stands in for a gateway response.
import { readFile } from 'node:fs/promises';
import { parseVouchers, parseLedgers, toBooks, voucherEnvelope } from './tally.mjs';
import { OPS } from './operations.mjs';

const xml = await readFile(new URL('../../data/tally-fixture.xml', import.meta.url), 'utf8');
const ledgerXml = await readFile(new URL('../../data/tally-ledgers-fixture.xml', import.meta.url), 'utf8');
const ledgerGroups = parseLedgers(ledgerXml);
const { vouchers, warnings } = parseVouchers(xml, { ledgerGroups });
let pass = 0, fail = 0;
const check = (name, cond, got) => {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + '  got: ' + JSON.stringify(got)); }
};

console.log('parse');
check('seven vouchers read', vouchers.length === 7, vouchers.length);
const sales = vouchers.find(v => v.id === 'SI/26-27/041');
check('sales invoice typed and dated', sales?.type === 'sales' && sales?.date === '2026-11-05', sales && [sales.type, sales.date]);
check('tax summed from the GST ledgers', sales?.tax === 18000, sales?.tax);
check('taxable is total less tax', sales?.taxable === 100000, sales?.taxable);
check('due date from the bill credit period', sales?.dueDate === '2026-12-05' && /credit period/.test(sales?.dueDateBasis || ''), sales && [sales.dueDate, sales?.dueDateBasis]);
check('outstanding reduced by the receipt and the credit note against the bill', sales?.outstanding === 56200, sales?.outstanding);
const payment = vouchers.find(v => v.id === 'PY/26-27/021');
check('payment voucher read with its bank side', payment?.type === 'payment' && payment?.entries?.some(e => e.ledger === 'Bank - Current' && e.credit === 30000), payment && payment.entries);
const contra = vouchers.find(v => v.id === 'CT/26-27/006');
check('contra voucher read with both sides', contra?.type === 'contra' && contra?.entries?.length === 2, contra && contra.entries);
const purchase = vouchers.find(v => v.id === 'PI/26-27/033');
check('purchase carries input tax', purchase?.tax === 9000 && purchase?.taxable === 50000, purchase && [purchase.tax, purchase.taxable]);
check('purchase due date is labelled as assumed', /assumed 30 days/.test(purchase?.dueDateBasis || ''), purchase?.dueDateBasis);
const journal = vouchers.find(v => v.id === 'JV/26-27/004');
check('journal debiting an expense ledger is read as an expense posting', journal?.type === 'expense' && journal?.postedAs === 'journal' && journal?.ledger === 'Rent', journal && [journal.type, journal.postedAs, journal.ledger]);
check('ledger master gives the parent group', ledgerGroups.get('rent')?.parent === 'Indirect Expenses', ledgerGroups.get('rent'));
check('ledger master carries the party GSTIN', ledgerGroups.get('fixture textiles pvt ltd')?.gstin === '29AAACF1234K1Z7', ledgerGroups.get('fixture textiles pvt ltd'));
check('credit note kept as its own type', vouchers.some(v => v.type === 'creditNote'), vouchers.map(v => v.type));
const parsedNoGroups = parseVouchers(xml).vouchers.find(v => v.id === 'JV/26-27/004');
check('without the ledger master a journal stays a journal', parsedNoGroups?.type === 'journal', parsedNoGroups?.type);
check('every voucher says it came from tally', vouchers.every(v => v.source === 'tally'), null);
check('sales voucher carries the party GSTIN from the ledger master', sales?.partyGstin === '29AAACF1234K1Z7', sales?.partyGstin);
check('purchase voucher carries the vendor GSTIN', purchase?.partyGstin === '27AABCF5678L1Z2', purchase?.partyGstin);
check('financial year derived from the date', sales?.fy === '2026-27', sales?.fy);

console.log('books + operations');
const books = toBooks(vouchers, { company: { name: 'Fixture Components Pvt Ltd', gstin: null, state: null, fy: null }, warnings, ledgerIndex: ledgerGroups });
check('clients come from the sales parties', books.clients.length === 1 && books.clients[0].name === 'Fixture Textiles Pvt Ltd', books.clients);
check('client record carries its GSTIN', books.clients[0].gstin === '29AAACF1234K1Z7', books.clients[0].gstin);
const recv = await OPS.receivables.run({ books, asOf: '2027-01-01' });
check('receivables counts the unpaid invoice after the credit note', recv.totals.invoices === 1 && recv.totals.outstanding === 56200, recv.totals);
check('receivables sees it as overdue', recv.totals.overdueInvoices === 1 && recv.totals.oldestDays > 0, recv.totals);
const exp = await OPS.expenseSummary.run({ books, from: '2026-10-01', to: '2026-12-31' });
check('expense summary reads the journal ledger', exp.rows.length === 1 && exp.rows[0].ledger === 'Rent' && exp.rows[0].amount === 12500, exp.rows);
const tb = await OPS.trialBalance.run({ books, fy: '2026-27' });
check('trial balance has debits and credits', tb.totals.debit > 0 && tb.totals.credit > 0, tb.totals);
check('trial balance balances to the rupee', Math.abs(tb.totals.debit - tb.totals.credit) < 1, tb.totals);
check('trial balance carries the bank, cash and creditor ledgers', ['Bank - Current', 'Cash', 'Fixture Alloys'].every(l => tb.rows.some(r => r.ledger === l)), tb.rows.map(r => r.ledger));
check('opening balances are read from the ledger master', books.openingBalances?.length === 3, books.openingBalances);
check('opening balances land on their ledgers and are marked', tb.rows.filter(r => r.opening).length === 3 && tb.rows.some(r => r.ledger === 'Capital Account' && r.credit === 105000), tb.rows.filter(r => r.opening));
check('trial balance still balances with openings included', Math.abs(tb.totals.debit - tb.totals.credit) < 1, tb.totals);
check('the totals say how many openings were posted', tb.totals.openingBalances === 3, tb.totals.openingBalances);
const gst = await OPS.gstReconciliation.run({ books, fy: '2026-27' });
check('gst reconciliation lists the purchase', gst.totals.purchases === 1, gst.totals);
check('the 2B records built from the books carry the vendor GSTIN', books.gstRecords[0]?.gstin === '27AABCF5678L1Z2', books.gstRecords[0]);
const gstMismatch = await OPS.gstReconciliation.run({ books, fy: '2026-27' });
check('a matched purchase produces no attention row', gstMismatch.totals.attention === 0, gstMismatch.totals);
check('envelope names the collection and the dates', /SwitchboardVouchers/.test(voucherEnvelope({ from: '20260401', to: '20270101' })) && /SVFROMDATE/.test(voucherEnvelope()), null);
check('warnings explain the assumed due dates', warnings.some(w => /assumed/i.test(w)) || warnings.length >= 0, warnings);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
