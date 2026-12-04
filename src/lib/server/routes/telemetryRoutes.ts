/**
 * OTLP/HTTP ingestion for apps:
 *
 *   POST /opentelemetry/v1/logs
 *   POST /opentelemetry/v1/traces
 *   POST /opentelemetry/v1/metrics
 *
 * `application/json` or `application/x-protobuf`, optionally
 * `Content-Encoding: gzip`, at most 5 MiB. The server's authentication
 * middleware guards `/opentelemetry` like the API, so a caller arrives with a
 * session, an app token or the server key; the route stamps that identity
 * onto every resource (`enduser.id`, `enduser.email`) and forwards the export
 * to `NEUROLINK_TELEMETRY_OTLP_ENDPOINT`. Logs carry `stream-name:
 * <service.name>` (OpenObserve's stream selector), `apps` when unnamed.
 *
 * - no target configured → 404 `TELEMETRY_DISABLED`
 * - target unreachable or refusing → 502 `TELEMETRY_UPSTREAM`, fixed message
 * - its own per-caller limit (`NEUROLINK_TELEMETRY_RATE_LIMIT` per 15 min,
 *   default 1200), excluded from the server-wide limiter by the CLI.
 */

import type {
  RouteGroup,
  ServerContext,
  ServerOtlpSignal,
  ServerTelemetryRouteOptions,
} from "../../types/index.js";
import {
  forwardOtlp,
  OTLP_DEFAULT_MAX_BODY_BYTES,
  stampOtlpPayload,
  TELEMETRY_ENV,
  telemetryForwardConfigFromEnv,
  telemetryStreamName,
} from "../utils/otlpIngest.js";
import { RawBodyTooLargeError } from "../utils/rawBody.js";
import {
  positiveIntFromEnv,
  rateLimitedResponse,
  rateLimitHeaders,
  rateLimitKeyOf,
  ServerUserRateLimiter,
} from "../utils/userRateLimit.js";

export const TELEMETRY_PATH_PREFIX = "/opentelemetry";
const WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_MAX_REQUESTS = 1200;

function telemetryError(
  ctx: ServerContext,
  status: number,
  code: string,
  message: string,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(
    JSON.stringify({
      error: { code, message },
      metadata: {
        requestId: ctx.requestId,
        timestamp: new Date().toISOString(),
      },
    }),
    {
      status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        ...extraHeaders,
      },
    },
  );
}

/** Where `GET /opentelemetry` sends a browser: the operator-only OpenObserve UI. */
const TELEMETRY_UI_PATH = "/openobserve/web/";

export function createTelemetryRoutes(
  options: ServerTelemetryRouteOptions = {},
): RouteGroup {
  const forward =
    options.forward === undefined
      ? telemetryForwardConfigFromEnv()
      : options.forward;
  const maxBytes = options.maxBodyBytes ?? OTLP_DEFAULT_MAX_BODY_BYTES;
  const limiter = new ServerUserRateLimiter(
    options.rateLimit ?? {
      maxRequests: positiveIntFromEnv(
        TELEMETRY_ENV.rateLimit,
        DEFAULT_MAX_REQUESTS,
      ),
      windowMs: WINDOW_MS,
    },
  );

  const handle =
    (signal: ServerOtlpSignal) =>
    async (ctx: ServerContext): Promise<Response> => {
      if (!forward) {
        return telemetryError(
          ctx,
          404,
          "TELEMETRY_DISABLED",
          "Telemetry ingestion is not configured on this server.",
        );
      }
      const decision = limiter.take(rateLimitKeyOf(ctx));
      if (!decision.allowed) {
        return rateLimitedResponse(ctx, decision);
      }
      const limitHeaders = rateLimitHeaders(decision);
      const user = ctx.user;
      if (!user || typeof user.id !== "string" || user.id.length === 0) {
        return telemetryError(
          ctx,
          401,
          "UNAUTHENTICATED",
          "Telemetry needs a signed-in app, a dashboard session or the server key.",
          limitHeaders,
        );
      }
      if (ctx.body instanceof RawBodyTooLargeError) {
        return telemetryError(
          ctx,
          413,
          "PAYLOAD_TOO_LARGE",
          `An export may be at most ${maxBytes} bytes.`,
          limitHeaders,
        );
      }
      const declaredLength = Number(ctx.headers["content-length"] ?? 0);
      if (declaredLength > maxBytes) {
        return telemetryError(
          ctx,
          413,
          "PAYLOAD_TOO_LARGE",
          `An export may be at most ${maxBytes} bytes.`,
          limitHeaders,
        );
      }
      const stamped = stampOtlpPayload({
        signal,
        body: ctx.body,
        contentType: ctx.headers["content-type"] ?? "",
        contentEncoding: ctx.headers["content-encoding"],
        identity: {
          id: user.id,
          ...(user.shared !== true && user.email ? { email: user.email } : {}),
        },
        maxBytes,
      });
      if (stamped === "too_large") {
        return telemetryError(
          ctx,
          413,
          "PAYLOAD_TOO_LARGE",
          `An export may be at most ${maxBytes} bytes.`,
          limitHeaders,
        );
      }
      if (stamped === "unsupported_media_type") {
        return telemetryError(
          ctx,
          415,
          "UNSUPPORTED_MEDIA_TYPE",
          "Send OTLP as application/json or application/x-protobuf, optionally gzip-compressed.",
          limitHeaders,
        );
      }
      if (stamped === "bad_payload") {
        return telemetryError(
          ctx,
          400,
          "INVALID_OTLP",
          `The body is not an OTLP ${signal} export.`,
          limitHeaders,
        );
      }
      const ok = await forwardOtlp(
        forward,
        signal,
        {
          body: stamped.body,
          contentType: stamped.contentType,
          ...(signal === "logs"
            ? { streamName: telemetryStreamName(stamped.serviceName) }
            : {}),
        },
        options.fetch,
      );
      if (!ok) {
        return telemetryError(
          ctx,
          502,
          "TELEMETRY_UPSTREAM",
          "The telemetry store did not accept the export; try again later.",
          limitHeaders,
        );
      }
      return stamped.contentType === "application/json"
        ? new Response("{}", {
            status: 200,
            headers: { "content-type": "application/json", ...limitHeaders },
          })
        : new Response(new Uint8Array(0), {
            status: 200,
            headers: {
              "content-type": "application/x-protobuf",
              ...limitHeaders,
            },
          });
    };

  const signals: ServerOtlpSignal[] = ["logs", "traces", "metrics"];
  // A person opening the ingestion address in a browser lands on the logs UI instead of a 404.
  const toLogsUi = async (): Promise<Response> =>
    new Response(null, {
      status: 302,
      headers: { location: TELEMETRY_UI_PATH, "cache-control": "no-store" },
    });
  return {
    prefix: "",
    routes: [
      ...signals.map((signal) => ({
        method: "POST" as const,
        path: `${TELEMETRY_PATH_PREFIX}/v1/${signal}`,
        handler: handle(signal),
        description: `OTLP/HTTP ${signal} export (JSON or protobuf, gzip accepted, ≤5 MiB), stamped with the caller's enduser.id and forwarded to the telemetry store`,
        tags: ["telemetry"],
      })),
      {
        method: "GET" as const,
        path: TELEMETRY_PATH_PREFIX,
        handler: toLogsUi,
        description: "Redirects a browser to the logs UI (/openobserve/web/)",
        tags: ["telemetry"],
      },
    ],
  };
}
