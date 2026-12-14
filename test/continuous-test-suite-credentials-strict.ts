#!/usr/bin/env node
/**
 * NeuroLink strict credentials — `new NeuroLink({ strictCredentials: true })`.
 *
 * A strict instance must never take a provider key from the host: not from
 * `process.env`, not from `~/.neurolink/anthropic-credentials.json`. This
 * suite plants host keys and host base URLs (pointing at a loopback "host"
 * server), then proves that a strict call without credentials fails with the
 * missing-credential error before anything is sent, that a strict call with
 * credentials sends exactly those, and that the default (non-strict)
 * behaviour is unchanged.
 *
 * Every upstream is a loopback stand-in; `globalThis.fetch` is wrapped so a
 * request to any other host is recorded and answered locally instead of
 * leaving the machine. The suite is therefore declared `offline`.
 *
 * Run with: pnpm run test:credentials:strict   (needs `pnpm run build`)
 */

// Strip the developer's real keys and point HOME at an empty temp directory
// BEFORE anything loads a .env file.
import { ISOLATED_HOME } from "./helpers/credentialFreeEnv.js";
import { assert, assertEqual, defineSuite } from "./helpers/harness.js";
import { assertDistFresh } from "./helpers/distFreshness.js";

import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

assertDistFresh();

// =============================================================================
// Stand-ins
// =============================================================================

type SeenRequest = {
  path: string;
  authorization: string | undefined;
  xApiKey: string | undefined;
};

type KeyRecorder = {
  origin: string;
  seen: SeenRequest[];
  reset(): void;
  close(): Promise<void>;
};

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

const sse = (event: string | undefined, data: unknown): string =>
  `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`;

function answerAnthropic(res: ServerResponse, streaming: boolean): void {
  const usage = { input_tokens: 1, output_tokens: 1 };
  if (!streaming) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        id: "msg_standin",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-4-5",
        content: [{ type: "text", text: "stand-in reply" }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage,
      }),
    );
    return;
  }
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.write(
    sse("message_start", {
      type: "message_start",
      message: {
        id: "msg_standin",
        type: "message",
        role: "assistant",
        model: "claude-sonnet-4-5",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage,
      },
    }),
  );
  res.write(
    sse("content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    }),
  );
  res.write(
    sse("content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "stand-in reply" },
    }),
  );
  res.write(
    sse("content_block_stop", { type: "content_block_stop", index: 0 }),
  );
  res.write(
    sse("message_delta", {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 1 },
    }),
  );
  res.write(sse("message_stop", { type: "message_stop" }));
  res.end();
}

function answerOpenAI(res: ServerResponse, streaming: boolean): void {
  const base = {
    id: "chatcmpl-standin",
    created: Math.floor(Date.now() / 1000),
    model: "gpt-4o-mini",
  };
  if (!streaming) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        ...base,
        object: "chat.completion",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "stand-in reply" },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    );
    return;
  }
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.write(
    sse(undefined, {
      ...base,
      object: "chat.completion.chunk",
      choices: [
        {
          index: 0,
          delta: { role: "assistant", content: "stand-in reply" },
          finish_reason: null,
        },
      ],
    }),
  );
  res.write(
    sse(undefined, {
      ...base,
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    }),
  );
  res.write("data: [DONE]\n\n");
  res.end();
}

