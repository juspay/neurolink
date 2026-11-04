#!/usr/bin/env tsx
import "dotenv/config";

/**
 * Continuous Test Suite — Browser providers
 *
 * Drives the opt-in browser tools exported from dist/index.js against a
 * loopback fixture site, a local Chromium (`playwright-local`, `cdp`) and a
 * registered browser-less provider. Declared `offline`: nothing leaves
 * loopback, so any failure is a FAIL. Browser cases SKIP when no Chromium is
 * installed; set BROWSER_TEST_CHROMIUM to point at one.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  NeuroLink,
  closeAllBrowserSessions,
  createBrowserProvider,
  createBrowserToolkit,
  createBrowserTools,
  listBrowserProviders,
  registerBrowserProvider,
  unregisterBrowserProvider,
} from "../dist/index.js";
import type {
  BrowserProvider,
  BrowserProviderConfig,
  BrowserProviderSession,
  BrowserToolResult,
  BrowserToolsMap,
} from "../dist/index.js";
import { assert, assertEqual, defineSuite, Skip } from "./helpers/harness.js";
import {
  PUBLIC_ORIGIN,
  chromeAlive,
  findChromium,
  launchChromeWithCdp,
  startFixtureSite,
  waitFor,
  type LaunchedChrome,
} from "./helpers/browserProvidersShared.js";

const { test, runSuite } = defineSuite("Browser providers", {
  offline: true,
  perTestTimeoutMs: 90_000,
});

type Ok = Extract<BrowserToolResult, { success: true }>;

async function call(
  tools: BrowserToolsMap,
  name: string,
  params: Record<string, unknown>,
  context?: unknown,
): Promise<BrowserToolResult> {
  const t = tools[name];
  assert(!!t, `tool ${name} is not registered`);
  return t.execute(params, context);
}

async function ok(
  tools: BrowserToolsMap,
  name: string,
  params: Record<string, unknown>,
): Promise<Ok> {
  const result = await call(tools, name, params);
  if (!result.success) {
    // The error text is ours (tool layer), not a provider payload.
    throw new Error(`${name} failed: ${result.error.slice(0, 200)}`);
  }
  return result;
}

const chromium = await findChromium();
const site = await startFixtureSite();
const shotDir = fs.mkdtempSync(path.join(os.tmpdir(), "nl-browser-shots-"));
let chrome: LaunchedChrome | undefined;

function needChromium(): string {
  if (!chromium) {
    throw new Skip(
      "no Chromium binary (run `npx playwright install chromium` or set BROWSER_TEST_CHROMIUM)",
    );
  }
  return chromium;
}

async function needChrome(): Promise<LaunchedChrome> {
  const exe = needChromium();
  if (!chrome) {
    chrome = await launchChromeWithCdp(exe);
  }
  return chrome;
}

function localKit(extra: Record<string, unknown> = {}) {
  return createBrowserToolkit({
    provider: {
      name: "playwright-local",
      executablePath: needChromium(),
    },
    allowPrivateNetwork: true,
    screenshotDir: shotDir,
    ...extra,
  });
}

/**
 * A toolkit under the default network policy whose Chromium reaches the
 * fixture as `PUBLIC_ORIGIN` (proxied) and as loopback (direct).
 */
function proxiedKit() {
  return createBrowserToolkit({
    provider: {
      name: "playwright-local",
      executablePath: needChromium(),
      launchArgs: [`--proxy-server=${site.url}`],
    },
    screenshotDir: shotDir,
    actionTimeoutMs: 1_500,
  });
}

/** A browser-less provider for the registry, pool and cancellation cases. */
function fakeProvider(
  log: string[],
  options: { gotoDelayMs?: number; guardable?: boolean } = {},
): BrowserProvider {
  return {
    name: "suite-fake",
    createSession: async () => {
      let current = "about:blank";
      const page: BrowserProviderSession["page"] = {
        goto: async (url) => {
          if (options.gotoDelayMs) {
            await new Promise((r) => setTimeout(r, options.gotoDelayMs));
          }
          current = url;
          return { status: () => 200 };
        },
        url: () => current,
        title: async () => "Fake title",
        evaluate: async () => {
          throw new Error("the fake page evaluates nothing");
        },
        click: async () => {},
        fill: async () => {},
        press: async () => {},
        screenshot: async () => Buffer.alloc(0),
        waitForLoadState: async () => {},
        close: async () => {},
      };
      const context: BrowserProviderSession["context"] = {
        newPage: async () => page,
        route: async () => {},
        close: async () => {},
      };
      log.push("session.open");
      return {
        page,
        context,
        close: async () => {
          log.push("session.close");
        },
      };
    },
    onIdle: () => {
      log.push("idle");
    },
    close: async () => {
      log.push("provider.close");
    },
  };
}

