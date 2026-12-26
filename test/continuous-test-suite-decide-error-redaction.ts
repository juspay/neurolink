#!/usr/bin/env tsx
/** A decide endpoint's error body must not reach any exported span, driven
 * through the built entry (dist/index.js) only. A local mock answers HTTP 500
 * with a body carrying a key-shaped value; every attribute, event and status
 * message of every exported span is scanned for it, with span-input
 * recording both off and on. The caller still gets the same failure, and the
 * fail-open variant still returns null. */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { trace } from "@opentelemetry/api";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import { AIProviderFactory, NeuroLink } from "../dist/index.js";
import { defineSuite } from "./helpers/harness.js";

const { test, runSuite } = defineSuite("Decide error-body redaction (dist)", {
  offline: true,
});
const exporter = new InMemorySpanExporter();
const provider = new NodeTracerProvider({
  spanProcessors: [new SimpleSpanProcessor(exporter)],
});
provider.register();

// Assembled at runtime so no secret-shaped literal sits in the source.
const SECRET = ["sk_", "live_", "x".repeat(24)].join("");

const defaultReply = {
  status: 500,
  body: {
    detail: {
      error_type: "internal_error",
      message: `upstream rejected credential ${SECRET}`,
    },
  } as unknown,
};
let reply = defaultReply;
let requests = 0;

const server = createServer((request, response) => {
  request.resume();
  request.on("end", () => {
    requests++;
    response.writeHead(reply.status, { "content-type": "application/json" });
    response.end(JSON.stringify(reply.body));
  });
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const envKeys = [
  "NEUROLINK_RECORD_INPUTS",
  "TYPESAFE_API_KEY",
  "AI_GATEWAY_API_KEY",
  "TYPESAFE_BASE_URL",
  "TYPESAFE_TRANSPORT",
] as const;
const saved = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));

const withEnv = async (
  recordInputs: string,
  body: () => Promise<void>,
): Promise<void> => {
  process.env.NEUROLINK_RECORD_INPUTS = recordInputs;
  process.env.TYPESAFE_API_KEY = "local-mock-key";
  process.env.TYPESAFE_BASE_URL = baseURL;
  delete process.env.AI_GATEWAY_API_KEY;
  delete process.env.TYPESAFE_TRANSPORT;
  try {
    await body();
  } finally {
    for (const key of envKeys) {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    }
  }
};

const request = {
  provider: "typesafe",
  state: "The customer asks for a refund.",
  questions: { refund: { type: "boolean", instructions: "Is this a refund?" } },
} as const;

const exportedText = async (): Promise<string> => {
  await provider.forceFlush();
  const spans = exporter.getFinishedSpans();
  assert.ok(
    spans.some((span) => span.name === "decide"),
    "a decide span was exported",
  );
  return JSON.stringify(
    spans.map((span) => ({
      name: span.name,
      attributes: span.attributes,
      status: span.status,
      events: span.events.map((event) => ({
        name: event.name,
        attributes: event.attributes,
      })),
    })),
  );
};

for (const recordInputs of ["false", "true"]) {
  await test(`decide() HTTP 500 body stays out of every span (record inputs ${recordInputs})`, async () => {
    await withEnv(recordInputs, async () => {
      exporter.reset();
      const neurolink = new NeuroLink();
      await assert.rejects(neurolink.decide(request));
      const text = await exportedText();
      assert.equal(text.includes(SECRET), false);
      assert.equal(text.includes("HTTP 500"), true);
    });
  });

  await test(`tryDecide() stays fail-open and leaks nothing (record inputs ${recordInputs})`, async () => {
    await withEnv(recordInputs, async () => {
      exporter.reset();
      const neurolink = new NeuroLink();
      assert.equal(await neurolink.tryDecide(request), null);
      assert.equal((await exportedText()).includes(SECRET), false);
    });
  });
}

// A proxy in front of a decision server can quote the credential back in its
// error text. Every decision provider must remove it from the error it throws,
// in each body shape it reads.
const KEY = ["configured", "key", "0123456789"].join("-");
const ECHOED = ["sk", "-", "y".repeat(24)].join("");
const HASH = "ab12".repeat(16);
const echo = `bad key ${KEY}. Received API Key = ${ECHOED}, Key Hash (Token) =${HASH}`;

const own = { apiKey: KEY, baseURL };
// TYPESAFE_TRANSPORT=gateway would ignore the local server.
const direct = { ...own, transport: "direct" } as const;
const gateway = {
  transport: "gateway",
  gatewayApiKey: KEY,
  gatewayURL: `${baseURL}/gateway`,
} as const;
const usual = { error: { message: echo }, detail: { message: echo } };
const cases = [
  [
    "typesafe",
    { typesafe: direct },
    "detail.message",
    { detail: { message: echo } },
  ],
  [
    "typesafe",
    { typesafe: direct },
    "detail.error_type",
    { detail: { error_type: echo } },
  ],
  [
    "typesafe",
    { typesafe: direct },
    "validation list",
    { detail: [{ loc: ["body"], msg: echo }] },
  ],
  [
    "typesafe",
    { typesafe: direct },
    "error.message",
    { error: { message: echo } },
  ],
  [
    "typesafe",
    { typesafe: gateway },
    "gateway error.message",
    { error: { message: echo } },
  ],
  [
    "typesafe",
    { typesafe: gateway },
    "gateway error.type",
    { error: { type: echo } },
  ],
  ["perplexity-decider", { perplexityDecider: own }, "error.message", usual],
  [
    "cloudflare-clef",
    { cloudflareClef: { ...own, accountId: "a".repeat(32) } },
    "errors[].message",
    { success: false, errors: [{ code: 1000, message: echo }] },
  ],
  ["laya", { laya: own }, "error.message", usual],
  ["xor", { xor: own }, "error.message", usual],
  ["subq", { subq: own }, "detail.message", usual],
  ["scaledown", { scaledown: own }, "detail.message", usual],
  ["openai-decisions", { openaiDecisions: own }, "error.message", usual],
] as const;

