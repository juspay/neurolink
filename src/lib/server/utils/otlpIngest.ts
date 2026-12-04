/**
 * OTLP/HTTP ingestion for apps: decode a logs, traces or metrics export
 * (JSON or protobuf, optionally gzip), stamp the caller's identity onto
 * every resource as `enduser.id` / `enduser.email` (dropping any `enduser.*`
 * the client sent, anywhere in the payload), re-encode it and forward it to
 * the operator's OTLP/HTTP target. The client's `service.name` and
 * `service.version` are kept as sent.
 *
 * Protobuf goes through the generated OTLP root that
 * `@opentelemetry/otlp-transformer` ships (protobufjs static code), loaded on
 * first use; nothing new is installed for it.
 */

import { createRequire } from "node:module";
import { gunzipSync, inflateSync } from "node:zlib";
import type {
  DashboardSttEventClient,
  DashboardSttEventOwner,
  DashboardSttEventRecord,
  ServerOtlpProtoMessage,
  ServerOtlpProtoRoot,
  ServerOtlpProtoType,
  ServerOtlpSignal,
  ServerOtlpStampFailure,
  ServerOtlpStampResult,
  ServerTelemetryForwardConfig,
  ServerTelemetryIdentity,
} from "../../types/index.js";
import { logger } from "../../utils/logger.js";

export const TELEMETRY_ENV = {
  endpoint: "NEUROLINK_TELEMETRY_OTLP_ENDPOINT",
  headers: "NEUROLINK_TELEMETRY_OTLP_HEADERS",
  rateLimit: "NEUROLINK_TELEMETRY_RATE_LIMIT",
} as const;

export const OTLP_DEFAULT_MAX_BODY_BYTES = 5 * 1024 * 1024;
const FORWARD_TIMEOUT_MS = 10_000;
const MAX_WALK_DEPTH = 32;
const ENDUSER_PREFIX = "enduser.";

/** The resource-level array each signal's export request carries. */
const RESOURCE_KEYS: Record<ServerOtlpSignal, readonly string[]> = {
  logs: ["resourceLogs", "resource_logs"],
  traces: ["resourceSpans", "resource_spans"],
  metrics: ["resourceMetrics", "resource_metrics"],
};

/**
 * `k=v,k2=v2`, the `OTEL_EXPORTER_OTLP_HEADERS` syntax: values may be
 * percent-encoded (`Basic%20…`); a value that does not decode is kept as is.
 */
export function parseOtlpHeaders(
  raw: string | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const pair of (raw ?? "").split(",")) {
    const eq = pair.indexOf("=");
    if (eq <= 0) {
      continue;
    }
    const key = pair.slice(0, eq).trim();
    let value = pair.slice(eq + 1).trim();
    try {
      value = decodeURIComponent(value);
    } catch {
      // Not percent-encoded: keep the literal value.
    }
    if (/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(key) && !/[\r\n]/.test(value)) {
      headers[key.toLowerCase()] = value;
    }
  }
  return headers;
}

/** The forward target from the environment, or `null` when `NEUROLINK_TELEMETRY_OTLP_ENDPOINT` is unset. */
export function telemetryForwardConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): ServerTelemetryForwardConfig | null {
  const endpoint = env[TELEMETRY_ENV.endpoint]?.trim();
  if (!endpoint) {
    return null;
  }
  try {
    const url = new URL(endpoint);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return null;
    }
  } catch {
    return null;
  }
  return {
    endpoint: endpoint.replace(/\/+$/, ""),
    headers: parseOtlpHeaders(env[TELEMETRY_ENV.headers]),
  };
}

let protoRoot: ServerOtlpProtoRoot | null | undefined;

function loadProtoRoot(): ServerOtlpProtoRoot | null {
  if (protoRoot !== undefined) {
    return protoRoot;
  }
  try {
    const require = createRequire(import.meta.url);
    const loaded: unknown = require("@opentelemetry/otlp-transformer/build/src/generated/root.js");
    const candidate = loaded as Partial<ServerOtlpProtoRoot> | null;
    protoRoot =
      candidate && typeof candidate === "object" && candidate.opentelemetry
        ? (candidate as ServerOtlpProtoRoot)
        : null;
  } catch (error) {
    logger.warn("[Telemetry] the OTLP protobuf codec could not be loaded", {
      error: error instanceof Error ? error.message : String(error),
    });
    protoRoot = null;
  }
  return protoRoot;
}

function protoTypeFor(signal: ServerOtlpSignal): ServerOtlpProtoType | null {
  const root = loadProtoRoot();
  if (!root) {
    return null;
  }
  const collector = root.opentelemetry.proto.collector;
  return signal === "logs"
    ? collector.logs.v1.ExportLogsServiceRequest
    : signal === "traces"
      ? collector.trace.v1.ExportTraceServiceRequest
      : collector.metrics.v1.ExportMetricsServiceRequest;
}

