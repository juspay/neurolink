#!/usr/bin/env tsx
/**
 * Exercise the built proxy with an isolated HOME and a loopback upstream.
 * Record SDK options before a provider can discard unsupported fields. The
 * OpenAI controls continue through the real SDK to the HTTP recorder.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { defineSuite } from "./helpers/harness.js";

const { test, runSuite } = defineSuite("Proxy provider policy", {
  offline: true,
});

const cli = resolve("dist/cli/index.js");
const sdk = pathToFileURL(resolve("dist/index.js")).href;
const home = await mkdtemp(join(tmpdir(), "neurolink-proxy-policy-"));
const config = join(home, "proxy-config.json");
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
const image = `data:image/png;base64,${png}`;
const calls: Array<Record<string, unknown>> = [];
const wire: string[] = [];
const upstream = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (req.url === "/record" && req.method === "POST") {
    calls.push(JSON.parse(raw));
    res.writeHead(204).end();
    return;
  }
  if (req.method === "GET" && req.url?.endsWith("/models")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: "gpt-4o" }] }));
    return;
  }
  if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
    res.writeHead(404).end();
    return;
  }
  wire.push(raw);
  const base = {
    id: "policy-1",
    created: 1,
    model: "gpt-4o",
    object: "chat.completion.chunk",
  };
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const choice of [
    {
      index: 0,
      delta: { role: "assistant", content: "policy-ok" },
      finish_reason: null,
    },
    { index: 0, delta: {}, finish_reason: "stop" },
  ]) {
    res.write(`data: ${JSON.stringify({ ...base, choices: [choice] })}\n\n`);
  }
  res.end("data: [DONE]\n\n");
});

async function listen(
  server: ReturnType<typeof createServer>,
): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  return address.port;
}

const rows = [
  ["claude-HAIKU-SONNET-OPUS", "litellm", "open-large", "opus", false, false],
  ["gemini-SONNET-haiku", "litellm", "Open-Large", "sonnet", true, false],
  ["alias-HAIKU", "vertex", "GEMINI-2.5-pro", "haiku", true, true],
  ["alias-three", "vertex", "vendor/Gemini-3-flash", "other", true, true],
  ["alias-old", "vertex", "gemini-2.0-flash", "other", true, false],
  ["alias-claude", "vertex", "claude-sonnet-5-5", "other", true, false],
  ["alias-unknown", "policy-unknown", "open-large", "other", true, true],
  ["alias-case", "LiteLLM", "open-large", "other", true, true],
  ["alias-vertex-case", "Vertex", "old", "other", true, true],
] as const;

const mappings = [
  ...rows.map(([from, provider, to]) => ({ from, provider, to })),
  { from: "wire-a", provider: "openai", to: "gpt-4o" },
  { from: "wire-b", provider: "openai", to: "gpt-4o" },
  { from: "try-next", provider: "policy-failure", to: "fail-first" },
];

let child: ReturnType<typeof spawn> | undefined;
try {
  const upstreamPort = await listen(upstream);
  const origin = `http://127.0.0.1:${upstreamPort}`;
  const probe = createServer();
  const port = await listen(probe);
  await new Promise<void>((done) => probe.close(() => done()));
  const proxy = `http://127.0.0.1:${port}`;
  await writeFile(
    config,
    JSON.stringify({
      routing: {
        "model-mappings": mappings,
        "passthrough-models": [rows[0][0], "gemini-passthrough", "custom-pass"],
        "fallback-chain": [{ provider: "openai", model: "gpt-4o" }],
        "codex-outbound-fallback-targets": [
          { provider: "anthropic", model: "claude-sonnet-5-5" },
          { provider: "vertex", model: "claude-sonnet-5-5" },
        ],
      },
    }),
  );

  // The CLI and the public entry share the same class after build:cli.
  // Only this child sees the recording wrapper. A synthetic first failure
  // exercises the proxy's retry order without involving a remote provider.
  const preload = `
    import { NeuroLink } from ${JSON.stringify(sdk)};
    import { channel } from 'node:diagnostics_channel';
    const tiers = [];
    channel('neurolink.proxy.modelTier').subscribe((tier) => tiers.push(tier));
    const original = NeuroLink.prototype.stream;
    NeuroLink.prototype.stream = async function (options) {
      const { abortSignal, ...body } = options;
      const sent = await fetch(${JSON.stringify(`${origin}/record`)}, {
        method: 'POST', body: JSON.stringify({ body, tiers: tiers.splice(0) }),
      });
      if (!sent.ok) throw new Error('recording failed');
      if (options.provider === 'openai') return original.call(this, options);
      if (options.provider === 'policy-failure') throw new Error('first attempt failed');
      return {
        provider: options.provider, model: options.model,
        stream: (async function* () { yield { content: 'policy-ok' }; })(),
        finishReason: 'stop',
      };
    };
  `;
  child = spawn(
    process.execPath,
    [
      "--import",
      `data:text/javascript,${encodeURIComponent(preload)}`,
      cli,
      "proxy",
      "start",
      "--dev",
      "--quiet",
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--config",
      config,
    ],
    {
      cwd: home,
      stdio: "ignore",
      env: {
        PATH: process.env.PATH,
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: join(home, ".config"),
        TMPDIR: home,
        OPENAI_BASE_URL: `${origin}/v1`,
        OPENAI_API_KEY: `sk-${"a".repeat(48)}`,
        OTEL_SDK_DISABLED: "true",
        NEUROLINK_SKIP_MCP: "true",
        NEUROLINK_PROXY_IGNORE_LAUNCHD: "1",
      },
    },
  );
  const deadline = Date.now() + 60_000;
  while (true) {
    assert.equal(child.exitCode, null, "proxy exited during startup");
    assert(Date.now() < deadline, "proxy did not become healthy");
    const healthy = await fetch(`${proxy}/health`, {
      signal: AbortSignal.timeout(1000),
    }).then(
      (r) => r.ok,
      () => false,
    );
    if (healthy) {
      break;
    }
    await sleep(250);
  }

  async function send(model: string, multimodal = false) {
    const start = calls.length;
    const response = await fetch(`${proxy}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({
        model,
        max_tokens: 2048,
        stream: false,
        ...(multimodal
          ? { thinking: { type: "enabled", budget_tokens: 1024 } }
          : {}),
        messages: [
          {
            role: "user",
            content: multimodal
              ? [
                  { type: "text", text: "policy input" },
                  {
                    type: "image",
                    source: {
                      type: "base64",
                      media_type: "image/png",
                      data: png,
                    },
                  },
                ]
              : "policy input",
          },
        ],
      }),
    });
    const reply = await response.text();
    return { reply, attempts: calls.slice(start) };
  }

  await test("every policy row translates to the expected provider options", async () => {
    for (const [from, provider, model, tier, images, thinking] of rows) {
      const { reply, attempts } = await send(from, true);
      assert(reply.includes("policy-ok"), `missing completion for ${from}`);
      assert.deepEqual(
        attempts,
        [
          {
            tiers: [tier],
            body: {
              input: {
                text: "policy input",
                ...(images ? { images: [image] } : {}),
              },
              provider,
              model,
              maxTokens: 2048,
              ...(thinking
                ? { thinkingConfig: { enabled: true, budgetTokens: 1024 } }
                : {}),
              disableTools: true,
              disableInternalFallback: true,
              skipToolPromptInjection: true,
              maxSteps: 1,
            },
          },
        ],
        `translated options differ for ${from}`,
      );
    }
  });

  await test("an unmapped Gemini model routes to Vertex implicitly", async () => {
    const implicit = await send("gemini-2.5-pro", true);
    assert.equal(implicit.attempts.length, 1);
    assert.deepEqual(implicit.attempts[0].body, {
      input: { text: "policy input", images: [image] },
      provider: "vertex",
      model: "gemini-2.5-pro",
      maxTokens: 2048,
      thinkingConfig: { enabled: true, budgetTokens: 1024 },
      disableTools: true,
      disableInternalFallback: true,
      skipToolPromptInjection: true,
      maxSteps: 1,
    });
  });

  await test("unknown models are rejected before any provider call", async () => {
    for (const unknown of [
      "unknown-model",
      "Claude-unknown",
      "Gemini-unknown",
    ]) {
      const { reply, attempts } = await send(unknown);
      assert(
        reply.includes("not_found_error"),
        `unexpected route for ${unknown}`,
      );
      assert.equal(attempts.length, 0);
    }
  });

  await test("loopback requests are identical across equivalent routes", async () => {
    const wireStart = wire.length;
    for (const model of [
      "wire-a",
      "wire-b",
      "custom-pass",
      "gemini-passthrough",
      "claude-default",
      "try-next",
    ]) {
      const { reply, attempts } = await send(model);
      assert(
        reply.includes("policy-ok"),
        `missing loopback completion for ${model}`,
      );
      const providers = attempts.map((entry) => {
        const body = entry.body as Record<string, unknown>;
        return body.provider;
      });
      assert.deepEqual(
        providers,
        model === "try-next" ? ["policy-failure", "openai"] : ["openai"],
        `unexpected attempt order for ${model}`,
      );
    }
    const recorded = wire.slice(wireStart);
    assert.equal(recorded.length, 6, "unexpected upstream request count");
    const first = JSON.parse(recorded[0]);
    assert.equal(first.model, "gpt-4o");
    assert.equal(first.stream, true);
    assert(JSON.stringify(first.messages).includes("policy input"));
    for (const body of recorded.slice(1)) {
      assert.equal(
        body,
        recorded[0],
        "loopback request body changed across equivalent routes",
      );
    }
  });
} finally {
  if (child && child.exitCode === null && child.signalCode === null) {
    const closed = once(child, "close");
    child.kill("SIGTERM");
    const timeout = setTimeout(() => child?.kill("SIGKILL"), 5000);
    await closed;
    clearTimeout(timeout);
  }
  upstream.closeAllConnections();
  if (upstream.listening) {
    await new Promise<void>((done) => upstream.close(() => done()));
  }
  await rm(home, { recursive: true, force: true });
}

await runSuite();
