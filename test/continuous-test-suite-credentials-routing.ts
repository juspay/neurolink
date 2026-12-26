#!/usr/bin/env node
/**
 * NeuroLink credential routing - Continuous Test Suite
 *
 * Three places where a caller's credentials used to stop short of the request:
 *
 *   1. Workflow ensemble models, judges and the conditioner's synthesis model
 *      built their providers with no credentials, so they used the host's key.
 *   2. The Vertex provider wrote per-call credentials into `process.env`,
 *      where every other call in the process read them.
 *   3. Azure took its endpoint from `AZURE_OPENAI_ENDPOINT` only.
 *
 * Every upstream here is a loopback HTTP server that records the request it
 * was sent, so the suite is `offline`: nothing leaves the machine, and a
 * failure is a failure rather than a provider error to skip.
 *
 * Imports the built package only (`../dist/index.js`); run `pnpm run build`
 * first.
 *
 * Run with: pnpm run test:credentials:routing
 */

import assert from "node:assert/strict";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";

import { defineSuite } from "./helpers/harness.js";
import { assertDistFresh } from "./helpers/distFreshness.js";

import {
  AIProviderFactory,
  isMissingCredentialError,
  NeuroLink,
  runWorkflow,
} from "../dist/index.js";
import type { NeurolinkCredentials } from "../dist/index.js";

assertDistFresh();

const { test, runSuite } = defineSuite("NeuroLink credential routing", {
  offline: true,
});

// =============================================================================
// LOOPBACK STAND-INS
// =============================================================================

type Seen = {
  url: string;
  authorization: string;
  apiKeyHeader: string;
  googApiKey: string;
  model: string;
};

type StandIn = {
  origin: string;
  seen: Seen[];
  close(): Promise<void>;
};

function headerText(req: IncomingMessage, name: string): string {
  const value = req.headers[name];
  return Array.isArray(value) ? value.join(",") : (value ?? "");
}

