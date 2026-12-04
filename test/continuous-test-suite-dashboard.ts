#!/usr/bin/env tsx
/**
 * Continuous Test Suite: the NeuroLink dashboard server, end
 * to end.
 *
 * Drives the BUILT CLI, `node dist/cli/index.js serve --dashboard`, on a
 * loopback port, with a loopback OpenID Connect stand-in in this process
 * taking Google's place: discovery, a JWKS from a freshly generated RSA key,
 * an `/authorize` that redirects straight back with a code, and a `/token`
 * that checks the PKCE verifier and signs an ID token for the requested
 * identity. Nothing here reaches the network; every provider key is blanked
 * before anything loads (`credentialFreeEnv`).
 *
 * What is covered: the SPA at `/` and the `index.html` fallback for a client
 * route, the immutable cache header on `/_app/immutable/*`, a JSON 401 on the
 * API without a cookie, sign-in with an allowed Workspace domain, refusal of
 * another domain, admission of an allowlisted email on another domain, the
 * CSRF check on a cookie-authenticated POST, agents CRUD scoped to the user
 * who created them, own keys reported as `last4` only, the configured budget,
 * every MCP server change (stdio, a private or a public address, remove,
 * reconnect) refused for a non-operator, and logout.
 *
 * Assertion messages describe the mismatch and never quote a payload (the
 * `isExpectedProviderError` trap); the suite is `offline`, so a provider-shaped
 * message or a hang is a failure, never a skip.
 *
 * Run: pnpm run build && pnpm run test:dashboard
 */

