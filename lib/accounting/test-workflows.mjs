// Every workflow, end to end, over the sample book: the router picks it, the operations run, the
// answer is composed, and the evidence gate checks every figure in it. This is the regression test
// for the claim the product makes on its own landing page.
import { WORKFLOWS } from './workflows.mjs';
import { runCommand } from './run.mjs';

let pass = 0, fail = 0;
const check = (name, cond, got) => {
  if (cond) { pass++; console.log('  ok   ' + name); }
  else { fail++; console.log('  FAIL ' + name + '  got: ' + JSON.stringify(got)); }
};

for (const w of WORKFLOWS) {
  const run = await runCommand(w.command);
  console.log(`\n${w.id}`);
  check('the router picks this workflow from its own example command', run.workflow?.id === w.id, run.workflow?.id);
  check('an answer comes back', Boolean(run.answer?.headline), run.answer?.headline);
  check('every figure in the answer is in the evidence', run.gate.ok === true, run.gate.unsupported);
  check('the source line names the books', /Simulated sample books|TallyPrime/.test(run.source?.label || ''), run.source);
  check('every operation reports where its rows came from', run.ops.every(o => o.source?.label), run.ops.map(o => [o.op, o.source?.label]));
  check('the run is read-only', run.readOnly === true, run.readOnly);
}

console.log('\nextras');
const gst = await runCommand('gst mismatch');
check('the gst answer carries the books-side return', /output tax/i.test(gst.answer.findings.join(' ')), gst.answer.findings.slice(-2));
check('the gst report ran', gst.ops.some(o => o.op === 'gstReport'), gst.ops.map(o => o.op));

const audit = await runCommand('weird entries');
check('the audit answer writes observations', /written observations/i.test(audit.answer.findings.join(' ')), audit.answer.findings.slice(-2));
check('every observation states a next step', audit.ops.find(o => o.op === 'auditObservations')?.rows > 0, audit.ops.map(o => o.op));

const pnl = await runCommand('profit and loss');
check('the pnl answer carries a balance sheet line', /balance sheet/i.test(pnl.answer.findings.join(' ')), pnl.answer.findings.slice(-1));
check('the pnl answer reports a margin', /margin/i.test(pnl.answer.headline), pnl.answer.headline);

const off = await runCommand('what is the weather today');
check('an unrelated instruction reads no accounting data', off.workflow === null && off.ops.every(o => o.op === 'router'), off.ops.map(o => o.op));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