function openAIReply(res: ServerResponse, streaming: boolean): void {
  if (!streaming) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        id: "stand-in",
        object: "chat.completion",
        created: 1,
        model: "stand-in",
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
  const chunk = (delta: Record<string, unknown>, finish: string | null) =>
    `data: ${JSON.stringify({
      id: "stand-in",
      object: "chat.completion.chunk",
      created: 1,
      model: "stand-in",
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  res.write(chunk({ role: "assistant", content: "stand-in reply" }, null));
  res.write(chunk({}, "stop"));
  res.end("data: [DONE]\n\n");
}

function geminiReply(res: ServerResponse, streaming: boolean): void {
  const payload = {
    candidates: [
      {
        content: { role: "model", parts: [{ text: "stand-in reply" }] },
        finishReason: "STOP",
        index: 0,
      },
    ],
    usageMetadata: {
      promptTokenCount: 1,
      candidatesTokenCount: 1,
      totalTokenCount: 2,
    },
  };
  if (streaming) {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(`data: ${JSON.stringify(payload)}\n\n`);
    return;
  }
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

/**
 * One server for both wire formats: a path that names a Gemini method is
 * answered in Gemini's shape, anything else as an OpenAI chat completion.
 * `delayMs` holds each reply back so concurrent calls really overlap.
 * `onRequest` runs the moment a request arrives, while the call that sent it
 * is still in flight.
 */
async function startStandIn(
  delayMs = 0,
  onRequest?: () => void,
): Promise<StandIn> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    onRequest?.();
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: { model?: string; stream?: boolean } = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        body = {};
      }
      const url = req.url ?? "";
      seen.push({
        url,
        authorization: headerText(req, "authorization"),
        apiKeyHeader: headerText(req, "api-key"),
        googApiKey: headerText(req, "x-goog-api-key"),
        model: body.model ?? "",
      });
      const respond = () => {
        if (url.includes("/foundation-models")) {
          // Bedrock's control plane (ListFoundationModels), for the health check.
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              modelSummaries: [
                {
                  modelId: "stand-in",
                  modelLifecycle: { status: "ACTIVE" },
                },
              ],
            }),
          );
        } else if (url.includes("enerateContent")) {
          geminiReply(res, url.includes("streamGenerateContent"));
        } else {
          openAIReply(res, body.stream === true);
        }
      };
      if (delayMs > 0) {
        setTimeout(respond, delayMs);
      } else {
        respond();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    seen,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

// =============================================================================
// ENVIRONMENT
// =============================================================================

/** Set (or, with undefined, unset) env vars for `fn`, then put them back. */
async function withEnv<T>(
  vars: Record<string, string | undefined>,
  fn: () => Promise<T>,
): Promise<T> {
  const before = new Map<string, string | undefined>();
  for (const [name, value] of Object.entries(vars)) {
    before.set(name, process.env[name]);
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  try {
    return await fn();
  } finally {
    for (const [name, value] of before) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
}

/** Whether a failure is strict mode's missing-credential error. */
function isMissingCredential(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 10 && current; depth += 1) {
    const candidate = current as {
      code?: unknown;
      message?: unknown;
      cause?: unknown;
    };
    if (
      candidate.code === "MISSING_CREDENTIAL" ||
      (typeof candidate.message === "string" &&
        candidate.message.includes("Missing credential in strict mode"))
    ) {
      return true;
    }
    current = candidate.cause;
  }
  return false;
}

const HOST_KEY = "sk-host-environment-key";
const TENANT_KEY = "sk-tenant-per-call-key";

// =============================================================================
// 1. WORKFLOW
// =============================================================================

const JUDGE = {
  provider: "openai",
  model: "judge-model",
  criteria: ["accuracy"] as string[],
  outputFormat: "scores",
  includeReasoning: true,
  scoreScale: { min: 0, max: 100 },
} as const;

function workflowConfig(id: string, withConditioner: boolean) {
  return {
    id,
    name: id,
    type: "ensemble" as const,
    models: [
      { provider: "openai", model: "ensemble-a" },
      { provider: "openai", model: "ensemble-b" },
    ],
    judge: JUDGE,
    ...(withConditioner
      ? {
          conditioning: {
            useConfidence: true,
            synthesisModel: { provider: "openai", model: "synthesis-model" },
          },
        }
      : {}),
  };
}

type WorkflowInput = Parameters<typeof runWorkflow>[0];
type GenerateInput = Parameters<NeuroLink["generate"]>[0];

/** The host's OpenAI env, pointed at `host` so a leak is observable. */
function hostOpenAIEnv(host: StandIn): Record<string, string | undefined> {
  return {
    OPENAI_API_KEY: HOST_KEY,
    OPENAI_BASE_URL: `${host.origin}/v1`,
    OPENAI_API_BASE: undefined,
  };
}

function tenantOpenAI(tenant: StandIn): NeurolinkCredentials {
  return { openai: { apiKey: TENANT_KEY, baseURL: `${tenant.origin}/v1` } };
}

function assertTenantOnly(
  tenant: StandIn,
  host: StandIn,
  models: readonly string[],
): void {
  assert.equal(host.seen.length, 0, "a request reached the host's endpoint");
  for (const model of models) {
    const requests = tenant.seen.filter((entry) => entry.model === model);
    assert.ok(requests.length > 0, `no request was made for ${model}`);
    assert.ok(
      requests.every((entry) => entry.authorization === `Bearer ${TENANT_KEY}`),
      `${model} was not called with the per-call key`,
    );
  }
  assert.ok(
    tenant.seen.every(
      (entry) => entry.authorization === `Bearer ${TENANT_KEY}`,
    ),
    "a workflow request carried a key other than the per-call one",
  );
}

await test("generate({ workflowConfig }): ensemble, judge and conditioner use per-call credentials", async () => {
  const tenant = await startStandIn();
  const host = await startStandIn();
  try {
    await withEnv(hostOpenAIEnv(host), async () => {
      const neurolink = new NeuroLink();
      await neurolink.generate({
        input: { text: "What is two plus two?" },
        workflowConfig: workflowConfig("routing-generate", true),
        credentials: tenantOpenAI(tenant),
      } as GenerateInput);
    });
    assertTenantOnly(tenant, host, [
      "ensemble-a",
      "ensemble-b",
      "judge-model",
      "synthesis-model",
    ]);
  } finally {
    await tenant.close();
    await host.close();
  }
});

await test("generate({ workflowConfig }): instance credentials reach the workflow too", async () => {
  const tenant = await startStandIn();
  const host = await startStandIn();
  try {
    await withEnv(hostOpenAIEnv(host), async () => {
      const neurolink = new NeuroLink({ credentials: tenantOpenAI(tenant) });
      await neurolink.generate({
        input: { text: "What is two plus two?" },
        workflowConfig: workflowConfig("routing-instance", false),
      } as GenerateInput);
    });
    assertTenantOnly(tenant, host, ["ensemble-a", "ensemble-b", "judge-model"]);
  } finally {
    await tenant.close();
    await host.close();
  }
});

await test("stream({ workflowConfig }): a lazily consumed workflow stream keeps the per-call credentials", async () => {
  const tenant = await startStandIn();
  const host = await startStandIn();
  try {
    await withEnv(hostOpenAIEnv(host), async () => {
      const neurolink = new NeuroLink();
      const result = await neurolink.stream({
        input: { text: "What is two plus two?" },
        workflowConfig: workflowConfig("routing-stream", true),
        credentials: tenantOpenAI(tenant),
      } as Parameters<NeuroLink["stream"]>[0]);
      // Consumed from a fresh macrotask, outside the async context stream()
      // was called in: the judge and conditioner run during this loop.
      await new Promise<void>((resolve, reject) => {
        setImmediate(() => {
          (async () => {
            for await (const chunk of result.stream) {
              void chunk;
            }
          })().then(resolve, reject);
        });
      });
    });
    assertTenantOnly(tenant, host, [
      "ensemble-a",
      "ensemble-b",
      "judge-model",
      "synthesis-model",
    ]);
  } finally {
    await tenant.close();
    await host.close();
  }
});

await test("runWorkflow({ credentials }): a direct caller's credentials reach every stage", async () => {
  const tenant = await startStandIn();
  const host = await startStandIn();
  try {
    await withEnv(hostOpenAIEnv(host), async () => {
      await runWorkflow(
        workflowConfig("routing-direct", true) as WorkflowInput,
        {
          prompt: "What is two plus two?",
          credentials: tenantOpenAI(tenant),
        },
      );
    });
    assertTenantOnly(tenant, host, [
      "ensemble-a",
      "ensemble-b",
      "judge-model",
      "synthesis-model",
    ]);
  } finally {
    await tenant.close();
    await host.close();
  }
});

await test("runWorkflow without credentials still uses the environment (unchanged default)", async () => {
  const host = await startStandIn();
  try {
    await withEnv(hostOpenAIEnv(host), async () => {
      await runWorkflow(
        workflowConfig("routing-default", false) as WorkflowInput,
        { prompt: "What is two plus two?" },
      );
    });
    assert.ok(host.seen.length >= 3, "the environment endpoint was not used");
    assert.ok(
      host.seen.every((entry) => entry.authorization === `Bearer ${HOST_KEY}`),
      "a default-mode request did not carry the environment key",
    );
  } finally {
    await host.close();
  }
});

await test("runWorkflow({ strictCredentials }): no workflow provider falls back to the host key", async () => {
  const host = await startStandIn();
  try {
    // A model that cannot be built is recorded as a failed response rather
    // than thrown, so the run either rejects or reports no success.
    let succeeded = 0;
    let missingCredential = 0;
    await withEnv(hostOpenAIEnv(host), async () => {
      try {
        const result = await runWorkflow(
          workflowConfig("routing-strict", true) as WorkflowInput,
          { prompt: "What is two plus two?", strictCredentials: true },
        );
        for (const response of result.ensembleResponses ?? []) {
          if (response.status === "success") {
            succeeded += 1;
          }
          if (
            typeof response.error === "string" &&
            response.error.includes("Missing credential in strict mode")
          ) {
            missingCredential += 1;
          }
        }
      } catch (error) {
        missingCredential += isMissingCredential(error) ? 2 : 0;
      }
    });
    assert.equal(
      succeeded,
      0,
      "a strict workflow model ran with no credentials",
    );
    assert.equal(
      missingCredential,
      2,
      "the ensemble models did not fail as missing credentials",
    );
    assert.equal(host.seen.length, 0, "a request reached the host's endpoint");
  } finally {
    await host.close();
  }
});

// =============================================================================
// 2. VERTEX
// =============================================================================

const GOOGLE_ENV_NAMES = [
  "GOOGLE_API_KEY",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_PROJECT_ID",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_VERTEX_API_KEY",
  "GOOGLE_VERTEX_BASE_URL",
  "GOOGLE_VERTEX_PROJECT",
  "GOOGLE_VERTEX_LOCATION",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_APPLICATION_CREDENTIALS_NEUROLINK",
  "GOOGLE_SERVICE_ACCOUNT_KEY",
  "GOOGLE_AUTH_CLIENT_EMAIL",
  "GOOGLE_AUTH_PRIVATE_KEY",
  "VERTEX_PROJECT_ID",
  "VERTEX_LOCATION",
] as const;

/** A Google environment with nothing configured, so only credentials count. */
const NO_GOOGLE_ENV: Record<string, string | undefined> = Object.fromEntries(
  GOOGLE_ENV_NAMES.map((name) => [name, undefined]),
);

function googleEnvSnapshot(): string {
  return JSON.stringify(
    Object.keys(process.env)
      .filter((name) => /^(GOOGLE_|VERTEX_|GEMINI_)/.test(name))
      .sort()
      .map((name) => [name, process.env[name]]),
  );
}

function vertexCall(
  neurolink: NeuroLink,
  credentials: NeurolinkCredentials["vertex"],
): Promise<unknown> {
  return neurolink.generate({
    input: { text: "Say hello" },
    provider: "vertex",
    model: "gemini-2.5-flash",
    disableTools: true,
    credentials: { vertex: credentials },
  } as GenerateInput);
}

await test("vertex: two concurrent calls each send their own key and leave process.env alone", async () => {
  const first = await startStandIn(150);
  const second = await startStandIn(150);
  try {
    await withEnv(NO_GOOGLE_ENV, async () => {
      const before = googleEnvSnapshot();
      const neurolink = new NeuroLink();
      await Promise.all([
        vertexCall(neurolink, {
          apiKey: "vertex-key-first",
          baseURL: first.origin,
        }),
        vertexCall(neurolink, {
          apiKey: "vertex-key-second",
          baseURL: second.origin,
        }),
      ]);
      assert.equal(
        googleEnvSnapshot(),
        before,
        "a Vertex call changed the Google environment variables",
      );
    });
    assert.ok(first.seen.length > 0, "the first endpoint saw no request");
    assert.ok(second.seen.length > 0, "the second endpoint saw no request");
    assert.ok(
      first.seen.every((entry) => entry.googApiKey === "vertex-key-first"),
      "the first endpoint saw a key that was not its own",
    );
    assert.ok(
      second.seen.every((entry) => entry.googApiKey === "vertex-key-second"),
      "the second endpoint saw a key that was not its own",
    );
  } finally {
    await first.close();
    await second.close();
  }
});

await test("vertex: per-call project and location are not written to process.env", async () => {
  // Strict credentials, so a key next to a project and location is the
  // credential (no ADC to reach Google for a token) and the call really goes
  // out to the stand-in. The environment is compared before the call, at the
  // moment the request arrives, and after: a write the provider undid once
  // the call ended would still show at the request.
  let before = "";
  const atRequest: string[] = [];
  const tenant = await startStandIn(0, () => {
    atRequest.push(googleEnvSnapshot());
  });
  try {
    await withEnv(NO_GOOGLE_ENV, async () => {
      before = googleEnvSnapshot();
      await vertexCall(new NeuroLink({ strictCredentials: true }), {
        apiKey: "vertex-key-with-project",
        projectId: "tenant-project",
        location: "europe-west4",
        baseURL: tenant.origin,
      });
      assert.equal(
        googleEnvSnapshot(),
        before,
        "per-call Vertex credentials were left in the environment",
      );
    });
    assert.ok(tenant.seen.length > 0, "the Vertex call made no request");
    assert.equal(
      atRequest.length,
      tenant.seen.length,
      "a request arrived without the environment being read",
    );
    assert.ok(
      atRequest.every((snapshot) => snapshot === before),
      "per-call Vertex credentials were in the environment while the request was made",
    );
    assert.ok(
      tenant.seen.every(
        (entry) => entry.googApiKey === "vertex-key-with-project",
      ),
      "the request did not carry the per-call key",
    );
  } finally {
    await tenant.close();
  }
});

await test("vertex: a per-call key wins over the environment's Express key and endpoint", async () => {
  const tenant = await startStandIn();
  const host = await startStandIn();
  try {
    await withEnv(
      {
        ...NO_GOOGLE_ENV,
        GOOGLE_VERTEX_API_KEY: "vertex-host-key",
        GOOGLE_VERTEX_BASE_URL: host.origin,
      },
      async () => {
        await vertexCall(new NeuroLink(), {
          apiKey: "vertex-tenant-key",
          baseURL: tenant.origin,
        });
      },
    );
    assert.equal(host.seen.length, 0, "a request reached the host's endpoint");
    assert.ok(tenant.seen.length > 0, "the per-call endpoint saw no request");
    assert.ok(
      tenant.seen.every((entry) => entry.googApiKey === "vertex-tenant-key"),
      "the request did not carry the per-call key",
    );
  } finally {
    await tenant.close();
    await host.close();
  }
});

await test("vertex: a call that names its own project or location never uses the environment's Express key", async () => {
  // The caller named a Google account of its own and supplied no key, so the
  // host's Express key (GOOGLE_VERTEX_API_KEY) would send the call on the
  // host's account. With no service account and no ADC set up, the call
  // fails before any request instead.
  const host = await startStandIn();
  try {
    for (const account of [
      { projectId: "tenant-project" },
      { location: "europe-west4" },
      { projectId: "tenant-project", location: "europe-west4" },
    ]) {
      let failure: unknown;
      await withEnv(
        {
          ...NO_GOOGLE_ENV,
          GOOGLE_VERTEX_API_KEY: "vertex-host-key",
          GOOGLE_VERTEX_BASE_URL: host.origin,
        },
        async () => {
          failure = await vertexCall(new NeuroLink(), account).then(
            () => undefined,
            (error: unknown) => error,
          );
        },
      );
      assert.ok(
        failure instanceof Error,
        `a call naming ${Object.keys(account).join("+")} was not refused`,
      );
      assert.equal(
        host.seen.length,
        0,
        `a call naming ${Object.keys(account).join("+")} reached the host's Express endpoint`,
      );
    }
    // Control: with nothing named, the environment's Express key still applies.
    await withEnv(
      {
        ...NO_GOOGLE_ENV,
        GOOGLE_VERTEX_API_KEY: "vertex-host-key",
        GOOGLE_VERTEX_BASE_URL: host.origin,
      },
      () =>
        new NeuroLink().generate({
          input: { text: "Say hello" },
          provider: "vertex",
          model: "gemini-2.5-flash",
          disableTools: true,
        } as GenerateInput),
    );
    assert.ok(host.seen.length > 0, "the environment's Express key was unused");
    assert.ok(
      host.seen.every((entry) => entry.googApiKey === "vertex-host-key"),
      "the control did not carry the environment's Express key",
    );
  } finally {
    await host.close();
  }
});

