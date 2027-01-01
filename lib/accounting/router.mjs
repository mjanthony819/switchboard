// Inference for the instruction router. Weights are trained by train-router.mjs and loaded from
// router-weights.json; nothing here needs a key, a network call or a dependency.
import { readFile } from 'node:fs/promises';

let cached = null;

export async function loadModel() {
  if (!cached) cached = JSON.parse(await readFile(new URL('./router-weights.json', import.meta.url), 'utf8'));
  return cached;
}

function tokenize(text) {
  const words = String(text).toLowerCase().replace(/[^a-z0-9\s'-]/g, ' ').split(/\s+/).filter(Boolean);
  const tokens = [];
  for (const w of words) tokens.push(w);
  for (let i = 0; i < words.length - 1; i++) tokens.push(words[i] + '_' + words[i + 1]);
  return tokens;
}

// Returns the model's ranking for an instruction, or null if the weights are missing.
export async function propose(text) {
  let model;
  try { model = await loadModel(); } catch { return null; }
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
  const ranked = Object.entries(exps).map(([l, v]) => [l, v / sum]).sort((a, b) => b[1] - a[1]);
  return {
    label: ranked[0][0],
    confidence: Number(ranked[0][1].toFixed(3)),
    second: ranked[1][0],
    secondConfidence: Number(ranked[1][1].toFixed(3)),
    model: {
      kind: model.kind,
      unseen_template_accuracy: model.measured.unseen_templates.accuracy,
      hand_written_accuracy: model.measured.hand_written.accuracy,
      keyword_baseline: model.measured.hand_written.keyword_baseline,
    },
  };
}
