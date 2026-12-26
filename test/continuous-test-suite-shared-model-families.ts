#!/usr/bin/env tsx
import "./helpers/credentialFreeEnv.js";

/**
 * Exercise Claude model ID conversion through the public generate API.
 * The Vertex SDK moves the model from the request body into the URL.
 */
import { createServer } from "node:http";
import { NeuroLink } from "../dist/index.js";
import { assert, assertEqual, defineSuite } from "./helpers/harness.js";
import { assertDistFresh } from "./helpers/distFreshness.js";

assertDistFresh();

const { test, runSuite } = defineSuite("Shared model families", {
  offline: true,
});

for (const [model, expected] of [
  ["claude-haiku-4-5-20251001", "claude-haiku-4-5@20251001"],
  ["claude-3-5-sonnet-v2@20241022", "claude-3-5-sonnet-v2@20241022"],
  ["claude-sonnet-4-6", "claude-sonnet-4-6"],
  ["claude-haiku-4-5-2025100", "claude-haiku-4-5-2025100"],
] as const) {
  await test(`Vertex publisher ID for ${model}`, async () => {
    const paths: string[] = [];
    const server = createServer((req, res) => {
      req.resume();
      paths.push(decodeURIComponent((req.url ?? "").split("?")[0]));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "msg_shared_families",
          type: "message",
          role: "assistant",
          model: expected,
          content: [{ type: "text", text: "hello" }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 4, output_tokens: 1 },
        }),
      );
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    let nl: NeuroLink | undefined;
    try {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Vertex stand-in has no TCP address");
      }
      nl = new NeuroLink();
      const result = await nl.generate({
        input: { text: "say hello" },
        provider: "vertex",
        model,
        maxTokens: 32,
        disableTools: true,
        credentials: {
          vertex: {
            apiKey: "express-key",
            baseURL: `http://127.0.0.1:${address.port}`,
          },
        },
      });
      assertEqual(result.content, "hello", "Vertex response was not consumed");
      assertEqual(paths.length, 1, "Unexpected Vertex request count");
      assert(
        paths[0].endsWith(
          `/publishers/anthropic/models/${expected}:rawPredict`,
        ),
        "Unexpected Vertex publisher model ID",
      );
    } finally {
      try {
        await nl?.shutdown();
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  });
}

await runSuite();