/** Drop every `enduser.*` key from every `attributes` list in the tree. */
function stripEnduser(node: unknown, depth = 0): void {
  if (depth > MAX_WALK_DEPTH || typeof node !== "object" || node === null) {
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      stripEnduser(item, depth + 1);
    }
    return;
  }
  const record = node as Record<string, unknown>;
  for (const [key, value] of Object.entries(record)) {
    if (key === "attributes" && Array.isArray(value)) {
      record[key] = value.filter((attribute) => {
        const name =
          typeof attribute === "object" && attribute !== null
            ? (attribute as { key?: unknown }).key
            : undefined;
        return !(
          typeof name === "string" &&
          name.toLowerCase().startsWith(ENDUSER_PREFIX)
        );
      });
    } else if (typeof value === "object" && value !== null) {
      stripEnduser(value, depth + 1);
    }
  }
}

/**
 * OpenObserve's OTLP/JSON parser refuses an `AnyValue` holding `doubleValue`
 * ("invalid type: map, expected f64"), and with it the whole export, so a
 * batch with one decimal attribute is lost. Decimals therefore go as text,
 * which is how OpenObserve stores attribute values anyway. Walks in place.
 */
function doublesAsText(node: unknown, depth = 0): void {
  if (depth > MAX_WALK_DEPTH || typeof node !== "object" || node === null) {
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      doublesAsText(item, depth + 1);
    }
    return;
  }
  const record = node as Record<string, unknown>;
  if ("doubleValue" in record) {
    const value = record.doubleValue;
    delete record.doubleValue;
    record.stringValue = String(value);
    return;
  }
  for (const value of Object.values(record)) {
    if (typeof value === "object" && value !== null) {
      doublesAsText(value, depth + 1);
    }
  }
}

function resourcesOf(
  signal: ServerOtlpSignal,
  payload: Record<string, unknown>,
): Record<string, unknown>[] {
  for (const key of RESOURCE_KEYS[signal]) {
    const list = payload[key];
    if (Array.isArray(list)) {
      return list.filter(
        (item): item is Record<string, unknown> =>
          typeof item === "object" && item !== null,
      );
    }
  }
  return [];
}

/** Add `enduser.*` to each resource and return the first resource's `service.name`. */
function stampResources(
  signal: ServerOtlpSignal,
  payload: Record<string, unknown>,
  identity: ServerTelemetryIdentity,
): string | undefined {
  let serviceName: string | undefined;
  for (const item of resourcesOf(signal, payload)) {
    const resource =
      typeof item.resource === "object" && item.resource !== null
        ? (item.resource as Record<string, unknown>)
        : {};
    const attributes = Array.isArray(resource.attributes)
      ? (resource.attributes as unknown[])
      : [];
    if (serviceName === undefined) {
      for (const attribute of attributes) {
        const entry = attribute as {
          key?: unknown;
          value?: { stringValue?: unknown };
        } | null;
        if (
          entry?.key === "service.name" &&
          typeof entry.value?.stringValue === "string"
        ) {
          serviceName = entry.value.stringValue;
        }
      }
    }
    attributes.push({ key: "enduser.id", value: { stringValue: identity.id } });
    if (identity.email) {
      attributes.push({
        key: "enduser.email",
        value: { stringValue: identity.email },
      });
    }
    resource.attributes = attributes;
    item.resource = resource;
  }
  return serviceName;
}

/**
 * Decode, stamp and re-encode one export. `body` is what the adapter handed
 * the route: bytes for protobuf and compressed bodies, a parsed object for
 * plain JSON.
 */
export function stampOtlpPayload(options: {
  signal: ServerOtlpSignal;
  body: unknown;
  contentType: string;
  contentEncoding?: string;
  identity: ServerTelemetryIdentity;
  maxBytes: number;
}): ServerOtlpStampResult | ServerOtlpStampFailure {
  const type = options.contentType.split(";")[0].trim().toLowerCase();
  const isJson = type === "application/json";
  const isProto =
    type === "application/x-protobuf" || type === "application/protobuf";
  if (!isJson && !isProto) {
    return "unsupported_media_type";
  }
  let bytes: Uint8Array | undefined;
  let parsed: unknown;
  if (options.body instanceof Uint8Array) {
    if (options.body.byteLength > options.maxBytes) {
      return "too_large";
    }
    const encoding = (options.contentEncoding ?? "").trim().toLowerCase();
    try {
      bytes =
        encoding === "gzip"
          ? gunzipSync(options.body, { maxOutputLength: options.maxBytes })
          : encoding === "deflate"
            ? inflateSync(options.body, { maxOutputLength: options.maxBytes })
            : encoding === "" || encoding === "identity"
              ? options.body
              : undefined;
    } catch (error) {
      return error instanceof RangeError ? "too_large" : "bad_payload";
    }
    if (!bytes) {
      return "unsupported_media_type";
    }
  } else if (
    isJson &&
    typeof options.body === "object" &&
    options.body !== null
  ) {
    parsed = options.body;
  } else {
    return "bad_payload";
  }

  if (isJson) {
    if (bytes) {
      try {
        parsed = JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        return "bad_payload";
      }
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return "bad_payload";
    }
    const payload = parsed as Record<string, unknown>;
    stripEnduser(payload);
    doublesAsText(payload);
    const serviceName = stampResources(
      options.signal,
      payload,
      options.identity,
    );
    const encoded = new TextEncoder().encode(JSON.stringify(payload));
    if (encoded.byteLength > options.maxBytes) {
      return "too_large";
    }
    return {
      body: encoded,
      contentType: "application/json",
      ...(serviceName ? { serviceName } : {}),
    };
  }

  const protoType = protoTypeFor(options.signal);
  if (!protoType || !bytes) {
    return "unsupported_media_type";
  }
  let message: ServerOtlpProtoMessage;
  try {
    message = protoType.decode(bytes);
  } catch {
    return "bad_payload";
  }
  stripEnduser(message);
  const serviceName = stampResources(options.signal, message, options.identity);
  let encoded: Uint8Array;
  try {
    encoded = protoType.encode(message).finish();
  } catch {
    return "bad_payload";
  }
  return {
    body: encoded,
    contentType: "application/x-protobuf",
    ...(serviceName ? { serviceName } : {}),
  };
}

