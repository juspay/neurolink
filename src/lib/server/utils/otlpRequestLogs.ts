/**
 * The server's own access log as OTLP log records: one record per HTTP
 * request (method, path without the query, status, duration, request id),
 * exported to `OTEL_EXPORTER_OTLP_ENDPOINT` + `/v1/logs` with
 * `OTEL_EXPORTER_OTLP_HEADERS` (read by the exporter) under
 * `OTEL_SERVICE_NAME` (default `neurolink-server`). Traces already go to the
 * same endpoint through NeuroLink's tracer provider; this adds the logs. Off
 * when the endpoint is unset. Never a body, a header or a query string.
 */

import type { ServerRequestLogEmitter } from "../../types/index.js";
import { logger } from "../../utils/logger.js";
import { stripQuery } from "./pathMatch.js";

const SERVICE_DEFAULT = "neurolink-server";
const MAX_PENDING = 10_000;

/**
 * Listen to an adapter's `request` / `response` events and log each request.
 * Returns a function that flushes and shuts the exporter down.
 */
export async function attachOtlpRequestLogs(
  emitter: ServerRequestLogEmitter,
  env: NodeJS.ProcessEnv = process.env,
): Promise<(() => Promise<void>) | undefined> {
  const endpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim().replace(/\/+$/, "");
  if (!endpoint) {
    return undefined;
  }
  try {
    const [
      { LoggerProvider, BatchLogRecordProcessor },
      { OTLPLogExporter },
      { resourceFromAttributes },
      { SeverityNumber },
    ] = await Promise.all([
      import("@opentelemetry/sdk-logs"),
      import("@opentelemetry/exporter-logs-otlp-http"),
      import("@opentelemetry/resources"),
      import("@opentelemetry/api-logs"),
    ]);
    const serviceName = env.OTEL_SERVICE_NAME?.trim() || SERVICE_DEFAULT;
    const provider = new LoggerProvider({
      resource: resourceFromAttributes({ "service.name": serviceName }),
      processors: [
        new BatchLogRecordProcessor(
          new OTLPLogExporter({ url: `${endpoint}/v1/logs` }),
          {
            scheduledDelayMillis: 2000,
            maxExportBatchSize: 256,
          },
        ),
      ],
    });
    const otelLogger = provider.getLogger("neurolink.server.http");
    const pending = new Map<
      string,
      { method: string; path: string; userId?: string; userEmail?: string }
    >();
    emitter.on("request", (event) => {
      if (pending.size >= MAX_PENDING) {
        pending.clear();
      }
      pending.set(event.requestId, {
        method: event.method,
        path: stripQuery(event.path),
        ...(event.userId ? { userId: event.userId } : {}),
        ...(event.userEmail ? { userEmail: event.userEmail } : {}),
      });
    });
    emitter.on("response", (event) => {
      const started = pending.get(event.requestId);
      pending.delete(event.requestId);
      if (!started) {
        return;
      }
      const severity =
        event.statusCode >= 500
          ? SeverityNumber.ERROR
          : event.statusCode >= 400
            ? SeverityNumber.WARN
            : SeverityNumber.INFO;
      otelLogger.emit({
        severityNumber: severity,
        severityText:
          severity === SeverityNumber.ERROR
            ? "ERROR"
            : severity === SeverityNumber.WARN
              ? "WARN"
              : "INFO",
        body: `${started.method} ${started.path} ${event.statusCode}`,
        attributes: {
          "http.request.method": started.method,
          "url.path": started.path,
          "http.response.status_code": event.statusCode,
          "http.server.duration_ms": event.duration,
          "neurolink.request_id": event.requestId,
          ...(started.userId ? { "enduser.id": started.userId } : {}),
          ...(started.userEmail ? { "enduser.email": started.userEmail } : {}),
        },
      });
    });
    logger.debug("[serve] request logs export to OTLP", { endpoint });
    return async () => {
      await provider.forceFlush().catch(() => undefined);
      await provider.shutdown().catch(() => undefined);
    };
  } catch (error) {
    logger.warn("[serve] could not start the OTLP request log", {
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}