await test("vertex strict: no credentials fails before any request, whatever the host has set", async () => {
  const host = await startStandIn();
  try {
    let failure: unknown;
    await withEnv(
      {
        ...NO_GOOGLE_ENV,
        GOOGLE_VERTEX_API_KEY: "vertex-host-key",
        GOOGLE_VERTEX_BASE_URL: host.origin,
      },
      async () => {
        const neurolink = new NeuroLink({ strictCredentials: true });
        try {
          await neurolink.generate({
            input: { text: "Say hello" },
            provider: "vertex",
            model: "gemini-2.5-flash",
            disableTools: true,
          } as GenerateInput);
        } catch (error) {
          failure = error;
        }
      },
    );
    assert.ok(
      isMissingCredential(failure),
      "the failure was not the missing-credential error",
    );
    assert.equal(host.seen.length, 0, "a request reached the host's endpoint");
  } finally {
    await host.close();
  }
});

await test("vertex strict: a supplied key is sent, and the host's endpoint override is ignored", async () => {
  const tenant = await startStandIn();
  const host = await startStandIn();
  try {
    await withEnv(
      {
        ...NO_GOOGLE_ENV,
        GOOGLE_VERTEX_API_KEY: "vertex-host-key",
        GOOGLE_VERTEX_BASE_URL: host.origin,
        GOOGLE_CLOUD_PROJECT: "host-project",
      },
      async () => {
        await vertexCall(new NeuroLink({ strictCredentials: true }), {
          apiKey: "vertex-tenant-key",
          baseURL: tenant.origin,
        });
      },
    );
    assert.equal(host.seen.length, 0, "a request reached the host's endpoint");
    assert.ok(tenant.seen.length > 0, "the per-call endpoint saw no request");
    assert.ok(
      tenant.seen.every((entry) => entry.googApiKey === "vertex-tenant-key"),
      "the request did not carry the per-call key",
    );
  } finally {
    await tenant.close();
    await host.close();
  }
});

