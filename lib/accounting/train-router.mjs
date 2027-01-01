// Trains the instruction router: a multinomial Naive Bayes classifier over generated phrasings of
// the nine accounting workflows, exported as plain JSON and run in Node with no dependencies.
//
//   node lib/accounting/train-router.mjs
//
// Everything is reproducible: a fixed seed drives generation and the split, so the weights in
// router-weights.json can be regenerated exactly. The accuracy printed here is measured on a
// held-out slice of the generated phrasings, not on real user text, and the README says so.
import { writeFile } from 'node:fs/promises';

// deterministic RNG (mulberry32) so the corpus and split never move
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SUBJECTS = ['clients', 'customers', 'parties', 'accounts', 'vendors'];
const OVERDUE = [
  'who owes me', 'who owes us money', 'late payers', 'overdue invoices', 'overdue receivables',
  'outstanding receivables', 'clients behind on payments', 'which clients have not paid',
  'dues pending from clients', 'chase the late payers', 'receivables that are past due',
  'unpaid invoices and how old they are', 'show me the ageing of receivables',
  'money clients still owe', 'past due balances by client', 'who is sitting on my money',
];
const GST = [
  'gst mismatch', 'gstr 2b mismatch', 'gstr-2b against the books', 'gst reconciliation',
  'input credit that does not match', 'itc mismatch', 'why is my gst off',
  'reconcile gst with the portal', 'purchase register vs 2b', 'gst difference report',
  'tax credit not reflecting', 'gst returns do not tie to the ledger',
];
const DUP = [
  'same entry twice', 'duplicate vouchers', 'double posted entries', 'find repeats',
  'entries that look duplicated', 'booked twice by mistake', 'duplicate payments',
  'same invoice entered two times', 'check for double entries',
];
const EXP = [
  'spend last quarter', 'where did the money go', 'expenses by category', 'top expense heads',
  'what did we spend', 'expense summary for the year', 'cost breakdown', 'spending this quarter',
  'how much went out and on what', 'expense analysis', 'monthly spend pattern',
];
const AUDIT = [
  'weird entries', 'unusual ledger entries', 'anything odd in the books', 'suspicious postings',
  'entries that stand out', 'strange vouchers', 'show me anomalies', 'what looks wrong in the ledger',
  'odd amounts or odd timings', 'entries a reviewer would question',
];
const REV = [
  'revenue over three years', 'revenue across years', 'how has turnover moved',
  'year on year revenue', 'sales trend', 'compare revenue by financial year',
  'turnover for the last three years', 'revenue growth', 'how is the top line moving',
  'yearly revenue comparison',
];
const STATUS = [
  'client status', 'client status report', 'client wise report', 'how is each client doing',
  'status of every client', 'one page per client', 'summary for each client',
  'client wise accounting status', 'where does each client stand',
];
const ENTITY = [
  'verify the company', 'legal entity check', 'lei number', 'company registration details',
  'is this company real', 'look up the legal entity', 'registration and status of the company',
  'check the counterparty registration', 'company identity verification',
];
const KEYWORDS = { offTopic: ['weather', 'flight', 'hotel', 'recipe', 'poem', 'joke', 'music', 'translate'], overdue: ['overdue', 'owes', 'unpaid', 'receivable', 'late'], gst: ['gst', 'gstr', 'itc', '2b'],
  duplicates: ['duplicate', 'twice', 'double', 'repeat'], expenseSummary: ['spend', 'expense', 'cost', 'spent'],
  unusualEntries: ['weird', 'odd', 'unusual', 'anomal', 'strange', 'suspicious'], revenueByYear: ['revenue', 'turnover', 'sales', 'year'],
  clientStatus: ['client', 'status'], entity: ['entity', 'lei', 'registration', 'company'] };

