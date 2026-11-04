/**
 * Opt-in tools that let an agent drive a real browser through a browser
 * provider. Nothing is registered by default; pass the map to
 * `neurolink.registerTools(...)`. Tools return `{ success: false, error }`
 * instead of throwing.
 */

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { z } from "zod";
import type {
  BrowserPageSnapshot,
  BrowserPageStyleReport,
  BrowserPooledSession,
  BrowserRequestGuard,
  BrowserSnapshotScriptArg,
  BrowserStyleScriptArg,
  BrowserTool,
  BrowserToolResult,
  BrowserToolRuntime,
  BrowserToolkit,
  BrowserToolsConfig,
  BrowserToolsMap,
} from "../types/index.js";
import { logger } from "../utils/logger.js";
import {
  createBrowserProvider,
  resolveBrowserProviderConfig,
} from "./browserProviderRegistry.js";
import { BrowserSessionPool } from "./browserSessionPool.js";
import { assertNavigableUrl, installRequestGuard } from "./navigationPolicy.js";
import {
  REF_ATTRIBUTE,
  SNAPSHOT_ROLE_TABLES,
  inspectStylesInPage,
  snapshotInPage,
} from "./pageScripts.js";

const DEFAULT_SELECTORS = [
  "body",
  "h1",
  "h2",
  "h3",
  "p",
  "a",
  "button",
  'nav, [role="navigation"]',
];
const STYLE_PROPERTIES = [
  "color",
  "background-color",
  "font-family",
  "font-size",
  "font-weight",
  "line-height",
  "border-radius",
];
const MAX_EVALUATE_CHARS = 20_000;
const MAX_ROOT_VARIABLES = 300;

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // Playwright appends a multi-line call log; the first line is the reason.
  return message.split("\n")[0] ?? message;
}

/** PNG width/height from the IHDR chunk. */
function pngSize(buffer: Buffer): { width: number; height: number } {
  if (buffer.length >= 24 && buffer.readUInt32BE(12) === 0x49484452) {
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }
  return { width: 0, height: 0 };
}

/** The caller's cancellation signal, when the tool context carries one. */
function abortSignalOf(context: unknown): AbortSignal | undefined {
  if (!context || typeof context !== "object") {
    return undefined;
  }
  const signal: unknown = Reflect.get(context, "abortSignal");
  return signal instanceof AbortSignal ? signal : undefined;
}

const ABORTED: BrowserToolResult = {
  success: false,
  error: "The browser tool call was cancelled",
};

function defineTool<S extends z.ZodType>(
  name: string,
  description: string,
  schema: S,
  run: (input: z.infer<S>, signal?: AbortSignal) => Promise<BrowserToolResult>,
): BrowserTool {
  return {
    name,
    description,
    inputSchema: schema,
    execute: async (params: unknown, context?: unknown) => {
      const parsed = schema.safeParse(params ?? {});
      if (!parsed.success) {
        return {
          success: false,
          error: `Invalid input for ${name}: ${parsed.error.issues
            .map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
            .join("; ")}`,
        };
      }
      const signal = abortSignalOf(context);
      if (signal?.aborted) {
        return ABORTED;
      }
      const work = (async (): Promise<BrowserToolResult> => {
        try {
          return await run(parsed.data, signal);
        } catch (error) {
          if (logger.shouldLog("debug")) {
            logger.debug(`[browser] ${name} failed`, {
              error: errorMessage(error),
            });
          }
          return { success: false, error: errorMessage(error) };
        }
      })();
      if (!signal) {
        return work;
      }
      // Return as soon as the caller cancels; the browser step that was in
      // flight finishes (or times out) on its own and its result is dropped.
      let onAbort: (() => void) | undefined;
      const cancelled = new Promise<BrowserToolResult>((resolve) => {
        onAbort = () => resolve(ABORTED);
        signal.addEventListener("abort", onAbort, { once: true });
      });
      try {
        return await Promise.race([work, cancelled]);
      } finally {
        if (onAbort) {
          signal.removeEventListener("abort", onAbort);
        }
      }
    },
  };
}

