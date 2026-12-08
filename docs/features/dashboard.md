---
title: NeuroLink Dashboard
description: The browser UI of the NeuroLink server — Google sign-in, every inference type (generate, stream, decide, transcribe), agents, tools and MCP, memory, knowledge, media, workflows, evaluation and usage, served by `neurolink serve --dashboard` on the same origin as the API.
keywords: dashboard, ui, google sso, oidc, serve, agents, decide, transcribe, budget, own keys, svelte
---

# NeuroLink Dashboard

The dashboard is the NeuroLink server's own browser UI. It is a single-page app
built with Svelte 5 and `@juspay/svelte-ui-components`, shipped inside the
`@juspay/neurolink` package, and mounted by the server itself:

```bash
neurolink serve --dashboard --port 8788
# → http://127.0.0.1:8788/  (the UI)  ·  http://127.0.0.1:8788/api/…  (the same API the SDK and CLI use)
```

Everything the UI does is a real call into the same `NeuroLink` instance and the
same routes the SDK and CLI use. There is no mock layer: a chat turn is
`generate()` / `stream()`, a decision is `decide()`, a transcript is
`transcribe()`, and the degradation contract is visible on screen — when a
decision provider or an STT key is missing, the UI says so and says why.

## What is in it

| Surface         | What you can do                                                                                                                                                                                                     | Server routes                                                                |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| **Home**        | Provider roster by inference kind with health, today's cost against your budget, recent sessions, saved agents, quick starts.                                                                                       | `/api/dashboard/catalog`, `/api/dashboard/usage`, `/api/memory/sessions`     |
| **Chat**        | Streaming chat across any configured provider and model; thinking level, structured output (JSON schema), file and image attachments, tool policy, tool-call log, human-in-the-loop approvals, conversation memory. | `/api/dashboard/chat` (SSE), `/api/dashboard/hitl/:id`                       |
| **Agents**      | Create, edit, save and run agents (system prompt, model, temperature, tools, MCP servers, skills, knowledge collections, HITL); expose an agent as a tool.                                                          | `/api/dashboard/agents*`                                                     |
| **Decide**      | One `state`, typed questions (`boolean`, `choice`, `score`, `value`), a decision-provider picker that shows `decisionLimits`, media where the provider reads it.                                                    | `/api/dashboard/decide`                                                      |
| **Voice**       | Live captions from the microphone, file transcription with engine comparison, the decision-guarded dictionary correction and dictation formatting, speech.                                                          | `/api/agent/transcribe`, the transcription WebSocket, `/api/dashboard/tts/*` |
| **Knowledge**   | Per-user collections of documents, chunking strategy, retrieval test, attach to chat and agents.                                                                                                                    | `/api/dashboard/knowledge/*`                                                 |
| **Media**       | Image, video, music, avatar and PPT generation with job status and a gallery.                                                                                                                                       | `/api/dashboard/media/*`                                                     |
| **Workflows**   | Ensemble, judge, fallback, consensus and adaptive runs.                                                                                                                                                             | `/api/dashboard/workflows/*`                                                 |
| **Evaluate**    | Score a response with the RAGAS scorers and presets.                                                                                                                                                                | `/api/dashboard/evaluate*`                                                   |
| **Tools & MCP** | List, search and (operators) execute tools; add, reconnect and inspect MCP servers; skills.                                                                                                                         | `/api/tools/*`, `/api/mcp/*`, `/api/agent/skills*`                           |
| **Memory**      | Sessions: inspect, export, clear.                                                                                                                                                                                   | `/api/memory/*`                                                              |
| **Usage**       | Your cost and tokens per provider and model, provider health; raw spans and logs open in OpenObserve and Langfuse instead of being shown here.                                                                      | `/api/dashboard/usage`, `/api/dashboard/traces`                              |
| **Analytics**   | Operators: users (DAU/WAU/MAU, new), requests, dictations, errors and cost with deltas; usage by surface, provider, app and OS; voice latency and engines; STT evaluation quality; error groups; top users.         | `/api/dashboard/admin/analytics/*`                                           |
| **Settings**    | Your own provider keys, defaults, theme, Developer mode, budget status.                                                                                                                                             | `/api/dashboard/keys*`, `/api/dashboard/budget`                              |

