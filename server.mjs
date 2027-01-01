// Switchboard - single-file server. Generated from lib/*.mjs + server.mjs by build-bundle.mjs.

import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// ===== lib/text.mjs =====
// Small, boring text tools: text_tokens, text_overlap scoring and the text_entities a goal mentions.
// Everything here is deterministic on purpose - the same goal has to produce the same trace.

const text_IMPERATIVE = new Set(`check convert tell show find give get compare explain summarise summarize list fetch look search compute calculate plot add build make write review analyse analyze confirm verify describe`.split(/\s+/));

const text_STOP = new Set(`a an the is are was were be been being am do does did doing have has had of in on at to for from by with about into over after before between and or but if then than that this these those it its it's as i me my we our you your he she they them their what which who whom whose when where why how there here any some all not no yes please tell show give me find get latest recent current now today right weekend tomorrow yesterday best top new`.split(/\s+/));

function text_tokens(text) {
  return (String(text || '').toLowerCase().match(/[a-z0-9][a-z0-9'\-.]*/g) || []).filter(t => t.length > 1 && !text_STOP.has(t));
}

function text_overlap(needTokens, text) {
  if (!needTokens.length || !text) return 0;
  const hay = new Set(text_tokens(text));
  let hit = 0;
  for (const t of needTokens) if (hay.has(t)) hit += 1;
  return hit / needTokens.length;
}

// Capitalised words, numbers, currency codes, quoted strings - the raw material for parameters.
function text_entities(goal) {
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
    if (text_STOP.has(clean.toLowerCase()) || text_IMPERATIVE.has(clean.toLowerCase())) continue;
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
function text_splitNeeds(goal, max = 3) {
  const cleaned = goal.replace(/\s+/g, ' ').trim();
  const parts = cleaned
    .split(/\s*(?:;|,\s*(?:and|then|plus)\b|\band\b(?=\s+(?:what|who|how|when|where|is|are|does|do|tell|show|find|give|get|also|check))\s*|\?\s*|\bthen\b\s*)\s*/i)
    .map(s => s.replace(/^[\s,;]+|[\s,;?.]+$/g, '').trim())
    .filter(Boolean);
  const needs = [];
  for (const p of parts) {
    if (text_tokens(p).length < 2) continue;
    if (needs.some(n => n.toLowerCase() === p.toLowerCase())) continue;
    needs.push(p);
    if (needs.length >= max) break;
  }
  return needs.length ? needs : [cleaned];
}

function text_sentenceCase(s) {
  const t = String(s || '').trim();
  return t ? t[0].toUpperCase() + t.slice(1) : t;
}


// ===== lib/produck.mjs =====
// Produck API router client. Search finds pk_services; call runs one route.
const pk_BASE = process.env.PRODUCK_BASE || 'https://agentic.tryproduck.com/api/v1';
const pk_KEY = process.env.PRODUCK_API_KEY || '';

function pk_hasKey() { return Boolean(pk_KEY); }

async function pk_post(path, body) {
  const started = Date.now();
  const res = await fetch(`${pk_BASE}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${pk_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text.slice(0, 500) }; }
  return { status: res.status, ms: Date.now() - started, json, ok: res.ok };
}

async function pk_get(path) {
  const started = Date.now();
  const res = await fetch(`${pk_BASE}${path}`, { headers: { Authorization: `Bearer ${pk_KEY}` } });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text.slice(0, 500) }; }
  return { status: res.status, ms: Date.now() - started, json, ok: res.ok };
}

// Providers that can do a thing. No provider names are hardcoded anywhere in this repo.
async function pk_findProviders(need) {
  const r = await pk_post('/search', { query: need });
  return { ...r, providers: r.json?.providers || [] };
}

async function pk_findRoutes(need, providerId) {
  const r = await pk_post('/search', { query: need, provider: providerId });
  return { ...r, candidates: r.json?.candidates || [] };
}

async function pk_routeSchema(routeId) {
  const r = await pk_get(`/routes/${encodeURIComponent(routeId)}`);
  return { ...r, route: r.json || null };
}

// Verified shape: { route_id, query } -> { status, headers, body }.
async function pk_callRoute(routeId, args = {}) {
  const r = await pk_post('/call', { route_id: routeId, ...args });
  const body = r.json?.body ?? r.json;
  return { ...r, body, upstreamStatus: r.json?.status ?? r.status };
}

function pk_services() {
  return pk_get('/pk_services');
}

// Which providers have routes this account can call without connecting a credential.
// The search results do not carry this, the catalogue does.
let pk_authCache = null;
async function pk_providerAuth() {
  if (pk_authCache) return pk_authCache;
  let r = await pk_get('/pk_services');
  for (let i = 0; i < 2 && !r.ok; i++) {
    await new Promise(res => setTimeout(res, 800));
    r = await pk_get('/pk_services');
  }
  const list = r.json?.services || r.json?.providers || [];
  if (!list.length) return new Map(); // do not cache a failure
  const map = new Map();
  for (const s of list) {
    const c = s.route_auth_counts || {};
    map.set(s.id, { public: c.public || 0, instant: c.instant || 0, managed: c.managed || 0, routes: s.route_count || 0, category: s.category || null });
  }
  pk_authCache = map;
  return map;
}


// ===== lib/model.mjs =====
// Model client: planning, choosing and composing. OpenAI-compatible, keyless by default.
// Reliability matters more than cleverness here, so it tries a few model names with short
// backoffs and gives every request its own timeout instead of hanging a run.
const mdl_ENDPOINT = process.env.MODEL_ENDPOINT || 'https://text.pollinations.ai/openai';
const mdl_MODELS = process.env.MODEL_NAME ? [process.env.MODEL_NAME] : ['openai', 'mistral', 'openai-fast'];
const mdl_KEY = process.env.MODEL_KEY || '';

const mdl_sleep = ms => new Promise(r => setTimeout(r, ms));

async function mdl_once(model, messages, temperature, maxTokens, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (mdl_KEY) headers.Authorization = 'Bearer ' + mdl_KEY;
    const res = await fetch(mdl_ENDPOINT, {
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

async function mdl_chat(messages, { temperature = 0.2, maxTokens = 900, attempts = 3, timeoutMs = 40000 } = {}) {
  let lastErr;
  for (const model of mdl_MODELS) {
    for (let i = 0; i < attempts; i++) {
      try {
        return await mdl_once(model, messages, temperature, maxTokens, timeoutMs);
      } catch (e) {
        lastErr = e;
        if (e.retryable === false) break;
        await mdl_sleep(700 + i * 1200);
      }
    }
  }
  throw lastErr || new Error('no model available');
}

function mdl_jsonFrom(text) {
  const s = text.indexOf('{');
  const e = text.lastIndexOf('}');
  if (s < 0 || e < s) throw new Error('model did not return JSON');
  return JSON.parse(text.slice(s, e + 1));
}


// ===== lib/agent.mjs =====
// The agent's judgement, kept deterministic and inspectable: split the goal, score routes against
// the catalogue's own descriptions, bind parameters from what the goal actually says, and ag_compose
// an answer out of returned values only. Same goal in, same trace out.

// ---------- planning ----------
function ag_plan(goal) {
  const needs = splitNeeds(goal, 3);
  return {
    goal_restated: goal,
    capabilities: needs.map(need => ({ need, why: 'split from the goal on a conjunction or question boundary' })),
  };
}

// ---------- route shape ----------
function ag_params(route) {
  const list = ((route.schema || {}).parameters || []).map(p => ({ name: p.name, in: p.in, required: Boolean(p.required), type: p.schema?.type }));
  if (list.length) return list;
  const card = route.card || {};
  return (card.requiredParams || []).map(p => ({ name: p.name, in: p.in || 'query', required: true, type: p.type }));
}

// A route we can call with parameters we know how to fill.
function ag_callability(route) {
  const ps = ag_params(route);
  const blocking = ps.filter(p => p.required && !['query', 'path'].includes(p.in));
  const apiKey = ps.find(p => p.required && /api_?key|apikey|token|authorization/i.test(p.name));
  const pol = route.auth_policy, st = route.auth_status;
  const score = route.verified2xxCount > 0 ? 3 : (pol === 'public' || st === 'public') ? 2.5 : (pol === 'instant' || st === 'instant') ? 1.5 : 1;
  return { tier: score, blocked: blocking.length ? `needs a ${blocking[0].in} parameter this caller cannot send` : null, needsKey: Boolean(apiKey) };
}

// ---------- scoring ----------
const ag_KEY_HINTS = /(search|query|filter|lookup|find|price|rate|weather|forecast|entity|legal|record|summary|article|convert|list|get|fetch)/i;

function ag_scoreRoute(goal, need, route, ents = { proper: [], places: [], currencies: [], numbers: [], quoted: [] }) {
  const needTokens = tokens(need);
  const summary = overlap(needTokens, route.summary || '');
  const path = overlap(needTokens, route.path || '');
  const desc = overlap(needTokens, (route.card || {}).description || '');
  const verb = ag_KEY_HINTS.test(`${route.path} ${route.summary}`) ? 0.15 : 0;
  const { tier, blocked, needsKey } = ag_callability(route);
  const requiredCount = ag_params(route).filter(p => p.required).length;
  const textScore = summary * 3 + path * 2 + desc * 1.5;
  const proven = Math.log10(1 + (route.verified2xxCount || 0)) * 0.6;
  let score = textScore + verb + tier * 0.6 + proven - requiredCount * 0.15;
  const why = [`text ${textScore.toFixed(2)}`, `callable tier ${tier}`, `${route.verified2xxCount || 0} successful calls seen`];
  if (blocked) { score -= 4; why.push(blocked); }
  if (needsKey) { score -= 4; why.push('needs an API key we do not have'); }
  if (route.auth_status === 'connect_required' && route.auth_policy !== 'public') { score -= 2.5; why.push('needs a connected credential'); }
  // A route we can actually fill in is worth more than one that reads well but has holes.
  const fit = ag_bindParams(route, { need, goal, ents });
  if (fit.missing.length) { score -= 3; why.push(`cannot fill ${fit.missing.join(', ')}`); }
  else {
    const bound = Object.keys(fit.query).length + Object.keys(fit.pathParams).length;
    if (bound > 0) {
      // A route that uses two things the goal mentions is more specific than one that uses nothing.
      score += 1.2 + 0.5 * (bound - 1);
      why.push(`every parameter can be filled from the goal (${bound})`);
    }
  }
  return { score, textScore, why };
}

// ---------- parameter binding ----------
const ag_NAME_PARAM = /(^|\.|\[)(q|query|search|filter|fulltext|text|term|keyword|title|name|legalname|company|entity)$/i;
const ag_LIMIT_PARAM = /(limit|per_?page|page\[size\]|count|top|size|num|max_results|rows)$/i;
const ag_CURRENCY_PARAM = /(vs_?currenc|base|quote|from|to|currency|target)$/i;
const ag_ID_PARAM = /(^|_)(ids?|coin|coins|symbols?|slugs?|codes?)$/i;
const ag_PLACE_PARAM = /(city|place|location|town|address|locality|q)$/i;

function ag_bindParams(route, ctx) {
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
  for (const p of ag_params(route)) {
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
    else if (ag_LIMIT_PARAM.test(name) && p.type !== 'array') value = 3;
    else if (/^timezone$/i.test(name)) value = 'auto';
    else if (/^current$/i.test(name)) value = 'temperature_2m,wind_speed_10m';
    else if (/^daily$/i.test(name)) value = 'temperature_2m_max,temperature_2m_min,precipitation_probability_max';
    else if (/^forecast_days$/i.test(name)) value = 7;
    else if (/^(date|start_?date|end_?date|from|to|since|until)$/i.test(name) && /today|tomorrow|yesterday|this week|last week|\d{4}-\d{2}-\d{2}/i.test(goal)) value = null;
    else if (/^latitude$/i.test(name) && coords) value = coords.lat;
    else if (/^longitude$/i.test(name) && coords) value = coords.lon;
    else if (/^vs_?currenc(y|ies)$/i.test(name)) value = ents.currencies[0]?.toLowerCase() || 'usd';
    else if (ag_CURRENCY_PARAM.test(name) && ents.currencies.length) {
      const i = Math.min(currencySeen, ents.currencies.length - 1);
      value = (ents.currencies[i] || ents.currencies[0]).toUpperCase();
    }
    else if (/^ids$/i.test(name) && proper) value = proper.toLowerCase();
    else if (/^(names|symbols|slugs)$/i.test(name) && proper) value = /symbols/i.test(name) ? proper.toLowerCase() : proper;
    else if (ag_ID_PARAM.test(name) && proper) value = /ids?$/i.test(name) ? proper.toLowerCase() : null;
    else if (/lei$/i.test(name)) value = (goal.match(/\b[A-Z0-9]{18,20}\b/) || [])[0] || null;
    else if (/^symbol$/i.test(name)) value = (goal.match(/\b[A-Z]{2,5}\b/) || [])[0] || null;
    else if (bare.toLowerCase().includes('legalname')) value = proper || need;
    else if (ag_NAME_PARAM.test(name) || (p.in === 'path' && /title|name|id$/i.test(name))) {
      value = bare.toLowerCase() === 'name' && place ? place : (proper || subject || need);
    }
    else if (ag_PLACE_PARAM.test(name) && place) value = place;
    else if (/^title$/i.test(name)) value = proper || subject || need;

    if (value === undefined || value === null || value === '') {
      if (p.required) missing.push(name);
      continue;
    }
    if (ag_CURRENCY_PARAM.test(name) && ents.currencies.length) currencySeen += 1;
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
  for (const p of ag_params(route)) {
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
async function ag_geocode(place, emit = () => {}) {
  const need = 'ag_geocode a place name to latitude and longitude';
  const found = await findProviders(need);
  for (const provider of found.providers.slice(0, 3)) {
    const routes = await findRoutes(need, provider.id);
    for (const route of routes.candidates.slice(0, 4)) {
      const { blocked, needsKey } = ag_callability(route);
      if (blocked || needsKey) continue;
      const ps = ag_params(route);
      if (!ps.some(p => p.required && /name|q|query|search|city/i.test(p.name))) continue;
      const bind = ag_bindParams(route, { need, goal: place, ents: { proper: [place], places: [place], currencies: [], numbers: [], quoted: [] } });
      if (bind.missing.length) continue;
      const call = await callRoute(route.routeId, { query: { ...bind.query, [Object.keys(bind.query).find(k => /name|q|query|search|city/i.test(k)) || 'name']: place } });
      if (!call.ok) continue;
      const coords = ag_findCoords(call.body);
      if (coords) {
        emit({ type: 'hop', hop: { need: `coordinates for ${place}`, provider: provider.id, route_id: route.routeId, method: route.method, path: route.path, query: { name: place }, status: call.upstreamStatus, ms: call.ms, ok: true, empty: false, preview: ag_previewOf(call.body), evidence: ag_snippet(call.body), error: null, role: 'resolver' } });
        return { ...coords, provider: provider.id, route: route.routeId, place };
      }
    }
  }
  return null;
}

function ag_findCoords(body) {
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

function ag_previewOf(value) {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return { type: 'array', length: value.length, sample: JSON.stringify(value[0] ?? null).slice(0, 400) };
  if (typeof value === 'object') {
    const data = value.data ?? value.results ?? value.items ?? value.records ?? null;
    if (Array.isArray(data)) return { type: 'object', keys: Object.keys(value).slice(0, 10), dataLength: data.length, sample: JSON.stringify(data[0] ?? null).slice(0, 500) };
    return { type: 'object', keys: Object.keys(value).slice(0, 10), sample: JSON.stringify(value).slice(0, 500) };
  }
  return { type: typeof value, sample: String(value).slice(0, 300) };
}

const ag_META_KEYS = /^(generationtime_ms|utc_offset_seconds|timezone_abbreviation|latency_ms|interval|body_truncated|status|error_code|error_message)$/i;

// Did anything real come back? A response with only timing metadata is a miss, not a result.
function ag_hasContent(body) {
  let found = false;
  const walk = (v, key, depth) => {
    if (found || depth > 5 || v === null || v === undefined) return;
    if (Array.isArray(v)) { v.slice(0, 5).forEach(x => walk(x, key, depth + 1)); return; }
    if (typeof v === 'object') { for (const [k, x] of Object.entries(v)) walk(x, k, depth + 1); return; }
    if (ag_META_KEYS.test(key)) return;
    const text = String(v).trim();
    if (text.length > 0) found = true;
  };
  walk(body, '', 0);
  return found;
}

function ag_snippet(body, limit = 6000) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return text.length > limit ? text.slice(0, limit) + '...[truncated]' : text;
}

// ---------- composing ----------
const ag_STRONG = /(legal_?name|name|title|status|price|rate|amount|temperature|summary|description|lei|city|country|currency|symbol|market_cap|total|change|percent|value|max|min|date)/i;
const ag_DULL = /^(type|id|href|url|link|self|etag|revision|page|per_page|api_key|logo|image|thumbnail|generationtime_ms|utc_offset_seconds|interval|elevation|latitude|longitude|timezone_abbreviation|admin1_id|admin2_id|country_id|feature_code|timezone)$/i;

function ag_leaves(value, base = '', out = [], depth = 0) {
  if (out.length > 200 || depth > 8) return out;
  if (value === null || value === undefined) return out;
  if (Array.isArray(value)) { value.slice(0, 3).forEach((v, i) => ag_leaves(v, `${base}[${i}]`, out, depth + 1)); return out; }
  if (typeof value === 'object') { for (const [k, v] of Object.entries(value)) ag_leaves(v, base ? `${base}.${k}` : k, out, depth + 1); return out; }
  const key = base.split('.').pop().replace(/\[\d+\]/g, '');
  if (ag_DULL.test(key)) return out;
  if (/units?$/i.test(key) || /units/i.test(base)) return out;
  const text = String(value).trim();
  if (!text || text.length > 140 || /^https?:\/\//i.test(text)) return out;
  if (/^(%|°C|°F|mm|km\/h|m\/s|iso8601|seconds|usd|eur|inr)$/i.test(text)) return out;
  out.push({ path: base, key, value: text });
  return out;
}

const ag_WEIGHT = [
  [/^(legal_?name|name|title|status|rate|price|current_price|temperature_2m|description)$/i, 4],
  [/^(summary|abstract|max|min|temperature_2m_max|temperature_2m_min|market_cap|total_volume|change|percent|count|total)$/i, 2],
  [/^(date|lei|id|publishdate|creationdate|time)$/i, 1],
];

function ag_stripTags(text) {
  return String(text).replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
}

function ag_valueWeight(leaf) {
  for (const [re, w] of ag_WEIGHT) if (re.test(leaf.key)) return w;
  return 1.5;
}

function ag_compose(goal, hops) {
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
    const flat = ag_leaves(h.body || {}).map(l => ({ ...l, value: ag_stripTags(l.value) })).filter(l => l.value);
    const ranked = [...flat].sort((a, b) => ag_valueWeight(b) - ag_valueWeight(a));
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

function ag_gate(answer, evidenceText) {
  const strip = s => s.replace(/\[\d+\]/g, ' ').replace(/\d{4}-\d{2}-\d{2}(?:T[\d:.]+)?/g, ' ').replace(/\d{1,2}:\d{2}(:\d{2})?/g, ' ');
  const allowed = new Set(strip(evidenceText).match(/-?\d+(?:[.,]\d+)?/g) || []);
  const numbers = strip(answer).match(/-?\d+(?:[.,]\d+)?/g) || [];
  const unsupported = numbers.filter(n => !allowed.has(n));
  return { ok: unsupported.length === 0, numbers, unsupported };
}


// ===== lib/run.mjs =====
// Orchestrator: plan -> discover -> score -> bind -> call (with fallback) -> compose -> check numbers.
// Every decision and every call is emitted as an event, so the page can show the run as it happens.

const run_MAX_CAPABILITIES = 3;
const run_MAX_PROVIDER_TRIES = 3;
const run_USE_MODEL = Boolean(process.env.MODEL_ENDPOINT && process.env.MODEL_KEY);

// ---------- optional model path ----------
// Off unless MODEL_ENDPOINT and MODEL_KEY are set: the deterministic planner and composer are the
// default so a run never depends on a third-party model quota.
async function run_modelPlan(goal) {
  const out = jsonFrom(await chat([
    { role: 'system', content: `Break the goal into at most ${run_MAX_CAPABILITIES} capability needs an API catalogue could satisfy. Do not name providers. Reply with JSON {"capabilities":[{"need":"..."}]}.` },
    { role: 'user', content: goal },
  ], { maxTokens: 400 }));
  return { goal_restated: goal, capabilities: (out.capabilities || []).slice(0, run_MAX_CAPABILITIES) };
}

async function run_modelCompose(goal, hops) {
  const evidence = hops.filter(h => h.ok).map((h, i) => `[${i + 1}] ${h.provider} ${h.route_id} ${JSON.stringify(h.query)}\n${h.evidence}`).join('\n').slice(0, 12000);
  const text = await chat([
    { role: 'system', content: 'Answer using only the evidence. Cite with [n]. Every number must appear in the evidence. Three sentences at most. Plain first person.' },
    { role: 'user', content: `Goal: ${goal}\nEvidence:\n${evidence}` },
  ], { maxTokens: 400 });
  return text.trim();
}

// ---------- provider ranking ----------
function run_providerScore(need, provider, auth) {
  const needTokens = tokens(need);
  const text = `${provider.name} ${provider.category} ${provider.capability_description || ''}`;
  const textScore = overlap(needTokens, text);
  const counts = auth?.get(provider.id) || provider.route_auth_counts || {};
  const open = (counts.public || 0) > 0;
  const instant = (counts.instant || 0) > 0;
  const callable = open || instant;
  return { score: textScore + (open ? 0.9 : 0) + (instant ? 0.3 : 0) - (open ? 0 : 0.6), callable, open, textScore };
}

async function run_runGoal(goal, emit = () => {}) {
  const started = Date.now();
  const trace = { goal, plan: null, hops: [], answer: null, gate: null, mode: run_USE_MODEL ? 'model' : 'deterministic' };

  emit({ type: 'stage', stage: 'plan', message: 'splitting the goal into things that need looking up' });
  let thePlan;
  try {
    thePlan = run_USE_MODEL ? await run_modelPlan(goal) : plan(goal);
  } catch (e) {
    thePlan = plan(goal);
    emit({ type: 'notice', message: 'model planner failed, using the deterministic split: ' + e.message });
  }
  thePlan.capabilities = (thePlan.capabilities || []).slice(0, run_MAX_CAPABILITIES);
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
    const pool = open.length ? open.slice(0, run_MAX_PROVIDER_TRIES) : fallbackPool.slice(0, 5);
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

        // The scoring note said what could not be filled; once binding has run, only report what is true now.
        const why = candidate.why.filter(w => !(bind.missing.length === 0 && /^cannot fill /.test(w)));
        emit({
          type: 'route-choice',
          route: route.routeId,
          provider: provider.id,
          query: bind.query,
          pathParams: bind.pathParams,
          reason: why.join(' · '),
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
        const empty = upstreamOk && (run_isEmpty(body) || !hasContent(body));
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
  if (run_USE_MODEL) {
    try { answer = await run_modelCompose(goal, trace.hops); } catch (e) { emit({ type: 'notice', message: 'model composer failed, using the deterministic answer: ' + e.message }); }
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

function run_isEmpty(value) {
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


// ===== lib/accounting/data.mjs =====
// Simulated sample accData_books for one company, three financial years. Every figure here is generated
// deterministically so the same command always produces the same answer, and every screen that
// shows it is labelled "simulated". Nothing in this file touches a real TallyPrime install.

const accData_seed = 20270101;
function accData_rng() {
  let s = accData_seed;
  return () => {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    return s / 0x7fffffff;
  };
}

const accData_CLIENTS = [
  { name: 'Sunrise Textiles Pvt Ltd', gstin: '29AABCS1234C1Z5', creditDays: 30, state: 'Karnataka' },
  { name: 'Meridian Polymers LLP', gstin: '27AACFM5678D1Z2', creditDays: 45, state: 'Maharashtra' },
  { name: 'Kaveri Traders', gstin: '29AAFCK9012E1Z8', creditDays: 30, state: 'Karnataka' },
  { name: 'Northline Logistics', gstin: '07AAGCN3456F1Z1', creditDays: 30, state: 'Delhi' },
  { name: 'Bluepeak Systems', gstin: '29AABCB7890G1Z4', creditDays: 60, state: 'Karnataka' },
  { name: 'Deccan Hardware', gstin: '36AADCD2345H1Z9', creditDays: 30, state: 'Telangana' },
];

const accData_VENDORS = [
  { name: 'Shakti Steel & Alloys', gstin: '29AAGCS4567K1Z3', state: 'Karnataka' },
  { name: 'Peninsular Packaging', gstin: '32AAECP7890L1Z7', state: 'Kerala' },
  { name: 'Veda Chemicals', gstin: '24AAFCV1234M1Z6', state: 'Gujarat' },
  { name: 'Arun Transport Co', gstin: '29AAFCA5678N1Z4', state: 'Karnataka' },
];

const accData_EXPENSE_LEDGERS = [
  { ledger: 'Rent', group: 'Indirect Expenses', base: 85000, months: 12 },
  { ledger: 'Salaries', group: 'Indirect Expenses', base: 640000, months: 12 },
  { ledger: 'Power & Fuel', group: 'Direct Expenses', base: 42000, months: 12 },
  { ledger: 'Freight Outward', group: 'Direct Expenses', base: 68000, months: 12 },
  { ledger: 'Professional Fees', group: 'Indirect Expenses', base: 25000, months: 4 },
  { ledger: 'Bank Charges', group: 'Indirect Expenses', base: 3200, months: 12 },
  { ledger: 'Interest on Term Loan', group: 'Finance Costs', base: 48000, months: 12 },
];

const accData_pad = n => String(n).padStart(2, '0');
const accData_iso = (y, m, d) => `${y}-${accData_pad(m)}-${accData_pad(d)}`;
const accData_round = n => Math.round(n);

function accData_fyStart(fy) { return Number(fy.slice(0, 4)); }
// a plain posting never lands on a weekend: it moves back to the Friday before
function accData_weekdaySafe(dateStr) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  const day = d.getUTCDay();
  if (day === 6) d.setUTCDate(d.getUTCDate() - 1);
  if (day === 0) d.setUTCDate(d.getUTCDate() - 2);
  return d.toISOString().slice(0, 10);
}
function accData_addDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function accData_makeVouchers() {
  const rand = accData_rng();
  const vouchers = [];
  let seq = 1;
  const id = (prefix) => `${prefix}-${String(seq++).padStart(4, '0')}`;

  // three years of sales, purchases and expenses; the current year is part-year
  const years = [
    { fy: '2024-25', months: [4, 5, 6, 7, 8, 9, 10, 11, 12, 1, 2, 3], scale: 1.0 },
    { fy: '2025-26', months: [4, 5, 6, 7, 8, 9, 10, 11, 12, 1, 2, 3], scale: 1.18 },
    { fy: '2026-27', months: [4, 5, 6, 7, 8, 9, 10, 11, 12], scale: 1.31 },
  ];

  for (const year of years) {
    const startYear = accData_fyStart(year.fy);
    for (const month of year.months) {
      const calendarYear = month >= 4 ? startYear : startYear + 1;

      for (const client of accData_CLIENTS) {
        const invoices = 1 + Math.floor(rand() * 2);
        for (let i = 0; i < invoices; i++) {
          const day = 3 + Math.floor(rand() * 24);
          const date = accData_iso(calendarYear, month, day);
          const amount = accData_round((45000 + rand() * 260000) * year.scale);
          const interState = client.state !== 'Karnataka';
          const taxRate = 0.18;
          const taxable = amount;
          const tax = accData_round(taxable * taxRate);
          const total = taxable + tax;
          vouchers.push({
            id: id('SI'), type: 'sales', date, party: client.name, partyGstin: client.gstin,
            ledger: interState ? 'Sales - Inter State' : 'Sales - Domestic',
            taxable, tax, total, dueDate: accData_addDays(date, client.creditDays),
            taxSplit: interState ? { igst: tax, cgst: 0, sgst: 0 } : { igst: 0, cgst: tax / 2, sgst: tax / 2 },
            fy: year.fy, source: 'simulated',
          });
        }
      }

      for (const vendor of accData_VENDORS) {
        if (rand() > 0.55) continue;
        const day = 4 + Math.floor(rand() * 22);
        const date = accData_iso(calendarYear, month, day);
        const taxable = accData_round((28000 + rand() * 190000) * year.scale);
        const tax = accData_round(taxable * 0.18);
        vouchers.push({
          id: id('PI'), type: 'purchase', date, party: vendor.name, partyGstin: vendor.gstin,
          ledger: 'Purchases - Raw Material', taxable, tax, total: taxable + tax,
          fy: year.fy, source: 'simulated',
        });
      }

      for (const e of accData_EXPENSE_LEDGERS) {
        if (e.months < 12 && month > 3) continue;
        let amount = accData_round(e.base * (0.92 + rand() * 0.16) * (month === 3 && e.ledger === 'Salaries' ? 1.09 : 1));
        // ordinary postings stay clear of the anomaly rules, so a truth label means what it says:
        // no accData_round fifty-thousands, and nothing in the 95,000-99,999 band under the approval line
        if (amount % 50000 === 0) amount += 137;
        if (amount >= 95000 && amount < 100000) amount += 2600;
        vouchers.push({
          id: id('EV'), type: 'expense', date: accData_weekdaySafe(accData_iso(calendarYear, month, 28)), party: null,
          ledger: e.ledger, group: e.group, taxable: amount, tax: 0, total: amount,
          fy: year.fy, source: 'simulated',
        });
      }
    }
  }

  // receipts against the older sales invoices, allocated oldest first per client
  for (const client of accData_CLIENTS) {
    const invoices = vouchers.filter(v => v.type === 'sales' && v.party === client.name)
      .sort((a, b) => a.date.localeCompare(b.date));
    let budget = 1;
    for (const inv of invoices) {
      const age = (Date.parse('2027-01-01') - Date.parse(inv.date)) / 86400000;
      const payRatio = age > 210 ? 1 : age > 120 ? 0.82 : age > 60 ? 0.45 : age > 30 ? 0.18 : 0;
      const received = accData_round(inv.total * Math.min(1, payRatio * (0.75 + budget * 0.35)));
      inv.received = received;
      inv.outstanding = inv.total - received;
      if (received > 0) {
        vouchers.push({
          id: id('RC'), type: 'receipt', date: accData_addDays(inv.date, Math.min(200, Math.round(age * 0.7) || 12)),
          party: client.name, ledger: 'Bank - Current', taxable: received, tax: 0, total: received,
          against: inv.id, fy: inv.fy, source: 'simulated',
        });
      }
    }
  }

  // three deliberate duplicate pairs in the current year: same client, same amount, two days apart
  const currentYearSales = vouchers.filter(v => v.type === 'sales' && v.fy === '2026-27');
  const dupSources = [currentYearSales[4], currentYearSales[11], currentYearSales[19]].filter(Boolean);
  dupSources.forEach((v, i) => {
    const copy = { ...v, id: id('SI'), date: accData_addDays(v.date, 2), duplicateOf: v.id, source: 'simulated', taxSplit: { ...v.taxSplit } };
    copy.received = 0;
    copy.outstanding = copy.total;
    vouchers.push(copy);
  });

  // A labelled set of unusual entries in the current year. Each one carries the rule it breaks, so
  // the anomaly model can be trained and tested against a known answer instead of against itself.
  const ANOMALIES = [
    // accData_round sums at or above 100,000
    ['round_sum', accData_iso(2026, 5, 17), 'Professional Fees', 'Indirect Expenses', 450000, null],
    ['round_sum', accData_iso(2026, 7, 14), 'Repairs & Maintenance', 'Indirect Expenses', 250000, null],
    ['round_sum', accData_iso(2026, 9, 8), 'Freight Outward', 'Direct Expenses', 300000, null],
    ['round_sum', accData_iso(2026, 10, 6), 'Power & Fuel', 'Direct Expenses', 150000, null],
    ['round_sum', accData_iso(2026, 12, 2), 'Professional Fees', 'Indirect Expenses', 500000, null],
    // posted on a weekend
    ['weekend', accData_iso(2026, 6, 6), 'Bank Charges', 'Indirect Expenses', 24800, null],
    ['weekend', accData_iso(2026, 8, 15), 'Repairs & Maintenance', 'Indirect Expenses', 38500, null],
    ['weekend', accData_iso(2026, 11, 22), 'Freight Outward', 'Direct Expenses', 52300, null],
    ['weekend', accData_iso(2026, 4, 4), 'Power & Fuel', 'Direct Expenses', 41800, null],
    // far above what the ledger normally carries
    ['far_above_median', accData_iso(2026, 6, 19), 'Rent', 'Indirect Expenses', 340000, null],
    ['far_above_median', accData_iso(2026, 10, 21), 'Bank Charges', 'Indirect Expenses', 42000, null],
    ['far_above_median', accData_iso(2026, 12, 9), 'Interest on Term Loan', 'Finance Costs', 260000, null],
    // just under a 100,000 approval line
    ['just_under', accData_iso(2026, 5, 12), 'Professional Fees', 'Indirect Expenses', 99500, null],
    ['just_under', accData_iso(2026, 8, 11), 'Repairs & Maintenance', 'Indirect Expenses', 99000, null],
    ['just_under', accData_iso(2026, 11, 5), 'Freight Outward', 'Direct Expenses', 98500, null],
    ['just_under', accData_iso(2026, 12, 16), 'Power & Fuel', 'Direct Expenses', 99900, null],
    // a party that never otherwise appears against that ledger
    ['rare_pairing', accData_iso(2026, 7, 23), 'Rent', 'Indirect Expenses', 88000, 'Veda Chemicals'],
    ['rare_pairing', accData_iso(2026, 9, 17), 'Salaries', 'Indirect Expenses', 712000, 'Arun Transport Co'],
    ['rare_pairing', accData_iso(2026, 10, 28), 'Bank Charges', 'Indirect Expenses', 8600, 'Peninsular Packaging'],
    ['rare_pairing', accData_iso(2026, 11, 13), 'Interest on Term Loan', 'Finance Costs', 61000, 'Shakti Steel & Alloys'],
    // the same amount to the same party twice inside a week
    ['repeat_amount', accData_iso(2026, 6, 10), 'Repairs & Maintenance', 'Indirect Expenses', 74500, 'Arun Transport Co'],
    ['repeat_amount', accData_iso(2026, 6, 12), 'Repairs & Maintenance', 'Indirect Expenses', 74500, 'Arun Transport Co'],
    ['repeat_amount', accData_iso(2026, 9, 22), 'Professional Fees', 'Indirect Expenses', 64000, 'Peninsular Packaging'],
    ['repeat_amount', accData_iso(2026, 9, 25), 'Professional Fees', 'Indirect Expenses', 64000, 'Peninsular Packaging'],
    // a credit note sitting inside an expense ledger
    ['credit_in_expense', accData_iso(2026, 8, 27), 'Power & Fuel', 'Direct Expenses', -38600, null],
    ['credit_in_expense', accData_iso(2026, 12, 21), 'Freight Outward', 'Direct Expenses', -27400, null],
    // posted on a day the ledger never uses
    ['odd_posting_day', accData_iso(2026, 5, 2), 'Salaries', 'Indirect Expenses', 651000, null],
    ['odd_posting_day', accData_iso(2026, 10, 3), 'Rent', 'Indirect Expenses', 84300, null],
  ];
  for (const [kind, date, ledger, group, amount, party] of ANOMALIES) {
    vouchers.push({
      id: id('EV'), type: 'expense', date, party, ledger, group,
      taxable: amount, tax: 0, total: amount, fy: '2026-27', source: 'simulated', anomaly: kind,
    });
  }

  return vouchers.sort((a, b) => a.date.localeCompare(b.date));
}

// GSTR-2B style purchase records: most match the accData_books, a few do not.
function accData_makeGstRecords(vouchers) {
  const purchases = vouchers.filter(v => v.type === 'purchase');
  const records = purchases.map((v, i) => {
    const variant = i % 17;
    if (variant === 3) return { invoiceId: v.id, gstin: v.partyGstin, invoiceNo: v.id, taxable: v.taxable, tax: accData_round(v.tax * 0.72), status: 'tax_mismatch', source: 'simulated' };
    if (variant === 8) return { invoiceId: v.id, gstin: v.partyGstin, invoiceNo: v.id, taxable: v.taxable, tax: v.tax, status: 'matched', source: 'simulated' };
    if (variant === 11) return null; // missing from 2B
    return { invoiceId: v.id, gstin: v.partyGstin, invoiceNo: v.id, taxable: v.taxable, tax: v.tax, status: 'matched', source: 'simulated' };
  }).filter(Boolean);

  // two records in 2B that never reached the accData_books
  records.push(
    { invoiceId: null, gstin: '24AAFCV1234M1Z6', invoiceNo: 'VC/26-27/0891', taxable: 142000, tax: 25560, status: 'not_in_books', source: 'simulated' },
    { invoiceId: null, gstin: '29AAGCS4567K1Z3', invoiceNo: 'SS/26-27/1204', taxable: 96500, tax: 17370, status: 'not_in_books', source: 'simulated' },
  );
  return records;
}

let accData_cache = null;
function accData_books() {
  if (accData_cache) return accData_cache;
  const vouchers = accData_makeVouchers();
  accData_cache = {
    company: { name: 'Asteria Components Pvt Ltd', gstin: '29AABCA1122B1Z3', state: 'Karnataka', fy: '2026-27' },
    clients: accData_CLIENTS,
    vendors: accData_VENDORS,
    expenseLedgers: accData_EXPENSE_LEDGERS,
    vouchers,
    gstRecords: accData_makeGstRecords(vouchers),
    meta: {
      source: 'simulated',
      label: 'Simulated sample accData_books',
      note: 'Generated deterministically for this demo. Not a live TallyPrime connection and not real client data.',
      asOf: '2027-01-01',
    },
  };
  return accData_cache;
}


// ===== lib/accounting/tally.mjs =====
// TallyPrime connector. Written against Tally's documented integration interface:
//   - HTTP/XML gateway: TallyPrime listens on port 9000 and answers POSTed XML envelopes.
//   - ODBC: TallyPrime exposes a 32-bit ODBC driver (TallyODBC) for SQL-style reads.
// Both are real interfaces; this module talks to the XML gateway and documents the ODBC path.
// Nothing here pretends a gateway exists: accTally_probe() reports what it actually found.

const accTally_HOST = process.env.TALLY_HOST || '127.0.0.1';
const PORT = Number(process.env.TALLY_PORT || 9000);
const accTally_TIMEOUT_MS = Number(process.env.TALLY_TIMEOUT_MS || 1500);

const accTally_endpoint = `http://${accTally_HOST}:${PORT}`;

// The accTally_envelope TallyPrime expects. TDL collection accTally_requests are sent as one XML document.
function accTally_envelope(reportName, { from = '20260401', to = '20270101', extra = '' } = {}) {
  return `<ENVELOPE>
  <HEADER>
    <TALLYREQUEST>Export Data</TALLYREQUEST>
  </HEADER>
  <BODY>
    <EXPORTDATA>
      <REQUESTDESC>
        <REPORTNAME>${reportName}</REPORTNAME>
        <STATICVARIABLES>
          <SVFROMDATE TYPE="Date">${from}</SVFROMDATE>
          <SVTODATE TYPE="Date">${to}</SVTODATE>
          <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
          ${extra}
        </STATICVARIABLES>
      </REQUESTDESC>
    </EXPORTDATA>
  </BODY>
</ENVELOPE>`;
}

async function send(xml) {
  const started = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), accTally_TIMEOUT_MS);
  try {
    const res = await fetch(accTally_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'text/xml; charset=utf-8' },
      body: xml,
      signal: ctrl.signal,
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, ms: Date.now() - started, text };
  } catch (e) {
    const cause = e.cause?.code || e.code;
    const why = e.name === 'AbortError'
      ? `no response within ${accTally_TIMEOUT_MS} ms`
      : cause === 'ECONNREFUSED' ? `connection refused at ${accTally_endpoint}`
      : e.message;
    return { ok: false, status: 0, ms: Date.now() - started, error: why };
  } finally {
    clearTimeout(timer);
  }
}

// What the UI shows on every screen. Cached briefly so a page load does not hammer the port.
let accTally_probeCache = { at: 0, value: null };
async function accTally_probe({ force = false } = {}) {
  if (!force && accTally_probeCache.value && Date.now() - accTally_probeCache.at < 15000) return accTally_probeCache.value;
  const r = await send(accTally_envelope('List of Companies'));
  const connected = Boolean(r.ok && /<ENVELOPE|<COMPANY|<DATA/i.test(r.text || ''));
  const value = {
    platform: 'TallyPrime',
    interface: 'HTTP/XML gateway',
    accTally_endpoint,
    odbc: 'TallyODBC (32-bit) — documented alternative, see docs/TALLY.md',
    connected,
    state: connected ? 'connected' : 'not_connected',
    detail: connected
      ? `Gateway answered in ${r.ms} ms`
      : r.error || `No TallyPrime gateway answered at ${accTally_endpoint} (HTTP ${r.status || 'n/a'})`,
    checkedAt: new Date().toISOString(),
    latencyMs: r.ms,
  };
  accTally_probeCache = { at: Date.now(), value };
  return value;
}

// Minimal Tally XML reader: pull the tags we ask for out of the response.
function accTally_pick(text, tag) {
  const out = [];
  const re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'gi');
  let m;
  while ((m = re.exec(text || ''))) out.push(m[1].trim());
  return out;
}

function accTally_attr(text, tag, name) {
  const re = new RegExp(`<${tag}[^>]*\\b${name}="([^"]*)"`, 'i');
  const m = re.exec(text || '');
  return m ? m[1] : null;
}

const accTally_requests = {
  ledgers: (range) => accTally_envelope('List of Ledgers', range),
  vouchers: (range) => accTally_envelope('List of Vouchers', range),
  outstandingReceivables: (range) => accTally_envelope('Outstanding Receivables', range),
  outstandingPayables: (range) => accTally_envelope('Outstanding Payables', range),
  trialBalance: (range) => accTally_envelope('Trial Balance', range),
  profitAndLoss: (range) => accTally_envelope('Profit & Loss A/c', range),
  balanceSheet: (range) => accTally_envelope('Balance Sheet', range),
  gstSummary: (range) => accTally_envelope('GST Summary', range),
};

// ---------------------------------------------------------------------------------------------
// Reading vouchers. The gateway answers a collection export with one <VOUCHER> per voucher, each
// carrying its ledger accTally_entries and, when bill-wise details are kept, its bill allocations.
// ---------------------------------------------------------------------------------------------

// A collection export asks Tally for a named collection of vouchers and the fields we need.
function accTally_voucherEnvelope({ from = '20260401', to = '20270101' } = {}) {
  return `<ENVELOPE>
  <HEADER>
    <TALLYREQUEST>Export Data</TALLYREQUEST>
    <TYPE>Collection</TYPE>
    <ID>SwitchboardVouchers</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        <SVFROMDATE TYPE="Date">${from}</SVFROMDATE>
        <SVTODATE TYPE="Date">${to}</SVTODATE>
        <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
      </STATICVARIABLES>
      <TDL>
        <TDLMESSAGE>
          <COLLECTION NAME="SwitchboardVouchers" ISMODIFY="No">
            <TYPE>Voucher</TYPE>
            <FETCH>Date,VoucherTypeName,VoucherNumber,PartyLedgerName,Amount,Narration,
                   AllLedgerEntries.LedgerName,AllLedgerEntries.Amount,
                   BillAllocations.Name,BillAllocations.BillType,BillAllocations.Amount,
                   BillAllocations.BillCreditPeriod</FETCH>
          </COLLECTION>
        </TDLMESSAGE>
      </TDL>
    </DESC>
  </BODY>
</ENVELOPE>`;
}

const accTally_VOUCHER_TYPE = {
  sales: 'sales', 'sales voucher': 'sales', purchase: 'purchase', 'purchase voucher': 'purchase',
  receipt: 'receipt', payment: 'payment', journal: 'journal', contra: 'contra',
  'credit note': 'creditNote', 'debit note': 'debitNote',
  expense: 'expense', 'expenses': 'expense',
};

const accTally_tidy = s => String(s || '').replace(/\s+/g, ' ').trim();
const accTally_unescapeXml = s => String(s || '')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const accTally_num = v => {
  const n = Number(String(v ?? '').replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) ? n : 0;
};
const accTally_isoDate = (v) => {
  const s = String(v || '').trim();
  let m = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/.exec(s);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return null;
};
const accTally_addDays = (dateStr, days) => {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
const accTally_fyOf = (date) => {
  const y = Number(date.slice(0, 4)), m = Number(date.slice(5, 7));
  const start = m >= 4 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
};

// Split a voucher block into its ledger accTally_entries and bill allocations.
function accTally_entries(block) {
  const out = [];
  const re = /<ALLLEDGERENTRIES\.LIST>([\s\S]*?)<\/ALLLEDGERENTRIES\.LIST>/gi;
  let m;
  while ((m = re.exec(block))) {
    const b = m[1];
    out.push({
      ledger: accTally_unescapeXml(accTally_tidy(accTally_pick(b, 'LEDGERNAME')[0] || '')),
      amount: accTally_num(accTally_pick(b, 'AMOUNT')[0]),
      negative: /yes/i.test(accTally_pick(b, 'ISDEEMEDPOSITIVE')[0] || ''),
    });
  }
  return out;
}
function accTally_bills(block) {
  const out = [];
  const re = /<BILLALLOCATIONS\.LIST>([\s\S]*?)<\/BILLALLOCATIONS\.LIST>/gi;
  let m;
  while ((m = re.exec(block))) {
    const b = m[1];
    out.push({
      name: accTally_unescapeXml(accTally_tidy(accTally_pick(b, 'NAME')[0] || '')),
      type: accTally_unescapeXml(accTally_tidy(accTally_pick(b, 'BILLTYPE')[0] || '')),
      amount: accTally_num(accTally_pick(b, 'AMOUNT')[0]),
      creditDays: accTally_num(accTally_pick(b, 'BILLCREDITPERIOD')[0]) || null,
    });
  }
  return out;
}

const accTally_GST_LEDGER = /(cgst|sgst|igst|output gst|input gst|gst)/i;

// The ledger master says which group each ledger sits under, which is how a journal or payment
// voucher is recognised as an expense posting rather than an adjustment.
const accTally_EXPENSE_GROUP = /expense|expenses|cost of|purchase|finance cost/i;
function accTally_parseLedgers(xml) {
  const groups = new Map();
  const re = /<LEDGER\b[^>]*>([\s\S]*?)<\/LEDGER>/gi;
  let m;
  while ((m = re.exec(xml || ''))) {
    // the ledger name is an attribute on the element in Tally's export, and a child tag in others
    const name = accTally_unescapeXml(accTally_tidy(accTally_attr(m[0], 'LEDGER', 'NAME') || accTally_pick(m[1], 'NAME')[0] || ''));
    const parent = accTally_unescapeXml(accTally_tidy(accTally_pick(m[1], 'PARENT')[0] || accTally_attr(m[1], 'PARENT', 'NAME') || ''));
    if (name) groups.set(name.toLowerCase(), parent);
  }
  return groups;
}
const accTally_isExpenseLedger = (name, groups) => {
  if (!name) return false;
  const parent = groups.get(String(name).toLowerCase());
  return parent ? accTally_EXPENSE_GROUP.test(parent) : false;
};

// Parse the gateway's voucher XML into the flat voucher rows the operations read.
// Anything the file does not carry is recorded in `warnings` rather than guessed.
function accTally_parseVouchers(xml, { ledgerGroups = new Map() } = {}) {
  const vouchers = [];
  const warnings = [];
  const blocks = [];
  const re = /<VOUCHER\b[^>]*>([\s\S]*?)<\/VOUCHER>/gi;
  let m;
  while ((m = re.exec(xml || ''))) blocks.push(m[1]);
  if (!blocks.length) {
    // some exports wrap rows in <DATA><TALLYMESSAGE> without the VOUCHER tag; try the inner rows
    const inner = /<TALLYMESSAGE\b[^>]*>([\s\S]*?)<\/TALLYMESSAGE>/gi;
    while ((m = inner.exec(xml || ''))) {
      const chunk = m[1];
      const inner2 = /<VOUCHER\b[^>]*>([\s\S]*?)<\/VOUCHER>/gi;
      let k;
      while ((k = inner2.exec(chunk))) blocks.push(k[1]);
    }
  }
  if (!blocks.length) warnings.push('no <VOUCHER> elements in the response');

  let missingDueDates = 0;
  for (const block of blocks) {
    const date = accTally_isoDate(accTally_pick(block, 'DATE')[0]);
    const rawType = accTally_unescapeXml(accTally_tidy(accTally_pick(block, 'VOUCHERTYPENAME')[0] || ''));
    const type = accTally_VOUCHER_TYPE[rawType.toLowerCase()] || null;
    if (!date) { warnings.push(`voucher skipped: unreadable date "${accTally_pick(block, 'DATE')[0] || ''}"`); continue; }
    if (!type) { warnings.push(`voucher type "${rawType}" is not one of the eight workflows this build reads`); continue; }
    const party = accTally_unescapeXml(accTally_tidy(accTally_pick(block, 'PARTYLEDGERNAME')[0] || '')) || null;
    const amount = Math.abs(accTally_num(accTally_pick(block, 'AMOUNT')[0]));
    const led = accTally_entries(block);
    const tax = led.filter(e => accTally_GST_LEDGER.test(e.ledger)).reduce((a, e) => a + Math.abs(e.amount), 0);
    const nonTax = led.filter(e => !accTally_GST_LEDGER.test(e.ledger));
    const ledger = (nonTax.find(e => e.ledger && e.ledger !== party) || nonTax[0] || {}).ledger || null;
    const total = amount || nonTax.reduce((a, e) => a + Math.abs(e.amount), 0);
    const billList = accTally_bills(block);
    const creditDays = billList.find(b => b.creditDays)?.creditDays || null;
    let dueDate = null;
    if (creditDays) dueDate = accTally_addDays(date, creditDays);
    else { dueDate = accTally_addDays(date, 30); missingDueDates++; }
    // A journal, payment or contra that debits an expense ledger is an expense posting; the type
    // stays visible on the row so nothing is lost by the reclassification.
    const postedAs = type;
    const kind = (type === 'journal' || type === 'payment' || type === 'contra') && accTally_isExpenseLedger(ledger, ledgerGroups)
      ? 'expense' : type;
    vouchers.push({
      id: accTally_unescapeXml(accTally_tidy(accTally_pick(block, 'VOUCHERNUMBER')[0] || '')) || `T-${vouchers.length + 1}`,
      type: kind, postedAs, date, party,
      partyGstin: null,
      ledger,
      taxable: Math.max(0, total - tax),
      tax,
      total,
      dueDate,
      dueDateBasis: creditDays ? 'bill credit period in Tally' : 'assumed 30 days: Tally carries no due date for this voucher',
      fy: accTally_fyOf(date),
      source: 'tally',
      narration: accTally_unescapeXml(accTally_tidy(accTally_pick(block, 'NARRATION')[0] || '')) || null,
      accTally_bills: billList,
    });
  }
  if (missingDueDates) warnings.push(`${missingDueDates} voucher(s) carry no due date in Tally; 30 days assumed and labelled on each row`);

  // Receipts that name the invoice they settle reduce that invoice's outstanding balance.
  const settled = new Map();
  for (const v of vouchers) {
    if (v.type !== 'receipt') continue;
    for (const b of v.bills) {
      if (!b.name) continue;
      settled.set(b.name.toLowerCase(), (settled.get(b.name.toLowerCase()) || 0) + Math.abs(b.amount));
    }
  }
  for (const v of vouchers) {
    if (v.type !== 'sales') continue;
    const paid = settled.get(v.id.toLowerCase()) || 0;
    const own = v.bills.length ? Math.abs(v.bills.reduce((a, b) => a + b.amount, 0)) : v.total;
    v.outstanding = Math.max(0, Math.round((v.bills.length ? own : v.total) - paid));
  }
  return { vouchers, warnings };
}

// The books object the operations expect, assembled from parsed vouchers.
function accTally_toBooks(vouchers, { company = null, warnings = [] } = {}) {
  const clients = [...new Set(vouchers.filter(v => v.type === 'sales' && v.party).map(v => v.party))]
    .map(name => ({ name, gstin: null, creditDays: null, state: null }));
  const vendors = [...new Set(vouchers.filter(v => v.type === 'purchase' && v.party).map(v => v.party))]
    .map(name => ({ name, gstin: null, state: null }));
  const expenseLedgers = [...new Set(vouchers.filter(v => v.type === 'expense' && v.ledger).map(v => v.ledger))]
    .map(ledger => ({ ledger, group: null, base: null, months: null }));
  const gstRecords = vouchers
    .filter(v => v.type === 'purchase')
    .map(v => ({ invoiceNo: v.id, gstin: v.partyGstin, taxable: v.taxable, tax: v.tax, invoiceId: v.id, invoiceDate: v.date }));
  const dates = vouchers.map(v => v.date).sort();
  return {
    company: company || { name: null, gstin: null, state: null, fy: dates.length ? accTally_fyOf(dates[dates.length - 1]) : null },
    clients, vendors, expenseLedgers, vouchers, gstRecords,
    meta: {
      source: 'tally',
      label: 'TallyPrime',
      note: warnings.length ? warnings.join('; ') : 'Read from the TallyPrime gateway.',
      asOf: dates.length ? dates[dates.length - 1] : null,
    },
  };
}

// Read the books over the gateway. Returns ok:false with a reason instead of falling back silently;
// the caller decides what to show.
async function accTally_readBooks({ from = '20260401', to = '20270101' } = {}) {
  const p = await accTally_probe();
  if (!p.connected) return { ok: false, detail: p.detail, accTally_probe: p };
  const r = await send(accTally_voucherEnvelope({ from, to }));
  if (!r.ok) return { ok: false, detail: r.error || `gateway answered HTTP ${r.status}`, accTally_probe: p, ms: r.ms };
  const ledgerResponse = await send(accTally_envelope('List of Ledgers', { from, to }));
  const ledgerGroups = ledgerResponse.ok ? accTally_parseLedgers(ledgerResponse.text) : new Map();
  const parsed = accTally_parseVouchers(r.text, { ledgerGroups });
  if (!parsed.vouchers.length) {
    return { ok: false, detail: `gateway answered but no readable vouchers came back (${parsed.warnings[0] || 'empty response'})`, accTally_probe: p, ms: r.ms, warnings: parsed.warnings };
  }
  const company = accTally_unescapeXml(accTally_tidy(accTally_pick(r.text, 'COMPANYNAME')[0] || '')) || null;
  return {
    ok: true, ms: r.ms, accTally_probe: p,
    books: accTally_toBooks(parsed.vouchers, { company: company ? { name: company, gstin: null, state: null, fy: null } : null, warnings: parsed.warnings }),
    warnings: parsed.warnings,
    detail: `${parsed.vouchers.length} vouchers read over the gateway in ${r.ms} ms`,
  };
}


// ===== lib/accounting/operations.mjs =====
// Read-only accounting operations. Each one is a single call with explicit arguments, and returns
// rows plus a labelled source, so the timeline can show exactly what was asked and what came back.

const accOps_inr = n => new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format(Math.round(n));

// A GSTR-2B file the user imported with import-gstr2b.mjs, if there is one. Absent means the
// built-in sample extract is used, and the source label says so.
async function accOps_loadImported2b() {
  try {
    const { readFile } = await import('node:fs/promises');
    const raw = JSON.parse(await readFile(new URL('../../data/gstr2b.json', import.meta.url), 'utf8'));
    return Array.isArray(raw.records) && raw.records.length ? raw : null;
  } catch {
    return null;
  }
}
const accOps_day = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
const accOps_fyOf = (date) => {
  const y = Number(date.slice(0, 4)), m = Number(date.slice(5, 7));
  const start = m >= 4 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
};
const accOps_inRange = (v, from, to) => v.date >= from && v.date <= to;

const accOps_OPS = {
  receivables: {
    title: 'Outstanding receivables',
    args: { asOf: '2027-01-01' },
    async run({ books, tally }) {
      const rows = books.vouchers
        .filter(v => v.type === 'sales' && (v.outstanding || 0) > 0)
        .map(v => ({
          invoice: v.id, client: v.party, date: v.date, dueDate: v.dueDate,
          total: v.total, outstanding: v.outstanding, overdueDays: Math.max(0, accOps_day(v.dueDate, '2027-01-01')),
        }))
        .sort((a, b) => b.overdueDays - a.overdueDays);
      const overdue = rows.filter(r => r.overdueDays > 0);
      return {
        rows: overdue.slice(0, 40),
        totals: {
          invoices: rows.length, overdueInvoices: overdue.length,
          outstanding: rows.reduce((a, r) => a + r.outstanding, 0),
          overdue: overdue.reduce((a, r) => a + r.outstanding, 0),
          clients: new Set(rows.map(r => r.client)).size,
          oldestDays: overdue.length ? overdue[0].overdueDays : 0,
        },
      };
    },
  },

  payables: {
    title: 'Outstanding payables',
    args: { asOf: '2027-01-01' },
    async run({ books }) {
      const rows = books.vouchers.filter(v => v.type === 'purchase').map(v => ({
        invoice: v.id, vendor: v.party, date: v.date, total: v.total,
        daysOld: accOps_day(v.date, '2027-01-01'),
      })).sort((a, b) => b.daysOld - a.daysOld);
      return { rows: rows.slice(0, 30), totals: { invoices: rows.length, payable: rows.reduce((a, r) => a + r.total, 0) } };
    },
  },

  gstReconciliation: {
    title: 'GST reconciliation against GSTR-2B',
    args: { fy: '2026-27' },
    async run({ books, fy }) {
      const purchases = books.vouchers.filter(v => v.type === 'purchase' && v.fy === fy);
      const imported = await accOps_loadImported2b();
      const portal = imported
        ? imported.records.filter(r => !r.invoiceDate || accOps_fyOf(r.invoiceDate) === fy)
        : books.gstRecords
            .filter(r => !r.invoiceId || purchases.some(p => p.id === r.invoiceId))
            .map(r => ({ invoiceNo: r.invoiceNo, gstin: r.gstin, taxable: r.taxable, tax: r.tax, invoiceDate: null }));
      const source = imported
        ? { source: 'import', label: `Imported GSTR-2B${imported.meta?.period ? ` · ${imported.meta.period}` : ''}`, detail: `${imported.sourceFile} · ${imported.records.length} invoices` }
        : { source: 'simulated', label: 'Simulated GSTR-2B extract' };

      const byKey = new Map(purchases.map(p => [matchKey(p.id), p]));
      const seen = new Set();
      const rows = [];
      let matched = 0;
      for (const r of portal) {
        const p = byKey.get(matchKey(r.invoiceNo));
        if (!p) { rows.push({ kind: 'in 2B, not in books', invoice: r.invoiceNo, gstin: r.gstin, booksTax: null, gstPortalTax: r.tax }); continue; }
        seen.add(p.id);
        if (Math.abs((p.tax || 0) - r.tax) <= 1) { matched++; continue; }
        rows.push({ kind: 'tax mismatch', invoice: p.id, gstin: r.gstin || p.partyGstin, booksTax: p.tax, gstPortalTax: r.tax });
      }
      const missingRows = purchases.filter(p => !seen.has(p.id)).map(p => ({ kind: 'in books, not in 2B', invoice: p.id, gstin: p.partyGstin, booksTax: p.tax, gstPortalTax: null }));
      const notInBooks = rows.filter(r => r.kind === 'in 2B, not in books');
      const mismatched = rows.filter(r => r.kind === 'tax mismatch');
      const allRows = [...mismatched, ...missingRows, ...notInBooks];
      return {
        source,
        rows: allRows,
        totals: {
          purchases: purchases.length, matched, mismatched: mismatched.length,
          attention: allRows.length,
          missingInPortal: missingRows.length, missingInBooks: notInBooks.length,
          taxDifference: mismatched.reduce((a, r) => a + Math.abs((r.booksTax ?? 0) - (r.gstPortalTax ?? 0)), 0),
          portalSource: source.label,
        },
      };
    },
  },

  duplicates: {
    title: 'Duplicate vouchers',
    args: { fy: '2026-27', windowDays: 3 },
    async run({ books, fy }) {
      const sales = books.vouchers.filter(v => v.type === 'sales' && v.fy === fy);
      const groups = [];
      for (const v of sales) {
        const twin = sales.find(o => o.id !== v.id && o.party === v.party && Math.abs(o.total - v.total) < 1 && Math.abs(accOps_day(v.date, o.date)) <= 3);
        if (!twin) continue;
        const key = [v.id, twin.id].sort().join('|');
        if (groups.some(g => g.key === key)) continue;
        groups.push({ key, party: v.party, amount: v.total, first: v.id, second: twin.id, firstDate: [v.date, twin.date].sort()[0], secondDate: [v.date, twin.date].sort()[1] });
      }
      return {
        rows: groups.map(g => ({ party: g.party, amount: g.amount, vouchers: `${g.first} / ${g.second}`, dates: `${g.firstDate} → ${g.secondDate}`, gapDays: accOps_day(g.firstDate, g.secondDate) })),
        totals: { pairs: groups.length, value: groups.reduce((a, g) => a + g.amount, 0) },
      };
    },
  },

  expenseSummary: {
    title: 'Expense summary by ledger',
    args: { from: '2026-10-01', to: '2026-12-31' },
    async run({ books, from, to }) {
      const rows = new Map();
      for (const v of books.vouchers) {
        if (v.type !== 'expense' || !accOps_inRange(v, from, to)) continue;
        const key = v.ledger;
        const cur = rows.get(key) || { ledger: key, group: v.group, amount: 0, count: 0 };
        cur.amount += v.total; cur.count += 1;
        rows.set(key, cur);
      }
      const list = [...rows.values()].sort((a, b) => b.amount - a.amount);
      return { rows: list, totals: { ledgers: list.length, total: list.reduce((a, r) => a + r.amount, 0), from, to } };
    },
  },

  unusualEntries: {
    title: 'Unusual ledger entries',
    args: { fy: '2026-27' },
    async run({ books, fy }) {
      const model = await loadAnomalyModel();
      const rows = expenseFeatures(books.vouchers).filter(r => r.voucher.fy === fy);
      const scored = rows.map(r => {
        const p = scoreRow(r.values, model);
        // which features pushed this voucher up, so a reviewer can see the reason and not just a score
        const contributions = model.features
          .map((f, j) => ({ feature: f, label: FEATURE_LABELS[f], contribution: (r.values[f] - model.standardisation.mean[j]) / model.standardisation.sd[j] * model.weights[f] }))
          .filter(c => c.contribution > 0)
          .sort((a, b) => b.contribution - a.contribution)
          .slice(0, 3);
        return { r, p, contributions };
      });
      const flagged = scored.filter(x => x.p >= model.threshold)
        .sort((a, b) => b.p - a.p);
      return {
        rows: flagged.slice(0, 20).map(x => ({
          voucher: x.r.voucher.id, date: x.r.voucher.date, ledger: x.r.voucher.ledger,
          amount: x.r.voucher.total, score: Number(x.p.toFixed(3)),
          reasons: x.contributions.map(c => c.label),
        })),
        totals: {
          flagged: flagged.length, examined: rows.length,
          value: flagged.reduce((a, x) => a + Math.abs(x.r.voucher.total), 0),
          threshold: model.threshold, model: model.kind,
          measured: model.measured.held_out.model, baseline: model.measured.held_out.baseline_three_rules,
          measured_rows: model.measured.held_out.rows,
        },
      };
    },
  },

  revenueByYear: {
    title: 'Revenue by financial year',
    args: { years: ['2024-25', '2025-26', '2026-27'] },
    async run({ books, years }) {
      const rows = years.map(fy => {
        const sales = books.vouchers.filter(v => v.type === 'sales' && v.fy === fy);
        const startYear = Number(fy.slice(0, 4));
        // April to December of the same financial year, so a part-year compares like for like
        const aprToDec = sales.filter(v => {
          const y = Number(v.date.slice(0, 4)), m = Number(v.date.slice(5, 7));
          return y === startYear && m >= 4;
        });
        return {
          fy, invoices: sales.length,
          revenue: sales.reduce((a, v) => a + v.taxable, 0),
          tax: sales.reduce((a, v) => a + v.tax, 0),
          months: new Set(sales.map(v => v.date.slice(0, 7))).size,
          aprToDec: aprToDec.reduce((a, v) => a + v.taxable, 0),
        };
      });
      const withGrowth = rows.map((r, i) => ({
        ...r,
        growth: i === 0 ? null : Number((((r.aprToDec - rows[i - 1].aprToDec) / rows[i - 1].aprToDec) * 100).toFixed(1)),
        basis: i === 0 ? 'full year' : 'April to December, like for like',
      }));
      return { rows: withGrowth, totals: { years: rows.length, latest: rows[rows.length - 1].revenue, first: rows[0].revenue } };
    },
  },

  clientStatus: {
    title: 'Client-wise accounting status',
    args: { asOf: '2027-01-01' },
    async run({ books }) {
      const rows = books.clients.map(c => {
        const invoices = books.vouchers.filter(v => v.type === 'sales' && v.party === c.name);
        const billed = invoices.reduce((a, v) => a + v.total, 0);
        const received = invoices.reduce((a, v) => a + (v.received || 0), 0);
        const open = invoices.filter(v => (v.outstanding || 0) > 0);
        const oldest = open.length ? Math.max(...open.map(v => Math.max(0, accOps_day(v.dueDate, '2027-01-01')))) : 0;
        return {
          client: c.name, gstin: c.gstin, invoices: invoices.length,
          billed, received, outstanding: billed - received, oldestOverdueDays: oldest,
          status: oldest > 90 ? 'escalate' : oldest > 0 ? 'overdue' : 'current',
        };
      }).sort((a, b) => b.outstanding - a.outstanding);
      return { rows, totals: { clients: rows.length, billed: rows.reduce((a, r) => a + r.billed, 0), outstanding: rows.reduce((a, r) => a + r.outstanding, 0) } };
    },
  },

  trialBalance: {
    title: 'Trial balance',
    args: { fy: '2026-27' },
    async run({ books, fy }) {
      const byLedger = new Map();
      const add = (ledger, dr, cr) => {
        const cur = byLedger.get(ledger) || { ledger, debit: 0, credit: 0 };
        cur.debit += dr; cur.credit += cr;
        byLedger.set(ledger, cur);
      };
      for (const v of books.vouchers.filter(v => v.fy === fy)) {
        if (v.type === 'sales') { add('Sundry Debtors', v.total, 0); add(v.ledger, 0, v.taxable); add('Output GST', 0, v.tax); }
        if (v.type === 'purchase') { add('Purchases - Raw Material', v.taxable, 0); add('Input GST', v.tax, 0); add('Sundry Creditors', 0, v.total); }
        if (v.type === 'expense') add(v.ledger, v.total, 0);
        if (v.type === 'receipt') { add('Bank - Current', v.total, 0); add('Sundry Debtors', 0, v.total); }
      }
      const rows = [...byLedger.values()].map(r => ({ ...r, balance: r.debit - r.credit })).sort((a, b) => Math.abs(b.balance) - Math.abs(a.balance));
      return { rows, totals: { ledgers: rows.length, debit: rows.reduce((a, r) => a + r.debit, 0), credit: rows.reduce((a, r) => a + r.credit, 0) } };
    },
  },
};

// Where an operation's rows came from. The label follows the read, not the probe: a gateway that
// answers the ping but returns nothing readable still leaves the rows simulated, and says why.
async function accOps_sourceLabel(read) {
  if (read?.ok) {
    const name = read.books?.company?.name;
    return { source: 'tally', label: name ? `TallyPrime · ${name}` : 'TallyPrime', detail: read.detail };
  }
  const p = read?.probe || await probe();
  const why = read?.detail || p.detail;
  const state = !p.connected
    ? `${p.platform} not connected`
    : 'gateway answered but no readable vouchers came back';
  return { source: 'simulated', label: 'Simulated sample books', detail: `${state} — ${why}` };
}

async function accOps_runOperation(id, args, ctx) {
  const op = accOps_OPS[id];
  if (!op) throw new Error(`unknown operation ${id}`);
  const started = Date.now();
  const merged = { ...op.args, ...(args || {}) };
  const result = await op.run({ books: ctx.books, tally: ctx.tally, ...merged });
  const src = ctx.source || await accOps_sourceLabel(ctx.tally);
  return {
    op: id,
    title: op.title,
    args: merged,
    rows: result.rows,
    totals: result.totals,
    // an operation that reads something other than the books says so itself
    source: result.source || src,
    ms: Date.now() - started,
  };
}

export { accOps_inr, requests, pick };


// ===== lib/accounting/produck-steps.mjs =====
// The Produck half of an accounting run: nothing here is hardcoded to a provider. Each step asks the
// catalogue for services that can do a job, picks from what comes back, and calls through /call.

const accStep_overlap = (a, b) => {
  const at = new Set(String(a).toLowerCase().match(/[a-z]{3,}/g) || []);
  const bt = new Set(String(b).toLowerCase().match(/[a-z]{3,}/g) || []);
  let hit = 0;
  for (const t of at) if (bt.has(t)) hit += 1;
  return at.size ? hit / at.size : 0;
};

function accStep_requiredOf(route) {
  const fromCard = (route.card?.requiredParams || []).map(p => ({ name: p.name, in: p.in || 'query' }));
  const fromSchema = ((route.schema || {}).parameters || []).filter(p => p.required).map(p => ({ name: p.name, in: p.in }));
  const all = [...fromCard, ...fromSchema];
  const seen = new Set();
  return all.filter(p => (seen.has(p.name) ? false : seen.add(p.name)));
}

// Discover, rank, bind, call. Every attempt is returned so the timeline can show what was tried.
async function accStep_discoverAndCall({ need, bind, scoreHint = '' }) {
  const auth = await providerAuth();
  const found = await findProviders(need);
  const attempts = [];
  const providers = found.providers
    .map(p => ({ p, open: (auth.get(p.id)?.public || 0) > 0, text: accStep_overlap(need, `${p.name} ${p.category} ${p.capability_description || ''}`) }))
    .filter(x => x.open)
    .sort((a, b) => b.text - a.text);

  for (const { p } of providers.slice(0, 3)) {
    const routes = await findRoutes(need, p.id);
    const ranked = (routes.candidates || [])
      .map(r => ({ r, s: accStep_overlap(need, `${r.summary || ''} ${r.path || ''} ${r.card?.description || ''}`) + (r.verified2xxCount > 0 ? 0.5 : 0) + accStep_overlap(scoreHint, `${r.summary || ''} ${r.path || ''}`) }))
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
async function accStep_fxRate(base = 'INR', quote = 'USD') {
  const need = 'currency exchange rate conversion';
  const res = await accStep_discoverAndCall({
    need,
    scoreHint: 'rate conversion currency',
    bind: (route) => {
      const req = accStep_requiredOf(route);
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
async function accStep_entityLookup(name) {
  const need = 'company registry legal entity lookup by name';
  const res = await accStep_discoverAndCall({
    need,
    scoreHint: 'legal entity lei record search by name',
    bind: (route) => {
      const req = accStep_requiredOf(route);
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

// Registry check for a list of counterparty names, one catalogue call each, bounded concurrency.
// Names that do not resolve come back with ok:false rather than being dropped, because a missing
// registration is itself the finding a reviewer needs to see.
async function accStep_entitiesLookup(names) {
  const unique = [...new Set((names || []).filter(Boolean))];
  const started = Date.now();
  const results = [];
  const queue = [...unique];
  const workers = Array.from({ length: Math.min(3, queue.length || 1) }, async () => {
    while (queue.length) {
      const name = queue.shift();
      try {
        const r = await accStep_entityLookup(name);
        results.push({
          name, ok: Boolean(r.ok), legalName: r.name || null, lei: r.lei || null,
          status: r.status || null, provider: r.provider || null, route: r.route || null,
          error: r.ok ? null : r.error || 'no registry match',
        });
      } catch (e) {
        results.push({ name, ok: false, legalName: null, lei: null, status: null, error: e.message });
      }
    }
  });
  await Promise.all(workers);
  // keep the order the caller gave, so the table and the timeline line up
  results.sort((a, b) => unique.indexOf(a.name) - unique.indexOf(b.name));
  return {
    ok: results.some(r => r.ok),
    results, attempted: unique.length, resolved: results.filter(r => r.ok).length,
    provider: results.find(r => r.provider)?.provider || null, ms: Date.now() - started,
  };
}


// ===== lib/accounting/router.mjs =====
// Inference for the instruction router. Weights are trained by train-router.mjs and loaded from
// router-weights.json; nothing here needs a key, a network call or a dependency.

let accRouter_cached = null;

async function accRouter_loadModel() {
  if (!accRouter_cached) accRouter_cached = JSON.parse(await readFile(new URL('./router-weights.json', import.meta.url), 'utf8'));
  return accRouter_cached;
}

function accRouter_tokenize(text) {
  const words = String(text).toLowerCase().replace(/[^a-z0-9\s'-]/g, ' ').split(/\s+/).filter(Boolean);
  const tokens = [];
  for (const w of words) tokens.push(w);
  for (let i = 0; i < words.length - 1; i++) tokens.push(words[i] + '_' + words[i + 1]);
  return tokens;
}

// Returns the model's ranking for an instruction, or null if the weights are missing.
async function accRouter_propose(text) {
  let model;
  try { model = await accRouter_loadModel(); } catch { return null; }
  const scores = {};
  for (const l of model.labels) scores[l] = model.prior[l];
  for (const t of accRouter_tokenize(text)) {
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


// ===== lib/accounting/features.mjs =====
// Features for the anomaly scorer, computed from the vouchers alone. Shared by the training script
// and by the audit workflow so the numbers a CA sees are the numbers the model was trained on.

const accFeat_FEATURES = [
  'log_ratio_median',   // log of the amount against the ledger's own accFeat_median
  'robust_z',           // distance from the ledger accFeat_median in accFeat_median-absolute-deviations
  'round_fifty_thousand',
  'weekend',
  'just_under_lakh',
  'rare_pairing',       // this party has never been posted to this ledger before
  'repeat_amount',      // same party, same amount, inside a week
  'credit_in_expense',
  'odd_posting_day',    // a day of the month this ledger does not normally use
  'ledger_share',       // share of the ledger's own annual value
];

const accFeat_FEATURE_LABELS = {
  log_ratio_median: 'amount against the ledger accFeat_median',
  robust_z: 'distance from the ledger accFeat_median (MAD)',
  round_fifty_thousand: 'round sum of 50,000 or more',
  weekend: 'posted on a weekend',
  just_under_lakh: 'just under the 1,00,000 approval line',
  rare_pairing: 'party never otherwise posted to this ledger',
  repeat_amount: 'same party and amount twice inside a week',
  credit_in_expense: 'credit sitting in an expense ledger',
  odd_posting_day: 'posted on a day this ledger does not use',
  ledger_share: 'unusually large share of the ledger',
};

const accFeat_median = xs => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : 0; };
const accFeat_mad = xs => { const m = accFeat_median(xs); return accFeat_median(xs.map(x => Math.abs(x - m))) || 1; };
const accFeat_dayOf = d => new Date(`${d}T00:00:00Z`).getUTCDay();
const accFeat_dayNum = d => Number(d.slice(8, 10));

// Builds one feature row per expense voucher, plus the context used to explain a flag.
function accFeat_expenseFeatures(vouchers) {
  const expenses = vouchers.filter(v => v.type === 'expense');
  const byLedger = new Map();
  for (const v of expenses) {
    const l = byLedger.get(v.ledger) || [];
    l.push(v.total);
    byLedger.set(v.ledger, l);
  }
  const stats = new Map();
  for (const [ledger, amounts] of byLedger) {
    const m = accFeat_median(amounts);
    stats.set(ledger, { accFeat_median: m, accFeat_mad: accFeat_mad(amounts), total: amounts.reduce((a, b) => a + Math.abs(b), 0) || 1, n: amounts.length });
  }
  const pairCount = new Map();
  const dayUse = new Map();
  for (const v of expenses) {
    if (v.party) {
      const k = `${v.party}|${v.ledger}`;
      pairCount.set(k, (pairCount.get(k) || 0) + 1);
    }
    const dk = v.ledger;
    const map = dayUse.get(dk) || new Map();
    const d = accFeat_dayNum(v.date);
    map.set(d, (map.get(d) || 0) + 1);
    dayUse.set(dk, map);
  }
  const usualDays = new Map();
  for (const [ledger, map] of dayUse) {
    const top = [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([d]) => d);
    usualDays.set(ledger, new Set(top));
  }

  return expenses.map(v => {
    const st = stats.get(v.ledger);
    const amount = v.total;
    const abs = Math.abs(amount);
    const ratio = st.median > 0 ? abs / st.median : 1;
    const repeat = v.party
      ? expenses.some(o => o !== v && o.party === v.party && o.total === v.total
          && Math.abs((Date.parse(o.date) - Date.parse(v.date)) / 86400000) <= 7)
      : false;
    const values = {
      log_ratio_median: Math.log(Math.max(ratio, 0.01)),
      robust_z: Math.max(-20, Math.min(20, (abs - st.median) / (1.4826 * st.mad))),
      round_fifty_thousand: abs >= 100000 && abs % 50000 === 0 ? 1 : 0,
      weekend: [0, 6].includes(accFeat_dayOf(v.date)) ? 1 : 0,
      just_under_lakh: abs >= 95000 && abs < 100000 ? 1 : 0,
      rare_pairing: v.party && (pairCount.get(`${v.party}|${v.ledger}`) || 0) === 1 ? 1 : 0,
      repeat_amount: repeat ? 1 : 0,
      credit_in_expense: amount < 0 ? 1 : 0,
      odd_posting_day: usualDays.get(v.ledger)?.has(accFeat_dayNum(v.date)) ? 0 : 1,
      ledger_share: Math.min(1, abs / st.total),
    };
    return { voucher: v, values };
  });
}


// ===== lib/accounting/anomaly.mjs =====
// Inference for the anomaly scorer. Weights come from train-anomaly.mjs; nothing here needs a key,
// a network call or a dependency.

let accAnom_cached = null;

async function accAnom_loadAnomalyModel() {
  if (!accAnom_cached) accAnom_cached = JSON.parse(await readFile(new URL('./anomaly-weights.json', import.meta.url), 'utf8'));
  return accAnom_cached;
}

function accAnom_scoreRow(values, model) {
  let z = model.bias;
  model.features.forEach((f, j) => {
    const x = (values[f] - model.standardisation.mean[j]) / model.standardisation.sd[j];
    z += x * model.weights[f];
  });
  return 1 / (1 + Math.exp(-z));
}


// ===== lib/accounting/gstr2b.mjs =====
// Reads a GSTR-2B file as the GST portal downloads it, and turns it into the rows the
// reconciliation needs. The portal's shape is nested (docdata.b2b[].inv[].itms[].itm_det); a flat
// list of invoices is accepted too, so a spreadsheet export can be fed in without reshaping it.

const acc2b_num = v => {
  const n = Number(String(v ?? 0).replace(/,/g, ''));
  return Number.isFinite(n) ? n : 0;
};

// "01-01-2027", "2027-01-01" and "01/01/2027" all mean the same day
function acc2b_normaliseDate(d) {
  const s = String(d || '').trim();
  let m = s.match(/^(\d{2})-(\d{2})-(\d{4})$/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  m = s.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return s;
  return null;
}

const acc2b_normInvoice = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

function acc2b_invoiceTax(inv) {
  let taxable = 0, tax = 0;
  const items = inv.itms || inv.items || [];
  for (const it of items) {
    const det = it.itm_det || it;
    taxable += acc2b_num(det.txval ?? det.taxable_value ?? det.taxable);
    tax += acc2b_num(det.camt ?? det.cgst) + acc2b_num(det.samt ?? det.sgst) + acc2b_num(det.iamt ?? det.igst) + acc2b_num(det.csamt ?? det.cess);
  }
  if (!items.length) {
    taxable = acc2b_num(inv.txval ?? inv.taxable ?? inv.taxableValue);
    tax = acc2b_num(inv.tax ?? inv.totalTax) || (acc2b_num(inv.cgst) + acc2b_num(inv.sgst) + acc2b_num(inv.igst));
  }
  return { taxable, tax };
}

// Returns { records, meta, warnings } or throws with a readable reason.
function acc2b_parseGstr2b(input) {
  const doc = typeof input === 'string' ? JSON.parse(input) : input;
  const warnings = [];
  const records = [];
  const push = (gstin, inv) => {
    const invoiceNo = inv.inum || inv.invoiceNo || inv.invoice_number || inv.number;
    if (!invoiceNo) { warnings.push('an invoice without a number was skipped'); return; }
    const { taxable, tax } = acc2b_invoiceTax(inv);
    records.push({
      gstin: String(inv.ctin || gstin || '').toUpperCase(),
      invoiceNo: String(invoiceNo),
      invoiceDate: acc2b_normaliseDate(inv.dt || inv.invoiceDate || inv.date),
      taxable, tax,
      supplier: inv.trdnm || inv.supplier || null,
    });
  };

  const b2b = doc?.data?.docdata?.b2b || doc?.docdata?.b2b || doc?.b2b;
  if (Array.isArray(b2b)) {
    for (const supplier of b2b) {
      const gstin = supplier.ctin || supplier.gstin;
      for (const inv of supplier.inv || supplier.invoices || []) push(gstin, inv);
    }
  } else if (Array.isArray(doc)) {
    for (const inv of doc) push(inv.gstin || inv.ctin, inv);
  } else if (Array.isArray(doc?.invoices)) {
    for (const inv of doc.invoices) push(inv.gstin || inv.ctin, inv);
  } else {
    throw new Error('this file does not look like a GSTR-2B download: no b2b invoices found');
  }

  const gstins = [...new Set(records.map(r => r.gstin).filter(Boolean))];
  for (const g of gstins) if (g.length !== 15) warnings.push(`GSTIN ${g} is not 15 characters`);
  return {
    records,
    warnings,
    meta: {
      gstin: doc.gstin || doc?.data?.gstin || null,
      period: doc.rtnprd || doc?.data?.rtnprd || doc?.ret_period || null,
      generatedOn: doc.gendt || doc?.data?.gendt || null,
      count: records.length,
      taxTotal: Math.round(records.reduce((a, r) => a + r.tax, 0)),
      taxableTotal: Math.round(records.reduce((a, r) => a + r.taxable, 0)),
    },
  };
}

const acc2b_matchKey = acc2b_normInvoice;


// ===== lib/accounting/workflows.mjs =====
// The seven accounting workflows. Each one names the operations it needs, and composes its answer
// only from what those operations returned. No number is written that did not come back from a call.
const accWf_inr = n => new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format(Math.round(n));
const accWf_pct = n => `${n > 0 ? '+' : ''}${n.toFixed(1)}%`;

// USD figures come only from the live rate fetched in this run: no cached or assumed rate is used.
function accWf_usdOf(fx, amount) {
  const hit = fx?.conversions?.find(c => c.inr === Math.round(amount));
  return hit ? `${accWf_inr(hit.usd)} USD` : null;
}

// The parenthetical only appears when a live conversion exists; otherwise the answer says once,
// in the FX line, that conversion was unavailable, instead of repeating it on every figure.
function accWf_usdNote(fx, amount) {
  const v = accWf_usdOf(fx, amount);
  return v ? ` (${v} at the live rate)` : '';
}

// What the registry said about a counterparty name, or that it did not resolve.
function accWf_registryOf(entities, name) {
  const hit = entities?.results?.find(x => x.name === name);
  if (!hit) return 'not checked';
  if (!hit.ok) return 'no match';
  return hit.legalName || 'resolved';
}

// The LEI, where there is one, is long enough that it belongs in the findings rather than a table cell.
function accWf_leiOf(entities, name) {
  const hit = entities?.results?.find(x => x.name === name);
  return hit?.ok && hit.lei ? `LEI ${hit.lei}` : null;
}

// The Produck leg of an answer: a real market-data call, cited, or an explicit "not available".
function accWf_fxFinding(fx) {
  if (!fx) return [];
  if (!fx.ok) return [`Currency conversion not available: ${fx.error || 'the catalogue returned no rate'}.`];
  const base = fx.amount ? ` for the ${accWf_inr(fx.amount)} outstanding` : '';
  return [`At the ${fx.provider} rate of ${fx.rate} ${fx.quote} per ${fx.base} on ${fx.date}, ${accWf_inr(fx.amount || 0)}${base.replace(/^ for the .* outstanding$/, '')} comes to about ${accWf_inr(fx.converted)} ${fx.quote} [${fx.provider}].`];
}

const accWf_WORKFLOWS = [
  {
    id: 'overdue',
    title: 'Overdue receivables',
    command: 'Find all clients with overdue payments and summarise their outstanding balances.',
    keywords: ['overdue', 'receivable', 'outstanding', 'clients owe', 'collections', 'debtors', 'due'],
    ops: ['receivables', 'clientStatus'],
    produck: ['entities', 'fx'],
    clientNames: r => r.clientStatus.rows.map(x => x.client),
    fxAmounts: r => [r.receivables.totals.outstanding, r.receivables.totals.overdue, ...r.clientStatus.rows.map(x => x.outstanding)],
    compose(r) {
      const rec = r.receivables, cli = r.clientStatus;
      const top = [...cli.rows].filter(x => x.oldestOverdueDays > 0).slice(0, 4);
      return {
        headline: `${accWf_inr(rec.totals.overdue)} is overdue across ${rec.totals.overdueInvoices} invoices from ${rec.totals.clients} clients.`,
        findings: [
          `${accWf_inr(rec.totals.outstanding)} is outstanding in total, of which ${accWf_inr(rec.totals.overdue)} has passed its due date.`,
          `The oldest unpaid invoice is ${rec.totals.oldestDays} days past due.`,
          ...top.map(c => `${c.client}: ${accWf_inr(c.outstanding)} outstanding${accWf_usdNote(r.fx, c.outstanding)}, oldest ${c.oldestOverdueDays} days overdue, marked ${c.status}; registry: ${accWf_registryOf(r.entities, c.client)}.`),
          r.entities ? `Every client name was checked against the company registry through the catalogue: ${r.entities.resolved} of ${r.entities.attempted} resolved.` : 'The registry check did not run.',
          ...fxFinding(r.fx),
        ],
        table: {
          caption: 'Clients with overdue balances, largest first',
          columns: ['Client', 'Invoices overdue', 'Oldest (days)', 'Outstanding', 'Outstanding (USD)', 'Registry'],
          rows: [...cli.rows].filter(x => x.oldestOverdueDays > 0).sort((a, b) => b.outstanding - a.outstanding)
            .map(x => [x.client, String(x.invoices), String(x.oldestOverdueDays), accWf_inr(x.outstanding), accWf_usdOf(r.fx, x.outstanding) || 'not converted', accWf_registryOf(r.entities, x.client)]),
        },
        caveats: [
          'Balances are as of the books\' as-of date; receipts after that date are not reflected.',
          'USD figures are converted at the rate this run fetched through the catalogue; they are not a second set of books.',
          'The six client names in this sample book are invented, so the registry returns no match for them. That is the flag working, not the lookup failing: run "verify the legal entity for Infosys" to see the same lookup return a record.',
        ],
      };
    },
  },
  {
    id: 'gst',
    title: 'GST reconciliation',
    command: 'Identify discrepancies between purchase invoices and GST records.',
    keywords: ['gst', 'gstr', '2b', 'reconcil', 'tax discrepancy', 'input credit', 'itc', 'discrepanc', 'purchase invoice'],
    ops: ['gstReconciliation'],
    compose(r) {
      const g = r.gstReconciliation;
      return {
        headline: `${g.totals.matched} of ${g.totals.purchases} purchase invoices in this year match GSTR-2B; ${g.totals.attention} need attention.`,
        findings: [
          `${g.totals.mismatched} invoice has a tax amount that differs between the books and the portal.`,
          `${g.totals.missingInPortal} purchase invoice in the books is not in GSTR-2B.`,
          `${g.totals.missingInBooks} entry in GSTR-2B has no purchase invoice in the books.`,
          `The tax difference on mismatched invoices is ${accWf_inr(g.totals.taxDifference)}.`,
        ],
        table: {
          caption: 'Reconciliation exceptions',
          columns: ['Type', 'Invoice', 'GSTIN', 'Books tax', 'Portal tax'],
          rows: g.rows.map(x => [x.kind, x.invoice, x.gstin, x.booksTax === null ? 'not in books' : accWf_inr(x.booksTax), x.gstPortalTax === null ? 'not in 2B' : accWf_inr(x.gstPortalTax)]),
        },
        caveats: ['Portal figures are the simulated GSTR-2B extract; a live run would read the filed return.'],
      };
    },
  },
  {
    id: 'duplicates',
    title: 'Duplicate transactions',
    command: 'Find duplicate transactions in the current financial year.',
    keywords: ['duplicate', 'double entry', 'same invoice twice', 'repeat'],
    ops: ['duplicates'],
    compose(r) {
      const d = r.duplicates;
      return {
        headline: `${d.totals.pairs} likely duplicate pairs were found, worth ${accWf_inr(d.totals.value)}.`,
        findings: d.rows.map(x => `${x.party}: ${accWf_inr(x.amount)} posted twice, ${x.vouchers}, ${x.gapDays} days apart.`),
        table: {
          caption: 'Suspected duplicates',
          columns: ['Client', 'Amount', 'Vouchers', 'Dates', 'Gap'],
          rows: d.rows.map(x => [x.party, accWf_inr(x.amount), x.vouchers, x.dates, `${x.gapDays} days`]),
        },
        caveats: ['Matched on client, exact amount and a three-day window. A genuine second sale of the same value would look the same, so each pair needs a human look before any reversal.'],
      };
    },
  },
  {
    id: 'expenses',
    title: 'Expense summary',
    command: 'Generate an expense summary for the last quarter.',
    keywords: ['expense', 'spend', 'cost', 'quarter', 'summary of expenses'],
    ops: ['expenseSummary'],
    compose(r) {
      const e = r.expenseSummary;
      const top = e.rows.slice(0, 3);
      return {
        headline: `${accWf_inr(e.totals.total)} of expenses across ${e.totals.ledgers} ledgers from ${e.totals.from} to ${e.totals.to}.`,
        findings: top.map(x => `${x.ledger} (${x.group}): ${accWf_inr(x.amount)} over ${x.count} vouchers.`),
        table: {
          caption: 'Expenses by ledger',
          columns: ['Ledger', 'Group', 'Vouchers', 'Amount'],
          rows: e.rows.map(x => [x.ledger, x.group, String(x.count), accWf_inr(x.amount)]),
        },
        caveats: [],
      };
    },
  },
  {
    id: 'audit',
    title: 'Unusual ledger entries',
    command: 'Identify unusual ledger entries that might require an audit.',
    keywords: ['unusual', 'anomal', 'audit', 'suspicious', 'large transaction', 'flag'],
    ops: ['unusualEntries'],
    compose(r) {
      const u = r.unusualEntries;
      return {
        headline: `${u.totals.flagged} of ${u.totals.examined} expense vouchers this year score above the review line.`,
        findings: [
          `They total ${accWf_inr(u.totals.value)}.`,
          ...u.rows.slice(0, 4).map(x => `${x.voucher} on ${x.date}, ${x.ledger}, ${accWf_inr(x.amount)} (score ${x.score}): ${x.reasons.join('; ')}.`),
        ],
        table: {
          caption: 'Entries worth a second look, largest first',
          columns: ['Voucher', 'Date', 'Ledger', 'Amount', 'Score', 'Why it was flagged'],
          rows: u.rows.map(x => [x.voucher, x.date, x.ledger, accWf_inr(x.amount), String(x.score), x.reasons.join('; ')]),
        },
        caveats: [
          `The score comes from a logistic regression over ten features of the vouchers; anything at or above ${u.totals.threshold} is listed, highest first, with the features that pushed it up.`,
          `On ${u.totals.measured_rows} held-out vouchers the model scored precision ${u.totals.measured.precision}, recall ${u.totals.measured.recall}; the three hand-written rules it replaced scored precision ${u.totals.baseline.precision}, recall ${u.totals.baseline.recall} on the same rows.`,
          'These are review prompts, not findings of wrongdoing. Every reason is stated so the entry can be checked by hand.',
        ],
      };
    },
  },
  {
    id: 'revenue',
    title: 'Revenue across years',
    command: "Compare the company's revenue across the last three financial years.",
    keywords: ['revenue', 'turnover', 'three years', 'year on year', 'compare sales', 'growth'],
    ops: ['revenueByYear'],
    produck: ['fx'],
    fxAmounts: r => r.revenueByYear.rows.flatMap(x => [x.revenue, x.aprToDec]),
    compose(r) {
      const y = r.revenueByYear;
      const last = y.rows[y.rows.length - 1];
      const prev = y.rows[y.rows.length - 2];
      return {
        headline: `Revenue is ${accWf_inr(last.aprToDec)} for April to December of ${last.fy}, ${accWf_pct(last.growth)} on the same months last year.`,
        findings: [
          ...y.rows.map(x => `${x.fy}: ${accWf_inr(x.revenue)} invoiced over ${x.months} months${accWf_usdNote(r.fx, x.revenue)}${x.growth === null ? '' : `, ${accWf_pct(x.growth)} April to December`}.`),
          `${prev.fy} closed at ${accWf_inr(prev.revenue)} for the full year.`,
          ...fxFinding(r.fx),
        ],
        table: {
          caption: 'Revenue by financial year',
          columns: ['Year', 'Months', 'Revenue', 'Revenue (USD)', 'April to December', 'Growth'],
          rows: y.rows.map(x => [x.fy, String(x.months), accWf_inr(x.revenue), accWf_usdOf(r.fx, x.revenue) || 'not converted', accWf_inr(x.aprToDec), x.growth === null ? '—' : accWf_pct(x.growth)]),
        },
        caveats: ['The current year is part-year, so growth compares April to December in each year.'],
      };
    },
  },
  {
    id: 'clientStatus',
    title: 'Client status report',
    command: 'Prepare a client-wise accounting status report.',
    keywords: ['client status', 'client-wise', 'client wise', 'status report', 'per client'],
    ops: ['clientStatus', 'receivables'],
    produck: ['entities', 'fx'],
    clientNames: r => r.clientStatus.rows.map(x => x.client),
    fxAmounts: r => [r.clientStatus.totals.outstanding, ...r.clientStatus.rows.map(x => x.outstanding)],
    compose(r) {
      const c = r.clientStatus;
      const escalate = c.rows.filter(x => x.status === 'escalate');
      return {
        headline: `${c.totals.clients} clients billed ${accWf_inr(c.totals.billed)} with ${accWf_inr(c.totals.outstanding)} still outstanding.`,
        findings: [
          escalate.length ? `${escalate.length} client${escalate.length === 1 ? '' : 's'} need escalation: ${escalate.map(x => x.client).join(', ')}.` : 'No client is past 90 days overdue.',
          ...c.rows.slice(0, 4).map(x => `${x.client}: billed ${accWf_inr(x.billed)}, received ${accWf_inr(x.received)}, outstanding ${accWf_inr(x.outstanding)}${accWf_usdNote(r.fx, x.outstanding)}, oldest ${x.oldestOverdueDays} days; registry: ${accWf_registryOf(r.entities, x.client)}.`),
          r.entities ? `Registry check on every client name: ${r.entities.resolved} of ${r.entities.attempted} resolved through the catalogue.` : 'The registry check did not run.',
          ...fxFinding(r.fx),
        ],
        table: {
          caption: 'Client-wise status, with the registry result for each name',
          columns: ['Client', 'Billed', 'Received', 'Outstanding', 'Outstanding (USD)', 'Status', 'Registry'],
          rows: c.rows.map(x => [x.client, accWf_inr(x.billed), accWf_inr(x.received), accWf_inr(x.outstanding), accWf_usdOf(r.fx, x.outstanding), x.status, accWf_registryOf(r.entities, x.client)]),
        },
        caveats: [
          'USD figures are converted at the rate this run fetched through the catalogue.',
          'The sample client names are invented, so the registry returns no match for them; a real ledger would show the registered name and LEI in that column. Run "verify the legal entity for Infosys" to see the same lookup resolve.',
        ],
      };
    },
  },
  {
    id: 'entity',
    title: 'Legal entity verification',
    command: 'Verify the legal entity and registration status of Infosys in the company registry.',
    keywords: ['legal entity', 'registry', 'lei', 'verify the company', 'registration status', 'gleif', 'kyc'],
    ops: [],
    produck: ['entity'],
    entityName: command => {
      const m = command.match(/(?:of|for|behind|about)\s+([A-Z][\w&.\-]*(?:\s+[A-Z][\w&.\-]*){0,4})/);
      if (m) return m[1].replace(/[.,]$/, '');
      const cap = command.match(/\b([A-Z][\w&.\-]*(?:\s+[A-Z][\w&.\-]*){1,4})\b/);
      return cap ? cap[1] : null;
    },
    compose(r) {
      const e = r.entity;
      if (!e || !e.ok) {
        return {
          headline: `The registry lookup did not return an entity${e?.error ? `: ${e.error}` : '.'}`,
          findings: [
            'The lookup went to the catalogue, which chose the service and the route. Nothing is cached and nothing is assumed.',
            ...(e?.attempts || []).slice(0, 3).map(a => `${a.provider} ${a.route}: ${a.skipped || `HTTP ${a.status}`}.`),
          ],
          table: null,
          caveats: ['A name that is not in the registry cannot be verified from it. This is not a statement about the company, only about the lookup.'],
        };
      }
      return {
        headline: `The registry returned ${e.name}${e.status ? `, status ${e.status}` : ''}${e.lei ? `, LEI ${e.lei}` : ''}.`,
        findings: [
          `Matched by name filter on the registry, through ${e.provider} (${e.route}).`,
          'A name match is not proof of identity: confirm the LEI and registered address against the client master before relying on it.',
        ],
        table: {
          caption: 'Registry record',
          columns: ['Field', 'Value'],
          rows: [['Legal name', e.name || 'not returned'], ['LEI', e.lei || 'not returned'], ['Status', e.status || 'not returned'], ['Source', `${e.provider} · ${e.route}`]],
        },
        caveats: ['One name match from a public registry. The sample books in this build are fictional, so this is a live registry lookup of the name you asked about, not of a client in the books.'],
      };
    },
  },
];

function accWf_matchWorkflow(command) {
  const text = String(command || '').toLowerCase();
  const STRONG = ['gst', 'gstr', '2b', 'itc'];
  const scored = accWf_WORKFLOWS.map(w => {
    let score = 0;
    for (const k of w.keywords) {
      if (!text.includes(k)) continue;
      score += STRONG.includes(k) ? 3 : k.includes(' ') ? 2 : 1;
    }
    for (const word of w.title.toLowerCase().split(/\W+/)) if (word.length > 3 && text.includes(word)) score += 1;
    return { workflow: w, score };
  }).sort((a, b) => b.score - a.score);
  const best = scored[0];
  return best && best.score >= 2 ? best.workflow : null;
}


// ===== lib/accounting/run.mjs =====
// The accounting orchestrator: match the instruction, run the operations it needs, compose one
// answer from what came back, check every number against that evidence, and write the audit line.

const accRun_AUDIT_DIR = new URL('./data/', import.meta.url);
const accRun_AUDIT_FILE = new URL('audit.jsonl', accRun_AUDIT_DIR);

const accRun_norm = s => String(s).replace(/[₹,]/g, '');

// Standalone accRun_figures only: an identifier like GSTR-2B or a date like 2026-10-01 is not a financial
// number, so it is not gated. Everything that reads as money or a count is.
const accRun_FIGURE = /(?<![\w\-.])(\d[\d,]*(?:\.\d+)?)(?![\w\-.])/g;
function accRun_figures(text) {
  const out = [];
  for (const m of accRun_norm(text).matchAll(accRun_FIGURE)) out.push(m[1].replace(/,/g, ''));
  return out;
}

function accRun_gate(answerText, evidence) {
  const allowed = new Set(accRun_figures(JSON.stringify(evidence)));
  const numbers = accRun_figures(answerText);
  const unsupported = [...new Set(numbers.filter(n => !allowed.has(n)))];
  return { ok: unsupported.length === 0, numbers: [...new Set(numbers)], unsupported };
}

async function accRun_runCommand(command, emit = () => {}, opts = {}) {
  const started = Date.now();
  // Try the TallyPrime gateway first. If it does not answer with readable vouchers, the run uses the
  // simulated books and the source label says which of the two produced every row below.
  const live = await readBooks();
  const source = await sourceLabel(live);
  const ctx = { books: live.ok ? live.books : books(), tally: live, source };
  const trace = { command, workflow: null, ops: [], answer: null, accRun_gate: null, source, readOnly: true, ms: 0 };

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
    emit({ type: 'accRun_gate', accRun_gate: trace.gate });
    emit({ type: 'done', trace });
    return trace;
  }

  emit({ type: 'plan', workflow: { id: workflow.id, title: workflow.title }, steps: workflow.ops.map(op => ({ op })) });

  const results = {};
  for (const opId of workflow.ops) {
    emit({ type: 'op-start', op: opId });
    const result = await runOperation(opId, {}, ctx);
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

  // The Produck leg: discovered and called through the accRun_catalogue, never a hardcoded endpoint.
  for (const step of workflow.produck || []) {
    if (step === 'fx') {
      emit({ type: 'op-start', op: 'produck:fx' });
      const fx = await fxRate('INR', 'USD');
      // Every figure the answer will show in USD is converted here, from the one live rate, and each
      // conversion goes into the evidence so the number accRun_gate can check it.
      const amounts = workflow.fxAmounts ? workflow.fxAmounts(results) : (workflow.fxAmount ? [workflow.fxAmount(results)] : []);
      fx.conversions = fx.ok
        ? amounts.filter(a => typeof a === 'number' && Number.isFinite(a)).map(inrAmount => ({ inr: Math.round(inrAmount), usd: Math.round(inrAmount * fx.rate) }))
        : [];
      fx.amount = fx.conversions[0]?.inr ?? null;
      fx.converted = fx.conversions[0]?.usd ?? null;
      results.fx = fx;
      trace.ops.push({
        op: 'produck:fx', title: 'Currency conversion through the accRun_catalogue',
        args: fx.args || { base: 'INR', quote: 'USD' }, ms: fx.ms || 0, rows: fx.ok ? Math.max(1, fx.conversions.length) : 0,
        source: { source: 'produck', label: `Produck · ${fx.provider || 'no service'}` },
        totals: fx.ok ? { rate: fx.rate, date: fx.date, conversions: fx.conversions.length, amount_inr: fx.amount, converted_usd: fx.converted } : { error: fx.error },
        preview: fx.ok ? [{ rate: fx.rate, date: fx.date, base: fx.base, quote: fx.quote, conversions: fx.conversions }] : [],
      });
      emit({
        type: 'op-result', op: 'produck:fx', title: 'Currency conversion through the accRun_catalogue',
        args: fx.args || {}, ms: fx.ms || 0, rows: fx.ok ? Math.max(1, fx.conversions.length) : 0,
        source: { source: 'produck', label: `Produck · ${fx.provider || 'no service'}` },
        totals: fx.ok ? { rate: fx.rate, date: fx.date, conversions: fx.conversions.length, amount_inr: fx.amount, converted_usd: fx.converted } : { error: fx.error },
        preview: fx.ok ? [{ rate: fx.rate, date: fx.date, conversions: fx.conversions }] : [],
        note: fx.ok ? `${fx.provider} ${fx.route} · ${fx.conversions.length} accRun_figures converted` : fx.error,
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
    return { op: r.op, args: r.args, totals: r.totals, rows: Array.isArray(r.rows) ? r.rows.slice(0, 60) : r.rows };
  }).filter(Boolean);
  const text = [answer.headline, ...answer.findings, ...(answer.table ? answer.table.rows.flat() : [])].join(' ');
  trace.answer = answer;
  trace.gate = accRun_gate(text, evidence);

  emit({ type: 'answer', answer });
  emit({ type: 'accRun_gate', accRun_gate: trace.gate });

  trace.ms = Date.now() - started;
  trace.audit = await accRun_writeAudit({ command, workflow: workflow.id, trace, source });
  emit({ type: 'done', trace });
  return trace;
}

async function accRun_writeAudit({ command, workflow, trace, source }) {
  const entry = {
    id: randomUUID(),
    at: new Date().toISOString(),
    command,
    workflow,
    readOnly: true,
    approval: 'not required — every operation in this run reads only',
    source: source.label,
    ops: trace.ops.map(o => ({ op: o.op, args: o.args, rows: o.rows, ms: o.ms })),
    accRun_gate: trace.gate,
  };
  try {
    await mkdir(accRun_AUDIT_DIR, { recursive: true });
    await appendFile(accRun_AUDIT_FILE, JSON.stringify(entry) + '\n');
    return { id: entry.id, at: entry.at, file: 'data/audit.jsonl' };
  } catch (e) {
    return { id: entry.id, at: entry.at, file: null, error: e.message };
  }
}

function accRun_catalogue() {
  return WORKFLOWS.map(w => ({ id: w.id, title: w.title, command: w.command, ops: w.ops }));
}


// ===== server.mjs =====
// Switchboard - single-file server. Generated from lib/*.mjs + server.mjs by build-bundle.mjs.


// ===== lib/text.mjs =====
// Small, boring text tools: srv_tokens, text_overlap scoring and the srv_entities a goal mentions.
// Everything here is deterministic on purpose - the same goal has to produce the same trace.

const srv_IMPERATIVE = new Set(`check convert tell show find give srv_get compare explain summarise summarize list fetch look search compute calculate plot add build make write review analyse analyze confirm verify describe`.split(/\s+/));

const srv_STOP = new Set(`a an the is are was were be been being am do does did doing have has had of in on at to for from by with about into over after before between and or but if then than that this these those it its it's as i me my we our you your he she they them their what which who whom whose when where why how there here any some all not no yes please tell show give me find srv_get latest recent current now today right weekend tomorrow yesterday best top new`.split(/\s+/));

function srv_tokens(text) {
  return (String(text || '').toLowerCase().match(/[a-z0-9][a-z0-9'\-.]*/g) || []).filter(t => t.length > 1 && !srv_STOP.has(t));
}

function text_overlap(needTokens, text) {
  if (!needTokens.length || !text) return 0;
  const hay = new Set(srv_tokens(text));
  let hit = 0;
  for (const t of needTokens) if (hay.has(t)) hit += 1;
  return hit / needTokens.length;
}

// Capitalised words, numbers, currency codes, quoted strings - the raw material for parameters.
function srv_entities(goal) {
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
    if (srv_STOP.has(clean.toLowerCase()) || srv_IMPERATIVE.has(clean.toLowerCase())) continue;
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
function srv_splitNeeds(goal, max = 3) {
  const cleaned = goal.replace(/\s+/g, ' ').trim();
  const parts = cleaned
    .split(/\s*(?:;|,\s*(?:and|then|plus)\b|\band\b(?=\s+(?:what|who|how|when|where|is|are|does|do|tell|show|find|give|srv_get|also|check))\s*|\?\s*|\bthen\b\s*)\s*/i)
    .map(s => s.replace(/^[\s,;]+|[\s,;?.]+$/g, '').trim())
    .filter(Boolean);
  const needs = [];
  for (const p of parts) {
    if (srv_tokens(p).length < 2) continue;
    if (needs.some(n => n.toLowerCase() === p.toLowerCase())) continue;
    needs.push(p);
    if (needs.length >= max) break;
  }
  return needs.length ? needs : [cleaned];
}

function srv_sentenceCase(s) {
  const t = String(s || '').trim();
  return t ? t[0].toUpperCase() + t.slice(1) : t;
}


// ===== lib/produck.mjs =====
// Produck API router client. Search finds srv_services; call runs one route.
const srv_BASE = process.env.PRODUCK_BASE || 'https://agentic.tryproduck.com/api/v1';
const pk_KEY = process.env.PRODUCK_API_KEY || '';

function srv_hasKey() { return Boolean(pk_KEY); }

async function srv_post(path, body) {
  const started = Date.now();
  const res = await fetch(`${srv_BASE}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${pk_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text.slice(0, 500) }; }
  return { status: res.status, ms: Date.now() - started, json, ok: res.ok };
}

async function srv_get(path) {
  const started = Date.now();
  const res = await fetch(`${srv_BASE}${path}`, { headers: { Authorization: `Bearer ${pk_KEY}` } });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text.slice(0, 500) }; }
  return { status: res.status, ms: Date.now() - started, json, ok: res.ok };
}

// Providers that can do a thing. No provider names are hardcoded anywhere in this repo.
async function srv_findProviders(need) {
  const r = await srv_post('/search', { query: need });
  return { ...r, providers: r.json?.providers || [] };
}

async function srv_findRoutes(need, providerId) {
  const r = await srv_post('/search', { query: need, provider: providerId });
  return { ...r, candidates: r.json?.candidates || [] };
}

async function srv_routeSchema(routeId) {
  const r = await srv_get(`/routes/${encodeURIComponent(routeId)}`);
  return { ...r, route: r.json || null };
}

// Verified shape: { route_id, query } -> { status, headers, body }.
async function srv_callRoute(routeId, args = {}) {
  const r = await srv_post('/call', { route_id: routeId, ...args });
  const body = r.json?.body ?? r.json;
  return { ...r, body, upstreamStatus: r.json?.status ?? r.status };
}

function srv_services() {
  return srv_get('/srv_services');
}

// Which providers have routes this account can call without connecting a credential.
// The search results do not carry this, the srv_catalogue does.
let srv_authCache = null;
async function srv_providerAuth() {
  if (srv_authCache) return srv_authCache;
  let r = await srv_get('/srv_services');
  for (let i = 0; i < 2 && !r.ok; i++) {
    await new Promise(res => setTimeout(res, 800));
    r = await srv_get('/srv_services');
  }
  const list = r.json?.services || r.json?.providers || [];
  if (!list.length) return new Map(); // do not srv_cache a failure
  const map = new Map();
  for (const s of list) {
    const c = s.route_auth_counts || {};
    map.set(s.id, { public: c.public || 0, instant: c.instant || 0, managed: c.managed || 0, routes: s.route_count || 0, category: s.category || null });
  }
  srv_authCache = map;
  return map;
}


// ===== lib/model.mjs =====
// Model client: planning, choosing and composing. OpenAI-compatible, keyless by default.
// Reliability matters more than cleverness here, so it tries a few model names with short
// backoffs and gives every request its own timeout instead of hanging a run.
const srv_ENDPOINT = process.env.MODEL_ENDPOINT || 'https://text.pollinations.ai/openai';
const srv_MODELS = process.env.MODEL_NAME ? [process.env.MODEL_NAME] : ['openai', 'mistral', 'openai-fast'];
const mdl_KEY = process.env.MODEL_KEY || '';

const srv_sleep = ms => new Promise(r => setTimeout(r, ms));

async function srv_once(model, messages, temperature, maxTokens, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (mdl_KEY) headers.Authorization = 'Bearer ' + mdl_KEY;
    const res = await fetch(srv_ENDPOINT, {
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

async function srv_chat(messages, { temperature = 0.2, maxTokens = 900, attempts = 3, timeoutMs = 40000 } = {}) {
  let lastErr;
  for (const model of srv_MODELS) {
    for (let i = 0; i < attempts; i++) {
      try {
        return await srv_once(model, messages, temperature, maxTokens, timeoutMs);
      } catch (e) {
        lastErr = e;
        if (e.retryable === false) break;
        await srv_sleep(700 + i * 1200);
      }
    }
  }
  throw lastErr || new Error('no model available');
}

function srv_jsonFrom(text) {
  const s = text.indexOf('{');
  const e = text.lastIndexOf('}');
  if (s < 0 || e < s) throw new Error('model did not return JSON');
  return JSON.parse(text.slice(s, e + 1));
}


// ===== lib/agent.mjs =====
// The agent's judgement, kept deterministic and inspectable: split the goal, score routes against
// the srv_catalogue's own descriptions, bind parameters from what the goal actually says, and srv_compose
// an answer out of returned values only. Same goal in, same trace out.

// ---------- planning ----------
function srv_plan(goal) {
  const needs = srv_splitNeeds(goal, 3);
  return {
    goal_restated: goal,
    capabilities: needs.map(need => ({ need, why: 'split from the goal on a conjunction or question boundary' })),
  };
}

// ---------- route shape ----------
function srv_params(route) {
  const list = ((route.schema || {}).parameters || []).map(p => ({ name: p.name, in: p.in, required: Boolean(p.required), type: p.schema?.type }));
  if (list.length) return list;
  const card = route.card || {};
  return (card.requiredParams || []).map(p => ({ name: p.name, in: p.in || 'query', required: true, type: p.type }));
}

// A route we can call with parameters we know how to fill.
function srv_callability(route) {
  const ps = srv_params(route);
  const blocking = ps.filter(p => p.required && !['query', 'path'].includes(p.in));
  const apiKey = ps.find(p => p.required && /api_?key|apikey|token|authorization/i.test(p.name));
  const pol = route.auth_policy, st = route.auth_status;
  const score = route.verified2xxCount > 0 ? 3 : (pol === 'public' || st === 'public') ? 2.5 : (pol === 'instant' || st === 'instant') ? 1.5 : 1;
  return { tier: score, blocked: blocking.length ? `needs a ${blocking[0].in} parameter this caller cannot send` : null, needsKey: Boolean(apiKey) };
}

// ---------- scoring ----------
const srv_KEY_HINTS = /(search|query|filter|lookup|find|price|rate|weather|forecast|entity|legal|record|summary|article|convert|list|srv_get|fetch)/i;

function srv_scoreRoute(goal, need, route, ents = { proper: [], places: [], currencies: [], numbers: [], quoted: [] }) {
  const needTokens = srv_tokens(need);
  const summary = overlap(needTokens, route.summary || '');
  const path = overlap(needTokens, route.path || '');
  const desc = overlap(needTokens, (route.card || {}).description || '');
  const verb = srv_KEY_HINTS.test(`${route.path} ${route.summary}`) ? 0.15 : 0;
  const { tier, blocked, needsKey } = srv_callability(route);
  const requiredCount = srv_params(route).filter(p => p.required).length;
  const textScore = summary * 3 + path * 2 + desc * 1.5;
  const proven = Math.log10(1 + (route.verified2xxCount || 0)) * 0.6;
  let score = textScore + verb + tier * 0.6 + proven - requiredCount * 0.15;
  const why = [`text ${textScore.toFixed(2)}`, `callable tier ${tier}`, `${route.verified2xxCount || 0} successful calls seen`];
  if (blocked) { score -= 4; why.push(blocked); }
  if (needsKey) { score -= 4; why.push('needs an API key we do not have'); }
  if (route.auth_status === 'connect_required' && route.auth_policy !== 'public') { score -= 2.5; why.push('needs a connected credential'); }
  // A route we can actually fill in is worth more than one that reads well but has holes.
  const fit = srv_bindParams(route, { need, goal, ents });
  if (fit.missing.length) { score -= 3; why.push(`cannot fill ${fit.missing.join(', ')}`); }
  else {
    const bound = Object.keys(fit.query).length + Object.keys(fit.pathParams).length;
    if (bound > 0) {
      // A route that uses two things the goal mentions is more specific than one that uses nothing.
      score += 1.2 + 0.5 * (bound - 1);
      why.push(`every parameter can be filled from the goal (${bound})`);
    }
  }
  return { score, textScore, why };
}

// ---------- parameter binding ----------
const srv_NAME_PARAM = /(^|\.|\[)(q|query|search|filter|fulltext|text|term|keyword|title|name|legalname|company|entity)$/i;
const srv_LIMIT_PARAM = /(limit|per_?page|page\[size\]|count|top|size|num|max_results|rows)$/i;
const srv_CURRENCY_PARAM = /(vs_?currenc|base|quote|from|to|currency|target)$/i;
const srv_ID_PARAM = /(^|_)(ids?|coin|coins|symbols?|slugs?|codes?)$/i;
const srv_PLACE_PARAM = /(city|place|location|town|address|locality|q)$/i;

function srv_bindParams(route, ctx) {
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
  for (const p of srv_params(route)) {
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
    else if (srv_LIMIT_PARAM.test(name) && p.type !== 'array') value = 3;
    else if (/^timezone$/i.test(name)) value = 'auto';
    else if (/^current$/i.test(name)) value = 'temperature_2m,wind_speed_10m';
    else if (/^daily$/i.test(name)) value = 'temperature_2m_max,temperature_2m_min,precipitation_probability_max';
    else if (/^forecast_days$/i.test(name)) value = 7;
    else if (/^(date|start_?date|end_?date|from|to|since|until)$/i.test(name) && /today|tomorrow|yesterday|this week|last week|\d{4}-\d{2}-\d{2}/i.test(goal)) value = null;
    else if (/^latitude$/i.test(name) && coords) value = coords.lat;
    else if (/^longitude$/i.test(name) && coords) value = coords.lon;
    else if (/^vs_?currenc(y|ies)$/i.test(name)) value = ents.currencies[0]?.toLowerCase() || 'usd';
    else if (srv_CURRENCY_PARAM.test(name) && ents.currencies.length) {
      const i = Math.min(currencySeen, ents.currencies.length - 1);
      value = (ents.currencies[i] || ents.currencies[0]).toUpperCase();
    }
    else if (/^ids$/i.test(name) && proper) value = proper.toLowerCase();
    else if (/^(names|symbols|slugs)$/i.test(name) && proper) value = /symbols/i.test(name) ? proper.toLowerCase() : proper;
    else if (srv_ID_PARAM.test(name) && proper) value = /ids?$/i.test(name) ? proper.toLowerCase() : null;
    else if (/lei$/i.test(name)) value = (goal.match(/\b[A-Z0-9]{18,20}\b/) || [])[0] || null;
    else if (/^symbol$/i.test(name)) value = (goal.match(/\b[A-Z]{2,5}\b/) || [])[0] || null;
    else if (bare.toLowerCase().includes('legalname')) value = proper || need;
    else if (srv_NAME_PARAM.test(name) || (p.in === 'path' && /title|name|id$/i.test(name))) {
      value = bare.toLowerCase() === 'name' && place ? place : (proper || subject || need);
    }
    else if (srv_PLACE_PARAM.test(name) && place) value = place;
    else if (/^title$/i.test(name)) value = proper || subject || need;

    if (value === undefined || value === null || value === '') {
      if (p.required) missing.push(name);
      continue;
    }
    if (srv_CURRENCY_PARAM.test(name) && ents.currencies.length) currencySeen += 1;
    slot[name] = coerce(value, p.type);
    used.add(name);
  }

  // Optional parameters that carry the thing the goal is about, so a route is asked a real question
  // rather than a broad one. Only filled from srv_entities the goal actually contains.
  const fillOptional = [
    [/^ids$/i, () => proper && proper.toLowerCase()],
    [/^names$/i, () => proper],
    [/^filter\[entity\.legalName\]$/i, () => proper],
    [/^(q|query|search)$/i, () => need],
    [/^filter\[fulltext\]$/i, () => (Object.keys(query).some(k => /^filter\[(?!fulltext)/i.test(k)) ? null : need)],
  ];
  for (const p of srv_params(route)) {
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

// Coordinates for a place name, by asking the srv_catalogue for a geocoding service.
async function srv_geocode(place, emit = () => {}) {
  const need = 'srv_geocode a place name to latitude and longitude';
  const found = await srv_findProviders(need);
  for (const provider of found.providers.slice(0, 3)) {
    const routes = await srv_findRoutes(need, provider.id);
    for (const route of routes.candidates.slice(0, 4)) {
      const { blocked, needsKey } = srv_callability(route);
      if (blocked || needsKey) continue;
      const ps = srv_params(route);
      if (!ps.some(p => p.required && /name|q|query|search|city/i.test(p.name))) continue;
      const bind = srv_bindParams(route, { need, goal: place, ents: { proper: [place], places: [place], currencies: [], numbers: [], quoted: [] } });
      if (bind.missing.length) continue;
      const call = await srv_callRoute(route.routeId, { query: { ...bind.query, [Object.keys(bind.query).find(k => /name|q|query|search|city/i.test(k)) || 'name']: place } });
      if (!call.ok) continue;
      const coords = srv_findCoords(call.body);
      if (coords) {
        emit({ type: 'hop', hop: { need: `coordinates for ${place}`, provider: provider.id, route_id: route.routeId, method: route.method, path: route.path, query: { name: place }, status: call.upstreamStatus, ms: call.ms, ok: true, empty: false, preview: srv_previewOf(call.body), evidence: srv_snippet(call.body), error: null, role: 'resolver' } });
        return { ...coords, provider: provider.id, route: route.routeId, place };
      }
    }
  }
  return null;
}

function srv_findCoords(body) {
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

function srv_previewOf(value) {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return { type: 'array', length: value.length, sample: JSON.stringify(value[0] ?? null).slice(0, 400) };
  if (typeof value === 'object') {
    const data = value.data ?? value.results ?? value.items ?? value.records ?? null;
    if (Array.isArray(data)) return { type: 'object', keys: Object.keys(value).slice(0, 10), dataLength: data.length, sample: JSON.stringify(data[0] ?? null).slice(0, 500) };
    return { type: 'object', keys: Object.keys(value).slice(0, 10), sample: JSON.stringify(value).slice(0, 500) };
  }
  return { type: typeof value, sample: String(value).slice(0, 300) };
}

const srv_META_KEYS = /^(generationtime_ms|utc_offset_seconds|timezone_abbreviation|latency_ms|interval|body_truncated|status|error_code|error_message)$/i;

// Did anything real come back? A response with only timing metadata is a miss, not a result.
function srv_hasContent(body) {
  let found = false;
  const walk = (v, key, depth) => {
    if (found || depth > 5 || v === null || v === undefined) return;
    if (Array.isArray(v)) { v.slice(0, 5).forEach(x => walk(x, key, depth + 1)); return; }
    if (typeof v === 'object') { for (const [k, x] of Object.entries(v)) walk(x, k, depth + 1); return; }
    if (srv_META_KEYS.test(key)) return;
    const text = String(v).trim();
    if (text.length > 0) found = true;
  };
  walk(body, '', 0);
  return found;
}

function srv_snippet(body, limit = 6000) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return text.length > limit ? text.slice(0, limit) + '...[truncated]' : text;
}

// ---------- composing ----------
const srv_STRONG = /(legal_?name|name|title|status|price|rate|amount|temperature|summary|description|lei|city|country|currency|symbol|market_cap|total|change|percent|value|max|min|date)/i;
const srv_DULL = /^(type|id|href|url|link|self|etag|revision|page|per_page|api_key|logo|image|thumbnail|generationtime_ms|utc_offset_seconds|interval|elevation|latitude|longitude|timezone_abbreviation|admin1_id|admin2_id|country_id|feature_code|timezone)$/i;

function srv_leaves(value, base = '', out = [], depth = 0) {
  if (out.length > 200 || depth > 8) return out;
  if (value === null || value === undefined) return out;
  if (Array.isArray(value)) { value.slice(0, 3).forEach((v, i) => srv_leaves(v, `${base}[${i}]`, out, depth + 1)); return out; }
  if (typeof value === 'object') { for (const [k, v] of Object.entries(value)) srv_leaves(v, base ? `${base}.${k}` : k, out, depth + 1); return out; }
  const key = base.split('.').pop().replace(/\[\d+\]/g, '');
  if (srv_DULL.test(key)) return out;
  if (/units?$/i.test(key) || /units/i.test(base)) return out;
  const text = String(value).trim();
  if (!text || text.length > 140 || /^https?:\/\//i.test(text)) return out;
  if (/^(%|°C|°F|mm|km\/h|m\/s|iso8601|seconds|usd|eur|inr)$/i.test(text)) return out;
  out.push({ path: base, key, value: text });
  return out;
}

const srv_WEIGHT = [
  [/^(legal_?name|name|title|status|rate|price|current_price|temperature_2m|description)$/i, 4],
  [/^(summary|abstract|max|min|temperature_2m_max|temperature_2m_min|market_cap|total_volume|change|percent|count|total)$/i, 2],
  [/^(date|lei|id|publishdate|creationdate|time)$/i, 1],
];

function srv_stripTags(text) {
  return String(text).replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim();
}

function srv_valueWeight(leaf) {
  for (const [re, w] of srv_WEIGHT) if (re.test(leaf.key)) return w;
  return 1.5;
}

function srv_compose(goal, hops) {
  const ok = hops.filter(h => h.ok && h.role !== 'resolver');
  const resolverHops = hops.filter(h => h.role === 'resolver');
  const answered = new Set(ok.map(h => h.need));
  const failed = hops.filter(h => !h.ok && !answered.has(h.need));

  if (!ok.length) {
    return {
      answer: `None of the srv_services this account can call answered that. ${failed.length} attempt${failed.length === 1 ? '' : 's'} failed; the trace shows each one and why it stopped.`,
      lines: [],
    };
  }

  const lines = [];
  for (const [i, h] of ok.entries()) {
    const cite = i + 1;
    const flat = srv_leaves(h.body || {}).map(l => ({ ...l, value: srv_stripTags(l.value) })).filter(l => l.value);
    const ranked = [...flat].sort((a, b) => srv_valueWeight(b) - srv_valueWeight(a));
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
  parts.push(resolverHops.length ? 'Here is what came back, after resolving the parameters the srv_services needed.' : 'Here is what came back.');
  for (const line of lines) parts.push(`${line.provider} (${line.route}) returned ${line.text} [${line.cite}].`);
  const unresolved = [...new Set(failed.map(f => f.need))];
  if (unresolved.length) parts.push(`Not answered: ${unresolved.map(n => `${n} (${(failed.find(f => f.need === n) || {}).error || 'no service returned data'})`).join('; ')}.`);

  return { answer: parts.join(' '), lines };
}

function ag_gate(answer, evidenceText) {
  const strip = s => s.replace(/\[\d+\]/g, ' ').replace(/\d{4}-\d{2}-\d{2}(?:T[\d:.]+)?/g, ' ').replace(/\d{1,2}:\d{2}(:\d{2})?/g, ' ');
  const allowed = new Set(strip(evidenceText).match(/-?\d+(?:[.,]\d+)?/g) || []);
  const numbers = strip(answer).match(/-?\d+(?:[.,]\d+)?/g) || [];
  const unsupported = numbers.filter(n => !allowed.has(n));
  return { ok: unsupported.length === 0, numbers, unsupported };
}


// ===== lib/run.mjs =====
// Orchestrator: srv_plan -> discover -> score -> bind -> call (with fallback) -> srv_compose -> check numbers.
// Every decision and every call is emitted as an event, so the page can show the run as it happens.

const srv_MAX_CAPABILITIES = 3;
const srv_MAX_PROVIDER_TRIES = 3;
const srv_USE_MODEL = Boolean(process.env.MODEL_ENDPOINT && process.env.MODEL_KEY);

// ---------- optional model path ----------
// Off unless MODEL_ENDPOINT and MODEL_KEY are set: the deterministic planner and composer are the
// default so a run never depends on a third-party model quota.
async function srv_modelPlan(goal) {
  const out = srv_jsonFrom(await srv_chat([
    { role: 'system', content: `Break the goal into at most ${srv_MAX_CAPABILITIES} capability needs an API srv_catalogue could satisfy. Do not name providers. Reply with JSON {"capabilities":[{"need":"..."}]}.` },
    { role: 'user', content: goal },
  ], { maxTokens: 400 }));
  return { goal_restated: goal, capabilities: (out.capabilities || []).slice(0, srv_MAX_CAPABILITIES) };
}

async function srv_modelCompose(goal, hops) {
  const evidence = hops.filter(h => h.ok).map((h, i) => `[${i + 1}] ${h.provider} ${h.route_id} ${JSON.stringify(h.query)}\n${h.evidence}`).join('\n').slice(0, 12000);
  const text = await srv_chat([
    { role: 'system', content: 'Answer using only the evidence. Cite with [n]. Every number must appear in the evidence. Three sentences at most. Plain first person.' },
    { role: 'user', content: `Goal: ${goal}\nEvidence:\n${evidence}` },
  ], { maxTokens: 400 });
  return text.trim();
}

// ---------- provider ranking ----------
function srv_providerScore(need, provider, auth) {
  const needTokens = srv_tokens(need);
  const text = `${provider.name} ${provider.category} ${provider.capability_description || ''}`;
  const textScore = overlap(needTokens, text);
  const counts = auth?.get(provider.id) || provider.route_auth_counts || {};
  const open = (counts.public || 0) > 0;
  const instant = (counts.instant || 0) > 0;
  const callable = open || instant;
  return { score: textScore + (open ? 0.9 : 0) + (instant ? 0.3 : 0) - (open ? 0 : 0.6), callable, open, textScore };
}

async function srv_runGoal(goal, emit = () => {}) {
  const started = Date.now();
  const trace = { goal, srv_plan: null, hops: [], answer: null, gate: null, mode: srv_USE_MODEL ? 'model' : 'deterministic' };

  emit({ type: 'stage', stage: 'srv_plan', message: 'splitting the goal into things that need looking up' });
  let thePlan;
  try {
    thePlan = srv_USE_MODEL ? await srv_modelPlan(goal) : srv_plan(goal);
  } catch (e) {
    thePlan = srv_plan(goal);
    emit({ type: 'notice', message: 'model planner failed, using the deterministic split: ' + e.message });
  }
  thePlan.capabilities = (thePlan.capabilities || []).slice(0, srv_MAX_CAPABILITIES);
  trace.plan = thePlan;
  emit({ type: 'srv_plan', srv_plan: thePlan });

  const auth = await srv_providerAuth();
  const goalEnts = srv_entities(goal);
  const merge = (base, extra) => ({
    proper: extra.proper.length ? extra.proper : base.proper,
    places: extra.places.length ? extra.places : base.places,
    currencies: extra.currencies.length ? extra.currencies : base.currencies,
    numbers: extra.numbers.length ? extra.numbers : base.numbers,
    quoted: extra.quoted.length ? extra.quoted : base.quoted,
    subject: extra.subject || base.subject,
  });

  for (const [ci, capability] of thePlan.capabilities.entries()) {
    const ents = merge(goalEnts, srv_entities(capability.need));
    emit({ type: 'stage', stage: 'discover', message: `searching the srv_catalogue for: ${capability.need}`, capability: ci + 1 });

    const found = await srv_findProviders(capability.need);
    if (!found.ok) {
      trace.hops.push({ need: capability.need, ok: false, error: `srv_catalogue search failed (HTTP ${found.status})`, provider: null });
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
      trace.hops.push({ need: capability.need, ok: false, error: 'no service in the srv_catalogue matches this need', provider: null });
      emit({ type: 'hop', hop: trace.hops.at(-1) });
      emit({ type: 'unresolved', need: capability.need });
      continue;
    }

    // Prefer srv_services this account can call; keep the gated ones as a last resort so the trace can show why.
    // Services that need no extra credential go first and, when there are any, are the only ones tried:
    // a run should not spend its budget collecting 401s from srv_services this account has not connected.
    const open = ranked.filter(r => r.open);
    const fallbackPool = ranked.filter(r => !r.open && r.callable).concat(ranked.filter(r => !r.callable));
    const pool = open.length ? open.slice(0, srv_MAX_PROVIDER_TRIES) : fallbackPool.slice(0, 5);
    let chosen = null;

    for (const { provider } of pool) {
      const routes = await srv_findRoutes(capability.need, provider.id);
      let gatedProvider = false;
      // The srv_catalogue's own search ranking is the prior: it is the semantic matcher, so a route it
      // puts first starts ahead. Our own signals then decide between near-equals.
      const scored = (routes.candidates || [])
        .map((route, index) => {
          const s = srv_scoreRoute(goal, capability.need, route, ents);
          const prior = Math.max(0, 4 - index) * 1.1;
          return { route, textScore: s.textScore, score: s.score + prior, why: [...s.why, `srv_catalogue rank ${index + 1}`] };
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
        const { blocked, needsKey } = srv_callability(route);
        if (blocked || needsKey) {
          emit({ type: 'fallback', need: capability.need, from: `${provider.id} ${route.routeId}`, why: blocked || 'needs an API key this account does not have' });
          continue;
        }

        // The search result carries only required parameters; the full schema has the optional ones
        // too, which is where the useful filters live (ids, search, filters).
        const schema = await srv_routeSchema(route.routeId);
        if (schema.json?.schema) route.schema = schema.json.schema;

        // A provider's own name is never the thing being asked about: drop it from the nouns we bind.
        const avoid = new Set(srv_tokens(`${provider.id} ${provider.name}`));
        const ctxEnts = { ...ents, proper: ents.proper.filter(p => !avoid.has(p.toLowerCase())) };
        let ctx = { need: capability.need, goal, ents: ctxEnts };
        let bind = srv_bindParams(route, ctx);
        const wantsCoords = bind.missing.some(m => /lat|lon/i.test(m));
        const place = ents.places[0];

        if (wantsCoords && place) {
          emit({ type: 'stage', stage: 'resolve', message: `${route.routeId} needs coordinates for ${place}, looking them up first` });
          const coords = await srv_geocode(place, ev => { trace.hops.push(ev.hop); emit(ev); });
          if (coords) {
            ctx = { ...ctx, ents: { ...ctxEnts, coords } };
            bind = srv_bindParams(route, ctx);
            bind.missing = bind.missing.filter(m => !/lat|lon/i.test(m));
          }
        }

        // The scoring note said what could not be filled; srv_once binding has run, only report what is true now.
        const why = candidate.why.filter(w => !(bind.missing.length === 0 && /^cannot fill /.test(w)));
        emit({
          type: 'route-choice',
          route: route.routeId,
          provider: provider.id,
          query: bind.query,
          pathParams: bind.pathParams,
          reason: why.join(' · '),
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
        const call = await srv_callRoute(route.routeId, args);
        const body = call.body;
        const upstreamOk = call.upstreamStatus >= 200 && call.upstreamStatus < 300;
        const empty = upstreamOk && (srv_isEmpty(body) || !srv_hasContent(body));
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
          preview: srv_previewOf(body),
          evidence: upstreamOk ? srv_snippet(body) : null,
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

  // ---------- srv_compose ----------
  emit({ type: 'stage', stage: 'srv_compose', message: 'writing one answer from what came back' });
  let composed = srv_compose(goal, trace.hops);
  let answer = composed.answer;
  if (srv_USE_MODEL) {
    try { answer = await srv_modelCompose(goal, trace.hops); } catch (e) { emit({ type: 'notice', message: 'model composer failed, using the deterministic answer: ' + e.message }); }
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

function srv_isEmpty(value) {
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


// ===== lib/accounting/data.mjs =====
// Simulated sample srv_books for one company, three financial years. Every figure here is generated
// deterministically so the same command always produces the same answer, and every screen that
// shows it is labelled "simulated". Nothing in this file touches a real TallyPrime install.

const srv_seed = 20270101;
function srv_rng() {
  let s = srv_seed;
  return () => {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    return s / 0x7fffffff;
  };
}

const srv_CLIENTS = [
  { name: 'Sunrise Textiles Pvt Ltd', gstin: '29AABCS1234C1Z5', creditDays: 30, state: 'Karnataka' },
  { name: 'Meridian Polymers LLP', gstin: '27AACFM5678D1Z2', creditDays: 45, state: 'Maharashtra' },
  { name: 'Kaveri Traders', gstin: '29AAFCK9012E1Z8', creditDays: 30, state: 'Karnataka' },
  { name: 'Northline Logistics', gstin: '07AAGCN3456F1Z1', creditDays: 30, state: 'Delhi' },
  { name: 'Bluepeak Systems', gstin: '29AABCB7890G1Z4', creditDays: 60, state: 'Karnataka' },
  { name: 'Deccan Hardware', gstin: '36AADCD2345H1Z9', creditDays: 30, state: 'Telangana' },
];

const srv_VENDORS = [
  { name: 'Shakti Steel & Alloys', gstin: '29AAGCS4567K1Z3', state: 'Karnataka' },
  { name: 'Peninsular Packaging', gstin: '32AAECP7890L1Z7', state: 'Kerala' },
  { name: 'Veda Chemicals', gstin: '24AAFCV1234M1Z6', state: 'Gujarat' },
  { name: 'Arun Transport Co', gstin: '29AAFCA5678N1Z4', state: 'Karnataka' },
];

const srv_EXPENSE_LEDGERS = [
  { ledger: 'Rent', group: 'Indirect Expenses', base: 85000, months: 12 },
  { ledger: 'Salaries', group: 'Indirect Expenses', base: 640000, months: 12 },
  { ledger: 'Power & Fuel', group: 'Direct Expenses', base: 42000, months: 12 },
  { ledger: 'Freight Outward', group: 'Direct Expenses', base: 68000, months: 12 },
  { ledger: 'Professional Fees', group: 'Indirect Expenses', base: 25000, months: 4 },
  { ledger: 'Bank Charges', group: 'Indirect Expenses', base: 3200, months: 12 },
  { ledger: 'Interest on Term Loan', group: 'Finance Costs', base: 48000, months: 12 },
];

const srv_pad = n => String(n).padStart(2, '0');
const srv_iso = (y, m, d) => `${y}-${srv_pad(m)}-${srv_pad(d)}`;
const srv_round = n => Math.round(n);

function srv_fyStart(fy) { return Number(fy.slice(0, 4)); }
// a plain posting never lands on a weekend: it moves back to the Friday before
function srv_weekdaySafe(dateStr) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  const srv_day = d.getUTCDay();
  if (srv_day === 6) d.setUTCDate(d.getUTCDate() - 1);
  if (srv_day === 0) d.setUTCDate(d.getUTCDate() - 2);
  return d.toISOString().slice(0, 10);
}
function accData_addDays(dateStr, days) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function srv_makeVouchers() {
  const rand = srv_rng();
  const vouchers = [];
  let seq = 1;
  const id = (prefix) => `${prefix}-${String(seq++).padStart(4, '0')}`;

  // three years of sales, purchases and expenses; the current year is part-year
  const years = [
    { fy: '2024-25', months: [4, 5, 6, 7, 8, 9, 10, 11, 12, 1, 2, 3], scale: 1.0 },
    { fy: '2025-26', months: [4, 5, 6, 7, 8, 9, 10, 11, 12, 1, 2, 3], scale: 1.18 },
    { fy: '2026-27', months: [4, 5, 6, 7, 8, 9, 10, 11, 12], scale: 1.31 },
  ];

  for (const year of years) {
    const startYear = srv_fyStart(year.fy);
    for (const month of year.months) {
      const calendarYear = month >= 4 ? startYear : startYear + 1;

      for (const client of srv_CLIENTS) {
        const invoices = 1 + Math.floor(rand() * 2);
        for (let i = 0; i < invoices; i++) {
          const srv_day = 3 + Math.floor(rand() * 24);
          const date = srv_iso(calendarYear, month, srv_day);
          const amount = srv_round((45000 + rand() * 260000) * year.scale);
          const interState = client.state !== 'Karnataka';
          const taxRate = 0.18;
          const taxable = amount;
          const tax = srv_round(taxable * taxRate);
          const total = taxable + tax;
          vouchers.push({
            id: id('SI'), type: 'sales', date, party: client.name, partyGstin: client.gstin,
            ledger: interState ? 'Sales - Inter State' : 'Sales - Domestic',
            taxable, tax, total, dueDate: accData_addDays(date, client.creditDays),
            taxSplit: interState ? { igst: tax, cgst: 0, sgst: 0 } : { igst: 0, cgst: tax / 2, sgst: tax / 2 },
            fy: year.fy, source: 'simulated',
          });
        }
      }

      for (const vendor of srv_VENDORS) {
        if (rand() > 0.55) continue;
        const srv_day = 4 + Math.floor(rand() * 22);
        const date = srv_iso(calendarYear, month, srv_day);
        const taxable = srv_round((28000 + rand() * 190000) * year.scale);
        const tax = srv_round(taxable * 0.18);
        vouchers.push({
          id: id('PI'), type: 'purchase', date, party: vendor.name, partyGstin: vendor.gstin,
          ledger: 'Purchases - Raw Material', taxable, tax, total: taxable + tax,
          fy: year.fy, source: 'simulated',
        });
      }

      for (const e of srv_EXPENSE_LEDGERS) {
        if (e.months < 12 && month > 3) continue;
        let amount = srv_round(e.base * (0.92 + rand() * 0.16) * (month === 3 && e.ledger === 'Salaries' ? 1.09 : 1));
        // ordinary postings stay clear of the anomaly rules, so a truth label means what it says:
        // no srv_round fifty-thousands, and nothing in the 95,000-99,999 band under the approval line
        if (amount % 50000 === 0) amount += 137;
        if (amount >= 95000 && amount < 100000) amount += 2600;
        vouchers.push({
          id: id('EV'), type: 'expense', date: srv_weekdaySafe(srv_iso(calendarYear, month, 28)), party: null,
          ledger: e.ledger, group: e.group, taxable: amount, tax: 0, total: amount,
          fy: year.fy, source: 'simulated',
        });
      }
    }
  }

  // receipts against the older sales invoices, allocated oldest first per client
  for (const client of srv_CLIENTS) {
    const invoices = vouchers.filter(v => v.type === 'sales' && v.party === client.name)
      .sort((a, b) => a.date.localeCompare(b.date));
    let budget = 1;
    for (const inv of invoices) {
      const age = (Date.parse('2027-01-01') - Date.parse(inv.date)) / 86400000;
      const payRatio = age > 210 ? 1 : age > 120 ? 0.82 : age > 60 ? 0.45 : age > 30 ? 0.18 : 0;
      const received = srv_round(inv.total * Math.min(1, payRatio * (0.75 + budget * 0.35)));
      inv.received = received;
      inv.outstanding = inv.total - received;
      if (received > 0) {
        vouchers.push({
          id: id('RC'), type: 'receipt', date: accData_addDays(inv.date, Math.min(200, Math.round(age * 0.7) || 12)),
          party: client.name, ledger: 'Bank - Current', taxable: received, tax: 0, total: received,
          against: inv.id, fy: inv.fy, source: 'simulated',
        });
      }
    }
  }

  // three deliberate duplicate pairs in the current year: same client, same amount, two days apart
  const currentYearSales = vouchers.filter(v => v.type === 'sales' && v.fy === '2026-27');
  const dupSources = [currentYearSales[4], currentYearSales[11], currentYearSales[19]].filter(Boolean);
  dupSources.forEach((v, i) => {
    const copy = { ...v, id: id('SI'), date: accData_addDays(v.date, 2), duplicateOf: v.id, source: 'simulated', taxSplit: { ...v.taxSplit } };
    copy.received = 0;
    copy.outstanding = copy.total;
    vouchers.push(copy);
  });

  // A labelled set of unusual srv_entries in the current year. Each one carries the rule it breaks, so
  // the anomaly model can be trained and tested against a known answer instead of against itself.
  const ANOMALIES = [
    // srv_round sums at or above 100,000
    ['round_sum', srv_iso(2026, 5, 17), 'Professional Fees', 'Indirect Expenses', 450000, null],
    ['round_sum', srv_iso(2026, 7, 14), 'Repairs & Maintenance', 'Indirect Expenses', 250000, null],
    ['round_sum', srv_iso(2026, 9, 8), 'Freight Outward', 'Direct Expenses', 300000, null],
    ['round_sum', srv_iso(2026, 10, 6), 'Power & Fuel', 'Direct Expenses', 150000, null],
    ['round_sum', srv_iso(2026, 12, 2), 'Professional Fees', 'Indirect Expenses', 500000, null],
    // posted on a weekend
    ['weekend', srv_iso(2026, 6, 6), 'Bank Charges', 'Indirect Expenses', 24800, null],
    ['weekend', srv_iso(2026, 8, 15), 'Repairs & Maintenance', 'Indirect Expenses', 38500, null],
    ['weekend', srv_iso(2026, 11, 22), 'Freight Outward', 'Direct Expenses', 52300, null],
    ['weekend', srv_iso(2026, 4, 4), 'Power & Fuel', 'Direct Expenses', 41800, null],
    // far above what the ledger normally carries
    ['far_above_median', srv_iso(2026, 6, 19), 'Rent', 'Indirect Expenses', 340000, null],
    ['far_above_median', srv_iso(2026, 10, 21), 'Bank Charges', 'Indirect Expenses', 42000, null],
    ['far_above_median', srv_iso(2026, 12, 9), 'Interest on Term Loan', 'Finance Costs', 260000, null],
    // just under a 100,000 approval line
    ['just_under', srv_iso(2026, 5, 12), 'Professional Fees', 'Indirect Expenses', 99500, null],
    ['just_under', srv_iso(2026, 8, 11), 'Repairs & Maintenance', 'Indirect Expenses', 99000, null],
    ['just_under', srv_iso(2026, 11, 5), 'Freight Outward', 'Direct Expenses', 98500, null],
    ['just_under', srv_iso(2026, 12, 16), 'Power & Fuel', 'Direct Expenses', 99900, null],
    // a party that never otherwise appears against that ledger
    ['rare_pairing', srv_iso(2026, 7, 23), 'Rent', 'Indirect Expenses', 88000, 'Veda Chemicals'],
    ['rare_pairing', srv_iso(2026, 9, 17), 'Salaries', 'Indirect Expenses', 712000, 'Arun Transport Co'],
    ['rare_pairing', srv_iso(2026, 10, 28), 'Bank Charges', 'Indirect Expenses', 8600, 'Peninsular Packaging'],
    ['rare_pairing', srv_iso(2026, 11, 13), 'Interest on Term Loan', 'Finance Costs', 61000, 'Shakti Steel & Alloys'],
    // the same amount to the same party twice inside a week
    ['repeat_amount', srv_iso(2026, 6, 10), 'Repairs & Maintenance', 'Indirect Expenses', 74500, 'Arun Transport Co'],
    ['repeat_amount', srv_iso(2026, 6, 12), 'Repairs & Maintenance', 'Indirect Expenses', 74500, 'Arun Transport Co'],
    ['repeat_amount', srv_iso(2026, 9, 22), 'Professional Fees', 'Indirect Expenses', 64000, 'Peninsular Packaging'],
    ['repeat_amount', srv_iso(2026, 9, 25), 'Professional Fees', 'Indirect Expenses', 64000, 'Peninsular Packaging'],
    // a credit note sitting inside an expense ledger
    ['credit_in_expense', srv_iso(2026, 8, 27), 'Power & Fuel', 'Direct Expenses', -38600, null],
    ['credit_in_expense', srv_iso(2026, 12, 21), 'Freight Outward', 'Direct Expenses', -27400, null],
    // posted on a srv_day the ledger never uses
    ['odd_posting_day', srv_iso(2026, 5, 2), 'Salaries', 'Indirect Expenses', 651000, null],
    ['odd_posting_day', srv_iso(2026, 10, 3), 'Rent', 'Indirect Expenses', 84300, null],
  ];
  for (const [kind, date, ledger, group, amount, party] of ANOMALIES) {
    vouchers.push({
      id: id('EV'), type: 'expense', date, party, ledger, group,
      taxable: amount, tax: 0, total: amount, fy: '2026-27', source: 'simulated', anomaly: kind,
    });
  }

  return vouchers.sort((a, b) => a.date.localeCompare(b.date));
}

// GSTR-2B style purchase records: most match the srv_books, a few do not.
function srv_makeGstRecords(vouchers) {
  const purchases = vouchers.filter(v => v.type === 'purchase');
  const records = purchases.map((v, i) => {
    const variant = i % 17;
    if (variant === 3) return { invoiceId: v.id, gstin: v.partyGstin, invoiceNo: v.id, taxable: v.taxable, tax: srv_round(v.tax * 0.72), status: 'tax_mismatch', source: 'simulated' };
    if (variant === 8) return { invoiceId: v.id, gstin: v.partyGstin, invoiceNo: v.id, taxable: v.taxable, tax: v.tax, status: 'matched', source: 'simulated' };
    if (variant === 11) return null; // missing from 2B
    return { invoiceId: v.id, gstin: v.partyGstin, invoiceNo: v.id, taxable: v.taxable, tax: v.tax, status: 'matched', source: 'simulated' };
  }).filter(Boolean);

  // two records in 2B that never reached the srv_books
  records.push(
    { invoiceId: null, gstin: '24AAFCV1234M1Z6', invoiceNo: 'VC/26-27/0891', taxable: 142000, tax: 25560, status: 'not_in_books', source: 'simulated' },
    { invoiceId: null, gstin: '29AAGCS4567K1Z3', invoiceNo: 'SS/26-27/1204', taxable: 96500, tax: 17370, status: 'not_in_books', source: 'simulated' },
  );
  return records;
}

let srv_cache = null;
function srv_books() {
  if (srv_cache) return srv_cache;
  const vouchers = srv_makeVouchers();
  srv_cache = {
    company: { name: 'Asteria Components Pvt Ltd', gstin: '29AABCA1122B1Z3', state: 'Karnataka', fy: '2026-27' },
    clients: srv_CLIENTS,
    vendors: srv_VENDORS,
    expenseLedgers: srv_EXPENSE_LEDGERS,
    vouchers,
    gstRecords: srv_makeGstRecords(vouchers),
    meta: {
      source: 'simulated',
      label: 'Simulated sample srv_books',
      note: 'Generated deterministically for this demo. Not a live TallyPrime connection and not real client data.',
      asOf: '2027-01-01',
    },
  };
  return srv_cache;
}


// ===== lib/accounting/tally.mjs =====
// TallyPrime connector. Written against Tally's documented integration interface:
//   - HTTP/XML gateway: TallyPrime listens on port 9000 and answers POSTed XML envelopes.
//   - ODBC: TallyPrime exposes a 32-bit ODBC driver (TallyODBC) for SQL-style reads.
// Both are real interfaces; this module talks to the XML gateway and documents the ODBC path.
// Nothing here pretends a gateway exists: srv_probe() reports what it actually found.

const srv_HOST = process.env.TALLY_HOST || '127.0.0.1';
const accTally_PORT = Number(process.env.TALLY_PORT || 9000);
const srv_TIMEOUT_MS = Number(process.env.TALLY_TIMEOUT_MS || 1500);

const srv_endpoint = `http://${srv_HOST}:${accTally_PORT}`;

// The srv_envelope TallyPrime expects. TDL collection srv_requests are sent as one XML document.
function srv_envelope(reportName, { from = '20260401', to = '20270101', extra = '' } = {}) {
  return `<ENVELOPE>
  <HEADER>
    <TALLYREQUEST>Export Data</TALLYREQUEST>
  </HEADER>
  <BODY>
    <EXPORTDATA>
      <REQUESTDESC>
        <REPORTNAME>${reportName}</REPORTNAME>
        <STATICVARIABLES>
          <SVFROMDATE TYPE="Date">${from}</SVFROMDATE>
          <SVTODATE TYPE="Date">${to}</SVTODATE>
          <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
          ${extra}
        </STATICVARIABLES>
      </REQUESTDESC>
    </EXPORTDATA>
  </BODY>
</ENVELOPE>`;
}

async function accTally_send(xml) {
  const started = Date.now();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), srv_TIMEOUT_MS);
  try {
    const res = await fetch(srv_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'text/xml; charset=utf-8' },
      body: xml,
      signal: ctrl.signal,
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, ms: Date.now() - started, text };
  } catch (e) {
    const cause = e.cause?.code || e.code;
    const why = e.name === 'AbortError'
      ? `no response within ${srv_TIMEOUT_MS} ms`
      : cause === 'ECONNREFUSED' ? `connection refused at ${srv_endpoint}`
      : e.message;
    return { ok: false, status: 0, ms: Date.now() - started, error: why };
  } finally {
    clearTimeout(timer);
  }
}

// What the UI shows on every screen. Cached briefly so a page load does not hammer the port.
let srv_probeCache = { at: 0, value: null };
async function srv_probe({ force = false } = {}) {
  if (!force && srv_probeCache.value && Date.now() - srv_probeCache.at < 15000) return srv_probeCache.value;
  const r = await accTally_send(srv_envelope('List of Companies'));
  const connected = Boolean(r.ok && /<ENVELOPE|<COMPANY|<DATA/i.test(r.text || ''));
  const value = {
    platform: 'TallyPrime',
    interface: 'HTTP/XML gateway',
    srv_endpoint,
    odbc: 'TallyODBC (32-bit) — documented alternative, see docs/TALLY.md',
    connected,
    state: connected ? 'connected' : 'not_connected',
    detail: connected
      ? `Gateway answered in ${r.ms} ms`
      : r.error || `No TallyPrime gateway answered at ${srv_endpoint} (HTTP ${r.status || 'n/a'})`,
    checkedAt: new Date().toISOString(),
    latencyMs: r.ms,
  };
  srv_probeCache = { at: Date.now(), value };
  return value;
}

// Minimal Tally XML reader: pull the tags we ask for out of the response.
function srv_pick(text, tag) {
  const out = [];
  const re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'gi');
  let m;
  while ((m = re.exec(text || ''))) out.push(m[1].trim());
  return out;
}

function srv_attr(text, tag, name) {
  const re = new RegExp(`<${tag}[^>]*\\b${name}="([^"]*)"`, 'i');
  const m = re.exec(text || '');
  return m ? m[1] : null;
}

const srv_requests = {
  ledgers: (range) => srv_envelope('List of Ledgers', range),
  vouchers: (range) => srv_envelope('List of Vouchers', range),
  outstandingReceivables: (range) => srv_envelope('Outstanding Receivables', range),
  outstandingPayables: (range) => srv_envelope('Outstanding Payables', range),
  trialBalance: (range) => srv_envelope('Trial Balance', range),
  profitAndLoss: (range) => srv_envelope('Profit & Loss A/c', range),
  balanceSheet: (range) => srv_envelope('Balance Sheet', range),
  gstSummary: (range) => srv_envelope('GST Summary', range),
};

// ---------------------------------------------------------------------------------------------
// Reading vouchers. The gateway answers a collection export with one <VOUCHER> per voucher, each
// carrying its ledger srv_entries and, when bill-wise details are kept, its bill allocations.
// ---------------------------------------------------------------------------------------------

// A collection export asks Tally for a named collection of vouchers and the fields we need.
function srv_voucherEnvelope({ from = '20260401', to = '20270101' } = {}) {
  return `<ENVELOPE>
  <HEADER>
    <TALLYREQUEST>Export Data</TALLYREQUEST>
    <TYPE>Collection</TYPE>
    <ID>SwitchboardVouchers</ID>
  </HEADER>
  <BODY>
    <DESC>
      <STATICVARIABLES>
        <SVFROMDATE TYPE="Date">${from}</SVFROMDATE>
        <SVTODATE TYPE="Date">${to}</SVTODATE>
        <SVEXPORTFORMAT>$$SysName:XML</SVEXPORTFORMAT>
      </STATICVARIABLES>
      <TDL>
        <TDLMESSAGE>
          <COLLECTION NAME="SwitchboardVouchers" ISMODIFY="No">
            <TYPE>Voucher</TYPE>
            <FETCH>Date,VoucherTypeName,VoucherNumber,PartyLedgerName,Amount,Narration,
                   AllLedgerEntries.LedgerName,AllLedgerEntries.Amount,
                   BillAllocations.Name,BillAllocations.BillType,BillAllocations.Amount,
                   BillAllocations.BillCreditPeriod</FETCH>
          </COLLECTION>
        </TDLMESSAGE>
      </TDL>
    </DESC>
  </BODY>
</ENVELOPE>`;
}

const srv_VOUCHER_TYPE = {
  sales: 'sales', 'sales voucher': 'sales', purchase: 'purchase', 'purchase voucher': 'purchase',
  receipt: 'receipt', payment: 'payment', journal: 'journal', contra: 'contra',
  'credit note': 'creditNote', 'debit note': 'debitNote',
  expense: 'expense', 'expenses': 'expense',
};

const srv_tidy = s => String(s || '').replace(/\s+/g, ' ').trim();
const srv_unescapeXml = s => String(s || '')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const accTally_num = v => {
  const n = Number(String(v ?? '').replace(/[^0-9.\-]/g, ''));
  return Number.isFinite(n) ? n : 0;
};
const srv_isoDate = (v) => {
  const s = String(v || '').trim();
  let m = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/.exec(s);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return null;
};
const accTally_addDays = (dateStr, days) => {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
const accTally_fyOf = (date) => {
  const y = Number(date.slice(0, 4)), m = Number(date.slice(5, 7));
  const start = m >= 4 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
};

// Split a voucher block into its ledger srv_entries and bill allocations.
function srv_entries(block) {
  const out = [];
  const re = /<ALLLEDGERENTRIES\.LIST>([\s\S]*?)<\/ALLLEDGERENTRIES\.LIST>/gi;
  let m;
  while ((m = re.exec(block))) {
    const b = m[1];
    out.push({
      ledger: srv_unescapeXml(srv_tidy(srv_pick(b, 'LEDGERNAME')[0] || '')),
      amount: accTally_num(srv_pick(b, 'AMOUNT')[0]),
      negative: /yes/i.test(srv_pick(b, 'ISDEEMEDPOSITIVE')[0] || ''),
    });
  }
  return out;
}
function srv_bills(block) {
  const out = [];
  const re = /<BILLALLOCATIONS\.LIST>([\s\S]*?)<\/BILLALLOCATIONS\.LIST>/gi;
  let m;
  while ((m = re.exec(block))) {
    const b = m[1];
    out.push({
      name: srv_unescapeXml(srv_tidy(srv_pick(b, 'NAME')[0] || '')),
      type: srv_unescapeXml(srv_tidy(srv_pick(b, 'BILLTYPE')[0] || '')),
      amount: accTally_num(srv_pick(b, 'AMOUNT')[0]),
      creditDays: accTally_num(srv_pick(b, 'BILLCREDITPERIOD')[0]) || null,
    });
  }
  return out;
}

const srv_GST_LEDGER = /(cgst|sgst|igst|output gst|input gst|gst)/i;

// The ledger master says which group each ledger sits under, which is how a journal or payment
// voucher is recognised as an expense posting rather than an adjustment.
const srv_EXPENSE_GROUP = /expense|expenses|cost of|purchase|finance cost/i;
function srv_parseLedgers(xml) {
  const groups = new Map();
  const re = /<LEDGER\b[^>]*>([\s\S]*?)<\/LEDGER>/gi;
  let m;
  while ((m = re.exec(xml || ''))) {
    // the ledger name is an attribute on the element in Tally's export, and a child tag in others
    const name = srv_unescapeXml(srv_tidy(srv_attr(m[0], 'LEDGER', 'NAME') || srv_pick(m[1], 'NAME')[0] || ''));
    const parent = srv_unescapeXml(srv_tidy(srv_pick(m[1], 'PARENT')[0] || srv_attr(m[1], 'PARENT', 'NAME') || ''));
    if (name) groups.set(name.toLowerCase(), parent);
  }
  return groups;
}
const srv_isExpenseLedger = (name, groups) => {
  if (!name) return false;
  const parent = groups.get(String(name).toLowerCase());
  return parent ? srv_EXPENSE_GROUP.test(parent) : false;
};

// Parse the gateway's voucher XML into the flat voucher rows the operations read.
// Anything the file does not carry is recorded in `warnings` rather than guessed.
function srv_parseVouchers(xml, { ledgerGroups = new Map() } = {}) {
  const vouchers = [];
  const warnings = [];
  const blocks = [];
  const re = /<VOUCHER\b[^>]*>([\s\S]*?)<\/VOUCHER>/gi;
  let m;
  while ((m = re.exec(xml || ''))) blocks.push(m[1]);
  if (!blocks.length) {
    // some exports wrap rows in <DATA><TALLYMESSAGE> without the VOUCHER tag; try the inner rows
    const inner = /<TALLYMESSAGE\b[^>]*>([\s\S]*?)<\/TALLYMESSAGE>/gi;
    while ((m = inner.exec(xml || ''))) {
      const chunk = m[1];
      const inner2 = /<VOUCHER\b[^>]*>([\s\S]*?)<\/VOUCHER>/gi;
      let k;
      while ((k = inner2.exec(chunk))) blocks.push(k[1]);
    }
  }
  if (!blocks.length) warnings.push('no <VOUCHER> elements in the response');

  let missingDueDates = 0;
  for (const block of blocks) {
    const date = srv_isoDate(srv_pick(block, 'DATE')[0]);
    const rawType = srv_unescapeXml(srv_tidy(srv_pick(block, 'VOUCHERTYPENAME')[0] || ''));
    const type = srv_VOUCHER_TYPE[rawType.toLowerCase()] || null;
    if (!date) { warnings.push(`voucher skipped: unreadable date "${srv_pick(block, 'DATE')[0] || ''}"`); continue; }
    if (!type) { warnings.push(`voucher type "${rawType}" is not one of the eight workflows this build reads`); continue; }
    const party = srv_unescapeXml(srv_tidy(srv_pick(block, 'PARTYLEDGERNAME')[0] || '')) || null;
    const amount = Math.abs(accTally_num(srv_pick(block, 'AMOUNT')[0]));
    const led = srv_entries(block);
    const tax = led.filter(e => srv_GST_LEDGER.test(e.ledger)).reduce((a, e) => a + Math.abs(e.amount), 0);
    const nonTax = led.filter(e => !srv_GST_LEDGER.test(e.ledger));
    const ledger = (nonTax.find(e => e.ledger && e.ledger !== party) || nonTax[0] || {}).ledger || null;
    const total = amount || nonTax.reduce((a, e) => a + Math.abs(e.amount), 0);
    const billList = srv_bills(block);
    const creditDays = billList.find(b => b.creditDays)?.creditDays || null;
    let dueDate = null;
    if (creditDays) dueDate = accTally_addDays(date, creditDays);
    else { dueDate = accTally_addDays(date, 30); missingDueDates++; }
    // A journal, payment or contra that debits an expense ledger is an expense posting; the type
    // stays visible on the row so nothing is lost by the reclassification.
    const postedAs = type;
    const kind = (type === 'journal' || type === 'payment' || type === 'contra') && srv_isExpenseLedger(ledger, ledgerGroups)
      ? 'expense' : type;
    vouchers.push({
      id: srv_unescapeXml(srv_tidy(srv_pick(block, 'VOUCHERNUMBER')[0] || '')) || `T-${vouchers.length + 1}`,
      type: kind, postedAs, date, party,
      partyGstin: null,
      ledger,
      taxable: Math.max(0, total - tax),
      tax,
      total,
      dueDate,
      dueDateBasis: creditDays ? 'bill credit period in Tally' : 'assumed 30 days: Tally carries no due date for this voucher',
      fy: accTally_fyOf(date),
      source: 'tally',
      narration: srv_unescapeXml(srv_tidy(srv_pick(block, 'NARRATION')[0] || '')) || null,
      srv_bills: billList,
    });
  }
  if (missingDueDates) warnings.push(`${missingDueDates} voucher(s) carry no due date in Tally; 30 days assumed and labelled on each row`);

  // Receipts that name the invoice they settle reduce that invoice's outstanding balance.
  const settled = new Map();
  for (const v of vouchers) {
    if (v.type !== 'receipt') continue;
    for (const b of v.bills) {
      if (!b.name) continue;
      settled.set(b.name.toLowerCase(), (settled.get(b.name.toLowerCase()) || 0) + Math.abs(b.amount));
    }
  }
  for (const v of vouchers) {
    if (v.type !== 'sales') continue;
    const paid = settled.get(v.id.toLowerCase()) || 0;
    const own = v.bills.length ? Math.abs(v.bills.reduce((a, b) => a + b.amount, 0)) : v.total;
    v.outstanding = Math.max(0, Math.round((v.bills.length ? own : v.total) - paid));
  }
  return { vouchers, warnings };
}

// The srv_books object the operations expect, assembled from parsed vouchers.
function srv_toBooks(vouchers, { company = null, warnings = [] } = {}) {
  const clients = [...new Set(vouchers.filter(v => v.type === 'sales' && v.party).map(v => v.party))]
    .map(name => ({ name, gstin: null, creditDays: null, state: null }));
  const vendors = [...new Set(vouchers.filter(v => v.type === 'purchase' && v.party).map(v => v.party))]
    .map(name => ({ name, gstin: null, state: null }));
  const expenseLedgers = [...new Set(vouchers.filter(v => v.type === 'expense' && v.ledger).map(v => v.ledger))]
    .map(ledger => ({ ledger, group: null, base: null, months: null }));
  const gstRecords = vouchers
    .filter(v => v.type === 'purchase')
    .map(v => ({ invoiceNo: v.id, gstin: v.partyGstin, taxable: v.taxable, tax: v.tax, invoiceId: v.id, invoiceDate: v.date }));
  const dates = vouchers.map(v => v.date).sort();
  return {
    company: company || { name: null, gstin: null, state: null, fy: dates.length ? accTally_fyOf(dates[dates.length - 1]) : null },
    clients, vendors, expenseLedgers, vouchers, gstRecords,
    meta: {
      source: 'tally',
      label: 'TallyPrime',
      note: warnings.length ? warnings.join('; ') : 'Read from the TallyPrime gateway.',
      asOf: dates.length ? dates[dates.length - 1] : null,
    },
  };
}

// Read the srv_books over the gateway. Returns ok:false with a reason instead of falling back silently;
// the caller decides what to show.
async function srv_readBooks({ from = '20260401', to = '20270101' } = {}) {
  const p = await srv_probe();
  if (!p.connected) return { ok: false, detail: p.detail, srv_probe: p };
  const r = await accTally_send(srv_voucherEnvelope({ from, to }));
  if (!r.ok) return { ok: false, detail: r.error || `gateway answered HTTP ${r.status}`, srv_probe: p, ms: r.ms };
  const ledgerResponse = await accTally_send(srv_envelope('List of Ledgers', { from, to }));
  const ledgerGroups = ledgerResponse.ok ? srv_parseLedgers(ledgerResponse.text) : new Map();
  const parsed = srv_parseVouchers(r.text, { ledgerGroups });
  if (!parsed.vouchers.length) {
    return { ok: false, detail: `gateway answered but no readable vouchers came back (${parsed.warnings[0] || 'empty response'})`, srv_probe: p, ms: r.ms, warnings: parsed.warnings };
  }
  const company = srv_unescapeXml(srv_tidy(srv_pick(r.text, 'COMPANYNAME')[0] || '')) || null;
  return {
    ok: true, ms: r.ms, srv_probe: p,
    srv_books: srv_toBooks(parsed.vouchers, { company: company ? { name: company, gstin: null, state: null, fy: null } : null, warnings: parsed.warnings }),
    warnings: parsed.warnings,
    detail: `${parsed.vouchers.length} vouchers read over the gateway in ${r.ms} ms`,
  };
}


// ===== lib/accounting/operations.mjs =====
// Read-only accounting operations. Each one is a single call with explicit arguments, and returns
// rows plus a labelled source, so the timeline can show exactly what was asked and what came back.

const accOps_inr = n => new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format(Math.round(n));

// A GSTR-2B file the user imported with import-gstr2b.mjs, if there is one. Absent means the
// built-in sample extract is used, and the source label says so.
async function srv_loadImported2b() {
  try {
    const { readFile } = await import('node:fs/promises');
    const raw = JSON.parse(await readFile(new URL('../../data/gstr2b.json', import.meta.url), 'utf8'));
    return Array.isArray(raw.records) && raw.records.length ? raw : null;
  } catch {
    return null;
  }
}
const srv_day = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);
const accOps_fyOf = (date) => {
  const y = Number(date.slice(0, 4)), m = Number(date.slice(5, 7));
  const start = m >= 4 ? y : y - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
};
const srv_inRange = (v, from, to) => v.date >= from && v.date <= to;

const srv_OPS = {
  receivables: {
    title: 'Outstanding receivables',
    args: { asOf: '2027-01-01' },
    async run({ srv_books, tally }) {
      const rows = srv_books.vouchers
        .filter(v => v.type === 'sales' && (v.outstanding || 0) > 0)
        .map(v => ({
          invoice: v.id, client: v.party, date: v.date, dueDate: v.dueDate,
          total: v.total, outstanding: v.outstanding, overdueDays: Math.max(0, srv_day(v.dueDate, '2027-01-01')),
        }))
        .sort((a, b) => b.overdueDays - a.overdueDays);
      const overdue = rows.filter(r => r.overdueDays > 0);
      return {
        rows: overdue.slice(0, 40),
        totals: {
          invoices: rows.length, overdueInvoices: overdue.length,
          outstanding: rows.reduce((a, r) => a + r.outstanding, 0),
          overdue: overdue.reduce((a, r) => a + r.outstanding, 0),
          clients: new Set(rows.map(r => r.client)).size,
          oldestDays: overdue.length ? overdue[0].overdueDays : 0,
        },
      };
    },
  },

  payables: {
    title: 'Outstanding payables',
    args: { asOf: '2027-01-01' },
    async run({ srv_books }) {
      const rows = srv_books.vouchers.filter(v => v.type === 'purchase').map(v => ({
        invoice: v.id, vendor: v.party, date: v.date, total: v.total,
        daysOld: srv_day(v.date, '2027-01-01'),
      })).sort((a, b) => b.daysOld - a.daysOld);
      return { rows: rows.slice(0, 30), totals: { invoices: rows.length, payable: rows.reduce((a, r) => a + r.total, 0) } };
    },
  },

  gstReconciliation: {
    title: 'GST reconciliation against GSTR-2B',
    args: { fy: '2026-27' },
    async run({ srv_books, fy }) {
      const purchases = srv_books.vouchers.filter(v => v.type === 'purchase' && v.fy === fy);
      const imported = await srv_loadImported2b();
      const portal = imported
        ? imported.records.filter(r => !r.invoiceDate || accOps_fyOf(r.invoiceDate) === fy)
        : srv_books.gstRecords
            .filter(r => !r.invoiceId || purchases.some(p => p.id === r.invoiceId))
            .map(r => ({ invoiceNo: r.invoiceNo, gstin: r.gstin, taxable: r.taxable, tax: r.tax, invoiceDate: null }));
      const source = imported
        ? { source: 'import', label: `Imported GSTR-2B${imported.meta?.period ? ` · ${imported.meta.period}` : ''}`, detail: `${imported.sourceFile} · ${imported.records.length} invoices` }
        : { source: 'simulated', label: 'Simulated GSTR-2B extract' };

      const byKey = new Map(purchases.map(p => [srv_matchKey(p.id), p]));
      const seen = new Set();
      const rows = [];
      let matched = 0;
      for (const r of portal) {
        const p = byKey.get(srv_matchKey(r.invoiceNo));
        if (!p) { rows.push({ kind: 'in 2B, not in srv_books', invoice: r.invoiceNo, gstin: r.gstin, booksTax: null, gstPortalTax: r.tax }); continue; }
        seen.add(p.id);
        if (Math.abs((p.tax || 0) - r.tax) <= 1) { matched++; continue; }
        rows.push({ kind: 'tax mismatch', invoice: p.id, gstin: r.gstin || p.partyGstin, booksTax: p.tax, gstPortalTax: r.tax });
      }
      const missingRows = purchases.filter(p => !seen.has(p.id)).map(p => ({ kind: 'in srv_books, not in 2B', invoice: p.id, gstin: p.partyGstin, booksTax: p.tax, gstPortalTax: null }));
      const notInBooks = rows.filter(r => r.kind === 'in 2B, not in srv_books');
      const mismatched = rows.filter(r => r.kind === 'tax mismatch');
      const allRows = [...mismatched, ...missingRows, ...notInBooks];
      return {
        source,
        rows: allRows,
        totals: {
          purchases: purchases.length, matched, mismatched: mismatched.length,
          attention: allRows.length,
          missingInPortal: missingRows.length, missingInBooks: notInBooks.length,
          taxDifference: mismatched.reduce((a, r) => a + Math.abs((r.booksTax ?? 0) - (r.gstPortalTax ?? 0)), 0),
          portalSource: source.label,
        },
      };
    },
  },

  duplicates: {
    title: 'Duplicate vouchers',
    args: { fy: '2026-27', windowDays: 3 },
    async run({ srv_books, fy }) {
      const sales = srv_books.vouchers.filter(v => v.type === 'sales' && v.fy === fy);
      const groups = [];
      for (const v of sales) {
        const twin = sales.find(o => o.id !== v.id && o.party === v.party && Math.abs(o.total - v.total) < 1 && Math.abs(srv_day(v.date, o.date)) <= 3);
        if (!twin) continue;
        const key = [v.id, twin.id].sort().join('|');
        if (groups.some(g => g.key === key)) continue;
        groups.push({ key, party: v.party, amount: v.total, first: v.id, second: twin.id, firstDate: [v.date, twin.date].sort()[0], secondDate: [v.date, twin.date].sort()[1] });
      }
      return {
        rows: groups.map(g => ({ party: g.party, amount: g.amount, vouchers: `${g.first} / ${g.second}`, dates: `${g.firstDate} → ${g.secondDate}`, gapDays: srv_day(g.firstDate, g.secondDate) })),
        totals: { pairs: groups.length, value: groups.reduce((a, g) => a + g.amount, 0) },
      };
    },
  },

  expenseSummary: {
    title: 'Expense summary by ledger',
    args: { from: '2026-10-01', to: '2026-12-31' },
    async run({ srv_books, from, to }) {
      const rows = new Map();
      for (const v of srv_books.vouchers) {
        if (v.type !== 'expense' || !srv_inRange(v, from, to)) continue;
        const key = v.ledger;
        const cur = rows.get(key) || { ledger: key, group: v.group, amount: 0, count: 0 };
        cur.amount += v.total; cur.count += 1;
        rows.set(key, cur);
      }
      const list = [...rows.values()].sort((a, b) => b.amount - a.amount);
      return { rows: list, totals: { ledgers: list.length, total: list.reduce((a, r) => a + r.amount, 0), from, to } };
    },
  },

  unusualEntries: {
    title: 'Unusual ledger srv_entries',
    args: { fy: '2026-27' },
    async run({ srv_books, fy }) {
      const model = await srv_loadAnomalyModel();
      const rows = srv_expenseFeatures(srv_books.vouchers).filter(r => r.voucher.fy === fy);
      const scored = rows.map(r => {
        const p = srv_scoreRow(r.values, model);
        // which features pushed this voucher up, so a reviewer can see the reason and not just a score
        const contributions = model.features
          .map((f, j) => ({ feature: f, label: srv_FEATURE_LABELS[f], contribution: (r.values[f] - model.standardisation.mean[j]) / model.standardisation.sd[j] * model.weights[f] }))
          .filter(c => c.contribution > 0)
          .sort((a, b) => b.contribution - a.contribution)
          .slice(0, 3);
        return { r, p, contributions };
      });
      const flagged = scored.filter(x => x.p >= model.threshold)
        .sort((a, b) => b.p - a.p);
      return {
        rows: flagged.slice(0, 20).map(x => ({
          voucher: x.r.voucher.id, date: x.r.voucher.date, ledger: x.r.voucher.ledger,
          amount: x.r.voucher.total, score: Number(x.p.toFixed(3)),
          reasons: x.contributions.map(c => c.label),
        })),
        totals: {
          flagged: flagged.length, examined: rows.length,
          value: flagged.reduce((a, x) => a + Math.abs(x.r.voucher.total), 0),
          threshold: model.threshold, model: model.kind,
          measured: model.measured.held_out.model, baseline: model.measured.held_out.baseline_three_rules,
          measured_rows: model.measured.held_out.rows,
        },
      };
    },
  },

  revenueByYear: {
    title: 'Revenue by financial year',
    args: { years: ['2024-25', '2025-26', '2026-27'] },
    async run({ srv_books, years }) {
      const rows = years.map(fy => {
        const sales = srv_books.vouchers.filter(v => v.type === 'sales' && v.fy === fy);
        const startYear = Number(fy.slice(0, 4));
        // April to December of the same financial year, so a part-year compares like for like
        const aprToDec = sales.filter(v => {
          const y = Number(v.date.slice(0, 4)), m = Number(v.date.slice(5, 7));
          return y === startYear && m >= 4;
        });
        return {
          fy, invoices: sales.length,
          revenue: sales.reduce((a, v) => a + v.taxable, 0),
          tax: sales.reduce((a, v) => a + v.tax, 0),
          months: new Set(sales.map(v => v.date.slice(0, 7))).size,
          aprToDec: aprToDec.reduce((a, v) => a + v.taxable, 0),
        };
      });
      const withGrowth = rows.map((r, i) => ({
        ...r,
        growth: i === 0 ? null : Number((((r.aprToDec - rows[i - 1].aprToDec) / rows[i - 1].aprToDec) * 100).toFixed(1)),
        basis: i === 0 ? 'full year' : 'April to December, like for like',
      }));
      return { rows: withGrowth, totals: { years: rows.length, latest: rows[rows.length - 1].revenue, first: rows[0].revenue } };
    },
  },

  clientStatus: {
    title: 'Client-wise accounting status',
    args: { asOf: '2027-01-01' },
    async run({ srv_books }) {
      const rows = srv_books.clients.map(c => {
        const invoices = srv_books.vouchers.filter(v => v.type === 'sales' && v.party === c.name);
        const billed = invoices.reduce((a, v) => a + v.total, 0);
        const received = invoices.reduce((a, v) => a + (v.received || 0), 0);
        const open = invoices.filter(v => (v.outstanding || 0) > 0);
        const oldest = open.length ? Math.max(...open.map(v => Math.max(0, srv_day(v.dueDate, '2027-01-01')))) : 0;
        return {
          client: c.name, gstin: c.gstin, invoices: invoices.length,
          billed, received, outstanding: billed - received, oldestOverdueDays: oldest,
          status: oldest > 90 ? 'escalate' : oldest > 0 ? 'overdue' : 'current',
        };
      }).sort((a, b) => b.outstanding - a.outstanding);
      return { rows, totals: { clients: rows.length, billed: rows.reduce((a, r) => a + r.billed, 0), outstanding: rows.reduce((a, r) => a + r.outstanding, 0) } };
    },
  },

  trialBalance: {
    title: 'Trial balance',
    args: { fy: '2026-27' },
    async run({ srv_books, fy }) {
      const byLedger = new Map();
      const add = (ledger, dr, cr) => {
        const cur = byLedger.get(ledger) || { ledger, debit: 0, credit: 0 };
        cur.debit += dr; cur.credit += cr;
        byLedger.set(ledger, cur);
      };
      for (const v of srv_books.vouchers.filter(v => v.fy === fy)) {
        if (v.type === 'sales') { add('Sundry Debtors', v.total, 0); add(v.ledger, 0, v.taxable); add('Output GST', 0, v.tax); }
        if (v.type === 'purchase') { add('Purchases - Raw Material', v.taxable, 0); add('Input GST', v.tax, 0); add('Sundry Creditors', 0, v.total); }
        if (v.type === 'expense') add(v.ledger, v.total, 0);
        if (v.type === 'receipt') { add('Bank - Current', v.total, 0); add('Sundry Debtors', 0, v.total); }
      }
      const rows = [...byLedger.values()].map(r => ({ ...r, balance: r.debit - r.credit })).sort((a, b) => Math.abs(b.balance) - Math.abs(a.balance));
      return { rows, totals: { ledgers: rows.length, debit: rows.reduce((a, r) => a + r.debit, 0), credit: rows.reduce((a, r) => a + r.credit, 0) } };
    },
  },
};

// Where an operation's rows came from. The label follows the read, not the srv_probe: a gateway that
// answers the ping but returns nothing readable still srv_leaves the rows simulated, and says why.
async function srv_sourceLabel(read) {
  if (read?.ok) {
    const name = read.books?.company?.name;
    return { source: 'tally', label: name ? `TallyPrime · ${name}` : 'TallyPrime', detail: read.detail };
  }
  const p = read?.probe || await srv_probe();
  const why = read?.detail || p.detail;
  const state = !p.connected
    ? `${p.platform} not connected`
    : 'gateway answered but no readable vouchers came back';
  return { source: 'simulated', label: 'Simulated sample srv_books', detail: `${state} — ${why}` };
}

async function srv_runOperation(id, args, ctx) {
  const op = srv_OPS[id];
  if (!op) throw new Error(`unknown operation ${id}`);
  const started = Date.now();
  const merged = { ...op.args, ...(args || {}) };
  const result = await op.run({ srv_books: ctx.books, tally: ctx.tally, ...merged });
  const src = ctx.source || await srv_sourceLabel(ctx.tally);
  return {
    op: id,
    title: op.title,
    args: merged,
    rows: result.rows,
    totals: result.totals,
    // an operation that reads something other than the srv_books says so itself
    source: result.source || src,
    ms: Date.now() - started,
  };
}

export { accOps_inr, srv_requests, srv_pick };


// ===== lib/accounting/produck-steps.mjs =====
// The Produck half of an accounting run: nothing here is hardcoded to a provider. Each step asks the
// srv_catalogue for srv_services that can do a job, picks from what comes back, and calls through /call.

const accStep_overlap = (a, b) => {
  const at = new Set(String(a).toLowerCase().match(/[a-z]{3,}/g) || []);
  const bt = new Set(String(b).toLowerCase().match(/[a-z]{3,}/g) || []);
  let hit = 0;
  for (const t of at) if (bt.has(t)) hit += 1;
  return at.size ? hit / at.size : 0;
};

function srv_requiredOf(route) {
  const fromCard = (route.card?.requiredParams || []).map(p => ({ name: p.name, in: p.in || 'query' }));
  const fromSchema = ((route.schema || {}).parameters || []).filter(p => p.required).map(p => ({ name: p.name, in: p.in }));
  const all = [...fromCard, ...fromSchema];
  const seen = new Set();
  return all.filter(p => (seen.has(p.name) ? false : seen.add(p.name)));
}

// Discover, rank, bind, call. Every attempt is returned so the timeline can show what was tried.
async function srv_discoverAndCall({ need, bind, scoreHint = '' }) {
  const auth = await srv_providerAuth();
  const found = await srv_findProviders(need);
  const attempts = [];
  const providers = found.providers
    .map(p => ({ p, open: (auth.get(p.id)?.public || 0) > 0, text: accStep_overlap(need, `${p.name} ${p.category} ${p.capability_description || ''}`) }))
    .filter(x => x.open)
    .sort((a, b) => b.text - a.text);

  for (const { p } of providers.slice(0, 3)) {
    const routes = await srv_findRoutes(need, p.id);
    const ranked = (routes.candidates || [])
      .map(r => ({ r, s: accStep_overlap(need, `${r.summary || ''} ${r.path || ''} ${r.card?.description || ''}`) + (r.verified2xxCount > 0 ? 0.5 : 0) + accStep_overlap(scoreHint, `${r.summary || ''} ${r.path || ''}`) }))
      .sort((a, b) => b.s - a.s);
    for (const { r } of ranked.slice(0, 4)) {
      const schema = await srv_routeSchema(r.routeId);
      if (schema.json?.schema) r.schema = schema.json.schema;
      const bound = bind(r);
      if (!bound) { attempts.push({ provider: p.id, route: r.routeId, skipped: 'arguments could not be filled from the request' }); continue; }
      const started = Date.now();
      const call = await srv_callRoute(r.routeId, bound);
      const ok = call.upstreamStatus >= 200 && call.upstreamStatus < 300;
      attempts.push({ provider: p.id, route: r.routeId, args: bound, status: call.upstreamStatus, ok, ms: call.ms });
      if (ok) return { ok: true, provider: p.id, route: r.routeId, args: bound, status: call.upstreamStatus, ms: call.ms, body: call.body, attempts };
    }
  }
  return { ok: false, attempts, error: providers.length ? 'every candidate call failed' : 'no callable service in the srv_catalogue matched' };
}

// FX rate through whatever the srv_catalogue offers for currency conversion.
async function srv_fxRate(base = 'INR', quote = 'USD') {
  const need = 'currency exchange rate conversion';
  const res = await srv_discoverAndCall({
    need,
    scoreHint: 'rate conversion currency',
    bind: (route) => {
      const req = srv_requiredOf(route);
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

// Legal entity lookup through the registry srv_services the srv_catalogue exposes.
async function srv_entityLookup(name) {
  const need = 'company registry legal entity lookup by name';
  const res = await srv_discoverAndCall({
    need,
    scoreHint: 'legal entity lei record search by name',
    bind: (route) => {
      const req = srv_requiredOf(route);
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

// Registry check for a list of counterparty names, one srv_catalogue call each, bounded concurrency.
// Names that do not resolve come back with ok:false rather than being dropped, because a missing
// registration is itself the finding a reviewer needs to see.
async function srv_entitiesLookup(names) {
  const unique = [...new Set((names || []).filter(Boolean))];
  const started = Date.now();
  const results = [];
  const queue = [...unique];
  const workers = Array.from({ length: Math.min(3, queue.length || 1) }, async () => {
    while (queue.length) {
      const name = queue.shift();
      try {
        const r = await srv_entityLookup(name);
        results.push({
          name, ok: Boolean(r.ok), legalName: r.name || null, lei: r.lei || null,
          status: r.status || null, provider: r.provider || null, route: r.route || null,
          error: r.ok ? null : r.error || 'no registry match',
        });
      } catch (e) {
        results.push({ name, ok: false, legalName: null, lei: null, status: null, error: e.message });
      }
    }
  });
  await Promise.all(workers);
  // keep the order the caller gave, so the table and the timeline line up
  results.sort((a, b) => unique.indexOf(a.name) - unique.indexOf(b.name));
  return {
    ok: results.some(r => r.ok),
    results, attempted: unique.length, resolved: results.filter(r => r.ok).length,
    provider: results.find(r => r.provider)?.provider || null, ms: Date.now() - started,
  };
}


// ===== lib/accounting/router.mjs =====
// Inference for the instruction router. Weights are trained by train-router.mjs and loaded from
// router-weights.json; nothing here needs a key, a network call or a dependency.

let accRouter_cached = null;

async function srv_loadModel() {
  if (!accRouter_cached) accRouter_cached = JSON.parse(await readFile(new URL('./router-weights.json', import.meta.url), 'utf8'));
  return accRouter_cached;
}

function srv_tokenize(text) {
  const words = String(text).toLowerCase().replace(/[^a-z0-9\s'-]/g, ' ').split(/\s+/).filter(Boolean);
  const srv_tokens = [];
  for (const w of words) srv_tokens.push(w);
  for (let i = 0; i < words.length - 1; i++) srv_tokens.push(words[i] + '_' + words[i + 1]);
  return srv_tokens;
}

// Returns the model's ranking for an instruction, or null if the weights are missing.
async function srv_propose(text) {
  let model;
  try { model = await srv_loadModel(); } catch { return null; }
  const scores = {};
  for (const l of model.labels) scores[l] = model.prior[l];
  for (const t of srv_tokenize(text)) {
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


// ===== lib/accounting/features.mjs =====
// Features for the anomaly scorer, computed from the vouchers alone. Shared by the training script
// and by the audit workflow so the numbers a CA sees are the numbers the model was trained on.

const srv_FEATURES = [
  'log_ratio_median',   // log of the amount against the ledger's own srv_median
  'robust_z',           // distance from the ledger srv_median in srv_median-absolute-deviations
  'round_fifty_thousand',
  'weekend',
  'just_under_lakh',
  'rare_pairing',       // this party has never been posted to this ledger before
  'repeat_amount',      // same party, same amount, inside a week
  'credit_in_expense',
  'odd_posting_day',    // a srv_day of the month this ledger does not normally use
  'ledger_share',       // share of the ledger's own annual value
];

const srv_FEATURE_LABELS = {
  log_ratio_median: 'amount against the ledger srv_median',
  robust_z: 'distance from the ledger srv_median (MAD)',
  round_fifty_thousand: 'srv_round sum of 50,000 or more',
  weekend: 'posted on a weekend',
  just_under_lakh: 'just under the 1,00,000 approval line',
  rare_pairing: 'party never otherwise posted to this ledger',
  repeat_amount: 'same party and amount twice inside a week',
  credit_in_expense: 'credit sitting in an expense ledger',
  odd_posting_day: 'posted on a srv_day this ledger does not use',
  ledger_share: 'unusually large share of the ledger',
};

const srv_median = xs => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : 0; };
const srv_mad = xs => { const m = srv_median(xs); return srv_median(xs.map(x => Math.abs(x - m))) || 1; };
const srv_dayOf = d => new Date(`${d}T00:00:00Z`).getUTCDay();
const srv_dayNum = d => Number(d.slice(8, 10));

// Builds one feature row per expense voucher, plus the context used to explain a flag.
function srv_expenseFeatures(vouchers) {
  const expenses = vouchers.filter(v => v.type === 'expense');
  const byLedger = new Map();
  for (const v of expenses) {
    const l = byLedger.get(v.ledger) || [];
    l.push(v.total);
    byLedger.set(v.ledger, l);
  }
  const stats = new Map();
  for (const [ledger, amounts] of byLedger) {
    const m = srv_median(amounts);
    stats.set(ledger, { srv_median: m, srv_mad: srv_mad(amounts), total: amounts.reduce((a, b) => a + Math.abs(b), 0) || 1, n: amounts.length });
  }
  const pairCount = new Map();
  const dayUse = new Map();
  for (const v of expenses) {
    if (v.party) {
      const k = `${v.party}|${v.ledger}`;
      pairCount.set(k, (pairCount.get(k) || 0) + 1);
    }
    const dk = v.ledger;
    const map = dayUse.get(dk) || new Map();
    const d = srv_dayNum(v.date);
    map.set(d, (map.get(d) || 0) + 1);
    dayUse.set(dk, map);
  }
  const usualDays = new Map();
  for (const [ledger, map] of dayUse) {
    const top = [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([d]) => d);
    usualDays.set(ledger, new Set(top));
  }

  return expenses.map(v => {
    const st = stats.get(v.ledger);
    const amount = v.total;
    const abs = Math.abs(amount);
    const ratio = st.median > 0 ? abs / st.median : 1;
    const repeat = v.party
      ? expenses.some(o => o !== v && o.party === v.party && o.total === v.total
          && Math.abs((Date.parse(o.date) - Date.parse(v.date)) / 86400000) <= 7)
      : false;
    const values = {
      log_ratio_median: Math.log(Math.max(ratio, 0.01)),
      robust_z: Math.max(-20, Math.min(20, (abs - st.median) / (1.4826 * st.mad))),
      round_fifty_thousand: abs >= 100000 && abs % 50000 === 0 ? 1 : 0,
      weekend: [0, 6].includes(srv_dayOf(v.date)) ? 1 : 0,
      just_under_lakh: abs >= 95000 && abs < 100000 ? 1 : 0,
      rare_pairing: v.party && (pairCount.get(`${v.party}|${v.ledger}`) || 0) === 1 ? 1 : 0,
      repeat_amount: repeat ? 1 : 0,
      credit_in_expense: amount < 0 ? 1 : 0,
      odd_posting_day: usualDays.get(v.ledger)?.has(srv_dayNum(v.date)) ? 0 : 1,
      ledger_share: Math.min(1, abs / st.total),
    };
    return { voucher: v, values };
  });
}


// ===== lib/accounting/anomaly.mjs =====
// Inference for the anomaly scorer. Weights come from train-anomaly.mjs; nothing here needs a key,
// a network call or a dependency.

let accAnom_cached = null;

async function srv_loadAnomalyModel() {
  if (!accAnom_cached) accAnom_cached = JSON.parse(await readFile(new URL('./anomaly-weights.json', import.meta.url), 'utf8'));
  return accAnom_cached;
}

function srv_scoreRow(values, model) {
  let z = model.bias;
  model.features.forEach((f, j) => {
    const x = (values[f] - model.standardisation.mean[j]) / model.standardisation.sd[j];
    z += x * model.weights[f];
  });
  return 1 / (1 + Math.exp(-z));
}


// ===== lib/accounting/gstr2b.mjs =====
// Reads a GSTR-2B file as the GST portal downloads it, and turns it into the rows the
// reconciliation needs. The portal's shape is nested (docdata.b2b[].inv[].itms[].itm_det); a flat
// list of invoices is accepted too, so a spreadsheet export can be fed in without reshaping it.

const acc2b_num = v => {
  const n = Number(String(v ?? 0).replace(/,/g, ''));
  return Number.isFinite(n) ? n : 0;
};

// "01-01-2027", "2027-01-01" and "01/01/2027" all mean the same srv_day
function srv_normaliseDate(d) {
  const s = String(d || '').trim();
  let m = s.match(/^(\d{2})-(\d{2})-(\d{4})$/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  m = s.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return s;
  return null;
}

const srv_normInvoice = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

function srv_invoiceTax(inv) {
  let taxable = 0, tax = 0;
  const items = inv.itms || inv.items || [];
  for (const it of items) {
    const det = it.itm_det || it;
    taxable += acc2b_num(det.txval ?? det.taxable_value ?? det.taxable);
    tax += acc2b_num(det.camt ?? det.cgst) + acc2b_num(det.samt ?? det.sgst) + acc2b_num(det.iamt ?? det.igst) + acc2b_num(det.csamt ?? det.cess);
  }
  if (!items.length) {
    taxable = acc2b_num(inv.txval ?? inv.taxable ?? inv.taxableValue);
    tax = acc2b_num(inv.tax ?? inv.totalTax) || (acc2b_num(inv.cgst) + acc2b_num(inv.sgst) + acc2b_num(inv.igst));
  }
  return { taxable, tax };
}

// Returns { records, meta, warnings } or throws with a readable reason.
function srv_parseGstr2b(input) {
  const doc = typeof input === 'string' ? JSON.parse(input) : input;
  const warnings = [];
  const records = [];
  const push = (gstin, inv) => {
    const invoiceNo = inv.inum || inv.invoiceNo || inv.invoice_number || inv.number;
    if (!invoiceNo) { warnings.push('an invoice without a number was skipped'); return; }
    const { taxable, tax } = srv_invoiceTax(inv);
    records.push({
      gstin: String(inv.ctin || gstin || '').toUpperCase(),
      invoiceNo: String(invoiceNo),
      invoiceDate: srv_normaliseDate(inv.dt || inv.invoiceDate || inv.date),
      taxable, tax,
      supplier: inv.trdnm || inv.supplier || null,
    });
  };

  const b2b = doc?.data?.docdata?.b2b || doc?.docdata?.b2b || doc?.b2b;
  if (Array.isArray(b2b)) {
    for (const supplier of b2b) {
      const gstin = supplier.ctin || supplier.gstin;
      for (const inv of supplier.inv || supplier.invoices || []) push(gstin, inv);
    }
  } else if (Array.isArray(doc)) {
    for (const inv of doc) push(inv.gstin || inv.ctin, inv);
  } else if (Array.isArray(doc?.invoices)) {
    for (const inv of doc.invoices) push(inv.gstin || inv.ctin, inv);
  } else {
    throw new Error('this file does not look like a GSTR-2B download: no b2b invoices found');
  }

  const gstins = [...new Set(records.map(r => r.gstin).filter(Boolean))];
  for (const g of gstins) if (g.length !== 15) warnings.push(`GSTIN ${g} is not 15 characters`);
  return {
    records,
    warnings,
    meta: {
      gstin: doc.gstin || doc?.data?.gstin || null,
      period: doc.rtnprd || doc?.data?.rtnprd || doc?.ret_period || null,
      generatedOn: doc.gendt || doc?.data?.gendt || null,
      count: records.length,
      taxTotal: Math.round(records.reduce((a, r) => a + r.tax, 0)),
      taxableTotal: Math.round(records.reduce((a, r) => a + r.taxable, 0)),
    },
  };
}

const srv_matchKey = srv_normInvoice;


// ===== lib/accounting/workflows.mjs =====
// The seven accounting workflows. Each one names the operations it needs, and composes its answer
// only from what those operations returned. No number is written that did not come back from a call.
const accWf_inr = n => new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format(Math.round(n));
const srv_pct = n => `${n > 0 ? '+' : ''}${n.toFixed(1)}%`;

// USD srv_figures come only from the live rate fetched in this run: no cached or assumed rate is used.
function srv_usdOf(fx, amount) {
  const hit = fx?.conversions?.find(c => c.inr === Math.round(amount));
  return hit ? `${accWf_inr(hit.usd)} USD` : null;
}

// The parenthetical only appears when a live conversion exists; otherwise the answer says srv_once,
// in the FX line, that conversion was unavailable, instead of repeating it on every figure.
function srv_usdNote(fx, amount) {
  const v = srv_usdOf(fx, amount);
  return v ? ` (${v} at the live rate)` : '';
}

// What the registry said about a counterparty name, or that it did not resolve.
function srv_registryOf(srv_entities, name) {
  const hit = srv_entities?.results?.find(x => x.name === name);
  if (!hit) return 'not checked';
  if (!hit.ok) return 'no match';
  return hit.legalName || 'resolved';
}

// The LEI, where there is one, is long enough that it belongs in the findings rather than a table cell.
function srv_leiOf(srv_entities, name) {
  const hit = srv_entities?.results?.find(x => x.name === name);
  return hit?.ok && hit.lei ? `LEI ${hit.lei}` : null;
}

// The Produck leg of an answer: a real market-data call, cited, or an explicit "not available".
function srv_fxFinding(fx) {
  if (!fx) return [];
  if (!fx.ok) return [`Currency conversion not available: ${fx.error || 'the srv_catalogue returned no rate'}.`];
  const base = fx.amount ? ` for the ${accWf_inr(fx.amount)} outstanding` : '';
  return [`At the ${fx.provider} rate of ${fx.rate} ${fx.quote} per ${fx.base} on ${fx.date}, ${accWf_inr(fx.amount || 0)}${base.replace(/^ for the .* outstanding$/, '')} comes to about ${accWf_inr(fx.converted)} ${fx.quote} [${fx.provider}].`];
}

const srv_WORKFLOWS = [
  {
    id: 'overdue',
    title: 'Overdue receivables',
    command: 'Find all clients with overdue payments and summarise their outstanding balances.',
    keywords: ['overdue', 'receivable', 'outstanding', 'clients owe', 'collections', 'debtors', 'due'],
    ops: ['receivables', 'clientStatus'],
    produck: ['srv_entities', 'fx'],
    clientNames: r => r.clientStatus.rows.map(x => x.client),
    fxAmounts: r => [r.receivables.totals.outstanding, r.receivables.totals.overdue, ...r.clientStatus.rows.map(x => x.outstanding)],
    srv_compose(r) {
      const rec = r.receivables, cli = r.clientStatus;
      const top = [...cli.rows].filter(x => x.oldestOverdueDays > 0).slice(0, 4);
      return {
        headline: `${accWf_inr(rec.totals.overdue)} is overdue across ${rec.totals.overdueInvoices} invoices from ${rec.totals.clients} clients.`,
        findings: [
          `${accWf_inr(rec.totals.outstanding)} is outstanding in total, of which ${accWf_inr(rec.totals.overdue)} has passed its due date.`,
          `The oldest unpaid invoice is ${rec.totals.oldestDays} days past due.`,
          ...top.map(c => `${c.client}: ${accWf_inr(c.outstanding)} outstanding${srv_usdNote(r.fx, c.outstanding)}, oldest ${c.oldestOverdueDays} days overdue, marked ${c.status}; registry: ${srv_registryOf(r.entities, c.client)}.`),
          r.entities ? `Every client name was checked against the company registry through the srv_catalogue: ${r.entities.resolved} of ${r.entities.attempted} resolved.` : 'The registry check did not run.',
          ...fxFinding(r.fx),
        ],
        table: {
          caption: 'Clients with overdue balances, largest first',
          columns: ['Client', 'Invoices overdue', 'Oldest (days)', 'Outstanding', 'Outstanding (USD)', 'Registry'],
          rows: [...cli.rows].filter(x => x.oldestOverdueDays > 0).sort((a, b) => b.outstanding - a.outstanding)
            .map(x => [x.client, String(x.invoices), String(x.oldestOverdueDays), accWf_inr(x.outstanding), srv_usdOf(r.fx, x.outstanding) || 'not converted', srv_registryOf(r.entities, x.client)]),
        },
        caveats: [
          'Balances are as of the srv_books\' as-of date; receipts after that date are not reflected.',
          'USD srv_figures are converted at the rate this run fetched through the srv_catalogue; they are not a second set of srv_books.',
          'The six client names in this sample book are invented, so the registry returns no match for them. That is the flag working, not the lookup failing: run "verify the legal entity for Infosys" to see the same lookup return a record.',
        ],
      };
    },
  },
  {
    id: 'gst',
    title: 'GST reconciliation',
    command: 'Identify discrepancies between purchase invoices and GST records.',
    keywords: ['gst', 'gstr', '2b', 'reconcil', 'tax discrepancy', 'input credit', 'itc', 'discrepanc', 'purchase invoice'],
    ops: ['gstReconciliation'],
    srv_compose(r) {
      const g = r.gstReconciliation;
      return {
        headline: `${g.totals.matched} of ${g.totals.purchases} purchase invoices in this year match GSTR-2B; ${g.totals.attention} need attention.`,
        findings: [
          `${g.totals.mismatched} invoice has a tax amount that differs between the srv_books and the portal.`,
          `${g.totals.missingInPortal} purchase invoice in the srv_books is not in GSTR-2B.`,
          `${g.totals.missingInBooks} entry in GSTR-2B has no purchase invoice in the srv_books.`,
          `The tax difference on mismatched invoices is ${accWf_inr(g.totals.taxDifference)}.`,
        ],
        table: {
          caption: 'Reconciliation exceptions',
          columns: ['Type', 'Invoice', 'GSTIN', 'Books tax', 'Portal tax'],
          rows: g.rows.map(x => [x.kind, x.invoice, x.gstin, x.booksTax === null ? 'not in srv_books' : accWf_inr(x.booksTax), x.gstPortalTax === null ? 'not in 2B' : accWf_inr(x.gstPortalTax)]),
        },
        caveats: ['Portal srv_figures are the simulated GSTR-2B extract; a live run would read the filed return.'],
      };
    },
  },
  {
    id: 'duplicates',
    title: 'Duplicate transactions',
    command: 'Find duplicate transactions in the current financial year.',
    keywords: ['duplicate', 'double entry', 'same invoice twice', 'repeat'],
    ops: ['duplicates'],
    srv_compose(r) {
      const d = r.duplicates;
      return {
        headline: `${d.totals.pairs} likely duplicate pairs were found, worth ${accWf_inr(d.totals.value)}.`,
        findings: d.rows.map(x => `${x.party}: ${accWf_inr(x.amount)} posted twice, ${x.vouchers}, ${x.gapDays} days apart.`),
        table: {
          caption: 'Suspected duplicates',
          columns: ['Client', 'Amount', 'Vouchers', 'Dates', 'Gap'],
          rows: d.rows.map(x => [x.party, accWf_inr(x.amount), x.vouchers, x.dates, `${x.gapDays} days`]),
        },
        caveats: ['Matched on client, exact amount and a three-srv_day window. A genuine second sale of the same value would look the same, so each pair needs a human look before any reversal.'],
      };
    },
  },
  {
    id: 'expenses',
    title: 'Expense summary',
    command: 'Generate an expense summary for the last quarter.',
    keywords: ['expense', 'spend', 'cost', 'quarter', 'summary of expenses'],
    ops: ['expenseSummary'],
    srv_compose(r) {
      const e = r.expenseSummary;
      const top = e.rows.slice(0, 3);
      return {
        headline: `${accWf_inr(e.totals.total)} of expenses across ${e.totals.ledgers} ledgers from ${e.totals.from} to ${e.totals.to}.`,
        findings: top.map(x => `${x.ledger} (${x.group}): ${accWf_inr(x.amount)} over ${x.count} vouchers.`),
        table: {
          caption: 'Expenses by ledger',
          columns: ['Ledger', 'Group', 'Vouchers', 'Amount'],
          rows: e.rows.map(x => [x.ledger, x.group, String(x.count), accWf_inr(x.amount)]),
        },
        caveats: [],
      };
    },
  },
  {
    id: 'audit',
    title: 'Unusual ledger srv_entries',
    command: 'Identify unusual ledger srv_entries that might require an audit.',
    keywords: ['unusual', 'anomal', 'audit', 'suspicious', 'large transaction', 'flag'],
    ops: ['unusualEntries'],
    srv_compose(r) {
      const u = r.unusualEntries;
      return {
        headline: `${u.totals.flagged} of ${u.totals.examined} expense vouchers this year score above the review line.`,
        findings: [
          `They total ${accWf_inr(u.totals.value)}.`,
          ...u.rows.slice(0, 4).map(x => `${x.voucher} on ${x.date}, ${x.ledger}, ${accWf_inr(x.amount)} (score ${x.score}): ${x.reasons.join('; ')}.`),
        ],
        table: {
          caption: 'Entries worth a second look, largest first',
          columns: ['Voucher', 'Date', 'Ledger', 'Amount', 'Score', 'Why it was flagged'],
          rows: u.rows.map(x => [x.voucher, x.date, x.ledger, accWf_inr(x.amount), String(x.score), x.reasons.join('; ')]),
        },
        caveats: [
          `The score comes from a logistic regression over ten features of the vouchers; anything at or above ${u.totals.threshold} is listed, highest first, with the features that pushed it up.`,
          `On ${u.totals.measured_rows} held-out vouchers the model scored precision ${u.totals.measured.precision}, recall ${u.totals.measured.recall}; the three hand-written rules it replaced scored precision ${u.totals.baseline.precision}, recall ${u.totals.baseline.recall} on the same rows.`,
          'These are review prompts, not findings of wrongdoing. Every reason is stated so the entry can be checked by hand.',
        ],
      };
    },
  },
  {
    id: 'revenue',
    title: 'Revenue across years',
    command: "Compare the company's revenue across the last three financial years.",
    keywords: ['revenue', 'turnover', 'three years', 'year on year', 'compare sales', 'growth'],
    ops: ['revenueByYear'],
    produck: ['fx'],
    fxAmounts: r => r.revenueByYear.rows.flatMap(x => [x.revenue, x.aprToDec]),
    srv_compose(r) {
      const y = r.revenueByYear;
      const last = y.rows[y.rows.length - 1];
      const prev = y.rows[y.rows.length - 2];
      return {
        headline: `Revenue is ${accWf_inr(last.aprToDec)} for April to December of ${last.fy}, ${srv_pct(last.growth)} on the same months last year.`,
        findings: [
          ...y.rows.map(x => `${x.fy}: ${accWf_inr(x.revenue)} invoiced over ${x.months} months${srv_usdNote(r.fx, x.revenue)}${x.growth === null ? '' : `, ${srv_pct(x.growth)} April to December`}.`),
          `${prev.fy} closed at ${accWf_inr(prev.revenue)} for the full year.`,
          ...fxFinding(r.fx),
        ],
        table: {
          caption: 'Revenue by financial year',
          columns: ['Year', 'Months', 'Revenue', 'Revenue (USD)', 'April to December', 'Growth'],
          rows: y.rows.map(x => [x.fy, String(x.months), accWf_inr(x.revenue), srv_usdOf(r.fx, x.revenue) || 'not converted', accWf_inr(x.aprToDec), x.growth === null ? '—' : srv_pct(x.growth)]),
        },
        caveats: ['The current year is part-year, so growth compares April to December in each year.'],
      };
    },
  },
  {
    id: 'clientStatus',
    title: 'Client status report',
    command: 'Prepare a client-wise accounting status report.',
    keywords: ['client status', 'client-wise', 'client wise', 'status report', 'per client'],
    ops: ['clientStatus', 'receivables'],
    produck: ['srv_entities', 'fx'],
    clientNames: r => r.clientStatus.rows.map(x => x.client),
    fxAmounts: r => [r.clientStatus.totals.outstanding, ...r.clientStatus.rows.map(x => x.outstanding)],
    srv_compose(r) {
      const c = r.clientStatus;
      const escalate = c.rows.filter(x => x.status === 'escalate');
      return {
        headline: `${c.totals.clients} clients billed ${accWf_inr(c.totals.billed)} with ${accWf_inr(c.totals.outstanding)} still outstanding.`,
        findings: [
          escalate.length ? `${escalate.length} client${escalate.length === 1 ? '' : 's'} need escalation: ${escalate.map(x => x.client).join(', ')}.` : 'No client is past 90 days overdue.',
          ...c.rows.slice(0, 4).map(x => `${x.client}: billed ${accWf_inr(x.billed)}, received ${accWf_inr(x.received)}, outstanding ${accWf_inr(x.outstanding)}${srv_usdNote(r.fx, x.outstanding)}, oldest ${x.oldestOverdueDays} days; registry: ${srv_registryOf(r.entities, x.client)}.`),
          r.entities ? `Registry check on every client name: ${r.entities.resolved} of ${r.entities.attempted} resolved through the srv_catalogue.` : 'The registry check did not run.',
          ...fxFinding(r.fx),
        ],
        table: {
          caption: 'Client-wise status, with the registry result for each name',
          columns: ['Client', 'Billed', 'Received', 'Outstanding', 'Outstanding (USD)', 'Status', 'Registry'],
          rows: c.rows.map(x => [x.client, accWf_inr(x.billed), accWf_inr(x.received), accWf_inr(x.outstanding), srv_usdOf(r.fx, x.outstanding), x.status, srv_registryOf(r.entities, x.client)]),
        },
        caveats: [
          'USD srv_figures are converted at the rate this run fetched through the srv_catalogue.',
          'The sample client names are invented, so the registry returns no match for them; a real ledger would show the registered name and LEI in that column. Run "verify the legal entity for Infosys" to see the same lookup resolve.',
        ],
      };
    },
  },
  {
    id: 'entity',
    title: 'Legal entity verification',
    command: 'Verify the legal entity and registration status of Infosys in the company registry.',
    keywords: ['legal entity', 'registry', 'lei', 'verify the company', 'registration status', 'gleif', 'kyc'],
    ops: [],
    produck: ['entity'],
    entityName: command => {
      const m = command.match(/(?:of|for|behind|about)\s+([A-Z][\w&.\-]*(?:\s+[A-Z][\w&.\-]*){0,4})/);
      if (m) return m[1].replace(/[.,]$/, '');
      const cap = command.match(/\b([A-Z][\w&.\-]*(?:\s+[A-Z][\w&.\-]*){1,4})\b/);
      return cap ? cap[1] : null;
    },
    srv_compose(r) {
      const e = r.entity;
      if (!e || !e.ok) {
        return {
          headline: `The registry lookup did not return an entity${e?.error ? `: ${e.error}` : '.'}`,
          findings: [
            'The lookup went to the srv_catalogue, which chose the service and the route. Nothing is cached and nothing is assumed.',
            ...(e?.attempts || []).slice(0, 3).map(a => `${a.provider} ${a.route}: ${a.skipped || `HTTP ${a.status}`}.`),
          ],
          table: null,
          caveats: ['A name that is not in the registry cannot be verified from it. This is not a statement about the company, only about the lookup.'],
        };
      }
      return {
        headline: `The registry returned ${e.name}${e.status ? `, status ${e.status}` : ''}${e.lei ? `, LEI ${e.lei}` : ''}.`,
        findings: [
          `Matched by name filter on the registry, through ${e.provider} (${e.route}).`,
          'A name match is not proof of identity: confirm the LEI and registered address against the client master before relying on it.',
        ],
        table: {
          caption: 'Registry record',
          columns: ['Field', 'Value'],
          rows: [['Legal name', e.name || 'not returned'], ['LEI', e.lei || 'not returned'], ['Status', e.status || 'not returned'], ['Source', `${e.provider} · ${e.route}`]],
        },
        caveats: ['One name match from a public registry. The sample srv_books in this build are fictional, so this is a live registry lookup of the name you asked about, not of a client in the srv_books.'],
      };
    },
  },
];

function srv_matchWorkflow(command) {
  const text = String(command || '').toLowerCase();
  const srv_STRONG = ['gst', 'gstr', '2b', 'itc'];
  const scored = srv_WORKFLOWS.map(w => {
    let score = 0;
    for (const k of w.keywords) {
      if (!text.includes(k)) continue;
      score += srv_STRONG.includes(k) ? 3 : k.includes(' ') ? 2 : 1;
    }
    for (const word of w.title.toLowerCase().split(/\W+/)) if (word.length > 3 && text.includes(word)) score += 1;
    return { workflow: w, score };
  }).sort((a, b) => b.score - a.score);
  const best = scored[0];
  return best && best.score >= 2 ? best.workflow : null;
}


// ===== lib/accounting/run.mjs =====
// The accounting orchestrator: match the instruction, run the operations it needs, srv_compose one
// answer from what came back, check every number against that evidence, and write the audit line.

const srv_AUDIT_DIR = new URL('./data/', import.meta.url);
const srv_AUDIT_FILE = new URL('audit.jsonl', srv_AUDIT_DIR);

const srv_norm = s => String(s).replace(/[₹,]/g, '');

// Standalone srv_figures only: an identifier like GSTR-2B or a date like 2026-10-01 is not a financial
// number, so it is not gated. Everything that reads as money or a count is.
const srv_FIGURE = /(?<![\w\-.])(\d[\d,]*(?:\.\d+)?)(?![\w\-.])/g;
function srv_figures(text) {
  const out = [];
  for (const m of srv_norm(text).matchAll(srv_FIGURE)) out.push(m[1].replace(/,/g, ''));
  return out;
}

function accRun_gate(answerText, evidence) {
  const allowed = new Set(srv_figures(JSON.stringify(evidence)));
  const numbers = srv_figures(answerText);
  const unsupported = [...new Set(numbers.filter(n => !allowed.has(n)))];
  return { ok: unsupported.length === 0, numbers: [...new Set(numbers)], unsupported };
}

async function srv_runCommand(command, emit = () => {}, opts = {}) {
  const started = Date.now();
  // Try the TallyPrime gateway first. If it does not answer with readable vouchers, the run uses the
  // simulated srv_books and the source label says which of the two produced every row below.
  const live = await srv_readBooks();
  const source = await srv_sourceLabel(live);
  const ctx = { srv_books: live.ok ? live.books : srv_books(), tally: live, source };
  const trace = { command, workflow: null, ops: [], answer: null, accRun_gate: null, source, readOnly: true, ms: 0 };

  emit({ type: 'stage', stage: 'match', message: 'reading the instruction against the workflows this build supports' });

  // Two readings of the same instruction: a learned classifier, and the hand-written keyword rules.
  // The router proposes; the rules are kept as a floor and as the thing it is measured against.
  const routed = await srv_propose(command);
  const byRules = srv_matchWorkflow(command);
  const forced = opts.workflow ? srv_WORKFLOWS.find(w => w.id === opts.workflow) : null;
  const CONFIDENCE_FLOOR = 0.65;
  let workflow = null;
  let decidedBy = 'rules';
  if (forced) { workflow = forced; decidedBy = 'chosen in the interface'; }
  else if (routed && routed.label === 'offTopic' && routed.confidence >= CONFIDENCE_FLOOR) {
    workflow = null; decidedBy = 'learned router: not an accounting instruction';
  } else if (routed && routed.confidence >= CONFIDENCE_FLOOR) {
    const fromModel = srv_WORKFLOWS.find(w => w.id === routed.label);
    if (fromModel) { workflow = fromModel; decidedBy = 'learned router'; }
  }
  if (!workflow) { workflow = byRules; decidedBy = byRules ? 'keyword rules (router below confidence floor)' : 'nothing matched'; }

  trace.router = routed ? {
    proposed: routed.label, title: (srv_WORKFLOWS.find(w => w.id === routed.label) || {}).title || routed.label,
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
        'Nothing was read from the srv_books and no number was produced, because guessing an operation would be worse than saying so.',
      ],
      table: null,
      caveats: [],
    };
    trace.answer = answer;
    trace.gate = { ok: true, numbers: [], unsupported: [] };
    trace.ms = Date.now() - started;
    emit({ type: 'answer', answer });
    emit({ type: 'accRun_gate', accRun_gate: trace.gate });
    emit({ type: 'done', trace });
    return trace;
  }

  emit({ type: 'srv_plan', workflow: { id: workflow.id, title: workflow.title }, steps: workflow.ops.map(op => ({ op })) });

  const results = {};
  for (const opId of workflow.ops) {
    emit({ type: 'op-start', op: opId });
    const result = await srv_runOperation(opId, {}, ctx);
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

  // The Produck leg: discovered and called through the srv_catalogue, never a hardcoded srv_endpoint.
  for (const step of workflow.produck || []) {
    if (step === 'fx') {
      emit({ type: 'op-start', op: 'produck:fx' });
      const fx = await srv_fxRate('INR', 'USD');
      // Every figure the answer will show in USD is converted here, from the one live rate, and each
      // conversion goes into the evidence so the number accRun_gate can check it.
      const amounts = workflow.fxAmounts ? workflow.fxAmounts(results) : (workflow.fxAmount ? [workflow.fxAmount(results)] : []);
      fx.conversions = fx.ok
        ? amounts.filter(a => typeof a === 'number' && Number.isFinite(a)).map(inrAmount => ({ inr: Math.round(inrAmount), usd: Math.round(inrAmount * fx.rate) }))
        : [];
      fx.amount = fx.conversions[0]?.inr ?? null;
      fx.converted = fx.conversions[0]?.usd ?? null;
      results.fx = fx;
      trace.ops.push({
        op: 'produck:fx', title: 'Currency conversion through the srv_catalogue',
        args: fx.args || { base: 'INR', quote: 'USD' }, ms: fx.ms || 0, rows: fx.ok ? Math.max(1, fx.conversions.length) : 0,
        source: { source: 'produck', label: `Produck · ${fx.provider || 'no service'}` },
        totals: fx.ok ? { rate: fx.rate, date: fx.date, conversions: fx.conversions.length, amount_inr: fx.amount, converted_usd: fx.converted } : { error: fx.error },
        preview: fx.ok ? [{ rate: fx.rate, date: fx.date, base: fx.base, quote: fx.quote, conversions: fx.conversions }] : [],
      });
      emit({
        type: 'op-result', op: 'produck:fx', title: 'Currency conversion through the srv_catalogue',
        args: fx.args || {}, ms: fx.ms || 0, rows: fx.ok ? Math.max(1, fx.conversions.length) : 0,
        source: { source: 'produck', label: `Produck · ${fx.provider || 'no service'}` },
        totals: fx.ok ? { rate: fx.rate, date: fx.date, conversions: fx.conversions.length, amount_inr: fx.amount, converted_usd: fx.converted } : { error: fx.error },
        preview: fx.ok ? [{ rate: fx.rate, date: fx.date, conversions: fx.conversions }] : [],
        note: fx.ok ? `${fx.provider} ${fx.route} · ${fx.conversions.length} srv_figures converted` : fx.error,
      });
    }
    if (step === 'srv_entities') {
      const names = workflow.clientNames ? workflow.clientNames(results) : [];
      emit({ type: 'op-start', op: 'produck:srv_entities' });
      const reg = await srv_entitiesLookup(names);
      results.entities = reg;
      const op = {
        op: 'produck:srv_entities', title: `Client registry check: ${reg.attempted} names`,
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
      const e = name ? await srv_entityLookup(name) : { ok: false, error: 'no company name found in the instruction', attempts: [] };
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
      return { op: 'produck:srv_entities', attempted: r.attempted, resolved: r.resolved, srv_entities: r.results };
    }
    if (r.ok !== undefined && (r.rate !== undefined || r.lei !== undefined || r.error !== undefined)) {
      return {
        op: 'produck', rate: r.rate, date: r.date, conversions: r.conversions,
        amount_inr: r.amount, converted_usd: r.converted,
        name: r.name, lei: r.lei, status: r.status, error: r.error, provider: r.provider, route: r.route,
      };
    }
    return { op: r.op, args: r.args, totals: r.totals, rows: Array.isArray(r.rows) ? r.rows.slice(0, 60) : r.rows };
  }).filter(Boolean);
  const text = [answer.headline, ...answer.findings, ...(answer.table ? answer.table.rows.flat() : [])].join(' ');
  trace.answer = answer;
  trace.gate = accRun_gate(text, evidence);

  emit({ type: 'answer', answer });
  emit({ type: 'accRun_gate', accRun_gate: trace.gate });

  trace.ms = Date.now() - started;
  trace.audit = await srv_writeAudit({ command, workflow: workflow.id, trace, source });
  emit({ type: 'done', trace });
  return trace;
}

async function srv_writeAudit({ command, workflow, trace, source }) {
  const entry = {
    id: randomUUID(),
    at: new Date().toISOString(),
    command,
    workflow,
    readOnly: true,
    approval: 'not required — every operation in this run reads only',
    source: source.label,
    ops: trace.ops.map(o => ({ op: o.op, args: o.args, rows: o.rows, ms: o.ms })),
    accRun_gate: trace.gate,
  };
  try {
    await mkdir(srv_AUDIT_DIR, { recursive: true });
    await appendFile(srv_AUDIT_FILE, JSON.stringify(entry) + '\n');
    return { id: entry.id, at: entry.at, file: 'data/audit.jsonl' };
  } catch (e) {
    return { id: entry.id, at: entry.at, file: null, error: e.message };
  }
}

function srv_catalogue() {
  return srv_WORKFLOWS.map(w => ({ id: w.id, title: w.title, command: w.command, ops: w.ops }));
}


// ===== server.mjs =====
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
    const [tally] = await Promise.all([srv_probe()]);
    const b = srv_books();
    return srv_send(res, 200, {
      tally,
      data: { source: b.meta.source, label: b.meta.label, note: b.meta.note, asOf: b.meta.asOf, company: b.company },
      readOnly: true,
      workflows: srv_catalogue().length,
    });
  }

  if (url.pathname === '/api/workflows') {
    return srv_send(res, 200, { workflows: srv_catalogue() });
  }

  if (url.pathname === '/api/audit') {
    try {
      const text = await readFile(new URL('./data/audit.jsonl', import.meta.url), 'utf8');
      const lines = text.trim().split('\n').filter(Boolean).slice(-Number(url.searchParams.get('limit') || 20)).reverse();
      return srv_send(res, 200, { srv_entries: lines.map(l => JSON.parse(l)) });
    } catch {
      return srv_send(res, 200, { srv_entries: [] });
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
    srv_runCommand(command, ev => { state.events.push(ev); if (ev.type === 'done') { state.done = true; state.trace = ev.trace; } }, chosen ? { workflow: chosen } : {})
      .catch(e => { state.error = e.message; state.done = true; state.events.push({ type: 'error', message: e.message }); });
    return srv_send(res, 200, { id });
  }

  if (url.pathname === '/api/health') {
    return srv_send(res, 200, { ok: true, key: srv_hasKey() });
  }

  if (url.pathname === '/api/srv_catalogue') {
    const r = await srv_services();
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
    if (!srv_hasKey()) return srv_send(res, 500, { error: 'PRODUCK_API_KEY is not set on the server' });

    const id = Math.random().toString(36).slice(2, 10);
    const state = { id, events: [], done: false, trace: null, error: null };
    runs.set(id, state);

    srv_runGoal(goal, ev => { state.events.push(ev); if (ev.type === 'done') { state.done = true; state.trace = ev.trace; } })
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
  console.log(`Switchboard on http://localhost:${srv_PORT}  (produck key: ${srv_hasKey() ? 'set' : 'MISSING'})`);
});
