# Product

## Platform

web

## Stack

delegated: SvelteKit 2 / Svelte 5 single-page app (`@sveltejs/adapter-static`,
SPA fallback, `ssr = false`) built on `@juspay/svelte-ui-components` 4.57+ and
its `theme-dark.css`. SvelteKit was chosen because `landing/` and the component
library itself are SvelteKit projects, and the dashboard needs client-side
routing across a dozen surfaces. No Tailwind: the library is CSS-custom-property
driven and the app theme must flow through its tokens.

The built app is served by the NeuroLink server itself (`neurolink serve
--dashboard`, Hono adapter first), same origin as the API, and ships inside the
`@juspay/neurolink` package under `dist/dashboard/`. There is no separate
front-end host, no CORS and no key in the page.

## Users

Engineers and product people in the organisation that runs the server, signed
in with Google (the allowlist of domains and emails is operator-configured),
sitting at a laptop browser, who want to try what NeuroLink
can do without writing SDK or CLI code: send prompts across providers, build
and save an agent with tools and MCP servers, ask a decision model typed
questions, compare speech-to-text engines live, or generate media. They arrive
curious or evaluating, often with a specific capability in mind, and want a
working result in minutes.

A second audience is the NeuroLink team itself, using the dashboard
to demo the platform and to exercise features end to end.

## Product Purpose

The NeuroLink Dashboard is the browser UI of the NeuroLink server. It exposes
the whole platform — the four inference types (`generate`, `stream`, `decide`,
`transcribe`), every configured provider, tools and MCP, memory, RAG, media
generation, workflows, evaluation and observability — behind one Google sign-in.

Success: a signed-in person goes from an empty screen to a saved, runnable agent,
a calibrated decision, or a live transcript without reading documentation, and
every action they take is a real call into the same server routes the SDK and
CLI use.

## Positioning

It is the only UI that drives the real NeuroLink runtime rather than a mock of
it: the same `NeuroLink` instance, the same routes, the same provider catalog,
the same degradation contract. Decisions (`decide`) and speech (`transcribe`) are
first-class surfaces next to chat, not add-ons — no neighbouring playground
offers typed, calibrated decisions across eight decision providers or
engine-by-engine STT comparison with a decision-guarded correction layer.

## Operating Context

- Runs as part of `neurolink serve --dashboard` on one host. The dashboard
  replaces the need for a second static server.
- Authentication is Google OIDC (Authorization Code + PKCE). A session cookie
  identifies the user to every route; the existing `perUserAuth` scoping of
  memory and agent routes applies.
- Provider keys: the server's own ("house") keys are shared, with an
  optional daily budget per user; a user may add their own provider keys in
  Settings (encrypted at rest, sent as per-request `credentials`), which lifts
  the cap for calls made with those keys.
- Voice engines are whatever STT providers the server is configured with, plus
  Whistle (bundled, runs in the browser or on the server). The decision provider used by correction is
  whatever `resolveDefaultDecisionProvider()` finds.
- `examples/voice-bench` (React + MUI) stays in the repository as a demo. The
  dashboard's Voice section must contain all of it — Live captions, Files,
  Dictionary, Speak — rebuilt on Svelte UI components.
- Storage is the already-bundled `@electric-sql/pglite` (file-backed, in-process
  Postgres, also the RAG pgvector store). Redis is optional for sessions.

## Capabilities and Constraints

Surfaces in the first version:

1. **Home** — provider health, today's usage against budget, recent sessions and
   agents, quick actions.
2. **Chat playground** — streaming chat; provider and model picker; thinking
   level; structured output (JSON schema); file and image attachments; tool
   policy (built-in, MCP, skills); tool-call log; human-in-the-loop approvals;
   conversation memory sessions.
3. **Agents** — create, edit, save and run agents (name, system prompt, model,
   temperature, tools, MCP servers, skills, knowledge collections, HITL
   settings); expose an agent as a tool; advanced: networks and orchestration.
4. **Tools & MCP** — list, search and execute tools; add, reconnect and inspect
   MCP servers (http/sse/websocket for every user; stdio only for operators);
   skills.
5. **Memory** — sessions list, inspect, export, clear.
6. **Decide** — state editor, typed question builder (boolean, choice, score,
   value), decision provider picker with `decisionLimits`, media attachment where
   the provider reads it, calibrated results.
7. **Voice** — Live (microphone, endpointing, engine select, live captions),
   Files (batch transcription, engine comparison), Dictionary (decision-guarded
   correction and dictation formatting), Speak (TTS voices and synthesis).