Every surface carries a **Show as code** snippet with the equivalent SDK call
and CLI command, so the dashboard doubles as a teaching surface for the package.

Two ways to use it: **Explorer** is the default — roomy, every surface explains
itself. **Developer mode** (the switch in the top bar) is compact, hides the
teaching copy and reveals the advanced controls. Anything confusing or rarely
needed lives under an _Advanced_ section of its surface or in Settings; no
feature is dropped to get there.

## Sign-in

Sign-in is Google (OpenID Connect, Authorization Code + PKCE). The server
verifies the ID token against Google's JWKS and admits a person when the
account's Google Workspace domain (`hd`) is in the allowed domains **or** the
email is in the allowed emails (`NEUROLINK_DASHBOARD_ALLOWED_DOMAINS`,
`NEUROLINK_DASHBOARD_ALLOWED_EMAILS`).

The session is an opaque id in an `HttpOnly; Secure; SameSite=Lax` cookie,
stored in memory, or in Redis when `REDIS_URL` is set. The cookie identifies the
person to every route, so the per-user scoping of the memory and agent routes
([`perUserAuth`](/docs/features/memory)) applies automatically, and mutating
requests from the browser must carry an `Origin` matching the dashboard's public
URL (CSRF).

Set up the OAuth client once in Google Cloud Console: an **OAuth client ID** of
type _Web application_, with
`<NEUROLINK_DASHBOARD_PUBLIC_URL>/api/auth/google/callback` as an authorised
redirect URI.

## Keys and budget

Two kinds of keys drive the dashboard's calls:

- **House keys** — the provider keys in the server's environment. Spend on them
  is recorded per person per UTC day. There is **no limit unless an operator
  sets one**: a server-wide default (`NEUROLINK_DASHBOARD_DAILY_BUDGET_USD`) or a
  per-person budget from the **Admin** page, which wins over the default
  (including "no limit"). With a limit the top bar shows a meter and a call past
  it is refused with `DASHBOARD_BUDGET_EXCEEDED`; without one only the spend is
  shown.
- **Own keys** — a person can add their own provider keys in Settings. They are
  encrypted at rest (AES-256-GCM, key derived from `NEUROLINK_DASHBOARD_SECRET`),
  never returned to the browser (only the last four characters), and sent as
  per-request [`credentials`](/docs/features/per-request-credentials) on calls to
  that provider. Calls on own keys do not count against the budget. A key for
  a keyed provider must carry the key itself: a base URL alone is refused, and
  a stored row without a key is treated as absent (the call runs on the house
  key, budgeted). A keyless provider (Ollama, LM Studio, llama.cpp, LiteLLM)
  is yours only with your own base URL, and the house key is never sent to a
  base URL a person chose. Bedrock and SageMaker take an AWS key pair, which an
  own key cannot carry, so they always run on the house account, and so do
  Vertex and Azure (Azure always calls the server's `AZURE_OPENAI_ENDPOINT`,
  so a person's key would be sent to the operator's resource). Besides the
  base URL, an own key may carry only `resourceName`, `deploymentName`,
  `apiVersion`, `accountId` and `region`.

Every chat, stream, decision, speech and transcription call by a signed-in
person — through the browser session or an app token — is recorded on their
usage ledger with its tokens and its cost from the pricing table, marked as
own-key or house-key. A stream is recorded once when it ends; a stream the
client abandons before its usage arrives is recorded with an estimate (the
input's and the streamed text's length). A house-key call on a model the
pricing table does not know is charged a placeholder rate (USD 3 / 15 per
million input / output tokens), so no model is free on the allowance. When a
call's fallback chain holds both an own key and a house key and the result
cannot say which served it, the spend is booked on the house key.

The browser never sees a provider key.

## Configuration

