// Inference for the anomaly scorer. Weights come from train-anomaly.mjs; nothing here needs a key,
// a network call or a dependency.
import { readFile } from 'node:fs/promises';

let cached = null;

export async function loadAnomalyModel() {
  if (!cached) cached = JSON.parse(await readFile(new URL('./anomaly-weights.json', import.meta.url), 'utf8'));
  return cached;
}

export function scoreRow(values, model) {
  let z = model.bias;
  model.features.forEach((f, j) => {
    const x = (values[f] - model.standardisation.mean[j]) / model.standardisation.sd[j];
    z += x * model.weights[f];
  });
  return 1 / (1 + Math.exp(-z));
}
