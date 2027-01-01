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

## 2. ODBC (documented alternative)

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
- No silent fallback. If the gateway is down, the run is labelled simulated, not "Tally".
