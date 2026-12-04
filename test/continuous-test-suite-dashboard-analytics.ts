#!/usr/bin/env tsx
/**
 * Continuous Test Suite: the operator's analytics (`/api/dashboard/admin/analytics/*`)
 * and cursor pagination of the dashboard's list routes, end to end against
 * the BUILT CLI.
 *
 * A loopback stand-in plays OpenObserve's search API (`/api/<org>/_search`,
 * stream schemas and the stream list) answering every aggregate query with a
 * fixed fixture, plus Langfuse's projects and ingestion APIs. The
 * STT evaluation collector is fed real batches through `/v1/evals/stt` by a
 * person signed in with app sign-in.
 *
 * App-event figures (dictations, meetings, inserts, app errors, installs,
 * per-person dictations, audio and version, dictation latency) come from the
 * dashboard store, so real events are posted through the app's own route
 * (`/v1/evals/stt/events`) to back them.
 *
 * What is covered: analytics are operator-only (403 for a person, 401 for
 * nobody); the figures are the fixture's aggregates with the previous-period
 * deltas; the monitor, the shared API key and dev sign-ins are left out of
 * active users and every count; requests are broken down by kind; deep links into OpenObserve (base64 SQL, the stream, the period) and
 * Langfuse (the call's trace id, derived as the exporter derives it); 60 s
 * caching per (endpoint, range); a store that errors or stalls past the 8 s
 * query timeout is a 200 with `unavailable: ["openobserve"]`; no transcript
 * text in any answer. Pagination: a cursor walk returns every item exactly
 * once (agents, admin users, app events through both the Vaani route and the
 * admin route, analytics tables), `limit` caps at 200, a foreign cursor is a
 * 400, and `GET /v1/evals/stt/events` keeps its documented `{ events }` shape.
 *
 * Offline: the only upstreams are loopback stand-ins; assertion messages
 * never quote a payload.
 *
 * Run: pnpm run build && pnpm exec tsx test/continuous-test-suite-dashboard-analytics.ts
 */

import "./helpers/credentialFreeEnv.js";
import { createHash } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { join } from "node:path";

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
  dataOf,
  errorCodeOf,
  freePort,
  itemsOf,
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

const { test, runSuite } = defineSuite("Dashboard analytics and pagination", {
  offline: true,
  perTestTimeoutMs: 120_000,
});

const SECRET_WORD = "zebracodeword";
const PROJECT_ID = "proj-suite";
const ALICE = SUITE_PROFILES.alice;
const BOB = SUITE_PROFILES.bob;

const ANALYTICS_PATHS = [
  "overview",
  "usage",
  "users",
  `users/${ALICE.sub}`,
  "voice",
  "quality",
  "quality/calls",
  "errors",
  "errors/groups",
];

// ── The OpenObserve + Langfuse stand-in ──

type StoreMode = "ok" | "down" | "stall";

type StoreStandIn = {
  origin: string;
  base: string;
  searches: () => number;
  /** Every aggregate query the server sent, in order. */
  queries: () => string[];
  setMode: (mode: StoreMode) => void;
  close: () => Promise<void>;
};

const SCHEMAS: Record<string, string[]> = {
  "logs/default": [
    "_timestamp",
    "url_path",
    "http_request_method",
    "http_response_status_code",
    "enduser_id",
    "enduser_email",
  ],
  "logs/vaani_events": [
    "_timestamp",
    "event_type",
    "enduser_id",
    "enduser_email",
    "service_name",
    "service_version",
    "service_instance_id",
    "os_description",
    "call_id",
    "data_landed",
  ],
  "logs/vaani": [
    "_timestamp",
    "severity",
    "vaani_area",
    "enduser_id",
    "service_name",
    "service_version",
    "service_instance_id",
    "os_type",
    "os_version",
  ],
  "traces/default": [
    "_timestamp",
    "operation_name",
    "duration",
    "stt_provider",
    "stt_language",
    "stt_latency_ms",
    "stt_outcome",
    "stt_fallback_used",
    "stt_audio_duration_s",
    "enduser_id",
  ],
};

function todayBucket(): string {
  return `${new Date().toISOString().slice(0, 10)}T00:00:00`;
}

const NOW_US = (): number => Date.now() * 1000;