8. **Knowledge (RAG)** — per-user collections, chunking strategy, retrieval
   test, attach to chat and agents.
9. **Media** — image, video, music, avatar and PPT generation with job status
   and a gallery.
10. **Workflows** — ensemble, judge, fallback, consensus, adaptive.
11. **Evaluate** — score a response with the RAGAS scorers and presets.
12. **Usage & traces** — cost and token charts per provider/model, spans and
    traces, provider health.
13. **Settings** — profile, own provider keys, defaults, theme, budget status.

Two modes of use: **Explorer** is the default — roomy, every surface
explains itself, a "show as code" snippet next to every action. **Developer
mode** is a persisted toggle — compact density, teaching copy hidden, advanced
controls shown. Anything confusing or rarely needed lives under an **Advanced**
section of its surface or in Settings, never in the default view; no feature is
dropped to achieve that.

Constraints:

- Repository conventions are binding: all exported types in `src/lib/types/`
  with a `Dashboard*` prefix, `type` never `interface`, barrel imports, dynamic
  imports for optional dependencies, end-to-end tests only (the suite drives the
  built CLI).
- Web users never get filesystem tools (`NEUROLINK_DISABLE_BUILTIN_TOOLS` stays
  on for the dashboard process) and cannot register stdio MCP servers; both
  would run code on the host.
- Everything the UI shows must map to a real SDK option; no decorative
  controls.
- Where a feature fails open (no decision provider, no STT key, budget spent)
  the UI says so and says why — the degradation contract is visible, never
  silent.
- The static-file mount is new to the server adapters; Hono is the first and
  required adapter. Express, Fastify and Koa may follow.
- Multi-instance deployment is out of scope: pglite is single-host.

Terminology: "provider" (an AI backend), "model", "agent" (a saved
configuration), "session" (a conversation), "decision provider", "engine" (an
STT backend), "collection" (a RAG corpus), "house keys" vs "own keys".

## Brand Commitments

- Name: **NeuroLink**. The existing mark and logos are to be reused:
  `examples/voice-bench/public/neurolink-mark.svg` (the live mark),
  `docs-site/static/img/logo-light.svg` / `logo-dark.svg`,
  `landing/static/icons/logo-512.svg`, favicons in `landing/static/`.
- Component library: `@juspay/svelte-ui-components`.
- Only the logo mark and its colours are pinned.
- Visual direction: the category standard, played straight — clean, simple and
  modern, in NeuroLink's own palette (marine `#0190e0` / `#016fb9` as the single
  accent, graphite `#353531` from the mark, signal orange only for warnings),
  Inter-class UI type, light and dark. No themed motif or signature ornament.
- Anti-goals: must not read as a generic SaaS admin template; must
  not read as a ChatGPT / Claude.ai clone; must never hide what is really
  happening (provider, model, tokens, cost, fallbacks, degradation stay
  visible); no motion that does not carry information.

## Evidence on Hand

- The live provider and model catalog from the running server
  (`/api/agent/providers`), the decision provider roster, the STT descriptor
  list, the skills store.
- Feature documentation under `docs/features/` (70+ pages) and the generated API
  reference under `docs/api/`.
- Working STT flows in `examples/voice-bench/`.
- Absent, and not to be fabricated: testimonials, customer logos, benchmarks,
  accuracy or latency figures for any provider or engine, pricing claims beyond
  what `pricing.ts` records.

## Product Principles

1. **Real calls, real options.** Every control is an SDK option; every result is
   the server's answer. The dashboard is a window on the runtime, not a demo of
   one.
2. **Fail open, say why.** Degraded paths behave as the SDK does and the UI
   names the reason (no decision provider, cap reached, engine offline).
3. **Cost-aware by default.** Budget, tokens and cost are always one glance away;
   own keys are a first-class path, not a hidden setting.
4. **One origin, no secrets in the page.** Auth is a cookie; keys live
   encrypted on the server; the browser never sees a provider key.
5. **Operate mode.** People come to finish a task. Scanability, consistency and
   keyboard reach outrank spectacle; the brand lives in precise details and in
   the live voice surfaces where motion carries information.

## Accessibility & Inclusion

Keyboard-complete, WCAG 2.2 AA contrast in both themes, `prefers-reduced-motion`
honoured (the component library does this; the app's own motion must too). Live
captions and dictation are themselves accessibility features and must remain
readable at a distance: large, high-contrast transcript text with interim and
final states distinguishable without colour alone.
