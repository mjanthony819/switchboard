// The Produck half of an accounting run: nothing here is hardcoded to a provider. Each step asks the
// catalogue for services that can do a job, picks from what comes back, and calls through /call.
import { findProviders, findRoutes, providerAuth, callRoute, routeSchema } from '../produck.mjs';

const overlap = (a, b) => {
  const at = new Set(String(a).toLowerCase().match(/[a-z]{3,}/g) || []);
  const bt = new Set(String(b).toLowerCase().match(/[a-z]{3,}/g) || []);
  let hit = 0;
  for (const t of at) if (bt.has(t)) hit += 1;
  return at.size ? hit / at.size : 0;
};

function requiredOf(route) {
  const fromCard = (route.card?.requiredParams || []).map(p => ({ name: p.name, in: p.in || 'query' }));
  const fromSchema = ((route.schema || {}).parameters || []).filter(p => p.required).map(p => ({ name: p.name, in: p.in }));
  const all = [...fromCard, ...fromSchema];
  const seen = new Set();
  return all.filter(p => (seen.has(p.name) ? false : seen.add(p.name)));
}

// Discover, rank, bind, call. Every attempt is returned so the timeline can show what was tried.
export async function discoverAndCall({ need, bind, scoreHint = '' }) {
  const auth = await providerAuth();
  const found = await findProviders(need);
  const attempts = [];
  const providers = found.providers
    .map(p => ({ p, open: (auth.get(p.id)?.public || 0) > 0, text: overlap(need, `${p.name} ${p.category} ${p.capability_description || ''}`) }))
    .filter(x => x.open)
    .sort((a, b) => b.text - a.text);

  for (const { p } of providers.slice(0, 3)) {
    const routes = await findRoutes(need, p.id);
    const ranked = (routes.candidates || [])
      .map(r => ({ r, s: overlap(need, `${r.summary || ''} ${r.path || ''} ${r.card?.description || ''}`) + (r.verified2xxCount > 0 ? 0.5 : 0) + overlap(scoreHint, `${r.summary || ''} ${r.path || ''}`) }))
      .sort((a, b) => b.s - a.s);
    for (const { r } of ranked.slice(0, 4)) {
      const schema = await routeSchema(r.routeId);
      if (schema.json?.schema) r.schema = schema.json.schema;
      const bound = bind(r);
      if (!bound) { attempts.push({ provider: p.id, route: r.routeId, skipped: 'arguments could not be filled from the request' }); continue; }
      const started = Date.now();
      const call = await callRoute(r.routeId, bound);
      const ok = call.upstreamStatus >= 200 && call.upstreamStatus < 300;
      attempts.push({ provider: p.id, route: r.routeId, args: bound, status: call.upstreamStatus, ok, ms: call.ms });
      if (ok) return { ok: true, provider: p.id, route: r.routeId, args: bound, status: call.upstreamStatus, ms: call.ms, body: call.body, attempts };
    }
  }
  return { ok: false, attempts, error: providers.length ? 'every candidate call failed' : 'no callable service in the catalogue matched' };
}

// FX rate through whatever the catalogue offers for currency conversion.
export async function fxRate(base = 'INR', quote = 'USD') {
  const need = 'currency exchange rate conversion';
  const res = await discoverAndCall({
    need,
    scoreHint: 'rate conversion currency',
    bind: (route) => {
      const req = requiredOf(route);
      const query = {}, path_params = {};
      for (const p of req) {
        const n = p.name.toLowerCase();
        let v = null;
        if (n === 'base' || n === 'from' || n === 'source') v = base;
        else if (n === 'quote' || n === 'to' || n === 'target') v = quote;
        else if (n === 'symbols') v = quote;
        else if (n === 'amount') v = 1;
        if (!v) return null;
        (p.in === 'path' ? path_params : query)[p.name] = v;
      }
      const args = {};
      if (Object.keys(query).length) args.query = query;
      if (Object.keys(path_params).length) args.path_params = path_params;
      return Object.keys(args).length ? args : null;
    },
  });
  if (!res.ok) return { ok: false, error: res.error, attempts: res.attempts };
  const body = res.body || {};
  const rate = body.rate ?? body.rates?.[quote] ?? body.result ?? null;
  return {
    ok: rate !== null && rate !== undefined,
    rate, date: body.date || null, base: body.base || base, quote: body.quote || quote,
    provider: res.provider, route: res.route, args: res.args, status: res.status, ms: res.ms, attempts: res.attempts,
    error: rate === null || rate === undefined ? 'the service answered without a rate' : null,
  };
}

// Legal entity lookup through the registry services the catalogue exposes.
export async function entityLookup(name) {
  const need = 'company registry legal entity lookup by name';
  const res = await discoverAndCall({
    need,
    scoreHint: 'legal entity lei record search by name',
    bind: (route) => {
      const req = requiredOf(route);
      const query = {};
      for (const p of req) {
        const n = p.name.toLowerCase();
        if (n.includes('legalname')) query[p.name] = name;
        else if (/^(q|query|search|name|filter\[fulltext\])$/.test(n)) query[p.name] = name;
        else return null;
      }
      // the registry's name filter is optional, so bind it even when the route does not require it
      if (!Object.keys(query).length) {
        const anyName = ((route.schema || {}).parameters || []).find(p => /legalname|^q$|^search$/i.test(p.name));
        if (!anyName) return null;
        query[anyName.name] = name;
      }
      return { query };
    },
  });
  if (!res.ok) return { ok: false, error: res.error, attempts: res.attempts };
  const rows = res.body?.data || res.body?.results || [];
  const first = Array.isArray(rows) ? rows[0] : null;
  const attributes = first?.attributes || first || {};
  return {
    ok: Boolean(first),
    name: attributes?.entity?.legalName?.name || attributes?.name || null,
    lei: attributes?.lei || attributes?.id || null,
    status: attributes?.entity?.status || attributes?.registration?.status || null,
    provider: res.provider, route: res.route, args: res.args, status_: res.status, ms: res.ms,
    attempts: res.attempts,
    error: first ? null : 'the registry returned no entity for that name',
  };
}