import "./helpers/credentialFreeEnv.js";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import { createServer as createNetServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as jose from "jose";

import { assertDistFresh } from "./helpers/distFreshness.js";
import { assert, defineSuite, delay, tempDir } from "./helpers/harness.js";

assertDistFresh({ entrypoints: ["dist/index.js", "dist/cli/index.js"] });

// The repo's tracked .mcp-config.json names a server started through `npx`;
// the server under test must not wait on it.
process.env.NEUROLINK_SKIP_MCP = "true";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLIENT_ID = "dashboard-suite-client";
const CLIENT_SECRET = "dashboard-suite-secret";
const DAILY_BUDGET_USD = 3.5;
const SPA_MARKER = "<!-- neurolink-dashboard-spa-stand-in -->";
const SESSION_COOKIE = "nl_dash_session";
const OIDC_COOKIE = "nl_dash_oidc";
const START_TIMEOUT_MS = 90_000;

const { test, runSuite } = defineSuite("Dashboard server", {
  offline: true,
  perTestTimeoutMs: 60_000,
});

// ---------------------------------------------------------------------------
// Identities the stand-in can assert
// ---------------------------------------------------------------------------

type Profile = { sub: string; email: string; name: string; hd?: string };

const PROFILES: Record<string, Profile> = {
  alice: {
    sub: "sub-alice",
    email: "alice@example.com",
    name: "Alice Example",
    hd: "example.com",
  },
  bob: {
    sub: "sub-bob",
    email: "bob@example.com",
    name: "Bob Example",
    hd: "example.com",
  },
  outsider: {
    sub: "sub-outsider",
    email: "mallory@outsider.example",
    name: "Mallory",
    hd: "outsider.example",
  },
  // Admitted by email, not by domain.
  guest: { sub: "sub-guest", email: "guest@partner.example", name: "Guest" },
  // A personal Google account on a company address: verified email, no Workspace `hd`.
  personal: {
    sub: "sub-personal",
    email: "former@example.com",
    name: "Former",
  },
};

// ---------------------------------------------------------------------------
// Loopback OIDC stand-in
// ---------------------------------------------------------------------------

type PendingCode = {
  profile: Profile;
  nonce: string;
  codeChallenge: string;
  redirectUri: string;
};

type OidcStandIn = {
  issuer: string;
  tokenRequests: number;
  close: () => Promise<void>;
};

async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const probe = createNetServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port =
        address && typeof address === "object" ? address.port : undefined;
      probe.close(() => {
        if (port) {
          resolvePort(port);
        } else {
          reject(new Error("could not pick a free port"));
        }
      });
    });
  });
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function startOidcStandIn(): Promise<OidcStandIn> {
  const { publicKey, privateKey } = await jose.generateKeyPair("RS256", {
    extractable: true,
  });
  const publicJwk = await jose.exportJWK(publicKey);
  const kid = "stand-in-key-1";
  const pending = new Map<string, PendingCode>();
  const port = await freePort();
  const issuer = `http://127.0.0.1:${port}`;
  const standIn = { issuer, tokenRequests: 0 };

  const server: HttpServer = createHttpServer(async (req, res) => {
    const url = new URL(req.url ?? "/", issuer);
    try {
      if (url.pathname === "/.well-known/openid-configuration") {
        sendJson(res, 200, {
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
          response_types_supported: ["code"],
          id_token_signing_alg_values_supported: ["RS256"],
        });
        return;
      }
      if (url.pathname === "/jwks") {
        sendJson(res, 200, {
          keys: [{ ...publicJwk, kid, alg: "RS256", use: "sig" }],
        });
        return;
      }
      if (url.pathname === "/authorize") {
        const q = url.searchParams;
        const who = q.get("who") ?? "alice";
        const profile = PROFILES[who];
        const redirectUri = q.get("redirect_uri");
        const state = q.get("state");
        const nonce = q.get("nonce");
        const codeChallenge = q.get("code_challenge");
        if (
          !profile ||
          q.get("client_id") !== CLIENT_ID ||
          q.get("response_type") !== "code" ||
          q.get("code_challenge_method") !== "S256" ||
          !redirectUri ||
          !state ||
          !nonce ||
          !codeChallenge
        ) {
          sendJson(res, 400, { error: "invalid_request" });
          return;
        }
        const code = randomBytes(16).toString("hex");
        pending.set(code, { profile, nonce, codeChallenge, redirectUri });
        const back = new URL(redirectUri);
        back.searchParams.set("code", code);
        back.searchParams.set("state", state);
        res.writeHead(302, { location: back.toString() });
        res.end();
        return;
      }
      if (url.pathname === "/token" && req.method === "POST") {
        standIn.tokenRequests += 1;
        const form = new URLSearchParams(await readBody(req));
        const code = form.get("code") ?? "";
        const entry = pending.get(code);
        pending.delete(code);
        const verifier = form.get("code_verifier") ?? "";
        const challenge = createHash("sha256")
          .update(verifier)
          .digest("base64url");
        if (
          !entry ||
          form.get("grant_type") !== "authorization_code" ||
          form.get("client_id") !== CLIENT_ID ||
          form.get("client_secret") !== CLIENT_SECRET ||
          form.get("redirect_uri") !== entry.redirectUri ||
          challenge !== entry.codeChallenge
        ) {
          sendJson(res, 400, { error: "invalid_grant" });
          return;
        }
        const idToken = await new jose.SignJWT({
          email: entry.profile.email,
          email_verified: true,
          name: entry.profile.name,
          nonce: entry.nonce,
          ...(entry.profile.hd ? { hd: entry.profile.hd } : {}),
        })
          .setProtectedHeader({ alg: "RS256", kid })
          .setIssuer(issuer)
          .setAudience(CLIENT_ID)
          .setSubject(entry.profile.sub)
          .setIssuedAt()
          .setExpirationTime("5m")
          .sign(privateKey);
        sendJson(res, 200, {
          id_token: idToken,
          access_token: "stand-in-access-token",
          token_type: "Bearer",
          expires_in: 300,
        });
        return;
      }
      sendJson(res, 404, { error: "not_found" });
    } catch (error) {
      sendJson(res, 500, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolveListen());
  });

  return {
    issuer,
    get tokenRequests() {
      return standIn.tokenRequests;
    },
    close: () =>
      new Promise<void>((resolveClose) => {
        server.closeAllConnections();
        server.close(() => resolveClose());
      }),
  };
}

// ---------------------------------------------------------------------------
// The server under test: the built CLI
// ---------------------------------------------------------------------------

type ServerUnderTest = {
  origin: string;
  child: ChildProcess;
  output: () => string;
  stop: () => Promise<void>;
};

function writeSpaStandIn(dir: string): void {
  mkdirSync(join(dir, "_app", "immutable"), { recursive: true });
  writeFileSync(
    join(dir, "index.html"),
    `<!doctype html><html><head><title>NeuroLink</title></head><body>${SPA_MARKER}<div id="app"></div></body></html>\n`,
  );
  writeFileSync(
    join(dir, "_app", "immutable", "x.js"),
    "export const version = 'stand-in';\n",
  );
  writeFileSync(join(dir, "robots.txt"), "User-agent: *\nDisallow: /api/\n");
}

async function startServer(
  issuer: string,
  spaDir: string,
  dbDir: string,
): Promise<ServerUnderTest> {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NEUROLINK_TRUST_MCP_CONFIG: "0",
    NEUROLINK_SKIP_MCP: "true",
    FORCE_COLOR: "0",
    NEUROLINK_DASHBOARD_OIDC_ISSUER: issuer,
    NEUROLINK_DASHBOARD_GOOGLE_CLIENT_ID: CLIENT_ID,
    NEUROLINK_DASHBOARD_GOOGLE_CLIENT_SECRET: CLIENT_SECRET,
    NEUROLINK_DASHBOARD_PUBLIC_URL: origin,
    NEUROLINK_DASHBOARD_SECRET: randomBytes(48).toString("base64"),
    NEUROLINK_DASHBOARD_DB: dbDir,
    NEUROLINK_DASHBOARD_ALLOWED_DOMAINS: "example.com",
    NEUROLINK_DASHBOARD_ALLOWED_EMAILS: PROFILES.guest.email,
    NEUROLINK_DASHBOARD_OPERATORS: "",
    NEUROLINK_DASHBOARD_DAILY_BUDGET_USD: String(DAILY_BUDGET_USD),
  };
  const child = spawn(
    "node",
    [
      "dist/cli/index.js",
      "serve",
      "--dashboard",
      "--port",
      String(port),
      "--host",
      "127.0.0.1",
      "--dashboard-dir",
      spaDir,
      "--rate-limit",
      "1000",
    ],
    { cwd: REPO_ROOT, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  const collect = (chunk: Buffer) => {
    output += chunk.toString("utf8");
    if (output.length > 200_000) {
      output = output.slice(-100_000);
    }
  };
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);
  let exited: number | null | undefined;
  child.on("exit", (code) => {
    exited = code ?? -1;
  });

  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (exited !== undefined) {
      throw new Error(
        `the server exited with code ${exited} before it was ready; its last output lines follow\n${output.split("\n").slice(-30).join("\n")}`,
      );
    }
    try {
      const probe = await fetch(`${origin}/api/health`);
      if (probe.status === 200) {
        break;
      }
    } catch {
      // Not listening yet.
    }
    await delay(250);
  }
  if (Date.now() >= deadline) {
    child.kill("SIGKILL");
    throw new Error(
      `the server did not answer /api/health within the start budget; its last output lines follow\n${output.split("\n").slice(-30).join("\n")}`,
    );
  }

  return {
    origin,
    child,
    output: () => output,
    stop: () =>
      new Promise<void>((resolveStop) => {
        if (exited !== undefined) {
          resolveStop();
          return;
        }
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
        }, 10_000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolveStop();
        });
        child.kill("SIGTERM");
      }),
  };
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

