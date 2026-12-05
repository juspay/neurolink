#!/usr/bin/env tsx
/**
 * Continuous Test Suite: app sign-in (OAuth 2.0 for native apps, RFC 8252
 * loopback redirect + PKCE S256), the operator's admin routes, and the proof
 * that every route the dashboard server registers is authenticated. End to
 * end against the BUILT CLI, `node dist/cli/index.js serve --dashboard
 * --swagger`, with a loopback OpenID Connect stand-in in Google's place and a
 * real loopback listener catching each code, as a native app would.
 *
 * The route list is read from the server's own `GET /api/openapi.json` (every
 * route the adapter registered), never written out here; each route is then
 * called with no credential and must answer 401, except the declared public
 * set: the health probes and the sign-in steps a caller reaches before it has
 * any credential.
 *
 * Refresh retries after a lost answer are tested hours and days later by
 * stopping the server and backdating its database (`@electric-sql/pglite`,
 * the server's own store), so the server needs no test-only clock setting.
 *
 * Assertion messages describe the mismatch and never quote a payload (the
 * `isExpectedProviderError` trap); the suite is `offline`.
 *
 * Run: pnpm run build && pnpm exec tsx test/continuous-test-suite-dashboard-apps.ts
 */

import "./helpers/credentialFreeEnv.js";
import { createHash, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import WebSocket from "ws";

import { assertDistFresh } from "./helpers/distFreshness.js";
import {
  assert,
  assertNotNull,
  defineSuite,
  tempDir,
} from "./helpers/harness.js";
import {
  appCode,
  appSignIn,
  consentTokenFor,
  browserSignIn,
  call,
  dataOf,
  errorCodeOf,
  itemsOf,
  pkcePair,
  startDashboardServer,
  startLoopbackCatcher,
  startOidcStandIn,
  SUITE_PROFILES,
  writeSpaStandIn,
  type AppTokens,
  type DashboardServer,
} from "./helpers/dashboardSuiteShared.js";

assertDistFresh({ entrypoints: ["dist/index.js", "dist/cli/index.js"] });
process.env.NEUROLINK_SKIP_MCP = "true";

const SERVER_KEY = "apps-suite-server-key-0123456789";

/** Reachable before any credential exists; everything else must answer 401. */
const PUBLIC_ROUTES = [
  /^\/api\/health(\/(live|ready|startup))?$/,
  /^\/api\/auth\/google(\/callback)?$/,
  /^\/api\/auth\/dev-login$/,
  /^\/api\/auth\/app\/authorize$/,
  /^\/api\/auth\/app\/token$/,
  // A bare redirect to the logs UI (/openobserve/web/), which is itself operator-only.
  /^\/opentelemetry$/,
];

const { test, runSuite } = defineSuite(
  "Dashboard app sign-in, admin and authentication",
  {
    offline: true,
    perTestTimeoutMs: 90_000,
  },
);

let server: DashboardServer;

function wsOpen(
  path: string,
  options: { protocols?: string[]; headers?: Record<string, string> },
): Promise<{ opened: boolean; status?: number }> {
  return new Promise((done) => {
    const url = `${server.origin.replace(/^http/, "ws")}${path}`;
    const socket = new WebSocket(url, options.protocols ?? [], {
      headers: options.headers ?? {},
    });
    const timer = setTimeout(() => {
      socket.terminate();
      done({ opened: false });
    }, 15_000);
    socket.once("open", () => {
      clearTimeout(timer);
      socket.close(1000);
      done({ opened: true });
    });
    socket.once("unexpected-response", (_req, res) => {
      clearTimeout(timer);
      done({ opened: false, status: res.statusCode });
      socket.terminate();
    });
    socket.once("error", () => {
      clearTimeout(timer);
      done({ opened: false });
    });
  });
}

async function refresh(token: string, clientId = "vaani") {
  return call(server, "POST", "/api/auth/app/token", {
    form: {
      grant_type: "refresh_token",
      refresh_token: token,
      client_id: clientId,
    },
  });
}

/** A loopback stand-in for the dashboard's OpenObserve: records each request it receives. */
async function startLogStoreStandIn(): Promise<{
  origin: string;
  seen: {
    method: string;
    url: string;
    cookie: string;
    authorization: string;
    body: string;
  }[];
  close: () => Promise<void>;
}> {
  const seen: {
    method: string;
    url: string;
    cookie: string;
    authorization: string;
    body: string;
  }[] = [];
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({
        method: req.method ?? "",
        url: req.url ?? "",
        cookie: req.headers.cookie ?? "",
        authorization: req.headers.authorization ?? "",
        body: Buffer.concat(chunks).toString("utf8"),
      });
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("log-store-stand-in");
    });
  });
  await new Promise<void>((resolveListen) =>
    server.listen(0, "127.0.0.1", () => resolveListen()),
  );
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    seen,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

