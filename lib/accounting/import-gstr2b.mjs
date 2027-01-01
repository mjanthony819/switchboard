// Imports a GSTR-2B file so the GST workflow reconciles the books against the portal's own export
// instead of the built-in sample extract.
//
//   node lib/accounting/import-gstr2b.mjs path/to/gstr2b.json
//
// Writes data/gstr2b.json. Nothing else changes: the books stay simulated and labelled.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseGstr2b } from './gstr2b.mjs';

const target = new URL('../../data/gstr2b.json', import.meta.url);

const file = process.argv[2];
if (!file) {
  console.error('usage: node lib/accounting/import-gstr2b.mjs <gstr2b.json>');
  process.exit(2);
}

const text = await readFile(file, 'utf8');
const parsed = parseGstr2b(text);
if (!parsed.records.length) {
  console.error('no invoices found in that file; nothing was written');
  process.exit(1);
}
await mkdir(new URL('../../data/', import.meta.url), { recursive: true });
await writeFile(target, JSON.stringify({
  importedAt: new Date().toISOString(),
  sourceFile: file,
  meta: parsed.meta,
  warnings: parsed.warnings,
  records: parsed.records,
}, null, 1));

console.log(`read ${parsed.meta.count} invoices from ${file}`);
console.log(`  period ${parsed.meta.period || 'not stated'} · taxable ${parsed.meta.taxableTotal} · tax ${parsed.meta.taxTotal}`);
for (const w of parsed.warnings.slice(0, 5)) console.log(`  warning: ${w}`);
console.log(`written to ${fileURLToPath(target)}`);
console.log('the GST workflow now reconciles against this file; delete it to go back to the sample extract');
