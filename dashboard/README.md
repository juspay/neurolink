# NeuroLink Dashboard

The browser UI of the NeuroLink server: a SvelteKit static SPA built on
`@juspay/svelte-ui-components`, served by `neurolink serve --dashboard` on the same origin as the API.
Product scope and principles live in [PRODUCT.md](PRODUCT.md).

## Run

```sh
pnpm install
pnpm run mock          # stand-in API on :8799 (no Google, no provider keys; synthetic numbers)
pnpm run dev:mock      # Vite on :5180, proxying /api and /v1 to the mock
# or, against a real server:
NEUROLINK_URL=http://127.0.0.1:8788 pnpm dev
pnpm run check         # svelte-check + the design-token gate
pnpm run build         # the design-token gate, then the static build into build/
```

## The one rule: design values live in `src/styles/tokens.css`, nowhere else

`src/styles/tokens.css` is the single file that defines the look: brand palette, light and dark
roles, type scale, space, radii, elevation, motion, layers, and the bridge that expresses the
component library's `--button-*` / `--input-*` / `--table-*` … variables in those tokens. A revamp
of the UI is an edit to that file.

Everything else — `src/styles/base.css` and every component `<style>` block — may only **consume**
tokens through `var(--nl-*)`. `scripts/check-css-tokens.mjs` enforces this and runs before every
build (`pnpm run build`) and in `pnpm run check`; a violation fails the build. It refuses, outside
`tokens.css`:

| class        | refused                                                                         |
| ------------ | ------------------------------------------------------------------------------- |
| `colour`     | hex, `rgb()`/`hsl()`/`oklch()`…, named colours                                   |
| `font`       | a `font-family` / `font` whose family is not `var(--nl-font-*)`                  |
| `type-size`  | a `font-size` that is not `var(--nl-text-*)` or `inherit`                        |
| `shadow`     | a `box-shadow` / `text-shadow` / `drop-shadow()` that is not `var(--nl-shadow-*)` |
| `motion`     | literal durations (`200ms`, `1.6s`) or `cubic-bezier()` in transitions/animations |
| `layer`      | a literal `z-index`                                                              |
| `radius`     | a `border-radius` other than tokens, `0` or `50%`                                |
| `token-def`  | a `--nl-*` property defined anywhere but `tokens.css`                            |
| `stylesheet` | any `.css` file besides `tokens.css` and `base.css`; any `@import`               |
| `inline`     | a colour or font literal in a markup `style="…"` attribute                       |

Structural sizes (`width: 28px` for an avatar, `height: 6px` for a meter) are allowed and listed as
warnings with `--verbose`, so drift from the `--nl-space-*` scale stays visible without blocking.

When a value is genuinely not a design decision (the reduced-motion kill switch in `base.css` is the
one example today), append `/* tokens-ok: <reason> */` to that line; the gate prints every accepted
exception so reviews see them. Needing a new colour, size or duration means adding a token, not an
exception.

Component-local custom properties that only *route* tokens (`--bg: var(--nl-ok-soft)` inside a
pill) are fine: they carry no value of their own.

## The other rules, also enforced: `scripts/check-conventions.mjs`

Runs with the token gate (`pnpm run gates`, part of `check` and `build`). It fails on:

| class          | refused                                                                                     |
| -------------- | ------------------------------------------------------------------------------------------- |
| `interface`    | any `interface` declaration — `type` only                                                   |
| `any`          | explicit `any`                                                                              |
| `console`      | `console.log/debug/info` in app code                                                        |
| `api-boundary` | `fetch(` or a `"/api/…"` string outside `src/lib/api` — one typed client owns every server call |
| `css-import`   | a stylesheet import anywhere but `routes/+layout.svelte`                                    |
| `raw-svg-icon` | an inline `<svg>` in a component — icons come from `AppIcon` + `src/lib/icons.ts`            |

`// conventions-ok: <reason>` on a line accepts one exception, printed on every run.

## Layout

```
src/
├── styles/tokens.css        the design system (the only file with design values)
├── styles/base.css          reset + element styles, tokens only
├── app.html                 pre-paint theme/density bootstrap (localStorage nl.theme / nl.density)
├── lib/api/                 typed same-origin client; one object per server route group
├── lib/state/               rune stores: session (who, budget), preferences (theme, density), catalog
├── lib/components/shell/    AppShell, Rail, TopBar, BudgetMeter
├── lib/components/common/   Panel, PageHeader, Notice, EmptyPanel, StatusPill, ShowAsCode, AppIcon
├── lib/components/<surface>/ one folder per surface (home, settings, chat, …)
├── lib/icons.ts             the icon set (authored stroke SVGs; the library ships none)
├── lib/nav.ts               information architecture: Work and Platform groups
└── routes/                  one folder per surface; +layout.svelte holds the sign-in gate
dev/mock-api.mjs             stand-in for the server's dashboard routes; auto-loads every dev/mock-<name>.mjs
                             that exports handle(req, res, url, body) (platform, decide, traces, …)
scripts/check-css-tokens.mjs the design-token gate
COMPONENTS.md                cheat sheet of the component library's props, events and CSS variables
```

Wire types are imported type-only from the server's `src/lib/types/dashboard.ts` via the
`@nl-types` alias — one source of truth, erased at build time.

Theme is `data-theme="light|dark"` on `<html>`; Developer mode is `data-density="compact"`. Both are
applied before first paint by `app.html` and afterwards by `lib/state/preferences.svelte.ts`.
