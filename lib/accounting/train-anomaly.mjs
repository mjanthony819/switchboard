// Trains the anomaly scorer for the unusual-ledger-entries workflow.
//
//   node lib/accounting/train-anomaly.mjs
//
// A logistic regression over the features in features.mjs, trained on the vouchers whose truth
// label the books carry (voucher.anomaly), split 70/30 by label so the test rows are ones the model
// never saw. It is measured against the hand-written three-rule detector it replaces, on the same
// held-out rows, and the weights file records both so the comparison can be re-run.
import { writeFile } from 'node:fs/promises';
import { books } from './data.mjs';
import { expenseFeatures, FEATURES } from './features.mjs';

const rows = expenseFeatures(books().vouchers).map(r => ({
  y: r.voucher.anomaly ? 1 : 0,
  x: FEATURES.map(f => r.values[f]),
  voucher: r.voucher,
}));

// stratified split, deterministic: every fourth positive and every fourth negative goes to test
const pos = rows.filter(r => r.y === 1);
const neg = rows.filter(r => r.y === 0);
const testIdx = new Set();
pos.forEach((r, i) => { if (i % 3 === 0) testIdx.add(rows.indexOf(r)); });
neg.forEach((r, i) => { if (i % 3 === 0) testIdx.add(rows.indexOf(r)); });
const train = rows.filter((_, i) => !testIdx.has(i));
const test = rows.filter((_, i) => testIdx.has(i));

// standardise on the training split only
const mean = FEATURES.map((_, j) => train.reduce((a, r) => a + r.x[j], 0) / train.length);
const sd = FEATURES.map((_, j) => {
  const m = mean[j];
  const v = train.reduce((a, r) => a + (r.x[j] - m) ** 2, 0) / train.length;
  return Math.sqrt(v) || 1;
});
const scale = r => r.x.map((v, j) => (v - mean[j]) / sd[j]);

// logistic regression, class-weighted so the 12% of rows that are anomalies are not ignored
const X = train.map(scale);
const Y = train.map(r => r.y);
const w = new Array(FEATURES.length).fill(0);
let b = 0;
const posWeight = (train.length - pos.length) / (pos.length * 2);
const lr = 0.15, epochs = 4000, l2 = 0.01;
for (let e = 0; e < epochs; e++) {
  const gw = new Array(FEATURES.length).fill(0);
  let gb = 0;
  for (let i = 0; i < X.length; i++) {
    const z = X[i].reduce((a, v, j) => a + v * w[j], b);
    const p = 1 / (1 + Math.exp(-z));
    const err = (p - Y[i]) * (Y[i] === 1 ? posWeight : 1);
    for (let j = 0; j < w.length; j++) gw[j] += err * X[i][j];
    gb += err;
  }
  for (let j = 0; j < w.length; j++) w[j] -= lr * (gw[j] / X.length + l2 * w[j]);
  b -= lr * (gb / X.length);
}

const score = (r, threshold = 0.5) => {
  const xs = scale(r);
  const z = xs.reduce((a, v, j) => a + v * w[j], b);
  return 1 / (1 + Math.exp(-z));
};

// the detector this replaces: round fifty-thousands, weekends, and three times the ledger median
function baseline(row) {
  const f = row.values || {};
  return f.round_fifty_thousand === 1 || f.weekend === 1 || f.robust_z > 3;
}

function measure(list, fn) {
  let tp = 0, fp = 0, fn_ = 0, tn = 0;
  for (const r of list) {
    const predicted = fn(r);
    if (predicted && r.y === 1) tp++;
    else if (predicted && r.y === 0) fp++;
    else if (!predicted && r.y === 1) fn_++;
    else tn++;
  }
  const precision = tp + fp ? tp / (tp + fp) : 0;
  const recall = tp + fn_ ? tp / (tp + fn_) : 0;
  const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
  return { flagged: tp + fp, tp, fp, missed: fn_, precision: +precision.toFixed(3), recall: +recall.toFixed(3), f1: +f1.toFixed(3) };
}

const testRows = test.map(r => ({ ...r, values: Object.fromEntries(FEATURES.map((f, j) => [f, r.x[j]])) }));
const allRows = rows.map(r => ({ ...r, values: Object.fromEntries(FEATURES.map((f, j) => [f, r.x[j]])) }));
const model = measure(testRows, r => score(r) >= 0.5);
const base = measure(testRows, baseline);

// the model's weights, in the order the features are declared
const weights = Object.fromEntries(FEATURES.map((f, j) => [f, +w[j].toFixed(4)]));

// what the model does across every voucher, clean ones included, so a perfect test score is not the only evidence
const cleanRows = allRows.filter(r => r.y === 0);
const cleanFlagged = cleanRows.filter(r => score(r) >= 0.5).length;
const positivesFlagged = allRows.filter(r => r.y === 1 && score(r) >= 0.5).length;

const out = {
  name: 'anomaly-scorer',
  kind: 'logistic regression',
  created: '2027-01-01',
  trained_on: 'the sample books, labelled by the rule each injected entry breaks',
  rows: { total: rows.length, train: train.length, test: test.length, positives: pos.length },
  threshold: 0.5,
  features: FEATURES,
  standardisation: { mean: mean.map(v => +v.toFixed(6)), sd: sd.map(v => +v.toFixed(6)) },
  weights,
  bias: +b.toFixed(4),
  measured: {
    held_out: { rows: test.length, positives: test.filter(r => r.y === 1).length, model, baseline_three_rules: base },
    all_rows: { clean: cleanRows.length, clean_flagged: cleanFlagged, positives: pos.length, positives_flagged: positivesFlagged },
    note: 'Both figures are on the same held-out rows. The truth labels are the rules each injected entry breaks in a generated book, so this measures recovery of known anomalies, not detection of real fraud. The held-out set is small, so read the margin as directional.',
  },
};
await writeFile(new URL('./anomaly-weights.json', import.meta.url), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out.measured.held_out, null, 2));
console.log('weights', weights, 'bias', out.bias);