type Reply = {
  status: number;
  headers: Headers;
  text: string;
  json: unknown;
  setCookies: string[];
};

type CallOptions = {
  cookie?: string;
  origin?: string;
  body?: unknown;
  headers?: Record<string, string>;
};

let server: ServerUnderTest;

async function call(
  method: string,
  path: string,
  options: CallOptions = {},
): Promise<Reply> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.cookie) {
    headers.cookie = options.cookie;
  }
  if (options.origin) {
    headers.origin = options.origin;
  }
  let body: string | undefined;
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  const response = await fetch(`${server.origin}${path}`, {
    method,
    headers,
    body,
    redirect: "manual",
  });
  const text = await response.text();
  let json: unknown;
  try {
    json = text.length > 0 ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return {
    status: response.status,
    headers: response.headers,
    text,
    json,
    setCookies: response.headers.getSetCookie(),
  };
}

/** `name=value` of the Set-Cookie for `name`, or `undefined`. */
function cookiePair(setCookies: string[], name: string): string | undefined {
  const line = setCookies.find((cookie) => cookie.startsWith(`${name}=`));
  return line ? line.split(";")[0] : undefined;
}

function cookieAttributes(setCookies: string[], name: string): string {
  return (
    setCookies.find((cookie) => cookie.startsWith(`${name}=`)) ?? ""
  ).toLowerCase();
}

function dataOf(reply: Reply): Record<string, unknown> {
  const envelope = reply.json as { data?: unknown } | undefined;
  const data = envelope?.data;
  return typeof data === "object" && data !== null
    ? (data as Record<string, unknown>)
    : {};
}

function listOf(reply: Reply): Record<string, unknown>[] {
  const envelope = reply.json as { data?: unknown } | undefined;
  return Array.isArray(envelope?.data)
    ? (envelope.data as Record<string, unknown>[])
    : [];
}

/** `items` of a `{ items, nextCursor }` page. */
function itemsOf(reply: Reply): Record<string, unknown>[] {
  const envelope = reply.json as { data?: { items?: unknown } } | undefined;
  return Array.isArray(envelope?.data?.items)
    ? (envelope.data.items as Record<string, unknown>[])
    : [];
}

function errorCodeOf(reply: Reply): string | undefined {
  const envelope = reply.json as { error?: { code?: unknown } } | undefined;
  const code = envelope?.error?.code;
  return typeof code === "string" ? code : undefined;
}

type LoginResult = {
  status: number;
  location: string;
  cookie?: string;
  setCookies: string[];
};

/** Run the whole redirect dance for `who` and return where it ended. */
async function login(who: string, returnTo?: string): Promise<LoginResult> {
  const startPath = returnTo
    ? `/api/auth/google?return_to=${encodeURIComponent(returnTo)}`
    : "/api/auth/google";
  const start = await call("GET", startPath);
  assert(
    start.status === 302,
    `GET /api/auth/google answered ${start.status}, expected a 302 to the identity provider`,
  );
  const oidcCookie = cookiePair(start.setCookies, OIDC_COOKIE);
  assert(
    oidcCookie !== undefined,
    "the sign-in start set no OIDC state cookie",
  );
  const authorize = new URL(start.headers.get("location") ?? "");
  authorize.searchParams.set("who", who);
  const idp = await fetch(authorize, { redirect: "manual" });
  assert(
    idp.status === 302,
    `the identity provider stand-in answered ${idp.status} to /authorize, expected 302`,
  );
  const callbackUrl = idp.headers.get("location") ?? "";
  assert(
    callbackUrl.startsWith(`${server.origin}/api/auth/google/callback?`),
    "the identity provider did not redirect to the dashboard's callback",
  );
  const callback = await fetch(callbackUrl, {
    redirect: "manual",
    headers: { cookie: oidcCookie ?? "" },
  });
  const setCookies = callback.headers.getSetCookie();
  return {
    status: callback.status,
    location: callback.headers.get("location") ?? "",
    cookie: cookiePair(setCookies, SESSION_COOKIE),
    setCookies,
  };
}

