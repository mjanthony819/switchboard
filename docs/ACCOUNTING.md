# Accounting operations

One instruction in, several accounting operations run, one answer out, every figure traceable.

## The seven workflows

| Workflow | Example instruction | Operations |
| --- | --- | --- |
| Overdue receivables | Find all clients with overdue payments and summarise their outstanding balances. | `receivables` → `clientStatus` |
| GST reconciliation | Identify discrepancies between purchase invoices and GST records. | `gstReconciliation` |
| Duplicate transactions | Find duplicate transactions in the current financial year. | `duplicates` |
| Expense summary | Generate an expense summary for the last quarter. | `expenseSummary` |
| Unusual ledger entries | Identify unusual ledger entries that might require an audit. | `unusualEntries` |
| Revenue across years | Compare the company's revenue across the last three financial years. | `revenueByYear` |
| Client status report | Prepare a client-wise accounting status report. | `clientStatus` → `receivables` |

Each workflow declares the operations it needs. The orchestrator runs them in order, streams each
one to the execution timeline, and composes the answer from what came back.

## The evidence engine

- Every operation appears in the timeline with its exact arguments, its duration, the row count and
  the source it read.
- Each entry expands to the response: totals plus the first rows, verbatim JSON.
- The answer is written from those responses only.
- A gate then extracts every standalone figure from the answer and checks it against the operation
  responses. If a figure is not in the evidence, the answer says so instead of showing it.
- If an operation returns nothing, the answer says "not available" for that part.

## Read-only by default

- Every operation in this build is a read. There is no write path in the code.
- Nothing files a GST return, alters a voucher or initiates a payment.
- Every run appends one line to `data/audit.jsonl`: timestamp, instruction, workflow, operations,
  arguments, row counts, gate result, and the approval note ("not required — every operation in this
  run reads only"). The five most recent entries are shown in the audit trail panel.

## Connected, simulated, unavailable

Three states, never blurred:

- **Connected** — the TallyPrime gateway answered. The header dot turns green and the source line
  says TallyPrime.
- **Simulated** — the gateway is not reachable. Operations read `lib/accounting/data.mjs`, a
  deterministic sample set for one company with three financial years. Every screen that shows a
  figure also shows `Data · simulated sample books` and the answer's source line repeats it.
- **Unavailable** — a workflow matched but an operation returned nothing, or no workflow matched at
  all. The answer says so and produces no figure.

## Data behind the sample books

One company, three financial years, generated deterministically from a fixed seed: 888 vouchers
(sales, purchases, receipts, expenses), six clients, four vendors, 68 GSTR-2B style records. The
set deliberately contains three duplicate pairs, four GST exceptions and 28 labelled unusual entries
across eight shapes, so each workflow has something real to find and the anomaly model has a known
answer to be measured against. Ordinary postings are generated clear of every anomaly rule. It is
not client data and it is not presented as such.

## Extending it

`lib/accounting/operations.mjs` is the seam. An operation takes arguments and returns
`{ rows, totals }`; the source label is attached by the runner. Adding a Zoho Books or Busy
connector means adding an adapter with the same shape, not touching the workflows.

## The two models

**Instruction router** (`train-router.mjs`, `router.mjs`, `router-weights.json`). Multinomial naive Bayes over word unigrams and bigrams, nine classes: the eight workflows and "not an accounting instruction". Trained on generated phrasings, held out two ways - unseen templates and hand-written messy phrasings - and measured against a keyword matcher and a majority baseline. Below 0.65 confidence the hand-written rules decide. The router chooses the workflow only; argument binding and every call stay deterministic. A workflow picked in the interface overrides it.

**Anomaly scorer** (`features.mjs`, `train-anomaly.mjs`, `anomaly.mjs`, `anomaly-weights.json`). Logistic regression over ten features of each expense voucher: amount against the ledger median, distance from that median in MADs, a round sum of 50,000 or more, a weekend posting, an amount just under the 1,00,000 approval line, a party never otherwise posted to that ledger, the same party and amount twice inside a week, a credit inside an expense ledger, a posting day the ledger does not use, and the entry's share of the ledger. Trained on the truth labels the books carry for injected anomalies; ordinary postings are generated clear of every rule so a label means what it says. Each flagged voucher is shown with the three features that pushed it up.

Both are retrainable from the repo with `node lib/accounting/train-router.mjs` and `node lib/accounting/train-anomaly.mjs`. Both weights files record the measured numbers, the baselines and the caveats; the README carries the tables.

## Importing a real GSTR-2B

`import-gstr2b.mjs` reads a GSTR-2B download and writes `data/gstr2b.json`. The parser (`gstr2b.mjs`) accepts the portal's nested shape and a flat invoice list, sums `txval` and the four tax heads per item, normalises `dd-mm-yyyy` dates, and warns about GSTINs that are not 15 characters. The reconciliation then matches on the invoice number with punctuation stripped, treats a one-rupee difference as a match, and reports the three exception kinds: tax mismatch, in books but not in 2B, in 2B but not in books. Without the file the workflow uses the built-in sample extract and labels it as simulated.
