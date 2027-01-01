// Build a two-file distribution: dist/server.mjs (all server modules concatenated) and
// dist/index.html (page with CSS and JS inlined). The modular sources in lib/ and public/
// stay the readable version; this exists so the app can be dropped anywhere as two files.
import { readFile, writeFile, mkdir } from 'node:fs/promises';

const read = p => readFile(new URL(p, import.meta.url), 'utf8');
const files = [
  'lib/text.mjs', 'lib/produck.mjs', 'lib/model.mjs', 'lib/agent.mjs', 'lib/run.mjs',
  'lib/accounting/data.mjs', 'lib/accounting/tally.mjs', 'lib/accounting/operations.mjs',
  'lib/accounting/produck-steps.mjs', 'lib/accounting/router.mjs', 'lib/accounting/features.mjs',
  'lib/accounting/anomaly.mjs', 'lib/accounting/gstr2b.mjs', 'lib/accounting/workflows.mjs', 'lib/accounting/run.mjs',
];

// Each module declares its own top-level constants; inside one file the second declaration of a
// name is an error, so every module's constants get a short prefix.
const PREFIX = {
  'lib/text.mjs': 'text', 'lib/produck.mjs': 'pk', 'lib/model.mjs': 'mdl', 'lib/agent.mjs': 'ag', 'lib/run.mjs': 'run',
  'lib/accounting/data.mjs': 'accData', 'lib/accounting/tally.mjs': 'accTally', 'lib/accounting/operations.mjs': 'accOps',
  'lib/accounting/produck-steps.mjs': 'accStep', 'lib/accounting/router.mjs': 'accRouter', 'lib/accounting/features.mjs': 'accFeat', 'lib/accounting/anomaly.mjs': 'accAnom', 'lib/accounting/gstr2b.mjs': 'acc2b', 'lib/accounting/workflows.mjs': 'accWf', 'lib/accounting/run.mjs': 'accRun',
};

// node: imports are collected across every module and emitted once at the top of the bundle,
// otherwise two modules importing the same name collide.
const nodeImports = new Map();
function collectNodeImports(src) {
  return src.split('\n').filter(l => {
    const named = l.match(/^import\s*\{([^}]*)\}\s*from\s*['"](node:[^'"]+)['"];?\s*$/);
    const def = l.match(/^import\s+(\w+)\s+from\s*['"](node:[^'"]+)['"];?\s*$/);
    if (named) {
      const mod = named[2];
      const set = nodeImports.get(mod) || new Set();
      for (const n of named[1].split(',').map(x => x.trim()).filter(Boolean)) set.add(n);
      nodeImports.set(mod, set);
      return false;
    }
    if (def) {
      const mod = def[2];
      const set = nodeImports.get(mod) || new Set();
      set.add(def[1]);
      nodeImports.set(mod, set);
      return false;
    }
    return true;
  }).join('\n');
}

const seen = new Map();
function transform(src, prefix, rename = []) {
  let out = collectNodeImports(src)
    .split('\n')
    // relative imports are concatenated away
    .filter(l => !/^import\s/.test(l))
    .map(l => l.replace(/^export\s+(async\s+function|function|const|let)/, '$1'))
    // an aggregate export list names the module's own identifiers; once they are prefixed it is
    // stale, and in one file nothing needs re-exporting
    .filter(l => !/^export\s*\{[^}]*\};?\s*$/.test(l))
    .join('\n');
  // environment variable names are not the module's own constants: keep process.env.X intact
  const envs = [];
  out = out.replace(/process\.env\.([A-Z0-9_]+)/g, (m, name) => {
    envs.push(name);
    return `process.env.__ENV${envs.length - 1}__`;
  });
  // only rename the identifier itself, never a property with the same name (trace.gate stays gate)
  for (const n of rename) out = out.replace(new RegExp(`(?<!\\.)\\b${n}\\b`, 'g'), `${prefix}_${n}`);
  out = out.replace(/process\.env\.__ENV(\d+)__/g, (m, i) => `process.env.${envs[Number(i)]}`);
  return out;
}