const AGENT_BODY = {
  name: "Release notes drafter",
  description: "Turns a changelog into release notes",
  systemPrompt: "You write concise release notes.",
  provider: "openai",
  model: "gpt-4o-mini",
  temperature: 0.2,
  tools: ["search_skills"],
  mcpServers: [],
  skills: [],
  collections: [],
  hitl: false,
};

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

await runSuite(async () => {
  const standIn = await startOidcStandIn();
  const spaDir = tempDir("neurolink-dashboard-spa-");
  const dbDir = join(tempDir("neurolink-dashboard-db-"), "pglite");
  writeSpaStandIn(spaDir);

  try {
    server = await startServer(standIn.issuer, spaDir, dbDir);
  } catch (error) {
    await standIn.close();
    throw error;
  }

  try {
    await test("GET / serves the SPA's index.html", async () => {
      const reply = await call("GET", "/");
      assert(
        reply.status === 200,
        `GET / answered ${reply.status}, expected 200`,
      );
      assert(
        (reply.headers.get("content-type") ?? "").includes("text/html"),
        "GET / did not answer with an HTML content type",
      );
      assert(
        reply.text.includes(SPA_MARKER),
        "GET / did not serve the SPA index",
      );
    });

    await test("a client-side route falls back to index.html with no-cache", async () => {
      const reply = await call("GET", "/agents/42");
      assert(
        reply.status === 200,
        `GET /agents/42 answered ${reply.status}, expected the SPA fallback (200)`,
      );
      assert(
        reply.text.includes(SPA_MARKER),
        "GET /agents/42 did not serve the SPA index",
      );
      assert(
        reply.headers.get("cache-control") === "no-cache",
        "the SPA fallback did not carry Cache-Control: no-cache",
      );
    });

    await test("immutable assets carry a year-long immutable cache header", async () => {
      const reply = await call("GET", "/_app/immutable/x.js");
      assert(
        reply.status === 200,
        `GET /_app/immutable/x.js answered ${reply.status}, expected 200`,
      );
      const cache = reply.headers.get("cache-control") ?? "";
      assert(
        cache.includes("immutable") && cache.includes("max-age=31536000"),
        "the immutable asset did not carry the immutable cache header",
      );
      assert(
        (reply.headers.get("content-type") ?? "").includes("javascript"),
        "the immutable asset was not served as JavaScript",
      );
    });

    await test("a missing file with an extension is a 404, not the SPA", async () => {
      const reply = await call("GET", "/missing.png");
      assert(
        reply.status === 404,
        `GET /missing.png answered ${reply.status}, expected 404`,
      );
      assert(
        !reply.text.includes(SPA_MARKER),
        "a missing asset was answered with the SPA index",
      );
    });

    await test("the health probe stays public and JSON", async () => {
      const reply = await call("GET", "/api/health");
      assert(reply.status === 200, `GET /api/health answered ${reply.status}`);
      assert(
        (reply.headers.get("content-type") ?? "").includes("application/json"),
        "the health probe did not answer JSON",
      );
    });

    await test("the API without a cookie is a JSON 401 DASHBOARD_UNAUTHENTICATED", async () => {
      const reply = await call("GET", "/api/dashboard/catalog");
      assert(
        reply.status === 401,
        `GET /api/dashboard/catalog without a cookie answered ${reply.status}, expected 401`,
      );
      assert(
        (reply.headers.get("content-type") ?? "").includes("application/json"),
        "the 401 was not JSON",
      );
      assert(
        errorCodeOf(reply) === "DASHBOARD_UNAUTHENTICATED",
        "the 401 did not carry the DASHBOARD_UNAUTHENTICATED code",
      );
      const me = await call("GET", "/api/auth/me");
      assert(
        me.status === 401 && errorCodeOf(me) === "DASHBOARD_UNAUTHENTICATED",
        `GET /api/auth/me without a cookie answered ${me.status}, expected a 401 with the dashboard code`,
      );
    });

    let aliceCookie = "";
    await test("sign-in with hd=example.com sets the session cookie and /me returns the user", async () => {
      const result = await login("alice");
      assert(
        result.status === 302,
        `the callback answered ${result.status}, expected a 302 to the app`,
      );
      assert(result.location === "/", "the callback did not redirect to /");
      assert(result.cookie !== undefined, "the callback set no session cookie");
      const attributes = cookieAttributes(result.setCookies, SESSION_COOKIE);
      assert(
        attributes.includes("httponly") && attributes.includes("samesite=lax"),
        "the session cookie is missing HttpOnly or SameSite=Lax",
      );
      assert(
        !attributes.includes("secure"),
        "the session cookie carried Secure on a plain-http loopback origin, so a browser would drop it",
      );
      assert(
        cookieAttributes(result.setCookies, OIDC_COOKIE).includes("max-age=0"),
        "the callback did not clear the OIDC state cookie",
      );
      aliceCookie = result.cookie ?? "";

      const me = await call("GET", "/api/auth/me", { cookie: aliceCookie });
      assert(
        me.status === 200,
        `GET /api/auth/me answered ${me.status}, expected 200`,
      );
      const data = dataOf(me);
      const user = (data.user ?? {}) as Record<string, unknown>;
      const budget = (data.budget ?? {}) as Record<string, unknown>;
      const info = (data.server ?? {}) as Record<string, unknown>;
      assert(
        user.email === PROFILES.alice.email,
        "the session user is not the one who signed in",
      );
      assert(
        user.id === PROFILES.alice.sub,
        "the session user id is not the ID token's sub",
      );
      assert(
        user.name === PROFILES.alice.name,
        "the session user name is not the ID token's name",
      );
      assert(
        user.operator === false,
        "a user outside NEUROLINK_DASHBOARD_OPERATORS was reported as an operator",
      );
      assert(
        budget.dailyLimitUsd === DAILY_BUDGET_USD,
        "the budget limit in /me is not the configured one",
      );
      assert(
        typeof info.version === "string" && info.version.length > 0,
        "/me carries no server version",
      );
      assert(
        info.ownKeysEnabled === true,
        "/me does not report own keys as enabled",
      );
      assert(
        info.stdioMcpAllowed === false,
        "/me reports stdio MCP as allowed for a non-operator",
      );
      assert(
        standIn.tokenRequests >= 1,
        "the server never redeemed the code at the token endpoint",
      );
    });

    await test("return_to is honoured for a same-origin path and ignored otherwise", async () => {
      const same = await login("alice", "/agents/7?tab=runs");
      assert(
        same.status === 302 && same.location === "/agents/7?tab=runs",
        "a same-origin return_to was not used as the post-login location",
      );
      const foreign = await login("alice", "https://evil.example/phish");
      assert(
        foreign.status === 302 && foreign.location === "/",
        "an absolute return_to was not replaced by /",
      );
      for (const sneaky of [
        "/\t/evil.example",
        "/\n/evil.example",
        "/\\evil.example",
        "/\\\\evil.example",
        "//evil.example",
      ]) {
        const result = await login("alice", sneaky);
        assert(
          result.status === 302 && result.location === "/",
          "a return_to that a browser reads as another host was not replaced by /",
        );
      }
    });

    await test("sign-in with hd=outsider.example is refused as not allowlisted", async () => {
      const result = await login("outsider");
      assert(
        result.status === 302,
        `the callback answered ${result.status} for a refused domain, expected 302`,
      );
      assert(
        result.location === "/login?error=not_allowlisted",
        "a refused domain was not sent to /login?error=not_allowlisted",
      );
      assert(
        result.cookie === undefined,
        "a refused sign-in still set a session cookie",
      );
    });

    await test("a example.com address without the Workspace hd claim is refused", async () => {
      const result = await login("personal");
      assert(
        result.status === 302 &&
          result.location === "/login?error=not_allowlisted" &&
          result.cookie === undefined,
        "a personal account on a company address was admitted by domain",
      );
    });

    await test("an allowlisted email on another domain is admitted", async () => {
      const result = await login("guest");
      assert(
        result.status === 302 && result.location === "/",
        "the allowlisted email was not admitted to /",
      );
      assert(
        result.cookie !== undefined,
        "the allowlisted email got no session cookie",
      );
      const me = await call("GET", "/api/auth/me", { cookie: result.cookie });
      assert(
        me.status === 200,
        `GET /api/auth/me for the guest answered ${me.status}`,
      );
      const user = (dataOf(me).user ?? {}) as Record<string, unknown>;
      assert(
        user.email === PROFILES.guest.email,
        "the guest's session is not the guest",
      );
    });

    await test("a cookie-authenticated POST from a foreign or missing Origin is a 403 DASHBOARD_CSRF", async () => {
      const foreign = await call("POST", "/api/dashboard/agents", {
        cookie: aliceCookie,
        origin: "http://evil.example",
        body: AGENT_BODY,
      });
      assert(
        foreign.status === 403 && errorCodeOf(foreign) === "DASHBOARD_CSRF",
        `a foreign-Origin POST answered ${foreign.status}, expected 403 DASHBOARD_CSRF`,
      );
      const none = await call("POST", "/api/dashboard/agents", {
        cookie: aliceCookie,
        body: AGENT_BODY,
      });
      assert(
        none.status === 403 && errorCodeOf(none) === "DASHBOARD_CSRF",
        `a POST with no Origin answered ${none.status}, expected 403 DASHBOARD_CSRF`,
      );
      const agents = await call("GET", "/api/dashboard/agents", {
        cookie: aliceCookie,
      });
      assert(
        agents.status === 200 && itemsOf(agents).length === 0,
        "a refused POST still created an agent",
      );
    });

    await test("agents CRUD is scoped to the signed-in user", async () => {
      const sameOrigin = { cookie: aliceCookie, origin: server.origin };
      const invalid = await call("POST", "/api/dashboard/agents", {
        ...sameOrigin,
        body: { name: "", provider: "" },
      });
      assert(
        invalid.status === 400 &&
          errorCodeOf(invalid) === "DASHBOARD_VALIDATION",
        `an invalid agent body answered ${invalid.status}, expected 400 DASHBOARD_VALIDATION`,
      );

      const created = await call("POST", "/api/dashboard/agents", {
        ...sameOrigin,
        body: AGENT_BODY,
      });
      assert(
        created.status === 200,
        `creating an agent answered ${created.status}`,
      );
      const agent = dataOf(created);
      const id = typeof agent.id === "string" ? agent.id : "";
      assert(id.length > 0, "the created agent has no id");
      assert(
        agent.userId === PROFILES.alice.sub,
        "the created agent is not owned by its creator",
      );
      assert(
        agent.name === AGENT_BODY.name,
        "the created agent did not keep its name",
      );
      assert(
        Array.isArray(agent.tools) && agent.tools.length === 1,
        "the created agent did not keep its tools list",
      );

      const mine = await call("GET", `/api/dashboard/agents/${id}`, {
        cookie: aliceCookie,
      });
      assert(
        mine.status === 200,
        `the owner reading the agent answered ${mine.status}`,
      );

      const bob = await login("bob");
      assert(bob.cookie !== undefined, "the second user got no session cookie");
      const theirs = await call("GET", `/api/dashboard/agents/${id}`, {
        cookie: bob.cookie,
      });
      assert(
        theirs.status === 404 && errorCodeOf(theirs) === "DASHBOARD_NOT_FOUND",
        `another user reading the agent answered ${theirs.status}, expected 404 DASHBOARD_NOT_FOUND`,
      );
      const bobList = await call("GET", "/api/dashboard/agents", {
        cookie: bob.cookie,
      });
      assert(
        bobList.status === 200 && itemsOf(bobList).length === 0,
        "another user's agent list contains the owner's agent",
      );
      const theirUpdate = await call("PUT", `/api/dashboard/agents/${id}`, {
        cookie: bob.cookie,
        origin: server.origin,
        body: { ...AGENT_BODY, name: "Hijacked" },
      });
      assert(
        theirUpdate.status === 404,
        `another user updating the agent answered ${theirUpdate.status}, expected 404`,
      );

      const updated = await call("PUT", `/api/dashboard/agents/${id}`, {
        ...sameOrigin,
        body: { ...AGENT_BODY, name: "Release notes drafter v2", hitl: true },
      });
      assert(
        updated.status === 200,
        `updating the agent answered ${updated.status}`,
      );
      assert(
        dataOf(updated).name === "Release notes drafter v2" &&
          dataOf(updated).hitl === true,
        "the update did not change the agent",
      );
      const list = await call("GET", "/api/dashboard/agents", {
        cookie: aliceCookie,
      });
      assert(
        itemsOf(list).some((entry) => entry.id === id),
        "the owner's agent list does not contain the agent",
      );

      const removed = await call(
        "DELETE",
        `/api/dashboard/agents/${id}`,
        sameOrigin,
      );
      assert(
        removed.status === 200,
        `deleting the agent answered ${removed.status}`,
      );
      const gone = await call("GET", `/api/dashboard/agents/${id}`, {
        cookie: aliceCookie,
      });
      assert(
        gone.status === 404,
        `the deleted agent still answered ${gone.status}`,
      );
    });

    await test("own keys are stored and reported as last4 only", async () => {
      const sameOrigin = { cookie: aliceCookie, origin: server.origin };
      const secret = "sk-suite-" + randomBytes(12).toString("hex") + "7731";
      const unknown = await call("PUT", "/api/dashboard/keys/not-a-provider", {
        ...sameOrigin,
        body: { apiKey: secret },
      });
      assert(
        unknown.status === 400 &&
          errorCodeOf(unknown) === "DASHBOARD_VALIDATION",
        `storing a key for an unknown provider answered ${unknown.status}, expected 400`,
      );

      const put = await call("PUT", "/api/dashboard/keys/openai", {
        ...sameOrigin,
        body: { apiKey: secret },
      });
      assert(put.status === 200, `storing a key answered ${put.status}`);
      assert(
        dataOf(put).provider === "openai",
        "the stored key is not filed under its provider",
      );
      assert(dataOf(put).last4 === "7731", "the stored key's last4 is wrong");
      assert(!put.text.includes(secret), "the PUT response echoed the key");
      assert(
        !("apiKey" in dataOf(put)),
        "the PUT response carries an apiKey field",
      );

      const list = await call("GET", "/api/dashboard/keys", {
        cookie: aliceCookie,
      });
      assert(list.status === 200, `listing keys answered ${list.status}`);
      const keys = listOf(list);
      assert(
        keys.length === 1,
        `the key list has ${keys.length} entries, expected 1`,
      );
      assert(
        keys[0].last4 === "7731" && typeof keys[0].createdAt === "string",
        "the listed key lacks last4 or createdAt",
      );
      assert(!list.text.includes(secret), "the key list echoed the key");

      const me = await call("GET", "/api/auth/me", { cookie: aliceCookie });
      const budget = (dataOf(me).budget ?? {}) as Record<string, unknown>;
      assert(
        Array.isArray(budget.ownKeyProviders) &&
          budget.ownKeyProviders.includes("openai"),
        "the budget does not list the provider with an own key",
      );

      const bob = await login("bob");
      const bobKeys = await call("GET", "/api/dashboard/keys", {
        cookie: bob.cookie,
      });
      assert(
        listOf(bobKeys).length === 0,
        "another user can see the owner's keys",
      );

      const removed = await call(
        "DELETE",
        "/api/dashboard/keys/openai",
        sameOrigin,
      );
      assert(
        removed.status === 200,
        `deleting the key answered ${removed.status}`,
      );
      const after = await call("GET", "/api/dashboard/keys", {
        cookie: aliceCookie,
      });
      assert(listOf(after).length === 0, "the deleted key is still listed");
      const again = await call(
        "DELETE",
        "/api/dashboard/keys/openai",
        sameOrigin,
      );
      assert(
        again.status === 404,
        `deleting a missing key answered ${again.status}, expected 404`,
      );
    });

    await test("the budget reports the configured daily limit", async () => {
      const reply = await call("GET", "/api/dashboard/budget", {
        cookie: aliceCookie,
      });
      assert(
        reply.status === 200,
        `GET /api/dashboard/budget answered ${reply.status}`,
      );
      const budget = dataOf(reply);
      assert(
        budget.dailyLimitUsd === DAILY_BUDGET_USD,
        "the daily limit is not the configured one",
      );
      assert(budget.spentUsd === 0, "a fresh user has spend recorded");
      assert(
        budget.remainingUsd === DAILY_BUDGET_USD,
        "the remaining budget is not the whole limit",
      );
      const resetsAt =
        typeof budget.resetsAt === "string" ? Date.parse(budget.resetsAt) : NaN;
      assert(
        Number.isFinite(resetsAt) && resetsAt > Date.now(),
        "resetsAt is not a future timestamp",
      );
      assert(
        Array.isArray(budget.ownKeyProviders),
        "ownKeyProviders is not an array",
      );
    });

    await test("the usage summary covers the requested days", async () => {
      const reply = await call("GET", "/api/dashboard/usage?days=3", {
        cookie: aliceCookie,
      });
      assert(
        reply.status === 200,
        `GET /api/dashboard/usage answered ${reply.status}`,
      );
      const usage = dataOf(reply);
      assert(
        Array.isArray(usage.byDay) && usage.byDay.length === 3,
        "the usage summary does not have one row per requested day",
      );
      const totals = (usage.totals ?? {}) as Record<string, unknown>;
      assert(
        totals.requests === 0 && totals.costUsd === 0,
        "a fresh user has usage totals",
      );
      assert(
        typeof usage.from === "string" &&
          typeof usage.to === "string" &&
          usage.from <= usage.to,
        "the usage window is not ordered",
      );
      const bad = await call("GET", "/api/dashboard/usage?days=0", {
        cookie: aliceCookie,
      });
      assert(
        bad.status === 400 && errorCodeOf(bad) === "DASHBOARD_VALIDATION",
        `days=0 answered ${bad.status}, expected 400 DASHBOARD_VALIDATION`,
      );
    });

    await test("the catalog answers a signed-in user", async () => {
      const reply = await call("GET", "/api/dashboard/catalog", {
        cookie: aliceCookie,
      });
      assert(
        reply.status === 200,
        `GET /api/dashboard/catalog answered ${reply.status}`,
      );
      const catalog = dataOf(reply);
      assert(
        Array.isArray(catalog.providers) && catalog.providers.length > 0,
        "the catalog lists no providers",
      );
      assert(
        Array.isArray(catalog.decisionProviders) &&
          catalog.decisionProviders.length > 0,
        "the catalog lists no decision providers",
      );
      assert(
        Array.isArray(catalog.sttProviders),
        "the catalog lists no STT providers",
      );
      const providers = catalog.providers as Record<string, unknown>[];
      // Key-less local engines (Ollama and friends) count as configured by
      // default; the keyed providers must not, since every key is blanked.
      for (const id of ["openai", "anthropic", "google-ai"]) {
        const entry = providers.find((p) => p.id === id);
        assert(entry !== undefined, `the catalog has no entry for ${id}`);
        assert(
          entry?.configured === false && entry?.health === "unconfigured",
          `${id} is reported configured although every key is blanked`,
        );
      }
      assert(
        providers.every(
          (p) =>
            p.ownKey === false &&
            Array.isArray(p.kinds) &&
            Array.isArray(p.models),
        ),
        "a catalog entry lacks kinds or models, or claims an own key nobody stored",
      );
    });

    await test("a non-operator cannot register a stdio MCP server", async () => {
      const body = {
        name: "suite-stdio",
        transport: "stdio",
        command: "node",
        args: ["-e", "1"],
      };
      const anonymous = await call("POST", "/api/mcp/servers", { body });
      assert(
        anonymous.status === 401,
        `an anonymous MCP registration answered ${anonymous.status}, expected 401`,
      );
      const refused = await call("POST", "/api/mcp/servers", {
        cookie: aliceCookie,
        origin: server.origin,
        body,
      });
      assert(
        refused.status === 403 &&
          errorCodeOf(refused) === "DASHBOARD_FORBIDDEN",
        `a non-operator's stdio registration answered ${refused.status}, expected 403 DASHBOARD_FORBIDDEN`,
      );
      const servers = await call("GET", "/api/mcp/servers", {
        cookie: aliceCookie,
      });
      const registered = (dataOf(servers).servers ?? []) as Record<
        string,
        unknown
      >[];
      assert(
        !registered.some((entry) => entry.name === body.name),
        "the refused stdio server was registered anyway",
      );
    });

    await test("a non-operator cannot add, reconnect or remove an MCP server, on any address", async () => {
      const targets = [
        // Loopback, and a public address (TEST-NET-3, so nothing is dialled).
        { name: "suite-loopback", url: "http://127.0.0.1:9/mcp" },
        { name: "suite-public", url: "https://203.0.113.10/mcp" },
      ];
      for (const target of targets) {
        const reply = await call("POST", "/api/mcp/servers", {
          cookie: aliceCookie,
          origin: server.origin,
          body: { ...target, transport: "http" },
        });
        assert(
          reply.status === 403 && errorCodeOf(reply) === "DASHBOARD_FORBIDDEN",
          `a non-operator's ${target.name} registration answered ${reply.status}, expected 403 DASHBOARD_FORBIDDEN`,
        );
      }
      const removed = await call("DELETE", "/api/mcp/servers/suite-public", {
        cookie: aliceCookie,
        origin: server.origin,
      });
      const reconnected = await call(
        "POST",
        "/api/mcp/servers/suite-public/reconnect",
        { cookie: aliceCookie, origin: server.origin },
      );
      assert(
        removed.status === 403 && reconnected.status === 403,
        `a non-operator's remove and reconnect answered ${removed.status} and ${reconnected.status}, expected 403`,
      );
      const servers = await call("GET", "/api/mcp/servers", {
        cookie: aliceCookie,
      });
      const registered = (dataOf(servers).servers ?? []) as Record<
        string,
        unknown
      >[];
      assert(
        !registered.some((entry) =>
          targets.some((target) => target.name === entry.name),
        ),
        "a refused MCP server was registered anyway",
      );
    });

    await test("a non-operator cannot run a tool directly, by any execute route", async () => {
      const listed = await call("GET", "/api/tools", { cookie: aliceCookie });
      assert(
        listed.status === 200,
        `a non-operator's tool list answered ${listed.status}, expected 200`,
      );
      const attempts = [
        await call("POST", "/api/tools/execute", {
          cookie: aliceCookie,
          origin: server.origin,
          body: { name: "getCurrentTime", arguments: {} },
        }),
        await call("POST", "/api/tools/getCurrentTime/execute", {
          cookie: aliceCookie,
          origin: server.origin,
          body: {},
        }),
        await call(
          "POST",
          "/api/mcp/servers/suite-public/tools/anything/execute",
          { cookie: aliceCookie, origin: server.origin, body: {} },
        ),
      ];
      for (const reply of attempts) {
        assert(
          reply.status === 403 && errorCodeOf(reply) === "DASHBOARD_FORBIDDEN",
          `a non-operator's tool run answered ${reply.status}, expected 403 DASHBOARD_FORBIDDEN`,
        );
      }
    });

    await test("a tampered session cookie is refused", async () => {
      const [name, value] = aliceCookie.split("=");
      const flipped = value.slice(0, -2) + (value.endsWith("AA") ? "BB" : "AA");
      const reply = await call("GET", "/api/auth/me", {
        cookie: `${name}=${flipped}`,
      });
      assert(
        reply.status === 401,
        `a cookie with a broken signature answered ${reply.status}, expected 401`,
      );
    });

    await test("logout clears the cookie and invalidates the session", async () => {
      const noOrigin = await call("POST", "/api/auth/logout", {
        cookie: aliceCookie,
      });
      assert(
        noOrigin.status === 403 && errorCodeOf(noOrigin) === "DASHBOARD_CSRF",
        `a logout with no Origin answered ${noOrigin.status}, expected 403 DASHBOARD_CSRF`,
      );
      const reply = await call("POST", "/api/auth/logout", {
        cookie: aliceCookie,
        origin: server.origin,
      });
      assert(
        reply.status === 200,
        `POST /api/auth/logout answered ${reply.status}`,
      );
      assert(
        cookieAttributes(reply.setCookies, SESSION_COOKIE).includes(
          "max-age=0",
        ),
        "logout did not clear the session cookie",
      );
      const me = await call("GET", "/api/auth/me", { cookie: aliceCookie });
      assert(
        me.status === 401,
        `the old cookie still answered ${me.status} after logout, expected 401`,
      );
    });
  } finally {
    await server.stop();
    await standIn.close();
    if (process.env.NEUROLINK_DASHBOARD_SUITE_VERBOSE === "1") {
      console.log(server.output());
    }
  }
});