/** The fixture's answer to one aggregate query. `current`: the window ends now (not the previous period). */
function answer(
  query: string,
  type: string,
  current: boolean,
): Record<string, unknown>[] {
  // The server runs every aggregate per hour (`_h`) and folds the hours; the
  // fixture answers each aggregate once, in a single hour.
  const sql = query
    .replace("histogram(_timestamp, '1 hour') AS _h, ", "")
    .replace(" GROUP BY _h, ", " GROUP BY ")
    .replace(/ GROUP BY _h$/, "");
  const bucket = todayBucket();
  const ts = NOW_US() - 3_600_000_000;
  const from = (stream: string) => sql.includes(`FROM "${stream}"`);
  if (type === "traces") {
    if (sql.includes(" AS v, count(*) AS n")) {
      // The latency distribution: nearest-rank p50 800, p90 1500, p99 3000.
      return [
        [500, 1],
        [600, 1],
        [700, 1],
        [800, 2],
        [900, 1],
        [1000, 1],
        [1200, 1],
        [1500, 1],
        [3000, 1],
      ].map(([v, n]) => ({ bucket, engine: "indic-asr", v, n }));
    }
    if (sql.includes("GROUP BY bucket, enduser_id")) {
      return [{ bucket, enduser_id: ALICE.sub }];
    }
    if (sql.includes("histogram(") && sql.includes("AS p90")) {
      return [{ bucket, p90: 1500 }];
    }
    if (sql.includes("histogram(")) {
      return [{ bucket, n: 30 }];
    }
    if (
      sql.includes("GROUP BY engine") &&
      sql.includes("approx_percentile_cont")
    ) {
      return [{ engine: "indic-asr", p50: 800, p90: 1500, p99: 3000 }];
    }
    if (sql.includes("GROUP BY engine")) {
      return [
        { engine: "indic-asr", n: 20, audio_s: 1200, errors: 2 },
        { engine: "backup-asr", n: 10, audio_s: 600, errors: 1 },
      ];
    }
    if (sql.includes("GROUP BY language")) {
      return [
        { language: "hi", n: 18 },
        { language: "en", n: 12 },
      ];
    }
    if (sql.includes("GROUP BY outcome")) {
      return [
        { outcome: "ok", n: 26 },
        { outcome: "error", n: 3 },
        { outcome: "empty", n: 1 },
      ];
    }
    if (sql.includes("GROUP BY enduser_id")) {
      return [
        {
          enduser_id: ALICE.sub,
          transcriptions: 20,
          audio_s: 1200,
          last_ts: ts,
        },
      ];
    }
    if (sql.includes("approx_percentile_cont")) {
      return [{ p50: 800, p90: 1500, p99: 3000 }];
    }
    if (sql.includes("AS transcriptions")) {
      return current
        ? [
            {
              transcriptions: 30,
              audio_s: 600,
              stream_us: 1.2e9,
              errors: 3,
              fallbacks: 2,
            },
          ]
        : [
            {
              transcriptions: 20,
              audio_s: 300,
              stream_us: 0,
              errors: 1,
              fallbacks: 0,
            },
          ];
    }
    return [];
  }
  if (from("default")) {
    if (sql.includes("GROUP BY bucket, enduser_id")) {
      // The watchdog and a dev sign-in are in telemetry but are not people.
      return [
        { bucket, enduser_id: ALICE.sub },
        { bucket, enduser_id: BOB.sub },
        { bucket, enduser_id: "monitor" },
        { bucket, enduser_id: "dev-you@example.com" },
      ];
    }
    if (sql.includes(" AS kind")) {
      return current
        ? [
            { kind: "sign-in", n: 70 },
            { kind: "transcription", n: 50 },
          ]
        : [];
    }
    if (sql.includes("histogram(")) {
      return [{ bucket, n: sql.includes(">= 500") ? 6 : 120 }];
    }
    if (sql.includes("AS surface")) {
      return [
        { surface: "voice", n: 50 },
        { surface: "chat", n: 40 },
        { surface: "signin", n: 30 },
      ];
    }
    if (sql.includes("GROUP BY http_request_method, url_path")) {
      return [
        {
          http_request_method: "POST",
          url_path: "/v1/audio/transcriptions",
          status: 502,
          enduser_id: ALICE.sub,
          n: 4,
          first_ts: ts - 1e9,
          last_ts: ts,
        },
        {
          http_request_method: "POST",
          url_path: "/v1/audio/transcriptions",
          status: 502,
          enduser_id: BOB.sub,
          n: 1,
          first_ts: ts,
          last_ts: ts,
        },
        {
          http_request_method: "GET",
          url_path: "/api/dashboard/admin/users/1234567890123456789/telemetry",
          status: 500,
          enduser_id: ALICE.sub,
          n: 1,
          first_ts: ts,
          last_ts: ts,
        },
      ];
    }
    if (sql.includes("GROUP BY enduser_id")) {
      return [
        {
          enduser_id: ALICE.sub,
          email: ALICE.email,
          requests: 80,
          errors: 5,
          last_ts: ts,
        },
        {
          enduser_id: BOB.sub,
          email: BOB.email,
          requests: 40,
          errors: 1,
          last_ts: ts,
        },
      ];
    }
    if (sql.includes("AS requests")) {
      // Split across two hours: the server must fold them back to 120 / 6.
      return current
        ? [
            { _h: `${bucket.slice(0, 11)}05:00:00`, requests: 70, errors: 4 },
            { _h: `${bucket.slice(0, 11)}06:00:00`, requests: 50, errors: 2 },
          ]
        : [{ requests: 100, errors: 4 }];
    }
    return [];
  }
  if (from("vaani_events")) {
    if (sql.includes("GROUP BY bucket, enduser_id")) {
      return [{ bucket, enduser_id: ALICE.sub }];
    }
    if (sql.includes("histogram(")) {
      return [{ bucket, n: sql.includes("dictation.started") ? 40 : 5 }];
    }
    if (sql.includes("IN ('dictation.insert'")) {
      return [
        { event_type: "dictation.insert", verdict: "true", n: 30 },
        { event_type: "dictation.insert", verdict: "false", n: 3 },
        { event_type: "dictation.insert", verdict: null, n: 2 },
      ];
    }
    if (sql.includes("service_instance_id")) {
      return [
        {
          service_instance_id: "install-1",
          service_name: "Vaani",
          service_version: "0.9.0",
          os_description: "macOS 15.1 (Build 24B83)",
          last_ts: ts,
        },
        {
          service_instance_id: "install-2",
          service_name: "Vaani",
          service_version: "0.8.0",
          os_description: "macOS 14.6",
          last_ts: ts,
        },
      ];
    }
    if (sql.includes("GROUP BY event_type, enduser_id")) {
      return [
        {
          event_type: "stream.error",
          enduser_id: ALICE.sub,
          n: 4,
          first_ts: ts - 1e9,
          last_ts: ts,
        },
        {
          event_type: "stream.error",
          enduser_id: BOB.sub,
          n: 1,
          first_ts: ts,
          last_ts: ts,
        },
      ];
    }
    if (sql.includes("GROUP BY enduser_id")) {
      return [
        {
          enduser_id: ALICE.sub,
          email: ALICE.email,
          service_version: "0.9.0",
          dictations: 30,
          errors: 4,
          last_ts: ts,
        },
        {
          enduser_id: ALICE.sub,
          email: ALICE.email,
          service_version: "0.8.0",
          dictations: 0,
          errors: 0,
          last_ts: ts - 1e10,
        },
        {
          enduser_id: BOB.sub,
          email: BOB.email,
          service_version: "0.9.0",
          dictations: 10,
          errors: 1,
          last_ts: ts,
        },
      ];
    }
    if (sql.includes("GROUP BY event_type")) {
      return current
        ? [
            { event_type: "dictation.started", n: 40 },
            { event_type: "dictation.finished", n: 30 },
            { event_type: "dictation.empty", n: 4 },
            { event_type: "dictation.fallback", n: 4 },
            { event_type: "dictation.cancelled", n: 2 },
            { event_type: "meeting.started", n: 3 },
            { event_type: "stream.error", n: 5 },
          ]
        : [
            { event_type: "dictation.started", n: 32 },
            { event_type: "meeting.started", n: 1 },
            { event_type: "stream.error", n: 3 },
          ];
    }
    return [];
  }
  if (from("vaani")) {
    if (sql.includes("GROUP BY bucket, enduser_id")) {
      return [{ bucket, enduser_id: BOB.sub }];
    }
    if (sql.includes("histogram(")) {
      return [{ bucket, n: 7 }];
    }
    if (sql.includes("GROUP BY vaani_area")) {
      return [
        {
          vaani_area: "stream #1",
          enduser_id: BOB.sub,
          n: 4,
          first_ts: ts,
          last_ts: ts,
        },
        {
          vaani_area: "stream #2",
          enduser_id: ALICE.sub,
          n: 3,
          first_ts: ts,
          last_ts: ts,
        },
      ];
    }
    if (sql.includes("service_instance_id")) {
      return [
        {
          service_instance_id: "install-1",
          service_name: "vaani",
          service_version: "0.9.0",
          os_type: "darwin",
          os_version: "15.1",
          last_ts: ts - 1e6,
        },
      ];
    }
    if (sql.includes("AS n")) {
      return [{ n: current ? 7 : 5 }];
    }
  }
  return [];
}

