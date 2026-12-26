#!/usr/bin/env tsx
import "./helpers/credentialFreeEnv.js";
import { strict as assert } from "node:assert";
import { createServer } from "node:http";
import { NeuroLink } from "../dist/index.js";
import type { RunImageOptions, RunRequestEvent } from "../dist/index.js";
import { assertDistFresh } from "./helpers/distFreshness.js";
import { defineSuite } from "./helpers/harness.js";

assertDistFresh();

const { test, runSuite } = defineSuite("Image run events", {
  offline: true,
  perTestTimeoutMs: 60_000,
});

const model = "gemini-2.5-flash-image";
const reference = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const base64 = "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA";

async function withImageServer(
  mimeType: string | undefined,
  check: (
    sdk: NeuroLink,
    options: RunImageOptions & { input: { text: string } },
    bodies: string[],
  ) => Promise<void>,
): Promise<void> {
  const bodies: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (part: string) => {
      body += part;
    });
    req.on("end", () => {
      bodies.push(body);
      if (!req.url?.includes(`/${model}:streamGenerateContent`)) {
        res.writeHead(400).end();
        return;
      }
      const reply = {
        candidates: [
          {
            index: 0,
            content: {
              role: "model",
              parts: [{ inlineData: { data: base64, mimeType } }],
            },
            finishReason: "STOP",
          },
        ],
      };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify(reply)}\r\n\r\n`);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address();
    assert(address && typeof address === "object");
    const sdk = new NeuroLink({ conversationMemory: { enabled: false } });
    await check(
      sdk,
      {
        input: { text: "Paint the circle blue" },
        provider: "google-ai",
        model,
        disableTools: true,
        disableInternalFallback: true,
        credentials: {
          googleAiStudio: {
            apiKey: "test-key",
            baseURL: `http://127.0.0.1:${address.port}`,
          },
        },
      },
      bodies,
    );
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
}

async function collectImage(sdk: NeuroLink, options: RunImageOptions) {
  const events: RunRequestEvent<"image">[] = [];
  for await (const event of sdk.run({ kind: "image", options })) {
    events.push(event);
  }
  return events;
}

await test("an edit preserves the request, image, text and usage", async () => {
  await withImageServer("image/webp", async (sdk, options, bodies) => {
    const edit = () => ({
      ...options,
      input: {
        text: "Paint the circle blue",
        images: [Buffer.from(reference)],
      },
    });
    const legacy = await sdk.generate(edit());
    assert.equal(bodies.length, 1);
    assert(bodies[0].includes(reference.toString("base64")));
    assert.deepEqual(legacy.imageOutput, { base64, mimeType: "image/webp" });

    const events = await collectImage(sdk, edit());
    assert.equal(bodies.length, 2, "the image run made a second request");
    assert.equal(bodies[1], bodies[0], "the edit request changed");
    assert.deepEqual(
      events.map((event) => event.type),
      ["start", "media", "usage", "finish"],
    );
    const [start, media, usage, finish] = events;
    assert(start.type === "start");
    assert.equal(start.provider, options.provider);
    assert.equal(start.model, model);
    assert(media.type === "media" && media.kind === "image");
    assert.equal(media.imageOutput, media.result.imageOutput);
    assert.deepEqual(media.imageOutput, legacy.imageOutput);
    assert.equal(media.result.content, legacy.content);
    assert.equal(media.result.provider, legacy.provider);
    assert.equal(media.result.model, legacy.model);
    assert(usage.type === "usage");
    assert.deepEqual(usage.usage, legacy.usage);
    assert(finish.type === "finish");
    assert.equal(finish.reason, legacy.finishReason ?? "stop");
  });
});

await test("the legacy stream delivers one image without regenerating it", async () => {
  await withImageServer("image/webp", async (sdk, options, bodies) => {
    const streamed = await sdk.stream({
      input: options.input,
      provider: options.provider,
      model,
      credentials: options.credentials,
      disableTools: true,
      disableInternalFallback: true,
    });
    const images = [];
    let text = "";
    for await (const chunk of streamed.stream) {
      if ("type" in chunk && chunk.type === "image") {
        images.push(chunk.imageOutput);
      } else if ("content" in chunk && typeof chunk.content === "string") {
        text += chunk.content;
      }
    }
    assert.equal(bodies.length, 1);
    assert.deepEqual(images, [{ base64, mimeType: "image/webp" }]);
    assert(text.includes(model));
    assert.equal(streamed.model, model);
  });
});

await test("an undeclared MIME type stays absent", async () => {
  await withImageServer(undefined, async (sdk, options, bodies) => {
    const events = await collectImage(sdk, options);
    const media = events.filter((event) => event.type === "media");
    assert.equal(bodies.length, 1);
    assert.equal(media.length, 1);
    assert.deepEqual(media[0].imageOutput, { base64 });
    assert.equal(events.at(-1)?.type, "finish");
  });
});

await test("conflicting output options fail before dispatch", async () => {
  await withImageServer("image/webp", async (sdk, options, bodies) => {
    for (const output of [
      { format: "text" },
      { format: "json" },
      { format: "structured" },
      { mode: "video" },
    ]) {
      // JavaScript callers can supply combinations the SDK types exclude.
      const invalid = { ...options };
      Reflect.set(invalid, "output", output);
      const events = await collectImage(sdk, invalid);
      assert.deepEqual(
        events.map((event) => event.type),
        ["start", "error"],
      );
      const error = events[1];
      assert(error.type === "error" && error.error instanceof TypeError);
    }
    assert.equal(bodies.length, 0);
  });
});

await runSuite();