// Only names declared in more than one module need renaming.
const sources = {};
for (const f of [...files, 'server.mjs']) sources[f] = await read(f.startsWith('lib/') ? `./${f}` : `./${f}`);
// ./server.mjs is the entry when it is the modular source. Once it has been replaced by the built
// bundle, its entry section and its node imports are reused as they are: bundling the bundle again
// duplicated every module (and every declaration) in the output, which is what happened once.
let entryIsBundled = false, entrySection = null, bundledHeaderImports = [];
// server.bundle-entry.mjs holds the server entry exactly as it appears in the bundle. The modular
// entry was lost once when the bundle was copied over it, so the entry now lives in its own file
// and is reused verbatim; only the modules are rebuilt from lib/.
try {
  entrySection = await read('./server.bundle-entry.mjs');
  entryIsBundled = true;
  const headerEnd = entrySection.indexOf('\nconst ');
  bundledHeaderImports = entrySection.slice(0, headerEnd < 0 ? 0 : headerEnd).split('\n').filter(l => /^import\s/.test(l));
  entrySection = entrySection.slice(headerEnd < 0 ? 0 : headerEnd + 1);
  // the entry must not contribute to the collision counts: its body is already transformed
  sources['server.mjs'] = '// entry comes from server.bundle-entry.mjs\n';
  console.log('using server.bundle-entry.mjs as the entry');
} catch {}
if (!entryIsBundled && /^\/\/ Switchboard - single-file server/.test(sources['server.mjs'])) {
  const src = sources['server.mjs'];
  const marker = '\n// ===== server.mjs =====\n';
  const startIdx = src.indexOf(marker);
  if (startIdx < 0) throw new Error('bundled server.mjs has no entry section');
  const after = src.indexOf('\n// ===== ', startIdx + marker.length);
  entryIsBundled = true;
  entrySection = src.slice(startIdx + marker.length, after < 0 ? src.length : after);
  const firstMarker = src.indexOf('\n// ===== ');
  bundledHeaderImports = src.slice(0, firstMarker < 0 ? 0 : firstMarker).split('\n').filter(l => /^import\s/.test(l));
  sources['server.mjs'] = '// entry recovered from the built bundle\n';
  console.log('server.mjs is the built bundle: reusing its entry section and imports');
}

const declared = {};
for (const [f, src] of Object.entries(sources)) {
  declared[f] = [...src.matchAll(/^(?:export\s+)?(?:const|let|function|async function)\s+([A-Za-z_$][\w$]*)/gm)].map(m => m[1]);
}
const counts = {};
for (const names of Object.values(declared)) for (const n of new Set(names)) counts[n] = (counts[n] || 0) + 1;

const parts = ['// Switchboard - single-file server. Generated from lib/*.mjs + server.mjs by build-bundle.mjs.'];
for (const f of files) {
  const rename = declared[f].filter(n => counts[n] > 1);
  let body = transform(sources[f], PREFIX[f], rename);
  // the audit file sits beside the server in the bundle, two levels up in the modular tree
  body = body.replace("new URL('../../data/', import.meta.url)", "new URL('./data/', import.meta.url)");
  parts.push(`\n// ===== ${f} =====\n` + body);
}

let server;
if (entryIsBundled) {
  for (const line of bundledHeaderImports) {
    const named = line.match(/^import\s*\{([^}]*)\}\s*from\s*['"](node:[^'"]+)['"];?\s*$/);
    const def = line.match(/^import\s+(\w+)\s*from\s*['"](node:[^'"]+)['"];?\s*$/);
    if (named) {
      const set = nodeImports.get(named[2]) || new Set();
      for (const n of named[1].split(',').map(x => x.trim()).filter(Boolean)) set.add(n);
      nodeImports.set(named[2], set);
    } else if (def) {
      const set = nodeImports.get(def[2]) || new Set();
      set.add(def[1]);
      nodeImports.set(def[2], set);
    }
  }
  server = entrySection;
} else {
  server = collectNodeImports(sources['server.mjs']).split('\n').filter(l => !/^import\s/.test(l)).join('\n');
  server = transform(server, 'srv', declared['server.mjs'].filter(n => counts[n] > 1));
}
server = server.replace("const srv_ROOT = new URL('./public/', import.meta.url).pathname;", "const ROOT = new URL('./', import.meta.url).pathname;");
server = server.replace("new URL('./public/', import.meta.url).pathname", "new URL('./', import.meta.url).pathname");
server = server.replace("fileURLToPath(new URL('./public/', import.meta.url))", "fileURLToPath(new URL('./', import.meta.url))");
parts.push('\n// ===== server.mjs =====\n' + server);

const header = [...nodeImports.entries()].map(([mod, names]) => `import { ${[...names].sort().join(', ')} } from '${mod}';`).join('\n');
parts.splice(1, 0, '\n' + header);

await mkdir(new URL('./dist/', import.meta.url), { recursive: true });
await writeFile(new URL('./dist/server.mjs', import.meta.url), parts.join('\n'));
// the router's trained weights load from a file beside the server, so they ship with it
await writeFile(new URL('./dist/router-weights.json', import.meta.url), await read('./lib/accounting/router-weights.json'));
await writeFile(new URL('./dist/anomaly-weights.json', import.meta.url), await read('./lib/accounting/anomaly-weights.json'));

const html = await read('./public/index.html');
const css = await read('./public/styles.css');
const js = await read('./public/app.js');
await writeFile(new URL('./dist/index.html', import.meta.url), html
  .replace('<link rel="stylesheet" href="styles.css" />', `<style>\n${css}\n</style>`)
  .replace('<script type="module" src="app.js"></script>', `<script type="module">\n${js}\n</script>`));
console.log('built dist/server.mjs and dist/index.html');