async function pageState(
  s: BrowserPooledSession,
): Promise<{ url: string; title: string }> {
  return { url: s.page.url(), title: await s.page.title().catch(() => "") };
}

async function settle(s: BrowserPooledSession): Promise<void> {
  await s.page
    .waitForLoadState("domcontentloaded", { timeout: 3_000 })
    .catch(() => {});
}

const targetShape = {
  sessionId: z.string().describe("Session id returned by browserOpen"),
  ref: z
    .string()
    .optional()
    .describe('Element ref from browserSnapshot, e.g. "e12"'),
  selector: z
    .string()
    .optional()
    .describe("CSS (or Playwright) selector; used when no ref is given"),
};

function openTool(rt: BrowserToolRuntime): BrowserTool {
  return defineTool(
    "browserOpen",
    "Open a URL in a browser session. Omit sessionId to start a new isolated session; " +
      "pass one to navigate an existing session. Returns the sessionId to use with the other browser tools.",
    z.object({
      url: z.string().describe("Absolute http(s) URL"),
      sessionId: z.string().optional().describe("Existing session to reuse"),
    }),
    async ({ url, sessionId }, signal) => {
      const href = await assertNavigableUrl(url, rt.allowPrivateNetwork);
      const pool = await rt.getPool();
      let s: BrowserPooledSession;
      let created = false;
      if (sessionId) {
        s = await rt.session(sessionId);
      } else {
        s = await pool.open();
        created = true;
      }
      const discard = async (): Promise<void> => {
        if (created) {
          rt.forgetGuard(s.id);
          await pool.release(s.id);
        }
      };
      try {
        if (created && !rt.allowPrivateNetwork) {
          let guard: BrowserRequestGuard;
          try {
            guard = await installRequestGuard(s.context);
          } catch (error) {
            // Fail closed: an unguarded session could follow a redirect or
            // load a frame from a private address.
            throw new Error(
              "The private-network policy cannot be enforced on this browser " +
                `(${errorMessage(error)}). Set allowPrivateNetwork: true to use it without the guard.`,
              { cause: error },
            );
          }
          rt.rememberGuard(s.id, guard);
        }
        let response: Awaited<ReturnType<typeof s.page.goto>>;
        try {
          response = await s.page.goto(href, {
            timeout: rt.navigationTimeoutMs,
            waitUntil: "domcontentloaded",
          });
        } catch (error) {
          throw rt.describeFailure(s.id, error);
        }
        await rt.enforcePolicy(s);
        if (signal?.aborted) {
          // The caller is gone; do not leave a session nobody holds an id for.
          await discard();
          return ABORTED;
        }
        return {
          success: true,
          sessionId: s.id,
          ...(await pageState(s)),
          status: response ? response.status() : null,
        };
      } catch (error) {
        await discard();
        throw error;
      }
    },
  );
}

function snapshotTool(rt: BrowserToolRuntime): BrowserTool {
  return defineTool(
    "browserSnapshot",
    "Get an accessibility-style outline of the current page: roles, names, text, and [ref=eN] " +
      "tags on interactive elements. Pass a ref to browserClick or browserType. Refs change on every snapshot.",
    z.object({
      sessionId: z.string(),
      maxChars: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(`Cap on snapshot length (default ${rt.snapshotMaxChars})`),
    }),
    async ({ sessionId, maxChars }) => {
      const s = await rt.session(sessionId);
      await rt.enforcePolicy(s);
      const snap = await s.page.evaluate<
        BrowserPageSnapshot,
        BrowserSnapshotScriptArg
      >(snapshotInPage, {
        maxChars: maxChars ?? rt.snapshotMaxChars,
        attr: REF_ATTRIBUTE,
        tables: SNAPSHOT_ROLE_TABLES,
      });
      return {
        success: true,
        sessionId,
        ...(await pageState(s)),
        snapshot: snap.text,
        refs: snap.refs,
        truncated: snap.truncated,
      };
    },
  );
}

