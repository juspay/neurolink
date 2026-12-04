/**
 * Dashboard configuration, read from the environment once at start.
 *
 * `resolveDashboardConfig()` never throws: it returns the best configuration
 * the environment allows together with every problem it found, and the CLI
 * prints the problems and refuses to start when there are any. Relaxations
 * are deliberate and loopback-only: a missing Google client is tolerated on
 * a loopback host started with `--allow-unauthenticated` (the dev-login
 * route then stands in), and a missing public URL defaults to the loopback
 * address. The secret is never relaxed, because the keys users store are
 * encrypted with it.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  DashboardAppClient,
  DashboardConfig,
  DashboardConfigError,
  DashboardConfigOverrides,
  DashboardConfigResolution,
} from "../../types/index.js";
import { isLoopbackAddress } from "../utils/clientAddress.js";

export const DASHBOARD_ENV = {
  enabled: "NEUROLINK_DASHBOARD",
  googleClientId: "NEUROLINK_DASHBOARD_GOOGLE_CLIENT_ID",
  googleClientSecret: "NEUROLINK_DASHBOARD_GOOGLE_CLIENT_SECRET",
  publicUrl: "NEUROLINK_DASHBOARD_PUBLIC_URL",
  allowedDomains: "NEUROLINK_DASHBOARD_ALLOWED_DOMAINS",
  allowedEmails: "NEUROLINK_DASHBOARD_ALLOWED_EMAILS",
  operators: "NEUROLINK_DASHBOARD_OPERATORS",
  secret: "NEUROLINK_DASHBOARD_SECRET",
  dailyBudgetUsd: "NEUROLINK_DASHBOARD_DAILY_BUDGET_USD",
  dbDir: "NEUROLINK_DASHBOARD_DB",
  staticDir: "NEUROLINK_DASHBOARD_STATIC_DIR",
  oidcIssuer: "NEUROLINK_DASHBOARD_OIDC_ISSUER",
  sessionTtlSeconds: "NEUROLINK_DASHBOARD_SESSION_TTL_SECONDS",
  appClients: "NEUROLINK_DASHBOARD_APP_CLIENTS",
  redisUrl: "REDIS_URL",
  monitorTokenSha256: "NEUROLINK_DASHBOARD_MONITOR_TOKEN_SHA256",
} as const;

/** The app clients every dashboard knows; more come from `NEUROLINK_DASHBOARD_APP_CLIENTS`. */
export const DASHBOARD_BUILTIN_APP_CLIENTS: readonly DashboardAppClient[] = [
  { id: "vaani", name: "Vaani" },
];
const APP_CLIENT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const DASHBOARD_DEFAULT_OIDC_ISSUER = "https://accounts.google.com";
export const DASHBOARD_DEFAULT_SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
/** `NEUROLINK_DASHBOARD_SECRET` must decode to at least this many bytes. */
export const DASHBOARD_MIN_SECRET_BYTES = 32;

/** Whether `value` reads as "on": `1`, `true`, `yes` or `on`, case-insensitive. */
export function dashboardFlagOn(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return (
    normalized === "1" ||
    normalized === "true" ||
    normalized === "yes" ||
    normalized === "on"
  );
}

/** A comma-separated list, trimmed, lower-cased, empties dropped. */
function csv(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0);
}

/**
 * The directory holding the package's `package.json`, found by walking up
 * from this module. Works from `src/` (tsx) and from both `dist/` layouts.
 * `null` when nothing above looks like the package.
 */
export function dashboardPackageRoot(): string | null {
  let current = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 12; depth += 1) {
    if (existsSync(join(current, "package.json"))) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return null;
}

let cachedPackageVersion: string | undefined;

/** The package's own version, from the `package.json` `dashboardPackageRoot()` finds; `"unknown"` otherwise. */
export function dashboardPackageVersion(): string {
  if (cachedPackageVersion !== undefined) {
    return cachedPackageVersion;
  }
  let version = "unknown";
  const root = dashboardPackageRoot();
  if (root) {
    try {
      const parsed: unknown = JSON.parse(
        readFileSync(join(root, "package.json"), "utf8"),
      );
      const candidate = (parsed as { version?: unknown } | null)?.version;
      if (typeof candidate === "string" && candidate.length > 0) {
        version = candidate;
      }
    } catch {
      // An unreadable package.json leaves the version unknown.
    }
  }
  cachedPackageVersion = version;
  return version;
}

/** The bundled SPA: `<package root>/dist/dashboard`, or a cwd-relative guess when the root is unknown. */
export function defaultDashboardStaticDir(): string {
  const root = dashboardPackageRoot();
  return root
    ? join(root, "dist", "dashboard")
    : resolve(process.cwd(), "dist", "dashboard");
}

/** `~/.neurolink/dashboard`. */
export function defaultDashboardDbDir(): string {
  return join(homedir(), ".neurolink", "dashboard");
}

/** The secret's length in UTF-8 bytes; what the ≥32-byte rule measures. */
export function dashboardSecretBytes(secret: string): number {
  return Buffer.byteLength(secret.trim(), "utf8");
}

