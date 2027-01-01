# TallyPrime connector

Switchboard reads accounting data through TallyPrime's own integration interfaces. There are two,
and both are implemented or documented here rather than invented.

## 1. HTTP/XML gateway (implemented)

TallyPrime ships an HTTP gateway that listens on port 9000 when it is running with the gateway
enabled. You POST an XML envelope and it answers with XML.

- Endpoint: `http://127.0.0.1:9000` (override with `TALLY_HOST` / `TALLY_PORT`)
- Method: `POST`
- Content type: `text/xml`
- Request: an `<ENVELOPE>` with `<TALLYREQUEST>Export Data</TALLYREQUEST>` and a `<REPORTNAME>`
- Reports used: `List of Ledgers`, `List of Vouchers`, `Outstanding Receivables`,
  `Outstanding Payables`, `Trial Balance`, `Profit & Loss A/c`, `Balance Sheet`, `GST Summary`

`lib/accounting/tally.mjs` builds that envelope, sends it, and parses the response tags. Nothing in
the module assumes the gateway is there:

```
GET /api/status  ->  { "tally": { "state": "not_connected",
                                  "detail": "connection refused at http://127.0.0.1:9000" } }
```

The probe runs on every page load and is what the status line in the header shows. When it reports
`not_connected`, the operations read the simulated sample books instead, and every screen says so.

### To point it at a real install

1. In TallyPrime: F1 → Settings → Connectivity → enable the HTTP gateway, keep port 9000.
2. Open the company whose books you want read.
3. Start Switchboard with `TALLY_HOST`/`TALLY_PORT` if they differ from the defaults.
4. Reload the page: the header should read `TallyPrime · connected` and the data source should
   switch from "Simulated sample books" to "TallyPrime".

Until step 4 actually happens, the app keeps saying not connected. It never guesses.

## 2. Reading the books, not just pinging the gateway

A probe only proves the port answers. `readBooks()` sends a second request — a collection export
named `SwitchboardVouchers` — and turns the `<VOUCHER>` rows into the same flat vouchers the
operations already read, so a connected install actually feeds the numbers.

What is read from each voucher: date, voucher type, voucher number, party ledger, amount, ledger
entries, bill allocations and narration. From those:

- **Type** — Sales, Purchase, Receipt, Payment, Journal, Contra, Credit Note, Debit Note. A journal,
  payment or contra whose debit ledger sits under an expense group in the ledger master is treated
  as an expense posting; the original type stays on the row as `postedAs`.
- **Tax** — summed from the CGST/SGST/IGST ledgers on the voucher; taxable is total less tax.
- **Outstanding** — from bill-wise allocations: a sales invoice's outstanding is its bill amount
  less what receipts *and credit notes* allocated against that bill have settled. Without bill-wise
  details the invoice total is used.
- **Ledger entries** — every voucher keeps its own debit and credit entries exactly as Tally sent
  them, so the trial balance posts the voucher rather than re-deriving it from the type. Payments,
  contras, journals and notes therefore land on the right ledgers and the trial balance balances to
  the rupee over a real book.
- **Due date** — the bill credit period when Tally carries one; otherwise 30 days, and every such row
  says `dueDateBasis: "assumed 30 days: Tally carries no due date for this voucher"`.
- **Opening balances** — read from the same ledger master (`OPENINGBALANCE`), signed the way Tally
  signs it (negative is a debit), and posted first in the trial balance with the row marked `opening`
  so it is clear which figures came in as an opening rather than from a voucher.
- **Party GSTIN** — read from the ledger master (`LEDGSTREGDETAILS.LIST` → `GSTIN`), because Tally keeps
  it on the party ledger, not on the voucher. Client and vendor records carry it, and so do the
  GSTR-2B rows the reconciliation compares against.

The label follows the read, not the probe. `sourceLabel()` reports `TallyPrime · <company>` only when
rows actually came back over the gateway; a gateway that answers but returns nothing readable leaves
the run labelled "Simulated sample books" with the reason shown. Before this, a connected gateway
would have labelled the sample book as TallyPrime, which was wrong.

Tests, no Tally install needed:

```
node lib/accounting/test-tally.mjs        # 36 checks: parser, GSTIN, entries, openings, operations over a fixture
node lib/accounting/test-tally-live.mjs   # 8 checks: a stand-in gateway on a local port, end to end
```

`data/tally-fixture.xml` and `data/tally-ledgers-fixture.xml` mirror the documented response shapes.
They are fixtures, not captured traffic, and every name in them is invented.

## 3. ODBC (documented alternative)

TallyPrime also ships a 32-bit ODBC driver (`TallyODBC`). It exposes the company data as SQL
tables and views (`$Ledger`, `$Voucher`, `$Group`, `$Company`), so a reporting layer can query it
directly instead of parsing XML.

- Driver: `TallyODBC64_9000` (64-bit builds) or `TallyODBC_9000` (32-bit)
- DSN example: `Driver={TallyODBC64_9000};Server=127.0.0.1;Port=9000`
- A 32-bit driver needs a 32-bit client; a 64-bit Node process cannot load it directly, which is
  why the XML gateway is the default path here.

This build does not query ODBC. The path is documented so the connector can be extended without
changing the operation layer: `operations.mjs` only needs a `rows` array per operation.

## What the connector does not do

- No writes. There is no voucher-creation, no master alteration, no GST filing, no payment.
- No credentials. The gateway is local; nothing is stored.
- No silent fallback. If the gateway is down, or answers with nothing readable, the run is labelled simulated and says why.
- No GSTIN when the ledger master is silent: if a party ledger has no registration block in Tally, its
  rows carry `partyGstin: null` rather than a guessed number.
