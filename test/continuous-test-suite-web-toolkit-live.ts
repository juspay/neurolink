#!/usr/bin/env tsx
import "dotenv/config";

/**
 * Continuous Test Suite — Web toolkit (live half)
 *
 * `webExtract` against a real model: the page comes from the loopback
 * fixture, the extraction goes to --provider / TEST_PROVIDER (default
 * vertex). Skips without that provider's credentials. Assertion messages
 * never quote the model's output (see test/CLAUDE.md).
 *
 * Run: pnpm run build && pnpm run test:web-toolkit-live [--provider=openai]
 */

import { createWebTools, NeuroLink } from "../dist/index.js";
import { assertDistFresh } from "./helpers/distFreshness.js";
import {
  assert,
  defineSuite,
  HardFail,
  isExpectedProviderError,
  Skip,
} from "./helpers/harness.js";
import { skipUnlessProviderAvailable } from "./helpers/skipIf.js";
import { startWebSiteFixture } from "./helpers/webFixtureServer.js";

assertDistFresh();

process.env.NEUROLINK_SKIP_MCP = "true";

const { test, runSuite, opts } = defineSuite("Web toolkit (live)", {
  defaultProvider: "vertex",
});

await runSuite(async () => {
  await test("webExtract: a live model extracts typed data from a fetched page", async () => {
    const provider = opts.provider ?? "vertex";
    skipUnlessProviderAvailable(provider);
    const site = await startWebSiteFixture();
    const neurolink = new NeuroLink();
    try {
      const tools = createWebTools({
        allowPrivateNetwork: true,
        neurolink,
        extract: {
          provider,
          ...(opts.model ? { model: opts.model } : {}),
          maxTokens: 1024,
        },
      });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const r: any = await tools.webExtract.execute({
        url: `${site.origin}/`,
        schema: {
          type: "object",
          properties: {
            heading: { type: "string", description: "The page's main heading" },
            plans: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  priceDollars: { type: "number" },
                },
                required: ["name", "priceDollars"],
              },
            },
          },
          required: ["heading", "plans"],
        },
        instructions: "List every plan with its price.",
      });
      if (r.success !== true) {
        const message = String(r.error ?? "");
        if (isExpectedProviderError(message)) {
          throw new Skip(`provider unavailable — ${message.slice(0, 100)}`);
        }
        throw new HardFail(
          "webExtract returned a failure for a reachable page",
        );
      }
      assert(r.jsonTruncated === false, "structured output was truncated");
      const data = r.structuredData;
      assert(
        typeof data?.heading === "string" && /welcome home/i.test(data.heading),
        "heading not extracted",
      );
      assert(
        Array.isArray(data?.plans) && data.plans.length === 2,
        "expected exactly two plans",
      );
      const prices = data.plans
        .map((p: { priceDollars: number }) => Number(p.priceDollars))
        .sort((a: number, b: number) => a - b);
      assert(prices[0] === 10 && prices[1] === 25, "plan prices not extracted");
    } finally {
      await neurolink.shutdown?.().catch(() => {});
      await site.close();
    }
  });
});
