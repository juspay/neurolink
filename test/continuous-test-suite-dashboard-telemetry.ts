#!/usr/bin/env tsx
/**
 * Continuous Test Suite: authenticated OTLP ingestion (`/opentelemetry/v1/*`)
 * and the app events API (`/v1/evals/stt/events`) on the dashboard server,
 * end to end against the BUILT CLI. A loopback stand-in plays the telemetry
 * store (an OTLP/HTTP base, as OpenObserve's `/api/<org>` is) and Langfuse's
 * ingestion API; apps sign in with app sign-in (RFC 8252 + PKCE) through a
 * loopback OpenID Connect stand-in, so every caller is a real person with a
 * real access token.
 *
 * What is covered: JSON and gzip'd protobuf logs forwarded with the caller's
 * `enduser.id` / `enduser.email` stamped and any client-sent `enduser.*`
 * stripped, `service.name` kept and used as the `stream-name`; traces
 * forwarded; 401 anonymous; 404 `TELEMETRY_DISABLED` and 404 events when
 * those are off; 502 with a fixed message when the store is down; events
 * idempotent by id, the 200-event cap, no dictated text, GET scoped to the
 * caller (operators see all), forwarded as OTLP logs to `vaani-events` and
 * attached in Langfuse to the call's stt-eval trace; the events and OTLP
 * limits separate from the server-wide limit, which counts per person.
 *
 * Offline: assertion messages never quote a payload.
 *
 * Run: pnpm run build && pnpm exec tsx test/continuous-test-suite-dashboard-telemetry.ts
 */

import "./helpers/credentialFreeEnv.js";
import { createHash, randomBytes } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import { assertDistFresh } from "./helpers/distFreshness.js";
import {
  assert,
  assertNotNull,
  defineSuite,
  delay,
  tempDir,
} from "./helpers/harness.js";
import {
  appSignIn,
  call,
  errorCodeOf,
  freePort,
  readRequestBody,
  startDashboardServer,
  startOidcStandIn,
  SUITE_PROFILES,
  writeSpaStandIn,
  type AppTokens,
  type DashboardServer,
} from "./helpers/dashboardSuiteShared.js";

assertDistFresh({ entrypoints: ["dist/index.js", "dist/cli/index.js"] });
process.env.NEUROLINK_SKIP_MCP = "true";

const EVENTS_LIMIT = 16;
const TELEMETRY_LIMIT = 40;
const UPSTREAM_SECRET_TEXT = "store-internal-detail-7f3a";

const { test, runSuite } = defineSuite(
  "Dashboard OTLP ingestion and app events",
  {
    offline: true,
    perTestTimeoutMs: 90_000,
  },
);

type OtlpRoot = {
  opentelemetry: {
    proto: {
      collector: {
        logs: {
          v1: {
            ExportLogsServiceRequest: {
              fromObject(value: unknown): unknown;
              encode(message: unknown): { finish(): Uint8Array };
              decode(bytes: Uint8Array): unknown;
              toObject(
                message: unknown,
                options: Record<string, unknown>,
              ): unknown;
            };
          };
        };
      };
    };
  };
};

const otlp = createRequire(import.meta.url)(
  "@opentelemetry/otlp-transformer/build/src/generated/root.js",
) as OtlpRoot;
const LogsRequest =
  otlp.opentelemetry.proto.collector.logs.v1.ExportLogsServiceRequest;

type Captured = {
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
};

type StoreStandIn = {
  base: string;
  origin: string;
  captured: Captured[];
  failing: boolean;
  close: () => Promise<void>;
};

async function startStoreStandIn(): Promise<StoreStandIn> {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const state: StoreStandIn = {
    base: `${origin}/api/default`,
    origin,
    captured: [],
    failing: false,
    close: async () => undefined,
  };
  const server = createHttpServer(async (req, res) => {
    const body = await readRequestBody(req);
    state.captured.push({ path: req.url ?? "", headers: req.headers, body });
    if (state.failing) {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(UPSTREAM_SECRET_TEXT);
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      req.url === "/api/public/ingestion"
        ? JSON.stringify({ successes: [], errors: [] })
        : "{}",
    );
  });
  await new Promise<void>((done) =>
    server.listen(port, "127.0.0.1", () => done()),
  );
  state.close = () =>
    new Promise<void>((done) => {
      server.closeAllConnections();
      server.close(() => done());
    });
  return state;
}

