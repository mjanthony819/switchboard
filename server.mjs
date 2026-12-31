// Switchboard - single-file server. Generated from lib/*.mjs + server.mjs by build-bundle.mjs.

// ===== lib/text.mjs =====
// Small, boring text tools: tokens, overlap scoring and the entities a goal mentions.
// Everything here is deterministic on purpose - the same goal has to produce the same trace.

const IMPERATIVE = new Set(`check convert tell show find give get compare explain summarise summarize list fetch look search compute calculate plot add build make write review analyse analyze confirm verify describe`.split(/\s+/));

const STOP = new Set(`a an the is are was were be been being am do does did doing have has had of in on at to for from by with about into over after before between and or but if then than that this these those it its it's as i me my we our you your he she they them their what which who whom whose when where why how there here any some all not no yes please tell show give me find get latest recent current now today right weekend tomorrow yesterday best top new`.split(/\s+/));

function tokens(text) {
  return (String(text || '').toLowerCase().match(/[a-z0-9][a-z0-9'\-.]*/g) || []).filter(t => t.length > 1 && !STOP.has(t));
}

function overlap(needTokens, text) {
  if (!needTokens.length || !text) return 0;
  const hay = new Set(tokens(text));
  let hit = 0;
  for (const t of needTokens) if (hay.has(t)) hit += 1;
  return hit / needTokens.length;
}

// Capitalised words, numbers, currency codes, quoted strings - the raw material for parameters.
function entities(goal) {
  const out = { proper: [], numbers: [], currencies: [], quoted: [], places: [], subject: null };
  const quoted = (goal.match(/(?<![A-Za-z])["'`]([^"'`]{2,60})["'`](?![A-Za-z])/g) || []).filter(q => !/^['`]s\b/.test(q));
  out.quoted = quoted.map(q => q.slice(1, -1).trim());
  const words = goal.match(/[A-Za-z][A-Za-z0-9&.\-']*/g) || [];
  const sentences = goal.split(/(?<=[.?!;])\s+/);
  const firstWords = new Set(sentences.map(s => (s.match(/[A-Za-z][A-Za-z0-9&.\-']*/) || [''])[0]));
  const CURRENCY = /^(?:USD|EUR|GBP|INR|JPY|AUD|CAD|CHF|CNY|BTC|ETH)$/;
  for (const w of words) {
    const clean = w.replace(/'s$/, '');
    if (!/^[A-Z]/.test(clean)) continue;
    if (STOP.has(clean.toLowerCase()) || IMPERATIVE.has(clean.toLowerCase())) continue;
    if (firstWords.has(w)) continue;
    if (CURRENCY.test(clean)) continue;
    if (!out.proper.includes(clean)) out.proper.push(clean);
  }
  out.numbers = (goal.match(/\b\d+(?:[.,]\d+)?\b/g) || []);
  out.currencies = [...new Set((goal.match(/\b(?:USD|EUR|GBP|INR|JPY|AUD|CAD|CHF|CNY|BTC|ETH)\b/g) || []))];
  // The thing a question is about: "what does Wikipedia say about the euro" -> "euro".
  const about = goal.match(/\b(?:about|regarding|on|for)\s+([a-z0-9][\w'\-]*(?:\s+[a-z0-9][\w'\-]*){0,3})/i);
  if (about) {
    out.subject = about[1].replace(/\s+(today|right now|now|this week|this weekend|please)$/i, '').trim();
  }
  const place = goal.match(/\bin\s+([A-Z][A-Za-z'\-]+(?:\s+[A-Z][A-Za-z'\-]+)*)/);
  if (place && !CURRENCY.test(place[1])) out.places.push(place[1]);
  return out;
}

// A goal -> 1-3 things that need looking up. Split on conjunctions and question marks.
function splitNeeds(goal, max = 3) {
  const cleaned = goal.replace(/\s+/g, ' ').trim();
  const parts = cleaned
    .split(/\s*(?:;|,\s*(?:and|then|plus)\b|\band\b(?=\s+(?:what|who|how|when|where|is|are|does|do|tell|show|find|give|get|also|check))\s*|\?\s*|\bthen\b\s*)\s*/i)
    .map(s => s.replace(/^[\s,;]+|[\s,;?.]+$/g, '').trim())
    .filter(Boolean);
  const needs = [];
  for (const p of parts) {
    if (tokens(p).length < 2) continue;
    if (needs.some(n => n.toLowerCase() === p.toLowerCase())) continue;
    needs.push(p);
    if (needs.length >= max) break;
  }
  return needs.length ? needs : [cleaned];
}

function sentenceCase(s) {
  const t = String(s || '').trim();
  return t ? t[0].toUpperCase() + t.slice(1) : t;
}


// ===== lib/produck.mjs =====
// Produck API router client. Search finds services; call runs one route.
const BASE = process.env.PRODUCK_BASE || 'https://agentic.tryproduck.com/api/v1';
const pk_KEY = process.env.PRODUCK_API_KEY || '';

function hasKey() { return Boolean(pk_KEY); }

async function post(path, body) {
  const started = Date.now();
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${pk_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text.slice(0, 500) }; }
  return { status: res.status, ms: Date.now() - started, json, ok: res.ok };
}

async function get(path) {
  const started = Date.now();
  const res = await fetch(`${BASE}${path}`, { headers: { Authorization: `Bearer ${pk_KEY}` } });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text.slice(0, 500) }; }
  return { status: res.status, ms: Date.now() - started, json, ok: res.ok };
}

// Providers that can do a thing. No provider names are hardcoded anywhere in this repo.
async function findProviders(need) {
  const r = await post('/search', { query: need });
  return { ...r, providers: r.json?.providers || [] };
}

async function findRoutes(need, providerId) {
  const r = await post('/search', { query: need, provider: providerId });
  return { ...r, candidates: r.json?.candidates || [] };
}

async function routeSchema(routeId) {
  const r = await get(`/routes/${encodeURIComponent(routeId)}`);
  return { ...r, route: r.json || null };
}

// Verified shape: { route_id, query } -> { status, headers, body }.
async function callRoute(routeId, args = {}) {
  const r = await post('/call', { route_id: routeId, ...args });
  const body = r.json?.body ?? r.json;
  return { ...r, body, upstreamStatus: r.json?.status ?? r.status };
}

function services() {
  return get('/services');
}

// Which providers have routes this account can call without connecting a credential.
// The search results do not carry this, the catalogue does.
let authCache = null;
async function providerAuth() {
  if (authCache) return authCache;
  let r = await get('/services');
  for (let i = 0; i < 2 && !r.ok; i++) {
    await new Promise(res => setTimeout(res, 800));
    r = await get('/services');
  }
  const list = r.json?.services || r.json?.providers || [];
  if (!list.length) return new Map(); // do not cache a failure
  const map = new Map();
  for (const s of list) {
    const c = s.route_auth_counts || {};
    map.set(s.id, { public: c.public || 0, instant: c.instant || 0, managed: c.managed || 0, routes: s.route_count || 0, category: s.category || null });
  }
  authCache = map;
  return map;
}


// ===== lib/model.mjs =====
// Model client: planning, choosing and composing. OpenAI-compatible, keyless by default.
// Reliability matters more than cleverness here, so it tries a few model names with short
// backoffs and gives every request its own timeout instead of hanging a run.
const ENDPOINT = process.env.MODEL_ENDPOINT || 'https://text.pollinations.ai/openai';
const MODELS = process.env.MODEL_NAME ? [process.env.MODEL_NAME] : ['openai', 'mistral', 'openai-fast'];
const mdl_KEY = process.env.MODEL_KEY || '';

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function once(model, messages, temperature, maxTokens, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (mdl_KEY) headers.Authorization = 'Bearer ' + mdl_KEY;
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model, messages, temperature, max_tokens: maxTokens }),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const body = await res.text();
      const err = new Error(`model ${model} ${res.status} ${body.slice(0, 120)}`);
      err.retryable = res.status === 402 || res.status === 429 || res.status >= 500;
      throw err;
    }
    const data = await res.json();
    const text = data?.choices?.[0]?.message?.content;
    if (typeof text !== 'string' || !text.trim()) throw new Error(`model ${model} returned no text`);
    return text;
  } finally {
    clearTimeout(timer);
  }
}

async function chat(messages, { temperature = 0.2, maxTokens = 900, attempts = 3, timeoutMs = 40000 } = {}) {
  let lastErr;
  for (const model of MODELS) {
    for (let i = 0; i < attempts; i++) {
      try {
        return await once(model, messages, temperature, maxTokens, timeoutMs);
      } catch (e) {
        lastErr = e;
        if (e.retryable === false) break;
        await sleep(700 + i * 1200);
      }
    }
  }
  throw lastErr || new Error('no model available');
}

function jsonFrom(text) {
  const s = text.indexOf('{');
  const e = text.lastIndexOf('}');
  if (s < 0 || e < s) throw new Error('model did not return JSON');
  return JSON.parse(text.slice(s, e + 1));
}


// ===== lib/agent.mjs =====
// The agent's judgement, kept deterministic and inspectable: split the goal, score routes against
// the catalogue's own descriptions, bind parameters from what the goal actually says, and compose
// an answer out of returned values only. Same goal in, same trace out.

// ---------- planning ----------
function plan(goal) {
  const needs = splitNeeds(goal, 3);
  return {
    goal_restated: goal,
    capabilities: needs.map(need => ({ need, why: 'split from the goal on a conjunction or question boundary' })),
  };
}

// ---------- route shape ----------
function params(route) {
  const list = ((route.schema || {}).parameters || []).map(p => ({ name: p.name, in: p.in, required: Boolean(p.required), type: p.schema?.type }));
  if (list.length) return list;
  const card = route.card || {};
  return (card.requiredParams || []).map(p => ({ name: p.name, in: p.in || 'query', required: true, type: p.type }));
}

// A route we can call with parameters we know how to fill.
function callability(route) {
  const ps = params(route);
  const blocking = ps.filter(p => p.required && !['query', 'path'].includes(p.in));
  const apiKey = ps.find(p => p.required && /api_?key|apikey|token|authorization/i.test(p.name));
  const pol = route.auth_policy, st = route.auth_status;
  const score = route.verified2xxCount > 0 ? 3 : (pol === 'public' || st === 'public') ? 2.5 : (pol === 'instant' || st === 'instant') ? 1.5 : 1;
  return { tier: score, blocked: blocking.length ? `needs a ${blocking[0].in} parameter this caller cannot send` : null, needsKey: Boolean(apiKey) };
}

// ---------- scoring ----------
const KEY_HINTS = /(search|query|filter|lookup|find|price|rate|weather|forecast|entity|legal|record|summary|article|convert|list|get|fetch)/i;

function scoreRoute(goal, need, route, ents = { proper: [], places: [], currencies: [], numbers: [], quoted: [] }) {
  const needTokens = tokens(need);
  const summary = overlap(needTokens, route.summary || '');
  const path = overlap(needTokens, route.path || '');
  const desc = overlap(needTokens, (route.card || {}).description || '');
  const verb = KEY_HINTS.test(`${route.path} ${route.summary}`) ? 0.15 : 0;
  const { tier, blocked, needsKey } = callability(route);
  const requiredCount = params(route).filter(p => p.required).length;
  const textScore = summary * 3 + path * 2 + desc * 1.5;
  const proven = Math.log10(1 + (route.verified2xxCount || 0)) * 0.6;
  let score = textScore + verb + tier * 0.6 + proven - requiredCount * 0.15;
  const why = [`text ${textScore.toFixed(2)}`, `callable tier ${tier}`, `${route.verified2xxCount || 0} successful calls seen`];
  if (blocked) { score -= 4; why.push(blocked); }
  if (needsKey) { score -= 4; why.push('needs an API key we do not have'); }
  if (route.auth_status === 'connect_required' && route.auth_policy !== 'public') { score -= 2.5; why.push('needs a connected credential'); }
  // A route we can actually fill in is worth more than one that reads well but has holes.
  const fit = bindParams(route, { need, goal, ents });
  if (fit.missing.length) { score -= 3; why.push(`cannot fill ${fit.missing.join(', ')}`); }
  else if (Object.keys(fit.query).length + Object.keys(fit.pathParams).length > 0) { score += 1.2; why.push('every parameter can be filled from the goal'); }
  return { score, textScore, why };
}

// ---------- parameter binding ----------
const NAME_PARAM = /(^|\.|\[)(q|query|search|filter|fulltext|text|term|keyword|title|name|legalname|company|entity)$/i;
const LIMIT_PARAM = /(limit|per_?page|page\[size\]|count|top|size|num|max_results|rows)$/i;
const CURRENCY_PARAM = /(vs_?currenc|base|quote|from|to|currency|target)$/i;
const ID_PARAM = /(^|_)(ids?|coin|coins|symbols?|slugs?|codes?)$/i;
const PLACE_PARAM = /(city|place|location|town|address|locality|q)$/i;

function bindParams(route, ctx) {
  const { need, goal, ents } = ctx;
  const query = {};
  const pathParams = {};
  const missing = [];
  const used = new Set();
  const place = ents.places[0] || null;
  const proper = ents.proper[0] || null;
  const coords = ents.coords || null;
  const subject = ents.subject || null;

  const coerce = (value, type) => {
    if (value === undefined || value === null) return value;
    if (type === 'integer' || type === 'number') {
      const n = Number(String(value).replace(/[^0-9.\-]/g, ''));
      return Number.isFinite(n) ? n : value;
    }
    if (type === 'boolean') return value === true || value === 'true';
    if (type === 'array') return Array.isArray(value) ? value.join(',') : String(value);
    if (type === 'string' || !type) return typeof value === 'string' ? value : String(value);
    return value;
  };

  let currencySeen = 0;
  for (const p of params(route)) {
    const name = p.name;
    const bare = name.replace(/\[[^\]]*\]/g, '').replace(/^.*\./, '');
    const slot = p.in === 'path' ? pathParams : p.in === 'query' ? query : null;
    let value;

    if (!slot) { if (p.required) missing.push(`${name} (${p.in})`); continue; }
    // An opaque identifier in the path (officeId, cwsuId, zoneId) cannot be guessed from a goal.
    if (p.in === 'path' && !/^(title|name|q|query|search|id|code|symbol|slug|city|country|lei|base|quote)$/i.test(name)) { if (p.required) missing.push(`${name} (opaque id)`); continue; }
    if (/api_?key|apikey|token|authorization|secret/i.test(name)) { if (p.required) missing.push(`${name} (needs a key)`); continue; }
    if (/^filter\[fulltext\]$/i.test(name)) { if (p.required) missing.push(name); continue; }
    if (/^page\[number\]$/i.test(name)) value = 1;
    else if (/^page\[size\]$/i.test(name)) value = 3;
    else if (LIMIT_PARAM.test(name) && p.type !== 'array') value = 3;
    else if (/^timezone$/i.test(name)) value = 'auto';
    else if (/^current$/i.test(name)) value = 'temperature_2m,wind_speed_10m';
    else if (/^daily$/i.test(name)) value = 'temperature_2m_max,temperature_2m_min,precipitation_probability_max';
    else if (/^forecast_days$/i.test(name)) value = 7;
    else if (/^(date|start_?date|end_?date|from|to|since|until)$/i.test(name) && /today|tomorrow|yesterday|this week|last week|\d{4}-\d{2}-\d{2}/i.test(goal)) value = null;
    else if (/^latitude$/i.test(name) && coords) value = coords.lat;
    else if (/^longitude$/i.test(name) && coords) value = coords.lon;
    else if (/^vs_?currenc(y|ies)$/i.test(name)) value = ents.currencies[0]?.toLowerCase() || 'usd';
    else if (CURRENCY_PARAM.test(name) && ents.currencies.length) {
      const i = Math.min(currencySeen, ents.currencies.length - 1);
      value = (ents.currencies[i] || ents.currencies[0]).toUpperCase();
    }
    else if (/^ids$/i.test(name) && proper) value = proper.toLowerCase();
    else if (/^(names|symbols|slugs)$/i.test(name) && proper) value = /symbols/i.test(name) ? proper.toLowerCase() : proper;
    else if (ID_PARAM.test(name) && proper) value = /ids?$/i.test(name) ? proper.toLowerCase() : null;
    else if (/lei$/i.test(name)) value = (goal.match(/\b[A-Z0-9]{18,20}\b/) || [])[0] || null;
    else if (/^symbol$/i.test(name)) value = (goal.match(/\b[A-Z]{2,5}\b/) || [])[0] || null;
    else if (bare.toLowerCase().includes('legalname')) value = proper || need;
    else if (NAME_PARAM.test(name) || (p.in === 'path' && /title|name|id$/i.test(name))) {
      value = bare.toLowerCase() === 'name' && place ? place : (proper || subject || need);
    }
    else if (PLACE_PARAM.test(name) && place) value = place;
    else if (/^title$/i.test(name)) value = proper || subject || need;

    if (value === undefined || value === null || value === '') {
      if (p.required) missing.push(name);
      continue;
    }
    if (CURRENCY_PARAM.test(name) && ents.currencies.length) currencySeen += 1;
    slot[name] = coerce(value, p.type);
    used.add(name);
  }

  // Optional parameters that carry the thing the goal is about, so a route is asked a real question
  // rather than a broad one. Only filled from entities the goal actually contains.
  const fillOptional = [
    [/^ids$/i, () => proper && proper.toLowerCase()],
    [/^names$/i, () => proper],
    [/^filter\[entity\.legalName\]$/i, () => proper],
    [/^(q|query|search)$/i, () => need],
    [/^filter\[fulltext\]$/i, () => (Object.keys(query).some(k => /^filter\[(?!fulltext)/i.test(k)) ? null : need)],
  ];
  for (const p of params(route)) {
    if (p.required || p.in !== 'query' || query[p.name] !== undefined) continue;
    for (const [re, make] of fillOptional) {
      if (!re.test(p.name)) continue;
      const v = make();
      if (v) { query[p.name] = coerce(v, p.type); used.add(p.name); }
    }
  }

  // A broad fulltext filter fights a precise one: if a specific filter is set, drop the broad one.
  if (query['filter[fulltext]'] !== undefined && Object.keys(query).some(k => /^filter\[(?!fulltext)/i.test(k))) {
    delete query['filter[fulltext]'];
    used.delete('filter[fulltext]');
  }

  return { query, pathParams, missing, notes: used.size ? [`bound ${[...used].join(', ')}`] : [] };
}

// Coordinates for a place name, by asking the catalogue for a geocoding service.
async function geocode(place, emit = () => {}) {
  const need = 'geocode a place name to latitude and longitude';
  const found = await findProviders(need);
  for (const provider of found.providers.slice(0, 3)) {
    const routes = await findRoutes(need, provider.id);
    for (const route of routes.candidates.slice(0, 4)) {
      const { blocked, needsKey } = callability(route);
      if (blocked || needsKey) continue;
      const ps = params(route);
      if (!ps.some(p => p.required && /name|q|query|search|city/i.test(p.name))) continue;
      const bind = bindParams(route, { need, goal: place, ents: { proper: [place], places: [place], currencies: [], numbers: [], quoted: [] } });
      if (bind.missing.length) continue;
      const call = await callRoute(route.routeId, { query: { ...bind.query, [Object.keys(bind.query).find(k => /name|q|query|search|city/i.test(k)) || 'name']: place } });
      if (!call.ok) continue;
      const coords = findCoords(call.body);
      if (coords) {
        emit({ type: 'hop', hop: { need: `coordinates for ${place}`, provider: provider.id, route_id: route.routeId, method: route.method, path: route.path, query: { name: place }, status: call.upstreamStatus, ms: call.ms, ok: true, empty: false, preview: previewOf(call.body), evidence: snippet(call.body), error: null, role: 'resolver' } });
        return { ...coords, provider: provider.id, route: route.routeId, place };
      }
    }
  }
  return null;
}

function findCoords(body) {
  const seen = [];
  const walk = (v, depth) => {
    if (!v || depth > 4 || typeof v !== 'object') return null;
    const lat = v.latitude ?? v.lat ?? v.latitudeDegrees;
    const lon = v.longitude ?? v.lon ?? v.lng ?? v.longitudeDegrees;
    if (typeof lat === 'number' && typeof lon === 'number') return { lat, lon, name: v.name || v.label || null, country: v.country || v.country_code || null };
    for (const k of Object.keys(v)) {
      const r = walk(v[k], depth + 1);
      if (r) return r;
    }
    return null;
  };
  if (Array.isArray(body)) { for (const item of body) { const r = walk(item, 0); if (r) return r; } return null; }
  return walk(body, 0);
}

function previewOf(value) {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return { type: 'array', length: value.length, sample: JSON.stringify(value[0] ?? null).slice(0, 400) };
  if (typeof value === 'object') {
    const data = value.data ?? value.results ?? value.items ?? value.records ?? null;
    if (Array.isArray(data)) return { type: 'object', keys: Object.keys(value).slice(0, 10), dataLength: data.length, sample: JSON.stringify(data[0] ?? null).slice(0, 500) };
    return { type: 'object', keys: Object.keys(value).slice(0, 10), sample: JSON.stringify(value).slice(0, 500) };
  }
  return { type: typeof value, sample: String(value).slice(0, 300) };
}

const META_KEYS = /^(generationtime_ms|utc_offset_seconds|timezone_abbreviation|latency_ms|interval|body_truncated|status|error_code|error_message)$/i;

// Did anything real come back? A response with only timing metadata is a miss, not a result.
function hasContent(body) {
  let found = false;
  const walk = (v, key, depth) => {
    if (found || depth > 5 || v === null || v === undefined) return;
    if (Array.isArray(v)) { v.slice(0, 5).forEach(x => walk(x, key, depth + 1)); return; }
    if (typeof v === 'object') { for (const [k, x] of Object.entries(v)) walk(x, k, depth + 1); return; }
    if (META_KEYS.test(key)) return;
    const text = String(v).trim();
    if (text.length > 0) found = true;
  };
  walk(body, '', 0);
  return found;
}

function snippet(body, limit = 6000) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return text.length > limit ? text.slice(0, limit) + '...[truncated]' : text;
}

// ---------- composing ----------
const STRONG = /(legal_?name|name|title|status|price|rate|amount|temperature|summary|description|lei|city|country|currency|symbol|market_cap|total|change|percent|value|max|min|date)/i;
const DULL = /^(type|id|href|url|link|self|etag|revision|page|per_page|api_key|logo|image|thumbnail|generationtime_ms|utc_offset_seconds|interval|elevation|latitude|longitude|timezone_abbreviation|admin1_id|admin2_id|country_id|feature_code|timezone)$/i;

function leaves(value, base = '', out = [], depth = 0) {
  if (out.length > 200 || depth > 8) return out;
  if (value === null || value === undefined) return out;
  if (Array.isArray(value)) { value.slice(0, 3).forEach((v, i) => leaves(v, `${base}[${i}]`, out, depth + 1)); return out; }
  if (typeof value === 'object') { for (const [k, v] of Object.entries(value)) leaves(v, base ? `${base}.${k}` : k, out, depth + 1); return out; }
  const key = base.split('.').pop().replace(/\[\d+\]/g, '');
  if (DULL.test(key)) return out;
  if (/units?$/i.test(key) || /units/i.test(base)) return out;
  const text = String(value).trim();
  if (!text || text.length > 140 || /^https?:\/\//i.test(text)) return out;
  if (/^(%|°C|°F|mm|km\/h|m\/s|iso8601|seconds|usd|eur|inr)$/i.test(text)) return out;
  out.push({ path: base, key, value: text });
  return out;
}

const WEIGHT = [
  [/^(legal_?name|name|title|status|rate|price|current_price|temperature_2m|description)$/i, 4],
  [/^(summary|abstract|max|min|temperature_2m_max|temperature_2m_min|market_cap|total_volume|change|percent|count|total)$/i, 2],
  [/^(date|lei|id|publishdate|creationdate|time)$/i, 1],
];

function stripTags(text) {
  return String(text).replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
}

function valueWeight(leaf) {
  for (const [re, w] of WEIGHT) if (re.test(leaf.key)) return w;
  return 1.5;
}

function compose(goal, hops) {
  const ok = hops.filter(h => h.ok && h.role !== 'resolver');
  const resolverHops = hops.filter(h => h.role === 'resolver');
  const answered = new Set(ok.map(h => h.need));
  const failed = hops.filter(h => !h.ok && !answered.has(h.need));

  if (!ok.length) {
    return {
      answer: `None of the services this account can call answered that. ${failed.length} attempt${failed.length === 1 ? '' : 's'} failed; the trace shows each one and why it stopped.`,
      lines: [],
    };
  }

  const lines = [];
  for (const [i, h] of ok.entries()) {
    const cite = i + 1;
    const flat = leaves(h.body || {}).map(l => ({ ...l, value: stripTags(l.value) })).filter(l => l.value);
    const ranked = [...flat].sort((a, b) => valueWeight(b) - valueWeight(a));
    const seen = new Set();
    const picks = [];
    for (const leaf of ranked) {
      if (picks.length >= 4) break;
      const short = leaf.key.replace(/^.*\./, '');
      if (seen.has(short)) continue;
      seen.add(short);
      picks.push(leaf);
    }
    const shown = picks.map(p => `${p.key.replace(/^.*\./, '')}: ${p.value}`).join('; ');
    lines.push({ cite, provider: h.provider, route: h.route_id, need: h.need, text: shown, values: picks.map(p => p.value) });
  }

  const parts = [];
  parts.push(resolverHops.length ? 'Here is what came back, after resolving the parameters the services needed.' : 'Here is what came back.');
  for (const line of lines) parts.push(`${line.provider} (${line.route}) returned ${line.text} [${line.cite}].`);
  const unresolved = [...new Set(failed.map(f => f.need))];
  if (unresolved.length) parts.push(`Not answered: ${unresolved.map(n => `${n} (${(failed.find(f => f.need === n) || {}).error || 'no service returned data'})`).join('; ')}.`);

  return { answer: parts.join(' '), lines };
}

function gate(answer, evidenceText) {
  const strip = s => s.replace(/\[\d+\]/g, ' ').replace(/\d{4}-\d{2}-\d{2}(?:T[\d:.]+)?/g, ' ').replace(/\d{1,2}:\d{2}(:\d{2})?/g, ' ');
  const allowed = new Set(strip(evidenceText).match(/-?\d+(?:[.,]\d+)?/g) || []);
  const numbers = strip(answer).match(/-?\d+(?:[.,]\d+)?/g) || [];
  const unsupported = numbers.filter(n => !allowed.has(n));
  return { ok: unsupported.length === 0, numbers, unsupported };
}


// ===== lib/run.mjs =====
// Orchestrator: plan -> discover -> score -> bind -> call (with fallback) -> compose -> check numbers.
// Every decision and every call is emitted as an event, so the page can show the run as it happens.

const MAX_CAPABILITIES = 3;
const MAX_PROVIDER_TRIES = 3;
const USE_MODEL = Boolean(process.env.MODEL_ENDPOINT && process.env.MODEL_KEY);

// ---------- optional model path ----------
// Off unless MODEL_ENDPOINT and MODEL_KEY are set: the deterministic planner and composer are the
// default so a run never depends on a third-party model quota.
async function modelPlan(goal) {
  const out = jsonFrom(await chat([
    { role: 'system', content: `Break the goal into at most ${MAX_CAPABILITIES} capability needs an API catalogue could satisfy. Do not name providers. Reply with JSON {"capabilities":[{"need":"..."}]}.` },
    { role: 'user', content: goal },
  ], { maxTokens: 400 }));
  return { goal_restated: goal, capabilities: (out.capabilities || []).slice(0, MAX_CAPABILITIES) };
}

async function modelCompose(goal, hops) {
  const evidence = hops.filter(h => h.ok).map((h, i) => `[${i + 1}] ${h.provider} ${h.route_id} ${JSON.stringify(h.query)}\n${h.evidence}`).join('\n').slice(0, 12000);
  const text = await chat([
    { role: 'system', content: 'Answer using only the evidence. Cite with [n]. Every number must appear in the evidence. Three sentences at most. Plain first person.' },
    { role: 'user', content: `Goal: ${goal}\nEvidence:\n${evidence}` },
  ], { maxTokens: 400 });
  return text.trim();
}

// ---------- provider ranking ----------
function providerScore(need, provider, auth) {
  const needTokens = tokens(need);
  const text = `${provider.name} ${provider.category} ${provider.capability_description || ''}`;
  const textScore = overlap(needTokens, text);
  const counts = auth?.get(provider.id) || provider.route_auth_counts || {};
  const open = (counts.public || 0) > 0;
  const instant = (counts.instant || 0) > 0;
  const callable = open || instant;
  return { score: textScore + (open ? 0.9 : 0) + (instant ? 0.3 : 0) - (open ? 0 : 0.6), callable, open, textScore };
}

async function runGoal(goal, emit = () => {}) {
  const started = Date.now();
  const trace = { goal, plan: null, hops: [], answer: null, gate: null, mode: USE_MODEL ? 'model' : 'deterministic' };

  emit({ type: 'stage', stage: 'plan', message: 'splitting the goal into things that need looking up' });
  let thePlan;
  try {
    thePlan = USE_MODEL ? await modelPlan(goal) : plan(goal);
  } catch (e) {
    thePlan = plan(goal);
    emit({ type: 'notice', message: 'model planner failed, using the deterministic split: ' + e.message });
  }
  thePlan.capabilities = (thePlan.capabilities || []).slice(0, MAX_CAPABILITIES);
  trace.plan = thePlan;
  emit({ type: 'plan', plan: thePlan });

  const auth = await providerAuth();
  const goalEnts = entities(goal);
  const merge = (base, extra) => ({
    proper: extra.proper.length ? extra.proper : base.proper,
    places: extra.places.length ? extra.places : base.places,
    currencies: extra.currencies.length ? extra.currencies : base.currencies,
    numbers: extra.numbers.length ? extra.numbers : base.numbers,
    quoted: extra.quoted.length ? extra.quoted : base.quoted,
    subject: extra.subject || base.subject,
  });

  for (const [ci, capability] of thePlan.capabilities.entries()) {
    const ents = merge(goalEnts, entities(capability.need));
    emit({ type: 'stage', stage: 'discover', message: `searching the catalogue for: ${capability.need}`, capability: ci + 1 });

    const found = await findProviders(capability.need);
    if (!found.ok) {
      trace.hops.push({ need: capability.need, ok: false, error: `catalogue search failed (HTTP ${found.status})`, provider: null });
      emit({ type: 'hop', hop: trace.hops.at(-1) });
      continue;
    }
    const ranked = found.providers
      .map(p => ({ provider: p, ...providerScore(capability.need, p, auth) }))
      .sort((a, b) => b.score - a.score);

    emit({
      type: 'providers',
      need: capability.need,
      count: found.providers.length,
      callable: ranked.filter(r => r.callable).length,
      ms: found.ms,
      top: ranked.slice(0, 6).map(r => ({ id: r.provider.id, name: r.provider.name, category: r.provider.category, callable: r.callable, score: Number(r.textScore.toFixed(2)) })),
      gated: ranked.filter(r => !r.callable).map(r => r.provider.id),
    });

    if (!ranked.length) {
      trace.hops.push({ need: capability.need, ok: false, error: 'no service in the catalogue matches this need', provider: null });
      emit({ type: 'hop', hop: trace.hops.at(-1) });
      emit({ type: 'unresolved', need: capability.need });
      continue;
    }

    // Prefer services this account can call; keep the gated ones as a last resort so the trace can show why.
    // Services that need no extra credential go first and, when there are any, are the only ones tried:
    // a run should not spend its budget collecting 401s from services this account has not connected.
    const open = ranked.filter(r => r.open);
    const fallbackPool = ranked.filter(r => !r.open && r.callable).concat(ranked.filter(r => !r.callable));
    const pool = (open.length ? open : fallbackPool).slice(0, MAX_PROVIDER_TRIES);
    let chosen = null;

    for (const { provider } of pool) {
      const routes = await findRoutes(capability.need, provider.id);
      let gatedProvider = false;
      // The catalogue's own search ranking is the prior: it is the semantic matcher, so a route it
      // puts first starts ahead. Our own signals then decide between near-equals.
      const scored = (routes.candidates || [])
        .map((route, index) => {
          const s = scoreRoute(goal, capability.need, route, ents);
          const prior = Math.max(0, 4 - index) * 1.1;
          return { route, textScore: s.textScore, score: s.score + prior, why: [...s.why, `catalogue rank ${index + 1}`] };
        })
        .sort((a, b) => b.score - a.score);
      const usable = scored;

      emit({
        type: 'routes',
        provider: provider.id,
        count: scored.length,
        ms: routes.ms,
        best: scored.slice(0, 3).map(s => ({ route: s.route.routeId, score: Number(s.score.toFixed(2)), why: s.why })),
      });
      if (!scored.length) {
        emit({ type: 'fallback', need: capability.need, from: provider.id, why: 'no route inside this service matches the need' });
        continue;
      }

      for (const candidate of usable.slice(0, 3)) {
        if (gatedProvider) break;
        const route = candidate.route;
        const { blocked, needsKey } = callability(route);
        if (blocked || needsKey) {
          emit({ type: 'fallback', need: capability.need, from: `${provider.id} ${route.routeId}`, why: blocked || 'needs an API key this account does not have' });
          continue;
        }

        // The search result carries only required parameters; the full schema has the optional ones
        // too, which is where the useful filters live (ids, search, filters).
        const schema = await routeSchema(route.routeId);
        if (schema.json?.schema) route.schema = schema.json.schema;

        // A provider's own name is never the thing being asked about: drop it from the nouns we bind.
        const avoid = new Set(tokens(`${provider.id} ${provider.name}`));
        const ctxEnts = { ...ents, proper: ents.proper.filter(p => !avoid.has(p.toLowerCase())) };
        let ctx = { need: capability.need, goal, ents: ctxEnts };
        let bind = bindParams(route, ctx);
        const wantsCoords = bind.missing.some(m => /lat|lon/i.test(m));
        const place = ents.places[0];

        if (wantsCoords && place) {
          emit({ type: 'stage', stage: 'resolve', message: `${route.routeId} needs coordinates for ${place}, looking them up first` });
          const coords = await geocode(place, ev => { trace.hops.push(ev.hop); emit(ev); });
          if (coords) {
            ctx = { ...ctx, ents: { ...ctxEnts, coords } };
            bind = bindParams(route, ctx);
            bind.missing = bind.missing.filter(m => !/lat|lon/i.test(m));
          }
        }

        emit({
          type: 'route-choice',
          route: route.routeId,
          provider: provider.id,
          query: bind.query,
          pathParams: bind.pathParams,
          reason: candidate.why.join(' · '),
          schemaMs: schema.ms,
          missing: bind.missing,
        });

        if (bind.missing.length) {
          emit({ type: 'fallback', need: capability.need, from: `${provider.id} ${route.routeId}`, why: `cannot fill required parameter(s): ${bind.missing.join(', ')}` });
          continue;
        }

        // The same route with the same arguments twice in one run is a wasted call, not an answer.
        const signature = `${route.routeId}|${JSON.stringify(bind.query)}|${JSON.stringify(bind.pathParams)}`;
        if (trace.hops.some(h => h.signature === signature)) {
          emit({ type: 'fallback', need: capability.need, from: `${provider.id} ${route.routeId}`, why: 'this exact call already ran for another part of the goal' });
          continue;
        }

        const args = {};
        if (Object.keys(bind.query).length) args.query = bind.query;
        if (Object.keys(bind.pathParams).length) args.path_params = bind.pathParams;
        const call = await callRoute(route.routeId, args);
        const body = call.body;
        const upstreamOk = call.upstreamStatus >= 200 && call.upstreamStatus < 300;
        const empty = upstreamOk && (isEmpty(body) || !hasContent(body));
        const hop = {
          need: capability.need,
          signature,
          provider: provider.id,
          route_id: route.routeId,
          method: route.method,
          path: route.path,
          query: bind.query,
          pathParams: bind.pathParams,
          status: call.upstreamStatus,
          ms: call.ms,
          ok: Boolean(upstreamOk && !empty),
          empty,
          preview: previewOf(body),
          evidence: upstreamOk ? snippet(body) : null,
          body: upstreamOk ? body : null,
          error: upstreamOk ? (empty ? 'returned nothing usable' : null) : (call.json?.body?.message || call.json?.body?.reason || call.json?.error || call.json?.message || `HTTP ${call.upstreamStatus}`),
        };
        trace.hops.push(hop);
        emit({ type: 'hop', hop: { ...hop, evidence: undefined, body: undefined } });

        if (hop.ok) { chosen = hop; break; }
        emit({ type: 'fallback', need: capability.need, from: `${provider.id} ${route.routeId}`, why: hop.error });
        // One credential wall is enough: this account has not connected the provider, so stop here.
        if (/unauthenticated|unauthorized|connect_required|not authenticated/i.test(String(hop.error))) {
          gatedProvider = true;
          emit({ type: 'fallback', need: capability.need, from: provider.id, why: 'this account has not connected a credential for this service, skipping its other routes' });
        }
      }
      if (chosen) break;
    }

    if (!chosen) emit({ type: 'unresolved', need: capability.need });
  }

  // ---------- compose ----------
  emit({ type: 'stage', stage: 'compose', message: 'writing one answer from what came back' });
  let composed = compose(goal, trace.hops);
  let answer = composed.answer;
  if (USE_MODEL) {
    try { answer = await modelCompose(goal, trace.hops); } catch (e) { emit({ type: 'notice', message: 'model composer failed, using the deterministic answer: ' + e.message }); }
  }
  const evidenceText = trace.hops.filter(h => h.ok).map(h => h.evidence || '').join('\n');
  trace.answer = answer;
  trace.lines = composed.lines;
  trace.gate = gate(answer, evidenceText);
  trace.ms = Date.now() - started;
  trace.services = [...new Set(trace.hops.filter(h => h.ok && h.provider).map(h => h.provider))];
  trace.calls = trace.hops.length;
  trace.failures = trace.hops.filter(h => !h.ok).length;
  emit({ type: 'done', trace });
  return trace;
}

function isEmpty(value) {
  if (value === null || value === undefined) return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'object') {
    const data = value.data ?? value.results ?? value.items ?? value.records ?? null;
    if (Array.isArray(data)) return data.length === 0;
    if (data && typeof data === 'object') return Object.keys(data).length === 0;
    return Object.keys(value).length === 0;
  }
  if (typeof value === 'string') return value.trim().length === 0;
  return false;
}


// ===== server.mjs =====
// Switchboard server: serves the UI and proxies Produck calls (the API key never reaches the browser).
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';

const PORT = Number(process.env.PORT || 8000);
const ROOT = new URL('./', import.meta.url).pathname;
const runs = new Map();

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml' };

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  if (url.pathname === '/api/health') {
    return send(res, 200, { ok: true, key: hasKey() });
  }

  if (url.pathname === '/api/catalogue') {
    const r = await services();
    const list = r.json?.services || [];
    const auth = list.reduce((acc, s) => {
      const c = s.route_auth_counts || {};
      acc.managed += c.managed || 0; acc.public += c.public || 0; acc.instant += c.instant || 0;
      return acc;
    }, { managed: 0, public: 0, instant: 0 });
    return send(res, 200, { providers: list.length, categories: new Set(list.map(s => s.category)).size, routes: auth });
  }

  if (url.pathname === '/api/run' && req.method === 'POST') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let goal = '';
    try { goal = (JSON.parse(Buffer.concat(chunks).toString() || '{}').goal || '').trim(); } catch {}
    if (!goal) return send(res, 400, { error: 'a goal is required' });
    if (!hasKey()) return send(res, 500, { error: 'PRODUCK_API_KEY is not set on the server' });

    const id = Math.random().toString(36).slice(2, 10);
    const state = { id, events: [], done: false, trace: null, error: null };
    runs.set(id, state);

    runGoal(goal, ev => { state.events.push(ev); if (ev.type === 'done') { state.done = true; state.trace = ev.trace; } })
      .catch(e => { state.error = e.message; state.done = true; state.events.push({ type: 'error', message: e.message }); });

    return send(res, 200, { id });
  }

  const stream = url.pathname.match(/^\/api\/run\/([a-z0-9]+)\/events$/);
  if (stream) {
    const state = runs.get(stream[1]);
    if (!state) return send(res, 404, { error: 'unknown run' });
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
    if (!state) return send(res, 404, { error: 'unknown run' });
    return send(res, 200, { id: state.id, done: state.done, trace: state.trace, error: state.error });
  }

  // static
  const path = url.pathname === '/' ? '/index.html' : url.pathname;
  const file = join(ROOT, normalize(path).replace(/^([/\\])+/, ''));
  if (!file.startsWith(ROOT)) return send(res, 403, { error: 'no' });
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(body);
  } catch {
    send(res, 404, { error: 'not found' });
  }
});

server.listen(PORT, () => {
  console.log(`Switchboard on http://localhost:${PORT}  (produck key: ${hasKey() ? 'set' : 'MISSING'})`);
});