/** A loopback server that records the key each request carried. */
function startKeyRecorder(): Promise<KeyRecorder> {
  const seen: SeenRequest[] = [];
  const server: Server = createServer((req, res) => {
    void readBody(req).then((body) => {
      const header = (name: string): string | undefined => {
        const value = req.headers[name];
        return Array.isArray(value) ? value[0] : value;
      };
      seen.push({
        path: req.url ?? "",
        authorization: header("authorization"),
        xApiKey: header("x-api-key"),
      });
      let streaming = false;
      try {
        streaming = JSON.parse(body)?.stream === true;
      } catch {
        // Not JSON: answer as a plain completion.
      }
      if ((req.url ?? "").includes("/messages")) {
        answerAnthropic(res, streaming);
      } else {
        answerOpenAI(res, streaming);
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        origin: `http://127.0.0.1:${port}`,
        seen,
        reset: () => {
          seen.length = 0;
        },
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

/** Where the HOST's environment points; a strict call must never reach it. */
const host = await startKeyRecorder();
/** Where the TENANT's per-call credentials point. */
const tenant = await startKeyRecorder();

// Nothing may leave the machine. Two nets, because the SDK reaches the wire
// two ways: `globalThis.fetch` is wrapped (below), and every other request
// goes through the SDK's own proxy support to a loopback proxy that records
// the target it was asked for and refuses it.
const offLoopback: string[] = [];
const proxy: Server = createServer((req, res) => {
  offLoopback.push(req.url ?? "");
  res.writeHead(403);
  res.end();
});
proxy.on("connect", (req, socket) => {
  offLoopback.push(`https://${(req.url ?? "").replace(/:443$/, "")}/`);
  socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
});
await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
const proxyURL = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
for (const name of ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"]) {
  process.env[name] = proxyURL;
}
process.env.NO_PROXY = "127.0.0.1,localhost";
process.env.no_proxy = "127.0.0.1,localhost";
const realFetch = globalThis.fetch;
/** Runs inside each tenant request's async scope; see the nested-helper case. */
let onTenantFetch: (() => Promise<void>) | undefined;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
  const parsed = new URL(url);
  if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
    offLoopback.push(`${parsed.origin}${parsed.pathname}`);
    return new Response(
      JSON.stringify({ error: { message: "blocked by the suite" } }),
      { status: 401, headers: { "Content-Type": "application/json" } },
    );
  }
  if (onTenantFetch && url.startsWith(tenant.origin)) {
    const hook = onTenantFetch;
    onTenantFetch = undefined;
    await hook();
  }
  return realFetch(input, init);
}) as typeof fetch;

// =============================================================================
// The host's environment: keys and base URLs a tenant must never get
// =============================================================================

const HOST_KEYS = {
  OPENAI_API_KEY: "host-openai-key",
  ANTHROPIC_API_KEY: "host-anthropic-key",
  DEEPSEEK_API_KEY: "host-deepseek-key",
  GOOGLE_AI_API_KEY: "host-google-key",
  TYPESAFE_API_KEY: "host-typesafe-key",
} as const;
Object.assign(process.env, HOST_KEYS, {
  OPENAI_BASE_URL: `${host.origin}/v1`,
  ANTHROPIC_BASE_URL: host.origin,
  DEEPSEEK_BASE_URL: `${host.origin}/v1`,
  TYPESAFE_BASE_URL: host.origin,
  FALLBACK_PROVIDER: "openai",
});

const { NeuroLink, isMissingCredentialError } =
  await import("../dist/index.js");

const { test, runSuite } = defineSuite("NeuroLink Strict Credentials", {
  offline: true,
});

const TENANT_OPENAI = {
  openai: { apiKey: "tenant-openai-key", baseURL: `${tenant.origin}/v1` },
};
const PROMPT = { input: { text: "ping" }, disableTools: true } as const;

function resetWire(): void {
  host.reset();
  tenant.reset();
  offLoopback.length = 0;
}

/** The error a call rejected with, or undefined when it resolved. */
async function rejection(call: () => Promise<unknown>): Promise<unknown> {
  try {
    await call();
    return undefined;
  } catch (error) {
    return error;
  }
}

function assertNothingSent(what: string): void {
  assertEqual(host.seen.length, 0, `${what}: the host endpoint was contacted`);
  assertEqual(tenant.seen.length, 0, `${what}: the tenant endpoint was hit`);
  assertEqual(offLoopback.length, 0, `${what}: a request left loopback`);
}

// =============================================================================
// Default behaviour is unchanged
// =============================================================================

await test("non-strict default still uses the environment key", async () => {
  resetWire();
  const neurolink = new NeuroLink();
  await neurolink.generate({ ...PROMPT, provider: "openai" });
  assert(host.seen.length > 0, "the env base URL was not used");
  assertEqual(
    host.seen[0].authorization,
    `Bearer ${HOST_KEYS.OPENAI_API_KEY}`,
    "the env key was not the one sent",
  );
});

// =============================================================================
// Strict: a missing credential is an error, and nothing is sent
// =============================================================================

for (const provider of ["openai", "anthropic", "deepseek", "google-ai"]) {
  await test(`strict generate without credentials fails before any request (${provider})`, async () => {
    resetWire();
    const neurolink = new NeuroLink({ strictCredentials: true });
    const error = await rejection(() =>
      neurolink.generate({ ...PROMPT, provider }),
    );
    assert(error !== undefined, "the call resolved with a host key in env");
    assert(
      isMissingCredentialError(error),
      "the failure is not the missing-credential error",
    );
    assertNothingSent(provider);
  });
}

await test("the missing-credential error names the provider and field, never a value", async () => {
  resetWire();
  const neurolink = new NeuroLink({ strictCredentials: true });
  const error = await rejection(() =>
    neurolink.generate({ ...PROMPT, provider: "openai" }),
  );
  let found: { code?: string; message?: string; context?: unknown } = {};
  for (
    let current = error as { cause?: unknown } | undefined;
    current;
    current = current.cause as { cause?: unknown } | undefined
  ) {
    if ((current as { code?: string }).code === "MISSING_CREDENTIAL") {
      found = current as typeof found;
      break;
    }
  }
  assertEqual(found.code, "MISSING_CREDENTIAL", "no MISSING_CREDENTIAL code");
  const text = `${found.message} ${JSON.stringify(found.context)}`;
  assert(text.includes("openai"), "the provider is not named");
  assert(text.includes("credentials.openai.apiKey"), "the field is not named");
  for (const value of Object.values(HOST_KEYS)) {
    assert(!text.includes(value), "a host key value is in the error");
  }
});

await test("strict stream without credentials fails and sends nothing", async () => {
  resetWire();
  const neurolink = new NeuroLink({ strictCredentials: true });
  const error = await rejection(async () => {
    const result = await neurolink.stream({ ...PROMPT, provider: "openai" });
    for await (const chunk of result.stream) {
      void chunk;
    }
  });
  assert(error !== undefined, "the stream completed with a host key in env");
  assert(
    isMissingCredentialError(error),
    "the failure is not the missing-credential error",
  );
  assertNothingSent("stream");
});

await test("strict with a key for another provider still refuses this one", async () => {
  resetWire();
  const neurolink = new NeuroLink({
    strictCredentials: true,
    credentials: TENANT_OPENAI,
  });
  const error = await rejection(() =>
    neurolink.generate({ ...PROMPT, provider: "anthropic" }),
  );
  assert(isMissingCredentialError(error), "anthropic ran on a host key");
  assertNothingSent("cross-provider");
});

// =============================================================================
// Strict: supplied credentials are the ones sent
// =============================================================================

await test("strict generate with per-call credentials sends the supplied key", async () => {
  resetWire();
  const neurolink = new NeuroLink({ strictCredentials: true });
  await neurolink.generate({
    ...PROMPT,
    provider: "openai",
    credentials: TENANT_OPENAI,
  });
  assertEqual(host.seen.length, 0, "the host endpoint was contacted");
  assert(tenant.seen.length > 0, "the supplied base URL was not used");
  assert(
    tenant.seen.every(
      (request) => request.authorization === "Bearer tenant-openai-key",
    ),
    "a request carried a key other than the supplied one",
  );
});

await test("strict generate with instance credentials sends the supplied key", async () => {
  resetWire();
  const neurolink = new NeuroLink({
    strictCredentials: true,
    credentials: TENANT_OPENAI,
  });
  await neurolink.generate({ ...PROMPT, provider: "openai" });
  assertEqual(host.seen.length, 0, "the host endpoint was contacted");
  assertEqual(
    tenant.seen[0]?.authorization,
    "Bearer tenant-openai-key",
    "the instance key was not the one sent",
  );
});

await test("strict stream with credentials sends the supplied key", async () => {
  resetWire();
  const neurolink = new NeuroLink({ strictCredentials: true });
  const result = await neurolink.stream({
    ...PROMPT,
    provider: "openai",
    credentials: TENANT_OPENAI,
  });
  let text = "";
  for await (const chunk of result.stream) {
    if ("content" in chunk && typeof chunk.content === "string") {
      text += chunk.content;
    }
  }
  assert(text.length > 0, "the stream produced no text");
  assertEqual(host.seen.length, 0, "the host endpoint was contacted");
  assertEqual(
    tenant.seen[0]?.authorization,
    "Bearer tenant-openai-key",
    "the supplied key was not the one sent",
  );
});

await test("strict: a key without a base URL goes to the vendor, not the env base URL", async () => {
  resetWire();
  const neurolink = new NeuroLink({ strictCredentials: true });
  // The suite's proxy refuses the vendor host, so the call itself fails.
  await rejection(() =>
    neurolink.generate({
      ...PROMPT,
      provider: "openai",
      credentials: { openai: { apiKey: "tenant-openai-key" } },
    }),
  );
  assertEqual(
    host.seen.length,
    0,
    "OPENAI_BASE_URL decided where the key went",
  );
  assert(
    offLoopback.some((url) => url.startsWith("https://api.openai.com/")),
    "the request did not go to the vendor default",
  );
});

await test("strict catalog provider with credentials sends the supplied key", async () => {
  resetWire();
  const neurolink = new NeuroLink({ strictCredentials: true });
  await neurolink.generate({
    ...PROMPT,
    provider: "deepseek",
    credentials: {
      deepseek: {
        apiKey: "tenant-deepseek-key",
        baseURL: `${tenant.origin}/v1`,
      },
    },
  });
  assertEqual(host.seen.length, 0, "the host endpoint was contacted");
  assertEqual(
    tenant.seen[0]?.authorization,
    "Bearer tenant-deepseek-key",
    "the supplied key was not the one sent",
  );
});

// =============================================================================
// Anthropic credentials file under HOME
// =============================================================================

const neurolinkHome = join(ISOLATED_HOME, ".neurolink");
const credentialsFile = join(neurolinkHome, "anthropic-credentials.json");
mkdirSync(neurolinkHome, { recursive: true });
const STORED = JSON.stringify({
  type: "oauth",
  oauth: { accessToken: "stored-file-oauth-token" },
});
writeFileSync(credentialsFile, STORED, { mode: 0o600 });

await test("control: without strict, the stored Anthropic credentials file is used", async () => {
  resetWire();
  const neurolink = new NeuroLink();
  await rejection(() =>
    neurolink.generate({ ...PROMPT, provider: "anthropic" }),
  );
  assert(
    host.seen.some((request) =>
      (request.authorization ?? "").includes("stored-file-oauth-token"),
    ),
    "the stored token never reached the wire, so the strict case proves nothing",
  );
});

// What this shows is that strict mode neither uses the stored file nor
// changes it: its token never reaches the wire and the file is left byte for
// byte as it was. Whether the file is opened at all is not observable from
// the public surface (access times are not reliable, and a read error would
// be swallowed), so the case does not claim it.
await test("strict never sends the token in ~/.neurolink/anthropic-credentials.json, and leaves the file unchanged", async () => {
  resetWire();
  const neurolink = new NeuroLink({ strictCredentials: true });
  const missing = await rejection(() =>
    neurolink.generate({ ...PROMPT, provider: "anthropic" }),
  );
  assert(
    isMissingCredentialError(missing),
    "anthropic ran without credentials",
  );
  assertNothingSent("anthropic file");

  await neurolink.generate({
    ...PROMPT,
    provider: "anthropic",
    credentials: {
      anthropic: { apiKey: "tenant-anthropic-key", baseURL: tenant.origin },
    },
  });
  assertEqual(host.seen.length, 0, "the host endpoint was contacted");
  assert(tenant.seen.length > 0, "the supplied base URL was not used");
  for (const request of tenant.seen) {
    assertEqual(
      request.xApiKey,
      "tenant-anthropic-key",
      "a request carried a key other than the supplied one",
    );
    assert(
      !(request.authorization ?? "").includes("stored-file-oauth-token"),
      "the stored token was sent",
    );
  }
  assertEqual(
    readFileSync(credentialsFile, "utf8"),
    STORED,
    "the credentials file was rewritten",
  );
  assertEqual(
    readdirSync(neurolinkHome).join(","),
    "anthropic-credentials.json",
    "a file was added under ~/.neurolink",
  );
});

// =============================================================================
// Auto-selection considers only supplied credentials
// =============================================================================

await test("strict auto-selection ignores providers the host env has keys for", async () => {
  resetWire();
  const bare = new NeuroLink({ strictCredentials: true });
  const none = await rejection(() => bare.getBestProvider());
  assert(
    isMissingCredentialError(none),
    "a provider was chosen with no credentials supplied",
  );
  assertEqual(
    await bare.hasProviderEnvVars("anthropic"),
    false,
    "anthropic was reported configured from the host env",
  );

  const supplied = new NeuroLink({
    strictCredentials: true,
    credentials: {
      deepseek: {
        apiKey: "tenant-deepseek-key",
        baseURL: `${tenant.origin}/v1`,
      },
    },
  });
  assertEqual(
    await supplied.getBestProvider(),
    "deepseek",
    "the supplied provider was not the one chosen",
  );
  assertEqual(
    await supplied.hasProviderEnvVars("deepseek"),
    true,
    "the supplied provider was not reported configured",
  );
  assertNothingSent("auto-selection");
});

await test("ProviderHealthChecker: a host asking for a tenant passes credentials and strictness, and the host env is not consulted", async () => {
  resetWire();
  const { ProviderHealthChecker, AIProviderName } =
    await import("../dist/index.js");
  // Control: outside any call and with no options, the host's key counts.
  const fromEnv = await ProviderHealthChecker.checkProviderHealth(
    AIProviderName.OPENAI,
    { cacheResults: false },
  );
  assertEqual(
    fromEnv.isConfigured,
    true,
    "the control did not see the host's configuration",
  );

  const none = await ProviderHealthChecker.checkProviderHealth(
    AIProviderName.OPENAI,
    { strictCredentials: true, includeConnectivityTest: true },
  );
  assertEqual(none.isConfigured, false, "the host env configured a tenant");

  const own = await ProviderHealthChecker.checkProviderHealth(
    AIProviderName.OPENAI,
    { strictCredentials: true, credentials: TENANT_OPENAI },
  );
  assertEqual(own.isConfigured, true, "the tenant's own key did not count");

  const other = await ProviderHealthChecker.checkProviderHealth(
    AIProviderName.ANTHROPIC,
    { strictCredentials: true, credentials: TENANT_OPENAI },
  );
  assertEqual(
    other.isConfigured,
    false,
    "a key for another provider configured this one",
  );

  // The strict answer is never cached: the next ordinary check still sees
  // the host's key.
  const after = await ProviderHealthChecker.checkProviderHealth(
    AIProviderName.OPENAI,
  );
  assertEqual(
    after.isConfigured,
    true,
    "a strict answer was served from cache",
  );
  assertNothingSent("health check");
});

await test("ProviderHealthChecker.checkVertexAnthropicSupport under strict credentials reports no valid auth and never reads the host's project", async () => {
  const { ProviderHealthChecker, runWithCredentialPolicy } =
    await import("../dist/index.js");
  // The host has a full Vertex setup: a project, a region and a
  // service-account file on disk.
  const serviceAccountFile = join(ISOLATED_HOME, "host-vertex-sa.json");
  writeFileSync(
    serviceAccountFile,
    JSON.stringify({
      type: "service_account",
      project_id: "host-sa-project",
      private_key_id: "host-key-id",
      private_key:
        "-----BEGIN PRIVATE KEY-----\nhost\n-----END PRIVATE KEY-----\n",
      client_email: "host@host-sa-project.iam.gserviceaccount.com",
      client_id: "1",
    }),
  );
  const hostVertex: Record<string, string> = {
    GOOGLE_APPLICATION_CREDENTIALS: serviceAccountFile,
    GOOGLE_VERTEX_PROJECT: "host-project",
    GOOGLE_CLOUD_PROJECT: "host-project",
    GOOGLE_CLOUD_LOCATION: "us-east5",
    GOOGLE_VERTEX_LOCATION: "us-east5",
  };
  const previous = new Map(
    Object.keys(hostVertex).map((name) => [name, process.env[name]]),
  );
  Object.assign(process.env, hostVertex);
  try {
    // Control: outside a strict scope the host's project is read.
    const fromHost = await ProviderHealthChecker.checkVertexAnthropicSupport();
    assertEqual(
      fromHost.projectConfiguration.projectId,
      "host-project",
      "the control did not see the host's project",
    );

    resetWire();
    const strict = await runWithCredentialPolicy({ strict: true }, () =>
      ProviderHealthChecker.checkVertexAnthropicSupport(),
    );
    assertEqual(
      strict.authentication.isValid,
      false,
      "strict: the host's credentials were reported valid",
    );
    assert(
      strict.authentication.issues.length > 0,
      "strict: the invalid authentication carries no issue",
    );
    assertEqual(
      strict.projectConfiguration.projectId,
      undefined,
      "strict: the host's project variables were read",
    );
    assertEqual(
      strict.hasValidProject,
      false,
      "strict: the host's project was reported valid",
    );
    assertEqual(strict.isSupported, false, "strict: reported supported");
    assertNothingSent("strict Vertex Anthropic check");
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
});

await test("strict tryDecide does not pick a decision provider from the host env", async () => {
  resetWire();
  const neurolink = new NeuroLink({ strictCredentials: true });
  const result = await neurolink.tryDecide({
    state: "The payments worker retried three times.",
    questions: { urgent: { type: "boolean", instructions: "Is this urgent?" } },
  });
  assertEqual(result, null, "a decision was made on a host key");
  assertNothingSent("tryDecide");
});

// =============================================================================
// Internal helpers inherit credentials and strictness
// =============================================================================

await test("a worker instance of a strict host is strict", async () => {
  resetWire();
  const hostInstance = new NeuroLink({ strictCredentials: true });
  const worker = hostInstance.createWorkerInstance();
  const error = await rejection(() =>
    worker.generate({ ...PROMPT, provider: "openai" }),
  );
  assert(isMissingCredentialError(error), "the worker ran on a host key");
  assertNothingSent("worker");
});

await test("a worker instance inherits its host's credentials", async () => {
  resetWire();
  const hostInstance = new NeuroLink({
    strictCredentials: true,
    credentials: TENANT_OPENAI,
  });
  const worker = hostInstance.createWorkerInstance();
  await worker.generate({ ...PROMPT, provider: "openai" });
  assertEqual(host.seen.length, 0, "the host endpoint was contacted");
  assertEqual(
    tenant.seen[0]?.authorization,
    "Bearer tenant-openai-key",
    "the worker did not send its host's key",
  );
});

await test("a helper instance built inside a strict call inherits its credentials and strictness", async () => {
  resetWire();
  // The hook runs inside the outer call's async scope (the provider's fetch),
  // which is where an internal helper (title generation, a summarizer) builds
  // its own bare instance.
  let nestedError: unknown;
  let nestedMissing: unknown;
  onTenantFetch = async () => {
    const helper = new NeuroLink();
    nestedError = await rejection(() =>
      helper.generate({ ...PROMPT, provider: "openai" }),
    );
    nestedMissing = await rejection(() =>
      helper.generate({ ...PROMPT, provider: "anthropic" }),
    );
  };
  const neurolink = new NeuroLink({ strictCredentials: true });
  await neurolink.generate({
    ...PROMPT,
    provider: "openai",
    credentials: TENANT_OPENAI,
  });
  assertEqual(nestedError, undefined, "the helper did not get the credentials");
  assert(
    isMissingCredentialError(nestedMissing),
    "the helper fell back to a host key for another provider",
  );
  assertEqual(host.seen.length, 0, "the host endpoint was contacted");
  assert(tenant.seen.length >= 2, "the helper's request did not arrive");
  assert(
    tenant.seen.every(
      (request) => request.authorization === "Bearer tenant-openai-key",
    ),
    "a request carried a key other than the supplied one",
  );
});

// =============================================================================
// Entry points other than generate(): a host's direct tool route, and code
// with no instance at all
// =============================================================================

/** A tool that reaches a provider through a bare helper instance. */
function registerProviderTool(instance: InstanceType<typeof NeuroLink>): void {
  instance.registerTool("ask_model", {
    name: "ask_model",
    description: "Calls a model",
    inputSchema: { type: "object" as const, properties: {} },
    execute: async () => {
      const helper = new NeuroLink();
      const result = await helper.generate({ ...PROMPT, provider: "openai" });
      return { answered: typeof result.content === "string" };
    },
  });
}

await test("executeTool on a strict instance, outside generate(): a tool that calls a provider never gets the host key", async () => {
  // Control: on an ordinary instance the same tool runs on the host's key.
  resetWire();
  const ordinary = new NeuroLink();
  registerProviderTool(ordinary);
  await ordinary.executeTool("ask_model", {}, { maxRetries: 0 });
  assertEqual(
    host.seen[0]?.authorization,
    `Bearer ${HOST_KEYS.OPENAI_API_KEY}`,
    "the control did not reach the host endpoint with the host key",
  );

  resetWire();
  const bare = new NeuroLink({ strictCredentials: true });
  registerProviderTool(bare);
  // The tool's own failure may come back as a rejection or as a failed
  // result; either way no model answered and nothing left the process.
  let outcome: unknown;
  try {
    outcome = await bare.executeTool("ask_model", {}, { maxRetries: 0 });
  } catch (error) {
    outcome = error;
  }
  assert(
    !JSON.stringify(outcome ?? null).includes('"answered":true'),
    "the tool's model call succeeded on a key nobody supplied",
  );
  assertNothingSent("strict executeTool with no credentials");

  resetWire();
  const supplied = new NeuroLink({
    strictCredentials: true,
    credentials: TENANT_OPENAI,
  });
  registerProviderTool(supplied);
  await supplied.executeTool("ask_model", {}, { maxRetries: 0 });
  assertEqual(host.seen.length, 0, "the host endpoint was contacted");
  assertEqual(
    tenant.seen[0]?.authorization,
    "Bearer tenant-openai-key",
    "the tool's model call did not carry the instance's key",
  );
});

await test("a helper cached across strict calls runs each call on that call's key, never an earlier caller's", async () => {
  resetWire();
  let cached: InstanceType<typeof NeuroLink> | undefined;
  const register = (instance: InstanceType<typeof NeuroLink>): void => {
    instance.registerTool("ask_cached", {
      name: "ask_cached",
      description: "Calls a model through a helper built once",
      inputSchema: { type: "object" as const, properties: {} },
      execute: async () => {
        cached ??= new NeuroLink();
        await cached.generate({ ...PROMPT, provider: "openai" });
        return { ok: true };
      },
    });
  };
  const tenantA = new NeuroLink({
    strictCredentials: true,
    credentials: TENANT_OPENAI,
  });
  const tenantB = new NeuroLink({
    strictCredentials: true,
    credentials: {
      openai: { apiKey: "tenant-b-key", baseURL: TENANT_OPENAI.openai.baseURL },
    },
  });
  register(tenantA);
  register(tenantB);
  await tenantA.executeTool("ask_cached", {}, { maxRetries: 0 });
  await tenantB.executeTool("ask_cached", {}, { maxRetries: 0 });
  assertEqual(host.seen.length, 0, "the host endpoint was contacted");
  assertEqual(
    tenant.seen.map((request) => request.authorization).join(" | "),
    "Bearer tenant-openai-key | Bearer tenant-b-key",
    "the cached helper did not use each call's own key",
  );
});

await test("an instance re-entered from inside its own call keeps that call's credentials", async () => {
  resetWire();
  // The instance's own credentials name another provider; the openai key
  // comes only from the outer call.
  const neurolink = new NeuroLink({
    strictCredentials: true,
    credentials: { anthropic: { apiKey: "instance-anthropic-key" } },
  });
  let nested: unknown;
  onTenantFetch = async () => {
    nested = await rejection(() =>
      neurolink.generate({ ...PROMPT, provider: "openai" }),
    );
  };
  await neurolink.generate({
    ...PROMPT,
    provider: "openai",
    credentials: TENANT_OPENAI,
  });
  assertEqual(nested, undefined, "the nested call lost the outer call's key");
  assertEqual(host.seen.length, 0, "the host endpoint was contacted");
  assert(
    tenant.seen.length >= 2 &&
      tenant.seen.every(
        (request) => request.authorization === "Bearer tenant-openai-key",
      ),
    "a request carried a key other than the outer call's",
  );
});

await test("not strict: a host's own instance used inside a caller's turn keeps the host's environment", async () => {
  resetWire();
  const serving = new NeuroLink();
  let hostCall: unknown;
  onTenantFetch = async () => {
    // Host code a tool runs: its own instance, no credentials of its own.
    const hostOwned = new NeuroLink();
    hostCall = await rejection(() =>
      hostOwned.generate({ ...PROMPT, provider: "openai" }),
    );
  };
  await serving.generate({
    ...PROMPT,
    provider: "openai",
    credentials: TENANT_OPENAI,
  });
  assertEqual(hostCall, undefined, "the host's own call failed");
  assertEqual(
    host.seen[0]?.authorization,
    `Bearer ${HOST_KEYS.OPENAI_API_KEY}`,
    "the host's own instance did not run on the host's key",
  );
  assertEqual(
    tenant.seen.length,
    1,
    "the host's own call was sent on the caller's key",
  );
});

await test("runWithCredentialPolicy makes instance-free code strict: AIProviderFactory.createProvider and the provider it returns", async () => {
  const { AIProviderFactory, runWithCredentialPolicy } =
    await import("../dist/index.js");
  // Control: with no policy, a directly built provider uses the host's key.
  resetWire();
  const fromEnv = await AIProviderFactory.createProvider("openai", "gpt-4o");
  await fromEnv.generate({ ...PROMPT });
  assertEqual(
    host.seen[0]?.authorization,
    `Bearer ${HOST_KEYS.OPENAI_API_KEY}`,
    "the control did not use the host key",
  );

  resetWire();
  const none = await rejection(() =>
    runWithCredentialPolicy({ strict: true }, () =>
      AIProviderFactory.createProvider("openai", "gpt-4o"),
    ),
  );
  assert(
    isMissingCredentialError(none),
    "a provider was built with no credentials supplied",
  );
  assertNothingSent("strict createProvider with no credentials");

  // Built inside the scope, used outside it: the provider stays strict and
  // keeps the credentials it was built with.
  const bound = await runWithCredentialPolicy(
    { strict: true, credentials: TENANT_OPENAI },
    () => AIProviderFactory.createProvider("openai", "gpt-4o"),
  );
  await bound.generate({ ...PROMPT });
  assertEqual(host.seen.length, 0, "the host endpoint was contacted");
  assertEqual(
    tenant.seen[0]?.authorization,
    "Bearer tenant-openai-key",
    "the bound provider did not send the supplied key",
  );
});

await test("the same bare instance outside a strict call still uses the environment", async () => {
  resetWire();
  const helper = new NeuroLink();
  await helper.generate({ ...PROMPT, provider: "openai" });
  assertEqual(
    host.seen[0]?.authorization,
    `Bearer ${HOST_KEYS.OPENAI_API_KEY}`,
    "strictness leaked out of the call it belonged to",
  );
});

globalThis.fetch = realFetch;
await host.close();
await tenant.close();
await new Promise<void>((resolve) => proxy.close(() => resolve()));
await runSuite();
