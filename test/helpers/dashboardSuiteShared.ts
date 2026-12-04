/**
 * Shared setup for the dashboard app-sign-in, admin and telemetry suites: a
 * loopback OpenID Connect stand-in in Google's place, the BUILT CLI
 * (`node dist/cli/index.js serve --dashboard`) on a loopback port, small HTTP
 * helpers, the browser half of the Google sign-in, and the native-app half of
 * app sign-in (RFC 8252 loopback redirect + PKCE S256) with a real loopback
 * listener catching the code. Nothing here reaches the network.
 */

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

import { assert, assertNotNull, delay } from "./harness.js";

export const REPO_ROOT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);
export const OIDC_CLIENT_ID = "dashboard-apps-suite-client";
const OIDC_CLIENT_SECRET = "dashboard-apps-suite-secret";
export const SESSION_COOKIE = "nl_dash_session";
const OIDC_COOKIE = "nl_dash_oidc";
const START_TIMEOUT_MS = 90_000;

export type SuiteProfile = {
  sub: string;
  email: string;
  name: string;
  hd?: string;
};

export const SUITE_PROFILES: Record<string, SuiteProfile> = {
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
  carol: {
    sub: "sub-carol",
    email: "carol@example.com",
    name: "Carol Example",
    hd: "example.com",
  },
  dave: {
    sub: "sub-dave",
    email: "dave@example.com",
    name: "Dave Example",
    hd: "example.com",
  },
  erin: {
    sub: "sub-erin",
    email: "erin@example.com",
    name: "Erin Example",
    hd: "example.com",
  },
  outsider: {
    sub: "sub-outsider",
    email: "mallory@outsider.example",
    name: "Mallory",
    hd: "outsider.example",
  },
};

export async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const probe = createNetServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port =
        address && typeof address === "object" ? address.port : undefined;
      probe.close(() =>
        port ? resolvePort(port) : reject(new Error("no free port")),
      );
    });
  });
}