function clickTool(rt: BrowserToolRuntime): BrowserTool {
  return defineTool(
    "browserClick",
    "Click an element, by ref from browserSnapshot or by selector.",
    z.object(targetShape),
    async (input) => {
      const s = await rt.session(input.sessionId);
      try {
        await s.page.click(rt.target(input), { timeout: rt.actionTimeoutMs });
      } catch (error) {
        throw rt.describeFailure(s.id, error);
      }
      await settle(s);
      await rt.enforcePolicy(s);
      return { success: true, sessionId: s.id, ...(await pageState(s)) };
    },
  );
}

function typeTool(rt: BrowserToolRuntime): BrowserTool {
  return defineTool(
    "browserType",
    "Replace the text of an input, by ref or selector. Set submit to press Enter afterwards.",
    z.object({
      ...targetShape,
      text: z.string(),
      submit: z.boolean().optional(),
    }),
    async (input) => {
      const s = await rt.session(input.sessionId);
      const selector = rt.target(input);
      try {
        await s.page.fill(selector, input.text, {
          timeout: rt.actionTimeoutMs,
        });
        if (input.submit) {
          await s.page.press(selector, "Enter", {
            timeout: rt.actionTimeoutMs,
          });
        }
      } catch (error) {
        throw rt.describeFailure(s.id, error);
      }
      if (input.submit) {
        await settle(s);
      }
      await rt.enforcePolicy(s);
      return { success: true, sessionId: s.id, ...(await pageState(s)) };
    },
  );
}

function screenshotTool(rt: BrowserToolRuntime): BrowserTool {
  return defineTool(
    "browserScreenshot",
    "Save a PNG screenshot of the page and return its file path and dimensions.",
    z.object({
      sessionId: z.string(),
      fullPage: z.boolean().optional(),
      path: z
        .string()
        .optional()
        .describe(
          "File name or path inside the screenshot directory (default: generated)",
        ),
    }),
    async ({ sessionId, fullPage, path: requested }) => {
      const s = await rt.session(sessionId);
      await rt.enforcePolicy(s);
      const dir = await rt.screenshotDir();
      const file = path.resolve(
        dir,
        requested ?? `${sessionId}-${Date.now()}.png`,
      );
      const outside = (base: string, target: string): boolean => {
        const relative = path.relative(base, target);
        return (
          !relative || relative.startsWith("..") || path.isAbsolute(relative)
        );
      };
      if (outside(dir, file)) {
        throw new Error(
          `Screenshot path must be inside the screenshot directory (${dir})`,
        );
      }
      if (!file.toLowerCase().endsWith(".png")) {
        throw new Error("Screenshot path must end with .png");
      }
      const buffer = await s.page.screenshot({
        fullPage: fullPage === true,
        type: "png",
        timeout: rt.navigationTimeoutMs,
      });
      await fs.mkdir(path.dirname(file), { recursive: true });
      // A symlink under the directory must not carry the write out of it.
      const realDir = await fs.realpath(dir);
      const realParent = await fs.realpath(path.dirname(file));
      if (realParent !== realDir && outside(realDir, realParent)) {
        throw new Error(
          `Screenshot path must be inside the screenshot directory (${dir})`,
        );
      }
      const stat = await fs.lstat(file).catch(() => undefined);
      if (stat?.isSymbolicLink()) {
        throw new Error("Screenshot path must not be a symbolic link");
      }
      await fs.writeFile(file, buffer);
      return {
        success: true,
        sessionId,
        path: file,
        ...pngSize(buffer),
        bytes: buffer.length,
        fullPage: fullPage === true,
      };
    },
  );
}