// =============================================================================
// 3. AZURE
// =============================================================================

function azureCall(
  neurolink: NeuroLink,
  credentials?: NeurolinkCredentials["azure"],
): Promise<unknown> {
  return neurolink.generate({
    input: { text: "Say hello" },
    provider: "azure",
    model: "tenant-deployment",
    disableTools: true,
    ...(credentials ? { credentials: { azure: credentials } } : {}),
  } as GenerateInput);
}

function hostAzureEnv(host: StandIn): Record<string, string | undefined> {
  return {
    AZURE_OPENAI_ENDPOINT: host.origin,
    AZURE_OPENAI_API_KEY: "azure-host-key",
  };
}

await test("azure: a resourceName that is not one DNS label is refused before any request", async () => {
  const host = await startStandIn();
  try {
    for (const resourceName of [
      "evil.example/x#",
      "a.b",
      "has space",
      "-lead",
    ]) {
      let refused: unknown;
      await withEnv(hostAzureEnv(host), async () => {
        refused = await azureCall(new NeuroLink(), {
          apiKey: "azure-tenant-key",
          resourceName,
        }).then(
          () => undefined,
          (error: unknown) => error,
        );
      });
      assert.ok(
        refused instanceof Error,
        "an invalid resourceName was accepted",
      );
      assert.match(
        refused.message,
        /credentials\.azure\.resourceName/,
        "the refusal does not name the field",
      );
    }
    assert.equal(host.seen.length, 0, "a request was sent");
  } finally {
    await host.close();
  }
});