type JsonAttribute = { key: string; value: { stringValue?: string } };

function resourceAttributes(payload: unknown): JsonAttribute[] {
  const first = (
    payload as {
      resourceLogs?: Array<{ resource?: { attributes?: JsonAttribute[] } }>;
    }
  ).resourceLogs?.[0];
  return first?.resource?.attributes ?? [];
}

function attributeOf(
  attributes: JsonAttribute[],
  key: string,
): string | undefined {
  return attributes.find((attribute) => attribute.key === key)?.value
    .stringValue;
}

function anyEnduserLeft(payload: unknown, spoof: string): boolean {
  return JSON.stringify(payload).includes(spoof);
}

async function waitFor<T>(
  probe: () => T | undefined,
  ms = 5_000,
): Promise<T | undefined> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value !== undefined || Date.now() > deadline) {
      return value;
    }
    await delay(50);
  }
}

function logsJson(service: string, spoof: string): Record<string, unknown> {
  return {
    resourceLogs: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: service } },
            { key: "service.version", value: { stringValue: "1.2.3" } },
            { key: "enduser.id", value: { stringValue: spoof } },
          ],
        },
        scopeLogs: [
          {
            logRecords: [
              {
                timeUnixNano: "1793000000000000000",
                severityText: "INFO",
                body: { stringValue: "dictation started" },
                attributes: [
                  { key: "latency.s", value: { doubleValue: 0.5 } },
                  {
                    key: "enduser.email",
                    value: { stringValue: `${spoof}@example.com` },
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  };
}

function eventsBody(
  installId: string,
  events: Array<Record<string, unknown>>,
): Record<string, unknown> {
  return {
    client: {
      name: "Vaani",
      version: "0.9.0",
      os: "macOS 15.1",
      install_id: installId,
    },
    events,
  };
}

function event(
  id: string,
  type: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { id, ts: Date.now() / 1000, type, data: { ms: 120 }, ...extra };
}

let server: DashboardServer;

await runSuite(async () => {
  const oidc = await startOidcStandIn();
  const store = await startStoreStandIn();
  const spaDir = tempDir("neurolink-telemetry-spa-");
  writeSpaStandIn(spaDir);
  server = await startDashboardServer({
    issuer: oidc.issuer,
    spaDir,
    dbDir: join(tempDir("neurolink-telemetry-db-"), "pglite"),
    env: {
      NEUROLINK_DASHBOARD_OPERATORS: SUITE_PROFILES.alice.email,
      NEUROLINK_TELEMETRY_OTLP_ENDPOINT: store.base,
      NEUROLINK_TELEMETRY_OTLP_HEADERS:
        "Authorization=Basic%20c3VpdGU6c3VpdGU=,X-Org=default",
      NEUROLINK_TELEMETRY_RATE_LIMIT: String(TELEMETRY_LIMIT),
      NEUROLINK_STT_EVAL_ENABLED: "1",
      NEUROLINK_STT_EVAL_DIR: tempDir("neurolink-telemetry-evals-"),
      NEUROLINK_STT_EVENTS_RATE_LIMIT: String(EVENTS_LIMIT),
      NEUROLINK_STT_EVAL_LANGFUSE_PUBLIC_KEY: "pk-suite",
      NEUROLINK_STT_EVAL_LANGFUSE_SECRET_KEY: "sk-suite",
      NEUROLINK_STT_EVAL_LANGFUSE_BASE_URL: store.origin,
      // The server's own telemetry, to the same stand-in under another base.
      OTEL_EXPORTER_OTLP_ENDPOINT: `${store.origin}/own`,
      OTEL_EXPORTER_OTLP_HEADERS: "x-own=1",
      OTEL_SERVICE_NAME: "neurolink-suite-server",
    },
    args: ["--rate-limit", "60"],
  });

  let alice: AppTokens | undefined;
  let bob: AppTokens | undefined;

  try {
    alice = (await appSignIn(server, "alice")).tokens;
    bob = (await appSignIn(server, "bob")).tokens;

    await test("a browser opening /opentelemetry is sent to the logs UI; nothing under it opens", async () => {
      const page = await call(server, "GET", "/opentelemetry");
      assert(
        page.status === 302 &&
          page.headers.get("location") === "/openobserve/web/",
        `GET /opentelemetry answered ${page.status}, expected a redirect to the logs UI`,
      );
      for (const path of [
        "/opentelemetry/v1/logs",
        "/opentelemetry/anything",
      ]) {
        const under = await call(server, "GET", path);
        assert(
          under.status === 401 || under.status === 404,
          `GET ${path} answered ${under.status} without credentials`,
        );
        assert(
          under.status !== 302,
          `GET ${path} was redirected like the base`,
        );
      }
    });

    await test("OTLP without credentials is a 401 and nothing is forwarded", async () => {
      const before = store.captured.length;
      const reply = await call(server, "POST", "/opentelemetry/v1/logs", {
        body: logsJson("vaani", "spoof-user"),
      });
      assert(
        reply.status === 401,
        `an anonymous export answered ${reply.status}, expected 401`,
      );
      assert(
        store.captured.length === before,
        "an anonymous export reached the store",
      );
    });

    await test("JSON logs are forwarded with enduser stamped, client enduser.* stripped, service.name kept as the stream", async () => {
      assertNotNull(alice, "sign-in failed");
      const before = store.captured.length;
      const reply = await call(server, "POST", "/opentelemetry/v1/logs", {
        bearer: alice.access_token,
        body: logsJson("Vaani Mac", "spoof-user"),
      });
      assert(reply.status === 200, `a JSON export answered ${reply.status}`);
      const forwarded = store.captured
        .slice(before)
        .find((entry) => entry.path === "/api/default/v1/logs");
      assert(
        forwarded !== undefined,
        "the export did not reach /api/default/v1/logs",
      );
      assert(
        forwarded?.headers["stream-name"] === "vaani_mac",
        "the stream-name header is not the sanitised service.name",
      );
      assert(
        forwarded?.headers.authorization === "Basic c3VpdGU6c3VpdGU=" &&
          forwarded.headers["x-org"] === "default",
        "the configured store headers were not sent",
      );
      const forwardedJson = forwarded?.body.toString("utf8") ?? "{}";
      assert(
        !forwardedJson.includes("doubleValue") &&
          forwardedJson.includes(
            '"key":"latency.s","value":{"stringValue":"0.5"}',
          ),
        "a decimal attribute was not forwarded as text (OpenObserve refuses doubleValue)",
      );
      const payload: unknown = JSON.parse(forwardedJson);
      const attributes = resourceAttributes(payload);
      assert(
        attributeOf(attributes, "enduser.id") === SUITE_PROFILES.alice.sub,
        "enduser.id is not the caller",
      );
      assert(
        attributeOf(attributes, "enduser.email") === SUITE_PROFILES.alice.email,
        "enduser.email is not the caller",
      );
      assert(
        attributeOf(attributes, "service.name") === "Vaani Mac" &&
          attributeOf(attributes, "service.version") === "1.2.3",
        "service.name or service.version was not kept",
      );
      assert(
        !anyEnduserLeft(payload, "spoof-user"),
        "a client-sent enduser value survived",
      );
    });

    await test("gzip'd protobuf logs are decoded, stamped and re-encoded", async () => {
      assertNotNull(bob, "sign-in failed");
      const message = LogsRequest.fromObject(logsJson("vaani", "spoof-proto"));
      const bytes = gzipSync(Buffer.from(LogsRequest.encode(message).finish()));
      const before = store.captured.length;
      const reply = await call(server, "POST", "/opentelemetry/v1/logs", {
        bearer: bob.access_token,
        raw: {
          body: bytes,
          contentType: "application/x-protobuf",
          encoding: "gzip",
        },
      });
      assert(
        reply.status === 200,
        `a protobuf export answered ${reply.status}`,
      );
      assert(
        (reply.headers.get("content-type") ?? "").includes(
          "application/x-protobuf",
        ),
        "a protobuf export was not answered in protobuf",
      );
      const forwarded = store.captured
        .slice(before)
        .find((entry) => entry.path === "/api/default/v1/logs");
      assert(
        forwarded?.headers["content-type"] === "application/x-protobuf",
        "the forward was not protobuf",
      );
      assert(
        forwarded?.headers["stream-name"] === "vaani",
        "the protobuf stream-name is not the service.name",
      );
      const decoded = LogsRequest.toObject(
        LogsRequest.decode(new Uint8Array(forwarded?.body ?? Buffer.alloc(0))),
        { longs: String },
      );
      const attributes = resourceAttributes(decoded);
      assert(
        attributeOf(attributes, "enduser.id") === SUITE_PROFILES.bob.sub,
        "the protobuf enduser.id is not the caller",
      );
      assert(
        attributeOf(attributes, "enduser.email") === SUITE_PROFILES.bob.email,
        "the protobuf enduser.email is not the caller",
      );
      assert(
        !anyEnduserLeft(decoded, "spoof-proto"),
        "a client-sent enduser value survived in protobuf",
      );
    });

    await test("traces are forwarded to /v1/traces; an unsupported type is a 415 and an oversized body a 413", async () => {
      assertNotNull(alice, "sign-in failed");
      const before = store.captured.length;
      const traces = await call(server, "POST", "/opentelemetry/v1/traces", {
        bearer: alice.access_token,
        body: {
          resourceSpans: [
            {
              resource: {
                attributes: [
                  { key: "service.name", value: { stringValue: "vaani" } },
                ],
              },
              scopeSpans: [],
            },
          ],
        },
      });
      assert(
        traces.status === 200,
        `a traces export answered ${traces.status}`,
      );
      const forwarded = store.captured
        .slice(before)
        .find((entry) => entry.path === "/api/default/v1/traces");
      assert(
        forwarded !== undefined,
        "the traces export did not reach /v1/traces",
      );
      const text = await call(server, "POST", "/opentelemetry/v1/metrics", {
        bearer: alice.access_token,
        raw: {
          body: Buffer.from("hello"),
          contentType: "application/octet-stream",
        },
      });
      assert(
        text.status === 415,
        `an octet-stream export answered ${text.status}, expected 415`,
      );
      const huge = await call(server, "POST", "/opentelemetry/v1/logs", {
        bearer: alice.access_token,
        raw: {
          body: Buffer.alloc(5 * 1024 * 1024 + 10, 1),
          contentType: "application/x-protobuf",
        },
      });
      assert(
        huge.status === 413,
        `a 5 MiB+ export answered ${huge.status}, expected 413`,
      );
    });

    await test("a store that refuses is a 502 with a fixed message", async () => {
      assertNotNull(alice, "sign-in failed");
      store.failing = true;
      try {
        const reply = await call(server, "POST", "/opentelemetry/v1/logs", {
          bearer: alice.access_token,
          body: logsJson("vaani", "x"),
        });
        assert(
          reply.status === 502 && errorCodeOf(reply) === "TELEMETRY_UPSTREAM",
          `a refusing store answered ${reply.status}, expected 502 TELEMETRY_UPSTREAM`,
        );
        assert(
          !reply.text.includes(UPSTREAM_SECRET_TEXT),
          "the store's own text reached the client",
        );
      } finally {
        store.failing = false;
      }
    });

    await test("events are idempotent by id and stored against the install and the person", async () => {
      assertNotNull(alice, "sign-in failed");
      const first = await call(server, "POST", "/v1/evals/stt/events", {
        bearer: alice.access_token,
        body: eventsBody("install-a", [
          event("e1", "dictation.started", { call_id: "call-1" }),
          event("e2", "dictation.finished", { call_id: "call-1" }),
        ]),
      });
      assert(
        first.status === 200 &&
          (first.json as { accepted?: number }).accepted === 2,
        `the first batch answered ${first.status} or accepted the wrong count`,
      );
      const again = await call(server, "POST", "/v1/evals/stt/events", {
        bearer: alice.access_token,
        body: eventsBody("install-a", [
          event("e1", "dictation.started"),
          event("e3", "app.error"),
        ]),
      });
      const result = again.json as { accepted?: number; duplicates?: number };
      assert(
        again.status === 200 &&
          result.accepted === 1 &&
          result.duplicates === 1,
        "a resent id was stored twice or a new one was lost",
      );
      const list = await call(
        server,
        "GET",
        "/v1/evals/stt/events?install_id=install-a",
        { bearer: alice.access_token },
      );
      const events =
        (list.json as { events?: Array<Record<string, unknown>> }).events ?? [];
      assert(
        list.status === 200 && events.length === 3,
        `the install's events are not exactly the three distinct ids (${events.length})`,
      );
      assert(
        events.every(
          (stored) =>
            stored.install_id === "install-a" &&
            stored.user_id === SUITE_PROFILES.alice.sub &&
            typeof stored.grant_id === "string",
        ),
        "an event is not stored against the install, the person and the grant",
      );
      const typed = await call(
        server,
        "GET",
        "/v1/evals/stt/events?type=app.error",
        { bearer: alice.access_token },
      );
      assert(
        ((typed.json as { events?: unknown[] }).events ?? []).length === 1,
        "?type= did not filter",
      );
    });

    await test("events are forwarded to the vaani-events stream and attached to their call's Langfuse trace", async () => {
      assertNotNull(alice, "sign-in failed");
      const evalCall = await call(server, "POST", "/v1/evals/stt", {
        bearer: alice.access_token,
        body: {
          call_id: "call-lf",
          batch: 1,
          final: true,
          models: { primary: "vaani/indic-asr", shadow: "none" },
          segments: [
            {
              id: "call-lf:primary",
              source: "primary",
              model: "vaani/indic-asr",
              participant_identity: "install-a",
              text: "namaste",
              start_time: 0,
              end_time: 1,
              received_at: Date.now() / 1000,
            },
          ],
        },
      });
      assert(
        evalCall.status === 200,
        `the stt-eval batch answered ${evalCall.status}`,
      );
      const before = store.captured.length;
      const posted = await call(server, "POST", "/v1/evals/stt/events", {
        bearer: alice.access_token,
        body: eventsBody("install-a", [
          event("lf-1", "dictation.inserted", {
            call_id: "call-lf",
            data: { ms: 120, seconds: 1.25 },
          }),
          event("lf-2", "app.launched"),
        ]),
      });
      assert(posted.status === 200, `posting events answered ${posted.status}`);
      const otlpForward = await waitFor(() =>
        store.captured
          .slice(before)
          .find(
            (entry) =>
              entry.path === "/api/default/v1/logs" &&
              entry.headers["stream-name"] === "vaani-events",
          ),
      );
      assert(
        otlpForward !== undefined,
        "the events were not forwarded to the vaani-events stream",
      );
      const forwardedPayload: unknown = JSON.parse(
        otlpForward?.body.toString("utf8") ?? "{}",
      );
      assert(
        attributeOf(resourceAttributes(forwardedPayload), "enduser.id") ===
          SUITE_PROFILES.alice.sub,
        "the forwarded events do not name the person",
      );
      // OpenObserve refuses an export holding any `doubleValue` (and drops the
      // whole batch), so decimals go as text and integers as intValue.
      const forwardedText = otlpForward?.body.toString("utf8") ?? "";
      assert(
        !forwardedText.includes("doubleValue"),
        "a decimal was forwarded as doubleValue, which OpenObserve refuses",
      );
      const records =
        (
          forwardedPayload as {
            resourceLogs?: Array<{
              scopeLogs?: Array<{
                logRecords?: Array<{
                  attributes?: Array<{
                    key: string;
                    value: Record<string, unknown>;
                  }>;
                }>;
              }>;
            }>;
          }
        ).resourceLogs?.[0]?.scopeLogs?.[0]?.logRecords ?? [];
      const inserted = records[0]?.attributes ?? [];
      assert(
        inserted.find((a) => a.key === "data.seconds")?.value.stringValue ===
          "1.25" &&
          inserted.find((a) => a.key === "data.ms")?.value.intValue === "120",
        "a decimal is not text or an integer is not intValue",
      );
      const callTrace = createHash("sha256")
        .update("trace\u0000call-lf")
        .digest("hex")
        .slice(0, 32);
      const installTrace = createHash("sha256")
        .update("install-trace\u0000install-a")
        .digest("hex")
        .slice(0, 32);
      const ingestion = await waitFor(() => {
        const bodies = store.captured
          .slice(before)
          .filter((entry) => entry.path === "/api/public/ingestion");
        const batch = bodies.flatMap(
          (entry) =>
            (
              JSON.parse(entry.body.toString("utf8")) as {
                batch?: Array<{
                  type?: string;
                  body?: { traceId?: string; name?: string; id?: string };
                }>;
              }
            ).batch ?? [],
        );
        return batch.some(
          (item) => item.body?.name === "app:dictation.inserted",
        )
          ? batch
          : undefined;
      });
      assertNotNull(ingestion, "the events never reached Langfuse");
      const onCall = ingestion.find(
        (item) => item.body?.name === "app:dictation.inserted",
      );
      const onInstall = ingestion.find(
        (item) => item.body?.name === "app:app.launched",
      );
      assert(
        onCall?.body?.traceId === callTrace,
        "an event with a collected call_id is not on that call's stt-eval trace",
      );
      assert(
        onInstall?.body?.traceId === installTrace,
        "an event without a call is not on the install-level trace",
      );
      assert(
        ingestion.some(
          (item) =>
            item.type === "trace-create" && item.body?.id === installTrace,
        ),
        "the install-level trace was not created",
      );
    });

    await test("at most 200 events per request, and no dictated text in data", async () => {
      assertNotNull(alice, "sign-in failed");
      const many = Array.from({ length: 201 }, (_, i) =>
        event(`cap-${i}`, "x"),
      );
      const over = await call(server, "POST", "/v1/evals/stt/events", {
        bearer: alice.access_token,
        body: eventsBody("install-cap", many),
      });
      assert(
        over.status === 413 && errorCodeOf(over) === "TOO_MANY_EVENTS",
        `201 events answered ${over.status}, expected 413`,
      );
      const exact = await call(server, "POST", "/v1/evals/stt/events", {
        bearer: alice.access_token,
        body: eventsBody("install-cap", many.slice(0, 200)),
      });
      assert(
        exact.status === 200 &&
          (exact.json as { accepted?: number }).accepted === 200,
        "200 events were not all accepted",
      );
      for (const field of ["text", "Transcript", "raw"]) {
        const refused = await call(server, "POST", "/v1/evals/stt/events", {
          bearer: alice.access_token,
          body: eventsBody("install-cap", [
            {
              id: `t-${field}`,
              ts: 1,
              type: "x",
              data: { nested: { [field]: "hello" } },
            },
          ]),
        });
        assert(
          refused.status === 400 &&
            errorCodeOf(refused) === "DICTATED_TEXT_REFUSED",
          `a data field named like dictated text answered ${refused.status}`,
        );
      }
    });

    await test("GET returns the caller's own events; an operator sees everyone's", async () => {
      assertNotNull(alice, "sign-in failed");
      assertNotNull(bob, "sign-in failed");
      const posted = await call(server, "POST", "/v1/evals/stt/events", {
        bearer: bob.access_token,
        body: eventsBody("install-b", [event("b1", "dictation.started")]),
      });
      assert(posted.status === 200, `bob's events answered ${posted.status}`);
      const bobList = await call(
        server,
        "GET",
        "/v1/evals/stt/events?limit=1000",
        { bearer: bob.access_token },
      );
      const bobEvents =
        (bobList.json as { events?: Array<{ user_id?: string }> }).events ?? [];
      assert(
        bobEvents.length === 1 &&
          bobEvents[0].user_id === SUITE_PROFILES.bob.sub,
        "bob sees events that are not his",
      );
      const operatorList = await call(
        server,
        "GET",
        "/v1/evals/stt/events?limit=1000",
        { bearer: alice.access_token },
      );
      const all =
        (operatorList.json as { events?: Array<{ user_id?: string }> })
          .events ?? [];
      assert(
        all.some((stored) => stored.user_id === SUITE_PROFILES.bob.sub) &&
          all.some((stored) => stored.user_id === SUITE_PROFILES.alice.sub),
        `the operator does not see every user's events (status ${operatorList.status}, ${all.length} events, ${new Set(all.map((e) => e.user_id)).size} owners)`,
      );
      const detail = await call(
        server,
        "GET",
        `/api/dashboard/admin/users/${SUITE_PROFILES.bob.sub}`,
        { bearer: alice.access_token },
      );
      const detailEvents =
        (detail.json as { data?: { events?: unknown[] } }).data?.events ?? [];
      assert(
        detail.status === 200 && detailEvents.length === 1,
        "the admin detail does not show bob's events",
      );
    });

    await test("events and OTLP keep their own limits: exhausting them never touches the server-wide limit, which counts per person", async () => {
      const carol = (await appSignIn(server, "carol")).tokens;
      assertNotNull(bob, "sign-in failed");
      const bobBefore = Number(
        (
          await call(server, "GET", "/api/agent/transcribe/providers", {
            bearer: bob.access_token,
          })
        ).headers.get("x-ratelimit-remaining"),
      );
      const baseline = await call(
        server,
        "GET",
        "/api/agent/transcribe/providers",
        { bearer: carol.access_token },
      );
      const before = Number(baseline.headers.get("x-ratelimit-remaining"));
      assert(
        baseline.status === 200 &&
          baseline.headers.get("x-ratelimit-remaining") !== null,
        "the server-wide limit sent no remaining count",
      );
      let limited: Awaited<ReturnType<typeof call>> | undefined;
      for (let i = 0; i <= EVENTS_LIMIT; i += 1) {
        const reply = await call(server, "POST", "/v1/evals/stt/events", {
          bearer: carol.access_token,
          body: eventsBody("install-c", [event(`c-${i}`, "x")]),
        });
        if (reply.status === 429) {
          limited = reply;
          break;
        }
        assert(
          reply.status === 200,
          `event request ${i} answered ${reply.status}`,
        );
      }
      assert(
        limited !== undefined,
        `the events limit of ${EVENTS_LIMIT} never answered 429`,
      );
      const reset = Number(limited?.headers.get("x-ratelimit-reset"));
      assert(
        Number.isFinite(reset) && reset * 1000 > Date.now(),
        "the events 429 carried no future x-ratelimit-reset",
      );
      for (let i = 0; i < 5; i += 1) {
        const otlpReply = await call(server, "POST", "/opentelemetry/v1/logs", {
          bearer: carol.access_token,
          body: logsJson("vaani", "x"),
        });
        assert(
          otlpReply.status === 200,
          `an OTLP export answered ${otlpReply.status} while the events limit was spent`,
        );
      }
      const after = await call(
        server,
        "GET",
        "/api/agent/transcribe/providers",
        { bearer: carol.access_token },
      );
      assert(
        after.status === 200,
        `dictation's route answered ${after.status} after the events limit was spent`,
      );
      assert(
        Number(after.headers.get("x-ratelimit-remaining")) === before - 1,
        `events or OTLP requests were counted against the server-wide limit (remaining ${before} → ${Number(after.headers.get("x-ratelimit-remaining"))})`,
      );
      const bobAfter = Number(
        (
          await call(server, "GET", "/api/agent/transcribe/providers", {
            bearer: bob.access_token,
          })
        ).headers.get("x-ratelimit-remaining"),
      );
      assert(
        bobAfter === bobBefore - 1,
        "another person's requests on the same address were counted against bob",
      );
      const bobEvents = await call(server, "POST", "/v1/evals/stt/events", {
        bearer: bob.access_token,
        body: eventsBody("install-b", [event("b-limit", "x")]),
      });
      assert(
        bobEvents.status === 200,
        "one person's spent events limit refused another person",
      );
    });

    await test("the server's access log names the person behind each authenticated request", async () => {
      assertNotNull(alice, "sign-in failed");
      const me = await call(server, "GET", "/api/auth/app/me", {
        bearer: alice.access_token,
      });
      assert(me.status === 200, `GET /api/auth/app/me answered ${me.status}`);
      const named = await waitFor(
        () =>
          store.captured.find((entry) => {
            const body = entry.body.toString("utf8");
            return (
              entry.path === "/own/v1/logs" &&
              body.includes("/api/auth/app/me") &&
              body.includes("enduser.email") &&
              body.includes(SUITE_PROFILES.alice.email)
            );
          }),
        10_000,
      );
      assert(
        named !== undefined,
        "no access-log record for alice's request carried enduser.email",
      );
    });

    await test("the server's own access log reaches OTEL_EXPORTER_OTLP_ENDPOINT with its headers and service name", async () => {
      const own = await waitFor(
        () =>
          store.captured.find(
            (entry) =>
              entry.path === "/own/v1/logs" &&
              entry.body.toString("utf8").includes("neurolink-suite-server") &&
              entry.body
                .toString("utf8")
                .includes("/api/agent/transcribe/providers"),
          ),
        10_000,
      );
      assert(
        own !== undefined,
        "no access-log export reached the server's OTLP endpoint",
      );
      assert(
        own?.headers["x-own"] === "1",
        "OTEL_EXPORTER_OTLP_HEADERS were not sent with the access log",
      );
      assert(
        !(own?.body.toString("utf8") ?? "").includes("Bearer"),
        "the access log carried a credential",
      );
    });
  } finally {
    await server.stop();
  }

  await test("with neither switch set, OTLP is 404 TELEMETRY_DISABLED and the events route is absent", async () => {
    const off = await startDashboardServer({
      issuer: oidc.issuer,
      spaDir,
      dbDir: join(tempDir("neurolink-telemetry-off-db-"), "pglite"),
      env: { NEUROLINK_DASHBOARD_SECRET: randomBytes(48).toString("base64") },
    });
    try {
      const tokens = (await appSignIn(off, "alice")).tokens;
      const otlpReply = await call(off, "POST", "/opentelemetry/v1/logs", {
        bearer: tokens.access_token,
        body: logsJson("vaani", "x"),
      });
      assert(
        otlpReply.status === 404 &&
          errorCodeOf(otlpReply) === "TELEMETRY_DISABLED",
        `OTLP with no target answered ${otlpReply.status}`,
      );
      const eventsReply = await call(off, "POST", "/v1/evals/stt/events", {
        bearer: tokens.access_token,
        body: eventsBody("install-x", [event("x1", "x")]),
      });
      assert(
        eventsReply.status === 404,
        `events with the collector off answered ${eventsReply.status}, expected 404`,
      );
      const anonymous = await call(off, "POST", "/v1/evals/stt/events", {
        body: eventsBody("install-x", [event("x1", "x")]),
      });
      assert(
        anonymous.status === 401,
        `an anonymous events request answered ${anonymous.status}, expected 401`,
      );
    } finally {
      await off.stop();
    }
  });

  await store.close();
  await oidc.close();
});