function inspectStylesTool(rt: BrowserToolRuntime): BrowserTool {
  return defineTool(
    "browserInspectStyles",
    "Report computed CSS for elements: color, background-color, font-family, font-size, font-weight, " +
      "line-height and border-radius of the first match of each selector (default: body, h1-h3, p, a, " +
      "button, nav), plus the page's :root custom properties and @font-face rules.",
    z.object({
      sessionId: z.string(),
      selectors: z.array(z.string()).max(50).optional(),
    }),
    async ({ sessionId, selectors }) => {
      const s = await rt.session(sessionId);
      await rt.enforcePolicy(s);
      const report = await s.page.evaluate<
        BrowserPageStyleReport,
        BrowserStyleScriptArg
      >(inspectStylesInPage, {
        selectors:
          selectors && selectors.length ? selectors : DEFAULT_SELECTORS,
        properties: STYLE_PROPERTIES,
        maxVariables: MAX_ROOT_VARIABLES,
      });
      return { success: true, sessionId, url: s.page.url(), ...report };
    },
  );
}

function evaluateTool(rt: BrowserToolRuntime): BrowserTool {
  return defineTool(
    "browserEvaluate",
    "Evaluate a JavaScript expression in the page and return its JSON-serialisable result.",
    z.object({ sessionId: z.string(), expression: z.string() }),
    async ({ sessionId, expression }) => {
      const s = await rt.session(sessionId);
      await rt.enforcePolicy(s);
      const value = await s.page.evaluate<unknown, undefined>(expression);
      let text: string;
      try {
        text = JSON.stringify(value) ?? "undefined";
      } catch {
        text = String(value);
      }
      const truncated = text.length > MAX_EVALUATE_CHARS;
      return {
        success: true,
        sessionId,
        result: truncated ? text.slice(0, MAX_EVALUATE_CHARS) : text,
        truncated,
      };
    },
  );
}

function closeTool(rt: BrowserToolRuntime): BrowserTool {
  return defineTool(
    "browserClose",
    "Close a browser session and free its slot.",
    z.object({ sessionId: z.string() }),
    async ({ sessionId }) => {
      const pool = await rt.getPool();
      rt.forgetGuard(sessionId);
      if (!(await pool.release(sessionId))) {
        return {
          success: false,
          error: `Unknown or already closed browser session "${sessionId}"`,
        };
      }
      return { success: true, sessionId, closed: true };
    },
  );
}

/** Turn a ref (`e12`, `ref=e12`, `[ref=e12]`) or selector into a selector. */
function resolveTarget(input: { ref?: string; selector?: string }): string {
  if (input.ref) {
    const ref = input.ref.replace(/^\[?ref=/, "").replace(/\]$/, "");
    if (!/^e\d+$/.test(ref)) {
      throw new Error(`Invalid ref "${input.ref}"; refs look like "e12"`);
    }
    return `[${REF_ATTRIBUTE}="${ref}"]`;
  }
  if (input.selector) {
    return input.selector;
  }
  throw new Error("Pass either ref (from browserSnapshot) or selector");
}

/**
 * Create the browser tools plus a `close()` that releases every session and
 * the provider. Never throws: a bad provider config fails the first tool call.
 */