await test("azure: a per-call endpoint wins over AZURE_OPENAI_ENDPOINT", async () => {
  const tenant = await startStandIn();
  const host = await startStandIn();
  try {
    await withEnv(hostAzureEnv(host), async () => {
      await azureCall(new NeuroLink(), {
        apiKey: "azure-tenant-key",
        endpoint: tenant.origin,
      });
    });
    assert.equal(host.seen.length, 0, "a request reached the env endpoint");
    assert.equal(tenant.seen.length, 1, "the per-call endpoint was not used");
    assert.equal(
      tenant.seen[0]?.apiKeyHeader,
      "azure-tenant-key",
      "the request did not carry the per-call key",
    );
    assert.ok(
      tenant.seen[0]?.url.includes("/openai/deployments/tenant-deployment/"),
      "the request did not use the deployment route",
    );
  } finally {
    await tenant.close();
    await host.close();
  }
});

await test("azure: an instance-level endpoint applies, and a per-call one with its own key overrides it", async () => {
  const instance = await startStandIn();
  const call = await startStandIn();
  const host = await startStandIn();
  try {
    await withEnv(hostAzureEnv(host), async () => {
      const neurolink = new NeuroLink({
        credentials: {
          azure: { apiKey: "azure-instance-key", endpoint: instance.origin },
        },
      });
      await azureCall(neurolink);
      await azureCall(neurolink, {
        apiKey: "azure-call-key",
        endpoint: call.origin,
      });
    });
    assert.equal(host.seen.length, 0, "a request reached the env endpoint");
    assert.equal(instance.seen.length, 1, "the instance endpoint was not used");
    assert.equal(call.seen.length, 1, "the per-call endpoint was not used");
    assert.equal(
      call.seen[0]?.apiKeyHeader,
      "azure-call-key",
      "the per-call endpoint did not get the per-call key",
    );
  } finally {
    await instance.close();
    await call.close();
    await host.close();
  }
});

