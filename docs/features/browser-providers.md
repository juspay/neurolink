---
title: "Browser Providers and Browser Tools"
description: Opt-in tools that let an agent drive a real browser through a local Playwright Chromium, any CDP endpoint, or a browser backend you register
keywords: [browser, playwright, cdp, chromium, tools, agent, provider, registry]
---

# Browser Providers and Browser Tools

> **Status**: Experimental | **Availability**: SDK only (Node.js)

## Overview

`createBrowserTools()` returns a set of tools that let a model open pages,
read them as an accessibility outline, click, type and take screenshots. The
tools run on a **browser provider**:

| Provider           | What it drives                                         | Needs                                   |
| ------------------ | ------------------------------------------------------ | --------------------------------------- |
| `playwright-local` | A Chromium launched on this machine (default)          | `playwright` + `npx playwright install` |
| `cdp`              | Any browser already running with a DevTools websocket  | `playwright` (or `playwright-core`)     |
| a registered name  | Your own backend, added with `registerBrowserProvider` | whatever your factory needs             |

The tools are **opt-in**. They are not part of the built-in agent tools; you
register them yourself:

```typescript
import { NeuroLink, createBrowserToolkit } from "@juspay/neurolink";

const neurolink = new NeuroLink();
const browser = createBrowserToolkit();
neurolink.registerTools(browser.tools);

try {
  const result = await neurolink.generate({
    input: {
      text: "Open https://example.com and tell me what the page is about.",
    },
  });
  console.log(result.content);
} finally {
  await browser.close(); // closes every session and the browser
}
```

`playwright` is an **optional peer dependency** (1.48 or newer). It is loaded
with a dynamic import the first time a tool needs a browser; when it (or its
browser binary) is missing, the tool returns an error naming the install
command instead of throwing. Installs that never open a browser are
unaffected.

## Tools

Every tool returns `{ success: true, ... }` or `{ success: false, error }`; none
throws.

| Tool                   | Input                                               | Returns                                                                        |
| ---------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------ |
| `browserOpen`          | `url`, `sessionId?`                                 | `sessionId`, `url`, `title`, `status`                                          |
| `browserSnapshot`      | `sessionId`, `maxChars?`                            | `snapshot` (outline text), `refs`, `truncated`, `url`, `title`                 |
| `browserClick`         | `sessionId`, `ref` or `selector`                    | `url`, `title` after the click                                                 |
| `browserType`          | `sessionId`, `ref` or `selector`, `text`, `submit?` | `url`, `title`                                                                 |
| `browserScreenshot`    | `sessionId`, `fullPage?`, `path?`                   | `path`, `width`, `height`, `bytes` (the PNG is written to disk, never inlined) |
| `browserInspectStyles` | `sessionId`, `selectors?`                           | computed styles (only registered with `allowInspectStyles: true`)              |
| `browserEvaluate`      | `sessionId`, `expression`                           | JSON of the result (only registered with `allowEvaluate: true`)                |
| `browserClose`         | `sessionId`                                         | `closed: true`                                                                 |

A call is cancelled by the `abortSignal` of its tool context (the signal
`generate()`, `stream()` and `executeTool()` pass down): the tool returns
`{ success: false }` at once, and a session that the cancelled `browserOpen`
was creating is closed rather than left behind.

### Snapshots and refs

`browserSnapshot` returns an outline such as:

```
- navigation "Primary"
  - link "Home" [ref=e1] -> /
  - link "Pricing" [ref=e2] -> /pricing
- main
  - heading "Welcome" [level=1]
  - textbox "Search terms" [ref=e3]
  - button "Go" [ref=e4]
```

Interactive elements carry a `[ref=eN]`; pass that ref to `browserClick` or
`browserType`. Refs are reassigned on every snapshot, so take a new snapshot
after the page changes. Hidden elements (`display: none`, `hidden`,
`aria-hidden`) are left out.

