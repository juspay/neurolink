#!/usr/bin/env tsx
import "dotenv/config";

/**
 * Search providers, live half: one real query per vendor through
 * `dist/index.js`, each gated on that vendor's API key (a missing key SKIPs).
 * Not `offline`, so vendor quota / rate-limit failures SKIP; a 401 or 403 is
 * thrown as a `HardFail` because the key is present by then.
 *
 * Run: pnpm run build && pnpm exec tsx test/continuous-test-suite-search-providers-live.ts
 */

import { createSearchProvider, createSearchTools } from "../dist/index.js";
import {
  defineSuite,
  assert,
  HardFail,
  isExpectedProviderError,
  Skip,
} from "./helpers/harness.js";
import { assertDistFresh } from "./helpers/distFreshness.js";

assertDistFresh();

const { test, runSuite } = defineSuite("Search Providers (live)", {
  perTestTimeoutMs: 60_000,
});

const LIVE: Array<{ name: string; envVar: string }> = [
  { name: "serper", envVar: "SERPER_API_KEY" },
  { name: "serpapi", envVar: "SERPAPI_API_KEY" },
  { name: "brave", envVar: "BRAVE_SEARCH_API_KEY" },
  { name: "tavily", envVar: "TAVILY_API_KEY" },
  { name: "exa", envVar: "EXA_API_KEY" },
];

function requireKey(envVar: string): void {
  if (!process.env[envVar]?.trim()) {
    throw new Skip(`${envVar} not set`);
  }
}

function skipOnVendorError(error: unknown): never {
  if (error instanceof Skip || error instanceof HardFail) {
    throw error;
  }
  const msg = error instanceof Error ? error.message : String(error);
  const refused = /HTTP (401|403)\b/.exec(msg);
  if (refused) {
    // No payload in the message: the status alone names the problem.
    throw new HardFail(
      `the vendor refused a configured key with HTTP ${refused[1]}`,
    );
  }
  if (/HTTP (402|429|432|433)\b/.test(msg) || isExpectedProviderError(msg)) {
    throw new Skip(`vendor unavailable: ${msg.slice(0, 120)}`);
  }
  throw error;
}

await runSuite(async () => {
  for (const { name, envVar } of LIVE) {
    await test(`${name}: live web search returns normalized results`, async () => {
      requireKey(envVar);
      try {
        const provider = await createSearchProvider(name, {
          timeoutMs: 30_000,
        });
        // Exa takes no language; Tavily maps region to a country name.
        const res = await provider.search({
          query: "weather forecast",
          region: "us",
          ...(name === "exa" ? {} : { language: "en" }),
          num: 5,
        });
        assert(res.provider === name, "provider name mismatch");
        assert(res.results.length > 0, "no results returned");
        for (const item of res.results) {
          assert(/^https?:\/\//.test(item.url), "result url is not absolute");
          assert(typeof item.title === "string", "title missing");
          assert(item.position >= 1, "position must be 1-based");
        }
      } catch (error) {
        skipOnVendorError(error);
      }
    });
  }

  await test("exa: live findSimilar through the tool", async () => {
    requireKey("EXA_API_KEY");
    const tools = createSearchTools({ providers: { exa: {} } });
    const findSimilar = tools.findSimilar;
    if (!findSimilar) {
      throw new HardFail("findSimilar must be offered when exa has a key");
    }
    const result = (await findSimilar.execute(
      { url: "https://nodejs.org/", num: 3 },
      {} as never,
    )) as { success: boolean; error?: string; results?: unknown[] };
    if (!result.success) {
      skipOnVendorError(new Error(result.error ?? "findSimilar failed"));
    }
    assert((result.results?.length ?? 0) > 0, "findSimilar returned nothing");
  });
});