await test("azure: a per-call endpoint without its own key is refused, so neither the instance key nor the env key goes there", async () => {
  const instance = await startStandIn();
  const call = await startStandIn();
  const host = await startStandIn();
  try {
    let refused: unknown;
    await withEnv(hostAzureEnv(host), async () => {
      const neurolink = new NeuroLink({
        credentials: {
          azure: { apiKey: "azure-instance-key", endpoint: instance.origin },
        },
      });
      refused = await azureCall(neurolink, { endpoint: call.origin }).then(
        () => undefined,
        (error: unknown) => error,
      );
    });
    assert.ok(
      refused instanceof Error,
      "the endpoint-only call was not refused",
    );
    assert.match(
      refused.message,
      /credentials\.azure\.apiKey/,
      "the refusal does not name the missing key",
    );
    assert.equal(
      call.seen.length,
      0,
      "a request reached the per-call endpoint",
    );
    assert.equal(
      instance.seen.length,
      0,
      "a request reached the instance endpoint",
    );
    assert.equal(host.seen.length, 0, "a request reached the env endpoint");
  } finally {
    await instance.close();
    await call.close();
    await host.close();
  }
});

await test("azure: an endpoint with no key anywhere gets the missing-key error, not a plain one", async () => {
  const call = await startStandIn();
  try {
    let refused: unknown;
    await withEnv(
      { AZURE_OPENAI_ENDPOINT: undefined, AZURE_OPENAI_API_KEY: undefined },
      async () => {
        refused = await azureCall(new NeuroLink(), {
          endpoint: call.origin,
        }).then(
          () => undefined,
          (error: unknown) => error,
        );
      },
    );
    assert.ok(
      refused instanceof Error,
      "the endpoint-only call was not refused",
    );
    assert.match(
      refused.message,
      /credentials\.azure\.apiKey/,
      "the refusal does not name the missing key",
    );
    assert.ok(
      isMissingCredentialError(refused),
      "the refusal is not classified as a missing credential",
    );
    assert.equal(call.seen.length, 0, "a request reached the endpoint");
  } finally {
    await call.close();
  }
});