| Variable                                   | Required | Meaning                                                                                                                                                         |
| ------------------------------------------ | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NEUROLINK_DASHBOARD=1` or `--dashboard`   | yes      | Mount the dashboard.                                                                                                                                            |
| `NEUROLINK_DASHBOARD_GOOGLE_CLIENT_ID`     | yes      | OAuth client id (Web application).                                                                                                                              |
| `NEUROLINK_DASHBOARD_GOOGLE_CLIENT_SECRET` | yes      | OAuth client secret.                                                                                                                                            |
| `NEUROLINK_DASHBOARD_PUBLIC_URL`           | yes      | The origin people reach the dashboard on, e.g. `https://ai.example.com`; used for the redirect URI, cookies and CSRF.                                           |
| `NEUROLINK_DASHBOARD_SECRET`               | yes      | ≥ 32 random bytes; signs cookies and encrypts stored keys. Changing it invalidates sessions and stored keys.                                                    |
| `NEUROLINK_DASHBOARD_ALLOWED_DOMAINS`      | no       | Comma-separated Workspace domains. Set this or `NEUROLINK_DASHBOARD_ALLOWED_EMAILS`: with neither, the server does not start.                                   |
| `NEUROLINK_DASHBOARD_ALLOWED_EMAILS`       | no       | Comma-separated emails admitted regardless of domain.                                                                                                           |
| `NEUROLINK_DASHBOARD_OPERATORS`            | no       | Comma-separated emails that may run tools directly, add, reconnect and remove MCP servers (`stdio` included) and use the Admin page (`/api/dashboard/admin/*`). |
| `NEUROLINK_DASHBOARD_DAILY_BUDGET_USD`     | no       | Server-wide per-user house-key limit in USD per UTC day. Unset: no limit (per-user budgets come from Admin).                                                    |
| `NEUROLINK_DASHBOARD_APP_CLIENTS`          | no       | Extra client ids for app sign-in (`id` or `id:Name`, comma-separated); `vaani` is built in.                                                                     |
| `NEUROLINK_TELEMETRY_OTLP_ENDPOINT`        | no       | OTLP/HTTP base `/opentelemetry/v1/*` forwards apps' telemetry to (e.g. OpenObserve `http://127.0.0.1:5080/api/default`). Unset: 404.                            |
| `NEUROLINK_TELEMETRY_OTLP_HEADERS`         | no       | Headers for that target, `k=v,k2=v2` (values may be percent-encoded).                                                                                           |
| `NEUROLINK_DASHBOARD_DB`                   | no       | Data directory for the embedded database (users, keys, agents, usage). Default `~/.neurolink/dashboard`.                                                        |
| `NEUROLINK_DASHBOARD_STATIC_DIR`           | no       | Where the built UI lives. Default: the copy shipped in the package (`dist/dashboard`).                                                                          |
| `NEUROLINK_DASHBOARD_SESSION_TTL_SECONDS`  | no       | Session lifetime. Default 7 days (sliding).                                                                                                                     |
| `REDIS_URL`                                | no       | Store sessions in Redis instead of memory.                                                                                                                      |
| `NEUROLINK_DASHBOARD_MONITOR_TOKEN_SHA256` | no       | SHA-256 (hex) of an external watchdog's bearer token. Set: the token may read `GET /api/monitor/summary` from the LAN. See [Monitoring](#monitoring).           |

On a non-loopback host the server refuses to start with the dashboard enabled
unless the Google client, the public URL and the secret are all set — the same
posture as the API-key requirement for `neurolink serve` itself.

For local UI development on loopback only, `--allow-unauthenticated` together
with `--dashboard` enables `GET /api/auth/dev-login?email=<address>`, which mints
a session without Google. The route does not exist in any other configuration.

### Example

```bash
export NEUROLINK_DASHBOARD_GOOGLE_CLIENT_ID=…apps.googleusercontent.com
export NEUROLINK_DASHBOARD_GOOGLE_CLIENT_SECRET=…
export NEUROLINK_DASHBOARD_PUBLIC_URL=https://ai.example.com
export NEUROLINK_DASHBOARD_SECRET="$(openssl rand -base64 48)"
export NEUROLINK_DASHBOARD_ALLOWED_DOMAINS=example.com
export NEUROLINK_DASHBOARD_OPERATORS=ops@example.com

export ANTHROPIC_API_KEY=…            # house keys: whatever providers the host offers
export XOR_API_KEY=… XOR_BASE_URL=…    # a decision provider, so Decide and the correction guard work

neurolink serve --dashboard --host 0.0.0.0 --port 8788
```

## Security model