async function startStoreStandIn(): Promise<StoreStandIn> {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  let mode: StoreMode = "ok";
  let searches = 0;
  const queries: string[] = [];
  const server = createHttpServer(async (req, res) => {
    const url = new URL(req.url ?? "/", origin);
    const body = await readRequestBody(req);
    const send = (status: number, payload: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    if (url.pathname === "/api/public/projects") {
      send(200, { data: [{ id: PROJECT_ID, name: "Suite" }] });
      return;
    }
    if (url.pathname === "/api/public/ingestion") {
      send(207, { successes: [], errors: [] });
      return;
    }
    if (!url.pathname.startsWith("/api/default/")) {
      send(404, { code: 404 });
      return;
    }
    if (mode === "down") {
      send(503, { code: 503, message: "store-internal-detail" });
      return;
    }
    if (mode === "stall" && url.pathname.endsWith("/_search")) {
      // Never answers; the server's 8 s query timeout must give up first.
      return;
    }
    const type = url.searchParams.get("type") ?? "logs";
    const schemaMatch = /^\/api\/default\/streams\/([^/]+)\/schema$/.exec(
      url.pathname,
    );
    if (schemaMatch) {
      const columns = SCHEMAS[`${type}/${decodeURIComponent(schemaMatch[1])}`];
      if (!columns) {
        send(404, { code: 404, message: "stream not found" });
        return;
      }
      send(200, { schema: columns.map((name) => ({ name, type: "Utf8" })) });
      return;
    }
    if (url.pathname === "/api/default/streams") {
      send(200, {
        list: [
          { name: "default" },
          { name: "vaani" },
          { name: "vaani_events" },
        ],
      });
      return;
    }
    if (url.pathname === "/api/default/_search") {
      searches += 1;
      const query = (
        JSON.parse(body.toString("utf8") || "{}") as {
          query?: { sql?: string; end_time?: number };
        }
      ).query;
      const sql = query?.sql ?? "";
      queries.push(sql);
      if (/SELECT \* FROM/.test(sql)) {
        send(200, { hits: [] });
        return;
      }
      const current = (query?.end_time ?? 0) > NOW_US() - 120_000_000;
      send(200, { hits: answer(sql, type, current) });
      return;
    }
    send(404, { code: 404 });
  });
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  return {
    origin,
    base: `${origin}/api/default`,
    searches: () => searches,
    queries: () => [...queries],
    setMode: (next) => {
      mode = next;
    },
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

// ── Helpers ──

function evalBatch(
  callId: string,
  shadow: string,
  primaryText: string,
  shadowText: string | undefined,
  primary = "vaani/indic-asr",
): Record<string, unknown> {
  const now = Date.now() / 1000;
  const segment = (
    source: "primary" | "shadow",
    model: string,
    text: string,
  ) => ({
    id: `${callId}:${source}`,
    source,
    model,
    participant_identity: "install-1",
    text,
    language: "hi",
    start_time: 0,
    end_time: 6,
    received_at: now,
  });
  return {
    call_id: callId,
    batch: 0,
    final: true,
    models: { primary, shadow },
    segments: [
      segment("primary", primary, primaryText),
      ...(shadowText !== undefined
        ? [segment("shadow", shadow, shadowText)]
        : []),
    ],
  };
}

function decodeOpenObserveQuery(href: string): string {
  const query = new URL(href).searchParams.get("query") ?? "";
  const base64 = query
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .replace(/\./g, "=");
  return Buffer.from(base64, "base64").toString("utf8");
}

type Metric = {
  value: number | null;
  previous: number | null;
  change: number | null;
};
type Link = { label: string; href: string; target: string };

function metricOf(data: Record<string, unknown>, key: string): Metric {
  return (data[key] ?? { value: null, previous: null, change: null }) as Metric;
}

/** Every item of a cursor walk over `path` (which has no `cursor` yet), and how many pages it took. */
async function walk(
  server: DashboardServer,
  path: string,
  auth: { cookie?: string; bearer?: string },
  itemsKey: "items" | "events" = "items",
): Promise<{ items: Record<string, unknown>[]; pages: number; ok: boolean }> {
  const items: Record<string, unknown>[] = [];
  let cursor: string | undefined;
  let pages = 0;
  for (;;) {
    const separator = path.includes("?") ? "&" : "?";
    const reply = await call(
      server,
      "GET",
      cursor ? `${path}${separator}cursor=${encodeURIComponent(cursor)}` : path,
      auth,
    );
    if (reply.status !== 200) {
      return { items, pages, ok: false };
    }
    pages += 1;
    const data = dataOf(reply);
    const page = data[itemsKey];
    items.push(
      ...(Array.isArray(page) ? (page as Record<string, unknown>[]) : []),
    );
    cursor = typeof data.nextCursor === "string" ? data.nextCursor : undefined;
    if (!cursor || pages > 100) {
      return { items, pages, ok: pages <= 100 };
    }
  }
}

/**
 * The app events the analytics read from the dashboard store (the complete
 * record; the telemetry store's copy only backs deep links). They mirror the
 * telemetry fixture: 40 dictations this window (Alice 30 on 0.9.0, Bob 10),
 * 30 typed, 4 empty, 4 stream fallbacks, 2 cancelled, 3 meetings, 5 stream
 * errors (Alice 4, Bob 1), 35 insert checks, 20 minutes of Alice's audio, an
 * older install of Alice's on 0.8.0; and 32 dictations, 1 meeting and 3 stream
 * errors in the window before.
 */
async function seedAppEvents(
  server: DashboardServer,
  alice: AppTokens,
  bob: AppTokens,
): Promise<void> {
  const now = Date.now() / 1000;
  let n = 0;
  const ev = (
    type: string,
    ts: number,
    data: Record<string, unknown> = {},
  ) => ({
    id: `seed-${(n += 1)}`,
    ts,
    type,
    data,
  });
  const times = (count: number, make: (i: number) => ReturnType<typeof ev>) =>
    Array.from({ length: count }, (_, i) => make(i));
  const at = now - 3600;
  const before = now - 10 * 86_400;
  const aliceCurrent = [
    ...times(30, () => ev("dictation.started", at)),
    ...times(20, () =>
      ev("dictation.finished", at, {
        outcome: "pasted",
        timing: { audio_seconds: 60 },
      }),
    ),
    ...times(2, () => ev("dictation.finished", at, { outcome: "pasted" })),
    ...times(4, () => ev("dictation.empty", at)),
    ...times(4, () => ev("dictation.fallback", at, { ok: true })),
    ...times(2, () => ev("dictation.cancelled", at)),
    ev("stream.error", at - 1000),
    ...times(3, () => ev("stream.error", at)),
    ...times(30, () => ev("dictation.insert", at, { landed: true })),
    ...times(3, () => ev("dictation.insert", at, { landed: false })),
    ...times(2, () => ev("dictation.insert", at)),
  ];
  const alicePrevious = [
    ...times(32, () => ev("dictation.started", before)),
    ev("meeting.started", before),
    ...times(3, () => ev("stream.error", before)),
  ];
  const aliceOldInstall = [ev("app.launched", now - 10_000)];
  const bobCurrent = [
    ...times(10, () => ev("dictation.started", at)),
    ...times(8, () => ev("dictation.finished", at, { outcome: "pasted" })),
    ev("stream.error", at),
    ...times(3, () => ev("meeting.started", at)),
  ];
  const client = (install: string, version: string, os: string) => ({
    name: "Vaani",
    version,
    os,
    install_id: install,
  });
  const posts: Array<
    [AppTokens, ReturnType<typeof client>, Array<ReturnType<typeof ev>>]
  > = [
    [
      alice,
      client("install-1", "0.9.0", "macOS 15.1 (Build 24B83)"),
      [...aliceCurrent, ...alicePrevious],
    ],
    [alice, client("install-2", "0.8.0", "macOS 14.6"), aliceOldInstall],
    [bob, client("install-1", "0.9.0", "macOS 15.1 (Build 24B83)"), bobCurrent],
  ];
  for (const [who, body, events] of posts) {
    for (let i = 0; i < events.length; i += 200) {
      const reply = await call(server, "POST", "/v1/evals/stt/events", {
        bearer: who.access_token,
        body: { client: body, events: events.slice(i, i + 200) },
      });
      assert(
        reply.status === 200,
        `seeding app events answered ${reply.status}`,
      );
    }
  }
}

let server: DashboardServer;

await runSuite(async () => {
  const oidc = await startOidcStandIn();
  const store = await startStoreStandIn();
  const spaDir = tempDir("neurolink-analytics-spa-");
  writeSpaStandIn(spaDir);
  server = await startDashboardServer({
    issuer: oidc.issuer,
    spaDir,
    dbDir: join(tempDir("neurolink-analytics-db-"), "pglite"),
    env: {
      NEUROLINK_DASHBOARD_OPERATORS: ALICE.email,
      NEUROLINK_TELEMETRY_OTLP_ENDPOINT: store.base,
      NEUROLINK_TELEMETRY_OTLP_HEADERS:
        "Authorization=Basic%20c3VpdGU6c3VpdGU=",
      // The operator UI is proxied at /openobserve, so deep links point there.
      NEUROLINK_DASHBOARD_OPENOBSERVE_URL: store.origin,
      NEUROLINK_STT_EVAL_ENABLED: "1",
      NEUROLINK_STT_EVAL_DIR: tempDir("neurolink-analytics-evals-"),
      NEUROLINK_STT_EVAL_LANGFUSE_PUBLIC_KEY: "pk-suite",
      NEUROLINK_STT_EVAL_LANGFUSE_SECRET_KEY: "sk-suite",
      NEUROLINK_STT_EVAL_LANGFUSE_BASE_URL: store.origin,
      NEUROLINK_STT_EVENTS_RATE_LIMIT: "100",
    },
  });

  let alice: { tokens: AppTokens; cookie: string } | undefined;
  let bob: { tokens: AppTokens; cookie: string } | undefined;

  try {
    await test("sign in an operator and a person", async () => {
      alice = await appSignIn(server, "alice", { deviceName: "Alice's Mac" });
      bob = await appSignIn(server, "bob", { deviceName: "Bob's Mac" });
      assert(
        alice.cookie.length > 0 && bob.cookie.length > 0,
        "a sign-in left no session",
      );
      await seedAppEvents(server, alice.tokens, bob.tokens);
    });

    await test("analytics are operator-only: 401 with no credential, 403 for a person", async () => {
      assertNotNull(alice, "sign-in failed");
      assertNotNull(bob, "sign-in failed");
      for (const path of ANALYTICS_PATHS) {
        const anonymous = await call(
          server,
          "GET",
          `/api/dashboard/admin/analytics/${path}`,
        );
        assert(
          anonymous.status === 401,
          `anonymous ${path} answered ${anonymous.status}, expected 401`,
        );
        const person = await call(
          server,
          "GET",
          `/api/dashboard/admin/analytics/${path}`,
          {
            cookie: bob?.cookie,
          },
        );
        assert(
          person.status === 403 &&
            errorCodeOf(person) === "DASHBOARD_FORBIDDEN",
          `a non-operator's ${path} answered ${person.status}, expected 403`,
        );
        const app = await call(
          server,
          "GET",
          `/api/dashboard/admin/analytics/${path}`,
          {
            bearer: bob?.tokens.access_token,
          },
        );
        assert(
          app.status === 403,
          `a non-operator app token on ${path} answered ${app.status}, expected 403`,
        );
      }
      const badRange = await call(
        server,
        "GET",
        "/api/dashboard/admin/analytics/overview?range=1y",
        {
          cookie: alice?.cookie,
        },
      );
      assert(
        badRange.status === 400,
        `range=1y answered ${badRange.status}, expected 400`,
      );
    });

    await test("evaluations are collected for the quality figures", async () => {
      assertNotNull(alice, "sign-in failed");
      const batches = [
        evalBatch(
          "call-a",
          "backup-asr",
          `the quick brown fox jumps ${SECRET_WORD}`,
          `the quick brown cat jumps ${SECRET_WORD}`,
        ),
        evalBatch(
          "call-b",
          "backup-asr",
          "hello world again friend",
          "hello world again friend",
        ),
        evalBatch("call-c", "backup-asr", "shadow never answered", undefined),
        evalBatch("call-d", "none", "only one engine ran", undefined),
      ];
      for (const batch of batches) {
        const reply = await call(server, "POST", "/v1/evals/stt", {
          bearer: alice?.tokens.access_token,
          body: batch,
        });
        assert(
          reply.status === 200,
          `an evaluation batch answered ${reply.status}`,
        );
      }
    });

    await test("overview: totals from the store with previous-period deltas, users and apps from pglite", async () => {
      const reply = await call(
        server,
        "GET",
        "/api/dashboard/admin/analytics/overview?range=7d",
        {
          cookie: alice?.cookie,
        },
      );
      assert(reply.status === 200, `overview answered ${reply.status}`);
      const data = dataOf(reply);
      assert(
        Array.isArray(data.unavailable) && data.unavailable.length === 0,
        "overview reported a source unavailable",
      );
      const requests = metricOf(data, "requests");
      assert(
        requests.value === 120 &&
          requests.previous === 100 &&
          requests.change === 0.2,
        "requests or its delta is wrong",
      );
      const errors = metricOf(data, "errors");
      assert(
        errors.value === 18 && errors.previous === 12 && errors.change === 0.5,
        "errors (5xx + app events + app logs) are wrong",
      );
      const rate = metricOf(data, "errorRate");
      assert(
        rate.value === 0.05 && rate.previous === 0.04,
        "the error rate is wrong",
      );
      const dictations = metricOf(data, "dictations");
      assert(
        dictations.value === 40 && dictations.change === 0.25,
        "dictations or its delta is wrong",
      );
      assert(
        metricOf(data, "transcriptions").value === 30,
        "transcriptions are wrong",
      );
      const users = data.users as { total: number; dau: Metric; new: Metric };
      assert(
        users.total === 2 && users.new.value === 2,
        "user totals are wrong",
      );
      assert(
        users.dau.value === 2,
        "daily active users count the watchdog or a dev sign-in, or miss a person",
      );
      const meetings = metricOf(data, "meetings");
      assert(
        meetings.value === 3 && meetings.previous === 1,
        "meetings or their previous value are wrong",
      );
      const kinds = data.requestsByKind as Array<{
        key: string;
        label: string;
        count: number;
      }>;
      assert(
        kinds[0]?.key === "sign-in" &&
          kinds[0].count === 70 &&
          kinds[0].label === "Sign-in and token refresh" &&
          kinds[1]?.key === "transcription",
        "requests by kind are wrong or unlabelled",
      );
      const accessAndSpans = store
        .queries()
        .filter(
          (sql) =>
            (sql.includes('FROM "default"') && sql.includes("url_path")) ||
            sql.includes("stt.transcribe"),
        )
        .filter(
          (sql) =>
            !/enduser_id = /.test(sql) &&
            !sql.includes("enduser_id IS NOT NULL"),
        );
      assert(
        accessAndSpans.length > 0 &&
          accessAndSpans.every((sql) => sql.includes("NOT IN ('monitor')")),
        "a request or transcription query does not leave out the watchdog",
      );
      const apps = data.apps as { signedIn: number; devices: number };
      assert(
        apps.signedIn === 2 && apps.devices === 2,
        "signed-in apps or devices are wrong",
      );
      const links = (data.links ?? []) as Link[];
      const requestsLink = links.find((link) =>
        link.label.startsWith("Requests"),
      );
      assert(
        requestsLink !== undefined &&
          requestsLink.href.startsWith(
            `${server.origin}/openobserve/web/logs?`,
          ),
        "the requests figure has no OpenObserve logs link on this server",
      );
      const linkUrl = new URL(requestsLink?.href ?? "http://x/");
      assert(
        linkUrl.searchParams.get("stream") === "default" &&
          linkUrl.searchParams.get("period") === "7d" &&
          linkUrl.searchParams.get("sql_mode") === "true" &&
          decodeOpenObserveQuery(requestsLink?.href ?? "http://x/").startsWith(
            'SELECT * FROM "default"',
          ),
        "the OpenObserve link does not carry the stream, period and SQL",
      );
    });

    await test("usage: series, surfaces, apps and OS", async () => {
      const reply = await call(
        server,
        "GET",
        "/api/dashboard/admin/analytics/usage?range=7d",
        {
          cookie: alice?.cookie,
        },
      );
      assert(reply.status === 200, `usage answered ${reply.status}`);
      const data = dataOf(reply);
      const seriesOf = (key: string) =>
        (data.series as Record<string, Array<{ t: string; value: number }>>)[
          key
        ] ?? [];
      assert(
        seriesOf("requests").length === 7,
        "a 7d series does not have 7 daily buckets",
      );
      assert(
        seriesOf("requests").at(-1)?.value === 120,
        "today's request bucket is wrong",
      );
      assert(
        seriesOf("activeUsers").at(-1)?.value === 2,
        "today's active users are wrong",
      );
      const surfaces = data.bySurface as Array<{
        key: string;
        count: number;
        share: number;
        link?: Link;
      }>;
      const voice = surfaces.find((row) => row.key === "voice");
      assert(
        voice?.count === 50 && Math.abs((voice?.share ?? 0) - 0.4167) < 0.001,
        "the voice surface row is wrong",
      );
      assert(
        voice?.link?.target === "openobserve",
        "a surface row has no OpenObserve link",
      );
      const apps = data.byApp as Array<{ key: string; count: number }>;
      assert(
        apps.some((row) => row.key === "Vaani@0.9.0" && row.count === 1) &&
          apps.some((row) => row.key === "Vaani@0.8.0" && row.count === 1),
        "installs by app version are wrong",
      );
      const os = data.byOs as Array<{ key: string; count: number }>;
      assert(
        os.some((row) => row.key === "macOS 15.1" && row.count === 1),
        "installs by OS are wrong",
      );
    });

    await test("voice: audio minutes, latency, engines, outcomes, fallbacks and inserts", async () => {
      const reply = await call(
        server,
        "GET",
        "/api/dashboard/admin/analytics/voice?range=7d",
        {
          cookie: alice?.cookie,
        },
      );
      assert(reply.status === 200, `voice answered ${reply.status}`);
      const data = dataOf(reply);
      assert(
        metricOf(data, "audioMinutes").value === 30,
        "audio minutes are wrong",
      );
      const latency = data.latencyMs as {
        p50: number;
        p90: number;
        p99: number;
      };
      assert(
        latency.p50 === 800 && latency.p90 === 1500 && latency.p99 === 3000,
        "latency percentiles are wrong",
      );
      const engines = data.byEngine as Array<{
        engine: string;
        audioMinutes: number;
        latencyMs: { p90: number };
        link?: Link;
      }>;
      assert(
        engines[0]?.engine === "indic-asr" &&
          engines[0].audioMinutes === 20 &&
          engines[0].latencyMs.p90 === 1500,
        "the engine table is wrong",
      );
      assert(
        engines[0]?.link !== undefined &&
          engines[0].link.href.includes("/openobserve/web/traces?"),
        "an engine row has no OpenObserve traces link",
      );
      assert(
        data.fallbackRate === 0.0667 && data.streamFallbackRate === 0.1,
        "fallback rates are wrong",
      );
      const inserts = data.inserts as {
        landed: number;
        notLanded: number;
        unknown: number;
      };
      assert(
        inserts.landed === 30 &&
          inserts.notLanded === 3 &&
          inserts.unknown === 2,
        "insert verdicts are wrong",
      );
      assert(data.cancellations === 2, "cancellations are wrong");
      const dictationOutcomes = data.dictationOutcomes as Record<
        string,
        number
      >;
      assert(
        dictationOutcomes.started === 40 &&
          dictationOutcomes.finished === 30 &&
          dictationOutcomes.empty === 4 &&
          dictationOutcomes.cancelled === 2 &&
          dictationOutcomes.lost === 0,
        "how dictations ended is wrong",
      );
      const outcomes = data.outcomes as Array<{ key: string; count: number }>;
      assert(
        outcomes.some((row) => row.key === "fallback" && row.count === 2),
        "the outcome mix lacks fallbacks",
      );
    });

    await test("quality: disagreement from the collector, Langfuse links, no transcript text", async () => {
      const reply = await call(
        server,
        "GET",
        "/api/dashboard/admin/analytics/quality?range=24h",
        {
          cookie: alice?.cookie,
        },
      );
      assert(reply.status === 200, `quality answered ${reply.status}`);
      const data = dataOf(reply);
      assert(
        data.callsCollected === 4 &&
          data.callsEvaluated === 2 &&
          data.callsWithoutShadow === 1,
        "the call counts are wrong",
      );
      assert(
        data.shadowMissingRate === 0.3333,
        "the shadow-missing rate is wrong",
      );
      const noWispr = data.tailLossVsWispr as {
        calls: number;
        shareLosing2Plus: number | null;
        meanWordsLost: number | null;
      };
      assert(
        noWispr.calls === 0 &&
          noWispr.shareLosing2Plus === null &&
          noWispr.meanWordsLost === null,
        "words lost at the end vs Wispr must be empty when no call had Wispr as the primary",
      );
      const disagreement = data.disagreement as {
        p90: number;
        histogram: Array<{ count: number }>;
      };
      assert(
        disagreement.p90 > 0 && disagreement.histogram.length === 10,
        "the disagreement distribution is wrong",
      );
      assert(
        disagreement.histogram.reduce((acc, bin) => acc + bin.count, 0) === 2,
        "the histogram does not count each evaluated call once",
      );
      const evalTraces = data.evalTraces as {
        configured: boolean;
        projectUrl?: string;
      };
      assert(
        evalTraces.configured &&
          evalTraces.projectUrl ===
            `${store.origin}/project/${PROJECT_ID}/traces`,
        "the Langfuse project was not resolved from the configured keys",
      );
      const calls = await call(
        server,
        "GET",
        "/api/dashboard/admin/analytics/quality/calls?range=24h&limit=1",
        {
          cookie: alice?.cookie,
        },
      );
      const worst = itemsOf(calls)[0] as
        | { callId?: string; links?: Link[] }
        | undefined;
      assert(worst?.callId === "call-a", "the worst call is not first");
      const traceId = createHash("sha256")
        .update("trace\u0000call-a")
        .digest("hex")
        .slice(0, 32);
      assert(
        (worst?.links ?? []).some(
          (link) =>
            link.href ===
            `${store.origin}/project/${PROJECT_ID}/traces/${traceId}`,
        ),
        "the worst call has no Langfuse link to its own trace",
      );
      const walked = await walk(
        server,
        "/api/dashboard/admin/analytics/quality/calls?range=24h&limit=1",
        {
          cookie: alice?.cookie,
        },
      );
      assert(
        walked.ok && walked.items.length === 2 && walked.pages === 2,
        "the worst-calls walk is not exact",
      );
      for (const path of ANALYTICS_PATHS) {
        const any = await call(
          server,
          "GET",
          `/api/dashboard/admin/analytics/${path}?range=7d`,
          {
            cookie: alice?.cookie,
          },
        );
        assert(
          !any.text.includes(SECRET_WORD),
          `analytics ${path} repeated transcript text`,
        );
      }
    });

    await test("quality: words lost at the end vs Wispr, from the collector's own alignment", async () => {
      // Vaani's shadow mode: Wispr Flow is the primary, our engine the shadow.
      // Read at 30d: the 24h and 7d answers are cached from the tests above.
      const wispr = [
        // The shadow stops three words early: 3 lost.
        evalBatch(
          "call-w1",
          "vaani/indic-asr",
          "please book the room for the review on friday morning",
          "please book the room for the review",
          "wispr-flow",
        ),
        // Same words, other punctuation and case: 0 lost.
        evalBatch(
          "call-w2",
          "vaani/indic-asr",
          "Send the deck to Anil.",
          "send the deck to anil",
          "wispr-flow",
        ),
        // The last word mis-heard: 1 lost, under the two-word line.
        evalBatch(
          "call-w3",
          "vaani/indic-asr",
          "call me when you land",
          "call me when you lend",
          "wispr-flow",
        ),
        // A mid-text word missing is not an ending lost: 0.
        evalBatch(
          "call-w4",
          "vaani/indic-asr",
          "the build is green again today",
          "the build is again today",
          "wispr-flow",
        ),
      ];
      for (const batch of wispr) {
        const reply = await call(server, "POST", "/v1/evals/stt", {
          bearer: alice?.tokens.access_token,
          body: batch,
        });
        assert(
          reply.status === 200,
          `an evaluation batch answered ${reply.status}`,
        );
      }
      const reply = await call(
        server,
        "GET",
        "/api/dashboard/admin/analytics/quality?range=30d",
        { cookie: alice?.cookie },
      );
      assert(reply.status === 200, `quality answered ${reply.status}`);
      const tail = dataOf(reply).tailLossVsWispr as {
        calls: number;
        shareLosing2Plus: number | null;
        meanWordsLost: number | null;
      };
      assert(tail.calls === 4, "only the four Wispr-primary calls count");
      assert(
        tail.shareLosing2Plus === 0.25,
        "one call in four lost two or more final words",
      );
      assert(tail.meanWordsLost === 1, "the mean trailing loss must be 1 word");
    });

    await test("errors: totals, groups merged by route family, affected users, deep links", async () => {
      const reply = await call(
        server,
        "GET",
        "/api/dashboard/admin/analytics/errors?range=7d",
        {
          cookie: alice?.cookie,
        },
      );
      assert(reply.status === 200, `errors answered ${reply.status}`);
      const data = dataOf(reply);
      assert(
        metricOf(data, "total").value === 18 && data.affectedUsers === 2,
        "the error totals are wrong",
      );
      const walked = await walk(
        server,
        "/api/dashboard/admin/analytics/errors/groups?range=7d&limit=1",
        {
          cookie: alice?.cookie,
        },
      );
      const ids = walked.items.map((group) => String(group.id));
      assert(
        walked.ok && ids.length === 4 && new Set(ids).size === 4,
        "the error-group walk is not exact",
      );
      const groups = walked.items as Array<{
        id: string;
        kind: string;
        count: number;
        affectedUsers: number;
        links: Link[];
      }>;
      const transcription = groups.find(
        (group) => group.id === "http:POST /v1/audio/transcriptions 502",
      );
      assert(
        transcription?.count === 5 && transcription.affectedUsers === 2,
        "the HTTP group is wrong",
      );
      assert(
        groups.every(
          (group, index) =>
            index === 0 || (groups[index - 1]?.count ?? 0) >= group.count,
        ),
        "groups are not most frequent first",
      );
      const telemetry = groups.find((group) =>
        group.id.includes("/api/dashboard/admin/users/:id/telemetry"),
      );
      assert(
        telemetry !== undefined,
        "an id in a path was not folded into its route family",
      );
      const appLog = groups.find((group) => group.kind === "app_log");
      assert(
        appLog?.count === 7 && appLog.affectedUsers === 2,
        "numbered app-log areas were not merged",
      );
      const sql = decodeOpenObserveQuery(
        transcription?.links[0]?.href ?? "http://x/",
      );
      assert(
        sql.includes("http_response_status_code = 502") &&
          sql.includes("url_path LIKE '/v1/audio/transcriptions'"),
        "the HTTP group's link does not filter its route and status",
      );
    });

    await test("the paged tables sort on the server by any listed column, both ways, and walk exactly", async () => {
      const tables: Array<[string, string[]]> = [
        [
          "/users",
          [
            "activity",
            "name",
            "requests",
            "dictations",
            "audio",
            "cost",
            "errors",
            "lastActive",
            "version",
          ],
        ],
        [
          "/quality/calls",
          ["disagreement", "phonetic", "language", "engines", "updated"],
        ],
        [
          "/errors/groups",
          ["count", "users", "lastSeen", "firstSeen", "title", "kind"],
        ],
      ];
      const valueOf: Record<string, (row: Record<string, unknown>) => unknown> =
        {
          requests: (row) => row.requests,
          dictations: (row) => row.dictations,
          cost: (row) => row.costUsd,
          count: (row) => row.count,
          name: (row) => String(row.name || row.email).toLowerCase(),
          title: (row) => String(row.title).toLowerCase(),
        };
      for (const [path, columns] of tables) {
        const base = `/api/dashboard/admin/analytics${path}?range=7d&limit=1`;
        const all = await walk(server, base, { cookie: alice?.cookie });
        assert(all.ok, `the default walk of ${path} failed`);
        for (const column of columns) {
          for (const order of ["asc", "desc"] as const) {
            const walked = await walk(
              server,
              `${base}&sort=${column}&order=${order}`,
              {
                cookie: alice?.cookie,
              },
            );
            assert(
              walked.ok && walked.items.length === all.items.length,
              `${path} sorted by ${column} ${order} did not walk every row once`,
            );
            const read = valueOf[column];
            if (read) {
              const values = walked.items.map(read);
              const sorted = [...values].sort((a, b) =>
                typeof a === "number" && typeof b === "number"
                  ? a - b
                  : String(a) < String(b)
                    ? -1
                    : String(a) > String(b)
                      ? 1
                      : 0,
              );
              if (order === "desc") {
                sorted.reverse();
              }
              assert(
                JSON.stringify(values) === JSON.stringify(sorted),
                `${path} is not in ${order} order of ${column}`,
              );
            }
          }
        }
        const bad = await call(server, "GET", `${base}&sort=password`, {
          cookie: alice?.cookie,
        });
        assert(
          bad.status === 400 && errorCodeOf(bad) === "DASHBOARD_VALIDATION",
          `${path} accepted an unknown sort column (${bad.status})`,
        );
        const badOrder = await call(server, "GET", `${base}&order=sideways`, {
          cookie: alice?.cookie,
        });
        assert(
          badOrder.status === 400,
          `${path} accepted an unknown order (${badOrder.status})`,
        );
      }
    });

    await test("top users and one person's activity", async () => {
      const walked = await walk(
        server,
        "/api/dashboard/admin/analytics/users?range=7d&limit=1",
        {
          cookie: alice?.cookie,
        },
      );
      assert(
        walked.ok && walked.pages === 2,
        "the top-users walk took the wrong number of pages",
      );
      const [first, second] = walked.items as Array<{
        userId: string;
        requests: number;
        dictations: number;
        audioMinutes: number | null;
        appVersion: string | null;
        email: string;
      }>;
      assert(
        first?.userId === ALICE.sub &&
          first.requests === 80 &&
          first.dictations === 30 &&
          first.audioMinutes === 20 &&
          first.appVersion === "0.9.0" &&
          first.email === ALICE.email,
        "the most active person's row is wrong",
      );
      assert(
        second?.userId === BOB.sub && second.requests === 40,
        "the second person's row is wrong",
      );
      const activity = await call(
        server,
        "GET",
        `/api/dashboard/admin/analytics/users/${ALICE.sub}?range=7d`,
        {
          cookie: alice?.cookie,
        },
      );
      assert(
        activity.status === 200,
        `one person's activity answered ${activity.status}`,
      );
      const links = (dataOf(activity).links ?? []) as Link[];
      assert(
        links.some((link) =>
          decodeOpenObserveQuery(link.href).includes(
            `enduser_id = '${ALICE.sub}'`,
          ),
        ) && links.some((link) => link.target === "langfuse"),
        "one person's activity has no OpenObserve or Langfuse link of their own",
      );
      const unknown = await call(
        server,
        "GET",
        "/api/dashboard/admin/analytics/users/nobody?range=7d",
        {
          cookie: alice?.cookie,
        },
      );
      assert(
        unknown.status === 404,
        `an unknown person answered ${unknown.status}, expected 404`,
      );
    });

    await test("each aggregate is cached for 60 s per (endpoint, range)", async () => {
      const first = await call(
        server,
        "GET",
        "/api/dashboard/admin/analytics/overview?range=30d",
        {
          cookie: alice?.cookie,
        },
      );
      assert(first.status === 200, `overview 30d answered ${first.status}`);
      const before = store.searches();
      const second = await call(
        server,
        "GET",
        "/api/dashboard/admin/analytics/overview?range=30d",
        {
          cookie: alice?.cookie,
        },
      );
      assert(
        second.status === 200 && store.searches() === before,
        "a repeat within 60 s queried the store again",
      );
      assert(
        dataOf(first).generatedAt === dataOf(second).generatedAt,
        "a repeat within 60 s was computed again",
      );
    });

    await test("a store that errors gives a partial answer, never a 500", async () => {
      store.setMode("down");
      try {
        const reply = await call(
          server,
          "GET",
          "/api/dashboard/admin/analytics/usage?range=30d",
          {
            cookie: alice?.cookie,
          },
        );
        assert(
          reply.status === 200,
          `usage with the store down answered ${reply.status}, expected 200`,
        );
        const data = dataOf(reply);
        assert(
          Array.isArray(data.unavailable) &&
            data.unavailable.includes("openobserve"),
          "the store being down is not reported",
        );
        assert(
          !reply.text.includes("store-internal-detail"),
          "the store's own error text reached the browser",
        );
        const overview = await call(
          server,
          "GET",
          "/api/dashboard/admin/analytics/overview?range=24h",
          {
            cookie: alice?.cookie,
          },
        );
        const overviewData = dataOf(overview);
        assert(
          overview.status === 200 &&
            metricOf(overviewData, "requests").value === null &&
            (overviewData.users as { total: number }).total === 2,
          "with the store down, overview did not keep the pglite figures and null the store's",
        );
      } finally {
        store.setMode("ok");
      }
    });

    await test("a store that stalls is given up on after the 8 s query timeout", async () => {
      store.setMode("stall");
      try {
        const started = Date.now();
        const reply = await call(
          server,
          "GET",
          "/api/dashboard/admin/analytics/errors?range=30d",
          {
            cookie: alice?.cookie,
          },
        );
        const elapsed = Date.now() - started;
        assert(
          reply.status === 200,
          `errors with a stalled store answered ${reply.status}`,
        );
        assert(
          (dataOf(reply).unavailable as string[]).includes("openobserve"),
          "a stalled store is not reported unavailable",
        );
        assert(
          elapsed >= 7_000 && elapsed < 30_000,
          `the stalled request took ${elapsed} ms, expected about 8 s`,
        );
      } finally {
        store.setMode("ok");
      }
    });

    await test("agents: a cursor walk returns each agent once; a foreign cursor is a 400", async () => {
      const sameOrigin = { cookie: alice?.cookie, origin: server.origin };
      for (let index = 0; index < 7; index++) {
        const created = await call(server, "POST", "/api/dashboard/agents", {
          ...sameOrigin,
          body: {
            name: `Agent ${index}`,
            description: "Pagination fixture",
            systemPrompt: "Be brief.",
            provider: "openai",
            model: "gpt-4o-mini",
            temperature: 0.2,
            tools: [],
            mcpServers: [],
            skills: [],
            collections: [],
            hitl: false,
          },
        });
        assert(
          created.status === 200 || created.status === 201,
          `creating an agent answered ${created.status}`,
        );
      }
      const walked = await walk(server, "/api/dashboard/agents?limit=3", {
        cookie: alice?.cookie,
      });
      const ids = walked.items.map((agent) => String(agent.id));
      assert(
        walked.ok &&
          walked.pages === 3 &&
          ids.length === 7 &&
          new Set(ids).size === 7,
        "the agents walk is not exact",
      );
      const searched = await call(
        server,
        "GET",
        "/api/dashboard/agents?q=agent%203",
        { cookie: alice?.cookie },
      );
      assert(
        itemsOf(searched).length === 1,
        "the agents search does not filter on the server",
      );
      const foreign = await call(
        server,
        "GET",
        "/api/dashboard/agents?cursor=not-a-cursor!",
        { cookie: alice?.cookie },
      );
      assert(
        foreign.status === 400,
        `a foreign cursor answered ${foreign.status}, expected 400`,
      );
    });

    await test("admin users and signed-in apps page with a cursor; users search on the server", async () => {
      const walked = await walk(server, "/api/dashboard/admin/users?limit=1", {
        cookie: alice?.cookie,
      });
      const ids = walked.items.map((user) => String(user.id));
      assert(
        walked.ok && ids.length === 2 && new Set(ids).size === 2,
        "the admin users walk is not exact",
      );
      const searched = await call(
        server,
        "GET",
        "/api/dashboard/admin/users?q=bob",
        { cookie: alice?.cookie },
      );
      const found = itemsOf(searched);
      assert(
        found.length === 1 && found[0]?.id === BOB.sub,
        "the admin users search does not filter on the server",
      );
      const apps = await walk(server, "/api/dashboard/apps?limit=1", {
        cookie: alice?.cookie,
      });
      assert(
        apps.ok && apps.items.length === 1,
        "the signed-in apps page is wrong",
      );
    });

    await test("app events: the Vaani route keeps { events } and walks exactly; limit caps at 200 elsewhere", async () => {
      // Alice already has events from the seed and earlier tests: walk them first.
      const already = (
        await walk(
          server,
          "/v1/evals/stt/events?limit=200",
          { bearer: alice?.tokens.access_token },
          "events",
        )
      ).items.length;
      // An operator's Vaani route lists everyone's events; the admin route lists Alice's alone.
      const alreadyAlice = (
        await walk(
          server,
          `/api/dashboard/admin/users/${ALICE.sub}/events?limit=200`,
          { cookie: alice?.cookie },
        )
      ).items.length;
      const client = {
        name: "Vaani",
        version: "0.9.0",
        os: "macOS 15.1",
        install_id: "install-1",
      };
      const base = Date.now() / 1000 - 600;
      const make = (from: number, count: number) =>
        Array.from({ length: count }, (_, offset) => ({
          id: `evt-${from + offset}`,
          // Pairs share a timestamp, so the walk's tie-break is exercised.
          ts: base + Math.floor((from + offset) / 2),
          type: "dictation.started",
          data: { engine: "indic-asr" },
        }));
      for (const [from, count] of [
        [0, 200],
        [200, 5],
      ] as const) {
        const reply = await call(server, "POST", "/v1/evals/stt/events", {
          bearer: alice?.tokens.access_token,
          body: { client, events: make(from, count) },
        });
        assert(reply.status === 200, `posting events answered ${reply.status}`);
      }
      const first = await call(server, "GET", "/v1/evals/stt/events?limit=60", {
        bearer: alice?.tokens.access_token,
      });
      const body = first.json as {
        events?: unknown;
        nextCursor?: unknown;
        data?: unknown;
      };
      assert(
        first.status === 200 &&
          Array.isArray(body.events) &&
          body.events.length === 60 &&
          typeof body.nextCursor === "string" &&
          body.data === undefined,
        "the documented { events } shape changed or has no cursor",
      );
      const sample = (body.events as Array<Record<string, unknown>>)[0] ?? {};
      for (const key of [
        "id",
        "ts",
        "type",
        "data",
        "install_id",
        "client",
        "user_id",
        "received_at",
      ]) {
        assert(key in sample, `a documented event field is missing: ${key}`);
      }
      const walked = await walk(
        server,
        "/v1/evals/stt/events?limit=60",
        {
          bearer: alice?.tokens.access_token,
        },
        "events",
      );
      const ids = walked.items.map((event) => String(event.id));
      assert(
        walked.ok &&
          walked.pages === Math.ceil((205 + already) / 60) &&
          ids.length === 205 + already &&
          new Set(ids).size === 205 + already,
        `the events walk is not exact: ${ids.length} events (${new Set(ids).size} distinct) in ${walked.pages} pages, expected ${205 + already}`,
      );
      const capped = await call(
        server,
        "GET",
        `/api/dashboard/admin/users/${ALICE.sub}/events?limit=500`,
        {
          cookie: alice?.cookie,
        },
      );
      assert(
        capped.status === 200 &&
          itemsOf(capped).length === 200 &&
          typeof dataOf(capped).nextCursor === "string",
        "limit=500 was not capped at 200 with a next page",
      );
      const adminWalk = await walk(
        server,
        `/api/dashboard/admin/users/${ALICE.sub}/events?limit=200`,
        {
          cookie: alice?.cookie,
        },
      );
      const adminIds = adminWalk.items.map((event) => String(event.id));
      assert(
        adminWalk.ok &&
          adminIds.length === 205 + alreadyAlice &&
          new Set(adminIds).size === 205 + alreadyAlice,
        `the admin events walk is not exact: ${adminIds.length} (${new Set(adminIds).size} distinct), expected ${205 + alreadyAlice}`,
      );
      const foreign = await call(
        server,
        "GET",
        "/v1/evals/stt/events?cursor=bm90LWEtY3Vyc29y",
        {
          bearer: alice?.tokens.access_token,
        },
      );
      assert(
        foreign.status === 400,
        `a foreign events cursor answered ${foreign.status}, expected 400`,
      );
    });

    await delay(0);

    await test("voice: where a dictation's time goes, per step, from the app's own timings", async () => {
      const now = Date.now() / 1000;
      const finished = (id: string, ms: number, rewrite?: number) => ({
        id,
        ts: now - 600,
        type: "dictation.finished",
        data: {
          outcome: "pasted",
          timing: {
            connect_ms: ms / 4,
            first_interim_ms: ms / 2,
            release_to_typed_ms: ms * 2,
            server_steps_ms_max: {
              transcribeMs: ms / 10,
              decideMs: 300,
              ...(rewrite === undefined ? {} : { rewriteMs: rewrite }),
              correctionMs: (rewrite ?? 0) + 350,
              totalMs: (rewrite ?? 0) + 400,
            },
          },
        },
      });
      const posted = await call(server, "POST", "/v1/evals/stt/events", {
        bearer: bob?.tokens.access_token,
        body: {
          client: {
            name: "Vaani",
            version: "9.9.9",
            os: "macOS",
            install_id: "latency-install",
          },
          events: [
            finished("lat-1", 1000, 1000),
            finished("lat-2", 2000, 2000),
            finished("lat-3", 3000),
          ],
        },
      });
      assert(
        posted.status === 200,
        `posting timings answered ${posted.status}`,
      );
      const reply = await call(
        server,
        "GET",
        "/api/dashboard/admin/analytics/voice?range=24h",
        {
          cookie: alice?.cookie,
        },
      );
      assert(reply.status === 200, `voice answered ${reply.status}`);
      const steps = dataOf(reply).dictationLatency as Array<{
        key: string;
        label: string;
        description: string;
        p50: number | null;
        n: number;
      }>;
      const by = (key: string) => steps.find((step) => step.key === key);
      assert(
        steps.map((step) => step.key).join(",") ===
          "connect,firstText,engine,decide,rewrite,correction,server,releaseToTyped",
        "the steps are missing or out of order",
      );
      assert(
        by("firstText")?.p50 === 1000 && by("firstText")?.n === 3,
        "time to first text is not the median of the three dictations",
      );
      assert(
        by("rewrite")?.n === 2 && by("rewrite")?.p50 === 1500,
        "the Claude step counts a dictation that had no rewrite",
      );
      assert(by("decide")?.p50 === 300, "the decide step is wrong");
      assert(
        steps.every(
          (step) => step.label.length > 0 && step.description.length > 20,
        ),
        "a step has no label or explanation",
      );
    });
  } finally {
    await server?.stop();
    await store.close();
    await oidc.close();
  }
});