function parseUrl(text: string): URL | null {
  try {
    const url = new URL(text);
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/**
 * Read the dashboard configuration. `overrides` carries what the CLI knows
 * and the environment does not: the `--dashboard` flag, `--dashboard-dir`,
 * the bind host and port, and `--allow-unauthenticated`.
 */
export function resolveDashboardConfig(
  env: NodeJS.ProcessEnv = process.env,
  overrides: DashboardConfigOverrides = {},
): DashboardConfigResolution {
  const enabled =
    overrides.enabled === true || dashboardFlagOn(env[DASHBOARD_ENV.enabled]);
  if (!enabled) {
    return { enabled: false, config: null, errors: [], warnings: [] };
  }

  const errors: DashboardConfigError[] = [];
  const warnings: string[] = [];
  const host = overrides.host ?? "127.0.0.1";
  const loopback = isLoopbackAddress(host);
  const read = (name: string): string | undefined => {
    const value = env[name]?.trim();
    return value && value.length > 0 ? value : undefined;
  };

  const clientId = read(DASHBOARD_ENV.googleClientId) ?? "";
  const clientSecret = read(DASHBOARD_ENV.googleClientSecret) ?? "";
  const googleConfigured = clientId.length > 0 && clientSecret.length > 0;
  const devLoginEnabled =
    !googleConfigured && loopback && overrides.allowUnauthenticated === true;
  if (!googleConfigured && !devLoginEnabled) {
    const missing: string[] = [];
    if (!clientId) {
      missing.push(DASHBOARD_ENV.googleClientId);
    }
    if (!clientSecret) {
      missing.push(DASHBOARD_ENV.googleClientSecret);
    }
    for (const variable of missing) {
      errors.push({
        variable,
        message: loopback
          ? `${variable} is not set. Create a Google OAuth client (Web application) and set it, or pass --allow-unauthenticated on this loopback host to develop with GET /api/auth/dev-login instead.`
          : `${variable} is not set. The dashboard signs people in with Google; create an OAuth client (Web application) whose redirect URI is <public URL>/api/auth/google/callback.`,
      });
    }
  }
  if (devLoginEnabled) {
    warnings.push(
      `No Google client is configured; GET /api/auth/dev-login?email=<address> mints a session on this loopback host because --allow-unauthenticated was passed. Never run this way on a reachable host.`,
    );
  }

  let publicUrl = read(DASHBOARD_ENV.publicUrl);
  if (!publicUrl) {
    if (loopback) {
      const displayHost = host.includes(":") ? `[${host}]` : host;
      publicUrl = `http://${displayHost}:${overrides.port ?? 3000}`;
    } else {
      errors.push({
        variable: DASHBOARD_ENV.publicUrl,
        message: `${DASHBOARD_ENV.publicUrl} is not set. It is the origin browsers reach the dashboard at (for the OAuth redirect URI, cookies and the CSRF check), e.g. https://dashboard.example.com.`,
      });
    }
  }
  const parsedPublicUrl = publicUrl ? parseUrl(publicUrl) : null;
  if (publicUrl && !parsedPublicUrl) {
    errors.push({
      variable: DASHBOARD_ENV.publicUrl,
      message: `${DASHBOARD_ENV.publicUrl} must be an http(s) URL.`,
    });
  }
  if (parsedPublicUrl && parsedPublicUrl.protocol === "http:" && !loopback) {
    warnings.push(
      `${DASHBOARD_ENV.publicUrl} is plain http on a non-loopback host: the session cookie is sent without the Secure flag. Put the dashboard behind TLS before exposing it.`,
    );
  }
  const normalizedPublicUrl = parsedPublicUrl
    ? parsedPublicUrl.origin
    : (publicUrl ?? "");

  const secret = read(DASHBOARD_ENV.secret) ?? "";
  if (!secret) {
    errors.push({
      variable: DASHBOARD_ENV.secret,
      message: `${DASHBOARD_ENV.secret} is not set. It signs session cookies and encrypts the provider keys users store; generate one with: openssl rand -base64 48`,
    });
  } else if (dashboardSecretBytes(secret) < DASHBOARD_MIN_SECRET_BYTES) {
    errors.push({
      variable: DASHBOARD_ENV.secret,
      message: `${DASHBOARD_ENV.secret} must be at least ${DASHBOARD_MIN_SECRET_BYTES} bytes; generate one with: openssl rand -base64 48`,
    });
  }

  // Unset means no server-wide limit: usage is still recorded, nothing is refused.
  const budgetText = read(DASHBOARD_ENV.dailyBudgetUsd);
  let dailyBudgetUsd: number | null = null;
  if (budgetText !== undefined) {
    const parsed = Number(budgetText);
    if (!Number.isFinite(parsed) || parsed < 0) {
      errors.push({
        variable: DASHBOARD_ENV.dailyBudgetUsd,
        message: `${DASHBOARD_ENV.dailyBudgetUsd} must be a non-negative number of US dollars per user per UTC day.`,
      });
    } else {
      dailyBudgetUsd = parsed;
    }
  }

  const ttlText = read(DASHBOARD_ENV.sessionTtlSeconds);
  let sessionTtlSeconds = DASHBOARD_DEFAULT_SESSION_TTL_SECONDS;
  if (ttlText !== undefined) {
    const parsed = Number(ttlText);
    if (!Number.isInteger(parsed) || parsed < 60) {
      errors.push({
        variable: DASHBOARD_ENV.sessionTtlSeconds,
        message: `${DASHBOARD_ENV.sessionTtlSeconds} must be a whole number of seconds, at least 60.`,
      });
    } else {
      sessionTtlSeconds = parsed;
    }
  }

  const issuer =
    read(DASHBOARD_ENV.oidcIssuer) ?? DASHBOARD_DEFAULT_OIDC_ISSUER;
  if (!parseUrl(issuer)) {
    errors.push({
      variable: DASHBOARD_ENV.oidcIssuer,
      message: `${DASHBOARD_ENV.oidcIssuer} must be an http(s) URL (default ${DASHBOARD_DEFAULT_OIDC_ISSUER}).`,
    });
  }

  const allowedDomainsText = read(DASHBOARD_ENV.allowedDomains);
  const allowedDomains = csv(allowedDomainsText);
  const allowedEmails = csv(read(DASHBOARD_ENV.allowedEmails));
  if (allowedDomains.length === 0 && allowedEmails.length === 0) {
    errors.push({
      variable: DASHBOARD_ENV.allowedDomains,
      message: `${DASHBOARD_ENV.allowedDomains} and ${DASHBOARD_ENV.allowedEmails} are both empty, so nobody could sign in. List at least one Workspace domain or one email.`,
    });
  }
  const operators = csv(read(DASHBOARD_ENV.operators));

  const appClients: DashboardAppClient[] = [...DASHBOARD_BUILTIN_APP_CLIENTS];
  for (const entry of (read(DASHBOARD_ENV.appClients) ?? "").split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) {
      continue;
    }
    const colon = trimmed.indexOf(":");
    const id = (colon >= 0 ? trimmed.slice(0, colon) : trimmed)
      .trim()
      .toLowerCase();
    const name = (colon >= 0 ? trimmed.slice(colon + 1) : "").trim() || id;
    if (!APP_CLIENT_ID_PATTERN.test(id)) {
      errors.push({
        variable: DASHBOARD_ENV.appClients,
        message: `${DASHBOARD_ENV.appClients} lists "${id.slice(0, 64)}", which is not a client id: use lower-case letters, digits, ".", "_" or "-" (optionally "id:Display Name").`,
      });
      continue;
    }
    if (!appClients.some((client) => client.id === id)) {
      appClients.push({ id, name: name.slice(0, 64) });
    }
  }

  const staticDirText =
    overrides.staticDir?.trim() || read(DASHBOARD_ENV.staticDir);
  const staticDir = staticDirText
    ? isAbsolute(staticDirText)
      ? staticDirText
      : resolve(process.cwd(), staticDirText)
    : defaultDashboardStaticDir();
  if (!existsSync(staticDir)) {
    warnings.push(
      `The dashboard SPA directory ${staticDir} does not exist; the API is served but GET / answers 404. Build the dashboard (pnpm run build:dashboard) or pass --dashboard-dir.`,
    );
  }

  const dbDirText = read(DASHBOARD_ENV.dbDir);
  const dbDir = dbDirText
    ? isAbsolute(dbDirText)
      ? dbDirText
      : resolve(process.cwd(), dbDirText)
    : defaultDashboardDbDir();

  const redisUrl = read(DASHBOARD_ENV.redisUrl);

  // The monitor's credential is kept only as its SHA-256 (64 hex digits).
  const monitorText = read(DASHBOARD_ENV.monitorTokenSha256)?.toLowerCase();
  let monitorTokenSha256: string | undefined;
  if (monitorText) {
    if (/^[0-9a-f]{64}$/.test(monitorText)) {
      monitorTokenSha256 = monitorText;
    } else {
      errors.push({
        variable: DASHBOARD_ENV.monitorTokenSha256,
        message: `${DASHBOARD_ENV.monitorTokenSha256} must be the SHA-256 of the monitor's token, as 64 hex digits (printf %s "$TOKEN" | sha256sum).`,
      });
    }
  }

  const config: DashboardConfig = {
    enabled: true,
    staticDir,
    publicUrl: normalizedPublicUrl,
    google: { clientId, clientSecret, issuer },
    allowedDomains,
    allowedEmails,
    operators,
    secret,
    dailyBudgetUsd,
    appClients,
    dbDir,
    sessionTtlSeconds,
    secureCookies: parsedPublicUrl?.protocol === "https:",
    devLoginEnabled,
    ...(redisUrl ? { redisUrl } : {}),
    ...(monitorTokenSha256 ? { monitorTokenSha256 } : {}),
  };

  return { enabled: true, config, errors, warnings };
}
