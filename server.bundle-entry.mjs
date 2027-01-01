// Node imports the entry needs. build-bundle collects these into the single header and strips
// them from the body, so the file reads the same as the entry section inside the bundle.
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// Switchboard server: serves the UI and proxies Produck calls (the API key never reaches the browser).

const srv_PORT = Number(process.env.PORT || 8000);
// fileURLToPath, not .pathname: on Windows .pathname gives /C:/... which join() cannot use
const ROOT = fileURLToPath(new URL('./', import.meta.url));
const runs = new Map();

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml' };

function srv_send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${srv_PORT}`);

  if (url.pathname === '/api/status') {
    const [tally] = await Promise.all([probe()]);
    const b = books();
    return srv_send(res, 200, {
      tally,
      data: { source: b.meta.source, label: b.meta.label, note: b.meta.note, asOf: b.meta.asOf, company: b.company },
      readOnly: true,
      workflows: catalogue().length,
    });
  }

  if (url.pathname === '/api/workflows') {
    return srv_send(res, 200, { workflows: catalogue() });
  }

  if (url.pathname === '/api/audit') {
    try {
      const text = await readFile(new URL('./data/audit.jsonl', import.meta.url), 'utf8');
      const lines = text.trim().split('\n').filter(Boolean).slice(-Number(url.searchParams.get('limit') || 20)).reverse();
      return srv_send(res, 200, { entries: lines.map(l => JSON.parse(l)) });
    } catch {
      return srv_send(res, 200, { entries: [] });
    }
  }

  if (url.pathname === '/api/accounting/run' && req.method === 'POST') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let command = ''; let chosen = null;
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
      command = (body.command || '').trim();
      chosen = body.workflow || null;
    } catch {}
    if (!command) return srv_send(res, 400, { error: 'a command is required' });
    const id = Math.random().toString(36).slice(2, 10);
    const state = { id, events: [], done: false, trace: null, error: null };
    runs.set(id, state);
    runCommand(command, ev => { state.events.push(ev); if (ev.type === 'done') { state.done = true; state.trace = ev.trace; } }, chosen ? { workflow: chosen } : {})
      .catch(e => { state.error = e.message; state.done = true; state.events.push({ type: 'error', message: e.message }); });
    return srv_send(res, 200, { id });
  }

  if (url.pathname === '/api/health') {
    return srv_send(res, 200, { ok: true, key: hasKey() });
  }

  if (url.pathname === '/api/catalogue') {
    const r = await services();
    const list = r.json?.services || [];
    const auth = list.reduce((acc, s) => {
      const c = s.route_auth_counts || {};
      acc.managed += c.managed || 0; acc.public += c.public || 0; acc.instant += c.instant || 0;
      return acc;
    }, { managed: 0, public: 0, instant: 0 });
    return srv_send(res, 200, { providers: list.length, categories: new Set(list.map(s => s.category)).size, routes: auth });
  }

  if (url.pathname === '/api/run' && req.method === 'POST') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let goal = '';
    try { goal = (JSON.parse(Buffer.concat(chunks).toString() || '{}').goal || '').trim(); } catch {}
    if (!goal) return srv_send(res, 400, { error: 'a goal is required' });
    if (!hasKey()) return srv_send(res, 500, { error: 'PRODUCK_API_KEY is not set on the server' });

    const id = Math.random().toString(36).slice(2, 10);
    const state = { id, events: [], done: false, trace: null, error: null };
    runs.set(id, state);

    runGoal(goal, ev => { state.events.push(ev); if (ev.type === 'done') { state.done = true; state.trace = ev.trace; } })
      .catch(e => { state.error = e.message; state.done = true; state.events.push({ type: 'error', message: e.message }); });

    return srv_send(res, 200, { id });
  }

  const acctStream = url.pathname.match(/^\/api\/accounting\/run\/([a-z0-9]+)\/events$/);
  if (acctStream) {
    const state = runs.get(acctStream[1]);
    if (!state) return srv_send(res, 404, { error: 'unknown run' });
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    let i = 0;
    const tick = setInterval(() => {
      while (i < state.events.length) res.write(`data: ${JSON.stringify(state.events[i++])}\n\n`);
      if (state.done) { res.write('event: end\ndata: {}\n\n'); clearInterval(tick); res.end(); }
    }, 80);
    req.on('close', () => clearInterval(tick));
    return;
  }

  const acctOne = url.pathname.match(/^\/api\/accounting\/run\/([a-z0-9]+)$/);
  if (acctOne) {
    const state = runs.get(acctOne[1]);
    if (!state) return srv_send(res, 404, { error: 'unknown run' });
    return srv_send(res, 200, { id: state.id, done: state.done, trace: state.trace, error: state.error });
  }

  const stream = url.pathname.match(/^\/api\/run\/([a-z0-9]+)\/events$/);
  if (stream) {
    const state = runs.get(stream[1]);
    if (!state) return srv_send(res, 404, { error: 'unknown run' });
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    let i = 0;
    const tick = setInterval(() => {
      while (i < state.events.length) {
        res.write(`data: ${JSON.stringify(state.events[i++])}\n\n`);
      }
      if (state.done) {
        res.write('event: end\ndata: {}\n\n');
        clearInterval(tick);
        res.end();
      }
    }, 120);
    req.on('close', () => clearInterval(tick));
    return;
  }

  const one = url.pathname.match(/^\/api\/run\/([a-z0-9]+)$/);
  if (one) {
    const state = runs.get(one[1]);
    if (!state) return srv_send(res, 404, { error: 'unknown run' });
    return srv_send(res, 200, { id: state.id, done: state.done, trace: state.trace, error: state.error });
  }

  // static
  const path = url.pathname === '/' ? '/index.html' : url.pathname;
  const file = join(ROOT, normalize(path).replace(/^([/\\])+/, ''));
  if (!file.startsWith(ROOT)) return srv_send(res, 403, { error: 'no' });
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(body);
  } catch {
    srv_send(res, 404, { error: 'not found' });
  }
});

server.listen(srv_PORT, () => {
  console.log(`Switchboard on http://localhost:${srv_PORT}  (produck key: ${hasKey() ? 'set' : 'MISSING'})`);
});