Text fields show their current value as `[value="…"]`. The value of a
password field, and of any field whose `autocomplete` marks it as a payment
card (`cc-*`), password or one-time code, is never echoed: a filled one shows
`[value hidden]`.

### Computed-style inspection

`browserInspectStyles` (off unless `allowInspectStyles: true`) reports, for
each selector (default `body`, `h1`, `h2`, `h3`, `p`, `a`, `button` and the
primary `nav`), the number of matches and the first match's computed `color`,
`background-color`, `font-family`, `font-size`, `font-weight`, `line-height`
and `border-radius`. It also returns the page's `:root`/`html` CSS custom
properties with their computed values, its `@font-face` rules and the fonts
actually loaded. It is useful for checking that a page renders with the styles
it is meant to have.

## Configuration

```typescript
import { createBrowserToolkit } from "@juspay/neurolink";

const browser = createBrowserToolkit({
  provider: "playwright-local", // a name, or a provider config (see below)
  maxSessions: 4, // open sessions at once (default 4)
  sessionIdleTimeoutMs: 300_000, // close a session unused this long (default 5 min; 0 = never)
  allowPrivateNetwork: false, // block loopback/private targets (default)
  allowEvaluate: false, // register browserEvaluate (default false)
  allowInspectStyles: false, // register browserInspectStyles (default false)
  navigationTimeoutMs: 30_000,
  actionTimeoutMs: 10_000,
  screenshotDir: "/var/tmp/my-agent-shots", // screenshots must resolve inside it
  snapshotMaxChars: 20_000,
});

neurolink.registerTools(browser.tools);
// ...
await browser.close(); // closes every session and the provider
```

`createBrowserToolkit` never throws; a bad provider name or config comes back
as the error of the first tool call. `createBrowserTools(config)` is
`createBrowserToolkit(config).tools`.

When `maxSessions` are open, `browserOpen` without a `sessionId` fails with an
error that lists the open session ids, so the model can reuse or close one.

Without `screenshotDir`, screenshots go to a fresh private directory under the
OS temp dir, created on the first screenshot. It is not deleted for you. A
`path` that resolves outside the directory, directly or through a symbolic
link, is refused.

### Lifecycle and process exit

A session closes on `browserClose`, on the idle timeout, on
`toolkit.close()`, and on `closeAllBrowserSessions()` (which closes every
toolkit in the process). When a toolkit's last session closes, its provider
lets go of the browser — `playwright-local` quits Chromium, `cdp` disconnects
— and launches or reconnects on the next `browserOpen`. So a toolkit with no
open session does not keep the Node.js process alive.

A session that is still open does. Close the toolkit (as in the example
above) or call `closeAllBrowserSessions()` before you expect the process to
exit; otherwise it stays up until the idle timeout has closed the last
session.

The SDK installs no signal handlers. Playwright itself closes a Chromium it
launched on `SIGINT`, `SIGTERM` and `SIGHUP`. If you attach to a remote
browser and want its contexts closed on a signal, call
`closeAllBrowserSessions()` from your own handler.

### `playwright-local`

```typescript
{ name: "playwright-local", headless: true, executablePath?: string, channel?: "chrome", launchArgs?: string[], viewport?, userAgent? }
```

One Chromium is launched on first use; each session is its own browser
context (separate cookies and storage).

### `cdp`

```typescript
{ name: "cdp", wsEndpoint: "ws://127.0.0.1:9222/devtools/browser/<id>", headers?: Record<string, string> }
```

Attaches with `chromium.connectOverCDP`. Closing the toolkit closes the
contexts it created and disconnects; the browser itself keeps running. Use
`headers` to authenticate against a hosted browser service.

### Your own provider: `registerBrowserProvider`

Any other backend — a hosted browser farm, a sandboxed machine, a browser
behind your own gateway — plugs in as a registered provider:

