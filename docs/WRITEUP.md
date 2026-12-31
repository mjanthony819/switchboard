# Switchboard - what it does, and how Produck is used

## The problem

A catalogue of 55 API providers and 13,000+ routes is only useful if something else does the picking. Ask a person to answer "what's the weather in Bengaluru this weekend and what does Wikipedia say about Bengaluru" and they need two different services, a coordinate lookup they did not know they needed, and the knowledge that the weather route wants latitude as a string. That is four decisions before any data arrives.

Switchboard makes those decisions, makes them visible, and does not pretend a call worked when it did not.

## What happens on a run

The page shows the run as it happens, over SSE:

1. **Plan** - the goal is split into needs. "weather in Bengaluru this weekend" and "what does Wikipedia say about Bengaluru" are two different lookups.
2. **Discover** - each need goes to `POST /search` with no provider. The catalogue returns providers ranked by capability description. The trace shows how many came back and how many need a credential this account has not connected.
3. **Score** - `POST /search` with a provider returns its routes. Each route is scored on overlap with the need, how many successful calls the platform has recorded for it, whether its required parameters can be filled from the goal, and where the catalogue itself ranked it.
4. **Bind** - parameters are filled from the goal: proper nouns, currency codes, numbers, the place after "in", plus optional parameters that carry the subject (`filter[entity.legalName]`, a coin `ids`).
5. **Resolve** - when a required parameter is missing but derivable, the agent derives it. The weather route needs coordinates, so the agent searches for a geocoding service, calls it with the place name, and binds the result. That is a real second service, discovered the same way as the first.
6. **Call** - `POST /call` with `query`, `path_params`, `body`. Non-2xx, an empty body, or a body that is only timing metadata is a failure. The next candidate is tried and the fall-through is shown with its reason.
7. **Compose and gate** - the answer quotes what each service returned with a citation per service, and a number gate checks every number in the answer against the evidence.

## How Produck is used

- `POST /search` twice per need: once for providers, once for routes inside a provider. This is the discovery engine; nothing in the code contains a provider list.
- `GET /routes/{id}` for the schema, because the search result only carries required parameters and the useful optional ones live in the full schema.
- `POST /call` for every execution, including the geocoding lookup the agent adds for itself.
- `GET /services` once per run to learn which providers have routes this account can call without connecting a credential.

Three API facts shaped the build and are worth passing on:

- `path_params` is a separate key on `/call`. Path parameters sent inside `query` fail validation with `path_params.x missing`.
- Values are type-checked: the weather route rejects a numeric latitude and wants a string.
- Managed routes return `401 unauthenticated_access` until the provider is connected in the Produck account, and every AI provider in the catalogue is in that group. 17 of 55 providers have public routes.

## What is real, and what is not

Real: every call in the trace, every latency, every failure, the recorded runs, the number gate. The recorded pages are saved from actual runs against the live API.

Not real: there is no hosted live URL. The Produck API sends no CORS headers, so a static page cannot call it, and this build is a Node server rather than a hosted service. The try-it artifact is a recorded run you can read, plus the repo, which runs with one command and a Produck key.

Deliberately deterministic: planning, selection and composition are rule-based rather than model-driven, because the hosted model's free tier (30 replies a day per network) cannot carry a demo and every model provider in the catalogue needs a credential this account has not connected. An optional model layer exists behind `MODEL_ENDPOINT` and `MODEL_KEY` and is used only for phrasing; the default path needs no model.

## Honest limits

- Two to three services per goal.
- Selection is lexical plus catalogue ranking, not reasoning. It is strong on weather, currency conversion, registry lookups and encyclopedia lookups, and weak where a goal needs world knowledge to disambiguate.
- The answer quotes returned fields. It does not judge which "Infosys" the registry returned.
- Routes needing an opaque id, an unspecified date range, or a request body shape are skipped and shown as skipped rather than guessed at.

## AI disclosure

Built with AI assistance: an AI agent wrote the code, ran the tests against the live Produck API, recorded the runs and wrote this document. The user provided the Produck account, the design constraints and the decisions about what to ship.