const PNL = [
  'profit and loss', 'p&l for the year', 'pnl statement', 'show me the profit',
  'how much profit did we make', 'bottom line this year', 'balance sheet as at december',
  'profit and loss account with the balance sheet', 'gross margin and net profit',
  'year to date profit', 'loss for the quarter', 'trading account and profit and loss',
  'what did we earn after expenses', 'net profit and the balance sheet',
  'profit after tax', 'profit before tax', 'operating profit', 'net margin for the year',
  'is the firm profitable', 'profit and loss account', 'pl statement for the year',
  'how much did we make this year', 'show the profit figure', 'profit and loss with the balance sheet',
];

const WORKFLOWS = [
  ['overdue', OVERDUE], ['gst', GST], ['duplicates', DUP], ['expenses', EXP],
  ['audit', AUDIT], ['revenue', REV], ['clientStatus', STATUS], ['entity', ENTITY], ['pnl', PNL],
];

// A further class, so the model can say "this is not an accounting instruction" instead of forcing
// every sentence into one of the nine. Without it a confident wrong answer is the default.
const OFF_TOPIC = [
  'what is the weather in bengaluru', 'book me a flight to delhi', 'who won the match last night',
  'write a poem about the sea', 'summarise this article', 'what time is it in london',
  'order dinner for four', 'find me a hotel near the airport', 'translate this into hindi',
  'how tall is mount everest', 'remind me to call amma tomorrow', 'what is the capital of france',
  'play some music', 'send an email to the team', 'how do i install node', 'explain quantum computing',
  'what is the price of bitcoin today', 'book a table for two on friday', 'draft a leave letter',
  'who is the prime minister', 'give me a recipe for biryani', 'how far is the airport',
  'what is the meaning of accrual', 'tell me a joke', 'set an alarm for six',
];
const PREFIX = ['', '', '', 'can you ', 'please ', 'i need ', 'show me ', 'quick ', 'help me ', 'could you ', 'i want to see '];
const SUFFIX = ['', '', '', ' please', ' as of today', ' for this year', ' for the last three years', ' now', ' for the client'];
const NOISE = { clients: SUBJECTS, 'the books': ['the books', 'the ledger', 'our accounts'] };

function jitter(rand, s) {
  // light, realistic mess: case, punctuation, a dropped letter, a doubled word
  let out = s;
  if (rand() < 0.25) out = out[0].toUpperCase() + out.slice(1);
  if (rand() < 0.15) out = out.replace(/\s+/g, ' ');
  if (rand() < 0.2) out += '?';
  if (rand() < 0.12) out = out.replace(/ /g, '  ');
  if (rand() < 0.1) out = out.replace(/e/, '');
  return out;
}

// Held out two ways, because "generated test set" can flatter a model:
//  A. unseen templates: base phrasings the model never trains on, variants generated only at test time
//  B. the messy phrasings a person actually types, written by hand and never trained on
const HAND = {
  overdue: ['who owes me', 'late payers', 'who hasnt paid yet', 'dues pending', 'chase the slow payers'],
  gst: ['gst mismatch', '2b doesnt tally', 'input tax credit problem', 'gst not matching'],
  duplicates: ['same entry twice', 'posted twice', 'double booked', 'repeat entries'],
  expenses: ['spend last quarter', 'where did it all go', 'costs this year', 'what we spent'],
  audit: ['weird entries', 'anything strange', 'odd looking vouchers', 'what would an auditor flag'],
  revenue: ['revenue over three years', 'turnover trend', 'how sales moved year to year'],
  clientStatus: ['client status', 'where each client stands', 'status by client'],
  entity: ['check this company is real', 'lei for the vendor', 'company registration check'],
  pnl: ['profit and loss', 'pnl this year', 'profit for the year', 'balance sheet please', 'whats the bottom line'],
  offTopic: ['what is the weather today', 'book me a cab', 'who won the election'],
};

