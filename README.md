# Switchboard

One goal in plain language. The agent works out what needs looking up, searches a catalogue of 55 API providers for services that can do each part, picks a route, fills in its parameters from the words of the goal, calls it, and falls through to the next candidate when a call fails or comes back empty. The answer is assembled from what actually came back, with a citation per service, and a check that every number in the answer appears in the evidence.

The whole run is visible while it happens: which services were considered, why one was chosen, the exact arguments sent, what came back, and what fell through.

Built for the Produck Quackathon, January 2027.

Two modes run on the same server: the general one (any goal, any of the 55 providers) and **Accounting operations**, a read-only workspace for a chartered accountant built on top of it. The accounting mode discovers currency rates and legal-entity records through the same Produck catalogue, renders TallyPrime as not connected until a Tally gateway answers on port 9000, and answers from a generated sample book rather than a real ledger, labelled as such everywhere it appears.

## Run it

You need Node 18 or newer and a Produck API key. Nothing else: no package install, no build step, no git.

**Get a key.** Open agentic.tryproduck.com/dashboard/api-keys and press **Create new secret key**. The key starts `pk_live_` and is shown once, so copy it before closing the dialog.

**Windows.** Download the repo as a ZIP (green **Code** button, **Download ZIP**), extract it, and right-click `run.ps1` → **Run with PowerShell**. Paste the key when it asks. It prints `Switchboard on http://localhost:8000`; open http://localhost:8000/app.html.

If PowerShell refuses to run the script, open a terminal in the folder instead (click the address bar in Explorer, type `powershell`, press Enter) and run:

```powershell
$env:PRODUCK_API_KEY = "pk_live_your_key"
node server.mjs
```

**macOS and Linux.**

```sh
PRODUCK_API_KEY=pk_live_your_key node server.mjs
```

Open http://localhost:8000/app.html, type a goal, press Run. To stop the server, press Ctrl+C.

The repository's index.html is a saved run, not the app: it is what the public link shows, so that page cannot pretend to be live. The app itself is app.html and needs the server.

The key stays on the server: the page calls this server, and the server calls Produck.

## What it actually does

For each thing the goal needs:

1. **Plan.** The goal is split on conjunctions and question boundaries into up to three needs ("what's the weather in Bengaluru this weekend" / "what does Wikipedia say about Bengaluru").
2. **Discover.** Each need is sent to `POST /search` with no provider. The catalogue answers with providers whose capability descriptions match. Nothing is hardcoded: the service list comes from the search, and the trace names the ones it skipped because this account has not connected a credential for them.
3. **Score.** Inside the chosen provider, `POST /search` returns candidate routes. Each is scored on text overlap with the need, how many successful calls the platform has seen for it, whether its parameters can be filled from the goal, and its position in the catalogue's own ranking.
4. **Bind.** Required parameters are filled from entities in the goal: proper nouns, currency codes, numbers, the place after "in". Optional parameters that carry the subject (a `filter[entity.legalName]`, a coin `ids`) are filled too. A parameter that cannot be filled means the route is skipped, with the reason shown.
5. **Resolve.** Some routes need a value the goal does not contain. The weather route needs coordinates, so the agent searches the catalogue for a geocoding service, calls it with the place name, and binds the latitude and longitude it returns. That lookup is a real call and appears in the trace like any other.
6. **Call and fall back.** `POST /call` with `query`, `path_params` and `body` as the route requires. A non-2xx upstream status, an empty body, or a body that is only timing metadata counts as a failure, and the next candidate is tried. A 401 means the provider is not connected for this account, so its other routes are skipped instead of collecting more 401s.
7. **Compose and check.** The answer lists what each service returned, with a citation per service. A number gate then compares every number in the answer against the evidence the answer was written from, and says so on the page.

## Why the planner is deterministic

The first build used a hosted language model for planning and phrasing. Its free tier is 30 replies a day per network, which is not something a demo can depend on, and every model provider in the Produck catalogue requires a credential this account has not connected.

So planning, service choice, parameter binding and composition are deterministic and inspectable: the same goal produces the same trace, and every choice shows its score. There is an optional model layer (`MODEL_ENDPOINT` and `MODEL_KEY` in the environment switch it on) used only to phrase the final answer; the default path needs no model at all.

That is a deliberate trade: less fluent prose, but a run that works on any machine with just a Produck key, and a trace a reader can check line by line.

## What the Produck API required

Three things worth knowing, all found by using it:

- `POST /call` accepts `query`, `path_params` and `body`. Path parameters have to go in `path_params`; putting them in `query` fails validation. Values are type-checked against the route schema (the weather route wants latitude as a string, not a number).
- The API sends no CORS headers, so the browser cannot call it directly. This app is a Node server that calls Produck server-side and streams events to the page over SSE. The key never reaches the browser.
- Routes have an auth policy. Public and instant routes work with the platform key; managed routes return `unauthenticated_access` until the provider is connected in your Produck account. 17 of the 55 providers have public routes, which is the set this build can use out of the box.

## Recorded runs

`runs/*.html` are self-contained pages: a real run saved as JSON and rendered with no server and no network. Open one in a browser to read a full trace.

- [weather in Bengaluru + Wikipedia](https://mjanthony819.github.io/switchboard/runs/weather-bengaluru.html) - a place lookup, a coordinate lookup, a weather forecast and an encyclopedia summary.
- [EUR to INR + Wikipedia](https://mjanthony819.github.io/switchboard/runs/currency-euro.html) - a currency conversion and an encyclopedia summary.

The GitHub Pages copy at https://mjanthony819.github.io/switchboard/ is the static build: it cannot start a run, because the Produck API sends no CORS headers, so it points at the recorded runs instead. Live runs need the server below.

## Layout

Two files, no build step, no dependencies:

```
server.mjs        the whole server: Produck client, planner, route scorer, parameter
                  binding, geocode resolver, orchestrator, HTTP and SSE endpoints
index.html        the whole page: markup, styles and client code in one file
runs/             recorded runs, each a self-contained HTML page
docs/WRITEUP.md   the submission write-up
```

`server.mjs` is generated from a modular development tree (`lib/text.mjs`, `lib/produck.mjs`,
`lib/agent.mjs`, `lib/run.mjs`, `lib/model.mjs`) and carries a section comment for each module.
The build is one file so the app can be run with nothing but Node.

## Limits, honestly

- Two to three services per goal. Longer chains work but the parameter binding gets thin.
- Selection is lexical and rank-based, not semantic reasoning. It handles "weather in X", "convert A to B", "what does the registry say about X", "what does Wikipedia say about X" well; it will pick a plausible but wrong route for goals that need real world knowledge to disambiguate.
- Only routes whose parameters can be filled from the goal are usable. Anything needing an opaque id, a date range the user did not give, or a request body shape is skipped and shown as skipped.
- The answer quotes returned values; it does not interpret them. "status: ACTIVE, name: CAPITAL INFOSYS" is what the registry returned, not a judgement about which Infosys you meant.

## AI disclosure

Written with AI assistance. The code, the trace design and this README were produced by an AI agent working with the user's Produck account; every run shown was executed against the live API at the time recorded.