for (const [name, credentials, shape, body] of cases) {
  await test(`${name}: an error quoting a key is redacted (${shape})`, async () => {
    await withEnv("false", async () => {
      reply = { status: 400, body };
      const before = requests;
      try {
        const neurolink = new NeuroLink({ credentials });
        await assert.rejects(
          neurolink.decide({ ...request, provider: name }),
          (error: Error) => {
            assert.ok(requests > before, "the request reached the server");
            assert.ok(error.message.includes("bad key"), "the reason is kept");
            for (const [label, value] of [
              ["configured key", KEY],
              ["echoed key", ECHOED],
              ["key hash", HASH],
            ]) {
              assert.equal(error.message.includes(value), false, label);
            }
            return true;
          },
        );
      } finally {
        reply = defaultReply;
      }
    });
  });
}

// The model listing reads the same error envelopes from its own request.
for (const [shape, body] of [
  ["detail.message", { detail: { message: echo } }],
  ["error.message", { error: { message: echo } }],
] as const) {
  await test(`listDecisionModels(): an error quoting a key is redacted (${shape})`, async () => {
    await withEnv("false", async () => {
      reply = { status: 400, body };
      const before = requests;
      try {
        const listing = await AIProviderFactory.createProvider(
          "typesafe",
          undefined,
          false,
          undefined,
          undefined,
          { typesafe: direct },
        );
        assert.ok("listDecisionModels" in listing);
        const list = listing.listDecisionModels;
        assert.ok(typeof list === "function");
        await assert.rejects(
          Promise.resolve(list.call(listing)),
          (error: Error) => {
            assert.ok(requests > before, "the request reached the server");
            assert.ok(error.message.includes("bad key"), "the reason is kept");
            const cause = JSON.stringify(error.cause);
            for (const [label, value] of [
              ["configured key", KEY],
              ["echoed key", ECHOED],
              ["key hash", HASH],
            ]) {
              assert.equal(error.message.includes(value), false, label);
              assert.equal(cause.includes(value), false, `${label} in cause`);
            }
            return true;
          },
        );
      } finally {
        reply = defaultReply;
      }
    });
  });
}

await test("The caller still receives the provider's own error message", async () => {
  await withEnv("false", async () => {
    const neurolink = new NeuroLink();
    await assert.rejects(neurolink.decide(request), (error: Error) =>
      error.message.includes("upstream rejected credential"),
    );
  });
});

await test("an exported decide span is recorded as cancelled for a caller's cancel, not for a deadline", async () => {
  // Never answers: the request stays in flight until its signal aborts.
  let received = 0;
  const holding = createServer((request) => {
    received += 1;
    request.resume();
  });
  await new Promise<void>((resolve) => holding.listen(0, "127.0.0.1", resolve));
  const { port } = holding.address() as AddressInfo;
  try {
    for (const deadline of [false, true]) {
      exporter.reset();
      const controller = new AbortController();
      const reason = new Error("cancelled");
      const before = received;
      const call = new NeuroLink()
        .decide({
          ...request,
          signal: deadline ? AbortSignal.timeout(500) : controller.signal,
          credentials: {
            typesafe: {
              apiKey: "local-mock-key",
              baseURL: `http://127.0.0.1:${port}`,
              // TYPESAFE_TRANSPORT=gateway would ignore the local server.
              transport: "direct",
            },
          },
        })
        .catch((error: unknown) => error);
      for (let i = 0; i < 300 && received === before; i++) {
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
      }
      assert.ok(received > before, "the request is in flight");
      if (!deadline) {
        controller.abort(reason);
      }
      assert.ok((await call) instanceof Error, "the call rejects");
      await provider.forceFlush();
      const span = exporter
        .getFinishedSpans()
        .find((finished) => finished.name === "decide");
      assert.ok(span, "a decide span was exported");
      const level = span.attributes["langfuse.observation.level"];
      const message = span.attributes["langfuse.observation.status_message"];
      if (deadline) {
        // Its level is the generic reading of a timeout, which this leaves be.
        assert.equal(message, "ProviderError: timeout");
      } else {
        assert.notEqual(span.status.code, 2, "a cancel is not an error");
        assert.equal(level, "WARNING");
        assert.equal(message, "cancelled");
      }
    }
  } finally {
    holding.closeAllConnections();
    holding.close();
  }
});

server.close();
await provider.shutdown();
await runSuite();