const rand = rng(20270101);
const corpus = [];
const unseenTemplates = [];
for (const [label, phrases] of WORKFLOWS) {
  // two of the base phrasings are held out of training entirely
  const heldOut = [phrases[phrases.length - 1], phrases[phrases.length - 2]];
  const trainBases = phrases.filter(p => !heldOut.includes(p));
  for (const base of trainBases) {
    for (let i = 0; i < 16; i++) {
      let text = (PREFIX[Math.floor(rand() * PREFIX.length)] || '') + base + (SUFFIX[Math.floor(rand() * SUFFIX.length)] || '');
      for (const [slot, options] of Object.entries(NOISE)) {
        if (text.includes(slot) && rand() < 0.6) text = text.replace(slot, options[Math.floor(rand() * options.length)]);
      }
      corpus.push({ text: jitter(rand, text), label });
    }
  }
  for (const base of heldOut) {
    for (let i = 0; i < 8; i++) {
      let text = (PREFIX[Math.floor(rand() * PREFIX.length)] || '') + base + (SUFFIX[Math.floor(rand() * SUFFIX.length)] || '');
      unseenTemplates.push({ text: jitter(rand, text), label });
    }
  }
}
const offTopicHeld = ['what is the weather like', 'book a cab to the office', 'summarise the meeting notes', 'recommend a movie'];
for (const base of OFF_TOPIC) {
  for (let i = 0; i < 6; i++) {
    let text = (PREFIX[Math.floor(rand() * PREFIX.length)] || '') + base + (SUFFIX[Math.floor(rand() * SUFFIX.length)] || '');
    corpus.push({ text: jitter(rand, text), label: 'offTopic' });
  }
}
for (const base of offTopicHeld) {
  for (let i = 0; i < 4; i++) {
    let text = (PREFIX[Math.floor(rand() * PREFIX.length)] || '') + base + (SUFFIX[Math.floor(rand() * SUFFIX.length)] || '');
    unseenTemplates.push({ text: jitter(rand, text), label: 'offTopic' });
  }
}
const handSet = Object.entries(HAND).flatMap(([label, list]) => list.map(text => ({ text, label })));


// shuffle deterministically
for (let i = corpus.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [corpus[i], corpus[j]] = [corpus[j], corpus[i]]; }
const train = corpus;
const test = unseenTemplates;