/** An OpenObserve stream name from a service name: `[a-z0-9_-]`, at most 64, else `apps`. */
export function telemetryStreamName(serviceName: string | undefined): string {
  const cleaned = (serviceName ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);
  return cleaned || "apps";
}

/** Send one stamped export to the target. `true` on a 2xx; never throws, never surfaces upstream text. */
export async function forwardOtlp(
  config: ServerTelemetryForwardConfig,
  signal: ServerOtlpSignal,
  payload: { body: Uint8Array; contentType: string; streamName?: string },
  fetchFn: typeof fetch = fetch,
): Promise<boolean> {
  try {
    const response = await fetchFn(`${config.endpoint}/v1/${signal}`, {
      method: "POST",
      headers: {
        ...config.headers,
        "content-type": payload.contentType,
        ...(payload.streamName ? { "stream-name": payload.streamName } : {}),
      },
      body: Buffer.from(payload.body),
      signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
    });
    await response.arrayBuffer().catch(() => undefined);
    if (!response.ok) {
      logger.warn("[Telemetry] the OTLP target refused an export", {
        signal,
        status: response.status,
      });
    }
    return response.ok;
  } catch (error) {
    logger.warn("[Telemetry] the OTLP target could not be reached", {
      signal,
      error: error instanceof Error ? error.name : "unknown",
    });
    return false;
  }
}

function anyValue(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    return { stringValue: value };
  }
  if (typeof value === "boolean") {
    return { boolValue: value };
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    // Not `doubleValue`: OpenObserve refuses it, and the whole export with it (see doublesAsText).
    return Number.isInteger(value)
      ? { intValue: String(value) }
      : { stringValue: String(value) };
  }
  return { stringValue: JSON.stringify(value) ?? "null" };
}

/** App events as one OTLP/JSON logs export (one record per event), for the `vaani-events` stream. */
export function appEventsAsOtlpLogs(
  client: DashboardSttEventClient,
  owner: DashboardSttEventOwner,
  events: readonly DashboardSttEventRecord[],
): Uint8Array {
  const resourceAttributes = [
    { key: "service.name", value: { stringValue: client.name } },
    { key: "service.version", value: { stringValue: client.version } },
    { key: "os.description", value: { stringValue: client.os } },
    { key: "service.instance.id", value: { stringValue: client.install_id } },
    { key: "enduser.id", value: { stringValue: owner.userId } },
    ...(owner.email
      ? [{ key: "enduser.email", value: { stringValue: owner.email } }]
      : []),
  ];
  const logRecords = events.map((event) => ({
    timeUnixNano: String(Math.round(event.ts * 1e6)) + "000",
    observedTimeUnixNano: String(Math.round(event.received_at * 1e6)) + "000",
    severityText: /error|fail/i.test(event.type) ? "ERROR" : "INFO",
    severityNumber: /error|fail/i.test(event.type) ? 17 : 9,
    body: { stringValue: event.type },
    attributes: [
      { key: "event.id", value: { stringValue: event.id } },
      { key: "event.type", value: { stringValue: event.type } },
      ...(event.call_id
        ? [{ key: "call.id", value: { stringValue: event.call_id } }]
        : []),
      ...(owner.grantId
        ? [{ key: "app.grant_id", value: { stringValue: owner.grantId } }]
        : []),
      ...Object.entries(event.data).map(([key, value]) => ({
        key: `data.${key}`,
        value: anyValue(value),
      })),
    ],
  }));
  return new TextEncoder().encode(
    JSON.stringify({
      resourceLogs: [
        {
          resource: { attributes: resourceAttributes },
          scopeLogs: [{ scope: { name: "neurolink.stt-events" }, logRecords }],
        },
      ],
    }),
  );
}