await test("azure: a resourceName without its own key is ignored as on release, and refused in a strict instance", async () => {
  const host = await startStandIn();
  try {
    let strictRefusal: unknown;
    await withEnv(hostAzureEnv(host), async () => {
      await azureCall(new NeuroLink(), { resourceName: "tenant-resource" });
      strictRefusal = await azureCall(
        new NeuroLink({ strictCredentials: true }),
        { resourceName: "tenant-resource" },
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
    });
    assert.equal(
      host.seen.length,
      1,
      "the call without a key did not reach the env endpoint as before",
    );
    assert.equal(
      host.seen[0]?.apiKeyHeader,
      "azure-host-key",
      "the call without a key did not use the env key as before",
    );
    assert.ok(
      strictRefusal instanceof Error,
      "a strict call naming a resource without a key was not refused",
    );
    assert.match(
      strictRefusal.message,
      /credentials\.azure\.apiKey/,
      "the strict refusal does not name the missing key",
    );
  } finally {
    await host.close();
  }
});

await test("azure: with no endpoint credential the environment endpoint is still used (unchanged default)", async () => {
  const host = await startStandIn();
  try {
    await withEnv(hostAzureEnv(host), async () => {
      await azureCall(new NeuroLink());
    });
    assert.equal(host.seen.length, 1, "the env endpoint was not used");
    assert.equal(
      host.seen[0]?.apiKeyHeader,
      "azure-host-key",
      "the env key was not used",
    );
  } finally {
    await host.close();
  }
});

await test("azure strict: neither the env key nor the env endpoint is used", async () => {
  const tenant = await startStandIn();
  const host = await startStandIn();
  try {
    let noCredentials: unknown;
    let keyOnly: unknown;
    await withEnv(hostAzureEnv(host), async () => {
      const neurolink = new NeuroLink({ strictCredentials: true });
      await azureCall(neurolink).catch((error: unknown) => {
        noCredentials = error;
      });
      await azureCall(neurolink, { apiKey: "azure-tenant-key" }).catch(
        (error: unknown) => {
          keyOnly = error;
        },
      );
      await azureCall(neurolink, {
        apiKey: "azure-tenant-key",
        endpoint: tenant.origin,
      });
    });
    assert.ok(
      isMissingCredential(noCredentials),
      "a strict call with no credentials did not fail as a missing credential",
    );
    assert.ok(
      isMissingCredential(keyOnly),
      "a strict call with a key and no endpoint did not fail as a missing credential",
    );
    assert.equal(host.seen.length, 0, "a request reached the env endpoint");
    assert.equal(tenant.seen.length, 1, "the supplied endpoint was not used");
    assert.equal(
      tenant.seen[0]?.apiKeyHeader,
      "azure-tenant-key",
      "the request did not carry the supplied key",
    );
  } finally {
    await tenant.close();
    await host.close();
  }
});

// =============================================================================
// 4. OPENAI-COMPATIBLE: A PER-CALL BASE URL CARRIES ITS OWN KEY
// =============================================================================

function groqCall(
  neurolink: NeuroLink,
  credentials?: NeurolinkCredentials["groq"],
): Promise<unknown> {
  return neurolink.generate({
    input: { text: "Say hello" },
    provider: "groq",
    model: "openai/gpt-oss-20b",
    disableTools: true,
    ...(credentials ? { credentials: { groq: credentials } } : {}),
  } as GenerateInput);
}

await test("groq: a per-call baseURL without its own key is refused when the key would be the instance's, or in a strict instance", async () => {
  const call = await startStandIn();
  try {
    const refusals: unknown[] = [];
    await withEnv({ GROQ_API_KEY: "groq-host-key" }, async () => {
      for (const neurolink of [
        new NeuroLink({ credentials: { groq: { apiKey: "groq-inst-key" } } }),
        new NeuroLink({
          strictCredentials: true,
          credentials: { groq: { apiKey: "groq-inst-key" } },
        }),
      ]) {
        refusals.push(
          await groqCall(neurolink, { baseURL: `${call.origin}/v1` }).then(
            () => undefined,
            (error: unknown) => error,
          ),
        );
      }
    });
    for (const [index, refused] of refusals.entries()) {
      const which = index === 0 ? "instance key" : "strict instance";
      assert.ok(
        refused instanceof Error,
        `${which}: the baseURL-only call was not refused`,
      );
      assert.match(
        refused.message,
        /credentials\.groq\.apiKey/,
        `${which}: the refusal does not name the missing key`,
      );
    }
    assert.equal(call.seen.length, 0, "a request reached the per-call baseURL");
  } finally {
    await call.close();
  }
});

await test("groq: outside strict mode, a per-call baseURL with no instance key still takes the environment key, as on release", async () => {
  const call = await startStandIn();
  try {
    await withEnv({ GROQ_API_KEY: "groq-host-key" }, async () => {
      await groqCall(new NeuroLink(), { baseURL: `${call.origin}/v1` });
    });
    assert.equal(call.seen.length, 1, "the per-call baseURL was not used");
    assert.equal(
      call.seen[0]?.authorization,
      "Bearer groq-host-key",
      "the request did not carry the environment key",
    );
  } finally {
    await call.close();
  }
});

await test("groq: a per-call baseURL with its own key goes to that URL with that key", async () => {
  const call = await startStandIn();
  try {
    await withEnv({ GROQ_API_KEY: "groq-host-key" }, async () => {
      await groqCall(
        new NeuroLink({ credentials: { groq: { apiKey: "groq-inst-key" } } }),
        { apiKey: "groq-call-key", baseURL: `${call.origin}/v1` },
      );
    });
    assert.equal(call.seen.length, 1, "the per-call baseURL was not used");
    assert.equal(
      call.seen[0]?.authorization,
      "Bearer groq-call-key",
      "the request did not carry the per-call key",
    );
  } finally {
    await call.close();
  }
});

// =============================================================================
// 5. BEDROCK HEALTH CHECK
// =============================================================================

await test("bedrock: checkBedrockHealth signs for the provider's resolved region (credentials.bedrock.region), not AWS_REGION", async () => {
  // AWS_ENDPOINT_URL_BEDROCK (the SDK's configured-endpoint variable) points
  // the control-plane client at the stand-in; the region the request was
  // signed for is in the SigV4 credential scope of its Authorization header.
  const control = await startStandIn();
  try {
    await withEnv(
      {
        AWS_REGION: "us-east-1",
        AWS_DEFAULT_REGION: "us-east-1",
        AWS_ENDPOINT_URL_BEDROCK: control.origin,
        AWS_ENDPOINT_URL: undefined,
        AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: undefined,
        AWS_PROFILE: undefined,
        AWS_ACCESS_KEY_ID: undefined,
        AWS_SECRET_ACCESS_KEY: undefined,
        AWS_SESSION_TOKEN: undefined,
      },
      async () => {
        const provider = await AIProviderFactory.createProvider(
          "bedrock",
          "anthropic.claude-3-haiku-20240307-v1:0",
          false,
          undefined,
          undefined,
          {
            bedrock: {
              accessKeyId: "AKIATENANTKEY",
              secretAccessKey: "tenant-secret",
              region: "eu-west-3",
            },
          },
        );
        const check: unknown = Reflect.get(provider, "checkBedrockHealth");
        assert.equal(
          typeof check,
          "function",
          "the Bedrock provider has no checkBedrockHealth",
        );
        await (check as () => Promise<void>).call(provider);
      },
    );
    assert.equal(control.seen.length, 1, "the health check made no request");
    const scope = /Credential=([^/]+)\/\d{8}\/([^/]+)\/bedrock\//.exec(
      control.seen[0]?.authorization ?? "",
    );
    assert.ok(scope, "the health check request was not SigV4-signed");
    assert.equal(
      scope[1],
      "AKIATENANTKEY",
      "the health check was not signed with the supplied key",
    );
    assert.equal(
      scope[2],
      "eu-west-3",
      "the health check was not signed for the supplied region",
    );
  } finally {
    await control.close();
  }
});

await runSuite();