- **No filesystem tools for web users.** The dashboard process keeps NeuroLink's
  built-in file tools disabled (`NEUROLINK_DISABLE_BUILTIN_TOOLS`), exactly as
  `neurolink serve` does without `--enable-builtin-tools`.
- **Only operators run a tool directly.** A tool runs with the server's
  credentials and reaches whatever the server can reach, so
  `POST /api/tools/execute`, `POST /api/tools/:name/execute` and the MCP
  execute route answer 403 `DASHBOARD_FORBIDDEN` to a signed-in person who is
  not an operator. Tools a model calls during chat keep the chat's tool policy.
- **Only operators change MCP servers.** The MCP servers are one set shared
  by everyone on the server, so adding, reconnecting or removing one is refused
  with 403 `DASHBOARD_FORBIDDEN` for a signed-in person who is not in
  `NEUROLINK_DASHBOARD_OPERATORS`. A caller with a server API key keeps the
  older rule: HTTP, SSE and WebSocket servers, and `stdio` only with
  `NEUROLINK_SERVER_ALLOW_STDIO_MCP=1`.
- **Keys stay on the server.** House keys are environment variables; own keys
  are encrypted at rest and only ever decrypted into a per-request credentials
  slice.
- **One origin.** The UI and the API share a hostname, so there is no CORS and
  no token in the page; mutating requests are CSRF-checked by `Origin`.
- **Per-user data.** Agents, keys, usage and memory sessions are scoped to the
  signed-in user; another person's record is a 404, never a 403 that confirms it
  exists.

## Building and shipping

The UI is a separate project in `dashboard/` with its own lockfile (like
`landing/`). `pnpm run build:dashboard` installs its dependencies, builds the
SPA, and copies `dashboard/build/` to `dist/dashboard/`, which is listed in
`package.json` `files` and is what `neurolink serve --dashboard` serves by
default. Routes fall back to `index.html`; hashed assets under `/_app/immutable/`
are served with a one-year immutable cache header.

Development runs the UI on Vite with a proxy to a local server:

```bash
neurolink serve --dashboard --allow-unauthenticated --port 8788   # the API, loopback
pnpm --dir dashboard dev                                            # http://localhost:5180, /api and /v1 proxied to :8788
```

Design tokens live in one file, `dashboard/src/styles/tokens.css`: every
colour, size, radius, shadow, motion curve and z-index the UI uses, the dark
theme, Developer-mode density, and the bridge that expresses the component
library's variables in those tokens. Restyling the dashboard is an edit to that
file.

## Monitoring

`GET /api/monitor/summary` returns what an external watchdog needs to decide
alerts, as aggregates only:

- response counts per window (5 min, 15 min, 1 h, 24 h), including bodies
  refused as too large before routing;
- app events per window: dictations, lost dictations, empty results,
  per-version rows, latency percentiles against a 7-day baseline, crashes and
  other incidents labelled with a person's first name;
- sign-ins and forced sign-outs over 24 hours;
- server-side STT spans from the telemetry store;
- probes of the server's own dependencies: the Claude proxy, a five-token call
  to the writing model at most every 15 minutes, each configured STT endpoint,
  and the telemetry store.

It carries no dictated text, tokens or addresses. The whole summary is cached
for 60 seconds, and the probes for 5 minutes, so polling it costs the server
almost nothing.

Two callers may read it:

- **The monitor's token**, from the LAN only. Set
  `NEUROLINK_DASHBOARD_MONITOR_TOKEN_SHA256` to `printf %s "$TOKEN" | sha256sum`.
  The server keeps only the hash. A request carrying Cloudflare's tunnel headers
  gets 404. The same token may also post canary recordings to
  `POST /v1/audio/transcriptions`; every other route answers it with 403.
- **An operator's session**, from anywhere.

Everyone else gets 404. Thresholds, deduplication and notifications belong to
the watchdog, so the server never sends a notification itself.

## Testing

`pnpm run test:dashboard` is an end-to-end suite in the repository's style
(`defineSuite("dashboard", { offline: true })`): it starts a loopback OIDC
stand-in, spawns the built CLI with `--dashboard`, and drives the sign-in flow,
allowlist, CSRF, per-user scoping, own-key storage, budget and MCP policy over
HTTP. It needs a build (`pnpm run build`). `test/continuous-test-suite-dashboard-monitor.ts`
covers the monitor summary and its token.