export function readRequestBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolveBody(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export type OidcStandIn = { issuer: string; close: () => Promise<void> };

/** Discovery, JWKS, an `/authorize` that redirects straight back, and a `/token` that checks PKCE. */
export async function startOidcStandIn(): Promise<OidcStandIn> {
  const { publicKey, privateKey } = await jose.generateKeyPair("RS256", {
    extractable: true,
  });
  const publicJwk = await jose.exportJWK(publicKey);
  const kid = "apps-suite-key";
  const pending = new Map<
    string,
    {
      profile: SuiteProfile;
      nonce: string;
      challenge: string;
      redirectUri: string;
    }
  >();
  const port = await freePort();
  const issuer = `http://127.0.0.1:${port}`;
  const server: HttpServer = createHttpServer(async (req, res) => {
    const url = new URL(req.url ?? "/", issuer);
    if (url.pathname === "/.well-known/openid-configuration") {
      sendJson(res, 200, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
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
      const profile = SUITE_PROFILES[q.get("who") ?? "alice"];
      const redirectUri = q.get("redirect_uri") ?? "";
      if (!profile || q.get("client_id") !== OIDC_CLIENT_ID || !redirectUri) {
        sendJson(res, 400, { error: "invalid_request" });
        return;
      }
      const code = randomBytes(16).toString("hex");
      pending.set(code, {
        profile,
        nonce: q.get("nonce") ?? "",
        challenge: q.get("code_challenge") ?? "",
        redirectUri,
      });
      const back = new URL(redirectUri);
      back.searchParams.set("code", code);
      back.searchParams.set("state", q.get("state") ?? "");
      res.writeHead(302, { location: back.toString() });
      res.end();
      return;
    }
    if (url.pathname === "/token" && req.method === "POST") {
      const form = new URLSearchParams(
        (await readRequestBody(req)).toString("utf8"),
      );
      const entry = pending.get(form.get("code") ?? "");
      pending.delete(form.get("code") ?? "");
      const challenge = createHash("sha256")
        .update(form.get("code_verifier") ?? "")
        .digest("base64url");
      if (
        !entry ||
        form.get("client_secret") !== OIDC_CLIENT_SECRET ||
        form.get("redirect_uri") !== entry.redirectUri ||
        challenge !== entry.challenge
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
        .setAudience(OIDC_CLIENT_ID)
        .setSubject(entry.profile.sub)
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(privateKey);
      sendJson(res, 200, {
        id_token: idToken,
        token_type: "Bearer",
        expires_in: 300,
      });
      return;
    }
    sendJson(res, 404, { error: "not_found" });
  });
  await new Promise<void>((done, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => done());
  });
  return {
    issuer,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

export type DashboardServer = {
  origin: string;
  port: number;
  output: () => string;
  /** The process's exit code once it has exited on its own, else `undefined`. */
  exitCode: () => number | undefined;
  /** Resolves with the exit code when the process exits (or `undefined` after `ms`). */
  waitForExit: (ms: number) => Promise<number | undefined>;
  stop: () => Promise<void>;
};

export function writeSpaStandIn(dir: string): void {
  mkdirSync(join(dir, "_app", "immutable"), { recursive: true });
  writeFileSync(
    join(dir, "index.html"),
    "<!doctype html><title>NeuroLink</title><div id=app></div>\n",
  );
}

/**
 * The built CLI with the dashboard on. `env` is merged over a base that names
 * the stand-in issuer, a fresh secret (unless given), the DB directory and
 * the allowlist `example.com`.
 */
export async function startDashboardServer(options: {
  issuer: string;
  spaDir: string;
  dbDir: string;
  env?: NodeJS.ProcessEnv;
  args?: string[];
  port?: number;
}): Promise<DashboardServer> {
  const port = options.port ?? (await freePort());
  const origin = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NEUROLINK_TRUST_MCP_CONFIG: "0",
    NEUROLINK_SKIP_MCP: "true",
    FORCE_COLOR: "0",
    NEUROLINK_DASHBOARD_OIDC_ISSUER: options.issuer,
    NEUROLINK_DASHBOARD_GOOGLE_CLIENT_ID: OIDC_CLIENT_ID,
    NEUROLINK_DASHBOARD_GOOGLE_CLIENT_SECRET: OIDC_CLIENT_SECRET,
    NEUROLINK_DASHBOARD_PUBLIC_URL: origin,
    NEUROLINK_DASHBOARD_SECRET: randomBytes(48).toString("base64"),
    NEUROLINK_DASHBOARD_DB: options.dbDir,
    NEUROLINK_DASHBOARD_ALLOWED_DOMAINS: "example.com",
    NEUROLINK_DASHBOARD_ALLOWED_EMAILS: "",
    NEUROLINK_DASHBOARD_OPERATORS: "",
    NEUROLINK_DASHBOARD_DAILY_BUDGET_USD: "",
    NEUROLINK_TELEMETRY_OTLP_ENDPOINT: "",
    NEUROLINK_TELEMETRY_OTLP_HEADERS: "",
    NEUROLINK_STT_EVAL_ENABLED: "",
    NEUROLINK_STT_EVAL_DIR: "",
    NEUROLINK_STT_EVAL_LANGFUSE_PUBLIC_KEY: "",
    NEUROLINK_STT_EVAL_LANGFUSE_SECRET_KEY: "",
    NEUROLINK_SERVER_API_KEY: "",
    OTEL_EXPORTER_OTLP_ENDPOINT: "",
    ...options.env,
  };
  const child: ChildProcess = spawn(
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
      options.spaDir,
      // yargs turns a repeated flag into an array, which reads as "off".
      ...((options.args ?? []).includes("--rate-limit")
        ? []
        : ["--rate-limit", "1000"]),
      ...(options.args ?? []),
    ],
    { cwd: REPO_ROOT, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  const collect = (chunk: Buffer) => {
    output = (output + chunk.toString("utf8")).slice(-200_000);
  };
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);
  let exited: number | undefined;
  child.on("exit", (code) => {
    exited = code ?? -1;
  });
  const deadline = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    if (exited !== undefined) {
      throw new Error(
        `the server exited with code ${exited} before it was ready; its last output lines follow\n${output.split("\n").slice(-30).join("\n")}`,
      );
    }
    if (Date.now() > deadline) {
      child.kill("SIGKILL");
      throw new Error(
        "the server did not answer /api/health within the start budget",
      );
    }
    try {
      if ((await fetch(`${origin}/api/health`)).status === 200) {
        break;
      }
    } catch {
      // Not listening yet.
    }
    await delay(250);
  }
  return {
    origin,
    port,
    output: () => output,
    exitCode: () => exited,
    waitForExit: (ms: number) =>
      new Promise<number | undefined>((done) => {
        if (exited !== undefined) {
          done(exited);
          return;
        }
        const timer = setTimeout(() => done(undefined), ms);
        child.once("exit", (code) => {
          clearTimeout(timer);
          done(code ?? -1);
        });
      }),
    stop: () =>
      new Promise<void>((done) => {
        if (exited !== undefined) {
          done();
          return;
        }
        const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
        child.once("exit", () => {
          clearTimeout(timer);
          done();
        });
        child.kill("SIGTERM");
      }),
  };
}

export type Reply = {
  status: number;
  headers: Headers;
  text: string;
  json: unknown;
  setCookies: string[];
};

export type CallOptions = {
  cookie?: string;
  origin?: string;
  bearer?: string;
  body?: unknown;
  form?: Record<string, string>;
  raw?: { body: Uint8Array; contentType: string; encoding?: string };
  headers?: Record<string, string>;
};

export async function call(
  server: Pick<DashboardServer, "origin">,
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
  if (options.bearer) {
    headers.authorization = `Bearer ${options.bearer}`;
  }
  let body: BodyInit | undefined;
  if (options.raw) {
    headers["content-type"] = options.raw.contentType;
    if (options.raw.encoding) {
      headers["content-encoding"] = options.raw.encoding;
    }
    body = Buffer.from(options.raw.body);
  } else if (options.form) {
    headers["content-type"] = "application/x-www-form-urlencoded";
    body = new URLSearchParams(options.form).toString();
  } else if (options.body !== undefined) {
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

export function cookiePair(
  setCookies: string[],
  name: string,
): string | undefined {
  const line = setCookies.find((cookie) => cookie.startsWith(`${name}=`));
  return line ? line.split(";")[0] : undefined;
}

/** `data` of the `{ data, metadata }` envelope, or the body itself when it has none. */
export function dataOf(reply: Reply): Record<string, unknown> {
  const body = reply.json as { data?: unknown } | undefined;
  const data = body && "data" in body ? body.data : body;
  return typeof data === "object" && data !== null
    ? (data as Record<string, unknown>)
    : {};
}

export function listOf(reply: Reply): Record<string, unknown>[] {
  const body = reply.json as { data?: unknown } | undefined;
  const data = body && "data" in body ? body.data : body;
  return Array.isArray(data) ? (data as Record<string, unknown>[]) : [];
}

/** `items` of a `{ items, nextCursor }` page (inside the `{ data }` envelope or not). */
export function itemsOf(reply: Reply): Record<string, unknown>[] {
  const items = dataOf(reply).items;
  return Array.isArray(items) ? (items as Record<string, unknown>[]) : [];
}

export function errorCodeOf(reply: Reply): string | undefined {
  const body = reply.json as { error?: unknown } | undefined;
  const error = body?.error;
  if (typeof error === "string") {
    return error;
  }
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === "string" ? code : undefined;
}

/**
 * The browser half of Google sign-in for `who`, starting at `startPath`
 * (`/api/auth/google?return_to=…`). Returns the session cookie and where the
 * callback sent the browser.
 */
export async function browserSignIn(
  server: DashboardServer,
  who: string,
  startPath = "/api/auth/google",
): Promise<{ cookie?: string; location: string; status: number }> {
  const start = await call(server, "GET", startPath);
  assert(
    start.status === 302,
    `the sign-in start answered ${start.status}, expected 302`,
  );
  const oidcCookie = cookiePair(start.setCookies, OIDC_COOKIE);
  assert(oidcCookie !== undefined, "the sign-in start set no state cookie");
  const authorize = new URL(start.headers.get("location") ?? "");
  authorize.searchParams.set("who", who);
  const idp = await fetch(authorize, { redirect: "manual" });
  assert(
    idp.status === 302,
    `the identity provider stand-in answered ${idp.status}`,
  );
  const callback = await fetch(idp.headers.get("location") ?? "", {
    redirect: "manual",
    headers: { cookie: oidcCookie ?? "" },
  });
  return {
    status: callback.status,
    location: callback.headers.get("location") ?? "",
    cookie: cookiePair(callback.headers.getSetCookie(), SESSION_COOKIE),
  };
}

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString("base64url");
  return {
    verifier,
    challenge: createHash("sha256").update(verifier).digest("base64url"),
  };
}

export type LoopbackCatcher = {
  redirectUri: string;
  /** The query of the last request the listener received. */
  received: () => URLSearchParams | undefined;
  close: () => Promise<void>;
};

/** What a native app runs: a listener on 127.0.0.1, random port, that receives the redirect. */
export async function startLoopbackCatcher(
  path = "/oauth/callback",
): Promise<LoopbackCatcher> {
  let last: URLSearchParams | undefined;
  const server = createHttpServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === path) {
      last = url.searchParams;
    }
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("You can close this window.");
  });
  const port = await new Promise<number>((done, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      done(address && typeof address === "object" ? address.port : 0);
    });
  });
  return {
    redirectUri: `http://127.0.0.1:${port}${path}`,
    received: () => last,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

export type AppTokens = {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
  refresh_expires_in: number;
  user: { id: string; email: string; name: string };
};

/**
 * The whole app sign-in for `who`: authorize (→ Google sign-in → back), the
 * consent page, Allow, the loopback redirect with the code, the code
 * exchange. Returns the tokens and the browser's session cookie.
 */
export async function appSignIn(
  server: DashboardServer,
  who: string,
  options: { clientId?: string; deviceName?: string } = {},
): Promise<{ tokens: AppTokens; cookie: string }> {
  const catcher = await startLoopbackCatcher();
  try {
    const { verifier, challenge } = pkcePair();
    const state = randomBytes(12).toString("hex");
    const query = new URLSearchParams({
      client_id: options.clientId ?? "vaani",
      redirect_uri: catcher.redirectUri,
      response_type: "code",
      code_challenge: challenge,
      code_challenge_method: "S256",
      state,
      ...(options.deviceName ? { device_name: options.deviceName } : {}),
    });
    const authorizePath = `/api/auth/app/authorize?${query.toString()}`;
    const first = await call(server, "GET", authorizePath);
    assert(
      first.status === 302,
      `authorize without a session answered ${first.status}, expected a 302 to sign-in`,
    );
    const toSignIn = first.headers.get("location") ?? "";
    assert(
      toSignIn.startsWith("/api/auth/google?return_to="),
      "authorize without a session did not send the browser to Google sign-in",
    );
    const signedIn = await browserSignIn(server, who, toSignIn);
    const sessionCookie = signedIn.cookie;
    assertNotNull(sessionCookie, "the Google sign-in set no session cookie");
    assert(
      signedIn.location === authorizePath,
      "the sign-in did not return the browser to the authorize request",
    );
    const consent = await call(server, "GET", authorizePath, {
      cookie: sessionCookie,
    });
    const consentPage = consent.headers.get("location") ?? "";
    assert(
      consent.status === 302 && consentPage.startsWith("/authorize?"),
      `the signed-in authorize answered ${consent.status}, expected a redirect to the dashboard's /authorize page`,
    );
    const consentToken = await consentTokenFor(server, sessionCookie, query);
    const form: Record<string, string> = {
      decision: "allow",
      consent_token: consentToken,
    };
    for (const [key, value] of query.entries()) {
      form[key] = value;
    }
    const allowed = await call(server, "POST", "/api/auth/app/authorize", {
      cookie: sessionCookie,
      origin: server.origin,
      form,
    });
    assert(
      allowed.status === 302,
      `Allow answered ${allowed.status}, expected a 302 to the loopback URI`,
    );
    const location = allowed.headers.get("location") ?? "";
    assert(
      location.startsWith(catcher.redirectUri),
      "Allow did not redirect to the app's loopback URI",
    );
    const delivered = await fetch(location);
    assert(
      delivered.status === 200,
      "the loopback listener did not receive the redirect",
    );
    const received = catcher.received();
    assert(
      received?.get("state") === state,
      "the redirect did not carry the app's state back",
    );
    const code = received?.get("code") ?? "";
    assert(code.length > 0, "the redirect carried no code");
    const exchanged = await call(server, "POST", "/api/auth/app/token", {
      form: {
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        redirect_uri: catcher.redirectUri,
        client_id: options.clientId ?? "vaani",
      },
    });
    assert(
      exchanged.status === 200,
      `the code exchange answered ${exchanged.status}, expected 200`,
    );
    return {
      tokens: exchanged.json as AppTokens,
      cookie: signedIn.cookie ?? "",
    };
  } finally {
    await catcher.close();
  }
}

/** A code for `who` that has not been exchanged yet, with what the exchange needs. */
/**
 * What the dashboard's consent page loads: the request re-checked and the one-time token the
 * decision POST must carry. Asserts the page would name the app and the signed-in person.
 */
export async function consentTokenFor(
  server: DashboardServer,
  cookie: string,
  query: URLSearchParams,
): Promise<string> {
  const details = await call(
    server,
    "GET",
    `/api/auth/app/authorize/details?${query.toString()}`,
    { cookie },
  );
  const data = dataOf(details);
  const client = data.client as { name?: unknown } | undefined;
  const user = data.user as { email?: unknown } | undefined;
  assert(
    details.status === 200 &&
      typeof data.consentToken === "string" &&
      typeof client?.name === "string" &&
      typeof user?.email === "string",
    `the consent details answered ${details.status}, expected the app, the person and a consent token`,
  );
  return data.consentToken as string;
}

export async function appCode(
  server: DashboardServer,
  cookie: string,
  redirectUri: string,
  clientId = "vaani",
): Promise<{ code: string; verifier: string }> {
  const { verifier, challenge } = pkcePair();
  const form: Record<string, string> = {
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "s",
    decision: "allow",
  };
  form.consent_token = await consentTokenFor(
    server,
    cookie,
    new URLSearchParams(Object.entries(form).filter(([k]) => k !== "decision")),
  );
  const allowed = await call(server, "POST", "/api/auth/app/authorize", {
    cookie,
    origin: server.origin,
    form,
  });
  assert(
    allowed.status === 302,
    `Allow answered ${allowed.status}, expected 302`,
  );
  const code =
    new URL(allowed.headers.get("location") ?? "").searchParams.get("code") ??
    "";
  assert(code.length > 0, "Allow redirected without a code");
  return { code, verifier };
}
