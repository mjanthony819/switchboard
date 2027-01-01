// End-to-end check of the Tally path without a Tally install: a stand-in gateway on a local port
// answers the same two envelopes TallyPrime answers, with the fixture bodies. This proves the
// wiring (read -> operations -> label -> gate). It is not evidence that a real install was read.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';

const vouchersXml = await readFile(new URL('../../data/tally-fixture.xml', import.meta.url), 'utf8');
const ledgersXml = await readFile(new URL('../../data/tally-ledgers-fixture.xml', import.meta.url), 'utf8');

let requests = 0;
const server = createServer((req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    requests++;
    const isLedgers = /List of Ledgers/.test(body);
    res.writeHead(200, { 'Content-Type': 'text/xml' });
    res.end(isLedgers ? ledgersXml : vouchersXml);
  });
});
await new Promise(r => server.listen(9123, '127.0.0.1', r));

process.env.TALLY_HOST = '127.0.0.1';
process.env.TALLY_PORT = '9123';
process.env.TALLY_TIMEOUT_MS = '2000';

const { readBooks } = await import('./tally.mjs');
const { runCommand } = await import('./run.mjs');

let pass = 0, fail = 0;
const check = (n, c, got) => { if (c) { pass++; console.log('  ok   ' + n); } else { fail++; console.log('  FAIL ' + n + '  got: ' + JSON.stringify(got)); } };

const read = await readBooks();
check('gateway read succeeds', read.ok === true, read.detail);
check('vouchers came through the gateway', read.books?.vouchers?.length === 7, read.books?.vouchers?.length);
check('company name read from the response', read.books?.company?.name === 'Fixture Components Pvt Ltd', read.books?.company?.name);
check('probe, vouchers and ledger master all requested', requests === 3, requests);

const run = await runCommand('who owes me');
check('run labels the rows as TallyPrime, with the company', run.source.source === 'tally' && /Fixture Components/.test(run.source.label), run.source);
check('the answer uses the live invoice, not the sample book', /56,200/.test(JSON.stringify(run.answer)), JSON.stringify(run.answer).slice(0, 200));
check('the evidence gate still passes on live rows', run.gate.ok === true, run.gate.unsupported);
check('every operation inherits the tally source', run.ops.filter(o => o.op === 'receivables' || o.op === 'clientStatus').every(o => o.source?.source === 'tally'), run.ops.map(o => [o.op, o.source?.source]));

server.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