## Related

- [Authentication providers](/docs/features/authentication-providers) — token validation for API callers, which the dashboard's cookie session complements.
- [Per-request credentials](/docs/features/per-request-credentials) — how own keys reach a provider.
- [The `decide` inference type](/docs/features/decide-inference-type) and [the `transcribe` inference type](/docs/features/transcribe) — the two surfaces that have no equivalent in other playgrounds.
- [Memory](/docs/features/memory) — the sessions the Chat surface records.

## Analytics and pagination

The dashboard shows **aggregates**, never raw records. Raw logs, spans and
app events live in OpenObserve (the telemetry store, proxied to operators at
`/openobserve/web/`); per-call STT evaluations live in Langfuse (the project the
collector exports to). Every figure on the Analytics page links to
the records behind it there, in a new tab.

`GET /api/dashboard/admin/analytics/{overview,usage,users,users/:id,voice,quality,quality/calls,errors,errors/groups}?range=24h|7d|30d`
answers operators only (403 for anyone else, 401 with no credential), is
computed on the server and cached for 60 s per (endpoint, range). The 24 h
range is bucketed by hour; 7 d and 30 d by UTC day with today last; every
figure carries the previous window of the same length. Each query to the
telemetry store times out after 8 s; a store that cannot be reached yields a
partial answer with `unavailable: ["openobserve"]` and `null` figures, never a 500.

| Figure                                                                                               | Source                                                                  |
| ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Requests, 5xx/429, surfaces, per-user requests                                                       | OpenObserve logs `default` (the server's access log)                    |
| Transcriptions, audio minutes, latency, engines, languages                                           | OpenObserve traces `default` (`stt.transcribe`, `stt.transcribeStream`) |
| Dictations, fallbacks, inserts, cancellations, app error events                                      | OpenObserve logs `vaani_events`                                         |
| App error logs, app versions, OS                                                                     | OpenObserve logs `vaani` and `vaani_events`                             |
| Users, new users, signed-in apps, cost, providers and models                                         | the dashboard store (users, usage ledger, app grants)                   |
| Disagreement, shadow-missing rate, worst calls                                                       | the STT evaluation collector, linked to Langfuse by trace id            |
| Dictation latency by step (connect, first text, engine, decision, rewrite, server, release to typed) | the dictation timings in the dashboard store's app events               |

Figures leave out callers that are not people: the external monitor
(`monitor`, including its canary recordings) is excluded from every count, and
active users count only people with an account, so the shared API key and dev
sign-ins never appear there. Live dictation streams are WebSockets and are not
in the access log, so "API requests" is broken down by kind (sign-in, app
reports, dashboard pages, transcriptions, agents, speech) rather than read as
usage. "Disagreement" is the word edit distance between two engines' text for
the same dictation (a reference engine and the app's own), divided by the first
engine's word count; it is not an accuracy score.

`/opentelemetry/v1/*` accepts OTLP/JSON only (gzip allowed); a protobuf export
is refused with 415. The destination stream is the signed-in app's client id
(`vaani` → `vaani_events`, …), or `apps` for any other caller; it is never read
from the payload, so `service.name` cannot steer an export into another stream.

App events reach `vaani_events` as OTLP/JSON with decimal attributes sent as
text: OpenObserve refuses an export that holds any `doubleValue`, and drops
every record in it. OpenObserve also discards records older than
`ZO_INGEST_ALLOWED_UPTO` (5 hours by default), so events from a period when
forwarding failed cannot be replayed unless that setting is raised.

Lists that can grow are read a page at a time: `?limit=` (default 50, at most 200) and `?cursor=` (opaque, from the previous page's `nextCursor`, absent on
the last page). `/api/dashboard/agents`, `/api/dashboard/apps` and
`/api/dashboard/admin/users` answer `{ items, nextCursor }` (agents and users
also take `?q=`); `/api/dashboard/admin/users/:id/events` is new;
`/api/dashboard/traces`, `/api/dashboard/admin/users/:id/telemetry`,
`/api/memory/sessions` and `GET /v1/evals/stt/events` keep their shapes and add
`nextCursor`.