await runSuite(async () => {
  const standIn = await startOidcStandIn();
  const logStore = await startLogStoreStandIn();
  // A Vaani build folder like the app repo's dist/: a disk image and its latest.json.
  const vaaniDist = tempDir("neurolink-apps-vaani-dist-");
  const dmg = randomBytes(64 * 1024);
  const writeRelease = (overrides: Record<string, unknown> = {}) =>
    writeFileSync(
      join(vaaniDist, "latest.json"),
      JSON.stringify({
        name: "Vaani",
        version: "0.1.0",
        build: "202611031127",
        file: "Vaani-0.1.0.dmg",
        size: dmg.length,
        sha256: createHash("sha256").update(dmg).digest("hex"),
        minimumSystemVersion: "14.0",
        architectures: ["arm64", "x86_64"],
        notarized: false,
        ...overrides,
      }),
    );
  writeFileSync(join(vaaniDist, "Vaani-0.1.0.dmg"), dmg);
  writeRelease();
  const spaDir = tempDir("neurolink-apps-spa-");
  const dbDir = join(tempDir("neurolink-apps-db-"), "pglite");
  const secret = randomBytes(48).toString("base64");
  writeSpaStandIn(spaDir);
  const baseEnv: NodeJS.ProcessEnv = {
    NEUROLINK_DASHBOARD_SECRET: secret,
    NEUROLINK_DASHBOARD_OPERATORS: SUITE_PROFILES.alice.email,
    NEUROLINK_SERVER_API_KEY: SERVER_KEY,
    NEUROLINK_MEMORY_ENABLED: "true",
    NEUROLINK_STT_EVAL_ENABLED: "1",
    NEUROLINK_STT_EVAL_DIR: tempDir("neurolink-apps-evals-"),
    NEUROLINK_TELEMETRY_OTLP_ENDPOINT: "http://127.0.0.1:9/otlp",
    NEUROLINK_DASHBOARD_OPENOBSERVE_URL: logStore.origin,
    NEUROLINK_DASHBOARD_VAANI_DIST: vaaniDist,
  };
  server = await startDashboardServer({
    issuer: standIn.issuer,
    spaDir,
    dbDir,
    env: baseEnv,
    args: ["--swagger"],
  });

  let alice: { tokens: AppTokens; cookie: string } | undefined;
  let bob: { tokens: AppTokens; cookie: string } | undefined;
  let carol: { tokens: AppTokens; cookie: string } | undefined;

  try {
    await test("every route the server registers answers 401 without credentials, except the public set", async () => {
      const spec = await call(server, "GET", "/api/openapi.json", {
        bearer: SERVER_KEY,
      });
      assert(
        spec.status === 200,
        `GET /api/openapi.json with the server key answered ${spec.status}`,
      );
      const paths = (dataOf(spec).paths ?? {}) as Record<
        string,
        Record<string, unknown>
      >;
      const entries = Object.entries(paths).flatMap(([path, methods]) =>
        Object.keys(methods)
          .filter((method) =>
            ["get", "post", "put", "patch", "delete"].includes(method),
          )
          .map((method) => ({
            path: path.replace(/\{[^}]+\}/g, "x"),
            method: method.toUpperCase(),
          })),
      );
      assert(
        entries.length > 40,
        `the OpenAPI listing named only ${entries.length} operations`,
      );
      for (const required of [
        "/opentelemetry/v1/logs",
        "/v1/evals/stt/events",
        "/api/dashboard/admin/users",
        "/api/dashboard/admin/users/x/events",
        "/api/dashboard/admin/analytics/overview",
        "/api/dashboard/admin/analytics/users/x",
        "/api/dashboard/admin/analytics/errors/groups",
        "/api/auth/app/revoke",
        "/api/agent/transcribe/providers",
        "/v1/audio/transcriptions",
      ]) {
        assert(
          entries.some((entry) => entry.path === required),
          `the listing lacks ${required}`,
        );
      }
      const leaks: string[] = [];
      const publicSeen: string[] = [];
      for (const { path, method } of entries) {
        const reply = await call(
          server,
          method,
          path,
          method === "GET" || method === "DELETE" ? {} : { body: {} },
        );
        const isPublic = PUBLIC_ROUTES.some((pattern) => pattern.test(path));
        if (isPublic) {
          publicSeen.push(path);
          if (reply.status === 401) {
            leaks.push(`${method} ${path} is public but answered 401`);
          }
        } else if (reply.status !== 401) {
          leaks.push(`${method} ${path} answered ${reply.status}`);
        }
      }
      assert(
        leaks.length === 0,
        `routes not guarded as declared: ${leaks.join("; ")}`,
      );
      assert(
        publicSeen.some((path) => path === "/api/auth/app/token"),
        "the token endpoint was not in the listing",
      );
    });

    await test("the transcription WebSocket refuses an upgrade without credentials", async () => {
      const result = await wsOpen("/v1/audio/transcriptions/stream", {
        protocols: ["neurolink"],
      });
      assert(
        !result.opened && result.status === 401,
        `an anonymous upgrade got ${result.opened ? "opened" : String(result.status)}, expected 401`,
      );
    });

    await test("full app sign-in: authorize → Google → consent → loopback code → tokens → API and WebSocket", async () => {
      alice = await appSignIn(server, "alice", {
        deviceName: "Alice's MacBook",
      });
      const tokens = alice.tokens;
      assert(tokens.token_type === "Bearer", "token_type is not Bearer");
      assert(
        tokens.expires_in === 3600,
        `expires_in is ${tokens.expires_in}, expected 3600`,
      );
      assert(
        tokens.refresh_expires_in === 60 * 24 * 3600,
        "refresh_expires_in is not 60 days",
      );
      assert(
        tokens.access_token.startsWith("nla~") &&
          tokens.refresh_token.startsWith("nlr~"),
        "the tokens do not carry their prefixes",
      );
      assert(
        tokens.user.email === SUITE_PROFILES.alice.email &&
          tokens.user.id === SUITE_PROFILES.alice.sub,
        "the token response names the wrong user",
      );
      const providers = await call(
        server,
        "GET",
        "/api/agent/transcribe/providers",
        { bearer: tokens.access_token },
      );
      assert(
        providers.status === 200,
        `GET /api/agent/transcribe/providers with the app token answered ${providers.status}`,
      );
      const viaProtocol = await wsOpen("/v1/audio/transcriptions/stream", {
        protocols: ["neurolink", `neurolink-api-key.${tokens.access_token}`],
      });
      assert(
        viaProtocol.opened,
        `the WebSocket with the token as subprotocol did not open (${String(viaProtocol.status)})`,
      );
      const viaHeader = await wsOpen("/v1/audio/transcriptions/stream", {
        protocols: ["neurolink"],
        headers: { authorization: `Bearer ${tokens.access_token}` },
      });
      assert(
        viaHeader.opened,
        `the WebSocket with the bearer header did not open (${String(viaHeader.status)})`,
      );
      const forged = await wsOpen("/v1/audio/transcriptions/stream", {
        protocols: [
          "neurolink",
          `neurolink-api-key.${tokens.access_token.slice(0, -2)}xx`,
        ],
      });
      assert(
        !forged.opened && forged.status === 401,
        "a forged token opened the WebSocket",
      );
    });

    await test("/api/auth/app/me names the person, the app and the device", async () => {
      assertNotNull(alice, "the sign-in test did not run");
      const me = await call(server, "GET", "/api/auth/app/me", {
        bearer: alice.tokens.access_token,
      });
      assert(me.status === 200, `GET /api/auth/app/me answered ${me.status}`);
      const data = dataOf(me) as {
        user?: { id?: string; operator?: boolean };
        client?: { id?: string };
        grant?: { deviceName?: string };
        budget?: { dailyLimitUsd?: unknown; limitSource?: string };
      };
      assert(
        data.user?.id === SUITE_PROFILES.alice.sub,
        "me names the wrong user",
      );
      assert(
        data.user?.operator === true,
        "alice is an operator but me says otherwise",
      );
      assert(data.client?.id === "vaani", "me does not name the vaani client");
      assert(
        data.grant?.deviceName === "Alice's MacBook",
        "me does not carry the device name",
      );
      assert(
        data.budget?.dailyLimitUsd === null &&
          data.budget.limitSource === "none",
        "with no budget configured, a limit was reported",
      );
      const forged = await call(server, "GET", "/api/auth/app/me", {
        bearer: `${alice.tokens.access_token}x`,
      });
      assert(
        forged.status === 401,
        `a tampered token answered ${forged.status}, expected 401`,
      );
    });

    await test("a wrong code_verifier is refused and the code is spent", async () => {
      assertNotNull(alice, "the sign-in test did not run");
      const catcher = await startLoopbackCatcher();
      try {
        const { code } = await appCode(
          server,
          alice.cookie,
          catcher.redirectUri,
        );
        const wrong = await call(server, "POST", "/api/auth/app/token", {
          form: {
            grant_type: "authorization_code",
            code,
            code_verifier: pkcePair().verifier,
            redirect_uri: catcher.redirectUri,
            client_id: "vaani",
          },
        });
        assert(
          wrong.status === 400 && errorCodeOf(wrong) === "invalid_grant",
          `a wrong verifier answered ${wrong.status}, expected 400 invalid_grant`,
        );
        const { code: second, verifier } = await appCode(
          server,
          alice.cookie,
          catcher.redirectUri,
        );
        const otherRedirect = await call(
          server,
          "POST",
          "/api/auth/app/token",
          {
            form: {
              grant_type: "authorization_code",
              code: second,
              code_verifier: verifier,
              redirect_uri: `${catcher.redirectUri}x`,
              client_id: "vaani",
            },
          },
        );
        assert(
          otherRedirect.status === 400 &&
            errorCodeOf(otherRedirect) === "invalid_grant",
          "a code redeemed with another redirect_uri was accepted",
        );
      } finally {
        await catcher.close();
      }
    });

    await test("a code is single-use: a replay is refused and revokes the grant it produced", async () => {
      assertNotNull(alice, "the sign-in test did not run");
      const catcher = await startLoopbackCatcher();
      try {
        const { code, verifier } = await appCode(
          server,
          alice.cookie,
          catcher.redirectUri,
        );
        const form = {
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
          redirect_uri: catcher.redirectUri,
          client_id: "vaani",
        };
        const first = await call(server, "POST", "/api/auth/app/token", {
          form,
        });
        assert(
          first.status === 200,
          `the first redemption answered ${first.status}`,
        );
        const issued = first.json as AppTokens;
        const replay = await call(server, "POST", "/api/auth/app/token", {
          form,
        });
        assert(
          replay.status === 400 && errorCodeOf(replay) === "invalid_grant",
          `a replayed code answered ${replay.status}, expected 400 invalid_grant`,
        );
        const after = await call(server, "GET", "/api/auth/app/me", {
          bearer: issued.access_token,
        });
        assert(
          after.status === 401,
          `the grant of a replayed code still answered ${after.status}, expected 401`,
        );
      } finally {
        await catcher.close();
      }
    });

    await test("a non-loopback, localhost or https redirect_uri is refused without a redirect", async () => {
      const { challenge } = pkcePair();
      for (const redirectUri of [
        "https://evil.example/cb",
        "http://localhost:8123/cb",
        "https://127.0.0.1:8123/cb",
        "http://127.0.0.1.evil.example/cb",
      ]) {
        const reply = await call(
          server,
          "GET",
          `/api/auth/app/authorize?${new URLSearchParams({ client_id: "vaani", redirect_uri: redirectUri, code_challenge: challenge, code_challenge_method: "S256" })}`,
        );
        assert(
          reply.status === 302 &&
            (reply.headers.get("location") ?? "").startsWith(
              "/authorize?refused=",
            ),
          `a redirect_uri that is not 127.0.0.1/[::1] over http answered ${reply.status}, expected the dashboard's refusal page and never the URI`,
        );
      }
      const ipv6 = await call(
        server,
        "GET",
        `/api/auth/app/authorize?${new URLSearchParams({ client_id: "vaani", redirect_uri: "http://[::1]:8123/cb", code_challenge: challenge, code_challenge_method: "S256" })}`,
      );
      assert(
        ipv6.status === 302,
        `an [::1] loopback redirect answered ${ipv6.status}, expected the sign-in redirect`,
      );
      const plain = await call(
        server,
        "GET",
        `/api/auth/app/authorize?${new URLSearchParams({ client_id: "vaani", redirect_uri: "http://127.0.0.1:8123/cb", code_challenge: challenge, code_challenge_method: "plain" })}`,
      );
      assert(
        plain.status === 302 &&
          (plain.headers.get("location") ?? "").startsWith(
            "http://127.0.0.1:8123/cb?error=invalid_request",
          ),
        "a plain code_challenge_method was not refused back to the app",
      );
    });

    await test("Allow needs the consent page's one-time token, not the Origin header", async () => {
      assertNotNull(alice, "the sign-in tests did not run");
      const { challenge } = pkcePair();
      const request = new URLSearchParams({
        client_id: "vaani",
        redirect_uri: "http://127.0.0.1:8123/cb",
        code_challenge: challenge,
        code_challenge_method: "S256",
        state: "csrf",
      });
      const allowForm = (extra: Record<string, string>) => ({
        ...Object.fromEntries(request.entries()),
        decision: "allow",
        ...extra,
      });
      const noToken = await call(server, "POST", "/api/auth/app/authorize", {
        cookie: alice.cookie,
        origin: server.origin,
        form: allowForm({}),
      });
      assert(
        noToken.status === 302 &&
          (noToken.headers.get("location") ?? "").startsWith(
            "/authorize?refused=consent_expired",
          ),
        `Allow without a consent token answered ${noToken.status}, expected the refusal page and no code`,
      );
      const token = await consentTokenFor(server, alice.cookie, request);
      const nullOrigin = await call(server, "POST", "/api/auth/app/authorize", {
        cookie: alice.cookie,
        headers: { origin: "null" },
        form: allowForm({ consent_token: token }),
      });
      assert(
        nullOrigin.status === 302 &&
          (nullOrigin.headers.get("location") ?? "").startsWith(
            "http://127.0.0.1:8123/cb?code=",
          ),
        `Allow with a valid token and Origin: null answered ${nullOrigin.status}, expected a code for the app`,
      );
      const replay = await call(server, "POST", "/api/auth/app/authorize", {
        cookie: alice.cookie,
        origin: server.origin,
        form: allowForm({ consent_token: token }),
      });
      assert(
        replay.status === 302 &&
          (replay.headers.get("location") ?? "").startsWith(
            "/authorize?refused=consent_expired",
          ),
        `a replayed consent token answered ${replay.status}, expected the refusal page`,
      );
      const otherRequest = new URLSearchParams(request);
      otherRequest.set("state", "different");
      const mismatch = await call(server, "POST", "/api/auth/app/authorize", {
        cookie: alice.cookie,
        origin: server.origin,
        form: {
          ...Object.fromEntries(otherRequest.entries()),
          decision: "allow",
          consent_token: await consentTokenFor(server, alice.cookie, request),
        },
      });
      assert(
        (mismatch.headers.get("location") ?? "").startsWith(
          "/authorize?refused=consent_expired",
        ),
        "a consent token for one request was accepted for another",
      );
    });

    await test("an unregistered client is refused at authorize and at the token endpoint", async () => {
      const { challenge, verifier } = pkcePair();
      const page = await call(
        server,
        "GET",
        `/api/auth/app/authorize?${new URLSearchParams({ client_id: "not-registered", redirect_uri: "http://127.0.0.1:8123/cb", code_challenge: challenge, code_challenge_method: "S256" })}`,
      );
      assert(
        page.status === 302 &&
          (page.headers.get("location") ?? "").startsWith(
            "/authorize?refused=",
          ),
        `an unregistered client answered ${page.status} at authorize, expected the dashboard's refusal page`,
      );
      const token = await call(server, "POST", "/api/auth/app/token", {
        form: {
          grant_type: "authorization_code",
          code: "nlc~x",
          code_verifier: verifier,
          redirect_uri: "http://127.0.0.1:8123/cb",
          client_id: "not-registered",
        },
      });
      assert(
        token.status === 401 && errorCodeOf(token) === "invalid_client",
        `an unregistered client answered ${token.status} at the token endpoint`,
      );
    });

    await test("refresh rotates; a rotated refresh token presented again revokes the whole family", async () => {
      bob = await appSignIn(server, "bob", { deviceName: "Bob's Mac" });
      const rotated = await refresh(bob.tokens.refresh_token);
      assert(rotated.status === 200, `a refresh answered ${rotated.status}`);
      const next = rotated.json as AppTokens;
      assert(
        next.refresh_token !== bob.tokens.refresh_token &&
          next.access_token !== bob.tokens.access_token,
        "a refresh did not rotate both tokens",
      );
      const works = await call(server, "GET", "/api/auth/app/me", {
        bearer: next.access_token,
      });
      assert(
        works.status === 200,
        `the rotated access token answered ${works.status}`,
      );
      const reused = await refresh(bob.tokens.refresh_token);
      assert(
        reused.status === 400 && errorCodeOf(reused) === "invalid_grant",
        `a reused refresh token answered ${reused.status}, expected 400 invalid_grant`,
      );
      const afterReuse = await call(server, "GET", "/api/auth/app/me", {
        bearer: next.access_token,
      });
      assert(
        afterReuse.status === 401,
        `after reuse the family's newest access token answered ${afterReuse.status}, expected 401`,
      );
      const newest = await refresh(next.refresh_token);
      assert(
        newest.status === 400,
        "after reuse the family's newest refresh token still worked",
      );
      bob = await appSignIn(server, "bob", { deviceName: "Bob's Mac" });
    });

    await test("a refresh retried right after its rotation, its replacement unused, is reissued; presenting that retired replacement revokes", async () => {
      const dave = await appSignIn(server, "dave", {
        deviceName: "Dave's Mac",
      });
      const first = await refresh(dave.tokens.refresh_token);
      assert(first.status === 200, `a refresh answered ${first.status}`);
      const retried = await refresh(dave.tokens.refresh_token);
      assert(
        retried.status === 200,
        `a retry within the grace answered ${retried.status}, expected 200`,
      );
      const kept = retried.json as AppTokens;
      const works = await call(server, "GET", "/api/auth/app/me", {
        bearer: kept.access_token,
      });
      assert(
        works.status === 200,
        `the reissued access token answered ${works.status}`,
      );
      const next = await refresh(kept.refresh_token);
      assert(
        next.status === 200,
        `the reissued refresh token answered ${next.status}`,
      );
      const retiredAccess = await call(server, "GET", "/api/auth/app/me", {
        bearer: (first.json as AppTokens).access_token,
      });
      assert(
        retiredAccess.status === 401,
        `the retired replacement's access token still answered ${retiredAccess.status}`,
      );
      // Only whoever received the retired replacement can present it, and the
      // app that retried never did: two parties hold this grant.
      const fork = await refresh((first.json as AppTokens).refresh_token);
      assert(
        fork.status === 400 && errorCodeOf(fork) === "invalid_grant",
        `the retired replacement answered ${fork.status}, expected 400 invalid_grant`,
      );
      const afterConflict = await call(server, "GET", "/api/auth/app/me", {
        bearer: (next.json as AppTokens).access_token,
      });
      assert(
        afterConflict.status === 401,
        `after the retired replacement was presented the grant still answered ${afterConflict.status}, expected 401`,
      );
    });

    await test("two retries of one refresh at once leave exactly one working pair", async () => {
      const dave = await appSignIn(server, "dave", {
        deviceName: "Dave's race Mac",
      });
      const first = await refresh(dave.tokens.refresh_token);
      assert(first.status === 200, `a refresh answered ${first.status}`);
      const both = await Promise.all([
        refresh(dave.tokens.refresh_token),
        refresh(dave.tokens.refresh_token),
      ]);
      assert(
        both.every((reply) => reply.status === 200),
        "a simultaneous retry was refused",
      );
      const live: AppTokens[] = [];
      for (const reply of both) {
        const tokens = reply.json as AppTokens;
        const me = await call(server, "GET", "/api/auth/app/me", {
          bearer: tokens.access_token,
        });
        if (me.status === 200) {
          live.push(tokens);
        }
      }
      assert(
        live.length === 1,
        `${live.length} of the two simultaneous retries left a working access token, expected exactly 1`,
      );
      const onward = await refresh(live[0].refresh_token);
      assert(
        onward.status === 200,
        `the surviving pair could not refresh (${onward.status})`,
      );
    });

    await test("a device keeps two sign-ins of one app; a third retires the least recently used; another device keeps its own", async () => {
      const first = await appSignIn(server, "erin", {
        deviceName: "Erin's Mac",
      });
      const laptop = await appSignIn(server, "erin", {
        deviceName: "Erin's laptop",
      });
      const second = await appSignIn(server, "erin", {
        deviceName: "Erin's Mac",
      });
      const me = async (tokens: AppTokens): Promise<number> =>
        (
          await call(server, "GET", "/api/auth/app/me", {
            bearer: tokens.access_token,
          })
        ).status;
      assert(
        (await me(first.tokens)) === 200 && (await me(second.tokens)) === 200,
        "a second sign-in on the same device signed the first one out",
      );
      const third = await appSignIn(server, "erin", {
        deviceName: "Erin's Mac",
      });
      const oldest = await me(first.tokens);
      assert(
        oldest === 401,
        `the oldest sign-in answered ${oldest}, expected 401`,
      );
      const oldRefresh = await refresh(first.tokens.refresh_token);
      assert(
        oldRefresh.status === 400,
        `the retired refresh token answered ${oldRefresh.status}`,
      );
      for (const [label, tokens] of [
        ["the newest sign-in", third.tokens],
        ["the second sign-in", second.tokens],
        ["the other device", laptop.tokens],
      ] as const) {
        const status = await me(tokens);
        assert(status === 200, `${label} answered ${status}`);
      }
    });

    await test("revoke ends a grant: by bearer token, and by id from the Settings list", async () => {
      carol = await appSignIn(server, "carol", { deviceName: "Carol's Mac" });
      const extra = await appSignIn(server, "carol", {
        deviceName: "Carol's second Mac",
      });
      const own = await call(server, "POST", "/api/auth/app/revoke", {
        bearer: extra.tokens.access_token,
        body: {},
      });
      assert(
        own.status === 200 && dataOf(own).revoked === true,
        `revoking with the bearer answered ${own.status}`,
      );
      const gone = await call(server, "GET", "/api/auth/app/me", {
        bearer: extra.tokens.access_token,
      });
      assert(
        gone.status === 401,
        `a revoked token answered ${gone.status}, expected 401`,
      );
      const refreshGone = await refresh(extra.tokens.refresh_token);
      assert(
        refreshGone.status === 400,
        "a revoked grant's refresh token still worked",
      );
      const list = await call(server, "GET", "/api/dashboard/apps", {
        cookie: carol.cookie,
      });
      assert(
        list.status === 200,
        `GET /api/dashboard/apps answered ${list.status}`,
      );
      const apps = itemsOf(list) as Array<{
        id?: string;
        deviceName?: string;
        clientName?: string;
      }>;
      assert(
        apps.length === 1 &&
          apps[0].deviceName === "Carol's Mac" &&
          apps[0].clientName === "Vaani",
        "the Settings list does not show exactly the live grant",
      );
      const byId = await call(server, "POST", "/api/auth/app/revoke", {
        cookie: carol.cookie,
        origin: server.origin,
        body: { id: apps[0].id },
      });
      assert(
        byId.status === 200 && dataOf(byId).revoked === true,
        `revoking by id answered ${byId.status}`,
      );
      const after = await call(server, "GET", "/api/auth/app/me", {
        bearer: carol.tokens.access_token,
      });
      assert(
        after.status === 401,
        "a grant revoked from Settings still answered",
      );
      const crossSite = await call(server, "POST", "/api/auth/app/revoke", {
        cookie: carol.cookie,
        origin: "https://evil.example",
        body: { id: apps[0].id },
      });
      assert(
        crossSite.status === 403,
        "a cross-site revoke with the cookie was not refused",
      );
      carol = await appSignIn(server, "carol", { deviceName: "Carol's Mac" });
    });

    await test("a person the allowlist refuses never gets a code", async () => {
      const catcher = await startLoopbackCatcher();
      try {
        const { challenge } = pkcePair();
        const authorizePath = `/api/auth/app/authorize?${new URLSearchParams({ client_id: "vaani", redirect_uri: catcher.redirectUri, code_challenge: challenge, code_challenge_method: "S256", state: "s" })}`;
        const first = await call(server, "GET", authorizePath);
        const signIn = await browserSignIn(
          server,
          "outsider",
          first.headers.get("location") ?? "",
        );
        assert(
          signIn.cookie === undefined,
          "a non-allowlisted person got a session",
        );
        assert(
          signIn.location.startsWith("/login?error=not_allowlisted"),
          "a non-allowlisted person was not sent to the refusal page",
        );
        assert(
          catcher.received() === undefined,
          "the loopback listener received something",
        );
      } finally {
        await catcher.close();
      }
    });

    await test("an app token is its person: own memory scope, own budget; the server key is not a person", async () => {
      assertNotNull(alice, "the sign-in tests did not run");
      assertNotNull(bob, "the sign-in tests did not run");
      const own = await call(
        server,
        "GET",
        `/api/memory/sessions?userId=${encodeURIComponent(SUITE_PROFILES.bob.sub)}`,
        { bearer: bob.tokens.access_token },
      );
      assert(
        own.status === 200,
        `bob reading his own memory answered ${own.status}`,
      );
      const other = await call(
        server,
        "GET",
        `/api/memory/sessions?userId=${encodeURIComponent(SUITE_PROFILES.alice.sub)}`,
        { bearer: bob.tokens.access_token },
      );
      assert(
        other.status === 403 || other.status === 401,
        `bob naming alice's memory answered ${other.status}, expected a refusal`,
      );
      const budget = await call(server, "GET", "/api/dashboard/budget", {
        bearer: bob.tokens.access_token,
      });
      assert(
        budget.status === 200 && dataOf(budget).dailyLimitUsd === null,
        "bob's budget with no limit configured was not unlimited",
      );
      const keyMe = await call(server, "GET", "/api/auth/app/me", {
        bearer: SERVER_KEY,
      });
      assert(
        keyMe.status === 401,
        `the server key answered ${keyMe.status} on /api/auth/app/me, expected 401 (not a person)`,
      );
      const keyProviders = await call(
        server,
        "GET",
        "/api/agent/transcribe/providers",
        { bearer: SERVER_KEY },
      );
      assert(
        keyProviders.status === 200,
        `the server key no longer admits a script (${keyProviders.status})`,
      );
    });

    await test("an app token is held to its person's budget and saved endpoints, as a session is", async () => {
      assertNotNull(alice, "the sign-in tests did not run");
      assertNotNull(bob, "the sign-in tests did not run");
      const limited = await call(
        server,
        "PUT",
        `/api/dashboard/admin/users/${SUITE_PROFILES.bob.sub}/budget`,
        {
          bearer: alice.tokens.access_token,
          body: { mode: "limit", dailyUsd: 0 },
        },
      );
      assert(
        limited.status === 200,
        `setting bob's budget to zero answered ${limited.status}`,
      );
      try {
        const spent = await call(server, "POST", "/api/agent/execute", {
          bearer: bob.tokens.access_token,
          body: { input: { text: "Say hello." }, provider: "openai" },
        });
        assert(
          spent.status === 402 &&
            errorCodeOf(spent) === "DASHBOARD_BUDGET_EXCEEDED",
          `an app token past its person's budget answered ${spent.status}, expected 402 DASHBOARD_BUDGET_EXCEEDED`,
        );
        const endpoint = await call(server, "POST", "/api/agent/execute", {
          bearer: bob.tokens.access_token,
          body: {
            input: { text: "Say hello." },
            provider: "custom:no-such-endpoint",
            model: "any-model",
          },
        });
        assert(
          endpoint.status === 404 &&
            errorCodeOf(endpoint) === "DASHBOARD_NOT_FOUND",
          `an app token naming an endpoint its person never saved answered ${endpoint.status}, expected 404 DASHBOARD_NOT_FOUND`,
        );
      } finally {
        await call(
          server,
          "PUT",
          `/api/dashboard/admin/users/${SUITE_PROFILES.bob.sub}/budget`,
          { bearer: alice.tokens.access_token, body: { mode: "default" } },
        );
      }
    });

    await test("admin routes answer 403 to a non-operator and 200 to an operator", async () => {
      assertNotNull(alice, "the sign-in tests did not run");
      assertNotNull(bob, "the sign-in tests did not run");
      for (const path of [
        "/api/dashboard/admin/users",
        "/api/dashboard/admin/totals",
        `/api/dashboard/admin/users/${SUITE_PROFILES.alice.sub}`,
      ]) {
        const denied = await call(server, "GET", path, {
          bearer: bob.tokens.access_token,
        });
        assert(
          denied.status === 403 &&
            errorCodeOf(denied) === "DASHBOARD_FORBIDDEN",
          `a non-operator got ${denied.status} on an admin route`,
        );
        const key = await call(server, "GET", path, { bearer: SERVER_KEY });
        assert(
          key.status === 401 || key.status === 403,
          `the server key got ${key.status} on an admin route`,
        );
      }
      const denyWrite = await call(
        server,
        "PUT",
        `/api/dashboard/admin/users/${SUITE_PROFILES.alice.sub}/status`,
        { bearer: bob.tokens.access_token, body: { disabled: true } },
      );
      assert(
        denyWrite.status === 403,
        "a non-operator could change a user's status",
      );
      const users = await call(server, "GET", "/api/dashboard/admin/users", {
        cookie: alice.cookie,
      });
      assert(
        users.status === 200,
        `an operator got ${users.status} on admin/users`,
      );
      const rows = itemsOf(users) as Array<{
        id?: string;
        signInMethods?: string[];
        apps?: unknown[];
        budget?: { dailyLimitUsd?: unknown };
      }>;
      const bobRow = rows.find((row) => row.id === SUITE_PROFILES.bob.sub);
      assert(bobRow !== undefined, "admin/users does not list bob");
      assert(
        (bobRow?.signInMethods ?? []).includes("app") &&
          (bobRow?.apps ?? []).length >= 1,
        "bob's app sign-in is not shown",
      );
      const totals = await call(server, "GET", "/api/dashboard/admin/totals", {
        bearer: alice.tokens.access_token,
      });
      assert(
        totals.status === 200 && Number(dataOf(totals).users) >= 3,
        `admin/totals answered ${totals.status} or counted too few users`,
      );
      assert(
        Number(dataOf(totals).activeAppTokens) >= 3,
        "admin/totals counted too few app tokens",
      );
    });

    await test("/openobserve is forwarded for an operator only, without the dashboard session cookie", async () => {
      assertNotNull(alice, "the sign-in tests did not run");
      assertNotNull(bob, "the sign-in tests did not run");
      const page = await call(server, "GET", "/openobserve/web/", {
        headers: { accept: "text/html" },
      });
      assert(
        page.status === 302 &&
          (page.headers.get("location") ?? "").startsWith("/login?return_to="),
        `an anonymous page request answered ${page.status}, expected a redirect to /login`,
      );
      const anonymousApi = await call(
        server,
        "POST",
        "/openobserve/api/default/_search",
        {
          body: { query: {} },
        },
      );
      assert(
        anonymousApi.status === 401,
        `an anonymous API request answered ${anonymousApi.status}, expected 401`,
      );
      const before = logStore.seen.length;
      const denied = await call(server, "GET", "/openobserve/web/", {
        cookie: bob.cookie,
      });
      assert(
        denied.status === 403 && logStore.seen.length === before,
        `a non-operator answered ${denied.status} and reached the store ${logStore.seen.length - before} time(s), expected 403 and none`,
      );
      const allowed = await call(
        server,
        "POST",
        "/openobserve/api/default/_search?type=logs",
        {
          cookie: `${alice.cookie}; oo_session=keep-me`,
          origin: server.origin,
          body: { query: { sql: "SELECT 1" } },
        },
      );
      const forwarded = logStore.seen.at(-1);
      assert(
        allowed.status === 200 && allowed.text === "log-store-stand-in",
        `an operator's request answered ${allowed.status}, expected the store's 200`,
      );
      assertNotNull(
        forwarded,
        "the store did not receive the operator's request with its path, query and body",
      );
      assert(
        forwarded.method === "POST" &&
          forwarded.url === "/api/default/_search?type=logs" &&
          forwarded.body.includes("SELECT 1"),
        "the store did not receive the operator's request with its path, query and body",
      );
      assert(
        forwarded.cookie.includes("oo_session=keep-me") &&
          !forwarded.cookie.includes("nl_dash_session"),
        "the dashboard session cookie was forwarded to the store, or the store's own cookie was dropped",
      );
    });

    await test("/openobserve refuses an operator's cross-site mutation and passes on only OpenObserve's own Authorization", async () => {
      assertNotNull(alice, "the sign-in tests did not run");
      const before = logStore.seen.length;
      const crossSite = await call(
        server,
        "POST",
        "/openobserve/api/default/_search?type=logs",
        {
          cookie: alice.cookie,
          body: { query: { sql: "SELECT 1" } },
        },
      );
      const foreign = await call(
        server,
        "DELETE",
        "/openobserve/api/default/streams/default",
        {
          cookie: alice.cookie,
          origin: "https://attacker.example",
        },
      );
      assert(
        crossSite.status === 403 &&
          foreign.status === 403 &&
          logStore.seen.length === before,
        `a mutation with no or a foreign Origin answered ${crossSite.status} and ${foreign.status} and reached the store ${logStore.seen.length - before} time(s), expected 403 and none`,
      );
      const read = await call(server, "GET", "/openobserve/web/", {
        cookie: alice.cookie,
      });
      assert(
        read.status === 200,
        `an operator's read without an Origin answered ${read.status}, expected 200`,
      );

      const withBearer = await call(
        server,
        "POST",
        "/openobserve/api/default/_search",
        {
          cookie: alice.cookie,
          origin: server.origin,
          bearer: alice.tokens.access_token,
          body: { query: {} },
        },
      );
      const bearerSeen = logStore.seen.at(-1);
      assert(
        withBearer.status === 200 && bearerSeen?.authorization === "",
        "a NeuroLink bearer token was passed on to the store",
      );
      const basic = `Basic ${Buffer.from("ops:store-pass").toString("base64")}`;
      const withBasic = await call(
        server,
        "POST",
        "/openobserve/api/default/_search",
        {
          cookie: alice.cookie,
          origin: server.origin,
          headers: { authorization: basic },
          body: { query: {} },
        },
      );
      assert(
        withBasic.status === 200 &&
          logStore.seen.at(-1)?.authorization === basic,
        "OpenObserve's own Basic credential was not passed on to the store",
      );
    });

    await test("the Vaani Mac app downloads to a signed-in person only, and only as its manifest describes", async () => {
      assertNotNull(bob, "the sign-in tests did not run");
      const anonymous = await call(
        server,
        "GET",
        "/api/dashboard/downloads/vaani/file",
      );
      assert(
        anonymous.status === 401,
        `an anonymous download answered ${anonymous.status}, expected 401`,
      );
      const release = await call(
        server,
        "GET",
        "/api/dashboard/downloads/vaani",
        {
          cookie: bob.cookie,
        },
      );
      const info = dataOf(release);
      assert(
        release.status === 200 &&
          info.available === true &&
          info.version === "0.1.0" &&
          info.size === dmg.length &&
          info.downloadUrl === "/api/dashboard/downloads/vaani/file",
        "the release did not describe the published build",
      );
      const file = await fetch(
        `${server.origin}/api/dashboard/downloads/vaani/file`,
        {
          headers: { cookie: bob.cookie },
        },
      );
      const bytes = Buffer.from(await file.arrayBuffer());
      assert(
        file.status === 200 &&
          bytes.equals(dmg) &&
          (file.headers.get("content-disposition") ?? "").includes(
            "Vaani-0.1.0.dmg",
          ) &&
          file.headers.get("content-type") === "application/x-apple-diskimage",
        `the download answered ${file.status} with ${bytes.length} bytes, expected the disk image as an attachment`,
      );
      writeRelease({ sha256: "0".repeat(64) });
      const mismatched = await call(
        server,
        "GET",
        "/api/dashboard/downloads/vaani",
        {
          cookie: bob.cookie,
        },
      );
      const refused = await call(
        server,
        "GET",
        "/api/dashboard/downloads/vaani/file",
        {
          cookie: bob.cookie,
        },
      );
      assert(
        dataOf(mismatched).available === false && refused.status === 404,
        "a file that does not match its manifest was offered or served",
      );
      writeRelease({ file: "../latest.json" });
      const escaped = await call(
        server,
        "GET",
        "/api/dashboard/downloads/vaani/file",
        {
          cookie: bob.cookie,
        },
      );
      assert(
        escaped.status === 404,
        `a manifest naming a path outside the folder answered ${escaped.status}, expected 404`,
      );
      writeRelease();
    });

    await test("an operator's per-user budget applies to that user only, and resets to the default", async () => {
      assertNotNull(alice, "the sign-in tests did not run");
      assertNotNull(bob, "the sign-in tests did not run");
      const set = await call(
        server,
        "PUT",
        `/api/dashboard/admin/users/${SUITE_PROFILES.bob.sub}/budget`,
        {
          bearer: alice.tokens.access_token,
          body: { mode: "limit", dailyUsd: 1.5 },
        },
      );
      assert(
        set.status === 200 && dataOf(set).dailyLimitUsd === 1.5,
        `setting bob's budget answered ${set.status}`,
      );
      const bobBudget = await call(server, "GET", "/api/dashboard/budget", {
        bearer: bob.tokens.access_token,
      });
      assert(
        dataOf(bobBudget).dailyLimitUsd === 1.5 &&
          dataOf(bobBudget).limitSource === "user",
        "bob does not see his own limit",
      );
      const aliceBudget = await call(server, "GET", "/api/dashboard/budget", {
        bearer: alice.tokens.access_token,
      });
      assert(
        dataOf(aliceBudget).dailyLimitUsd === null,
        "another user's limit applied to alice",
      );
      const invalid = await call(
        server,
        "PUT",
        `/api/dashboard/admin/users/${SUITE_PROFILES.bob.sub}/budget`,
        {
          bearer: alice.tokens.access_token,
          body: { mode: "limit", dailyUsd: -1 },
        },
      );
      assert(invalid.status === 400, "a negative budget was accepted");
      const reset = await call(
        server,
        "PUT",
        `/api/dashboard/admin/users/${SUITE_PROFILES.bob.sub}/budget`,
        { bearer: alice.tokens.access_token, body: { mode: "default" } },
      );
      assert(
        reset.status === 200 &&
          dataOf(reset).dailyLimitUsd === null &&
          dataOf(reset).limitSource === "none",
        "resetting bob's budget did not restore the (unlimited) default",
      );
    });

    await test("disabling a user refuses their tokens, refresh and sign-in until enabled", async () => {
      assertNotNull(alice, "the sign-in tests did not run");
      assertNotNull(bob, "the sign-in tests did not run");
      const self = await call(
        server,
        "PUT",
        `/api/dashboard/admin/users/${SUITE_PROFILES.alice.sub}/status`,
        { bearer: alice.tokens.access_token, body: { disabled: true } },
      );
      assert(
        self.status === 400,
        "an operator could disable their own account",
      );
      const off = await call(
        server,
        "PUT",
        `/api/dashboard/admin/users/${SUITE_PROFILES.bob.sub}/status`,
        { bearer: alice.tokens.access_token, body: { disabled: true } },
      );
      assert(
        off.status === 200 && dataOf(off).disabled === true,
        `disabling bob answered ${off.status}`,
      );
      const token = await call(
        server,
        "GET",
        "/api/agent/transcribe/providers",
        { bearer: bob.tokens.access_token },
      );
      assert(
        token.status === 401 || token.status === 403,
        `a disabled user's token answered ${token.status}`,
      );
      const session = await call(server, "GET", "/api/auth/me", {
        cookie: bob.cookie,
      });
      assert(
        session.status === 403 &&
          errorCodeOf(session) === "DASHBOARD_USER_DISABLED",
        `a disabled user's session answered ${session.status}`,
      );
      const refreshed = await refresh(bob.tokens.refresh_token);
      assert(
        refreshed.status === 400 || refreshed.status === 403,
        `a disabled user's refresh answered ${refreshed.status}`,
      );
      const signIn = await browserSignIn(server, "bob");
      assert(
        signIn.location.startsWith("/login?error=disabled") &&
          signIn.cookie === undefined,
        "a disabled user could sign in",
      );
      const on = await call(
        server,
        "PUT",
        `/api/dashboard/admin/users/${SUITE_PROFILES.bob.sub}/status`,
        { bearer: alice.tokens.access_token, body: { disabled: false } },
      );
      assert(on.status === 200, `enabling bob answered ${on.status}`);
      const revoked = await call(server, "GET", "/api/auth/me", {
        cookie: bob.cookie,
      });
      assert(
        revoked.status === 401,
        `the session bob held while disabled answered ${revoked.status} once he was enabled, expected 401 (it is revoked)`,
      );
      bob = await appSignIn(server, "bob");
    });

    await test("a refresh whose answer was lost hours ago is reissued; reuse, age, expiry and lost proof are still refused", async () => {
      type Scenario = {
        old: AppTokens;
        replacement: AppTokens;
        prior?: AppTokens;
      };
      const begin = async (device: string): Promise<Scenario> => {
        const signedIn = await appSignIn(server, "dave", {
          deviceName: device,
        });
        const rotated = await refresh(signedIn.tokens.refresh_token);
        assert(rotated.status === 200, `a refresh answered ${rotated.status}`);
        return { old: signedIn.tokens, replacement: rotated.json as AppTokens };
      };
      const me = async (tokens: AppTokens): Promise<number> =>
        (
          await call(server, "GET", "/api/auth/app/me", {
            bearer: tokens.access_token,
          })
        ).status;

      // The app never got these answers (asleep, quit, updating) ...
      const late = await begin("Dave's Mac (late)");
      const conflict = await begin("Dave's Mac (conflict)");
      const tooLate = await begin("Dave's Mac (8 days)");
      const purged = await begin("Dave's Mac (purged)");
      const expired = await begin("Dave's Mac (expired)");
      // ... except here, where the replacement was used: the old token is stolen.
      const used = await begin("Dave's Mac (used)");
      assert(
        (await me(used.replacement)) === 200,
        "the replacement did not work",
      );
      // And an older token from the chain, two rotations back.
      const ancestor = await begin("Dave's Mac (ancestor)");
      const twice = await refresh(ancestor.replacement.refresh_token);
      assert(twice.status === 200, `a second refresh answered ${twice.status}`);
      ancestor.prior = twice.json as AppTokens;

      // Move the clock: the server is stopped and its database edited, so no
      // test-only setting has to exist in the server.
      const port = server.port;
      await server.stop();
      const db = new PGlite(dbDir);
      try {
        const hashOf = (token: string): string =>
          createHash("sha256").update(token, "utf8").digest("hex");
        // The rotation moves back, and with it the pair the rotated token came
        // in (and anything older), so it still predates what the rotation minted.
        const age = async (token: string, interval: string): Promise<void> => {
          const done = await db.query<{ token_hash: string }>(
            `UPDATE app_tokens t
             SET created_at = t.created_at - $2::interval,
                 rotated_at = CASE WHEN t.token_hash = $1 THEN t.rotated_at - $2::interval ELSE t.rotated_at END
             FROM app_tokens old
             WHERE old.token_hash = $1 AND old.rotated_at IS NOT NULL
               AND t.family_id = old.family_id AND t.created_at <= old.created_at
             RETURNING t.token_hash`,
            [hashOf(token), interval],
          );
          assert(
            done.rows.some((row) => row.token_hash === hashOf(token)),
            "precondition: a rotated token to backdate",
          );
        };
        for (const scenario of [late, conflict, purged, expired, used]) {
          await age(scenario.old.refresh_token, "2 hours");
        }
        await age(tooLate.old.refresh_token, "8 days");
        await age(ancestor.old.refresh_token, "3 hours");
        await age(ancestor.replacement.refresh_token, "2 hours");
        const deleted = await db.query(
          "DELETE FROM app_tokens WHERE token_hash = $1 RETURNING token_hash",
          [hashOf(purged.replacement.access_token)],
        );
        assert(
          deleted.rows.length === 1,
          "precondition: the replacement's access row to delete",
        );
        const ended = await db.query(
          "UPDATE app_tokens SET expires_at = now() - interval '1 minute' WHERE token_hash = $1 RETURNING token_hash",
          [hashOf(expired.old.refresh_token)],
        );
        assert(
          ended.rows.length === 1,
          "precondition: the refresh token to expire",
        );
      } finally {
        await db.close();
      }
      server = await startDashboardServer({
        issuer: standIn.issuer,
        spaDir,
        dbDir,
        port,
        env: baseEnv,
        args: ["--swagger"],
      });

      const lateRetry = await refresh(late.old.refresh_token);
      assert(
        lateRetry.status === 200,
        `a refresh retried 2 hours after a lost answer answered ${lateRetry.status}, expected 200`,
      );
      const reissued = lateRetry.json as AppTokens;
      assert(
        (await me(reissued)) === 200,
        "the reissued access token did not work",
      );
      assert(
        (await me(late.replacement)) === 401,
        "the lost replacement's access token still works after the reissue",
      );
      const lateOnward = await refresh(reissued.refresh_token);
      assert(
        lateOnward.status === 200,
        `the reissued refresh token answered ${lateOnward.status}`,
      );
      assert(
        (await me(lateOnward.json as AppTokens)) === 200,
        "the grant stopped working after the reissue rotated",
      );

      const conflictRetry = await refresh(conflict.old.refresh_token);
      assert(
        conflictRetry.status === 200,
        `the retry answered ${conflictRetry.status}`,
      );
      const stolenUse = await refresh(conflict.replacement.refresh_token);
      assert(
        stolenUse.status === 400,
        `the retired replacement answered ${stolenUse.status}, expected 400`,
      );
      assert(
        (await me(conflictRetry.json as AppTokens)) === 401,
        "presenting the retired replacement did not revoke the grant",
      );

      for (const [label, scenario] of [
        ["a token rotated 8 days ago", tooLate],
        ["a token whose replacement was used", used],
        ["a token whose replacement's access row is gone", purged],
      ] as const) {
        const reply = await refresh(scenario.old.refresh_token);
        assert(
          reply.status === 400 && errorCodeOf(reply) === "invalid_grant",
          `${label} answered ${reply.status}, expected 400 invalid_grant`,
        );
        const replacementRefresh = await refresh(
          scenario.replacement.refresh_token,
        );
        assert(
          replacementRefresh.status === 400,
          `${label} did not revoke the grant: its replacement still refreshed (${replacementRefresh.status})`,
        );
      }

      const ancestorReply = await refresh(ancestor.old.refresh_token);
      assert(
        ancestorReply.status === 400,
        `a token two rotations back answered ${ancestorReply.status}, expected 400`,
      );
      assert(
        ancestor.prior !== undefined && (await me(ancestor.prior)) === 401,
        "a token two rotations back did not revoke the grant",
      );

      const expiredReply = await refresh(expired.old.refresh_token);
      assert(
        expiredReply.status === 400 &&
          errorCodeOf(expiredReply) === "invalid_grant",
        `an expired token answered ${expiredReply.status}, expected 400 invalid_grant`,
      );
      assert(
        (await me(expired.replacement)) === 200,
        "an expired token revoked its grant; it should only be refused",
      );
    });

    await test("a stored row for a keyed provider without its key is treated as absent", async () => {
      assertNotNull(alice, "the sign-in tests did not run");
      // A keyless endpoint is stored with an empty key; its sealed row is
      // copied under a keyed provider, as an older build could have stored it.
      const keyless = await call(server, "PUT", "/api/dashboard/keys/litellm", {
        bearer: alice.tokens.access_token,
        body: { extra: { baseURL: logStore.origin } },
      });
      assert(
        keyless.status === 200,
        `storing a keyless endpoint answered ${keyless.status}`,
      );
      const port = server.port;
      await server.stop();
      const db = new PGlite(dbDir);
      try {
        const copied = await db.query<{ provider: string }>(
          `INSERT INTO user_keys (user_id, provider, ciphertext, iv, tag, last4, extra_json)
           SELECT user_id, 'openai', ciphertext, iv, tag, last4, $2
           FROM user_keys WHERE user_id = $1 AND provider = 'litellm'
           RETURNING provider`,
          [
            SUITE_PROFILES.alice.sub,
            JSON.stringify({ baseURL: logStore.origin }),
          ],
        );
        assert(
          copied.rows.length === 1,
          "precondition: a keyless row to copy under openai",
        );
      } finally {
        await db.close();
      }
      server = await startDashboardServer({
        issuer: standIn.issuer,
        spaDir,
        dbDir,
        port,
        env: baseEnv,
        args: ["--swagger"],
      });
      const budget = await call(server, "GET", "/api/dashboard/budget", {
        bearer: alice.tokens.access_token,
      });
      const ownKeyProviders = dataOf(budget).ownKeyProviders;
      assert(
        Array.isArray(ownKeyProviders) &&
          ownKeyProviders.includes("litellm") &&
          !ownKeyProviders.includes("openai"),
        "the budget lists a keyed provider with no key as bypassing it",
      );
      const catalog = await call(server, "GET", "/api/dashboard/catalog", {
        bearer: alice.tokens.access_token,
      });
      const providers = dataOf(catalog).providers;
      const openai = Array.isArray(providers)
        ? (providers as { id?: string; ownKey?: boolean }[]).find(
            (p) => p.id === "openai",
          )
        : undefined;
      assert(
        openai !== undefined && openai.ownKey === false,
        "the catalog offers a keyed provider with no key as the user's own",
      );
      const before = logStore.seen.length;
      const models = await call(
        server,
        "GET",
        "/api/dashboard/providers/openai/models",
        { bearer: alice.tokens.access_token },
      );
      assert(
        models.status === 200 && logStore.seen.length === before,
        `the models route answered ${models.status} and dialled the stored base URL ${logStore.seen.length - before} time(s), expected none`,
      );
    });

    await test("tokens survive a restart; a refresh re-checks the allowlist", async () => {
      assertNotNull(alice, "the sign-in tests did not run");
      assertNotNull(carol, "the sign-in tests did not run");
      await server.stop();
      server = await startDashboardServer({
        issuer: standIn.issuer,
        spaDir,
        dbDir,
        port: server.port,
        env: {
          ...baseEnv,
          NEUROLINK_DASHBOARD_ALLOWED_DOMAINS: "partner.example",
          NEUROLINK_DASHBOARD_ALLOWED_EMAILS: SUITE_PROFILES.carol.email,
        },
      });
      const carolStill = await call(server, "GET", "/api/auth/app/me", {
        bearer: carol.tokens.access_token,
      });
      assert(
        carolStill.status === 200,
        `carol's access token answered ${carolStill.status} after a restart`,
      );
      const carolRefresh = await refresh(carol.tokens.refresh_token);
      assert(
        carolRefresh.status === 200,
        `carol (still listed) could not refresh (${carolRefresh.status})`,
      );
      const aliceRefresh = await refresh(alice.tokens.refresh_token);
      assert(
        aliceRefresh.status === 403 &&
          errorCodeOf(aliceRefresh) === "access_denied",
        `a refresh for a person the allowlist dropped answered ${aliceRefresh.status}, expected 403 access_denied`,
      );
    });
  } finally {
    await server.stop();
    await standIn.close();
    await logStore.close();
    if (process.env.NEUROLINK_DASHBOARD_SUITE_VERBOSE === "1") {
      console.log(server.output());
    }
  }
});
