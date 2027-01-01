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

One company, three financial years, generated deterministically from a fixed seed: 863 vouchers
(sales, purchases, receipts, expenses), six clients, four vendors, 68 GSTR-2B style records. The
set deliberately contains three duplicate pairs, four GST exceptions and a set of unusual entries so
each workflow has something real to find. It is not client data and it is not presented as such.

## Extending it

`lib/accounting/operations.mjs` is the seam. An operation takes arguments and returns
`{ rows, totals }`; the source label is attached by the runner. Adding a Zoho Books or Busy
connector means adding an adapter with the same shape, not touching the workflows.
