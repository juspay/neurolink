/**
 * Loads Playwright's `chromium` launcher on first use. `playwright` is not a
 * runtime dependency; a variable specifier keeps bundlers from resolving it.
 */

import type { BrowserPwChromium } from "../types/index.js";

let cached: Promise<BrowserPwChromium> | undefined;

function isChromium(value: unknown): value is BrowserPwChromium {
  if (!value || typeof value !== "object") {
    return false;
  }
  const launch: unknown = Reflect.get(value, "launch");
  const connect: unknown = Reflect.get(value, "connectOverCDP");
  return typeof launch === "function" && typeof connect === "function";
}

async function load(): Promise<BrowserPwChromium> {
  const candidates = ["playwright", "playwright-core"];
  const failures: string[] = [];
  for (const specifier of candidates) {
    let mod: unknown;
    try {
      mod = await import(specifier);
    } catch (error) {
      failures.push(
        `${specifier}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`,
      );
      continue;
    }
    const direct: unknown =
      mod && typeof mod === "object" ? Reflect.get(mod, "chromium") : undefined;
    const viaDefault: unknown =
      mod && typeof mod === "object" ? Reflect.get(mod, "default") : undefined;
    const fromDefault: unknown =
      viaDefault && typeof viaDefault === "object"
        ? Reflect.get(viaDefault, "chromium")
        : undefined;
    const found = [direct, fromDefault].find(isChromium);
    if (found) {
      return found;
    }
    failures.push(`${specifier}: loaded but exports no chromium launcher`);
  }
  throw new Error(
    "Browser tools need the optional dependency `playwright`, which did not load " +
      `(${failures.join("; ")}). Install it with \`pnpm add playwright\` and ` +
      "download a browser with `npx playwright install chromium`.",
  );
}

/** Playwright's chromium launcher; rejects with an install hint when absent. */
export function loadChromium(): Promise<BrowserPwChromium> {
  if (!cached) {
    cached = load().catch((error: unknown) => {
      cached = undefined;
      throw error;
    });
  }
  return cached;
}

/** Turn a launch failure into an actionable message. */
export function describeLaunchError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (
    /Executable doesn't exist|browserType\.launch:.*not found/i.test(message)
  ) {
    return (
      "Chromium is not installed for Playwright. Run `npx playwright install chromium`, " +
      'or pass `executablePath` (or `channel: "chrome"`) in the playwright-local config. ' +
      `(${message.split("\n")[0]})`
    );
  }
  return message.split("\n")[0] ?? message;
}