function tokenize(text) {
  const words = text.toLowerCase().replace(/[^a-z0-9\s'-]/g, ' ').split(/\s+/).filter(Boolean);
  const tokens = [];
  for (const w of words) tokens.push(w);
  for (let i = 0; i < words.length - 1; i++) tokens.push(words[i] + '_' + words[i + 1]);
  return tokens;
}

// --- multinomial Naive Bayes ---
const labels = [...WORKFLOWS.map(([l]) => l), 'offTopic'];
const vocab = new Map();
for (const row of train) for (const t of tokenize(row.text)) vocab.set(t, (vocab.get(t) || 0) + 1);
const V = vocab.size;
const docCount = Object.fromEntries(labels.map(l => [l, 0]));
const tokenCount = Object.fromEntries(labels.map(l => [l, 0]));
const counts = Object.fromEntries(labels.map(l => [l, new Map()]));
for (const row of train) {
  docCount[row.label]++;
  for (const t of tokenize(row.text)) {
    tokenCount[row.label]++;
    counts[row.label].set(t, (counts[row.label].get(t) || 0) + 1);
  }
}
const prior = {}; const likelihood = {};
for (const l of labels) {
  prior[l] = Math.log(docCount[l] / train.length);
  likelihood[l] = {};
  for (const [t, c] of counts[l]) likelihood[l][t] = Math.log((c + 1) / (tokenCount[l] + V));
  likelihood[l].__unknown = Math.log(1 / (tokenCount[l] + V));
}

function classify(text, model) {
  const scores = {};
  for (const l of model.labels) scores[l] = model.prior[l];
  for (const t of tokenize(text)) {
    for (const l of model.labels) {
      const w = model.likelihood[l][t];
      scores[l] += w === undefined ? model.likelihood[l].__unknown : w;
    }
  }
  const max = Math.max(...Object.values(scores));
  const exps = Object.fromEntries(model.labels.map(l => [l, Math.exp(scores[l] - max)]));
  const sum = Object.values(exps).reduce((a, b) => a + b, 0);
  const probs = Object.fromEntries(model.labels.map(l => [l, exps[l] / sum]));
  const ranked = Object.entries(probs).sort((a, b) => b[1] - a[1]);
  return { label: ranked[0][0], confidence: ranked[0][1], second: ranked[1][0], secondConfidence: ranked[1][1], probs };
}

function keywordGuess(text) {
  const t = text.toLowerCase();
  let best = null; let bestHits = 0;
  for (const [label, words] of Object.entries(KEYWORDS)) {
    const hits = words.filter(w => t.includes(w)).length;
    if (hits > bestHits) { best = label; bestHits = hits; }
  }
  return best || 'clientStatus';
}

const model = { labels, prior, likelihood };

function evaluate(rows) {
  let correct = 0, kwCorrect = 0;
  const perClass = Object.fromEntries(labels.map(l => [l, { total: 0, correct: 0, kw: 0 }]));
  const confusion = {};
  for (const row of rows) {
    const p = classify(row.text, model);
    perClass[row.label].total++;
    if (p.label === row.label) { correct++; perClass[row.label].correct++; }
    else confusion[`${row.label}->${p.label}`] = (confusion[`${row.label}->${p.label}`] || 0) + 1;
    const k = keywordGuess(row.text);
    if (k === row.label) { kwCorrect++; perClass[row.label].kw++; }
  }
  const majority = labels.map(l => ({ l, n: rows.filter(r => r.label === l).length })).sort((a, b) => b.n - a.n)[0];
  return {
    rows: rows.length,
    accuracy: Number((correct / rows.length).toFixed(4)),
    keyword_baseline: Number((kwCorrect / rows.length).toFixed(4)),
    majority_baseline: Number((majority.n / rows.length).toFixed(4)),
    margin_over_keyword: Number(((correct - kwCorrect) / rows.length).toFixed(4)),
    margin_over_majority: Number(((correct - majority.n) / rows.length).toFixed(4)),
    per_class: Object.fromEntries(Object.entries(perClass).map(([l, v]) => [l, { ...v, recall: Number((v.correct / v.total).toFixed(3)), keyword_recall: Number((v.kw / v.total).toFixed(3)) }])),
    top_confusions: Object.entries(confusion).sort((a, b) => b[1] - a[1]).slice(0, 5),
  };
}

const unseen = evaluate(test);
const hand = evaluate(handSet);

const out = {
  name: 'instruction-router',
  kind: 'multinomial naive bayes',
  created: '2027-01-01',
  seed: 20270101,
  corpus: { generated_train: train.length, unseen_template_test: test.length, hand_written_test: handSet.length },
  measured: {
    unseen_templates: unseen,
    hand_written: hand,
    note: 'Two held-out sets. "unseen_templates" is variants of base phrasings the model never trained on. "hand_written" is the short messy way a person actually types each request, never in training. Neither is a sample of real instructions, so both are estimates, not field accuracy.',
  },
  labels,
  prior,
  likelihood,
};
await writeFile(new URL('./router-weights.json', import.meta.url), JSON.stringify(out));
console.log(JSON.stringify({
  vocab: V,
  train: train.length,
  unseen_templates: { n: unseen.rows, accuracy: unseen.accuracy, keyword: unseen.keyword_baseline, majority: unseen.majority_baseline },
  hand_written: { n: hand.rows, accuracy: hand.accuracy, keyword: hand.keyword_baseline, majority: hand.majority_baseline },
}, null, 2));
console.log('unseen confusions', unseen.top_confusions);
console.log('hand misses', handSet.filter(r => classify(r.text, model).label !== r.label).map(r => `${r.text} -> ${classify(r.text, model).label}`));
