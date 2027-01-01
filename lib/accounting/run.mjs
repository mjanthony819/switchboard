// The accounting orchestrator: match the instruction, run the operations it needs, compose one
// answer from what came back, check every number against that evidence, and write the audit line.
import { appendFile, mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { books } from './data.mjs';
import { readBooks } from './tally.mjs';
import { runOperation, sourceLabel } from './operations.mjs';
import { WORKFLOWS, matchWorkflow } from './workflows.mjs';
import { fxRate, entityLookup, entitiesLookup } from './produck-steps.mjs';
import { propose } from './router.mjs';

const AUDIT_DIR = new URL('../../data/', import.meta.url);
const AUDIT_FILE = new URL('audit.jsonl', AUDIT_DIR);

const norm = s => String(s).replace(/[₹,]/g, '');

// Standalone figures only: an identifier like GSTR-2B or a date like 2026-10-01 is not a financial
// number, so it is not gated. Everything that reads as money or a count is.
const FIGURE = /(?<![\w\-.])(\d[\d,]*(?:\.\d+)?)(?![\w\-.])/g;
function figures(text) {
  const out = [];
  for (const m of norm(text).matchAll(FIGURE)) out.push(m[1].replace(/,/g, ''));
  return out;
}

export function gate(answerText, evidence) {
  const allowed = new Set(figures(JSON.stringify(evidence)));
  const numbers = figures(answerText);
  const unsupported = [...new Set(numbers.filter(n => !allowed.has(n)))];
  return { ok: unsupported.length === 0, numbers: [...new Set(numbers)], unsupported };
}

export async function runCommand(command, emit = () => {}, opts = {}) {
  const started = Date.now();
  // Try the TallyPrime gateway first. If it does not answer with readable vouchers, the run uses the
  // simulated books and the source label says which of the two produced every row below.
  const live = await readBooks();
  const source = await sourceLabel(live);
  const ctx = { books: live.ok ? live.books : books(), tally: live, source };
  const trace = { command, workflow: null, ops: [], answer: null, gate: null, source, readOnly: true, ms: 0 };

  emit({ type: 'stage', stage: 'match', message: 'reading the instruction against the workflows this build supports' });

  // Two readings of the same instruction: a learned classifier, and the hand-written keyword rules.
  // The router proposes; the rules are kept as a floor and as the thing it is measured against.
  const routed = await propose(command);
  const byRules = matchWorkflow(command);
  const forced = opts.workflow ? WORKFLOWS.find(w => w.id === opts.workflow) : null;
  const CONFIDENCE_FLOOR = 0.65;
  let workflow = null;
  let decidedBy = 'rules';
  if (forced) { workflow = forced; decidedBy = 'chosen in the interface'; }
  else if (routed && routed.label === 'offTopic' && routed.confidence >= CONFIDENCE_FLOOR) {
    workflow = null; decidedBy = 'learned router: not an accounting instruction';
  } else if (routed && routed.confidence >= CONFIDENCE_FLOOR) {
    const fromModel = WORKFLOWS.find(w => w.id === routed.label);
    if (fromModel) { workflow = fromModel; decidedBy = 'learned router'; }
  }
  if (!workflow) { workflow = byRules; decidedBy = byRules ? 'keyword rules (router below confidence floor)' : 'nothing matched'; }

  trace.router = routed ? {
    proposed: routed.label, title: (WORKFLOWS.find(w => w.id === routed.label) || {}).title || routed.label,
    confidence: routed.confidence, second: routed.second, secondConfidence: routed.secondConfidence,
    rulesSaid: byRules ? byRules.id : null, agreed: Boolean(byRules && byRules.id === routed.label),
    decidedBy, floor: CONFIDENCE_FLOOR, model: routed.model,
  } : { decidedBy: 'keyword rules (no model loaded)' };
  if (routed) {
    trace.ops.push({
      op: 'router', title: 'Instruction router',
      args: { instruction: String(command).slice(0, 120) },
      ms: 0,
      source: { source: 'model', label: `Learned router · ${routed.model.kind}` },
      totals: {
        proposed: routed.label, confidence: routed.confidence, second: routed.second,
        rules_said: byRules ? byRules.id : null, decided_by: decidedBy,
        measured_unseen_templates: routed.model.unseen_template_accuracy,
        measured_hand_written: routed.model.hand_written_accuracy,
        keyword_baseline_hand_written: routed.model.keyword_baseline,
      },
      preview: [{ proposed: routed.label, confidence: routed.confidence, rules_said: byRules ? byRules.id : null }],
      note: `proposed ${routed.label} at ${routed.confidence}; rules said ${byRules ? byRules.id : 'nothing'}; decision: ${decidedBy}`,
    });
    emit({ type: 'router', router: trace.router });
  }
  trace.workflow = workflow ? { id: workflow.id, title: workflow.title } : null;

  if (!workflow) {
    const answer = {
      headline: 'No workflow in this build matches that instruction.',
      findings: [
        'This build ships seven accounting workflows. Each one is listed in the panel on the left with an example instruction.',
        'Nothing was read from the books and no number was produced, because guessing an operation would be worse than saying so.',
      ],
      table: null,
      caveats: [],
    };
    trace.answer = answer;
    trace.gate = { ok: true, numbers: [], unsupported: [] };
    trace.ms = Date.now() - started;
    emit({ type: 'answer', answer });
    emit({ type: 'gate', gate: trace.gate });
    emit({ type: 'done', trace });
    return trace;
  }

  emit({ type: 'plan', workflow: { id: workflow.id, title: workflow.title }, steps: workflow.ops.map(op => ({ op })) });

  const results = {};
  for (const opId of workflow.ops) {
    emit({ type: 'op-start', op: opId });
    // a later operation may need what an earlier one found (audit observations read the flagged
    // entries and the duplicate pairs), so the results so far travel with the call
    const result = await runOperation(opId, {}, { ...ctx, prior: results });
    results[opId] = result;
    trace.ops.push({
      op: result.op, title: result.title, args: result.args, ms: result.ms,
      rows: result.rows.length, source: result.source, totals: result.totals,
      preview: result.rows.slice(0, 5),
    });
    emit({
      type: 'op-result', op: result.op, title: result.title, args: result.args, ms: result.ms,
      rows: result.rows.length, source: result.source, totals: result.totals, preview: result.rows.slice(0, 3),
    });
  }

  // The Produck leg: discovered and called through the catalogue, never a hardcoded endpoint.
  for (const step of workflow.produck || []) {
    if (step === 'fx') {
      emit({ type: 'op-start', op: 'produck:fx' });
      const fx = await fxRate('INR', 'USD');
      // Every figure the answer will show in USD is converted here, from the one live rate, and each
      // conversion goes into the evidence so the number gate can check it.
      const amounts = workflow.fxAmounts ? workflow.fxAmounts(results) : (workflow.fxAmount ? [workflow.fxAmount(results)] : []);
      fx.conversions = fx.ok
        ? amounts.filter(a => typeof a === 'number' && Number.isFinite(a)).map(inrAmount => ({ inr: Math.round(inrAmount), usd: Math.round(inrAmount * fx.rate) }))
        : [];
      fx.amount = fx.conversions[0]?.inr ?? null;
      fx.converted = fx.conversions[0]?.usd ?? null;
      results.fx = fx;
      trace.ops.push({
        op: 'produck:fx', title: 'Currency conversion through the catalogue',
        args: fx.args || { base: 'INR', quote: 'USD' }, ms: fx.ms || 0, rows: fx.ok ? Math.max(1, fx.conversions.length) : 0,
        source: { source: 'produck', label: `Produck · ${fx.provider || 'no service'}` },
        totals: fx.ok ? { rate: fx.rate, date: fx.date, conversions: fx.conversions.length, amount_inr: fx.amount, converted_usd: fx.converted } : { error: fx.error },
        preview: fx.ok ? [{ rate: fx.rate, date: fx.date, base: fx.base, quote: fx.quote, conversions: fx.conversions }] : [],
      });
      emit({
        type: 'op-result', op: 'produck:fx', title: 'Currency conversion through the catalogue',
        args: fx.args || {}, ms: fx.ms || 0, rows: fx.ok ? Math.max(1, fx.conversions.length) : 0,
        source: { source: 'produck', label: `Produck · ${fx.provider || 'no service'}` },
        totals: fx.ok ? { rate: fx.rate, date: fx.date, conversions: fx.conversions.length, amount_inr: fx.amount, converted_usd: fx.converted } : { error: fx.error },
        preview: fx.ok ? [{ rate: fx.rate, date: fx.date, conversions: fx.conversions }] : [],
        note: fx.ok ? `${fx.provider} ${fx.route} · ${fx.conversions.length} figures converted` : fx.error,
      });
    }
    if (step === 'entities') {
      const names = workflow.clientNames ? workflow.clientNames(results) : [];
      emit({ type: 'op-start', op: 'produck:entities' });
      const reg = await entitiesLookup(names);
      results.entities = reg;
      const op = {
        op: 'produck:entities', title: `Client registry check: ${reg.attempted} names`,
        args: { names }, ms: reg.ms, rows: reg.attempted,
        source: { source: 'produck', label: `Produck · ${reg.provider || 'no registry service'}` },
        totals: { attempted: reg.attempted, resolved: reg.resolved, unresolved: reg.attempted - reg.resolved },
        preview: reg.results,
      };
      trace.ops.push(op);
      emit({ type: 'op-result', ...op, note: `${reg.resolved} of ${reg.attempted} names resolved in the registry` });
    }
    if (step === 'entity') {
      const name = workflow.entityName ? workflow.entityName(command) : null;
      emit({ type: 'op-start', op: 'produck:entity' });
      const e = name ? await entityLookup(name) : { ok: false, error: 'no company name found in the instruction', attempts: [] };
      results.entity = e;
      trace.ops.push({
        op: 'produck:entity', title: `Legal entity lookup${name ? `: ${name}` : ''}`,
        args: e.args || { name: name || null }, ms: e.ms || 0, rows: e.ok ? 1 : 0,
        source: { source: 'produck', label: `Produck · ${e.provider || 'no service'}` },
        totals: e.ok ? { lei: e.lei, status: e.status } : { error: e.error },
        preview: e.ok ? [{ name: e.name, lei: e.lei, status: e.status }] : [],
      });
      emit({
        type: 'op-result', op: 'produck:entity', title: `Legal entity lookup${name ? `: ${name}` : ''}`,
        args: e.args || {}, ms: e.ms || 0, rows: e.ok ? 1 : 0,
        source: { source: 'produck', label: `Produck · ${e.provider || 'no service'}` },
        totals: e.ok ? { lei: e.lei, status: e.status } : { error: e.error },
        preview: e.ok ? [{ name: e.name, lei: e.lei, status: e.status }] : [],
        note: e.ok ? `${e.provider} ${e.route}` : e.error,
      });
    }
  }

  const answer = workflow.compose(results);
  const evidence = Object.values(results).map(r => {
    if (!r) return null;
    // the registry check: every name and what came back, resolved or not
    if (Array.isArray(r.results)) {
      return { op: 'produck:entities', attempted: r.attempted, resolved: r.resolved, entities: r.results };
    }
    if (r.ok !== undefined && (r.rate !== undefined || r.lei !== undefined || r.error !== undefined)) {
      return {
        op: 'produck', rate: r.rate, date: r.date, conversions: r.conversions,
        amount_inr: r.amount, converted_usd: r.converted,
        name: r.name, lei: r.lei, status: r.status, error: r.error, provider: r.provider, route: r.route,
      };
    }
    // everything the operation returned is evidence: totals, rows and any breakdown it carried
    // (quarters, byType, topParties), so a figure quoted from a breakdown is still checkable
    const { op, args, title, ms, source, ...rest } = r;
    return {
      op, args,
      totals: rest.totals,
      rows: Array.isArray(rest.rows) ? rest.rows.slice(0, 60) : rest.rows,
      breakdown: Object.fromEntries(Object.entries(rest).filter(([k]) => k !== 'totals' && k !== 'rows')),
    };
  }).filter(Boolean);
  const text = [answer.headline, ...answer.findings, ...(answer.table ? answer.table.rows.flat() : [])].join(' ');
  trace.answer = answer;
  trace.gate = gate(text, evidence);

  emit({ type: 'answer', answer });
  emit({ type: 'gate', gate: trace.gate });

  trace.ms = Date.now() - started;
  trace.audit = await writeAudit({ command, workflow: workflow.id, trace, source });
  emit({ type: 'done', trace });
  return trace;
}

async function writeAudit({ command, workflow, trace, source }) {
  const entry = {
    id: randomUUID(),
    at: new Date().toISOString(),
    command,
    workflow,
    readOnly: true,
    approval: 'not required — every operation in this run reads only',
    source: source.label,
    ops: trace.ops.map(o => ({ op: o.op, args: o.args, rows: o.rows, ms: o.ms })),
    gate: trace.gate,
  };
  try {
    await mkdir(AUDIT_DIR, { recursive: true });
    await appendFile(AUDIT_FILE, JSON.stringify(entry) + '\n');
    return { id: entry.id, at: entry.at, file: 'data/audit.jsonl' };
  } catch (e) {
    return { id: entry.id, at: entry.at, file: null, error: e.message };
  }
}

export function catalogue() {
  return WORKFLOWS.map(w => ({ id: w.id, title: w.title, command: w.command, ops: w.ops }));
}