await runSuite(async () => {
  try {
    await cases();
  } finally {
    await closeAllBrowserSessions();
    await chrome?.stop();
    await site.close();
    fs.rmSync(shotDir, { recursive: true, force: true });
  }
});

async function cases(): Promise<void> {
  // ── Surface (no browser) ────────────────────────────────────────────────
  await test("exports and provider registry", async () => {
    for (const fn of [
      createBrowserTools,
      createBrowserToolkit,
      createBrowserProvider,
      closeAllBrowserSessions,
    ]) {
      assertEqual(typeof fn, "function", "export is not a function");
    }
    assertEqual(
      listBrowserProviders().join(","),
      "playwright-local,cdp",
      "provider list",
    );
  });

  await test("default tool set is opt-in: no evaluate, no task", async () => {
    const names = Object.keys(createBrowserTools()).sort();
    assertEqual(
      names.join(","),
      [
        "browserClick",
        "browserClose",
        "browserOpen",
        "browserScreenshot",
        "browserSnapshot",
        "browserType",
      ].join(","),
      "default tool names",
    );
    assert(
      "browserEvaluate" in createBrowserTools({ allowEvaluate: true }),
      "allowEvaluate does not add browserEvaluate",
    );
    const all = createBrowserTools({
      allowInspectStyles: true,
      allowEvaluate: true,
    });
    assert(
      "browserInspectStyles" in all,
      "allowInspectStyles does not add browserInspectStyles",
    );
    for (const t of Object.values(all)) {
      assert(
        typeof t.description === "string" && t.description.length > 10,
        `tool ${t.name} has no description`,
      );
    }
  });

  await test("tools return errors instead of throwing", async () => {
    const kit = createBrowserToolkit({ provider: "playwright-local" });
    try {
      const bad = await call(kit.tools, "browserOpen", {});
      assert(!bad.success && /Invalid input/.test(bad.error), "bad input");
      const proto = await call(kit.tools, "browserOpen", {
        url: "file:///etc/passwd",
      });
      assert(!proto.success && /http\(s\)/.test(proto.error), "file: allowed");
      const cdpByName = await call(
        createBrowserTools({ provider: { name: "cdp", wsEndpoint: "" } }),
        "browserOpen",
        { url: "https://example.com" },
      );
      assert(!cdpByName.success, "cdp without wsEndpoint did not fail");
      const unknown = await call(
        createBrowserTools({ provider: "no-such-provider" }),
        "browserOpen",
        { url: `${PUBLIC_ORIGIN}/` },
      );
      assert(
        !unknown.success && /Unknown browser provider/.test(unknown.error),
        "unknown provider did not fail as a tool error",
      );
    } finally {
      await kit.close();
    }
  });

  await test("private-network targets are blocked by default", async () => {
    const kit = createBrowserToolkit({ provider: "playwright-local" });
    try {
      for (const url of [
        `${site.url}/`,
        "http://localhost:9/",
        "http://169.254.169.254/latest/meta-data/",
        "http://10.0.0.1/",
        "http://[::1]/",
      ]) {
        const r = await call(kit.tools, "browserOpen", { url });
        assert(
          !r.success && /private-network policy/.test(r.error),
          `private target was not blocked (case ${url.split("/")[2]})`,
        );
      }
      assertEqual(kit.sessionIds().length, 0, "a blocked open left a session");
    } finally {
      await kit.close();
    }
  });

  // ── registerBrowserProvider (no browser) ───────────────────────────────
  await test("registerBrowserProvider plugs in a custom backend", async () => {
    const log: string[] = [];
    const seen: BrowserProviderConfig[] = [];
    let threw = false;
    try {
      registerBrowserProvider("cdp", () => fakeProvider(log));
    } catch (error) {
      threw = error instanceof Error && /built-in/.test(error.message);
    }
    assert(threw, "a built-in name was replaced");
    registerBrowserProvider("suite-fake", (config) => {
      seen.push(config);
      return fakeProvider(log);
    });
    try {
      assertEqual(
        listBrowserProviders().join(","),
        "playwright-local,cdp,suite-fake",
        "provider list after registration",
      );
      const kit = createBrowserToolkit({
        provider: { name: "suite-fake", options: { region: "eu" } },
        allowPrivateNetwork: true,
      });
      try {
        const opened = await ok(kit.tools, "browserOpen", {
          url: `${PUBLIC_ORIGIN}/a`,
        });
        assertEqual(opened.title, "Fake title", "custom provider title");
        assertEqual(opened.url, `${PUBLIC_ORIGIN}/a`, "custom provider url");
        assertEqual(seen.length, 1, "factory calls");
        assertEqual(
          JSON.stringify(seen[0]),
          JSON.stringify({ name: "suite-fake", options: { region: "eu" } }),
          "config handed to the factory",
        );
        await ok(kit.tools, "browserClose", { sessionId: opened.sessionId });
        assertEqual(
          log.join(","),
          "session.open,session.close,idle",
          "provider was not told it is idle",
        );
      } finally {
        await kit.close();
      }
      assertEqual(log.at(-1), "provider.close", "provider not closed");
    } finally {
      assert(unregisterBrowserProvider("suite-fake"), "unregister failed");
    }
    const gone = await call(
      createBrowserTools({ provider: "suite-fake" }),
      "browserOpen",
      { url: `${PUBLIC_ORIGIN}/a` },
    );
    assert(
      !gone.success && /Unknown browser provider/.test(gone.error),
      "unregistered provider still resolves",
    );
  });

  await test("a browser that cannot be guarded is refused (fail closed)", async () => {
    const log: string[] = [];
    registerBrowserProvider("suite-fake", () => fakeProvider(log));
    const kit = createBrowserToolkit({ provider: "suite-fake" });
    try {
      const r = await call(kit.tools, "browserOpen", {
        url: `${PUBLIC_ORIGIN}/a`,
      });
      assert(
        !r.success && /cannot be enforced/.test(r.error),
        "an unguardable session was opened under the default policy",
      );
      assertEqual(kit.sessionIds().length, 0, "refused session left open");
      assert(log.includes("session.close"), "refused session not closed");
    } finally {
      await kit.close();
      unregisterBrowserProvider("suite-fake");
    }
  });

  await test("a cancelled call returns at once and leaves no session", async () => {
    const log: string[] = [];
    registerBrowserProvider("suite-fake", () =>
      fakeProvider(log, { gotoDelayMs: 400 }),
    );
    const kit = createBrowserToolkit({
      provider: "suite-fake",
      allowPrivateNetwork: true,
    });
    try {
      const controller = new AbortController();
      const started = Date.now();
      setTimeout(() => controller.abort(), 50);
      const r = await call(
        kit.tools,
        "browserOpen",
        { url: `${PUBLIC_ORIGIN}/slow` },
        { abortSignal: controller.signal },
      );
      assert(!r.success && /cancelled/.test(r.error), "call was not cancelled");
      assert(Date.now() - started < 350, "cancel waited for the navigation");
      const released = await waitFor(
        () => log.includes("session.close") && kit.sessionIds().length === 0,
        5_000,
      );
      assert(released, "the cancelled call left its session open");
      const already = await call(
        kit.tools,
        "browserOpen",
        { url: `${PUBLIC_ORIGIN}/slow` },
        { abortSignal: controller.signal },
      );
      assert(!already.success, "an already-cancelled call ran");
      assertEqual(
        log.filter((x) => x === "session.open").length,
        1,
        "an already-cancelled call opened a session",
      );
    } finally {
      await kit.close();
      unregisterBrowserProvider("suite-fake");
    }
  });

  // ── playwright-local ───────────────────────────────────────────────────
  await test("playwright-local: open, snapshot, click, type", async () => {
    const kit = localKit();
    try {
      const opened = await ok(kit.tools, "browserOpen", {
        url: `${site.url}/`,
      });
      assertEqual(opened.title, "Fixture Home", "title");
      assertEqual(opened.status, 200, "status");
      const sessionId = String(opened.sessionId);

      const snap = await ok(kit.tools, "browserSnapshot", { sessionId });
      const text = String(snap.snapshot);
      assert(
        /heading "Welcome to the fixture" \[level=1\]/.test(text),
        "h1 missing",
      );
      assert(/navigation "Primary"/.test(text), "nav landmark missing");
      assert(!text.includes("hidden secret text"), "hidden text leaked");
      assert(Number(snap.refs) >= 5, "too few refs");
      const linkRef = /link "Second page" \[ref=(e\d+)\]/.exec(text)?.[1];
      const boxRef = /textbox "Search terms" \[ref=(e\d+)\]/.exec(text)?.[1];
      const btnRef = /button "Count me" \[ref=(e\d+)\]/.exec(text)?.[1];
      assert(!!linkRef && !!boxRef && !!btnRef, "expected refs missing");

      await ok(kit.tools, "browserClick", { sessionId, ref: btnRef });
      const after = await ok(kit.tools, "browserSnapshot", { sessionId });
      assert(
        /button "Clicked 1"/.test(String(after.snapshot)),
        "click had no effect",
      );

      const fresh = /textbox "Search terms" \[ref=(e\d+)\]/.exec(
        String(after.snapshot),
      )?.[1];
      const typed = await ok(kit.tools, "browserType", {
        sessionId,
        ref: fresh,
        text: "blue widgets",
        submit: true,
      });
      assertEqual(
        typed.title,
        "Results for blue widgets",
        "submit did not navigate",
      );

      const nav = await ok(kit.tools, "browserOpen", {
        url: `${site.url}/`,
        sessionId,
      });
      assertEqual(nav.sessionId, sessionId, "reuse opened a new session");
      const snap2 = await ok(kit.tools, "browserSnapshot", { sessionId });
      const link2 = /link "Second page" \[ref=(e\d+)\]/.exec(
        String(snap2.snapshot),
      )?.[1];
      const clicked = await ok(kit.tools, "browserClick", {
        sessionId,
        ref: link2,
      });
      assertEqual(clicked.title, "Second Page", "link click did not navigate");

      const bySelector = await ok(kit.tools, "browserOpen", {
        url: `${site.url}/`,
        sessionId,
      });
      assertEqual(bySelector.title, "Fixture Home", "renavigate");
      await ok(kit.tools, "browserClick", { sessionId, selector: "#counter" });

      const stale = await call(kit.tools, "browserClick", {
        sessionId,
        ref: "e9999",
      });
      assert(!stale.success, "unknown ref did not fail");
      const noTarget = await call(kit.tools, "browserClick", { sessionId });
      assert(
        !noTarget.success && /ref .*or selector/.test(noTarget.error),
        "no target",
      );

      const small = await ok(kit.tools, "browserSnapshot", {
        sessionId,
        maxChars: 80,
      });
      assert(
        small.truncated === true && String(small.snapshot).length <= 80,
        "maxChars",
      );
    } finally {
      await kit.close();
    }
  });

  await test("playwright-local: screenshot to file with dimensions", async () => {
    const kit = localKit();
    try {
      const { sessionId } = await ok(kit.tools, "browserOpen", {
        url: `${site.url}/page2`,
      });
      const shot = await ok(kit.tools, "browserScreenshot", { sessionId });
      assert(fs.existsSync(String(shot.path)), "screenshot file missing");
      assert(
        String(shot.path).startsWith(fs.realpathSync(shotDir)) ||
          String(shot.path).startsWith(shotDir),
        "outside dir",
      );
      assertEqual(shot.width, 1280, "viewport width");
      assertEqual(shot.height, 800, "viewport height");
      assert(!("base64" in shot) && !("data" in shot), "image bytes in result");
      const full = await ok(kit.tools, "browserScreenshot", {
        sessionId,
        fullPage: true,
        path: "nested/full.png",
      });
      assertEqual(
        full.path,
        path.join(shotDir, "nested", "full.png"),
        "named path",
      );
      assert(Number(full.height) > 3000, "fullPage not taller than viewport");
      const header = fs
        .readFileSync(String(full.path))
        .subarray(1, 4)
        .toString();
      assertEqual(header, "PNG", "not a PNG");
      const escape = await call(kit.tools, "browserScreenshot", {
        sessionId,
        path: "../escape.png",
      });
      assert(
        !escape.success && /inside the screenshot directory/.test(escape.error),
        "escape allowed",
      );
      const abs = await call(kit.tools, "browserScreenshot", {
        sessionId,
        path: path.join(os.tmpdir(), "elsewhere.png"),
      });
      assert(!abs.success, "absolute path outside dir allowed");
    } finally {
      await kit.close();
    }
  });

  await test("playwright-local: inspectStyles reports computed styles", async () => {
    const kit = localKit({ allowInspectStyles: true });
    try {
      const { sessionId } = await ok(kit.tools, "browserOpen", {
        url: `${site.url}/`,
      });
      const r = await ok(kit.tools, "browserInspectStyles", { sessionId });
      const elements = r.elements as Array<{
        selector: string;
        matched: number;
        styles?: Record<string, string>;
      }>;
      const h1 = elements.find((e) => e.selector === "h1");
      assertEqual(h1?.styles?.color, "rgb(10, 20, 30)", "h1 color");
      assertEqual(h1?.styles?.["font-size"], "40px", "h1 size");
      assertEqual(h1?.styles?.["font-weight"], "700", "h1 weight");
      const button = elements.find((e) => e.selector === "button");
      assertEqual(button?.styles?.["border-radius"], "8px", "button radius");
      assertEqual(button?.matched, 2, "button count");
      const nav = elements.find((e) => e.selector.startsWith("nav"));
      assertEqual(nav?.matched, 1, "primary nav");
      const body = elements.find((e) => e.selector === "body");
      assert(
        /Fixture Sans/.test(body?.styles?.["font-family"] ?? ""),
        "body font",
      );
      const vars = r.rootVariables as Record<string, string>;
      assertEqual(vars["--accent"], "#0a7cff", "css variable");
      assertEqual(vars["--radius-lg"], "12px", "css variable 2");
      const faces = r.fontFaces as Array<Record<string, string>>;
      assert(
        faces.some((f) => f.family === "Fixture Sans"),
        "font-face family",
      );
      assert(!("meta" in r), "page meta is still reported");

      const custom = await ok(kit.tools, "browserInspectStyles", {
        sessionId,
        selectors: ["p", "#nope", "[[bad"],
      });
      const list = custom.elements as Array<{
        selector: string;
        matched: number;
      }>;
      assertEqual(list.length, 3, "custom selector count");
      assertEqual(list[1]?.matched, 0, "missing selector");
      assertEqual(list[2]?.matched, 0, "invalid selector");
    } finally {
      await kit.close();
    }
  });

  await test("playwright-local: evaluate only when allowed", async () => {
    const kit = localKit({ allowEvaluate: true });
    try {
      const { sessionId } = await ok(kit.tools, "browserOpen", {
        url: `${site.url}/`,
      });
      const r = await ok(kit.tools, "browserEvaluate", {
        sessionId,
        expression: "document.querySelectorAll('a').length * 10",
      });
      assertEqual(r.result, "20", "evaluate result");
      const thrown = await call(kit.tools, "browserEvaluate", {
        sessionId,
        expression: "(() => { throw new Error('boom') })()",
      });
      assert(
        !thrown.success && /boom/.test(thrown.error),
        "page error not returned",
      );
    } finally {
      await kit.close();
    }
  });

  await test("pooling: maxSessions, close frees a slot, unknown ids", async () => {
    const kit = localKit({ maxSessions: 2 });
    try {
      const a = await ok(kit.tools, "browserOpen", { url: `${site.url}/` });
      const b = await ok(kit.tools, "browserOpen", {
        url: `${site.url}/page2`,
      });
      assert(a.sessionId !== b.sessionId, "sessions share an id");
      const c = await call(kit.tools, "browserOpen", { url: `${site.url}/` });
      assert(
        !c.success && /session limit reached \(2 open\)/.test(c.error),
        "limit not enforced",
      );
      assert(
        !c.success &&
          c.error.includes(String(a.sessionId)) &&
          c.error.includes(String(b.sessionId)),
        "limit error does not list the open session ids",
      );
      assertEqual(kit.sessionIds().length, 2, "open count");
      // Sessions are isolated contexts: b did not see a's navigation.
      const snapB = await ok(kit.tools, "browserSnapshot", {
        sessionId: b.sessionId,
      });
      assertEqual(snapB.title, "Second Page", "session isolation");
      await ok(kit.tools, "browserClose", { sessionId: a.sessionId });
      const again = await call(kit.tools, "browserClose", {
        sessionId: a.sessionId,
      });
      assert(!again.success, "double close succeeded");
      const gone = await call(kit.tools, "browserSnapshot", {
        sessionId: a.sessionId,
      });
      assert(
        !gone.success && /Unknown or closed/.test(gone.error),
        "closed session usable",
      );
      await ok(kit.tools, "browserOpen", { url: `${site.url}/` });
      assertEqual(kit.sessionIds().length, 2, "slot not reused");
    } finally {
      await kit.close();
    }
    const after = await call(kit.tools, "browserOpen", { url: `${site.url}/` });
    assert(
      !after.success && /closed/.test(after.error),
      "closed toolkit still opens",
    );
  });

  await test("pooling: idle sessions are closed", async () => {
    const kit = localKit({ sessionIdleTimeoutMs: 300 });
    try {
      const { sessionId } = await ok(kit.tools, "browserOpen", {
        url: `${site.url}/`,
      });
      assertEqual(kit.sessionIds().length, 1, "session not open");
      const closed = await waitFor(() => kit.sessionIds().length === 0, 5_000);
      assert(closed, "idle session was not closed");
      const r = await call(kit.tools, "browserSnapshot", { sessionId });
      assert(!r.success, "idle-closed session still usable");
    } finally {
      await kit.close();
    }
  });

  await test("closeAllBrowserSessions releases every toolkit", async () => {
    const kit = localKit();
    await ok(kit.tools, "browserOpen", { url: `${site.url}/` });
    assertEqual(kit.sessionIds().length, 1, "session not open");
    await closeAllBrowserSessions();
    assertEqual(kit.sessionIds().length, 0, "sessions survived");
    await kit.close();
  });

  await test("registerTools + executeTool through NeuroLink", async () => {
    const kit = localKit();
    const sdk = new NeuroLink();
    try {
      sdk.registerTools(kit.tools);
      const opened = await sdk.executeTool<BrowserToolResult>("browserOpen", {
        url: `${site.url}/page2`,
      });
      assert(opened.success === true, "executeTool browserOpen failed");
      const snap = await sdk.executeTool<BrowserToolResult>("browserSnapshot", {
        sessionId: opened.success ? opened.sessionId : "",
      });
      assert(
        snap.success === true && /Page two/.test(String(snap.snapshot)),
        "snapshot via SDK",
      );
    } finally {
      await kit.close();
      await sdk.shutdown?.().catch(() => {});
    }
  });

  await test("snapshot hides password and payment-card values", async () => {
    const kit = localKit();
    try {
      const { sessionId } = await ok(kit.tools, "browserOpen", {
        url: `${site.url}/login`,
      });
      const text = String(
        (await ok(kit.tools, "browserSnapshot", { sessionId })).snapshot,
      );
      assert(text.includes('[value="visible-user"]'), "plain value missing");
      assert(!text.includes("hunter2-secret"), "password value in snapshot");
      assert(!text.includes("4111111111111111"), "card number in snapshot");
      assertEqual(
        text.split("[value hidden]").length - 1,
        2,
        "filled secret fields marked hidden",
      );
    } finally {
      await kit.close();
    }
  });

  // ── private-network request guard ──────────────────────────────────────
  await test("guard: a redirect to a private host is refused", async () => {
    const kit = proxiedKit();
    try {
      const fresh = await call(kit.tools, "browserOpen", {
        url: `${PUBLIC_ORIGIN}/redirect-private`,
      });
      assert(
        !fresh.success && /private-network policy/.test(fresh.error),
        "redirect to a private host was followed",
      );
      assertEqual(kit.sessionIds().length, 0, "refused open left a session");

      // The same hop on a session that stays open: nothing of it is readable.
      const opened = await ok(kit.tools, "browserOpen", {
        url: `${PUBLIC_ORIGIN}/page2`,
      });
      assertEqual(opened.title, "Second Page", "public origin via the proxy");
      const sessionId = String(opened.sessionId);
      const hop = await call(kit.tools, "browserOpen", {
        url: `${PUBLIC_ORIGIN}/redirect-private`,
        sessionId,
      });
      assert(
        !hop.success && /private-network policy/.test(hop.error),
        "redirect on a reused session was followed",
      );
      const after = await ok(kit.tools, "browserSnapshot", { sessionId });
      assert(
        !String(after.snapshot).includes("INTERNAL-ONLY-MARKER"),
        "private page content readable after the redirect",
      );
      assertEqual(after.url, "about:blank", "page was not reset");
    } finally {
      await kit.close();
    }
  });

  await test("guard: private frames and sub-resources are aborted, the page stays usable", async () => {
    const kit = proxiedKit();
    try {
      const before = site.hits.length;
      const opened = await ok(kit.tools, "browserOpen", {
        url: `${PUBLIC_ORIGIN}/embeds-private`,
      });
      assertEqual(opened.title, "Public page", "public page did not load");
      const sessionId = String(opened.sessionId);
      await new Promise((r) => setTimeout(r, 500));
      const seen = site.hits.slice(before);
      assert(seen.includes("GET /embeds-private"), "page not served via proxy");
      assert(!seen.includes("GET /secret"), "private frame was requested");
      assert(!seen.includes("GET /pixel"), "private image was requested");
      const snap = await ok(kit.tools, "browserSnapshot", { sessionId });
      assert(
        String(snap.snapshot).includes("Public heading"),
        "public content missing",
      );
      // An aborted frame must not be blamed for an unrelated failure.
      const miss = await call(kit.tools, "browserClick", {
        sessionId,
        selector: "#does-not-exist",
      });
      assert(
        !miss.success && !/private-network/.test(miss.error),
        "an unrelated click failure was reported as a policy block",
      );
      await ok(kit.tools, "browserClick", { sessionId, selector: "#real" });
    } finally {
      await kit.close();
    }
  });

  await test("guard: a WebSocket to a private host is refused", async () => {
    const kit = proxiedKit();
    try {
      const before = site.hits.length;
      const { sessionId } = await ok(kit.tools, "browserOpen", {
        url: `${PUBLIC_ORIGIN}/opens-socket`,
      });
      let title = "socket-pending";
      const deadline = Date.now() + 8_000;
      while (title === "socket-pending" && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
        title = String(
          (await ok(kit.tools, "browserSnapshot", { sessionId })).title,
        );
      }
      assertEqual(title, "socket-refused", "socket state");
      assert(
        !site.hits.slice(before).includes("UPGRADE /socket"),
        "the private WebSocket reached the server",
      );
    } finally {
      await kit.close();
    }
  });

  await test("guard: a WebSocket to a public host is let through", async () => {
    const kit = proxiedKit();
    try {
      const before = site.hits.length;
      await ok(kit.tools, "browserOpen", {
        url: `${PUBLIC_ORIGIN}/opens-socket?target=public`,
      });
      const tunnelled = await waitFor(
        () => site.hits.slice(before).some((h) => h.startsWith("CONNECT ")),
        8_000,
      );
      assert(tunnelled, "an allowed WebSocket never left the browser");
    } finally {
      await kit.close();
    }
  });

  await test("a registered provider can hand out Playwright's own objects", async () => {
    const exe = needChromium();
    let playwright: typeof import("playwright");
    try {
      playwright = await import("playwright");
    } catch {
      throw new Skip("playwright is not installed");
    }
    registerBrowserProvider("suite-real", async () => {
      const browser = await playwright.chromium.launch({ executablePath: exe });
      const provider: BrowserProvider = {
        name: "suite-real",
        createSession: async () => {
          const context = await browser.newContext({ serviceWorkers: "block" });
          const page = await context.newPage();
          return { page, context, close: () => context.close() };
        },
        close: () => browser.close(),
      };
      return provider;
    });
    const kit = createBrowserToolkit({
      provider: "suite-real",
      allowPrivateNetwork: true,
    });
    try {
      const opened = await ok(kit.tools, "browserOpen", {
        url: `${site.url}/page2`,
      });
      assertEqual(opened.title, "Second Page", "registered provider title");
      const snap = await ok(kit.tools, "browserSnapshot", {
        sessionId: opened.sessionId,
      });
      assert(/Page two/.test(String(snap.snapshot)), "registered snapshot");
    } finally {
      await kit.close();
      unregisterBrowserProvider("suite-real");
    }
  });

  // ── cdp ────────────────────────────────────────────────────────────────
  await test("cdp: attach to a running browser and leave it running", async () => {
    const c = await needChrome();
    const kit = createBrowserToolkit({
      provider: { name: "cdp", wsEndpoint: c.wsEndpoint },
      allowPrivateNetwork: true,
    });
    try {
      const opened = await ok(kit.tools, "browserOpen", {
        url: `${site.url}/`,
      });
      assertEqual(opened.title, "Fixture Home", "cdp title");
      const snap = await ok(kit.tools, "browserSnapshot", {
        sessionId: opened.sessionId,
      });
      assert(
        /Welcome to the fixture/.test(String(snap.snapshot)),
        "cdp snapshot",
      );
    } finally {
      await kit.close();
    }
    assert(
      await chromeAlive(c.port),
      "closing the cdp provider killed the browser",
    );
  });
}