```typescript
import {
  createBrowserToolkit,
  registerBrowserProvider,
  type BrowserProvider,
} from "@juspay/neurolink";

registerBrowserProvider("my-farm", async (config) => {
  // Load anything heavy here, with a dynamic import.
  const { chromium } = await import("playwright");
  const region = String(config.options?.region ?? "eu");
  const endpoint = await leaseBrowser(region); // your service
  let browser = await chromium.connectOverCDP(endpoint);

  const provider: BrowserProvider = {
    name: "my-farm",
    async createSession() {
      if (!browser.isConnected()) {
        browser = await chromium.connectOverCDP(await leaseBrowser(region));
      }
      const context = await browser.newContext({ serviceWorkers: "block" });
      const page = await context.newPage();
      return { page, context, close: () => context.close() };
    },
    onIdle: () => browser.close(), // optional: no session is open any more
    onActive: () => {}, // optional: a session is about to open
    close: () => browser.close(),
  };
  return provider;
});

const browser = createBrowserToolkit({
  provider: { name: "my-farm", options: { region: "us" } },
});
```

- The factory receives the provider config (`name`, `options`, `viewport`,
  `userAgent`) and returns a `BrowserProvider`, or a promise of one.
- `createSession()` returns `{ page, context, close }`. `page` and `context`
  are Playwright's `Page` and `BrowserContext`, or objects with the same
  methods the tools use (`goto`, `url`, `title`, `evaluate`, `click`, `fill`,
  `press`, `screenshot`, `waitForLoadState`, `close`; `newPage`, `route`,
  `routeWebSocket`, `on`, `close`).
- The built-in names `playwright-local` and `cdp` cannot be registered over:
  that throws. Registering a custom name again replaces its factory for
  toolkits created afterwards. `unregisterBrowserProvider(name)` removes one,
  and `listBrowserProviders()` lists the built-in names followed by the
  registered ones.
- Under the default network policy a session whose context cannot route
  requests and WebSockets is refused (see below).

## Network policy

`browserOpen` always refuses URLs that are not http(s). Unless
`allowPrivateNetwork: true`, it also refuses any host that is, or resolves to,
a loopback, private, link-local, CGNAT or other reserved address (the same
range list as the SDK's SSRF guard), and each session gets a request guard:

- **Requests** — navigations, frames and sub-resources to such hosts are
  aborted before they are sent.
- **WebSockets** to such hosts are refused.
- **Service workers** are blocked in every session the built-in providers
  open, because their requests bypass interception.
- **Redirects** — Playwright does not let a route handler stop a redirect
  hop, so a hop to a blocked host cannot be prevented from being sent. The
  guard sees it, the page is reset to `about:blank`, and the tool call fails;
  nothing the hop loaded is returned. The request itself may have reached the
  host. If that matters, do not point the tools at untrusted pages from a
  network position that can reach sensitive services; run the browser
  somewhere that cannot.
- **Fail closed** — if a browser cannot route requests and WebSockets (an
  engine without interception, Playwright older than 1.48, a custom provider
  whose context lacks them), `browserOpen` refuses the session. Set
  `allowPrivateNetwork: true` to use such a browser without the guard.

Two limits to know:

- **The check runs in the SDK process, not in the browser.** Host names are
  resolved on the machine running NeuroLink. For a remote browser (`cdp`, or
  a registered provider) that is a different network position: a name can
  resolve differently there, and addresses that are private from the
  browser's side cannot be recognised here beyond the reserved ranges. Treat
  the policy as protecting the SDK host's network; isolate a remote browser
  at its own network layer.
- **Verdicts are cached for 30 seconds per origin**, and the browser resolves
  names itself, so a name that changes its answer between the check and the
  connection (DNS rebinding) is not fully excluded.

## Testing

`pnpm run test:browser-providers` runs an offline suite: a local Chromium, a
loopback fixture site (also reached as a "public" origin through
`--proxy-server`, for the request-guard cases) and a browser-less registered
provider. Browser cases skip when no Chromium binary is found; set
`BROWSER_TEST_CHROMIUM` to use a specific one.