export function createBrowserToolkit(
  config: BrowserToolsConfig = {},
): BrowserToolkit {
  let poolPromise: Promise<BrowserSessionPool> | undefined;
  let livePool: BrowserSessionPool | undefined;
  let screenshotDir: Promise<string> | undefined;
  let closed = false;
  const guards = new Map<string, BrowserRequestGuard>();

  const getPool = (): Promise<BrowserSessionPool> => {
    if (closed) {
      return Promise.reject(new Error("These browser tools have been closed"));
    }
    if (!poolPromise) {
      // Resolved here, not at creation, so a provider registered after the
      // toolkit was built is still found.
      poolPromise = Promise.resolve()
        .then(() =>
          createBrowserProvider(resolveBrowserProviderConfig(config.provider)),
        )
        .then(async (provider) => {
          if (closed) {
            await provider.close().catch(() => {});
            throw new Error("These browser tools have been closed");
          }
          livePool = new BrowserSessionPool(provider, {
            maxSessions: config.maxSessions,
            sessionIdleTimeoutMs: config.sessionIdleTimeoutMs,
          });
          return livePool;
        })
        .catch((error: unknown) => {
          poolPromise = undefined;
          throw error;
        });
    }
    return poolPromise;
  };

  const blocked = (host: string, detail: string): Error =>
    new Error(
      `Navigation blocked by the private-network policy: ${detail} ${host} ` +
        "(set allowPrivateNetwork: true to permit)",
    );

  const rt: BrowserToolRuntime = {
    allowPrivateNetwork: config.allowPrivateNetwork === true,
    navigationTimeoutMs: config.navigationTimeoutMs ?? 30_000,
    actionTimeoutMs: config.actionTimeoutMs ?? 10_000,
    snapshotMaxChars: config.snapshotMaxChars ?? 20_000,
    screenshotDir: () => {
      if (!screenshotDir) {
        screenshotDir = (
          config.screenshotDir
            ? Promise.resolve(path.resolve(config.screenshotDir))
            : fs.mkdtemp(path.join(os.tmpdir(), "neurolink-browser-"))
        ).catch((error: unknown) => {
          screenshotDir = undefined;
          throw error;
        });
      }
      return screenshotDir;
    },
    getPool,
    session: async (id) => {
      const found = (await getPool()).get(id);
      if (!found) {
        throw new Error(
          `Unknown or closed browser session "${id}". Open one with browserOpen.`,
        );
      }
      return found;
    },
    target: resolveTarget,
    describeFailure: (id, error) => {
      // Only a navigation the guard aborted explains a failure, and only
      // once: the host is cleared as it is read.
      const host = guards.get(id)?.takeBlockedNavigation();
      if (!host) {
        return new Error(errorMessage(error), { cause: error });
      }
      return new Error(
        `${blocked(host, "a request to").message} (${errorMessage(error)})`,
        { cause: error },
      );
    },
    enforcePolicy: async (s) => {
      const host = await guards.get(s.id)?.takeRedirectViolation();
      if (!host) {
        return;
      }
      // The hop already loaded; make sure none of it can be read back.
      await s.page
        .goto("about:blank", { timeout: rt.actionTimeoutMs })
        .catch(() => {});
      throw blocked(host, "the page was reset because a redirect reached");
    },
    rememberGuard: (id, guard) => {
      guards.set(id, guard);
    },
    forgetGuard: (id) => {
      guards.delete(id);
    },
  };

  const tools: BrowserToolsMap = {
    browserOpen: openTool(rt),
    browserSnapshot: snapshotTool(rt),
    browserClick: clickTool(rt),
    browserType: typeTool(rt),
    browserScreenshot: screenshotTool(rt),
  };
  if (config.allowInspectStyles === true) {
    tools.browserInspectStyles = inspectStylesTool(rt);
  }
  if (config.allowEvaluate === true) {
    tools.browserEvaluate = evaluateTool(rt);
  }
  tools.browserClose = closeTool(rt);

  return {
    tools,
    // The pool is created lazily; before first use there are no sessions.
    sessionIds: () => livePool?.ids() ?? [],
    close: async () => {
      if (closed) {
        return;
      }
      closed = true;
      const pending = poolPromise;
      poolPromise = undefined;
      livePool = undefined;
      guards.clear();
      if (pending) {
        await pending.then((pool) => pool.close()).catch(() => {});
      }
    },
  };
}

/**
 * The browser tools map, for `neurolink.registerTools(createBrowserTools())`.
 * Sessions close on browserClose and after the idle timeout. Use
 * `createBrowserToolkit` for an explicit `close()`, or call
 * `closeAllBrowserSessions()`.
 */
export function createBrowserTools(
  config: BrowserToolsConfig = {},
): BrowserToolsMap {
  return createBrowserToolkit(config).tools;
}
